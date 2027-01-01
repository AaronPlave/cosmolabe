// Coverage as metadata (#344): where a model has data, from what it declares
// or holds, without evaluating state.
import { describe, expect, it, vi } from 'vitest';
import {
  HostDataAdapter, InterpolatedStatesTrajectory, MissionStateManager, Universe, archiveSpans, overlayUsable, subtractCoverage, usableSpans,
  SpiceRotation, isAnalyticFrame, setKernelArchive, StateUnavailableError, type CatalogJson, type MissionStateSink, type PositionConvention, type SpiceInstance,
} from '../index.js';

const adapter = new HostDataAdapter('test-host');
const POS: PositionConvention = { timeScale: 'TDB', frame: 'J2000', center: 'Earth', positionUnits: 'km', velocityUnits: 'km/s', maxSampleSpacing: 120 };
const prov = (classification: 'reconstructed' | 'planned') => ({ id: `p-${classification}`, kind: 'trajectory' as const, classification });
const batch = (start: number, end: number, step = 60) => {
  const samples = [];
  for (let t = start; t <= end; t += step) samples.push({ t, position: [7000 + t, 0, 0], velocity: [1, 0, 0] });
  return { window: { start, end }, samples };
};

describe('coverage inventory helpers', () => {
  it('merges intervals into usable spans', () => {
    expect(usableSpans([{ start: 5, end: 9 }, { start: 0, end: 6 }, { start: 20, end: 30 }]).map(s => [s.start, s.end])).toEqual([[0, 9], [20, 30]]);
  });
  it('fills a base\'s unusable time with a fallback\'s usable spans', () => {
    const out = overlayUsable(
      [{ start: 0, end: 10, state: 'usable', sourceId: 'a' }, { start: 10, end: 20, state: 'not-loaded', sourceId: 'a' }],
      [{ start: 5, end: 30, state: 'usable', sourceId: 'b' }],
    );
    expect(out.map(s => [s.start, s.end, s.state, s.sourceId])).toEqual([[0, 10, 'usable', 'a'], [10, 30, 'usable', 'b']]);
  });
});

describe('model inventories', () => {
  it('interpolated records declare their own coverage, gaps included', () => {
    const records = [0, 60, 120, 1000, 1060].map(et => ({ et, position: [0, 0, 0] as [number, number, number], velocity: [0, 0, 0] as [number, number, number] }));
    const t = new InterpolatedStatesTrajectory(records, { coverage: [{ start: 0, end: 120 }, { start: 1000, end: 1060 }] });
    const inv = t.coverageInventory();
    expect(inv.basis).toBe('complete');
    expect(inv.spans.map(s => [s.start, s.end])).toEqual([[0, 120], [1000, 1060]]);
  });

  it('a mission-state source reports usable runs with classification, not-loaded declared time and stale feeds, without evaluating', () => {
    let now = 0;
    const m = new MissionStateManager({ now: () => now });
    const u = new Universe(undefined, { trajectoryFactories: m.trajectoryFactories, rotationFactories: m.rotationFactories });
    u.loadCatalog({ name: 't', items: [
      { name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
      { name: 'SC-1', center: 'Earth', trajectory: { type: 'MissionState', source: 'sc1' } },
    ] } as unknown as CatalogJson);
    m.bind(u);
    let sink!: MissionStateSink;
    m.addSource({ id: 'sc1', position: POS, staleAfterMs: 1000, subscribe: (s) => { sink = s; return () => {}; } });
    sink.push('position', adapter.supply(batch(0, 600), prov('reconstructed')));
    sink.push('position', adapter.supply(batch(900, 1200), prov('planned')));
    const evaluate = vi.spyOn(m, 'evaluatePosition');
    const inv = u.coverageInventory('SC-1').position!;
    expect(evaluate).not.toHaveBeenCalled();
    const usable = inv.spans.filter(s => s.state === 'usable');
    expect(usable.map(s => [s.start, s.end, s.classification])).toEqual([[0, 600, 'reconstructed'], [900, 1200, 'planned']]);
    // The same revision while nothing changes; a new one after a push.
    expect(u.coverageInventory('SC-1').position!.revision).toBe(inv.revision);
    sink.push('position', adapter.supply(batch(1200, 1260), prov('planned')));
    expect(u.coverageInventory('SC-1').position!.revision).not.toBe(inv.revision);
    // Quiet for longer than staleAfterMs: a new revision (no stale span without declared coverage past the last sample).
    now = 5000;
    expect(u.coverageInventory('SC-1').position!.revision).not.toBe(inv.revision);
  });

  it('an analytic model says so; a model with no inventory reports continuous, never a gap', () => {
    const u = new Universe();
    u.loadCatalog({ name: 't', items: [{ name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } }] } as unknown as CatalogJson);
    // A fixed point evaluates at any time: analytic, not missing archive data.
    expect(u.coverageInventory('Earth').position!.basis).toBe('analytic');
    expect(u.coverageInventory('Nope').position).toBeNull();
  });

  it('tells held, requested and not-requested archive data apart', () => {
    const spans = archiveSpans([{ start: 0, end: 10 }], [{ start: 0, end: 100 }], [{ start: 20, end: 30 }], { sourceId: 's' });
    expect(spans.map(s => [s.start, s.end, s.state])).toEqual([[0, 10, 'usable'], [10, 20, 'not-loaded'], [20, 30, 'loading'], [30, 100, 'not-loaded']]);
    // No request out: nothing reads as loading.
    expect(archiveSpans([], [{ start: 0, end: 5 }], undefined, {}).map(s => s.state)).toEqual(['not-loaded']);
  });

  it('lets the index decide where it covers, as the exact answer does', () => {
    // The pool holds 0–50 from another file, but the index's own file for 0–50 is
    // still on its way (or not asked for): the spans follow the index, not the pool.
    const held = [{ start: 0, end: 50 }];
    const indexed = [{ start: 0, end: 100 }];
    const pending = (et: number) => (et < 50 ? 'pending' as const : 'failed' as const);
    expect(archiveSpans(held, indexed, [{ start: 0, end: 50 }], {}, { readinessAt: pending }).map(s => [s.start, s.end, s.state]))
      .toEqual([[0, 50, 'loading'], [50, 100, 'failed']]);
    const absent = () => 'absent' as const;
    expect(archiveSpans(held, indexed, undefined, {}, { readinessAt: absent }).map(s => s.state)).toEqual(['not-loaded']);
    const resident = () => 'resident' as const;
    expect(archiveSpans(held, indexed, undefined, {}, { readinessAt: resident }).map(s => [s.start, s.end, s.state])).toEqual([[0, 50, 'usable'], [50, 100, 'not-loaded']]);
  });

  it('keeps a kernel boundary that falls inside one union window', () => {
    // A loaded file over [0, 100] and an absent file over [40, 60] that also
    // covers that stretch: only [40, 60] is not loaded, not the whole window.
    const files = [{ start: 0, end: 100, r: 'resident' as const }, { start: 40, end: 60, r: 'absent' as const }];
    const index = {
      readinessAt: (et: number) => (files.some(f => f.r === 'absent' && et >= f.start && et <= f.end) ? 'absent' as const : 'resident' as const),
      boundaries: () => [0, 40, 60, 100],
    };
    expect(archiveSpans([{ start: 0, end: 100 }], [{ start: 0, end: 100 }], undefined, {}, index).map(s => [s.start, s.end, s.state]))
      .toEqual([[0, 40, 'usable'], [40, 60, 'not-loaded'], [60, 100, 'usable']]);
    // And an absent file at [10, 20] is never missed.
    const small = { readinessAt: (et: number) => (et >= 10 && et <= 20 ? 'absent' as const : 'resident' as const), boundaries: () => [0, 10, 20, 100] };
    expect(archiveSpans([{ start: 0, end: 100 }], [{ start: 0, end: 100 }], undefined, {}, small).map(s => s.state)).toEqual(['usable', 'not-loaded', 'usable']);
  });
});

describe('subtractCoverage', () => {
  it('leaves the known coverage that is not loaded', () => {
    expect(subtractCoverage([{ start: 0, end: 100 }], [{ start: 10, end: 20 }, { start: 50, end: 120 }]))
      .toEqual([{ start: 0, end: 10 }, { start: 20, end: 50 }]);
    expect(subtractCoverage([{ start: 0, end: 10 }], [])).toEqual([{ start: 0, end: 10 }]);
    expect(subtractCoverage([{ start: 0, end: 10 }], [{ start: -5, end: 15 }])).toEqual([]);
  });
});

describe('composed coverage (#344: Cassini Sun then Saturn arcs)', () => {
  it('partitions each arc\'s own inventory at the boundary, with the arc\'s center, never treating "no inventory" as no data', async () => {
    const { CompositeTrajectory } = await import('../trajectories/CompositeTrajectory.js');
    const cruise = { stateAt: () => ({ position: [0, 0, 0], velocity: [0, 0, 0] }), coverageInventory: () => ({ basis: 'complete' as const, revision: 'a', spans: [{ start: 0, end: 80, state: 'usable' as const, classification: 'reconstructed' as const }] }) };
    const tour = { stateAt: () => ({ position: [0, 0, 0], velocity: [0, 0, 0] }) }; // reports nothing
    const t = new CompositeTrajectory([
      { trajectory: cruise as never, startTime: 0, endTime: 100, centerName: 'Sun' },
      { trajectory: tour as never, startTime: 100, endTime: 200, centerName: 'Saturn' },
    ]);
    const inv = t.coverageInventory();
    expect(inv.basis).toBe('complete');
    const rows = inv.spans.map(s => [s.start, s.end, s.state, s.center]);
    expect(rows).toContainEqual([0, 80, 'usable', 'Sun']);
    expect(rows).toContainEqual([80, 100, 'gap', 'Sun']);
    expect(rows).toContainEqual([100, Infinity, 'unknown', 'Saturn']);
    expect(inv.spans.find(s => s.start === 0)?.classification).toBe('reconstructed');
  });

  it('reads a part with bounds only as declared, not loaded', async () => {
    const { composeInventories } = await import('../coverage-inventory.js');
    const inv = composeInventories([{ start: 0, end: 10, inventory: { basis: 'bounds', revision: 'b', spans: usableSpans([{ start: 2, end: 8 }]) } }]);
    expect(inv.spans.map(s => s.state)).toEqual(['gap', 'declared', 'gap']);
  });
});

describe('composed rotation coverage', () => {
  it('uses each arc\'s rotation inside its window and the fallback between and around arcs', async () => {
    const { CompositeRotation } = await import('../rotations/CompositeRotation.js');
    const model = (spans: { start: number; end: number }[] | null) => ({
      sourceFrame: 'ICRF', rotationAt: () => [0, 0, 0, 1],
      ...(spans ? { coverageInventory: () => ({ basis: 'complete' as const, revision: 'r', spans: usableSpans(spans) }) } : {}),
    });
    const r = new CompositeRotation([{ rotation: model([{ start: 10, end: 20 }]) as never, startTime: 10, endTime: 20 }], model(null) as never, {} as never);
    const inv = r.coverageInventory();
    expect(inv.spans.map(s => [s.start, s.end, s.state])).toEqual([[-Infinity, 10, 'unknown'], [10, 20, 'usable'], [20, Infinity, 'unknown']]);
  });
});

describe('SpiceRotation coverage inventory', () => {
  // Just enough of an engine: frame metadata, and kernel sources naming one CK.
  const engine = (ck: { start: number; end: number }[] = []) => ({
    frameInfo: (name: string) => name === 'J2000' ? { id: 1, center: 0, frameClass: 1, classId: 1 }
      : name === 'IAU_SATURN' ? { id: 10016, center: 699, frameClass: 2, classId: 699 }
      : name === 'MOON_PA_DE421' ? { id: 31006, center: 301, frameClass: 2, classId: 31006 }
      : name === 'SC_BUS' ? { id: -9000, center: -9, frameClass: 3, classId: -9000 } : null,
    ckSources: (id: number) => (id === -9000 && ck.length ? [{ kernel: 'bus.bc', coverage: ck }] : []),
    spkSourceIndex: () => new Map(),
  }) as unknown as SpiceInstance;

  it('reads catalog-declared windows as declared, not loaded, until a C-kernel holds them', () => {
    const declared = [{ start: 0, end: 100 }];
    const none = new SpiceRotation(engine(), 'SC_BUS', 'J2000', undefined, declared).coverageInventory();
    expect(none.spans.map(s => [s.start, s.end, s.state])).toEqual([[0, 100, 'declared']]);
    const some = new SpiceRotation(engine([{ start: 20, end: 40 }]), 'SC_BUS', 'J2000', undefined, declared).coverageInventory();
    expect(some.spans.map(s => [s.start, s.end, s.state])).toEqual([[0, 20, 'declared'], [20, 40, 'usable'], [40, 100, 'declared']]);
  });
  it('treats an inertial frame as analytic', () => {
    expect(new SpiceRotation(engine(), 'J2000', 'ECLIPJ2000').coverageInventory().basis).toBe('analytic');
  });
  it('treats a PCK body-fixed frame as analytic, never coverage unknown', () => {
    expect(new SpiceRotation(engine(), 'IAU_SATURN', 'J2000').coverageInventory().basis).toBe('analytic');
  });
  it('never treats a binary-PCK frame as analytic, even where it evaluates', () => {
    // MOON_PA_DE421 reads binary PCK segments with finite coverage: a good
    // evaluation at one epoch (inside them) says nothing about another
    // (outside them), so its coverage is undetermined, not all time.
    const r = new SpiceRotation({ ...engine(), pxform: () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]] } as unknown as SpiceInstance, 'MOON_PA_DE421', 'J2000');
    const inv = r.coverageInventory();
    expect(inv.basis).not.toBe('analytic');
    expect(inv.spans.some(s => s.state === 'usable' && s.start === -Infinity && s.end === Infinity)).toBe(false);
  });
  it('asks for the kernels a drawn attitude needs, and never for a readout', () => {
    // An articulated part whose structure nobody else needs: its fault comes
    // before the pxform that would have asked, so the rotation itself asks
    // (#344 Dec 27), or the part stays hidden for good.
    const spice = { ...engine(), pxform: () => { throw new Error('pxform must not be reached'); } } as unknown as SpiceInstance;
    let readiness: 'absent' | 'pending' | 'resident' = 'absent';
    const asked: number[] = [];
    setKernelArchive(spice, {
      ckIndex: (id) => (id === -9000 ? {
        coverage: [{ start: 0, end: 100 }], complete: true,
        readinessAt: () => readiness,
        candidatesAt: () => [],
        request: () => { asked.push(id); },
      } : undefined),
      spkIndex: () => undefined,
    });
    const r = new SpiceRotation(spice, 'SC_BUS', 'J2000');
    // A readout at another time loads nothing.
    expect(r.availabilityAt(50)).toMatchObject({ available: false, reason: 'not-loaded' });
    expect(asked).toEqual([]);
    // Drawing asks, and keeps asking while it waits (which keeps the demand alive).
    expect(() => r.rotationAt(50)).toThrow(StateUnavailableError);
    readiness = 'pending';
    expect(() => r.rotationAt(50)).toThrow(StateUnavailableError);
    expect(asked).toEqual([-9000, -9000]);
    setKernelArchive(spice, null);
  });
  it('reads frame definitions: inertial and text-PCK analytic, binary-PCK not', () => {
    expect(isAnalyticFrame({ id: 1, center: 0, frameClass: 1, classId: 1 })).toBe(true);
    expect(isAnalyticFrame({ id: 10020, center: 301, frameClass: 2, classId: 301 })).toBe(true);
    expect(isAnalyticFrame({ id: 31006, center: 301, frameClass: 2, classId: 31006 })).toBe(false);
    expect(isAnalyticFrame({ id: 13000, center: 399, frameClass: 2, classId: 3000 })).toBe(false);
    expect(isAnalyticFrame({ id: -9000, center: -9, frameClass: 3, classId: -9000 })).toBe(false);
    expect(isAnalyticFrame(null)).toBe(false);
  });
});
