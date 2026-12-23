/**
 * A site's frame must belong to its body (#471 review): searches and the
 * shared check refuse a frame that does not turn with the body, accept a
 * fixed-offset frame of the same body, and never refuse a site because its
 * orientation is missing for part of the window (a coverage gap).
 */
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, Universe, builtinEventKinds, checkSiteFrameTurnsWithBody, sampledSiteAnalysis,
  siteFrameProblem, surfaceSiteFromCoordinates, universeSiteAnalysis,
  type GeometryFinderProvider, type Quaternion, type SiteSampleSource, type SurfacePointEndpoint,
} from '../index.js';

const P = 86_400;
const noGf = {} as GeometryFinderProvider;

function scene(): Universe {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', radii: [1000, 1000, 1000], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: (et: number): Quaternion => {
    const h = -Math.PI * et / P; return [Math.cos(h), 0, 0, Math.sin(h)];
  } } }));
  u.addBody(new Body({ name: 'Sun', naifId: 10, radii: [695_700, 695_700, 695_700], trajectory: new FixedPointTrajectory([1.5e8, 0, 0]) }));
  u.frames.defineFixedFrame({ name: 'ROCK_PA', base: 'IAU_ROCK', matrix: [0, -1, 0, 1, 0, 0, 0, 0, 1], kind: 'body-fixed' });
  u.frames.defineFixedFrame({ name: 'ROCK_INERTIAL', base: 'ECLIPJ2000', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
  return u;
}

function siteIn(u: Universe, frame?: string): SurfacePointEndpoint {
  const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 10, 20, 0, 'Test site')!;
  return { ...s, point: { ...s.point, frame } };
}

const window = { start: 0, end: 2 * P };

describe('site frame validation', () => {
  it('accepts the body’s own frame and a fixed-offset frame of the same body', () => {
    const u = scene();
    expect(siteFrameProblem(u, siteIn(u), window)).toBeUndefined();
    expect(siteFrameProblem(u, siteIn(u, 'IAU_ROCK'), window)).toBeUndefined();
    expect(siteFrameProblem(u, siteIn(u, 'ROCK_PA'), window)).toBeUndefined();
  });

  it('refuses a frame that does not turn with the body, with the reason', () => {
    const u = scene();
    expect(siteFrameProblem(u, siteIn(u, 'ROCK_INERTIAL'), window)).toMatch(/ROCK_INERTIAL does not turn with Rock's IAU_ROCK/);
  });

  it('refuses such a site in a search before running it, and runs a valid one', async () => {
    const u = scene();
    const run = (site: SurfacePointEndpoint) => new EventSearch({ registry: builtinEventKinds(), provider: noGf, siteAnalysis: universeSiteAnalysis(u) })
      .run({ id: 'q', kind: 'site-horizon', bodies: { target: 'Sun' }, window, step: 600, params: { site } });
    const bad = await run(siteIn(u, 'ROCK_INERTIAL'));
    expect(bad).toMatchObject({ ok: false, fault: { code: 'invalid-params', message: expect.stringMatching(/does not turn with Rock/) } });
    const good = await run(siteIn(u, 'ROCK_PA'));
    expect(good.ok && good.events.length).toBeGreaterThan(0);
  });

  it('keeps a measured frame valid through its gaps, and refuses a frame measured nowhere', async () => {
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    // Oriented only at the window's first epoch pair: measured there, so its other epochs are genuine gaps.
    const gappy = (frame: string, ets: readonly number[]) => ets.map((et, i) => frame === 'IAU_ROCK' || i < 2 ? identity : null);
    expect(await checkSiteFrameTurnsWithBody(gappy, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window)).toEqual({ ok: true, checked: 1 });
    // Never oriented at a checked epoch: its relation to the body is unknown, so it is refused.
    const none = (frame: string, ets: readonly number[]) => ets.map(() => frame === 'IAU_ROCK' ? identity : null);
    expect(await checkSiteFrameTurnsWithBody(none, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window)).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot be established/) });
    // The body's own frame and a frame fixed to it by definition need no measurement.
    expect(await checkSiteFrameTurnsWithBody(none, 'Rock', 'IAU_ROCK', 'IAU_ROCK', window)).toEqual({ ok: true, checked: 0 });
    expect(await checkSiteFrameTurnsWithBody(none, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window, undefined, true)).toEqual({ ok: true, checked: 0 });
  });

  it('meets a CK frame covered only between the old sparse anchors, and refuses it when unrelated', async () => {
    const D = 86_400, long = { start: 0, end: 100 * D };
    const spin = (period: number) => (et: number) => { const a = 2 * Math.PI * et / period, c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1]; };
    // Covered days 10–12 only: none of 0, 25, 50, 75 or 100 days.
    const covered = (et: number) => et >= 10 * D && et <= 12 * D;
    const unrelated = (frame: string, ets: readonly number[]) => ets.map(et => frame === 'IAU_ROCK' ? spin(D)(et) : covered(et) ? spin(3 * D)(et) : null);
    expect(await checkSiteFrameTurnsWithBody(unrelated, 'Rock', 'OTHER_CK', 'IAU_ROCK', long)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not turn with/) });
    // The same coverage on a frame that does turn with the body: measured, so valid, and its gaps stay gaps.
    const fixed = (frame: string, ets: readonly number[]) => ets.map(et => frame === 'IAU_ROCK' || covered(et) ? spin(D)(et) : null);
    expect(await checkSiteFrameTurnsWithBody(fixed, 'Rock', 'ROCK_CK', 'IAU_ROCK', long)).toMatchObject({ ok: true });
  });

  it('refuses a frame whose fixed offset changes from one stretch of the window to another', async () => {
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1], quarter = [0, -1, 0, 1, 0, 0, 0, 0, 1];
    const jumps = (frame: string, ets: readonly number[]) => ets.map(et => frame === 'IAU_ROCK' ? identity : et < window.end / 2 ? identity : quarter);
    expect(await checkSiteFrameTurnsWithBody(jumps, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window)).toMatchObject({ ok: false });
  });

  it('refuses as unknown a site frame it can orient when the body frame never resolves, unless structure fixes them', async () => {
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const noBody = (frame: string, ets: readonly number[]) => ets.map(() => frame === 'IAU_ROCK' ? null : identity);
    expect(await checkSiteFrameTurnsWithBody(noBody, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window)).toMatchObject({ ok: false, reason: expect.stringMatching(/IAU_ROCK cannot be oriented anywhere/) });
    expect(await checkSiteFrameTurnsWithBody(noBody, 'Rock', 'ROCK_TOPO', 'IAU_ROCK', window, 5, true)).toEqual({ ok: true, checked: 0 });
  });

  it('checks a streamed site from the samples, never from playback', async () => {
    const u = scene();
    // A SPICE-only site frame on Rock whose sampled orientation is inertial.
    u.frames.register({ name: 'ROCK_SPICE_TOPO', spiceName: 'ROCK_SPICE_TOPO', kind: 'body-fixed' } as never);
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const source: SiteSampleSource = {
      label: 'test samples',
      positions: async (_t, _o, ets) => new Float64Array(3 * ets.length).fill(1),
      rotations: async (_frame, ets) => Float64Array.from(ets.flatMap(() => identity)),
    };
    const host = sampledSiteAnalysis(u, source);
    expect(await host.checkSiteFrame!(siteIn(u, 'ROCK_SPICE_TOPO'), window)).toMatch(/does not turn with Rock/);
    expect(await host.checkSiteFrame!(siteIn(u, 'ROCK_PA'), window)).toBeUndefined();
  });
});
