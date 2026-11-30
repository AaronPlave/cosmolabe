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
export type ImageryMatrixChoice = { matrixSet: string; format: string; crs: string; levels: number; finestGridMeters: number };
export type ImageryTimeChoice = { start: string; end: string; defaultDate: string | null };
export interface ImageryProduct {
  id: string;
  title: string;
  description: string | null;
  attribution: string | null;
  license: string | null;
  bounds: ImageryBounds | null;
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
  | { kind: 'wmts'; url: string; layer: string; matrixSet: string; format: string; time?: ImageryDateSelection; registration?: PlanetaryWmtsRegistration }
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
  illumination?: 'baked' | 'reflectance';
  choices?: ImageryMatrixChoice[];
  time?: ImageryProduct['time'];
  dimensions?: ImageryProduct['dimensions'];
}

/** Trusted host code. Providers resolve raster imagery aligned to the selected body's fixed frame. */
export interface ImageryProvider<Signal extends ScriptCancelSignal = ScriptCancelSignal> {
  id: string;
  label: string;
  search(request: { body: string; query: string; limit: number; refresh: boolean; signal: Signal }): Promise<readonly ImageryProviderProduct[]>;
  resolve(request: { body: string; product: string; choice?: Pick<ImageryMatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection; signal: Signal }): Promise<{
    source: Exclude<ImagerySelection, { kind: 'provider' }>;
    metadata: ImageryProviderProduct;
  }>;
}

export interface RuntimeImageryProvenance {
  readonly provider: string | null;
  readonly product: string;
  readonly license: string | null;
}
