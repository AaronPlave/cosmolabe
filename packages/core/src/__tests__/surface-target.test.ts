/**
 * Surface point → target geometry (#217) against hand-built fixtures whose
 * answers are known in closed form: local north/east signs, azimuth wrap,
 * zenith/nadir, pole convention, reference-shape up, surface parallax, the
 * Sun's local time, and the unavailable cases.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, FixedPointTrajectory, FixedRotation, Universe, ellipsoidNormal, formatLocalSolarTime, geodeticToBodyFixed,
  surfacePointEndpoint, surfacePointTargetGeometry, type Quaternion, type SurfaceDatum, type SurfaceTargetGeometry, type SurfaceTargetSite, type Vec3,
} from '../index.js';

const sphere: SurfaceDatum = { referenceShape: { kind: 'sphere', radiusKm: 10 }, verticalDatum: 'reference-sphere', heightConvention: 'radial', origin: 'body-shape' };
const oblate: SurfaceDatum = { referenceShape: { kind: 'ellipsoid', radiiKm: [10, 10, 5] }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal', origin: 'body-shape' };

function site(position: Vec3, datum: SurfaceDatum | null = sphere, lonDeg = Math.atan2(position[1], position[0]) * 180 / Math.PI): SurfaceTargetSite {
  return { bodyName: 'Rock', frame: 'IAU_ROCK', bodyFixedPositionKm: position, lonDeg, hit: { datum } };
}

/** A non-rotating body at the origin whose body-fixed frame is the scene frame. */
function scene(target: Vec3, radii?: Vec3): Universe {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
  u.addBody(new Body({ name: 'Target', trajectory: new FixedPointTrajectory(target), ...(radii ? { radii } : {}) }));
  return u;
}

function geometry(u: Universe, s: SurfaceTargetSite, target = 'Target', et = 0): SurfaceTargetGeometry {
  const r = surfacePointTargetGeometry(u, s, target, et);
  if (!r.available) throw new Error(r.message);
  return r;
}

describe('surface point → target geometry', () => {
  const equator = site([10, 0, 0]);

  it('measures local north, east, west and azimuth wrap with the documented signs', () => {
    expect(geometry(scene([10, 0, 5]), equator)).toMatchObject({ azimuthDeg: 0, azimuth: 'defined' });
    expect(geometry(scene([10, 0, 5]), equator).elevationDeg).toBeCloseTo(0, 12);
    expect(geometry(scene([10, 5, 0]), equator).azimuthDeg).toBeCloseTo(90, 12);
    expect(geometry(scene([10, 0, -5]), equator).azimuthDeg).toBeCloseTo(180, 12);
    expect(geometry(scene([10, -5, 0]), equator).azimuthDeg).toBeCloseTo(270, 12);
    const justWest = geometry(scene([10, -1e-3, 5]), equator).azimuthDeg!;
    expect(justWest).toBeGreaterThan(359.98);
    expect(justWest).toBeLessThan(360);
    expect(geometry(scene([13, 4, 0]), equator).elevationDeg).toBeCloseTo(Math.atan2(3, 4) * 180 / Math.PI, 12);
  });

  it('marks zenith and nadir azimuths undefined and near-zenith azimuths unstable', () => {
    const zenith = geometry(scene([30, 0, 0]), equator);
    expect(zenith.elevationDeg).toBeCloseTo(90, 12);
    expect(zenith).toMatchObject({ azimuthDeg: null, azimuth: 'undefined', rangeKm: 20 });
    expect(geometry(scene([2, 0, 0]), equator)).toMatchObject({ azimuthDeg: null, azimuth: 'undefined', elevationDeg: -90 });
    expect(geometry(scene([30, 1e-4, 0]), equator).azimuth).toBe('unstable');
  });

  it('measures from the physical site, not the body center (finite parallax)', () => {
    // Center-to-center this target is on the horizon; from the site it is ~5.7° below.
    const g = geometry(scene([0, 100, 0]), equator);
    expect(g.elevationDeg).toBeCloseTo(-Math.asin(10 / Math.hypot(10, 100)) * 180 / Math.PI, 12);
    expect(g.rangeKm).toBeCloseTo(Math.hypot(10, 100), 12);
    expect(g.siteToTargetBodyFixedKm).toEqual([-10, 100, 0]);
  });

  it('defines up by the declared reference shape: ellipsoid normal vs radial', () => {
    const p = geodeticToBodyFixed({ latDeg: 45, lonDeg: 0, heightKm: 0 }, oblate);
    const position: Vec3 = [p.xKm, p.yKm, p.zKm];
    const alongNormal: Vec3 = [position[0] + 100 * Math.SQRT1_2, 0, position[2] + 100 * Math.SQRT1_2];
    const onEllipsoid = geometry(scene(alongNormal), site(position, oblate));
    expect(onEllipsoid.up).toBe('ellipsoid-normal');
    expect(onEllipsoid.elevationDeg).toBeCloseTo(90, 9);
    const radial = geometry(scene(alongNormal), site(position, null));
    expect(radial.up).toBe('radial-no-datum');
    expect(90 - radial.elevationDeg).toBeCloseTo(45 - Math.atan2(position[2], position[0]) * 180 / Math.PI, 9);
    expect(geometry(scene(alongNormal), site(position, sphere)).up).toBe('sphere-radial');
  });

  it('takes the ellipsoid normal at the foot point for points off the surface and triaxial shapes', () => {
    // 3 km above geodetic latitude 30° on the oblate datum: up is still geodetic.
    const p = geodeticToBodyFixed({ latDeg: 30, lonDeg: 40, heightKm: 3 }, oblate);
    const n = ellipsoidNormal([p.xKm, p.yKm, p.zKm], [10, 10, 5]);
    const lat = 30 * Math.PI / 180, lon = 40 * Math.PI / 180;
    [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)].forEach((v, i) => expect(n[i]).toBeCloseTo(v, 12));
    // Triaxial: the normal at foot f is ∝ f/a², and the point lies along it.
    const radii = [12, 9, 6] as const, foot: Vec3 = [6, 4, 3];
    const scaleOnto = 1 / Math.sqrt(foot.reduce((s, v, i) => s + v * v / radii[i] ** 2, 0));
    const f = foot.map(v => v * scaleOnto) as Vec3;
    const g = f.map((v, i) => v / radii[i] ** 2), gl = Math.hypot(...g);
    const normal = g.map(v => v / gl);
    const above = f.map((v, i) => v + 2 * normal[i]) as Vec3;
    ellipsoidNormal(above, radii).forEach((v, i) => expect(v).toBeCloseTo(normal[i], 10));
  });

  it('keeps a stable, labelled azimuth convention at the pole', () => {
    const pole = site([0, 0, 10], sphere, 30);
    const lon = 30 * Math.PI / 180;
    const north: Vec3 = [-Math.cos(lon), -Math.sin(lon), 0];
    const g = geometry(scene([north[0] * 5, north[1] * 5, 10]), pole);
    expect(g).toMatchObject({ polarConvention: true, nearPole: true });
    expect(g.azimuthDeg).toBeCloseTo(0, 9);
    const east = geometry(scene([-Math.sin(lon) * 5, Math.cos(lon) * 5, 10]), pole).azimuthDeg;
    expect(east).toBeCloseTo(90, 9);
    // Just off the pole the ordinary convention applies and is not flagged.
    expect(geometry(scene([0, 0, 20]), site([1, 0, 10])).polarConvention).toBe(false);
  });

  it('accepts a saved surface-point endpoint', () => {
    const endpoint = surfacePointEndpoint({
      bodyName: 'Rock', frame: 'IAU_ROCK', bodyFixedPositionKm: [10, 0, 0], source: 'ellipsoid', latDeg: 0, lonDeg: 0,
      latitudeKind: 'planetocentric', hit: { heightKm: 0, datum: sphere },
    });
    expect(surfacePointTargetGeometry(scene([10, 5, 0]), endpoint, 'Target', 0)).toMatchObject({ available: true, azimuthDeg: 90 });
  });

  it('reports the target disc straddling the tangent plane when only the center is below it', () => {
    const g = geometry(scene([5, 1000, 0], [20, 20, 20]), equator);
    expect(g.elevationDeg).toBeLessThan(0);
    expect(g.angularRadiusDeg).toBeGreaterThan(Math.abs(g.elevationDeg));
    expect(g.discStraddlesHorizon).toBe(true);
    expect(geometry(scene([5, 1000, 0]), equator).discStraddlesHorizon).toBeUndefined();
  });

  it('reports unavailable rather than falling back', () => {
    const u = scene([10, 0, 0]);
    expect(surfacePointTargetGeometry(u, equator, 'Target', 0)).toMatchObject({ available: false, reason: 'coincident' });
    expect(surfacePointTargetGeometry(u, equator, 'Nowhere', 0)).toMatchObject({ available: false, reason: 'unbound' });
    u.addBody(new Body({ name: 'Lost', trajectory: new FixedPointTrajectory([NaN, 0, 0]) }));
    expect(surfacePointTargetGeometry(u, equator, 'Lost', 0)).toMatchObject({ available: false });
    u.addBody(new Body({ name: 'Unoriented', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    expect(surfacePointTargetGeometry(u, { ...equator, bodyName: 'Unoriented', frame: 'IAU_UNORIENTED' }, 'Target', 0))
      .toMatchObject({ available: false, reason: 'no-orientation' });
    u.addBody(new Body({ name: 'Gap', trajectory: new FixedPointTrajectory([0, 0, 0]),
      rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: () => { throw new Error('No CK coverage'); } } }));
    const gap = surfacePointTargetGeometry(u, { ...equator, bodyName: 'Gap', frame: 'IAU_GAP' }, 'Target', 0);
    expect(gap).toMatchObject({ available: false, reason: 'no-orientation' });
    expect(gap.available === false && gap.message).toContain('No CK coverage');
  });

  it('labels the orientation source', () => {
    expect(geometry(scene([10, 5, 0]), equator).orientation).toEqual({ frame: 'IAU_ROCK', kind: 'catalog-model', model: 'FixedRotation' });
  });
});

describe('Sun: local solar time on a rotating body', () => {
  const PERIOD = 86400;
  /** Spins about +Z with `sense` (+1 prograde) and the Sun far along +X. */
  function sunScene(sense: 1 | -1): Universe {
    const u = new Universe();
    u.addBody(new Body({ name: 'Rock', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: {
      sourceFrame: 'ECLIPJ2000',
      // v_body = q v q*: rotating the body by +θ rotates world vectors by −θ in it.
      rotationAt: (et: number): Quaternion => { const h = -sense * Math.PI * et / PERIOD; return [Math.cos(h), 0, 0, Math.sin(h)]; },
    } }));
    u.addBody(new Body({ name: 'Sun', naifId: 10, trajectory: new FixedPointTrajectory([1e8, 0, 0]), radii: [695_700, 695_700, 695_700] }));
    return u;
  }
  const noonSite = site([10, 0, 0]);

  it.each([[1, 'prograde'], [-1, 'retrograde']] as const)('runs forward through the day (%s)', (sense, label) => {
    const u = sunScene(sense);
    const at = (et: number) => geometry(u, noonSite, 'Sun', et);
    const noon = at(0);
    expect(noon.solar).toMatchObject({ rotationSense: label });
    expect((noon.solar as { localSolarTimeHours: number }).localSolarTimeHours).toBeCloseTo(12, 9);
    expect(noon.elevationDeg).toBeCloseTo(90, 4);
    const dusk = at(PERIOD / 4);
    expect((dusk.solar as { localSolarTimeHours: number }).localSolarTimeHours).toBeCloseTo(18, 9);
    expect((dusk.solar as { hourAngleDeg: number }).hourAngleDeg).toBeCloseTo(90, 9);
    // At 18:00 the Sun's center sits on the tangent plane (to the parallax of a 10 km site).
    expect(Math.abs(dusk.elevationDeg)).toBeLessThan(1e-5);
    // The Sun sets in the west on a prograde rotator and in the east on a retrograde one.
    expect(dusk.azimuthDeg).toBeCloseTo(sense > 0 ? 270 : 90, 6);
    expect(dusk.discStraddlesHorizon).toBe(true);
    const dawn = at(-PERIOD / 4);
    expect((dawn.solar as { localSolarTimeHours: number }).localSolarTimeHours).toBeCloseTo(6, 9);
    expect(dawn.azimuthDeg).toBeCloseTo(sense > 0 ? 90 : 270, 6);
    expect((at(PERIOD / 2).solar as { localSolarTimeHours: number }).localSolarTimeHours).toBeCloseTo(0, 9);
  });

  it('does not invent a local time for a non-solar target or a non-rotating body', () => {
    const u = scene([10, 5, 0]);
    expect(geometry(u, noonSite).solar).toBeUndefined();
    u.addBody(new Body({ name: 'Sun', trajectory: new FixedPointTrajectory([1e8, 0, 0]) }));
    expect(geometry(u, noonSite, 'Sun').solar).toEqual({ unavailable: expect.stringContaining('does not rotate') });
  });

  it('formats local time', () => {
    expect(formatLocalSolarTime(13.5)).toBe('13:30:00');
    expect(formatLocalSolarTime(23.99999999)).toBe('00:00:00');
  });
});
