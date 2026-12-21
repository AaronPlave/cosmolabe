import { describe, it, expect } from 'vitest';
import type { StateAvailability } from '@cosmolabe/core';
import { sampleChannel, resolveChannel, sourceClass, readinessOf, combineChannels, markUnresolved, fragmentBuckets, describeSegment, type SourceSegment } from '../source-coverage';

describe('source classification', () => {
  it('maps only what the product declares', () => {
    expect(sourceClass({ available: true, classification: 'reconstructed' })).toBe('reconstructed');
    expect(sourceClass({ available: true, classification: 'planned' })).toBe('predicted');
    expect(sourceClass({ available: true, classification: 'synthetic' })).toBe('simulated');
    expect(sourceClass({ available: true, classification: 'exploratory' })).toBe('simulated');
    // Authoritative says who, not whether it was measured.
    expect(sourceClass({ available: true, classification: 'authoritative' })).toBe('unknown');
    // Nothing declared: unknown, whatever a SPICE body or a cache would suggest.
    expect(sourceClass({ available: true, sourceId: 'naif:-82' })).toBe('unknown');
  });

  it('keeps readiness separate from provenance', () => {
    expect(readinessOf({ available: true })).toBe('resident');
    expect(readinessOf({ available: false, reason: 'pending' })).toBe('pending');
    expect(readinessOf({ available: false, reason: 'gap' })).toBe('gap');
    expect(readinessOf({ available: false, reason: 'disconnected' })).toBe('stale');
    expect(readinessOf({ available: false, reason: 'error' })).toBe('failed');
    expect(readinessOf({ available: false, reason: 'before-coverage' })).toBe('unavailable');
  });
});

describe('sampleChannel', () => {
  const at = (et: number): StateAvailability =>
    et < 100 ? { available: false, reason: 'before-coverage' }
      : et < 600 ? { available: true, classification: 'reconstructed', sourceId: 'a' }
        : et < 610 ? { available: false, reason: 'gap' }
          : { available: true, classification: 'planned', sourceId: 'a' };

  it('merges agreeing samples and refines edges by bisection', () => {
    const segs = sampleChannel(at, 0, 1000, 201, 8)!;
    expect(segs.map(s => [s.cls, s.readiness])).toEqual([
      [null, 'unavailable'], ['reconstructed', 'resident'], [null, 'gap'], ['predicted', 'resident'],
    ]);
    expect(segs[1]!.start).toBeCloseTo(100, 0);
    expect(segs[2]!.start).toBeCloseTo(600, 0);
    expect(segs[3]!.start).toBeCloseTo(610, 0);
    expect(segs[3]!.end).toBe(1000);
  });

  it('declines an empty window', () => {
    expect(sampleChannel(at, 5, 5)).toBeNull();
  });
});

describe('combineChannels', () => {
  const seg = (start: number, end: number, cls: SourceSegment['cls'], readiness: SourceSegment['readiness'] = 'resident'): SourceSegment =>
    ({ start, end, cls, readiness });

  it('marks mixed classes and partial availability', () => {
    const out = combineChannels(
      [seg(0, 100, 'reconstructed')],
      [seg(0, 40, 'reconstructed'), seg(40, 70, 'predicted'), seg(70, 100, null, 'gap')],
    );
    expect(out.map(s => [s.start, s.end, s.cls, s.partial, s.readiness])).toEqual([
      [0, 40, 'reconstructed', false, 'resident'],
      [40, 70, 'mixed', false, 'resident'],
      [70, 100, 'reconstructed', true, 'gap'],
    ]);
  });

  it('works for an entity with no attitude model', () => {
    expect(combineChannels([seg(0, 10, 'simulated')], null).map(s => s.cls)).toEqual(['simulated']);
  });
});

describe('markUnresolved', () => {
  it('calls a failure unresolved only where the scene has not loaded its data', () => {
    const out = markUnresolved([
      { start: 0, end: 50, cls: 'reconstructed', readiness: 'resident' },
      { start: 50, end: 100, cls: null, readiness: 'failed', reason: 'error' },
    ], [{ start: 0, end: 80 }]);
    expect(out.map(s => [s.start, s.end, s.readiness])).toEqual([[0, 50, 'resident'], [50, 80, 'unresolved'], [80, 100, 'failed']]);
  });
});

describe('resolveChannel', () => {
  // Coverage windows with a 2-second gap and a 3-second planned run, far
  // narrower than the 1000-second spacing 120 samples would give over 1e5 s.
  const runs = [
    { start: 0, end: 40_000, classification: 'reconstructed' as const },
    { start: 40_002, end: 40_005, classification: 'planned' as const },
    { start: 40_005, end: 100_000, classification: 'reconstructed' as const },
  ];
  const coverage = runs.map(({ start, end }) => ({ start, end }));
  const at = (et: number): StateAvailability => {
    const r = runs.find(r => et >= r.start && et <= r.end);
    return r ? { available: true, classification: r.classification, coverage } : { available: false, reason: 'gap', coverage };
  };

  it('finds gaps and source changes narrower than the sample spacing from coverage', () => {
    const segs = resolveChannel(at, 0, 100_000, 120)!;
    expect(segs.map(s => [s.cls, s.readiness])).toEqual([
      ['reconstructed', 'resident'], [null, 'gap'], ['predicted', 'resident'], ['reconstructed', 'resident'],
    ]);
    expect(segs[1]!.start).toBeCloseTo(40_000, 0);
    expect(segs[1]!.end).toBeCloseTo(40_002, 0);
    expect(segs.some(s => s.sampled)).toBe(false);
    // Plain sampling at the same budget misses them: the reason this exists.
    expect(sampleChannel(at, 0, 100_000, 120)!.length).toBe(1);
  });

  it('marks spans with no coverage windows as sampled, not established', () => {
    const segs = resolveChannel(() => ({ available: true }), 0, 10)!;
    expect(segs).toHaveLength(1);
    expect(segs[0]!.sampled).toBe(true);
    expect(describeSegment(segs[0]!, 'position')).toMatch(/approximate/);
  });

  it('flags spans too narrow to draw', () => {
    const segs = resolveChannel(at, 0, 100_000, 120)!;
    expect(fragmentBuckets(segs, 0, 100_000, 800)).toEqual([{ start: segs[1]!.start, end: segs[2]!.end }]);
  });
});

describe('describeSegment', () => {
  it('names the channel, class, readiness and source', () => {
    expect(describeSegment({ start: 0, end: 1, cls: 'unknown', readiness: 'stale', declared: 'authoritative', sourceId: 'host' }, 'attitude'))
      .toBe('Attitude: Unknown provenance · Stale · declared authoritative · source host');
  });
});
