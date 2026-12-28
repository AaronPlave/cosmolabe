import type { Vec3, RotationMatrix } from '../spice-injection.js';
import type { Universe } from '../Universe.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import { mat3Mul, mat3Transpose, mat3Vec } from '../frames/mat3.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { bodyFixedFrameName, normalizeFrameKey } from '../frames/FrameRegistry.js';
import type { Body } from '../Body.js';

/**
 * How a velocity was obtained. `state` is the trajectory's own velocity,
 * rotated into the requested frame (with the frame-rotation term where that
 * frame turns relative to the trajectory's); `central` is a difference of
 * positions within continuous data. `one-sided` is an estimate at a break:
 * a one-sided difference of positions, or the trajectory's own velocity with
 * the frame-rotation term taken from one side of a frame seam.
 */
export type VelocitySource = 'state' | 'central' | 'one-sided';

/** A body's position and velocity relative to a centre, both in one frame. */
export interface RelativeMotion {
  /** km, relative to `center`, in `frame`. */
  readonly position: Vec3;
  /**
   * km/s: the rate of change of `position` as expressed in `frame`, or null
   * when it cannot be established (an isolated sample with no velocity, an
   * arc boundary). Position stays valid either way.
   */
  readonly velocity: Vec3 | null;
  readonly velocitySource: VelocitySource | null;
  readonly frame: string;
  readonly center: string;
}

type MotionUniverse = Pick<Universe, 'stateIn' | 'getBody' | 'getAllBodies' | 'frameOf' | 'frames' | 'stateAvailability'>;

/**
 * Position and velocity of `bodyName` relative to `center`, in `frame`, from
 * the same evaluation the scene and host reads use (`Universe.stateIn`).
 *
 * Velocity is the time derivative of the position *as expressed in `frame`*:
 * in a body-fixed frame it is motion over the rotating surface (ground
 * relative), in an inertial frame it is inertial motion about the centre.
 *
 * The trajectory's own velocity is used whenever the centre is the body's
 * active parent: it is rotated into `frame`, adding Ṙ·r where that frame
 * turns relative to the trajectory's frame. Otherwise positions are
 * differenced over ±`stepSeconds`, but only with neighbours that
 * {@link continuousState continue} the sample at `et`: never across an arc
 * boundary, a coverage gap or a change of supplying product, for the body or
 * the centre. With only one usable neighbour the result is marked
 * `one-sided`; with none, velocity is null and position stays. Null only
 * when there is no position at `et`.
 */
export function relativeMotion(
  universe: MotionUniverse,
  bodyName: string,
  et: number,
  opts: { frame: string; center: string; stepSeconds?: number },
): RelativeMotion | null {
  const h = opts.stepSeconds ?? 1;
  const at = (t: number): Vec3 | null =>
    universe.stateIn(bodyName, t, { frame: opts.frame, center: opts.center }).position;
  const position = at(et);
  if (!position || !position.every(Number.isFinite)) return null;
  const base = { position, frame: opts.frame, center: opts.center };

  const stated = stateVelocity(universe, bodyName, et, opts.frame, opts.center, h);
  if (stated) return { ...base, velocity: stated.velocity, velocitySource: stated.oneSided ? 'one-sided' : 'state' };

  // Positions are differenced in ICRF, between samples that continue this
  // one (same arc, coverage interval and supplying product along both
  // placement chains), and then turned into `frame` with that frame's own
  // rotation rate: a seam in `frame` is handled by frameRate, not hidden in
  // the difference.
  const inertial = (t: number): Vec3 | null => universe.stateIn(bodyName, t, { frame: 'ICRF', center: opts.center }).position;
  const p0 = inertial(et);
  const motion = p0 && differentiate((t) => (t === et ? p0 : continuousState(universe, [bodyName, opts.center], et, t) ? inertial(t) : null), et, h);
  const out = motion ? frameRate(universe, opts.frame, et, h) : null;
  if (!motion || !out) return { ...base, velocity: null, velocitySource: null };
  const toFrame = mat3Transpose(out.rotation), rateT = mat3Transpose(out.rate);
  const a = mat3Vec(toFrame, motion.velocity), b = mat3Vec(rateT, motion.position);
  const velocity: Vec3 = [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  if (!velocity.every(Number.isFinite)) return { ...base, velocity: null, velocitySource: null };
  return { ...base, velocity, velocitySource: motion.oneSided || out.oneSided ? 'one-sided' : 'central' };
}

type ContinuityUniverse = Pick<Universe, 'getBody' | 'getAllBodies' | 'stateAvailability' | 'frameOf' | 'frames'>;
type Availability = ReturnType<Universe['stateAvailability']>['position'];

/** Both epochs evaluable, from one supplying product, inside one stated coverage interval. */
function sameProduct(a: Availability | undefined, b: Availability | undefined, lo: number, hi: number): boolean {
  if (!a || !b) return a === b;
  if (!a.available || !b.available) return false;
  if (a.sourceId !== b.sourceId || a.classification !== b.classification || a.authority !== b.authority
    || a.provenance?.id !== b.provenance?.id || a.provenance?.version !== b.provenance?.version || a.fallbackFrame !== b.fallbackFrame) return false;
  const coverage = a.coverage ?? b.coverage;
  return !coverage?.length || coverage.some(c => c.start <= lo && hi <= c.end);
}

/** The body whose rotation model defines `frame` (its `IAU_` frame or its declared target), if any. */
function frameOwner(universe: ContinuityUniverse, frame: string): Body | undefined {
  const key = normalizeFrameKey(universe.frames.canonicalName(frame));
  return universe.getAllBodies().find(b => b.rotation && (b.rotation.bodyFixedFrame
    ? normalizeFrameKey(b.rotation.bodyFixedFrame) === key || bodyFixedFrameName(b.name) === key
    : bodyFixedFrameName(b.name) === key));
}

/** Whether the registry takes `frame`'s rotation at `et` from SPICE, directly or through a SPICE-backed rotation model. */
function spiceSupplied(universe: ContinuityUniverse, name: string, owner: Body | undefined, et: number): boolean {
  if (owner?.rotation instanceof SpiceRotation) return true;
  return !!universe.frames.get(name)?.suppliedBySpice?.(et, universe.frames);
}

/**
 * For a SPICE-supplied frame, whether the same product supplies it at both
 * epochs. Positive evidence only: a SPICE-backed rotation model whose one
 * covering C-kernel is the same file at both (no overlap where SPICE's pick
 * is not visible). A frame SPICE resolves with no such model shows no
 * supplying product here, so its continuity is not established.
 */
function spiceSupplyContinues(owner: Body | undefined, et: number, t: number): boolean {
  if (!(owner?.rotation instanceof SpiceRotation)) return false;
  const kernel = owner.rotation.soleKernelAt(et);
  return kernel !== undefined && kernel === owner.rotation.soleKernelAt(t);
}

/**
 * Whether `frame`'s rotation at `t` continues the one at `et`, following its
 * actual dependencies: a declared frame through the frame it is defined
 * against, a body-fixed frame through its owner's attitude (same product and
 * coverage interval) and that rotation's source frame. Both epochs must be
 * evaluable. Static inertial frames always continue. A rotation SPICE
 * supplies continues only where the same C-kernel is shown to supply both
 * epochs ({@link spiceSupplyContinues}); an evaluable transform alone is not
 * evidence. Analytic and declared frames are deterministic and continue
 * where their inputs do.
 */
export function frameContinuous(universe: ContinuityUniverse, frame: string, et: number, t: number, seen = new Set<string>()): boolean {
  if (t === et) return true;
  const name = universe.frames.canonicalName(frame);
  if (seen.has(name)) return true;
  seen.add(name);
  const def = universe.frames.get(name);
  if (def?.isStatic) return true;
  if (!universe.frames.toICRF(name, et) || !universe.frames.toICRF(name, t)) return false;
  const lo = Math.min(et, t), hi = Math.max(et, t);
  const owner = frameOwner(universe, name);
  if (spiceSupplied(universe, name, owner, et) || spiceSupplied(universe, name, owner, t)) {
    if (!spiceSupplyContinues(owner, et, t)) return false;
  }
  if (owner) {
    if (!sameProduct(universe.stateAvailability(owner.name, et).attitude, universe.stateAvailability(owner.name, t).attitude, lo, hi)) return false;
    if (owner.rotation && !frameContinuous(universe, owner.rotation.sourceFrame, et, t, seen)) return false;
  }
  return !def?.base || frameContinuous(universe, def.base, et, t, seen);
}

const ZERO3: RotationMatrix = [0, 0, 0, 0, 0, 0, 0, 0, 0];

/** A frame's rotation to ICRF at an epoch, its time derivative, and whether that derivative is a one-sided estimate. */
export interface FrameRate {
  readonly rotation: RotationMatrix;
  readonly rate: RotationMatrix;
  readonly oneSided: boolean;
}

/**
 * `frame`'s rotation to ICRF at `et` and its rate of change, from the most
 * direct reliable source: zero for a static frame; for a declared frame, its
 * base's rate; for a SPICE-supplied frame, SPICE's own derivative (`sxform`)
 * where the engine offers it, else a difference of rotations only between
 * epochs the same C-kernel is shown to supply; for an analytic or rotation-
 * model frame, a difference between epochs that {@link frameContinuous
 * continue}. A difference with one usable side is marked one-sided. Null
 * when no rate can be established: the caller keeps position and reports no
 * velocity.
 */
export function frameRate(universe: ContinuityUniverse, frame: string, et: number, h = 1): FrameRate | null {
  const frames = universe.frames;
  const name = frames.canonicalName(frame);
  const def = frames.get(name);
  const rotation = frames.toICRF(name, et);
  if (!rotation) return null;
  if (def?.isStatic) return { rotation, rate: ZERO3, oneSided: false };
  if (def?.base) {
    // R = R_base · O with O constant: Ṙ = Ṙ_base · O, O = R_baseᵀ · R.
    const b = frameRate(universe, def.base, et, h);
    if (!b) return null;
    return { rotation, rate: mat3Mul(b.rate, mat3Mul(mat3Transpose(b.rotation), rotation)), oneSided: b.oneSided };
  }
  const owner = frameOwner(universe, name);
  let continues = (t: number) => frameContinuous(universe, name, et, t);
  if (spiceSupplied(universe, name, owner, et)) {
    const spiceName = owner?.rotation instanceof SpiceRotation ? owner.rotation.bodyFixedFrame : frames.spiceName(name) ?? name;
    const native = frames.spiceRateToJ2000(spiceName, et);
    // J2000 and ICRF coincide in this registry, as in SPICE.
    if (native) return { rotation, rate: native.rate, oneSided: false };
    continues = (t: number) => spiceSupplyContinues(owner, et, t) && frameContinuous(universe, name, et, t);
  }
  const before = continues(et - h) ? frames.toICRF(name, et - h) : undefined;
  const after = continues(et + h) ? frames.toICRF(name, et + h) : undefined;
  const [lo, hi, span] = before && after ? [before, after, 2 * h] : after ? [rotation, after, h] : before ? [before, rotation, h] : [null, null, 0];
  if (!lo || !hi) return null;
  const rate = lo.map((v, i) => (hi[i] - v) / span) as unknown as RotationMatrix;
  return rate.every(Number.isFinite) ? { rotation, rate, oneSided: span === h } : null;
}

/**
 * Whether the states of `bodies` at `t` continue those at `et` without a
 * break, so that a difference between the two measures motion and not a
 * seam. Every body in each one's placement chain (its active parent, that
 * body's parent, and so on, as `Universe.stateIn` places it) is checked:
 * both epochs available, in the same arc of a composite trajectory, under
 * the same active parent and trajectory frame, inside one stated coverage
 * interval, and from the same supplying product (source id, classification,
 * authority, provenance), so a reconstructed-to-predicted transition is a
 * break. For two bodies (an object and the body it is measured from), the
 * chains are cut at their common ancestor, whose state cancels. Every frame
 * the evaluation rotates through (each chain body's trajectory frame, and
 * `outputFrame`, unless every position is stated in that frame so that it
 * cancels) is checked with {@link frameContinuous}, transitively. Names that
 * are not bodies (a frame origin) are skipped.
 */
export function continuousState(universe: ContinuityUniverse, bodies: readonly string[], et: number, t: number, outputFrame?: string): boolean {
  if (t === et) return true;
  const lo = Math.min(et, t), hi = Math.max(et, t);
  const chainOf = (start: string) => {
    const list: string[] = [];
    let name: string | undefined = start;
    for (let depth = 0; name && !list.includes(name) && depth < 64; depth++) {
      if (!universe.getBody(name)) break;
      list.push(name);
      name = universe.getBody(name)!.activeParentAt(et);
    }
    return list;
  };
  const chains = bodies.map(chainOf);
  // Measured from another body, everything at and above their common
  // ancestor cancels exactly: only the two branches below it matter.
  if (chains.length === 2) {
    const common = chains[0].find(n => chains[1].includes(n));
    if (common) for (const c of chains) c.splice(c.indexOf(common));
  }
  const chain = new Set(chains.flat());
  const dependsOn = new Set<string>();
  for (const name of chain) {
    const body = universe.getBody(name)!;
    if (body.trajectory instanceof CompositeTrajectory && body.trajectory.arcAt(et) !== body.trajectory.arcAt(t)) return false;
    if (body.activeParentAt(et) !== body.activeParentAt(t)) return false;
    const frame = universe.frameOf(body, et);
    if (!universe.frames.sameFrame(frame, universe.frameOf(body, t))) return false;
    dependsOn.add(universe.frames.canonicalName(frame));
    if (!sameProduct(universe.stateAvailability(name, et).position, universe.stateAvailability(name, t).position, lo, hi)) return false;
  }
  // Positions stated in the output frame itself, and nothing else rotated,
  // do not depend on that frame's rotation at all: it cancels.
  if (outputFrame) {
    const out = universe.frames.canonicalName(outputFrame);
    const onlyOutput = [...dependsOn].every(f => universe.frames.sameFrame(f, out));
    if (onlyOutput) dependsOn.clear();
    else dependsOn.add(out);
  }
  // Every frame the evaluation rotates through, followed to what it is
  // defined from, must continue too.
  const seen = new Set<string>();
  for (const frame of dependsOn) if (!frameContinuous(universe, frame, et, t, seen)) return false;
  return true;
}

/**
 * The trajectory's own velocity relative to its active parent, in `frame`:
 * v' = R·v + Ṙ·p, with R the rotation from the trajectory's frame to `frame`
 * and Ṙ from each frame's {@link frameRate}. Null when the centre is not the
 * active parent, the state has no finite velocity, or no rate can be
 * established for a frame.
 */
function stateVelocity(u: MotionUniverse, bodyName: string, et: number, frame: string, center: string, h: number): { velocity: Vec3; oneSided: boolean } | null {
  const body = u.getBody(bodyName);
  if (!body || body.activeParentAt(et) !== center) return null;
  let state;
  try { state = body.stateAt(et); } catch { return null; }
  if (!state || ![...state.position, ...state.velocity].every(Number.isFinite)) return null;
  const source = u.frameOf(body, et);
  // Same frame: the source's own velocity stands, even at a coverage edge.
  if (u.frames.sameFrame(source, frame)) return { velocity: [state.velocity[0], state.velocity[1], state.velocity[2]], oneSided: false };
  // R = Aᵀ·B with A, B each frame's rotation to ICRF; Ṙ = Ȧᵀ·B + Aᵀ·Ḃ, each
  // rate from frameRate (SPICE's own derivative, or a guarded difference).
  const a = frameRate(u, frame, et, h), b = frameRate(u, source, et, h);
  if (!a || !b) return null;
  const at = mat3Transpose(a.rotation);
  const r = mat3Mul(at, b.rotation);
  const dr = mat3Mul(mat3Transpose(a.rate), b.rotation).map((v, i) => v + mat3Mul(at, b.rate)[i]) as unknown as RotationMatrix;
  const rv = mat3Vec(r, [state.velocity[0], state.velocity[1], state.velocity[2]]);
  const rp = mat3Vec(dr, [state.position[0], state.position[1], state.position[2]]);
  const v: Vec3 = [rv[0] + rp[0], rv[1] + rp[1], rv[2] + rp[2]];
  return v.every(Number.isFinite) ? { velocity: v, oneSided: a.oneSided || b.oneSided } : null;
}

/**
 * Value and derivative of a sampled vector function at `t`: a central
 * difference over ±h, falling back to a one-sided difference when one
 * neighbour is missing. Null without a value at `t` or any neighbour.
 */
export function differentiate(
  sample: (t: number) => Vec3 | null,
  t: number,
  h: number,
): { position: Vec3; velocity: Vec3; oneSided: boolean } | null {
  if (!(h > 0)) return null;
  const finite = (v: Vec3 | null): v is Vec3 => v != null && v.every(Number.isFinite);
  const p = sample(t);
  if (!finite(p)) return null;
  const a = sample(t - h), b = sample(t + h);
  const [lo, hi, span] = finite(a) && finite(b) ? [a, b, 2 * h] : finite(b) ? [p, b, h] : finite(a) ? [a, p, h] : [null, null, 0];
  if (!lo || !hi) return null;
  return { position: p, velocity: [(hi[0] - lo[0]) / span, (hi[1] - lo[1]) / span, (hi[2] - lo[2]) / span], oneSided: span === h };
}
