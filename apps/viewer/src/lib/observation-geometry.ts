import {
  computeFootprint, footprintGeometryProviderOf, resolveSpiceAcquisitionPose,
  type LonLat, type ObservationCoverage, type ObservationImageProduct, type SpiceInstance,
} from '@cosmolabe/core';
import type { UniverseRenderer } from '@cosmolabe/three';

type Acquisition = Extract<ObservationImageProduct['acquisition'], { source: 'spice' }>;

export interface AcquisitionGeometryRequest {
  acquisition: Acquisition;
  target: string;
  frame: string;
  et: number;
  attitudeStructureId?: number;
}

export interface AcquisitionAttitudeSource {
  name: string;
  quality: 'reconstructed' | 'predicted' | 'unknown';
}

/** A scene with kernel streaming supplies an independent acquisition pool and a
 * clock-residency gate. Eager scenes query their existing SPICE pool directly. */
export interface SceneAcquisitionGeometry {
  readonly sourceRevision?: string;
  readonly indexedWindow?: { start: number; end: number };
  indexedAt?(et: number): boolean;
  liveReady?(et: number): boolean;
  withGeometry<T>(request: AcquisitionGeometryRequest, signal: AbortSignal, query: (pool: SpiceInstance, attitude?: AcquisitionAttitudeSource) => T): Promise<T>;
  prepareReplay(request: AcquisitionGeometryRequest, signal: AbortSignal): Promise<void>;
}

const services = new WeakMap<UniverseRenderer, SceneAcquisitionGeometry>();

export function setSceneAcquisitionGeometry(renderer: UniverseRenderer, geometry: SceneAcquisitionGeometry): void {
  services.set(renderer, geometry);
}

export function acquisitionGeometry(renderer: UniverseRenderer): SceneAcquisitionGeometry | undefined {
  return services.get(renderer);
}

export function acquisitionPose(pool: SpiceInstance, { acquisition, target, frame, et }: AcquisitionGeometryRequest) {
  return resolveSpiceAcquisitionPose(pool, {
    observer: acquisition.observer, instrumentFrame: acquisition.instrumentFrame, cameraToInstrument: acquisition.cameraToInstrument && [...acquisition.cameraToInstrument],
    abcorr: acquisition.abcorr ?? 'LT+S', target, fixref: frame, et,
  });
}

export async function withAcquisitionGeometry<T>(
  renderer: UniverseRenderer, request: AcquisitionGeometryRequest, signal: AbortSignal, query: (pool: SpiceInstance, attitude?: AcquisitionAttitudeSource) => T,
): Promise<T> {
  signal.throwIfAborted();
  const service = acquisitionGeometry(renderer);
  if (service) return service.withGeometry(request, signal, query);
  const pool = renderer.getContext().universe.spiceInstance;
  if (!pool) throw new Error('This scene has no SPICE geometry source.');
  return query(pool);
}

export function acquisitionFootprint(pool: SpiceInstance, request: AcquisitionGeometryRequest, instrumentId: number,
  radii: readonly [number, number, number]) {
  const { acquisition, target, frame, et } = request;
  const provider = footprintGeometryProviderOf(pool);
  if (!provider) throw new Error('The scene has no instrument footprint geometry provider.');
  const footprint = computeFootprint(provider, {
    instrumentId, observer: acquisition.observer, target, fixref: frame, et, abcorr: acquisition.abcorr ?? 'LT+S', radii: [...radii],
  });
  const boundary = footprint.contour ?? (footprint.complete ? footprint.boundary : []);
  const vertices = boundary.filter(point => point !== null);
  let coverage: ObservationCoverage = { kind: 'unavailable' };
  if (vertices.length >= 3 && vertices.length === boundary.length) {
    const lonLat = ([x, y, z]: readonly [number, number, number]): LonLat =>
      [Math.atan2(y, x) * 180 / Math.PI, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI];
    const aim = footprint.boresight ?? footprint.interior;
    const focus = aim && {
      lonLat: lonLat(aim),
      rangeKm: Math.max(1, 4 * vertices.reduce((span, point) =>
        Math.max(span, Math.hypot(point[0] - aim[0], point[1] - aim[1], point[2] - aim[2])), 0)),
    };
    coverage = { kind: 'footprint', frame, polygonLonLat: [vertices.map(lonLat)], ...(focus ? { focus } : {}) };
  }
  return {
    coverage, illumination: footprint.illumination,
    intersects: !!(footprint.boresight || footprint.interior || vertices.length || footprint.boundary.some(Boolean)),
  };
}
