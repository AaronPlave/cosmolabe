/**
 * Exactly a distance from a site (#471 review): refinement failures inside a
 * crossing's bracket become reported gaps before results are returned, a
 * search left with nothing but such gaps is an answer that says so, and a
 * distance equal to the threshold over a stretch is one interval rather than
 * a touch or a miss.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, FixedRotation, Universe, builtinEventKinds, surfaceSiteFromCoordinates,
  type GeometryFinderProvider, type IntervalEvent, type InstantEvent, type SiteAnalysisHost, type SurfaceTargetResult,
} from '../index.js';

const u = new Universe();
u.addBody(new Body({ name: 'Rock', radii: [1000, 1000, 1000], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
u.addBody(new Body({ name: 'Craft', classification: 'spacecraft', trajectory: new FixedPointTrajectory([5000, 0, 0]) }));
const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0)!;

/** A host whose slant range is `range(et)`, unavailable where `hole(et)`. */
function host(range: (et: number) => number, hole: (et: number) => boolean): SiteAnalysisHost {
  return {
    geometry: (_s, targetName, et): SurfaceTargetResult => hole(et)
      ? { available: false, et, bodyName: 'Rock', targetName, reason: 'gap', message: 'No SPK coverage.' }
      : { available: true, et, bodyName: 'Rock', targetName, rangeKm: range(et), elevationDeg: 10, azimuthDeg: 0, siteToTargetBodyFixedKm: [range(et), 0, 0] } as unknown as SurfaceTargetResult,
  };
}
const run = (h: SiteAnalysisHost, window: { start: number; end: number }, distanceKm: number) =>
  new EventSearch({ registry: builtinEventKinds(), provider: {} as GeometryFinderProvider, siteAnalysis: h })
    .run({ id: 'q', kind: 'site-range', bodies: { target: 'Craft' }, window, step: 600, params: { site, relation: '=', distanceKm } });

const wave = (et: number) => 1000 + 500 * Math.sin(2 * Math.PI * et / 7200);
// Between the 3,000 s and 3,600 s samples, so only refinement of the second crossing meets it.
const hiddenHole = (et: number) => et > 3115 && et < 3140;
const second = 3600 - Math.asin(0.4) / (2 * Math.PI) * 7200;

describe('Exactly with refinement-only gaps', () => {
  it('drops the crossing whose bracket could not be refined, reports where, and keeps the others', async () => {
    const r = await run(host(wave, hiddenHole), { start: 0, end: 14_400 }, 1200);
    if (!r.ok) throw new Error(r.fault.message);
    const times = (r.events as InstantEvent[]).map(e => e.et);
    expect(times).toHaveLength(3);
    expect(times.some(t => Math.abs(t - second) < 60)).toBe(false);
    const gap = r.faults?.find(f => f.window);
    expect(gap?.window!.start).toBeLessThanOrEqual(second);
    expect(gap?.window!.end).toBeGreaterThanOrEqual(second);
  });

  it('is an answer with the unsearched stretch when that was the only crossing', async () => {
    const r = await run(host(wave, hiddenHole), { start: 2000, end: 4500 }, 1200);
    expect(r).toMatchObject({ ok: true, events: [], faults: [{ code: 'unavailable', window: { start: expect.any(Number), end: expect.any(Number) } }] });
  });

  it('keeps budget-limited runs as answers with where the budget stopped, with and without survivors', async () => {
    // Coverage that flickers at every other sample spends the budget on refining its edges.
    const flicker = (et: number) => Math.floor(et / 600) % 2 === 1;
    const until = (t: number) => (et: number) => et < t && flicker(et);
    const window = { start: 0, end: 300_000 * 600 };
    // Some crossings refine before the budget runs out; each bracket it stopped is reported with its times.
    const early = await run(host(wave, until(10_000 * 600)), window, 1200);
    if (!early.ok) throw new Error(early.fault.message);
    expect(early.events.length).toBeGreaterThan(0);
    expect(early.faults?.some(f => f.window && /evaluation budget/.test(f.message))).toBe(true);
    // The only crossing lies beyond where the budget ran out: no events, but still an answer that says so.
    const late = (et: number) => et < 290_000 * 600 ? 1500 : wave(et);
    const none = await run(host(late, until(290_000 * 600)), window, 1200);
    expect(none).toMatchObject({ ok: true, events: [] });
    expect(none.ok && none.faults?.some(f => /evaluation budget/.test(f.message))).toBe(true);
  }, 120_000);

  it('reports a distance equal to the threshold over a stretch as one interval', async () => {
    const flat = (et: number) => et >= 3000 && et <= 4800 ? 1200 : 1500;
    const r = await run(host(flat, () => false), { start: 0, end: 7200 }, 1200);
    if (!r.ok) throw new Error(r.fault.message);
    const intervals = r.events.filter((e): e is IntervalEvent => e.temporality === 'interval');
    expect(intervals).toMatchObject([{ start: 3000, end: 4800, state: 'at-threshold' }]);
    expect(r.events.some(e => e.state === 'touch')).toBe(false);
  });
});
