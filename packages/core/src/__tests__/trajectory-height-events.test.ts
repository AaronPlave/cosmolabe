import { describe, expect, it } from 'vitest';
import { findTrajectoryExtrema, trajectoryIntervalEvent, validateTrajectoryExtremaQuery, type TrajectoryAnalysisProvider, type TrajectoryExtremaQuery } from '../geometry/trajectory-extrema.js';
import { HEIGHT_FIND_MODES, heightFindMode } from '../geometry/events/kinds/trajectory-extremum.js';
import type { MissionActivity } from '../MissionActivity.js';

// #338: local extrema and above/below threshold spans on synthetic trajectories.
// Heights are radial above a 10 km sphere, so position x = 10 + h(t).
const query = (patch: Partial<TrajectoryExtremaQuery> = {}): TrajectoryExtremaQuery => ({ objects: ['drone'], body: 'Moon', frame: 'MOON_ME_DE421',
  metric: 'radialHeightAboveReferenceSphere', extremum: 'maximum', reference: { kind: 'sphere', radiusKm: 10 },
  scope: { kind: 'windows', windows: [{ start: 0, end: 400 }] }, stepSeconds: 1, sampling: 'fixed', timeToleranceSeconds: 1e-4, ...patch });
function heights(h: (et: number) => number | null, patch: Partial<TrajectoryAnalysisProvider> = {}): TrajectoryAnalysisProvider {
  return { activities: [], revision: () => 1, source: () => ({ id: 'fixture', revision: 'v1', classification: 'synthetic' }),
    position: (_, et) => { const value = h(et); return value === null ? null : [10 + value, 0, 0]; }, ...patch };
}
const gaussians = (peaks: readonly (readonly [number, number, number])[]) => (t: number) => peaks.reduce((sum, [c, a, w]) => sum + a * Math.exp(-(((t - c) / w) ** 2)), 0);
const wave = (t: number) => 2 + Math.cos(2 * Math.PI * t / 100);
// cos(2πt/100) > 1/2 for |t - 100k| < 100/6.
const sixth = 100 / 6;

describe('all local height extrema', () => {
  const multipeak = gaussians([[50, 3, 5], [130, 1.5, 5], [260, 2.2, 5], [300, .8, 5]]);
  it('returns every bracketed peak in time order, refined, not only the best', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'local' }), heights(multipeak));
    expect(r.status).toBe('complete');
    expect(r.results.map(x => x.candidate)).toEqual(['local', 'local', 'local', 'local']);
    expect(r.results.map(x => x.et)).toEqual([50, 130, 260, 300].map(c => expect.closeTo(c, 3)));
    expect(r.results.map(x => x.value)).toEqual([3, 1.5, 2.2, .8].map(a => expect.closeTo(a, 6)));
    expect(new Set(r.results.map(x => x.id)).size).toBe(4);
    // Highest is unchanged: one best candidate.
    const best = await findTrajectoryExtrema(query(), heights(multipeak));
    expect(best.results).toHaveLength(1);
    expect(best.results[0]).toMatchObject({ et: expect.closeTo(50, 3) });
    expect(best.results[0].candidate).toBeUndefined();
  });
  it('filters peaks strictly above a threshold without turning them into spans', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'local', thresholdKm: 1.5 }), heights(multipeak));
    expect(r.results.map(x => Math.round(x.et))).toEqual([50, 260]);
    expect(r.intervals).toBeUndefined();
    const none = await findTrajectoryExtrema(query({ find: 'local', thresholdKm: 5 }), heights(multipeak));
    expect(none).toMatchObject({ status: 'complete', results: [] });
  });
  it('finds valleys, and never reports window endpoints as local extrema', async () => {
    const valleys = await findTrajectoryExtrema(query({ find: 'local', extremum: 'minimum' }), heights(wave));
    expect(valleys.results.map(x => x.et)).toEqual([50, 150, 250, 350].map(c => expect.closeTo(c, 3)));
    expect(valleys.results.every(x => Math.abs(x.value - 1) < 1e-8 && x.extremum === 'minimum')).toBe(true);
    // The window starts and ends on a crest; only the interior crests are local peaks.
    const peaks = await findTrajectoryExtrema(query({ find: 'local' }), heights(wave));
    expect(peaks.results.map(x => Math.round(x.et))).toEqual([100, 200, 300]);
    const below = await findTrajectoryExtrema(query({ find: 'local', extremum: 'minimum', thresholdKm: 1.5 }), heights(t => wave(t) + t / 400));
    expect(below.results.map(x => Math.round(x.et / 100))).toEqual([0, 1]);
  });
  it('does not report arithmetic noise on a flat stretch as peaks', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'local' }), heights(t => 2 + 1e-15 * Math.sin(7 * t)));
    expect(r).toMatchObject({ status: 'complete', results: [] });
  });
  it('resolves clustered peaks a few steps apart but documents peaks within one step', async () => {
    const clustered = gaussians([[200, 2, 1], [203, 2.1, 1]]);
    const r = await findTrajectoryExtrema(query({ find: 'local' }), heights(clustered));
    expect(r.results).toHaveLength(2);
    expect(r.results.map(x => x.et)).toEqual([expect.closeTo(200, 1), expect.closeTo(203, 1)]);
    // Two narrow peaks inside one sampling step: a sampling limitation, stated in limits.
    const narrow = gaussians([[200.3, 2, .15], [200.7, 2.1, .15]]);
    const coarse = await findTrajectoryExtrema(query({ find: 'local' }), heights(narrow));
    expect(coarse.results.length).toBeLessThan(2);
    expect(coarse.results[0]?.method.limits ?? '').toMatch(/within one sampling step|inside one sampling step/i);
    const fine = await findTrajectoryExtrema(query({ find: 'local', stepSeconds: .05, scope: { kind: 'windows', windows: [{ start: 199, end: 202 }] } }), heights(narrow));
    expect(fine.results.map(x => x.et)).toEqual([expect.closeTo(200.3, 2), expect.closeTo(200.7, 2)]);
  });
});

describe('above/below height threshold spans', () => {
  it('returns every span above a threshold with refined crossings, duration and peak', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(wave));
    expect(r.status).toBe('complete');
    expect(r.results).toEqual([]);
    const spans = r.intervals!;
    expect(spans.map(s => [s.start, s.end])).toEqual([
      [0, expect.closeTo(sixth, 3)],
      ...[100, 200, 300].map(c => [expect.closeTo(c - sixth, 3), expect.closeTo(c + sixth, 3)]),
      [expect.closeTo(400 - sixth, 3), 400],
    ]);
    expect(spans[0].startBoundary).toMatchObject({ kind: 'window-edge', bracketSeconds: null });
    expect(spans[0].endBoundary.kind).toBe('crossing');
    expect(spans[4].endBoundary.kind).toBe('window-edge');
    for (const s of spans.slice(1, 4)) {
      expect(s).toMatchObject({ kind: 'interval', condition: 'above', thresholdKm: 2.5, coverage: 'sampled-complete', units: 'km' });
      expect(s.durationSeconds).toBeCloseTo(2 * sixth, 3);
      expect(s.extreme).toMatchObject({ kind: 'maximum', value: expect.closeTo(3, 8), et: expect.closeTo(Math.round(s.start + sixth), 3) });
      // Endpoints are verified inside; the true crossing lies within the bracket outside them.
      expect(wave(s.start)).toBeGreaterThan(2.5);
      expect(wave(s.end)).toBeGreaterThan(2.5);
      expect(s.startBoundary.bracketSeconds).toBeLessThanOrEqual(1e-4);
      expect(s.startUtc).toMatch(/^2000-01-01T/);
    }
  });
  it('returns spans below a threshold with their lowest height', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'below', extremum: 'minimum', thresholdKm: 1.5 }), heights(wave));
    expect(r.intervals!.map(s => (s.start + s.end) / 2)).toEqual([50, 150, 250, 350].map(c => expect.closeTo(c, 3)));
    expect(r.intervals!.every(s => s.condition === 'below' && s.extreme?.kind === 'minimum' && Math.abs(s.extreme.value - 1) < 1e-8)).toBe(true);
  });
  it('finds a short excursion that begins and ends between two samples', async () => {
    const blip = gaussians([[123.4, 1, .3]]);
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: .5 }), heights(blip));
    expect(r.intervals).toHaveLength(1);
    const half = .3 * Math.sqrt(Math.log(2));
    expect(r.intervals![0]).toMatchObject({ start: expect.closeTo(123.4 - half, 3), end: expect.closeTo(123.4 + half, 3), extreme: { value: expect.closeTo(1, 6) } });
  });
  it('splits a span at a dip that crosses between two samples', async () => {
    const dip = (t: number) => 3 - 2 * Math.exp(-(((t - 200.5) / .3) ** 2));
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2 }), heights(dip));
    expect(r.intervals!.map(s => [s.start, s.end])).toEqual([[0, expect.closeTo(200.5 - .3 * Math.sqrt(Math.log(2)), 3)], [expect.closeTo(200.5 + .3 * Math.sqrt(Math.log(2)), 3), 400]]);
  });
  it('reports an exact touch as an instant, not an interval, and does not bridge it', async () => {
    const crests = (t: number) => 3 - Math.min(2, ...[100, 200, 300].map(c => ((t - c) / 10) ** 2));
    const above = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 3 }), heights(crests));
    expect(above.intervals!.map(s => [s.kind, s.start, s.end])).toEqual([['touch', 100, 100], ['touch', 200, 200], ['touch', 300, 300]]);
    expect(above.intervals![0]).toMatchObject({ durationSeconds: 0, startBoundary: { kind: 'touch' }, endBoundary: { kind: 'touch' } });
    const below = await findTrajectoryExtrema(query({ find: 'below', extremum: 'minimum', thresholdKm: 3 }), heights(crests));
    const spans = below.intervals!.filter(s => s.kind === 'interval');
    expect(below.intervals!.filter(s => s.kind === 'touch').map(s => s.start)).toEqual([100, 200, 300]);
    expect(spans.map(s => [s.start, s.end])).toEqual([[0, expect.closeTo(100, 3)], [expect.closeTo(100, 3), expect.closeTo(200, 3)], [expect.closeTo(200, 3), expect.closeTo(300, 3)], [expect.closeTo(300, 3), 400]]);
    expect(spans.every(s => s.end < 100 || s.start > 100)).toBe(true);
    // Equality without either side satisfying the condition elsewhere: crossings, not touches.
    const ramp = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2, scope: { kind: 'windows', windows: [{ start: 0, end: 4 }] } }), heights(t => t));
    expect(ramp.intervals!.map(s => [s.kind, s.startBoundary.kind])).toEqual([['interval', 'crossing']]);
    expect(ramp.intervals![0].start).toBeCloseTo(2, 3);
  });
  it('never bridges missing state: gaps split spans and mark them partial', async () => {
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(t => t > 90.5 && t < 109.5 ? null : wave(t)));
    expect(r.status).toBe('partial');
    expect(r.faults).toEqual([expect.objectContaining({ code: 'unavailable' })]);
    const around = r.intervals!.filter(s => s.end > 80 && s.start < 120);
    expect(around).toHaveLength(2);
    expect(around[0]).toMatchObject({ start: expect.closeTo(100 - sixth, 3), end: expect.closeTo(90.5, 3), endBoundary: { kind: 'data-gap' }, coverage: 'partial' });
    expect(around[1]).toMatchObject({ start: expect.closeTo(109.5, 3), end: expect.closeTo(100 + sixth, 3), startBoundary: { kind: 'data-gap' }, coverage: 'partial' });
    expect(r.intervals!.filter(s => s.start > 150 && s.end < 250)).toMatchObject([{ coverage: 'sampled-complete' }]);
  });
  it('splits at declared coverage gaps and at physical terrain gaps', async () => {
    const declared = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(wave, { coverage: () => [{ start: 0, end: 95 }, { start: 105, end: 400 }] }));
    const around = declared.intervals!.filter(s => s.end > 80 && s.start < 120);
    expect(around.map(s => [s.start, s.end, s.startBoundary.kind, s.endBoundary.kind])).toEqual([
      [expect.closeTo(100 - sixth, 3), 95, 'crossing', 'data-gap'], [105, expect.closeTo(100 + sixth, 3), 'data-gap', 'crossing']]);
    expect(declared.intervals![0].completeness).toMatchObject({ temporal: 'partial', maximumGapSeconds: 10 });
    // A terrain source that has no cell under the vehicle is a gap, not clearance.
    const terrain = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1.5, metric: 'heightAbovePhysicalTerrain', terrain: { id: 'grid', revision: 'v1' } }),
      heights(wave, { terrain: async p => { const et = (p[0] - 10); return et > 2.9 ? null : { heightKm: 1, sourceUncertaintyKm: .01 }; } }));
    expect(terrain.status).toBe('partial');
    expect(terrain.intervals!.every(s => s.coverage === 'partial' || (s.startBoundary.kind !== 'data-gap' && s.endBoundary.kind !== 'data-gap'))).toBe(true);
    expect(terrain.intervals!.some(s => s.endBoundary.kind === 'data-gap')).toBe(true);
    expect(terrain.intervals![0].terrain).toMatchObject({ id: 'grid', revision: 'v1', sourceUncertaintyKm: .01 });
  });
  it('reports an empty answer as complete when the condition never holds', async () => {
    expect(await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 10 }), heights(wave))).toMatchObject({ status: 'complete', results: [], intervals: [] });
    expect(await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1 }), heights(() => null))).toMatchObject({ status: 'unavailable', intervals: [] });
  });
  it('bounds day, month and year windows and keeps budget stops partial', async () => {
    for (const duration of [86400, 30 * 86400, 365 * 86400]) {
      const daily = (t: number) => 2 + Math.cos(2 * Math.PI * t / 86400);
      const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, sampling: 'adaptive', stepSeconds: 60, timeToleranceSeconds: .01, maxEvaluations: 200000, scope: { kind: 'windows', windows: [{ start: 0, end: duration }] } }), heights(daily, { period: () => 86400 }));
      expect(r.status).toBe('complete');
      expect(r.intervals!.length).toBe(Math.round(duration / 86400) + 1);
      for (const s of r.intervals!.filter(s => s.startBoundary.kind === 'crossing' && s.endBoundary.kind === 'crossing'))
        expect(s.durationSeconds).toBeCloseTo(86400 / 3, 1);
      // Adaptive sampling keeps a year-long search far inside the allowance.
      expect(r.intervals![0].method.evaluations).toBeLessThan(50000);
    }
    const limited = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, stepSeconds: 60, maxEvaluations: 300, scope: { kind: 'windows', windows: [{ start: 0, end: 30 * 86400 }] } }), heights(t => 2 + Math.cos(2 * Math.PI * t / 86400)));
    expect(limited.status).toBe('partial');
    expect(limited.faults).toEqual([expect.objectContaining({ code: 'budget' })]);
    expect(limited.intervals!.every(s => s.completeness?.numerical === 'budget-limited')).toBe(true);
    expect(limited.intervals!.filter(s => [s.startBoundary.kind, s.endBoundary.kind].includes('budget')).every(s => s.coverage === 'partial')).toBe(true);
  });
  it('honours cancellation and source revisions', async () => {
    const controller = new AbortController();
    let calls = 0;
    const cancelled = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(t => { if (++calls === 50) controller.abort(); return wave(t); }), { signal: controller.signal });
    expect(cancelled).toMatchObject({ status: 'cancelled', results: [], intervals: [] });
    let revision = 1;
    const stale = await findTrajectoryExtrema(query({ find: 'local' }), heights(t => { if (t > 200) revision = 2; return wave(t); }, { revision: () => revision }));
    expect(stale).toMatchObject({ status: 'stale', results: [] });
  });
  it('keeps object and activity identity on each span', async () => {
    const activities = [{ id: 'hop-1', name: 'Hop 1', vehicle: 'drone', body: 'Moon', kind: 'hop', start: 0, end: 150 }, { id: 'hop-2', name: 'Hop 2', vehicle: 'drone', body: 'Moon', kind: 'hop', start: 180, end: 400 }] as unknown as MissionActivity[];
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, scope: { kind: 'activities' } }), heights(wave, { activities }));
    expect(r.intervals!.map(s => [s.activityId, s.activityName])).toEqual([['hop-1', 'Hop 1'], ['hop-1', 'Hop 1'], ['hop-2', 'Hop 2'], ['hop-2', 'Hop 2'], ['hop-2', 'Hop 2']]);
    // A span cut by the activity end is clipped at a window edge, not extended past it.
    expect(r.intervals![1]).toMatchObject({ end: expect.closeTo(100 + sixth, 3) });
    expect(r.intervals![2]).toMatchObject({ start: expect.closeTo(200 - sixth, 3), window: { start: 180, end: 400 } });
  });
});

describe('review: budget, plateaus, scope and batched states', () => {
  it('marks a budget-coarsened whole-window span partial instead of complete', async () => {
    // Height stays above 2 except one 1 s dip at 37 s that a 5-sample grid cannot see.
    const dip = (t: number) => 3 - 2 * Math.exp(-(((t - 37) / .4) ** 2));
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2, maxEvaluations: 5, scope: { kind: 'windows', windows: [{ start: 0, end: 100 }] } }), heights(dip));
    expect(r.status).toBe('partial');
    expect(r.faults).toEqual([expect.objectContaining({ code: 'budget' })]);
    expect(r.intervals).toHaveLength(1);
    expect(r.intervals![0]).toMatchObject({ start: 0, end: 100, startBoundary: { kind: 'window-edge' }, endBoundary: { kind: 'window-edge' },
      coverage: 'partial', partialReasons: ['undersampled'], completeness: { numerical: 'budget-limited' } });
    // With the budget it asks for, the same search finds the dip and splits the span.
    const full = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2, scope: { kind: 'windows', windows: [{ start: 0, end: 100 }] } }), heights(dip));
    expect(full.intervals!.map(s => s.coverage)).toEqual(['sampled-complete', 'sampled-complete']);
  });
  it('keeps independent verified spans complete when the budget runs out elsewhere', async () => {
    // Two windows: the first is fully sampled; the second exhausts the budget.
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, maxEvaluations: 900, scope: { kind: 'windows', windows: [{ start: 0, end: 200 }, { start: 1000, end: 3000 }] } }), heights(wave));
    expect(r.status).toBe('partial');
    const first = r.intervals!.filter(s => s.window.start === 0 && s.startBoundary.kind === 'crossing' && s.endBoundary.kind === 'crossing');
    expect(first.length).toBeGreaterThan(0);
    expect(first.every(s => s.coverage === 'sampled-complete' && s.completeness?.numerical === 'complete')).toBe(true);
    expect(r.searches!.map(s => [s.window.start, s.coverage])).toEqual([[0, 'sampled-complete'], [1000, 'partial']]);
  });
  it('treats a threshold plateau as neither spans nor touches, and keeps isolated touches and crossings distinct', async () => {
    const parked = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2 }), heights(() => 2));
    expect(parked).toMatchObject({ status: 'complete', intervals: [] });
    const below = await findTrajectoryExtrema(query({ find: 'below', extremum: 'minimum', thresholdKm: 2 }), heights(() => 2));
    expect(below).toMatchObject({ status: 'complete', intervals: [] });
    // A ramp that pauses exactly at the threshold, then keeps climbing: one crossing, no touches.
    const pause = (t: number) => t < 100 ? 1 + t / 100 : t < 200 ? 2 : 2 + (t - 200) / 100;
    const ramp = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2 }), heights(pause));
    expect(ramp.intervals!.map(s => [s.kind, s.startBoundary.kind, s.endBoundary.kind])).toEqual([['interval', 'crossing', 'window-edge']]);
    expect(ramp.intervals![0].start).toBeCloseTo(200, 3);
    // Equality exactly at a window edge is not a touch.
    const edge = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 3, scope: { kind: 'windows', windows: [{ start: 100, end: 150 }] } }), heights(wave));
    expect(edge.intervals).toEqual([]);
  });
  it('reports the searched scope independently of how many events it produced', async () => {
    const peaks = await findTrajectoryExtrema(query({ find: 'local', scope: { kind: 'windows', windows: [{ start: 0, end: 400 }, { start: 1000, end: 1010 }] } }), heights(t => t < 500 ? wave(t) : 2));
    expect(peaks.results).toHaveLength(3);
    expect(peaks.searches!.map(s => [s.window.start, s.coverage, s.matches])).toEqual([[0, 'sampled-complete', 3], [1000, 'sampled-complete', 0]]);
    const none = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 9 }), heights(wave));
    expect(none.searches).toEqual([expect.objectContaining({ coverage: 'sampled-complete', matches: 0 })]);
  });
  it('gives the same answers from batched asynchronous states as from synchronous ones', async () => {
    const sync = heights(wave);
    const batches: number[] = [];
    const batched = heights(wave, {
      position: async (_object, et) => sync.position('drone', et, 'Moon', 'MOON_ME_DE421'),
      positions: async (_object, ets) => { batches.push(ets.length); return ets.map(et => sync.position('drone', et, 'Moon', 'MOON_ME_DE421') as readonly [number, number, number]); },
    });
    for (const patch of [{ find: 'above' as const, thresholdKm: 2.5 }, { find: 'local' as const }, {}]) {
      const a = await findTrajectoryExtrema(query(patch), sync), b = await findTrajectoryExtrema(query(patch), batched);
      expect(b.results.map(r => [r.et, r.value])).toEqual(a.results.map(r => [r.et, r.value]));
      expect(b.intervals?.map(s => [s.start, s.end])).toEqual(a.intervals?.map(s => [s.start, s.end]));
    }
    expect(Math.max(...batches)).toBeGreaterThan(100);
  });
  it('stays linear and cancellable across many spans', async () => {
    const fast = (t: number) => 2 + Math.cos(2 * Math.PI * t / 20);
    const started = performance.now();
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, stepSeconds: 1, maxEvaluations: 200000, scope: { kind: 'windows', windows: [{ start: 0, end: 20000 }] } }), heights(fast));
    expect(r.intervals!.length).toBe(1001);
    expect(performance.now() - started).toBeLessThan(5000);
    const controller = new AbortController();
    let calls = 0;
    const cancelled = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, scope: { kind: 'windows', windows: [{ start: 0, end: 20000 }] } }), heights(t => { if (++calls === 30000) controller.abort(); return fast(t); }), { signal: controller.signal });
    expect(cancelled).toMatchObject({ status: 'cancelled', intervals: [], searches: [] });
  });
});

describe('re-review: shared coverage edges and budget-limited sweeps', () => {
  it('treats touching coverage windows as one stretch, with no false budget boundary at the seam', async () => {
    // Two catalog arcs share the 100 s endpoint, at a crest; a span runs right across it.
    const adjacent = heights(wave, { coverage: () => [{ start: 0, end: 100 }, { start: 100, end: 400 }], knots: () => [100] });
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1.2 }), adjacent);
    const whole = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1.2 }), heights(wave));
    expect(r.status).toBe('complete');
    expect(r.intervals!.map(s => [s.start, s.end, s.startBoundary.kind, s.endBoundary.kind, s.coverage])).toEqual(whole.intervals!.map(s => [s.start, s.end, s.startBoundary.kind, s.endBoundary.kind, s.coverage]));
    expect(r.intervals!.some(s => s.start < 100 && s.end > 100)).toBe(true);
    expect(r.intervals!.flatMap(s => [s.startBoundary.kind, s.endBoundary.kind])).not.toContain('budget');
    // Overlapping windows are one stretch too; a real gap still splits.
    const overlap = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1.2 }), heights(wave, { coverage: () => [{ start: 0, end: 110 }, { start: 90, end: 400 }] }));
    expect(overlap.intervals!.map(s => [s.start, s.end])).toEqual(whole.intervals!.map(s => [s.start, s.end]));
    const gapped = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1.2 }), heights(wave, { coverage: () => [{ start: 0, end: 99.5 }, { start: 100, end: 400 }] }));
    expect(gapped.intervals!.filter(s => s.endBoundary.kind === 'data-gap' || s.startBoundary.kind === 'data-gap')).toHaveLength(2);
  });
  it('stays linear when the budget runs out across many spans', async () => {
    const fast = (t: number) => 2 + Math.cos(2 * Math.PI * t / 20);
    const started = performance.now();
    // 40,000 s of 20 s oscillations under a budget that coarsens the grid and stops refinements.
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5, stepSeconds: 1, maxEvaluations: 30000, scope: { kind: 'windows', windows: [{ start: 0, end: 40000 }] } }), heights(fast));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(r.status).toBe('partial');
    expect(r.faults).toEqual([expect.objectContaining({ code: 'budget' })]);
    expect(r.intervals!.length).toBeGreaterThan(100);
    expect(r.intervals!.every(s => s.coverage === 'partial')).toBe(true);
  });
});

describe('height find validation and events', () => {
  it('keeps the semantics explicit', () => {
    expect(validateTrajectoryExtremaQuery(query({ find: 'above' }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'below', thresholdKm: 1 }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ thresholdKm: 1 }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'local', thresholdKm: Number.NaN }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'nearest' as never }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'below', extremum: 'minimum', thresholdKm: 0 }))).toBeUndefined();
    for (const mode of Object.keys(HEIGHT_FIND_MODES) as (keyof typeof HEIGHT_FIND_MODES)[])
      expect(heightFindMode(HEIGHT_FIND_MODES[mode].extremum, HEIGHT_FIND_MODES[mode].find)).toBe(mode);
  });
  it('maps spans to interval events and touches to instants', async () => {
    const crests = (t: number) => 3 - Math.min(2, ...[100, 300].map(c => ((t - c) / 10) ** 2));
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(crests));
    const event = trajectoryIntervalEvent(r.intervals![0], 'q');
    expect(event).toMatchObject({ temporality: 'interval', kind: 'trajectory-extremum', queryId: 'q', primaryRole: 'observer', bodies: { observer: 'drone', center: 'Moon' },
      label: 'drone: above 2.5 km', metrics: [{ key: 'duration', unit: 's' }, { key: 'radialHeightAboveReferenceSphere', label: 'Peak', value: expect.closeTo(3, 8) }] });
    const touch = (await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 3 }), heights(crests))).intervals![0];
    expect(trajectoryIntervalEvent(touch, 'q')).toMatchObject({ temporality: 'instant', et: 100, state: 'touch' });
  });
  it('runs spans and local extrema through the native Event Finder kind', async () => {
    const { EventSearch } = await import('../geometry/events/search.js');
    const { builtinEventKinds } = await import('../geometry/events/kinds/index.js');
    const unavailable = () => { throw Error('GF must not be called'); };
    const spans = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 2.5 }), heights(wave));
    const search = new EventSearch({ registry: builtinEventKinds(), provider: { gfdist: unavailable, gfsep: unavailable, gfposc: unavailable, gfoclt: unavailable }, trajectoryAnalysis: async () => spans });
    const params = { metric: 'radialHeightAboveReferenceSphere', extremum: 'above', thresholdKm: 2.5, scope: 'window', timeToleranceSeconds: .005 };
    const found = await search.run({ id: 'above', kind: 'trajectory-extremum', bodies: { center: 'Moon' }, window: { start: 0, end: 400 }, params });
    expect(found.ok && found.events.map(e => e.temporality)).toEqual(['interval', 'interval', 'interval', 'interval', 'interval']);
    expect(found.ok && found.events[1].trajectoryInterval).toMatchObject({ condition: 'above' });
    expect(await search.run({ id: 'bad', kind: 'trajectory-extremum', bodies: { center: 'Moon' }, window: { start: 0, end: 400 }, params: { ...params, thresholdKm: undefined } })).toMatchObject({ ok: false, fault: { code: 'invalid-params' } });
    expect(await search.run({ id: 'bad', kind: 'trajectory-extremum', bodies: { center: 'Moon' }, window: { start: 0, end: 400 }, params: { ...params, extremum: 'sideways' } })).toMatchObject({ ok: false, fault: { code: 'invalid-params' } });
  });
});

describe('unknown SPK coverage with a known catalog lifetime (#338 re-review)', () => {
  // The catalog says the vehicle exists only from 20 s to 80 s of a 0–100 s window; its SPK coverage is unknown.
  const lifetime = (unknown: boolean) => heights(t => 2 + Math.sin(t / 10), { coverage: () => [{ start: 20, end: 80 }], coverageUnknown: () => unknown });
  const window = { scope: { kind: 'windows' as const, windows: [{ start: 0, end: 100 }] } };
  it('keeps the catalog gap partial, with no full-window winner', async () => {
    const r = await findTrajectoryExtrema(query(window), lifetime(true));
    expect(r.status).toBe('partial');
    expect(r.faults.length).toBeGreaterThan(0);
    expect(r.results[0].completeness).toMatchObject({ temporal: 'partial', maximumGapSeconds: 20 });
    expect(r.results[0].coverage).toBe('partial');
    expect(r.searches?.[0].coverage).toBe('partial');
    // The same answer as when the SPK coverage is known to span the window.
    const known = await findTrajectoryExtrema(query(window), lifetime(false));
    expect(known.results[0].completeness?.temporal).toBe('partial');
  });
  it('never reports unknown coverage as complete, in any find mode, while keeping the sampled answers', async () => {
    // Catalog lifetime covers the whole window, SPK coverage unknown, every sample finite.
    const covered = heights(t => 2 + Math.sin(t / 10), { coverage: () => [{ start: 0, end: 100 }], coverageUnknown: () => true });
    const win = { scope: { kind: 'windows' as const, windows: [{ start: 0, end: 100 }] } };
    const unknown = { temporal: 'unknown', numerical: 'complete', unavailableSamples: 0 };
    const best = await findTrajectoryExtrema(query(win), covered);
    expect(best).toMatchObject({ status: 'partial', faults: [{ code: 'unavailable', message: expect.stringContaining('cannot say which times it covers') }] });
    expect(best.results).toHaveLength(1);
    expect(best.results[0]).toMatchObject({ coverage: 'partial', completeness: unknown, value: expect.closeTo(3, 6) });
    expect(best.searches).toMatchObject([{ coverage: 'partial', completeness: unknown, matches: 1 }]);
    const local = await findTrajectoryExtrema(query({ ...win, find: 'local' }), covered);
    expect(local.status).toBe('partial');
    expect(local.results.map(r => Math.round(r.et))).toEqual([16, 79]);
    expect(local.results.every(r => r.coverage === 'partial' && r.completeness?.temporal === 'unknown')).toBe(true);
    const above = await findTrajectoryExtrema(query({ ...win, find: 'above', thresholdKm: 2.5 }), covered);
    expect(above.status).toBe('partial');
    expect(above.intervals).toHaveLength(2);
    expect(above.intervals!.every(s => s.coverage === 'partial' && s.partialReasons?.includes('unknown-coverage') && s.completeness?.temporal === 'unknown' && s.completeness.numerical === 'complete')).toBe(true);
    expect(above.searches).toMatchObject([{ coverage: 'partial', matches: 2 }]);
    // Known coverage of the same window stays complete.
    const known = await findTrajectoryExtrema(query({ ...win, find: 'above', thresholdKm: 2.5 }), heights(t => 2 + Math.sin(t / 10), { coverage: () => [{ start: 0, end: 100 }] }));
    expect(known).toMatchObject({ status: 'complete', faults: [] });
    expect(known.intervals!.every(s => s.coverage === 'sampled-complete' && !s.partialReasons)).toBe(true);
  });
});

describe('source coverage that cannot be read is never known (#338 seventh review)', () => {
  it('keeps unknown source coverage on interior spans when a known lifetime gap also applies', async () => {
    // Requested 0–100 s, catalog lifetime 20–80 s, SPK coverage unknown.
    const p = heights(t => 2 + Math.sin((t - 20) / 5), { coverage: () => [{ start: 20, end: 80 }], coverageUnknown: () => true });
    const r = await findTrajectoryExtrema(query({ scope: { kind: 'windows', windows: [{ start: 0, end: 100 }] }, find: 'above', thresholdKm: 2.5 }), p);
    expect(r.status).toBe('partial');
    const interior = r.intervals!.filter(s => s.startBoundary.kind === 'crossing' && s.endBoundary.kind === 'crossing');
    expect(interior.map(s => [s.start, s.end])).toEqual([[expect.closeTo(22.618, 2), expect.closeTo(33.090, 2)], [expect.closeTo(54.034, 2), expect.closeTo(64.506, 2)]]);
    // Known missing time and unknown source coverage are separate facts.
    expect(interior.every(s => s.coverage === 'partial' && s.partialReasons?.includes('unknown-coverage')
      && s.completeness?.temporal === 'partial' && s.completeness.sourceCoverageUnknown === true && s.completeness.numerical === 'complete')).toBe(true);
    expect(r.faults.map(f => f.message)).toEqual([expect.stringContaining('samples are unavailable'), expect.stringContaining('cannot say which times it covers')]);
    expect(r.searches?.[0].completeness).toMatchObject({ temporal: 'partial', sourceCoverageUnknown: true });
  });

  it('treats a failing or unresolved resident SPICE lookup as unknown, and empty coverage as known', async () => {
    const { Universe } = await import('../Universe.js');
    const { Body } = await import('../Body.js');
    const { SpiceTrajectory } = await import('../trajectories/SpiceTrajectory.js');
    const { FixedPointTrajectory } = await import('../trajectories/FixedPoint.js');
    const { universeTrajectoryAnalysisProvider } = await import('../geometry/trajectory-extrema.js');
    type Spice = import('../spice-injection.js').SpiceInstance;
    const scene = (spice: Partial<Spice>, target = '-999', withInstance = true) => {
      const universe = withInstance ? new Universe(spice as Spice) : new Universe();
      universe.addBody(new Body({ name: 'Moon', radii: [10, 10, 10], trajectory: new FixedPointTrajectory([0, 0, 0]) }));
      universe.addBody(new Body({ name: 'drone', parentName: 'Moon', trajectory: new SpiceTrajectory(spice as Spice, target, 'Moon', 'J2000') }));
      universe.addBody(new Body({ name: 'rock', parentName: 'Moon', trajectory: new FixedPointTrajectory([12, 0, 0]) }));
      const provider = universeTrajectoryAnalysisProvider(universe, () => 1);
      // The actual provider's coverage and coverage status, with finite sampled states.
      return { provider, sampled: { ...provider, position: (_o: string, et: number) => [10 + 2 + Math.sin(et / 10), 0, 0] as const } as TrajectoryAnalysisProvider };
    };
    const win = { scope: { kind: 'windows' as const, windows: [{ start: 0, end: 100 }] } };
    const throwing = scene({ bodn2c: () => -999, spkcov: () => { throw new Error('SPKCOV failed'); } });
    expect(throwing.provider.coverageUnknown!('drone')).toBe(true);
    for (const patch of [{}, { find: 'local' as const }, { find: 'above' as const, thresholdKm: 2.5 }]) {
      const r = await findTrajectoryExtrema(query({ ...win, ...patch }), throwing.sampled);
      expect(r.status).toBe('partial');
      expect(r.faults).toEqual([expect.objectContaining({ message: expect.stringContaining('cannot say which times it covers') })]);
      expect([...r.results, ...r.intervals ?? []].every(x => x.coverage === 'partial' && x.completeness?.sourceCoverageUnknown)).toBe(true);
    }
    // An unresolved name is unknown too; an analytic body keeps its declared bounds.
    expect(scene({ bodn2c: () => null, spkcov: () => [] }, 'NOT_A_BODY').provider.coverageUnknown!('drone')).toBe(true);
    expect(scene({ bodn2c: () => -999, spkcov: () => [{ start: 0, end: 100 }] }, '-999', false).provider.coverageUnknown!('drone')).toBe(true);
    expect(throwing.provider.coverageUnknown!('rock')).toBe(false);
    // Genuinely empty coverage is known: no time is covered, which is a gap, not unknown.
    const empty = scene({ bodn2c: () => -999, spkcov: () => [] });
    expect(empty.provider.coverageUnknown!('drone')).toBe(false);
    expect(empty.provider.coverage!('drone')).toEqual([]);
    const known = scene({ bodn2c: () => -999, spkcov: () => [{ start: 0, end: 100 }] });
    expect(known.provider.coverageUnknown!('drone')).toBe(false);
    expect(await findTrajectoryExtrema(query({ ...win, find: 'above', thresholdKm: 2.5 }), known.sampled)).toMatchObject({ status: 'complete', faults: [] });
  });
});

describe('why a span stops at a data gap (#338 Jan 2 review)', () => {
  it('tells declared source coverage from a sample that could not be evaluated', async () => {
    // Always above 1 km; the source covers 0–150 s and 200–400 s, and inside
    // the second stretch one sample window (300–310 s) cannot be evaluated.
    const p = heights(t => t > 300 && t < 310 ? null : 2, { coverage: () => [{ start: 0, end: 150 }, { start: 200, end: 400 }] });
    const r = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1 }), p);
    const ends = r.intervals!.map(s => [s.startBoundary.kind, s.startBoundary.gap ?? null, s.endBoundary.kind, s.endBoundary.gap ?? null]);
    expect(ends).toEqual([
      ['window-edge', null, 'data-gap', 'source-coverage'],
      ['data-gap', 'source-coverage', 'data-gap', 'unevaluated'],
      ['data-gap', 'unevaluated', 'window-edge', null],
    ]);
    // Every gap-free missing-sample fault says what it is, and the unknown-coverage
    // note never claims every sample was read when some were not.
    const unknown = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1 }), heights(t => t > 300 && t < 310 ? null : 2, { coverageUnknown: () => true }));
    expect(unknown.faults.map(f => f.message).join(' ')).not.toContain('Every sample was read');
    const clean = await findTrajectoryExtrema(query({ find: 'above', thresholdKm: 1 }), heights(() => 2, { coverageUnknown: () => true }));
    expect(clean.faults.map(f => f.message).join(' ')).toContain('Every sample was read');
  });
});

describe('minimum prominence of local peaks and valleys (#338 owner review)', () => {
  const win = (end = 400) => ({ scope: { kind: 'windows' as const, windows: [{ start: 0, end }] } });
  it('drops sub-metre wiggles of a near-flat profile by default and keeps them when asked for raw extrema', async () => {
    // 10 m cruise with ±0.2 m ripple (heights in km).
    const ripple = heights(t => .010 + .0002 * Math.sin(t / 3));
    const byDefault = await findTrajectoryExtrema(query({ ...win(), find: 'local' }), ripple);
    expect(byDefault).toMatchObject({ status: 'complete', results: [] });
    const raw = await findTrajectoryExtrema(query({ ...win(), find: 'local', minProminenceKm: 0 }), ripple);
    expect(raw.results.length).toBeGreaterThan(15);
    // Interior turning points rise 0.4 m; the first and last are bounded by the window edge.
    expect(raw.results.slice(1, -1).every(r => Math.abs(r.prominenceKm! - .0004) < 1e-5)).toBe(true);
    expect(raw.results.every(r => r.prominenceKm! > 0 && r.prominenceKm! <= .0004 + 1e-5)).toBe(true);
  });
  it('keeps a genuine low-prominence event and a distinct large one, not their riders', async () => {
    // A 3 m bump, then a 1 km peak carrying 0.5 m ripple.
    const p = heights(t => 1 + .003 * Math.exp(-(((t - 100) / 3) ** 2)) + Math.exp(-(((t - 250) / 20) ** 2)) + .0005 * Math.sin(t * 1.3) * Math.exp(-(((t - 250) / 20) ** 2)));
    const r = await findTrajectoryExtrema(query({ ...win(), find: 'local' }), p);
    expect(r.results.map(x => Math.round(x.et))).toEqual([100, 250]);
    expect(r.results[0].prominenceKm).toBeCloseTo(.003, 4);
    expect(r.results[1].prominenceKm).toBeGreaterThan(.9);
    // A larger minimum keeps only the distinct peak; the absolute filter is separate.
    expect((await findTrajectoryExtrema(query({ ...win(), find: 'local', minProminenceKm: .005 }), p)).results.map(x => Math.round(x.et))).toEqual([250]);
    expect((await findTrajectoryExtrema(query({ ...win(), find: 'local', thresholdKm: 1.5 }), p)).results.map(x => Math.round(x.et))).toEqual([250]);
  });
  it('measures clearance relief over terrain separately from a level reference height', async () => {
    // Level flight 2 km above the sphere over two 50 m terrain rises.
    const p = heights(() => 2);
    const terrainAt = (et: number) => .05 * (Math.exp(-(((et - 120) / 8) ** 2)) + Math.exp(-(((et - 280) / 8) ** 2)));
    let clock = 0;
    const agl = heights(t => { clock = t; return 2; }, { terrain: async () => ({ heightKm: terrainAt(clock), sourceUncertaintyKm: null }) });
    const radial = await findTrajectoryExtrema(query({ ...win(), find: 'local', extremum: 'minimum' }), p);
    expect(radial.results).toEqual([]);
    const valleys = await findTrajectoryExtrema(query({ ...win(), find: 'local', extremum: 'minimum', metric: 'heightAbovePhysicalTerrain', terrain: { id: 'grid', revision: 'v1' } }), agl);
    expect(valleys.results.map(x => Math.round(x.et))).toEqual([120, 280]);
    expect(valleys.results.every(x => Math.abs(x.prominenceKm! - .05) < .002)).toBe(true);
  });
  it('never measures prominence across a gap', async () => {
    // Near zero before a gap at 150–160 s; afterwards about 5 km with a 0.5 m bump.
    const p = heights(t => t > 150 && t < 160 ? null : t <= 150 ? 0 : 5 + .0005 * Math.exp(-(((t - 180) / 3) ** 2)));
    const byDefault = await findTrajectoryExtrema(query({ ...win(300), find: 'local' }), p);
    expect(byDefault.results).toEqual([]);
    const raw = await findTrajectoryExtrema(query({ ...win(300), find: 'local', minProminenceKm: 0 }), p);
    expect(raw.results.map(x => Math.round(x.et))).toEqual([180]);
    expect(raw.results[0].prominenceKm).toBeCloseTo(.0005, 5);
  });
  it('gives equal peaks the same prominence whichever comes first, for peaks and valleys', async () => {
    const { extremumProminence } = await import('../geometry/trajectory-extrema.js');
    // 0 → 10 → 9.8 → 10 → 0 m (in km): each peak stands 10 m clear, not 0.2 m.
    const run = [0, .010, .0098, .010, 0].map((value, et) => ({ et, value }));
    const peaks = [run[1], run[3]];
    expect(extremumProminence(run, peaks, 1)).toEqual([.010, .010]);
    const reversed = [...run].reverse().map((p, et) => ({ et, value: p.value }));
    expect(extremumProminence(reversed, [reversed[1], reversed[3]], 1)).toEqual([.010, .010]);
    const trough = run.map(p => ({ et: p.et, value: -p.value }));
    expect(extremumProminence(trough, [trough[1], trough[3]], -1)).toEqual([.010, .010]);
    // Arithmetic noise does not make one of two equal peaks bound the other.
    expect(extremumProminence(run, [run[1], { et: 3, value: .010 + 1e-15 }], 1)).toEqual([.010, expect.closeTo(.010, 12)]);
    // Through the solver: twin 10 m peaks with a 0.2 m dip between them pass a
    // 1 m threshold together, and fail a 20 m one together, in either time order.
    for (const flip of [false, true]) {
      const twin = heights(t => { const u = flip ? 240 - t : t; return .010 * Math.exp(-(((u - 120) / 50) ** 8)) - .0002 * Math.exp(-(((u - 120) / 6) ** 2)); });
      const kept = await findTrajectoryExtrema(query({ ...win(240), find: 'local', minProminenceKm: .001 }), twin);
      expect(kept.results).toHaveLength(2);
      expect(kept.results[0].prominenceKm).toBeCloseTo(kept.results[1].prominenceKm!, 6);
      expect(kept.results[0].prominenceKm).toBeGreaterThan(.009);
      expect((await findTrajectoryExtrema(query({ ...win(240), find: 'local', minProminenceKm: .02 }), twin)).results).toEqual([]);
      const valleys = await findTrajectoryExtrema(query({ ...win(240), find: 'local', extremum: 'minimum', minProminenceKm: .001 }), heights(t => { const u = flip ? 240 - t : t; return 1 - .010 * Math.exp(-(((u - 120) / 50) ** 8)) + .0002 * Math.exp(-(((u - 120) / 6) ** 2)); }));
      expect(valleys.results).toHaveLength(2);
      expect(valleys.results[0].prominenceKm).toBeCloseTo(valleys.results[1].prominenceKm!, 6);
    }
  });
  it('splits prominence runs at an unavailable epoch found only while refining', async () => {
    // A 5 m bump at 99.8 s on a 10 km stretch that starts from 0 km. The data
    // stop from 100.3 s to 103.9 s, between 4 s survey samples, so only refining
    // the bump finds the hole. Past it the height is 0 km, then 20 km.
    const p = heights(t => t < 60 ? 0 : t <= 100.3 ? 10 + .005 * Math.exp(-(((t - 99.8) / 1.5) ** 2)) : t < 103.9 ? null : t < 140 ? 0 : 20);
    const raw = await findTrajectoryExtrema(query({ ...win(200), find: 'local', minProminenceKm: 0, stepSeconds: 4, sampling: 'fixed' }), p);
    const bump = raw.results.find(r => Math.abs(r.et - 99.8) < .5)!;
    expect(bump).toBeDefined();
    // Measured across the hole, the bump would "rise" 10 km above the 0 km stretch past it.
    expect(bump.prominenceKm!).toBeLessThan(.005);
    expect(bump.coverage).toBe('partial');
  });
  it('validates the minimum as a non-negative height for local extrema only', () => {
    expect(validateTrajectoryExtremaQuery(query({ find: 'local', minProminenceKm: -1 }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ minProminenceKm: .001 }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'above', thresholdKm: 1, minProminenceKm: .001 }))).toMatchObject({ code: 'invalid-query' });
    expect(validateTrajectoryExtremaQuery(query({ find: 'local', minProminenceKm: 0 }))).toBeUndefined();
  });
});
