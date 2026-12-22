import { describe, expect, it } from 'vitest';
import { missionOverviewModel, overviewWindow } from '../mission-overview';

const base = { start: 0, end: 1000 };

describe('mission overview model (#344)', () => {
  it('draws phases as bands, labelled where they have room', () => {
    const m = missionOverviewModel({ ...base, phases: [
      { id: 'cruise', label: 'Cruise', start: 0, end: 600 },
      { id: 'soi', label: 'Saturn orbit insertion', start: 600, end: 605 },
    ], encounters: [], activityEts: [], observationEts: [] }, 500);
    expect(m.phases).toEqual([
      { id: 'cruise', label: 'Cruise', left: 0, right: 0.6, color: undefined, labelled: true },
      { id: 'soi', label: 'Saturn orbit insertion', left: 0.6, right: 0.605, color: undefined, labelled: false },
    ]);
  });

  it('labels the weightiest encounters that fit, ticks the rest', () => {
    const m = missionOverviewModel({ ...base, phases: [], activityEts: [], observationEts: [], encounters: [
      { id: 'a', label: 'Ta', et: 200, weight: 1 }, { id: 'b', label: 'Huygens', et: 210, weight: 5 }, { id: 'c', label: 'T95', et: 800 },
      // Too close to the end, where the extent's date sits: a tick only.
      { id: 'd', label: 'End', et: 990, weight: 9 },
    ] }, 500);
    expect(m.encounters.map(e => [e.id, e.labelled])).toEqual([['a', false], ['b', true], ['c', true], ['d', false]]);
  });

  it('bins density by pixels, scaled to the busiest bin', () => {
    const m = missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [10, 11, 12, 13, 500], observationEts: [] }, 30);
    expect(m.binCount).toBe(10);
    expect(m.activityCounts[0]).toBe(4);
    expect(m.activityCounts[5]).toBe(1);
    expect(m.activityDensity[0]).toBe(1);
    expect(m.activityDensity[5]).toBeCloseTo(0.5, 6);
    expect(m.observationDensity.every(d => d === 0)).toBe(true);
  });

  it('marks what a window-limited track has not queried, never as zero', () => {
    const provider = (id: string, queried: { start: number; end: number }[], failed = false) => ({ id, label: id, queried, known: null, failed });
    const m = missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [], observationEts: [], providers: [provider('A', [{ start: 200, end: 300 }])] }, 100);
    expect(m.notQueried).toEqual([{ left: 0, right: 0.2, missing: ['A'], failed: [], all: true }, { left: 0.3, right: 1, missing: ['A'], failed: [], all: true }]);
    // Two providers with disjoint windows: never their union.
    const two = missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [], observationEts: [],
      providers: [provider('A', [{ start: 200, end: 300 }]), provider('B', [{ start: 600, end: 700 }])] }, 100);
    expect(two.notQueried).toEqual([
      { left: 0, right: 0.2, missing: ['A', 'B'], failed: [], all: true },
      { left: 0.2, right: 0.3, missing: ['B'], failed: [], all: false },
      { left: 0.3, right: 0.6, missing: ['A', 'B'], failed: [], all: true },
      { left: 0.6, right: 0.7, missing: ['A'], failed: [], all: false },
      { left: 0.7, right: 1, missing: ['A', 'B'], failed: [], all: true },
    ]);
    // A failed provider has queried nothing, and its records over the span it
    // was asked for are a failure, not merely unasked.
    const failed = missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [], observationEts: [], providers: [provider('A', [{ start: 0, end: 1000 }], true)] }, 100);
    expect(failed.notQueried).toEqual([{ left: 0, right: 1, missing: ['A'], failed: ['A'], all: true }]);
    const part = missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [], observationEts: [], providers: [provider('A', [{ start: 200, end: 300 }], true)] }, 100);
    expect(part.notQueried).toEqual([
      { left: 0, right: 0.2, missing: ['A'], failed: [], all: true },
      { left: 0.2, right: 0.3, missing: ['A'], failed: ['A'], all: true },
      { left: 0.3, right: 1, missing: ['A'], failed: [], all: true },
    ]);
    expect(missionOverviewModel({ ...base, phases: [], encounters: [], activityEts: [], observationEts: [] }, 100).notQueried).toEqual([]);
  });
});

describe('overview window gestures', () => {
  const win = { start: 400, end: 500 };
  it('pans keeping the span, inside the mission', () => {
    expect(overviewWindow(base, win, { kind: 'pan', delta: 50 }, 2)).toEqual({ start: 450, end: 550 });
    expect(overviewWindow(base, win, { kind: 'pan', delta: 900 }, 2)).toEqual({ start: 900, end: 1000 });
  });
  it('resizes one edge, never below the narrowest window', () => {
    expect(overviewWindow(base, win, { kind: 'edge', edge: 'end', to: 700 }, 2)).toEqual({ start: 400, end: 700 });
    expect(overviewWindow(base, win, { kind: 'edge', edge: 'start', to: 499.5 }, 2)).toEqual({ start: 498, end: 500 });
  });
  it('centres on a click and frames a dragged range', () => {
    expect(overviewWindow(base, win, { kind: 'center', at: 100 }, 2)).toEqual({ start: 50, end: 150 });
    expect(overviewWindow(base, win, { kind: 'range', from: 300, to: 200 }, 2)).toEqual({ start: 200, end: 300 });
  });
});

describe('overview encounter labels (#344 browser pass)', () => {
  it('places labels at their own width, clear of each other and inside the strip', () => {
    const encounters = [
      { id: 'a', label: 'Jupiter flyby', et: 1, weight: 2 },
      { id: 'b', label: 'Enceladus E21 close flyby', et: 50, weight: 2 },
      { id: 'c', label: 'Titan T100', et: 52, weight: 1 },
      { id: 'd', label: 'Grand Finale', et: 99, weight: 2 },
    ];
    const model = missionOverviewModel({ start: 0, end: 100, phases: [], encounters, activityEts: [], observationEts: [], providers: null, recordExtent: null }, 600);
    const shown = model.encounters.filter(e => e.labelled);
    for (const e of shown) {
      const px = e.x * 600;
      expect(px - e.labelWidth / 2).toBeGreaterThanOrEqual(2);
      expect(px + e.labelWidth / 2).toBeLessThanOrEqual(600 - 2);
    }
    for (let i = 1; i < shown.length; i++) {
      const prev = shown[i - 1]!, cur = shown[i]!;
      expect(cur.x * 600 - cur.labelWidth / 2).toBeGreaterThanOrEqual(prev.x * 600 + prev.labelWidth / 2);
    }
    expect(shown.map(e => e.id)).toContain('b');
    // A label that would leave the strip is not drawn (the tick still is).
    expect(shown.map(e => e.id)).not.toContain('a');
  });
});
