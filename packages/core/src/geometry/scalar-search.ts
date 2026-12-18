/**
 * Bounded scalar search over time: threshold crossings, intervals on one side
 * of a level, and local extrema of a function of ET that may be unavailable
 * at some epochs.
 *
 * Used where SPICE GF cannot express the quantity — a scalar measured from a
 * point fixed on a rotating body (#217), which GF's observer-is-a-body
 * routines cannot represent without a custom quantity GF's JS binding does not
 * offer. The method is GF's own: sample at a caller-chosen step, bracket, then
 * refine each bracket to a time tolerance.
 *
 * Completeness is bounded, not certified, exactly as with GF:
 * - A sign change between two samples is always found and refined.
 * - A condition that both begins and ends between two samples is found only
 *   when the scalar's turning point is bracketed by three consecutive samples
 *   (every interior turning point is refined and checked against the level),
 *   so a short window or a grazing touch is caught when the scalar has one
 *   turning point per two steps. Two turning points inside one step can still
 *   hide an event. Keep the step below the shortest event of interest.
 * - A turning point within the first or last step of an available stretch is
 *   not bracketed by three samples and is not examined.
 * - Unavailable epochs split the window; their edges are refined to the time
 *   tolerance and reported as gaps, never bridged.
 */
import type { EtInterval } from './events/types.js';

/** A scalar at one epoch, or why it has none. */
export type ScalarValue = number | { unavailable: string };
export type ScalarFunction = (et: number) => ScalarValue;

export interface ScalarSearchOptions {
  window: EtInterval;
  /** Sampling interval, s. Governs completeness (see module notes). */
  step: number;
  /** Time tolerance each refined instant is bracketed to, s. */
  toleranceS?: number;
  /** Stop early when this becomes true; the partial result says so. */
  signal?: { readonly aborted: boolean };
  onProgress?: (fraction: number) => void;
  /** Evaluation budget; exceeding it stops with `budgetExhausted`. */
  maxEvaluations?: number;
}

export interface ScalarSample { et: number; value: number }

/** One contiguous stretch over which the scalar was available. */
export interface AvailableSegment {
  start: number;
  end: number;
  /** Why the stretch starts here: the search window's edge, or the end of a gap. */
  startsAt: 'window' | 'gap';
  endsAt: 'window' | 'gap';
  samples: ScalarSample[];
}

export interface ScalarGap extends EtInterval { reason: string }

export interface ScalarSurvey {
  segments: AvailableSegment[];
  gaps: ScalarGap[];
  evaluations: number;
  aborted: boolean;
  budgetExhausted: boolean;
  /** The evaluator, counted against the same budget, for refinement. */
  evaluate: (et: number) => ScalarValue;
  toleranceS: number;
}

export interface Crossing { et: number; direction: 'rising' | 'falling' }
export interface Tangency { et: number; value: number }
export interface Extremum { et: number; value: number; boundary?: 'window' | 'gap' }

export interface LevelInterval extends EtInterval {
  startsAt: 'crossing' | 'window' | 'gap';
  endsAt: 'crossing' | 'window' | 'gap';
}

/** Samples between yields to the event loop (a macrotask, so a UI can paint and cancel). */
const YIELD_EVERY = 1024;
const GOLDEN = (Math.sqrt(5) - 1) / 2;

class Budget extends Error {}
class Aborted extends Error {}

/** Samples the window and splits it into available stretches and gaps. */
export async function surveyScalar(f: ScalarFunction, options: ScalarSearchOptions): Promise<ScalarSurvey> {
  const { window, step } = options;
  const toleranceS = options.toleranceS ?? Math.min(1, step / 1000);
  const max = options.maxEvaluations ?? 500_000;
  let evaluations = 0;
  const evaluate = (et: number): ScalarValue => {
    if (options.signal?.aborted) throw new Aborted();
    if (++evaluations > max) throw new Budget();
    const v = f(et);
    return typeof v === 'number' && !Number.isFinite(v) ? { unavailable: 'Not a finite value at this epoch.' } : v;
  };
  const survey: ScalarSurvey = { segments: [], gaps: [], evaluations: 0, aborted: false, budgetExhausted: false, evaluate, toleranceS };
  const count = Math.max(1, Math.ceil((window.end - window.start) / step));
  let current: AvailableSegment | null = null;
  let gapStart: { et: number; reason: string } | null = null;
  let previous: { et: number; value: ScalarValue } | null = null;
  try {
    for (let i = 0; i <= count; i++) {
      const et = i === count ? window.end : window.start + i * step;
      const value = evaluate(et);
      if (previous && typeof previous.value === 'number' !== (typeof value === 'number')) {
        // Availability changes inside this step: refine the edge.
        const edge = refineAvailabilityEdge(evaluate, previous.et, et, typeof previous.value === 'number', toleranceS);
        if (current) {
          // available → gap: last available instant is edge.lastAvailable
          current.end = edge.available.et; current.endsAt = 'gap';
          if (edge.available.et > current.samples[current.samples.length - 1].et) current.samples.push(edge.available);
          survey.segments.push(current); current = null;
          gapStart = { et: edge.available.et, reason: edge.reason };
        } else {
          survey.gaps.push({ start: gapStart?.et ?? window.start, end: edge.available.et, reason: gapStart?.reason ?? edge.reason });
          gapStart = null;
          current = { start: edge.available.et, end: edge.available.et, startsAt: 'gap', endsAt: 'window', samples: [edge.available] };
        }
      }
      if (typeof value === 'number') {
        if (!current) current = { start: et, end: et, startsAt: i === 0 ? 'window' : 'gap', endsAt: 'window', samples: [] };
        if (!current.samples.length || et > current.samples[current.samples.length - 1].et) current.samples.push({ et, value });
        current.end = et;
      } else if (!gapStart && !current) {
        gapStart = { et, reason: value.unavailable };
      }
      previous = { et, value };
      if (i % YIELD_EVERY === 0) {
        options.onProgress?.(0.9 * i / count);
        if (i > 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    if (current) survey.segments.push(current);
    if (gapStart) survey.gaps.push({ start: gapStart.et, end: window.end, reason: gapStart.reason });
  } catch (e) {
    if (e instanceof Aborted) survey.aborted = true;
    else if (e instanceof Budget) survey.budgetExhausted = true;
    else throw e;
    if (current) survey.segments.push(current);
  }
  survey.evaluations = evaluations;
  return survey;
}

function refineAvailabilityEdge(evaluate: (et: number) => ScalarValue, a: number, b: number, availableAtA: boolean, tol: number): { available: ScalarSample; reason: string } {
  let good = a, bad = b, reason = '';
  let goodValue = Number.NaN;
  if (!availableAtA) { good = b; bad = a; }
  const first = evaluate(good);
  if (typeof first === 'number') goodValue = first;
  const badFirst = evaluate(bad);
  if (typeof badFirst !== 'number') reason = badFirst.unavailable;
  while (Math.abs(good - bad) > tol) {
    const mid = (good + bad) / 2;
    const v = evaluate(mid);
    if (typeof v === 'number') { good = mid; goodValue = v; } else { bad = mid; reason = v.unavailable; }
  }
  return { available: { et: good, value: goodValue }, reason };
}

/** Root of `f − level` in a sign-changing bracket, to the time tolerance (Illinois regula falsi). */
export function refineCrossing(evaluate: (et: number) => ScalarValue, a: ScalarSample, b: ScalarSample, level: number, tol: number): number {
  let t0 = a.et, f0 = a.value - level, t1 = b.et, f1 = b.value - level, side = 0;
  for (let i = 0; i < 200 && Math.abs(t1 - t0) > tol; i++) {
    let t = (t0 * f1 - t1 * f0) / (f1 - f0);
    if (!(t > Math.min(t0, t1) && t < Math.max(t0, t1))) t = (t0 + t1) / 2;
    const v = evaluate(t);
    if (typeof v !== 'number') { t = (t0 + t1) / 2; break; }
    const ft = v - level;
    if (ft === 0) return t;
    if (ft * f1 < 0) { t0 = t1; f0 = f1; t1 = t; f1 = ft; side = 0; }
    else { t1 = t; f1 = ft; if (side === -1) f0 /= 2; side = -1; }
    // Keep the bracket shrinking even when regula falsi stalls on one side.
    if (i % 4 === 3) {
      const m = (t0 + t1) / 2, vm = evaluate(m);
      if (typeof vm !== 'number') break;
      const fm = vm - level;
      if (fm * f0 < 0) { t1 = m; f1 = fm; } else { t0 = m; f0 = fm; }
    }
  }
  return (t0 + t1) / 2;
}

/** Golden-section refinement of a bracketed turning point. */
export function refineExtremum(evaluate: (et: number) => ScalarValue, a: number, b: number, kind: 'min' | 'max', tol: number): ScalarSample | null {
  const sign = kind === 'min' ? 1 : -1;
  const g = (t: number) => { const v = evaluate(t); return typeof v === 'number' ? sign * v : null; };
  let x1 = b - GOLDEN * (b - a), x2 = a + GOLDEN * (b - a);
  let f1 = g(x1), f2 = g(x2);
  if (f1 === null || f2 === null) return null;
  while (b - a > tol) {
    if (f1 < f2) { b = x2; x2 = x1; f2 = f1; x1 = b - GOLDEN * (b - a); f1 = g(x1); if (f1 === null) return null; }
    else { a = x1; x1 = x2; f1 = f2; x2 = a + GOLDEN * (b - a); f2 = g(x2); if (f2 === null) return null; }
  }
  const et = (a + b) / 2, v = g(et);
  return v === null ? null : { et, value: sign * v };
}

/** Interior turning points of each segment, refined. */
export function findExtrema(survey: ScalarSurvey, kind: 'min' | 'max', includeEdges = false): Extremum[] {
  const out: Extremum[] = [];
  const better = (x: number, y: number) => kind === 'min' ? x <= y : x >= y;
  for (const segment of survey.segments) {
    const s = segment.samples;
    for (let i = 1; i + 1 < s.length; i++) {
      if (!(better(s[i].value, s[i - 1].value) && better(s[i].value, s[i + 1].value))) continue;
      // A flat run is one plateau: examine it once, at its first sample.
      if (s[i].value === s[i - 1].value) continue;
      const refined = guard(survey, () => refineExtremum(survey.evaluate, s[i - 1].et, s[i + 1].et, kind, survey.toleranceS));
      if (!refined) continue;
      const last = out[out.length - 1];
      if (last && Math.abs(last.et - refined.et) <= 2 * survey.toleranceS) continue;
      out.push(refined);
    }
    if (includeEdges && s.length) {
      const first = s[0], end = s[s.length - 1];
      if (s.length === 1 || better(first.value, s[1].value)) out.push({ ...first, boundary: segment.startsAt });
      if (s.length > 1 && better(end.value, s[s.length - 2].value)) out.push({ ...end, boundary: segment.endsAt });
    }
  }
  return out.sort((a, b) => a.et - b.et);
}

/**
 * Every crossing of `level`, plus touches where a refined turning point
 * reaches the level within `valueTolerance` without crossing it.
 */
export function findCrossings(survey: ScalarSurvey, level: number, valueTolerance = 0): { crossings: Crossing[]; tangencies: Tangency[] } {
  const crossings: Crossing[] = [], tangencies: Tangency[] = [];
  const tol = survey.toleranceS;
  for (const segment of survey.segments) {
    const s = segment.samples;
    for (let i = 0; i + 1 < s.length; i++) {
      const a = s[i], b = s[i + 1];
      if ((a.value > level) !== (b.value > level)) {
        const et = guard(survey, () => refineCrossing(survey.evaluate, a, b, level, tol)) ?? (a.et + b.et) / 2;
        crossings.push({ et, direction: b.value > level ? 'rising' : 'falling' });
      }
    }
    // Turning points that may cross and recross between samples.
    for (let i = 1; i + 1 < s.length; i++) {
      const [a, m, b] = [s[i - 1], s[i], s[i + 1]];
      const isMax = m.value >= a.value && m.value >= b.value && m.value !== a.value;
      const isMin = m.value <= a.value && m.value <= b.value && m.value !== a.value;
      if (!isMax && !isMin) continue;
      // Already a sign change on either side: those crossings are found above.
      if ((a.value > level) !== (m.value > level) || (m.value > level) !== (b.value > level)) continue;
      const below = !(m.value > level);
      // Only a turning point that heads toward the level can reach it.
      if (isMax !== below) continue;
      const ext = guard(survey, () => refineExtremum(survey.evaluate, a.et, b.et, isMax ? 'max' : 'min', tol));
      if (!ext) continue;
      const d = ext.value - level;
      if (Math.abs(d) <= valueTolerance || d === 0) { tangencies.push({ et: ext.et, value: ext.value }); continue; }
      if ((ext.value > level) === below) {
        const peak = { et: ext.et, value: ext.value };
        const first = guard(survey, () => refineCrossing(survey.evaluate, a, peak, level, tol));
        const second = guard(survey, () => refineCrossing(survey.evaluate, peak, b, level, tol));
        if (first !== null && second !== null) {
          crossings.push({ et: first, direction: below ? 'rising' : 'falling' });
          crossings.push({ et: second, direction: below ? 'falling' : 'rising' });
        }
      }
    }
  }
  crossings.sort((x, y) => x.et - y.et);
  return { crossings, tangencies: tangencies.sort((x, y) => x.et - y.et) };
}

/** Intervals in which `value relation level` holds, with how each starts and ends. */
export function levelIntervals(survey: ScalarSurvey, level: number, relation: '>' | '<', crossings: readonly Crossing[]): LevelInterval[] {
  const out: LevelInterval[] = [];
  const holds = (v: number) => relation === '>' ? v > level : v < level;
  const entering: Crossing['direction'] = relation === '>' ? 'rising' : 'falling';
  for (const segment of survey.segments) {
    const inside = crossings.filter(c => c.et >= segment.start && c.et <= segment.end);
    const first = segment.samples[0];
    let open: LevelInterval | null = first && holds(first.value)
      ? { start: segment.start, end: segment.end, startsAt: segment.startsAt, endsAt: segment.endsAt } : null;
    for (const c of inside) {
      if (c.direction === entering && !open) open = { start: c.et, end: segment.end, startsAt: 'crossing', endsAt: segment.endsAt };
      else if (c.direction !== entering && open) { out.push({ ...open, end: c.et, endsAt: 'crossing' }); open = null; }
    }
    if (open) out.push(open);
  }
  return out;
}

/** Runs a refinement, turning a budget/abort stop into a recorded partial result. */
function guard<T>(survey: ScalarSurvey, run: () => T): T | null {
  if (survey.aborted || survey.budgetExhausted) return null;
  try { return run(); } catch (e) {
    if (e instanceof Aborted) { survey.aborted = true; return null; }
    if (e instanceof Budget) { survey.budgetExhausted = true; return null; }
    throw e;
  }
}

/** The sampled range of the scalar over the available stretches. */
export function sampledRange(survey: ScalarSurvey): { min: ScalarSample; max: ScalarSample } | null {
  let min: ScalarSample | null = null, max: ScalarSample | null = null;
  for (const s of survey.segments) for (const sample of s.samples) {
    if (!min || sample.value < min.value) min = sample;
    if (!max || sample.value > max.value) max = sample;
  }
  return min && max ? { min, max } : null;
}
