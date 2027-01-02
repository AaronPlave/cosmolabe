import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory } from '@cosmolabe/core';
import { BodyMesh } from '../BodyMesh.js';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { AtmosphereMesh, getAtmospherePreset } from '../AtmosphereMesh.js';
import { SkyViewLUT } from '../SkyViewLUT.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import type { SolarExposurePolicy } from '../index.js';
import { resolveSolarExposure, solarIlluminance } from '../SolarRadiometry.js';
import { makeAerialPerspectiveUniforms } from '../AerialPerspective.js';

// Exercise the actual per-view refresh without constructing a WebGL renderer.
// The shell, globe hierarchy and aerial-perspective uniforms are real
// Three.js objects; no WebGL context is required for the per-view refresh.
describe('atmosphere planet frame', () => {
  it.each([false, true])('exposes stars for the instrument view and restores the main one (draw throws: %s)', throws => {
    const camera = new THREE.PerspectiveCamera();
    const instrumentCamera = new THREE.PerspectiveCamera();
    let exposure: number | null = 1;
    const setPhysicalExposure = vi.fn((value: number | null) => { exposure = value; });
    const beginSurfaceView = vi.fn(), endSurfaceView = vi.fn(), showMain = vi.fn();
    const state = {
      showForInstrument: vi.fn(() => showMain),
      bodyMeshes: new Map([['Bennu', { beginSurfaceView, endSurfaceView }]]),
      camera, starField: { setPhysicalExposure }, renderer: {} as { toneMappingExposure?: number }, scene: {},
      atmosphereMeshes: new Map(), _shownStops: { main: 0, instrument: 0 }, _lightingMode: 'natural', _enhancedStars: false, starsArePhysical: true,
      solarExposure: resolveSolarExposure({ mode: 'automatic' }),
      meteredBodies: () => [], openSkyFor: (observer: THREE.Camera) => (observer === camera ? 2 : 9),
      exposeFor: (UniverseRenderer.prototype as unknown as { exposeFor: (camera: THREE.Camera) => void }).exposeFor,
      updateAtmospheres: vi.fn((observer: THREE.Camera, _renderSkyView?: boolean) => { state.exposeFor(observer); }),
      instrumentView: { camera: instrumentCamera, render: vi.fn(() => {
        expect(exposure).toBe(2 ** 9);
        expect(state.renderer.toneMappingExposure).toBe(2 ** 9);
        if (throws) throw new Error('instrument draw failed');
      }) },
    };
    const draw = (UniverseRenderer.prototype as unknown as { renderInstrumentScene: () => void }).renderInstrumentScene;
    if (throws) expect(() => draw.call(state)).toThrow('instrument draw failed');
    else draw.call(state);
    expect(state.updateAtmospheres.mock.calls).toEqual([[instrumentCamera], [camera, false]]);
    expect(beginSurfaceView.mock.calls).toEqual([[instrumentCamera]]);
    expect(endSurfaceView.mock.calls).toEqual([[camera]]);
    // What the instrument's own camera shows is put back before the main view is metered again.
    expect(showMain).toHaveBeenCalledTimes(1);
    expect(showMain.mock.invocationCallOrder[0]).toBeLessThan(state.updateAtmospheres.mock.invocationCallOrder[1]);
    expect(exposure).toBe(4);
    expect(state._shownStops).toEqual({ main: 2, instrument: 9 });
    // Enhanced stars are the same in both, whatever either is exposed at.
    state._enhancedStars = true; state.starsArePhysical = false;
    state.exposeFor(instrumentCamera);
    expect(exposure).toBeNull();
  });

  it('restores the main sky texture without reintegrating either observer lookup', () => {
    // Supply a renderer stub after construction to skip unrelated static LUT
    // initialization, while exercising real SkyViewLUT rendering and selection.
    const atmosphere = new AtmosphereMesh(6371, getAtmospherePreset('Earth')!);
    const renderer = { autoClear: true, getRenderTarget: () => null,
      setRenderTarget: vi.fn(), render: vi.fn() };
    const state = atmosphere as unknown as { _renderer: THREE.WebGLRenderer; _skyView: SkyViewLUT };
    state._renderer = renderer as unknown as THREE.WebGLRenderer;
    state._skyView = new SkyViewLUT((atmosphere.material as THREE.ShaderMaterial).uniforms);
    const uniforms = (atmosphere.material as THREE.ShaderMaterial).uniforms;
    const main = new THREE.Vector3(0, 0.99, 0);
    const instrument = new THREE.Vector3(0.99, 0, 0);
    const sun = new THREE.Vector3(0, 100, 0);
    try {
      atmosphere.update(main, sun);
      const mainTexture = uniforms.uSkyViewLUT.value;
      atmosphere.update(instrument, sun, undefined, undefined, undefined, undefined, 'instrument');
      expect(uniforms.uSkyViewLUT.value).not.toBe(mainTexture);
      atmosphere.update(main, sun, undefined, undefined, undefined, undefined, 'main', false);
      expect(uniforms.uSkyViewLUT.value).toBe(mainTexture);
      expect(renderer.render).toHaveBeenCalledTimes(2);
    } finally { atmosphere.dispose(); }
  });

  it.each<SolarExposurePolicy>([
    { mode: 'normalized' },
    { mode: 'fixed-reference' },
    { mode: 'fixed-reference', stops: 3 },
  ])('refreshes transport matrices and sunlight for $mode ($stops)', solarExposurePolicy => {
    const scaleFactor = 1e-6;
    const model = normalizeAtmosphere(getAtmospherePreset('Saturn')!);
    const body = new BodyMesh(new Body({ name: 'Saturn', geometryType: 'Globe',
      radii: [60268, 60268, 54364], trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const scene = new THREE.Scene();
    scene.add(body);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0.1, 0.2, 0.3);
    const atmosphere = new AtmosphereMesh(60268, getAtmospherePreset('Saturn')!);
    const update = vi.spyOn(atmosphere, 'update');
    scene.add(atmosphere);
    const ap = makeAerialPerspectiveUniforms(model, 60268, scaleFactor, null);
    const solarExposure = resolveSolarExposure(solarExposurePolicy);
    const state = { solarExposure, scaleFactor, bodyMeshes: new Map([['Saturn', body]]),
      atmosphereMeshes: new Map([['Saturn', { atm: atmosphere, parentName: 'Saturn' }]]),
      aerialPerspectiveUniforms: new Map([['Saturn', ap]]),
      exposeFor: () => {}, _shadowOccluderCache: new Map(), _sunRadiusKm: 695000 };
    const refresh = (UniverseRenderer.prototype as unknown as {
      updateAtmospheres: (camera: THREE.Camera) => void;
    }).updateAtmospheres;
    try {
      body.updatePosition([100000, 200000, -300000], 0, scaleFactor);
      body.applyMeshScale(scaleFactor);
      scene.updateMatrixWorld(true); // The previous rendered frame.
      for (const position of [[150000, 210000, -320000], [90000, 240000, -350000]]) {
        body.updatePosition(position as [number, number, number], 0, scaleFactor);
        body.mesh.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.7);
        refresh.call(state, camera);
        expect(update.mock.lastCall?.[8]).toBe(solarExposure.policy);
        // Sunlight at the body, wherever the camera is; the multiplier belongs to the display response.
        const light = (atmosphere.material as THREE.ShaderMaterial).uniforms.lightColor.value as THREE.Vector3;
        const expected = 2 * solarIlluminance(solarExposure.policy, Math.hypot(...position));
        expect(light.x / expected).toBeCloseTo(1, 6);
        expect(ap.uAPLightColor.value.toArray()).toEqual(light.toArray());
        // Rendering now updates the hierarchy. The transport matrices must
        // already describe exactly this frame, rather than catching up next time.
        scene.updateMatrixWorld(true);
        expect(ap.uAPPlanetToWorld.value.elements).toEqual(body.mesh.matrixWorld.elements);
        const origin = new THREE.Vector3().applyMatrix4(body.mesh.matrixWorld)
          .applyMatrix4(ap.uAPWorldToPlanet.value);
        expect(origin.length()).toBeLessThan(1e-8);
      }
    } finally { atmosphere.dispose(); body.dispose(); }
  });
});
