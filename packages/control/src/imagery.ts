export type ImageryBounds = [number, number, number, number];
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
  | { kind: 'wmts'; url: string }
  | { kind: 'provider'; provider: string };
export type ImagerySelection =
  | { kind: 'wmts'; url: string; layer: string; matrixSet: string; format: string; time?: { policy: 'fixed' | 'latest' | 'follow-simulation'; date?: string } }
  | { kind: 'xyz' | 'tms'; template: string; title?: string; body: string; projection: 'geographic' | 'web-mercator'; latitudeConvention: 'geodetic' | 'planetocentric';
      levels: number; tileSize: number; bounds?: ImageryBounds }
  | { kind: 'provider'; provider: string; product: string };

export interface RuntimeImageryProvenance {
  readonly provider: string | null;
  readonly product: string;
  readonly license: string | null;
}
