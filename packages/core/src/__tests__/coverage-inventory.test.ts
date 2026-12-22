// Coverage as metadata (#344): where a model has data, from what it declares
// or holds, without evaluating state.
import { describe, expect, it, vi } from 'vitest';
import {
  HostDataAdapter, InterpolatedStatesTrajectory, MissionStateManager, Universe, overlayUsable, subtractCoverage, usableSpans,
  type CatalogJson, type MissionStateSink, type PositionConvention,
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
    expect(inv.basis).toBe('declared');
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

  it('a model with no inventory reports bounds or continuous, never a gap', () => {
    const u = new Universe();
    u.loadCatalog({ name: 't', items: [{ name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } }] } as unknown as CatalogJson);
    expect(u.coverageInventory('Earth').position!.basis).toBe('continuous');
    expect(u.coverageInventory('Nope').position).toBeNull();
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
