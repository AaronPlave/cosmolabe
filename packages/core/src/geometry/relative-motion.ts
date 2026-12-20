import type { Vec3 } from '../spice-injection.js';
import type { Universe } from '../Universe.js';

/** A body's position and velocity relative to a centre, both in one frame. */
export interface RelativeMotion {
  /** km, relative to `center`, in `frame`. */
  readonly position: Vec3;
  /** km/s: the rate of change of `position` as expressed in `frame`. */
  readonly velocity: Vec3;
  readonly frame: string;
  readonly center: string;
}

/**
 * Position and velocity of `bodyName` relative to `center`, in `frame`, from
 * the same evaluation the scene and host reads use (`Universe.stateIn`).
 *
 * Velocity is the time derivative of the position *as expressed in `frame`*:
 * in a body-fixed frame it is motion over the rotating surface (ground
 * relative), in an inertial frame it is inertial motion about the centre.
 * That is what a catalog's own velocity cannot say when the trajectory is
 * stated in another frame, such as a surface flight given in MOON_ME.
 *
 * A central difference over ±`stepSeconds`; one-sided where only one
 * neighbour has state (the edge of coverage). Null when there is no position
 * at `et`, or no neighbour to difference against.
 */
export function relativeMotion(
  universe: Pick<Universe, 'stateIn'>,
  bodyName: string,
  et: number,
  opts: { frame: string; center: string; stepSeconds?: number },
): RelativeMotion | null {
  const h = opts.stepSeconds ?? 1;
  const at = (t: number): Vec3 | null =>
    universe.stateIn(bodyName, t, { frame: opts.frame, center: opts.center }).position;
  const motion = differentiate(at, et, h);
  return motion ? { ...motion, frame: opts.frame, center: opts.center } : null;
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
): { position: Vec3; velocity: Vec3 } | null {
  if (!(h > 0)) return null;
  const finite = (v: Vec3 | null): v is Vec3 => v != null && v.every(Number.isFinite);
  const p = sample(t);
  if (!finite(p)) return null;
  const a = sample(t - h), b = sample(t + h);
  const [lo, hi, span] = finite(a) && finite(b) ? [a, b, 2 * h] : finite(b) ? [p, b, h] : finite(a) ? [a, p, h] : [null, null, 0];
  if (!lo || !hi) return null;
  return { position: p, velocity: [(hi[0] - lo[0]) / span, (hi[1] - lo[1]) / span, (hi[2] - lo[2]) / span] };
}
