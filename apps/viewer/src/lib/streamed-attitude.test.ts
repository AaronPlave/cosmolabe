import { describe, expect, it, vi } from 'vitest';
import type { ViewpointDefinition } from '@cosmolabe/core';
import { TimeController } from '@cosmolabe/three';
import type { HeritageSpice } from '@cosmolabe/frames';
import { readStreamingConfig } from './kernel-streaming';
import { gateStreamedViewpoints, guardStreamedAttitude, viewpointNeedsAttitude } from './streamed-attitude';

it('gates configured frame consumers while a higher-priority kernel is pending', () => {
  const config = readStreamingConfig({ kernelStreaming: { manifest: 'coverage.json',
    attitude: { frames: ['camera_tracker'], framePrefixes: ['Lro_'], bodies: ['LRO'] } } },
  'https://example.test/scenes/lro.json', () => 0)!;
  const query = vi.fn(() => 'native result');
  const spice = Object.fromEntries(
    ['pxform', 'sxform', 'spkpos', 'spkezr', 'sincpt', 'ilumin', 'subpnt', 'subslr'].map((key) => [key, query]),
  ) as unknown as HeritageSpice;
  let ready = false;
  guardStreamedAttitude(spice, config.attitude, () => ready ? 'ready' : 'pending');
  expect(spice.spkezr('-85', 0, 'J2000', 'NONE', '301')).toBe('native result');
  expect(() => spice.pxform('LRO_SC_BUS', 'J2000', 0)).toThrow(/loading/);
  expect(() => spice.sxform('J2000', 'camera_tracker', 0)).toThrow(/loading/);
  expect(() => spice.sincpt('ELLIPSOID', '301', 0, 'IAU_MOON', 'NONE', '-85', 'LRO_CAMERA', [0, 0, 1])).toThrow(/loading/);
  expect(query).toHaveBeenCalledOnce();
  ready = true;
  expect(spice.pxform('LRO_SC_BUS', 'J2000', 0)).toBe('native result');

  expect(viewpointNeedsAttitude(config.attitude, { name: 'Orbit', center: 'LRO', frame: 'J2000', distance: 1 })).toBe(false);
  expect(viewpointNeedsAttitude(config.attitude, { name: 'Body-fixed', center: 'LRO', distance: 1 })).toBe(true);
  expect(viewpointNeedsAttitude(config.attitude, { name: 'Boresight', center: 'LRO',
    from: { kind: 'axis', axis: '+Z', frame: 'camera_tracker' } })).toBe(true);
});

describe('streamed viewpoint gate', () => {
  const attitude = { frames: ['LRO_SC_BUS'], framePrefixes: ['LRO_'], bodies: ['LRO'] };
  const boresight = { name: 'Boresight', center: 'LRO', distance: 0.012,
    from: { kind: 'axis', axis: '-Z', frame: 'LRO_LROCNACL' } } as const;

  function setup(views: Record<string, { epoch?: number; definition?: ViewpointDefinition }>) {
    // Drive the clock's real playback loop one animation frame at a time.
    let frame: FrameRequestCallback | undefined;
    let wall = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => wall);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined; });
    const clock = new TimeController(100);
    let cameraReady = false;
    const buffer: (() => void)[] = [];
    const apply = vi.fn((name: string, opts: { animate?: boolean }) => { void opts; return true; });
    const go = gateStreamedViewpoints({
      clock, attitude, lookup: (name) => views[name], apply, active: () => true,
      readiness: (_epoch, frames) => !frames || cameraReady ? 'ready' : 'pending',
      positionsReady: () => true,
      onBufferChange: (listener) => buffer.push(listener),
    });
    const cameraArrives = () => { cameraReady = true; buffer.forEach(fn => fn()); };
    /** One playback frame, a second of wall time later. */
    const tick = () => {
      wall += 1000;
      const next = frame;
      frame = undefined;
      next?.(wall);
    };
    return { clock, go, apply, cameraArrives, tick };
  }

  it('keeps a timeless boresight view waiting through playback ticks, then applies it', () => {
    try {
      const { clock, go, apply, cameraArrives, tick } = setup({ Boresight: { definition: boresight } });
      clock.play();
      expect(go('Boresight', { animate: true })).toBe(true);
      expect(apply).not.toHaveBeenCalled();
      const before = clock.et;
      for (let i = 0; i < 5; i++) tick(); // the old gate abandoned the view here
      expect(clock.et).toBeGreaterThan(before);
      expect(clock.playing).toBe(true); // playback is left alone
      expect(apply).not.toHaveBeenCalled();
      cameraArrives();
      expect(apply).toHaveBeenCalledExactlyOnceWith('Boresight', { animate: true });
      tick();
      expect(apply).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('pauses playback while a dated view waits at its epoch, and resumes it once applied', () => {
    try {
      const { clock, go, apply, cameraArrives } = setup({ Dated: { epoch: 500, definition: boresight } });
      clock.play();
      expect(go('Dated')).toBe(true);
      expect(clock.et).toBe(500);
      expect(clock.playing).toBe(false);
      cameraArrives();
      expect(apply).toHaveBeenCalledExactlyOnceWith('Dated', {});
      expect(clock.playing).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('lets a deliberate seek supersede a dated view, restoring playback', () => {
    try {
      const { clock, go, apply, cameraArrives } = setup({ Dated: { epoch: 500, definition: boresight } });
      clock.play();
      go('Dated');
      clock.setTime(900);
      cameraArrives();
      expect(apply).not.toHaveBeenCalled();
      expect(clock.playing).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('lets a deliberate seek supersede a timeless view, while playback ticks do not', () => {
    try {
      const { clock, go, apply, cameraArrives, tick } = setup({ Boresight: { definition: boresight } });
      clock.play();
      go('Boresight');
      tick();
      clock.setTime(5000); // the user seeks
      cameraArrives();
      expect(apply).not.toHaveBeenCalled();
      expect(clock.playing).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('resumes the playback a dated view paused when an immediately available view replaces it', () => {
    try {
      const { clock, go, apply } = setup({ Dated: { epoch: 500, definition: boresight },
        Overview: { definition: { name: 'Overview', center: 'Moon', distance: 6000 } } });
      clock.play();
      go('Dated');
      expect(clock.playing).toBe(false);
      expect(go('Overview')).toBe(true);
      expect(apply.mock.calls.map(([name]) => name)).toEqual(['Overview']);
      expect(clock.playing).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('leaves playback paused when the user had it paused', () => {
    try {
      const { clock, go } = setup({ Dated: { epoch: 500, definition: boresight },
        Overview: { definition: { name: 'Overview', center: 'Moon', distance: 6000 } } });
      go('Dated');
      go('Overview');
      expect(clock.playing).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('lets another viewpoint supersede a waiting one', () => {
    try {
      const { go, apply, cameraArrives } = setup({ Boresight: { definition: boresight }, Overview: { definition: { name: 'Overview', center: 'Moon', distance: 6000 } } });
      go('Boresight');
      expect(go('Overview')).toBe(true);
      cameraArrives();
      expect(apply.mock.calls.map(([name]) => name)).toEqual(['Overview']);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
