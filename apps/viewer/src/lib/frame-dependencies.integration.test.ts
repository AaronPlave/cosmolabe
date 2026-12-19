/**
 * #361 against real SPICE: a body whose SPK segment is expressed in a CK frame.
 *
 * Rosetta's bus origin (-226000) is given relative to its centre of mass in
 * ROS_SPACECRAFT, a CK frame. The geometry worker used to be furnished with
 * ephemeris, leapseconds and text PCKs only, so a closest-approach search from
 * it failed in the worker with "The number -226000 is not a recognized id-code
 * for a reference frame" while the fully furnished main thread could answer.
 *
 * The Rosetta archive is too large to commit, so this builds the same shape
 * from the committed Cassini fixtures: the CK frame BESSEL_CASSINI_CK (-82000)
 * with its FK, SCLK and CK, and an SPK written here for a structure point
 * -82999 relative to Cassini (-82) in that frame -- exactly how ROS_STRUCT_V8
 * places -226000. The committed demo CK has no angular velocity, which a
 * distance search needs (GF reads states, so the frame's rotation rate), so a
 * second bus CK with angular velocity is written here too, as the thinned
 * Rosetta CKs carry it. A CK for an unrelated structure stands in for the
 * articulation CKs that must not be loaded.
 *
 * The kernel bookkeeping mirrors the loader (`buildSceneSpice`,
 * `scopedKernelEntries`), whose module cannot be imported here; the parts that
 * decide anything are the real ones.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { createSpiceBindings } from 'cspice-wasm';
import { kernelsForWindow, type KernelWindow } from './geometry-kernels';
import { workerKernels, type FurnishedKernel } from './kernel-set';
import { describeFrameFailure, measureAttitude, searchFrameKernels, textKernelFrames } from './frame-dependencies';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url))));

const STRUCTURE = -82999;
const ARTICULATION = -82100;
const SATURN = 699;
const EARTH = 399;
const SATURN_BARYCENTER = 6;

describe('geometry searches through a CK-frame segment (#361)', () => {
  /** Kernel bytes by name, in the order a catalog would declare them. */
  const bytes = new Map<string, Uint8Array>();
  let full: HeritageSpice;
  let furnished: FurnishedKernel[];
  /** The attitude span; the structure SPK reaches six hours beyond it on each side. */
  let attitude: KernelWindow;

  beforeAll(async () => {
    const writer = await createSpiceBindings();
    for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-demo.bc']) {
      writer.furnsh(name, fixture(name));
    }
    const [[start, end]] = writer.ckCoverage('cassini-demo.bc', -82000);
    attitude = { start: start!, end: end! };

    // The structure point, a metre and a bit from the centre of mass in the
    // spacecraft frame (Rosetta's is 1.33 m along -Z), over the attitude span
    // and six hours past either end, still inside cassini-soi.bsp.
    const n = 41;
    const epochs = new Float64Array(n);
    const states = new Float64Array(n * 6);
    for (let i = 0; i < n; i++) {
      epochs[i] = attitude.start - 21_600 + ((attitude.end - attitude.start + 43_200) * i) / (n - 1);
      states.set([0.00003, -0.000003, -0.001327, 0, 0, 0], i * 6);
    }
    writer.writeSpkType13('cassini-struct.bsp', STRUCTURE, -82, 'BESSEL_CASSINI_CK', 'STRUCT', 3, epochs, states);

    // Bus attitude with angular velocity: a slow spin about +Z, every ten minutes.
    const RATE = 1e-4; // rad/s
    const count = Math.ceil((attitude.end - attitude.start) / 600) + 1;
    const ticks = new Float64Array(count);
    const quats = new Float64Array(count * 4);
    const avvs = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      const t = Math.min(attitude.start + i * 600, attitude.end);
      ticks[i] = writer.sce2c(-82, t);
      const half = (RATE * (t - attitude.start)) / 2;
      quats.set([Math.cos(half), 0, 0, Math.sin(half)], i * 4);
      avvs.set([0, 0, RATE], i * 3);
    }
    writer.writeCk03('bus-attitude.bc', -82000, 'J2000', 'BUS', ticks, quats, avvs, new Float64Array([ticks[0]!]));

    // An unrelated structure's attitude, which no search here may load.
    const sclk = new Float64Array([writer.sce2c(-82, attitude.start), writer.sce2c(-82, attitude.end)]);
    writer.writeCk03('articulation.bc', ARTICULATION, 'BESSEL_CASSINI_CK', 'ARTICULATION', sclk,
      new Float64Array([1, 0, 0, 0, 1, 0, 0, 0]), null, new Float64Array([sclk[0]!]));

    const order = [
      'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'cassini-demo.tsc',
      'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
      'cassini-demo.bc', 'bus-attitude.bc', 'articulation.bc',
    ];
    const generated = new Set(['cassini-struct.bsp', 'bus-attitude.bc', 'articulation.bc']);
    for (const name of order) {
      bytes.set(name, generated.has(name) ? writer.readKernelBytes(name).slice() : fixture(name));
    }

    // The main thread: everything furnished, each kernel measured as it lands.
    full = await createHeritageSpice();
    furnished = [];
    for (const name of order) {
      const data = bytes.get(name)!;
      await full.furnish({ type: 'buffer', data: data.slice().buffer as ArrayBuffer, filename: name });
      furnished.push({
        source: { url: `https://example.test/${name}` },
        name,
        coverage: /\.bsp$/.test(name) ? full.spkFileCoverage(name) : null,
        frames: textKernelFrames(data),
        attitude: measureAttitude(full, name, data),
      });
    }
  }, 120_000);

  const instance = async (names: readonly string[]): Promise<HeritageSpice> => {
    const s = await createHeritageSpice();
    for (const name of names) {
      await s.furnish({ type: 'buffer', data: bytes.get(name)!.slice().buffer as ArrayBuffer, filename: name });
    }
    return s;
  };

  /** What the worker was given before: ephemeris-type kernels that reach the window. */
  const ephemerisOnly = (window: KernelWindow) =>
    kernelsForWindow(workerKernels(furnished), (k) => k.coverage, window);

  /** The loader's `scopedKernelEntries` for a search reading `bodies`. */
  const scoped = (window: KernelWindow, bodies: number[]): string[] => {
    const reachable = ephemerisOnly(window);
    const files = new Set(reachable.map((k) => k.name));
    const closure = searchFrameKernels(furnished, {
      bodies,
      window,
      segments: full.spkSegments().filter((s) => files.has(s.file)),
    });
    const keep = new Set([...reachable, ...closure.kernels.map((i) => furnished[i]!)]);
    return furnished.filter((k) => keep.has(k)).map((k) => k.name);
  };

  const mid = () => (attitude.start + attitude.end) / 2;

  it('reproduces the failure: the ephemeris-only worker set cannot place the structure', async () => {
    const worker = await instance(ephemerisOnly(attitude).map((k) => k.name));
    expect(() => worker.spkpos(String(STRUCTURE), mid(), 'J2000', 'NONE', String(SATURN)))
      .toThrow(/-82000 is not a recognized id-code for a reference frame/);
    // The main thread answers the same query.
    expect(() => full.spkpos(String(STRUCTURE), mid(), 'J2000', 'NONE', String(SATURN))).not.toThrow();
  });

  it('adds exactly the frame, clock and attitude kernels the chain needs, in furnish order', () => {
    expect(scoped(attitude, [STRUCTURE, SATURN])).toEqual([
      'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'cassini-demo.tsc',
      'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
      'cassini-demo.bc', 'bus-attitude.bc',
    ]);
  });

  it('adds nothing to a search whose chains stay inertial', () => {
    const window = attitude;
    const base = ephemerisOnly(window).map((k) => k.name);
    expect(scoped(window, [EARTH, SATURN_BARYCENTER])).toEqual(base);
    expect(scoped(window, [-82, SATURN])).toEqual(base);
  });

  it('finds the same closest approach as the fully furnished main thread', async () => {
    const worker = await instance(scoped(attitude, [STRUCTURE, SATURN]));
    const window = [{ start: attitude.start + 60, end: attitude.end - 60 }];
    const search = (s: HeritageSpice) => s.gfdist(String(STRUCTURE), 'NONE', String(SATURN), 'LOCMIN', 0, 0, 3_600, window);
    const ours = search(worker);
    const reference = search(full);
    expect(ours.length).toBeGreaterThan(0);
    expect(ours.length).toBe(reference.length);
    ours.forEach((w, i) => {
      expect(w.start).toBeCloseTo(reference[i]!.start, 3);
      const range = (s: HeritageSpice) => {
        const [x, y, z] = s.spkpos(String(STRUCTURE), w.start, 'J2000', 'NONE', String(SATURN)).position;
        return Math.hypot(x, y, z);
      };
      expect(range(worker)).toBeCloseTo(range(full), 6);
    });
  });

  it('names an attitude gap instead of a frame number when the window leaves the CK', async () => {
    const window = { start: attitude.start, end: attitude.end + 21_000 };
    const worker = await instance(scoped(window, [STRUCTURE, SATURN]));
    let message = '';
    try {
      worker.spkpos(String(STRUCTURE), attitude.end + 10_800, 'J2000', 'NONE', String(SATURN));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/insufficient information available to transform/);
    const described = describeFrameFailure(message);
    expect(described).toMatch(/BESSEL_CASSINI_CK/);
    expect(described).toMatch(/trajectory covers that time/);
  });
});
