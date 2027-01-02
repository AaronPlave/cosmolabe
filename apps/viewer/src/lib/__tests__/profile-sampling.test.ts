import { describe, expect, it } from 'vitest';
import {
  PROFILE_QUANTITIES,
  plotBounds,
  profilePath,
  pendingRuns,
  profileAnnotations,
  profileTickMarks,
  profileQuantity,
  quantityAt,
  sampleCountFor,
  seriesValueAt,
  eventRelevantToProfile,
  sampleProfile,
  formatRangeRate,
  gridValues,
  type PositionOf,
} from '../profile-sampling';
import { snapFraction } from '../scrubber-math';

/**
 * A kernel-free two-body scene: the target moves along +x at 1 km/s through a
 * closest approach of 100 km at et = 0; the Sun sits far off along +y. This is
 * the point of the profile sampler — plain positions, no SPICE.
 */
const positionOf: PositionOf = (body, et) => {
  if (body === 'Probe') return [0, 0, 0];
  if (body === 'Rock') return [et, 100, 0];
  if (body === 'Sun') return [0, 1e8, 0];
  return [NaN, NaN, NaN];
};
const bodies = { observer: 'Probe', target: 'Rock' };
const spec = (id: string) => profileQuantity(id)!;

describe('profile quantities', () => {
  it('starts from the four quantities the ruler had, plus site elevation (#217), under shared-model ids, each with a unit', () => {
    expect(PROFILE_QUANTITIES.map((q) => q.id)).toEqual(['range', 'relative-speed', 'range-rate', 'phase-angle', 'site-elevation']);
    expect(PROFILE_QUANTITIES.map((q) => q.unit)).toEqual(['km', 'km/s', 'km/s', '°', '°']);
  });

  it('computes range, speed, range rate and phase angle from positions alone', () => {
    expect(quantityAt('range', bodies, 0, positionOf)).toBeCloseTo(100);
    expect(quantityAt('range', bodies, 100, positionOf)).toBeCloseTo(Math.hypot(100, 100));
    expect(quantityAt('relative-speed', bodies, 50, positionOf)).toBeCloseTo(1);
    // Closing before the approach, opening after, zero at it.
    expect(quantityAt('range-rate', bodies, -100, positionOf)!).toBeLessThan(0);
    expect(quantityAt('range-rate', bodies, 0, positionOf)).toBeCloseTo(0);
    expect(quantityAt('range-rate', bodies, 100, positionOf)!).toBeGreaterThan(0);
    // At et = 0 the Sun and the observer are on opposite sides of the target.
    expect(quantityAt('phase-angle', bodies, 0, positionOf)).toBeCloseTo(180, 3);
  });

  it('reports a gap rather than a number where a body has no state', () => {
    expect(quantityAt('range', { observer: 'Probe', target: 'Nowhere' }, 0, positionOf)).toBeNull();
    expect(quantityAt('range', { observer: 'Probe', target: 'Probe' }, 0, positionOf)).toBeNull();
    expect(quantityAt('phase-angle', { ...bodies, illuminator: 'Nowhere' }, 0, positionOf)).toBeNull();
  });

  it('signs range rate so closing reads as negative', () => {
    expect(formatRangeRate(-0.5)).toBe('−500.0 m/s');
    expect(formatRangeRate(2)).toBe('+2.00 km/s');
  });
});

describe('profile sampling', () => {
  it('samples evenly across the window with the minimum where the approach is', () => {
    const series = sampleProfile(spec('range'), bodies, { start: -1000, end: 1000 }, 201, positionOf);
    expect(series.ets).toHaveLength(201);
    expect(series.ets[0]).toBe(-1000);
    expect(series.ets[200]).toBe(1000);
    const values = series.values as number[];
    expect(values.indexOf(Math.min(...values))).toBe(100);
    expect(series.min).toBeCloseTo(100);
  });

  it('leaves instants outside the profile’s own window as gaps, and breaks the trace there', () => {
    const series = sampleProfile(spec('range'), bodies, { start: 0, end: 100 }, 11, positionOf, { start: 0, end: 50 });
    expect(series.values.slice(6).every((v) => v === null)).toBe(true);
    const gappy = { ets: [0, 1, 2, 3], values: [1, null, 2, 3], min: 0, max: 3 };
    expect(profilePath(gappy, 30, 10).match(/M/g)).toHaveLength(2);
  });

  it('keeps range rate symmetric about zero and gives a flat trace a span', () => {
    expect(plotBounds([-1, 3], true)).toEqual({ min: -3, max: 3 });
    const flat = plotBounds([5, 5], false);
    expect(flat.max).toBeGreaterThan(flat.min);
    expect(plotBounds([null, null], false)).toEqual({ min: 0, max: 0 });
  });

  it('gives an expanded row three gridlines, and none for a trace with no span', () => {
    expect(gridValues({ min: 10, max: 30 })).toEqual([30, 20, 10]);
    expect(gridValues({ min: -5, max: 5 })).toEqual([5, 0, -5]);
    expect(gridValues({ min: 0, max: 0 })).toEqual([]);
  });

  it('scales display density with the pixels available, within bounds', () => {
    expect(sampleCountFor(10)).toBe(48);
    expect(sampleCountFor(600)).toBe(600);
    expect(sampleCountFor(5000)).toBe(1600);
  });

  it('places the cursor on the drawn line, interpolating between samples, not at the exact value', () => {
    const series = { ets: [0, 10, 20], values: [0, 100, null] };
    expect(seriesValueAt(series, 5)).toBe(50);
    expect(seriesValueAt(series, 10)).toBe(100);
    expect(seriesValueAt(series, 15)).toBeNull();
    expect(seriesValueAt(series, 25)).toBeNull();
  });

  it('annotates a profile by default only with events between its own bodies', () => {
    const pair = { observer: 'Europa Clipper', target: 'Io' };
    expect(eventRelevantToProfile({ observer: 'Europa Clipper', target: 'Io' }, pair)).toBe(true);
    expect(eventRelevantToProfile({ observer: 'Io', target: 'europa clipper' }, pair)).toBe(true);
    expect(eventRelevantToProfile({ observer: 'Europa Clipper', target: 'Europa' }, pair)).toBe(false);
    expect(eventRelevantToProfile({ front: 'Io', back: 'Jupiter', observer: 'Europa Clipper' }, pair)).toBe(true);
  });
});

describe('timeline event snapping', () => {
  const candidates = [{ fraction: 0.5, id: 'ca' }, { fraction: 0.52, id: 'other' }];

  it('snaps only within a few pixels, to the nearest candidate', () => {
    expect(snapFraction(0.503, candidates, 1000)?.id).toBe('ca');
    expect(snapFraction(0.518, candidates, 1000)?.id).toBe('other');
    expect(snapFraction(0.51, candidates, 1000)).toBeNull();
    expect(snapFraction(0.5, candidates, 0)).toBeNull();
  });
});

it('native timeline samples mark sampled-source endpoints and interior gaps missing', async () => {
  const { Universe, Body, InterpolatedStatesTrajectory, FixedPointTrajectory } = await import('@cosmolabe/core');
  const u = new Universe();
  u.addBody(new Body({ name: 'Origin', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
  u.addBody(new Body({ name: 'Sampled', trajectory: new InterpolatedStatesTrajectory(
    [0, 10, 20, 30].map(et => ({ et, position: [100 + et, 0, 0], velocity: [1, 0, 0] })),
    { coverage: [{ start: 0, end: 10 }, { start: 20, end: 30 }] }), parentName: 'Origin' }));
  const result = sampleProfile(spec('range'), { observer: 'Origin', target: 'Sampled' }, { start: -5, end: 35 }, 9,
    (name, et) => u.absolutePositionOf(name, et));
  expect(result.values).toEqual([null, 100, 105, 110, null, 120, 125, 130, null]);
  expect(quantityAt('range-rate', { observer: 'Origin', target: 'Sampled' }, 0, (name, et) => u.absolutePositionOf(name, et))).toBeNull();
});

describe('pendingRuns', () => {
  const ets = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const xOf = (t: number) => t / 10;
  it('draws each run of pending samples, widened half a step, apart from computed samples', () => {
    const pending = ets.map(t => t >= 3 && t <= 5);
    expect(pendingRuns(ets, pending, xOf)).toEqual([{ from: 0.25, to: 0.55 }]);
  });
  it('keeps separate runs separate and clamps at the edges', () => {
    const pending = ets.map(t => t === 0 || t === 10 || t === 6);
    const runs = pendingRuns(ets, pending, xOf);
    expect(runs.map(r => [r.from, r.to].map(v => Math.round(v * 100) / 100))).toEqual([[0, 0.05], [0.55, 0.65], [0.95, 1]]);
  });
  it('is empty when nothing is pending, so settled gaps are never drawn as pending', () => {
    expect(pendingRuns(ets, ets.map(() => false), xOf)).toEqual([]);
  });
});

describe('profileAnnotations', () => {
  const ev = (id: string, a: string, b: string, extra: Partial<{ selected: boolean; previewed: boolean }> = {}) =>
    ({ id, participants: { observer: a, target: b }, selected: false, previewed: false, ...extra });
  const bodies = { observer: 'Cassini', target: 'Titan' };
  // A dense cluster: three records at nearly the same time, one related.
  const dense = [ev('enceladus', 'Cassini', 'Enceladus'), ev('titan', 'cassini', 'TITAN'), ev('rhea', 'Cassini', 'Rhea')];
  it('keeps a related record that would have clustered with unrelated ones', () => {
    expect(profileAnnotations(dense, bodies, 'related').map(e => e.id)).toEqual(['titan']);
  });
  it('always keeps a selected or previewed record in Related', () => {
    const list = [...dense.slice(0, 1), ev('rhea', 'Cassini', 'Rhea', { selected: true }), ev('mimas', 'Cassini', 'Mimas', { previewed: true })];
    expect(profileAnnotations(list, bodies, 'related').map(e => e.id)).toEqual(['rhea', 'mimas']);
  });
  it('draws every record in All and none in None', () => {
    expect(profileAnnotations(dense, bodies, 'all')).toHaveLength(3);
    expect(profileAnnotations(dense, bodies, 'none')).toEqual([]);
  });
  it('shows only selected or previewed records when the profile has no two bodies yet', () => {
    expect(profileAnnotations(dense, null, 'related')).toEqual([]);
  });
});

describe('profileTickMarks', () => {
  const tick = (id: string, f: number, extra: Partial<{ selected: boolean; previewed: boolean }> = {}) =>
    ({ id, fraction: f, endFraction: f, selected: false, previewed: false, ...extra });
  it('folds thousands of events the plot cannot tell apart into density marks', () => {
    const many = Array.from({ length: 5000 }, (_, i) => tick(`e${i}`, i / 5000));
    const marks = profileTickMarks(many, 800);
    expect(marks.length).toBeLessThan(800);
    expect(marks.reduce((n, m) => n + (m.kind === 'one' ? 1 : m.items.length), 0)).toBe(5000);
  });
  it('keeps a selected or previewed event its own mark inside a dense stretch', () => {
    const dense = [tick('a', 0.5), tick('b', 0.5001, { selected: true }), tick('c', 0.5002), tick('d', 0.5003, { previewed: true })];
    const singles = profileTickMarks(dense, 800).flatMap(m => (m.kind === 'one' ? [m.item.id] : []));
    expect(singles).toEqual(expect.arrayContaining(['b', 'd']));
  });
});
