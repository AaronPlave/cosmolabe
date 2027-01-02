import { describe, expect, it } from 'vitest';
import { Body } from '../Body.js';
import { Universe } from '../Universe.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { invalidateSpiceFrames } from '../trajectories/SpiceTrajectory.js';
import { relativeMotion } from '../geometry/relative-motion.js';
import type { SpiceInstance } from '../spice-injection.js';

/**
 * Frames that SPICE supplies, with a supplying-product (and phase) switch at
 * ET 100 that an evaluable transform does not reveal. A point fixed 100 km
 * out in the rotating frame, with zero native velocity, moves inertially at
 * ω·100 km = 0.5236 km/s; a difference of rotations across the switch would
 * report about 100 km/s.
 */
const OMEGA = Math.PI / 600;
const EXPECTED = OMEGA * 100;
const ROTATING = new Set(['P_FIXED', 'CK_PART']);

function mockSpice(opts: { sxform: boolean; kernels: () => { kernel: string; coverage: { start: number; end: number }[] }[]; switchAt?: () => number | null; sxformPhase?: number }) {
  const angle = (et: number) => {
    const at = opts.switchAt ? opts.switchAt() : 100;
    return OMEGA * et + (at != null && et >= at ? 1 : 0);
  };
  const rz = (t: number) => [Math.cos(t), -Math.sin(t), 0, Math.sin(t), Math.cos(t), 0, 0, 0, 1];
  const transpose = (m: number[]) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
  const spice = {
    pxform(from: string, to: string, et: number) {
      if (from === to) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
      if (ROTATING.has(from) && to === 'J2000') return rz(angle(et));
      if (from === 'J2000' && ROTATING.has(to)) return transpose(rz(angle(et)));
      throw new Error(`SPICE(UNKNOWNFRAME): ${from} -> ${to} not known`);
    },
    ckSources: () => opts.kernels(),
    spkSourceIndex: () => new Map(),
    ...(opts.sxform ? {
      sxform(from: string, to: string, et: number) {
        if (!ROTATING.has(from) || to !== 'J2000') throw new Error('SPICE(UNKNOWNFRAME)');
        const t = angle(et) + (opts.sxformPhase ?? 0), c = Math.cos(t), s = Math.sin(t);
        const r = [c, -s, 0, s, c, 0, 0, 0, 1], d = [-s, -c, 0, c, -s, 0, 0, 0, 0].map(v => v * OMEGA);
        const m: number[] = [];
        for (let row = 0; row < 3; row++) m.push(...r.slice(row * 3, row * 3 + 3), 0, 0, 0);
        for (let row = 0; row < 3; row++) m.push(...d.slice(row * 3, row * 3 + 3), ...r.slice(row * 3, row * 3 + 3));
        return m;
      },
    } : {}),
  };
  return spice as unknown as SpiceInstance;
}

/** A planet with a SPICE-backed rotation (CK structure -9000) and a part fixed in that frame, or in an unowned SPICE frame. */
function scene(spice: SpiceInstance, frame: 'P_FIXED' | 'CK_PART') {
  const u = new Universe(spice);
  u.addBody(new Body({ name: 'Planet', trajectory: new FixedPointTrajectory([0, 0, 0]),
    rotation: new SpiceRotation(spice, 'P_FIXED', 'J2000', undefined, undefined, { ckId: -9000 }) }));
  u.addBody(new Body({ name: 'Part', parentName: 'Planet', trajectoryFrame: frame, trajectory: new FixedPointTrajectory([100, 0, 0]) }));
  return (et: number) => relativeMotion(u, 'Part', et, { frame: 'J2000', center: 'Planet' })!;
}

const speed = (v: readonly number[] | null) => (v ? Math.hypot(v[0], v[1], v[2]) : null);
const overlapping = () => [{ kernel: 'recon.bc', coverage: [{ start: 0, end: 110 }] }, { kernel: 'pred.bc', coverage: [{ start: 100, end: 200 }] }];

describe('relativeMotion in SPICE-supplied frames', () => {
  it('uses SPICE\'s own rotation rate where the engine offers it, valid across the switch', () => {
    for (const frame of ['P_FIXED', 'CK_PART'] as const) {
      const at = scene(mockSpice({ sxform: true, kernels: overlapping }), frame);
      for (const et of [50, 99.5, 100.5, 150]) {
        expect(at(et).velocitySource, `${frame} at ${et}`).toBe('state');
        expect(speed(at(et).velocity)!, `${frame} at ${et}`).toBeCloseTo(EXPECTED, 9);
      }
    }
  });

  it('reports no velocity in an unowned SPICE frame without a native rate, and keeps position', () => {
    const at = scene(mockSpice({ sxform: false, kernels: overlapping }), 'CK_PART');
    for (const et of [50, 99.5, 100.5]) {
      const m = at(et);
      expect(Math.hypot(...m.position), `${et}`).toBeCloseTo(100, 9);
      expect(m.velocity, `${et}`).toBeNull();
      expect(m.velocitySource).toBeNull();
    }
  });

  it('reports no velocity for a SPICE-backed rotation without a native rate, across files or within one', () => {
    // Two files overlapping, and one file holding two segments with a phase
    // jump at ET 100 (its merged coverage stays continuous): neither shows
    // that one segment supplies both samples, so no rate is differenced.
    const oneFile = () => [{ kernel: 'pointing.bc', coverage: [{ start: 0, end: 200 }] }];
    for (const kernels of [overlapping, oneFile]) {
      const at = scene(mockSpice({ sxform: false, kernels }), 'P_FIXED');
      for (const et of [50, 99.5, 100.5, 150]) {
        const m = at(et);
        expect(m.velocity, `${kernels === oneFile ? 'one file' : 'overlap'} at ${et}`).toBeNull();
        expect(Math.hypot(...m.position)).toBeCloseTo(100, 9);
      }
    }
  });

  it('uses SPICE\'s rate only when its rotation is the one evaluated', () => {
    // sxform answering from other pointing (a lower-priority segment with
    // angular rates under one without): the rate is refused, not mixed in.
    const at = scene(mockSpice({ sxform: true, kernels: overlapping, sxformPhase: 0.3 }), 'P_FIXED');
    expect(at(50).velocity).toBeNull();
  });

  it('keeps SPICE\'s own rate valid as a streamed kernel arrives and opens a transition', () => {
    let switchAt: number | null = null;
    const spice = mockSpice({ sxform: true, kernels: overlapping, switchAt: () => switchAt });
    const at = scene(spice, 'P_FIXED');
    expect(speed(at(100.5).velocity)!).toBeCloseTo(EXPECTED, 9);
    switchAt = 100;
    invalidateSpiceFrames(spice);
    for (const et of [99.5, 100.5]) {
      expect(at(et).velocitySource).toBe('state');
      expect(speed(at(et).velocity)!).toBeCloseTo(EXPECTED, 9);
    }
  });
});
