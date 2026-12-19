import { describe, it, expect } from 'vitest';
import {
  chainFrames,
  describeFrameFailure,
  frameClosure,
  searchFrameKernels,
  textKernelFrames,
  type ChainSegment,
  type FrameFacts,
} from './frame-dependencies';

const bytes = (text: string) => new TextEncoder().encode(text);

/** Shaped like ROS_V38.TF: a CK bus frame, a TK frame on it, and a CK articulation. */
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
\\begintext
`;

const SCLK = `KPL/SCLK
\\begindata
SCLK_KERNEL_ID          = ( @2016-09-29/12:00:00 )
SCLK_DATA_TYPE_226      = ( 1 )
SCLK01_MODULI_226       = ( 4294967296 65536 )
SCLK_DATA_TYPE_226800   = ( 1 )
\\begintext
`;

const LANDER_SCLK = `KPL/SCLK
\\begindata
SCLK_DATA_TYPE_226900   = ( 1 )
SCLK01_MODULI_226900    = ( 4294967296 65536 )
\\begintext
`;

const DAY = 86_400;
const MISSION = { start: 0, end: 4000 * DAY };

/** In furnish order, as the loader holds them. */
const kernels: FrameFacts[] = [
  { name: 'naif0012.tls', frames: textKernelFrames(bytes('KPL/LSK\n\\begindata\nDELTET/K = 1.657D-3\n\\begintext\n')) },
  { name: 'ROS_V38.TF', frames: textKernelFrames(bytes(FK)) },
  { name: 'ROS_160929_STEP.TSC', frames: textKernelFrames(bytes(SCLK)) },
  { name: 'LANDER_170904_STEP.TSC', frames: textKernelFrames(bytes(LANDER_SCLK)) },
  { name: 'ORHR.BSP' },
  { name: 'ROS_STRUCT_V8.BSP' },
  { name: 'ROS_ATT.BC', attitude: [{ id: -226000, references: [1], coverage: [MISSION] }] },
  { name: 'ROS_SAPY.BC', attitude: [{ id: -226015, references: [-226014], coverage: [MISSION] }] },
  { name: 'LATE_ATT.BC', attitude: [{ id: -226000, references: [1], coverage: [{ start: 5000 * DAY, end: 6000 * DAY }] }] },
];
const names = (indices: readonly number[]) => indices.map((i) => kernels[i]!.name);

describe('textKernelFrames', () => {
  it('reads frame and clock assignments from data sections only', () => {
    const frames = textKernelFrames(bytes(FK))!;
    expect(frames.find((a) => a.name === 'FRAME_EXAMPLE')).toBeUndefined();
    expect(frames).toContainEqual({ name: 'FRAME_ROS_SPACECRAFT', values: [-226000], append: false });
    expect(frames).toContainEqual({ name: 'FRAME_ROS_SA+Y', values: [-226015], append: false });
    expect(frames).toContainEqual({ name: 'TKFRAME_-226014_RELATIVE', values: ['ROS_SPACECRAFT'], append: false });
    expect(frames).toContainEqual({ name: 'TKFRAME_-226014_ANGLES', values: [0, 0, 0], append: false });
  });

  it('keeps clock variables, @ dates as strings, and += appends', () => {
    const frames = textKernelFrames(bytes(`KPL/SCLK\n\\begindata\nSCLK_KERNEL_ID = ( @2016-09-29/12:00:00 )\nSCLK01_COEFFICIENTS_226 = ( 0.0D0 1.5D+1\n  2 )\nSCLK01_COEFFICIENTS_226 += ( 3 )\nBODY399_RADII = ( 1 2 3 )\n\\begintext\n`))!;
    expect(frames).toEqual([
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
});

describe('chainFrames', () => {
  const seg = (body: number, center: number, frame: number, start = MISSION.start, end = MISSION.end): ChainSegment =>
    ({ file: 'x.bsp', body, center, frame, start, end });

  it('collects the non-inertial frames on the chains of the bodies a search reads', () => {
    const segments = [
      seg(-226000, -226, -226000), // bus origin relative to CoM, in ROS_SPACECRAFT
      seg(-226, 10, 17),
      seg(399, 3, 1),
      seg(3, 0, 1),
      seg(10, 0, 1),
      seg(-226800, -226000, -226500), // Philae: not on this search's chain
    ];
    expect(chainFrames(segments, [-226000, 399], MISSION)).toEqual([-226000]);
  });

  it('finds nothing for a planetary search', () => {
    expect(chainFrames([seg(-226000, -226, -226000), seg(399, 3, 1), seg(3, 0, 1), seg(499, 4, 1), seg(4, 0, 1)], [399, 499], MISSION)).toEqual([]);
  });

  it('ignores segments that cannot reach the window', () => {
    const late = seg(-226000, -226, -226000, 5000 * DAY, 6000 * DAY);
    expect(chainFrames([late], [-226000], { start: 0, end: DAY })).toEqual([]);
  });
});

describe('frameClosure', () => {
  it('a CK frame brings its definition, its clock and the CKs that cover the window', () => {
    const { kernels: needed } = frameClosure(kernels, [-226000], MISSION);
    expect(names(needed)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC']);
  });

  it('leaves out other structures, other clocks, and attitude outside the window', () => {
    const { kernels: needed } = frameClosure(kernels, [-226000], MISSION);
    expect(names(needed)).not.toContain('ROS_SAPY.BC');
    expect(names(needed)).not.toContain('LANDER_170904_STEP.TSC');
    expect(names(needed)).not.toContain('LATE_ATT.BC');
  });

  it('follows CK base frames and TK relative frames back to an inertial frame', () => {
    const { kernels: needed, frames } = frameClosure(kernels, ['ROS_SA+Y'], MISSION);
    expect(frames).toEqual([-226015, -226014, -226000]);
    expect(names(needed)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC', 'ROS_SAPY.BC']);
  });

  it('adds nothing for built-in frames', () => {
    expect(frameClosure(kernels, [1, 17, 'IAU_EARTH', 'J2000'], MISSION).kernels).toEqual([]);
  });

  it('offers a CK it could not read to every CK frame', () => {
    const withUnknown: FrameFacts[] = [...kernels, { name: 'MYSTERY.BC', attitude: 'unreadable' }];
    expect(frameClosure(withUnknown, [-226000], MISSION).kernels).toContain(withUnknown.length - 1);
  });

  it('uses the latest definition when a later kernel replaces one', () => {
    const override: FrameFacts = {
      name: 'ROS_OVERRIDE.TF',
      frames: textKernelFrames(bytes(`KPL/FK\n\\begindata\nFRAME_-226000_CLASS = 4\nTKFRAME_-226000_RELATIVE = 'J2000'\n\\begintext\n`)),
    };
    // Now a TK frame: still needs both FKs (each supplies part of it), no clock, no CK.
    const all = [...kernels, override];
    expect(frameClosure(all, [-226000], MISSION).kernels.map((i) => all[i]!.name)).toEqual(['ROS_V38.TF', 'ROS_OVERRIDE.TF']);
  });
});

describe('searchFrameKernels', () => {
  const segments: ChainSegment[] = [
    { file: 'ROS_STRUCT_V8.BSP', body: -226000, center: -226, frame: -226000, ...MISSION },
    { file: 'ORHR.BSP', body: -226, center: 10, frame: 17, ...MISSION },
    { file: 'ORHR.BSP', body: 399, center: 10, frame: 1, ...MISSION },
  ];

  it('adds the attitude chain for a search from the Rosetta bus origin', () => {
    const { kernels: needed } = searchFrameKernels(kernels, { bodies: [-226000, 399], window: MISSION, segments });
    expect(names(needed)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC']);
  });

  it('adds nothing for a search whose chains stay inertial', () => {
    expect(searchFrameKernels(kernels, { bodies: [-226, 399], window: MISSION, segments }).kernels).toEqual([]);
  });

  it('includes frames the search reads directly', () => {
    const { kernels: needed } = searchFrameKernels(kernels, { bodies: [399], frames: ['ROS_SPACECRAFT'], window: MISSION, segments });
    expect(names(needed)).toEqual(['ROS_V38.TF', 'ROS_160929_STEP.TSC', 'ROS_ATT.BC']);
  });
});

describe('describeFrameFailure', () => {
  it('turns an unknown frame id into a missing frame kernel', () => {
    const text = describeFrameFailure('The number -226000 is not a recognized id-code for a reference frame.');
    expect(text).toMatch(/reference frame -226000/);
    expect(text).toMatch(/frame kernel/);
  });

  it('turns a missing transformation into an orientation gap, by name and epoch', () => {
    const text = describeFrameFailure(
      'At epoch 1.4642646418279E+08 TDB (2004 AUG 22 06:01:04.182 TDB), there is insufficient information available to transform from reference frame -82000 (BESSEL_CASSINI_CK) to reference frame 1 (J2000). BESSEL_CASSINI_CK is a CK frame; ...',
    );
    expect(text).toMatch(/BESSEL_CASSINI_CK/);
    expect(text).toMatch(/2004 AUG 22 06:01:04\.182 TDB/);
    expect(text).toMatch(/trajectory covers that time/);
  });

  it('leaves every other message alone', () => {
    expect(describeFrameFailure('Insufficient ephemeris data has been loaded to compute the position of -82 relative to 399.')).toBeNull();
  });
});
