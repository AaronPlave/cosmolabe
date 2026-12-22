import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { CONSTRAINED_DEVICE_BUDGET, STANDARD_DEVICE_BUDGET, type DeviceBudget } from '../DeviceBudget.js';

// Issue #88: an on-demand globe's maps are wanted by every view that draws
// them, not only the main camera: an instrument camera, in picture-in-picture
// or full screen, and a runtime-imagery reference surface that samples the
// sphere's maps while the sphere itself is hidden.

interface FakeGlobe {
  body: { name: string };
  hasDeferredGlobeTextures: boolean;
  present: boolean;
  visible: boolean;
  globeMapsDrawn: boolean;
  displayRadius: number;
  position: THREE.Vector3;
  updateGlobeTextureResidency: ReturnType<typeof vi.fn>;
}

function fakeGlobe(position: THREE.Vector3, drawn = true): FakeGlobe {
  return {
    body: { name: 'Moon' }, hasDeferredGlobeTextures: true, present: true, visible: true, globeMapsDrawn: drawn,
    displayRadius: 1737, position, updateGlobeTextureResidency: vi.fn(),
  };
}

function camera(position: THREE.Vector3, lookAt: THREE.Vector3, fov = 50): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(fov, 1, 1e-3, 1e9);
  c.position.copy(position);
  c.lookAt(lookAt);
  c.updateMatrixWorld();
  c.updateProjectionMatrix();
  return c;
}

function harness(globes: FakeGlobe[], deviceBudget: DeviceBudget = CONSTRAINED_DEVICE_BUDGET) {
  const state = Object.assign(Object.create(UniverseRenderer.prototype), {
    deviceBudget,
    scaleFactor: 1e-3,
    renderer: { getPixelRatio: () => 2 },
    bodyMeshes: new Map(globes.map((g, i) => [`g${i}`, g])),
    globeTextureBounds: new THREE.Sphere(),
    globeTextureViewProjection: new THREE.Matrix4(),
  }) as { updateGlobeTextureResidency(views: { camera: THREE.Camera; height: number }[]): void };
  return state;
}

describe('globe map demand across views', () => {
  const moonAt = new THREE.Vector3(1000, 0, 0);

  it('counts a body seen only by the instrument camera, at the instrument\'s scale', () => {
    const moon = fakeGlobe(moonAt);
    const state = harness([moon]);
    const main = camera(new THREE.Vector3(0, 0, 0), new THREE.Vector3(-1000, 0, 0));
    const instrument = camera(new THREE.Vector3(0, 0, 0), moonAt, 5);
    state.updateGlobeTextureResidency([{ camera: main, height: 1600 }, { camera: instrument, height: 2048 }]);
    const [inView, projected] = moon.updateGlobeTextureResidency.mock.calls[0];
    expect(inView).toBe(true);
    // 1.737 scene units at 1000, 5° field, 1024 CSS px tall: about 20 px.
    expect(projected).toBeGreaterThan(15);
    expect(projected).toBeLessThan(25);
  });

  it('takes the largest size among the views that see it', () => {
    const moon = fakeGlobe(moonAt);
    const state = harness([moon]);
    const main = camera(new THREE.Vector3(0, 0, 0), moonAt, 50);
    const instrument = camera(new THREE.Vector3(0, 0, 0), moonAt, 1);
    state.updateGlobeTextureResidency([{ camera: main, height: 1600 }]);
    state.updateGlobeTextureResidency([{ camera: main, height: 1600 }, { camera: instrument, height: 1600 }]);
    const alone = moon.updateGlobeTextureResidency.mock.calls[0][1];
    const both = moon.updateGlobeTextureResidency.mock.calls[1][1];
    expect(both).toBeGreaterThan(alone * 40);
  });

  it('keeps maps wanted while a runtime-imagery surface samples them, and not while nothing draws them', () => {
    const covered = fakeGlobe(moonAt, true);
    const hidden = fakeGlobe(moonAt, false);
    const state = harness([covered, hidden]);
    state.updateGlobeTextureResidency([{ camera: camera(new THREE.Vector3(0, 0, 0), moonAt), height: 1600 }]);
    expect(covered.updateGlobeTextureResidency.mock.calls[0][0]).toBe(true);
    expect(hidden.updateGlobeTextureResidency.mock.calls[0][0]).toBe(false);
  });

  it('treats a full-screen instrument as the only view', () => {
    const moon = fakeGlobe(moonAt);
    const state = harness([moon]);
    const instrument = camera(new THREE.Vector3(0, 0, 0), new THREE.Vector3(-1000, 0, 0), 5);
    state.updateGlobeTextureResidency([{ camera: instrument, height: 2048 }]);
    expect(moon.updateGlobeTextureResidency.mock.calls[0][0]).toBe(false);
  });

  it('does nothing on a desktop, whose maps load at scene open', () => {
    const moon = fakeGlobe(moonAt);
    harness([moon], STANDARD_DEVICE_BUDGET).updateGlobeTextureResidency([{ camera: camera(new THREE.Vector3(), moonAt), height: 1600 }]);
    expect(moon.updateGlobeTextureResidency).not.toHaveBeenCalled();
  });
});
