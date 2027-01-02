/**
 * Surface-site Event Finder kinds (#217 phase 2) against fixtures whose
 * answers are known in closed form: a rotating body under a distant Sun
 * (sunrise/sunset at local 06:00/18:00), polar day, limb vs center, a
 * spacecraft on a circular orbit over a fixed site (repeated passes, threshold
 * windows, slant vs ground-track vs height), window-boundary crossings,
 * grazing events between samples, disjoint coverage and cancellation.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, EventSearch, FixedPointTrajectory, FixedRotation, Universe, builtinEventKinds, findCrossings, findExtrema,
  surfaceSiteFromCoordinates, surveyScalar, universeSiteAnalysis,
  type EventQuery, type GeometryEvent, type GeometryFinderProvider, type IntervalEvent, type InstantEvent, type Quaternion, type SurfacePointEndpoint,
} from '../index.js';

const P = 86400;
const R = 1000; // body radius, km
const noGf = {} as GeometryFinderProvider;

function rotatingWithSun(sunDecDeg = 0): Universe {
  const u = new Universe();
  u.addBody(new Body({ name: 'Rock', radii: [R, R, R], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: {
    sourceFrame: 'ECLIPJ2000', rotationAt: (et: number): Quaternion => { const h = -Math.PI * et / P; return [Math.cos(h), 0, 0, Math.sin(h)]; },
  } }));
  const d = sunDecDeg * Math.PI / 180;
  u.addBody(new Body({ name: 'Sun', naifId: 10, radii: [695_700, 695_700, 695_700], trajectory: new FixedPointTrajectory([1.5e8 * Math.cos(d), 0, 1.5e8 * Math.sin(d)]) }));
  return u;
}

function site(u: Universe, lat: number, lon: number, h = 0): SurfacePointEndpoint {
  return surfaceSiteFromCoordinates(u.getBody('Rock')!, lat, lon, h, 'Test site')!;
}

async function search(u: Universe, query: Partial<EventQuery> & Pick<EventQuery, 'kind' | 'window'>, signal?: { aborted: boolean }) {
  const host = { ...universeSiteAnalysis(u), ...(signal ? { signal } : {}) };
  return new EventSearch({ registry: builtinEventKinds(), provider: noGf, siteAnalysis: host }).run({ id: 'q', bodies: {}, ...query });
}

function events(result: Awaited<ReturnType<typeof search>>): GeometryEvent[] {
  if (!result.ok) throw new Error(result.fault.message);
  return result.events;
}

describe('surface-site horizon crossings', () => {
  it('finds sunrise and sunset at local 06:00 and 18:00 on the equator, to the tolerance', async () => {
    const u = rotatingWithSun();
    const s = site(u, 0, 0);
    const found = events(await search(u, { kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: -P / 2 + 1, end: 3 * P / 2 - 1 }, step: 600, params: { site: s } }));
    const windows = found.filter((e): e is IntervalEvent => e.temporality === 'interval');
    expect(windows).toHaveLength(2);
    // From the site (not the center) the Sun's center is on the tangent plane
    // when cos H = R/d: ~0.09 s from 06:00/18:00 here.
    const h = Math.acos(R / 1.5e8) / (2 * Math.PI) * P;
    expect(windows[0].start).toBeCloseTo(-h, 2);
    expect(windows[0].end).toBeCloseTo(h, 2);
    expect(windows[1].start).toBeCloseTo(P - h, 2);
    expect(windows[0].state).toBe('crossings');
    const metrics = Object.fromEntries(windows[0].metrics!.map(m => [m.key, m.value]));
    expect(metrics.maxElevation).toBeCloseTo(90, 2);
    expect(metrics.riseAzimuth).toBeCloseTo(90, 3);
    expect(metrics.setAzimuth).toBeCloseTo(270, 3);
  });

  it('reports a continuous interval with no crossing in polar day, and nothing (with a reason) for the opposite condition', async () => {
    const u = rotatingWithSun(20);
    const s = site(u, 80, 0);
    const window = { start: 0, end: 2 * P };
    const day = events(await search(u, { kind: 'site-horizon', bodies: { target: 'Sun' }, window, step: 900, params: { site: s } }));
    expect(day).toHaveLength(1);
    expect(day[0]).toMatchObject({ temporality: 'interval', start: 0, end: 2 * P, state: 'no-crossing' });
    const night = await search(u, { kind: 'site-horizon', bodies: { target: 'Sun' }, window, step: 900, params: { site: s, condition: 'below' } });
    expect(night).toMatchObject({ ok: true, events: [] });
    expect(night.ok && night.hint).toMatch(/No crossing.*stays above/);
  });

  it('separates the upper-limb contact from the center crossing', async () => {
    const u = rotatingWithSun();
    const s = site(u, 0, 0);
    const q = (reference: string) => search(u, { kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: -P / 2, end: 0 }, step: 600, params: { site: s, reference } });
    const center = (events(await q('center'))[0] as IntervalEvent).start;
    const limb = (events(await q('upper-limb'))[0] as IntervalEvent).start;
    const radiusDeg = Math.asin(695_700 / 1.5e8) * 180 / Math.PI;
    // The upper limb rises earlier by the angular radius over the 360°/day rate.
    expect(center - limb).toBeCloseTo(radiusDeg / 360 * P, 0);
  });

  it('labels windows that start or end at the search window rather than at a crossing', async () => {
    const u = rotatingWithSun();
    const found = events(await search(u, { kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: 0, end: P / 2 }, step: 600, params: { site: site(u, 0, 0) } }));
    expect(found[0]).toMatchObject({ start: 0, state: 'starts-at-window' });
    expect((found[0] as IntervalEvent).end).toBeCloseTo(Math.acos(R / 1.5e8) / (2 * Math.PI) * P, 2);
  });

  it('finds a short pass whose peak falls between two samples, and a grazing touch', async () => {
    // Elevation peaks at +0.5° for ~2 minutes; a 1-hour step never samples it above 0.
    const peak = (et: number) => 0.5 - 1e-6 * (et - 1000) ** 2;
    const survey = await surveyScalar(peak, { window: { start: -3600, end: 7200 }, step: 3600, toleranceS: 1e-3 });
    const { crossings } = await findCrossings(survey, 0);
    expect(crossings.map(c => c.direction)).toEqual(['rising', 'falling']);
    expect(crossings[0].et).toBeCloseTo(1000 - Math.sqrt(0.5e6), 2);
    expect(crossings[1].et).toBeCloseTo(1000 + Math.sqrt(0.5e6), 2);
    const graze = await surveyScalar(et => -1e-6 * (et - 1000) ** 2, { window: { start: -3600, end: 7200 }, step: 3600, toleranceS: 1e-3 });
    expect((await findCrossings(graze, 0, 1e-6)).tangencies).toHaveLength(1);
  });
});

describe('surface-site closest approach and range windows', () => {
  /** A non-rotating body and a spacecraft on a circular equatorial orbit of radius `a`. */
  const a = 2000, T = 7200;
  function orbiting(coverage?: (et: number) => boolean): Universe {
    const u = new Universe();
    u.addBody(new Body({ name: 'Rock', radii: [R, R, R], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
    u.addBody(new Body({ name: 'Craft', classification: 'spacecraft', trajectory: {
      stateAt: (et: number) => ({ position: [a * Math.cos(2 * Math.PI * et / T), a * Math.sin(2 * Math.PI * et / T), 0], velocity: [0, 0, 0] }),
      ...(coverage ? { availabilityAt: (et: number) => coverage(et) ? { available: true } : { available: false, reason: 'gap' as const, message: 'No SPK coverage.' } } : {}),
    } }));
    return u;
  }

  it('finds every pass over a site at the right time with slant range, ground-track distance and height that differ', async () => {
    const u = orbiting();
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!; // overhead at T/4 each orbit
    const found = events(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 3 * T }, step: 120, params: { site: s } })) as InstantEvent[];
    expect(found.map(e => e.et / T)).toEqual([0.25, 1.25, 2.25].map(x => expect.closeTo(x, 5)));
    const m = Object.fromEntries(found[0].metrics!.map(x => [x.key, x.value]));
    expect(m.slantRange).toBeCloseTo(a - R, 3);
    expect(m.groundTrack).toBeCloseTo(0, 3);
    expect(m.targetHeight).toBeCloseTo(a - R, 3);
    // Off-track site: the three distances all differ.
    const off = surfaceSiteFromCoordinates(u.getBody('Rock')!, 30, 90, 0)!;
    const pass = (events(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: T }, step: 120, params: { site: off } }))[0]) as InstantEvent;
    const p = Object.fromEntries(pass.metrics!.map(x => [x.key, x.value]));
    const lat = Math.PI / 6;
    expect(p.slantRange).toBeCloseTo(Math.sqrt(a * a + R * R - 2 * a * R * Math.cos(lat)), 3);
    expect(p.groundTrack).toBeCloseTo(R * lat, 3);
    expect(p.targetHeight).toBeCloseTo(a - R, 3);
    // Ground-track metric: the minimum is where the subpoint is nearest.
    const byTrack = (events(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: T }, step: 120, params: { site: off, metric: 'ground-track' } }))[0]) as InstantEvent;
    expect(byTrack.et / T).toBeCloseTo(0.25, 5);
    expect(byTrack.metrics![0]).toMatchObject({ key: 'groundTrack' });
  });

  it('returns refined threshold windows with duration and minimum range, and the absolute minimum', async () => {
    const u = orbiting();
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    const threshold = 1500;
    const windows = events(await search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 2 * T }, step: 60, params: { site: s, relation: '<', distanceKm: threshold } })) as IntervalEvent[];
    expect(windows).toHaveLength(2);
    // |site − craft|² = a² + R² − 2aR cos θ = threshold² at the window edges.
    const theta = Math.acos((a * a + R * R - threshold * threshold) / (2 * a * R));
    expect(windows[0].start).toBeCloseTo(T / 4 - theta / (2 * Math.PI) * T, 1);
    expect(windows[0].end).toBeCloseTo(T / 4 + theta / (2 * Math.PI) * T, 1);
    const m = Object.fromEntries(windows[0].metrics!.map(x => [x.key, x.value]));
    expect(m.minRange).toBeCloseTo(a - R, 3);
    expect(m.duration).toBeCloseTo(theta / Math.PI * T, 0);
    const deepest = events(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 2 * T }, step: 60, params: { site: s, scope: 'global' } }));
    expect(deepest).toHaveLength(1);
    const none = await search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: T }, step: 60, params: { site: s, relation: '<', distanceKm: 500 } });
    expect(none.ok && none.events).toEqual([]);
    expect(none.ok && none.hint).toMatch(/1,000 km|1000 km/);
  });

  it('keeps disjoint coverage apart and reports the gap', async () => {
    const u = orbiting(et => et < 1.1 * T || et > 2 * T);
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    const result = await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 3 * T }, step: 120, params: { site: s } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.events as InstantEvent[]).map(e => e.et / T)).toEqual([0.25, 2.25].map(x => expect.closeTo(x, 5)));
    expect(result.faults?.[0]).toMatchObject({ code: 'unavailable' });
    expect(result.faults![0].window!.start / T).toBeCloseTo(1.1, 3);
    expect(result.faults![0].window!.end / T).toBeCloseTo(2, 3);
  });

  it('never bridges a gap shorter than the step that refinement runs into', async () => {
    // 20 s without coverage just after the first pass's peak (T/4 = 1800 s), between the 1800 and 1920 s samples.
    const u = orbiting(et => !(et > 1810 && et < 1830));
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    const range = await search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 2 * T }, step: 120, params: { site: s, relation: '<', distanceKm: 1500 } });
    expect(range.ok).toBe(true);
    if (!range.ok) return;
    const windows = range.events as IntervalEvent[];
    // The first pass is split at the unresolved step, not reported as one window through it.
    expect(windows[0].state).toBe('ends-at-gap');
    expect(windows[0].end).toBe(1800);
    expect(windows[1].state).toBe('starts-at-gap');
    expect(windows[1].start).toBe(1920);
    expect(windows).toHaveLength(3);
    expect(range.faults).toEqual([expect.objectContaining({ code: 'unavailable', window: { start: 1800, end: 1920 } })]);
    expect(range.faults![0].message).toMatch(/No SPK coverage.*refining/);

    const best = await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 2 * T }, step: 120, params: { site: s, scope: 'global' } });
    expect(best.ok && best.events).toEqual([expect.objectContaining({ state: 'best-over-coverage', label: expect.stringContaining('best over searched coverage') })]);
    expect(best.ok && (best.events[0] as InstantEvent).et / T).toBeCloseTo(1.25, 5);
  });

  it('finds the instants at exactly a distance, at the edges of the within windows, with direction', async () => {
    const u = orbiting();
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    const q = (relation: string) => search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 2 * T }, step: 120, params: { site: s, relation, distanceKm: 1500 } });
    const within = events(await q('<')) as IntervalEvent[];
    const exactly = events(await q('=')) as InstantEvent[];
    expect(exactly).toHaveLength(2 * within.length);
    exactly.forEach((e, i) => {
      const w = within[Math.floor(i / 2)];
      expect(e.temporality).toBe('instant');
      expect(e.et).toBeCloseTo(i % 2 ? w.end : w.start, 1);
      expect(e.state).toBe(i % 2 ? 'receding' : 'approaching');
      const m = Object.fromEntries(e.metrics!.map(x => [x.key, x.value]));
      expect(m.threshold).toBe(1500);
      expect(m.slantRange).toBeCloseTo(1500, 2);
    });
    expect(exactly[0].label).toMatch(/Craft at 1,?500(\.0+)? km of /);
  });

  it('tells "no matches where searched" from "could not search" when nothing matches', async () => {
    const s = surfaceSiteFromCoordinates(orbiting().getBody('Rock')!, 0, 90, 0)!;
    const q = (u: Universe) => search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: T }, step: 120, params: { site: s, relation: '<', distanceKm: 10 } });
    // Half the window has no coverage and the rest never comes within 10 km: an answer, with what was not searched.
    const partial = await q(orbiting(et => et < T / 2));
    expect(partial).toMatchObject({ ok: true, events: [], faults: [{ code: 'unavailable', window: { start: expect.any(Number), end: T } }] });
    // No coverage at all: the search could not be made.
    expect(await q(orbiting(() => false))).toMatchObject({ ok: false, fault: { code: 'unavailable' } });
  });

  it('rejects a missing site and an unsupported ground-track shape, and stops when cancelled', async () => {
    const u = orbiting();
    expect(await search(u, { kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: T }, params: { relation: '<', distanceKm: 10 } }))
      .toMatchObject({ ok: false, fault: { code: 'invalid-params' } });
    const triaxial = new Body({ name: 'Tri', radii: [10, 8, 6], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') });
    u.addBody(triaxial);
    const tri = surfaceSiteFromCoordinates(triaxial, 0, 0, 0)!;
    expect(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: T }, params: { site: tri, metric: 'ground-track' } }))
      .toMatchObject({ ok: false, fault: { code: 'unavailable', message: expect.stringContaining('triaxial') } });
    const s = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 90, 0)!;
    expect(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: T }, params: { site: s } }, { aborted: true }))
      .toMatchObject({ ok: false, fault: { message: 'Search cancelled.' } });
  });

  it('measures from the rotating site, not the body center', async () => {
    // Target fixed in space on +X; the site rotates under it: closest when the site faces +X.
    const u = rotatingWithSun();
    u.addBody(new Body({ name: 'Beacon', trajectory: new FixedPointTrajectory([5000, 0, 0]) }));
    const s = site(u, 0, 90);
    const found = events(await search(u, { kind: 'site-closest-approach', bodies: { target: 'Beacon' }, window: { start: 0, end: P }, step: 600, params: { site: s } })) as InstantEvent[];
    // Longitude 90°E faces +X at 18 h into the prograde day (the subsolar longitude runs west).
    expect(found).toHaveLength(1);
    expect(found[0].et).toBeCloseTo(3 * P / 4, 0);
    expect(found[0].metrics![0].value).toBeCloseTo(4000, 3);
  });
});

describe('scalar extrema', () => {
  it('finds every local minimum and the window edges on request', async () => {
    const s = await surveyScalar(et => Math.cos(et), { window: { start: 0.5, end: 20 }, step: 0.4, toleranceS: 1e-9 });
    const minima = await findExtrema(s, 'min');
    expect(minima.map(m => m.et)).toEqual([Math.PI, 3 * Math.PI, 5 * Math.PI].map(x => expect.closeTo(x, 6)));
    expect((await findExtrema(s, 'min', true)).some(m => m.boundary === 'window')).toBe(true);
  });
});
