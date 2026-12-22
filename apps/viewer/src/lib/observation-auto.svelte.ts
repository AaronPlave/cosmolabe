/**
 * Automatic archive discovery in the viewer (#463): binds the scheduler in
 * `observation-auto-discovery.ts` to the scene's clock, archive provider and renderer.
 *
 * Off until the user turns it on. The choice lasts for the session; what it
 * placed is released when it is turned off or the scene changes. It never moves
 * the clock or the camera, and opens no window.
 */
import { archiveTimeToEt, observationProjectionId } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveProvider } from '../embed-api';
import {
  archiveEpoch, archiveObservationSource, automaticObservationSource, isAutomaticSource, materializeArchiveObservation,
} from './observation-archives';
import { defaultObservationProviders } from './observation-archives/builtins';
import {
  AutoDiscovery, supportsAutoDiscovery, type AutoDiscoveryHost, type AutoSnapshot, type AutoUserAction,
} from './observation-auto-discovery';
import { loadedObservations, observationUtc } from './observation-control.svelte';
import { resettable } from './session.svelte';
import { getRenderer, onViewerEvent, vs } from './viewer-state.svelte';
import { workspace } from './workspace.svelte';

const TICK_MS = 250;

export const autoDiscovery = $state({
  enabled: false,
  /** Keep a brief exposure drawn for a moment after its shutter closes. Display only: its times are unchanged. */
  hold: true,
  /** Provider ID, or empty for the first that supports it. */
  provider: '',
});
resettable(autoDiscovery);
let snapshot = $state.raw<AutoSnapshot | null>(null);
export const autoDiscoverySnapshot = (): AutoSnapshot | null => snapshot;

let run: { renderer: UniverseRenderer; discovery: AutoDiscovery } | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export function autoDiscoveryProviders(providers?: readonly ObservationArchiveProvider[]): readonly ObservationArchiveProvider[] {
  return (providers ?? (workspace.embedded ? workspace.observationArchives : defaultObservationProviders(getRenderer())))
    .filter(supportsAutoDiscovery);
}

/** What the scheduler may do to one renderer. Exported for tests. */
export function autoDiscoveryHost(renderer: UniverseRenderer, provider: ObservationArchiveProvider): AutoDiscoveryHost {
  /** What this scheduler last asked of each image, so that a change by the user can be told apart. */
  const asked = new Map<string, { id: string; drawn: boolean }>();
  /** Footprints this scheduler pinned while their exposure is on. */
  const pinned = new Set<string>();
  const projections = renderer.observationProjections;
  const visualizer = renderer.getObservationsVisualizer();
  const imageId = (name: string) => {
    const group = renderer.getObservation(name)?.groups[0];
    return group?.image && group.recordId ? observationProjectionId(name, group.recordId) : undefined;
  };
  const place = (record: ArchiveObservation) => {
    const target = record.target?.toUpperCase();
    return !!target && renderer.getContext().universe.getAllBodies().some(body => body.name.toUpperCase() === target);
  };
  const forget = (name: string) => { asked.delete(name); pinned.delete(name); };

  return {
    clock: () => {
      const { et, rate, playing, minEt, maxEt } = renderer.timeController;
      return { et, rate, playing, minEt, maxEt };
    },
    now: () => performance.now(),
    utc: et => observationUtc(et).replace(' ', 'T').replace(/ UTC$/, ''),
    window: record => {
      const toEt = (time: string) => archiveTimeToEt(time, record.timeSystem, token => archiveEpoch(renderer, token, record.timeSystem));
      const startEt = toEt(record.startTime);
      return { startEt, endEt: record.stopTime ? toEt(record.stopTime) : startEt };
    },
    target: () => provider.targets.find(name => name === vs.trackedBodyName) ?? provider.defaults.target ?? provider.targets[0] ?? '',
    canPlace: place,
    sceneProducts: () => new Set(loadedObservations().flatMap(({ record }) =>
      record.productId && !isAutomaticSource(record.runtimeSource) ? [record.productId] : [])),
    imagesAllowed: () => vs.observationImageMode !== 'off',
    inUse: name => vs.selectedObservation?.name === name,
    async place(record, details, signal) {
      const name = await materializeArchiveObservation(renderer, provider, record, details, signal, undefined,
        automaticObservationSource(provider, record));
      const coverage = renderer.getObservation(name)?.coverage.kind;
      return { name, surface: imageId(name) ? 'image' : coverage && coverage !== 'unavailable' ? 'footprint' : 'none' };
    },
    release(record, name) {
      forget(name);
      const source = automaticObservationSource(provider, record);
      if (renderer.runtimeObservationSource(name) === source) renderer.replaceObservationSource(source, []);
    },
    keep(record, name) {
      const id = asked.get(name)?.id;
      const pinnedHere = pinned.has(name);
      if (!renderer.adoptObservationSource(automaticObservationSource(provider, record), archiveObservationSource(provider, record))) return false;
      forget(name);
      // Theirs now: shown across clock changes, as Show on surface and Show footprint do.
      if (imageId(name)) {
        const image = id && projections.status(id) ? projections.status(id)!
          : renderer.projectObservationImage({ observation: name, recordId: renderer.getObservation(name)!.groups[0]!.recordId! });
        projections.setDisplayWindow(image.id, null);
        projections.setVisible(image.id, true);
      } else if (!pinnedHere) visualizer.setPinned(name, 0, true);
      return true;
    },
    userAction(name): AutoUserAction {
      if (!renderer.getObservation(name)) return 'removed';
      if (visualizer.isPinned(name, 0) !== pinned.has(name)) return pinned.has(name) ? 'hidden' : 'kept';
      const mine = asked.get(name);
      const id = mine?.id ?? imageId(name);
      const image = id ? projections.status(id) : null;
      if (!image) return null;
      if (!mine) return 'kept'; // Shown by the user while this scheduler held no image for it.
      if (image.visible !== mine.drawn) return image.visible ? 'kept' : 'hidden';
      return image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined ? 'kept' : null;
    },
    setImage(name, display) {
      const id = imageId(name);
      if (!id) return false;
      if (!display) {
        asked.delete(name);
        projections.remove(id);
        return false;
      }
      try {
        const { drawn, ...window } = display;
        if (!projections.status(id)) {
          renderer.projectObservationImage({ observation: name, recordId: renderer.getObservation(name)!.groups[0]!.recordId!,
            visible: drawn, display: window });
        } else {
          projections.setDisplayWindow(id, window);
          projections.setVisible(id, drawn);
        }
        asked.set(name, { id, drawn });
        projections.residency.preload(id);
        return true;
      } catch { return false; } // The layer's own budget is full: the user's images keep their places.
    },
    setFootprint(name, shown) {
      try {
        visualizer.setPinned(name, 0, shown);
        if (shown) pinned.add(name); else pinned.delete(name);
      } catch { /* Every footprint pin is in use; the outline still follows the scene's own settings. */ }
    },
  };
}

function stop(scene: boolean) {
  const current = run;
  run = null;
  current?.discovery.stop(scene && getRenderer() === current.renderer);
  snapshot = null;
}

/** One step, normally on a timer. Also called after a change that should show at once. */
export function updateAutoDiscovery(): void {
  if (!autoDiscovery.enabled && timer) { clearInterval(timer); timer = null; }
  const renderer = getRenderer();
  const provider = autoDiscovery.enabled && renderer && vs.sceneLoaded
    ? autoDiscoveryProviders().find(p => !autoDiscovery.provider || p.id === autoDiscovery.provider) ?? autoDiscoveryProviders()[0] : undefined;
  if (run && (run.renderer !== renderer || run.discovery.provider !== provider)) stop(true);
  if (!renderer || !provider) return;
  run ??= { renderer, discovery: new AutoDiscovery(provider, autoDiscoveryHost(renderer, provider)) };
  run.discovery.hold = autoDiscovery.hold;
  snapshot = run.discovery.update();
}

export function setAutoDiscovery(enabled: boolean): void {
  autoDiscovery.enabled = enabled;
  if (timer) { clearInterval(timer); timer = null; }
  if (!enabled) { stop(true); return; }
  timer = setInterval(updateAutoDiscovery, TICK_MS);
  updateAutoDiscovery();
}

export function dismissAutoObservation(id: string): void { run?.discovery.dismiss(id); updateAutoDiscovery(); }
export function restoreAutoObservations(): void { run?.discovery.restoreDismissed(); updateAutoDiscovery(); }
export function keepAutoObservation(id: string): string | null {
  const name = run?.discovery.keep(id) ?? null;
  updateAutoDiscovery();
  return name;
}

// The scene goes first; its requests must not outlive it. Turning it back on is the user's setting to keep.
onViewerEvent('unload', () => stop(false));
