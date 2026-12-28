import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory, bodySurfaceCoordinates } from '@cosmolabe/core';
import { applyGraticuleToScene, makeGraticuleUniforms } from '../GraticuleShader.js';
import { TerrainManager } from '../TerrainManager.js';
import type { Tile } from '3d-tiles-renderer';

const coordinates = bodySurfaceCoordinates(new Body({ name: 'Moon', trajectory: new FixedPointTrajectory([0, 0, 0]),
  radii: [1737.4, 1737.4, 1737.4], geometryType: 'Globe' }))!;
const renderer = undefined as unknown as THREE.WebGLRenderer;
function compile(material: THREE.Material) {
  const shader = { vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms) };
  material.onBeforeCompile(shader as Parameters<typeof material.onBeforeCompile>[0], renderer);
  return shader;
}

describe('graticule surface materials', () => {
  for (const resident of [false, true]) {
    it(`preserves upstream fade updates and eviction for ${resident ? 'resident' : 'new'} terrain tiles`, () => {
      const tm = new TerrainManager({ type: 'quantized-mesh', url: 'https://example.invalid/moon/', fadeDurationMs: 300 },
        [1737.4, 1737.4, 1737.4], renderer);
      const scene = new THREE.Group();
      const material = new THREE.MeshStandardMaterial();
      const disposed = vi.fn(); material.addEventListener('dispose', disposed);
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(1737400, 8, 4), material);
      scene.add(mesh); tm.group.add(scene);
      const tile = { content: { uri: '0/0/0.terrain' }, traversal: { visible: false, active: false },
        engineData: { scene, materials: [material], geometry: [mesh.geometry], textures: [] } };
      const uniforms = makeGraticuleUniforms(coordinates);
      if (!resident) tm.enableGraticule(uniforms, new THREE.Matrix4());
      tm.tiles.dispatchEvent({ type: 'load-model', scene, tile: tile as unknown as Tile, url: 'https://example.invalid/moon/0/0/0.terrain' });
      // Exercise the actual upstream plugin's WeakMap-based update path.
      const plugin = tm.tiles.getPluginByName('FADE_TILES_PLUGIN') as unknown as {
        _fadeMaterialManager: { setFade(scene: THREE.Object3D, fadeIn: number, fadeOut: number): void };
      };
      plugin._fadeMaterialManager.setFade(scene, 0.25, 0);
      if (resident) tm.enableGraticule(uniforms, new THREE.Matrix4());
      const shader = compile(mesh.material);
      expect(mesh.material).toBe(material);
      expect(material.defines!.FEATURE_FADE).toBe(1);
      expect(shader.uniforms.fadeIn.value).toBe(0.25);
      expect(shader.vertexShader).toContain('mat3(uGridViewToBody) * (modelViewMatrix');
      expect(shader.fragmentShader).toContain('mix(gl_FragColor.rgb, grid.rgb, grid.a * horizon * uGridVisible * uGridOpacity)');
      plugin._fadeMaterialManager.setFade(scene, 1, 0);
      expect(shader.uniforms.fadeIn.value).toBe(1);
      expect(material.defines!.FEATURE_FADE).toBe(0);
      expect(disposed).not.toHaveBeenCalled();
      // Actual TilesRenderer eviction must dispose the material being rendered.
      (tm.tiles as unknown as { disposeTile(tile: unknown): void }).disposeTile(tile);
      expect(disposed).toHaveBeenCalledTimes(1);
      tm.dispose();
    });
  }

  it('reaches loaded tiles that are out of view when the grid is first shown', () => {
    const tm = new TerrainManager({ type: 'quantized-mesh', url: 'https://example.invalid/moon/' }, [1737.4, 1737.4, 1737.4], renderer);
    const material = new THREE.MeshStandardMaterial(), scene = new THREE.Group().add(new THREE.Mesh(new THREE.BoxGeometry(), material));
    vi.spyOn(tm.tiles, 'forEachLoadedModel').mockImplementation(visit => visit(scene, {} as Tile));
    tm.enableGraticule(makeGraticuleUniforms(coordinates), new THREE.Matrix4());
    expect(material.userData.graticule).toBe(true);
    tm.dispose();
  });

  it('uses per-object model-view transforms without cloning a shared surface material', () => {
    const material = new THREE.MeshStandardMaterial();
    const priorCompile = vi.fn(); material.onBeforeCompile = priorCompile;
    const priorRender = vi.fn(); material.onBeforeRender = priorRender;
    const scene = new THREE.Scene();
    const a = new THREE.Mesh(new THREE.BoxGeometry(), material);
    const b = new THREE.Mesh(a.geometry, material);
    a.position.set(1e8 + 1, -2e8 + 2, 3e8 + 3); b.position.set(1e8 + 4, -2e8 + 5, 3e8 + 6);
    scene.add(a, b); scene.updateMatrixWorld(true);
    const bodyFromWorld = new THREE.Matrix4().makeTranslation(-1e8, 2e8, -3e8);
    const camera = new THREE.PerspectiveCamera(); camera.position.set(1e8 + 100, -2e8, 3e8); camera.updateMatrixWorld(true);
    applyGraticuleToScene(scene, makeGraticuleUniforms(coordinates), bodyFromWorld);
    applyGraticuleToScene(scene, makeGraticuleUniforms(coordinates), bodyFromWorld);
    const shader = compile(material);
    expect(priorCompile).toHaveBeenCalledTimes(1);
    for (const mesh of [a, b]) {
      expect(mesh.material).toBe(material);
      material.onBeforeRender(renderer, scene, camera, mesh.geometry, mesh, new THREE.Group());
      const viewToBody = shader.uniforms.uGridViewToBody.value as THREE.Matrix4;
      const modelView = new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
      const position = new THREE.Vector3().applyMatrix4(modelView).applyMatrix4(viewToBody);
      expect(position.distanceTo(mesh.position.clone().applyMatrix4(bodyFromWorld))).toBeLessThan(1e-6);
    }
    expect(priorRender).toHaveBeenCalledTimes(2);
    material.dispose(); a.geometry.dispose();
  });
});

it('does not mistake copied userData for a live shader hook on a material clone', () => {
  const original = new THREE.MeshStandardMaterial();
  const first = new THREE.Mesh(new THREE.BoxGeometry(), original);
  const uniforms = makeGraticuleUniforms(coordinates);
  applyGraticuleToScene(first, uniforms, new THREE.Matrix4());
  const clone = original.clone();
  const second = new THREE.Mesh(first.geometry, clone);
  applyGraticuleToScene(second, uniforms, new THREE.Matrix4());
  expect(compile(clone).fragmentShader).toContain('uGridVisible');
  original.dispose(); clone.dispose(); first.geometry.dispose();
});

// Streamed loaders can use a distinct Three module instance in the viewer.
it('attaches by the Three mesh capability flag across module boundaries', () => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  Object.setPrototypeOf(mesh, THREE.Object3D.prototype);
  expect(mesh instanceof THREE.Mesh).toBe(false);
  expect(mesh.isMesh).toBe(true);
  applyGraticuleToScene(mesh, makeGraticuleUniforms(coordinates), new THREE.Matrix4());
  expect(compile(mesh.material).uniforms.uGridOpacity).toBeDefined();
  mesh.geometry.dispose(); mesh.material.dispose();
});

it('preserves sub-metre Mars lattice phase when the camera or density changes', async () => {
  const { surfacePositionToBodyFixed } = await import('@cosmolabe/core');
  const mars = bodySurfaceCoordinates(new Body({ name: 'Mars', trajectory: new FixedPointTrajectory([0, 0, 0]),
    radii: [3396.19, 3396.19, 3376.2], geometryType: 'Globe' }))!;
  const uniforms = makeGraticuleUniforms(mars);
  uniforms.uGridStep.value.set(0.005, 0.001);
  uniforms.uGridDetailStep.value.set(0.001, 0.0002);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  const scene = new THREE.Scene(); scene.add(mesh);
  const camera = new THREE.PerspectiveCamera();
  applyGraticuleToScene(mesh, uniforms, new THREE.Matrix4());
  const shader = compile(mesh.material);
  for (const latitude of [18.6360001, 18.6360011]) {
    const longitude = 77.4480001;
    const p = surfacePositionToBodyFixed({ latDeg: latitude, lonDeg: longitude, heightKm: -2.5 }, mars);
    camera.position.set(p.xKm, p.yKm, p.zKm); camera.updateMatrixWorld(true);
    mesh.material.onBeforeRender(renderer, scene, camera, mesh.geometry, mesh, new THREE.Group());
    const phase = shader.uniforms.uGridPhase.value as THREE.Vector2;
    expect(phase.x).toBeCloseTo(latitude % 0.005, 11);
    expect(phase.y).toBeCloseTo(longitude % 0.001, 11);
    // A full absolute longitude rounded to GPU float loses this phase.
    expect(Math.abs(phase.y - Math.fround(longitude) % 0.001)).toBeGreaterThan(1e-6);
    // Density transitions must refresh all four phases even at a stationary pose.
    uniforms.uGridPreviousStep.value.set(0.01, 0.005);
    uniforms.uGridDetailStep.value.set(0.0002, 0.0002);
    mesh.material.onBeforeRender(renderer, scene, camera, mesh.geometry, mesh, new THREE.Group());
    expect(shader.uniforms.uGridPreviousPhase.value.y).toBeCloseTo(longitude % 0.005, 11);
    expect(shader.uniforms.uGridDetailPhase.value.x).toBeCloseTo(latitude % 0.0002, 11);
  }
  mesh.geometry.dispose(); mesh.material.dispose();
});
