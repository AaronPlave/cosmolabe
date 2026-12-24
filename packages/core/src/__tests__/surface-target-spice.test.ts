/**
 * Surface point → target geometry (#217) against an independent reference
 * built straight from SPICE: `spkpos` in the site body's frame, a site placed
 * from latitude/longitude, and a local frame written from latitude/longitude
 * (not the cross products the implementation uses). Local solar time is
 * checked against SPICE ET2LST.
 *
 * Real kernels: DE440s, the DE421 lunar principal-axis frames, LRO's
 * reconstructed SPK and PCK00011 for Mars.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createHeritageSpice } from '@cosmolabe/frames';
import { Universe } from '../Universe.js';
import { geodeticToBodyFixed } from '../geographic/coordinates.js';
import { LUNAR_SURFACE_FRAME } from '../geographic/lunar-frame.js';
import { surfacePointTargetGeometry, type SurfaceTargetGeometry, type SurfaceTargetSite } from '../geometry/surface-target.js';
import type { SurfaceDatum } from '../geometry/surface-point.js';
import { furnishKernels, VIEWER_KERNELS } from './_harness/kernels.js';
import type { CatalogJson } from '../catalog/CatalogLoader.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';

const MOON_R = 1737.4;
const MARS_RADII = [3396.19, 3396.19, 3376.2] as const;
const moonDatum: SurfaceDatum = { referenceShape: { kind: 'sphere', radiusKm: MOON_R }, verticalDatum: 'reference-sphere', heightConvention: 'radial', origin: 'terrain' };
const marsDatum: SurfaceDatum = { referenceShape: { kind: 'ellipsoid', radiiKm: MARS_RADII }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal', origin: 'body-shape' };
/** Areostationary radius, km: a relay fixed over 0° longitude. */
const RELAY_KM = 20_428;

const CATALOG: CatalogJson = { name: '#217 surface target', items: [
  { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radii: [695_700, 695_700, 695_700] } },
  { name: 'Earth', center: 'Sun', trajectoryFrame: 'EclipticJ2000', trajectory: { type: 'Spice', target: 'EARTH', center: 'SUN' }, geometry: { type: 'Globe', radii: [6378.1366, 6378.1366, 6356.7519] }, items: [
    { name: 'Moon', center: 'Earth', trajectoryFrame: 'EclipticJ2000', trajectory: { type: 'Spice', target: 'MOON', center: 'EARTH' },
      rotationModel: { type: 'Spice', bodyFrame: LUNAR_SURFACE_FRAME }, geometry: { type: 'Globe', radii: [MOON_R, MOON_R, MOON_R] }, items: [
        { name: 'LRO', class: 'spacecraft', center: 'Moon', trajectoryFrame: 'EclipticJ2000', trajectory: { type: 'Spice', target: 'LRO', center: 'MOON' } },
      ] },
  ] },
  { name: 'Mars', center: 'Sun', trajectoryFrame: 'EclipticJ2000', trajectory: { type: 'Spice', target: 'MARS BARYCENTER', center: 'SUN' },
    rotationModel: { type: 'Spice', bodyFrame: 'IAU_MARS' }, geometry: { type: 'Globe', radii: [...MARS_RADII] }, items: [
      { name: 'Relay', class: 'spacecraft', center: 'Mars', trajectoryFrame: 'BodyFixed', trajectory: { type: 'FixedPoint', position: [RELAY_KM, 0, 0] } },
    ] },
] } as unknown as CatalogJson;

const D = Math.PI / 180;

/** Reference az/el/range from a site given by latitude/longitude, with ENU written out from them. */
function reference(targetBodyFixed: Vec3, site: Vec3, latDeg: number, lonDeg: number) {
  const r = [0, 1, 2].map(i => targetBodyFixed[i] - site[i]);
  const [sf, cf, sl, cl] = [Math.sin(latDeg * D), Math.cos(latDeg * D), Math.sin(lonDeg * D), Math.cos(lonDeg * D)];
  const e = -sl * r[0] + cl * r[1];
  const n = -sf * cl * r[0] - sf * sl * r[1] + cf * r[2];
  const u = cf * cl * r[0] + cf * sl * r[1] + sf * r[2];
  return { elevationDeg: Math.atan2(u, Math.hypot(e, n)) / D, azimuthDeg: (Math.atan2(e, n) / D + 360) % 360, rangeKm: Math.hypot(...r) };
}
const azDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

describe('surface point → target with SPICE', () => {
  let spice: SpiceInstance;
  let u: Universe;
  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnishKernels(spice, ['naif0012.tls', 'pck00011.tpc', 'de440s.bsp', 'lro/moon_080317.tf', 'lro/moon_assoc_me.tf',
      'lro/moon_pa_de421_1900_2050.bpc', 'lro/lrorg_2024350_2025074_v01.bsp'], VIEWER_KERNELS);
    u = new Universe(spice);
    u.loadCatalog(CATALOG);
  }, 60_000);

  function lunarSite(latDeg: number, lonDeg: number): SurfaceTargetSite {
    const p = geodeticToBodyFixed({ latDeg, lonDeg, heightKm: 0 }, moonDatum);
    return { bodyName: 'Moon', frame: LUNAR_SURFACE_FRAME, bodyFixedPositionKm: [p.xKm, p.yKm, p.zKm], lonDeg, hit: { datum: moonDatum } };
  }
  function at(site: SurfaceTargetSite, target: string, et: number): SurfaceTargetGeometry {
    const g = surfacePointTargetGeometry(u, site, target, et);
    if (!g.available) throw new Error(g.message);
    return g;
  }

  const sites = [['equator', 0, 23.47], ['Shackleton rim', -89.67, 129.78]] as const;
  const epochs = ['2025-01-01T00:00:00', '2025-01-08T06:00:00', '2025-02-20T18:30:00'];

  it.each(sites)('agrees with SPICE for Sun and Earth from the lunar %s site', (_, lat, lon) => {
    const site = lunarSite(lat, lon);
    for (const utc of epochs) {
      const et = spice.str2et(utc);
      for (const [target, naif] of [['Sun', 'SUN'], ['Earth', 'EARTH']] as const) {
        const g = at(site, target, et);
        const ref = reference(spice.spkpos(naif, et, LUNAR_SURFACE_FRAME, 'NONE', 'MOON').position, site.bodyFixedPositionKm as Vec3, lat, lon);
        expect(Math.abs(g.elevationDeg - ref.elevationDeg)).toBeLessThan(1e-7);
        expect(azDiff(g.azimuthDeg!, ref.azimuthDeg)).toBeLessThan(1e-6);
        expect(Math.abs(g.rangeKm - ref.rangeKm) / ref.rangeKm).toBeLessThan(1e-9);
        expect(g.orientation).toEqual({ frame: LUNAR_SURFACE_FRAME, kind: 'spice' });
      }
    }
  });

  it('switches Sun ↔ Earth with mission time; Earth stays nearly fixed in a lunar sky', () => {
    const site = lunarSite(0, 23.47);
    const t0 = spice.str2et(epochs[0]);
    const sun = [0, 1, 2, 3].map(d => at(site, 'Sun', t0 + d * 86400).elevationDeg);
    const earth = [0, 1, 2, 3].map(d => at(site, 'Earth', t0 + d * 86400).elevationDeg);
    // The Sun moves ~12°/day across a lunar sky; Earth only librates.
    expect(Math.abs(sun[3] - sun[0])).toBeGreaterThan(30);
    expect(Math.max(...earth) - Math.min(...earth)).toBeLessThan(4);
    // Near-side site: Earth well above the tangent plane.
    expect(earth[0]).toBeGreaterThan(40);
  });

  it('matches SPICE ET2LST and labels the solar quantities only for the Sun', () => {
    for (const [, lat, lon] of sites) {
      const site = lunarSite(lat, lon);
      for (const utc of epochs) {
        const et = spice.str2et(utc);
        const solar = at(site, 'Sun', et).solar as { localSolarTimeHours: number; rotationSense: string };
        const lst = spice.et2lst(et, 301, Math.atan2(site.bodyFixedPositionKm[1], site.bodyFixedPositionKm[0]), 'PLANETOCENTRIC');
        const spiceHours = lst.hr + lst.mn / 60 + lst.sc / 3600;
        const diff = Math.abs(((solar.localSolarTimeHours - spiceHours + 36) % 24) - 12);
        // ET2LST uses LT+S Sun positions; 30 local seconds is 0.125° of hour angle.
        expect(diff).toBeLessThan(30 / 3600);
        expect(solar.rotationSense).toBe('prograde');
      }
      expect(at(site, 'Earth', spice.str2et(epochs[0])).solar).toBeUndefined();
    }
  });

  it('follows LRO over repeated passes and agrees with SPICE at each step', () => {
    const site = lunarSite(-89.67, 129.78);
    const t0 = spice.str2et('2025-01-10T00:00:00');
    let above = 0, below = 0;
    for (let k = 0; k < 48; k++) {
      const et = t0 + k * 300;
      const g = at(site, 'LRO', et);
      const ref = reference(spice.spkpos('LRO', et, LUNAR_SURFACE_FRAME, 'NONE', 'MOON').position, site.bodyFixedPositionKm as Vec3, -89.67, 129.78);
      expect(Math.abs(g.elevationDeg - ref.elevationDeg)).toBeLessThan(1e-6);
      expect(Math.abs(g.rangeKm - ref.rangeKm)).toBeLessThan(1e-6);
      if (g.elevationDeg > 0) above++; else below++;
    }
    // A ~2 h polar orbit over 4 h passes above and below a polar site's horizon.
    expect(above).toBeGreaterThan(0);
    expect(below).toBeGreaterThan(0);
  });

  it('reports unavailable outside the spacecraft SPK and the lunar orientation coverage', () => {
    const site = lunarSite(0, 23.47);
    const outside = surfacePointTargetGeometry(u, site, 'LRO', spice.str2et('2026-06-01T00:00:00'));
    expect(outside.available).toBe(false);
    const noFrame = surfacePointTargetGeometry(u, site, 'Sun', spice.str2et('2060-01-01T00:00:00'));
    expect(noFrame.available).toBe(false);
  });

  it('measures a Mars site → spacecraft geometry on the IAU ellipsoid normal', () => {
    // Jezero, planetodetic on the IAU Mars ellipsoid.
    const lat = 18.4447, lon = 77.4508;
    const p = geodeticToBodyFixed({ latDeg: lat, lonDeg: lon, heightKm: -2.6 }, marsDatum);
    const jezero: SurfaceTargetSite = { bodyName: 'Mars', frame: 'IAU_MARS', bodyFixedPositionKm: [p.xKm, p.yKm, p.zKm], lonDeg: lon, hit: { datum: marsDatum } };
    for (const utc of epochs) {
      const et = spice.str2et(utc);
      const relay = at(jezero, 'Relay', et);
      const ref = reference([RELAY_KM, 0, 0], jezero.bodyFixedPositionKm as Vec3, lat, lon);
      expect(relay.up).toBe('ellipsoid-normal');
      expect(Math.abs(relay.elevationDeg - ref.elevationDeg)).toBeLessThan(1e-9);
      expect(azDiff(relay.azimuthDeg!, ref.azimuthDeg)).toBeLessThan(1e-9);
      // An areostationary relay does not move in the site's sky.
      expect(relay.elevationDeg).toBeCloseTo(at(jezero, 'Relay', spice.str2et(epochs[0])).elevationDeg, 9);
      const sun = at(jezero, 'Sun', et);
      // DE440s has no Mars (499) state, which SPICE needs to evaluate IAU_MARS
      // inside spkpos: rotate the barycentric vector with pxform instead.
      const j2000 = spice.spkpos('SUN', et, 'J2000', 'NONE', 'MARS BARYCENTER').position;
      const m = spice.pxform('J2000', 'IAU_MARS', et);
      const sunFixed: Vec3 = [0, 1, 2].map(i => m[3 * i] * j2000[0] + m[3 * i + 1] * j2000[1] + m[3 * i + 2] * j2000[2]) as Vec3;
      const sunRef = reference(sunFixed, jezero.bodyFixedPositionKm as Vec3, lat, lon);
      expect(Math.abs(sun.elevationDeg - sunRef.elevationDeg)).toBeLessThan(1e-7);
      // ET2LST also needs Mars' (499) state, so apply its definition directly:
      // 12 h + (site − Sun) planetocentric east longitude, 15° per local hour.
      const lstHours = 12 + (Math.atan2(p.yKm, p.xKm) - Math.atan2(sunFixed[1], sunFixed[0])) / D / 15;
      const hours = (sun.solar as { localSolarTimeHours: number }).localSolarTimeHours;
      expect(Math.abs(((((hours - lstHours) % 24) + 36) % 24) - 12)).toBeLessThan(1e-9);
    }
    // Geodetic vs radial up differ measurably at 18° latitude on Mars' ellipsoid.
    // ~0.2° there, mostly north–south, so it is a separate, labelled convention.
    const radial = at({ ...jezero, hit: { datum: null } }, 'Relay', spice.str2et(epochs[0]));
    const geodetic = at(jezero, 'Relay', spice.str2et(epochs[0]));
    expect(radial.up).toBe('radial-no-datum');
    const tilt = Math.acos(radial.enu.up.reduce((s, v, i) => s + v * geodetic.enu.up[i], 0)) / D;
    expect(tilt).toBeGreaterThan(0.15);
    expect(tilt).toBeLessThan(0.25);
    expect(radial.elevationDeg).not.toBeCloseTo(geodetic.elevationDeg, 3);
  });
});
