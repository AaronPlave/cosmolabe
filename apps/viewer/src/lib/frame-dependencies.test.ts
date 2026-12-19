import { describe, it, expect } from 'vitest';
import {
  describeUnavailable,
  frameClosure,
  textKernelFrames,
  type DependencyEnvironment,
  type DependencyKernel,
  type SpkChainFact,
  type TextKernelFrames,
} from './frame-dependencies';

const bytes = (text: string) => new TextEncoder().encode(text);
const frames = (text: string) => textKernelFrames(bytes(text)) as TextKernelFrames;

/** Shaped like ROS_V38.TF: a CK bus frame, a TK frame on it, a CK articulation and a dynamic frame. */
const FK = `KPL/FK

\\begintext
   An example that must not count:
   FRAME_EXAMPLE = 42
\\begindata
   FRAME_ROS_SPACECRAFT     = -226000
   FRAME_-226000_NAME       = 'ROS_SPACECRAFT'
   FRAME_-226000_CLASS      = 3
   FRAME_-226000_CLASS_ID   = -226000
   FRAME_-226000_CENTER     = -226
   CK_-226000_SCLK          = -226
   CK_-226000_SPK           = -226

   FRAME_ROS_SA+Y_ZERO      = -226014
   FRAME_-226014_NAME       = 'ROS_SA+Y_ZERO'
   FRAME_-226014_CLASS      = 4
   FRAME_-226014_CLASS_ID   = -226014
   FRAME_-226014_CENTER     = -226
   TKFRAME_-226014_RELATIVE = 'ROS_SPACECRAFT'
   TKFRAME_-226014_SPEC     = 'ANGLES'
   TKFRAME_-226014_UNITS    = 'DEGREES'
   TKFRAME_-226014_ANGLES   = ( 0.0, 0.0, 0.0 )
   TKFRAME_-226014_AXES     = ( 1,   2,   3   )

   FRAME_ROS_SA+Y           = -226015
   FRAME_-226015_NAME       = 'ROS_SA+Y'
   FRAME_-226015_CLASS      = 3
   FRAME_-226015_CLASS_ID   = -226015
   FRAME_-226015_CENTER     = -226
   CK_-226015_SCLK          = -226

   FRAME_ROS_SUN_POINT      = -226900
   FRAME_-226900_NAME       = 'ROS_SUN_POINT'
   FRAME_-226900_CLASS      = 5
   FRAME_-226900_CLASS_ID   = -226900
   FRAME_-226900_CENTER     = -226
   FRAME_-226900_RELATIVE   = 'J2000'
   FRAME_-226900_DEF_STYLE  = 'PARAMETERIZED'
   FRAME_-226900_FAMILY     = 'TWO-VECTOR'
   FRAME_-226900_PRI_VECTOR_DEF = 'OBSERVER_TARGET_POSITION'
   FRAME_-226900_PRI_OBSERVER   = 'ROSETTA'
   FRAME_-226900_PRI_TARGET     = 'PHILAE'
\\begintext
`;

const SCLK = `KPL/SCLK
\\begindata
SCLK_KERNEL_ID          = ( @2016-09-29/12:00:00 )
SCLK_DATA_TYPE_226      = ( 1 )
SCLK01_MODULI_226       = ( 4294967296 65536 )
\\begintext
`;

const LANDER_SCLK = `KPL/SCLK
\\begindata
SCLK_DATA_TYPE_226800   = ( 1 )
SCLK01_MODULI_226800    = ( 4294967296 65536 )
\\begintext
`;

const DAY = 86_400;
const MISSION = { start: 0, end: 4000 * DAY };
const all = (frame: number, body: number, center: number, window = MISSION): SpkChainFact => ({ body, center, frame, ...window });

/** In furnish order, as a scene holds them. */
function scene(extra: DependencyKernel[] = []): DependencyKernel[] {
  return [
    { name: 'naif0012.tls', kind: 'TEXT', coverage: null, frames: [] },
    { name: 'ROS_V38.TF', kind: 'TEXT', coverage: null, frames: frames(FK) },
    { name: 'ROS_160929_STEP.TSC', kind: 'TEXT', coverage: null, frames: frames(SCLK) },
    { name: 'LANDER.TSC', kind: 'TEXT', coverage: null, frames: frames(LANDER_SCLK) },
    { name: 'ORHR.BSP', kind: 'SPK', coverage: [MISSION], spk: [all(17, -226, 10), all(1, 399, 3), all(1, 3, 0), all(1, 10, 0), all(1, -226800, -226)] },
    { name: 'ROS_STRUCT_V8.BSP', kind: 'SPK', coverage: [MISSION], spk: [all(-226000, -226000, -226)] },
    { name: 'ROS_ATT.BC', kind: 'CK', coverage: [MISSION], ck: [{ id: -226000, references: [1], coverage: [MISSION] }] },
    { name: 'ROS_SAPY.BC', kind: 'CK', coverage: [MISSION], ck: [{ id: -226015, references: [-226014], coverage: [MISSION] }] },
    { name: 'LATE_ATT.BC', kind: 'CK', coverage: [{ start: 5000 * DAY, end: 6000 * DAY }], ck: [{ id: -226000, references: [1], coverage: [{ start: 5000 * DAY, end: 6000 * DAY }] }] },
    ...extra,
  ];
}

const env: DependencyEnvironment = {
  bodyId: (name) => ({ ROSETTA: -226, PHILAE: -226800, EARTH: 399, SUN: 10 } as Record<string, number>)[name.toUpperCase()] ?? null,
  frameId: (name) => ({ J2000: 1, ECLIPJ2000: 17, IAU_EARTH: 10013 } as Record<string, number>)[name.toUpperCase()] ?? null,
  frameKnown: (id) => id === 1 || id === 17 || id === 10013,
};

const names = (k: DependencyKernel[], indices: readonly number[]) => indices.map((i) => k[i]!.name);

describe('textKernelFrames', () => {
  it('reads frame and clock assignments from data sections only', () => {
    const f = frames(FK);
    expect(f.find((a) => a.name === 'FRAME_EXAMPLE')).toBeUndefined();
    expect(f).toContainEqual({ name: 'FRAME_ROS_SPACECRAFT', values: [-226000], append: false });
    expect(f).toContainEqual({ name: 'FRAME_ROS_SA+Y', values: [-226015], append: false });
    expect(f).toContainEqual({ name: 'TKFRAME_-226014_RELATIVE', values: ['ROS_SPACECRAFT'], append: false });
    expect(f).toContainEqual({ name: 'TKFRAME_-226014_ANGLES', values: [0, 0, 0], append: false });
  });

  it('keeps clock variables, @ dates as strings, and += appends', () => {
    expect(textKernelFrames(bytes(`KPL/SCLK\n\\begindata\nSCLK_KERNEL_ID = ( @2016-09-29/12:00:00 )\nSCLK01_COEFFICIENTS_226 = ( 0.0D0 1.5D+1\n  2 )\nSCLK01_COEFFICIENTS_226 += ( 3 )\nBODY399_RADII = ( 1 2 3 )\n\\begintext\n`))).toEqual([
      { name: 'SCLK_KERNEL_ID', values: ['@2016-09-29/12:00:00'], append: false },
      { name: 'SCLK01_COEFFICIENTS_226', values: [0, 15, 2], append: false },
      { name: 'SCLK01_COEFFICIENTS_226', values: [3], append: true },
    ]);
  });

  it('reads a text kernel without a KPL header, as CSPICE does', () => {
    expect(textKernelFrames(bytes('\\begindata\nFRAME_X = -5\n'))).toEqual([{ name: 'FRAME_X', values: [-5], append: false }]);
  });

  it('is null for binary kernels and for text with no data', () => {
    expect(textKernelFrames(bytes('DAF/SPK     \\begindata'))).toBeNull();
    expect(textKernelFrames(bytes('DAS/DSK     '))).toBeNull();
    expect(textKernelFrames(bytes('KPL/FK\nnothing here\n'))).toBeNull();
  });

  it('ignores a directive mentioned inside documentation text, and quoted words there', () => {
    const fk = `KPL/FK\n\\begintext\n   Use "\\begindata" to start the definitions, and "\\begintext" to end them.\n   Say 'FRAME_FAKE = 1' if you must.\n\\begindata\nFRAME_REAL = -7\n\\begintext\n   trailing "notes" here\n`;
    expect(textKernelFrames(bytes(fk))).toEqual([{ name: 'FRAME_REAL', values: [-7], append: false }]);
  });

  it('always makes progress over malformed data, double quotes included', () => {
    const fk = `KPL/FK\n\\begindata\n"\nFRAME_A = "oops"\n" " ""\nFRAME_B = ( 1 "x" 'y' \nFRAME_C = -3\n= = += ( ) )\n'unterminated\n`;
    const started = performance.now();
    const out = textKernelFrames(bytes(fk));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(Array.isArray(out)).toBe(true);
    expect((out as TextKernelFrames).some((a) => a.name === 'FRAME_A')).toBe(true);
  });

  it('stays linear on a large definition file', () => {
    const big = `KPL/FK\n\\begindata\n${Array.from({ length: 20_000 }, (_, i) => `FRAME_${-1000 - i}_CLASS = 4\nTKFRAME_${-1000 - i}_RELATIVE = 'J2000'`).join('\n')}\n`;
    const started = performance.now();
    const out = textKernelFrames(bytes(big)) as TextKernelFrames;
    expect(out.length).toBe(40_000);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('frameClosure', () => {
  it('a segment in a CK frame brings its definition, its clock and the CKs covering the window', () => {
    const k = scene();
    const c = frameClosure(k, { bodies: [-226000, 399] }, MISSION, env);
    expect(names(k, c.kernels)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC']);
    expect(c.frames.map((f) => f.name)).toEqual(['ROS_SPACECRAFT']);
    expect(c.unavailable).toEqual([]);
    expect(c.incomplete).toEqual([]);
  });

  it('leaves out other structures, other clocks, and attitude outside the window', () => {
    const k = scene();
    const got = names(k, frameClosure(k, { bodies: [-226000, 399] }, MISSION, env).kernels);
    expect(got).not.toContain('ROS_SAPY.BC');
    expect(got).not.toContain('LANDER.TSC');
    expect(got).not.toContain('LATE_ATT.BC');
  });

  it('adds nothing for searches whose chains stay inertial', () => {
    const k = scene();
    expect(frameClosure(k, { bodies: [-226, 399] }, MISSION, env).kernels).toEqual([]);
    expect(frameClosure(k, { bodies: [-226800, 399] }, MISSION, env).kernels).toEqual([]);
  });

  it('follows CK base frames and TK relative frames back to an inertial frame', () => {
    const k = scene();
    const c = frameClosure(k, { bodies: [], frames: ['ROS_SA+Y'] }, MISSION, env);
    expect(c.frames.map((f) => f.id)).toEqual([-226015, -226014, -226000]);
    expect(names(k, c.kernels)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC', 'ROS_SAPY.BC']);
  });

  it("walks the bodies a dynamic frame names, and their chains' frames", () => {
    // Philae relative to Rosetta's bus origin: the dynamic frame's target chain
    // passes through ROS_SPACECRAFT.
    const k = scene([{ name: 'PHILAE.BSP', kind: 'SPK', coverage: [MISSION], spk: [all(-226000, -226800, -226000)] }]);
    const c = frameClosure(k, { bodies: [], frames: ['ROS_SUN_POINT'] }, MISSION, env);
    expect(c.frames.map((f) => f.name)).toEqual(['ROS_SUN_POINT', 'ROS_SPACECRAFT']);
    expect(names(k, c.kernels)).toContain('ROS_ATT.BC');
  });

  it('only follows segments SPICE would select', () => {
    // A later, higher-priority inertial segment masks the CK-frame one.
    const k = scene([{ name: 'OVERRIDE.BSP', kind: 'SPK', coverage: [MISSION], spk: [all(1, -226000, -226)] }]);
    expect(frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels).toEqual([]);
    // Masked only for part of the window: needed for the rest.
    const half = { start: 0, end: 2000 * DAY };
    const k2 = scene([{ name: 'OVERRIDE.BSP', kind: 'SPK', coverage: [half], spk: [all(1, -226000, -226, half)] }]);
    const c = frameClosure(k2, { bodies: [-226000] }, MISSION, env, 0);
    expect(c.frames[0]!.spans).toEqual([{ start: 2000 * DAY, end: 4000 * DAY }]);
  });

  it('adds binary PCKs for built-in body-fixed frames', () => {
    const k = scene([{ name: 'earth.bpc', kind: 'BPCK', coverage: [MISSION] }]);
    expect(names(k, frameClosure(k, { bodies: [399], frames: ['IAU_EARTH'] }, MISSION, env).kernels)).toEqual(['earth.bpc']);
  });

  it('uses the latest definition when a later kernel replaces one', () => {
    const k = scene([{ name: 'OVERRIDE.TF', kind: 'TEXT', coverage: null, frames: frames(`KPL/FK\n\\begindata\nFRAME_-226000_CLASS = 4\nTKFRAME_-226000_RELATIVE = 'J2000'\n\\begintext\n`) }]);
    // Now a TK frame: both FKs supply part of it; no clock, no CK.
    expect(names(k, frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels)).toEqual(['ROS_V38.TF', 'OVERRIDE.TF']);
  });

  it('follows a CK_<id>_SCLK assignment a later kernel makes', () => {
    const k = scene([{ name: 'CLOCK.TF', kind: 'TEXT', coverage: null, frames: frames(`KPL/FK\n\\begindata\nCK_-226000_SCLK = -226800\n\\begintext\n`) }]);
    expect(names(k, frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels))
      .toEqual(['ROS_V38.TF', 'LANDER.TSC', 'ROS_ATT.BC', 'CLOCK.TF']);
  });

  it('keeps every CK carrying the structure over the window, in furnish order', () => {
    const k = scene([{ name: 'ROS_ATT_2.BC', kind: 'CK', coverage: [MISSION], ck: [{ id: -226000, references: [1], coverage: [MISSION] }] }]);
    expect(names(k, frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC', 'ROS_ATT_2.BC']);
  });

  it('measures CK coverage through the environment when it can', () => {
    const k = scene();
    const ck = k.findIndex((x) => x.name === 'ROS_ATT.BC');
    const recorded = (i: number) => { const f = k[i]!.ck; return Array.isArray(f) ? f[0]!.coverage : null; };
    const c = frameClosure(k, { bodies: [-226000] }, MISSION, { ...env, ckCoverage: (i) => (i === ck ? [] : recorded(i)) });
    expect(names(k, c.kernels)).not.toContain('ROS_ATT.BC');
    expect(c.unavailable[0]).toMatchObject({ reason: 'no-orientation', name: 'ROS_SPACECRAFT' });
  });

  it('reports an attitude gap where a selected segment needs the frame', () => {
    const k = scene();
    k[6] = { ...k[6]!, ck: [{ id: -226000, references: [1], coverage: [{ start: 0, end: 1000 * DAY }, { start: 3000 * DAY, end: 4000 * DAY }] }] };
    const c = frameClosure(k, { bodies: [-226000, 399] }, MISSION, env);
    expect(c.unavailable).toEqual([{ frame: -226000, name: 'ROS_SPACECRAFT', reason: 'no-orientation', gaps: [{ start: 1000 * DAY, end: 3000 * DAY }] }]);
    expect(describeUnavailable(c.unavailable[0]!, (et) => `${et / DAY}d`)).toBe(
      'This search needs the orientation of ROS_SPACECRAFT, which the loaded attitude data does not cover from 1000d to 3000d. Choose a window inside the attitude coverage.');
  });

  it('reports a frame no kernel defines, and not one CSPICE builds in', () => {
    const k = scene([{ name: 'ODD.BSP', kind: 'SPK', coverage: [MISSION], spk: [all(-999000, -999, 399), all(10013, -998, 399)] }]);
    const c = frameClosure(k, { bodies: [-999, -998] }, MISSION, env);
    expect(c.unavailable.map((u) => [u.frame, u.reason])).toEqual([[-999000, 'undefined-frame']]);
  });

  describe('unknown facts are never read as "nothing needed"', () => {
    it('an SPK with no recorded segment frames includes every CK covering the window', () => {
      const k = scene([{ name: 'OLD.BSP', kind: 'SPK', coverage: [MISSION], spk: 'unknown' }]);
      const c = frameClosure(k, { bodies: [399] }, MISSION, env);
      expect(names(k, c.kernels)).toEqual(expect.arrayContaining(['ROS_ATT.BC', 'ROS_SAPY.BC']));
      expect(names(k, c.kernels)).not.toContain('LATE_ATT.BC');
      expect(c.incomplete.length).toBeGreaterThan(0);
    });

    it('a CK with unrecorded base frames includes every CK covering the window and reports no gap', () => {
      const k = scene();
      k[6] = { ...k[6]!, ck: [{ id: -226000, references: 'unknown', coverage: [{ start: 0, end: DAY }] }] };
      const c = frameClosure(k, { bodies: [-226000] }, MISSION, env);
      expect(names(k, c.kernels)).toEqual(expect.arrayContaining(['ROS_ATT.BC', 'ROS_SAPY.BC']));
      expect(c.unavailable).toEqual([]);
      expect(c.incomplete.length).toBeGreaterThan(0);
    });

    it('a CK with unknown structures is offered to every CK frame', () => {
      const k = scene([{ name: 'MYSTERY.BC', kind: 'CK', coverage: null, ck: 'unknown' }]);
      expect(names(k, frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels)).toContain('MYSTERY.BC');
    });

    it('an unreadable text kernel is included wherever a definition is looked up', () => {
      const k = scene([{ name: 'BROKEN.TF', kind: 'TEXT', coverage: null, frames: 'unknown' }]);
      expect(names(k, frameClosure(k, { bodies: [-226000] }, MISSION, env).kernels)).toContain('BROKEN.TF');
      expect(frameClosure(k, { bodies: [399] }, MISSION, env).kernels).toEqual([]);
    });
  });
});
