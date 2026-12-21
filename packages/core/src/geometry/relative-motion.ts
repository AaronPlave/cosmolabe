import type { Vec3, RotationMatrix } from '../spice-injection.js';
import type { Universe } from '../Universe.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import { mat3Vec } from '../frames/mat3.js';

/**
 * How a velocity was obtained. `state` is the trajectory's own velocity,
 * rotated into the requested frame (with the frame-rotation term where that
 * frame turns relative to the trajectory's); `central` and `one-sided` are
 * differences of positions within one arc and one coverage interval, the
 * latter an estimate at the edge of coverage.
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

type MotionUniverse = Pick<Universe, 'stateIn' | 'getBody' | 'frameOf' | 'frames' | 'stateAvailability'>;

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
 * differenced over ±`stepSeconds`, but never across an arc boundary or a
 * coverage gap; with only one usable neighbour the result is marked
 * `one-sided`. Null only when there is no position at `et`.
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
  if (stated) return { ...base, velocity: stated, velocitySource: 'state' };

  // Differences only between samples of the same arc and coverage interval.
  const body = universe.getBody(bodyName);
  const arc = (t: number) => body?.trajectory instanceof CompositeTrajectory ? body.trajectory.arcAt(t) : undefined;
  const sameSource = (t: number) => arc(t) === arc(et) && universe.stateAvailability(bodyName, t).position.available;
  const motion = differentiate((t) => (t === et ? position : sameSource(t) ? at(t) : null), et, h);
  if (!motion) return { ...base, velocity: null, velocitySource: null };
  return { ...base, velocity: motion.velocity, velocitySource: motion.oneSided ? 'one-sided' : 'central' };
}

/**
 * The trajectory's own velocity relative to its active parent, in `frame`:
 * v' = R·v + Ṙ·p, with R the rotation from the trajectory's frame to `frame`
 * (Ṙ by a central difference of the frame rotation, which is smooth). Null
 * when the centre is not the active parent or the state has no finite velocity.
 */
function stateVelocity(u: MotionUniverse, bodyName: string, et: number, frame: string, center: string, h: number): Vec3 | null {
  const body = u.getBody(bodyName);
  if (!body || body.activeParentAt(et) !== center) return null;
  let state;
  try { state = body.stateAt(et); } catch { return null; }
  if (!state || ![...state.position, ...state.velocity].every(Number.isFinite)) return null;
  const source = u.frameOf(body, et);
  if (u.frames.sameFrame(source, frame)) return [state.velocity[0], state.velocity[1], state.velocity[2]];
  const r = u.frames.rotation(source, frame, et);
  const before = u.frames.rotation(source, frame, et - h), after = u.frames.rotation(source, frame, et + h);
  if (!r || !before || !after) return null;
  const dr = before.map((v, i) => (after[i] - v) / (2 * h)) as RotationMatrix;
  const rv = mat3Vec(r, [state.velocity[0], state.velocity[1], state.velocity[2]]);
  const rp = mat3Vec(dr, [state.position[0], state.position[1], state.position[2]]);
  const v: Vec3 = [rv[0] + rp[0], rv[1] + rp[1], rv[2] + rp[2]];
  return v.every(Number.isFinite) ? v : null;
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
