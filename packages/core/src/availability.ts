import type { DataProvenance } from './plugins/PluginData.js';

/**
 * Why state cannot be evaluated at an epoch (#43's structured-fault direction).
 *
 * Kept to the distinctions a person or host acts on differently: data that is
 * still being fetched, data that does not exist there, a feed that went quiet,
 * and a configuration that cannot be honoured. Never "use the last value".
 */
export type UnavailableReason =
  /** Inside what the source can serve, not loaded yet (requested or queued). */
  | 'pending'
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
   * Loaded kernels that supply this product, with the windows each covers.
   * On an unavailable answer these are the kernels that would have supplied
   * it nearer in time; omitted when SPICE cannot name the file.
   */
  readonly kernels?: readonly KernelCoverage[];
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
