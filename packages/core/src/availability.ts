import type { DataProvenance } from './plugins/PluginData.js';

/**
 * Why state cannot be evaluated at an epoch (#43's structured-fault direction).
 *
 * Kept to the distinctions a person or host acts on differently: data that is
 * still being fetched, data that does not exist there, a feed that went quiet,
 * and a configuration that cannot be honoured. Never "use the last value".
 */
export type UnavailableReason =
  /** Inside what the source can serve, asked for and on its way (requested, queued or loading). */
  | 'pending'
  /**
   * Inside what the source can serve, but not asked for: nothing is on its
   * way. Not a gap in the source, and not a load in progress.
   */
  | 'not-loaded'
  /**
   * Inside what the source can serve, but fetching or furnishing the data
   * failed. Not a gap in the source: a retry may succeed.
   */
  | 'load-failed'
  | 'before-coverage'
  | 'after-coverage'
  /** Inside a loaded window, with no samples close enough to interpolate. */
  | 'gap'
  /** After the last sample of a live feed that reported disconnection. */
  | 'disconnected'
  /** After the last sample of a connected live feed that has stopped updating. */
  | 'stale'
  /** The body names a source the host has not supplied. */
  | 'unbound'
  /** The source was rejected (frame, centre, convention) or a request failed. */
  | 'error'
  /** This body's own state is fine; something it is placed relative to is not. */
  | 'dependency'
  /**
   * There is no model to evaluate: the quantity needs one the catalog does not
   * supply (a sub-point needs the parent's rotation model). A configuration
   * fact, not a coverage gap; no amount of data at another epoch changes it.
   */
  | 'unmodeled';

/** An inclusive ET interval, seconds past J2000 TDB. */
export interface CoverageInterval { readonly start: number; readonly end: number }

/**
 * A loaded kernel that carries data for a state product, and the windows it
 * covers. Reported only where SPICE itself names the file (`ckobj`/`ckcov`,
 * the SPK segment table); a source that cannot be associated is left out
 * rather than guessed.
 */
export interface KernelCoverage {
  /** The name the kernel is furnished under. */
  readonly kernel: string;
  readonly coverage: readonly CoverageInterval[];
}

/**
 * A loaded kernel whose windows bear on one epoch, and how.
 *
 * `covers-epoch`: one of its windows contains the epoch. That makes it a
 * candidate, not the file SPICE evaluated: where windows overlap, SPICE picks
 * the highest-priority segment, and nothing here resolves which one that was
 * (reconstructed and predicted pointing can both cover an epoch).
 * `last-before` / `next-after`: it holds the coverage boundary nearest the
 * epoch on that side, so it is the file a gap or an edge belongs to.
 */
export interface KernelCandidate extends KernelCoverage {
  readonly relation: 'covers-epoch' | 'last-before' | 'next-after';
  /**
   * For a streamed source: whether the kernel is loaded now, on its way, not
   * asked for, or failed to load. Absent for an eager pool, where every
   * listed kernel is loaded.
   */
  readonly residency?: 'resident' | 'pending' | 'absent' | 'failed';
}

/** One state product a derived quantity was computed from, and its answer. */
export interface StateDependency {
  readonly body: string;
  readonly channel: 'position' | 'attitude';
  readonly availability: StateAvailability;
}

/**
 * Whether a state product can be evaluated at one epoch, and why not.
 *
 * Shared by every consumer — renderer, inspector, trails, sensors, host reads —
 * so they agree: a model that reports unavailable also returns NaN from
 * `stateAt` or throws {@link StateUnavailableError} from `rotationAt`.
 */
export interface StateAvailability {
  readonly available: boolean;
  readonly reason?: UnavailableReason;
  readonly message?: string;
  readonly sourceId?: string;
  /** Evaluable intervals nearest the epoch, ET. */
  readonly coverage?: readonly CoverageInterval[];
  /** The classification of the supplying product (#179): `planned` is predicted. */
  readonly classification?: DataProvenance['classification'];
  readonly authority?: 'host' | 'exploratory';
  readonly provenance?: DataProvenance;
  /** The requested epoch this answer is about, ET. */
  readonly epoch?: number;
  /**
   * On an unavailable answer, the loaded kernels whose windows bear on the
   * epoch: those covering it, else those holding the nearest coverage
   * boundary on each side (see {@link KernelCandidate}). Candidates only; the
   * segment SPICE would evaluate is not determined. Omitted when the source is
   * unknown (the engine cannot name files) and on available answers.
   */
  readonly kernels?: readonly KernelCandidate[];
  /**
   * Set on an available attitude evaluated in the rotation's fallback frame
   * (a part's rest pose) because its primary frame had no data. The value is
   * deliberate but is not the primary attitude, and no kernel is attributed.
   */
  readonly fallbackFrame?: string;
  /**
   * The engine's own error text behind `message`, for a details view. `message`
   * stays a plain sentence; this is never shown by default.
   */
  readonly diagnostic?: string;
  /**
   * For a derived quantity (a sub-point, a body-fixed speed): the inputs that
   * are unavailable, each with its own answer. `reason` is then `dependency`
   * and `coverage`, when present, is where every input is evaluable.
   */
  readonly dependencies?: readonly StateDependency[];
}

/**
 * The intervals where both inputs are evaluable: what a quantity derived from
 * two state products can claim. Inputs are ascending, non-overlapping lists.
 */
export function intersectCoverage(
  a: readonly CoverageInterval[],
  b: readonly CoverageInterval[],
): CoverageInterval[] {
  const out: CoverageInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (start <= end) out.push({ start, end });
    if (a[i].end < b[j].end) i++; else j++;
  }
  return out;
}

/**
 * The kernels among `kernels` that bear on `et`, each tagged with how
 * (see {@link KernelCandidate}): those with a window containing `et`; else the
 * ones holding the last window end before it and the first window start after
 * it. A kernel can be both, across a gap inside one file.
 */
export function kernelsAround<K extends KernelCoverage>(kernels: readonly K[], et: number): (K & KernelCandidate)[] {
  const covering = kernels.filter(k => k.coverage.some(c => et >= c.start && et <= c.end));
  if (covering.length) return covering.map(k => ({ ...k, relation: 'covers-epoch' as const }));
  let lastEnd = -Infinity;
  let nextStart = Infinity;
  for (const k of kernels) {
    for (const c of k.coverage) {
      if (c.end < et && c.end > lastEnd) lastEnd = c.end;
      if (c.start > et && c.start < nextStart) nextStart = c.start;
    }
  }
  const out: (K & KernelCandidate)[] = [];
  for (const k of kernels) if (k.coverage.some(c => c.end === lastEnd)) out.push({ ...k, relation: 'last-before' as const });
  for (const k of kernels) if (k.coverage.some(c => c.start === nextStart)) out.push({ ...k, relation: 'next-after' as const });
  return out;
}

/** Ascending union of possibly overlapping or touching intervals. */
export function unionCoverage(windows: readonly CoverageInterval[]): CoverageInterval[] {
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else out.push({ start: w.start, end: w.end });
  }
  return out;
}

/**
 * The epochs `t` with all of `[t - margin, t + margin]` inside `coverage`:
 * where a central difference of half-width `margin` is evaluable.
 */
export function shrinkCoverage(coverage: readonly CoverageInterval[], margin: number): CoverageInterval[] {
  return unionCoverage(coverage)
    .map(c => ({ start: c.start + margin, end: c.end - margin }))
    .filter(c => c.start <= c.end);
}

/** The interval containing `et`, else the nearest one before and after it. */
export function coverageAround(
  coverage: readonly CoverageInterval[],
  et: number,
): { containing?: CoverageInterval; before?: CoverageInterval; after?: CoverageInterval } {
  let before: CoverageInterval | undefined;
  for (const c of coverage) {
    if (et >= c.start && et <= c.end) return { containing: c };
    if (c.end < et) before = c;
    else return { before, after: c };
  }
  return { before };
}

/**
 * Thrown by a `RotationModel` that has no attitude at the requested epoch.
 *
 * Throwing is the existing convention for unavailable attitude (SPICE `pxform`
 * throws outside CK coverage); this subclass carries the reason, so a consumer
 * can hide or flag the orientation rather than hold the last good one.
 */
export class StateUnavailableError extends Error {
  constructor(readonly availability: StateAvailability) {
    super(availability.message ?? `State unavailable (${availability.reason ?? 'unknown'})`);
    this.name = 'StateUnavailableError';
  }
}
