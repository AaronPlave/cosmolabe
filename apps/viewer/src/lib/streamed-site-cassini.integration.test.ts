/**
 * Streamed surface-site analysis on real Cassini kernels (#471 review).
 *
 * The repository's real Cassini SOI kernels (two SPKs, the SCLK, FK and CK,
 * with DE440s and PCK 00011) form a mission manifest. Searches and the
 * elevation profile run through the production path: the plan, the real
 * GeometrySearchWorker and the real SPICE worker code (spice-cache.worker.ts,
 * run in-process), working set by working set. Every answer is compared with
 * a second, independent SPICE instance that furnishes all the kernels and is
 * searched by plain dense sampling and bisection, so missing and spurious
 * events both fail. Playback holds nothing near the window.
 *
 * What is real here and what is not: the kernels, the worker, the scopes and
 * the coverage edges are real; the working-set seam is placed half a day before
 * the R SPK's first epoch by a two-chunk plan, because these kernels are far smaller than
 * any useful budget (the budget's own partitioning is covered in
 * streamed-attitude-budget.test.ts). The real interior gaps here are in the CK,
 * which the site-frame check meets.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, SpiceRotation, Universe, builtinEventKinds, sampledSiteAnalysis, surfaceSiteFromCoordinates,
  type GeometryEvent, type InstantEvent, type IntervalEvent, type SurfacePointEndpoint,
} from '@cosmolabe/core';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { GeometrySearchWorker } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, type AttitudeScope, type StreamedScope } from './streamed-analysis';
import { StreamedProfileSampler } from './streamed-profiles';
import { siteAnalysisAttitude, streamedSiteElevation, streamedSiteFrameProblem, streamedSiteSource } from './streamed-site-analysis';

const root = (p: string) => fileURLToPath(new URL(`../../../../${p}`, import.meta.url));
const CASSINI = root('kernels/test-data/cassini/');
const COMMON = root('apps/viewer/test-catalogs/kernels/');
const FILES: Record<string, string> = {
  'naif0012.tls': COMMON + 'naif0012.tls', 'pck00011.tpc': COMMON + 'pck00011.tpc', 'de440s.bsp': COMMON + 'de440s.bsp',
  'cas_v43.tf': CASSINI + 'cas_v43.tf', 'cas00172.tsc': CASSINI + 'cas00172.tsc',
  '040629AP_SCPSE_04179_04185.bsp': CASSINI + '040629AP_SCPSE_04179_04185.bsp',
  '040909R_SCPSE_04183_04185_subset.bsp': CASSINI + '040909R_SCPSE_04183_04185_subset.bsp',
  '04183_04185ra.bc': CASSINI + '04183_04185ra.bc',
};
const WORKER_MODULE = root('packages/three/src/workers/spice-cache.worker.ts');
const present = Object.values(FILES).every((f) => existsSync(f) && statSync(f).size > 4096);
const bytesOf = (name: string) => { const b = readFileSync(FILES[name]); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; };

/** The real SPICE worker, run in this thread: one fresh module instance per worker, as a real Worker would be. */
let instances = 0;
const furnished = { peakBytes: 0, perWorker: [] as number[], loads: 0 };
class InProcessWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  private handler: Promise<(e: MessageEvent) => void>;
  private terminated = false;
  private bytes = 0;
  constructor() {
    const index = furnished.perWorker.push(0) - 1;
    const scope = {
      postMessage: (data: { type?: string; decodedBytes?: number }) => queueMicrotask(() => {
        if (this.terminated) return;
        if (data?.type === 'kernelLoaded' && data.decodedBytes) {
          this.bytes += data.decodedBytes;
          furnished.loads++;
          furnished.perWorker[index] = this.bytes;
          furnished.peakBytes = Math.max(furnished.peakBytes, this.bytes);
        }
        this.onmessage?.({ data } as MessageEvent);
      }),
    } as { postMessage: (d: unknown) => void; onmessage?: (e: MessageEvent) => void };
    this.handler = (async () => {
      (globalThis as { self?: unknown }).self = scope;
      await import(/* @vite-ignore */ `${WORKER_MODULE}?instance=${++instances}`);
      return scope.onmessage!;
    })();
  }
  postMessage(data: unknown) { void this.handler.then((h) => { if (!this.terminated) h({ data } as MessageEvent); }); }
  terminate() { this.terminated = true; }
  addEventListener() {}
  removeEventListener() {}
}
(globalThis as { Worker?: unknown }).Worker ??= InProcessWorker;

let et: (utc: string) => number;
const WINDOW = { start: 0, end: 0 };
const SEAM = { at: 0 };

function manifest() {
  const k = (order: number, name: string, kind: ManifestKernel['kind'], extra: Partial<ManifestKernel> = {}): ManifestKernel =>
    ({ order, name, url: name, kind, residency: 'baseline', bytes: statSync(FILES[name]).size, ...extra });
  return parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'cassini-soi.json', kernels: [
    k(0, 'naif0012.tls', 'LSK'), k(1, 'pck00011.tpc', 'PCK'), k(2, 'de440s.bsp', 'SPK'), k(3, 'cas_v43.tf', 'FK'), k(4, 'cas00172.tsc', 'SCLK'),
    k(5, '040629AP_SCPSE_04179_04185.bsp', 'SPK', { residency: 'temporal', coverage: [[et('2004-06-26T00:00'), et('2004-07-04T23:59')]] }),
    k(6, '040909R_SCPSE_04183_04185_subset.bsp', 'SPK', { residency: 'temporal', coverage: [[et('2004-07-01T00:00'), et('2004-07-04T00:00')]] }),
    k(7, '04183_04185ra.bc', 'CK', { residency: 'temporal', coverage: [[et('2004-07-01T00:00'), et('2004-07-04T00:00')]], structures: [-82000] }),
  ] });
}

/** Two working sets: the AP SPK alone, then AP and R from the R SPK's first epoch (padding kept small). */
class SeamPlan extends StreamedAnalysisPlan {
  chunks(window: { start: number; end: number }, attitude: AttitudeScope = false) {
    if (window.start >= SEAM.at || window.end <= SEAM.at) return super.chunks(window, attitude);
    return [{ start: window.start, end: SEAM.at }, { start: SEAM.at, end: window.end }];
  }
}

async function referenceSpice(): Promise<HeritageSpice> {
  const spice = await createHeritageSpice();
  for (const name of Object.keys(FILES)) await spice.furnish({ type: 'buffer', data: bytesOf(name), filename: name });
  return spice;
}

/** Plain dense sampling and bisection: no code shared with the scalar search. */
function referenceRoots(f: (t: number) => number | null, start: number, end: number, step: number): { et: number; rising: boolean }[] {
  const out: { et: number; rising: boolean }[] = [];
  let pt = start, pv = f(start);
  for (let t = start + step; t <= end; t += step) {
    const v = f(t);
    if (pv !== null && v !== null && (pv < 0) !== (v < 0)) {
      let a = pt, b = t, fa = pv;
      for (let i = 0; i < 60 && b - a > 1e-3; i++) { const m = (a + b) / 2, fm = f(m)!; if ((fa < 0) === (fm < 0)) { a = m; fa = fm; } else b = m; }
      out.push({ et: (a + b) / 2, rising: v > pv });
    }
    pt = t; pv = v;
  }
  return out;
}
function referenceMinima(f: (t: number) => number | null, start: number, end: number, step: number): number[] {
  const out: number[] = [];
  for (let t = start + step; t + step <= end; t += step) {
    const [a, m, b] = [f(t - step), f(t), f(t + step)];
    if (a === null || m === null || b === null || !(m < a && m <= b)) continue;
    let lo = t - step, hi = t + step;
    for (let i = 0; i < 100 && hi - lo > 1e-3; i++) { const x1 = lo + (hi - lo) / 3, x2 = hi - (hi - lo) / 3; if (f(x1)! < f(x2)!) hi = x2; else lo = x1; }
    out.push((lo + hi) / 2);
  }
  return out;
}

const step = (what: string) => { if (process.env.COSMOLABE_REPORT) process.stderr.write(`[cassini-check] ${what}\n`); };

describe.skipIf(!present)('streamed site analysis on real Cassini kernels', () => {
  it('matches an independent SPICE search across a working-set seam and real coverage edges, and samples the profile', async () => {
    const ref = await referenceSpice();
    et = (utc) => ref.str2et(utc);
    WINDOW.start = et('2004-06-26T12:00');
    WINDOW.end = et('2004-07-04T12:00');
    // Half a day before the R SPK starts, so the first working set holds the AP SPK alone (pad included).
    SEAM.at = et('2004-06-30T12:00');
    const plan = new SeamPlan(manifest(), 'file:///kernels/manifest.json', { budgetBytes: 64 * 2 ** 20, pad: 600 });
    const scopes: StreamedScope[] = [];
    const worker = new GeometrySearchWorker({
      createWorker: () => new InProcessWorker() as unknown as Worker,
      wasmUrl: root('node_modules/cspice-wasm/wasm/cspice.wasm'),
      kernels: (scope) => plan.sourcesFor(scope as StreamedScope),
      readResident: (name) => bytesOf(name),
    });

    // The reference: Titan's PCK radii and the site's body-fixed position and ellipsoid normal.
    const radii = ref.bodvrd('TITAN', 'RADII');
    const playbackSpice = { pxform: () => { throw new Error('playback holds nothing near the window'); } } as never;
    const scene = new Universe();
    scene.addBody(new Body({ name: 'Titan', naifId: 606, radii: radii as [number, number, number], trajectory: { stateAt: () => ({ position: [NaN, NaN, NaN], velocity: [NaN, NaN, NaN] }) }, rotation: new SpiceRotation(playbackSpice, 'IAU_TITAN', 'J2000') }));
    scene.addBody(new Body({ name: 'Cassini', naifId: -82, classification: 'spacecraft', trajectory: { stateAt: () => ({ position: [NaN, NaN, NaN], velocity: [NaN, NaN, NaN] }) } }));
    const site: SurfacePointEndpoint = surfaceSiteFromCoordinates(scene.getBody('Titan')!, 10, -45, 0, 'Titan check site')!;
    const p = site.point.bodyFixedPositionKm;
    const n = [p[0] / radii[0] ** 2, p[1] / radii[1] ** 2, p[2] / radii[2] ** 2];
    const nl = Math.hypot(...n);
    const up = n.map((v) => v / nl);
    const geometry = (t: number) => {
      try {
        const { position: c } = ref.spkpos('CASSINI', t, 'IAU_TITAN', 'NONE', 'TITAN');
        const d = [c[0] - p[0], c[1] - p[1], c[2] - p[2]];
        const range = Math.hypot(...d);
        return { range, elevation: Math.asin((d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / range) * 180 / Math.PI };
      } catch { return null; }
    };
    const covered = (t: number) => geometry(t) !== null;
    const spiceName = (name: string) => name.toUpperCase();

    const run = async (kind: string, params: Record<string, unknown>, step: number) => {
      const source = streamedSiteSource(plan, (scope) => { scopes.push(scope); return worker.search({ scope }); }, WINDOW, spiceName, siteAnalysisAttitude(plan, scene, site, async () => readFileSync(FILES['cas_v43.tf'], 'utf8')));
      const t0 = performance.now();
      const r = await new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: sampledSiteAnalysis(scene, source.source) })
        .run({ id: kind, kind, bodies: { target: 'Cassini' }, window: WINDOW, step, params: { site, ...params } });
      if (!r.ok) throw new Error(r.fault.message);
      return { r, seconds: (performance.now() - t0) / 1000, chunks: source.chunks };
    };
    const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;
    const times = (events: GeometryEvent[]) => events.flatMap((e) => e.temporality === 'instant' ? [(e as InstantEvent).et]
      : [(e as IntervalEvent).start, (e as IntervalEvent).end].filter((t, i) => i === 0 ? e.state === 'crossings' || e.state?.startsWith('ends-at-') : e.state === 'crossings' || e.state?.startsWith('starts-at-')));
    const report: Record<string, unknown> = {};

    // Horizon: every refined crossing is a reference root, and every reference root is found.
    const horizon = await run('site-horizon', { condition: 'above' }, 600);
    const wantH = referenceRoots((t) => geometry(t)?.elevation ?? null, WINDOW.start, WINDOW.end, 60);
    const gotH = times(horizon.r.events);
    expect(wantH.length).toBeGreaterThan(0);
    expect(gotH.length).toBe(wantH.length);
    wantH.forEach((w) => expect(gotH.some((g) => near(g, w.et))).toBe(true));
    report.horizon = { crossings: gotH.length, seconds: +horizon.seconds.toFixed(2), chunks: horizon.chunks };

    step('closest');
    // Closest approaches: the same local minima of slant range, with the same range.
    const closest = await run('site-closest-approach', {}, 600);
    const wantC = referenceMinima((t) => geometry(t)?.range ?? null, WINDOW.start, WINDOW.end, 60);
    const gotC = (closest.r.events as InstantEvent[]).filter((e) => !e.state);
    expect(wantC.length).toBeGreaterThan(0);
    expect(gotC.map((e) => e.et)).toEqual(wantC.map((t) => expect.closeTo(t, 0)));
    for (const e of gotC) expect(e.metrics!.find((m) => m.key === 'slantRange')!.value).toBeCloseTo(geometry(e.et)!.range, 2);
    report.closest = { minima: gotC.length, seconds: +closest.seconds.toFixed(2) };

    step('range');
    // Range threshold, Within and Exactly: the crossings of 600,000 km.
    const D = 600_000;
    const wantR = referenceRoots((t) => { const g = geometry(t); return g ? g.range - D : null; }, WINDOW.start, WINDOW.end, 60);
    const within = await run('site-range', { relation: '<', distanceKm: D }, 600);
    const exactly = await run('site-range', { relation: '=', distanceKm: D }, 600);
    expect(wantR.length).toBeGreaterThan(0);
    expect(times(within.r.events).length).toBe(wantR.length);
    expect((exactly.r.events as InstantEvent[]).map((e) => e.et)).toEqual(wantR.map((w) => expect.closeTo(w.et, 0)));
    report.range = { crossings: wantR.length, seconds: +(within.seconds + exactly.seconds).toFixed(2) };

    step('gaps');
    // Real coverage edges stay reported gaps; nothing is claimed outside coverage.
    for (const { r } of [horizon, closest, within, exactly]) {
      expect(times(r.events).every(covered)).toBe(true);
      const gaps = (r.faults ?? []).filter((f) => f.window).map((f) => f.window!);
      expect(gaps.some((g) => g.start <= WINDOW.start + 1 && covered(g.end + 3600))).toBe(true);
      expect(gaps.some((g) => near(g.end, WINDOW.end) && !covered(g.start + 3600))).toBe(true);
    }

    step('seam');
    // Both working sets were furnished: AP alone, then AP and R across the seam.
    const keys = new Set(scopes.map((s) => s.key));
    expect(keys.size).toBeGreaterThanOrEqual(2);
    expect(scopes.some((s) => plan.sourcesFor(s).every((k) => (k as { name: string }).name !== '040909R_SCPSE_04183_04185_subset.bsp'))).toBe(true);
    expect(scopes.some((s) => plan.sourcesFor(s).some((k) => (k as { name: string }).name === '040909R_SCPSE_04183_04185_subset.bsp'))).toBe(true);
    report.workingSets = { opened: furnished.perWorker.length, distinct: keys.size, peakFurnishedMB: +(furnished.peakBytes / 2 ** 20).toFixed(1) };
    expect(furnished.peakBytes).toBeLessThan(plan.budgetBytes + 40 * 2 ** 20);

    step('cancel');
    // Cancel mid-search, then restart: the same answer.
    const cancelled = streamedSiteSource(plan, (scope) => worker.search({ scope }), WINDOW, spiceName);
    const pending = new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: sampledSiteAnalysis(scene, cancelled.source) })
      .run({ id: 'c', kind: 'site-closest-approach', bodies: { target: 'Cassini' }, window: WINDOW, step: 600, params: { site } });
    setTimeout(() => cancelled.cancel(), 5);
    const outcome = await pending;
    step(`cancelled: ${JSON.stringify(outcome.ok ? 'ok' : outcome.fault.message)}`);
    expect(outcome.ok).toBe(false);
    const again = await run('site-closest-approach', {}, 600);
    step('restarted');
    expect((again.r.events as InstantEvent[]).map((e) => e.et)).toEqual(closest.r.events.map((e) => expect.closeTo((e as InstantEvent).et, 3)));

    step('frames');
    // The site's own frame is checked against Titan; a Cassini CK frame (with its real gaps) is refused.
    const fk = async () => readFileSync(FILES['cas_v43.tf'], 'utf8');
    expect(await streamedSiteFrameProblem(scene, site, plan, (scope) => worker.search({ scope }), WINDOW, spiceName, fk)).toBeUndefined();
    scene.frames.register({ name: 'CASSINI_SC_COORD', spiceName: 'CASSINI_SC_COORD', kind: 'body-fixed', toICRF: () => undefined } as never);
    const onBus = { ...site, point: { ...site.point, frame: 'CASSINI_SC_COORD' } };
    const ckWindow = { start: et('2004-07-01T02:00'), end: et('2004-07-03T20:00') };
    expect(await streamedSiteFrameProblem(scene, onBus, plan, (scope) => worker.search({ scope }), ckWindow, spiceName, fk)).toMatch(/does not turn with Titan/);

    step('profile');
    // The elevation profile, sampled in the worker, equals the reference at its epochs and is null outside coverage.
    const elevation = streamedSiteElevation(scene, site, 'Cassini', plan);
    if ('unavailable' in elevation) throw new Error(elevation.unavailable);
    const sampler = new StreamedProfileSampler(plan, worker);
    const read = () => sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, WINDOW, 300, elevation);
    let series = read();
    for (let i = 0; i < 2000 && series.progress < 1; i++) { await new Promise((r) => setTimeout(r, 5)); series = read(); }
    expect(series.progress).toBe(1);
    let compared = 0, nulls = 0;
    series.ets.forEach((t, i) => {
      const g = geometry(t), v = series.values[i];
      if (!g) { expect(v).toBeNull(); nulls++; return; }
      expect(v).toBeCloseTo(g.elevation, 6);
      compared++;
    });
    expect(compared).toBeGreaterThan(100);
    expect(nulls).toBeGreaterThan(0);
    report.profile = { compared, gapSamples: nulls };

    worker.dispose?.();
    step(JSON.stringify(report));
  }, 600_000);
});
