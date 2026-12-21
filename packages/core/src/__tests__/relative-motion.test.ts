import { describe, expect, it } from 'vitest';
import { Body } from '../Body.js';
import { Universe } from '../Universe.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import { InterpolatedStatesTrajectory } from '../trajectories/InterpolatedStates.js';
import { UniformRotation } from '../rotations/UniformRotation.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import type { CartesianState, Trajectory } from '../trajectories/Trajectory.js';
import { differentiate, relativeMotion } from '../geometry/relative-motion.js';

const R = 3000;
const PERIOD = 36_000; // s
const OMEGA = 2 * Math.PI / PERIOD;

/** A planet spinning about the J2000 pole, a probe hanging at a fixed inertial point over its equator, and a lander fixed to its surface. */
function scene() {
  const u = new Universe();
  u.addBody(new Body({ name: 'Planet', trajectory: new FixedPointTrajectory([0, 0, 0]), radii: [R, R, R],
    rotation: new UniformRotation(PERIOD, 0, 0, 0, Math.PI / 2, 'EquatorJ2000') }));
  u.addBody(new Body({ name: 'Probe', parentName: 'Planet', trajectoryFrame: 'EquatorJ2000', trajectory: new FixedPointTrajectory([R + 100, 0, 0]) }));
  u.addBody(new Body({ name: 'Lander', parentName: 'Planet', trajectoryFrame: 'BODY_FIXED', trajectory: new FixedPointTrajectory([R, 0, 0]) }));
  return u;
}

const speed = (v: readonly number[] | null) => (v ? Math.hypot(v[0], v[1], v[2]) : NaN);

describe('relativeMotion', () => {
  it('measures motion over the rotating surface in the body-fixed frame', () => {
    const u = scene();
    const frame = u.frames.bodyFixedFrameFor('Planet');
    // Inertially still, so the ground moves under it at ω·r.
    const probe = relativeMotion(u, 'Probe', 1234, { frame, center: 'Planet' })!;
    expect(speed(probe.velocity)).toBeCloseTo(OMEGA * (R + 100), 6);
    // Fixed to the surface: no ground speed, whatever the planet's spin.
    const lander = relativeMotion(u, 'Lander', 1234, { frame, center: 'Planet' })!;
    expect(speed(lander.velocity)).toBeLessThan(1e-9);
    expect(speed(lander.position)).toBeCloseTo(R, 6);
  });

  it('measures inertial motion in an inertial frame', () => {
    const u = scene();
    expect(speed(relativeMotion(u, 'Probe', 50, { frame: 'ECLIPJ2000', center: 'Planet' })!.velocity)).toBeLessThan(1e-9);
    // The lander co-rotates: inertially it moves at ω·R.
    expect(speed(relativeMotion(u, 'Lander', 50, { frame: 'ECLIPJ2000', center: 'Planet' })!.velocity)).toBeCloseTo(OMEGA * R, 6);
  });

  it('is null only without a position, and uses the trajectory velocity at the edge of coverage', () => {
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const records = Array.from({ length: 11 }, (_, i) => ({ et: i * 10, position: [7000 + i * 10, 0, 0] as [number, number, number], velocity: [1, 0, 0] as [number, number, number] }));
    u.addBody(new Body({ name: 'SC', parentName: 'Earth', trajectory: new InterpolatedStatesTrajectory(records, { coverage: [{ start: 0, end: 100 }] }) }));
    expect(relativeMotion(u, 'SC', 150, { frame: 'ECLIPJ2000', center: 'Earth' })).toBeNull();
    const edge = relativeMotion(u, 'SC', 100, { frame: 'ECLIPJ2000', center: 'Earth' })!;
    expect(edge.velocitySource).toBe('state');
    expect(edge.velocity![0]).toBeCloseTo(1, 6);
  });

  it('keeps an isolated position when no velocity can be established', () => {
    // One live sample with no velocity: range is still known, speed is not.
    const lone: Trajectory = { stateAt: (et: number): CartesianState => et === 0
      ? { position: [7000, 0, 0], velocity: [NaN, NaN, NaN] } : { position: [NaN, NaN, NaN], velocity: [NaN, NaN, NaN] } };
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.addBody(new Body({ name: 'SC', parentName: 'Earth', trajectory: lone }));
    const m = relativeMotion(u, 'SC', 0, { frame: 'ECLIPJ2000', center: 'Earth' })!;
    expect(m.position).toEqual([7000, 0, 0]);
    expect(m.velocity).toBeNull();
    expect(m.velocitySource).toBeNull();
  });

  it('never differences across an arc boundary', () => {
    // Two parked arcs at different places: the jump between them is not motion.
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const trajectory = new CompositeTrajectory([
      { trajectory: new FixedPointTrajectory([7000, 0, 0]), startTime: -100, endTime: 0 },
      { trajectory: new FixedPointTrajectory([7100, 0, 0]), startTime: 0, endTime: 100 },
    ]);
    u.addBody(new Body({ name: 'SC', parentName: 'Earth', trajectory }));
    // Heliocentric reads difference positions; at the boundary only one side counts.
    u.addBody(new Body({ name: 'Sun', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const m = relativeMotion(u, 'SC', 0.5, { frame: 'ECLIPJ2000', center: 'Sun' })!;
    expect(m.velocitySource).toBe('one-sided');
    expect(Math.hypot(...m.velocity!)).toBeLessThan(1e-9);
  });
});

describe('differentiate', () => {
  it('refuses a missing value or a non-positive step', () => {
    expect(differentiate(() => null, 0, 1)).toBeNull();
    expect(differentiate(() => [1, 2, 3], 0, 0)).toBeNull();
    expect(differentiate((t) => (t === 0 ? [1, 2, 3] : null), 0, 1)).toBeNull();
  });
});
