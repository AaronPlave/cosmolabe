/**
 * What supplies an object's position and pointing now, read from the loaded
 * models themselves (#349): the kind of model and, for SPICE, the loaded
 * kernels whose windows contain the epoch. This is evaluated, not declared:
 * nothing here is read from a catalog description, and a kind the inspector
 * cannot name is left unnamed.
 */
import {
  CompositeRotation, CompositeTrajectory, EarthOrientationRotation, FixedEulerRotation, FixedPointTrajectory, FixedRotation, IauMoonRotation,
  InterpolatedRotation, InterpolatedStatesTrajectory, KeplerianTrajectory, NadirRotation, SpiceRotation, SpiceTrajectory, SurfaceUpRotation,
  TLETrajectory, TrajectoryNadirRotation, UniformRotation,
  WaypointTrajectory, type RotationModel, type Trajectory, type Universe,
} from '@cosmolabe/core';

export interface ChannelSource {
  /** The kind of model, in a few words: "SPICE ephemeris", "Modeled: nadir pointing". */
  readonly kind: string;
  /** For SPICE, the loaded kernels covering the epoch (candidates, not the evaluated segment). */
  readonly files: readonly string[];
}

export function trajectorySource(trajectory: Trajectory | undefined, et: number): ChannelSource | null {
  const t = trajectory instanceof CompositeTrajectory ? trajectory.arcAt(et).trajectory : trajectory;
  if (t instanceof SpiceTrajectory) return { kind: 'SPICE ephemeris', files: read(() => t.kernelsAt(et)) ?? [] };
  if (t instanceof FixedPointTrajectory) return { kind: 'Fixed position from the catalog', files: [] };
  if (t instanceof WaypointTrajectory) return { kind: 'Catalog waypoints', files: [] };
  if (t instanceof InterpolatedStatesTrajectory) return { kind: 'Tabulated states', files: [] };
  if (t instanceof KeplerianTrajectory) return { kind: 'Modeled: two-body orbit', files: [] };
  if (t instanceof TLETrajectory) return { kind: 'Predicted from a TLE', files: [] };
  return null;
}

export function rotationSource(rotation: RotationModel | undefined, et: number): ChannelSource | null {
  const r = rotation instanceof CompositeRotation ? read(() => rotation.rotationFor(et)) ?? undefined : rotation;
  if (r instanceof SpiceRotation) {
    const files = read(() => (r.kernels ?? []).filter(k => k.coverage.some(c => et >= c.start && et <= c.end)).map(k => k.kernel)) ?? [];
    return { kind: 'SPICE attitude', files };
  }
  if (r instanceof NadirRotation || r instanceof TrajectoryNadirRotation) return { kind: 'Modeled: nadir pointing', files: [] };
  if (r instanceof InterpolatedRotation) return { kind: 'Tabulated attitude', files: [] };
  if (r instanceof UniformRotation) return { kind: 'Modeled: uniform rotation', files: [] };
  if (r instanceof FixedRotation || r instanceof FixedEulerRotation) return { kind: 'Fixed orientation from the catalog', files: [] };
  if (r instanceof SurfaceUpRotation) return { kind: 'Modeled: upright on the surface', files: [] };
  if (r instanceof IauMoonRotation || r instanceof EarthOrientationRotation) return { kind: 'Modeled: body rotation', files: [] };
  return null;
}

export function stateSources(u: Universe, name: string, et: number): { position: ChannelSource | null; attitude: ChannelSource | null } {
  const body = u.getBody(name);
  return { position: trajectorySource(body?.trajectory, et), attitude: rotationSource(body?.rotation, et) };
}

/** A lookup that cannot name a source names none; it never throws into the panel. */
function read<T>(get: () => T): T | null {
  try { return get(); } catch { return null; }
}
