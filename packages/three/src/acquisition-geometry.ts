import {
  computeFootprint, footprintGeometryProviderOf, mat3Vec, observationImageCamera, pixelToCameraDirection,
  quatToMat3, resolveSpiceAcquisitionPose, type LonLat, type ObservationCoverage, type ObservationImageCamera,
  type ObservationImageProduct, type SpiceInstance,
} from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';

type Acquisition = Extract<ObservationImageProduct['acquisition'], { source: 'spice' }>;

export interface AcquisitionGeometryRequest {
  acquisition: Acquisition;
  target: string;
  frame: string;
  et: number;
  attitudeStructureId?: number;
  /** Scene sensor used for live replay, if this acquisition supports it. */
  sensor?: string;
  /** sincpt/ilumin shape method (`resolveSurfaceMethod`); ELLIPSOID when absent. */
  surfaceMethod?: string;
}

export interface AcquisitionAttitudeSource {
  name: string;
  quality: 'reconstructed' | 'predicted' | 'unknown';
}

export function acquisitionPose(pool: SpiceInstance, { acquisition, target, frame, et }: AcquisitionGeometryRequest) {
  return resolveSpiceAcquisitionPose(pool, {
    observer: acquisition.observer, instrumentFrame: acquisition.instrumentFrame, cameraToInstrument: acquisition.cameraToInstrument && [...acquisition.cameraToInstrument],
    abcorr: acquisition.abcorr ?? 'LT+S', target, fixref: frame, et,
  });
}

export function acquisitionFootprint(pool: SpiceInstance, request: AcquisitionGeometryRequest, instrumentId: number,
  radii: readonly [number, number, number], detector?: ObservationImageCamera) {
  const { acquisition, target, frame, et } = request;
  const provider = footprintGeometryProviderOf(pool);
  if (!provider) throw new Error('The scene has no instrument footprint geometry provider.');
  const camera = detector && observationImageCamera(detector);
  const mounting = acquisition.cameraToInstrument && quatToMat3([...acquisition.cameraToInstrument]);
  const geometry = camera ? {
    spkpos: provider.spkpos?.bind(provider),
    sincpt: provider.sincpt.bind(provider),
    ilumin: provider.ilumin.bind(provider),
    getfov: () => {
      const { widthPx: w, heightPx: h } = camera;
      const ray = (s: number, l: number) => {
        const d = pixelToCameraDirection(camera, s, l);
        return mounting ? mat3Vec(mounting, d) : d;
      };
      // Follow the curved detector edge in sample order. SPICE still owns
      // the per-ray light time, aberration, intercept and illumination.
      const t = Array.from({ length: 8 }, (_, i) => i / 8);
      const bounds = [...t.map(u => ray(w * u, 0)), ...t.map(u => ray(w, h * u)),
        ...t.map(u => ray(w * (1 - u), h)), ...t.map(u => ray(0, h * (1 - u)))];
      return { shape: 'POLYGON' as const, frame: acquisition.instrumentFrame, boresight: ray(w / 2, h / 2), bounds };
    },
  } : provider;
  const footprint = computeFootprint(geometry, {
    instrumentId, observer: acquisition.observer, target, fixref: frame, et, abcorr: acquisition.abcorr ?? 'LT+S', radii: [...radii],
    method: request.surfaceMethod,
    sideDivisions: camera ? 1 : undefined,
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

export interface AcquisitionGeometryQuery {
  request: AcquisitionGeometryRequest;
  instrument?: { id: number; radii: readonly [number, number, number]; camera?: ObservationImageCamera };
  ckQuality?: Record<string, AcquisitionAttitudeSource['quality']>;
}

export interface AcquisitionGeometryResult {
  pose: ReturnType<typeof acquisitionPose>;
  attitude?: AcquisitionAttitudeSource;
  footprint?: ReturnType<typeof acquisitionFootprint>;
  footprintError?: string;
}

export function acquisitionAttitudeSource(pool: HeritageSpice, { attitudeStructureId, et }: AcquisitionGeometryRequest,
  qualities: AcquisitionGeometryQuery['ckQuality']): AcquisitionAttitudeSource | undefined {
  if (attitudeStructureId === undefined || !qualities) return;
  for (const name of pool.frames.furnishedNames().reverse()) {
    if (!Object.hasOwn(qualities, name)) continue;
    const coverage = pool.ckFileCoverage(name, attitudeStructureId, { level: 'INTERVAL' });
    if (coverage.some(w => et >= w.start && et <= w.end)) return { name, quality: qualities[name]! };
  }
}

export function queryAcquisitionGeometry(pool: SpiceInstance, { request, instrument, ckQuality }: AcquisitionGeometryQuery):
  AcquisitionGeometryResult {
  const pose = acquisitionPose(pool, request);
  const attitude = acquisitionAttitudeSource(pool as HeritageSpice, request, ckQuality);
  if (!instrument || pose.status !== 'resolved' || attitude?.quality === 'predicted') return { pose, attitude };
  try {
    return { pose, attitude, footprint: acquisitionFootprint(pool, request, instrument.id, instrument.radii, instrument.camera) };
  } catch (error) {
    return { pose, attitude, footprintError: error instanceof Error ? error.message : String(error) };
  }
}
