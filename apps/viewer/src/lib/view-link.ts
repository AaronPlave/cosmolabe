import { applyViewState, validateViewState, ViewStateError } from '@cosmolabe/control';
import { resolveCameraViewpoint } from '@cosmolabe/three';
import { catalogLocation, allEntries, requestedCatalog } from './catalog-nav';
import { catalogs } from './catalogs.svelte';
import { getRenderer, vs, setScrubberWindow, extendTimelineBase } from './viewer-state.svelte';
import { createViewerControl } from './viewer-control';
import { getUniverse } from './loader';
import { validateEventLinkState } from './event-link-state';
import { captureSharedEvents, restoreSharedEvents } from './event-finder.svelte';
import { configuredProfiles, createConfiguredProfile, removeConfiguredItem, setConfiguredItemEnabled, setConfiguredItemVisible } from './analysis.svelte';
import { sharedProfileOf, validateProfileLinkState, type ProfileLinkState } from './profile-link-state';
import { viewLink, type ViewerViewState } from './view-state-url';
import { captureSharedMeasurements, restoreSharedMeasurements } from './spatial-measurements.svelte';
import { validateMeasurementLinkState, validateMeasurementReferences } from './measurement-link-state';
import { configuredEventQueries } from './event-finder.svelte';
import { shareTrackLayout, sharedTrackOverlay, trackRefMap, validateTimelineLinkState, type TimelineLinkState } from './timeline-link-state';
import { trackLayout, applySharedTimelineLayout } from './timeline-layout.svelte';
import { timeline, focusTrack } from './timeline.svelte';

export function captureViewState(pageUrl = location.href): ViewerViewState {
  const r = getRenderer();
  if (!r || !vs.assetsReady || vs.showLoading) throw new ViewStateError('Wait for the catalog to finish loading before sharing.');
  if (r.cameraController.animating) throw new ViewStateError('Wait for the camera movement to finish before sharing.');
  const page = new URL(pageUrl);
  const listed = allEntries(catalogs.sources).find(e => e.entry.catalogUrl === catalogs.currentUrl);
  const ref = listed ? catalogLocation(listed, pageUrl) : requestedCatalog(page.search);
  if (!catalogs.currentUrl || !ref || ('catalog' in ref && new URL(`./${ref.catalog}.json`, page).href !== catalogs.currentUrl)) {
    throw new ViewStateError('This catalog has no portable URL. Open it from a catalog source before sharing.');
  }
  const host = createViewerControl();
  const camera = host.getCamera();
  const cc = r.cameraController;
  // Match only catalog-owned viewpoints, never session-only Saved views. A
  // remembered dropdown value becomes stale as soon as the camera is dragged.
  const matches = (a: readonly number[], b: readonly number[]) => a.every((x, i) => Math.abs(x - b[i]) <= 1e-9 * Math.max(1, Math.abs(x)));
  // Catalog viewpoints are relationships, resolved where they are shown: at
  // their own epoch, else now. That is also where restoring the link resolves
  // them (`applyViewState` applies a named view after seeking to the link's
  // time), so a match here reproduces the same pose there.
  const named = getUniverse()?.viewpoints.find(v => {
    const stored = cc.getViewpoint(v.name);
    if (!stored) return false;
    let vp;
    try { vp = resolveCameraViewpoint(stored, stored.epoch ?? host.getTime()); } catch { return false; }
    // A look-at view's orientation is the look-at body, not a stored target.
    const aimed = vp.lookAtBody ? cc.lookAtBody?.body.name === vp.lookAtBody
      : matches(camera.target, vp.target.toArray().map(x => x / r.scaleFactor));
    return (vp.trackBody ?? null) === (cc.originBody?.body.name ?? null) && aimed &&
      matches(camera.position, vp.position.toArray().map(x => x / r.scaleFactor)) && matches(camera.up, vp.up.toArray());
  });
  const state = validateViewState({ version: 1, catalog: ref,
    time: { kind: 'fixed', source: 'ET', et: host.getTime() },
    view: named ? { kind: 'named', name: named.name, fov: camera.fov }
      : { kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: host.getCameraReference!(), camera },
    navigation: { selected: host.getSelected(), tracked: host.getTracked(), lookAt: cc.lookAtBody?.body.name ?? null, mode: cc.mode },
    playback: { playing: host.isPlaying(), rate: host.getRate() },
    display: { trajectories: vs.showTrajectories, labels: vs.showLabels, grid: vs.showGrid,
      axes: vs.showAxes, sensors: vs.showSensors, sensorLabels: vs.showSensorLabels },
  });
  const events = captureSharedEvents();
  const profiles = configuredProfiles();
  const measurements = captureSharedMeasurements();
  return { ...state, ...(events ? { events } : {}),
    ...(profiles.length ? { profiles: validateProfileLinkState({ version: 1, profiles: profiles.map(sharedProfileOf) }) } : {}),
    ...(measurements ? { measurements } : {}),
    timeline: captureSharedTimeline() };
}

/** The current analysis tracks' portable refs: shared searches and profiles by place. */
function currentTrackRefs() {
  return trackRefMap(configuredEventQueries().map(q => q.id), configuredProfiles().map(p => p.id));
}

/** The timeline's window, Follow, focus and track layout, for a link (#344). */
export function captureSharedTimeline(): TimelineLinkState {
  const map = currentTrackRefs();
  const tracks = shareTrackLayout(trackLayout.layout, map);
  const focused = timeline.focusedTrack ? map.toRef(timeline.focusedTrack) : null;
  return validateTimelineLinkState({
    version: 1,
    ...(vs.scrubMax > vs.scrubMin ? { window: { start: vs.scrubMin, end: vs.scrubMax } } : {}),
    follow: vs.followPlayhead,
    ...(focused ? { focused } : {}),
    ...(tracks ? { tracks } : {}),
  });
}

/** Lay a link's timeline over this session: after its searches and profiles exist. */
function restoreSharedTimeline(input: TimelineLinkState | undefined) {
  if (!input) { applySharedTimelineLayout(null); return; }
  const state = validateTimelineLinkState(input);
  const map = currentTrackRefs();
  applySharedTimelineLayout(state.tracks ? sharedTrackOverlay(state.tracks, map) : null);
  if (state.window) {
    extendTimelineBase(state.window.start, state.window.end);
    setScrubberWindow(state.window.start, state.window.end);
  }
  if (state.follow !== undefined) vs.followPlayhead = state.follow;
  const focused = state.focused ? map.toId(state.focused) : null;
  if (focused) focusTrack(focused);
}

/** Replace the timeline profiles with the shared ones (none when the link has none).
 * Synchronous: profiles are sampled on demand, so there is nothing to rerun. */
function restoreSharedProfiles(input: ProfileLinkState | undefined): void {
  const state = input ? validateProfileLinkState(input) : undefined;
  for (const entry of state?.profiles ?? []) {
    for (const body of Object.values(entry.profile.bodies ?? {})) {
      if (!getUniverse()?.getBody(body)) throw new ViewStateError(`Profile context: body "${body}" is unavailable in this catalog.`);
    }
  }
  for (const item of configuredProfiles()) removeConfiguredItem(item.id);
  for (const entry of state?.profiles ?? []) {
    const item = createConfiguredProfile(entry.profile, entry.label);
    setConfiguredItemEnabled(item.id, entry.enabled);
    setConfiguredItemVisible(item.id, entry.visible);
  }
}

/** Copy a portable snapshot without changing the current address or history. */
export async function copyViewLink(): Promise<string> {
  const url = viewLink(captureViewState(), location.href);
  await navigator.clipboard.writeText(url);
  return url;
}

export async function restoreView(state: ViewerViewState, signal?: AbortSignal, opts: { preserveAbsent?: boolean } = {}): Promise<void> {
  const r = getRenderer();
  if (signal?.aborted) return;
  // Validate every measurement/reference before changing any scene state.
  if (state.measurements) {
    const shared = validateMeasurementLinkState(state.measurements);
    const universe = getUniverse();
    if (!universe) throw new ViewStateError('Measurement context: the catalog has no scene.');
    validateMeasurementReferences(shared, universe, state.time.kind === 'fixed' ? state.time.et : createViewerControl().getTime());
  }
  // Validate every optional envelope and scene reference before navigation.
  validateViewState(state);
  const eventState = state.events ? validateEventLinkState(state.events) : undefined;
  const profileState = state.profiles ? validateProfileLinkState(state.profiles) : undefined;
  const timelineState = state.timeline ? validateTimelineLinkState(state.timeline) : undefined;
  for (const bodies of [...(eventState?.queries.map(q => q.query.bodies) ?? []), ...(profileState?.profiles.map(p => p.profile.bodies ?? {}) ?? [])]) {
    for (const body of Object.values(bodies)) if (!getUniverse()?.getBody(body!)) throw new ViewStateError(`Analysis context: body "${body}" is unavailable in this catalog.`);
  }
  // Searches may take time; keep the encoded epoch paused while rebuilding.
  applyViewState(createViewerControl(), { ...state, playback: { ...state.playback, playing: false } }, { afterSeek: () => r?.renderFrame() });
  try {
    if (state.measurements !== undefined || !opts.preserveAbsent) restoreSharedMeasurements(state.measurements);
    if (state.profiles !== undefined || !opts.preserveAbsent) restoreSharedProfiles(profileState);
    if (state.events !== undefined || !opts.preserveAbsent) await restoreSharedEvents(eventState, signal);
  } finally {
    if (!signal?.aborted && getRenderer() === r) {
      applyViewState(createViewerControl(), state, { afterSeek: () => r?.renderFrame() });
      // Last: the seek above may have moved the window to follow the clock.
      if (timelineState !== undefined || !opts.preserveAbsent) restoreSharedTimeline(timelineState);
      r?.renderFrame();
    }
  }
}
