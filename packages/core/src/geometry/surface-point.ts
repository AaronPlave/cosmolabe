import type { TerrainDatum, VerticalDatum, HeightConvention } from '../geographic/coordinates.js';

/** What answered a surface hit. */
export type SurfaceHitSource =
  /** Streamed terrain tiles in the main scene. */
  | 'terrain'
  /** Camera-relative surface tile overlays (drawn over the globe). */
  | 'surface-overlay'
  /** The body's reference globe (sphere or IAU ellipsoid) mesh. */
  | 'ellipsoid'
  /** A shape model. Reserved; not produced yet. */
  | 'mesh'
  /** An irregular-body DSK plate mesh. */
  | 'dsk';

/** The reference surface heights are measured from. */
export interface SurfaceDatum {
  referenceShape: TerrainDatum['referenceShape'];
  verticalDatum: VerticalDatum;
  heightConvention: HeightConvention;
  /**
   * `terrain`: the datum the body's terrain product declares. `body-shape`:
   * no terrain datum, so the body's own reference sphere/ellipsoid.
   */
  origin: 'terrain' | 'body-shape';
}

/**
 * What one screen pixel can span at a hit: the worst direction along the
 * surface, and that span in each coordinate. An upper bound, not a
 * measurement of the pick's accuracy.
 */
export interface PointerResolution {
  /** Km along the surface, corrected for the angle the view ray meets it at. */
  surfaceKm: number;
  /** Degrees of latitude that span covers. */
  latDeg: number;
  /** Degrees of longitude it covers; grows toward the poles as meridians converge. */
  lonDeg: number;
}

/**
 * A point on a body's surface as a reusable spatial reference.
 *
 * The surface that was hit and the physical terrain product are separate
 * records. `bodyFixedPositionKm` and `hit` always describe the rendered
 * surface the ray struck (they keep a marker on what the user clicked). A
 * terrain sample at the same latitude/longitude is kept apart in
 * `terrainSample`, with its own datum and provenance, because it may describe
 * a different surface: a photogrammetry overlay hit sits over the global
 * terrain product, not on it. `altitude` promotes the sample only when it
 * describes the hit surface.
 */
export interface SurfacePoint {
  /** Semantic placement has display precision, not a pointer footprint/accuracy estimate. */
  placement?: 'semantic';
  bodyName: string;
  /** Explicit physical frame. Omitted only by legacy snapshots. */
  frame?: string;
  /** Rendered hit, body-fixed right-handed Z-up (ECEF-style) km. */
  bodyFixedPositionKm: readonly [number, number, number];
  source: SurfaceHitSource;
  /** Degrees north. */
  latDeg: number;
  /** Degrees east, (-180, 180]. */
  lonDeg: number;
  /** Geodetic from a terrain datum; planetocentric from the radial fallback. */
  latitudeKind: 'geodetic' | 'planetocentric';
  /**
   * How finely the pointer could place this point, from a one-pixel step on
   * screen at the hit (`pointerResolution`). Coordinates are shown to this
   * resolution (`coordinateDecimals`) and never finer.
   */
  resolution: PointerResolution;
  /** Height above a defined datum; both null for a DSK with no altitude datum. */
  hit: { heightKm: number | null; datum: SurfaceDatum | null };
  /**
   * The body's terrain product sampled at this latitude/longitude, when it has
   * decoded coverage there. `describesHit` is true only when that product is
   * the surface that was hit (`source === 'terrain'`); otherwise it is a
   * different surface at the same place, never this point's elevation.
   */
  terrainSample?: {
    elevationKm: number;
    datum: SurfaceDatum;
    sourceId: string;
    tileId?: string;
    describesHit: boolean;
  };
  /**
   * Unit normal of the rendered surface at the hit, body-fixed (same frame as
   * `bodyFixedPositionKm`). Absent when the hit had no face to take it from.
   */
  surfaceNormal?: readonly [number, number, number];
  /**
   * The height to present for this point: the terrain sample when it
   * describes the hit surface, otherwise the hit's own height. Null when no
   * scientifically defined altitude datum exists (DSK plate surfaces).
   */
  altitude: {
    km: number | null;
    from: 'terrain-sample' | 'rendered-hit' | 'unavailable';
    datum: SurfaceDatum | null;
  };
}

/** Durable semantic snapshot. Pointer footprint, face normal and derived display altitude are not persisted.
 * The captured rendered position is the anchor; authoritative analysis uses the physical-surface contract (#148).
 */
export type SurfacePointAnchor = Omit<SurfacePoint, 'resolution' | 'surfaceNormal' | 'altitude'>;
export interface SurfacePointEndpoint {
  kind: 'surface-point';
  version: 1;
  point: SurfacePointAnchor;
  label?: string;
}
/** Copy the semantic snapshot so probe re-seating or clearing cannot change an endpoint. */
export function surfacePointEndpoint(point: SurfacePointAnchor, label?: string): SurfacePointEndpoint {
  const datum = (d: SurfaceDatum): SurfaceDatum => ({ ...d, referenceShape: d.referenceShape.kind === 'sphere'
    ? { ...d.referenceShape } : { ...d.referenceShape, radiiKm: [...d.referenceShape.radiiKm] } });
  return { kind: 'surface-point', version: 1, ...(label === undefined ? {} : { label }), point: {
    ...(point.placement === 'semantic' ? { placement: 'semantic' as const } : {}),
    bodyName: point.bodyName, ...(point.frame ? { frame: point.frame } : {}), bodyFixedPositionKm: [...point.bodyFixedPositionKm], source: point.source,
    latDeg: point.latDeg, lonDeg: point.lonDeg, latitudeKind: point.latitudeKind,
    hit: { heightKm: point.hit.heightKm, datum: point.hit.datum && datum(point.hit.datum) },
    ...(point.terrainSample ? { terrainSample: { ...point.terrainSample, datum: datum(point.terrainSample.datum) } } : {}),
  } };
}

/**
 * Parses an untrusted value (a shared link, a control-API argument) as a
 * surface-point endpoint: every field the contract defines is checked and
 * copied, unknown fields are dropped. The one validator for the contract;
 * callers add their own requirements on top (e.g. a site's body-fixed frame).
 */
export function parseSurfacePointEndpoint(value: unknown): { ok: true; endpoint: SurfacePointEndpoint } | { ok: false; error: string } {
  try {
    const e = record(value, 'malformed surface point.');
    need(e.kind === 'surface-point', 'not a surface point.');
    need(e.version === 1, 'unsupported surface-point version.');
    need(e.label === undefined || text(e.label), 'invalid surface-point label.');
    const point = parseAnchor(e.point);
    return { ok: true, endpoint: { kind: 'surface-point', version: 1, point, ...(e.label === undefined ? {} : { label: e.label as string }) } };
  } catch (err) {
    if (err instanceof EndpointError) return { ok: false, error: err.message };
    throw err;
  }
}

class EndpointError extends Error {}
function need(ok: unknown, message: string): asserts ok { if (!ok) throw new EndpointError(message); }
function record(value: unknown, message = 'malformed surface point.'): Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value), message);
  return value as Record<string, unknown>;
}
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 128;
function finite(value: unknown, limit = 1e12, message = 'invalid surface value.'): number {
  need(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit, message);
  return value;
}
function vector3(value: unknown, message = 'invalid surface coordinates.'): [number, number, number] {
  need(Array.isArray(value) && value.length === 3, message);
  return value.map(v => finite(v, 1e12, message)) as [number, number, number];
}
function parseDatum(value: unknown): SurfaceDatum {
  const d = record(value, 'invalid surface datum.'), shape = record(d.referenceShape, 'invalid reference shape.');
  need(shape.kind === 'sphere' || shape.kind === 'ellipsoid', 'invalid reference shape.');
  const referenceShape: SurfaceDatum['referenceShape'] = shape.kind === 'sphere'
    ? { kind: 'sphere', radiusKm: finite(shape.radiusKm, 1e12, 'invalid reference radii.') }
    : { kind: 'ellipsoid', radiiKm: vector3(shape.radiiKm, 'invalid reference radii.') };
  need(referenceShape.kind === 'sphere' ? referenceShape.radiusKm > 0 : referenceShape.radiiKm.every(r => r > 0), 'invalid reference radii.');
  need(d.verticalDatum === 'ellipsoid' || d.verticalDatum === 'reference-sphere' || d.verticalDatum === 'areoid' || d.verticalDatum === 'unknown', 'invalid vertical datum.');
  need(d.heightConvention === 'radial' || d.heightConvention === 'geodetic-normal', 'invalid height convention.');
  need(d.origin === 'terrain' || d.origin === 'body-shape', 'invalid datum origin.');
  return { referenceShape, verticalDatum: d.verticalDatum, heightConvention: d.heightConvention, origin: d.origin };
}
function parseAnchor(value: unknown): SurfacePointAnchor {
  const p = record(value, 'missing surface point.'), hit = record(p.hit, 'missing surface hit (height and datum).');
  need(text(p.bodyName), 'invalid surface reference.');
  need(p.source === 'terrain' || p.source === 'surface-overlay' || p.source === 'ellipsoid' || p.source === 'mesh' || p.source === 'dsk', 'invalid surface source.');
  need(p.latitudeKind === 'geodetic' || p.latitudeKind === 'planetocentric', 'invalid latitude kind.');
  need(p.placement === undefined || p.placement === 'semantic', 'invalid placement.');
  need(hit.heightKm === null || hit.heightKm !== undefined, 'missing hit height.');
  need(hit.datum === null || hit.datum !== undefined, 'missing hit datum.');
  const point: SurfacePointAnchor = {
    ...(p.placement === 'semantic' ? { placement: 'semantic' as const } : {}),
    bodyName: p.bodyName, bodyFixedPositionKm: vector3(p.bodyFixedPositionKm), source: p.source,
    latDeg: finite(p.latDeg, 90, 'invalid latitude.'), lonDeg: finite(p.lonDeg, 180, 'invalid longitude.'), latitudeKind: p.latitudeKind,
    hit: { heightKm: hit.heightKm === null ? null : finite(hit.heightKm), datum: hit.datum === null ? null : parseDatum(hit.datum) },
  };
  if (p.frame !== undefined) { need(text(p.frame), 'invalid surface frame.'); point.frame = p.frame; }
  need((hit.heightKm === null) === (hit.datum === null), 'inconsistent hit datum.');
  if (p.terrainSample !== undefined) {
    const t = record(p.terrainSample, 'invalid terrain sample.');
    need(text(t.sourceId) && (t.tileId === undefined || text(t.tileId)), 'invalid terrain provenance.');
    need(typeof t.describesHit === 'boolean' && t.describesHit === (p.source === 'terrain'), 'inconsistent terrain semantics.');
    point.terrainSample = { elevationKm: finite(t.elevationKm), datum: parseDatum(t.datum), sourceId: t.sourceId,
      ...(t.tileId === undefined ? {} : { tileId: t.tileId as string }), describesHit: t.describesHit };
  }
  return point;
}
