/**
 * Streamed surface-site analysis (#471): a Titan-site → Cassini search and an
 * elevation profile read from the mission manifest's own working sets, chunk
 * by chunk, give the same events, gaps and values as a reference scene that
 * holds every kernel, wherever playback is and whatever it has resident.
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, Universe, builtinEventKinds, estimateSurveySamples, recommendedSurveyStep, sampledSiteAnalysis, surfacePointTargetGeometry,
  surfaceSiteFromCoordinates, universeSiteAnalysis, type GeometryEvent, type Quaternion, type SiteAnalysisHost,
} from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { streamedSiteElevation, streamedSiteSource } from './streamed-site-analysis';
import { StreamedProfileSampler } from './streamed-profiles';

const DAY = 86_400;
const MB = 1024 * 1024;
/** A genuine hole in the mission's Cassini SPKs: no kernel covers it. */
const HOLE = { start: 395 * DAY, end: 400 * DAY };
const inHole = (et: number) => et > HOLE.start && et < HOLE.end;

/** Ten 100-day Cassini SPKs of 100 MB, one ending five days early, and the text kernels. */
function manifest() {
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
    { order: 1, name: 'titan.tpc', url: 'titan.tpc', kind: 'PCK', residency: 'baseline', bytes: 1 },
  ];
  for (let i = 0; i < 10; i++) {
    kernels.push({ order: kernels.length, name: `cas${i}.bsp`, url: `cas${i}.bsp`, kind: 'SPK', residency: 'temporal', bytes: 100 * MB,
      coverage: [[i * 100 * DAY, i === 3 ? HOLE.start : (i + 1) * 100 * DAY]] });
  }
  return parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'cassini.json', kernels });
}

const SPIN = 16 * DAY, ORBIT = 3 * DAY;
const cassini = (et: number): [number, number, number] => {
  const a = 2 * Math.PI * et / ORBIT;
  // An eccentric, inclined orbit: periapsis ~3,500 km from Titan's center.
  const r = 8000 - 4500 * Math.cos(a);
  return [r * Math.cos(a), r * Math.sin(a) * 0.8, r * Math.sin(a) * 0.6];
};
const spin = (et: number): Quaternion => { const h = -Math.PI * et / SPIN; return [Math.cos(h), 0, 0, Math.sin(h)]; };

/** The scene: in a streamed catalog Cassini's state is only resident around the playhead. */
function scene(resident?: { start: number; end: number }) {
  const u = new Universe();
  u.addBody(new Body({ name: 'Titan', radii: [2575, 2575, 2575], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: spin } }));
  u.addBody(new Body({ name: 'Cassini', trajectory: { stateAt: (et: number) => ({
    position: resident && !(et >= resident.start && et <= resident.end) ? [NaN, NaN, NaN] : cassini(et), velocity: [0, 0, 0] }) } }));
  return u;
}

/** The analysis worker: answers only for what the scope's working set furnishes. */
function worker(plan: StreamedAnalysisPlan, reference: Universe, scopes: string[]) {
  return (scope: StreamedScope): GeometrySearch => {
    scopes.push(scope.key);
    const furnished = plan.kernelsFor(scope.window).filter(k => k.kind === 'SPK');
    const covered = (et: number) => furnished.some(k => (k.coverage ?? []).some(([s, e]) => et >= s && et <= e));
    const toJ2000 = (et: number) => reference.frames.rotation('ECLIPJ2000', 'J2000', et)!;
    return {
      states: async (target: string, observer: string, ets: readonly number[]) => {
        expect([target, observer]).toEqual(['CASSINI', 'TITAN']);
        const out = new Float64Array(ets.length * 6).fill(NaN);
        ets.forEach((et, i) => {
          if (!covered(et)) return;
          const p = cassini(et), m = toJ2000(et);
          for (let k = 0; k < 3; k++) out[6 * i + k] = m[3 * k] * p[0] + m[3 * k + 1] * p[1] + m[3 * k + 2] * p[2];
        });
        return out;
      },
      rotations: async () => { throw new Error('Titan\'s catalog rotation needs no kernels'); },
      finish() {}, cancel() {},
    } as unknown as GeometrySearch;
  };
}

/** Reference: a scene holding every kernel, with the same genuine hole. */
function referenceHost(u: Universe): SiteAnalysisHost {
  const base = universeSiteAnalysis(u);
  return { geometry: (site, target, et) => inHole(et)
    ? { available: false, et, bodyName: 'Titan', targetName: target, reason: 'gap', message: 'hole' }
    : base.geometry(site, target, et) };
}

const WINDOW = { start: 150 * DAY, end: 450 * DAY };
async function run(host: SiteAnalysisHost, kind: string, params: Record<string, unknown>) {
  const search = new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: host });
  const r = await search.run({ id: 'q', kind, bodies: { target: 'Cassini' }, window: WINDOW, step: 600, params });
  if (!r.ok) throw new Error(r.fault.message);
  return r;
}
const times = (events: GeometryEvent[]) => events.flatMap(e => 'et' in e ? [e.et] : [e.start, e.end]);

describe('streamed surface-site analysis', () => {
  const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 250 * MB });
  const reference = scene();
  const site = surfaceSiteFromCoordinates(reference.getBody('Titan')!, 10, -45, 0, 'Titan site')!;
  const spiceName = (name: string) => name.toUpperCase();

  it('finds the same events and gaps as a scene with every kernel, across several working sets', async () => {
    for (const [kind, params] of [
      ['site-closest-approach', { site }],
      ['site-horizon', { site, condition: 'above' }],
      ['site-range', { site, relation: '<', distanceKm: 6000 }],
    ] as const) {
      const scopes: string[] = [];
      const streamed = streamedSiteSource(plan, worker(plan, reference, scopes), WINDOW, spiceName);
      // Playback has only one day resident, far from the window: it must not matter.
      const playback = scene({ start: 10 * DAY, end: 11 * DAY });
      const got = await run(sampledSiteAnalysis(playback, streamed.source), kind, params);
      const want = await run(referenceHost(reference), kind, params);
      expect(streamed.chunks).toBeGreaterThan(1);
      expect(new Set(scopes).size).toBeGreaterThan(1);
      expect(got.events.length).toBeGreaterThan(10);
      // Equal to within the 0.01 s refinement tolerance (J2000 samples vs the scene's ecliptic frame round differently).
      expect(times(got.events)).toEqual(times(want.events).map(t => expect.closeTo(t, 1)));
      // The hole stays a reported gap, at the same place.
      const gaps = got.faults?.filter(f => f.window).map(f => [f.window!.start, f.window!.end]) ?? [];
      expect(gaps).toEqual((want.faults ?? []).filter(f => f.window).map(f => [expect.closeTo(f.window!.start, 1), expect.closeTo(f.window!.end, 1)]));
      expect(gaps.some(([s, e]) => s <= HOLE.start + 600 && e >= HOLE.end - 600)).toBe(true);
    }
  });

  it('refines every bracket of a working set together, so round trips do not grow with the event count', async () => {
    const scopes: string[] = [];
    let batches = 0;
    const counting = (scope: StreamedScope) => {
      const s = worker(plan, reference, scopes)(scope);
      const states = s.states.bind(s);
      return Object.assign(s, { states: (...a: Parameters<typeof states>) => { batches++; return states(...a); } });
    };
    const streamed = streamedSiteSource(plan, counting, WINDOW, spiceName);
    const r = await run(sampledSiteAnalysis(scene({ start: 10 * DAY, end: 11 * DAY }), streamed.source), 'site-horizon', { site, condition: 'above' });
    const crossings = r.events.length * 2;
    const surveyBatches = Math.ceil((WINDOW.end - WINDOW.start) / 600 / 512);
    // One at a time, each crossing would take ~25 round trips of its own (~5,000 here).
    // Together, refinement costs about one round trip per iteration per working set.
    expect(crossings).toBeGreaterThan(150);
    expect(batches - surveyBatches).toBeLessThan(streamed.chunks * 60);
    // Working sets are opened per batch and chunk, never per bracket.
    expect(scopes.length).toBeLessThan(batches + streamed.chunks * 60);
  });

  it('refuses up front a window whose survey would exceed the budget, with a step that fits', async () => {
    const search = new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: referenceHost(reference) });
    const mission = { start: 0, end: 13 * 365.25 * DAY };
    const r = await search.run({ id: 'q', kind: 'site-closest-approach', bodies: { target: 'Cassini' }, window: mission, step: 60, params: { site } });
    expect(r).toMatchObject({ ok: false, fault: { code: 'invalid-params', message: expect.stringMatching(/about 6,8\d\d,\d{3} samples.*Use a step of 1,200 s or more/) } });
  });

  // A reproducible benchmark (COSMOLABE_BENCH=1): a 13-year mission of 100-day
  // SPKs, a coarse mission-wide pass at the recommended step, and a multi-chunk
  // search at a fine step. Reports samples, worker batches, working sets opened
  // and elapsed time to bench-streamed-site.json; the synthetic worker answers
  // at once, so the time is this code's own cost, not kernel I/O.
  it.runIf(process.env.COSMOLABE_BENCH)('benchmark: mission-wide coarse pass and multi-chunk fine search', async () => {
    const YEARS = 13, span = YEARS * 365.25 * DAY;
    const kernels: ManifestKernel[] = [
      { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
      { order: 1, name: 'titan.tpc', url: 'titan.tpc', kind: 'PCK', residency: 'baseline', bytes: 1 },
    ];
    for (let i = 0; i * 100 * DAY < span; i++) kernels.push({ order: kernels.length, name: `cas${i}.bsp`, url: `cas${i}.bsp`, kind: 'SPK', residency: 'temporal', bytes: 100 * MB, coverage: [[i * 100 * DAY, (i + 1) * 100 * DAY]] });
    const mission = new StreamedAnalysisPlan(parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'cassini.json', kernels }), 'http://x/m.json', { budgetBytes: 400 * MB });
    const results: Record<string, unknown>[] = [];
    for (const [label, window, step] of [
      ['mission-wide coarse pass', { start: 0, end: span }, recommendedSurveyStep({ start: 0, end: span })],
      ['multi-chunk fine search', { start: 150 * DAY, end: 1150 * DAY }, 300],
    ] as const) {
      const scopes: string[] = [];
      let batches = 0;
      const counting = (scope: StreamedScope) => {
        const s = worker(mission, reference, scopes)(scope);
        const states = s.states.bind(s);
        return Object.assign(s, { states: (...a: Parameters<typeof states>) => { batches++; return states(...a); } });
      };
      const streamed = streamedSiteSource(mission, counting, window, spiceName);
      const host = sampledSiteAnalysis(scene({ start: 10 * DAY, end: 11 * DAY }), streamed.source);
      const search = new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: host });
      const t0 = performance.now();
      const r = await search.run({ id: 'q', kind: 'site-horizon', bodies: { target: 'Cassini' }, window, step, params: { site, condition: 'above' } });
      const elapsedS = (performance.now() - t0) / 1000;
      if (!r.ok) throw new Error(r.fault.message);
      results.push({ label, days: (window.end - window.start) / DAY, step, samples: estimateSurveySamples(window, step), chunks: streamed.chunks, events: r.events.length, batches, workingSetsOpened: scopes.length, elapsedS: +elapsedS.toFixed(2), complete: !r.faults?.length });
    }
    writeFileSync('bench-streamed-site.json', JSON.stringify(results, null, 2));
    // A budget pre-flight never trips at the recommended step, and nothing is left unsearched.
    expect(results.every(x => x.complete)).toBe(true);
  }, 600_000);

  it('gives the same result whatever playback has resident', async () => {
    const results = [];
    for (const resident of [{ start: 10 * DAY, end: 11 * DAY }, { start: 200 * DAY, end: 201 * DAY }, undefined]) {
      const streamed = streamedSiteSource(plan, worker(plan, reference, []), WINDOW, spiceName);
      results.push(times((await run(sampledSiteAnalysis(scene(resident), streamed.source), 'site-closest-approach', { site })).events));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it('samples the elevation profile in the worker with the Point Probe values', async () => {
    const elevation = streamedSiteElevation(scene({ start: 0, end: 1 }), site, 'Cassini');
    if ('unavailable' in elevation) throw new Error(elevation.unavailable);
    expect(elevation.rotationFrame).toBeNull();
    const scopes: string[] = [];
    const search = worker(plan, reference, scopes);
    const fake = { runScoped: async (scope: StreamedScope, _s: AbortSignal, f: (s: GeometrySearch) => Promise<unknown>) => f(search(scope)) };
    const sampler = new StreamedProfileSampler(plan, fake as never);
    const window = { start: 380 * DAY, end: 410 * DAY };
    let series = sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, window, 200, elevation);
    for (let i = 0; i < 50 && series.progress < 1; i++) {
      await new Promise(r => setTimeout(r, 0));
      series = sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, window, 200, elevation);
    }
    expect(series.progress).toBe(1);
    series.ets.forEach((et, i) => {
      const v = series.values[i];
      if (inHole(et)) { expect(v).toBeNull(); return; }
      const g = surfacePointTargetGeometry(reference, site, 'Cassini', et);
      expect(g.available).toBe(true);
      if (g.available) expect(v).toBeCloseTo(g.elevationDeg, 6);
    });
  });
});
