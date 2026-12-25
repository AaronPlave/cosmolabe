/**
 * Drawing a saved site where its analysis puts it (#471 review): a site stated
 * in another body-fixed frame of its body maps into the drawn frame by their
 * fixed offset; a frame that does not turn with the body is refused.
 */
import { describe, expect, it } from 'vitest';
import { Body, FixedPointTrajectory, Universe, siteFrameToBodyFrame, type Quaternion } from '../index.js';

const PERIOD = 86_400;
function scene() {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: (et: number): Quaternion => {
    const h = -Math.PI * et / PERIOD; return [Math.cos(h), 0, 0, Math.sin(h)];
  } } }));
  u.addBody(new Body({ name: 'Other', trajectory: new FixedPointTrajectory([1e6, 0, 0]), rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: (et: number): Quaternion => {
    const h = -Math.PI * et / 3_000; return [Math.cos(h), 0, 0, Math.sin(h)];
  } } }));
  // A principal-axes style frame: IAU_ROCK turned 90° about +Z, fixed.
  u.frames.defineFixedFrame({ name: 'ROCK_PA', base: 'IAU_ROCK', matrix: [0, -1, 0, 1, 0, 0, 0, 0, 1], kind: 'body-fixed' });
  return u;
}

describe('siteFrameToBodyFrame', () => {
  it('maps unchanged when the frames are the same', () => {
    const r = siteFrameToBodyFrame(scene(), 'Rock', 'iau_rock', 'IAU_ROCK', 10);
    expect(r.ok && r.map([1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('maps a fixed-offset frame of the same body by that offset, at any epoch', () => {
    for (const et of [0, 12_345]) {
      const r = siteFrameToBodyFrame(scene(), 'Rock', 'ROCK_PA', 'IAU_ROCK', et);
      expect(r.ok).toBe(true);
      const v = r.ok ? r.map([1, 0, 0]) : [NaN, NaN, NaN];
      expect(v[0]).toBeCloseTo(0, 9); expect(v[1]).toBeCloseTo(1, 9); expect(v[2]).toBeCloseTo(0, 9);
    }
  });

  it('refuses an inertial frame and another body’s frame', () => {
    expect(siteFrameToBodyFrame(scene(), 'Rock', 'IAU_OTHER', 'IAU_ROCK', 0)).toMatchObject({ ok: false });
    const inertial = scene();
    inertial.frames.defineFixedFrame({ name: 'ROCK_INERTIAL', base: 'ECLIPJ2000', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
    expect(siteFrameToBodyFrame(inertial, 'Rock', 'ROCK_INERTIAL', 'IAU_ROCK', 0)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not turn with Rock/) });
    expect(siteFrameToBodyFrame(scene(), 'Rock', 'ECLIPJ2000', 'IAU_ROCK', 0)).toMatchObject({ ok: false });
  });

  it('refuses a frame nothing can orient', () => {
    expect(siteFrameToBodyFrame(scene(), 'Rock', 'NOWHERE_FIXED', 'IAU_ROCK', 0)).toMatchObject({ ok: false });
  });
});
