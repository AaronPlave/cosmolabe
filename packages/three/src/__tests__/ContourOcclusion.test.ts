import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { describe, expect, it, vi } from 'vitest';
import { ContourOcclusion } from '../ContourOcclusion.js';

describe('contour annotation occlusion', () => {
  it('matches source raycasts over transformed ray segments without changing picking or plate order', () => {
    const geometry = new THREE.PlaneGeometry(100, 100, 20, 20), material = new THREE.MeshBasicMaterial();
    const mesh = new THREE.Mesh(geometry, material), queries = new ContourOcclusion();
    mesh.scale.set(2, 0.5, 3); mesh.rotation.set(0.4, -0.8, 0.2); mesh.position.set(10000, -20000, 30000);
    mesh.updateMatrixWorld(true);
    const indices = Array.from(geometry.index!.array), positions = Array.from(geometry.getAttribute('position').array), raycast = mesh.raycast;
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(mesh.matrixWorld);
    for (const x of [-150, 0, 150]) for (const distance of [20, 50, 80]) for (const far of [10, 40, 100]) {
      const point = new THREE.Vector3(x, 0, 0).applyMatrix4(mesh.matrixWorld);
      const ray = new THREE.Ray(point.clone().addScaledVector(normal, distance), normal.clone().negate());
      const source = new THREE.Raycaster(ray.origin, ray.direction, 0, far), hits: THREE.Intersection[] = [];
      mesh.raycast(source, hits);
      expect(queries.intersects(mesh, ray, far)).toBe(hits.length > 0);
    }
    expect(Array.from(geometry.index!.array)).toEqual(indices);
    expect(Array.from(geometry.getAttribute('position').array)).toEqual(positions);
    expect(geometry.boundsTree).toBeUndefined(); expect(mesh.raycast).toBe(raycast);
  });

  it('honors material side and does not extend the ray beyond its anchor', () => {
    const geometry = new THREE.PlaneGeometry(100, 100), material = new THREE.MeshBasicMaterial();
    const mesh = new THREE.Mesh(geometry, material), queries = new ContourOcclusion();
    mesh.updateMatrixWorld(true);
    const ray = new THREE.Ray(new THREE.Vector3(0, 0, -5), new THREE.Vector3(0, 0, 1));
    expect(queries.intersects(mesh, ray, 10)).toBe(false);
    material.side = THREE.DoubleSide;
    expect(queries.intersects(mesh, ray, 4)).toBe(false);
    expect(queries.intersects(mesh, ray, 6)).toBe(true);
    geometry.dispose(); material.dispose();
  });
});

describe('contour annotation occlusion with a pending worker build', () => {
  it('submits one build per geometry while it is pending, and retries after a failure', async () => {
    vi.resetModules();
    const jobs: Array<{ resolve: (tree: MeshBVH) => void; reject: (error: Error) => void }> = [];
    vi.doMock('../IndirectBvh.js', () => ({
      buildIndirectBvh: vi.fn(() => new Promise<MeshBVH>((resolve, reject) => jobs.push({ resolve, reject }))),
    }));
    const { ContourOcclusion: Pending } = await import('../ContourOcclusion.js');
    const geometry = new THREE.PlaneGeometry(100, 100), mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const queries = new Pending(), ray = new THREE.Ray(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    for (let i = 0; i < 5; i++) expect(queries.intersects(mesh, ray, 10)).toBe(false);
    expect(jobs).toHaveLength(1);
    jobs[0].reject(new Error('worker failed'));
    await new Promise(resolve => setTimeout(resolve));
    expect(queries.intersects(mesh, ray, 10)).toBe(false);
    expect(jobs).toHaveLength(2);
    jobs[1].resolve(new MeshBVH(geometry, { indirect: true }));
    await new Promise(resolve => setTimeout(resolve));
    expect(queries.intersects(mesh, ray, 10)).toBe(true);
    expect(jobs).toHaveLength(2);
    vi.doUnmock('../IndirectBvh.js');
  });
});
