import { describe, expect, it } from 'vitest';
import { rowOffset, virtualWindow } from '../virtual-window';

describe('windowed result list (#338 owner review)', () => {
  const heights = Array.from({ length: 3585 }, () => 80);
  it('mounts only the rows near the view and keeps the full scroll height', () => {
    const w = virtualWindow(heights, 8000, 8600, 400);
    expect(w.first).toBe(95);
    expect(w.last).toBe(113);
    expect(w.last - w.first).toBeLessThan(30);
    expect(w.top + (w.last - w.first) * 80 + w.bottom).toBe(3585 * 80);
  });
  it('starts at the top, reaches the end, and survives a shrunken list', () => {
    expect(virtualWindow(heights, 0, 600, 400)).toMatchObject({ first: 0, top: 0 });
    const end = virtualWindow(heights, 3585 * 80 - 600, 3585 * 80, 400);
    expect(end).toMatchObject({ last: 3585, bottom: 0 });
    const shrunk = virtualWindow(heights.slice(0, 10), 8000, 8600, 400);
    expect(shrunk).toMatchObject({ first: 9, last: 10, bottom: 0 });
  });
  it('uses measured heights where known', () => {
    const mixed = [80, 300, 80, 80];
    expect(rowOffset(mixed, 3)).toBe(460);
    expect(virtualWindow(mixed, 390, 400, 0)).toMatchObject({ first: 2, last: 3, top: 380 });
  });
});
