/**
 * Surface-site Event Finder kinds (#217 phase 2) on real kernels, checked
 * against an independent reference: SPICE `spkpos` in the lunar body-fixed
 * frame, a site and local frame written from latitude/longitude, and a dense
 * independent sampling (not the implementation's bracketing) to locate minima
 * and crossings.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createHeritageSpice } from '@cosmolabe/frames';
import { Universe } from '../Universe.js';
import { LUNAR_SURFACE_FRAME } from '../geographic/lunar-frame.js';
import { builtinEventKinds, EventSearch, type GeometryFinderProvider, type IntervalEvent, type InstantEvent, type EventQuery } from '../geometry/events/index.js';
import { surfaceSiteFromCoordinates, universeSiteAnalysis } from '../geometry/site-geometry.js';
import { furnishKernels, VIEWER_KERNELS } from './_harness/kernels.js';
import type { CatalogJson } from '../catalog/CatalogLoader.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';

const MOON_R = 1737.4;
const MARS_RADII = [3396.19, 3396.19, 3376.2] as const;
const RELAY_KM = 20_428;
const D = Math.PI / 180;

const CATALOG: CatalogJson = { name: '#217 site events', items: [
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

function enu(target: Vec3, site: Vec3, latDeg: number, lonDeg: number) {
  const r = [0, 1, 2].map(i => target[i] - site[i]);
  const [sf, cf, sl, cl] = [Math.sin(latDeg * D), Math.cos(latDeg * D), Math.sin(lonDeg * D), Math.cos(lonDeg * D)];
  const e = -sl * r[0] + cl * r[1], n = -sf * cl * r[0] - sf * sl * r[1] + cf * r[2], u = cf * cl * r[0] + cf * sl * r[1] + sf * r[2];
  return { elevationDeg: Math.atan2(u, Math.hypot(e, n)) / D, rangeKm: Math.hypot(...r) };
}

/** Independent local minima of a sampled function, each refined by golden section. */
function denseMinima(f: (et: number) => number, start: number, end: number, step: number): number[] {
  const out: number[] = [];
  let a = f(start), b = f(start + step);
  for (let t = start + step; t + step <= end; t += step) {
    const c = f(t + step);
    if (b < a && b <= c) {
      let lo = t - step, hi = t + step;
      for (let i = 0; i < 80; i++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (f(m1) < f(m2)) hi = m2; else lo = m1; }
      out.push((lo + hi) / 2);
    }
    a = b; b = c;
  }
  return out;
}

/** Independent crossings of `level` by bisection on a dense grid. */
function denseCrossings(f: (et: number) => number, level: number, start: number, end: number, step: number): number[] {
  const out: number[] = [];
  let ta = start, fa = f(start) - level;
  for (let tb = start + step; tb <= end; tb += step) {
    const fb = f(tb) - level;
    if ((fa > 0) !== (fb > 0)) {
      let lo = ta, hi = tb, flo = fa;
      for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2, fm = f(m) - level; if ((fm > 0) === (flo > 0)) { lo = m; flo = fm; } else hi = m; }
      out.push((lo + hi) / 2);
    }
    ta = tb; fa = fb;
  }
  return out;
}

describe('surface-site events with SPICE', () => {
  let spice: SpiceInstance;
  let u: Universe;
  const noGf = {} as GeometryFinderProvider;
  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnishKernels(spice, ['naif0012.tls', 'pck00011.tpc', 'de440s.bsp', 'lro/moon_080317.tf', 'lro/moon_assoc_me.tf',
      'lro/moon_pa_de421_1900_2050.bpc', 'lro/lrorg_2024350_2025074_v01.bsp'], VIEWER_KERNELS);
    u = new Universe(spice);
    u.loadCatalog(CATALOG);
  }, 60_000);

  const run = (q: Omit<EventQuery, 'id'>) =>
    new EventSearch({ registry: builtinEventKinds(), provider: noGf, siteAnalysis: universeSiteAnalysis(u) }).run({ id: 'q', ...q });
  const moonSite = (lat: number, lon: number) => surfaceSiteFromCoordinates(u.getBody('Moon')!, lat, lon, 0)!;
  const fixed = (target: string, et: number) => spice.spkpos(target, et, LUNAR_SURFACE_FRAME, 'NONE', 'MOON').position as Vec3;

  it('finds LRO’s closest passes to a lunar polar site at the independent minima, with refined threshold windows', async () => {
    const lat = -89.67, lon = 129.78;
    const site = moonSite(lat, lon);
    const p = site.point.bodyFixedPositionKm as Vec3;
    const start = spice.str2et('2025-01-10T00:00:00'), end = start + 6 * 3600;
    const result = await run({ kind: 'site-closest-approach', bodies: { target: 'LRO' }, window: { start, end }, step: 60, params: { site } });
    if (!result.ok) throw new Error(result.fault.message);
    const found = result.events as InstantEvent[];
    const range = (et: number) => enu(fixed('LRO', et), p, lat, lon).rangeKm;
    const independent = denseMinima(range, start, end, 10);
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found.map(e => e.et)).toEqual(independent.map(t => expect.closeTo(t, 0)));
    for (const e of found) expect(Math.abs(e.metrics![0].value - range(e.et))).toBeLessThan(1e-6);

    const threshold = Math.min(...found.map(e => e.metrics![0].value)) + 400;
    const windows = await run({ kind: 'site-range', bodies: { target: 'LRO' }, window: { start, end }, step: 60, params: { site, relation: '<', distanceKm: threshold } });
    if (!windows.ok) throw new Error(windows.fault.message);
    const edges = denseCrossings(range, threshold, start, end, 10);
    const intervals = windows.events.filter((e): e is IntervalEvent => e.temporality === 'interval');
    expect(intervals.flatMap(w => [w.start, w.end]).filter(t => t > start && t < end)).toEqual(edges.map(t => expect.closeTo(t, 1)));
  }, 60_000);

  it('finds lunar sunrise and sunset at an equatorial site where independent elevation crosses zero', async () => {
    const lat = 0, lon = 23.47;
    const site = moonSite(lat, lon);
    const p = site.point.bodyFixedPositionKm as Vec3;
    const start = spice.str2et('2025-01-01T00:00:00'), end = spice.str2et('2025-02-15T00:00:00');
    const result = await run({ kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start, end }, step: 3600, params: { site } });
    if (!result.ok) throw new Error(result.fault.message);
    const elevation = (et: number) => enu(fixed('SUN', et), p, lat, lon).elevationDeg;
    const independent = denseCrossings(elevation, 0, start, end, 600);
    const ends = (result.events as IntervalEvent[]).flatMap(w => [w.start, w.end]).filter(t => t > start && t < end);
    expect(ends).toEqual(independent.map(t => expect.closeTo(t, 1)));
    // One lunar day per ~29.5 days: two rises and two sets in 45 days at most.
    expect(independent.length).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('reports Earth continuously above a near-side site (no crossing) and the gap at the LRO SPK coverage edge', async () => {
    const site = moonSite(0, 23.47);
    const start = spice.str2et('2025-01-01T00:00:00'), end = start + 30 * 86400;
    const earth = await run({ kind: 'site-horizon', bodies: { target: 'Earth' }, window: { start, end }, step: 6 * 3600, params: { site } });
    expect(earth).toMatchObject({ ok: true, events: [{ temporality: 'interval', start, end, state: 'no-crossing' }] });

    // The LRO SPK's last covered epoch, found independently by bisection.
    const covered = (et: number) => { try { spice.spkpos('LRO', et, 'J2000', 'NONE', 'MOON'); return true; } catch { return false; } };
    let lo = spice.str2et('2025-03-01T00:00:00'), hi = spice.str2et('2025-04-01T00:00:00');
    while (hi - lo > 1) { const m = (lo + hi) / 2; if (covered(m)) lo = m; else hi = m; }
    const edge = lo;
    const gap = await run({ kind: 'site-closest-approach', bodies: { target: 'LRO' }, window: { start: edge - 6 * 3600, end: edge + 6 * 3600 }, step: 60, params: { site } });
    if (!gap.ok) throw new Error(gap.fault.message);
    expect(gap.faults?.[0]).toMatchObject({ code: 'unavailable' });
    expect(gap.faults![0].window!.start).toBeCloseTo(edge, -1);
    expect(gap.events.length).toBeGreaterThan(0);
    expect(gap.events.every(e => e.temporality === 'instant' && e.et < gap.faults![0].window!.start)).toBe(true);
  }, 60_000);

  it('handles a Mars site and a target that does not orbit past it: constant range, one continuous window', async () => {
    const mars = u.getBody('Mars')!;
    const jezero = surfaceSiteFromCoordinates(mars, 18.4447, 77.4508, -2.6, 'Jezero')!;
    const start = spice.str2et('2025-01-01T00:00:00'), end = start + 2 * 86400;
    const window = await run({ kind: 'site-range', bodies: { target: 'Relay' }, window: { start, end }, step: 600, params: { site: jezero, relation: '<', distanceKm: 30_000 } });
    expect(window).toMatchObject({ ok: true, events: [{ start, end, state: 'no-crossing' }] });
    // The ground-track metric differs from slant range and from the relay's height.
    const g = await run({ kind: 'site-closest-approach', bodies: { target: 'Relay' }, window: { start, end }, step: 600, params: { site: jezero, scope: 'global' } });
    if (!g.ok) throw new Error(g.fault.message);
    const m = Object.fromEntries((g.events[0].metrics ?? []).map(x => [x.key, x.value]));
    expect(m.slantRange).toBeGreaterThan(m.targetHeight);
    expect(m.groundTrack).toBeGreaterThan(4000);
    expect(new Set([m.slantRange, m.groundTrack, m.targetHeight].map(v => Math.round(v))).size).toBe(3);
  }, 60_000);
});
