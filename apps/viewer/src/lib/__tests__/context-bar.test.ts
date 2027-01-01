import { describe, expect, it } from 'vitest';
import { CONTEXT_MARGIN as M, CONTEXT_ROOM, CONTEXT_ROOM_TARGET, placeContext } from '../context-bar';

const at = (width: number, docks: { left?: number; right?: number; rail?: number; bar?: number; room?: number } = {}) => {
  const { left = 0, right = 0, rail = 50, bar = 300, room = CONTEXT_ROOM } = docks;
  const from = rail + (left ? M + left : 0), reach = right ? M + right : 0;
  const placed = placeContext({ width, rail, left: from, right: reach, bar, room });
  return { ...placed, start: placed.left, end: placed.left + Math.min(bar, placed.maxWidth), from, to: width - reach };
};

describe('the tracking readout', () => {
  it('stays in the middle while nothing docked reaches it', () => {
    expect(at(1440)).toMatchObject({ left: 570, strip: false });
    expect(at(1440, { left: 320, right: 340 })).toMatchObject({ left: 570, strip: false });
  });

  it('moves over by no more than it must', () => {
    const one = at(1100, { left: 380, rail: 240 });
    expect(one.strip).toBe(false);
    expect(one.start).toBe(one.from + M);
    const other = at(1100, { right: 480 });
    expect(other.end).toBe(other.to - M);
  });

  it('is never over a docked panel, at any width, with the rail either way', () => {
    for (let width = 768; width <= 1920; width += 16) {
      for (const rail of [50, 240]) for (const left of [0, 288, 380]) for (const right of [0, 240, 340]) for (const bar of [180, 420, 640]) for (const room of [CONTEXT_ROOM, CONTEXT_ROOM_TARGET]) {
        const p = at(width, { rail, left, right, bar, room });
        const where = JSON.stringify({ width, rail, left, right, bar, room });
        expect(p.maxWidth, where).toBeGreaterThanOrEqual(Math.min(room, width - rail - 2 * M));
        expect(p.start, where).toBeGreaterThanOrEqual((p.strip ? rail : p.from) + M - 1);
        expect(p.end, where).toBeLessThanOrEqual((p.strip ? width : p.to) - M + 1);
      }
    }
  });

  it('takes the top of a narrow window for itself, whatever its own width is', () => {
    for (const bar of [0, 200, 600]) expect(at(900, { left: 320, right: 340, bar }).strip).toBe(true);
    expect(at(1200, { left: 320, right: 340, room: CONTEXT_ROOM }).strip).toBe(false);
    expect(at(1200, { left: 320, right: 340, room: CONTEXT_ROOM_TARGET }).strip).toBe(true);
  });
});
