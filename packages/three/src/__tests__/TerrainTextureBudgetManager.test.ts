import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { TerrainManager } from '../TerrainManager.js';
import { SOLAR_SHADOW_SAMPLERS } from '../SolarShadowClipmap.js';
import { makeAerialPerspectiveUniforms } from '../AerialPerspective.js';

/**
 * The texture budget in a real TerrainManager (#428): shadows are compiled into tile programs only while they fit the
 * device's fragment units, every variant is counted before it compiles, and a change in features recompiles the tiles.
 * The device is a stand-in whose only GPU fact is its unit count.
 */
const managers: TerrainManager[] = [];
afterEach(() => { while (managers.length) managers.pop()!.dispose(); });

const device = (maxTextures: number, maxTextureSize = 4096) => ({
  capabilities: { maxTextures, maxTextureSize }, extensions: { has: () => false }, shadowMap: { enabled: true },
}) as unknown as THREE.WebGLRenderer;

const terrain = (maxTextures: number, solarShadows: boolean | object = true, maxTextureSize = 4096) => {
  const tm = new TerrainManager({ type: 'quantized-mesh', url: 'https://example.invalid/t/', solarShadows } as never, 3396.19, device(maxTextures, maxTextureSize));
  managers.push(tm);
  return tm;
};

type Internals = {
  customizeTileMaterial(scene: THREE.Object3D, tile: unknown): void;
  reconcileTextureBudget(): void;
  tiles: { forEachLoadedModel(cb: (scene: THREE.Object3D) => void): void };
};

/** A loaded tile, customized as a streamed tile is, and reported by the tiles renderer as loaded. */
function loadTile(tm: TerrainManager, material: THREE.Material = new THREE.MeshStandardMaterial({ map: new THREE.Texture() })) {
  const scene = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  scene.add(mesh);
  const internals = tm as unknown as Internals;
  internals.customizeTileMaterial(scene, {});
  const loaded = (internals as { loadedScenes?: THREE.Object3D[] }).loadedScenes ??= [];
  loaded.push(scene);
  internals.tiles.forEachLoadedModel = (cb) => loaded.forEach(cb);
  return mesh.material as THREE.Material;
}

/** What a material would compile: its program key, and whether the shadow chunk is in its fragment shader. */
function compile(material: THREE.Material) {
  const lib = THREE.ShaderLib.standard;
  const shader = { uniforms: THREE.UniformsUtils.clone(lib.uniforms), vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  material.onBeforeCompile(shader as never, undefined as never);
  return { key: material.customProgramCacheKey(), shadow: shader.fragmentShader.includes('solarShadowVisibility') };
}

/** Aerial perspective uniforms with the atmosphere atlas (1 unit) or its three tables, and optionally a ring map. */
function atmosphere({ atlas = true, ring = false } = {}) {
  const model = { heightKm: 100, rayleigh: { scattering: [0, 0, 0], scaleHeightKm: 8 }, mie: { scattering: [0, 0, 0], extinction: [0, 0, 0], scaleHeightKm: 1 },
    absorption: { extinction: [0, 0, 0], profile: { type: 'exponential', scaleHeightKm: 1 } } };
  const u = makeAerialPerspectiveUniforms(model as never, 3396.19, 1e-6, null);
  if (atlas) u.uAtmAtlas.value = new THREE.Texture();
  if (ring) u.uRingMap.value = new THREE.Texture();
  return u;
}

describe('TerrainManager texture budget (#428)', () => {
  it('grants catalog shadows that fit and compiles them into tile programs', () => {
    const tm = terrain(16);
    expect(tm.hasSolarShadow).toBe(true);
    expect(tm.solarShadowLimit).toBeNull();
    expect([tm.solarShadowMode, tm.requestedSolarShadowMode]).toEqual(['high', 'high']);
    const tile = compile(loadTile(tm));
    expect(tile.shadow).toBe(true);
    expect(tile.key).toContain('_ss_v1');
  });

  it('leaves shadows that do not fit off before any program compiles, says why, and keeps the choice', () => {
    // Tile map, dfgLUT and the Sun's shadow map: 3 units; shadows need 3 more.
    const tm = terrain(5);
    expect(tm.baseTextureUnits).toBe(3);
    expect(tm.hasSolarShadow).toBe(false); // never created: no CPU spent on a clipmap that cannot draw
    expect(tm.solarShadowLimit).toBe('texture-units');
    expect([tm.solarShadowMode, tm.requestedSolarShadowMode]).toEqual(['off', 'high']);
    const tile = compile(loadTile(tm));
    expect(tile.shadow).toBe(false);
    expect(tile.key).not.toContain('_ss_v1');
  });

  it('recompiles loaded tiles without shadows when a late feature leaves no room, and with them when it goes', () => {
    const tm = terrain(3 + 1 + SOLAR_SHADOW_SAMPLERS); // room for the base, the atlas and shadows, nothing more
    const material = loadTile(tm);
    tm.enableAerialPerspective(atmosphere());
    expect(compile(material).shadow).toBe(true);
    const version = material.version;
    // A ring map arrives (one more unit): shadows no longer fit beside it.
    tm.enableAerialPerspective(atmosphere({ ring: true }));
    expect(tm.solarShadowLimit).toBe('texture-units');
    expect(material.version).toBeGreaterThan(version); // needsUpdate: the program is rebuilt, not just switched off
    expect(compile(material)).toMatchObject({ shadow: false });
    // The three separate tables instead of the atlas: still over.
    tm.enableAerialPerspective(atmosphere({ atlas: false }));
    expect(tm.solarShadowLimit).toBe('texture-units');
    tm.enableAerialPerspective(atmosphere());
    expect(tm.solarShadowLimit).toBeNull();
    expect(compile(material).shadow).toBe(true);
  });

  it('never compiles shadows into a tile variant with more samplers than budgeted, and budgets with it from then on', () => {
    const tm = terrain(3 + SOLAR_SHADOW_SAMPLERS);
    expect(tm.solarShadowLimit).toBeNull();
    const t = () => new THREE.Texture();
    // A tile whose material brings its own normal and roughness maps: two more units than the estimate.
    const rich = loadTile(tm, new THREE.MeshStandardMaterial({ map: t(), normalMap: t(), roughnessMap: t() }));
    expect(compile(rich)).toMatchObject({ shadow: false });
    expect(tm.baseTextureUnits).toBe(5);
    (tm as unknown as Internals).reconcileTextureBudget();
    expect(tm.solarShadowLimit).toBe('texture-units');
    expect(compile(loadTile(tm)).shadow).toBe(false); // plain tiles follow, so every tile draws the same
  });

  it('turns shadows on later, from the viewer, only when they fit', () => {
    const tm = terrain(5, false);
    expect(tm.requestedSolarShadowMode).toBe('off');
    tm.applySolarShadowMode('medium');
    expect([tm.solarShadowMode, tm.requestedSolarShadowMode, tm.solarShadowLimit]).toEqual(['off', 'medium', 'texture-units']);
    tm.applySolarShadowMode('off');
    expect(tm.solarShadowLimit).toBeNull();
    const roomy = terrain(16, false);
    roomy.applySolarShadowMode('medium');
    expect([roomy.solarShadowMode, roomy.solarShadowLimit]).toEqual(['medium', null]);
  });

  it('reports a base program over the device and gives overlays no room', () => {
    const tm = terrain(2);
    expect(tm.solarShadowLimit).toBe('base-over-budget');
    expect(tm.overlayCapacity).toBe(0);
  });

  it('leaves shadows off, and says why, when their level atlas is larger than the device\'s textures', () => {
    const tm = terrain(16, true, 256); // four 256-texel levels make a 512-texel atlas
    expect([tm.hasSolarShadow, tm.solarShadowMode, tm.solarShadowLimit]).toEqual([false, 'off', 'texture-size']);
    expect(compile(loadTile(tm)).shadow).toBe(false);
  });

  it('gives overlays what the base and granted shadows leave', () => {
    expect(terrain(16).overlayCapacity).toBe(16 - 3 - SOLAR_SHADOW_SAMPLERS);
    expect(terrain(16, false).overlayCapacity).toBe(10);
    expect(terrain(8, false).overlayCapacity).toBe(5);
  });
});
