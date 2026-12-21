/**
 * Ground-track distance near and at the antipode (#471 review): on a sphere
 * and an oblate spheroid the inverse geodesic is resolved everywhere, so the
 * farthest pass is found and measured instead of being dropped as a gap.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, FixedRotation, Universe, builtinEventKinds, geodesicDistanceKm, surfaceSiteFromCoordinates, universeSiteAnalysis,
  type GeometryFinderProvider, type InstantEvent, type TerrainDatum,
} from '../index.js';

/** Half a meridian of an oblate spheroid, by direct quadrature of the meridian ellipse (independent of any geodesic solver). */
function halfMeridian(a: number, b: number): number {
  const n = 200_000;
  let s = 0;
  for (let i = 0; i < n; i++) { const t = (i + 0.5) * Math.PI / n; s += Math.hypot(a * Math.sin(t), b * Math.cos(t)); }
  return s * Math.PI / n;
}

const wgs84: TerrainDatum = { referenceShape: { kind: 'ellipsoid', radiiKm: [6378.137, 6378.137, 6378.137 * (1 - 1 / 298.257223563)] } } as TerrainDatum;

describe('ground-track distance at the antipode', () => {
  it('matches the meridian half-length for equatorial antipodes, and stays continuous approaching them', () => {
    const [a, , c] = (wgs84.referenceShape as { radiiKm: number[] }).radiiKm;
    expect(geodesicDistanceKm({ latDeg: 0, lonDeg: 0 }, { latDeg: 0, lonDeg: 180 }, wgs84)).toBeCloseTo(halfMeridian(a, c), 4);
    let last = 0;
    for (const lon of [179, 179.4, 179.5, 179.7, 179.9, 179.99, 180]) {
      const d = geodesicDistanceKm({ latDeg: 0, lonDeg: 0 }, { latDeg: 0.01, lonDeg: lon }, wgs84);
      expect(Number.isFinite(d)).toBe(true);
      expect(d).toBeGreaterThanOrEqual(last - 1e-6);
      expect(d).toBeLessThanOrEqual(halfMeridian(a, c) + 1e-6);
      last = d;
    }
  });

  it('finds and measures the farthest pass over an oblate body, on the far side of the site', async () => {
    const R = 1000, C = 900, orbit = 2000, T = 7200;
    const u = new Universe();
    u.addBody(new Body({ name: 'Rock', radii: [R, R, C], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
    u.addBody(new Body({ name: 'Craft', classification: 'spacecraft', trajectory: {
      stateAt: (et: number) => ({ position: [orbit * Math.cos(2 * Math.PI * et / T), orbit * Math.sin(2 * Math.PI * et / T), 0], velocity: [0, 0, 0] }),
    } }));
    const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    const result = await new EventSearch({ registry: builtinEventKinds(), provider: {} as GeometryFinderProvider, siteAnalysis: universeSiteAnalysis(u) }).run({
      id: 'q', kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: T }, step: 120,
      params: { site, metric: 'ground-track', extremum: 'maximum', scope: 'global' },
    });
    if (!result.ok) throw new Error(result.fault.message);
    expect(result.faults ?? []).toEqual([]);
    const [far] = result.events as InstantEvent[];
    expect(far.et / T).toBeCloseTo(0.75, 3);
    expect(far.metrics![0]).toMatchObject({ key: 'groundTrack', value: expect.closeTo(halfMeridian(R, C), 3) });
  });
});
