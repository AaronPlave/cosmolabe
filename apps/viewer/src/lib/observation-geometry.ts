import { queryAcquisitionGeometry, type AcquisitionGeometryQuery, type AcquisitionGeometryRequest,
  type AcquisitionGeometryResult, type UniverseRenderer } from '@cosmolabe/three';
export { acquisitionPose, type AcquisitionGeometryRequest } from '@cosmolabe/three';

/** A scene with kernel streaming supplies a scoped acquisition query and a
 * clock-residency gate. Eager scenes query their existing SPICE pool directly. */
export interface SceneAcquisitionGeometry {
  readonly sourceRevision?: string;
  readonly indexedWindow?: { start: number; end: number };
  indexedAt?(et: number): boolean;
  liveReady?(et: number): boolean;
  queryGeometry(query: AcquisitionGeometryQuery, signal: AbortSignal): Promise<AcquisitionGeometryResult>;
  prepareReplay(request: AcquisitionGeometryRequest, signal: AbortSignal): Promise<void>;
}

const services = new WeakMap<UniverseRenderer, SceneAcquisitionGeometry>();

export function setSceneAcquisitionGeometry(renderer: UniverseRenderer, geometry: SceneAcquisitionGeometry): void {
  services.set(renderer, geometry);
}

export function acquisitionGeometry(renderer: UniverseRenderer): SceneAcquisitionGeometry | undefined {
  return services.get(renderer);
}

export async function querySceneAcquisitionGeometry(renderer: UniverseRenderer, query: AcquisitionGeometryQuery,
  signal: AbortSignal): Promise<AcquisitionGeometryResult> {
  signal.throwIfAborted();
  const service = acquisitionGeometry(renderer);
  if (service) return service.queryGeometry(query, signal);
  const pool = renderer.getContext().universe.spiceInstance;
  if (!pool) throw new Error('This scene has no SPICE geometry source.');
  return queryAcquisitionGeometry(pool, query);
}
