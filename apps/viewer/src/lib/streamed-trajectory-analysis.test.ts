import { describe, expect, it } from 'vitest';
import { findTrajectoryExtrema, type TrajectoryAnalysisProvider, type TrajectoryExtremaQuery } from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { streamedTrajectoryStates } from './streamed-trajectory-analysis';

// #338: the same height solver over a streamed catalog's manifest working sets
// gives the eager answer, chunk by chunk, wherever playback is resident.
const DAY = 86_400;
const MB = 1024 * 1024;

/** Ten 100-day SPKs of 100 MB each: a 250 MB budget forces several working sets. */
function manifest() {
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
    { order: 1, name: 'scene.tpc', url: 'scene.tpc', kind: 'PCK', residency: 'baseline', bytes: 1 },
  ];
  for (let i = 0; i < 10; i++)
    kernels.push({ order: kernels.length, name: `s${i}.bsp`, url: `s${i}.bsp`, kind: 'SPK', residency: 'temporal', bytes: 100 * MB, coverage: [[i * 100 * DAY, (i + 1) * 100 * DAY]] });
  return parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels });
}

// A vehicle on a 10-day elliptical orbit about a body rotating once a day.
const orbit = (et: number) => { const a = 2 * Math.PI * et / (10 * DAY), r = 2000 + 300 * Math.cos(a); return [r * Math.cos(a), r * Math.sin(a), 50 * Math.sin(3 * a)] as const; };
const spin = (et: number) => { const w = 2 * Math.PI * et / DAY, c = Math.cos(w), s = Math.sin(w); return [c, s, 0, -s, c, 0, 0, 0, 1]; };
// Days 250 to 262 are a genuine gap in every kernel.
const gap = (et: number) => et > 250 * DAY && et < 262 * DAY;

/** The worker only answers inside the working set it was scoped to: no resident pool to lean on. */
function worker(log: StreamedScope[]) {
  return (scope: StreamedScope): GeometrySearch => {
    log.push(scope);
    const covered = (et: number) => et >= scope.window.start && et <= scope.window.end && !gap(et);
    return {
      states: async (_t: string, _o: string, ets: readonly number[]) => {
        const out = new Float64Array(ets.length * 6).fill(NaN);
        ets.forEach((et, i) => { if (covered(et)) out.set(orbit(et), i * 6); });
        return out;
      },
      // The furnished kernels' own SPK coverage, inside this working set only.
      spkCoverage: async () => [scope.window.start, Math.min(scope.window.end, 250 * DAY), Math.max(scope.window.start, 262 * DAY), scope.window.end].filter((_, i, a) => i % 2 === 1 || a[i + 1] >= a[i]),
      rotations: async (_f: string, _to: string, ets: readonly number[]) => {
        const out = new Float64Array(ets.length * 9).fill(NaN);
        ets.forEach((et, i) => out.set(spin(et), i * 9));
        return out;
      },
      finish: () => {}, cancel: () => {},
    } as unknown as GeometrySearch;
  };
}
const eager = (): TrajectoryAnalysisProvider => ({ activities: [], revision: () => 1, source: () => ({ id: 'spk', revision: null, classification: 'unknown' }),
  position: (_o, et) => {
    if (gap(et)) return null;
    const p = orbit(et), m = spin(et);
    return [m[0] * p[0] + m[1] * p[1] + m[2] * p[2], m[3] * p[0] + m[4] * p[1] + m[5] * p[2], m[6] * p[0] + m[7] * p[1] + m[8] * p[2]];
  } });

describe('streamed trajectory height analysis', () => {
  const window = { start: 180 * DAY, end: 330 * DAY };
  const query = (patch: Partial<TrajectoryExtremaQuery>): TrajectoryExtremaQuery => ({ objects: ['Probe'], body: 'Planet', frame: 'IAU_PLANET', metric: 'radialHeightAboveReferenceSphere', extremum: 'maximum',
    reference: { kind: 'sphere', radiusKm: 1000 }, scope: { kind: 'windows', windows: [window] }, stepSeconds: 600, sampling: 'fixed', timeToleranceSeconds: .01, ...patch });
  const streamedProvider = (log: StreamedScope[]) => {
    const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 250 * MB });
    const states = streamedTrajectoryStates(plan, worker(log), window, name => name.toUpperCase());
    const provider: TrajectoryAnalysisProvider = { ...eager(), position: (o, et, b, f) => states.positions(o, [et], b, f).then(r => r[0]), positions: (o, ets, b, f) => states.positions(o, ets, b, f) };
    return { provider, states };
  };

  it.each([
    ['highest', {}],
    ['local peaks', { find: 'local' as const }],
    ['spans above', { find: 'above' as const, thresholdKm: 1250 }],
    ['spans below', { find: 'below' as const, extremum: 'minimum' as const, thresholdKm: 800 }],
  ])('matches the eager answer for %s across several working sets and a genuine gap', async (_name, patch) => {
    const log: StreamedScope[] = [];
    const { provider, states } = streamedProvider(log);
    expect(states.chunks).toBeGreaterThan(1);
    const [a, b] = [await findTrajectoryExtrema(query(patch), eager()), await findTrajectoryExtrema(query(patch), provider)];
    expect(b.status).toBe(a.status);
    expect(b.status).toBe('partial');
    expect(b.results.map(r => [r.et, r.value])).toEqual(a.results.map(r => [r.et, r.value]));
    expect(b.intervals?.map(s => [s.start, s.end, s.coverage, s.partialReasons])).toEqual(a.intervals?.map(s => [s.start, s.end, s.coverage, s.partialReasons]));
    // Reads went to more than one manifest working set, each scoped to its own chunk.
    expect(new Set(log.map(s => s.key)).size).toBeGreaterThan(1);
  });

  it('splits spans at the gap rather than bridging it', async () => {
    const { provider } = streamedProvider([]);
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1250 }), provider);
    expect(r.intervals!.some(s => s.endBoundary.kind === 'data-gap' && Math.abs(s.end - 250 * DAY) < 700)).toBe(true);
    expect(r.intervals!.every(s => s.end <= 250 * DAY + 1 || s.start >= 262 * DAY - 1)).toBe(true);
  });

  it('cancels its worker reads', async () => {
    const { states } = streamedProvider([]);
    states.cancel();
    await expect(states.positions('Probe', [200 * DAY], 'Planet', 'IAU_PLANET')).rejects.toThrow(/cancelled/);
  });
});

describe('streamed coverage: a known gap narrower than the sampling step', () => {
  // 600 s steps; the kernels have no data for 200 s around day 200.5.
  const g0 = 200.5 * DAY - 100, g1 = 200.5 * DAY + 100;
  const inGap = (et: number) => et > g0 && et < g1;
  // Offset so the 600 s grid straddles the gap without landing in it.
  const window = { start: 199 * DAY + 300, end: 202 * DAY + 300 };
  const declared = [{ start: window.start, end: g0 }, { start: g1, end: window.end }];
  const query: TrajectoryExtremaQuery = { objects: ['Probe'], body: 'Planet', frame: 'IAU_PLANET', metric: 'radialHeightAboveReferenceSphere', extremum: 'minimum',
    find: 'below', thresholdKm: 2000, reference: { kind: 'sphere', radiusKm: 1000 }, scope: { kind: 'windows', windows: [window] }, stepSeconds: 600, sampling: 'fixed', timeToleranceSeconds: .01 };
  const position = (et: number) => { if (inGap(et)) return null; const p = orbit(et), m = spin(et); return [m[0] * p[0] + m[1] * p[1] + m[2] * p[2], m[3] * p[0] + m[4] * p[1] + m[5] * p[2], m[6] * p[0] + m[7] * p[1] + m[8] * p[2]] as const; };
  it('splits spans at the declared gap in both paths, even when no sample falls inside it', async () => {
    const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 250 * MB });
    const search = (scope: StreamedScope) => ({
      states: async (_t: string, _o: string, ets: readonly number[]) => { const out = new Float64Array(ets.length * 6).fill(NaN); ets.forEach((et, i) => { if (!inGap(et)) out.set(orbit(et), i * 6); }); return out; },
      rotations: async (_f: string, _to: string, ets: readonly number[]) => { const out = new Float64Array(ets.length * 9); ets.forEach((et, i) => out.set(spin(et), i * 9)); return out; },
      spkCoverage: async () => declared.flatMap(w => [Math.max(w.start, scope.window.start), Math.min(w.end, scope.window.end)]).filter((_, i, a) => i % 2 || a[i] <= a[i + 1]),
      finish: () => {}, cancel: () => {},
    }) as unknown as GeometrySearch;
    const states = streamedTrajectoryStates(plan, search, window, name => name);
    const known = await states.coverage('Probe');
    expect(known).toEqual(declared);
    const eagerProvider: TrajectoryAnalysisProvider = { ...eager(), position: (_o, et) => position(et), coverage: () => declared };
    const streamedProvider: TrajectoryAnalysisProvider = { ...eager(), coverage: () => known, position: (o, et, b, f) => states.positions(o, [et], b, f).then(r => r[0]), positions: (o, ets, b, f) => states.positions(o, ets, b, f) };
    const [a, b] = [await findTrajectoryExtrema(query, eagerProvider), await findTrajectoryExtrema(query, streamedProvider)];
    expect(b.intervals!.map(s => [s.start, s.end, s.startBoundary.kind, s.endBoundary.kind])).toEqual(a.intervals!.map(s => [s.start, s.end, s.startBoundary.kind, s.endBoundary.kind]));
    expect(b.intervals!.some(s => s.end === g0 && s.endBoundary.kind === 'data-gap')).toBe(true);
    expect(b.intervals!.some(s => s.start === g1 && s.startBoundary.kind === 'data-gap')).toBe(true);
    expect(b.intervals!.every(s => s.end <= g0 || s.start >= g1)).toBe(true);
    // Without the declared coverage the same sub-step gap would be bridged: coverage is what prevents it.
    const bridged = await findTrajectoryExtrema(query, { ...eagerProvider, coverage: undefined });
    expect(bridged.intervals!.some(s => s.start < g0 && s.end > g1)).toBe(true);
  });
});
