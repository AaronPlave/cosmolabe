import { sceneBufferPixelBytes } from '../SceneBuffer.js';
import { describe, expect, it } from 'vitest';
import {
  CONSTRAINED_DEVICE_BUDGET,
  STANDARD_DEVICE_BUDGET,
  applySurfaceBudget,
  budgetedBytes,
  dskTileResources,
  budgetedPixelRatio,
  detectDeviceTier,
  resolveDeviceBudget,
} from '../DeviceBudget.js';

// Issue #88: one render and memory budget for constrained devices, with a
// desktop left exactly as it was.

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_MODE = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const DESKTOP_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MiB = 2 ** 20;

describe('device tier detection', () => {
  it('treats every iOS device as constrained, including an iPad asking for desktop sites', () => {
    expect(detectDeviceTier({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe('constrained');
    expect(detectDeviceTier({ userAgent: IPAD_DESKTOP_MODE, platform: 'MacIntel', maxTouchPoints: 5 })).toBe('constrained');
  });

  it('leaves a Mac without touch and a desktop browser unconstrained', () => {
    expect(detectDeviceTier({ userAgent: IPAD_DESKTOP_MODE, platform: 'MacIntel', maxTouchPoints: 0 })).toBe('standard');
    expect(detectDeviceTier({ userAgent: DESKTOP_CHROME, deviceMemory: 8 })).toBe('standard');
    expect(detectDeviceTier({})).toBe('standard');
  });

  it('constrains a browser that reports 4 GiB of memory or less', () => {
    expect(detectDeviceTier({ userAgent: DESKTOP_CHROME, deviceMemory: 4 })).toBe('constrained');
    expect(detectDeviceTier({ userAgent: DESKTOP_CHROME, deviceMemory: 2 })).toBe('constrained');
    expect(detectDeviceTier({ userAgent: DESKTOP_CHROME, deviceMemory: Number.NaN })).toBe('standard');
  });
});

describe('budget resolution', () => {
  it('detects by default and honours a named tier', () => {
    expect(resolveDeviceBudget(undefined, { userAgent: IPHONE })).toBe(CONSTRAINED_DEVICE_BUDGET);
    expect(resolveDeviceBudget('auto', { userAgent: DESKTOP_CHROME })).toBe(STANDARD_DEVICE_BUDGET);
    expect(resolveDeviceBudget('standard', { userAgent: IPHONE })).toBe(STANDARD_DEVICE_BUDGET);
    expect(resolveDeviceBudget('constrained', { userAgent: DESKTOP_CHROME })).toBe(CONSTRAINED_DEVICE_BUDGET);
  });

  it('lets a host override single limits without losing the rest of the tier', () => {
    const budget = resolveDeviceBudget({ tier: 'constrained', maxPixelRatio: 3, terrainCacheBytes: undefined }, {});
    expect(budget.maxPixelRatio).toBe(3);
    expect(budget.terrainCacheBytes).toBe(CONSTRAINED_DEVICE_BUDGET.terrainCacheBytes);
    expect(budget.globeTexturesOnDemand).toBe(true);
    expect(resolveDeviceBudget({ antialias: false }, { userAgent: IPHONE }).tier).toBe('constrained');
  });

  it('holds the light buffer of every allowed canvas, with its copies, on a phone; 4K at 4 samples on a desktop', () => {
    const phone = CONSTRAINED_DEVICE_BUDGET, desktop = STANDARD_DEVICE_BUDGET;
    expect(phone.maxDrawingBufferPixels * sceneBufferPixelBytes(phone.sceneBufferSamples)).toBeLessThanOrEqual(phone.sceneBufferBytes);
    expect(3840 * 2160 * sceneBufferPixelBytes(desktop.sceneBufferSamples)).toBeLessThanOrEqual(desktop.sceneBufferBytes);
    // With the authored target: 79 MiB and 633 MiB. It never costs samples or pixels the light buffer had.
    for (const b of [phone, desktop]) for (const n of [0, 1, 2, 4]) {
      expect(b.sceneBufferBytes / sceneBufferPixelBytes(n) * sceneBufferPixelBytes(n, true, true, true)).toBeLessThanOrEqual(b.sceneBufferBytes + b.sceneBufferAuthoredBytes);
    }
    expect([sceneBufferPixelBytes(4, true, true, true), sceneBufferPixelBytes(0, true, true, true), sceneBufferPixelBytes(0, true, false, true)]).toEqual([80, 33, 16]);
    expect([sceneBufferPixelBytes(4), sceneBufferPixelBytes(0), sceneBufferPixelBytes(0, true, false), sceneBufferPixelBytes(0, false)]).toEqual([60, 25, 12, 17]);
  });

  it('keeps every other desktop limit off', () => {
    const b = STANDARD_DEVICE_BUDGET;
    expect([b.maxPixelRatio, b.maxDrawingBufferPixels, b.terrainCacheBytes, b.imageryTextureBytes]).toEqual([Infinity, Infinity, Infinity, Infinity]);
    expect([b.antialias, b.bloomResolutionScale, b.globeTexturesOnDemand, b.trajectoryWorkerIdleMs]).toEqual([true, 1, false, 0]);
    expect(b.maxGlobeTextureTexels).toBe(Infinity);
  });
});

describe('budgeted pixel ratio', () => {
  it('passes the native ratio through on a desktop', () => {
    expect(budgetedPixelRatio(3, 1920, 1080, STANDARD_DEVICE_BUDGET)).toBe(3);
    expect(budgetedPixelRatio(1.25, 1111, 800, STANDARD_DEVICE_BUDGET)).toBe(1.25);
  });

  it('caps an iPhone 12 mini at 2, which is under half the native buffer', () => {
    const ratio = budgetedPixelRatio(3, 375, 812, CONSTRAINED_DEVICE_BUDGET);
    expect(ratio).toBe(2);
    expect((375 * ratio) * (812 * ratio)).toBeLessThan(0.5 * (375 * 3) * (812 * 3));
  });

  it('holds a large viewport to the buffer-area cap, the same through a resize', () => {
    const budget = CONSTRAINED_DEVICE_BUDGET;
    for (const [w, h] of [[1024, 1366], [1366, 1024], [1180, 820]] as const) {
      const ratio = budgetedPixelRatio(2, w, h, budget);
      expect(w * h * ratio * ratio).toBeLessThanOrEqual(budget.maxDrawingBufferPixels + 1);
      expect(ratio).toBeGreaterThanOrEqual(1);
    }
  });

  it('never goes below one buffer pixel per CSS pixel, nor above a ratio under 1', () => {
    expect(budgetedPixelRatio(2, 4000, 3000, CONSTRAINED_DEVICE_BUDGET)).toBe(1);
    expect(budgetedPixelRatio(0.75, 4000, 3000, CONSTRAINED_DEVICE_BUDGET)).toBe(0.75);
    expect(budgetedPixelRatio(Number.NaN, 375, 812, CONSTRAINED_DEVICE_BUDGET)).toBe(1);
    expect(budgetedPixelRatio(3, 0, 0, CONSTRAINED_DEVICE_BUDGET)).toBe(2);
  });
});

describe('surface cache budgets', () => {
  it('holds a catalog override to the device ceiling (Ingenuity asks for 960 MiB of imagery)', () => {
    const config = { maxCacheBytes: 1024 * MiB, cubeSphere: { cpuGrids: 'g.json', imagery: { maxTextureBytes: 1006632960, maxLevel: 7 } } };
    applySurfaceBudget(config, CONSTRAINED_DEVICE_BUDGET);
    expect(config.maxCacheBytes).toBe(CONSTRAINED_DEVICE_BUDGET.terrainCacheBytes);
    expect(config.cubeSphere.imagery.maxTextureBytes).toBe(CONSTRAINED_DEVICE_BUDGET.imageryTextureBytes);
    expect(config.cubeSphere.imagery.maxLevel).toBe(7);
  });

  it('caps the defaults a catalog leaves unset, and keeps a smaller request', () => {
    const unset: { maxCacheBytes?: number; cubeSphere: { imagery?: { maxTextureBytes?: number } } } = { cubeSphere: {} };
    applySurfaceBudget(unset, CONSTRAINED_DEVICE_BUDGET);
    expect(unset.maxCacheBytes).toBe(128 * MiB);
    expect(unset.cubeSphere.imagery?.maxTextureBytes).toBe(96 * MiB);
    const small = applySurfaceBudget({ maxCacheBytes: 32 * MiB }, CONSTRAINED_DEVICE_BUDGET);
    expect(small.maxCacheBytes).toBe(32 * MiB);
    expect(budgetedBytes(undefined, 512 * MiB, 128 * MiB)).toBe(128 * MiB);
    expect(budgetedBytes(-1, 64 * MiB, 128 * MiB)).toBe(64 * MiB);
  });

  it('leaves a desktop config exactly as the catalog wrote it', () => {
    const config = { cubeSphere: { cpuGrids: 'g.json', imagery: { maxTextureBytes: 1006632960 } } };
    applySurfaceBudget(config, STANDARD_DEVICE_BUDGET);
    expect(config).toEqual({ cubeSphere: { cpuGrids: 'g.json', imagery: { maxTextureBytes: 1006632960 } } });
  });

  it('bounds transient work too: terrain queues, imagery uploads and requests, CPU grids', () => {
    const config: Record<string, any> = { cubeSphere: { cpuGrids: 'g.json', imagery: { maxTextureBytes: 1006632960 } } };
    applySurfaceBudget(config, CONSTRAINED_DEVICE_BUDGET);
    expect([config.maxDownloadJobs, config.maxParseJobs]).toEqual([4, 2]);
    expect(config.cubeSphere.maxDetailTiles).toBe(512);
    expect(config.cubeSphere.imagery).toMatchObject({ maxUploadsPerFrame: 2, maxConcurrentRequests: 4, sourceCacheBytes: 32 * MiB });
  });

  it('adds no keys to a desktop config', () => {
    const config: Record<string, any> = { type: '3dtiles' };
    applySurfaceBudget(config, STANDARD_DEVICE_BUDGET);
    expect(config).toEqual({ type: '3dtiles' });
  });
});

describe('DSK visual tile resources', () => {
  it('are the desktop defaults on a desktop and smaller on a constrained device', () => {
    expect(dskTileResources(STANDARD_DEVICE_BUDGET)).toEqual({
      tileCacheBytes: 128 * MiB, imageryTextureBytes: 96 * MiB, imagerySourceCacheBytes: 48 * MiB,
      downloadJobs: 4, parseJobs: 2, uploadsPerFrame: 2,
    });
    expect(dskTileResources(CONSTRAINED_DEVICE_BUDGET)).toMatchObject({ tileCacheBytes: 64 * MiB, imageryTextureBytes: 48 * MiB, imagerySourceCacheBytes: 24 * MiB });
  });
});
