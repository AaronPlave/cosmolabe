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
  archiveEpoch, archiveObservationSource, automaticObservationSource, isAutomaticSource, materializeArchiveObservation, surfaceRecord,
} from './observation-archives';
import { defaultObservationProviders } from './observation-archives/builtins';
import {
  AutoDiscovery, supportsAutoDiscovery, type AutoDiscoveryHost, type AutoSnapshot, type AutoUserAction,
} from './observation-auto-discovery';
import { imageDisplayLabel } from './observation-image-display';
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

/** Products the user hid or took out of this scene, by provider. They stay away until restored or the scene goes. */
const dismissals = new Map<string, Set<string>>();
function dismissedFrom(providerId: string): Set<string> {
  let ids = dismissals.get(providerId);
  if (!ids) dismissals.set(providerId, ids = new Set());
  return ids;
}

let run: { renderer: UniverseRenderer; discovery: AutoDiscovery } | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export function autoDiscoveryProviders(providers?: readonly ObservationArchiveProvider[]): readonly ObservationArchiveProvider[] {
  return (providers ?? (workspace.embedded ? workspace.observationArchives : defaultObservationProviders(getRenderer())))
    .filter(supportsAutoDiscovery);
}

/** What the scheduler may do to one renderer. Exported for tests. */
export function autoDiscoveryHost(renderer: UniverseRenderer, provider: ObservationArchiveProvider): AutoDiscoveryHost {
  /** Images this scheduler projected. One it did not is the user's doing. */
  const mine = new Set<string>();
  const projections = renderer.observationProjections;
  const visualizer = renderer.getObservationsVisualizer();
  const imageId = (name: string) => {
    const group = renderer.getObservation(name)?.groups[0];
    return group?.image && group.recordId ? observationProjectionId(name, group.recordId) : undefined;
  };
  const unplaceable = ({ target, surfaceTargets }: ArchiveObservation) => {
    const bodies = new Set(renderer.getContext().universe.getAllBodies().map(body => body.name.toUpperCase()));
    if ([target, ...surfaceTargets ?? []].some(name => name && bodies.has(name.toUpperCase()))) return;
    // What it was aimed at says nothing about what it shows, so it is a reason only when the archive says no more.
    if (surfaceTargets && !surfaceTargets.length) return `${provider.archiveName ?? provider.name} lists no body’s surface in view.`;
    const names = surfaceTargets ?? [target ?? 'Its target'];
    return `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} not in this scene.`;
  };
  /** Back to the ordinary display rules, as for a record the user added. */
  const settle = (name: string) => { mine.delete(name); visualizer.setTransientWindow(name, null); };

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
    unplaceable,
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
      settle(name);
      const source = automaticObservationSource(provider, record);
      if (renderer.runtimeObservationSource(name) === source) renderer.replaceObservationSource(source, []);
    },
    keep(record, name, show) {
      const observation = renderer.getObservation(name);
      // The user's records are known by the body they are on, however they were found.
      if (!observation || !renderer.adoptObservationSource(automaticObservationSource(provider, record),
        archiveObservationSource(provider, surfaceRecord(record, { surfaceTarget: observation.target })))) return false;
      settle(name);
      const id = imageId(name);
      const image = id ? projections.status(id) : null;
      if (image) {
        projections.setTransient(image.id, null);
        // Shown for good, as Show on surface does, or in the exposure's own window as a loaded record is.
        const { startEt, endEt } = renderer.getObservation(name)!.groups[0]!;
        const free = image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined;
        projections.setDisplayWindow(image.id, show || free ? null : { startEt, endEt });
        if (show) projections.setVisible(image.id, true);
      } else if (id && show) {
        renderer.projectObservationImage({ observation: name, recordId: renderer.getObservation(name)!.groups[0]!.recordId!, display: null });
      } else if (show) {
        try { visualizer.setPinned(name, 0, true); } catch { /* Every pin is in use. The record is kept, and shows while its exposure is on. */ }
      }
      return true;
    },
    userAction(name): AutoUserAction {
      if (!renderer.getObservation(name)) return 'removed';
      if (visualizer.isPinned(name, 0)) return 'kept';
      const id = imageId(name);
      const image = id ? projections.status(id) : null;
      if (!image) return null;
      if (!mine.has(name)) return 'kept';
      if (!image.visible) return 'hidden';
      return image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined ? 'kept' : null;
    },
    present(name, { window, shutter, pixels }) {
      visualizer.setTransientWindow(name, window);
      const id = imageId(name);
      if (!id) return;
      if (!pixels) {
        mine.delete(name);
        projections.remove(id);
        return;
      }
      try {
        if (projections.status(id)) projections.setDisplayWindow(id, window);
        else {
          renderer.projectObservationImage({ observation: name, recordId: renderer.getObservation(name)!.groups[0]!.recordId!, display: window, transient: shutter });
          mine.add(name);
        }
        projections.residency.preload(id);
      } catch { /* The layer holds as many projections as it can: the user's keep their places. */ }
    },
    display(name) {
      const id = imageId(name);
      const image = id ? projections.status(id) : null;
      const state = image?.state === 'ready' ? 'resident' : image?.state === 'loading' ? 'loading'
        : image?.state !== 'unavailable' ? 'pending' : image.reason === 'budget' ? 'refused' : 'failed';
      const label = !image ? 'Image available' : image.display !== 'outside-display-window' || state === 'failed' || state === 'refused' ? imageDisplayLabel(image, true)
        : state === 'resident' ? 'Image ready' : state === 'loading' ? 'Loading image' : 'Image available';
      return { image: state, label, shown: id ? image?.display === 'drawn' : vs.showObservations && renderer.observationCoverageVisible(name),
        ...(image?.message ? { message: image.message } : {}) };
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
  run ??= { renderer, discovery: new AutoDiscovery(provider, autoDiscoveryHost(renderer, provider), dismissedFrom(provider.id)) };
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
/** Take one of the user's archive records out of the scene. Automatic discovery will not bring it back, on now or not. */
export function removeArchiveObservation(renderer: UniverseRenderer, source: string): void {
  renderer.replaceObservationSource(source, []);
  try {
    const [provider, id] = JSON.parse(source.replace(/^archive:/, '')) as unknown[];
    if (typeof provider === 'string' && typeof id === 'string') dismissedFrom(provider).add(id);
  } catch { /* Not an archive product. */ }
}
export function restoreAutoObservations(): void { run?.discovery.restoreDismissed(); updateAutoDiscovery(); }
export function keepAutoObservation(id: string): string | null {
  const name = run?.discovery.keep(id) ?? null;
  updateAutoDiscovery();
  return name;
}

// The scene goes first; its requests must not outlive it. Turning it back on is the user's setting to keep.
onViewerEvent('unload', () => { stop(false); dismissals.clear(); });
