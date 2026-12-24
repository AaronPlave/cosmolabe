import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Universe } from '@cosmolabe/core';
import { UniverseRenderer } from '../UniverseRenderer.js';
import type { RendererPlugin } from '../plugins/RendererPlugin.js';
import { SURFACE_TILE_HOLDOUT_LAYER } from '../SurfaceTileHoldout.js';

// Only the members `use` touches.
const harness = () => {
  const universe = new Universe();
  const r = Object.assign(Object.create(UniverseRenderer.prototype), { plugins: [], universe, _ctx: {} }) as UniverseRenderer;
  return { r, universe };
};

describe('UniverseRenderer.use', () => {
  it('removes and disposes a plugin whose setup throws, and rethrows', () => {
    const { r, universe } = harness();
    const dispose = vi.fn();
    const failing: RendererPlugin = { name: 'failing', onSceneSetup: () => { throw new Error('setup'); }, dispose };
    const ok: RendererPlugin = { name: 'ok' };
    r.use(ok);
    expect(() => r.use(failing)).toThrow('setup');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(r.getPlugins()).toEqual([ok]);
    // The universe no longer calls it either.
    const onTimeChange = vi.fn();
    failing.onTimeChange = onTimeChange;
    universe.setTime(1);
    expect(onTimeChange).not.toHaveBeenCalled();
  });

  it('disposes each plugin once when the renderer and then the universe go', () => {
    const { r, universe } = harness();
    const dispose = vi.fn();
    r.use({ name: 'p', dispose });
    (r as unknown as { disposePlugins(): void }).disposePlugins();
    universe.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(r.getPlugins()).toEqual([]);
  });

  it('keeps disposing the others when one plugin\'s disposer throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { r, universe } = harness();
    const later = vi.fn();
    r.use({ name: 'throws', dispose: () => { throw new Error('dispose'); } });
    r.use({ name: 'later', dispose: later });
    expect(() => (r as unknown as { disposePlugins(): void }).disposePlugins()).not.toThrow();
    expect(later).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => universe.dispose()).not.toThrow();
    warn.mockRestore();
  });
});

describe('UniverseRenderer surface tile holdouts', () => {
  // Only the members renderSurfaceTileHoldouts touches.
  const holdoutHarness = () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    camera.layers.set(0);
    const calls: Array<{ position: number[]; mask: number; override: THREE.Material | null }> = [];
    const renderer = { render: vi.fn(() => calls.push({ position: camera.position.toArray(), mask: camera.layers.mask, override: scene.overrideMaterial })) };
    const material = new THREE.MeshBasicMaterial({ colorWrite: false });
    const r = Object.assign(Object.create(UniverseRenderer.prototype), { scene, camera, renderer, surfaceTileHoldoutMaterial: material });
    const run = (cameraPosition: THREE.Vector3, models = false) => (r as unknown as { renderSurfaceTileHoldouts(c: THREE.Camera, p: THREE.Vector3, models: boolean): void })
      .renderSurfaceTileHoldouts(camera, cameraPosition, models);
    return { scene, camera, renderer, material, calls, run };
  };

  it('writes holdout depth from the real camera position, then restores the tile pass state', () => {
    const { scene, camera, material, calls, run } = holdoutHarness();
    const link = new THREE.Line();
    link.layers.enable(SURFACE_TILE_HOLDOUT_LAYER);
    scene.add(link);
    run(new THREE.Vector3(1, 2, 3));
    expect(calls).toEqual([{ position: [1, 2, 3], mask: 1 << SURFACE_TILE_HOLDOUT_LAYER, override: material }]);
    // The tile pass's camera-relative state is back for the tiles.
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
    expect(camera.matrixWorld.elements[12]).toBe(0);
    expect(camera.layers.mask).toBe(1);
    expect(scene.overrideMaterial).toBeNull();
  });

  it('skips the render when nothing visible is on the holdout layer', () => {
    const { scene, renderer, run } = holdoutHarness();
    scene.add(new THREE.Line());
    const hidden = new THREE.Line();
    hidden.layers.enable(SURFACE_TILE_HOLDOUT_LAYER);
    hidden.visible = false;
    scene.add(hidden);
    run(new THREE.Vector3(1, 2, 3));
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it('also holds out the models of a view that drew them before the tiles', () => {
    const { scene, calls, run } = holdoutHarness();
    const model = new THREE.Mesh();
    model.layers.set(1);
    scene.add(model);
    run(new THREE.Vector3(1, 2, 3));
    expect(calls).toHaveLength(0);
    run(new THREE.Vector3(1, 2, 3), true);
    expect(calls.map(c => c.mask)).toEqual([1 << SURFACE_TILE_HOLDOUT_LAYER | 1 << 1]);
  });

  it('ignores lights and empty objects, which enable every layer', () => {
    const { scene, renderer, run } = holdoutHarness();
    // The renderer's own lights are lit on every layer, as here.
    const ambient = new THREE.AmbientLight();
    const sun = new THREE.DirectionalLight();
    const group = new THREE.Group();
    for (const object of [ambient, sun, group]) {
      object.layers.enableAll();
      scene.add(object);
    }
    run(new THREE.Vector3(1, 2, 3));
    expect(renderer.render).not.toHaveBeenCalled();

    // A real link alongside them still gets its holdout.
    const link = new THREE.Line();
    link.layers.enable(SURFACE_TILE_HOLDOUT_LAYER);
    scene.add(link);
    run(new THREE.Vector3(1, 2, 3));
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });
});
