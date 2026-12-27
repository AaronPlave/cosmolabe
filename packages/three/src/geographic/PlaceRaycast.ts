import { BackSide, DoubleSide, Matrix4, Mesh, Ray, Vector3, type BufferGeometry, type Object3D } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { BodyMesh } from '../BodyMesh.js';
import { authoritativeSurfaceTargets, renderedSurfaceIsDrawn, renderedSurfaceReachable } from '../RenderedSurfaceQuery.js';

export interface PlaceRayHit { body: BodyMesh; point: Vector3; distance: number; object: Mesh; geometry: BufferGeometry }

/** Search trees of plain globes, whose geometry never changes. Kept here, not
 * on the geometry, so that picking and other queries are unaffected. */
const globeTrees = new WeakMap<BufferGeometry, MeshBVH>();

function globeTree(geometry: BufferGeometry): MeshBVH {
  // Built on the spot, as the graticule does: about 10 ms, once per globe.
  let tree = globeTrees.get(geometry);
  if (!tree) globeTrees.set(geometry, tree = new MeshBVH(geometry, { indirect: true }));
  return tree;
}

/** The point of a plain globe's drawn triangles along `normal` through
 * `offsetKm`, both in globe mesh axes, or null when it is not drawn. A single
 * lookup in the globe's own coordinates: it needs no scene matrices, and it is
 * cheap enough not to delay the line-of-sight work that shares its budget. */
export function seatOnDrawnGlobe(body: BodyMesh, offsetKm: Vector3, normal: Vector3, spanKm: number, scaleFactor: number): Vector3 | null {
  const { geometry, material, scale } = body.mesh;
  if (!geometry.index || Array.isArray(material) || !renderedSurfaceIsDrawn(body.mesh, body)) return null;
  const tree = globeTree(geometry);
  const toMesh = new Vector3(scaleFactor, scaleFactor, scaleFactor).divide(scale);
  const origin = offsetKm.clone().addScaledVector(normal, spanKm).multiply(toMesh);
  const hit = tree.raycastFirst(new Ray(origin, normal.clone().negate().multiply(toMesh).normalize()), material.side);
  return hit ? hit.point.clone().divide(toMesh) : null;
}

/** What a scan saw of one object, to tell later which parts of the drawn
 * scene changed. Children are kept by identity: a tile replaced by another
 * under the same parent leaves the child count unchanged. */
interface Seen { body: BodyMesh; parent: Object3D | null; visible: boolean; children: Set<Object3D>; geometry?: BufferGeometry }

interface Pending { object: Object3D; body: BodyMesh }

/** Cooperative annotation-only triangle query over the same authoritative
 * targets and broad phase as `castRenderedSurfaces`, except that streamed shape
 * detail stands in for the native shape while it is drawn. Each step tests at most
 * 128 triangles and never changes the source mesh. Shape models carry a search
 * tree for picking and answer in one step, where scanning 200,000 triangles
 * would keep a name waiting for hundreds of frames. Plain globes do so for a
 * name's first answer only (`first`). All else is scanned.
 *
 * The scan spans animation frames, so tiles can load, unload, show or hide
 * under it (REPLACE and ADD refinement handoffs). The query remembers every
 * object it visited and brings its result up to date by scanning only what
 * changed since: added or re-shown objects, and meshes whose geometry was
 * swapped. Only losing the hit itself forces a full rescan, so unrelated
 * tile churn costs work in proportion to the churn, never a restart. */
export class PlaceRayQuery {
  /** Nearest hit on the geometry drawn when the query last settled. */
  best: PlaceRayHit | null = null;
  private readonly seen = new Map<Object3D, Seen>();
  private readonly roots = new Map<BodyMesh, Set<Object3D>>();
  private readonly reachable = new Map<BodyMesh, boolean>();
  private readonly poses = new Map<BodyMesh, Matrix4>();

  constructor(readonly ray: Ray, readonly far: number, readonly bodies: readonly BodyMesh[], scaleFactor: number,
    /** Answer from a plain globe's search tree too, for a name that has no
     * answer yet and so cannot be shown. Later checks of the same name are
     * scanned: they refresh a label that is already placed, and hurrying them
     * makes neighbouring labels trade places more often during a zoom. */
    private readonly first = false) {
    const unitScale = new Vector3(1, 1, 1);
    // Meshes may be visited in later animation frames. Keep each body at the
    // query's pose while allowing its resident LOD geometry to remain shared.
    for (const body of bodies) {
      this.poses.set(body, new Matrix4().compose(body.position, body.mesh.quaternion, unitScale));
      this.reachable.set(body, renderedSurfaceReachable(ray, body, scaleFactor));
    }
  }

  /** Scan from scratch, then settle against the scene drawn at the end. */
  *run(): Generator<void, PlaceRayHit | null> {
    yield* this.rescan();
    yield* this.revalidate();
    return this.best;
  }

  /** Whether the result still describes the drawn scene. Synchronous, so
   * queries checked back to back describe the same frame. */
  isCurrent(): boolean {
    const delta = this.delta(false);
    return !delta.rescan && delta.pending.length === 0;
  }

  /** Bring the result up to date with the drawn scene. Returns whether it
   * changed (a full rescan always counts as a change). */
  *revalidate(): Generator<void, boolean> {
    const before = this.best;
    let changed = false;
    for (;;) {
      const delta = this.delta(true);
      if (delta.rescan) { changed = true; yield* this.rescan(); continue; }
      if (!delta.pending.length) return changed || this.best !== before;
      yield* this.scan(delta.pending);
    }
  }

  private targets(body: BodyMesh): Object3D[] {
    // Detail tiles replace the native shape on screen, and differ from it by
    // up to hundreds of metres. A label belongs on the one that is drawn.
    const refined = body.visible ? body.drawnDskRefinement : null;
    return refined ? [refined] : authoritativeSurfaceTargets(body, this.reachable.get(body) ?? false);
  }

  private *rescan(): Generator<void> {
    this.best = null;
    this.seen.clear();
    const pending: Pending[] = [];
    for (const body of this.bodies) {
      const targets = this.targets(body);
      this.roots.set(body, new Set(targets));
      for (const object of targets) pending.push({ object, body });
    }
    yield* this.scan(pending);
  }

  /** What changed since the objects were seen. `apply` records new targets. */
  private delta(apply: boolean): { rescan: boolean; pending: Pending[] } {
    const best = this.best;
    if (best && (!renderedSurfaceIsDrawn(best.object, best.body) || best.object.geometry !== best.geometry
      || !this.targets(best.body).some(root => isWithin(best.object, root)))) return { rescan: true, pending: [] };
    const pending: Pending[] = [];
    for (const body of this.bodies) {
      const before = this.roots.get(body), now = this.targets(body);
      for (const root of now) if (!before?.has(root)) pending.push({ object: root, body });
      if (apply) this.roots.set(body, new Set(now));
    }
    for (const [object, seen] of this.seen) {
      if (object.parent !== seen.parent || object.visible !== seen.visible) {
        // Re-shown or moved: its whole subtree may now be drawn. Hidden or
        // detached objects only remove triangles, which cannot bring a hit
        // nearer; losing the hit itself was handled above.
        if (renderedSurfaceIsDrawn(object, seen.body)) pending.push({ object, body: seen.body });
        continue;
      }
      if (object instanceof Mesh && seen.geometry && object.geometry !== seen.geometry) pending.push({ object, body: seen.body });
      let added = false;
      for (const child of object.children) if (!seen.children.has(child)) { added = true; pending.push({ object: child, body: seen.body }); }
      // The new children are about to be scanned: they are no longer news.
      if (added && apply) seen.children = new Set(object.children);
    }
    return { rescan: false, pending };
  }

  private *scan(queue: Pending[]): Generator<void> {
    const unitScale = new Vector3(1, 1, 1);
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), hit = new Vector3();
    const { ray, far } = this;
    while (queue.length) {
      yield;
      const { object, body } = queue.pop()!;
      this.seen.set(object, { body, parent: object.parent, visible: object.visible, children: new Set(object.children),
        geometry: object instanceof Mesh ? object.geometry : undefined });
      if (!renderedSurfaceIsDrawn(object, body)) continue;
      for (const child of object.children) queue.push({ object: child, body });
      if (!(object instanceof Mesh) || (object.layers.mask & 1) === 0) continue;
      const geometry = object.geometry, position = geometry.getAttribute('position');
      if (!position) continue;
      // The body may have moved since it was last drawn (a camera jump moves the
      // scene origin), and its matrices are otherwise refreshed only on drawing.
      object.updateWorldMatrix(true, false);
      const currentPoseInverse = new Matrix4().compose(body.position, body.mesh.quaternion, unitScale).invert();
      const matrix = new Matrix4().multiplyMatrices(this.poses.get(body)!, currentPoseInverse).multiply(object.matrixWorld);
      const local = ray.clone().applyMatrix4(new Matrix4().copy(matrix).invert());
      if (geometry.boundingSphere && !local.intersectsSphere(geometry.boundingSphere)) continue;
      if (geometry.boundingBox && !local.intersectsBox(geometry.boundingBox)) continue;
      const keep = (point: Vector3): void => {
        point.applyMatrix4(matrix);
        const distance = point.distanceTo(ray.origin);
        if (distance <= far && (!this.best || distance < this.best.distance)) this.best = { body, distance, point: point.clone(), object, geometry };
      };
      const tree = geometry.boundsTree ?? body.dskRefinementTree?.(geometry) ?? (this.first && object === body.mesh && body.body.geometryType === 'Globe' && geometry.index ? globeTree(geometry) : undefined);
      if (tree instanceof MeshBVH && !Array.isArray(object.material)) {
        const first = tree.raycastFirst(local, object.material.side);
        if (first) keep(first.point);
        continue;
      }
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
          if (point) keep(point);
        }
      }
    }
  }
}

function isWithin(object: Object3D, root: Object3D): boolean {
  for (let o: Object3D | null = object; o; o = o.parent) if (o === root) return true;
  return false;
}

/** One settled cooperative place ray; see `PlaceRayQuery`. */
export function* placeRaycast(ray: Ray, far: number, bodies: readonly BodyMesh[], scaleFactor: number): Generator<void, PlaceRayHit | null> {
  return yield* new PlaceRayQuery(ray, far, bodies, scaleFactor).run();
}
