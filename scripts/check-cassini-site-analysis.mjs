#!/usr/bin/env node
// Streamed surface-site analysis against the production Cassini manifest (#471).
//
// Drives the local Vite viewer (real analysis worker, real manifest working
// sets) through the control API, and checks each event against an
// independent SPICE instance in Node that furnishes every kernel the window
// needs straight from the viewer's own server: horizon crossings must sit on
// the reference horizon, closest approaches must be local range minima with
// the same range, and threshold crossings must sit on the threshold. The
// window is chosen to cross a working-set seam and a real gap in Cassini's
// SPK coverage, with playback parked far from it. Also measures elapsed time
// and JS heap, cancels a search mid-run and restarts it, and confirms the
// site elevation profile samples in the worker (direct reads report
// unsupported).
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
const window = { start: gap.start - 40 * DAY, end: gap.end + 40 * DAY };
report.window = { ...window, gap };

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
  await page.evaluate((et) => window.cosmo.setTime({ et }), window.start - 400 * DAY);

  const run = (id, kind, params, step) => page.evaluate(async ({ id, kind, params, step, w, site }) => {
    const c = window.cosmo;
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind, bodies: { target: 'Cassini' }, window: w, step, params: { ...params, site } } });
    const heap0 = performance.memory?.usedJSHeapSize ?? null;
    const t0 = performance.now();
    const search = await c.runEventQuery(id, { timeoutMs: 1_800_000 });
    const elapsedS = (performance.now() - t0) / 1000;
    const page1 = c.getEventResultPage(id, { limit: 500 });
    return { search, elapsedS, heapMB: performance.memory ? (performance.memory.usedJSHeapSize - heap0) / 2 ** 20 : null,
      peakHeapMB: performance.memory ? performance.memory.totalJSHeapSize / 2 ** 20 : null,
      residency: window.kernelStreaming.stats ?? null, page: page1 };
  }, { id, kind, params, step, w: window, site });

  for (const [id, kind, params, step, verify] of [
    ['check-horizon', 'site-horizon', { condition: 'above' }, 300, (e) => crossingEnds(e).map((t) => ({ t, err: Math.abs(geometry(t).elevation) }))],
    ['check-closest', 'site-closest-approach', {}, 300, (e) => [{ t: e.et, err: Math.abs(geometry(e.et).range - e.metrics.find((m) => m.key === 'slantRange').value), localMin: geometry(e.et - 10).range > geometry(e.et).range && geometry(e.et + 10).range > geometry(e.et).range }]],
    ['check-range', 'site-range', { relation: '<', distanceKm: 50_000 }, 300, (e) => (e.temporality === 'instant' ? [] : crossingEnds(e)).map((t) => ({ t, err: Math.abs(geometry(t).range - 50_000) }))],
  ]) {
    const r = await run(id, kind, params, step);
    const events = r.page.items.map((i) => i.event);
    const points = events.flatMap(verify).filter((x) => covered(x.t) && x.t > window.start + 1 && x.t < window.end - 1);
    const tol = kind === 'site-horizon' ? 1e-3 : kind === 'site-range' ? 1e-2 : 1e-3;
    const worst = Math.max(0, ...points.map((x) => x.err));
    const inGap = events.filter((e) => ('et' in e ? [e.et] : [e.start, e.end]).some((t) => t > gap.start + 1 && t < gap.end - 1));
    const gapReported = (r.page.searched?.gaps ?? []).some((g) => g.window && g.window.start <= gap.start + 600 && g.window.end >= gap.end - 600);
    check(`${kind}: matches independently furnished SPICE`, r.search.status === 'complete' && events.length > 0 && worst <= tol && points.every((x) => x.localMin !== false),
      { events: events.length, checkedEpochs: points.length, worstError: worst, tolerance: tol, elapsedS: +r.elapsedS.toFixed(1), heapDeltaMB: r.heapMB, totalHeapMB: r.peakHeapMB, residency: r.residency });
    check(`${kind}: the real coverage gap stays a reported gap`, inGap.length === 0 && gapReported, { searched: r.page.searched });
  }

  // Cancellation and restart: the same results after a cancelled first attempt.
  const restart = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-restart';
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind: 'site-closest-approach', bodies: { target: 'Cassini' }, window: w, step: 300, params: { site } } });
    const signal = { aborted: false };
    const first = c.runEventQuery(id, { signal, timeoutMs: 600_000 });
    await new Promise((r) => setTimeout(r, 1500));
    signal.aborted = true;
    const cancelled = await first;
    const again = await c.runEventQuery(id, { timeoutMs: 1_800_000 });
    const items = c.getEventResultPage(id, { limit: 500 }).items.map((i) => i.event.et);
    const reference = c.getEventResultPage('check-closest', { limit: 500 }).items.map((i) => i.event.et);
    return { cancelled: cancelled.status, again: again.status, same: JSON.stringify(items) === JSON.stringify(reference) };
  }, { w: window, site });
  check('cancel mid-search, then restart', restart.cancelled === 'cancelled' && restart.again === 'complete' && restart.same, restart);

  // The site elevation profile samples in the worker; direct reads say they are unsupported.
  const profile = await page.evaluate(async ({ w, site }) => {
    const c = window.cosmo, id = 'check-elevation';
    c.upsertProfile({ id, profile: { quantity: 'site-elevation', bodies: { observer: 'Titan', target: 'Cassini' }, window: w, site }, enabled: true, visible: true });
    c.setTime({ et: (w.start + w.end) / 2 });
    for (let i = 0; i < 600 && !c.getProfile(id).timeline.traceVisible; i++) await new Promise((r) => setTimeout(r, 500));
    return { info: c.getProfile(id), direct: c.sampleProfileData(id, { start: w.start, end: w.end }) };
  }, { w: window, site });
  check('site elevation profile samples across the seam and gap', profile.info.timeline.traceVisible && profile.direct.status === 'unsupported' && profile.direct.unsupported?.reason === 'streamed-catalog',
    { timeline: profile.info.timeline, direct: profile.direct.status });
} finally {
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
