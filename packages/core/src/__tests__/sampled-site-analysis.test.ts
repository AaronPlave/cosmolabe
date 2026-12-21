/**
 * Surface-site analysis from sampled states and orientations (#471): the
 * streamed-catalog host gives the same geometry, events and gaps as the scene
 * host, with SPICE-driven frames read from the source (gaps unavailable, never
 * filled) and catalog models evaluated locally.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, Universe, builtinEventKinds, sampledSiteAnalysis, surfacePointTargetGeometry,
  surfaceSiteFromCoordinates, universeSiteAnalysis, type GeometryEvent, type Quaternion, type SiteAnalysisHost, type SiteSampleSource,
} from '../index.js';

const P = 20_000;
function scene() {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]),
    rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: (et: number): Quaternion => { const h = -Math.PI * et / P; return [Math.cos(h), 0, 0, Math.sin(h)]; } } }));
  u.addBody(new Body({ name: 'Craft', trajectory: { stateAt: (et: number) => ({
    position: [400 * Math.cos(et / 1500), 300 * Math.sin(et / 1500), 120 * Math.sin(et / 900)], velocity: [0, 0, 0] }) } }));
  return u;
}
const GAP = { start: 30_000, end: 31_000 };
const inGap = (et: number) => et > GAP.start && et < GAP.end;

/** A source answering from the scene itself, with a state gap: what a worker over the manifest returns. */
function sceneSource(u: Universe, calls: number[] = []): SiteSampleSource {
  return {
    label: 'the test manifest',
    positions: async (target, observer, ets) => {
      calls.push(ets.length);
      const out = new Float64Array(ets.length * 3).fill(NaN);
      ets.forEach((et, i) => {
        if (inGap(et)) return;
        const w = u.absolutePositionOf(target, et), c = u.absolutePositionOf(observer, et);
        const m = u.frames.rotation('ECLIPJ2000', 'J2000', et)!;
        const d = [w[0] - c[0], w[1] - c[1], w[2] - c[2]];
        for (let k = 0; k < 3; k++) out[3 * i + k] = m[3 * k] * d[0] + m[3 * k + 1] * d[1] + m[3 * k + 2] * d[2];
      });
      return out;
    },
    rotations: async () => { throw new Error('catalog-model frames are evaluated locally'); },
  };
}
/** The scene host with the same gap, as the reference. */
function referenceHost(u: Universe): SiteAnalysisHost {
  const base = universeSiteAnalysis(u);
  return { geometry: (site, target, et) => inGap(et)
    ? { available: false, et, bodyName: 'Rock', targetName: target, reason: 'gap', message: 'gap' }
    : base.geometry(site, target, et) };
}

async function run(host: SiteAnalysisHost, kind: string, params: Record<string, unknown>) {
  const search = new EventSearch({ registry: builtinEventKinds(), provider: {} as never, siteAnalysis: host });
  const r = await search.run({ id: 'q', kind, bodies: { target: 'Craft' }, window: { start: 0, end: 60_000 }, step: 120, params });
  if (!r.ok) throw new Error(r.fault.message);
  return r;
}
const times = (events: GeometryEvent[]) => events.map(e => 'et' in e ? [e.et] : [e.start, e.end]).flat();

describe('sampledSiteAnalysis', () => {
  const u = scene();
  const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 20, 30, 0, 'Pad')!;

  it('composes the same geometry as the scene readout', async () => {
    const host = sampledSiteAnalysis(u, sceneSource(u));
    for (const et of [0, 1234.5, 45_000]) {
      const a = surfacePointTargetGeometry(u, site, 'Craft', et), b = await host.geometry(site, 'Craft', et);
      expect(b.available && a.available).toBe(true);
      if (a.available && b.available) {
        expect(b.elevationDeg).toBeCloseTo(a.elevationDeg, 9);
        expect(b.rangeKm).toBeCloseTo(a.rangeKm, 9);
        expect(b.azimuthDeg!).toBeCloseTo(a.azimuthDeg!, 9);
        expect(b.orientation).toEqual(a.orientation);
      }
    }
    expect(await host.geometry(site, 'Craft', 30_500)).toMatchObject({ available: false, reason: 'gap', message: expect.stringContaining('the test manifest') });
  });

  it('finds the same horizon windows, closest approaches and gaps as the scene host, in batches', async () => {
    for (const [kind, params] of [
      ['site-horizon', { site }],
      ['site-closest-approach', { site }],
      ['site-range', { site, relation: '<', distanceKm: 350 }],
    ] as const) {
      const calls: number[] = [];
      const sampled = await run({ ...sampledSiteAnalysis(u, sceneSource(u, calls)) }, kind, params);
      const reference = await run(referenceHost(u), kind, params);
      expect(sampled.events.length).toBeGreaterThan(0);
      expect(times(sampled.events)).toEqual(times(reference.events).map(t => expect.closeTo(t, 6)));
      expect(sampled.faults?.map(f => f.window)).toEqual(reference.faults?.map(f => f.window));
      // The survey went in batches, not one epoch per round trip.
      expect(Math.max(...calls)).toBeGreaterThan(100);
    }
  });

  it('reads a SPICE frame from the source; an epoch it cannot orient is unavailable, not filled', async () => {
    const v = scene();
    // A body-fixed frame SPICE would supply: here the source answers for it.
    v.frames.register({ name: 'ROCK_SPICE', spiceName: 'ROCK_SPICE', kind: 'body-fixed', toICRF: () => undefined });
    const pinned = { ...site, point: { ...site.point, frame: 'ROCK_SPICE' } };
    const source = sceneSource(v);
    source.rotations = async (frame, ets) => {
      expect(frame).toBe('ROCK_SPICE');
      const out = new Float64Array(ets.length * 9).fill(NaN);
      ets.forEach((et, i) => { if (et < 50_000) [1, 0, 0, 0, 1, 0, 0, 0, 1].forEach((x, k) => out[9 * i + k] = x); });
      return out;
    };
    const host = sampledSiteAnalysis(v, source);
    expect(await host.geometry(pinned, 'Craft', 100)).toMatchObject({ available: true, orientation: { frame: 'ROCK_SPICE', kind: 'spice' } });
    expect(await host.geometry(pinned, 'Craft', 55_000)).toMatchObject({ available: false, reason: 'no-orientation', message: expect.stringContaining('no orientation') });
  });

  it('falls back to an analytic model the same way whatever the scene\'s playback SPICE holds', async () => {
    const results = [];
    // Playback SPICE that can (and one that cannot) orient ITRF right now.
    const playback = [{ pxform: () => [1, 0, 0, 0, 1, 0, 0, 0, 1] }, { pxform: () => { throw new Error('no PCK resident'); } }];
    for (const spice of [...playback, undefined]) {
      const v = new Universe(spice as never);
      v.addBody(new Body({ name: 'Earth', naifId: 399, radii: [6378.137, 6378.137, 6356.752], trajectory: new FixedPointTrajectory([0, 0, 0]) }));
      v.addBody(new Body({ name: 'Craft', trajectory: new FixedPointTrajectory([7000, 0, 0]) }));
      const site = surfaceSiteFromCoordinates(v.getBody('Earth')!, 10, 20, 0, 'Pad')!;
      const itrf = { ...site, point: { ...site.point, frame: 'ITRF' } };
      const source: SiteSampleSource = {
        label: 'the test manifest',
        positions: async (_t, _o, ets) => Float64Array.from(ets.flatMap(() => [7000, 0, 0])),
        // The manifest has no Earth orientation kernel for ITRF.
        rotations: async (_f, ets) => new Float64Array(ets.length * 9).fill(NaN),
      };
      const g = await sampledSiteAnalysis(v, source).geometry(itrf, 'Craft', 1e8);
      expect(g).toMatchObject({ available: true, orientation: { kind: 'analytic-model' } });
      if (g.available) results.push([g.elevationDeg, g.azimuthDeg]);
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });
});
