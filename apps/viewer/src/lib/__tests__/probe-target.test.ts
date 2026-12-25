import { describe, expect, it } from 'vitest';
import { effectiveProbeTarget, formatSignedDegrees, probeTargetChoices, formatAzimuth, poleNote, probeStateKey } from '../probe-target.svelte';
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

describe('probe readout formatting and invalidation', () => {
  it('never displays a 360° azimuth', () => {
    expect(formatAzimuth(359.9996)).toBe('0.000°');
    expect(formatAzimuth(359.9994)).toBe('359.999°');
    expect(formatAzimuth(0)).toBe('0.000°');
  });

  it('distinguishes the exact pole convention from an ordinary near-pole warning', () => {
    const enu = { east: [0, 1, 0], north: [-1, 0, 0] };
    expect(poleNote({ polarConvention: true, nearPole: true, enu })).toMatch(/azimuth 0° points along 180°E and 90° along 90°E/);
    expect(poleNote({ polarConvention: false, nearPole: true, enu })).toMatch(/sensitive/);
    expect(poleNote({ polarConvention: false, nearPole: false, enu })).toBeNull();
  });

  it('keys the readout on kernels, mission state, streamed residency and the catalog', () => {
    const base = { kernelRevision: 1, missionStateRevision: 1, kernelBufferRevision: 1, bodies: [1] };
    const key = probeStateKey(base);
    for (const change of [{ kernelRevision: 2 }, { missionStateRevision: 2 }, { kernelBufferRevision: 2 }, { bodies: [1, 2] }]) {
      expect(probeStateKey({ ...base, ...change })).not.toBe(key);
    }
  });
});
