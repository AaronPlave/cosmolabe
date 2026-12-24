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

/**
 * The pass contract (#486 review): what each camera draws, which imagery it can
 * get, and the camera-space inputs of the surface shader must be its own, and
 * the main view must be exactly as `update` left it afterwards.
 */
describe('drawing a surface from two cameras', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  type Tile = { engineData: { scene: THREE.Object3D; boundingVolume: { obb: { points: THREE.Vector3[] } } } };
  type Uniforms = { enabled: { value: number }; viewToTan: { value: THREE.Matrix4 } };
  type Internals = {
    tiles: { visibleTiles: Set<Tile>; update(): void; plugins: { name?: string; calculateTileViewError?: (tile: Tile, target: { inView: boolean }) => boolean }[] };
    _pluginReady: boolean; cubeImagery: { update: ReturnType<typeof vi.fn>; dispose(): void } | null;
    asIs: { centerView: { value: THREE.Vector3 } }; solarMaterialUniforms: Uniforms;
    mainShadow: { uniforms: Uniforms }; viewShadows: Map<THREE.Camera, { shadow: { uniforms: Uniforms; dispose(): void }; seenAt: number }>;
  };

  /** Main camera over -z, instrument over +x, each looking down; one tile under each and one neither sees. */
  function scene(globeBase?: ConstructorParameters<typeof TerrainManager>[3]) {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const tm = new TerrainManager(globeBase ? { type: 'imagery', imagery: [] } : {
      type: '3dtiles', url: 'https://example.invalid/tileset.json', datum: { verticalDatum: 'reference-sphere', heightConvention: 'radial' },
      cubeSphere: { cpuGrids: 'https://example.invalid/cpu-grids.json', residentLevel: 0 }, solarShadows: {},
    }, R, undefined as unknown as THREE.WebGLRenderer, globeBase);
    tm.group.scale.setScalar(SCALE);
    tm.group.updateMatrixWorld(true);
    const t = tm as unknown as Internals, r = R * 1000;
    vi.spyOn(t.tiles, 'update').mockImplementation(() => {});
    vi.spyOn(t.tiles as unknown as { setResolutionFromRenderer(): void }, 'setResolutionFromRenderer').mockImplementation(() => {});
    t._pluginReady = true;
    const camera = (x: number, y: number, z: number) => {
      const c = new THREE.PerspectiveCamera(20, 1, 1e-9, 1e3);
      c.position.set(x, y, z).multiplyScalar(1.3 * R * SCALE);
      c.lookAt(0, 0, 0);
      c.updateMatrixWorld();
      return c;
    };
    const tile = (x: number, y: number, z: number): Tile => {
      const h = 0.01 * r, steps = [-h, h];
      return { engineData: { scene: new THREE.Object3D(), boundingVolume: { obb: {
        points: steps.flatMap(dx => steps.flatMap(dy => steps.map(dz => new THREE.Vector3(x * r + dx, y * r + dy, z * r + dz)))) } } } };
    };
    // Tiles are z-up, the scene y-up.
    const underMain = tile(0, 1, 0), underInstrument = tile(1, 0, 0), unseen = tile(0, 0, 1);
    for (const each of [underMain, underInstrument, unseen]) t.tiles.visibleTiles.add(each);
    const drawn = () => [underMain, underInstrument, unseen].map(each => each.engineData.scene.visible);
    const imageryFor: boolean[][] = [];
    t.cubeImagery = { update: vi.fn(() => { imageryFor.push(drawn()); }), dispose() {} };
    const main = camera(0, 0, -1), instrument = camera(1, 0, 0), body = new THREE.Vector3();
    const frame = (c: THREE.PerspectiveCamera) => ({ camera: c, bodyPosition: body, bodyToScene: new THREE.Quaternion(), sunPosition: new THREE.Vector3(1e5, 0, -1e5),
      scaleFactor: SCALE, focus: c.position.clone().setLength(R * SCALE) });
    return { tm, t, main, instrument, body, drawn, imageryFor, frame, camera, unseen, underInstrument };
  }
  const views = (camera: THREE.PerspectiveCamera) => [{ camera, height: 512 }];

  it('selects imagery for the tiles any view draws, then culls the draw to the main view', () => {
    const { tm, main, instrument, body, drawn, imageryFor } = scene();
    tm.update(main, renderer, body, null);
    expect(imageryFor).toEqual([[true, false, false]]);
    expect(drawn()).toEqual([true, false, false]);
    tm.update(main, renderer, body, null, views(instrument));
    // Culling to the main camera first left the instrument's ground without detail.
    expect(imageryFor[1]).toEqual([true, true, false]);
    expect(drawn()).toEqual([true, false, false]);
    // A failed imagery update still leaves the main view's draw.
    (tm as unknown as Internals).cubeImagery!.update.mockImplementation(() => { throw new Error('lost'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    tm.update(main, renderer, body, null, views(instrument));
    expect(drawn()).toEqual([true, false, false]);
  });

  it('keeps traversing globe tiles that only the instrument can see', () => {
    const { tm, t, main, instrument, body, unseen, underInstrument } = scene({ material: new THREE.MeshStandardMaterial(), radii: [R * 1000, R * 1000, R * 1000] });
    const horizon = t.tiles.plugins.find(plugin => plugin.name === 'COSMOLABE_REFERENCE_HORIZON');
    const rejected = (tile: Tile) => horizon!.calculateTileViewError!(tile, { inView: true });
    if (!horizon) throw new Error('reference-horizon plugin is not registered');
    tm.update(main, renderer, body, null);
    expect(rejected(underInstrument)).toBe(true);
    tm.update(main, renderer, body, null, views(instrument));
    expect(rejected(underInstrument)).toBe(false);
    expect(rejected(unseen)).toBe(true);
  });

  it("draws an instrument pass with its own tiles, terminator and shadow, and restores the main view's", () => {
    const { tm, t, main, instrument, body, drawn, frame } = scene();
    tm.update(main, renderer, body, null, views(instrument));
    tm.updateSolarShadow(frame(main), [frame(instrument)]);
    const state = () => ({ drawn: drawn(), centre: t.asIs.centerView.value.toArray(), shadow: t.solarMaterialUniforms.viewToTan.value });
    const before = state();
    expect(before.shadow).toBe(t.mainShadow.uniforms.viewToTan.value);

    tm.beginViewPass(instrument);
    expect(drawn()).toEqual([false, true, false]);
    const expected = body.clone().applyMatrix4(instrument.matrixWorld.clone().invert());
    expect(t.asIs.centerView.value.distanceTo(expected)).toBeLessThan(1e-12);
    expect(t.solarMaterialUniforms.viewToTan.value).toBe(t.viewShadows.get(instrument)!.shadow.uniforms.viewToTan.value);
    expect(t.solarMaterialUniforms.viewToTan.value).not.toBe(before.shadow);

    tm.endViewPass();
    expect(state()).toEqual(before);
    expect(state().shadow).toBe(before.shadow);
    tm.endViewPass(); // unpaired after a failed pass
    expect(state()).toEqual(before);
  });

  it("does not let the main camera move the instrument's shadow or terminator", () => {
    const { tm, t, main, instrument, body, frame, camera } = scene();
    const capture = (from: THREE.PerspectiveCamera) => {
      tm.update(from, renderer, body, null, views(instrument));
      tm.updateSolarShadow(frame(from), [frame(instrument)]);
      tm.beginViewPass(instrument);
      const seen = { centre: t.asIs.centerView.value.toArray(), viewToTan: t.solarMaterialUniforms.viewToTan.value.toArray() };
      tm.endViewPass();
      return seen;
    };
    const first = capture(main);
    expect(capture(camera(0, 1, 0.2))).toEqual(first);
    expect(capture(camera(-1, 0.1, 0))).toEqual(first);
  });

  it('keeps one shadow per view, and disposes a departed one after a short gap', () => {
    const { tm, t, main, instrument, frame } = scene();
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    tm.updateSolarShadow(frame(main));
    expect(t.viewShadows.size).toBe(0);
    for (let i = 0; i < 3; i++) tm.updateSolarShadow(frame(main), [frame(instrument)]);
    expect(t.viewShadows.size).toBe(1);
    const dispose = vi.spyOn(t.viewShadows.get(instrument)!.shadow, 'dispose');
    now.mockReturnValue(3000);
    tm.updateSolarShadow(frame(main)); // no pointing for two seconds
    expect(t.viewShadows.size).toBe(1);
    now.mockReturnValue(9000);
    tm.updateSolarShadow(frame(main));
    expect(t.viewShadows.size).toBe(0);
    expect(dispose).toHaveBeenCalledOnce();
    // Shadows turned off hold no maps for a view that is still open.
    tm.applySolarShadowMode('off');
    tm.updateSolarShadow(frame(main), [frame(instrument)]);
    expect(t.viewShadows.size).toBe(0);
    expect(t.solarMaterialUniforms.enabled.value).toBe(0);
  });

  it('spends the frame\'s shadow budget only on views that are building and drawn', () => {
    const { tm, t, main, instrument, frame } = scene();
    type Shadow = { building: boolean; update(frame: unknown, radius: number, renderer: unknown, share?: number): void };
    tm.updateSolarShadow(frame(main), [frame(instrument)]);
    const own = (t as unknown as { mainShadow: Shadow }).mainShadow, view = t.viewShadows.get(instrument)!.shadow as unknown as Shadow;
    const shares = (building: [boolean, boolean], mainDrawn?: boolean) => {
      const [a, b] = [own, view].map((shadow, i) => {
        vi.spyOn(shadow, 'building', 'get').mockReturnValue(building[i]!);
        return vi.spyOn(shadow, 'update').mockImplementation(() => {});
      });
      tm.updateSolarShadow(frame(main), [frame(instrument)], mainDrawn);
      return [a!.mock.lastCall![3], b!.mock.lastCall![3]];
    };
    expect(shares([true, true])).toEqual([0.5, 0.5]);
    // A main view with nothing to build (idle, or out of its altitude range) left half the budget unused.
    expect(shares([false, true])[1]).toBe(1);
    // Full-screen instrument: the main view is not drawn.
    expect(shares([true, true], false)).toEqual([0, 1]);
    expect(shares([true, false])[0]).toBe(1);
  });

  it('gives the traversal camera an acquisition view\'s off-centre principal point', () => {
    const { tm, main, instrument, body } = scene();
    instrument.setViewOffset(100, 100, 20, -10, 100, 100);
    tm.update(main, renderer, body, null, views(instrument));
    const [view] = (tm as unknown as { viewCams: THREE.PerspectiveCamera[] }).viewCams;
    expect(view!.projectionMatrix.elements[8]).toBeCloseTo(instrument.projectionMatrix.elements[8]!, 12);
    expect(view!.projectionMatrix.elements[9]).toBeCloseTo(instrument.projectionMatrix.elements[9]!, 12);
  });
});
