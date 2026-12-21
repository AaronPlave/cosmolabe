import { describe, expect, it } from 'vitest';
import { filterNavRecords, navigatorCountText, navigatorPosition, sortNavRecords, type NavRecord } from '../timeline-navigator';

const records: NavRecord[] = sortNavRecords([
  { id: 'c', label: 'Third hop', et: 300 },
  { id: 'a', label: 'First hop', et: 100, end: 150 },
  { id: 'b', label: 'Second hop (cancelled)', et: 200, enabled: false },
  { id: 'd', label: 'Fourth hop', et: 400 },
]);

describe('timeline navigator', () => {
  it('sorts records by time', () => {
    expect(records.map(r => r.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('steps from the selected record, skipping disabled ones', () => {
    const p = navigatorPosition(records, 'c', 0);
    expect(p.index).toBe(2);
    expect(p.previous?.id).toBe('a');
    expect(p.next?.id).toBe('d');
    expect(navigatorCountText(p)).toBe('3 of 4');
  });

  it('steps from the clock when nothing in the track is selected', () => {
    const p = navigatorPosition(records, null, 300);
    expect(p.previous?.id).toBe('c');
    expect(p.next?.id).toBe('d');
    expect(navigatorCountText(p)).toBe('4');
    expect(navigatorPosition(records, 'elsewhere', 50).previous).toBeUndefined();
  });

  it('does not wrap at either end', () => {
    expect(navigatorPosition(records, 'a', 0).previous).toBeUndefined();
    expect(navigatorPosition(records, 'd', 0).next).toBeUndefined();
  });

  it('says None for an empty track', () => {
    expect(navigatorCountText(navigatorPosition([], null, 0))).toBe('None');
  });

  it('filters by every word, in any order', () => {
    expect(filterNavRecords(records, 'hop fourth').map(r => r.id)).toEqual(['d']);
    expect(filterNavRecords(records, '  ')).toHaveLength(4);
    // Keywords, such as an exposure's product id, are searchable too.
    expect(filterNavRecords([{ id: 'x', label: 'Saturn rings', et: 0, keywords: 'co-iss-n1467546410 ISS' }], 'N1467546410').map(r => r.id)).toEqual(['x']);
  });

  it('counts a window-limited track as loaded, never as the whole record', () => {
    const records = [{ id: 'a', label: 'A', et: 1 }, { id: 'b', label: 'B', et: 2 }];
    const at = (selected: string | null) => navigatorPosition(records, selected, 0);
    expect(navigatorCountText(at('b'), { loaded: 2, known: 340 })).toBe('2 of 2 loaded · 340 known');
    expect(navigatorCountText(at(null), { loaded: 2, known: null })).toBe('2 loaded');
    expect(navigatorCountText(navigatorPosition([], null, 0), { loaded: 0, known: null })).toBe('None loaded');
    // A remembered selection outside the loaded span isn't numbered among it.
    const remembered = navigatorPosition([...records, { id: 'z', label: 'Z', et: 9 }], 'z', 0);
    expect(navigatorCountText(remembered, { loaded: 2, known: 12 })).toBe('2 loaded · 12 known');
  });
});
