import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GlobeLimb, pickExactHorizon, viewAngles } from '../GlobeLimb.js';

const R = 6378;
const globe = (segments: [number, number] = [128, 96]) => {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(R, ...segments), new THREE.MeshBasicMaterial());
  pickExactHorizon(mesh); mesh.updateMatrixWorld(true); return mesh;
};
const camera = (height: number, towards: THREE.Vector3, fov = 60, aspect = 1.5) => {
  const c = new THREE.PerspectiveCamera(fov, aspect, 1e-3, 1e9); c.position.set(R + height, 0, 0); c.up.set(1, .01, 0);
  c.lookAt(towards); c.updateMatrixWorld(true); return c;
};
const fit = (limb: GlobeLimb, c: THREE.PerspectiveCamera, heightPx = 1080) => { const { pixel, corner } = viewAngles(c.projectionMatrix, heightPx); limb.update(c, pixel, corner); };
const horizon = new THREE.Vector3(R, 0, 1e4), nadir = new THREE.Vector3();
/** A ray from `height` above +X that passes the centre at `b`, halfway between two rows of vertices. */
const rayAt = (height: number, b: number) => { const s = b / (R + height); return new THREE.Raycaster(new THREE.Vector3(R + height, 0, 0), new THREE.Vector3(-Math.sqrt(1 - s * s), s * Math.sin(Math.PI / 192), s * Math.cos(Math.PI / 192))); };

describe('GlobeLimb', () => {
  it('has no buffers until a view needs it, and then only as many as the view needs', () => {
    const limb = new GlobeLimb(globe());
    fit(limb, camera(1.5e8, nadir)); // 1 AU: the whole globe is under a pixel too short
    expect([limb.visible, limb.bytes]).toEqual([false, 0]);
    fit(limb, camera(5000, nadir));
    expect(limb.visible).toBe(true);
    expect(limb.bytes).toBeLessThan(200_000);
    fit(limb, camera(400, horizon, 1));
    expect(limb.bytes).toBeLessThan(2_500_000);
  });

  it('stays hidden on a repeated view that does not reach it', () => {
    const limb = new GlobeLimb(globe());
    fit(limb, camera(400, horizon)); expect(limb.visible).toBe(true);
    const down = camera(400, nadir, .5); // so long a lens that only the part in view is made
    fit(limb, down); expect(limb.visible).toBe(false);
    fit(limb, down); expect(limb.visible).toBe(false);
    fit(limb, camera(400, horizon)); expect(limb.visible).toBe(true);
  });

  it('refits when only the lens, its shape or the globe changes', () => {
    const mesh = globe(), limb = new GlobeLimb(mesh), version = () => (limb.geometry.getAttribute('position') as THREE.BufferAttribute).version, c = camera(400, horizon, 20);
    fit(limb, c); const first = version();
    fit(limb, c); expect(version()).toBe(first);
    c.aspect = 3; c.updateProjectionMatrix(); fit(limb, c); // the pixel stays, the corner moves out
    const wide = version(); expect(wide).not.toBe(first);
    mesh.geometry = new THREE.SphereGeometry(R, 64, 48); fit(limb, c);
    expect(version()).not.toBe(wide);
  });

  it('is there for a narrow lens that sees the strip but not the horizon', () => {
    const limb = new GlobeLimb(globe()), b = R * Math.cos(Math.PI / 128 * .5), { direction } = rayAt(400, b).ray;
    const c = camera(400, new THREE.Vector3(R + 400, 0, 0).add(direction), .001);
    fit(limb, c); expect(limb.visible).toBe(true);
  });

  it('puts its vertices on the near side of the ellipsoid', () => {
    const limb = new GlobeLimb(globe());
    for (const height of [.002, 400, 30000]) {
      const c = camera(height, horizon), p = new THREE.Vector3(); fit(limb, c);
      const position = limb.geometry.getAttribute('position'), { count } = limb.geometry.drawRange, far = Math.sqrt((R + height) ** 2 - R * R);
      for (let i = 0; i < count; i += 7) {
        p.fromBufferAttribute(position as THREE.BufferAttribute, limb.geometry.index!.getX(i)).applyMatrix4(limb.matrixWorld);
        expect(Math.abs(p.length() - R)).toBeLessThan(R * 1e-4);
        expect(p.distanceTo(c.position)).toBeLessThan(far * (1 + 1e-4));
      }
    }
  });

  it('reads the pixel and the farthest corner from any projection', () => {
    const c = new THREE.PerspectiveCamera(40, 1.6, 1, 10), rad = Math.PI / 180;
    const central = viewAngles(c.projectionMatrix, 500);
    expect(central.pixel).toBeCloseTo(2 * Math.tan(20 * rad) / 500, 12);
    expect(central.corner).toBeCloseTo(Math.atan(Math.tan(20 * rad) * Math.hypot(1, 1.6)), 12);
    c.setViewOffset(1600, 1000, 300, -100, 1600, 1000);
    const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([x, y]) => { const q = new THREE.Vector3(x, y, .5).applyMatrix4(c.projectionMatrixInverse); return Math.atan(Math.hypot(q.x, q.y) / -q.z); });
    expect(viewAngles(c.projectionMatrix, 500).corner).toBeCloseTo(Math.max(...corners), 9);
  });
});

describe('pickExactHorizon', () => {
  const mesh = globe(), hit = (r: THREE.Raycaster) => r.intersectObject(mesh)[0];
  it('meets the ellipsoid where the triangles end, and nothing beyond the horizon', () => {
    const b = R - .01, ray = rayAt(400, b), got = hit(ray), d = R + 400;
    expect(got.distance).toBeCloseTo(Math.sqrt(d * d - b * b) - Math.sqrt(R * R - b * b), 6);
    expect(got.point.length()).toBeCloseTo(R, 6);
    expect(got.face!.normal.distanceTo(got.point.clone().normalize())).toBeLessThan(1e-9);
    expect(hit(rayAt(400, R + .01))).toBeUndefined();
  });
  it('leaves rays that meet a triangle to it, also when that is out of range', () => {
    const ray = rayAt(400, 1000), on = hit(ray);
    expect(on.faceIndex).toBeTypeOf('number');
    ray.far = on.distance - 1e-6;
    expect(hit(ray)).toBeUndefined();
  });
  it('keeps to the range, and ignores rays from inside or away', () => {
    const ray = rayAt(400, R - .01), { distance } = hit(ray);
    ray.far = distance - 1e-3; expect(hit(ray)).toBeUndefined();
    ray.far = Infinity; ray.ray.direction.negate(); expect(hit(ray)).toBeUndefined();
    expect(hit(new THREE.Raycaster(new THREE.Vector3(R - .0001, 0, 0), new THREE.Vector3(0, 0, 1)))).toBeUndefined();
  });
});
