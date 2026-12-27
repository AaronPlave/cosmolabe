import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AIM_GRACE, HOVER_DELAY, LEAVE_GRACE, createFlyoutIntent, headingInto } from '../flyout-intent';

const BOX = { left: 60, top: 100, bottom: 400 };
let shown: string | null;
let intent: ReturnType<typeof createFlyoutIntent>;
const at = (x: number, y: number) => ({ x, y });

beforeEach(() => {
  vi.useFakeTimers();
  shown = null;
  intent = createFlyoutIntent({ current: () => shown, show: (id) => { shown = id; }, hide: () => { shown = null; }, box: () => BOX });
});
afterEach(() => vi.useRealTimers());

const hover = (id: string) => { intent.enter(id, at(25, 110)); intent.move(at(25, 110)); vi.advanceTimersByTime(HOVER_DELAY); };

describe('a hover', () => {
  it('opens after a pause, and not for a pointer only crossing the rail', () => {
    intent.enter('analyze', at(25, 110));
    vi.advanceTimersByTime(HOVER_DELAY - 1);
    expect(shown).toBeNull();
    intent.leave();
    vi.advanceTimersByTime(1000);
    expect(shown).toBeNull();
    hover('analyze');
    expect(shown).toBe('analyze');
  });

  it('switches at once along the rail', () => {
    hover('analyze');
    intent.move(at(25, 130));
    intent.enter('observe', at(25, 150));
    expect(shown).toBe('observe');
  });

  it('waits when the pointer is crossing another launcher on its way to the flyout', () => {
    hover('analyze');
    intent.move(at(28, 115));
    intent.enter('observe', at(40, 140));
    expect(shown).toBe('analyze');
    intent.inside();
    vi.advanceTimersByTime(1000);
    expect(shown).toBe('analyze');
    // Stopping on that launcher means it.
    intent.move(at(28, 115));
    intent.enter('observe', at(40, 140));
    vi.advanceTimersByTime(AIM_GRACE);
    expect(shown).toBe('observe');
  });

  it('survives the gap to the flyout and closes once both are left', () => {
    hover('analyze');
    intent.leave();
    vi.advanceTimersByTime(LEAVE_GRACE - 1);
    intent.inside();
    vi.advanceTimersByTime(1000);
    expect(shown).toBe('analyze');
    intent.leave();
    vi.advanceTimersByTime(LEAVE_GRACE);
    expect(shown).toBeNull();
  });
});

describe('a press', () => {
  it('opens at once and stays open when the pointer leaves', () => {
    intent.enter('analyze', at(25, 110));
    expect(intent.press('analyze')).toBe(true);
    intent.leave();
    vi.advanceTimersByTime(5000);
    expect(shown).toBe('analyze');
  });

  it('keeps what a hover opened, and closes on the next press', () => {
    hover('analyze');
    expect(intent.press('analyze')).toBe(true);
    expect(shown).toBe('analyze');
    expect(intent.press('analyze')).toBe(false);
    expect(shown).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(shown).toBeNull();
  });

  it('is what using the flyout amounts to', () => {
    hover('analyze');
    intent.hold();
    intent.leave();
    vi.advanceTimersByTime(5000);
    expect(shown).toBe('analyze');
  });

  it('does not make the next hover stay open', () => {
    intent.press('analyze');
    intent.press('analyze');
    intent.leave();
    hover('observe');
    intent.leave();
    vi.advanceTimersByTime(LEAVE_GRACE);
    expect(shown).toBeNull();
  });
});

it('tells a move toward the flyout from one along the rail', () => {
  expect(headingInto(at(25, 110), at(40, 150), BOX)).toBe(true);
  expect(headingInto(at(25, 110), at(26, 140), BOX)).toBe(false);
  expect(headingInto(at(25, 110), at(20, 120), BOX)).toBe(false);
});
