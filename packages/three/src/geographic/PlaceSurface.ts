import { geodeticToBodyFixed, isSupportedGeodeticDatum, type Place } from '@cosmolabe/core';
import { Quaternion, Vector3 } from 'three';
import type { BodyMesh } from '../BodyMesh.js';

export interface PlaceAnchor {
  offsetKm: Vector3;
  /** 'last-surface': where the surface was last drawn under the name. The latest
   * query found none there, so the position is unconfirmed. */
  source: 'source-height' | 'terrain-sample' | 'rendered-surface' | 'last-surface' | 'reference-shape';
}

/** Globe mesh axes (x, z, -y) to body-fixed axes (x, y, z). */
const GLOBE_TO_BODY_FIXED = new Quaternion(Math.SQRT1_2, 0, 0, Math.SQRT1_2);

/** Rotation taking a place's offset to the scene. Offsets always use globe
 * mesh axes. Shape models keep native body-fixed axes, so their mesh
 * quaternion cannot be applied to an offset directly. */
export function placeToWorldQuaternion(body: BodyMesh, out = new Quaternion()): Quaternion {
  const kind = body.body.geometryType;
  if (kind === undefined || kind === 'Globe') return out.copy(body.mesh.quaternion);
  return body.bodyToWorldQuaternion(out).multiply(GLOBE_TO_BODY_FIXED);
}

/** Whether a body draws a surface that heightless names are seated on. */
export function hasDrawnSurface(body: BodyMesh): boolean {
  return body.hasTerrain || body.body.geometryType === 'Globe' || body.body.geometryType === 'Dsk';
}

/** First guess for a heightless name on a plain globe, moved along its own
 * radius from the source's reference shape to the globe's, so that a name is
 * not rejected as inside or behind the globe before its surface query runs. */
export function seatOnGlobe(offsetKm: Vector3, body: BodyMesh): Vector3 {
  const radii = body.body.geometryType === 'Globe' && !body.hasTerrain ? body.body.radii : undefined;
  if (!radii) return offsetKm;
  const k = Math.hypot(offsetKm.x / radii[0], offsetKm.z / radii[1], offsetKm.y / radii[2]);
  return Number.isFinite(k) && k > 0 ? offsetKm.clone().divideScalar(k) : offsetKm;
}

/** Physical km in globe mesh axes; never visual terrain exaggeration. */
export function placeAnchor(place: Place, body: BodyMesh, sampling: 'analysis' | 'resident' | 'reference' = 'analysis'): PlaceAnchor | null {
  if (place.feature.geometry.type !== 'Point' || body.body.name !== place.layer.body) return null;
  const frame = body.body.rotation?.bodyFixedFrame;
  if (frame && frame !== place.layer.frame) return null;
  const position = place.feature.geometry.coordinates;
  let p = geodeticToBodyFixed(position, place.layer.datum);
  let source: 'source-height' | 'terrain-sample' | 'reference-shape' = position.heightKm === undefined ? 'reference-shape' : 'source-height';
  if (position.heightKm === undefined && sampling !== 'reference') {
    const geo = body.terrainBodyFixedToGeodetic(p);
    const sample = sampling === 'resident'
      ? (geo ? body.sampleResidentTerrain(geo.latDeg, geo.lonDeg) : null)
      : body.sampleTerrainBodyFixed(p);
    if (sample && geo && isSupportedGeodeticDatum(sample.datum)) {
      p = geodeticToBodyFixed({ ...geo, heightKm: sample.elevationKm }, sample.datum);
      source = 'terrain-sample';
    }
  }
  return { offsetKm: new Vector3(p.xKm, p.zKm, -p.yKm), source };
}
