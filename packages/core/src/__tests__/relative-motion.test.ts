import { describe, expect, it } from 'vitest';
import { Body } from '../Body.js';
import { Universe } from '../Universe.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import { InterpolatedStatesTrajectory } from '../trajectories/InterpolatedStates.js';
import { UniformRotation } from '../rotations/UniformRotation.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import type { CartesianState, Trajectory } from '../trajectories/Trajectory.js';
import { continuousState, differentiate, relativeMotion } from '../geometry/relative-motion.js';
import type { StateAvailability } from '../availability.js';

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

  /** A position-only source (no stated velocity), so velocity must be differenced; `avail` says what supplies each epoch. */
  function sampled(position: (et: number) => number, avail: (et: number) => StateAvailability) {
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.addBody(new Body({ name: 'Moon', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const trajectory: Trajectory = {
      stateAt: (et) => avail(et).available ? { position: [position(et), 0, 0], velocity: [NaN, NaN, NaN] } : { position: [NaN, NaN, NaN], velocity: [NaN, NaN, NaN] },
      availabilityAt: avail,
    };
    u.addBody(new Body({ name: 'SC', parentName: 'Earth', trajectory }));
    // Measured about the Moon, not the parent, so the stated-velocity path does not apply.
    return (et: number) => relativeMotion(u, 'SC', et, { frame: 'ECLIPJ2000', center: 'Moon' });
  }

  it('never differences across a gap between two coverage intervals', () => {
    const coverage = [{ start: 0, end: 100 }, { start: 100.5, end: 200 }];
    // The second interval starts 1000 km further on: the seam is not motion.
    const motion = sampled((et) => 7000 + et + (et > 100 ? 1000 : 0), (et) => ({ available: coverage.some(c => c.start <= et && et <= c.end), coverage, sourceId: 'spk' }));
    const edge = motion(100)!;
    expect(edge.velocitySource).toBe('one-sided');
    expect(edge.velocity![0]).toBeCloseTo(1, 9);
    expect(motion(50)!.velocitySource).toBe('central');
  });

  it('never differences across a reconstructed-to-predicted product transition', () => {
    const motion = sampled((et) => 7000 + et + (et >= 100 ? 50 : 0), (et) => et < 100
      ? { available: true, sourceId: 'recon.bsp', classification: 'reconstructed' }
      : { available: true, sourceId: 'pred.bsp', classification: 'planned' });
    const m = motion(99.5)!;
    expect(m.velocitySource).toBe('one-sided');
    expect(m.velocity![0]).toBeCloseTo(1, 9);
  });

  it('leaves velocity unknown, and keeps position, when no neighbour continues the sample', () => {
    // A streamed source with only this epoch loaded: neighbours are pending, not gaps in the data.
    const motion = sampled((et) => 7000 + et, (et) => et === 10 ? { available: true, sourceId: 'stream' } : { available: false, reason: 'pending', sourceId: 'stream' });
    const m = motion(10)!;
    expect(m.position[0]).toBe(7010);
    expect(m.velocity).toBeNull();
    expect(m.velocitySource).toBeNull();
  });
});

describe('relativeMotion across seams in the placement chain', () => {
  it('never differences across a seam in an ancestor trajectory', () => {
    // A child fixed 10 km from its carrier; the carrier jumps from 7,000 km to
    // 7,100 km at ET 0 between two arcs. Measured from a third, still body.
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.addBody(new Body({ name: 'Ref', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.addBody(new Body({ name: 'Carrier', parentName: 'Earth', trajectory: new CompositeTrajectory([
      { trajectory: new FixedPointTrajectory([7000, 0, 0]), startTime: -100, endTime: 0 },
      { trajectory: new FixedPointTrajectory([7100, 0, 0]), startTime: 0, endTime: 100 },
    ]) }));
    u.addBody(new Body({ name: 'Child', parentName: 'Carrier', trajectory: new FixedPointTrajectory([10, 0, 0]) }));
    const m = relativeMotion(u, 'Child', 0.5, { frame: 'ECLIPJ2000', center: 'Ref' })!;
    expect(m.position[0]).toBeCloseTo(7110, 6);
    expect(m.velocitySource).toBe('one-sided');
    expect(Math.hypot(...m.velocity!)).toBeLessThan(1e-9);
  });

  it('never differences across a change of product in a rotating frame the position depends on', () => {
    // A lander fixed to the surface of a planet whose rotation model switches
    // product (and phase) at ET 100: the seam is in the frame, not the lander.
    class Switching extends UniformRotation {
      override rotationAt(et: number) { return super.rotationAt(et + (et >= 100 ? 600 : 0)); }
      availabilityAt(et: number): StateAvailability { return { available: true, sourceId: et >= 100 ? 'predicted.bpc' : 'reconstructed.bpc' }; }
    }
    const u = new Universe();
    u.addBody(new Body({ name: 'Planet', trajectory: new FixedPointTrajectory([0, 0, 0]), radii: [R, R, R],
      rotation: new Switching(PERIOD, 0, 0, 0, Math.PI / 2, 'EquatorJ2000') }));
    u.addBody(new Body({ name: 'Ref', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.addBody(new Body({ name: 'Lander', parentName: 'Planet', trajectoryFrame: 'BODY_FIXED', trajectory: {
      stateAt: () => ({ position: [R, 0, 0], velocity: [NaN, NaN, NaN] }) } }));
    const m = relativeMotion(u, 'Lander', 99.5, { frame: 'ECLIPJ2000', center: 'Ref' })!;
    expect(m.velocitySource).toBe('one-sided');
    expect(speed(m.velocity)).toBeCloseTo(OMEGA * R, 3);
    // Away from the switch, a central difference.
    expect(relativeMotion(u, 'Lander', 50, { frame: 'ECLIPJ2000', center: 'Ref' })!.velocitySource).toBe('central');
  });
});

describe('relativeMotion across frame seams', () => {
  /** A planet whose rotation model switches product (and phase) at ET 100, with a declared frame fixed to it. */
  function switchingPlanet() {
    class Switching extends UniformRotation {
      override rotationAt(et: number) { return super.rotationAt(et + (et >= 100 ? 600 : 0)); }
      availabilityAt(et: number): StateAvailability { return { available: true, sourceId: et >= 100 ? 'predicted.bpc' : 'reconstructed.bpc' }; }
    }
    const u = new Universe();
    u.addBody(new Body({ name: 'Planet', trajectory: new FixedPointTrajectory([0, 0, 0]), radii: [R, R, R],
      rotation: new Switching(PERIOD, 0, 0, 0, Math.PI / 2, 'EquatorJ2000') }));
    u.addBody(new Body({ name: 'Ref', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    u.frames.defineFixedFrame({ name: 'PLANET_SITE', base: 'IAU_PLANET', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
    return u;
  }

  it('takes the rotation rate from one side of a frame seam on the stated-velocity path', () => {
    // A finite (zero) native velocity in the rotating frame, measured about its direct parent.
    const u = switchingPlanet();
    u.addBody(new Body({ name: 'Lander', parentName: 'Planet', trajectoryFrame: 'BODY_FIXED', trajectory: new FixedPointTrajectory([R, 0, 0]) }));
    const at = (et: number) => relativeMotion(u, 'Lander', et, { frame: 'ECLIPJ2000', center: 'Planet' })!;
    expect(at(50).velocitySource).toBe('state');
    expect(speed(at(50).velocity)).toBeCloseTo(OMEGA * R, 6);
    for (const et of [99.5, 100.5]) {
      expect(at(et).velocitySource, `${et}`).toBe('one-sided');
      expect(speed(at(et).velocity), `${et}`).toBeCloseTo(OMEGA * R, 3);
    }
  });

  it('follows a declared frame to the rotating frame it is defined against', () => {
    const u = switchingPlanet();
    // Stated in the declared frame, about the parent (stated velocity) and about another body (differences).
    u.addBody(new Body({ name: 'Site', parentName: 'Planet', trajectoryFrame: 'PLANET_SITE', trajectory: new FixedPointTrajectory([R, 0, 0]) }));
    u.addBody(new Body({ name: 'Marker', parentName: 'Planet', trajectoryFrame: 'PLANET_SITE', trajectory: {
      stateAt: () => ({ position: [R, 0, 0], velocity: [NaN, NaN, NaN] }) } }));
    const site = relativeMotion(u, 'Site', 99.5, { frame: 'ECLIPJ2000', center: 'Planet' })!;
    expect(site.velocitySource).toBe('one-sided');
    expect(speed(site.velocity)).toBeCloseTo(OMEGA * R, 3);
    const marker = relativeMotion(u, 'Marker', 99.5, { frame: 'ECLIPJ2000', center: 'Ref' })!;
    expect(marker.velocitySource).toBe('one-sided');
    expect(speed(marker.velocity)).toBeCloseTo(OMEGA * R, 3);
    expect(relativeMotion(u, 'Marker', 50, { frame: 'ECLIPJ2000', center: 'Ref' })!.velocitySource).toBe('central');
  });
});

describe('continuousState', () => {
  it('requires the same product and coverage interval for every listed body, and skips non-bodies', () => {
    const u = new Universe();
    const coverage = [{ start: 0, end: 10 }, { start: 20, end: 30 }];
    u.addBody(new Body({ name: 'A', trajectory: new InterpolatedStatesTrajectory(
      Array.from({ length: 31 }, (_, i) => ({ et: i, position: [i, 0, 0] as [number, number, number], velocity: [1, 0, 0] as [number, number, number] })), { coverage }) }));
    expect(continuousState(u, ['A', 'not-a-body'], 5, 6)).toBe(true);
    expect(continuousState(u, ['A'], 9, 21)).toBe(false);
    expect(continuousState(u, ['A'], 9, 11)).toBe(false);
  });
});

describe('differentiate', () => {
  it('refuses a missing value or a non-positive step', () => {
    expect(differentiate(() => null, 0, 1)).toBeNull();
    expect(differentiate(() => [1, 2, 3], 0, 0)).toBeNull();
    expect(differentiate((t) => (t === 0 ? [1, 2, 3] : null), 0, 1)).toBeNull();
  });
});
