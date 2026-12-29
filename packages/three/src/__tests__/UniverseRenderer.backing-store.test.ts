import { afterEach, describe, expect, it, vi } from 'vitest';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { CONSTRAINED_DEVICE_BUDGET, STANDARD_DEVICE_BUDGET, type DeviceBudget } from '../DeviceBudget.js';

function harness(dpr: number, deviceBudget: DeviceBudget = STANDARD_DEVICE_BUDGET, css = { width: 1280, height: 800 },
  fit: (width: number, height: number, last: boolean) => boolean = () => true) {
  vi.stubGlobal('window', { devicePixelRatio: dpr });
  const canvas = { clientWidth: css.width, clientHeight: css.height, width: css.width * dpr, height: css.height * dpr };
  const renderer = {
    domElement: canvas,
    getPixelRatio: () => dpr,
    setPixelRatio: (value: number) => { dpr = value; },
    setDrawingBufferSize: vi.fn((width: number, height: number, ratio: number) => {
      canvas.width = Math.floor(width * ratio);
      canvas.height = Math.floor(height * ratio);
    }),
  };
  const state = Object.assign(Object.create(UniverseRenderer.prototype), {
    renderer,
    deviceBudget,
    sceneBuffer: { fit, ready: true, keepsLight: false },
    sceneBufferPixels: Infinity, sceneBufferWanted: '', sceneBufferFailedAt: -Infinity,
    bloomEffect: { setSize: vi.fn() },
    _devicePixelBox: null,
  }) as {
    _syncBackingStore(): void;
    _devicePixelBox: {
      pixels: { inlineSize: number; blockSize: number };
      cssWidth: number;
      cssHeight: number;
      dpr: number;
    } | null;
  };
  // Deliver the paired CSS/device-pixel measurement, independently of frames.
  const observe = (width = Math.round(canvas.clientWidth * dpr), height = Math.round(canvas.clientHeight * dpr)) => {
    state._devicePixelBox = {
      pixels: { inlineSize: width, blockSize: height },
      cssWidth: canvas.clientWidth,
      cssHeight: canvas.clientHeight,
      dpr,
    };
  };
  return { canvas, renderer, state, observe };
}

afterEach(() => vi.unstubAllGlobals());

describe('resolution steps of the light buffer (#212)', () => {
  it('shrinks the canvas until the buffer fits, and stays there', () => {
    const fit = vi.fn((width: number, height: number, _last: boolean) => width * height <= 1e6);
    const { canvas, state } = harness(2, STANDARD_DEVICE_BUDGET, { width: 1000, height: 800 }, fit);
    state._syncBackingStore();
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(1e6);
    expect(canvas.width * canvas.height).toBeGreaterThan(0.6e6);
    expect(canvas.width / canvas.height).toBeCloseTo(1.25, 2);
    expect(fit.mock.calls.every(call => call[2] === false)).toBe(true);
    const attempts = fit.mock.calls.length;
    state._syncBackingStore();
    expect(fit.mock.calls.length).toBe(attempts + 1);
  });

  it('offers the last resort once, after its resolution steps', () => {
    const last: boolean[] = [];
    const { state } = harness(1, STANDARD_DEVICE_BUDGET, { width: 1000, height: 800 }, (_w, _h, l) => { last.push(l); return l; });
    state._syncBackingStore();
    expect(last).toEqual([false, false, false, false, false, true]);
  });

  it('gives pixels back after a resize once memory is free, but not at every step of a drag', () => {
    const clock = vi.spyOn(performance, 'now');
    let room = 1e6; clock.mockReturnValue(10_000);
    const { canvas, state } = harness(2, STANDARD_DEVICE_BUDGET, { width: 1000, height: 800 }, (w, h) => w * h <= room);
    state._syncBackingStore();
    room = Infinity; canvas.clientWidth = 1010; clock.mockReturnValue(10_500); state._syncBackingStore();
    expect(canvas.width * canvas.height).toBeLessThan(1.2e6);
    clock.mockReturnValue(13_000); state._syncBackingStore();
    expect([canvas.width, canvas.height]).toEqual([2020, 1600]);
    clock.mockRestore();
  });

  it('waits when nothing fits after a good start, and tries again', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let room = 0, calls = 0;
    const { canvas, state } = harness(1, STANDARD_DEVICE_BUDGET, { width: 1000, height: 800 }, () => { calls++; return room > 0; });
    const buffer = (state as unknown as { sceneBuffer: { ready: boolean; keepsLight: boolean } }).sceneBuffer;
    buffer.keepsLight = true;
    expect(() => state._syncBackingStore()).not.toThrow();
    expect(calls).toBe(11);
    buffer.ready = false; state._syncBackingStore();
    expect(calls).toBe(11);
    room = 1; clock.mockReturnValue(12_500); state._syncBackingStore();
    expect([canvas.width, canvas.height, calls]).toEqual([1000, 800, 12]);
    expect(warn).toHaveBeenCalledTimes(1);
    clock.mockRestore(); warn.mockRestore();
  });
});

describe('UniverseRenderer backing-store observations (#350)', () => {
  it.each([1, 1.25, 1.5, 2])('rejects delayed observations during one-pixel resizes at DPR %s', dpr => {
    const { canvas, renderer, state, observe } = harness(dpr);
    observe();
    for (const [width, height] of [[1281, 800], [1282, 801], [1281, 800], [1280, 799], [1280, 800]]) {
      canvas.clientWidth = width;
      canvas.clientHeight = height;
      // Render before the observer callback: the previous box is stale.
      state._syncBackingStore();
      expect([canvas.width, canvas.height]).toEqual([Math.round(width * dpr), Math.round(height * dpr)]);
      observe();
      renderer.setDrawingBufferSize.mockClear();
      state._syncBackingStore();
      expect(renderer.setDrawingBufferSize).not.toHaveBeenCalled();
    }
  });

  it('uses a matching fractional-DPR observation, but rejects it after a DPR change', () => {
    const { canvas, state, observe } = harness(1.25);
    canvas.clientWidth = 1281;
    // Device-pixel rounding can depend on the canvas origin. A fresh browser
    // measurement must still take precedence over round(CSS size × DPR).
    observe(1602);
    state._syncBackingStore();
    expect(canvas.width).toBe(1602);

    vi.stubGlobal('window', { devicePixelRatio: 1.2495 });
    state._syncBackingStore();
    expect(canvas.width).toBe(Math.round(1281 * 1.2495));
  });

  it('holds a phone to the budgeted ratio through rotation and resize (#88)', () => {
    // iPhone 12 mini: 375 × 812 CSS pixels at a native ratio of 3.
    const { canvas, renderer, state } = harness(3, CONSTRAINED_DEVICE_BUDGET, { width: 375, height: 812 });
    state._syncBackingStore();
    expect(renderer.getPixelRatio()).toBe(2);
    expect([canvas.width, canvas.height]).toEqual([750, 1624]);

    canvas.clientWidth = 812; canvas.clientHeight = 375;
    state._syncBackingStore();
    expect(renderer.getPixelRatio()).toBe(2);
    expect([canvas.width, canvas.height]).toEqual([1624, 750]);
  });

  it('ignores a device-pixel observation made at the native ratio once the ratio is capped', () => {
    const { canvas, state } = harness(3, CONSTRAINED_DEVICE_BUDGET, { width: 375, height: 812 });
    // The observer reports the native box (1125 × 2436); the buffer must not adopt it.
    state._devicePixelBox = { pixels: { inlineSize: 1125, blockSize: 2436 }, cssWidth: 375, cssHeight: 812, dpr: 3 };
    state._syncBackingStore();
    expect([canvas.width, canvas.height]).toEqual([750, 1624]);
  });
});
