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
  residentModels: Set<THREE.Object3D>;
  tileVariantsDirty: boolean;
};

/** A loaded tile, made resident and customized as a streamed tile is ('load-model'). */
function loadTile(tm: TerrainManager, material: THREE.Material = new THREE.MeshStandardMaterial({ map: new THREE.Texture() })) {
  const scene = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  scene.add(mesh);
  const internals = tm as unknown as Internals;
  internals.residentModels.add(scene);
  internals.customizeTileMaterial(scene, {});
  return mesh.material as THREE.Material;
}

/** The tile holding `material` is disposed ('dispose-model'), and the next frame reconciles. */
function disposeTile(tm: TerrainManager, material: THREE.Material) {
  const internals = tm as unknown as Internals;
  for (const scene of internals.residentModels) {
    let holds = false;
    scene.traverse((c) => { if ((c as THREE.Mesh).material === material) holds = true; });
    if (holds) internals.residentModels.delete(scene);
  }
  internals.tileVariantsDirty = true;
  internals.reconcileTextureBudget();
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

  it('budgets a richer tile variant when it loads, before it compiles, and gives the units back when it goes', () => {
    const tm = terrain(3 + SOLAR_SHADOW_SAMPLERS);
    expect(tm.solarShadowLimit).toBeNull();
    const plain = loadTile(tm);
    const t = () => new THREE.Texture();
    // A tile whose material brings its own normal and roughness maps: two more units than the estimate.
    const rich = loadTile(tm, new THREE.MeshStandardMaterial({ map: t(), normalMap: t(), roughnessMap: t() }));
    expect(tm.baseTextureUnits).toBe(5);
    expect(tm.solarShadowLimit).toBe('texture-units'); // already, with no frame in between
    expect(compile(rich)).toMatchObject({ shadow: false });
    expect(compile(plain).shadow).toBe(false); // plain tiles follow, so every tile draws the same
    disposeTile(tm, rich);
    expect(tm.baseTextureUnits).toBe(3);
    expect(tm.solarShadowLimit).toBeNull();
    expect(compile(plain).shadow).toBe(true);
  });

  it('counts a richer variant while shadows are off, so overlays make room for it', () => {
    const tm = terrain(8, false);
    expect(tm.overlayCapacity).toBe(5);
    const t = () => new THREE.Texture();
    const rich = loadTile(tm, new THREE.MeshStandardMaterial({ map: t(), normalMap: t(), roughnessMap: t() }));
    expect(tm.overlayCapacity).toBe(3);
    disposeTile(tm, rich);
    expect(tm.overlayCapacity).toBe(5);
  });

  it('compiles aerial perspective added after a tile loaded into that tile, beside shadows that still fit', () => {
    const tm = terrain(16);
    const material = loadTile(tm);
    const before = compile(material);
    expect(before.shadow).toBe(true);
    const version = material.version;
    tm.enableAerialPerspective(atmosphere());
    expect(material.version).toBeGreaterThan(version);
    const lib = THREE.ShaderLib.standard;
    const shader = { uniforms: THREE.UniformsUtils.clone(lib.uniforms), vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
    material.onBeforeCompile(shader as never, undefined as never);
    expect(Object.keys(shader.uniforms)).toContain('uAtmAtlas');
    expect(shader.fragmentShader).toContain('solarShadowVisibility');
    expect(material.customProgramCacheKey()).not.toBe(before.key);
  });

  it('recompiles loaded tiles when a ring map is set on the same uniforms, and when it is cleared', () => {
    const tm = terrain(16);
    const ap = atmosphere();
    tm.enableAerialPerspective(ap);
    const material = loadTile(tm);
    const plainKey = compile(material).key;
    expect(tm.baseTextureUnits).toBe(4);
    let version = material.version;
    ap.uRingMap.value = new THREE.Texture();
    (tm as unknown as Internals).reconcileTextureBudget(); // once a frame
    expect(material.version).toBeGreaterThan(version);
    expect(tm.baseTextureUnits).toBe(5);
    const ringKey = compile(material).key;
    expect(ringKey).not.toBe(plainKey);
    version = material.version;
    ap.uRingMap.value = null;
    (tm as unknown as Internals).reconcileTextureBudget();
    expect(material.version).toBeGreaterThan(version);
    expect([tm.baseTextureUnits, compile(material).key]).toEqual([4, plainKey]);
  });

  it('releases loaded tiles\' programs for new uniforms under the same program key, and only then', () => {
    const tm = terrain(16);
    const ap = atmosphere();
    tm.enableAerialPerspective(ap);
    const material = loadTile(tm);
    let released = 0;
    material.addEventListener('dispose', () => released++);
    ap.uRingMap.value = new THREE.Texture(); // same objects, new key: a recompile is enough
    (tm as unknown as Internals).reconcileTextureBudget();
    tm.applySolarShadowMode('off'); // the grant changes: same objects again
    tm.applySolarShadowMode(null);
    expect(released).toBe(0);
    const version = material.version;
    tm.enableAerialPerspective(atmosphere({ ring: true })); // same key as now, new objects: cached programs must go
    expect(released).toBe(1);
    expect(material.version).toBeGreaterThan(version);
  });

  it('binds the shadow uniforms in variants compiled without shadows, so a cached shadowed program keeps them', () => {
    const tm = terrain(16);
    const material = loadTile(tm);
    tm.applySolarShadowMode('off');
    const lib = THREE.ShaderLib.standard;
    const shader = { uniforms: THREE.UniformsUtils.clone(lib.uniforms), vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
    material.onBeforeCompile(shader as never, undefined as never);
    expect(shader.fragmentShader).not.toContain('solarShadowVisibility');
    const solar = (tm as unknown as { solarMaterialUniforms: { debug: unknown; heights: unknown } }).solarMaterialUniforms;
    expect((shader.uniforms as Record<string, unknown>).uSsDebug).toBe(solar.debug);
    expect((shader.uniforms as Record<string, unknown>).uSsHeights).toBe(solar.heights);
  });

  it('budgets a normal map that arrives after a richer tile, before the next draw, with a full overlay stack', () => {
    // Shadows off, 8 units: imagery map, dfgLUT and the Sun's shadow map leave 5 for overlays.
    const tm = terrain(8, false);
    const t = () => new THREE.Texture();
    // Its own map, roughness and metalness: 5 base units, room for 3 overlays.
    const rich = loadTile(tm, new THREE.MeshStandardMaterial({ map: t(), roughnessMap: t(), metalnessMap: t() }));
    const internals = tm as unknown as Internals & { activeOverlays: Map<string, object>; attachNormalMap(texture: THREE.Texture): void;
      tiles: { forEachLoadedModel(cb: (scene: THREE.Object3D, tile: unknown) => void): void } };
    for (const id of ['a', 'b', 'c']) internals.activeOverlays.set(id, {});
    internals.reconcileTextureBudget();
    expect([tm.baseTextureUnits, internals.activeOverlays.size]).toEqual([5, 3]); // exactly at the limit
    internals.tiles.forEachLoadedModel = (cb) => {
      for (const scene of internals.residentModels) cb(scene, { boundingVolume: { region: [0, 0, 0.1, 0.1, 0, 0] } });
    };
    internals.attachNormalMap(t());
    expect((rich as THREE.MeshStandardMaterial).normalMap).not.toBeNull();
    // No frame in between: one more sampler, one overlay fewer.
    expect([tm.baseTextureUnits, internals.activeOverlays.size, [...internals.activeOverlays.keys()]]).toEqual([6, 2, ['a', 'b']]);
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

  it('keeps a layer waiting for room asked for, draws it again once there is room, and stops when it is turned off', async () => {
    // 13 units: base 3 and shadows 3 leave 7 overlays; with shadows off, 10.
    const tm = terrain(13);
    type Layer = { id: string; name: string; optional: boolean; visible: boolean; opacity: number; role: string; runtime?: object };
    const internals = tm as unknown as Internals & { activeOverlays: Map<string, object>; layers: Layer[]; overlayPlugin: object | null;
      overlayGeneration: Map<string, number>; prepareOverlay(id: string): Promise<unknown>; removeRuntimeImagery(id: string): boolean };
    const ids = Array.from({ length: 9 }, (_, i) => `l${i}`);
    internals.layers.push(...ids.map(id => ({ id, name: id, optional: true, visible: true, opacity: 1, role: 'overlay' })));
    for (const id of ids) internals.activeOverlays.set(id, {});
    const added: string[] = [];
    internals.overlayPlugin = { deleteOverlay() {}, addOverlay() {}, setOverlayOrder() {} };
    // Setting an overlay up fetches its capabilities; stand in for that with a ready overlay.
    internals.prepareOverlay = async (id: string) => {
      const generation = (internals.overlayGeneration.get(id) ?? 0) + 1;
      internals.overlayGeneration.set(id, generation);
      added.push(id);
      return { id, overlay: {}, generation };
    };
    const info = (id: string) => tm.imageryLayers.find(l => l.id === id)!;
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    internals.reconcileTextureBudget();
    // Still asked for (checked, kept in snapshots), but not drawn, and marked.
    expect(['l7', 'l8'].map(id => [info(id).visible, info(id).limitedBy, internals.activeOverlays.has(id)])).toEqual([[true, 'texture-units', false], [true, 'texture-units', false]]);
    expect(tm.setImageryLayerVisible('l7', true)).toBe(false); // already asked for: still waiting
    expect(info('l7').limitedBy).toBe('texture-units');
    tm.applySolarShadowMode('off');
    await settle();
    expect(added).toEqual(['l7', 'l8']);
    expect([internals.activeOverlays.size, info('l7').limitedBy, info('l8').limitedBy]).toEqual([9, null, null]);
    // Shadows back: two wait again. Unchecking one (the checkbox sends false) stops its wait; it stays off with room.
    tm.applySolarShadowMode(null);
    expect([info('l7').limitedBy, info('l8').limitedBy]).toEqual(['texture-units', 'texture-units']);
    expect(tm.setImageryLayerVisible('l8', false)).toBe(true);
    expect([info('l8').visible, info('l8').limitedBy]).toEqual([false, null]);
    // A removed layer stops waiting too.
    internals.layers.find(l => l.id === 'l7')!.runtime = {};
    expect(internals.removeRuntimeImagery('l7')).toBe(true);
    added.length = 0;
    tm.applySolarShadowMode('off');
    await settle();
    expect(added).toEqual([]);
    expect(tm.imageryLayers.some(l => l.limitedBy)).toBe(false);
  });

  it('ignores a tile hiding a region an overlay attached mid-stream never counted as shown', () => {
    const tm = terrain(16, false);
    const internals = tm as unknown as Internals & { layers: { id: string; name: string; optional: boolean; visible: boolean; opacity: number; role: string }[];
      overlayPlugin: object | null; overlayGeneration: Map<string, number>; attachOverlay(p: { id: string; overlay: object; generation: number }): void };
    internals.layers.push({ id: 'l0', name: 'l0', optional: true, visible: true, opacity: 1, role: 'overlay' });
    internals.overlayPlugin = { addOverlay() {}, deleteOverlay() {} };
    internals.overlayGeneration.set('l0', 1);
    // Upstream's counting, which throws below zero.
    const counts = new Map<string, number>();
    const overlay = { _visibleRegionCounts: counts, setRegionVisible(range: number[], visible: boolean) {
      const key = range.join('_'), n = (counts.get(key) ?? 0) + (visible ? 1 : -1);
      if (n < 0) throw new Error();
      if (n === 0) counts.delete(key); else counts.set(key, n);
    } };
    internals.attachOverlay({ id: 'l0', overlay, generation: 1 });
    expect(() => overlay.setRegionVisible([0, 0, 1, 1], false)).not.toThrow();
    overlay.setRegionVisible([0, 0, 1, 1], true);
    overlay.setRegionVisible([0, 0, 1, 1], false);
    expect(counts.size).toBe(0);
  });

  it('reports a base program over the device, gives overlays no room and keeps the static map', () => {
    const tm = terrain(2);
    expect(tm.solarShadowLimit).toBe('base-over-budget');
    expect(tm.overlayCapacity).toBe(0);
    expect(tm.hasStreamFailed()).toBe(true);
    expect(terrain(16).hasStreamFailed()).toBe(false);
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
