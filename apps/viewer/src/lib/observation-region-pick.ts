import { excludeFromProbe } from './viewer-state.svelte';

/**
 * Discover's region pick as one of the scene's pointer modes. Drawing,
 * measurement and elevation picks and the Point Probe cancel it when they
 * start, as it cancels them, so only one mode owns scene clicks; Esc reaches
 * it through the viewer's Escape ladder.
 */
export interface RegionPickMode {
  /** Handle Esc: drop a placed corner or stop. False if there was nothing to do. */
  escape(): boolean;
  /** Stop picking and release the pointer tool. */
  stop(): void;
}

let current: RegionPickMode | null = null;

export function claimRegionPick(mode: RegionPickMode): void {
  if (current !== mode) current?.stop();
  current = mode;
}

export function releaseRegionPick(mode: RegionPickMode): void {
  if (current === mode) current = null;
}

/** End a region pick, if one is running. */
export function cancelRegionPick(): boolean {
  const mode = current;
  if (!mode) return false;
  mode.stop();
  current = null;
  return true;
}

export function escapeRegionPick(): boolean {
  return current?.escape() ?? false;
}

excludeFromProbe(cancelRegionPick);
