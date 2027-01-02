import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { ObservationProjectionLayer } from '../surface/ObservationProjectionLayer.js';

type Main = { instrumentOnly: boolean; drawSolarOptics: boolean } | null;
type Pass = { renderSurfaceTiles(camera: THREE.PerspectiveCamera, main: Main, instrumentProjections?: boolean): void };

// Only the members the mission-site tile pass touches, with one visible site.
function harness(fail: 'tiles' | 'holdouts' | null = null) {
  const camera = new THREE.PerspectiveCamera(40, 1.5, 0.5, 9000);
  camera.position.set(10, 20, 30);
  camera.updateMatrixWorld(true);
  const projection = camera.projectionMatrix.clone();
  const overlay = {
    group: { visible: true }, distanceTo: () => 5, foregroundDistanceTo: () => 4,
    setCameraRelativeTransform: vi.fn(),
  };
  const grid: (THREE.Vector3 | null)[] = [];
  const site = {
    hasSurfaceTiles: true, visible: true, position: new THREE.Vector3(1, 2, 3),
    mesh: { quaternion: new THREE.Quaternion(), visible: false }, terrainTileGroup: null,
    getSurfaceOverlays: () => [overlay], getDskDepthMeshes: () => [],
    setGridCameraRelativeOrigin: vi.fn((origin: THREE.Vector3 | null) => { grid.push(origin && origin.clone()); }),
    updateSurfaceTileTransforms: vi.fn(),
  };
  const tileScene = new THREE.Scene();
  const order: string[] = [];
  const state = {
    bodyMeshes: new Map([['Mars', site]]), scaleFactor: 1, tileScene,
    renderer: {
      clearDepth: vi.fn(() => order.push('clearDepth')),
      render: vi.fn((scene: THREE.Object3D, cam: THREE.PerspectiveCamera) => {
        order.push(scene === tileScene ? `tiles near=${cam.near}` : 'foreground');
        if (scene === tileScene && fail === 'tiles') throw new Error('tile draw failed');
      }),
    },
    siteForegroundDepth: { clipDistance: { value: 0 }, update: vi.fn(), scene: new THREE.Scene() },
    renderSurfaceTileHoldouts: vi.fn(() => { if (fail === 'holdouts') throw new Error('holdout draw failed'); }),
    surfaceRasters: { render: vi.fn() },
    observationProjections: { render: vi.fn(() => order.push('site drape')), renderInstrumentOverlay: vi.fn(() => order.push('instrument site drape')) },
    geographicVectors: { render: vi.fn() },
    sunGlareEffect: null,
    sceneBuffer: {
      keepDepth: vi.fn(() => order.push('keep depth')),
      drawForeground: vi.fn((draw: () => void) => { order.push('covering annotations'); draw(); }),
    },
  };
  const run = (main: Main, instrumentProjections = false) =>
    (UniverseRenderer.prototype as unknown as Pass).renderSurfaceTiles.call(state, camera, main, instrumentProjections);
  const expectRestored = () => {
    expect(camera.position.toArray()).toEqual([10, 20, 30]);
    expect([camera.near, camera.far]).toEqual([0.5, 9000]);
    expect(camera.matrixWorld.elements.slice(12, 15)).toEqual([10, 20, 30]);
    expect(camera.projectionMatrix.equals(projection)).toBe(true);
    expect(site.updateSurfaceTileTransforms).toHaveBeenCalledTimes(1);
  };
  return { camera, site, overlay, state, order, grid, run, expectRestored };
}

describe('mission-site tile pass', () => {
  it('draws camera-relative with its own near plane, then restores the camera and sites', () => {
    const h = harness();
    h.run({ instrumentOnly: false, drawSolarOptics: false });
    expect(h.overlay.setCameraRelativeTransform).toHaveBeenCalledWith(h.site.position, h.site.mesh.quaternion, 1, new THREE.Vector3(10, 20, 30));
    expect(h.order).toEqual(['keep depth', 'clearDepth', 'foreground', 'covering annotations', 'tiles near=0.05', 'site drape']);
    expect(h.grid).toEqual([new THREE.Vector3(10, 20, 30), null]);
    h.expectRestored();
  });

  it.each([['main', { instrumentOnly: false, drawSolarOptics: true }], ['instrument', null]] as const)(
    'restores the camera, site transforms and grid origin when the %s tile draw fails', (_, main) => {
      const h = harness('tiles');
      expect(() => h.run(main, main === null)).toThrow('tile draw failed');
      h.expectRestored();
      // The main view's grid went camera-relative for the tiles, and is back.
      expect(h.grid).toEqual(main ? [new THREE.Vector3(10, 20, 30), null] : []);
      expect(h.state.observationProjections.render).not.toHaveBeenCalled();
      expect(h.state.observationProjections.renderInstrumentOverlay).not.toHaveBeenCalled();
    });

  it('restores the camera when the holdout pass fails before the tiles', () => {
    const h = harness('holdouts');
    expect(() => h.run(null)).toThrow('holdout draw failed');
    h.expectRestored();
  });

  it('drapes the instrument projections on the sites in the tile pass, not the main view overlays', () => {
    const h = harness();
    h.run(null, true);
    expect(h.order).toEqual(['keep depth', 'clearDepth', 'foreground', 'covering annotations', 'tiles near=0.05', 'instrument site drape']);
    expect(h.state.observationProjections.renderInstrumentOverlay).toHaveBeenCalledWith(
      h.state.renderer, h.camera, expect.anything(), new THREE.Vector3(10, 20, 30));
    expect(h.state.surfaceRasters.render).not.toHaveBeenCalled();
    expect(h.grid).toEqual([]);
    h.expectRestored();
  });

  it('touches nothing when no site is in view', () => {
    const h = harness();
    h.overlay.group.visible = false;
    h.run({ instrumentOnly: false, drawSolarOptics: false });
    expect(h.order).toEqual([]);
    expect(h.site.updateSurfaceTileTransforms).not.toHaveBeenCalled();
  });
});

describe('instrument surface pass order', () => {
  // As in the main view: projections onto the surface share Pass 1 depth, before the
  // tile pass clears depth and redraws it in its own camera-relative range.
  it.each([['spice', true], ['acquisition', false]] as const)('with %s pointing', (pointing, projections) => {
    const calls: string[] = [];
    const camera = new THREE.PerspectiveCamera(), instrumentCamera = new THREE.PerspectiveCamera();
    const state = {
      bodyMeshes: new Map([['Moon', { beginSurfaceView: vi.fn(), endSurfaceView: vi.fn() }]]),
      camera, renderer: {}, scene: {}, starField: null,
      updateAtmospheres: vi.fn(), showForInstrument: () => () => {},
      observationProjections: { renderInstrument: vi.fn(() => calls.push('projections')) },
      renderSurfaceTiles: vi.fn((cam: THREE.Camera, main: Main, drape: boolean) => {
        calls.push(`tiles ${cam === instrumentCamera} ${main} ${drape}`);
      }),
      instrumentView: { camera: instrumentCamera, pointing, render: vi.fn((_r: unknown, _s: unknown, _b: unknown, after: () => void) => after()) },
    };
    (UniverseRenderer.prototype as unknown as { renderInstrumentScene(): void }).renderInstrumentScene.call(state);
    expect(calls).toEqual(projections ? ['projections', 'tiles true null true'] : ['tiles true null false']);
  });
});

describe('observation drape on site tiles', () => {
  it('keeps the instrument pass inside its viewport, and the main pass full-frame', () => {
    type Surfaces = (renderer: unknown, camera: unknown, bodies: unknown, overlays: boolean, origin: THREE.Vector3, instrument: boolean) => void;
    const renderSurfaces = vi.fn<Surfaces>();
    const layer = Object.assign(Object.create(ObservationProjectionLayer.prototype), { renderSurfaces }) as ObservationProjectionLayer;
    const origin = new THREE.Vector3(4, 5, 6);
    layer.renderInstrumentOverlay({} as THREE.WebGLRenderer, new THREE.PerspectiveCamera(), [], origin);
    layer.render({} as THREE.WebGLRenderer, new THREE.PerspectiveCamera(), [], true, origin);
    expect(renderSurfaces.mock.calls.map(c => [c[3], c[4], c[5]])).toEqual([[true, origin, true], [true, origin, false]]);
  });
});
