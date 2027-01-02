import { bodyFixedToLonLat, etFromCalendarString, observationProjectionId, surfacePointTarget } from '@cosmolabe/core';
import type { ScriptObservationRecord, ScriptObservationRef, ViewerControl } from '@cosmolabe/control';
import type { ObservationSelection, TimeInterval } from '@cosmolabe/three';
import { resolvePluginTracks } from './plugin-tracks';
import {
  vs, etToUtcString, flyToBody, goToCoordinates, getRenderer, getSceneUniverse, inspectObservationInterval, navigateToSurfaceTarget, sceneId, selectBody, setObservationDisplay,
} from './viewer-state.svelte';
import { getSpice } from './loader';
import { openTool } from './shell.svelte';
import { archiveReplay, footprintFocus } from './observation-archives';

export interface LoadedObservation {
  record: ScriptObservationRecord;
  selections: ObservationSelection[];
}

const indexes = new WeakMap<NonNullable<ReturnType<typeof getRenderer>>, { revision: number; rows: LoadedObservation[] }>();

export function loadedObservations(): readonly LoadedObservation[] {
  const revision = vs.observationRevision;
  const renderer = getRenderer();
  if (!renderer) return [];
  const index = indexes.get(renderer);
  if (index?.revision === revision) return index.rows;
  const rows: LoadedObservation[] = [];
  for (const { intervals } of resolvePluginTracks(renderer, -Infinity, Infinity)) {
    for (const interval of intervals) {
      const selection = interval.observation;
      if (!selection?.exposure) continue;
      const selections = [selection, ...(interval.observationAlternatives ?? [])];
      const observation = renderer.getObservation(selection.name);
      const group = observation?.groups[selection.exposure.groupIndex];
      if (!observation || !group) continue;
      const productId = group.recordId ?? null;
      const ref = { scene: sceneId(), observation: selection.name, groupIndex: selection.exposure.groupIndex };
      const runtimeSource = renderer.runtimeObservationSource(selection.name);
      const label = runtimeSource ? productId ?? renderer.runtimeObservationLabel(selection.name) ?? observation.target
        : !group.image && !group.previewImage ? productId ?? observation.name
        : observation.groups.length > 1 ? `${observation.name} · ${selection.exposure.groupIndex + 1}` : observation.name;
      rows.push({ selections, record: {
        ref, productId, label,
        target: observation.target,
        intendedTarget: group.intendedTarget && group.intendedTarget !== observation.target ? group.intendedTarget : null,
        instrument: observation.instrument ?? selection.sensor ?? null,
        spacecraft: selection.sensor ? getSceneUniverse()?.getBody(selection.sensor)?.parentName ?? null : null,
        campaign: selection.campaign ?? null,
        source: observation.archive ?? null, sourceUrl: observation.sourceUrl ?? null, projectionNote: observation.projectionNote ?? null,
        registration: group.image?.registration ?? null,
        runtimeSource,
        provenance: group.provenance ?? group.image?.provenance ?? (group.exposureEt !== undefined ? 'observed' : null),
        startEt: interval.startEt, endEt: interval.endEt,
        acquisitionEt: group.exposureEt ?? null, resolutionKm: observation.resolutionKm ?? null,
        illumination: observation.illumination ?? null, previewUrl: selection.exposure.previewImage ?? null,
        components: selections.map(component => {
          const record = renderer.getObservation(component.name);
          const exposure = component.exposure && record?.groups[component.exposure.groupIndex];
          const coverage = record?.coverage;
          const canFlyToFootprint = !!suppliedFocus(renderer, component);
          return { target: component.target, coverage: coverage?.kind ?? 'unavailable', canFlyToFootprint,
            projectionId: exposure?.image && exposure.recordId ? observationProjectionId(component.name, exposure.recordId) : null };
        }),
      } });
    }
  }
  rows.sort((a, b) => a.record.startEt - b.record.startEt);
  indexes.set(renderer, { revision, rows });
  return rows;
}

/** Use exact SPICE UTC for acquisition labels when the scene has an LSK. */
export function observationUtc(et: number): string {
  try {
    const utc = getSpice()?.et2utc(et, 'ISOC', 3);
    if (utc) return `${utc.replace('T', ' ')} UTC`;
  } catch { /* SPICE-free scenes retain the viewer's calendar fallback. */ }
  return etToUtcString(et, true);
}

/** UTC text (any SPICE str2et form, or ISO without SPICE) to ET; null when empty or unreadable. */
export function parseObservationUtc(text: string): number | null {
  const value = text.trim();
  if (!value) return null;
  try {
    const et = getSpice()?.str2et(value) ?? etFromCalendarString(value.replace(/ UTC$/i, ''));
    return Number.isFinite(et) ? et : null;
  } catch { return null; }
}

export function observationKey(ref: ScriptObservationRef): string {
  return JSON.stringify([ref.observation, ref.groupIndex]);
}

export function matchesObservation(selection: ObservationSelection | null | undefined, component: ObservationSelection): boolean {
  return !!selection?.exposure && selection.name === component.name &&
    selection.exposure.groupIndex === component.exposure?.groupIndex;
}

function requireScene(scene?: number) {
  const renderer = getRenderer();
  if (!renderer || (scene !== undefined && scene !== sceneId())) throw new Error('The observation scene is no longer loaded');
  return renderer;
}

function entry(record: ScriptObservationRef, component: number, scene?: number) {
  const renderer = requireScene(scene ?? record.scene);
  if (record.scene !== sceneId()) throw new Error('The observation belongs to another scene');
  const row = loadedObservations().find(r => r.record.ref.observation === record.observation &&
    r.record.ref.groupIndex === record.groupIndex);
  const selection = row?.selections[component];
  return row && selection ? { renderer, selection, record: row.record } : null;
}

type ObservationEntry = NonNullable<ReturnType<typeof entry>>;
const replayRequests = new WeakMap<ObservationEntry['renderer'], AbortController>();

function observationEpoch({ selection, record }: ObservationEntry) {
  return selection.exposure?.et ?? record.acquisitionEt ?? record.startEt;
}

function seekObservation(item: ObservationEntry, openInspector = false, et = item.record.acquisitionEt ?? item.record.startEt) {
  const { renderer, selection, record } = item;
  if (et < renderer.timeController.minEt || et > renderer.timeController.maxEt) return false;
  const interval: TimeInterval = { startEt: et, endEt: record.endEt, observation: selection };
  inspectObservationInterval(interval, { openInspector, et });
  return true;
}

function suppliedFocus(renderer: ObservationEntry['renderer'], selection: ObservationSelection) {
  const coverage = renderer.getObservation(selection.name)?.coverage;
  const body = renderer.getBodyMesh(selection.target);
  if (!body || coverage?.kind !== 'footprint' || (coverage.frame &&
      coverage.frame.toUpperCase() !== body.bodyFixedFrame.toUpperCase())) return;
  const radius = body.body.radii?.[0];
  return coverage.focus ?? (radius ? footprintFocus(coverage.polygonLonLat, radius) : undefined);
}

export function observationLocationLabel(selection: ObservationSelection): string {
  const renderer = getRenderer();
  return renderer && (suppliedFocus(renderer, selection) || renderer.getObservationSurfaceFocus(selection))
    ? 'Go to location' : `Go to ${selection.target}`;
}

function flyToObservation(renderer: ObservationEntry['renderer'], selection: ObservationSelection): boolean {
  const coverage = suppliedFocus(renderer, selection);
  if (coverage) {
    const { lonLat: [lonDeg, latDeg], rangeKm } = coverage;
    return goToCoordinates({ bodyName: selection.target, latDeg, lonDeg,
      latitude: 'planetocentric', longitudeDirection: 'east' }, { rangeKm }).ok;
  }
  const focus = renderer.getObservationSurfaceFocus(selection);
  if (!focus) return flyToBody(selection.target);
  const [lonDeg, latDeg] = bodyFixedToLonLat(focus.positionKm);
  const vertical = renderer.camera.fov * Math.PI / 360;
  const tangent = Math.tan(vertical) * Math.min(1, renderer.camera.aspect);
  const rangeKm = 1.25 * focus.extentKm / tangent;
  if (focus.source === 'ellipsoid' && renderer.getBodyMesh(selection.target)?.body.geometryType === 'Dsk') {
    // Coordinates stay anchored while the shape model arrives.
    return goToCoordinates({ bodyName: selection.target, latDeg, lonDeg,
      latitude: 'planetocentric', longitudeDirection: 'east' }, { rangeKm }).ok;
  }
  const target = surfacePointTarget({
    bodyName: selection.target, bodyFixedPositionKm: focus.positionKm,
    source: focus.source, lonDeg, latDeg, latitudeKind: 'planetocentric',
    hit: { heightKm: null, datum: null },
  });
  return navigateToSurfaceTarget(target, { rangeKm }).ok;
}

const replayPreparationRequired = 'Live replay requires geometry preparation. Use replayObservation to prepare it.';

function assertReplay(item: ObservationEntry, prepared: boolean): void {
  const { renderer, selection } = item;
  const et = observationEpoch(item);
  if (et < renderer.timeController.minEt || et > renderer.timeController.maxEt) {
    throw new Error('The acquisition time is outside the live scene.');
  }
  const observation = renderer.getObservation(selection.name);
  const archive = observation && archiveReplay.get(observation);
  if (archive?.unavailable) throw new Error(archive.unavailable);
  if (!prepared && archive?.prepare && !archive.resident?.()) {
    throw new Error(replayPreparationRequired);
  }
  if (!selection.sensor) throw new Error('This observation has no live instrument.');
  const unavailable = renderer.instrumentReplayUnavailable(selection.sensor, selection.target, et);
  if (unavailable) throw new Error(unavailable);
}

export function observationReplayLabel(row: LoadedObservation, component: number): string {
  const item = entry(row.record.ref, component);
  if (!item) return 'Replay unavailable';
  try {
    assertReplay(item, false);
    return 'Replay available';
  } catch (error) {
    if (error instanceof Error && error.message === replayPreparationRequired) return 'Replay needs preparation';
    return 'Replay unavailable';
  }
}

function activateReplay(item: ObservationEntry, openInspector?: boolean): boolean {
  if (!seekObservation(item, openInspector, observationEpoch(item))) return false;
  item.renderer.endInstrumentImageComparison();
  item.renderer.setInstrumentView(item.selection.sensor!);
  openTool('instrument');
  return true;
}

export const observationControl: Pick<Required<ViewerControl>,
  'listObservations' | 'selectObservation' | 'replayObservation' | 'setObservationFootprintPinned' | 'clearObservationFootprintPins' |
  'setObservationDisplayMode'> = {
  listObservations: () => loadedObservations().map(row => structuredClone(row.record)),
  selectObservation(ref, opts) {
    const item = entry(ref, opts?.component ?? 0, opts?.scene);
    if (!item) return false;
    const { renderer, selection } = item;
    const action = opts?.action ?? 'select';
    if (action === 'instrument') {
      try { assertReplay(item, false); } catch { return false; }
      replayRequests.get(renderer)?.abort();
      return activateReplay(item, opts?.openInspector);
    }
    if (action === 'seek') {
      replayRequests.get(renderer)?.abort();
      return seekObservation(item, opts?.openInspector);
    }
    selectBody(selection.name, selection, false, false);
    if (action === 'fly') return flyToObservation(renderer, selection);
    return true;
  },
  async replayObservation(ref, opts) {
    const item = entry(ref, opts?.component ?? 0, opts?.scene);
    if (!item) return false;
    const { renderer, selection } = item;
    const observation = renderer.getObservation(selection.name);
    const archive = observation && archiveReplay.get(observation);
    replayRequests.get(renderer)?.abort();
    const request = new AbortController();
    replayRequests.set(renderer, request);
    const cancel = () => request.abort();
    opts?.signal?.addEventListener('abort', cancel);
    if (opts?.signal?.aborted) cancel();
    try {
      request.signal.throwIfAborted();
      if (archive?.prepare) await archive.prepare(request.signal);
      request.signal.throwIfAborted();
      if (requireScene(ref.scene) !== renderer || renderer.getObservation(selection.name) !== observation) {
        throw new Error('The observation changed during replay preparation.');
      }
      assertReplay(item, true);
      return activateReplay(item, opts?.openInspector);
    } finally {
      opts?.signal?.removeEventListener('abort', cancel);
      if (replayRequests.get(renderer) === request) replayRequests.delete(renderer);
    }
  },
  setObservationFootprintPinned(ref, pinned, opts) {
    const component = opts?.component ?? 0;
    const item = entry(ref, component, opts?.scene);
    if (!item?.selection.exposure || item.record.components[component]?.coverage === 'unavailable') return false;
    item.renderer.getObservationsVisualizer().setPinned(item.selection.name, item.selection.exposure.groupIndex, pinned);
    return true;
  },
  clearObservationFootprintPins: opts => requireScene(opts?.scene).getObservationsVisualizer().clearPins(),
  setObservationDisplayMode(channel, mode, opts) {
    const renderer = requireScene(opts?.scene);
    if (channel === 'image') {
      renderer.observationProjections.setDisplayMode(mode);
      vs.observationImageMode = mode;
    } else {
      setObservationDisplay({ visible: mode !== 'off', ...(mode === 'off' ? {} : { accumulate: false, allTimes: mode === 'all' }) });
    }
  },
};
