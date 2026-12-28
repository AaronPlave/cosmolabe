import type { TerrainConfig, TerrainImageryConfig } from './TerrainManager.js';
import { DEFAULT_IMAGERY_ILLUMINATION, type ImageryIllumination } from './SurfaceIllumination.js';
import type { RuntimeImageryProvenance } from './RuntimeImagery.js';
import type { ImageryLayerTime } from './ImageryTime.js';

/**
 * Streamed surface imagery as a Globe capability (#123).
 *
 * A Globe draws in up to three tiers: its static `baseMap` (always loaded,
 * shown from far away and whenever streaming fails), a streamed imagery stack
 * that replaces it as the camera approaches, and optional physical terrain the
 * same stack is draped over. Imagery is independent of terrain: it may be
 * declared as a sibling `Globe.imagery`, and a Globe with imagery but no
 * terrain renders it on the body's ellipsoid.
 *
 * Everything here is plain config arithmetic, kept free of the tiles renderer
 * so the catalog rules and layer bookkeeping are testable on their own.
 */

/** Latitude semantics of the image source's geographic bounds. */
export type ImageryLatitudeConvention = 'planetocentric' | 'geodetic';

/** Where a layer sits in the stack. The base is the bottom layer and is always on. */
export type ImageryLayerRole = 'base' | 'overlay';

/**
 * Load health of one layer, as the viewer reports it.
 *
 * - `idle` — nothing requested yet (or the layer is switched off).
 * - `ok` — tiles are arriving and none have failed.
 * - `partial` — some tiles failed; lower layers show through the gaps.
 * - `failed` — every request so far failed, or the source could not be set up.
 */
export type ImageryLayerStatus = 'idle' | 'ok' | 'partial' | 'failed';

export type ImageryInterpolation = 'smooth' | 'nearest';

export interface DisplayedSourceMatrices {
  finest: string;
  requested: readonly string[];
  displayed: readonly string[];
  readBudgetTiles: number;
  fallbackTiles: number;
}

/** One layer of a body's imagery stack, as the viewer controls see it. */
export interface ImageryLayerInfo {
  id: string;
  runtime?: RuntimeImageryProvenance;
  name: string;
  /** Who serves the data, for provenance. Defaults to the service host. */
  attribution: string;
  role: ImageryLayerRole;
  /** False for the base, which keeps the globe textured with every overlay off. */
  optional: boolean;
  visible: boolean;
  opacity: number;
  /** Present on cube terrain, which supports per-layer sampling. */
  interpolation?: ImageryInterpolation;
  /** Coverage `[west, south, east, north]` in degrees; null for global layers. */
  bounds: [number, number, number, number] | null;
  /** Latitude convention of this source, independent of its supporting terrain. */
  latitudeConvention: ImageryLatitudeConvention;
  /** First source zoom with data (regional products have none below it). */
  minZoom: number;
  /** Deepest source zoom. */
  maxLevel: number;
  /** Equatorial ground size of one pixel at `maxLevel`, estimated from the tile pyramid; often finer than the data (`resolutionMeters`). Null when the grid is discovered at load time. */
  metersPerPixel: number | null;
  status: ImageryLayerStatus;
  requests: number;
  failedTiles: number;
  /** Native ground resolution in m/px, as the provider advertises it; null when the catalog does not say. */
  resolutionMeters: number | null;
  /** The full product name, for details. Null when the catalog gives none. */
  description: string | null;
  /** Whether the image may be relit by the simulated Sun (#204). `unknown` when the catalog declares nothing. */
  illumination?: ImageryIllumination;
  /** Provider origin and explicit service identifiers; never a raw resource location. */
  source: ImageryLayerSource;
  /** What the layer adds to the current view; null while it is not drawn, and for an imagery-only base. */
  view: ImageryLayerView | null;
  /** Why the layer could not be set up (shown with a `failed` status); absent or null otherwise. */
  setupError?: string | null;
  /** Source-time state of a time-indexed layer (#214); absent or null for time-independent imagery. */
  temporal?: ImageryLayerTime | null;
  /**
   * Why the layer is off although it was shown (#428): `texture-units` when the terrain's shader had no texture unit
   * left for it on this device. Absent or null otherwise; cleared when the layer is shown again.
   */
  limitedBy?: 'texture-units' | null;
}

/**
 * The catalog's own identity for a layer's data, apart from its display name:
 * explicit service identifiers may name the product. Raw resource locations
 * are omitted: only an HTTP(S) provider origin is exposed.
 */
export interface ImageryLayerSource {
  /** The source type as configured: `xyz`, `wms`, `wmts`, `tms`, `wmts-capabilities` or `cube`. */
  readonly type: string;
  /** HTTP(S) provider origin only; null for local, relative or non-HTTP resources. */
  readonly endpoint: string | null;
  /** The service's layer identifier (WMS, WMTS); null when the config has none. */
  readonly layer: string | null;
  readonly tileMatrixSet: string | null;
  readonly crs?: string;
  readonly frame?: string;
  readonly frameRegistration?: NonNullable<RuntimeImageryProvenance['registration']>['status'];
}

/** One overlay against the tiles in view, rather than the session's request counters. */
export interface ImageryLayerView {
  /** Observed binding with data in view for runtime layers. */
  drawn?: boolean;
  /** Some tile in view lies inside the layer's coverage. Always true for a global layer. */
  inCoverage: boolean;
  /** Deepest source zoom those tiles ask for. Below `minZoom` the layer draws nothing there. */
  zoomLevel: number | null;
  /** Tiles in view drawn without this layer, because its source tiles failed. */
  missingTiles: number;
  /** Tiles using coarser imagery because of a source failure or read limit. */
  degradedTiles: number;
  /** Virtual source matrices behind the currently resident cover. */
  sourceMatrices?: DisplayedSourceMatrices;
  /** View targets still waiting for finer detail. */
  refiningTiles?: number;
  /** Displayed detail has reached the offered source cap. */
  atSourceLimit?: boolean;
  /** Admission of finer imagery for this layer was blocked by the page budget. */
  cacheFull: boolean;
  /** An imagery GPU upload has failed and new imagery uploads are paused. */
  gpuUnavailable?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `imagery` as written in a catalog: one layer or a bottom→top list. */
export function imageryList(imagery: unknown): TerrainImageryConfig[] {
  const list = Array.isArray(imagery) ? imagery : imagery == null ? [] : [imagery];
  return list.filter((l): l is TerrainImageryConfig => isObj(l) && typeof l.url === 'string' && l.url !== '');
}

/** Whether a terrain config names a source the renderer can stream. */
function streamable(t: TerrainConfig): boolean {
  if (!t.type) return false;
  if (t.type === 'imagery') return imageryList(t.imagery).length > 0;
  return !!(t.url || t.cesiumIonAssetId != null);
}

/**
 * The single streamed-surface config a Globe's geometry asks for, or null when
 * it has none (static `baseMap` only).
 *
 * - `terrain` alone: unchanged, so existing catalogs keep their behaviour.
 * - `imagery` alone: imagery-only rendering on the body ellipsoid.
 * - both: the terrain source with the sibling imagery stack draped on it. A
 *   `terrain: { "type": "imagery", ... }` with no layers of its own takes the
 *   sibling stack too, which is how imagery-only rendering gets its tuning
 *   fields (`showAtPixels`, `overlayResolution`, ...).
 *
 * When both `imagery` and `terrain.imagery` are present the sibling wins and
 * `onWarning` is told: two stacks for one surface is a catalog mistake, not
 * something to merge.
 */
export function resolveGlobeSurfaceConfig(
  geometry: { terrain?: unknown; imagery?: unknown } | null | undefined,
  onWarning?: (message: string) => void,
): TerrainConfig | null {
  if (!geometry) return null;
  const terrain = isObj(geometry.terrain) ? geometry.terrain as unknown as TerrainConfig : null;
  const sibling = imageryList(geometry.imagery);

  if (sibling.length === 0) return terrain && streamable(terrain) ? terrain : null;
  if (!terrain) return { type: 'imagery', imagery: sibling };
  if (imageryList(terrain.imagery).length > 0) {
    onWarning?.('Globe declares both `imagery` and `terrain.imagery`; using `imagery`.');
  }
  const merged: TerrainConfig = { ...terrain, imagery: sibling };
  return streamable(merged) ? merged : null;
}

/** Use deliberate catalog labels or a provider host, never resource-path segments. */
export function defaultLayerName(cfg: TerrainImageryConfig): string {
  return cfg.layer || hostOf(cfg.url) || 'Imagery';
}

function hostOf(url: string): string | null {
  const m = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)/i.exec(url);
  // `user:key@host` is a credential, not a host.
  return m ? m[1].slice(m[1].lastIndexOf('@') + 1) : null;
}

/** Only an HTTP(S) provider origin is public; paths can contain private tokens too. */
export function publicEndpoint(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Equatorial metres per pixel at a layer's deepest level, from its tile
 * pyramid. XYZ/TMS grids in EPSG:4326 have 2×1 tiles at level 0, Web Mercator
 * 1×1; `levels` counts levels, so the deepest is `levels - 1`. Grids that are
 * discovered from a capabilities document or a WMS server return null.
 */
export function nativeMetersPerPixel(cfg: TerrainImageryConfig, equatorialRadiusKm: number): number | null {
  const type = cfg.type ?? 'xyz';
  if (type !== 'xyz' && type !== 'tms') return null;
  const levels = cfg.levels ?? 8;
  const dim = cfg.dimension ?? 256;
  const mercator = (cfg.projection ?? 'EPSG:4326') === 'EPSG:3857';
  const tilesAcross = (mercator ? 1 : 2) * 2 ** (levels - 1);
  return (2 * Math.PI * equatorialRadiusKm * 1000) / (tilesAcross * dim);
}

/** Initial UI-facing state for each configured layer, bottom → top. */
export function describeImageryLayers(configs: TerrainImageryConfig[], equatorialRadiusKm: number): ImageryLayerInfo[] {
  const used = new Set<string>();
  return configs.map((cfg, i) => {
    let id = cfg.id ?? `layer-${i}`;
    while (used.has(id)) id = `${id}-${i}`;
    used.add(id);
    const base = i === 0;
    return {
      id,
      name: cfg.name ?? defaultLayerName(cfg),
      attribution: cfg.attribution ?? hostOf(cfg.url) ?? '',
      role: base ? 'base' : 'overlay',
      optional: !base,
      visible: base || cfg.visible !== false,
      opacity: clampOpacity(cfg.opacity ?? 1),
      bounds: cfg.bounds ?? null,
      latitudeConvention: cfg.type === 'cube' ? 'planetocentric' : cfg.latitudeConvention ?? 'geodetic',
      minZoom: cfg.minZoom ?? 0,
      maxLevel: (cfg.levels ?? 8) - 1,
      metersPerPixel: nativeMetersPerPixel(cfg, equatorialRadiusKm),
      status: 'idle',
      requests: 0,
      failedTiles: 0,
      resolutionMeters: cfg.resolutionMeters ?? null,
      description: cfg.description ?? null,
      illumination: cfg.illumination ?? DEFAULT_IMAGERY_ILLUMINATION,
      source: { type: cfg.type ?? 'xyz', endpoint: publicEndpoint(cfg.url), layer: cfg.layer ?? null, tileMatrixSet: cfg.tileMatrixSet ?? null,
        ...(cfg.planetaryWmts ? { crs: cfg.planetaryWmts.crs, frame: cfg.planetaryWmts.frame } : {}) },
      view: null,
    };
  });
}

export function clampOpacity(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

/** The health a layer's request and failure counts amount to. */
export function layerStatus(requests: number, failedTiles: number, setupFailed = false): ImageryLayerStatus {
  if (setupFailed) return 'failed';
  if (requests === 0 && failedTiles === 0) return 'idle';
  if (failedTiles >= Math.max(1, requests)) return 'failed';
  return failedTiles > 0 ? 'partial' : 'ok';
}

/**
 * Whether a `[west, south, east, north]` range in radians (a tile's footprint)
 * overlaps a layer's coverage in degrees. Global layers cover everywhere.
 */
export function overlapsBounds([w, s, e, n]: readonly number[], bounds: ImageryLayerInfo['bounds']): boolean {
  if (!bounds) return true;
  const deg = 180 / Math.PI;
  const [west, south, east, north] = bounds;
  if (n * deg < south || s * deg > north) return false;
  const lonHit = (lo: number, hi: number) => e * deg >= lo && w * deg <= hi;
  // A box crossing the antimeridian is written with west > east.
  return west <= east ? lonHit(west, east) : lonHit(west, 180) || lonHit(-180, east);
}

/**
 * The new bottom→top order after moving one overlay to `toIndex`. The base
 * stays at index 0 whatever is asked, so an all-overlays-off stack is still
 * textured. Returns null when the move is not allowed or changes nothing.
 */
export function reorderedLayers<T extends { role: ImageryLayerRole }>(layers: readonly T[], fromIndex: number, toIndex: number): T[] | null {
  if (fromIndex < 0 || fromIndex >= layers.length || layers[fromIndex].role === 'base') return null;
  const firstOverlay = layers[0]?.role === 'base' ? 1 : 0;
  const to = Math.max(firstOverlay, Math.min(layers.length - 1, toIndex));
  if (to === fromIndex) return null;
  const next = layers.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(to, 0, moved);
  return next;
}


/** Classify advertised bounds for previews and navigation. Angles are in degrees. */
export function classifyImageryCoverage(bounds: readonly [number, number, number, number] | null | undefined) {
  if (!bounds) return null;
  const [west, south, east, north] = bounds;
  const epsilon = 1e-7; // Ignore floating-point noise without dropping an actual gap.
  const eastUnwrapped = east < west ? east + 360 : east;
  const longitudeSpan = eastUnwrapped - west;
  const fullLongitude = longitudeSpan >= 360 - epsilon;
  const southPole = south <= -90 + epsilon;
  const northPole = north >= 90 - epsilon;
  // Capabilities rounded through projected grids can miss seams or poles by
  // fractions of a degree. Keep that tolerance out of the outline geometry.
  const metadataTolerance = 0.01;
  const areaFraction = longitudeSpan / 360
    * (Math.sin(north * Math.PI / 180) - Math.sin(south * Math.PI / 180)) / 2;
  return {
    eastUnwrapped, fullLongitude, southPole, northPole,
    global: longitudeSpan >= 360 - metadataTolerance && south <= -90 + metadataTolerance && north >= 90 - metadataTolerance,
    nearGlobal: areaFraction >= 0.9,
    // Overhead framing and centre markers are useful for a localized product.
    localized: longitudeSpan < 180 - epsilon && north - south < 150 - epsilon,
  };
}
