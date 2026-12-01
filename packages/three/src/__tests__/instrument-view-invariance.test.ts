// The instrument feed changed when the main camera moved, at a fixed epoch and
// instrument pose: its terrain-shadow lookup used the main camera's view space
// and the main view's clipmap, and its imagery was selected for the main camera
// only. Each view must get its own state.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SolarShadowClipmap, type ClipmapSource, type SolarShadowFrame } from '../SolarShadowClipmap.js';
import { TerrainManager } from '../TerrainManager.js';
import { selectImageryBlocks } from '../surface/CubeImagerySelection.js';
import { CubeImageryAvailability, directionToTexel, type ImageryAddress, type Vec3 } from '../surface/CubeImagery.js';
import { cubeTileId, type CubeFace } from '../surface/CubeSphere.js';

const R = 1737.4;
const DEG = Math.PI / 180;
const datum = { referenceShape: { kind: 'sphere' as const, radiusKm: R }, verticalDatum: 'reference-sphere' as const, heightConvention: 'radial' as const };
const at = (latDeg: number, lonDeg: number, altKm: number) => {
  const r = R + altKm, c = Math.cos(latDeg * DEG);
  return new THREE.Vector3(r * c * Math.cos(lonDeg * DEG), r * c * Math.sin(lonDeg * DEG), r * Math.sin(latDeg * DEG));
};
/** Bumpy terrain, so every level holds different heights. */
const source: ClipmapSource = { datum, revision: 0, elevationKm: (lat, lon) => 0.3 * Math.sin(lat * 400) * Math.cos(lon * 3) };

function camera(position: THREE.Vector3, lookAt: THREE.Vector3): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(30, 4 / 3, 1e-5, 1e5);
  c.up.copy(position).normalize();
  c.position.copy(position);
  c.lookAt(lookAt);
  // A camera looking straight down its own up vector needs another up.
  if (!Number.isFinite(c.quaternion.x)) { c.up.set(1, 0, 0); c.lookAt(lookAt); }
  c.updateMatrixWorld();
  return c;
}
const frame = (cam: THREE.Camera, focus?: THREE.Vector3): SolarShadowFrame => ({
  camera: cam, bodyPosition: new THREE.Vector3(), bodyToScene: new THREE.Quaternion(), sunPosition: new THREE.Vector3(1.5e8, 0, -1e6),
  scaleFactor: 1, focus,
});

/** A TerrainManager holding only its terrain-shadow state, as `createSolarShadow` sets it up. */
function terrainShadows() {
  const tm = Object.create(TerrainManager.prototype) as Record<string, unknown>;
  const near = new SolarShadowClipmap(source, { budgetMs: 1e6, maxAltitudeKm: 1000, levels: [{ halfKm: 8, size: 32 }, { halfKm: 64, size: 32 }] });
  Object.assign(tm, {
    solarShadow: near, drawingSolarShadow: near, orbitalSolarShadow: null, instrumentSolarShadow: null, glRenderer: null,
    solarSource: { source, config: { budgetMs: 1e6, maxAltitudeKm: 1000, levels: [{ halfKm: 8, size: 32 }, { halfKm: 64, size: 32 }] } },
    lightingModeAllowsShadow: true, solarShadowsOn: true, solarDebug: 0, floatLinear: false, gateBodyWorldPos: null, bodyRadiusKm: R,
    solarMaterialUniforms: Object.fromEntries(Object.entries(near.uniforms).map(([k, u]) => [k, typeof u === 'boolean' ? u : { value: u.value }])),
  });
  return tm as unknown as {
    updateSolarShadow(f: SolarShadowFrame, d?: SolarShadowFrame | null): void; setViewCamera(c: THREE.Camera): void;
    solarMaterialUniforms: SolarShadowClipmap['uniforms'];
  };
}

/** Tangent-plane km a fragment at world `p` looks its shadow up at, through the material's uniforms, drawn by `cam`. */
function lookup(u: SolarShadowClipmap['uniforms'], cam: THREE.Camera, p: THREE.Vector3): THREE.Vector3 {
  return p.clone().applyMatrix4(cam.matrixWorldInverse).sub(u.originView.value).applyMatrix3(u.viewToTan.value);
}

describe('instrument view state does not depend on the main camera', () => {
  // A nadir instrument 1 km over the ground near the pole; ground points across its footprint.
  const aperture = at(-89.6, -30, 1);
  const instrument = camera(aperture, at(-89.6, -30, 0));
  const ground = [at(-89.6, -30, 0), at(-89.59, -30.2, 0), at(-89.61, -29.8, 0)];
  const mains = [
    camera(at(-89.6, -30.01, 1.03), aperture),          // beside the drone, looking at it
    camera(at(-89.0, 40, 3), at(-89.4, 60, 0)),          // tens of km away, looking elsewhere
    camera(at(-85, -30, 200), at(-89.6, -30, 0)),        // 200 km up
    camera(at(-89.62, -29.9, 0.02), at(-89.5, 150, 0)),  // on the ground, looking away
  ];

  it('aims the terrain-shadow lookup at the camera that draws', () => {
    const tm = terrainShadows();
    const reference = mains.map(main => {
      tm.updateSolarShadow(frame(main));
      const expected = ground.map(p => lookup(tm.solarMaterialUniforms, main, p));
      tm.setViewCamera(instrument);
      const seen = ground.map(p => lookup(tm.solarMaterialUniforms, instrument, p));
      // The instrument's fragments land where the main camera's land for the same ground point.
      seen.forEach((s, i) => expect(s.distanceTo(expected[i])).toBeLessThan(1e-6));
      tm.setViewCamera(main);
      ground.forEach((p, i) => expect(lookup(tm.solarMaterialUniforms, main, p).distanceTo(expected[i])).toBeLessThan(1e-6));
      return seen;
    });
    // One anchor frame throughout, so the instrument's lookups are the same whatever the main camera.
    for (const seen of reference.slice(1)) seen.forEach((s, i) => expect(s.distanceTo(reference[0][i])).toBeLessThan(1e-6));
  });

  it('gives the instrument pass its own clipmap: the same levels and heights for every main camera', () => {
    const passes = mains.map(main => {
      const tm = terrainShadows();
      for (let i = 0; i < 6; i++) tm.updateSolarShadow(frame(main, main.position), frame(instrument));
      tm.setViewCamera(instrument);
      const u = tm.solarMaterialUniforms;
      const pass = {
        enabled: u.enabled.value, valid: u.valid.value.toArray(), off: [u.off0.value.toArray(), u.off1.value.toArray()],
        heights: [...((u.tex0.value.image as { data: Float32Array }).data)].slice(0, 400), lookups: ground.map(p => lookup(u, instrument, p).toArray()),
      };
      tm.setViewCamera(main);
      return pass;
    });
    expect(passes[0].enabled).toBe(1);
    for (const p of passes.slice(1)) {
      expect(p.enabled).toBe(passes[0].enabled);
      expect(p.valid).toEqual(passes[0].valid);
      expect(p.off).toEqual(passes[0].off);
      expect(p.heights).toEqual(passes[0].heights);
      p.lookups.forEach((l, i) => l.forEach((v, j) => expect(v).toBeCloseTo(passes[0].lookups[i][j], 6)));
    }
  });
});

describe('imagery selection serves an extra view', () => {
  const T = 256, G = 4;
  const faces: CubeFace[] = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];
  const dir = (v: THREE.Vector3): Vec3 => { const n = v.clone().normalize(); return [n.x, n.y, n.z]; };
  const spot = dir(at(-89.6, -30, 0));
  const under = directionToTexel(spot, 3, T, G).address;
  const ids: string[] = [];
  for (const face of faces) for (let level = 0; level <= 3; level++) for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) ids.push(cubeTileId({ face, level, x, y }));
  for (let level = 4; level <= 12; level++) {
    const k = 2 ** (level - 3);
    for (let x = under.x * k; x < (under.x + 1) * k; x++) for (let y = under.y * k; y < (under.y + 1) * k; y++) ids.push(cubeTileId({ face: under.face, level, x, y }));
  }
  const availability = new CubeImageryAvailability(ids, 0, 12);
  const pixelAngle = 2 * Math.tan(15 * DEG) / 600;
  const near = at(-89.6, -30, 1).toArray() as Vec3;
  const far = at(-80, 100, 500).toArray() as Vec3;
  const nadirLevel = (blocks: { level: number; face: CubeFace; x: number; y: number; image: ImageryAddress }[]) => blocks.find(b => {
    const t = directionToTexel(spot, b.level, T, G).address;
    return t.face === b.face && t.x === b.x && t.y === b.y;
  })!.image.level;
  const base = { geometry: under, radiusRangeKm: [R - 6, R + 2] as const, pixelAngleRad: pixelAngle, maxScreenTexelError: 1.5, tileSize: T, availability, maxBlocks: 4096 };

  it('refines under the extra view as if it were the only one', () => {
    const alone = nadirLevel(selectImageryBlocks({ ...base, cameraKm: near }));
    const farOnly = nadirLevel(selectImageryBlocks({ ...base, cameraKm: far }));
    expect(alone).toBeGreaterThan(farOnly);
    const both = nadirLevel(selectImageryBlocks({ ...base, cameraKm: far, inView: () => false, extraViews: [{ cameraKm: near, pixelAngleRad: pixelAngle, inView: () => true }] }));
    expect(both).toBe(alone);
  });
});
