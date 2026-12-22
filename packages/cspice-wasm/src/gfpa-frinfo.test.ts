// The two exports added together in one CSPICE-WASM rebuild: gfpa_c (phase-angle
// searches, issue #216) and frinfo_c (frame definitions, issue #43). Each is
// held against an answer computed independently of it, on committed fixtures.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import { createSpiceBindings, type SpiceBindings, type Vec3 } from './index.js';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../kernels/fixtures/${name}`, import.meta.url))));

const CASSINI = '-82';
const STEP = 300; // seconds; far shorter than the phase-angle features below

const vsep = (a: Vec3, b: Vec3): number => {
  const dot = a.x * b.x + a.y * b.y + a.z * b.z;
  return Math.acos(Math.min(1, Math.max(-1, dot / (Math.hypot(a.x, a.y, a.z) * Math.hypot(b.x, b.y, b.z)))));
};

describe('gfpa_c: phase-angle search vs independent geometry', () => {
  let spice: SpiceBindings;
  let et0: number;
  let et1: number;

  beforeAll(async () => {
    spice = await createSpiceBindings();
    for (const k of ['naif0012.tls', 'pck00011.tpc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp']) {
      spice.furnsh(k, fixture(k));
    }
    et0 = spice.str2et('2004-07-01T00:00:00');
    et1 = spice.str2et('2004-07-01T06:00:00');
  });

  // Phase angle at Saturn between the Sun and Cassini, geometric (abcorr NONE):
  // the angle between the Saturn->Sun and Saturn->Cassini vectors. Across this
  // window it falls to ~0.42 rad near 00:30, then rises to ~2.72 rad near 04:30.
  const phase = (et: number): number =>
    vsep(
      spice.spkpos('SUN', et, 'J2000', 'NONE', 'SATURN').position,
      spice.spkpos(CASSINI, et, 'J2000', 'NONE', 'SATURN').position,
    );

  it('fails loud on an unknown body', () => {
    expect(() => spice.gfpa('NOSUCHBODY', 'SUN', 'NONE', CASSINI, '>', 1.5, 0, STEP, et0, et1)).toThrow();
  });

  it('finds where the phase angle exceeds a threshold, with edges on the crossing', () => {
    const REFVAL = 1.5; // rad
    const intervals = spice.gfpa('SATURN', 'SUN', 'NONE', CASSINI, '>', REFVAL, 0, STEP, et0, et1);
    // One rise through 1.5 rad (between 02:30 and 03:00), above it to the end.
    expect(intervals).toHaveLength(1);
    const [s, e] = intervals[0]!;
    expect(s).toBeGreaterThan(et0 + 2.5 * 3600);
    expect(s).toBeLessThan(et0 + 3 * 3600);
    expect(e).toBeCloseTo(et1, 6);
    expect(phase(s)).toBeCloseTo(REFVAL, 6);
    expect(phase((s + e) / 2)).toBeGreaterThan(REFVAL);
    expect(phase((et0 + s) / 2)).toBeLessThan(REFVAL);
  });

  it('finds the local maximum where the sampled phase angle peaks', () => {
    const maxima = spice.gfpa('SATURN', 'SUN', 'NONE', CASSINI, 'LOCMAX', 0, 0, STEP, et0, et1);
    expect(maxima).toHaveLength(1);
    const [s, e] = maxima[0]!;
    expect(e).toBe(s); // an extremum is a singleton interval
    // No 60 s sample of the independent phase angle beats the reported peak.
    const peak = phase(s);
    for (let et = et0; et <= et1; et += 60) expect(phase(et)).toBeLessThanOrEqual(peak + 1e-9);
    expect(peak).toBeGreaterThan(2.7);
  });

  it('agrees with the ABSMIN search on the minimum near 00:30', () => {
    const [[s]] = spice.gfpa('SATURN', 'SUN', 'NONE', CASSINI, 'ABSMIN', 0, 0, STEP, et0, et1) as [[number, number]];
    expect(s).toBeGreaterThan(et0);
    expect(s).toBeLessThan(et0 + 3600);
    const low = phase(s);
    expect(phase(s - 120)).toBeGreaterThan(low);
    expect(phase(s + 120)).toBeGreaterThan(low);
  });
});

describe('frinfo_c: frame definitions', () => {
  let spice: SpiceBindings;

  beforeAll(async () => {
    spice = await createSpiceBindings();
    spice.furnsh('naif0012.tls', fixture('naif0012.tls'));
    spice.furnsh('pck00011.tpc', fixture('pck00011.tpc'));
    spice.furnsh('cassini-demo.tf', fixture('cassini-demo.tf'));
  });

  it('reports a built-in inertial frame', () => {
    expect(spice.frinfo(spice.namfrm('J2000'))).toEqual({ center: 0, frameClass: 1, classId: 1 });
  });

  it('reports a built-in PCK body-fixed frame', () => {
    expect(spice.frinfo(spice.namfrm('IAU_SATURN'))).toEqual({ center: 699, frameClass: 2, classId: 699 });
  });

  it('reports a kernel-defined CK frame as cassini-demo.tf states it', () => {
    // FRAME_-82000_CLASS = 3, CLASS_ID = -82000, CENTER = -82
    const id = spice.namfrm('BESSEL_CASSINI_CK');
    expect(id).toBe(-82000);
    expect(spice.frinfo(id)).toEqual({ center: -82, frameClass: 3, classId: -82000 });
  });

  it('returns null for a frame id SPICE does not know', () => {
    expect(spice.frinfo(-999999)).toBeNull();
  });
});
