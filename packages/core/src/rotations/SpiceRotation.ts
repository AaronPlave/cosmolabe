import type { DataProvenance } from '../plugins/PluginData.js';
import { usableSpans, type CoverageInventory } from '../coverage-inventory.js';
import type { SpiceInstance } from '../spice-injection.js';
import { StateUnavailableError, type CoverageInterval } from '../availability.js';
import type {
  InertialFrameName,
  Quaternion,
  RotationModel,
} from './RotationModel.js';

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
    /** The catalog's declared product classification, if it states one. */
    readonly classification?: DataProvenance['classification'],
  ) {
    this.sourceFrame = inertialFrame;
  }

  /** Declared pointing coverage when the catalog gives it; otherwise undetermined (never sampled). */
  coverageInventory(): CoverageInventory {
    return this.coverage
      ? { basis: 'declared', revision: 'ck:declared', spans: usableSpans(this.coverage, { sourceId: `spice:${this.bodyFixedFrame}`, ...(this.classification ? { classification: this.classification } : {}) }) }
      : { basis: 'undetermined', revision: 'ck:undeclared', spans: [] };
  }

  rotationAt(et: number): Quaternion {
    if (this.coverage && !this.coverage.some(({ start, end }) => et >= start && et <= end)) {
      if (this.fallbackFrame) {
        return rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et));
      }
      throw new StateUnavailableError({ available: false, reason: 'gap', coverage: this.coverage,
        message: `No declared pointing coverage for ${this.bodyFixedFrame} at ET ${et}` });
    }
    let m;
    try {
      m = this.spice.pxform(this.inertialFrame, this.bodyFixedFrame, et);
    } catch (err) {
      if (this.coverage) throw err;
      if (this.fallbackFrame) {
        if (!isMissingCkLink(err)) throw err;
        m = this.spice.pxform(this.inertialFrame, this.fallbackFrame, et);
      } else if (isCoverageGap(err)) {
        throw new StateUnavailableError({
          available: false,
          reason: 'gap',
          message: err instanceof Error ? err.message : `No ${this.bodyFixedFrame} attitude at this epoch.`,
        });
      } else {
        throw err;
      }
    }
    return rotationMatrixToQuaternion(m);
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
