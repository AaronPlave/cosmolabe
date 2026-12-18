import { BackSide, DoubleSide, Matrix4, Mesh, Ray, Vector3, type BufferGeometry, type Object3D } from 'three';
import type { BodyMesh } from '../BodyMesh.js';

/** Whether `mesh` is drawn as part of `root`: every ancestor is visible and
 * the chain actually reaches `root`. Tile renderers hide a tile by removing
 * its scene from the tile group, so a detached mesh (or one under a detached
 * group) keeps `visible === true` but is no longer drawn. Without `root` only
 * the visibility flags are checked. */
export function placeMeshIsVisible(mesh: Object3D, root?: Object3D): boolean {
  let reached = !root;
  for (let object: Object3D | null = mesh; object; object = object.parent) {
    if (!object.visible) return false;
    if (object === root) reached = true;
  }
  return reached;
}

/** Cooperative annotation-only triangle query. Each step tests at most 128
 * triangles; no BVH/CPU mesh construction or source mutation occurs here.
 * Picking and scientific queries retain their existing synchronous path. */
export function* placeRaycast(ray: Ray, far: number, bodies: readonly BodyMesh[]):
  Generator<void, { body: BodyMesh; point: Vector3; distance: number; object: Mesh; geometry: BufferGeometry } | null> {
  const unitScale = new Vector3(1, 1, 1);
  // Meshes may be visited in later animation frames. Keep each body at the
  // query's pose while allowing its resident LOD geometry to remain shared.
  const poses = new Map(bodies.map(body => [body, new Matrix4().compose(body.position, body.mesh.quaternion, unitScale)]));
  for (;;) {
    let best: { body: BodyMesh; point: Vector3; distance: number; object: Mesh; geometry: BufferGeometry } | null = null;
    const watched: Array<{ object: Object3D; parent: Object3D | null; visible: boolean; children: number; geometry?: BufferGeometry }> = [];
    const queue = bodies.map(body => ({ object: body as Object3D, body }));
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), hit = new Vector3();
    while (queue.length) {
      yield;
      const { object, body } = queue.pop()!;
      watched.push({ object, parent: object.parent, visible: object.visible, children: object.children.length,
        geometry: object instanceof Mesh ? object.geometry : undefined });
      if (!placeMeshIsVisible(object, body)) continue;
      // Only authoritative geometry: globe, DSK and terrain.
      if (object === body) {
        queue.push({ object: body.mesh, body });
        for (const mesh of body.getDskMeshes()) queue.push({ object: mesh, body });
        if (body.terrainTileGroup) queue.push({ object: body.terrainTileGroup, body });
        continue;
      }
      for (const child of object.children) queue.push({ object: child, body });
      if (!(object instanceof Mesh) || (object.layers.mask & 1) === 0) continue;
      const geometry = object.geometry, position = geometry.getAttribute('position');
      if (!position) continue;
      const currentPoseInverse = new Matrix4().compose(body.position, body.mesh.quaternion, unitScale).invert();
      const matrix = new Matrix4().multiplyMatrices(poses.get(body)!, currentPoseInverse).multiply(object.matrixWorld);
      const local = ray.clone().applyMatrix4(new Matrix4().copy(matrix).invert());
      if (geometry.boundingSphere && !local.intersectsSphere(geometry.boundingSphere)) continue;
      if (geometry.boundingBox && !local.intersectsBox(geometry.boundingBox)) continue;
      const index = geometry.index;
      const count = index?.count ?? position.count;
      const groups = Array.isArray(object.material) ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
      for (const group of groups) {
        const material = Array.isArray(object.material) ? object.material[group.materialIndex ?? 0] : object.material;
        if (!material) continue;
        const start = Math.max(group.start, geometry.drawRange.start);
        const end = Math.min(count, group.start + group.count, geometry.drawRange.start + geometry.drawRange.count);
        for (let i = start; i < end; i += 3) {
          if ((i - start) % 384 === 0) yield;
          a.fromBufferAttribute(position, index ? index.getX(i) : i);
          b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1);
          c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2);
          const point = material.side === BackSide ? local.intersectTriangle(c, b, a, true, hit)
            : local.intersectTriangle(a, b, c, material.side !== DoubleSide, hit);
          if (!point) continue;
          point.applyMatrix4(matrix);
          const distance = point.distanceTo(ray.origin);
          if (distance <= far && (!best || distance < best.distance)) best = { body, distance, point: point.clone(), object, geometry };
        }
      }
    }
    // A query can span a REPLACE/ADD handoff. Do not publish a hit from a
    // hidden parent, or omit geometry that arrived while its branch was scanned.
    const changed = watched.some(w => w.object.visible !== w.visible || w.object.parent !== w.parent
      || w.object.children.length !== w.children || w.geometry && (w.object as Mesh).geometry !== w.geometry);
    if (changed) { yield; continue; }
    return best;
  }
}
