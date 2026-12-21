/**
 * Streamed site-frame validation with a CK-defined body frame (#471 review):
 * the CKs of both the site's frame and the body's frame are furnished for the
 * check, an unrelated frame is refused, a frame whose body frame never
 * resolves is refused as unknown rather than passed, and a TK chain to the
 * body frame is accepted from the frame kernels alone.
 */
import { describe, expect, it } from 'vitest';
import { Body, FixedPointTrajectory, SpiceRotation, Universe, surfaceSiteFromCoordinates, type SurfacePointEndpoint } from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { siteAnalysisAttitude, siteFrameStructurallyFixed, streamedSiteFrameProblem } from './streamed-site-analysis';

const DAY = 86_400;
const FK = `
\\begindata
   FRAME_ROCK_CK          = -500000
   FRAME_-500000_CLASS    = 3
   FRAME_-500000_CLASS_ID = -500000
   FRAME_ROCK_TOPO          = -500100
   FRAME_-500100_CLASS      = 4
   TKFRAME_-500100_RELATIVE = 'ROCK_CK'
\\begintext
`;
const fetchText = async () => FK;

function plan() {
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
    { order: 1, name: 'rock.tf', url: 'rock.tf', kind: 'FK', residency: 'baseline', bytes: 1 },
    { order: 2, name: 'rock.bsp', url: 'rock.bsp', kind: 'SPK', residency: 'temporal', bytes: 10, coverage: [[0, 10 * DAY]] },
    { order: 3, name: 'rock.bc', url: 'rock.bc', kind: 'CK', residency: 'temporal', bytes: 10, coverage: [[0, 10 * DAY]], structures: [-500000] },
  ];
  return new StreamedAnalysisPlan(parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels }), 'http://x/m.json');
}

const spin = (period: number) => (et: number) => { const a = 2 * Math.PI * et / period, c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1]; };
const rotationOf: Record<string, (et: number) => number[]> = { ROCK_CK: spin(DAY), OTHER_PCK: spin(3 * DAY), ROCK_TOPO: spin(DAY) };

/** A worker whose CK frames resolve only when the scope furnishes their CK, and only where `ckHole` is false. */
function worker(ckHole: (et: number) => boolean = () => false) {
  return (scope: StreamedScope) => ({
    states: async (_t: string, _o: string, ets: readonly number[]) => new Float64Array(ets.length * 6).fill(1),
    rotations: async (_from: string, frame: string, ets: readonly number[]) => Float64Array.from(ets.flatMap((et) => {
      const needsCk = frame === 'ROCK_CK' || frame === 'ROCK_TOPO';
      const furnished = !needsCk || (typeof scope.attitude === 'object' && scope.attitude.structures.includes(-500000));
      return furnished && !(needsCk && ckHole(et)) ? rotationOf[frame](et) : Array(9).fill(NaN);
    })),
    finish() {}, cancel() {},
  } as unknown as GeometrySearch);
}

function scene() {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new SpiceRotation({} as never, 'ROCK_CK', 'J2000') }));
  for (const name of ['OTHER_PCK', 'ROCK_TOPO']) u.frames.register({ name, spiceName: name, kind: 'body-fixed', toICRF: () => undefined } as never);
  return u;
}
const siteIn = (u: Universe, frame?: string): SurfacePointEndpoint => {
  const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0, 'site')!;
  return { ...s, point: { ...s.point, frame } };
};
const window = { start: DAY, end: 3 * DAY };
const check = (u: Universe, site: SurfacePointEndpoint, hole?: (et: number) => boolean) =>
  streamedSiteFrameProblem(u, site, plan(), worker(hole), window, (n) => n.toUpperCase(), fetchText);

describe('streamed site frames on a body with a CK-defined frame', () => {
  it('furnishes the body frame’s CK with the site frame’s', async () => {
    const u = scene();
    expect(await siteAnalysisAttitude(plan(), u, siteIn(u, 'OTHER_PCK'), fetchText)).toEqual({ structures: [-500000] });
  });

  it('refuses an unrelated frame, which the body frame’s CK makes measurable', async () => {
    const u = scene();
    expect(await check(u, siteIn(u, 'OTHER_PCK'))).toMatch(/does not turn with Rock's ROCK_CK/);
  });

  it('refuses as unknown a frame it can orient when the body frame never resolves in the window', async () => {
    const u = scene();
    expect(await check(u, siteIn(u, 'OTHER_PCK'), () => true)).toMatch(/ROCK_CK cannot be oriented anywhere in this window/);
  });

  it('accepts a TK chain to the body frame from the frame kernels alone, and the body frame itself', async () => {
    const u = scene();
    expect(await siteFrameStructurallyFixed(plan(), u, siteIn(u, 'ROCK_TOPO'), fetchText)).toBe(true);
    expect(await check(u, siteIn(u, 'ROCK_TOPO'), () => true)).toBeUndefined();
    expect(await check(u, siteIn(u))).toBeUndefined();
  });
});
