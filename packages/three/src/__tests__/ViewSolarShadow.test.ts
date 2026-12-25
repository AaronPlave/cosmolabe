import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { footprintLevels, SolarShadowClipmap, type ClipmapLevelConfig, type ClipmapSource, type SolarShadowFrame } from '../SolarShadowClipmap.js';
import { ViewSolarShadow } from '../ViewSolarShadow.js';

/**
 * An orbiting instrument's shadow at the shipped build budget (#486 review): its
 * map used to stay up to four altitudes behind the ground being imaged, was
 * discarded every 10 degrees, and was judged by a test with 130 times the budget.
 */
const R = 1737.4, ALTITUDE = 100, DEG = Math.PI / 180;
const datum = { referenceShape: { kind: 'sphere' as const, radiusKm: R }, verticalDatum: 'reference-sphere' as const, heightConvention: 'radial' as const };
const BASE: ClipmapLevelConfig[] = [{ size: 64, halfKm: 8 }, { size: 64, halfKm: 24 }, { size: 64, halfKm: 80 }, { size: 64, halfKm: 320 }];

const source = (cellKm = 0.05): ClipmapSource => ({ datum, revision: 0, elevationKm: () => 0, cellKm: () => cellKm });
const direction = (deg: number): [number, number, number] => [Math.cos(deg * DEG), Math.sin(deg * DEG), 0];

/** Looking straight down from `deg` along the equator, imaging `halfKm` around the ground below. */
function frameAt(deg: number, halfKm: number, pixelKm: number): SolarShadowFrame {
  const camera = new THREE.PerspectiveCamera(), up = new THREE.Vector3(...direction(deg));
  camera.position.copy(up).multiplyScalar(R + ALTITUDE);
  camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
  return { camera, bodyPosition: new THREE.Vector3(), bodyToScene: new THREE.Quaternion(), sunPosition: new THREE.Vector3(1e8, 1e8, 0),
    scaleFactor: 1, focus: up.clone().multiplyScalar(R), footprint: { halfKm, pixelKm } };
}
const footprint = (deg: number, halfKm: number) => Array.from({ length: 11 }, (_, i) => direction(deg + (i / 5 - 1) * halfKm / R / DEG));

describe('a shadow that follows an instrument', () => {
  // The build is budgeted by the clock: one row costs 0.25 ms, one frame lasts 16 ms.
  let clock = 0, rowMs = 0.25;
  beforeEach(() => { clock = 0; rowMs = 0.25; vi.spyOn(performance, 'now').mockImplementation(() => (clock += rowMs)); });
  afterEach(() => { vi.restoreAllMocks(); });

  const make = (src = source(), made: SolarShadowClipmap[] = []) => {
    const clipmap = (levels: readonly ClipmapLevelConfig[]) => { const c = new SolarShadowClipmap(src, { levels: [...levels] }); made.push(c); return c; };
    return new ViewSolarShadow(clipmap(BASE), null, clipmap, () => src.cellKm!(0, 0));
  };
  /** Fly along the equator; returns the lowest coverage seen after `from` frames. */
  const fly = (shadow: ViewSolarShadow, { frames, degPerFrame, halfKm, pixelKm, from = 60, frameMs = 16 }: { frames: number; degPerFrame: number; halfKm: number; pixelKm: number; from?: number; frameMs?: number }) => {
    let covered = 1;
    for (let i = 0; i < frames; i++) {
      const deg = i * degPerFrame;
      shadow.update(frameAt(deg, halfKm, pixelKm), R, null);
      clock += frameMs;
      if (i >= from) covered = Math.min(covered, shadow.describe('instrument', footprint(deg, halfKm), { halfKm, pixelKm }, true).footprint!.covered);
    }
    return covered;
  };

  it('keeps the whole footprint covered along an orbit, through every change of anchor', () => {
    // 1.6 km/s played 10 times faster, for 45 degrees: 1,360 km.
    for (const [halfKm, pixelKm] of [[2.5, 0.013], [90, 0.4]] as const) {
      const made: SolarShadowClipmap[] = [], shadow = make(source(), made);
      expect(fly(shadow, { frames: 5100, degPerFrame: 0.0088, halfKm, pixelKm })).toBe(1);
      expect(made.length).toBeGreaterThan(2);
      // Maps are replaced, not accumulated.
      expect(new Set([shadow.near, (shadow as unknown as { next: SolarShadowClipmap | null }).next]).size).toBeLessThanOrEqual(2);
    }
  });

  it('does not hand over to a replacement whose terrain has not arrived', () => {
    const made: SolarShadowClipmap[] = [];
    // The tiles that only the first replacement needs take 15 seconds.
    const clipmap = (levels: readonly ClipmapLevelConfig[]) => {
      const src = source(), first = made.length === 1, asked = clock;
      if (first) src.elevationKm = () => clock - asked < 15000 ? null : 0;
      Object.defineProperty(src, 'revision', { get: () => Math.floor(clock / 100) });
      const c = new SolarShadowClipmap(src, { levels: [...levels] }); made.push(c); return c;
    };
    expect(fly(new ViewSolarShadow(clipmap(BASE), null, clipmap, () => 0.05), { frames: 1700, degPerFrame: 0.0088, halfKm: 2.5, pixelKm: 0.013 })).toBe(1);
    expect(made.length).toBeGreaterThan(1);
  });

  it('keeps up at a few frames per second, with terrain that takes seconds to load', () => {
    const src = source(), asked = new Map<number, number>();
    src.elevationKm = (_lat, lon) => {
      const tile = Math.floor(lon / 5);
      if (!asked.has(tile)) asked.set(tile, clock);
      return clock - asked.get(tile)! < 3000 ? null : 0;
    };
    Object.defineProperty(src, 'revision', { get: () => Math.floor(clock / 100) });
    // 7 km, 0.4 seconds and one 3 ms build slice per frame.
    expect(fly(make(src), { frames: 400, degPerFrame: 0.23, halfKm: 2.5, pixelKm: 0.013, frameMs: 400 })).toBe(1);
    expect(fly(make(source(6.8)), { frames: 400, degPerFrame: 0.227, halfKm: 121, pixelKm: 0.6, frameMs: 400 })).toBe(1);
    // A level that takes 13 frames to fill, while the ground moves 90 km.
    rowMs = 0.6;
    expect(fly(make(source(6.8)), { frames: 400, degPerFrame: 0.227, halfKm: 121, pixelKm: 0.6, frameMs: 400 })).toBe(1);
  });

  it('frees every texture it bound, placeholders included', () => {
    const clipmap = new SolarShadowClipmap(source(), { levels: BASE });
    const textures = Object.values(clipmap.uniforms).map(u => (u as { value?: unknown }).value).filter((v): v is THREE.Texture => v instanceof THREE.Texture);
    const freed = new Set<THREE.Texture>();
    for (const t of textures) t.addEventListener('dispose', () => { freed.add(t); });
    clipmap.dispose();
    expect(textures).toContain(clipmap.uniforms.oldHz.value);
    expect(freed).toEqual(new Set(textures));
  });

  it('covers a cold footprint with its coarsest level first', () => {
    const shadow = make(), at = frameAt(0, 90, 0.4);
    let first = 0;
    for (let i = 1; !first && i < 200; i++) {
      shadow.update(at, R, null); clock += 16;
      if (shadow.describe('instrument', footprint(0, 90), at.footprint!, true).footprint!.covered === 1) first = i;
    }
    expect(first).toBeGreaterThan(1);
    expect(shadow.near.levelConfigs.at(-1)!.halfKm).toBe(320);
    expect(shadow.near.status.levels.map(l => l.valid)).toEqual([false, false, false, true]);
    expect(shadow.describe('instrument', footprint(0, 90), at.footprint!, true).state).toBe('building');
    for (let i = 0; i < 100; i++) { shadow.update(at, R, null); clock += 16; }
    expect(shadow.describe('instrument', footprint(0, 90), at.footprint!, true).state).toBe('ready');
  });

  it('says when the terrain, not the map, limits the shadows', () => {
    const at = frameAt(0, 2.5, 0.013), shadow = make(source(6.8));
    for (let i = 0; i < 100; i++) { shadow.update(at, R, null); clock += 16; }
    const status = shadow.describe('instrument', footprint(0, 2.5), at.footprint!, true);
    expect(status).toMatchObject({ state: 'source-limited', footprint: { covered: 1, resolved: 1, sourceLimited: 1, sourceKm: expect.closeTo(6.8, 5) } });
  });

  it('is never ready while off, out of range, or without terrain around the image', () => {
    const at = frameAt(0, 2.5, 0.013), describe = (shadow: ViewSolarShadow) => shadow.describe('instrument', footprint(0, 2.5), at.footprint!, true);
    const run = (shadow: ViewSolarShadow, frame = at) => { for (let i = 0; i < 100; i++) { shadow.update(frame, R, null); clock += 16; } return shadow; };
    const off = run(make()); off.setActive(false); run(off);
    expect(describe(off).state).toBe('off');
    const high = frameAt(0, 2.5, 0.013); high.camera.position.multiplyScalar(5); high.camera.updateMatrixWorld();
    expect(describe(run(make(), high)).state).toBe('out-of-range');
    const holes = source(); holes.elevationKm = () => null;
    expect(['building', 'partial']).toContain(describe(run(make(holes))).state);
  });
});

describe('levels fitted to a footprint', () => {
  const texel = (l: ClipmapLevelConfig) => 2 * l.halfKm / l.size;
  it('keeps the configured count, sizes and reach, and never goes finer than configured', () => {
    for (const pixelKm of [0.001, 0.05, 0.3, 1, 5, 100]) for (const cellKm of [0.01, 1, 7]) {
      const fitted = footprintLevels(BASE, pixelKm, cellKm);
      expect(fitted.map(l => l.size)).toEqual(BASE.map(l => l.size));
      expect(fitted.at(-1)!.halfKm).toBe(320);
      expect(texel(fitted[0]!)).toBeGreaterThanOrEqual(texel(BASE[0]!));
      expect(fitted.every((l, i) => !i || l.halfKm > fitted[i - 1]!.halfKm)).toBe(true);
    }
    expect(footprintLevels(BASE, 0.001, 0.01)).toBe(BASE);
  });
  it('holds its levels through small changes of range', () => {
    const fitted = footprintLevels(BASE, 1, 0.05);
    expect(texel(fitted[0]!)).toBeGreaterThan(texel(BASE[0]!));
    expect(footprintLevels(BASE, 1.3, 0.05, fitted)[0]!.halfKm).toBe(fitted[0]!.halfKm);
    expect(footprintLevels(BASE, 0.01, 0.05, fitted)).toBe(BASE);
  });
});
