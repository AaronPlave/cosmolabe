import { queryAcquisitionGeometry, type AcquisitionGeometryQuery, type AcquisitionGeometryRequest,
  type AcquisitionGeometryResult, type UniverseRenderer } from '@cosmolabe/three';
import type { AlternatePool } from './streamed-analysis';
import type { NativeAttitude } from './native-attitude';
export { acquisitionPose, type AcquisitionGeometryRequest } from '@cosmolabe/three';
export type { AlternatePool } from './streamed-analysis';

/** A scene with kernel streaming supplies a scoped acquisition query and a
 * clock-residency gate. Eager scenes query their existing SPICE pool directly. */
export interface SceneAcquisitionGeometry {
  readonly sourceRevision?: string;
  readonly indexedWindow?: { start: number; end: number };
  /** Whether manifest coverage includes `et`; with `frames`, the pointing those frames' CK structures need. */
  indexedAt?(et: number, frames?: readonly string[]): boolean;
  /**
   * Indexed (manifest) coverage gaps over [start, end]: `body`'s position and
   * the CK structures `frames` depend on. `exact` is false where only merged
   * file coverage was recorded, which can hide a structure's own gaps.
   */
  coverageGaps?(start: number, end: number, of: { body: number; frames: readonly string[] }): {
    position: readonly { start: number; end: number }[];
    pointing: readonly { start: number; end: number }[];
    exact: boolean;
  };
  liveReady?(et: number, frames?: readonly string[]): boolean;
  /** With `pool`, solves in a separate worker scope furnished from that source instead of the scene's own data. */
  queryGeometry(query: AcquisitionGeometryQuery, signal: AbortSignal, pool?: AlternatePool): Promise<AcquisitionGeometryResult>;
  prepareReplay(request: AcquisitionGeometryRequest, signal: AbortSignal): Promise<void>;
  /**
   * The archive's native attitude for [start, end], for the CK structures
   * `frames` need, as an alternate pool. Undefined when the scene publishes no
   * thinned attitude there, or has no route to the archive.
   */
  nativeAttitude?(start: number, end: number, frames: readonly string[], signal: AbortSignal): Promise<NativeAttitude | undefined>;
  /** What the bounded native-attitude cache holds now, for memory checks. */
  readonly nativeCache?: { entries: number; heldBytes: number; pending: number };
}

const services = new WeakMap<UniverseRenderer, SceneAcquisitionGeometry>();

export function setSceneAcquisitionGeometry(renderer: UniverseRenderer, geometry: SceneAcquisitionGeometry): void {
  services.set(renderer, geometry);
}

export function acquisitionGeometry(renderer: UniverseRenderer): SceneAcquisitionGeometry | undefined {
  return services.get(renderer);
}

export async function querySceneAcquisitionGeometry(renderer: UniverseRenderer, query: AcquisitionGeometryQuery,
  signal: AbortSignal, pool?: AlternatePool): Promise<AcquisitionGeometryResult> {
  signal.throwIfAborted();
  const service = acquisitionGeometry(renderer);
  if (service) return service.queryGeometry(query, signal, pool);
  if (pool) throw new Error('Only scenes with streamed kernels can load another geometry source.');
  const spice = renderer.getContext().universe.spiceInstance;
  if (!spice) throw new Error('This scene has no SPICE geometry source.');
  return queryAcquisitionGeometry(spice, query);
}
