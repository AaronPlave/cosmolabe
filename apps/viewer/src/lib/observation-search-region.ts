import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveQuery } from '../embed-api';

export type SearchRegion = NonNullable<ObservationArchiveQuery['region']>;
/** A body-fixed surface position: east longitude in [0, 360) and planetocentric latitude, degrees. */
export interface SurfaceLonLat { lon: number; lat: number }

const longitude = (deg: number) => ((deg % 360) + 360) % 360;
/** Half the side of the region around one picked point, degrees of latitude. */
const POINT_PAD_DEG = 0.4;
/** Narrowest side of a two-corner region, degrees. */
const MIN_SPAN_DEG = 0.02;

/** The target's surface under a canvas pixel, or null when the pixel misses the target. */
export function surfaceLonLat(renderer: UniverseRenderer, target: string, x: number, y: number): SurfaceLonLat | null {
  const hit = renderer.pickScene(x, y, 'probe', { renderedOnly: true });
  if (hit?.kind !== 'surface' || hit.point.bodyName !== target) return null;
  const [xKm, yKm, zKm] = hit.point.bodyFixedPositionKm;
  return { lon: longitude(Math.atan2(yKm, xKm) * 180 / Math.PI), lat: Math.atan2(zKm, Math.hypot(xKm, yKm)) * 180 / Math.PI };
}

/** A whole-longitude band from `south` to `north`. */
const band = (south: number, north: number): SearchRegion => ({ west: 0, east: 360, south: Math.max(-90, south), north: Math.min(90, north) });

/**
 * A small region centred on one picked point. Its longitude half-width covers
 * the same ground distance as its latitude half-width, and near a pole it
 * becomes a polar cap rather than a narrow wedge.
 */
export function pointRegion(p: SurfaceLonLat, padDeg = POINT_PAD_DEG): SearchRegion {
  const south = p.lat - padDeg, north = p.lat + padDeg;
  const cos = Math.cos(p.lat * Math.PI / 180);
  const lonPad = cos > 1e-6 ? padDeg / cos : Infinity;
  if (south <= -90 || north >= 90 || lonPad >= 180) return band(south, north);
  return { west: longitude(p.lon - lonPad), east: longitude(p.lon + lonPad), south, north };
}

/**
 * The longitude/latitude rectangle with two picked corners. Longitude runs the
 * shorter way between them, so a rectangle drawn across the 0°/360° seam stays
 * narrow (west > east marks the crossing). A corner at a pole spans every
 * longitude. Degenerate sides are widened slightly so the bounds stay valid.
 */
export function cornerRegion(a: SurfaceLonLat, b: SurfaceLonLat): SearchRegion {
  let south = Math.min(a.lat, b.lat), north = Math.max(a.lat, b.lat);
  if (north - south < MIN_SPAN_DEG) { const mid = (north + south) / 2; south = mid - MIN_SPAN_DEG / 2; north = mid + MIN_SPAN_DEG / 2; }
  if (south <= -90 + 1e-6 || north >= 90 - 1e-6) return band(south, north);
  const eastward = longitude(b.lon - a.lon);
  let [west, span] = eastward <= 180 ? [a.lon, eastward] : [b.lon, 360 - eastward];
  if (span < MIN_SPAN_DEG) { west -= (MIN_SPAN_DEG - span) / 2; span = MIN_SPAN_DEG; }
  return { west: longitude(west), east: longitude(west + span) || (west + span > 0 ? 360 : 0), south, north };
}

/** Whether entered bounds describe a region the archive search accepts. */
export function validRegion(r: Partial<SearchRegion> | undefined): r is SearchRegion {
  return !!r && [r.west, r.east, r.south, r.north].every(v => typeof v === 'number' && Number.isFinite(v)) &&
    r.west! >= 0 && r.west! <= 360 && r.east! >= 0 && r.east! <= 360 && r.west !== r.east &&
    r.south! >= -90 && r.north! <= 90 && r.south! < r.north!;
}

/**
 * The region's outline as runs of [east longitude, latitude] positions, densified
 * along parallels and meridians the way the search interprets it. A region crossing
 * the seam runs eastward through 360°. A whole-longitude band has no meridian
 * edges, and an edge at a pole is a point, so neither is drawn.
 */
export function regionOutline(r: SearchRegion, stepDeg = 2): [number, number][][] {
  const full = r.west === 0 && r.east === 360;
  const span = full ? 360 : longitude(r.east - r.west) || 360;
  const lonSteps = Math.max(2, Math.ceil(span / stepDeg));
  const latSteps = Math.max(2, Math.ceil((r.north - r.south) / stepDeg));
  const parallel = (lat: number) => Array.from({ length: lonSteps + 1 }, (_, i) => [longitude(r.west + span * i / lonSteps), lat] as [number, number]);
  const meridian = (lon: number) => Array.from({ length: latSteps + 1 }, (_, i) => [longitude(lon), r.south + (r.north - r.south) * i / latSteps] as [number, number]);
  const runs: [number, number][][] = [];
  if (r.south > -90) runs.push(parallel(r.south));
  if (r.north < 90) runs.push(parallel(r.north));
  if (!full) runs.push(meridian(r.west), meridian(r.east));
  return runs;
}

/** The longitude/latitude extent of the target's surface visible across the view. */
export function surfaceSearchRegion(renderer: UniverseRenderer, target: string): SearchRegion | undefined {
  const { width, height } = renderer.renderer.domElement.getBoundingClientRect();
  const steps = [0.01, 0.25, 0.5, 0.75, 0.99];
  const surface = steps.flatMap(u => steps.map(v => surfaceLonLat(renderer, target, u * width, v * height)))
    .filter((p): p is SurfaceLonLat => !!p);
  if (!surface.length) return;
  const sorted = surface.map(p => p.lon).sort((a, b) => a - b);
  const span = sorted.reduce((largest, value, i) => {
    const next = sorted[i + 1] ?? sorted[0]! + 360;
    return next - value > largest.gap ? { gap: next - value, west: next, east: value } : largest;
  }, { gap: 0, west: 0, east: 360 });
  const pad = surface.length <= 2 ? 1 : 0.2;
  let south = Math.max(-90, Math.min(...surface.map(p => p.lat)) - pad);
  let north = Math.min(90, Math.max(...surface.map(p => p.lat)) + pad);
  if (south === -90 || north === 90 || span.gap < 180) {
    if (span.gap < 180) {
      if (south < -60) south = -90;
      if (north > 60) north = 90;
    }
    return { west: 0, east: 360, south, north };
  }
  return { west: longitude(span.west - pad), east: longitude(span.east + pad), south, north };
}
