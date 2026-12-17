import { describe, expect, it } from 'vitest';
import { effectiveProbeTarget, formatSignedDegrees, probeTargetChoices } from '../probe-target.svelte';
import type { BodyEntry } from '../viewer-state.svelte';

const body = (name: string, classification?: string): BodyEntry => ({ name, classification, visible: true, role: 'object' as BodyEntry['role'] });

describe('Point Probe target choices (#217)', () => {
  const bodies = [body('LRO', 'spacecraft'), body('Moon', 'moon'), body('Earth', 'planet'), body('Earth-Moon Barycenter', 'barycenter'), body('Sun', 'star'), body('Phobos', 'moon')];

  it('offers every other physical object, Sun first, then planets, moons and spacecraft', () => {
    expect(probeTargetChoices(bodies, 'Moon').map(b => b.name)).toEqual(['Sun', 'Earth', 'Phobos', 'LRO']);
  });

  it('keeps a chosen target, falls back to the Sun, then the first choice', () => {
    const choices = probeTargetChoices(bodies, 'Moon');
    expect(effectiveProbeTarget(choices, 'LRO')).toBe('LRO');
    expect(effectiveProbeTarget(choices, 'MRO')).toBe('Sun');
    expect(effectiveProbeTarget(probeTargetChoices([body('A'), body('B')], 'A'), 'Sun')).toBe('B');
    expect(effectiveProbeTarget([], 'Sun')).toBeNull();
  });

  it('formats signed degrees without a negative zero', () => {
    expect(formatSignedDegrees(12.3456)).toBe('+12.346°');
    expect(formatSignedDegrees(-0.0001)).toBe('0.000°');
    expect(formatSignedDegrees(-5)).toBe('-5.000°');
  });
});
