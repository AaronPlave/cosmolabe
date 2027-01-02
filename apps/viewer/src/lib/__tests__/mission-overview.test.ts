import { describe, expect, it } from 'vitest';
import { isOverviewPhase, missionOverviewModel, overviewDensityEts, overviewMilestone, overviewWindow, OVERVIEW_WEIGHT } from '../mission-overview';

const base = { start: 0, end: 1000 };

describe('mission overview model (#344)', () => {
  it('draws phases as bands, labeled where they have room', () => {
    const m = missionOverviewModel({ ...base, phases: [
      { id: 'cruise', label: 'Cruise', start: 0, end: 600 },
      { id: 'soi', label: 'Saturn orbit insertion', start: 600, end: 605 },
    ], encounters: [], activityEts: [], observationEts: [] }, 500);
    expect(m.phases).toEqual([
      { id: 'cruise', label: 'Cruise', left: 0, right: 0.6, color: undefined, labelled: true },
      { id: 'soi', label: 'Saturn orbit insertion', left: 0.6, right: 0.605, color: undefined, labelled: false },
    ]);
  });

  it('labels the weightiest encounters that fit, ticks the rest, and runs edge labels inward', () => {
    const m = missionOverviewModel({ ...base, phases: [], activityEts: [], observationEts: [], encounters: [
      { id: 'a', label: 'Ta', et: 200, weight: 1 }, { id: 'b', label: 'Huygens probe release', short: 'Huygens', et: 210, weight: 5 }, { id: 'c', label: 'T95', et: 800 },
      // Near the ends: labeled, running inward rather than dropped.
      { id: 'd', label: 'End', et: 995, weight: 9 }, { id: 'l', label: 'Launch', et: 1, weight: 8 },
    ] }, 500);
    expect(m.encounters.map(e => [e.id, e.labelled, e.anchor])).toEqual([
      ['l', true, 'start'], ['a', false, 'center'], ['b', true, 'center'], ['c', true, 'center'], ['d', true, 'end'],
    ]);
    expect(m.encounters.find(e => e.id === 'b')).toMatchObject({ label: 'Huygens probe release', short: 'Huygens' });
  });

  it('keeps every record at a pixel as a member of its tick, heaviest first', () => {
    const m = missionOverviewModel({ ...base, phases: [], activityEts: [], observationEts: [], encounters: [
      { id: 'x', label: 'Search hit', et: 500.1, weight: 1 }, { id: 'y', label: 'Iapetus flyby', et: 500, weight: 4 }, { id: 'z', label: 'Other', et: 500.2, weight: 2 },
    ] }, 100);
    expect(m.encounters).toHaveLength(1);
    expect(m.encounters[0]).toMatchObject({ id: 'y', label: 'Iapetus flyby', members: ['Iapetus flyby', 'Other', 'Search hit'] });
    // Several records share it: activating it chooses none of them (#344 Dec 30).
    expect(m.encounters[0]!.recordId).toBeNull();
  });

  it('names the one record of a tick that is one record, so activating it selects that record', () => {
    const m = missionOverviewModel({ ...base, phases: [], activityEts: [], observationEts: [], encounters: [
      { id: 'activity:flyby', label: 'Titan flyby', et: 300, weight: 4 }, { id: 'event:ca', label: 'Closest approach', et: 700, weight: 1 },
    ] }, 100);
    expect(m.encounters.map(t => t.recordId)).toEqual(['activity:flyby', 'event:ca']);
  });

  it('chooses milestones by the overview policy', () => {
    const act = (over: object) => ({ id: 'a', name: 'A', kind: 'flyby', temporality: 'instant' as const, start: 10, end: 10, ...over });
    expect(isOverviewPhase({ kind: 'phase', temporality: 'interval' })).toBe(true);
    expect(isOverviewPhase({ kind: 'phase', temporality: 'instant' })).toBe(false);
    expect(overviewMilestone(act({ kind: 'phase', temporality: 'interval', end: 500 }), 1000)).toBeNull();
    expect(overviewMilestone(act({ kind: 'phase' }), 1000)).toMatchObject({ weight: OVERVIEW_WEIGHT.activity });
    // Hidden from the summary: out of the overview too, unless the catalog says otherwise.
    expect(overviewMilestone(act({ showInSummary: false }), 1000)).toBeNull();
    expect(overviewMilestone(act({ showInSummary: false, overview: { priority: 'landmark' } }), 1000)).toMatchObject({ weight: OVERVIEW_WEIGHT.landmark });
    expect(overviewMilestone(act({ overview: { priority: 'major', shortLabel: 'Iapetus' } }), 1000)).toEqual({ id: 'activity:a', label: 'A', et: 10, weight: OVERVIEW_WEIGHT.major, short: 'Iapetus' });
    expect(overviewMilestone(act({ outcome: { status: 'failed' } }), 1000)).toMatchObject({ weight: OVERVIEW_WEIGHT.failed });
    // A long interval is not a milestone unless the catalog names it one.
    expect(overviewMilestone(act({ kind: 'other', temporality: 'interval', end: 400 }), 1000)).toBeNull();
    expect(OVERVIEW_WEIGHT.event).toBeLessThan(OVERVIEW_WEIGHT.activity);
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
  it('centers on a click and frames a dragged range', () => {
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
    // The label's box, by which way it runs from its tick.
    const box = (e: (typeof shown)[number]) => {
      const px = e.x * 600, w = e.labelWidth;
      return e.anchor === 'start' ? [px - 2, px - 2 + w] : e.anchor === 'end' ? [px + 2 - w, px + 2] : [px - w / 2, px + w / 2];
    };
    for (const e of shown) {
      const [from, to] = box(e);
      expect(from).toBeGreaterThanOrEqual(-2);
      expect(to).toBeLessThanOrEqual(600 + 2);
    }
    for (let i = 1; i < shown.length; i++) expect(box(shown[i]!)[0]).toBeGreaterThanOrEqual(box(shown[i - 1]!)[1]);
    expect(shown.map(e => e.id)).toContain('b');
    // A label at either end runs inward instead of being dropped.
    expect(shown.find(e => e.id === 'a')?.anchor).toBe('start');
    expect(shown.find(e => e.id === 'd')?.anchor).toBe('end');
  });
});

describe('overview summary honors showInSummary (#344 Jan 2)', () => {
  const span = 1000;
  const act = (id: string, start: number, end: number, extra: Record<string, unknown> = {}) =>
    ({ id, name: id, kind: 'other', temporality: start === end ? 'instant' as const : 'interval' as const, start, end, ...extra });
  it('leaves hidden instants and intervals out of the density, keeps ordinary activities in it', () => {
    const list = [
      act('hidden-instant', 100, 100, { showInSummary: false }),          // a trajectory discontinuity
      act('hidden-interval', 200, 600, { showInSummary: false }),         // a source interval
      act('ordinary', 300, 500),                                           // an ordinary long activity
    ];
    expect(overviewDensityEts(list, span)).toEqual([300]);
  });
  it('keeps phase bands and milestones out of the density, with a curated priority overriding showInSummary', () => {
    const list = [
      act('phase', 0, 800, { kind: 'phase' }),
      act('flyby', 400, 400),                                              // a short record: a milestone
      act('curated', 700, 700, { showInSummary: false, overview: { priority: 'landmark' } }),
    ];
    expect(overviewDensityEts(list, span)).toEqual([]);
    expect(isOverviewPhase(list[0]!)).toBe(true);
    expect(overviewMilestone(list[1]!, span)).not.toBeNull();
    expect(overviewMilestone(list[2]!, span)?.weight).toBe(OVERVIEW_WEIGHT.landmark);
  });
  it('gives an empty density for a summary with nothing to show', () => {
    expect(overviewDensityEts([act('a', 0, 900, { showInSummary: false }), act('b', 5, 5, { showInSummary: false })], span)).toEqual([]);
    expect(overviewDensityEts([], span)).toEqual([]);
  });
});
