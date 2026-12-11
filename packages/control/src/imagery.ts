import type { ScriptCancelSignal } from './contracts.js';

export type ImageryBounds = [number, number, number, number];
/** Convert an ordered source-grid envelope to body longitude, where west > east wraps. */
export function imageryBoundsInBody(bounds: ImageryBounds | null, centralMeridian?: 180): ImageryBounds | null {
  if (!bounds || !centralMeridian) return bounds;
  const [west, south, east, north] = bounds;
  // Match the advertised-coverage classification tolerance for metadata rounded at the seam.
  if (east - west >= 359.99) return [-180, south, 180, north];
  return [west + (west < 0 ? 180 : -180), south, east + (east <= 0 ? 180 : -180), north];
}

export type ImageryDateSelection = { policy: 'fixed' | 'latest' | 'follow-simulation'; date?: string };
export interface PlanetaryWmtsRegistration {
  body: string;
  frame: string;
  crs: string;
  matrixSet: string;
  /** Reference sphere of the advertised CRS, for converting WMTS scale to angles. */
  radiusMeters: number;
  /** Explicit scale-conversion radius when angular matrix scales use a different reference. */
  scaleReferenceRadiusMeters?: number;
  projection: 'geographic' | 'equirectangular';
  units: 'degrees' | 'metres';
  axisOrder: 'east-north' | 'north-east';
  longitudeConvention: 'east-positive-180';
  /** Physical east longitude represented by coordinate zero of a geographic raster. */
  centralMeridian?: 180;
  latitudeConvention: 'geodetic' | 'planetocentric';
  /** Equirectangular origin (longitude, latitude), with zero false easting/northing. */
  origin?: [number, number];
  standardParallel?: number;
  /** Regional data coverage in degrees in the declared source frame, if known. */
  bounds?: ImageryBounds;
}
export type ImageryAdvertisedBounds = { crs: string | null; kind: 'source' | 'wgs84'; lower: [number, number]; upper: [number, number] };
export type ImageryWmtsGrid = {
  matrixSet: string;
  crs: string;
  formats: string[];
  /** Coordinate parameters resolved independently of the exact source frame. */
  registration?: Omit<PlanetaryWmtsRegistration, 'frame' | 'bounds'>;
  /** A full-world angular grid inferred from consistent matrix extents and origin values. */
  fullWorldAngularGrid?: { axisOrder: PlanetaryWmtsRegistration['axisOrder']; scaleReferenceRadiusMeters: number };
  /** Advertised coverage in source longitude and latitude, when interpretable. */
  bounds?: ImageryBounds | null;
  unavailable: string | null;
};
export interface ImageryDiscoveryPage {
  products: ImageryProduct[];
  /** A dated inventory, independent of this query’s match count. */
  catalog?: ImageryCatalogSnapshot;
  more: boolean;
  nextOffset: number | null;
  /** Total matches, when supplied by the source. */
  total: number | null;
}
export type ImageryCatalogSnapshot = { date: string; indexedProducts: number; source?: string };

export interface ImageryDiscoveryOptions {
  query?: string;
  refresh?: boolean;
  offset?: number;
  limit?: number;
}
export type ImageryMatrixChoice = { matrixSet: string; format: string; crs: string; levels: number; finestGridMeters: number };
export type ImageryTimeChoice = { start: string; end: string; defaultDate: string | null };
export interface ImageryProduct {
  id: string;
  title: string;
  description: string | null;
  attribution: string | null;
  thumbnailUrl?: string;
  license: string | null;
  /** Provider coverage is in body coordinates, with west > east wrapping across the antimeridian. */
  bounds: ImageryBounds | null;
  advertisedBounds?: ImageryAdvertisedBounds[];
  wmtsGrids?: ImageryWmtsGrid[];
  time: ImageryTimeChoice | null;
  dimensions: { id: string; defaultValue: string }[];
  resolutionMeters: number | null;
  choices: ImageryMatrixChoice[];
  details?: ImageryProviderDetails;
  requiresInspection?: boolean;
  /** How the raster is drawn, as the provider declares it; see `ImageryProviderProduct.illumination`. */
  illumination?: ImageryProviderIllumination;
  unavailable: string | null;
}
export type ImageryDiscovery =
  | { kind: 'wmts'; url: string; registration?: PlanetaryWmtsRegistration }
  | { kind: 'provider'; provider: string; product?: string };
export type ImagerySelection =
  | { kind: 'wmts'; url: string; layer: string; matrixSet: string; format: string; time?: ImageryDateSelection; registration?: PlanetaryWmtsRegistration; confirmFrame?: string; bounds?: ImageryBounds }
  | { kind: 'xyz' | 'tms'; template: string; title?: string; body: string; projection: 'geographic' | 'web-mercator'; latitudeConvention: 'geodetic' | 'planetocentric';
      levels: number; minZoom?: number; tileSize: number; bounds?: ImageryBounds }
  | { kind: 'provider'; provider: string; product: string; choice?: Pick<ImageryMatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection };

/** How a provider's raster is drawn; see `ImageryProviderProduct.illumination`. */
export type ImageryProviderIllumination = 'baked' | 'reflectance' | 'night';

export interface ImageryProviderDetails {
  category?: 'optical' | 'radar' | 'thermal' | 'rendered-relief' | 'other';
  mission?: string;
  instrument?: string;
  latitudeConvention?: PlanetaryWmtsRegistration['latitudeConvention'];
  productType?: string;
  projection?: string;
  registration?: string;
  index?: string;
}

export interface ImageryProviderProduct {
  id: string;
  title: string;
  description?: string | null;
  attribution?: string | null;
  /** Public HTTPS preview image, independent of what the renderer draws. */
  thumbnailUrl?: string;
  license?: string | null;
  bounds?: ImageryBounds | null;
  resolutionMeters?: number | null;
  unavailable?: string | null;
  timeSemantics?: 'acquisition' | 'valid';
  /** Exact source frame independently verified by the trusted provider. */
  verifiedFrame?: string;
  /** Exact frame is unspecified by the source. Display assumes this frame. */
  assumedFrame?: string;
  details?: ImageryProviderDetails;
  requiresInspection?: boolean;
  /**
   * How the raster is drawn. `reflectance` is relit by the simulated Sun,
   * `baked` is shown as-is with its own shading. `night` is light the surface
   * emits, such as city lights: added over the surface on its night side only,
   * covering nothing beneath it, and only as an overlay. This is rendering
   * semantics: a dated layer's acquisition lighting is recorded separately,
   * and `night` asserts none. Classify only products verified to be emission.
   */
  illumination?: ImageryProviderIllumination;
  choices?: ImageryMatrixChoice[];
  time?: ImageryProduct['time'];
  dimensions?: ImageryProduct['dimensions'];
}

/** A provider established that this product cannot be rendered in the selected surface. */
export class ImageryCompatibilityError extends Error {}

export interface ImageryProviderContext {
  readonly frame?: string;
  /** Uses the same WMTS parser, validation and bounded cache as direct URL discovery. */
  discoverWmts(source: Extract<ImageryDiscovery, { kind: 'wmts' }>, options?: ImageryDiscoveryOptions): Promise<ImageryDiscoveryPage>;
}

/** Trusted host code. Providers resolve raster imagery aligned to the selected body's fixed frame. */
export interface ImageryProvider<Signal extends ScriptCancelSignal = ScriptCancelSignal> {
  id: string;
  label: string;
  supportsBody?(body: string): boolean;
  search(request: { body: string; query: string; limit: number; offset: number; refresh: boolean; signal: Signal }, context: ImageryProviderContext): Promise<readonly ImageryProviderProduct[] | {
    products: readonly ImageryProviderProduct[];
    more: boolean;
    total?: number;
    catalog?: ImageryCatalogSnapshot;
  }>;
  resolve(request: { body: string; product: string; choice?: Pick<ImageryMatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection; signal: Signal }, context: ImageryProviderContext): Promise<{
    source: Exclude<ImagerySelection, { kind: 'provider' }>;
    metadata: ImageryProviderProduct;
  }>;
}

export type ImageryFrameRegistration = 'assumed' | 'declared' | 'verified';

export interface RuntimeImageryProvenance {
  readonly provider: string | null;
  readonly product: string;
  readonly license: string | null;
  /** Frame used for display and the evidence available for its alignment. */
  readonly registration?: { readonly frame: string; readonly status: ImageryFrameRegistration };
}
