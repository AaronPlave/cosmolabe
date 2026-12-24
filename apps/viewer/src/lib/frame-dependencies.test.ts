import { describe, expect, it } from 'vitest';
import { frameAttitudeStructures, parseTextKernel } from './frame-dependencies';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan } from './streamed-analysis';
import { siteFrameAttitude } from './streamed-site-analysis';

const DAY = 86_400;
const MB = 1024 * 1024;

/** A spacecraft bus frame from a CK, an instrument TK frame on it, and a TK frame on a PCK body frame. */
const FK = `
Frames for the test

\\begindata
   FRAME_SC_BUS          = -82000
   FRAME_-82000_NAME     = 'SC_BUS'
   FRAME_-82000_CLASS    = 3
   FRAME_-82000_CLASS_ID = -82000
   FRAME_-82000_CENTER   = -82

   FRAME_SC_CAMERA          = -82360
   FRAME_-82360_NAME        = 'SC_CAMERA'
   FRAME_-82360_CLASS       = 4
   FRAME_-82360_CLASS_ID    = -82360
   TKFRAME_-82360_RELATIVE  = 'SC_BUS'

   FRAME_ROCK_TOPO          = 1400100
   FRAME_1400100_CLASS      = 4
   FRAME_1400100_CLASS_ID   = 1400100
   TKFRAME_1400100_RELATIVE = 'IAU_TITAN'

   FRAME_SWIRL              = 1400200
   FRAME_1400200_CLASS      = 5
\\begintext
   FRAME_IGNORED = 1
\\begindata
   NAIF_BODY_NAME += ( 'A' 'B' )
   NAIF_BODY_NAME += 'C'
`;

describe('frame attitude dependencies', () => {
  const pool = parseTextKernel(FK);

  it('reads data blocks only, with appends and quoted strings', () => {
    expect(pool.get('FRAME_SC_BUS')).toEqual([-82000]);
    expect(pool.get('TKFRAME_-82360_RELATIVE')).toEqual(['SC_BUS']);
    expect(pool.has('FRAME_IGNORED')).toBe(false);
    expect(pool.get('NAIF_BODY_NAME')).toEqual(['A', 'B', 'C']);
  });

  it('follows TK frames down to the CK they rest on, and needs no CK for body-fixed chains', () => {
    expect(frameAttitudeStructures(pool, 'SC_BUS')).toEqual({ structures: [-82000] });
    expect(frameAttitudeStructures(pool, 'sc_camera')).toEqual({ structures: [-82000] });
    expect(frameAttitudeStructures(pool, 'ROCK_TOPO')).toEqual({ structures: [] });
    expect(frameAttitudeStructures(pool, 'IAU_TITAN')).toEqual({ structures: [] });
    expect(frameAttitudeStructures(pool, 'SWIRL')).toMatchObject({ unsupported: expect.stringMatching(/dynamic/) });
  });

  it('scopes streamed working sets to the CKs a site frame needs, and only those', async () => {
    const kernels: ManifestKernel[] = [
      { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
      { order: 1, name: 'mission.tf', url: 'mission.tf', kind: 'FK', residency: 'baseline', bytes: 1 },
      { order: 2, name: 'orbit.bsp', url: 'orbit.bsp', kind: 'SPK', residency: 'temporal', bytes: 10 * MB, coverage: [[0, 100 * DAY]] },
      { order: 3, name: 'bus.bc', url: 'bus.bc', kind: 'CK', residency: 'temporal', bytes: 40 * MB, coverage: [[0, 100 * DAY]], structures: [-82000] },
      { order: 4, name: 'arm.bc', url: 'arm.bc', kind: 'CK', residency: 'temporal', bytes: 40 * MB, coverage: [[0, 100 * DAY]], structures: [-82100] },
    ];
    const plan = new StreamedAnalysisPlan(parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels }), 'http://x/m.json');
    const fetched: string[] = [];
    const fetchText = async (url: string) => { fetched.push(url); return FK; };
    const window = { start: 10 * DAY, end: 20 * DAY };
    const names = (a: Awaited<ReturnType<typeof siteFrameAttitude>>) => {
      if (typeof a === 'object' && 'unsupported' in a) throw new Error(a.unsupported);
      return plan.kernelsFor(window, a).map((k) => k.name);
    };

    expect(names(await siteFrameAttitude(plan, 'SC_CAMERA', fetchText))).toEqual(['naif.tls', 'mission.tf', 'orbit.bsp', 'bus.bc']);
    expect(names(await siteFrameAttitude(plan, 'ROCK_TOPO', fetchText))).toEqual(['naif.tls', 'mission.tf', 'orbit.bsp']);
    expect(names(await siteFrameAttitude(plan, null, fetchText))).toEqual(['naif.tls', 'mission.tf', 'orbit.bsp']);
    expect(await siteFrameAttitude(plan, 'SWIRL', fetchText)).toMatchObject({ unsupported: expect.any(String) });
    // The frame kernels are read once per manifest.
    expect(fetched).toEqual(['http://x/mission.tf']);
    // An empty structure list holds no attitude, and a whole-attitude scope keeps both CKs.
    expect(plan.kernelsFor(window, { structures: [] }).map((k) => k.name)).not.toContain('bus.bc');
    expect(plan.kernelsFor(window, true).map((k) => k.name)).toEqual(['naif.tls', 'mission.tf', 'orbit.bsp', 'bus.bc', 'arm.bc']);
  });
});
