import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerrainManager } from '../TerrainManager.js';

/**
 * Additional views (an instrument view) drive their own terrain selection
 * (#486 review): each gets a traversal camera on the same tiles renderer, at
 * its own resolution, and loses it when the view goes away.
 */
const R = 1737.4;
const SCALE = 1e-3; // scene units per km

const renderer = {
  getSize: (v: THREE.Vector2) => v.set(1200, 800),
  getDrawingBufferSize: (v: THREE.Vector2) => v.set(1200, 800),
  getPixelRatio: () => 1,
  domElement: { width: 1200, height: 800 },
} as unknown as THREE.WebGLRenderer;

function setup() {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  const tm = new TerrainManager({ type: '3dtiles', url: 'https://example.invalid/tileset.json' }, R, undefined as unknown as THREE.WebGLRenderer);
  tm.group.scale.setScalar(SCALE);
  tm.group.updateMatrixWorld(true);
  const tiles = (tm as unknown as { tiles: { setCamera(c: THREE.Camera): void; setResolution(c: THREE.Camera, w: number, h: number): void; deleteCamera(c: THREE.Camera): void } }).tiles;
  const cameras = new Set<THREE.Camera>();
  const resolution = new Map<THREE.Camera, [number, number]>();
  vi.spyOn(tiles, 'setCamera').mockImplementation(c => { cameras.add(c); });
  vi.spyOn(tiles, 'setResolution').mockImplementation((c, w, h) => { resolution.set(c, [w, h]); });
  vi.spyOn(tiles, 'deleteCamera').mockImplementation(c => { cameras.delete(c); });
  vi.spyOn(tiles as unknown as { setResolutionFromRenderer(c: THREE.Camera, r: THREE.WebGLRenderer): void }, 'setResolutionFromRenderer').mockImplementation(() => {});
  // Main camera far from the Moon, looking away; an instrument 50 km up, looking down.
  const body = new THREE.Vector3(0, 0, 0);
  const main = new THREE.PerspectiveCamera(45, 1.5, 1e-9, 1e3);
  main.position.set(0, 0, 20 * R * SCALE);
  main.lookAt(0, 0, 40 * R * SCALE);
  main.updateMatrixWorld();
  const instrument = new THREE.PerspectiveCamera(2.85, 1, 1e-9, 1e3);
  instrument.position.set((R + 50) * SCALE, 0, 0);
  instrument.lookAt(body);
  instrument.updateMatrixWorld();
  return { tm, cameras, resolution, body, main, instrument };
}

describe('terrain driven by additional views', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('adds a traversal camera for an instrument view, at its own pose, field of view and image height', () => {
    const { tm, cameras, resolution, body, main, instrument } = setup();
    tm.update(main, renderer, body, null);
    const mainOnly = new Set(cameras);
    tm.update(main, renderer, body, null, [{ camera: instrument, height: 512 }]);
    const added = [...cameras].filter(c => !mainOnly.has(c)) as THREE.PerspectiveCamera[];
    expect(added).toHaveLength(1);
    const view = added[0]!;
    expect(view).not.toBe(instrument); // its own clip planes, never the instrument camera's
    expect(view.fov).toBe(instrument.fov);
    expect(view.position.toArray()).toEqual(instrument.position.toArray());
    expect(view.quaternion.angleTo(instrument.quaternion)).toBe(0);
    expect(resolution.get(view)).toEqual([512, 512]);
    expect(view.far / view.near).toBeLessThanOrEqual(1e5);
  });

  it('removes the traversal camera when the view goes away, leaving single-view selection as before', () => {
    const { tm, cameras, body, main, instrument } = setup();
    tm.update(main, renderer, body, null);
    const mainOnly = new Set(cameras);
    tm.update(main, renderer, body, null, [{ camera: instrument, height: 512 }]);
    tm.update(main, renderer, body, null);
    expect(cameras).toEqual(mainOnly);
  });
});
