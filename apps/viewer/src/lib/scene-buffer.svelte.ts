/**
 * The scene's position buffer over the whole navigable range, computed once
 * per buffer change and shared by every data coverage row (#344 re-review):
 * a row's pan only intersects it.
 */
import { vs } from './viewer-state.svelte';
import type { SceneBuffer } from './source-coverage';

let cached: { key: string; value: SceneBuffer } | null = null;

export function sceneBuffer(): SceneBuffer {
  const src = vs.kernelBuffer;
  const key = `${vs.kernelBufferRevision}|${vs.scrubBaseMin}|${vs.scrubBaseMax}`;
  if (!src || !(vs.scrubBaseMax > vs.scrubBaseMin)) return null;
  if (cached?.key === key) return cached.value;
  const value = src.buffer(vs.scrubBaseMin, vs.scrubBaseMax);
  cached = { key, value };
  return value;
}

/**
 * The key coverage inventories are cached under: kernels furnished or
 * unloaded (including streamed kernels, which change the buffer, not the
 * kernel count) and host mission-state data.
 */
export function coverageRevision(): string {
  return `${vs.kernelRevision}|${vs.kernelBufferRevision}|${vs.missionStateRevision}`;
}
