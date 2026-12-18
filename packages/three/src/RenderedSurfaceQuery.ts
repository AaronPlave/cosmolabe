import * as THREE from 'three';
import type { BodyMesh } from './BodyMesh.js';
import type { SurfaceHitSource } from './SceneHit.js';
import { surfaceTintHeightAtHit } from './SurfaceAppearance.js';
import { isDrawnCubeImagerySource } from './CubeImageryLayer.js';

export interface SurfaceRayHit {
  worldPoint: THREE.Vector3;
  /** From the ray's origin, scene units. */
  distance: number;
  bm: BodyMesh;
  source: SurfaceHitSource;
  normal: THREE.Vector3 | null;
  /** On a cube-sphere skirt (#149): the wall under a mixed-LOD gap, not the surface. */
  renderedSkirt: boolean;
  tintHeightKm?: number;
  intersection: THREE.Intersection;
  /** Visual site geometry can block an annotation but cannot certify a geographic anchor. */
  annotationBlocker: boolean;
}

const _normalMatrix = new THREE.Matrix3();
export function surfaceNormalWorld(hit: THREE.Intersection): THREE.Vector3 | null {
  if (!hit.face) return null;
  return hit.face.normal.clone().applyMatrix3(_normalMatrix.getNormalMatrix(hit.object.matrixWorld)).normalize();
}

/** Whether `object` is drawn: every ancestor is visible (imagery draw
 * sources excepted, as for picking) and, given `root`, the chain actually
 * reaches it. Tile renderers hide a tile by removing its scene from the tile
 * group, so a detached mesh keeps `visible === true` but is not drawn. */
export function renderedSurfaceIsDrawn(object: THREE.Object3D, root?: THREE.Object3D): boolean {
  let reached = !root;
  for (let o: THREE.Object3D | null = object; o; o = o.parent) {
    if (!o.visible && !isDrawnCubeImagerySource(o)) return false;
    if (o === root) reached = true;
  }
  return reached;
}

/** Broad phase: whether the ray can reach the body's true-scale surface, with
 * room for relief above the datum (Olympus Mons is ~22 km) and overlay
 * offsets. The globe mesh may be enlarged to a minimum on-screen size, so it
 * is never subject to this test. */
export function renderedSurfaceReachable(ray: THREE.Ray, bm: BodyMesh, scaleFactor: number): boolean {
  const radiusKm = bm.displayRadius * 1.01 + 30;
  return ray.intersectsSphere(new THREE.Sphere(bm.getWorldPosition(new THREE.Vector3()), radiusKm * scaleFactor));
}

/** The objects whose drawn triangles are authoritative surface for a body:
 * its globe (never a DSK body's display placeholder: a missing measured
 * shape cannot certify or occlude a surface point), its DSK meshes, and its
 * terrain tiles where the ray can reach them. */
export function authoritativeSurfaceTargets(bm: BodyMesh, reachable: boolean): THREE.Object3D[] {
  if (!bm.visible) return [];
  const targets: THREE.Object3D[] = [];
  if (bm.mesh.visible && bm.body.geometryType !== 'Dsk') targets.push(bm.mesh);
  targets.push(...bm.getDskMeshes());
  const tg = bm.terrainTileGroup;
  if (tg && tg.visible && reachable) targets.push(tg);
  return targets;
}

/** Visible authoritative geometry only. CPU grids and visual-only site reconstructions
 * do not certify attachment. Hidden cache entries are excluded; imagery draw sources
 * retain the same exception as picking. Annotation callers may include visual-only
 * blockers explicitly; those hits never authorize placement. Never changes geometry
 * or raycaster state. Overlay transforms must already be restored to world space. */
export function castRenderedSurfaces(raycaster: THREE.Raycaster, bodies: readonly BodyMesh[], scaleFactor: number, options: { visualBlockers?: boolean } = {}): SurfaceRayHit | null {
    // Broad phase. Terrain tiles and surface overlays can be hundreds of
    // meshes, and this runs at hover rate while probing; a body whose
    // true-scale surface the ray cannot reach skips them all.
    const reachable = new Set<BodyMesh>();
    for (const bm of bodies) {
      if (!bm.visible || (!bm.terrainTileGroup && bm.getSurfaceOverlays().length === 0)) continue;
      if (renderedSurfaceReachable(raycaster.ray, bm, scaleFactor)) reachable.add(bm);
    }

    // Main scene: globe spheres, authoritative DSKs and terrain tiles. The raycaster
    // ignores ancestor visibility, so a hidden body is skipped here.
    const mainTargets: THREE.Object3D[] = [];
    const visualOwners = new Map<THREE.Object3D, BodyMesh>();
    for (const bm of bodies) {
      mainTargets.push(...authoritativeSurfaceTargets(bm, reachable.has(bm)));
      if (options.visualBlockers && bm.visible && reachable.has(bm)) for (const overlay of bm.getSurfaceOverlays()) {
        if (overlay.group.visible) { mainTargets.push(overlay.group); visualOwners.set(overlay.group, bm); }
      }
    }
    const visible = (hit: THREE.Intersection) => renderedSurfaceIsDrawn(hit.object);
    // Three raycasts cached hidden meshes too. A point pick must follow the
    // currently visible LOD rather than a nearer, inactive cached tile.
    const mainHits = raycaster.intersectObjects(mainTargets, true).filter(visible);

    // Pick the closest hit
    let bestWorldPoint: THREE.Vector3 | null = null;
    let bestBm: BodyMesh | null = null;
    let bestDist = Infinity;
    let tintHeightKm: number | undefined;
    let renderedSkirt = false;
    let source: SurfaceHitSource = 'ellipsoid';
    let bestNormal: THREE.Vector3 | null = null;
    let intersection: THREE.Intersection | null = null;
    let annotationBlocker = false;

    if (mainHits.length > 0) {
      const hit = mainHits[0];
      if (hit.distance < bestDist) {
        intersection = hit;
        bestDist = hit.distance;
        bestWorldPoint = hit.point.clone();
        tintHeightKm = surfaceTintHeightAtHit(hit);
        const surfaceTriangles = (hit.object as THREE.Mesh).geometry?.userData?.surfaceTriangles;
        renderedSkirt = typeof surfaceTriangles === 'number' && hit.faceIndex != null && hit.faceIndex >= surfaceTriangles;
        bestNormal = surfaceNormalWorld(hit);
        if (hit.object.userData.dskSurface) source = 'dsk';
        for (const bm of bodies) {
          let obj: THREE.Object3D | null = hit.object;
          const terrain = bm.terrainTileGroup;
          while (obj) {
            if (terrain && obj === terrain) source = 'terrain';
            if (visualOwners.get(obj) === bm) { bestBm = bm; annotationBlocker = true; source = 'surface-overlay'; break; }
            if (obj === bm) { bestBm = bm; break; }
            obj = obj.parent;
          }
          if (bestBm) break;
        }
      }
    }

    if (!bestWorldPoint || !bestBm) return null;
    return { worldPoint: bestWorldPoint, distance: bestDist, bm: bestBm, source, normal: bestNormal, renderedSkirt, tintHeightKm, intersection: intersection!, annotationBlocker };
}
