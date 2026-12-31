import { describe, expect, it } from 'vitest';
import { CompositeTrajectory, FixedPointTrajectory, KeplerianTrajectory, UniformRotation } from '@cosmolabe/core';
import { rotationSource, trajectorySource } from './state-sources';

describe('state sources (#349)', () => {
  it('names the evaluated model, per arc, and nothing it cannot name', () => {
    expect(trajectorySource(new FixedPointTrajectory([1, 0, 0]), 0)).toEqual({ kind: 'Fixed position from the catalog', files: [] });
    const arcs = new CompositeTrajectory([
      { trajectory: new KeplerianTrajectory({ sma: 7000, ecc: 0, inc: 0, raan: 0, argPeri: 0, meanAnomaly: 0, epoch: 0, mu: 398600 } as never), startTime: 0, endTime: 10 },
      { trajectory: new FixedPointTrajectory([2, 0, 0]), startTime: 10, endTime: 20 },
    ]);
    expect(trajectorySource(arcs, 5)?.kind).toBe('Modeled: two-body orbit');
    expect(trajectorySource(arcs, 15)?.kind).toBe('Fixed position from the catalog');
    expect(trajectorySource(undefined, 0)).toBeNull();
    expect(rotationSource(new UniformRotation(36000, 0, 0, 0, Math.PI / 2), 0)).toEqual({ kind: 'Modeled: uniform rotation', files: [] });
    expect(rotationSource(undefined, 0)).toBeNull();
  });
});
