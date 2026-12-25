import { describe, expect, it } from 'vitest';
import { rulerTicks } from '../time-ruler';

// ET 0 is 2000-01-01T11:58:55.816 UTC.
const OFFSET = Date.UTC(2000, 0, 1, 11, 58, 55, 816) / 1000;
const etOf = (iso: string) => Date.parse(iso) / 1000 - OFFSET;

describe('rulerTicks', () => {
  it('places hour ticks on whole UTC hours and marks midnight with the date', () => {
    const ticks = rulerTicks(etOf('2004-07-01T20:10:00Z'), etOf('2004-07-02T04:10:00Z'), 800, OFFSET);
    expect(ticks.length).toBeGreaterThan(3);
    expect(ticks.length).toBeLessThanOrEqual(10);
    for (const t of ticks) expect(t.fraction).toBeGreaterThanOrEqual(0);
    const midnight = ticks.find(t => t.major);
    expect(midnight?.label).toBe('Jul 2');
    expect(ticks[0].label).toMatch(/^\d\d:00$/);
  });

  it('never crowds labels closer than the minimum gap', () => {
    const ticks = rulerTicks(etOf('2004-07-01T00:00:00Z'), etOf('2004-07-01T00:01:00Z'), 400, OFFSET, 80);
    for (let i = 1; i < ticks.length; i++) expect((ticks[i].fraction - ticks[i - 1].fraction) * 400).toBeGreaterThanOrEqual(79.9);
  });

  it('uses months and years for long windows', () => {
    const months = rulerTicks(etOf('2004-01-15T00:00:00Z'), etOf('2005-01-15T00:00:00Z'), 600, OFFSET);
    expect(months.some(t => t.label === '2005' && t.major)).toBe(true);
    expect(months.some(t => /^[A-Z][a-z]{2} 2004$/.test(t.label))).toBe(true);
    const years = rulerTicks(etOf('1997-10-15T00:00:00Z'), etOf('2017-09-15T00:00:00Z'), 600, OFFSET);
    expect(years.every(t => /^\d{4}$/.test(t.label))).toBe(true);
    expect(years.length).toBeLessThanOrEqual(7);
  });

  it('returns nothing for an empty window', () => {
    expect(rulerTicks(10, 10, 500, OFFSET)).toEqual([]);
    expect(rulerTicks(0, 10, 0, OFFSET)).toEqual([]);
  });
});
