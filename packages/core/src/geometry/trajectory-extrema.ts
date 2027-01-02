import type { TrajectoryAnalysisOptions, TrajectoryAnalysisSource, TrajectoryExtremaQuery, TrajectoryExtremaResponse, TrajectoryExtremum, TrajectoryHeightInterval, TrajectoryIntervalBoundary } from '@cosmolabe/interop';
import type { MissionActivity } from '../MissionActivity.js';
import type { Universe } from '../Universe.js';
import type { Trajectory } from '../trajectories/Trajectory.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import { InterpolatedStatesTrajectory } from '../trajectories/InterpolatedStates.js';
import { WaypointTrajectory } from '../trajectories/WaypointTrajectory.js';
import { SpiceTrajectory } from '../trajectories/SpiceTrajectory.js';
import { bodyFixedToGeodetic } from '../geographic/coordinates.js';
import { etToDate } from '../time.js';
import type { InstantEvent, IntervalEvent } from './events/types.js';
export type { TrajectoryHeightMetric, TrajectoryExtremaQuery, TrajectoryExtremum, TrajectoryExtremaResponse, TrajectoryHeightInterval, TrajectoryIntervalBoundary, TrajectorySearchSummary, TrajectoryAnalysisOptions, TrajectoryAnalysisProgress } from '@cosmolabe/interop';
export type TrajectoryCoverageWindow = {
  start: number;
  end: number;
  startJulianDate?: number;
  endJulianDate?: number;
};
type Window = TrajectoryCoverageWindow;
export interface TrajectoryAnalysisProvider {
  activities: readonly MissionActivity[];
  /** Changes only when authoritative inputs change, never for cache residency. */
  revision(): unknown;
  source(object: string, et: number): TrajectoryAnalysisSource;
  /** Undefined means unknown, NOT unlimited known coverage. State probes still apply. */
  coverage?(object: string): readonly Window[] | undefined;
  /** True when {@link coverage} only bounds the object (its arcs and lifetime)
   * because its source coverage is unknown: sampled, but never called complete. */
  coverageUnknown?(object: string): boolean;
  knots?(object: string, window: Window): readonly number[];
  /** Declared source period, when known; never inferred from mission activities. */
  period?(object: string): number | undefined;
  /** May be asynchronous for hosts whose states come from a worker. */
  position(object: string, et: number, body: string, frame: string): readonly [
    number,
    number,
    number
  ] | null | Promise<readonly [number, number, number] | null>;
  /** Optional batched read of the same states. When present, each survey grid
   * is read with it in one request (a streamed catalog's analysis worker);
   * refinement still reads single epochs through {@link position}. */
  positions?(object: string, ets: readonly number[], body: string, frame: string): Promise<readonly (readonly [number, number, number] | null)[]>;
  /** Physical source height, in the exact requested reference datum/frame. No fallback. */
  terrain?(position: readonly [
    number,
    number,
    number
  ], query: TrajectoryExtremaQuery, options: TrajectoryAnalysisOptions): Promise<{
    heightKm: number;
    sourceUncertaintyKm: number | null;
  } | null>;
  /** Host yields to input/progress without making the algorithm depend on timers. */
  yield?(): Promise<void>;
}
/** Compare only outer endpoints in the source's actual XYZV binary64 encoding.
 * Interior gaps remain gaps, even if small. Sampling still uses the intersection:
 * neither state extrapolation nor endpoint movement is authorized by equivalence. */
export function assessTrajectoryCoverage(window: Window, coverage: readonly Window[] | undefined) {
  const pieces = coverage ? coverage.map(w => ({ ...w, start: Math.max(w.start, window.start), end: Math.min(w.end, window.end) })).filter(w => w.start <= w.end).sort((a,b) => a.start-b.start) : [window];
  const endpointReconciliations: NonNullable<TrajectoryExtremum['completeness']>['endpointReconciliations'] = [];
  const equivalent = (requestedEt: number, sourceEt: number, jd: number | undefined) => {
    if (jd === undefined || (jd-2451545)*86400 !== sourceEt || requestedEt/86400+2451545 !== jd) return false;
    endpointReconciliations.push({requestedEt,sourceEt,encoding:'julian-date-f64'});
    return true;
  };
  let edge=window.start, maximumGapSeconds=0;
  if (coverage) {
    for (const [i,piece] of pieces.entries()) {
      if (piece.start>edge && !(i===0 && equivalent(window.start,piece.start,piece.startJulianDate))) maximumGapSeconds=Math.max(maximumGapSeconds,piece.start-edge);
      edge=Math.max(edge,piece.end);
    }
    const last=pieces.at(-1);
    if (edge<window.end && !(last && equivalent(window.end,last.end,last.endJulianDate))) maximumGapSeconds=Math.max(maximumGapSeconds,window.end-edge);
  }
  return { pieces, temporal: !coverage ? 'unknown' as const : !pieces.length || maximumGapSeconds>0 ? 'partial' as const : 'complete' as const, maximumGapSeconds, endpointReconciliations };
}
/**
 * Default minimum prominence of a local peak or valley: 1 m. A turning point
 * must rise (or fall) at least this far relative to its surroundings to count.
 * A user-adjustable significance threshold that hides sub-metre wiggles of a
 * nearly flat profile (interpolation, grid seams, roundoff); it is not a
 * terrain resolution or a source error bound. Set `minProminenceKm: 0` for
 * every raw turning point.
 */
export const DEFAULT_MIN_PROMINENCE_KM = 0.001;
/** Heights within this of each other are equal when deciding which point bounds a peak. */
const PROMINENCE_TIE_KM = 1e-9;
/**
 * Topographic prominence of each candidate within one contiguous, time-ordered
 * run of samples, in km: how far a peak (direction 1) rises, or a
 * valley (direction -1) falls, above the higher of the two lowest points between
 * it and the nearest strictly more extreme point on each side (or the run's
 * edge). Equal points do not bound one another, so the answer never depends on
 * time order. The candidates are refined points between samples and join the
 * run for this.
 */
export function extremumProminence(run: readonly { et: number; value: number }[], candidates: readonly { et: number; value: number }[], direction: 1 | -1): number[] {
  if (!candidates.length) return [];
  // A candidate refined onto a sample's epoch replaces that sample.
  const at = new Set(candidates.map(p => p.et));
  const points = [...run.filter(p => !at.has(p.et)).map(p => ({ et: p.et, v: direction * p.value, c: -1 })), ...candidates.map((p, c) => ({ et: p.et, v: direction * p.value, c }))]
    .sort((a, b) => a.et - b.et || b.c - a.c);
  const n = points.length, v = points.map(p => p.v);
  // Which point bounds which compares heights on a 1 µm grid, so two peaks
  // equal but for arithmetic noise count as equal; relief uses exact heights.
  const level = v.map(x => Math.round(x / PROMINENCE_TIE_KM));
  // Sparse table for range minima.
  const table: Float64Array[] = [Float64Array.from(v)];
  for (let k = 1; (1 << k) <= n; k++) {
    const prev = table[k - 1], next = new Float64Array(n - (1 << k) + 1), half = 1 << (k - 1);
    for (let i = 0; i < next.length; i++) next[i] = Math.min(prev[i], prev[i + half]);
    table.push(next);
  }
  const rangeMin = (from: number, to: number) => {
    if (from > to) return Infinity;
    const k = 31 - Math.clz32(to - from + 1);
    return Math.min(table[k][from], table[k][to - (1 << k) + 1]);
  };
  const left = new Int32Array(n).fill(-1), right = new Int32Array(n).fill(n);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    while (stack.length && level[stack[stack.length - 1]] <= level[i]) stack.pop();
    left[i] = stack.length ? stack[stack.length - 1] : -1;
    stack.push(i);
  }
  stack.length = 0;
  for (let i = n - 1; i >= 0; i--) {
    // Strictly more extreme on both sides: an equal point never bounds, so two
    // equal peaks get the same prominence whichever comes first in time.
    while (stack.length && level[stack[stack.length - 1]] <= level[i]) stack.pop();
    right[i] = stack.length ? stack[stack.length - 1] : n;
    stack.push(i);
  }
  const out = new Array<number>(candidates.length).fill(0);
  for (let i = 0; i < n; i++) {
    const c = points[i].c;
    if (c < 0) continue;
    const baseLeft = rangeMin(left[i] + 1, i - 1), baseRight = rangeMin(i + 1, right[i] - 1);
    const base = Math.max(baseLeft, baseRight);
    out[c] = Number.isFinite(base) ? Math.max(0, v[i] - base) : 0;
  }
  return out;
}
function validFields(q: TrajectoryExtremaQuery): boolean {
  const ref = q?.reference;
  const radii = ref?.kind === 'sphere' ? [ref.radiusKm] : ref?.kind === 'ellipsoid' ? ref.radiiKm : [];
  const intervals = q?.scope?.kind === 'windows' ? q.scope.windows : [];
  return !!q && Array.isArray(q.objects) && q.objects.length > 0 && q.objects.length <= 32 && new Set(q.objects).size === q.objects.length && q.objects.every(s => typeof s === 'string' && s.length > 0)
    && typeof q.body === 'string' && !!q.body && typeof q.frame === 'string' && !!q.frame
    && ['radialHeightAboveReferenceSphere', 'heightAboveReferenceEllipsoid', 'heightAbovePhysicalTerrain'].includes(q.metric)
    && ['maximum', 'minimum'].includes(q.extremum) && radii.length > 0 && radii.every(r => Number.isFinite(r) && r > 0)
    && (ref.kind !== 'ellipsoid' || (radii.length === 3 && radii[0] === radii[1] && radii[2] <= radii[0]))
    && (q.metric !== 'radialHeightAboveReferenceSphere' || ref.kind === 'sphere')
    && (q.metric !== 'heightAboveReferenceEllipsoid' || ref.kind === 'ellipsoid')
    && Number.isFinite(q.stepSeconds) && q.stepSeconds > 0 && Number.isFinite(q.timeToleranceSeconds) && q.timeToleranceSeconds > 0 && q.timeToleranceSeconds <= q.stepSeconds
    && (q.sampling === undefined || q.sampling === 'adaptive' || q.sampling === 'fixed')
    && (q.maxEvaluations === undefined || (Number.isInteger(q.maxEvaluations) && q.maxEvaluations >= 1 && q.maxEvaluations <= 200000))
    && (q.scope?.kind === 'activities' || (q.scope?.kind === 'windows' && Array.isArray(intervals) && intervals.length > 0 && intervals.length <= 128 && intervals.every(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.start <= w.end)))
    && (q.scope.kind !== 'activities' || ((!q.scope.ids || (Array.isArray(q.scope.ids) && q.scope.ids.length <= 128 && q.scope.ids.every(id => typeof id === 'string'))) && (!q.scope.window || Number.isFinite(q.scope.window.start) && Number.isFinite(q.scope.window.end) && q.scope.window.start <= q.scope.window.end)))
    && (q.metric !== 'heightAbovePhysicalTerrain' || (!!q.terrain?.id && !!q.terrain?.revision))
    && (q.find === undefined || ['best', 'local', 'above', 'below'].includes(q.find))
    && (q.find === 'above' || q.find === 'below'
      ? typeof q.thresholdKm === 'number' && Number.isFinite(q.thresholdKm) && q.extremum === (q.find === 'above' ? 'maximum' : 'minimum')
      : q.find === 'local' ? q.thresholdKm === undefined || (typeof q.thresholdKm === 'number' && Number.isFinite(q.thresholdKm)) : q.thresholdKm === undefined)
    && (q.minProminenceKm === undefined || (q.find === 'local' && typeof q.minProminenceKm === 'number' && Number.isFinite(q.minProminenceKm) && q.minProminenceKm >= 0));
}
function valid(q: TrajectoryExtremaQuery): boolean {
  try {
    return validFields(q);
  }
  catch {
    return false;
  }
}
export function validateTrajectoryExtremaQuery(query: unknown): import('@cosmolabe/interop').TrajectoryAnalysisFault | undefined {
  return valid(query as TrajectoryExtremaQuery) ? undefined : { code: 'invalid-query', message: 'Explicit compatible metric/datum, frame, objects, scope and positive bounded sampling parameters required. Above/below spans need a finite thresholdKm with maximum/minimum respectively; a threshold filters only local extrema; minProminenceKm is a non-negative height for local extrema only.' };
}
/** Abandon this consumer's wait without cancelling a source request shared by
 * other terrain consumers. Late source completion cannot publish a result. */
function cancellableTerrain<T>(work: Promise<T>, signal: TrajectoryAnalysisOptions['signal']): Promise<T | null> {
  if (!signal?.addEventListener)
    return work;
  return new Promise((resolve, reject) => {
    const stop = () => { signal.removeEventListener?.('abort', stop); resolve(null); };
    signal.addEventListener!('abort', stop);
    work.then(value => { signal.removeEventListener?.('abort', stop); resolve(value); }, error => { signal.removeEventListener?.('abort', stop); reject(error); });
    if (signal.aborted)
      stop();
  });
}
/** Deterministic bounded search. Local refinement is not a proof of a global extremum.
 * Every value comes from the trajectory/physical source ports, never authored targets. */
export async function findTrajectoryExtrema(q: TrajectoryExtremaQuery, provider: TrajectoryAnalysisProvider, options: TrajectoryAnalysisOptions = {}): Promise<TrajectoryExtremaResponse> {
  const faults: TrajectoryExtremaResponse['faults'] = [];
  const results: TrajectoryExtremum[] = [];
  const intervals: TrajectoryHeightInterval[] = [];
  const spanMode = q?.find === 'above' || q?.find === 'below';
  const searches: NonNullable<TrajectoryExtremaResponse['searches']> = [];
  const response = (status: TrajectoryExtremaResponse['status']): TrajectoryExtremaResponse => ({ status, results, ...(spanMode ? { intervals } : {}), searches, faults });
  const invalid = validateTrajectoryExtremaQuery(q);
  if (invalid) {
    faults.push(invalid);
    return response('unavailable');
  }
  const revision = provider.revision();
  const interrupted = () => options.signal?.aborted ? 'cancelled' as const : provider.revision() !== revision ? 'stale' as const : null;
  const scope = q.scope;
  const jobs = q.objects.flatMap<{
    object: string;
    window: Window;
    activity: MissionActivity | undefined;
  }>(object => scope.kind === 'activities'
    ? provider.activities.filter(a => a.enabled !== false && a.vehicle === object && a.body === q.body && (!scope.ids || scope.ids.includes(a.id)) && (!scope.activityKind || a.kind === scope.activityKind) && (!scope.window || a.start <= scope.window.end && a.end >= scope.window.start)).map(a => ({ object, window: { start: Math.max(a.start, scope.window?.start ?? a.start), end: Math.min(a.end, scope.window?.end ?? a.end) }, activity: a }))
    : scope.windows.map(window => ({ object, window, activity: undefined })));
  if (!jobs.length || jobs.length > 128) {
    faults.push({ code: 'unavailable', message: 'No matching catalog intervals, or more than 128 intervals requested. Narrow the scope.' });
    return response('unavailable');
  }
  if (jobs.some(job => !Number.isFinite(etToDate(job.window.start).getTime()) || !Number.isFinite(etToDate(job.window.end).getTime()))) {
    faults.push({ code: 'invalid-query', message: 'Search epochs must be representable as UTC dates.' });
    return response('unavailable');
  }
  for (const object of q.objects)
    if (!jobs.some(j => j.object === object))
      faults.push({ code: 'unavailable', object, message: 'No matching catalog activity intervals for this object.' });
  let evaluations = 0;
  let yieldDeadline = performance.now() + 8;
  let furthest = 0;
  const report = (fraction: number, completedIntervals: number) => {
    furthest = Math.max(furthest, Math.min(1, fraction));
    options.onProgress?.(furthest, { completedIntervals, totalIntervals: jobs.length, evaluations });
  };
  const maximum = q.maxEvaluations ?? 200000;
  const direction = q.extremum === 'maximum' ? 1 : -1;
  const find = q.find ?? 'best';
  // Spans: `above` keeps heights strictly greater than the threshold.
  const toward = find === 'below' ? -1 : 1;
  const inside = (sample: { value: number } | null | undefined): boolean => !!sample && (find === 'above' ? sample.value > q.thresholdKm! : sample.value < q.thresholdKm!);
  let anyAvailable = false;
  for (const [index, job] of jobs.entries()) {
    const stopped = interrupted();
    if (stopped) {
      results.length = 0;
      intervals.length = 0;
      searches.length = 0;
      faults.push({ code: stopped, message: 'Analysis cancelled or its authoritative inputs changed.' });
      return response(stopped);
    }
    const { object, window, activity } = job;
    const assessed = assessTrajectoryCoverage(window, provider.coverage?.(object));
    // Unknown SPK coverage only weakens a window the catalog covers in full: a gap the
    // catalog establishes (an arc or lifetime ending inside the window) stays partial.
    const temporal = provider.coverageUnknown?.(object) && assessed.temporal === 'complete' ? { ...assessed, temporal: 'unknown' as const } : assessed;
    // Touching or overlapping coverage windows (adjacent catalog arcs, SPK
    // segments) are one continuous stretch: a real gap still separates pieces,
    // and source breakpoints inside a stretch still come from knots.
    const pieces = temporal.pieces.reduce<Window[]>((merged, piece) => {
      const last = merged.at(-1);
      if (last && piece.start <= last.end) last.end = Math.max(last.end, piece.end);
      else merged.push({ start: piece.start, end: piece.end });
      return merged;
    }, []);
    let missing = temporal.temporal === 'partial', budget = false, unavailableSamples = 0;
    type Sample = {
      et: number;
      value: number;
      position: readonly [
        number,
        number,
        number
      ];
      uncertainty: number | null;
    };
    let best: Sample | undefined;
    const cache = new Map<number, Sample | null>();
    /** States read ahead in one batch for the current survey grid. */
    const prefetched = new Map<number, readonly [number, number, number] | null>();
    /** Every epoch evaluated inside the current coverage piece, in evaluation order. */
    let pieceEntries: { et: number; sample: Sample | null }[] = [];
    let currentPiece: Window | undefined;
    /** Time the budget forced coarser than requested, or refinements it stopped. */
    const limited: Window[] = [];
    /** Epochs already registered in the current piece's entries. */
    let pieceSeen = new Set<number>();
    const register = (et: number, sample: Sample | null) => {
      if (currentPiece && et >= currentPiece.start && et <= currentPiece.end && !pieceSeen.has(et)) {
        pieceSeen.add(et);
        pieceEntries.push({ et, sample });
      }
    };
    const evaluate = async (et: number): Promise<Sample | null> => {
      if (cache.has(et)) {
        // A shared piece endpoint or an earlier refinement still belongs to this piece.
        const cached = cache.get(et)!;
        register(et, cached);
        return cached;
      }
      if (interrupted())
        return null;
      if (evaluations >= maximum) {
        budget = true;
        return null;
      }
      evaluations++;
      if (provider.yield && performance.now() >= yieldDeadline) {
        await provider.yield();
        yieldDeadline = performance.now() + 8;
        report((index + (et - window.start) / Math.max(1, window.end - window.start)) / jobs.length, index);
      }
      if (interrupted()) return null;
      let sample: Sample | null = null;
      try {
        const p = prefetched.has(et) ? prefetched.get(et)! : await provider.position(object, et, q.body, q.frame);
        prefetched.delete(et);
        if (p && p.every(Number.isFinite) && Math.hypot(...p) > 0) {
          const radius = Math.hypot(...p);
          const referenceHeight = q.reference.kind === 'sphere' ? radius - q.reference.radiusKm
            : bodyFixedToGeodetic({ xKm: p[0], yKm: p[1], zKm: p[2] }, { referenceShape: { kind: 'ellipsoid', radiiKm: [...q.reference.radiiKm] }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' }).heightKm!;
          const terrain = q.metric === 'heightAbovePhysicalTerrain' && provider.terrain ? await cancellableTerrain(provider.terrain(p, q, options), options.signal) : undefined;
          const value = q.metric === 'heightAbovePhysicalTerrain' ? terrain ? referenceHeight - terrain.heightKm : NaN : referenceHeight;
          if (Number.isFinite(value))
            sample = { et, value, position: p, uncertainty: terrain?.sourceUncertaintyKm ?? null };
        }
      }
      catch { /* Availability and conversion failures are data gaps, not invented samples. */ }
      if (!sample) {
        missing = true; unavailableSamples++;
      }
      else {
        anyAvailable = true;
        if (!best || direction * (sample.value - best.value) > 0 || (sample.value === best.value && et < best.et))
          best = sample;
      }
      cache.set(et, sample);
      register(et, sample);
      return sample;
    };
    const before = evaluations;
    let actualStep = 0;
    /** Golden-section refinement of one bracket a < m > b (dir 1) or a > m < b
     * (dir -1). Returns the best epoch evaluated inside the bracket. */
    const refine = async (a: Sample, m: Sample, b: Sample, dir: number): Promise<Sample> => {
      let peak = m;
      const keep = (s: Sample | null) => { if (s && dir * (s.value - peak.value) > 0) peak = s; return s; };
      let lo = a.et, hi = b.et;
      const ratio = (Math.sqrt(5) - 1) / 2;
      let x = hi - ratio * (hi - lo), y = lo + ratio * (hi - lo), sx = keep(await evaluate(x)), sy = keep(await evaluate(y));
      let iteration = 0;
      for (; iteration < 80 && hi - lo > q.timeToleranceSeconds && sx && sy && !budget && !interrupted(); iteration++) {
        if (dir * (sx.value - sy.value) > 0) {
          hi = y;
          y = x;
          sy = sx;
          x = hi - ratio * (hi - lo);
          sx = keep(await evaluate(x));
        }
        else {
          lo = x;
          x = y;
          sx = sy;
          y = lo + ratio * (hi - lo);
          sy = keep(await evaluate(y));
        }
      }
      // A refinement the budget stopped leaves its bracket unverified.
      if (budget && hi - lo > q.timeToleranceSeconds) limited.push({ start: lo, end: hi });
      return peak;
    };
    const localCandidates: Sample[] = [];
    // Each local candidate's rise above (or fall below) its surroundings, in km.
    const prominenceOf = new Map<Sample, number>();
    type Span = { kind: 'interval' | 'touch'; start: TrajectoryIntervalBoundary; end: TrajectoryIntervalBoundary; extreme: Sample | undefined };
    const jobSpans: Span[] = [];
    const boundary = (kind: TrajectoryIntervalBoundary['kind'], et: number, bracketSeconds: number | null, gap?: TrajectoryIntervalBoundary['gap']): TrajectoryIntervalBoundary => ({ kind, et, utc: etToDate(et).toISOString(), bracketSeconds, ...(kind === 'data-gap' && gap ? { gap } : {}) });
    /** Bisect between a verified-inside epoch and an outside or unavailable one.
     * The result is the last verified-inside epoch; a gap is never crossed. */
    const bisect = async (inEt: number, otherEt: number, otherGap: boolean): Promise<TrajectoryIntervalBoundary> => {
      let lo = inEt, hi = otherEt, gap = otherGap;
      while (Math.abs(hi - lo) > q.timeToleranceSeconds) {
        const mid = (lo + hi) / 2;
        if (mid === lo || mid === hi) break;
        const sample = await evaluate(mid);
        if (budget || interrupted()) return boundary('budget', lo, Math.abs(hi - lo));
        if (inside(sample)) lo = mid;
        else { hi = mid; gap = !sample; }
      }
      return boundary(gap ? 'data-gap' : 'crossing', lo, Math.abs(hi - lo), 'unevaluated');
    };
    const reconciled = (et: number) => temporal.endpointReconciliations.some(r => r.sourceEt === et);
    /** Threshold spans of one available coverage piece. Never bridged across
     * unavailable samples or across pieces. */
    const spans = async (piece: Window) => {
      const entries = [...pieceEntries].sort((a, b) => a.et - b.et);
      const atStart = piece.start <= window.start || reconciled(piece.start), atEnd = piece.end >= window.end || reconciled(piece.end);
      // An isolated exact threshold value whose neighbours are strictly on the
      // same side: an equality instant, not an interval and not a crossing.
      // A run of samples at the threshold (a parked vehicle at exactly that
      // height) is a plateau, not a series of touches, and yields no event.
      const at = (k: number) => entries[k]?.sample?.value === q.thresholdKm;
      for (let k = 1; k < entries.length - 1; k++) {
        const previous = entries[k - 1].sample, current = entries[k].sample, next = entries[k + 1].sample;
        if (current && previous && next && at(k) && !at(k - 1) && !at(k + 1) && inside(previous) === inside(next)) {
          const at = boundary('touch', current.et, null);
          jobSpans.push({ kind: 'touch', start: at, end: at, extreme: current });
        }
      }
      for (let i = 0; i < entries.length;) {
        if (!inside(entries[i].sample)) { i++; continue; }
        let j = i;
        while (j + 1 < entries.length && inside(entries[j + 1].sample)) j++;
        const start = i > 0 ? await bisect(entries[i].et, entries[i - 1].et, !entries[i - 1].sample)
          : entries[0].et === piece.start ? boundary(atStart ? 'window-edge' : 'data-gap', piece.start, null, 'source-coverage') : boundary('budget', entries[0].et, null);
        const end = j < entries.length - 1 ? await bisect(entries[j].et, entries[j + 1].et, !entries[j + 1].sample)
          : entries[j].et === piece.end ? boundary(atEnd ? 'window-edge' : 'data-gap', piece.end, null, 'source-coverage') : boundary('budget', entries[j].et, null);
        // The run's own samples include every refined turning point inside it.
        let extreme: Sample | undefined;
        for (let k = i; k <= j; k++) {
          const sample = entries[k].sample!;
          if (!extreme || toward * (sample.value - extreme.value) > 0) extreme = sample;
        }
        jobSpans.push({ kind: 'interval', start, end, extreme });
        i = j + 1;
      }
    };
    for (const [pieceIndex, piece] of pieces.entries()) {
      const knots = [...new Set([piece.start, ...(provider.knots?.(object, piece) ?? []).filter(t => Number.isFinite(t) && t > piece.start && t < piece.end), piece.end])].sort((a, b) => a - b);
      const times = new Set<number>(knots);
      // Leave room for local refinement and later objects/coverage intervals.
      // Known interpolation boundaries always survive the adaptive grid. A
      // declared period asks for at least 32 samples/orbit when budget permits.
      const remaining = maximum - evaluations;
      const share = Math.max(4, Math.floor(remaining / (jobs.length - index) / (pieces.length - pieceIndex) / 2));
      const target = Math.max(4, Math.min(4096, share) - 4 * knots.length);
      const period = provider.period?.(object);
      const scaleStep = Math.min((piece.end - piece.start) / target, period && Number.isFinite(period) && period > 0 ? period / 32 : Infinity);
      const step = q.sampling === 'adaptive' ? Math.max(q.stepSeconds, scaleStep) : q.stepSeconds;
      let undersampled = false;
      for (let k = 1; k < knots.length; k++) {
        const a = knots[k - 1], b = knots[k];
        // Four subdivisions per interpolation segment detect interior spline peaks,
        // even when the requested regular step exceeds a whole segment.
        let n = Math.max(4, Math.ceil((b - a) / step));
        // An insufficient budget still yields useful candidates. Never reject
        // a long segment before evaluating any states, or silently coarsen a
        // fixed override and call it complete.
        if (times.size + n - 1 > remaining) {
          undersampled = true;
          n = Math.max(1, remaining - times.size + 1);
          limited.push({ start: a, end: b });
        }
        for (let j = 1; j < n; j++)
          times.add(a + (b - a) * j / n);
      }
      const sampled: (Sample | null)[] = [];
      let previousTime: number | undefined;
      currentPiece = piece;
      pieceEntries = [];
      pieceSeen = new Set();
      // Samples an earlier piece already evaluated inside this one (a shared
      // endpoint of touching coverage windows) are this piece's samples too.
      for (const [et, sample] of cache) if (et >= piece.start && et <= piece.end) register(et, sample);
      const grid = [...times].sort((a, b) => a - b).filter(t => !cache.has(t)).slice(0, Math.max(0, maximum - evaluations));
      if (provider.positions && grid.length && !interrupted()) {
        try {
          for (let from = 0; from < grid.length && !interrupted(); from += 4096) {
            const part = grid.slice(from, from + 4096);
            const read = await provider.positions(object, part, q.body, q.frame);
            part.forEach((t, k) => prefetched.set(t, read[k] ?? null));
          }
        }
        catch { /* A failed batch read leaves epochs to single reads, which record gaps. */ }
      }
      for (const t of [...times].sort((a, b) => a - b)) {
        if (previousTime !== undefined) actualStep = Math.max(actualStep, t - previousTime);
        previousTime = t;
        sampled.push(await evaluate(t));
        if (budget || interrupted())
          break;
      }
      if (undersampled) budget = true;
      if (find === 'above' || find === 'below') {
        // Hidden excursions toward the threshold and each span's own extreme
        // need the toward-extrema refined; a span can only be split by a dip,
        // so away-extrema are refined only where the condition holds.
        for (let k = 1; k < sampled.length - 1 && !interrupted(); k++) {
          const a = sampled[k - 1], m = sampled[k], b = sampled[k + 1];
          if (!a || !m || !b || (a.value === m.value && b.value === m.value))
            continue;
          const dir = m.value >= a.value && m.value >= b.value ? 1 : m.value <= a.value && m.value <= b.value ? -1 : 0;
          if (!dir || !(dir === toward || inside(m)))
            continue;
          // A bracket the budget no longer allows refining is unverified time.
          if (budget) limited.push({ start: a.et, end: b.et });
          else await refine(a, m, b, dir);
        }
        await spans(piece);
        prefetched.clear();
        continue;
      }
      prefetched.clear();
      const pieceStart = localCandidates.length;
      // Refine every bracketed local candidate, rather than only the largest knot.
      for (let k = 1; k < sampled.length - 1 && !budget && !interrupted(); k++) {
        const a = sampled[k - 1], m = sampled[k], b = sampled[k + 1];
        if (!a || !m || !b || direction * (m.value - a.value) < 0 || direction * (m.value - b.value) < 0 || (a.value === m.value && b.value === m.value))
          continue;
        const peak = await refine(a, m, b, direction);
        // A local extremum must stand out from both bracket ends by more than
        // arithmetic noise: flat stretches are not turning points.
        const floor = Math.max(1e-12, 64 * Number.EPSILON * Math.hypot(...peak.position));
        if (find === 'local' && (direction * (peak.value - a.value) <= floor || direction * (peak.value - b.value) <= floor))
          continue;
        if (find === 'local') {
          const previous = localCandidates.at(-1);
          // Adjacent brackets of one plateau can converge on the same point.
          if (previous && peak.et - previous.et <= 2 * q.timeToleranceSeconds) {
            if (direction * (peak.value - previous.value) > 0) localCandidates[localCandidates.length - 1] = peak;
          }
          else localCandidates.push(peak);
        }
      }
      if (find === 'local') {
        // Prominence within each gap-free run of every epoch evaluated in this
        // piece, refinements included: an unavailable epoch found while refining
        // splits a run just as a missing grid sample does, so a gap can neither
        // make a candidate look larger nor join two stretches of data.
        const fresh = localCandidates.slice(pieceStart);
        let run: Sample[] = [];
        const flush = () => {
          if (!run.length) return;
          const first = run[0].et, last = run[run.length - 1].et;
          const inRun = fresh.filter(c => c.et > first && c.et < last);
          extremumProminence(run, inRun, direction).forEach((value, n) => prominenceOf.set(inRun[n], value));
          run = [];
        };
        for (const { sample } of [...pieceEntries].sort((a, b) => a.et - b.et)) {
          if (sample) run.push(sample);
          else flush();
        }
        flush();
      }
    }
    // The source says it cannot tell where it has data: sampling can be numerically
    // complete while an undeclared gap still hides events, so this is never complete.
    // Tracked apart from known missing time: a catalog gap leaves the rest of the
    // window covered only as far as the source can say, which here is not at all.
    const unknownCoverage = !!provider.coverageUnknown?.(object);
    const incomplete = missing || budget || unknownCoverage;
    if (missing || budget)
      faults.push({ code: budget ? 'budget' : 'unavailable', object, activityId: activity?.id, window, message: budget ? 'Evaluation budget exhausted; no global ranking is established.' : 'Some requested state, frame or finest physical terrain samples are unavailable.' });
    if (unknownCoverage)
      faults.push({ code: 'unavailable', object, activityId: activity?.id, window, message: missing || budget
        ? 'The source also cannot say which times it covers here, so a gap it does not declare could hide further events; no complete or full-scope result is established.'
        : 'The source cannot say which times it covers here. Every sample was read, but a gap it does not declare could hide events, so no complete or full-scope result is established.' });
    const completeness = (): NonNullable<TrajectoryExtremum['completeness']> => ({ temporal: temporal.temporal, ...(unknownCoverage ? { sourceCoverageUnknown: true } : {}), maximumGapSeconds: temporal.maximumGapSeconds, endpointReconciliations: temporal.endpointReconciliations, unavailableSamples, numerical: budget ? 'budget-limited' : 'complete' });
    const heightConvention = q.reference.kind === 'sphere' ? 'radial' as const : 'geodetic-normal' as const;
    const terrainOf = (sample: Sample | undefined) => q.metric === 'heightAbovePhysicalTerrain' ? { ...q.terrain!, sourceUncertaintyKm: sample?.uncertainty ?? null } : null;
    const record = (sample: Sample, id: string, candidate?: 'local'): TrajectoryExtremum => {
      const p = sample.position;
      return { id, ...(candidate ? { candidate } : {}), object, activityId: activity?.id ?? null, activityName: activity?.name ?? null, body: q.body, frame: q.frame,
        metric: q.metric, extremum: q.extremum, value: sample.value, units: 'km', et: sample.et, utc: etToDate(sample.et).toISOString(),
        location: { positionKm: [...p], latitudeDeg: Math.atan2(p[2], Math.hypot(p[0], p[1])) * 180 / Math.PI, longitudeDeg: Math.atan2(p[1], p[0]) * 180 / Math.PI, convention: 'planetocentric' },
        datum: q.reference, heightConvention, window, source: provider.source(object, sample.et), terrain: terrainOf(sample),
        completeness: completeness(),
        coverage: incomplete ? 'partial' : 'sampled-complete', method: { guarantee: 'sampled-and-locally-refined', stepSeconds: actualStep, timeToleranceSeconds: q.timeToleranceSeconds, evaluations: evaluations - before, heightErrorBoundKm: null,
          limits: candidate
            ? 'Every bracketed local extremum between sampled epochs, numerically refined. Window and coverage endpoints, and flat stretches without a turning point above arithmetic noise, are not local extrema. Two extrema inside one sampling step, or narrow unsampled extrema, may be missed. Time tolerance controls bracket width, not source accuracy or global height error.'
            : 'Endpoints and interpolation-segment subdivisions sampled; local brackets numerically refined. Narrow unsampled extrema or gaps may be missed. Time tolerance controls bracket width, not source accuracy or global height error.' } };
    };
    if (find === 'local') {
      const threshold = q.thresholdKm, minimum = q.minProminenceKm ?? DEFAULT_MIN_PROMINENCE_KM;
      localCandidates.filter(c => (threshold === undefined || direction * (c.value - threshold) > 0) && (prominenceOf.get(c) ?? 0) >= minimum)
        .forEach((c, n) => results.push({ ...record(c, `extremum:${index}.${n}`, 'local'), prominenceKm: prominenceOf.get(c) ?? 0 }));
    }
    else if (find === 'best' && best)
      results.push(record(best, `extremum:${index}`));
    searches.push({ object, activityId: activity?.id ?? null, window, coverage: incomplete ? 'partial' : 'sampled-complete', completeness: completeness(),
      matches: find === 'above' || find === 'below' ? jobSpans.length : find === 'local' ? results.filter(r => r.id.startsWith(`extremum:${index}.`)).length : best ? 1 : 0 });
    // Budget-limited time as sorted, disjoint ranges: each span asks one binary search.
    const limitedRanges = limited.sort((a, b) => a.start - b.start).reduce<Window[]>((merged, w) => {
      const last = merged.at(-1);
      if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
      else merged.push({ start: w.start, end: w.end });
      return merged;
    }, []);
    const overlapsLimited = (start: number, end: number) => {
      let lo = 0, hi = limitedRanges.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (limitedRanges[mid].end < start) lo = mid + 1; else hi = mid; }
      return lo < limitedRanges.length && limitedRanges[lo].start <= end;
    };
    for (const [n, span] of jobSpans.entries()) {
      const extreme = span.extreme;
      // Only the time this span covers decides its own completeness: a budget
      // stop elsewhere limits the collection, not an independent verified span.
      const undersampled = overlapsLimited(span.start.et, span.end.et);
      const partialReasons = [...new Set([span.start.kind, span.end.kind].filter(k => k === 'data-gap' || k === 'budget')), ...(undersampled ? ['undersampled' as const] : []),
        ...(unknownCoverage ? ['unknown-coverage' as const] : [])] as NonNullable<TrajectoryHeightInterval['partialReasons']>;
      intervals.push({ id: `interval:${index}.${n}`, kind: span.kind, object, activityId: activity?.id ?? null, activityName: activity?.name ?? null, body: q.body, frame: q.frame,
        metric: q.metric, condition: find as 'above' | 'below', thresholdKm: q.thresholdKm!, units: 'km',
        start: span.start.et, end: span.end.et, startUtc: span.start.utc, endUtc: span.end.utc, durationSeconds: span.end.et - span.start.et,
        startBoundary: span.start, endBoundary: span.end,
        extreme: extreme ? { kind: q.extremum, value: extreme.value, et: extreme.et, utc: etToDate(extreme.et).toISOString() } : null,
        datum: q.reference, heightConvention, window, source: provider.source(object, extreme?.et ?? span.start.et), terrain: terrainOf(extreme),
        coverage: partialReasons.length ? 'partial' : 'sampled-complete', ...(partialReasons.length ? { partialReasons } : {}),
        completeness: { ...completeness(), numerical: undersampled || partialReasons.includes('budget') ? 'budget-limited' : 'complete' },
        method: { guarantee: 'sampled-and-locally-refined', stepSeconds: actualStep, timeToleranceSeconds: q.timeToleranceSeconds, evaluations: evaluations - before, heightErrorBoundKm: null,
          limits: 'Sign changes between sampled epochs are bisected to the time tolerance; reported endpoints are the last verified epochs inside the span. Bracketed local extrema are refined to find excursions or dips between samples, but two turning points within one sampling step can hide a span. Never bridged across unavailable state or terrain samples. Time tolerance controls bracket width, not source accuracy or global height error.' } });
    }
    report((index + 1) / jobs.length, index + 1);
  }
  const stopped = interrupted();
  if (stopped) {
    results.length = 0;
    intervals.length = 0;
    searches.length = 0;
    faults.push({ code: stopped, message: 'Analysis cancelled or its authoritative inputs changed.' });
    return response(stopped);
  }
  if (find === 'best') {
    results.sort((a, b) => direction * (b.value - a.value) || a.et - b.et || a.object.localeCompare(b.object));
    return response(results.length ? faults.length ? 'partial' : 'complete' : 'unavailable');
  }
  // Every local extremum and every span is an answer in its own right; an
  // empty list is a valid result ("never above X") whenever samples existed.
  results.sort((a, b) => a.et - b.et || a.object.localeCompare(b.object));
  intervals.sort((a, b) => a.start - b.start || a.end - b.end || a.object.localeCompare(b.object));
  return response(anyAvailable ? faults.length ? 'partial' : 'complete' : 'unavailable');
}
function arcs(trajectory: Trajectory): {
  trajectory: Trajectory;
  start: number;
  end: number;
}[] {
  // Catalog arcs explicitly declare WaypointTrajectory's clamped endpoint
  // state valid through their window (including UTC/TDB rounding at landing).
  return trajectory instanceof CompositeTrajectory ? trajectory.arcs.flatMap(a => a.trajectory instanceof WaypointTrajectory
    ? [{ trajectory: a.trajectory, start: a.startTime, end: a.endTime }]
    : arcs(a.trajectory).map(w => ({ ...w, start: Math.max(w.start, a.startTime), end: Math.min(w.end, a.endTime) })))
    // A SPICE trajectory's own start and end are whatever playback has loaded
    // right now, so they never bound an analysis arc: its coverage comes from
    // the SPICE lookup (spiceWindows), which answers from the source itself.
    : [{ trajectory, start: trajectory instanceof SpiceTrajectory ? -Infinity : trajectory.startTime ?? -Infinity,
      end: trajectory instanceof SpiceTrajectory ? Infinity : trajectory.endTime ?? Infinity }];
}
/** Reuses Universe's coverage-aware state and required frame conversion for both
 * catalog interpolation and SPICE. Does not read render positions or move time. */
/** The resident-scene provider: states are read synchronously from the Universe. */
export type ResidentTrajectoryAnalysisProvider = Omit<TrajectoryAnalysisProvider, 'position'> & {
  position(object: string, et: number, body: string, frame: string): readonly [number, number, number] | null;
};
export interface UniverseTrajectoryAnalysisOptions {
  /**
   * SPICE coverage of a target, in place of the resident SPICE instance's:
   * a streamed catalog answers from its manifest working sets, not the
   * playback pool. Undefined means unknown for that target.
   */
  spiceCoverage?(spiceTarget: string): readonly Window[] | undefined;
}
export function universeTrajectoryAnalysisProvider(universe: Universe, revision: () => unknown, options: UniverseTrajectoryAnalysisOptions = {}): ResidentTrajectoryAnalysisProvider {
  // A SPICE target's coverage, or undefined when it cannot be read: an external
  // source with no answer, no SPICE instance, an unresolved name or a failing
  // lookup. Genuinely empty coverage is known ([]), not unknown.
  const resident = new Map<string, readonly Window[] | undefined>();
  const spiceCoverage = (target: string): readonly Window[] | undefined => {
    if (options.spiceCoverage) return options.spiceCoverage(target);
    if (resident.has(target)) return resident.get(target);
    let known: readonly Window[] | undefined;
    const spice = universe.spiceInstance;
    if (spice) {
      try {
        const id = Number.isInteger(Number(target)) ? Number(target) : spice.bodn2c(target);
        if (id != null) known = spice.spkcov(id).map(w => ({ start: w.start, end: w.end }));
      }
      catch { known = undefined; }
    }
    resident.set(target, known);
    return known;
  };
  // An arc's usable windows. Analytic and catalog arcs keep their declared
  // bounds. A SPICE arc takes its lookup's coverage, clipped to any enclosing
  // composite arc; only when that lookup is unknown does it fall back to the
  // trajectory's currently loaded span, and coverageUnknown reports that.
  const arcWindows = (arc: { trajectory: Trajectory; start: number; end: number }): Window[] => {
    if (!(arc.trajectory instanceof SpiceTrajectory)) return [{ start: arc.start, end: arc.end }];
    const t = arc.trajectory;
    const windows = spiceCoverage(t.spiceTarget) ?? [{ start: t.startTime ?? -Infinity, end: t.endTime ?? Infinity }];
    return windows.map(w => ({ start: Math.max(arc.start, w.start), end: Math.min(arc.end, w.end) })).filter(w => w.start <= w.end);
  };
  // Only SPICE lookups can be unknown.
  const coverageUnknown = (object: string) => {
    const b = universe.getBody(object);
    return !!b && arcs(b.trajectory).some(arc => arc.trajectory instanceof SpiceTrajectory && !spiceCoverage(arc.trajectory.spiceTarget));
  };
  return {
    coverageUnknown,
    revision, activities: universe.activities.list(),
    source: (object, et) => {
      const b = universe.getBody(object), p = b?.surfaceTrajectory;
      const availability = b?.trajectory.availabilityAt?.(et);
      return { id: availability?.provenance?.id ?? availability?.sourceId ?? (p ? object : null), revision: availability?.provenance?.version ?? null,
        ...(b?.description ? { description: b.description } : {}),
        classification: p?.purpose === 'synthetic-demo' || availability?.classification === 'synthetic' ? 'synthetic' : 'unknown' };
    },
    coverage: object => {
      const b = universe.getBody(object);
      if (!b)
        return [];
      return arcs(b.trajectory).flatMap(arc => {
        // Lifetime bounds stay; an unreadable SPICE lookup is reported through
        // coverageUnknown, never taken as known coverage.
        return arcWindows(arc).map(({ start, end }) => {
          const from=Math.max(start,b.existsFrom??-Infinity), until=Math.min(end,b.existsUntil??Infinity);
          const t=arc.trajectory;
          return { start:from,end:until,
            ...(t instanceof InterpolatedStatesTrajectory && from===t.startTime ? {startJulianDate:t.startJulianDate} : {}),
            ...(t instanceof InterpolatedStatesTrajectory && until===t.endTime ? {endJulianDate:t.endJulianDate} : {}) };
        }).filter(w => w.start <= w.end);
      });
    },
    knots: (object, window) => { const b = universe.getBody(object); return b ? arcs(b.trajectory).flatMap(a => [...arcWindows(a).flatMap(w => [w.start, w.end]), ...(a.trajectory.samplingBreakpoints?.(window.start, window.end) ?? [])]).filter(t => t >= window.start && t <= window.end) : []; },
    period: object => universe.getBody(object)?.trajectory.period,
    position: (object, et, body, frame) => {
      const b = universe.getBody(object);
      if (!b || !arcs(b.trajectory).some(a => arcWindows(a).some(w => et >= w.start && et <= w.end)))
        return null;
      if (universe.frames.get(frame)?.kind !== 'body-fixed')
        return null;
      return universe.stateIn(object, et, { center: body, frame }).position;
    },
  };
}
/** Existing event/timeline/3D consumers receive the same measured result. */
export function trajectoryExtremumEvent(result: TrajectoryExtremum, queryId: string): InstantEvent {
  const labels = { radialHeightAboveReferenceSphere: 'Radial sphere height', heightAboveReferenceEllipsoid: 'Ellipsoid height', heightAbovePhysicalTerrain: 'Physical terrain clearance' };
  return { id: result.id, queryId, kind: 'trajectory-extremum', temporality: 'instant', et: result.et, bodies: { observer: result.object, center: result.body }, primaryRole: 'observer',
    label: `${result.object}: ${result.activityName ?? result.extremum}`, metrics: [{ key: result.metric, label: labels[result.metric], value: result.value, unit: 'km', precision: 5 }], trajectoryAnalysis: result };
}
/** Threshold spans become ordinary interval events, and equality touches
 * explicit instants, for the shared timeline/list/selection model. */
export function trajectoryIntervalEvent(span: TrajectoryHeightInterval, queryId: string): InstantEvent | IntervalEvent {
  const verb = span.condition === 'above' ? 'above' : 'below';
  const threshold = `${span.thresholdKm} km`;
  const base = { id: span.id, queryId, kind: 'trajectory-extremum', bodies: { observer: span.object, center: span.body }, primaryRole: 'observer' as const, trajectoryInterval: span };
  if (span.kind === 'touch')
    return { ...base, temporality: 'instant', et: span.start, state: 'touch', label: `${span.object}: reaches ${threshold}`,
      metrics: [{ key: span.metric, label: 'Height', value: span.thresholdKm, unit: 'km', precision: 5 }] };
  return { ...base, temporality: 'interval', start: span.start, end: span.end, state: span.coverage === 'partial' ? 'partial' : verb,
    label: `${span.object}: ${verb} ${threshold}${span.activityName ? ` · ${span.activityName}` : ''}`,
    metrics: [
      { key: 'duration', label: 'Duration', value: span.durationSeconds, unit: 's', precision: 3 },
      ...(span.extreme ? [{ key: span.metric, label: span.condition === 'above' ? 'Peak' : 'Lowest', value: span.extreme.value, unit: 'km', precision: 5 }] : []),
    ] };
}
