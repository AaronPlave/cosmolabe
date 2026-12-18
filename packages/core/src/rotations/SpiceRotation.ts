import type { SpiceInstance } from '../spice-injection.js';
import { StateUnavailableError, kernelsAround, unionCoverage, type CoverageInterval, type KernelCandidate, type KernelCoverage, type StateAvailability } from '../availability.js';
import { kernelSourcesOf } from '../kernel-sources.js';
import { spiceCoverageGeneration } from '../trajectories/SpiceTrajectory.js';
import type {
  InertialFrameName,
  Quaternion,
  RotationModel,
} from './RotationModel.js';

/** Options a catalog can add to a SPICE rotation. */
export interface SpiceRotationOptions {
  /**
   * The CK structure whose coverage governs this attitude (`-82000` for the
   * Cassini bus). With it, the rotation reports `ckcov`'s windows and the
   * C-kernels behind them, so an out-of-coverage epoch is a structured fault
   * (#43) rather than a bare SPICE error. Never inferred from the frame name.
   */
  readonly ckId?: number;
}

export class SpiceRotation implements RotationModel {
  /** The inertial frame the rotation is sourced FROM. Same value as the
   *  `inertialFrame` constructor arg — exposed under the standard
   *  `RotationModel.sourceFrame` name so consumers can compose frames
   *  without caring whether the body is Spice- or Builtin-driven. */
  readonly sourceFrame: InertialFrameName;

  constructor(
    private readonly spice: SpiceInstance,
    /** The SPICE body-fixed frame the rotation goes TO. Public so a consumer
     *  holding geometry stated in a named frame (a DSK) can check it matches,
     *  and so geometry meant to sit on the body as it is drawn (observation
     *  footprints) is computed in this same frame. */
    readonly bodyFixedFrame: string,
    private readonly inertialFrame: string = 'ECLIPJ2000',
    /** Frame to use where `bodyFixedFrame` cannot be resolved — a CK frame
     *  outside its coverage. An articulated part's fixed "zero" frame is the
     *  usual choice (a solar array's ROS_SA+Y_ZERO), so the part sits in its
     *  rest pose through a gap rather than in whatever pose it last had. */
    readonly fallbackFrame?: string,
    readonly coverage?: readonly CoverageInterval[],
    private readonly options: SpiceRotationOptions = {},
  ) {
    this.sourceFrame = inertialFrame;
    this.poolGeneration = spiceCoverageGeneration(spice);
  }

  private readonly poolGeneration: { readonly current: number };
  private ckGeneration = -1;
  private ckCoverage: readonly CoverageInterval[] | undefined;
  private ckKernels: readonly KernelCoverage[] | undefined;

  /** The CK structure this attitude's coverage is read from, when declared. */
  get ckId(): number | undefined { return this.options.ckId; }

  /**
   * The C-kernels carrying this attitude's CK structure, each with its own
   * windows, as SPICE reports them for the pool as it is now. Undefined
   * without a declared `ckId` or an engine that can name kernels.
   */
  get kernels(): readonly KernelCoverage[] | undefined {
    this.queryCk();
    return this.ckKernels;
  }

  /**
   * The windows this attitude is evaluable in: the catalog's declared
   * coverage when it states one, else `ckcov` of the declared CK structure.
   */
  get effectiveCoverage(): readonly CoverageInterval[] | undefined {
    if (this.coverage) return this.coverage;
    this.queryCk();
    // No loaded CK carrying the structure is not a window of nothing: the
    // kernel may still be on its way, so pxform stays the judge.
    return this.ckCoverage?.length ? this.ckCoverage : undefined;
  }

  private queryCk(): void {
    const ckId = this.options.ckId;
    if (ckId === undefined || this.ckGeneration === this.poolGeneration.current) return;
    this.ckGeneration = this.poolGeneration.current;
    this.ckCoverage = undefined;
    this.ckKernels = undefined;
    const sources = kernelSourcesOf(this.spice);
    if (!sources) return;
    try {
      const kernels = sources.ckSources(ckId);
      this.ckKernels = kernels.length ? kernels : undefined;
      this.ckCoverage = unionCoverage(kernels.flatMap(k => k.coverage));
    } catch {
      // A coverage query that fails leaves the attitude to pxform, as before.
    }
  }

  /** The fault for an epoch outside `coverage`, with everything that explains it. */
  private outsideCoverage(et: number, coverage: readonly CoverageInterval[], declared: boolean): StateAvailability {
    const what = declared ? 'declared pointing coverage' : 'CK coverage';
    const reason = coverage.length === 0 ? 'gap'
      : et < coverage[0].start ? 'before-coverage'
        : et > coverage[coverage.length - 1].end ? 'after-coverage' : 'gap';
    const message = coverage.length === 0 ? `No ${what} for ${this.bodyFixedFrame}.`
      : reason === 'before-coverage' ? `Before ${this.bodyFixedFrame} ${what}.`
        : reason === 'after-coverage' ? `After ${this.bodyFixedFrame} ${what}.`
          : `In a gap in ${this.bodyFixedFrame} ${what}.`;
    return { available: false, reason, message, coverage, epoch: et, ...this.kernelsField(et) };
  }

  /**
   * The C-kernels around `et` (see `KernelCandidate`): candidates for a fault,
   * never a claim about which segment SPICE evaluated.
   */
  private kernelsField(et: number): { kernels?: readonly KernelCandidate[] } {
    this.queryCk();
    const kernels = this.ckKernels ? kernelsAround(this.ckKernels, et) : [];
    return kernels.length ? { kernels } : {};
  }

  /**
   * Whether `rotationAt(et)` has an attitude, and why not: the window it falls
   * outside, the epoch, and the C-kernels around it. An attitude shown in the
   * fallback frame is available with `fallbackFrame` set. A frame SPICE does
   * not know, or any other failure that is not a coverage question, is
   * `error`, with SPICE's text in `diagnostic`.
   */
  availabilityAt(et: number): StateAvailability {
    let fallback: boolean;
    try {
      fallback = this.evaluate(et).fallback;
    } catch (err) {
      if (err instanceof StateUnavailableError) return err.availability;
      return {
        available: false, reason: 'error', epoch: et,
        message: `${this.bodyFixedFrame} attitude could not be evaluated.`,
        diagnostic: err instanceof Error ? err.message : String(err),
      };
    }
    const coverage = this.effectiveCoverage;
    return {
      available: true, epoch: et,
      ...(coverage ? { coverage } : {}),
      ...(fallback ? { fallbackFrame: this.fallbackFrame, message: `No ${this.bodyFixedFrame} attitude here; shown in ${this.fallbackFrame}.` } : {}),
    };
  }

  rotationAt(et: number): Quaternion {
    return this.evaluate(et).q;
  }

  /** The attitude at `et`, and whether it came from the fallback frame. */
  private evaluate(et: number): { q: Quaternion; fallback: boolean } {
    const declared = this.coverage !== undefined;
    const coverage = this.effectiveCoverage;
    if (coverage && !coverage.some(({ start, end }) => et >= start && et <= end)) {
      if (this.fallbackFrame) {
        return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et)), fallback: true };
      }
      throw new StateUnavailableError(this.outsideCoverage(et, coverage, declared));
    }
    try {
      return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.bodyFixedFrame, et)), fallback: false };
    } catch (err) {
      if (declared) throw err;
      if (this.fallbackFrame) {
        if (!isMissingCkLink(err)) throw err;
        return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et)), fallback: true };
      }
      if (!isCoverageGap(err)) throw err;
      // Inside the segment windows (or with none known): SPICE found no
      // pointing here, e.g. between a segment's interpolation intervals.
      this.queryCk();
      const noCk = this.options.ckId !== undefined && kernelSourcesOf(this.spice) && !this.ckKernels;
      throw new StateUnavailableError({
        available: false,
        reason: 'gap',
        message: noCk ? `No loaded C-kernel carries CK structure ${this.options.ckId} for ${this.bodyFixedFrame}.`
          : `No ${this.bodyFixedFrame} attitude at this epoch.`,
        diagnostic: err instanceof Error ? err.message : String(err),
        epoch: et,
        ...(coverage ? { coverage } : {}),
        ...this.kernelsField(et),
      });
    }
  }
}

/** SPICE's "insufficient information to transform" -- a frame with no data at the epoch, not a misconfiguration. */
function isCoverageGap(err: unknown): boolean {
  const e = err as { message?: string; shortMessage?: string } | null;
  return /NOFRAMECONNECT/.test(e?.shortMessage ?? '') || /insufficient information available to transform/i.test(e?.message ?? '');
}

function isMissingCkLink(error: unknown): boolean {
  return error instanceof Error && 'shortMessage' in error &&
    error.shortMessage === 'SPICE(NOFRAMECONNECT)' && error.message.includes('is a CK frame;');
}

function rotationMatrixToQuaternion(m: [number, number, number, number, number, number, number, number, number]): Quaternion {
  // m is row-major 3x3: [m00, m01, m02, m10, m11, m12, m20, m21, m22]
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m;
  const trace = m00 + m11 + m22;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    return [0.25 / s, (m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    return [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    return [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    return [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
  }
}
