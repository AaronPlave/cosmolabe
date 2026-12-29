import { describe, expect, it } from 'vitest';
import type { GeometryEvent } from '@cosmolabe/core';
import { clusterTooltip, eventTooltip, tooltipRange } from '../timeline-tooltip';

// Seconds since 2020-01-01 00:00:00 UTC, as a stand-in clock.
const T0 = Date.UTC(2022, 2, 24) / 1000;
const utc = (t: number) => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

describe('timeline tooltip content (#344 Dec 29)', () => {
  it('says UTC once, and both dates only when they differ', () => {
    expect(tooltipRange(T0 + 23774, T0 + 23903, utc)).toBe('2022-03-24 06:36:14 – 06:38:23 UTC');
    expect(tooltipRange(T0 + 3600, T0 + 90000, utc)).toBe('2022-03-24 01:00:00 – 2022-03-25 01:00:00 UTC');
    expect(tooltipRange(T0, T0, utc)).toBe('2022-03-24 00:00:00 UTC');
  });

  it('gives an interval its title, range and duration, with no hint lines', () => {
    const flight = { id: 'f23', queryId: 'q', kind: 'mission-activity', temporality: 'interval', state: 'nominal', label: 'Ingenuity Flight 23',
      start: T0 + 23774, end: T0 + 23903, bodies: {} } as unknown as GeometryEvent;
    const t = eventTooltip(flight, utc);
    expect(t.time).toBe('2022-03-24 06:36:14 – 06:38:23 UTC');
    expect(t.lines).toContain('Duration: 2.1 min');
    expect(t.lines.join(' ')).not.toMatch(/click|zoom|at its/i);
  });

  it('lists a cluster\'s first members and counts the rest', () => {
    const t = clusterTooltip({ count: 7, noun: 'activities', start: T0, end: T0 + 600, members: ['A', 'B', 'C', 'D', 'E'], color: '#f00' }, utc);
    expect(t.title).toBe('7 activities');
    expect(t.members?.map(m => m.label)).toEqual(['A', 'B', 'C', 'D']);
    expect(t.members?.[0]?.color).toBe('#f00');
    expect(t.more).toBe(3);
  });
});
