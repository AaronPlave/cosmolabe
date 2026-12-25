import { intersectCoverage, StateUnavailableError, type StateAvailability } from '../availability.js';
import type { FrameRegistry } from '../frames/FrameRegistry.js';
import { mat3Mul, mat3ToQuat, quatToMat3 } from '../frames/mat3.js';
import type { InertialFrameName, Quaternion, RotationModel } from './RotationModel.js';
import { composeInventories, type CoverageInventory } from '../coverage-inventory.js';

/** One time window of a {@link CompositeRotation}. */
export interface RotationArc {
  rotation: RotationModel;
  startTime: number;
  endTime: number;
}

/**
 * A rotation that changes model by time window: Cosmographia's per-arc
 * `rotationModel`. The motivating case is a lander that rides its mothership —
 * turning with the mothership's attitude — until separation, then follows its
 * own attitude kernel.
 *
 * Outside every arc the `fallback` (the item-level rotation model) applies;
 * with no fallback the nearest arc is held, as `CompositeTrajectory` holds its
 * first and last arcs.
 *
 * Consumers compose a rotation with its single `sourceFrame`, so each arc's
 * rotation is re-expressed from its own source frame into this one's, through
 * the frame registry, before it is returned.
 */
export class CompositeRotation implements RotationModel {
  readonly sourceFrame: InertialFrameName;
  private warned = false;

  constructor(
    readonly arcs: readonly RotationArc[],
    private readonly fallback: RotationModel | undefined,
    private readonly frames: FrameRegistry,
  ) {
    if (arcs.length === 0) throw new Error('CompositeRotation requires at least one arc');
    this.sourceFrame = (fallback ?? arcs[0]!.rotation).sourceFrame;
  }

  /**
   * Coverage from each arc's own rotation over its window; outside every arc
   * the fallback's, as `rotationFor` reads. A part that reports none is
   * `unknown` there, never assumed available.
   */
  coverageInventory(): CoverageInventory {
    const parts: { start: number; end: number; inventory: CoverageInventory | null }[] = [];
    const inv = (r: RotationModel) => r.coverageInventory?.() ?? null;
    if (!this.fallback) return composeInventories(this.arcs.map(a => ({ start: a.startTime, end: a.endTime, inventory: inv(a.rotation) })));
    // With a fallback, gaps between arcs and both ends are the fallback's.
    let at = -Infinity;
    for (const a of [...this.arcs].sort((x, y) => x.startTime - y.startTime)) {
      if (a.startTime > at) parts.push({ start: at, end: a.startTime, inventory: inv(this.fallback) });
      parts.push({ start: a.startTime, end: a.endTime, inventory: inv(a.rotation) });
      at = a.endTime;
    }
    parts.push({ start: at, end: Infinity, inventory: inv(this.fallback) });
    return composeInventories(parts.filter(p => p.end > p.start));
  }

  /** The rotation model in effect at `et`. */
  rotationFor(et: number): RotationModel {
    for (const arc of this.arcs) {
      if (et >= arc.startTime && et <= arc.endTime) return arc.rotation;
    }
    if (this.fallback) return this.fallback;
    const first = this.arcs[0]!;
    const last = this.arcs[this.arcs.length - 1]!;
    return et < first.startTime ? first.rotation : last.rotation;
  }

  /**
   * The answer of the model in effect, so a gap, a fallback frame and their
   * reasons are the same inside an arc as outside one. Coverage stops at the
   * arc's bounds: another model answers beyond them.
   */
  availabilityAt(et: number): StateAvailability {
    const model = this.rotationFor(et);
    const declared = model.availabilityAt?.(et);
    if (declared) {
      const arc = this.arcs.find(a => et >= a.startTime && et <= a.endTime);
      if (!declared.available || !declared.coverage || !arc) return declared;
      return { ...declared, coverage: intersectCoverage(declared.coverage, [{ start: arc.startTime, end: arc.endTime }]) };
    }
    try {
      return model.rotationAt(et).every(Number.isFinite) ? { available: true, epoch: et }
        : { available: false, epoch: et, message: 'Rotation model returned a non-finite attitude.' };
    } catch (err) {
      return err instanceof StateUnavailableError ? err.availability
        : { available: false, epoch: et, reason: 'error', message: err instanceof Error ? err.message : String(err) };
    }
  }

  rotationAt(et: number): Quaternion {
    const model = this.rotationFor(et);
    const q = model.rotationAt(et);
    if (this.frames.sameFrame(model.sourceFrame, this.sourceFrame)) return q;
    // (common → body) = (arc source → body) · (common → arc source)
    const m = this.frames.rotation(this.sourceFrame, model.sourceFrame, et);
    if (!m) {
      if (!this.warned) {
        this.warned = true;
        console.warn(
          `[Cosmolabe] CompositeRotation: cannot relate ${model.sourceFrame} to ${this.sourceFrame}; ` +
            `using the arc's rotation unconverted`,
        );
      }
      return q;
    }
    return mat3ToQuat(mat3Mul(quatToMat3(q), m));
  }
}
