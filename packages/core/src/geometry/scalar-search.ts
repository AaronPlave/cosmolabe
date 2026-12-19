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
 * - A sign change between two samples is always found and refined. A sample
 *   exactly at the level is the crossing (or, between samples on the same
 *   side, a touch); it is never refined away.
 * - A condition that both begins and ends between two samples is found only
 *   when the scalar's turning point is bracketed by three consecutive samples
 *   (every interior turning point is refined and checked against the level),
 *   so a short window or a grazing touch is caught when the scalar has one
 *   turning point per two steps. Two turning points inside one step can still
 *   hide an event. Keep the step below the shortest event of interest.
 * - A turning point within the first or last step of an available stretch is
 *   not bracketed by three samples and is not examined.
 * - Unavailable epochs split the window into available stretches and gaps,
 *   never bridged. A gap the survey samples is refined to the time tolerance.
 *   A gap shorter than one step that a refinement runs into is reported as
 *   the whole step (or steps) around it, and the stretch is split there: no
 *   crossing or extremum is guessed inside it. A gap shorter than one step
 *   that no refinement touches cannot be detected.
 * - A refinement the evaluation budget stops is treated the same way: its
 *   bracket becomes a reported gap, never a midpoint guess.
 *
 * The scalar may be evaluated asynchronously (e.g. in a SPICE worker over a
 * mission's kernel manifest, #471), and the survey may take its samples in
 * batches; the result is the same as evaluating each epoch in turn.
 */
import type { EtInterval } from './events/types.js';

/** A scalar at one epoch, or why it has none. */
export type ScalarValue = number | { unavailable: string };
export type ScalarFunction = (et: number) => ScalarValue | Promise<ScalarValue>;
/** The scalar at many epochs at once (one worker round trip): exactly the values `f` gives at each. */
export type ScalarBatch = (ets: readonly number[]) => Promise<readonly ScalarValue[]>;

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
  /** Takes the survey's samples many at a time, when evaluating one at a time would be slow. */
  batch?: ScalarBatch;
  /** Samples per batch (default 512). */
  batchSize?: number;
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

/** A refinement that could not finish: data missing inside its bracket, or the budget ran out. */
interface Unresolved extends EtInterval { reason: string }

export interface ScalarSurvey {
  segments: AvailableSegment[];
  gaps: ScalarGap[];
  evaluations: number;
  aborted: boolean;
  budgetExhausted: boolean;
  /** The evaluator, counted against the same budget, for refinement. */
  evaluate: (et: number) => Promise<ScalarValue>;
  toleranceS: number;
  /** Refinements that failed since the last {@link settleSurvey}. */
  unresolved: Unresolved[];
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
const BUDGET_REASON = 'The search reached its evaluation budget before this stretch was resolved.';

class Budget extends Error {}
class Aborted extends Error { constructor() { super('Search cancelled.'); } }
/** The scalar is unavailable at an epoch a refinement needed. */
class Missing extends Error {
  readonly et: number;
  readonly reason: string;
  constructor(et: number, reason: string) { super(reason); this.et = et; this.reason = reason; }
}

/** Samples the window and splits it into available stretches and gaps. */
export async function surveyScalar(f: ScalarFunction, options: ScalarSearchOptions): Promise<ScalarSurvey> {
  const { window, step } = options;
  const toleranceS = options.toleranceS ?? Math.min(1, step / 1000);
  const max = options.maxEvaluations ?? 500_000;
  let evaluations = 0;
  // Values a batch fetched ahead of the survey reaching them, by epoch.
  const ahead = new Map<number, ScalarValue>();
  const finite = (v: ScalarValue): ScalarValue => typeof v === 'number' && !Number.isFinite(v) ? { unavailable: 'Not a finite value at this epoch.' } : v;
  const evaluate = async (et: number): Promise<ScalarValue> => {
    if (options.signal?.aborted) throw new Aborted();
    if (++evaluations > max) throw new Budget();
    const known = ahead.get(et);
    if (known !== undefined) { ahead.delete(et); return known; }
    return finite(await f(et));
  };
  const survey: ScalarSurvey = { segments: [], gaps: [], evaluations: 0, aborted: false, budgetExhausted: false, evaluate, toleranceS, unresolved: [] };
  const count = Math.max(1, Math.ceil((window.end - window.start) / step));
  const sampleAt = (i: number) => i === count ? window.end : window.start + i * step;
  const batchSize = Math.max(1, options.batchSize ?? 512);
  let fetchedTo = -1;
  let current: AvailableSegment | null = null;
  let gapStart: { et: number; reason: string } | null = null;
  let previous: { et: number; value: ScalarValue } | null = null;
  try {
    for (let i = 0; i <= count; i++) {
      if (options.batch && i > fetchedTo) {
        // Never fetch past what the budget allows; evaluate() still counts each sample.
        const last = Math.min(count, i + batchSize - 1, i + Math.max(0, max - evaluations) - 1);
        if (last >= i) {
          if (options.signal?.aborted) throw new Aborted();
          const ets = Array.from({ length: last - i + 1 }, (_, k) => sampleAt(i + k));
          const values = await options.batch(ets);
          if (values.length !== ets.length) throw new Error('A scalar batch returned the wrong number of values.');
          ets.forEach((et, k) => ahead.set(et, finite(values[k])));
          fetchedTo = last;
        }
      }
      const et = sampleAt(i);
      const value = await evaluate(et);
      if (previous && typeof previous.value === 'number' !== (typeof value === 'number')) {
        // Availability changes inside this step: refine the edge.
        const edge = await refineAvailabilityEdge(evaluate, previous.et, et, typeof previous.value === 'number', toleranceS);
        if (current) {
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
    // Everything after the last evaluated sample is unsearched, not available.
    const reached = current ? current.end : gapStart ? gapStart.et : previous ? previous.et : window.start;
    if (current) { current.endsAt = 'gap'; survey.segments.push(current); }
    if (gapStart) survey.gaps.push({ start: gapStart.et, end: reached, reason: gapStart.reason });
    if (reached < window.end) survey.gaps.push({ start: reached, end: window.end, reason: survey.aborted ? 'Search cancelled.' : BUDGET_REASON });
  }
  ahead.clear();
  survey.evaluations = evaluations;
  return survey;
}

async function refineAvailabilityEdge(evaluate: (et: number) => Promise<ScalarValue>, a: number, b: number, availableAtA: boolean, tol: number): Promise<{ available: ScalarSample; reason: string }> {
  let good = a, bad = b, reason = '';
  let goodValue = Number.NaN;
  if (!availableAtA) { good = b; bad = a; }
  const first = await evaluate(good);
  if (typeof first === 'number') goodValue = first;
  const badFirst = await evaluate(bad);
  if (typeof badFirst !== 'number') reason = badFirst.unavailable;
  while (Math.abs(good - bad) > tol) {
    const mid = (good + bad) / 2;
    const v = await evaluate(mid);
    if (typeof v === 'number') { good = mid; goodValue = v; } else { bad = mid; reason = v.unavailable; }
  }
  return { available: { et: good, value: goodValue }, reason };
}

async function required(evaluate: (et: number) => ScalarValue | Promise<ScalarValue>, et: number): Promise<number> {
  const v = await evaluate(et);
  if (typeof v !== 'number') throw new Missing(et, v.unavailable);
  return v;
}

/**
 * Root of `f − level` in a bracket whose ends are on opposite sides of (or
 * exactly at) the level, to the time tolerance (Illinois regula falsi with
 * periodic bisection). An end exactly at the level is the root. Throws
 * `Missing` (via the evaluator) when the scalar is unavailable inside.
 */
export async function refineCrossing(evaluate: (et: number) => ScalarValue | Promise<ScalarValue>, a: ScalarSample, b: ScalarSample, level: number, tol: number): Promise<number> {
  let t0 = a.et, f0 = a.value - level, t1 = b.et, f1 = b.value - level;
  if (f0 === 0) return t0;
  if (f1 === 0) return t1;
  if (f0 * f1 > 0) throw new RangeError('refineCrossing needs a sign-changing bracket.');
  let side = 0;
  for (let i = 0; i < 400 && Math.abs(t1 - t0) > tol; i++) {
    let t = i % 4 === 3 ? (t0 + t1) / 2 : (t0 * f1 - t1 * f0) / (f1 - f0);
    if (!(t > Math.min(t0, t1) && t < Math.max(t0, t1))) t = (t0 + t1) / 2;
    const ft = await required(evaluate, t) - level;
    if (ft === 0) return t;
    if (ft * f1 > 0) { t1 = t; f1 = ft; if (side === -1) f0 /= 2; side = -1; }
    else { t0 = t; f0 = ft; if (side === 1) f1 /= 2; side = 1; }
  }
  return (t0 + t1) / 2;
}

/** Golden-section refinement of a bracketed turning point. Throws `Missing` when the scalar is unavailable inside. */
export async function refineExtremum(evaluate: (et: number) => ScalarValue | Promise<ScalarValue>, a: number, b: number, kind: 'min' | 'max', tol: number): Promise<ScalarSample> {
  const sign = kind === 'min' ? 1 : -1;
  const g = async (t: number) => sign * await required(evaluate, t);
  let x1 = b - GOLDEN * (b - a), x2 = a + GOLDEN * (b - a);
  let f1 = await g(x1), f2 = await g(x2);
  while (b - a > tol) {
    if (f1 < f2) { b = x2; x2 = x1; f2 = f1; x1 = b - GOLDEN * (b - a); f1 = await g(x1); }
    else { a = x1; x1 = x2; f1 = f2; x2 = a + GOLDEN * (b - a); f2 = await g(x2); }
  }
  const et = (a + b) / 2;
  return { et, value: sign * await g(et) };
}

/**
 * Runs a refinement over `bracket`. A missing epoch or a spent budget is
 * recorded as unresolved (to become a gap at {@link settleSurvey}) and gives
 * null — never a guessed value. Once the budget is spent, later refinements
 * are recorded unresolved without evaluating.
 */
async function guard<T>(survey: ScalarSurvey, bracket: EtInterval, run: () => Promise<T>): Promise<T | null> {
  if (survey.aborted) throw new Aborted();
  if (survey.budgetExhausted) { survey.unresolved.push({ ...bracket, reason: BUDGET_REASON }); return null; }
  try { return await run(); } catch (e) {
    if (e instanceof Aborted) { survey.aborted = true; throw e; }
    if (e instanceof Budget) { survey.budgetExhausted = true; survey.unresolved.push({ ...bracket, reason: BUDGET_REASON }); return null; }
    if (e instanceof Missing) { survey.unresolved.push({ start: e.et, end: e.et, reason: e.reason }); return null; }
    throw e;
  }
}

/**
 * Turns failed refinements into gaps: the sampled step(s) around each one are
 * cut out of their stretch, which is split there. Call after all refinement,
 * before {@link levelIntervals}; then drop results outside the stretches with
 * {@link isCovered}.
 */
export function settleSurvey(survey: ScalarSurvey): void {
  if (!survey.unresolved.length) return;
  const segments: AvailableSegment[] = [];
  for (const seg of survey.segments) {
    const s = seg.samples;
    // Every failure that touches this stretch becomes a cut between the
    // samples that bound it: the last at or before it (i) and the first at or
    // after it (j); a missing epoch is never a sample itself. Cuts are taken
    // against the stretch's original samples and merged before splitting, so
    // overlapping or adjoining failures can't hide one another.
    const cuts: { i: number; j: number; reasons: string[] }[] = [];
    for (const u of survey.unresolved) {
      if (!(seg.start <= u.end && seg.end >= u.start)) continue;
      let i = -1; while (i + 1 < s.length && s[i + 1].et <= u.start) i++;
      let j = s.length; while (j - 1 >= 0 && s[j - 1].et >= u.end) j--;
      const cutStart = i >= 0 ? s[i].et : seg.start, cutEnd = j < s.length ? s[j].et : seg.end;
      if (cutEnd > cutStart) cuts.push({ i, j, reasons: [u.reason] });
    }
    if (!cuts.length) { segments.push(seg); continue; }
    cuts.sort((a, b) => a.i - b.i);
    const merged = [cuts[0]];
    for (const c of cuts.slice(1)) {
      const last = merged[merged.length - 1];
      if (c.i <= last.j) {
        last.j = Math.max(last.j, c.j);
        for (const r of c.reasons) if (!last.reasons.includes(r)) last.reasons.push(r);
      } else merged.push(c);
    }
    // Pieces of the stretch that survive between the cuts.
    let from = 0;
    merged.forEach((c, k) => {
      if (c.i >= from) {
        const samples = s.slice(from, c.i + 1);
        segments.push({ start: k === 0 ? seg.start : samples[0].et, end: samples[samples.length - 1].et, startsAt: k === 0 ? seg.startsAt : 'gap', endsAt: 'gap', samples });
      }
      survey.gaps.push({
        start: c.i >= 0 ? s[c.i].et : seg.start,
        end: c.j < s.length ? s[c.j].et : seg.end,
        reason: `${c.reasons.join('; ')} (found while refining between samples)`,
      });
      from = c.j;
    });
    if (from < s.length) {
      const samples = s.slice(from);
      segments.push({ start: samples[0].et, end: seg.end, startsAt: 'gap', endsAt: seg.endsAt, samples });
    }
  }
  survey.segments = segments;
  survey.unresolved = [];
  survey.gaps.sort((a, b) => a.start - b.start);
}

/** Whether an instant lies in an available stretch (after {@link settleSurvey}). */
export function isCovered(survey: ScalarSurvey, et: number): boolean {
  return survey.segments.some(s => et >= s.start && et <= s.end);
}

/** Interior turning points of each segment, refined. */
export async function findExtrema(survey: ScalarSurvey, kind: 'min' | 'max', includeEdges = false): Promise<Extremum[]> {
  const out: Extremum[] = [];
  const better = (x: number, y: number) => kind === 'min' ? x <= y : x >= y;
  for (const segment of survey.segments) {
    const s = segment.samples;
    for (let i = 1; i + 1 < s.length; i++) {
      if (!(better(s[i].value, s[i - 1].value) && better(s[i].value, s[i + 1].value))) continue;
      // A flat run is one plateau: examine it once, at its first sample.
      if (s[i].value === s[i - 1].value) continue;
      const refined = await guard(survey, { start: s[i - 1].et, end: s[i + 1].et }, () => refineExtremum(survey.evaluate, s[i - 1].et, s[i + 1].et, kind, survey.toleranceS));
      if (!refined) continue;
      // Golden section can only stay near the middle sample; keep whichever is better.
      const best = better(refined.value, s[i].value) ? refined : s[i];
      const last = out[out.length - 1];
      if (last && Math.abs(last.et - best.et) <= 2 * survey.toleranceS) continue;
      out.push(best);
    }
  }
  if (includeEdges) out.push(...edgeExtrema(survey, kind));
  return out.sort((a, b) => a.et - b.et);
}

/** Stretch ends that are better than their neighbouring sample: extremes the window or a gap cut off. */
export function edgeExtrema(survey: ScalarSurvey, kind: 'min' | 'max'): Extremum[] {
  const out: Extremum[] = [];
  const better = (x: number, y: number) => kind === 'min' ? x <= y : x >= y;
  for (const segment of survey.segments) {
    const s = segment.samples;
    if (!s.length) continue;
    const first = s[0], end = s[s.length - 1];
    if (s.length === 1 || better(first.value, s[1].value)) out.push({ ...first, boundary: segment.startsAt });
    if (s.length > 1 && better(end.value, s[s.length - 2].value)) out.push({ ...end, boundary: segment.endsAt });
  }
  return out;
}

export interface LevelAnalysis {
  crossings: Crossing[];
  tangencies: Tangency[];
  /** Refined turning points examined against the level (evidence for interval extremes). */
  turningPoints: ScalarSample[];
}

/**
 * Every crossing of `level`, plus touches: a sample exactly at the level
 * between samples on the same side, or a refined turning point that reaches
 * the level within `valueTolerance` without crossing it. A turning point that
 * does cross is always two crossings, however close to the level it peaks.
 */
export async function findCrossings(survey: ScalarSurvey, level: number, valueTolerance = 0): Promise<LevelAnalysis> {
  const crossings: Crossing[] = [], tangencies: Tangency[] = [], turningPoints: ScalarSample[] = [];
  const tol = survey.toleranceS;
  const sign = (v: number) => v > level ? 1 : v < level ? -1 : 0;
  for (const segment of survey.segments) {
    const s = segment.samples;
    // Sign changes, with samples exactly at the level as the crossing (or touch) itself.
    let p = -1;
    for (let i = 0; i < s.length; i++) {
      const si = sign(s[i].value);
      if (si === 0) continue;
      // A stretch that opens exactly at the level crosses there, toward this side.
      if (p < 0 && i > 0) crossings.push({ et: s[i - 1].et, direction: si > 0 ? 'rising' : 'falling' });
      if (p >= 0) {
        const sp = sign(s[p].value);
        if (i === p + 1) {
          if (sp !== si) {
            const a = s[p], b = s[i];
            const et = await guard(survey, { start: a.et, end: b.et }, () => refineCrossing(survey.evaluate, a, b, level, tol));
            if (et !== null) crossings.push({ et, direction: si > 0 ? 'rising' : 'falling' });
          }
        } else {
          // s[p+1..i-1] are exactly at the level.
          const firstZero = s[p + 1], lastZero = s[i - 1];
          if (sp !== si) crossings.push({ et: si > 0 ? lastZero.et : firstZero.et, direction: si > 0 ? 'rising' : 'falling' });
          else tangencies.push({ et: s[p + 1 + Math.floor((i - p - 2) / 2)].et, value: level });
        }
      }
      p = i;
    }
    // A stretch that closes exactly at the level crosses there, leaving this side.
    if (p >= 0 && p < s.length - 1) crossings.push({ et: s[p + 1].et, direction: sign(s[p].value) > 0 ? 'falling' : 'rising' });
    // Turning points that may cross and recross between samples.
    for (let i = 1; i + 1 < s.length; i++) {
      const [a, m, b] = [s[i - 1], s[i], s[i + 1]];
      const side = sign(m.value);
      if (side === 0 || sign(a.value) !== side || sign(b.value) !== side) continue;
      const isMax = m.value >= a.value && m.value >= b.value && m.value !== a.value;
      const isMin = m.value <= a.value && m.value <= b.value && m.value !== a.value;
      if (!isMax && !isMin) continue;
      // Only a turning point that heads toward the level can reach it.
      if (isMax !== (side < 0)) continue;
      const ext = await guard(survey, { start: a.et, end: b.et }, () => refineExtremum(survey.evaluate, a.et, b.et, isMax ? 'max' : 'min', tol));
      if (!ext) continue;
      turningPoints.push(ext);
      const d = ext.value - level;
      if (d !== 0 && sign(ext.value) !== side) {
        const first = await guard(survey, { start: a.et, end: ext.et }, () => refineCrossing(survey.evaluate, a, ext, level, tol));
        const second = await guard(survey, { start: ext.et, end: b.et }, () => refineCrossing(survey.evaluate, ext, b, level, tol));
        if (first !== null && second !== null) {
          crossings.push({ et: first, direction: side < 0 ? 'rising' : 'falling' });
          crossings.push({ et: second, direction: side < 0 ? 'falling' : 'rising' });
        }
      } else if (d === 0 || Math.abs(d) <= valueTolerance) {
        tangencies.push({ et: ext.et, value: ext.value });
      }
    }
  }
  crossings.sort((x, y) => x.et - y.et);
  return { crossings, tangencies: tangencies.sort((x, y) => x.et - y.et), turningPoints };
}

/**
 * Intervals in which `value relation level` holds, with how each starts and
 * ends. A stretch that starts exactly at the level takes its state from its
 * first sample off the level: the interval then starts at the stretch's edge,
 * since whether the scalar crossed there is unknown.
 */
export function levelIntervals(survey: ScalarSurvey, level: number, relation: '>' | '<', crossings: readonly Crossing[]): LevelInterval[] {
  const out: LevelInterval[] = [];
  const holds = (v: number) => relation === '>' ? v > level : v < level;
  const entering: Crossing['direction'] = relation === '>' ? 'rising' : 'falling';
  for (const segment of survey.segments) {
    const inside = crossings.filter(c => c.et >= segment.start && c.et <= segment.end);
    const first = segment.samples.find(x => x.value !== level);
    // A crossing at the stretch's very first instant sets the state; it does not open a second interval.
    let open: LevelInterval | null = first && holds(first.value) && !(inside[0]?.et === segment.start && inside[0].direction === entering)
      ? { start: segment.start, end: segment.end, startsAt: segment.startsAt, endsAt: segment.endsAt } : null;
    for (const c of inside) {
      if (c.direction === entering && !open) open = { start: c.et, end: segment.end, startsAt: 'crossing', endsAt: segment.endsAt };
      else if (c.direction !== entering && open) { out.push({ ...open, end: c.et, endsAt: 'crossing' }); open = null; }
    }
    if (open) out.push(open);
  }
  // A single instant between gaps (or a gap and the window's edge) is not a window.
  return out.filter(w => w.end > w.start);
}

/**
 * The extreme value inside an interval, from every piece of refined evidence:
 * samples in it, refined turning points in it, and its crossing ends (where
 * the value is the level). Null only for an interval with no evidence.
 */
export function intervalExtreme(survey: ScalarSurvey, interval: LevelInterval, kind: 'min' | 'max', level: number, refined: readonly ScalarSample[]): ScalarSample | null {
  const inside = (x: ScalarSample) => x.et >= interval.start && x.et <= interval.end;
  const candidates: ScalarSample[] = [
    ...survey.segments.flatMap(seg => seg.samples.filter(inside)),
    ...refined.filter(inside),
    ...(interval.startsAt === 'crossing' ? [{ et: interval.start, value: level }] : []),
    ...(interval.endsAt === 'crossing' ? [{ et: interval.end, value: level }] : []),
  ];
  return candidates.reduce<ScalarSample | null>((best, x) => !best || (kind === 'min' ? x.value < best.value : x.value > best.value) ? x : best, null);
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
