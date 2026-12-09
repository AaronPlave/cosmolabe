import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { classifyImageryCoverage } from '../ImageryLayers.js';
import { BodyMesh } from '../BodyMesh.js';
import { geodeticToBodyFixed, type TerrainDatum } from '../TerrainSampler.js';

const datum: TerrainDatum = { referenceShape: { kind: 'ellipsoid', radiiKm: [10, 10, 8] }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' };

function fixture(cube = true) {
  const mesh = new THREE.Mesh();
  mesh.scale.set(2, 1.6, 2);
  const terrain = new THREE.Group();
  terrain.scale.setScalar(2);
  const sampler = { datum, sample: vi.fn(), sampleBodyFixed: vi.fn() };
  const body = Object.assign(new THREE.Group(), {
    mesh, displayRadius: 10, ellipsoidRatios: [1, .8, 1], imageryFootprint: null,
    terrainManager: { sampler, cubeStats: cube ? {} : null, group: terrain },
  });
  Object.setPrototypeOf(body, BodyMesh.prototype);
  body.add(mesh, terrain);
  body.updateMatrixWorld(true);
  return { body: body as unknown as BodyMesh, terrain, sampler, mesh };
}

function centre(body: BodyMesh) {
  const footprint = body.children.at(-1)!;
  const dot = footprint.children[1] as THREE.Points;
  const camera = new THREE.PerspectiveCamera(); camera.position.set(30, 30, 0);
  dot.onBeforeRender(null!, null!, camera, dot.geometry, dot.material as THREE.Material, null!);
  return new THREE.Vector3().fromBufferAttribute(dot.geometry.getAttribute('position'), 0).applyMatrix4(dot.matrixWorld);
}

describe('imagery region highlight and navigation', () => {
  it('outlines and frames wrapped coverage on a rotated triaxial globe before streaming', () => {
    const { body, mesh } = fixture();
    Object.assign(body, { terrainManager: null, body: { geometryType: 'Globe', radii: [10, 7, 8],
      rotation: { bodyFixedFrame: 'IAU_TEST' } }, ellipsoidRatios: [1, .8, .7] });
    mesh.scale.set(2, 1.6, 1.4);
    mesh.rotation.set(.3, .4, .5);
    body.position.set(2, 3, 4);
    body.updateMatrixWorld(true);
    const bounds = [178, 29, -178, 31] as const;
    for (const convention of ['planetocentric', 'geodetic'] as const) {
      body.showImageryFootprint(bounds, convention);
      const view = body.imageryRegionView(bounds, 1, 45, convention)!;
      expect(view.target.x).toBeLessThan(0);
      expect(view.target.z).toBeCloseTo(0, 8);
      const latitude = convention === 'planetocentric' ? view.target : view.target.clone().divide(new THREE.Vector3(100, 64, 49));
      expect(Math.atan2(latitude.y, -latitude.x) * 180 / Math.PI).toBeCloseTo(30, 8);
      expect(centre(body).distanceTo(view.target.clone().multiplyScalar(2).applyQuaternion(mesh.quaternion).add(body.position))).toBeLessThan(1e-5);
      const outline = body.children.at(-1)!.children[0] as THREE.LineLoop;
      const vertices = outline.geometry.getAttribute('position');
      for (let i = 0; i < vertices.count; i++) {
        const x = vertices.getX(i) / (convention === 'geodetic' ? 100 : 1);
        const z = vertices.getZ(i) / (convention === 'geodetic' ? 49 : 1);
        expect(Math.abs(Math.atan2(-z, x) * 180 / Math.PI)).toBeGreaterThan(177.999);
      }
    }
    body.showImageryFootprint([-180, -90, 180, 90]);
    expect(body.children).toHaveLength(2);
    expect(body.imageryRegionView([-180, -90, 180, 90], 1, 45)).toBeNull();
    expect(body.imageryRegionView([-180, -60, 180, 60], 1, 45)).toBeNull();
    expect(body.terrainDatum).toBeNull();
  });

  it('retries a previously unavailable preview and drops its cached drape when terrain is removed', () => {
    const { body, sampler, terrain } = fixture();
    const bounds = [-1, -1, 1, 1] as const;
    const globe = { geometryType: 'Globe', radii: [10, 10, 8], rotation: { bodyFixedFrame: 'IAU_TEST' } };
    Object.assign(body, { terrainManager: null, body: { ...globe, radii: undefined } });
    body.showImageryFootprint(bounds);
    expect(body.children).toHaveLength(2);
    Object.assign(body, { body: globe });
    body.showImageryFootprint(bounds);
    expect(centre(body).x).toBeCloseTo(20);
    const active = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
    active.position.x = 8; active.lookAt(9, 0, 0);
    terrain.add(active);
    body.updateMatrixWorld(true);
    Object.assign(body, { terrainManager: { sampler, group: terrain } });
    for (let i = 0; i < 150; i++) centre(body);
    expect(centre(body).x).toBeCloseTo(16);
    Object.assign(body, { terrainManager: null });
    expect(centre(body).x).toBeCloseTo(20);
    expect(body.imageryRegionView(bounds, 1, 45)!.target.x).toBeCloseTo(10);
  });

  it('preserves planetocentric cube latitude on an oblate reference shape', () => {
    const { body } = fixture();
    body.showImageryFootprint([-.1, 29.9, .1, 30.1], 'planetocentric');
    const point = centre(body);
    expect(Math.atan2(point.y, point.x) * 180 / Math.PI).toBeCloseTo(30, 5);
  });

  it.each([
    { name: 'global', bounds: [-180, -90, 180 - 1e-9, 90], latitudes: [], localized: false },
    { name: 'full-longitude band', bounds: [-180, -60, 180, 60], latitudes: [-60, 60], localized: false },
    { name: 'polar cap', bounds: [-180, 50, 180, 90], latitudes: [50], localized: false },
    { name: 'near-global with a real gap', bounds: [-180, -89, 179.999, 89], latitudes: [], localized: false },
    { name: 'full longitude with a real gap', bounds: [-180, -60, 179.999, 60], latitudes: [null], localized: false },
    { name: 'antimeridian', bounds: [179, -2, -179, 2], latitudes: [null], localized: true },
    { name: 'regional', bounds: [10, 20, 30, 40], latitudes: [null], localized: true },
  ] as const)('draws the correct boundaries for $name', ({ bounds, latitudes, localized }) => {
    const { body } = fixture();
    body.showImageryFootprint(bounds, 'planetocentric');
    expect(!!body.imageryRegionView(bounds, 1, 45)).toBe(localized);
    if (!latitudes.length) {
      expect(body.children).toHaveLength(2);
      return;
    }
    const footprint = body.children.at(-1)!;
    const outlines = footprint.children.filter(o => o instanceof THREE.LineLoop);
    expect(outlines).toHaveLength(latitudes.length);
    expect(footprint.children.some(o => o instanceof THREE.Points)).toBe(localized);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(30, 0, 0);
    outlines.forEach((line, index) => {
      const points = line.geometry.getAttribute('position');
      const latitude = latitudes[index];
      if (latitude === null) {
        const intervals = Array.from({ length: points.count }, (_, i) => Math.atan2(-points.getZ(i), points.getX(i)) * 180 / Math.PI);
        if (bounds[0] > bounds[2]) expect(intervals.every(lon => Math.abs(lon) >= 179 - 1e-5)).toBe(true);
        if (!localized) expect(new Set(intervals.map(lon => lon.toFixed(3))).size).toBeGreaterThan(100);
      } else {
        for (let i = 0; i < points.count; i++) {
          const measured = Math.atan2(points.getY(i), Math.hypot(points.getX(i), points.getZ(i))) * 180 / Math.PI;
          expect(measured).toBeCloseTo(latitude, 5);
        }
        for (let frame = 0; frame < 5; frame++) {
          line.onBeforeRender(null!, null!, camera, line.geometry, line.material as THREE.Material, null!);
        }
        expect(line.geometry.drawRange.count).toBe(points.count);
        expect(Array.from({ length: points.count }, (_, i) => line.geometry.getAttribute('color').getW(i))).toContain(0);
      }
    });
  });

  it('classifies actual Mars catalog extents without snapping the geometry', () => {
    const moc = classifyImageryCoverage([-179.9999885, -89.9999958, 179.9999862, 89.9999916]);
    expect(moc).toMatchObject({ global: true, nearGlobal: true, fullLongitude: false, northPole: false, southPole: false });
    const themis = classifyImageryCoverage([-180, -65, 179.9999, 65]);
    expect(themis).toMatchObject({ global: false, nearGlobal: true, fullLongitude: false });
  });

  it('frames the short interval across the antimeridian', () => {
    const { body } = fixture();
    const view = body.imageryRegionView([179, -.1, -179, .1], .5, 45, 'planetocentric')!;
    expect(view.target.x).toBeCloseTo(-10, 8);
    expect(Math.abs(view.target.z)).toBeLessThan(1e-8);
    expect(view.position.distanceTo(view.target)).toBeCloseTo(1.2 * 2 * Math.PI / 180 * 10 / .5 / (2 * Math.tan(Math.PI / 8)), 8);
  });

  it.each([true, false])('retains geodetic imagery coordinates with cube terrain = %s', cube => {
    const { body } = fixture(cube);
    body.showImageryFootprint([-.1, 29.9, .1, 30.1], 'geodetic');
    const point = centre(body);
    const expected = geodeticToBodyFixed({ latDeg: 30, lonDeg: 0 }, datum);
    expect(point.x).toBeCloseTo(expected.xKm * 2, 5);
    expect(point.y).toBeCloseTo(expected.zKm * 2, 5);
    expect(body.imageryRegionView([-.1, 29.9, .1, 30.1], 1, 45)!.target.distanceTo(point.multiplyScalar(.5))).toBeLessThan(1e-5);
  });

  it('budgets changed-outline casts and reuses a stable drape while the body moves', () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now++);
    try {
      const { body, terrain } = fixture();
      const active = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
      active.position.x = 8; active.lookAt(9, 0, 0);
      terrain.add(active); body.updateMatrixWorld(true);
      const raycast = vi.spyOn(active, 'raycast');
      body.showImageryFootprint([-.1, -.1, .1, .1]);
      const footprint = body.children.at(-1)!;
      body.showImageryFootprint([-.1, -.1, .1, .1]);
      expect(body.children.at(-1)).toBe(footprint);
      centre(body);
      expect(raycast).not.toHaveBeenCalled();
      expect((footprint.children[0] as THREE.LineLoop).geometry.drawRange.count).toBe(128);
      for (let frame = 0; frame < 150; frame++) centre(body);
      expect((body.children.at(-1)!.children[0] as THREE.LineLoop).geometry.drawRange.count).toBe(128);
      expect(raycast).toHaveBeenCalledTimes(129);
      body.position.set(1, 2, 3); body.updateMatrixWorld(true);
      now += 300;
      expect(centre(body).distanceTo(new THREE.Vector3(17, 2, 3))).toBeLessThan(1e-5);
      expect(raycast).toHaveBeenCalledTimes(129);
      active.position.x = 8.5; body.updateMatrixWorld(true); now += 300;
      // A changed LOD leaves the old outline and marker visible while the new
      // positions are computed. The two update together when that batch finishes.
      expect(centre(body).distanceTo(new THREE.Vector3(17, 2, 3))).toBeLessThan(1e-5);
      for (let frame = 0; frame < 150; frame++) centre(body);
      expect(centre(body).distanceTo(new THREE.Vector3(18, 2, 3))).toBeLessThan(1e-5);
      expect(raycast.mock.calls.length).toBeGreaterThan(129);
    } finally { clock.mockRestore(); }
  });

  it('follows visible rendered terrain and LOD changes without querying CPU data', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      const { body, terrain, sampler } = fixture();
      const direction = new THREE.Vector3(Math.cos(Math.PI / 6), .5, 0);
      const tile = (radius: number) => {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
        m.position.copy(direction).multiplyScalar(radius);
        m.lookAt(direction.clone().multiplyScalar(radius + 1));
        return m;
      };
      const active = tile(8), cached = tile(9);
      const hidden = new THREE.Group(); hidden.visible = false; hidden.add(cached);
      terrain.add(active, hidden); body.updateMatrixWorld(true);
      body.showImageryFootprint([-.1, 29.9, .1, 30.1], 'planetocentric');
      expect(centre(body).length()).toBeGreaterThan(16);
      expect(centre(body).distanceTo(direction.clone().multiplyScalar(16))).toBeLessThan(1e-5);
      const view = body.imageryRegionView([-.1, 29.9, .1, 30.1], 1, 45, 'planetocentric')!;
      expect(view.target.distanceTo(centre(body).multiplyScalar(.5))).toBeLessThan(1e-5);
      expect(view.position.clone().sub(view.target).normalize().distanceTo(direction)).toBeLessThan(1e-5);
      expect(view.up.dot(direction)).toBeCloseTo(0, 8);
      expect(view.position.distanceTo(view.target)).toBeCloseTo(1.2 * .2 * Math.PI / 180 * 10 / (2 * Math.tan(Math.PI / 8)), 8);
      active.visible = false; hidden.visible = true;
      clock.mockReturnValue(1300);
      expect(centre(body).distanceTo(direction.clone().multiplyScalar(18))).toBeLessThan(1e-5);
      expect(sampler.sample).not.toHaveBeenCalled();
      expect(sampler.sampleBodyFixed).not.toHaveBeenCalled();
      body.showImageryFootprint(null);
      expect(body.children).toHaveLength(2);
    } finally { clock.mockRestore(); }
  });
});
