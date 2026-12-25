/** Synthetic exposure poses (#494): each pose source resolved by hand-computed geometry, and each missing part refused. */
import { describe, expect, it } from 'vitest';
import { Universe } from '../Universe.js';
import type { CatalogJson } from '../index.js';
import { isLineSensor, pinholeFromFov, resolveSyntheticPose, type SyntheticPose } from '../observations/index.js';
import { OBLIQUITY_J2000_RAD } from '../constants.js';
import { mat3Vec, quatToMat3 } from '../frames/mat3.js';

const universe = new Universe();
universe.loadCatalog({ name: 'synthetic exposure', items: [
  { name: 'Target', trajectory: { type: 'FixedPoint', position: [1000, 2000, 3000] } },
  { name: 'Other', trajectory: { type: 'FixedPoint', position: [1500, 2000, 3000] } },
  { name: 'Gone', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, endTime: '2000-01-01T00:00:00Z' },
] } as unknown as CatalogJson);

const ET = 1e8;
const resolve = (pose: SyntheticPose, target = 'Target') => resolveSyntheticPose(pose, target, ET, universe, null);
const placed = (pose: SyntheticPose, target?: string) => {
  const r = resolve(pose, target);
  if (r.status !== 'resolved') throw new Error(r.message);
  return { ...r.pose, axis: (v: [number, number, number]) => mat3Vec(quatToMat3(r.pose.cameraToTarget), v) };
};
const close = (a: readonly number[], b: readonly number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
const c = Math.cos(OBLIQUITY_J2000_RAD), s = Math.sin(OBLIQUITY_J2000_RAD);
const LOOK_MINUS_X: [number, number, number, number] = [0.5, -0.5, -0.5, 0.5];

describe('resolveSyntheticPose', () => {
  it('turns an explicit J2000 pose into world axes about the target', () => {
    const p = placed({ source: 'explicit', frame: 'J2000', center: 'Target', positionKm: [0, 0, 100], cameraToFrame: LOOK_MINUS_X });
    expect(p).toMatchObject({ target: 'Target', et: ET, targetEpochEt: ET, axes: 'world', frame: 'ECLIPJ2000', correction: 'NONE' });
    close(p.positionKm, [0, 100 * s, 100 * c]);
    close(p.axis([0, 0, 1]), [-1, 0, 0]); // out of the lens
    close(p.axis([1, 0, 0]), [0, c, -s]); // image right: J2000 +Y
    close(p.axis([0, 1, 0]), [0, -s, -c]); // image down: J2000 −Z
  });

  it('measures the position from the stated centre, not the target', () => {
    const p = placed({ source: 'explicit', frame: 'ECLIPJ2000', center: 'Other', positionKm: [1, 2, 3], cameraToFrame: [1, 0, 0, 0] });
    close(p.positionKm, [501, 2, 3]);
  });

  it('puts a mounted camera on the spacecraft through its attitude', () => {
    const h = Math.SQRT1_2;
    const p = placed({ source: 'spacecraft', frame: 'ECLIPJ2000', center: 'Target', positionKm: [100, 0, 0],
      bodyToFrame: [h, 0, 0, h], mounting: { cameraToBody: [h, -h, 0, 0], offsetKm: [0, 1, 0] } });
    close(p.positionKm, [99, 0, 0]); // body +Y is world −X
    close(p.axis([0, 0, 1]), [-1, 0, 0]); // the lens looks along body +Y
  });

  it('refuses what it cannot resolve, with a reason', () => {
    const at = (frame: string, center: string): SyntheticPose => ({ source: 'explicit', frame, center, positionKm: [1, 0, 0], cameraToFrame: [1, 0, 0, 0] });
    expect(resolve(at('J2000', 'Target'), 'Nowhere')).toMatchObject({ status: 'unavailable', reason: 'missing-geometry' });
    expect(resolve(at('J2000', 'Gone'))).toMatchObject({ status: 'unavailable', reason: 'missing-geometry' });
    expect(resolve(at('IAU_NOWHERE', 'Target'))).toMatchObject({ status: 'unavailable', reason: 'missing-frame' });
    expect(resolve({ source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC' })).toMatchObject({ status: 'unavailable', message: expect.stringContaining('no SPICE kernels') });
  });
});

describe('ideal cameras', () => {
  it('derives focal lengths and a centred principal point from a field of view', () => {
    const cam = pinholeFromFov(1000, 500, [90, 2 * Math.atan(0.5) * 180 / Math.PI], 'ideal');
    close(cam.focalLengthPx, [500, 500]);
    expect(cam.principalPointPx).toEqual([500, 250]);
  });
  it('knows a line sensor from a framing one, whichever way it lies', () => {
    expect([isLineSensor(1024, 1024), isLineSensor(1024, 64), isLineSensor(1024, 63), isLineSensor(1, 5064)]).toEqual([false, false, true, true]);
  });
});
