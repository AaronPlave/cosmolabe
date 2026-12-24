import { CompositeTrajectory, SpiceTrajectory, type Body } from '@cosmolabe/core';

/**
 * The SPICE name a streamed catalog's analysis worker reads a body by: the
 * target of its SPICE trajectory (every arc of a composite naming the same
 * one). Null for a body the mission kernels cannot answer for (an analytic,
 * sampled or host-fed trajectory).
 */
export function streamedSpiceName(body: Body | undefined): string | null {
  if (!body) return null;
  const trajectory = body.trajectory;
  if (trajectory instanceof SpiceTrajectory) return trajectory.spiceTarget;
  if (trajectory instanceof CompositeTrajectory) {
    const first = trajectory.arcs[0]?.trajectory;
    if (first instanceof SpiceTrajectory && trajectory.arcs.every(({ trajectory }) =>
      trajectory instanceof SpiceTrajectory && trajectory.spiceTarget === first.spiceTarget)) return first.spiceTarget;
  }
  return null;
}
