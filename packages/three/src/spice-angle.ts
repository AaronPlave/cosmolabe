import type { HeritageSpice } from '@cosmolabe/frames';
import type { AngleMeasurement } from '@cosmolabe/core';

/**
 * The slice of a SPICE instance {@link spiceAngle} needs: the heritage adapter
 * on the main thread and the one inside the geometry worker both satisfy it.
 *
 * Lives here rather than in `@cosmolabe/core` for the same reason as
 * `spiceAltitude`: the worker imports it without pulling core's module graph.
 */
export type SpiceAngleSource = Pick<HeritageSpice, 'spkpos' | 'phaseq'>;

type Abcorr = Parameters<HeritageSpice['spkpos']>[3];

/**
 * One angle (rad) an angular event search is about, measured by SPICE.
 *
 * Phase is CSPICE `phaseq` — vertex at the target, with its own reading of the
 * aberration correction. Separation is the angle between the two apparent
 * directions `spkpos` gives from the observer with the search's correction,
 * which is exactly the quantity GFSEP compares for point shapes; the angle
 * between them uses the half-angle form, as CSPICE's `vsep` does, so it keeps
 * its digits near 0° and 180°.
 */
export function spiceAngle(spice: SpiceAngleSource, m: AngleMeasurement, et: number): number {
  if (m.quantity === 'phase') {
    return spice.phaseq(et, m.target, m.illuminator, m.observer, m.abcorr as Abcorr);
  }
  const a = spice.spkpos(m.target, et, 'J2000', m.abcorr as Abcorr, m.observer).position;
  const b = spice.spkpos(m.secondary, et, 'J2000', m.abcorr as Abcorr, m.observer).position;
  return separation(a, b);
}

function separation(a: readonly number[], b: readonly number[]): number {
  const na = Math.hypot(a[0], a[1], a[2]);
  const nb = Math.hypot(b[0], b[1], b[2]);
  if (na === 0 || nb === 0) return 0;
  const ua = [a[0] / na, a[1] / na, a[2] / na];
  const ub = [b[0] / nb, b[1] / nb, b[2] / nb];
  const dot = ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2];
  if (dot > 0) return 2 * Math.asin(Math.min(1, Math.hypot(ua[0] - ub[0], ua[1] - ub[1], ua[2] - ub[2]) / 2));
  if (dot < 0) return Math.PI - 2 * Math.asin(Math.min(1, Math.hypot(ua[0] + ub[0], ua[1] + ub[1], ua[2] + ub[2]) / 2));
  return Math.PI / 2;
}
