#!/usr/bin/env node
// Streamed surface-site analysis in the viewer, on the production Cassini
// manifest (#471). The browser counterpart of
// apps/viewer/src/lib/streamed-site-cassini.integration.test.ts, which runs the
// same worker code on the repository's real Cassini kernels in CI.
//
// Drives the local Vite viewer (real analysis worker, real manifest working
// sets) through the control API, with playback parked 400 days away.
// Horizon crossings, closest approaches and Exactly-distance instants are
// compared, missing and spurious alike, with an independent SPICE instance in
// Node that furnishes the kernels the window needs from the same manifest and
// is searched by dense sampling and bisection. Also checks gaps (a real one is
// reported and never spanned; complete coverage reports none), cancels and
// restarts a search, checks playback stayed parked, and that the site
// elevation profile settles in the worker (direct reads report unsupported).
//
// The tested window is bounded and reported: 40 days around one real gap in
// Cassini's SPK coverage after Saturn orbit insertion, or around Titan flyby
// T3 when the manifest has none. It is a representative check, not a
// whole-mission one.
//
// The kernel manifest is the one the viewer itself serves for the catalog:
// the pinned hosted build under the dev server's default DEV_DATA_MODE=auto
// (what CI uses), or local prepared kernels under DEV_DATA_MODE=local. Each
// search runs cold and then warm, and both times are reported. Every wait is
// bounded and fails with the reason. Needs Playwright's Chromium. Usage:
//   npm run build && node scripts/check-cassini-site-analysis.mjs [viewer-url]
// Env: CHROMIUM_EXECUTABLE, CHECK_REPORT (a path to write the JSON report to).
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Body, FixedPointTrajectory, surfaceSiteFromCoordinates } from '../packages/core/dist/index.js';
import { createHeritageSpice } from '../packages/frames/dist/index.js';

const viewer = new URL(process.argv[2] ?? 'http://localhost:5173/');
const DAY = 86_400;
const report = { viewer: viewer.href, checks: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok, ...detail }); if (!ok) process.exitCode = 1; };
const finish = () => {
  const text = JSON.stringify(report, null, 2);
  if (process.env.CHECK_REPORT) writeFileSync(process.env.CHECK_REPORT, text);
  console.log(text);
};
// The whole check is bounded: a hang is a failure with the step it hung on.
let step = 'starting';
const deadline = setTimeout(() => {
  report.checks.push({ name: 'finished within 25 minutes', ok: false, hungAt: step });
  finish();
  process.exit(1);
}, 25 * 60_000);
deadline.unref();
const fetchJson = async (url) => { const res = await fetch(url); if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`); return res.json(); };
// The manifest the viewer itself streams from for this catalog.
step = 'reading the catalog';
const catalogUrl = new URL('test-catalogs/cassini-mission.json', viewer);
const catalog = await fetchJson(catalogUrl);
if (!catalog.kernelStreaming?.manifest) throw new Error(`${catalogUrl}: no kernelStreaming.manifest`);
const manifestUrl = new URL(catalog.kernelStreaming.manifest, catalogUrl);
const manifest = await fetchJson(manifestUrl);
report.manifest = manifestUrl.href;

// ---- A window across a real gap in Cassini's SPK coverage (body -82). ----
const cassiniSpks = manifest.kernels.filter((k) => k.kind === 'SPK' && k.residency === 'temporal' && (!k.bodies || k.bodies.includes(-82)));
const spans = cassiniSpks.flatMap((k) => k.coverage ?? []).sort((a, b) => a[0] - b[0]);
const merged = [];
for (const [s, e] of spans) { const last = merged.at(-1); if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e); else merged.push([s, e]); }
const tourStart = 157_000_000; // 2004 Jul: Saturn orbit insertion onward
const gapAt = merged.findIndex((m, i) => i > 0 && merged[i - 1][1] > tourStart && m[0] - merged[i - 1][1] > 600);
// The reconstructed mission SPKs may cover the whole tour without a break.
// Then the window is centred on Titan flyby T3 (2005 Feb 15) instead, and the
// checks are that no gap is reported or drawn where coverage is complete; real
// gap handling is checked on real kernels in the in-process integration test.
const gap = gapAt < 0 ? null : { start: merged[gapAt - 1][1], end: merged[gapAt][0] };
const centre = gap ?? { start: 161_697_600, end: 161_697_600 };
// A bounded 40-day window. These quantities need no CK, and the prepared
// mission SPKs are small, so even a window of years fits one 400 MB working
// set: no seam is forced here, and the report says how many working sets the
// window needs. Seams are crossed on real kernels in the in-process test.
const BUDGET = 400 * 2 ** 20;
const temporalBytes = (w) => manifest.kernels.filter((k) => k.residency === 'temporal' && (k.kind !== 'CK')
  && (k.coverage ?? []).some(([s, e]) => e >= w.start && s <= w.end)).reduce((n, k) => n + (k.bytes ?? 0), 0);
const pad = 20 * DAY;
const window = { start: centre.start - pad, end: centre.end + pad };
report.window = { ...window, days: +((window.end - window.start) / DAY).toFixed(1), gap, spkGapInWindow: !!gap,
  temporalMB: Math.round(temporalBytes(window) / 2 ** 20), workingSets: temporalBytes(window) <= BUDGET ? 1 : 'more than 1' };

// ---- The reference: every kernel the window needs, furnished in Node. ----
step = 'furnishing the reference';
const spice = await createHeritageSpice();
// Positions and Titan's body-fixed frame need no CK, so none are fetched.
const needed = manifest.kernels.filter((k) => k.kind !== 'CK' && (k.residency !== 'temporal'
  || (k.coverage ?? []).some(([s, e]) => e >= window.start - DAY && s <= window.end + DAY)));
let referenceBytes = 0;
const referenceT0 = performance.now();
for (const k of needed) {
  const url = new URL(k.url, manifestUrl);
  referenceBytes += k.transferBytes ?? k.bytes ?? 0;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (url.pathname.endsWith('.gz') && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
  await spice.furnish({ type: 'buffer', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), filename: k.name });
}
report.reference = { kernels: needed.length, transferMB: Math.round(referenceBytes / 2 ** 20), seconds: +((performance.now() - referenceT0) / 1000).toFixed(1) };
const radii = spice.bodvrd('TITAN', 'RADII', 3);
const titan = new Body({ name: 'Titan', radii, trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: { bodyFixedFrame: 'IAU_TITAN', sourceFrame: 'J2000', rotationAt: () => [1, 0, 0, 0] } });
const site = surfaceSiteFromCoordinates(titan, 10, -45, 0, 'Titan check site');
const p = site.point.bodyFixedPositionKm;
const up = (() => { const n = [p[0] / radii[0] ** 2, p[1] / radii[1] ** 2, p[2] / radii[2] ** 2]; const l = Math.hypot(...n); return n.map((v) => v / l); })();
const geometry = (et) => {
  const { position: t } = spice.spkpos('CASSINI', et, 'IAU_TITAN', 'NONE', 'TITAN');
  const d = [t[0] - p[0], t[1] - p[1], t[2] - p[2]];
  const range = Math.hypot(...d);
  return { range, elevation: Math.asin((d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / range) * 180 / Math.PI };
};
const covered = (et) => merged.some(([s, e]) => et >= s && et <= e);
/** An interval's ends that are refined crossings (not the window's or a gap's edge). */
const crossingEnds = (e) => [
  ...(e.state === 'crossings' || e.state?.startsWith('ends-at-') ? [e.start] : []),
  ...(e.state === 'crossings' || e.state?.startsWith('starts-at-') ? [e.end] : []),
];

// ---- The viewer, playback parked far from the window. ----
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--enable-precise-memory-info'] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.on('pageerror', (e) => console.error(e.message));
  const url = new URL(viewer); url.searchParams.set('catalog', 'test-catalogs/cassini-mission');
  step = 'loading the viewer';
  const loadT0 = performance.now();
  await page.goto(url.href, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.kernelStreaming && window.cosmo, null, { timeout: 300_000, polling: 250 });
  report.viewerLoadSeconds = +((performance.now() - loadT0) / 1000).toFixed(1);
  const parked = window.start - 400 * DAY;
  // Wait for the committed time, not only the seek call, within 60 s.
  step = 'parking playback';
  await page.evaluate((et) => { window.cosmo.setPlaying?.(false); return window.cosmo.setTime({ kind: 'et', et }); }, parked);
  const playhead = () => page.evaluate(() => window.cosmo.getTime());
  const parkedAt = await page.waitForFunction((et) => Math.abs(window.cosmo.getTime() - et) < 1 && !window.cosmo.isPlaying?.(), parked, { timeout: 60_000, polling: 250 })
    .then(() => true, () => false);
  check('playback is parked far from the window', parkedAt, { playhead: await playhead(), parked });
  if (!parkedAt) throw new Error('Playback did not settle at the parked time within 60 s.');

  // Helpers in the page. A search gets one call within the control API's
  // 120 s limit: runEventQuery cancels at its timeout, so a timed-out search
  // is a failure of this bounded window, not something to wait out.
  await page.evaluate(() => {
    window.__siteCheck = {
      run(id, signal) {
        return window.cosmo.runEventQuery(id, { timeoutMs: 120_000, ...(signal ? { signal } : {}) });
      },
      all(id) {
        const c = window.cosmo, items = [];
        let page = c.getEventResultPage(id, { offset: 0, limit: 100 });
        items.push(...page.items);
        while (page.nextOffset !== null) { page = c.getEventResultPage(id, { offset: page.nextOffset, limit: 100 }); items.push(...page.items); }
        return { status: page.status, searched: page.searched, events: items.map((i) => i.event) };
      },
    };
  });

  const run = (id, kind, params, searchStep) => page.evaluate(async ({ id, kind, params, step, w, site }) => {
    const c = window.cosmo;
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind, bodies: { target: 'Cassini' }, window: w, abcorr: 'NONE', step, params: { ...params, site } } });
    const heap0 = performance.memory?.usedJSHeapSize ?? null;
    const t0 = performance.now();
    const search = await window.__siteCheck.run(id);
    const elapsedS = (performance.now() - t0) / 1000;
    return { search, elapsedS, heapDeltaMB: performance.memory ? (performance.memory.usedJSHeapSize - heap0) / 2 ** 20 : null,
      residency: window.kernelStreaming.stats ?? null, ...window.__siteCheck.all(id) };
  }, { id, kind, params, step: searchStep, w: window, site });

  // The independent answer: dense sampling and bisection on the reference SPICE.
  const roots = (f, step = 60) => {
    const out = [];
    let pt = window.start, pv = f(pt);
    for (let t = pt + step; t <= window.end; t += step) {
      const v = f(t);
      if (pv !== null && v !== null && (pv < 0) !== (v < 0)) {
        let a = pt, b = t, fa = pv;
        for (let i = 0; i < 60 && b - a > 1e-3; i++) { const m = (a + b) / 2, fm = f(m); if ((fa < 0) === (fm < 0)) { a = m; fa = fm; } else b = m; }
        out.push((a + b) / 2);
      }
      pt = t; pv = v;
    }
    return out;
  };
  const minima = (f, step = 60) => {
    const out = [];
    for (let t = window.start + step; t + step <= window.end; t += step) {
      const [a, m, b] = [f(t - step), f(t), f(t + step)];
      if (a === null || m === null || b === null || !(m < a && m <= b)) continue;
      let lo = t - step, hi = t + step;
      for (let i = 0; i < 100 && hi - lo > 1e-3; i++) { const x1 = lo + (hi - lo) / 3, x2 = hi - (hi - lo) / 3; if (f(x1) < f(x2)) hi = x2; else lo = x1; }
      out.push((lo + hi) / 2);
    }
    return out;
  };
  const safe = (fn) => (t) => { try { return fn(t); } catch { return null; } };
  const D = 600_000;
  const expected = {
    'site-horizon': roots(safe((t) => geometry(t).elevation)),
    'site-closest-approach': minima(safe((t) => geometry(t).range)),
    'site-range': roots(safe((t) => geometry(t).range - D)),
  };
  const eventTimes = (events, kind) => kind === 'site-closest-approach'
    ? events.filter((e) => !e.state).map((e) => e.et)
    : events.flatMap((e) => (e.temporality === 'instant' ? (e.state === 'touch' ? [] : [e.et]) : crossingEnds(e)));

  for (const [id, kind, params] of [
    ['check-horizon', 'site-horizon', { condition: 'above' }],
    ['check-closest', 'site-closest-approach', {}],
    ['check-range', 'site-range', { relation: '=', distanceKm: D }],
  ]) {
    step = `${kind} search (cold)`;
    const r = await run(id, kind, params, 300);
    // The same search again, its working sets already furnished.
    step = `${kind} search (warm)`;
    const warm = await run(`${id}-warm`, kind, params, 300);
    const got = eventTimes(r.events, kind);
    const want = expected[kind];
    const missing = want.filter((t) => !got.some((g) => Math.abs(g - t) <= 1));
    const spurious = got.filter((g) => !want.some((t) => Math.abs(g - t) <= 1));
    const reported = r.searched?.gaps ?? [];
    const spansGap = !!gap && r.events.some((e) => e.temporality === 'interval' && e.start < gap.start && e.end > gap.end);
    const gapReported = gap ? reported.some((g) => g.window && g.window.start <= gap.start + 600 && g.window.end >= gap.end - 600) : reported.length === 0;
    check(`${kind}: the same events as independently furnished SPICE`, r.search.status === 'complete' && want.length > 0 && !missing.length && !spurious.length,
      { status: r.search.status, error: r.search.error ?? null, expected: want.length, got: got.length, missing, spurious, heapDeltaMB: r.heapDeltaMB, residency: r.residency });
    check(`${kind}: cold and warm timings`, r.search.status === 'complete' && warm.search.status === 'complete'
      && JSON.stringify(eventTimes(warm.events, kind)) === JSON.stringify(got),
      { coldS: +r.elapsedS.toFixed(1), warmS: +warm.elapsedS.toFixed(1), warmStatus: warm.search.status });
    check(gap ? `${kind}: the real coverage gap stays a reported gap` : `${kind}: no gap reported where coverage is complete`, !spansGap && gapReported, { searched: r.searched });
  }
  check('playback stayed parked during the searches', Math.abs((await playhead()) - parked) < 1, { playhead: await playhead() });

  // Cancellation and restart: the same results after a cancelled first attempt.
  step = 'cancel and restart';
  const restart = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-restart';
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind: 'site-closest-approach', bodies: { target: 'Cassini' }, window: w, abcorr: 'NONE', step: 300, params: { site } } });
    const abort = new AbortController();
    const first = window.__siteCheck.run(id, abort.signal);
    // Abort as soon as the search is running: a warm search takes well under a second.
    let settled = false;
    void first.then(() => { settled = true; });
    for (let i = 0; i < 150 && !settled && !(c.getEventSearch().query === id && c.getEventSearch().status === 'running'); i++) await new Promise((r) => setTimeout(r, 10));
    abort.abort();
    const cancelled = await first;
    const again = await window.__siteCheck.run(id);
    const items = window.__siteCheck.all(id).events.map((e) => e.et);
    const reference = window.__siteCheck.all('check-closest').events.map((e) => e.et);
    return { cancelled: cancelled.status, again: again.status, same: JSON.stringify(items) === JSON.stringify(reference) };
  }, { w: window, site });
  check('cancel mid-search, then restart', restart.cancelled === 'cancelled' && restart.again === 'complete' && restart.same, restart);

  // The profile samples in the worker over a timeline window spanning the test,
  // with playback still parked; direct reads say they are unsupported. Its
  // values are compared with independent SPICE in
  // apps/viewer/src/lib/streamed-site-cassini.integration.test.ts, so this
  // checks only that sampling settles and breaks at the real gap.
  step = 'site elevation profile';
  const profile = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-elevation';
    c.setTimelineWindow?.({ kind: 'et', et: w.start }, { kind: 'et', et: w.end });
    c.upsertProfile({ id, profile: { quantity: 'site-elevation', bodies: { observer: 'Titan', target: 'Cassini' }, window: w, site }, enabled: true, visible: true });
    const t0 = performance.now();
    // Settled: drawn, with nothing still being computed, within 300 s.
    const settled = () => { const t = c.getProfile(id).timeline; return t.present && t.traceVisible && t.pending === 0; };
    while (!settled() && performance.now() - t0 < 300_000) await new Promise((r) => setTimeout(r, 500));
    return { settled: settled(), seconds: (performance.now() - t0) / 1000, info: c.getProfile(id), direct: c.sampleProfileData(id, { start: w.start, end: w.end }), timeline: c.getTimelineWindow?.() };
  }, { w: window, site });
  const t = profile.info.timeline;
  // A break at the real gap, with drawn samples on both sides of it.
  const atGap = gap ? (t.gaps ?? []).filter((g) => g.start <= gap.start + 600 && g.end >= gap.end - 600) : [];
  check('site elevation profile settles within 300 s', profile.settled, { seconds: +profile.seconds.toFixed(1), pending: t.pending });
  check(gap ? 'site elevation profile breaks at the real gap, with samples either side' : 'site elevation profile draws without a gap where coverage is complete',
    profile.settled && (gap ? atGap.length > 0 : (t.gaps ?? []).length === 0 && t.missing === 0)
    && profile.direct.status === 'unsupported' && profile.direct.unsupported?.reason === 'streamed-catalog'
    && Math.abs((await playhead()) - parked) < 1, { gap, gaps: t.gaps, samples: t.samples, missing: t.missing, window: profile.timeline, direct: profile.direct.status });
} catch (e) {
  report.checks.push({ name: 'ran to the end', ok: false, failedAt: step, error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await browser.close();
}
finish();
