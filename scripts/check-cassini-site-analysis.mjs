#!/usr/bin/env node
// Streamed surface-site analysis in the viewer, on the production Cassini
// manifest (#471). The browser counterpart of
// apps/viewer/src/lib/streamed-site-cassini.integration.test.ts, which runs the
// same worker code on the repository's real Cassini kernels in CI.
//
// Drives the local Vite viewer (real analysis worker, real manifest working
// sets) through the control API over a window around a real gap in Cassini's
// SPK coverage, widened until its working set exceeds the 400 MB analysis
// budget (so it crosses at least one seam), with playback parked 400 days
// away. Horizon crossings, closest approaches and Exactly-distance instants
// are compared, missing and spurious alike, with an independent SPICE instance
// in Node that furnishes every kernel the window needs from the viewer's own
// server and is searched by dense sampling and bisection. Also checks the gap
// is reported and never spanned, cancels and restarts a search, checks
// playback stayed parked, and that the site elevation profile samples in the
// worker (direct reads report unsupported).
//
// Needs the Cassini kernels prepared locally (scripts/prepare-cassini-mission-kernels.mjs)
// and Playwright's Chromium. Usage:
//   npm run build && node scripts/check-cassini-site-analysis.mjs [viewer-url]
import { chromium } from 'playwright';
import { gunzipSync } from 'node:zlib';
import { Body, FixedPointTrajectory, surfaceSiteFromCoordinates } from '../packages/core/dist/index.js';
import { createHeritageSpice } from '../packages/frames/dist/index.js';

const viewer = new URL(process.argv[2] ?? 'http://localhost:5173/');
const manifestUrl = new URL('test-catalogs/cassini-mission.prepared.kernels.json', viewer);
const manifest = await (await fetch(manifestUrl)).json();
const DAY = 86_400;
const report = { viewer: viewer.href, checks: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok, ...detail }); if (!ok) process.exitCode = 1; };

// ---- A window across a real gap in Cassini's SPK coverage (body -82). ----
const cassiniSpks = manifest.kernels.filter((k) => k.kind === 'SPK' && k.residency === 'temporal' && (!k.bodies || k.bodies.includes(-82)));
const spans = cassiniSpks.flatMap((k) => k.coverage ?? []).sort((a, b) => a[0] - b[0]);
const merged = [];
for (const [s, e] of spans) { const last = merged.at(-1); if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e); else merged.push([s, e]); }
const tourStart = 157_000_000; // 2004 Jul: Saturn orbit insertion onward
const gapAt = merged.findIndex((m, i) => i > 0 && merged[i - 1][1] > tourStart && m[0] - merged[i - 1][1] > 600);
if (gapAt < 0) throw new Error('No gap in Cassini SPK coverage after SOI; choose a window by hand.');
const gap = { start: merged[gapAt - 1][1], end: merged[gapAt][0] };
// Widen the window until its working set exceeds the viewer's 400 MB analysis
// budget, so the plan has to split it: at least one working-set seam.
const BUDGET = 400 * 2 ** 20;
const temporalBytes = (w) => manifest.kernels.filter((k) => k.residency === 'temporal' && (k.kind !== 'CK')
  && (k.coverage ?? []).some(([s, e]) => e >= w.start && s <= w.end)).reduce((n, k) => n + (k.bytes ?? 0), 0);
let pad = 20 * DAY;
let window = { start: gap.start - pad, end: gap.end + pad };
while (temporalBytes(window) <= BUDGET && pad < 400 * DAY) { pad += 10 * DAY; window = { start: gap.start - pad, end: gap.end + pad }; }
if (temporalBytes(window) <= BUDGET) throw new Error('Could not find a window around the gap that crosses a working-set seam.');
report.window = { ...window, gap, temporalMB: Math.round(temporalBytes(window) / 2 ** 20) };

// ---- The reference: every kernel the window needs, furnished in Node. ----
const spice = await createHeritageSpice();
const needed = manifest.kernels.filter((k) => k.residency !== 'temporal'
  || (k.coverage ?? []).some(([s, e]) => e >= window.start - DAY && s <= window.end + DAY));
for (const k of needed) {
  const url = new URL(k.url, manifestUrl);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (url.pathname.endsWith('.gz') && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
  await spice.furnish({ type: 'buffer', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), filename: k.name });
}
report.referenceKernels = needed.length;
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
  await page.goto(url.href, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.kernelStreaming && window.cosmo, null, { timeout: 300_000, polling: 250 });
  const parked = window.start - 400 * DAY;
  await page.evaluate((et) => { window.cosmo.setPlaying?.(false); return window.cosmo.setTime({ kind: 'et', et }); }, parked);
  const playhead = () => page.evaluate(() => window.cosmo.getTime());
  check('playback is parked far from the window', Math.abs((await playhead()) - parked) < 1, { playhead: await playhead(), parked });

  // Helpers in the page: wait out a search within the control API's 120 s
  // limit per call, and read every result page (100 at most per page).
  await page.evaluate(() => {
    window.__siteCheck = {
      async run(id, signal) {
        const c = window.cosmo;
        let status = await c.runEventQuery(id, { timeoutMs: 120_000, ...(signal ? { signal } : {}) });
        while (status.status === 'timed-out' || status.status === 'running') {
          await new Promise((r) => setTimeout(r, 2000));
          status = c.getEventSearch();
          if (status.query !== id) break;
        }
        return status;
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

  const run = (id, kind, params, step) => page.evaluate(async ({ id, kind, params, step, w, site }) => {
    const c = window.cosmo;
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind, bodies: { target: 'Cassini' }, window: w, step, params: { ...params, site } } });
    const heap0 = performance.memory?.usedJSHeapSize ?? null;
    const t0 = performance.now();
    const search = await window.__siteCheck.run(id);
    const elapsedS = (performance.now() - t0) / 1000;
    return { search, elapsedS, heapDeltaMB: performance.memory ? (performance.memory.usedJSHeapSize - heap0) / 2 ** 20 : null,
      residency: window.kernelStreaming.stats ?? null, ...window.__siteCheck.all(id) };
  }, { id, kind, params, step, w: window, site });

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
    const r = await run(id, kind, params, 300);
    const got = eventTimes(r.events, kind);
    const want = expected[kind];
    const missing = want.filter((t) => !got.some((g) => Math.abs(g - t) <= 1));
    const spurious = got.filter((g) => !want.some((t) => Math.abs(g - t) <= 1));
    const spansGap = r.events.some((e) => e.temporality === 'interval' && e.start < gap.start && e.end > gap.end);
    const gapReported = (r.searched?.gaps ?? []).some((g) => g.window && g.window.start <= gap.start + 600 && g.window.end >= gap.end - 600);
    check(`${kind}: the same events as independently furnished SPICE`, r.search.status === 'complete' && want.length > 0 && !missing.length && !spurious.length,
      { expected: want.length, got: got.length, missing, spurious, elapsedS: +r.elapsedS.toFixed(1), heapDeltaMB: r.heapDeltaMB, residency: r.residency });
    check(`${kind}: the real coverage gap stays a reported gap`, !spansGap && gapReported, { searched: r.searched });
  }
  check('playback stayed parked during the searches', Math.abs((await playhead()) - parked) < 1, { playhead: await playhead() });

  // Cancellation and restart: the same results after a cancelled first attempt.
  const restart = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-restart';
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind: 'site-closest-approach', bodies: { target: 'Cassini' }, window: w, step: 300, params: { site } } });
    const abort = new AbortController();
    const first = window.__siteCheck.run(id, abort.signal);
    await new Promise((r) => setTimeout(r, 1500));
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
  // apps/viewer/src/lib/streamed-site-cassini.integration.test.ts.
  const profile = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-elevation';
    c.setTimelineWindow?.({ kind: 'et', et: w.start }, { kind: 'et', et: w.end });
    c.upsertProfile({ id, profile: { quantity: 'site-elevation', bodies: { observer: 'Titan', target: 'Cassini' }, window: w, site }, enabled: true, visible: true });
    for (let i = 0; i < 600 && !c.getProfile(id).timeline.traceVisible; i++) await new Promise((r) => setTimeout(r, 500));
    return { info: c.getProfile(id), direct: c.sampleProfileData(id, { start: w.start, end: w.end }), timeline: c.getTimelineWindow?.() };
  }, { w: window, site });
  check('site elevation profile samples across the seam and gap', profile.info.timeline.traceVisible && profile.info.timeline.missing > 0
    && profile.direct.status === 'unsupported' && profile.direct.unsupported?.reason === 'streamed-catalog'
    && Math.abs((await playhead()) - parked) < 1, { timeline: profile.info.timeline, window: profile.timeline, direct: profile.direct.status });
} finally {
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
