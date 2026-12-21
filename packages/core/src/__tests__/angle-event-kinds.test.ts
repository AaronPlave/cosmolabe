import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { kernelArrayBuffer, SPICE_TEST_KERNELS } from './_harness/kernels.js';
import {
  EventSearch,
  angleBetween,
  builtinEventKinds,
  isIntervalEvent,
  type EventQuery,
  type GeometryEvent,
  type GeometryFinderProvider,
} from '../geometry/events/index.js';

/**
 * Angular separation and phase angle, searched end to end against real CSPICE
 * and checked against direct CSPICE evaluations at the epochs the search
 * reports: GFSEP windows for separation, and `phaseq` for phase angle.
 *
 * Kernels: DE425s (Earth, Moon, Sun, Mars, 2024–2025) and the committed
 * Cassini Saturn Orbit Insertion fixtures (2004-07-01, 00:00–06:00).
 */

const FIXTURES = join(__dirname, '../../../../kernels/fixtures');
const DEG = Math.PI / 180;
/** Documented boundary tolerance: the searched angle at a reported boundary. */
const BOUNDARY_TOLERANCE_DEG = 1e-5;

type Abcorr = Parameters<HeritageSpice['spkpos']>[3];

let spice: HeritageSpice;
let search: EventSearch;

/** The viewer's provider shape, over the real adapter. */
function provider(s: HeritageSpice): GeometryFinderProvider {
  return {
    gfdist: (target, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      s.gfdist(target, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfsep: (t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      s.gfsep(t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfpa: (target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      s.gfpa(target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfoclt: (occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, cnfine) =>
      s.gfoclt(occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, cnfine),
    gfposc: (target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine) =>
      s.gfposc(target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine),
    range: (target, abcorr, observer, et) => s.vnorm(s.spkpos(target, et, 'J2000', abcorr as Abcorr, observer).position),
    angle: (m, et) => (m.quantity === 'phase'
      ? s.phaseq(et, m.target, m.illuminator, m.observer, m.abcorr as Abcorr)
      : separation(m.target, m.secondary, m.observer, m.abcorr, et)),
  };
}

/** Separation (deg) seen from `observer`, from two direct `spkpos` directions. */
function separation(a: string, b: string, observer: string, abcorr: string, et: number): number {
  return angleBetween(
    spice.spkpos(a, et, 'J2000', abcorr as Abcorr, observer).position,
    spice.spkpos(b, et, 'J2000', abcorr as Abcorr, observer).position,
  );
}
const sepDeg = (a: string, b: string, observer: string, abcorr: string, et: number) => separation(a, b, observer, abcorr, et) / DEG;
const phaseDeg = (target: string, observer: string, abcorr: string, et: number, illuminator = 'SUN') =>
  spice.phaseq(et, target, illuminator, observer, abcorr as Abcorr) / DEG;

async function events(query: Omit<EventQuery, 'id'>): Promise<GeometryEvent[]> {
  const result = await search.run({ id: 'q', ...query });
  if (!result.ok) throw new Error(result.fault.message);
  return result.events;
}

const metric = (e: GeometryEvent, key: string) => e.metrics?.find((m) => m.key === key)?.value;

/** Dense-sampled extreme of `f` over [start, end]. */
function sampled(f: (et: number) => number, start: number, end: number, n: number, pick: 'min' | 'max'): number {
  let best = pick === 'min' ? Infinity : -Infinity;
  for (let i = 0; i <= n; i++) {
    const v = f(start + ((end - start) * i) / n);
    best = pick === 'min' ? Math.min(best, v) : Math.max(best, v);
  }
  return best;
}

beforeAll(async () => {
  spice = await createHeritageSpice();
  const load = async (dir: string, name: string) =>
    spice.furnish({ type: 'buffer', data: kernelArrayBuffer(readFileSync(join(dir, name))), filename: name });
  await load(SPICE_TEST_KERNELS, 'naif0012.tls');
  await load(SPICE_TEST_KERNELS, 'pck00010.tpc');
  await load(SPICE_TEST_KERNELS, 'de425s.bsp');
  await load(FIXTURES, 'de440s-inner-cassini.bsp');
  await load(FIXTURES, 'cassini-soi.bsp');
  search = new EventSearch({ registry: builtinEventKinds(), provider: provider(spice) });
}, 30_000);

describe('angular separation (GFSEP)', () => {
  it('finds Moon–Sun windows from Earth whose boundaries sit on the threshold', async () => {
    const window = { start: spice.str2et('2024-01-01'), end: spice.str2et('2024-04-01') };
    const found = await events({
      kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MOON', secondary: 'SUN' },
      window, step: 3600, abcorr: 'LT+S', params: { relation: '<', angleDeg: 20 },
    });

    expect(found.length).toBe(3); // one per new moon
    for (const e of found) {
      if (!isIntervalEvent(e)) throw new Error('expected a window');
      // A swapped observer/target (Earth seen from the Moon) or a dropped
      // correction would put these boundaries somewhere else entirely.
      expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.start) - 20)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
      expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.end) - 20)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
      expect(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.start - 600)).toBeGreaterThan(20);
      expect(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.end + 600)).toBeGreaterThan(20);
      // The window's own number: how small the separation got inside it.
      const min = metric(e, 'minSeparation')!;
      expect(min).toBeLessThan(20);
      // The minimum carries its own epoch, which is where the separation is
      // that value — a seek target, not the window's middle.
      const at = e.metrics!.find((m) => m.key === 'minSeparation')!.et!;
      expect(at).toBeGreaterThan(e.start);
      expect(at).toBeLessThan(e.end);
      expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', at) - min)).toBeLessThan(1e-9);
      expect(Math.abs(at - (e.start + e.end) / 2)).toBeGreaterThan(60);
      expect(Math.abs(min - sampled((t) => sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', t), e.start, e.end, 400, 'min'))).toBeLessThan(0.01);
      expect(e.bodies).toEqual({ observer: 'EARTH', target: 'MOON', secondary: 'SUN' });
      expect(e.primaryRole).toBe('target');
    }
    expect(Math.abs(sepDeg('EARTH', 'SUN', 'MOON', 'LT+S', (found[0] as { start: number }).start) - 20)).toBeGreaterThan(1);
  });

  it('resolves a threshold a hair from 180° around the March 2024 full moon', async () => {
    const window = { start: spice.str2et('2024-03-15'), end: spice.str2et('2024-04-05') };
    const [max] = await events({
      kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MOON', secondary: 'SUN' },
      window, step: 3600, abcorr: 'NONE', params: { relation: 'ABSMAX' },
    });
    const peak = metric(max, 'separation')!;
    expect(peak).toBeGreaterThan(179);
    expect(Math.abs(peak - sampled((t) => sepDeg('MOON', 'SUN', 'EARTH', 'NONE', t), window.start, window.end, 3000, 'max'))).toBeLessThan(1e-3);

    const threshold = peak - 0.01;
    const found = await events({
      kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MOON', secondary: 'SUN' },
      window, step: 3600, abcorr: 'NONE', params: { relation: '>', angleDeg: threshold },
    });
    expect(found).toHaveLength(1);
    const e = found[0];
    if (!isIntervalEvent(e)) throw new Error('expected a window');
    expect(e.start).toBeLessThan((max as { et: number }).et);
    expect(e.end).toBeGreaterThan((max as { et: number }).et);
    expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'NONE', e.start) - threshold)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
    expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'NONE', e.end) - threshold)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
  });

  it('resolves a threshold a hair from 0° around the April 2024 solar eclipse', async () => {
    const window = { start: spice.str2et('2024-04-01'), end: spice.str2et('2024-04-15') };
    const [min] = await events({
      kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MOON', secondary: 'SUN' },
      window, step: 3600, abcorr: 'LT+S', params: { relation: 'LOCMIN' },
    });
    const low = metric(min, 'separation')!;
    expect(low).toBeLessThan(0.5);
    expect(min.state).toBe('minimum');

    const threshold = low + 0.01;
    const found = await events({
      kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MOON', secondary: 'SUN' },
      window, step: 3600, abcorr: 'LT+S', params: { relation: '<', angleDeg: threshold },
    });
    expect(found).toHaveLength(1);
    const e = found[0];
    if (!isIntervalEvent(e)) throw new Error('expected a window');
    expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.start) - threshold)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
    expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'LT+S', e.end) - threshold)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
  });

  it('reports threshold crossings as instants', async () => {
    const window = { start: spice.str2et('2004-07-01T00:00'), end: spice.str2et('2004-07-01T06:00') };
    const found = await events({
      kind: 'angular-separation', bodies: { observer: '-82', target: 'SUN', secondary: 'SATURN' },
      window, step: 300, abcorr: 'LT+S', params: { relation: '=', angleDeg: 28.6 },
    });
    expect(found).toHaveLength(2);
    for (const e of found) {
      expect(e.temporality).toBe('instant');
      expect(Math.abs(metric(e, 'separation')! - 28.6)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
    }
  });

  it('faults rather than returning an empty answer outside the loaded coverage', async () => {
    const result = await search.run({
      id: 'gap', kind: 'angular-separation', bodies: { observer: '-82', target: 'SUN', secondary: 'SATURN' },
      window: { start: spice.str2et('2010-01-01'), end: spice.str2et('2010-01-02') }, step: 300,
      abcorr: 'LT+S', params: { relation: '<', angleDeg: 28.6 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fault.code).toBe('provider-error');
  });
});

describe('phase angle (vertex at the target)', () => {
  it('matches phaseq exactly for a geometric search, and is not the angle at the observer', async () => {
    const window = { start: spice.str2et('2024-01-01'), end: spice.str2et('2024-03-01') };
    const found = await events({
      kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MOON' },
      window, step: 3600, abcorr: 'NONE', params: { relation: '<', angleDeg: 30 },
    });
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const e of found) {
      if (!isIntervalEvent(e)) throw new Error('expected a window');
      expect(e.bodies).toEqual({ observer: 'EARTH', target: 'MOON', illuminator: 'SUN' });
      for (const et of [e.start, e.end].filter((t) => t > window.start && t < window.end)) {
        expect(Math.abs(phaseDeg('MOON', 'EARTH', 'NONE', et) - 30)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
        // The Sun–Moon angle seen from Earth (vertex at the observer) is a
        // different quantity; a search on it would put the boundary elsewhere.
        expect(Math.abs(sepDeg('MOON', 'SUN', 'EARTH', 'NONE', et) - 30)).toBeGreaterThan(1);
      }
      expect(Math.abs(metric(e, 'minPhase')! - sampled((t) => phaseDeg('MOON', 'EARTH', 'NONE', t), e.start, e.end, 600, 'min'))).toBeLessThan(0.01);
    }
  });

  it('finds light-time and stellar-aberration corrected boundaries where phaseq says they are (GFPA)', async () => {
    const window = { start: spice.str2et('2024-01-01'), end: spice.str2et('2025-12-01') };
    const query = {
      kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MARS BARYCENTER' },
      window, step: 86_400, params: { relation: '<', angleDeg: 20 },
    } as const;
    const corrected = await events({ ...query, abcorr: 'LT+S' });
    const geometric = await events({ ...query, abcorr: 'NONE' });
    expect(corrected).toHaveLength(3);
    expect(geometric).toHaveLength(3);

    let checked = 0;
    corrected.forEach((e, i) => {
      if (!isIntervalEvent(e)) throw new Error('expected a window');
      const g = geometric[i];
      if (!isIntervalEvent(g)) throw new Error('expected a window');
      for (const [et, geo] of [[e.start, g.start], [e.end, g.end]]) {
        if (et === window.start || et === window.end) continue;
        checked++;
        expect(Math.abs(phaseDeg('MARS BARYCENTER', 'EARTH', 'LT+S', et) - 20)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
        // The convention matters at this distance: the geometric boundary is
        // minutes away, and the geometric phase at the corrected one is off.
        expect(Math.abs(et - geo)).toBeGreaterThan(60);
        expect(Math.abs(phaseDeg('MARS BARYCENTER', 'EARTH', 'NONE', et) - 20)).toBeGreaterThan(1e-3);
      }
    });
    expect(checked).toBe(4);
  });

  it('finds a corrected minimum near opposition', async () => {
    const window = { start: spice.str2et('2024-11-01'), end: spice.str2et('2025-03-01') };
    const found = await events({
      kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MARS BARYCENTER' },
      window, step: 86_400, abcorr: 'CN+S', params: { relation: 'LOCMIN' },
    });
    expect(found).toHaveLength(1);
    const e = found[0];
    if (isIntervalEvent(e)) throw new Error('expected an instant');
    const at = phaseDeg('MARS BARYCENTER', 'EARTH', 'CN+S', e.et);
    expect(Math.abs(metric(e, 'phase')! - at)).toBeLessThan(1e-9);
    expect(phaseDeg('MARS BARYCENTER', 'EARTH', 'CN+S', e.et - 600)).toBeGreaterThan(at);
    expect(phaseDeg('MARS BARYCENTER', 'EARTH', 'CN+S', e.et + 600)).toBeGreaterThan(at);
  });

  it('follows a spacecraft through a fast phase change (Cassini at Saturn Orbit Insertion)', async () => {
    const window = { start: spice.str2et('2004-07-01T00:00'), end: spice.str2et('2004-07-01T06:00') };
    const found = await events({
      kind: 'phase-angle', bodies: { observer: '-82', target: 'SATURN' },
      window, step: 300, abcorr: 'LT+S', params: { relation: '>', angleDeg: 90 },
    });
    expect(found).toHaveLength(1);
    const e = found[0];
    if (!isIntervalEvent(e)) throw new Error('expected a window');
    expect(Math.abs(phaseDeg('SATURN', '-82', 'LT+S', e.start) - 90)).toBeLessThan(BOUNDARY_TOLERANCE_DEG);
    expect(e.end).toBe(window.end);
    expect(metric(e, 'maxPhase')!).toBeGreaterThan(150);
  });

  it('rejects transmission corrections, which phaseq does not define', async () => {
    const result = await search.run({
      id: 'x', kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MOON' },
      window: { start: 0, end: 86_400 }, abcorr: 'XLT', params: { relation: '<', angleDeg: 30 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fault.code).toBe('invalid-params');
  });
});
