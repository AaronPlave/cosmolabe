import type { ScriptCancelSignal } from './contracts.js';

export type ImageryBounds = [number, number, number, number];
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
  /** Advertised coverage in source longitude and latitude, when interpretable. */
  bounds?: ImageryBounds | null;
  unavailable: string | null;
};
export interface ImageryDiscoveryPage {
  products: ImageryProduct[];
  more: boolean;
  nextOffset: number | null;
  /** Total matches, when supplied by the source. */
  total: number | null;
}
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
  license: string | null;
  bounds: ImageryBounds | null;
  advertisedBounds?: ImageryAdvertisedBounds[];
  wmtsGrids?: ImageryWmtsGrid[];
  time: ImageryTimeChoice | null;
  dimensions: { id: string; defaultValue: string }[];
  resolutionMeters: number | null;
  choices: ImageryMatrixChoice[];
  unavailable: string | null;
}
export type ImageryDiscovery =
  | { kind: 'wmts'; url: string; registration?: PlanetaryWmtsRegistration }
  | { kind: 'provider'; provider: string };
export type ImagerySelection =
  | { kind: 'wmts'; url: string; layer: string; matrixSet: string; format: string; time?: ImageryDateSelection; registration?: PlanetaryWmtsRegistration; confirmFrame?: string; bounds?: ImageryBounds }
  | { kind: 'xyz' | 'tms'; template: string; title?: string; body: string; projection: 'geographic' | 'web-mercator'; latitudeConvention: 'geodetic' | 'planetocentric';
      levels: number; minZoom?: number; tileSize: number; bounds?: ImageryBounds }
  | { kind: 'provider'; provider: string; product: string; choice?: Pick<ImageryMatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection };

export interface ImageryProviderProduct {
  id: string;
  title: string;
  description?: string | null;
  attribution?: string | null;
  license?: string | null;
  bounds?: ImageryBounds | null;
  resolutionMeters?: number | null;
  unavailable?: string | null;
  timeSemantics?: 'acquisition' | 'valid';
  /** Exact source frame independently verified by the trusted provider. */
  verifiedFrame?: string;
  illumination?: 'baked' | 'reflectance';
  choices?: ImageryMatrixChoice[];
  time?: ImageryProduct['time'];
  dimensions?: ImageryProduct['dimensions'];
}

/** Trusted host code. Providers resolve raster imagery aligned to the selected body's fixed frame. */
export interface ImageryProvider<Signal extends ScriptCancelSignal = ScriptCancelSignal> {
  id: string;
  label: string;
  search(request: { body: string; query: string; limit: number; offset: number; refresh: boolean; signal: Signal }): Promise<readonly ImageryProviderProduct[] | {
    products: readonly ImageryProviderProduct[];
    more: boolean;
    total?: number;
  }>;
  resolve(request: { body: string; product: string; choice?: Pick<ImageryMatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection; signal: Signal }): Promise<{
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
