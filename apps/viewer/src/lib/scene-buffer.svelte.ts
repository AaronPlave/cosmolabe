import { vs } from './viewer-state.svelte';

/**
 * The key coverage inventories are cached under: kernels furnished or
 * unloaded (including streamed kernels, which change the buffer, not the
 * kernel count) and host mission-state data.
 */
export function coverageRevision(): string {
  return `${vs.kernelRevision}|${vs.kernelBufferRevision}|${vs.missionStateRevision}`;
}
