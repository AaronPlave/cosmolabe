import { describe, expect, it } from 'vitest';
import { speedStep } from '../viewer-state.svelte';

// #344 Dec 29: the arrow keys and the speed menu step the speed within the
// current direction, never through zero into the other one.
const tiers = [-3600, -60, -1, 0, 1, 60, 3600];

describe('speedStep', () => {
  it('keeps the direction when speeding up and slowing down', () => {
    expect(speedStep(60, 1, tiers)).toBe(3600);
    expect(speedStep(60, -1, tiers)).toBe(1);
    expect(speedStep(-60, 1, tiers)).toBe(-3600);
    expect(speedStep(-60, -1, tiers)).toBe(-1);
  });
  it('stops at the ends, never crossing zero', () => {
    expect(speedStep(1, -1, tiers)).toBe(1);
    expect(speedStep(-1, -1, tiers)).toBe(-1);
    expect(speedStep(3600, 1, tiers)).toBe(3600);
  });
  it('steps to the nearest tier from a rate between tiers', () => {
    expect(speedStep(30, 1, tiers)).toBe(60);
    expect(speedStep(30, -1, tiers)).toBe(1);
    expect(speedStep(-30, 1, tiers)).toBe(-60);
  });
});

describe('pointer timestamps (#344 Dec 29)', () => {
  it('drops precision a pixel cannot carry', async () => {
    const { pointerTimestamp } = await import('../timeline.svelte');
    const { etFromCalendarString } = await import('@cosmolabe/core');
    const et = etFromCalendarString('2004-07-01T02:48:31Z');
    expect(pointerTimestamp(et, 0.5)).toBe('2004-07-01 02:48:31 UTC');
    expect(pointerTimestamp(et, 60)).toBe('2004-07-01 02:48 UTC');
    expect(pointerTimestamp(et, 86400)).toBe('2004-07-01 UTC');
  });
});

describe('timeline zoom keys (#344 Dec 30)', () => {
  it('are in the one key inventory: + (or =) in, − out, and never with a browser modifier', async () => {
    const { matchKeyBinding, KEYMAP } = await import('../keymap');
    const k = (key: string, extra: Partial<KeyboardEvent> = {}) =>
      matchKeyBinding({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra })?.id;
    expect(k('=')).toBe('timeline:zoom-in');
    expect(k('+', { shiftKey: true })).toBe('timeline:zoom-in');
    expect(k('-')).toBe('timeline:zoom-out');
    expect(k('-', { ctrlKey: true })).toBeUndefined();
    expect(k('=', { metaKey: true })).toBeUndefined();
    // Help lists each zoom key once.
    expect(KEYMAP.filter(b => b.id === 'timeline:zoom-in' && !b.alias)).toHaveLength(1);
  });
});
