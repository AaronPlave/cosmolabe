/**
 * Bounded scalar search (#217 phase 2 review): exact sample roots, gaps found
 * only during refinement, budget exhaustion during refinement, and extremes of
 * excursions that fall entirely between samples.
 */
import { describe, expect, it } from 'vitest';
import {
  estimateSurveySamples, findCrossings, findExtrema, intervalExtreme, isCovered, levelIntervals, recommendedSurveyStep, settleSurvey, surveyScalar,
  type ScalarFunction,
} from '../geometry/scalar-search.js';

const W = (start: number, end: number) => ({ start, end });

async function level(f: ScalarFunction, window: { start: number; end: number }, step: number, lvl = 0, tol = 0.01, maxEvaluations?: number) {
  const s = await surveyScalar(f, { window, step, toleranceS: tol, maxEvaluations });
  const found = await findCrossings(s, lvl);
  settleSurvey(s);
  const crossings = found.crossings.filter(c => isCovered(s, c.et));
  return { s, crossings, tangencies: found.tangencies, turningPoints: found.turningPoints };
}

describe('exact sample roots', () => {
  it('keeps a falling root exactly at a sample (f = 10 − t)', async () => {
    const { crossings } = await level(t => 10 - t, W(0, 10), 10);
    expect(crossings).toEqual([{ et: 10, direction: 'falling' }]);
  });

  it('keeps a rising root exactly at a sample (f = t)', async () => {
    const { crossings } = await level(t => t, W(0, 10), 10);
    expect(crossings).toEqual([{ et: 0, direction: 'rising' }]);
  });

  it('finds an exact interior sample root once, in the right direction', async () => {
    const rising = await level(t => t - 10, W(0, 20), 10);
    expect(rising.crossings).toEqual([{ et: 10, direction: 'rising' }]);
    const falling = await level(t => 10 - t, W(0, 20), 10);
    expect(falling.crossings).toEqual([{ et: 10, direction: 'falling' }]);
  });

  it('a window edge exactly at the level is the crossing that opens (or closes) the interval', async () => {
    const rising = await level(t => t, W(0, 20), 10);
    expect(levelIntervals(rising.s, 0, '>', rising.crossings)).toEqual([{ start: 0, end: 20, startsAt: 'crossing', endsAt: 'window' }]);
    expect(levelIntervals(rising.s, 0, '<', rising.crossings)).toEqual([]);
    const falling = await level(t => 20 - t, W(0, 20), 10);
    expect(levelIntervals(falling.s, 0, '>', falling.crossings)).toEqual([{ start: 0, end: 20, startsAt: 'window', endsAt: 'crossing' }]);
  });

  it('treats an exact sampled touch as one tangency, not two crossings', async () => {
    const above = await level(t => (t - 10) ** 2, W(0, 20), 10);
    expect(above.crossings).toEqual([]);
    expect(above.tangencies).toEqual([{ et: 10, value: 0 }]);
    expect(levelIntervals(above.s, 0, '>', above.crossings)).toHaveLength(1);
    const below = await level(t => -((t - 10) ** 2), W(0, 20), 10);
    expect(below.crossings).toEqual([]);
    expect(below.tangencies).toHaveLength(1);
    expect(below.tangencies[0].value).toBeCloseTo(0, 12);
    expect(levelIntervals(below.s, 0, '>', below.crossings)).toEqual([]);
  });

  it('a turning point that genuinely crosses is two crossings even within the touch tolerance', async () => {
    // Peaks 1e-4 above the level, below a 1e-3 touch tolerance.
    const s = await surveyScalar(t => 1e-4 - (t - 5) ** 2 / 25, { window: W(0, 10), step: 5, toleranceS: 1e-6 });
    const { crossings, tangencies } = await findCrossings(s, 0, 1e-3);
    expect(tangencies).toEqual([]);
    expect(crossings.map(c => c.direction)).toEqual(['rising', 'falling']);
    expect(crossings[0].et).toBeCloseTo(5 - 0.05, 4);
    expect(crossings[1].et).toBeCloseTo(5 + 0.05, 4);
  });
});

describe('missing data and budget', () => {
  // f = t − 5, unavailable strictly between 4 and 6, sampled only at 0 and 10.
  const holey: ScalarFunction = t => t > 4 && t < 6 ? { unavailable: 'no data' } : t - 5;

  it('never invents a crossing inside data discovered missing during refinement', async () => {
    const { s, crossings } = await level(holey, W(0, 10), 10);
    expect(crossings).toEqual([]);
    expect(s.gaps).toHaveLength(1);
    expect(s.gaps[0]).toMatchObject({ start: 0, end: 10 });
    expect(s.gaps[0].reason).toMatch(/no data/);
    expect(levelIntervals(s, 0, '>', crossings)).toEqual([]);
  });

  it('splits only the step that holds the hidden gap', async () => {
    const { s, crossings } = await level(holey, W(-20, 30), 10, 0);
    // Samples at −20, −10, 0, 10, 20, 30; the crossing lies in the 0–10 step.
    expect(crossings).toEqual([]);
    expect(s.gaps).toEqual([expect.objectContaining({ start: 0, end: 10 })]);
    expect(s.segments.map(g => [g.start, g.end, g.startsAt, g.endsAt])).toEqual([[-20, 0, 'window', 'gap'], [10, 30, 'gap', 'window']]);
  });

  it('reports a gap found while refining an extremum', async () => {
    const f: ScalarFunction = t => t > 9 && t < 9.5 ? { unavailable: 'hole' } : (t - 9.2) ** 2;
    const s = await surveyScalar(f, { window: W(0, 20), step: 5, toleranceS: 1e-3 });
    const minima = await findExtrema(s, 'min');
    settleSurvey(s);
    expect(minima.filter(m => isCovered(s, m.et))).toEqual([]);
    expect(s.gaps.length).toBeGreaterThan(0);
  });

  it('refined gap edges sampled by the survey stay refined (window and gap edges)', async () => {
    const f: ScalarFunction = t => t >= 12 && t <= 23 ? { unavailable: 'gap' } : t - 5;
    const { s, crossings } = await level(f, W(0, 30), 10, 0, 1e-3);
    expect(crossings).toEqual([{ et: expect.closeTo(5, 2), direction: 'rising' }]);
    expect(s.gaps).toHaveLength(1);
    expect(s.gaps[0].start).toBeCloseTo(12, 2);
    expect(s.gaps[0].end).toBeCloseTo(23, 2);
    const intervals = levelIntervals(s, 0, '>', crossings);
    expect(intervals.map(i => [i.startsAt, i.endsAt])).toEqual([['crossing', 'gap'], ['gap', 'window']]);
  });

  it('turns a refinement the budget stops into a reported gap, not a midpoint guess', async () => {
    // The survey costs 3 evaluations; the budget leaves one, too few to refine.
    const { s, crossings } = await level(t => t ** 3 - 27, W(0, 10), 5, 0, 1e-6, 4);
    expect(s.budgetExhausted).toBe(true);
    expect(crossings).toEqual([]);
    expect(s.gaps).toEqual([expect.objectContaining({ start: 0, end: 5 })]);
  });

  it('a budget spent during the survey leaves the rest of the window as a gap', async () => {
    const s = await surveyScalar(t => t, { window: W(0, 100), step: 10, maxEvaluations: 4 });
    expect(s.budgetExhausted).toBe(true);
    expect(s.segments.at(-1)!.endsAt).toBe('gap');
    expect(s.gaps.at(-1)).toMatchObject({ start: 30, end: 100 });
  });
});

describe('overlapping unresolved refinements', () => {
  // Samples at 0, 10, 20, 30, 40. A hidden gap inside 10–20 and a budget-stopped
  // turning-point bracket over 10–30 must together cut all of 10–30.
  const peak: ScalarFunction = t => t > 16 && t < 19.5 ? { unavailable: 'hole' } : -1 - ((t - 20) ** 2) / 100;
  const shape = (s: Awaited<ReturnType<typeof surveyScalar>>) => ({
    segments: s.segments.map(g => [g.start, g.end, g.startsAt, g.endsAt]),
    gaps: s.gaps.map(g => [g.start, g.end]),
  });
  const expected = { segments: [[0, 10, 'window', 'gap'], [30, 40, 'gap', 'window']], gaps: [[10, 30]] };

  it('cuts every overlapping stretch, in either order', async () => {
    for (const order of [0, 1]) {
      const s = await surveyScalar(t => t, { window: W(0, 40), step: 10 });
      const missing = { start: 15, end: 15, reason: 'missing' };
      const budget = { start: 10, end: 30, reason: 'budget' };
      s.unresolved.push(...(order ? [budget, missing] : [missing, budget]));
      settleSurvey(s);
      expect(shape(s)).toEqual(expected);
      expect(s.gaps[0].reason).toMatch(/missing/);
      expect(s.gaps[0].reason).toMatch(/budget/);
    }
  });

  it('a hidden gap from an extremum refinement plus a later budget stop', async () => {
    // Survey: 5 evaluations. The extremum refinement's first probe (17.6 s)
    // falls in the hole; the crossing pass's turning-point refinement then
    // runs out of budget over the same 10–30 bracket.
    const s = await surveyScalar(peak, { window: W(0, 40), step: 10, toleranceS: 1e-3, maxEvaluations: 6 });
    await findExtrema(s, 'max');
    await findCrossings(s, -0.5);
    expect(s.budgetExhausted).toBe(true);
    expect(s.unresolved.map(u => u.reason)).toEqual(['hole', expect.stringMatching(/budget/)]);
    settleSurvey(s);
    expect(shape(s)).toEqual(expected);
    expect(isCovered(s, 25)).toBe(false);
  });

  it('adjoining cuts merge rather than leaving a one-sample stretch between them', async () => {
    const s = await surveyScalar(t => t, { window: W(0, 40), step: 10 });
    s.unresolved.push({ start: 15, end: 15, reason: 'a' }, { start: 25, end: 25, reason: 'b' });
    settleSurvey(s);
    expect(shape(s)).toEqual({ segments: [[0, 10, 'window', 'gap'], [30, 40, 'gap', 'window']], gaps: [[10, 30]] });
  });
});

describe('extremes of short windows', () => {
  it('keeps the refined peak of an excursion that falls entirely between samples', async () => {
    // A 4 s pass peaking at t = 50 with value 2, samples every 20 s.
    const f: ScalarFunction = t => 2 - ((t - 50) ** 2) / 2;
    const s = await surveyScalar(f, { window: W(0, 100), step: 20, toleranceS: 1e-6 });
    const turning = await findExtrema(s, 'max');
    const found = await findCrossings(s, 0);
    settleSurvey(s);
    const [w] = levelIntervals(s, 0, '>', found.crossings);
    expect(w.end - w.start).toBeCloseTo(4, 4);
    const best = intervalExtreme(s, w, 'max', 0, [...turning, ...found.turningPoints]);
    expect(best!.value).toBeCloseTo(2, 6);
    expect(best!.et).toBeCloseTo(50, 3);
  });
});

describe('batched and asynchronous evaluation', () => {
  // Elevation-like scalar with a coverage gap and two short passes.
  const f: ScalarFunction = t => t > 4000 && t < 5200 ? { unavailable: 'no data' } : Math.sin(t / 700) - 0.9;
  const shape = (s: Awaited<ReturnType<typeof surveyScalar>>) => ({
    segments: s.segments.map(g => [g.start, g.end, g.samples.length]), gaps: s.gaps.map(g => [g.start, g.end]),
  });

  it('a batched, asynchronous survey finds exactly what the synchronous one does', async () => {
    const window = W(0, 20_000), step = 300;
    const plain = await surveyScalar(f, { window, step, toleranceS: 1e-3 });
    const calls: number[] = [];
    const batched = await surveyScalar(async t => f(t), { window, step, toleranceS: 1e-3, batchSize: 7,
      batch: async ets => { calls.push(ets.length); return ets.map(t => f(t) as number); } });
    expect(shape(batched)).toEqual(shape(plain));
    expect(batched.evaluations).toBe(plain.evaluations);
    expect(Math.max(...calls)).toBe(7);
    const a = await findCrossings(plain, 0), b = await findCrossings(batched, 0);
    expect(b.crossings).toEqual(a.crossings);
  });

  it('never fetches a batch past the evaluation budget', async () => {
    let fetched = 0;
    const s = await surveyScalar(t => t, { window: W(0, 1000), step: 10, maxEvaluations: 25, batchSize: 100,
      batch: async ets => { fetched += ets.length; return [...ets]; } });
    expect(s.budgetExhausted).toBe(true);
    expect(fetched).toBeLessThanOrEqual(25);
  });
});

describe('affordable refinement over long windows', () => {
  it('refines all brackets of a working set together, one working set at a time, with the same answers', async () => {
    const f = (et: number) => Math.sin(et / 500);
    const window = { start: 0, end: 200_000 };
    const reference = await findCrossings(await surveyScalar(f, { window, step: 300, toleranceS: 1e-3 }), 0);
    const calls: { ets: number[] }[] = [];
    const batch = async (ets: readonly number[]) => { calls.push({ ets: [...ets] }); return ets.map(f); };
    const chunk = (et: number) => Math.floor(et / 50_000);
    const survey = await surveyScalar(f, { window, step: 300, toleranceS: 1e-3, batch, locality: chunk });
    const surveyCalls = calls.length;
    const { crossings } = await findCrossings(survey, 0);
    expect(crossings.map(c => c.et)).toEqual(reference.crossings.map(c => expect.closeTo(c.et, 2)));
    const refinement = calls.slice(surveyCalls);
    // ~127 crossings, each ~20 evaluations: far fewer round trips than evaluations.
    expect(crossings.length).toBeGreaterThan(100);
    expect(refinement.length).toBeLessThan(4 * 40);
    // Each refinement batch stays inside one working set, and the sets come in order.
    const sets = refinement.map(c => new Set(c.ets.map(chunk)));
    expect(sets.every(s => s.size === 1)).toBe(true);
    const order = sets.map(s => [...s][0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('estimates samples and recommends a round step that fits the budget', () => {
    const mission = { start: 0, end: 13 * 365.25 * 86_400 };
    expect(estimateSurveySamples(mission, 60)).toBeGreaterThan(6_800_000);
    const step = recommendedSurveyStep(mission);
    expect(step).toBe(1200);
    expect(estimateSurveySamples(mission, step)).toBeLessThan(400_000);
    expect(recommendedSurveyStep({ start: 0, end: 86_400 })).toBe(1);
  });
});
