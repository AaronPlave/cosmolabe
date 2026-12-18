/**
 * Surface navigation (#190): the renderer-side half. Core resolves a target
 * and its placements body-fixed (`@cosmolabe/core`'s geographic navigation);
 * this turns them into `SurfacePose`s in a body's mesh frame for the camera
 * controller, and answers the questions core asks of the scene — the body's
 * physical shape and its terrain — without a parallel raycast or the
 * renderer's display radius.
 */
import * as THREE from 'three';
import { onShapeModel, refineWithTerrain, surfacePointTarget, type NavigationBodyShape, type SurfaceNavigationTarget, type SurfacePoint } from '@cosmolabe/core';
import type { BodyMesh } from './BodyMesh.js';
import { surfaceAttitude, type SurfacePose } from './controls/CameraController.js';
import { coordinateDecimals, formatLatitude, formatLongitude } from './SceneHit.js';

type Vec3 = [number, number, number];

/**
 * Body-fixed Z-up km → the globe's Y-up mesh frame, in scene units. The same
 * axis map picking uses the other way (`SurfacePoint.bodyFixedPositionKm`).
 */
export function bodyFixedToMeshLocal(v: readonly number[], scaleFactor: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(v[0], v[2], -v[1]).multiplyScalar(scaleFactor);
}

/** The globe's mesh frame (scene units) → body-fixed Z-up km. */
export function meshLocalToBodyFixed(v: THREE.Vector3, scaleFactor: number): Vec3 {
  return [v.x / scaleFactor, -v.z / scaleFactor, v.y / scaleFactor];
}

/** What core's `navigationReference` needs to know about `bm`'s shape. */
export function navigationShapeOf(bm: BodyMesh): NavigationBodyShape {
  return {
    name: bm.body.name,
    radii: bm.body.radii,
    geometryType: bm.body.geometryType,
    terrainDatum: bm.terrainDatum,
    irregular: bm.body.geometryType === 'Dsk' || bm.getDskMeshes().length > 0,
  };
}

/** The resident shape model's outermost point along body-fixed `p`, km; null when it is not loaded. */
export function dskRadialSurfaceKm(bm: BodyMesh, p: readonly number[]): Vec3 | null {
  const ray = bm.dskRadialRay([p[0], p[1], p[2]]);
  const hit = ray && bm.intersectDskRay(ray, { maxMeshErrorKm: 0.001 });
  return hit?.kind === 'hit' ? [hit.position.xKm, hit.position.yKm, hit.position.zKm] : null;
}

/**
 * The ground's distance from the body's centre along body-fixed `p`, from
 * decoded terrain or the resident shape model; null without coverage there. For lifting a placement's eye
 * clear of a hill before the camera ever gets there.
 */
export function terrainGroundRadius(bm: BodyMesh): (p: readonly number[]) => number | null {
  return (p) => {
    if (bm.body.geometryType === 'Dsk') {
      const ground = dskRadialSurfaceKm(bm, p);
      return ground && Math.hypot(...ground);
    }
    if (!bm.hasTerrain) return null;
    const point = { xKm: p[0], yKm: p[1], zKm: p[2] };
    const cube = bm.terrainNavigationSurface(point);
    if (cube?.radiusKm != null) return cube.radiusKm;
    const sample = bm.sampleTerrainBodyFixed(point);
    const position = bm.terrainBodyFixedToGeodetic(point);
    if (!sample || !position || position.heightKm === undefined) return null;
    // Height is along the datum normal, close enough to radial for a clearance.
    return Math.hypot(p[0], p[1], p[2]) - position.heightKm + sample.elevationKm;
  };
}

/** A body-fixed placement (km) as a pose the camera controller flies to. */
export function surfacePoseFromBodyFixed(
  placement: { eyeKm: readonly number[]; targetKm: readonly number[]; upKm: readonly number[] },
  scaleFactor: number,
): SurfacePose {
  return {
    position: bodyFixedToMeshLocal(placement.eyeKm, scaleFactor),
    target: bodyFixedToMeshLocal(placement.targetKm, scaleFactor),
    up: bodyFixedToMeshLocal(placement.upKm, 1).normalize(),
  };
}

/** How much closer "Zoom to here" brings the camera, and its nearest approach. */
export const SURFACE_ZOOM_FRACTION = 0.25;
export const SURFACE_ZOOM_MIN_RANGE_KM = 0.01;

/**
 * The camera on its own line of sight to `point`, at a range chosen from the
 * current one (both scene units), keeping the view direction and up. Null
 * when the point is not on `bm` or the camera is on it.
 */
function alongLineOfSight(
  bm: BodyMesh, camera: THREE.Camera, point: SurfacePoint, scaleFactor: number,
  rangeFrom: (current: number) => number,
): SurfacePose | null {
  if (point.bodyName !== bm.body.name) return null;
  const inv = surfaceAttitude(bm).clone().invert();
  const target = bodyFixedToMeshLocal(point.bodyFixedPositionKm, scaleFactor);
  const eye = camera.position.clone().sub(bm.position).applyQuaternion(inv);
  const back = eye.clone().sub(target);
  const range = back.length();
  if (!(range > 0) || !Number.isFinite(range)) return null;
  return {
    position: target.clone().addScaledVector(back, rangeFrom(range) / range),
    target,
    up: camera.up.clone().applyQuaternion(inv).normalize(),
  };
}

/**
 * "Zoom to here": the camera moved along its own line of sight to `point`,
 * a quarter of the way out from the point (never nearer than 10 m), the view
 * direction and up kept. Incremental by design, so each use comes closer.
 * That segment is the ray the point was seen along, so the new position is
 * clear of the surface by construction; no flight over the globe is needed.
 * Already nearer than that, the camera stays and only pivots on the point.
 * Null when the point is not on `bm`.
 */
export function zoomTowardSurfacePoint(
  bm: BodyMesh, camera: THREE.Camera, point: SurfacePoint, scaleFactor: number,
  fraction = SURFACE_ZOOM_FRACTION,
): SurfacePose | null {
  const minRange = SURFACE_ZOOM_MIN_RANGE_KM * scaleFactor;
  return alongLineOfSight(bm, camera, point, scaleFactor, (range) => Math.min(range, Math.max(minRange, range * fraction)));
}

/**
 * "Frame here" / "Fly to here": the camera on its line of sight to `point`
 * at a fixed `rangeKm` (core's `pointFrameRangeKm` by default), view
 * direction and up kept. Idempotent: framed once, the line of sight is the
 * same and so is the range, so framing again does not move the camera.
 * Further out than the camera is, the eye goes back along the same ray it
 * saw the point by, which leaves the ground behind it. Null as for
 * `zoomTowardSurfacePoint`.
 */
export function frameSurfacePoint(
  bm: BodyMesh, camera: THREE.Camera, point: SurfacePoint, scaleFactor: number, rangeKm: number,
): SurfacePose | null {
  if (!(Number.isFinite(rangeKm) && rangeKm > 0)) return null;
  return alongLineOfSight(bm, camera, point, scaleFactor, () => rangeKm * scaleFactor);
}

/**
 * `point` as a latitude, longitude pair to paste: "18.4447° N, 77.4508° E",
 * with the decimals its pick resolution justifies (`coordinateDecimals`).
 * Always planetocentric and east-positive, the coordinate input's defaults,
 * so it pastes back into "Go to coordinates" at the same place; a geodetic
 * pick is converted rather than copied under a convention the paste would
 * not know.
 */
export function surfacePointCoordinatePair(point: SurfacePoint): string {
  const d = coordinateDecimals(point);
  const lat = surfacePointTarget(point).latCentricDeg;
  const lon = ((point.lonDeg + 540) % 360) - 180;
  return `${formatLatitude(lat, d.lat)}, ${formatLongitude(lon === -180 ? 180 : lon, d.lon)}`;
}

/** The terrain a `SurfaceTerrainAnchor` follows: a body's CPU terrain. */
export interface AnchorTerrain {
  /** `BodyMesh.terrainRevision`; null without terrain. */
  readonly terrainRevision: number | null;
  sampleTerrain(latDeg: number, lonDeg: number): { elevationKm: number; source: { id: string }; tileId?: string } | null;
}

/**
 * Keeps a coordinate target on a terrain body's ground while its terrain
 * streams (#190): the cold-cache sample, then each finer tile that replaces
 * a coarse parent. `update` re-samples only when the terrain's revision has
 * moved, refines through core's `refineWithTerrain` (which ignores changes
 * under half a metre), and hands the body-fixed shift to `apply` — the
 * camera's `retargetSurface`, so the pivot and the camera move with it.
 */
export class SurfaceTerrainAnchor {
  private revision: number | null;

  constructor(public target: SurfaceNavigationTarget, terrain: AnchorTerrain) {
    this.revision = terrain.terrainRevision;
  }

  /**
   * The refined target when it moved; `null` when nothing changed; `'released'`
   * when `apply` reports the navigation it would move is gone.
   */
  update(terrain: AnchorTerrain, apply: (shiftKm: readonly [number, number, number]) => boolean): SurfaceNavigationTarget | null | 'released' {
    const revision = terrain.terrainRevision;
    if (revision === null || revision === this.revision) return null;
    this.revision = revision;
    const sample = terrain.sampleTerrain(this.target.latGraphicDeg, this.target.lonEastDeg);
    if (!sample) return null;
    const refined = refineWithTerrain(this.target, { elevationKm: sample.elevationKm, sourceId: sample.source.id, tileId: sample.tileId });
    if (!refined) return null;
    if (!apply(refined.shiftKm)) return 'released';
    this.target = refined.target;
    return refined.target;
  }
}

/**
 * Keeps a coordinate target on a shape model (DSK) while the shape arrives,
 * with `SurfaceTerrainAnchor`'s contract. A cold load resolves the target on
 * the reference sphere, and a resident native DSK may be coarser than what is
 * drawn. The target moves once onto the canonical published product when the
 * body has one (queried whether or not its tiles are resident), or else onto
 * the native DSK as soon as that is resident.
 */
export class SurfaceShapeAnchor {
  private answer: { positionKm: Vec3; sourceId: string } | null = null;
  private canonical: boolean;

  constructor(public target: SurfaceNavigationTarget, bm: BodyMesh) {
    this.canonical = bm.hasCanonicalDskQuery;
    if (!this.canonical) return;
    const direction = target.referencePositionKm ?? target.positionKm;
    void bm.requestDskRadialSurface([direction[0], direction[1], direction[2]], 'canonical', new AbortController().signal).then((result) => {
      const hit = result?.kind === 'hits' ? result.hits[0] : undefined;
      if (hit) this.answer = { positionKm: [hit.position.xKm, hit.position.yKm, hit.position.zKm], sourceId: hit.metadata.source.id };
      else this.canonical = false;
    }, () => { this.canonical = false; });
  }

  update(bm: BodyMesh, apply: (shiftKm: readonly [number, number, number]) => boolean): SurfaceNavigationTarget | null | 'released' {
    let answer = this.answer;
    if (!answer && !this.canonical && this.target.height.from !== 'shape-model') {
      const positionKm = dskRadialSurfaceKm(bm, this.target.referencePositionKm ?? this.target.positionKm);
      if (positionKm) answer = { positionKm, sourceId: bm.dskPhysicalMetadata?.source.id ?? 'shape model' };
    }
    if (!answer) return null;
    this.answer = null;
    const from = this.target.positionKm;
    const refined = onShapeModel(this.target, answer.positionKm, answer.sourceId);
    if (!apply([answer.positionKm[0] - from[0], answer.positionKm[1] - from[1], answer.positionKm[2] - from[2]])) return 'released';
    this.target = refined;
    return refined;
  }
}
