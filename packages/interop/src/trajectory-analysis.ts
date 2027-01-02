/** Serializable numerical-analysis contract shared by hosts and the engine. */
export type TrajectoryHeightMetric = 'radialHeightAboveReferenceSphere' | 'heightAboveReferenceEllipsoid' | 'heightAbovePhysicalTerrain';
export interface TrajectoryExtremaQuery {
  objects: readonly string[];
  body: string;
  frame: string;
  metric: TrajectoryHeightMetric;
  /** Direction of the height extreme. For `find: 'above'` this must be
   * `maximum` (each span reports its peak); for `find: 'below'`, `minimum`. */
  extremum: 'maximum' | 'minimum';
  /**
   * What to find (default `best`):
   * - `best`: the single best sampled, locally refined candidate per object/interval.
   * - `local`: every locally bracketed and refined peak (`maximum`) or valley
   *   (`minimum`). Optionally filtered by {@link thresholdKm}: peaks strictly
   *   higher, valleys strictly lower. Window endpoints are not local extrema.
   * - `above` / `below`: every continuous span in which the height stays
   *   strictly above / below {@link thresholdKm}, returned in `intervals`.
   *   "All peaks above X" (`local`) is not "all periods above X" (`above`).
   */
  find?: 'best' | 'local' | 'above' | 'below';
  /** Required for `above`/`below`; optional candidate filter for `local`; not allowed for `best`. */
  thresholdKm?: number;
  /**
   * `local` only: the smallest prominence a peak or valley must have, in km:
   * how far it rises (or falls) relative to the lowest (or highest) ground
   * between it and the nearest more extreme point on each side, within one
   * run of samples with no gap. Default 0.001 (1 m); 0 lists every raw
   * turning point. Unlike {@link thresholdKm} this is relative, not absolute.
   */
  minProminenceKm?: number;
  /** Explicit datum. Never inferred from display geometry. */
  reference: {
    kind: 'sphere';
    radiusKm: number;
  } | {
    kind: 'ellipsoid';
    radiiKm: readonly [
      number,
      number,
      number
    ];
  };
  scope: {
    kind: 'activities';
    ids?: readonly string[];
    activityKind?: string;
    window?: {
      start: number;
      end: number;
    };
  } | {
    kind: 'windows';
    windows: readonly {
      start: number;
      end: number;
    }[];
  };
  stepSeconds: number;
  /** Fixed preserves the explicit maximum step (also the legacy default).
   * Adaptive treats stepSeconds as a lower limit and reports the actual spacing. */
  sampling?: 'adaptive' | 'fixed';
  timeToleranceSeconds: number;
  maxEvaluations?: number;
  terrain?: {
    id: string;
    revision: string;
  };
}
export interface TrajectoryAnalysisSource {
  id: string | null;
  revision: string | null;
  classification: 'synthetic' | 'source-observed' | 'unknown';
  /** Catalog source notes, including estimated reconstruction limitations.
   * These do not establish an observed classification or accuracy bound. */
  description?: string;
}
export interface TrajectoryExtremum {
  id: string;
  /** `local` marks one of every bracketed local extremum; absent/`best` is the
   * single best candidate of its interval. */
  candidate?: 'best' | 'local';
  /** `local` candidates: their prominence in km (see `minProminenceKm`). */
  prominenceKm?: number;
  object: string;
  activityId: string | null;
  activityName: string | null;
  body: string;
  frame: string;
  metric: TrajectoryHeightMetric;
  extremum: 'maximum' | 'minimum';
  value: number;
  units: 'km';
  et: number;
  utc: string;
  location: {
    positionKm: readonly [
      number,
      number,
      number
    ];
    latitudeDeg: number;
    longitudeDeg: number;
    convention: 'planetocentric';
  };
  datum: TrajectoryExtremaQuery['reference'];
  heightConvention: 'radial' | 'geodetic-normal';
  window: {
    start: number;
    end: number;
  };
  source: TrajectoryAnalysisSource;
  terrain: {
    id: string;
    revision: string;
    sourceUncertaintyKm: number | null;
  } | null;
  coverage: 'sampled-complete' | 'partial';
  /** Separate temporal representation, failed samples and numerical search limits.
   * Optional for older hosts. No scientific/source accuracy is implied. */
  completeness?: {
    temporal: 'complete' | 'partial' | 'unknown';
    /** True when the source cannot say which times it covers, tracked apart from
     * `temporal`: a known gap (a lifetime ending inside the window) makes
     * `temporal` partial, but the covered stretch can still hide undeclared gaps. */
    sourceCoverageUnknown?: boolean;
    maximumGapSeconds: number;
    endpointReconciliations: { requestedEt: number; sourceEt: number; encoding: 'julian-date-f64' }[];
    unavailableSamples: number;
    numerical: 'complete' | 'budget-limited';
  };
  method: {
    guarantee: 'sampled-and-locally-refined';
    stepSeconds: number;
    timeToleranceSeconds: number;
    evaluations: number;
    /** No derivative/terrain regularity bound: cannot certify a global height error. */
    heightErrorBoundKm: null;
    limits: string;
  };
}
/** How a threshold span begins or ends. Only `crossing` and `window-edge` are
 * verified boundaries; `data-gap` and `budget` mean the condition was last
 * verified there and the span is partial, never bridged across the gap. */
export interface TrajectoryIntervalBoundary {
  kind: 'crossing' | 'window-edge' | 'data-gap' | 'budget' | 'touch';
  et: number;
  utc: string;
  /** Width of the final bracket: the boundary lies within this many seconds
   * outside the reported epoch. Null at window edges and touches. */
  bracketSeconds: number | null;
  /** For a `data-gap` boundary, why the height stops there: `source-coverage`
   * where the source's declared coverage (or the object's lifetime) starts or
   * ends, `unevaluated` where a state, frame or terrain sample inside that
   * coverage could not be evaluated. */
  gap?: 'source-coverage' | 'unevaluated';
}
/**
 * A continuous span with height strictly above/below a threshold (`kind:
 * 'interval'`), or an instant at which the height reaches the threshold
 * exactly without satisfying the strict condition on either side (`kind:
 * 'touch'`, `start === end`). Reported endpoints are the last epochs at which
 * the condition was verified, so a span never includes unverified time.
 */
export interface TrajectoryHeightInterval {
  id: string;
  kind: 'interval' | 'touch';
  object: string;
  activityId: string | null;
  activityName: string | null;
  body: string;
  frame: string;
  metric: TrajectoryHeightMetric;
  condition: 'above' | 'below';
  thresholdKm: number;
  units: 'km';
  start: number;
  end: number;
  startUtc: string;
  endUtc: string;
  durationSeconds: number;
  startBoundary: TrajectoryIntervalBoundary;
  endBoundary: TrajectoryIntervalBoundary;
  /** Highest height in an `above` span, lowest in a `below` span, among the
   * sampled and locally refined epochs inside it. */
  extreme: { kind: 'maximum' | 'minimum'; value: number; et: number; utc: string } | null;
  datum: TrajectoryExtremaQuery['reference'];
  heightConvention: 'radial' | 'geodetic-normal';
  /** Search interval (window or clipped activity) this span was found in. */
  window: { start: number; end: number };
  source: TrajectoryAnalysisSource;
  terrain: { id: string; revision: string; sourceUncertaintyKm: number | null } | null;
  /** `partial` when either boundary is a data gap or a budget stop, the
   * budget forced coarser-than-requested sampling or stopped a refinement
   * inside the span, or the source cannot say which times it covers. */
  coverage: 'sampled-complete' | 'partial';
  /** Why a span is partial; absent when it is sampled-complete.
   * `unknown-coverage`: every sample was read, but the source declares no
   * coverage, so a gap it does not report could split or hide spans. */
  partialReasons?: ('data-gap' | 'budget' | 'undersampled' | 'unknown-coverage')[];
  completeness?: TrajectoryExtremum['completeness'];
  method: {
    guarantee: 'sampled-and-locally-refined';
    stepSeconds: number;
    timeToleranceSeconds: number;
    evaluations: number;
    heightErrorBoundKm: null;
    limits: string;
  };
}
export interface TrajectorySearchSummary {
  object: string;
  activityId: string | null;
  window: { start: number; end: number };
  /** `partial` when this interval had unavailable samples, coverage gaps or hit the budget. */
  coverage: 'sampled-complete' | 'partial';
  completeness: NonNullable<TrajectoryExtremum['completeness']>;
  /** Results, spans or touches this interval produced (0 is a valid answer). */
  matches: number;
}
export interface TrajectoryAnalysisFault {
  code: 'invalid-query' | 'unavailable' | 'budget' | 'cancelled' | 'stale';
  object?: string;
  activityId?: string;
  window?: {
    start: number;
    end: number;
  };
  message: string;
}
export interface TrajectoryExtremaResponse {
  status: 'complete' | 'partial' | 'unavailable' | 'cancelled' | 'stale';
  results: TrajectoryExtremum[];
  /** Threshold spans and touches for `find: 'above' | 'below'`; absent otherwise. */
  intervals?: TrajectoryHeightInterval[];
  /** One entry per searched object/interval, whatever it matched: the scope
   * that was actually searched, independent of how many events it produced. */
  searches?: TrajectorySearchSummary[];
  faults: TrajectoryAnalysisFault[];
}
export interface TrajectoryAnalysisProgress {
  /** Finished intervals, including searches that reached a numerical limit. Not a completeness claim. */
  completedIntervals: number;
  totalIntervals: number;
  evaluations: number;
}
export interface TrajectoryAnalysisOptions {
  /** Structural cancellation port works in the browser and deterministic hosts. */
  signal?: {
    readonly aborted: boolean;
    addEventListener?(type: 'abort', listener: () => void): void;
    removeEventListener?(type: 'abort', listener: () => void): void;
  };
  onProgress?: (fraction: number, work?: TrajectoryAnalysisProgress) => void;
}
