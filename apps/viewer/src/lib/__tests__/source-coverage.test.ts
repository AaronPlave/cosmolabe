import { describe, it, expect } from 'vitest';
import type { StateAvailability } from '@cosmolabe/core';
import { sampleChannel, sourceClass, readinessOf, combineChannels, withBuffer, describeSegment, type SourceSegment } from '../source-coverage';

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

describe('withBuffer', () => {
  it('lays the scene buffer over a channel without changing its provenance', () => {
    const out = withBuffer([{ start: 0, end: 100, cls: 'reconstructed', readiness: 'resident' }], [
      { start: 0, end: 50, state: 'ready' }, { start: 50, end: 80, state: 'absent' }, { start: 80, end: 100, state: 'loading' },
    ]);
    expect(out.map(s => [s.start, s.end, s.cls, s.readiness])).toEqual([
      [0, 50, 'reconstructed', 'resident'], [50, 80, 'reconstructed', 'not-fetched'], [80, 100, 'reconstructed', 'pending'],
    ]);
  });
});

describe('describeSegment', () => {
  it('names the channel, class, readiness and source', () => {
    expect(describeSegment({ start: 0, end: 1, cls: 'unknown', readiness: 'stale', declared: 'authoritative', sourceId: 'host' }, 'attitude'))
      .toBe('Attitude: Unknown provenance · Stale · declared authoritative · source host');
  });
});
