import { describe, expect, it } from 'vitest';
import { activeRange, availablePresets, checkCustomRange, extentText, parseRangeTime, rangeName, spanWords } from '../timeline-range';

const YEAR = 31556952;

describe('timeline range control', () => {
  it('names the window by the chosen preset while it still is that span', () => {
    expect(rangeName(3600, 8 * YEAR, 3600)).toBe('Hour');
    expect(rangeName(86400 * 1.001, 8 * YEAR, 86400)).toBe('Day');
    // The whole range is a mission's extent only when the catalog says so; otherwise it is the data's full range.
    expect(rangeName(8 * YEAR, 8 * YEAR)).toBe('Mission');
    expect(rangeName(8 * YEAR, 8 * YEAR, null, false)).toBe('Full range');
    expect(rangeName(7 * 86400, 8 * YEAR, 7 * 86400)).toBe('Week');
    expect(rangeName(8 * YEAR, 8 * YEAR)).toBe('Mission');
    // A manual zoom that lands on a day is not the Day preset.
    expect(rangeName(86400, 8 * YEAR)).toBe('24 hr');
    expect(activeRange(3 * 3600, 8 * YEAR, 3600)).toBeNull();
    // A manual zoom names the span, never a preset it has left.
    expect(rangeName(5 * 3600, 8 * YEAR)).toBe('5 hr');
    expect(activeRange(0, 10)).toBeNull();
  });

  it('offers only the presets shorter than the mission', () => {
    expect(availablePresets(10 * 86400).map(p => p.id)).toEqual(['hour', 'day', 'week']);
  });

  it('writes spans in words', () => {
    expect(spanWords(45)).toBe('45 s');
    expect(spanWords(12 * 60)).toBe('12 min');
    expect(spanWords(6.5 * 3600)).toBe('6.5 hr');
    expect(spanWords(3 * 86400)).toBe('3 d');
    expect(spanWords(7.9 * YEAR)).toBe('7.9 yr');
  });

  it('gives the actual extent as compactly as stays unambiguous', () => {
    expect(extentText('2004-06-30 00:00:00.000 UTC', '2017-09-15 10:32:00.000 UTC', 13 * YEAR)).toBe('2004-06-30 – 2017-09-15');
    expect(extentText('2005-01-14 09:10:00.000 UTC', '2005-01-14 11:10:00.000 UTC', 7200)).toBe('2005-01-14 09:10 – 11:10');
    expect(extentText('2005-01-14 09:10:00.000 UTC', '2005-01-14 09:11:00.500 UTC', 60.5)).toBe('2005-01-14 09:10:00 – 09:11:00');
    expect(extentText('2005-01-13 22:13:00.000 UTC', '2005-01-14 22:13:00.000 UTC', 86400)).toBe('2005-01-13 22:13 – 01-14 22:13');
    expect(extentText('2005-12-31 22:00:00.000 UTC', '2006-01-01 02:00:00.000 UTC', 4 * 3600)).toBe('2005-12-31 22:00 – 2006-01-01 02:00');
    expect(extentText('t0', 't1', 10)).toBe('t0 – t1');
  });
});

describe('custom range (#344 Dec 29)', () => {
  // A plain UTC-to-seconds stand-in: the checks, not the time scale, are under test.
  const toEt = (iso: string) => Date.parse(iso) / 1000;
  const day = toEt('2004-07-01T00:00:00Z');
  const bounds = { min: day, max: day + 10 * 86400, minSpan: 2 };

  it('reads the timeline format, ISO, and a bare date as UTC', () => {
    expect(parseRangeTime('2004-07-01 02:48:00 UTC', toEt)).toBe(day + 2 * 3600 + 48 * 60);
    expect(parseRangeTime('2004-07-01T02:48Z', toEt)).toBe(day + 2 * 3600 + 48 * 60);
    expect(parseRangeTime('2004-07-01', toEt)).toBe(day);
    expect(parseRangeTime('July 1', toEt)).toBeNaN();
  });

  it('applies exactly the typed window', () => {
    expect(checkCustomRange('2004-07-02 00:00:00 UTC', '2004-07-03 12:00:00 UTC', bounds, toEt))
      .toEqual({ start: day + 86400, end: day + 2.5 * 86400 });
  });

  it('never swaps, clamps or guesses: it says what is wrong', () => {
    expect(checkCustomRange('2004-07-03', '2004-07-02', bounds, toEt)).toEqual({ error: 'End must be after start' });
    expect(checkCustomRange('nope', '2004-07-02', bounds, toEt)).toHaveProperty('error');
    expect(checkCustomRange('2004-06-01', '2004-07-02', bounds, toEt)).toHaveProperty('error');
    expect(checkCustomRange('2004-07-02 00:00:00', '2004-07-02 00:00:01', bounds, toEt)).toHaveProperty('error');
  });
});
