import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory } from '@cosmolabe/core';
import { BodyMesh } from '../BodyMesh.js';
import { LoadLimiter } from '../GlobeTextureResidency.js';

// Issue #88: on a constrained device a globe's maps are not fetched, decoded or
// uploaded until the body is on screen and big enough, and are freed again
// when it recedes. Nothing reaches the initial-asset tracker.

afterEach(() => { vi.restoreAllMocks(); });

function globe(): BodyMesh {
  const body = new Body({ name: 'Moon', trajectory: new FixedPointTrajectory([0, 0, 0]), radii: [1737, 1737, 1737], geometryType: 'Globe' });
  return new BodyMesh(body);
}

function material(bm: BodyMesh): THREE.MeshStandardMaterial | THREE.MeshPhongMaterial {
  return bm.mesh.material as THREE.MeshStandardMaterial;
}

/** Lets the per-tier chains and the limiter settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('deferred globe textures', () => {
  it('loads nothing at scene open and each tier only once the body is large enough', async () => {
    const bm = globe();
    const calls: string[] = [];
    bm.deferGlobeTextures({
      base: async () => { calls.push('base'); material(bm).map = new THREE.Texture(); },
      detail: async () => { calls.push('detail'); material(bm).normalMap = new THREE.Texture(); },
    }, new LoadLimiter(1), { baseAtPx: 6, detailAtPx: 100, releaseDelayMs: 1000 });
    expect(bm.hasDeferredGlobeTextures).toBe(true);

    bm.updateGlobeTextureResidency(true, 2, 0);
    bm.updateGlobeTextureResidency(false, 500, 16);
    await settle();
    expect(calls).toEqual([]);

    bm.updateGlobeTextureResidency(true, 20, 32);
    await settle();
    expect(calls).toEqual(['base']);
    expect(material(bm).map).not.toBeNull();
    expect(material(bm).normalMap).toBeNull();

    bm.updateGlobeTextureResidency(true, 200, 48);
    await settle();
    expect(calls).toEqual(['base', 'detail']);
    expect(bm.residentGlobeTextureTiers).toEqual(['base', 'detail']);
    bm.dispose();
  });

  it('frees a receding tier on the GPU and restores the untextured colour', async () => {
    const bm = globe();
    const mat = material(bm);
    const untextured = mat.color.getHex();
    const base = new THREE.Texture();
    const normal = new THREE.Texture();
    const freed = { base: vi.spyOn(base, 'dispose'), normal: vi.spyOn(normal, 'dispose') };
    bm.deferGlobeTextures({
      base: async () => { mat.map = base; mat.color.setHex(0xffffff); },
      detail: async () => { mat.normalMap = normal; },
    }, new LoadLimiter(1), { baseAtPx: 6, detailAtPx: 100, releaseDelayMs: 1000 });

    bm.updateGlobeTextureResidency(true, 200, 0);
    await settle();
    bm.updateGlobeTextureResidency(true, 20, 100);
    bm.updateGlobeTextureResidency(true, 20, 1100);
    await settle();
    expect(freed.normal).toHaveBeenCalledOnce();
    expect(mat.normalMap).toBeNull();
    expect(mat.map).toBe(base);

    bm.updateGlobeTextureResidency(false, 20, 1200);
    bm.updateGlobeTextureResidency(false, 20, 2200);
    await settle();
    expect(freed.base).toHaveBeenCalledOnce();
    expect(mat.map).toBeNull();
    expect(mat.color.getHex()).toBe(untextured);
    expect(bm.residentGlobeTextureTiers).toEqual([]);
    bm.dispose();
  });

  it('drops a load that finishes after its tier was released', async () => {
    const bm = globe();
    const mat = material(bm);
    let finish!: () => void;
    const texture = new THREE.Texture();
    const freed = vi.spyOn(texture, 'dispose');
    bm.deferGlobeTextures({
      detail: () => new Promise<void>(resolve => { finish = () => { mat.normalMap = texture; resolve(); }; }),
    }, new LoadLimiter(1), { detailAtPx: 100, releaseDelayMs: 0 });

    bm.updateGlobeTextureResidency(true, 200, 0);
    await settle();
    bm.updateGlobeTextureResidency(false, 200, 10);
    finish();
    await settle();
    expect(mat.normalMap).toBeNull();
    expect(freed).toHaveBeenCalled();
    bm.dispose();
  });

  it('decodes one map at a time across globes, and skips a queued one that left the view', async () => {
    const limiter = new LoadLimiter(1);
    const moon = globe(), other = globe();
    let finishMoon!: () => void;
    let otherLoaded = false;
    moon.deferGlobeTextures({ base: () => new Promise<void>(resolve => { finishMoon = resolve; }) }, limiter, { baseAtPx: 6, releaseDelayMs: 0 });
    other.deferGlobeTextures({ base: async () => { otherLoaded = true; } }, limiter, { baseAtPx: 6, releaseDelayMs: 0 });

    moon.updateGlobeTextureResidency(true, 50, 0);
    other.updateGlobeTextureResidency(true, 50, 0);
    await settle();
    expect([limiter.active, limiter.waiting]).toEqual([1, 1]);
    other.updateGlobeTextureResidency(false, 50, 5);
    finishMoon();
    await settle();
    expect(otherLoaded).toBe(false);
    expect(limiter.active).toBe(0);
    moon.dispose(); other.dispose();
  });

  it('retries a failed load when the body is wanted again', async () => {
    const bm = globe();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    bm.deferGlobeTextures({ base: async () => { attempts++; if (attempts === 1) throw new Error('HTTP 503'); } },
      new LoadLimiter(1), { baseAtPx: 6 });
    bm.updateGlobeTextureResidency(true, 50, 0);
    await settle();
    expect(bm.residentGlobeTextureTiers).toEqual([]);
    bm.updateGlobeTextureResidency(true, 50, 16);
    await settle();
    expect(attempts).toBe(2);
    expect(bm.residentGlobeTextureTiers).toEqual(['base']);
    bm.dispose();
  });

  it('frees the maps of a disposed globe and ignores loads that land afterwards', async () => {
    const bm = globe();
    const mat = material(bm);
    const base = new THREE.Texture();
    const freed = vi.spyOn(base, 'dispose');
    let finish!: () => void;
    bm.deferGlobeTextures({ base: () => new Promise<void>(resolve => { finish = () => { mat.map = base; resolve(); }; }) },
      new LoadLimiter(1), { baseAtPx: 6 });
    bm.updateGlobeTextureResidency(true, 50, 0);
    await settle();
    bm.dispose();
    finish();
    await settle();
    expect(mat.map).toBeNull();
    expect(freed).toHaveBeenCalled();
  });
});
