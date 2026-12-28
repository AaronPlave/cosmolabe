// When a projected image counts as missing from a capture (#494). The real
// layer is exercised in the browser by scripts/test-capture.mjs.
import { describe, expect, it } from 'vitest';
import { projectionGap } from './projection-gap';

type Image = Parameters<typeof projectionGap>[0];
const image = (display: Image['display'], edit: Partial<Image> = {}): Image => ({ state: 'ready', opacity: 1, display, ...edit });
/** What a capture does about it: `draw` without it, `wait` for it, or `refuse` the picture. */
const answer = (value: Image, surfaceLoading = false) => {
  const gap = projectionGap(value, surfaceLoading);
  return !gap ? 'draw' : gap.failed ? 'refuse' : 'wait';
};

describe('projected images in a capture', () => {
  it('waits until a loaded image is drawn, not only loaded', () => {
    // An image as frames go by: loading, first frame, waiting its turn for an occlusion map, drawn.
    const frames = [image('not-ready', { state: 'loading' }), image('not-ready'), image('occlusion-pending'), image('occlusion-pending'), image('drawn')];
    expect(frames.map(f => answer(f))).toEqual(['wait', 'wait', 'wait', 'wait', 'draw']);
    expect(answer(image('not-ready', { state: 'evicted' }))).toBe('wait');
    expect(answer(image('not-ready', { state: 'idle' }))).toBe('wait');
  });
  it('refuses what waiting cannot bring', () => {
    expect(projectionGap(image('not-ready', { state: 'unavailable', message: 'HTTP 404' }), true)).toEqual({ message: 'HTTP 404', failed: true });
    for (const display of ['draw-budget', 'frame-mismatch', 'unsupported-surface'] as const) expect(answer(image(display), true)).toBe('refuse');
  });
  it('waits for a surface only while something is still loading', () => {
    for (const display of ['missing-surface', 'placeholder-surface'] as const) {
      expect(answer(image(display), true)).toBe('wait');
      expect(answer(image(display), false)).toBe('refuse');
    }
  });
  it('ignores images nobody asked for, whatever became of them', () => {
    for (const state of ['idle', 'loading', 'ready', 'evicted', 'unavailable'] as const) {
      expect(answer(image('hidden', { state }))).toBe('draw');
      expect(answer(image('outside-display-window', { state }))).toBe('draw');
      expect(answer(image('not-ready', { state, opacity: 0 }))).toBe('draw');
    }
  });
  it('misses nothing where the image shows no surface', () => {
    expect(answer(image('outside-view'))).toBe('draw');
    expect(answer(image('no-target-body'))).toBe('draw');
  });
});
