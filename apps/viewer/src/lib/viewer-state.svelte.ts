import type { ObservationPhotoInspection } from './observation-photos';
import type { ObservationSelection, SensorFrustumMode } from '@cosmolabe/three';
import { TimeController } from '@cosmolabe/three';
import { normalizeGridSettings, type GridSettings } from '@cosmolabe/control';
/**
 * Reactive viewer state — bridges UniverseRenderer ↔ Svelte reactivity.
 *
 * All reactive state lives in the exported `vs` object. Svelte 5 requires
 * that exported $state is either never reassigned, or wrapped in an object
 * whose properties are mutated. We use the latter.
 */
import {
  etToDate, geodeticToBodyFixed, navigationReference, resolveGeographicTarget, surfacePointTarget, surfaceViewPlacement, pointFrameRangeKm,
  withTerrainElevation, withoutTerrainCoverage, onShapeModel, describeNavigationTarget, compactTargetLabel, GeographicNavigationError, ViewpointError,
  resolveViewpoint, presetViewpoint, observationProjectionId,
  type TerrainDatum, type Universe, type PlaceIndex, type GeographicCoordinateInput, type SurfaceNavigationTarget, type SurfaceViewPreset,
  type ViewDirection, type ViewPreset, type ViewpointDefinition,
} from '@cosmolabe/core';
import type { BodyMesh, CameraFlightOutcome, FlightPath, ImageryLightingMode, InitialAssetsSummary, SurfacePoint, UniverseRenderer } from '@cosmolabe/three';
import {
  CameraModeName, rateLabel, coordinateDecimals, navigationShapeOf, terrainGroundRadius, dskRadialSurfaceKm, surfacePoseFromBodyFixed, zoomTowardSurfacePoint, frameSurfacePoint,
  bodyFixedToMeshLocal, SurfaceTerrainAnchor, SurfaceShapeAnchor, surfaceAttitude,
} from '@cosmolabe/three';
import * as THREE from 'three';
import { surfaceNavDebugEnabled, surfaceNavLog, surfaceNavSnapshot, describeTargetHeight } from './surface-nav-debug';
import { surfaceBasemapPreferenceKey, loadPrefs, savePrefs } from './persistence';
import { LoadProgress, type LoadPhase } from './load-progress';
import { windowFollowing, windowDuringPlayback } from './scrubber-math';
import { keepsChosenRange } from './timeline-range';
import { openTool, closeTool, isToolOpen, isPanelVisible, restorePanel, shell, isMinimized } from './shell.svelte';
import { workspaceNode } from './workspace.svelte';
import { faultIdentity, clearViewerFault, recordViewerFault, recordViewerLog, setViewerFault } from './viewer-log.svelte';
import { navigateToPlace, selectPlace, viewportPlace } from './places';
import { setCatalogActivities } from './analysis.svelte';
import { activityEvent } from './mission-activities';
import { catalogObjectRole, type CatalogObjectRole, type MissionActivity } from '@cosmolabe/core';
import { resettable } from './session.svelte';

// ── Exported types ──

export interface BodyEntry {
  name: string;
  visible: boolean;
  role: CatalogObjectRole;
  classification?: string;
  parentName?: string;
}

/**
 * The display layers `setDisplayOption` understands.
 *
 * A closed list, not a `string`, so the switch below can end in an exhaustive
 * `never` and a mistyped option becomes a compile error rather than a silent
 * no-op. `@cosmolabe/control`'s `LAYERS` is the same list on the pure side;
 * `__tests__/viewer-control.test.ts` pins the two together, since this is the
 * only workspace that can see both.
 */
export const DISPLAY_OPTIONS = [
  'trajectories',
  'labels',
  'grid',
  'axes',
  'sensors',
  'sensorLabels',
] as const;

export type DisplayOption = (typeof DISPLAY_OPTIONS)[number];

export function isDisplayOption(value: string): value is DisplayOption {
  return (DISPLAY_OPTIONS as readonly string[]).includes(value);
}

/** Events the app publishes, independent of which renderer is mounted. */
export interface ViewerEventMap {
  probe: Record<string, never>;
  places: Record<string, never>;
  measurements: Record<string, never>;
  geographic: Record<string, never>;
  instrument: string | null;
  events: Record<string, never>;
  bookmarks: Record<string, never>;
  surface: { body: string };
  unload: Record<string, never>;
  /** The selection changed; null when it cleared. */
  select: string | null;
  /** Scene time moved. */
  time: number;
  /** A scene finished loading; the payload is its object list. */
  load: readonly string[];
  /** The scene's initial models, textures and trails settled; its object list. */
  ready: readonly string[];
  /** Playback started, stopped or changed rate. */
  playback: { playing: boolean; rate: number };
  /** The scene's mission activities changed (catalog load or host update). */
  activities: number;
  /** The selected activity changed; null when none is selected. */
  activitySelect: string | null;
  /** The person navigated the camera, including between flights. */
  cameraInput: Record<string, never>;
  /** A camera flight ended, and how. */
  flightEnd: { id: number; target: string | null; path: FlightPath; outcome: CameraFlightOutcome };
}

/** Why the clock last moved: a host's `setTime`, the viewer (scrubber, keys, scripts), or playback. */
export type TimeChangeCause = 'host' | 'viewer' | 'playback';
let _hostTimeChange = false;
let _timeCause: TimeChangeCause = 'viewer';
/** The cause of the time change being notified right now. */
export function timeChangeCause(): TimeChangeCause { return _timeCause; }
/** Run a time change on a host's behalf, so its notification says so. */
export function asHostTimeChange<T>(fn: () => T): T {
  _hostTimeChange = true;
  try { return fn(); } finally { _hostTimeChange = false; }
}
let _lastPlayback: { playing: boolean; rate: number } | null = null;
function notifyPlayback(playing: boolean, rate: number) {
  if (_lastPlayback && _lastPlayback.playing === playing && _lastPlayback.rate === rate) return;
  _lastPlayback = { playing, rate };
  emit('playback', { playing, rate });
}

// ── Single reactive state object ──

export const vs = $state({
  // Time
  et: 0,
  rate: 60,
  playing: false,
  rateText: '1 min/s',
  timeText: '--',
  /** Increments on every animation frame so components that read live renderer
   *  state (e.g. bm.position which updates per-frame, not per-time-change) can
   *  trigger re-derivation by reading `vs.frameTick`. */
  frameTick: 0,

  // Camera
  cameraMode: CameraModeName.FREE_ORBIT as CameraModeName,
  trackedBodyName: null as string | null,
  lookAtBodyName: null as string | null,
  /** The flight playing — its destination (null for a viewpoint) and path — or null. */
  flight: null as { target: string | null; path: FlightPath } | null,

  // Scene
  bodies: [] as BodyEntry[],
  activities: [] as MissionActivity[],
  activityMetadataAvailable: false,
  kernelCount: 0,
  kernelRevision: 0,
  /** A streamed catalog's kernel buffer (#440), for the timeline; null otherwise. */
  kernelBuffer: null as KernelBufferSource | null,
  kernelBufferRevision: 0,
  kernelRequestedEt: null as number | null,
  /** Bumped when a streamed catalog's profile samples land (#440). */
  streamedProfileRevision: 0,
  /** Bumped when host-supplied mission state changes at any epoch. */
  missionStateRevision: 0,
  /** Throttled invalidation for profiles that sample the entire timeline window. */
  missionStateProfileRevision: 0,

  // Display
  showTrajectories: true,
  showLabels: true,
  showGrid: false,
  grid: normalizeGridSettings(),
  showAxes: false,
  showSensors: true,
  sensorFrustumMode: 'all' as SensorFrustumMode,
  showSensorLabels: true,
  showStats: false,
  imageryLightingMode: 'original' as ImageryLightingMode,
  lightingMode: 'natural' as 'natural' | 'shadow' | 'flood',
  terrainShadowMode: null as 'off' | 'low' | 'medium' | 'high' | null,

  // Scrubber
  scrubMin: 0,
  scrubMax: 0,
  scrubBaseMin: 0,
  scrubBaseMax: 0,
  /**
   * Whether the timeline window follows the playhead (#344). On by default and
   * for every new scene; a deliberate manual pan or zoom of the window turns it
   * off, and only Recenter (or a navigator Seek, which is navigation too) turns
   * it back on. Play and pause leave it alone.
   */
  followPlayhead: true,
  /** The named range last chosen, seconds; cleared by a manual zoom (#344). */
  rangeChoice: null as number | null,
  /** The base range is a mission's extent, not plain data coverage or a range grown by going outside it. */
  scrubBaseIsMission: false,

  // UI
  /** Scene graph is built — bodies exist, but their models and textures may not
   *  have arrived yet. Not the signal to reveal the scene with; see below. */
  sceneLoaded: false,
  /** The catalog's initial models, textures and trajectory caches have all
   *  loaded or failed. This is what the loading UI waits on, so nobody sees
   *  placeholder spheres, untextured globes, or spacecraft whose trail has not
   *  been computed yet, presented as a finished scene. */
  assetsReady: false,
  /** Outcome of the initial asset load — null until `assetsReady`. Failures are
   *  counted here rather than blocking readiness. */
  assetSummary: null as InitialAssetsSummary | null,
  loadingProgress: 0,
  loadingLabel: '',
  loadingDetail: '',
  /** Stage count beside the status (`9 / 21`); never truncated. */
  loadingCount: '',
  /** Measured figures beside the detail (`135.7 MB / 263.2 MB`); never truncated. */
  loadingFigures: '',
  showLoading: false,
  /** The catalog the load in flight is for — what the loading screen names. */
  loadingCatalog: '',
  /** The catalog whose scene is up, or null with no scene. Committed when the
   *  scene binds, so a load that fails part-way leaves the previous name. */
  catalogName: null as string | null,

  // Selected body (set on dblclick, cleared on dismiss)
  selectedBodyName: null as string | null,
  bodyInfoOpen: false,
  observationPhoto: null as ObservationPhotoInspection | null,
  observationPreview: null as ObservationSelection | null,
  observationHover: null as { observation: ObservationSelection; x: number; y: number } | null,
  selectedObservation: null as ObservationSelection | null,
  showObservations: true,
  observationOpacity: 1,
  showAllObservationTimes: false,
  observationImageMode: 'auto' as 'off' | 'auto' | 'all',
  observationRevision: 0,
  observationsAvailable: false,
  accumulateObservations: false,
  navigateMode: 'places' as 'places' | 'coordinates',
  places: null as PlaceIndex | null,
  selectedPlaceRef: null as string | null,
  placeBodies: [] as string[],
  hiddenPlaceLayers: [] as string[],
  excludedPlaceLayers: [] as string[],
  placeFailures: [] as string[],

  /** Point Probe mode (#127): the pointer previews the surface, a click pins it. */
  probeActive: false,
  /** The pinned probe point. Outlives probe mode; cleared on its own. */
  probePin: null as SurfacePoint | null,

  /** Caption over the viewport, from `displayNote`. Null when there is none. */
  note: null as string | null,

  /**
   * The sensor the Instrument view window shows (#192). The one source of
   * truth: the Display selector, the window's own selector and the commands
   * all write here, and the window pushes it to the renderer while it is on
   * screen. Kept across closing the window; a new scene starts from its own
   * first instrument.
   */
  instrumentSensor: null as string | null,

  /** Bodies currently identified in the 3D view by `highlightBodies`. */
  highlightedBodies: [] as string[],

  /**
   * The surface point the camera was last navigated to (#190) and pivots
   * about, for the view context: the target on the body, never the camera's
   * own position. Null once other navigation takes the camera.
   */
  surfaceTarget: null as SurfaceTargetInfo | null,
});
resettable(vs);

/** What the view context shows about a surface navigation target. */
export interface SurfaceTargetInfo {
  place?: { ref: string; name: string };
  bodyName: string;
  /** "18.4447° N, 77.4508° E", in the convention and precision it was named in. */
  coordinates: string;
  /**
   * The same place for the compact readout: at most 4 places (`wide`) or 2
   * (`narrow`), longitude as E/W of the prime meridian (`compactTargetLabel`).
   */
  label: { wide: { lat: string; lon: string }; narrow: { lat: string; lon: string } };
  /** How the coordinates were stated ("planetocentric, east-positive"), or the pick's source. */
  convention: string;
  /** Where the target's height came from. */
  surface: string;
  notes: string[];
  /** The semantic viewpoint the camera was placed by, when it was a preset. */
  viewpoint?: ViewpointDefinition;
}

// ── Renderer reference (not reactive — internal only) ──

let _renderer: UniverseRenderer | null = null;
let _universe: Universe | null = null;
/** Bodies this module pinned, so the next highlight unpins exactly those. */
let _highlightedBodies: readonly string[] = [];
let _unsubscribers: (() => void)[] = [];

// ── Utilities ──

const MAX_SAFE_ET = 7.5e9;

export function etToUtcString(etValue: number, milliseconds = false): string {
  if (!isFinite(etValue) || Math.abs(etValue) > MAX_SAFE_ET) {
    const years = etValue / 31556952;
    return `J2000 ${years >= 0 ? '+' : ''}${years.toFixed(1)} yr`;
  }
  // Round the displayed second: truncating a SPICE TDB/TT millisecond offset
  // can label an exact authored whole-second UTC epoch as the preceding second.
  const utc = etToDate(etValue);
  const date = milliseconds ? utc : new Date(Math.round(utc.getTime() / 1000) * 1000);
  return date.toISOString().replace('T', ' ').slice(0, milliseconds ? 23 : 19) + ' UTC';
}

export function etToShortDate(etValue: number): string {
  if (!isFinite(etValue) || Math.abs(etValue) > MAX_SAFE_ET) {
    const years = etValue / 31556952;
    const abs = Math.abs(years);
    if (abs >= 1e6) return years >= 0 ? '+\u221E' : '-\u221E';
    return `${years >= 0 ? '+' : ''}${years.toFixed(0)}yr`;
  }
  return etToDate(etValue).toISOString().slice(0, 10);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ── Setters (called from plain .ts files like loader.ts) ──

export function setSceneLoaded(v: boolean) { vs.sceneLoaded = v; }
export function setAssetsReady(v: boolean, summary: InitialAssetsSummary | null = null) {
  const became = v && !vs.assetsReady;
  vs.assetsReady = v;
  vs.assetSummary = summary;
  if (became) emit('ready', vs.bodies.map((b) => b.name));
}
/** Changes even when a replacement kernel set has the same file count. */
/** What the timeline reads from a streamed scene's kernel pool. */
export interface KernelBufferSource {
  buffer(start: number, end: number): readonly { start: number; end: number; state: 'ready' | 'loading' | 'absent' | 'failed' }[];
  /** Where the spacecraft named by `pointingOf` has no pointing. */
  attitudeGaps(start: number, end: number): readonly (readonly [number, number])[];
  readonly pointingOf?: string;
  /** Whether the playback pool can answer exactly at `et` (the clock may be shown there). */
  ready(et: number): boolean;
}

export function setKernelBuffer(source: KernelBufferSource | null) {
  vs.kernelBuffer = source;
  vs.kernelRequestedEt = null;
  vs.kernelBufferRevision++;
}

export function setKernelRequestedEt(et: number | null) {
  vs.kernelRequestedEt = et;
}

export function kernelBufferChanged() {
  vs.kernelBufferRevision++;
}

export function streamedProfilesChanged() {
  vs.streamedProfileRevision++;
}

export function setKernelCount(v: number) { vs.kernelCount = v; vs.kernelRevision++; }
export function selectBody(name: string | null, observation?: ObservationSelection, keepComparison = false, revealTime = true) {
  vs.observationPhoto = null;
  vs.selectedBodyName = name;
  _renderer?.setSelectedBody?.(name);
  const next = observation ?? (name ? _renderer?.describeObservation?.(name) ?? null : null);
  if (!keepComparison && (next?.name !== vs.selectedObservation?.name ||
      next?.exposure?.groupIndex !== vs.selectedObservation?.exposure?.groupIndex ||
      next?.exposure?.recordId !== vs.selectedObservation?.exposure?.recordId)) {
    _renderer?.endInstrumentImageComparison();
  }
  vs.selectedObservation = next;
  // A selected observation stays drawn outside its own window (they are
  // contextual otherwise); selecting anything else releases it.
  _renderer?.getObservationsVisualizer().setFocus(name ? [name] : []);
  _renderer?.getObservationsVisualizer().setSelection?.(vs.selectedObservation);
  if (revealTime && observation?.exposure) {
    const { et } = observation.exposure;
    if (et < vs.scrubMin || et > vs.scrubMax) {
      const half = (vs.scrubMax - vs.scrubMin) / 2;
      setScrubberWindow(et - half, et + half);
    }
  }
  emit('select', name);
}

/** Explicit inspection leaves navigation independent of panel visibility. */
export function openBodyInfo(name = vs.selectedBodyName ?? vs.trackedBodyName) {
  if (name && name !== vs.selectedBodyName) selectBody(name);
  vs.bodyInfoOpen = true;
  restorePanel('info');
}
export function closeBodyInfo() {
  vs.bodyInfoOpen = false;
  vs.observationPhoto = null;
  if (shell.activeSheet === 'info') shell.activeSheet = null;
}
/** The active tool owns the compact sheet. Otherwise prefer a pinned probe readout. */
export function effectiveCompactSheet() {
  if (shell.activeSheet !== null) return shell.activeSheet;
  if (vs.probePin && !isMinimized('probe')) return 'probe';
  if (vs.bodyInfoOpen && !isMinimized('info')) return 'info';
  return null;
}

export function bodyInfoVisible() {
  return vs.bodyInfoOpen && !isMinimized('info') && (shell.layout !== 'compact' || effectiveCompactSheet() === 'info');
}
export function toggleBodyInfo() {
  if (bodyInfoVisible()) closeBodyInfo();
  else if (vs.bodyInfoOpen) openBodyInfo(vs.selectedBodyName);
  else openBodyInfo();
}

/** Enter or leave Point Probe mode. Leaving keeps the pinned point. */
/** Pointer modes that cannot run alongside the probe; starting the probe ends them. */
const probeExclusive: Array<() => void> = [];

/**
 * Register a pointer mode the probe excludes (a pending measurement pick).
 * The mode, for its part, turns the probe off when it starts.
 */
export function excludeFromProbe(end: () => void) {
  probeExclusive.push(end);
}

/** Pointer modes an Event Finder site pick ends when it starts, registered by modes it cannot import (drawing). */
const sitePickExclusive: (() => void)[] = [];
export function excludeFromSitePick(end: () => void) {
  sitePickExclusive.push(end);
}
export function endSitePickExclusive() {
  for (const end of sitePickExclusive) end();
}

export function setProbeActive(active: boolean) {
  if (active) for (const end of probeExclusive) end();
  vs.probeActive = active;
  _renderer?.setPointProbeActive(active);
}

export function toggleProbe() {
  setProbeActive(!vs.probeActive);
}

/** Clear the pinned probe point without leaving probe mode. */
export function clearProbePin() {
  vs.probePin = null;
  _renderer?.setProbePin(null);
}
/**
 * Identify a set of bodies in the 3D view — the highlight channel event
 * selection drives.
 *
 * Built from the renderer's existing emphasis surfaces rather than a new one:
 * every highlighted body's label is pinned so it survives collision arbitration
 * and the self-size fade, with persistent trajectory emphasis independent of
 * selection and transient pointer hover. These operations
 * are idempotent and reversible, so the previous highlight is unpinned before
 * the next is applied and a host that never highlights sees no change at all.
 *
 * Pass an empty array to clear.
 */
export function highlightBodies(names: readonly string[]) {
  const next = names.filter((name) => hasBody(name));

  // Unpin only what this channel pinned. `clearPinnedLabels` would also drop
  // pins another feature set, and there is no way to ask which are whose.
  for (const name of _highlightedBodies) {
    if (!next.includes(name)) _renderer?.setLabelPinned(name, false);
  }
  for (const name of next) _renderer?.setLabelPinned(name, true);

  _highlightedBodies = next;
  vs.highlightedBodies = next;
}

export function setLoadingState(opts: { label?: string; detail?: string; count?: string; figures?: string; progress?: number; show?: boolean; catalog?: string }) {
  if (opts.catalog !== undefined) vs.loadingCatalog = opts.catalog;
  if (opts.label !== undefined) vs.loadingLabel = opts.label;
  if (opts.detail !== undefined) vs.loadingDetail = opts.detail;
  if (opts.count !== undefined) vs.loadingCount = opts.count;
  if (opts.figures !== undefined) vs.loadingFigures = opts.figures;
  if (opts.progress !== undefined) vs.loadingProgress = opts.progress;
  if (opts.show !== undefined) vs.showLoading = opts.show;
}

// ── App-level events ──
//
// Subscriptions live here rather than on the renderer's own bus because a
// renderer is not durable: `loadDemo` builds a new `UniverseRenderer` for every
// catalog. A host that subscribed to the previous one would keep receiving
// events from a scene that is no longer on screen — and, worse, silently stop
// receiving them from the one that is.

const _eventListeners = new Map<string, Set<(data: never) => void>>();

export function onViewerEvent<K extends keyof ViewerEventMap>(
  event: K,
  cb: (data: ViewerEventMap[K]) => void,
): () => void {
  let set = _eventListeners.get(event);
  if (!set) {
    set = new Set();
    _eventListeners.set(event, set);
  }
  set.add(cb as (data: never) => void);
  return () => void set.delete(cb as (data: never) => void);
}

export function emit<K extends keyof ViewerEventMap>(event: K, data: ViewerEventMap[K]) {
  for (const cb of _eventListeners.get(event) ?? []) {
    try {
      (cb as (d: ViewerEventMap[K]) => void)(data);
    } catch (err) {
      console.error(`[Cosmolabe] viewer event handler error for '${event}':`, err);
    }
  }
}

// ── Load progress ──
//
// One bar for the whole load, from the first kernel byte to the last texture.
// It used to be two: the kernel phase ran 0→100 and hid itself, then the asset
// phase started over at 0, so the same load appeared to happen twice. The
// arithmetic — phase weighting, and the monotonic clamp that keeps the bar from
// walking backwards — lives in `load-progress.ts`, where it is unit-tested.

const loadProgress = new LoadProgress();

/**
 * Start a load: shows the bar at zero and fixes the phase weights for it.
 * `catalog` names what is being loaded; leaving it out keeps the name the load
 * already had, for the second call once the kernel byte total is known.
 */
export function beginLoad(label: string, opts: { kernelBytes?: number; catalog?: string } = {}) {
  loadProgress.begin(opts);
  if (opts.catalog !== undefined) vs.loadingCatalog = opts.catalog;
  vs.loadingProgress = loadProgress.value;
  vs.loadingLabel = label;
  vs.loadingDetail = '';
  vs.loadingCount = '';
  vs.loadingFigures = '';
  vs.showLoading = true;
}

/** Report one phase's own 0-1 progress; the bar shows the weighted total. */
export function setPhaseProgress(
  phase: LoadPhase,
  fraction: number,
  opts: { label?: string; detail?: string; count?: string; figures?: string } = {},
) {
  vs.loadingProgress = loadProgress.set(phase, fraction);
  if (opts.label !== undefined) vs.loadingLabel = opts.label;
  if (opts.detail !== undefined) vs.loadingDetail = opts.detail;
  if (opts.count !== undefined) vs.loadingCount = opts.count;
  if (opts.figures !== undefined) vs.loadingFigures = opts.figures;
  vs.showLoading = true;
}

/** Load finished (or gave up) — hide the bar. */
export function endLoad() {
  loadProgress.finish();
  vs.loadingProgress = loadProgress.value;
  vs.loadingDetail = '';
  vs.loadingCount = '';
  vs.loadingFigures = '';
  vs.showLoading = false;
}

// ── Internal sync helpers ──

function initScrubberRange() {
  if (!_universe) return;
  const extent = _universe.getTimelineExtent(), range = extent && [extent.start, extent.end];
  let min: number, max: number;
  if (range) {
    const span = range[1] - range[0];
    // Pad by 10 % of the span, but never less than 5 s (so short missions like
    // Ingenuity Flight 1 — 39 s — don't get drowned in a 1-day scrubber window)
    // and never more than 1 day (so multi-decade ephemerides don't add a decade).
    const pad = Math.max(5, Math.min(span * 0.1, 86400));
    min = range[0] - pad;
    max = range[1] + pad;
  } else {
    const oneYear = 31556952;
    min = vs.et - oneYear;
    max = vs.et + oneYear;
  }
  vs.scrubMin = min;
  vs.scrubMax = max;
  vs.scrubBaseMin = min;
  vs.scrubBaseMax = max;
  vs.followPlayhead = true;
  vs.scrubBaseIsMission = !!extent && extent.source !== 'coverage';
}

function syncTimeState() {
  if (!_renderer) return;
  const tc = _renderer.timeController;
  vs.et = tc.et;
  vs.rate = tc.rate;
  vs.playing = tc.playing;
  vs.rateText = rateLabel(tc.rate);
  vs.timeText = etToUtcString(tc.et);
  notifyPlayback(tc.playing, tc.rate);
}

function syncPlaceSelection(tracked: string | null | undefined) {
  const selected = vs.selectedPlaceRef ? vs.places?.byRef.get(vs.selectedPlaceRef) : null;
  if (selected && tracked && selected.layer.body !== tracked) {
    vs.selectedPlaceRef = null;
    if (_renderer) _renderer.placeNames.selectedRef = null;
  }
}

function syncCameraState() {
  syncPlaceSelection(_renderer?.cameraController.focusBody?.body.name);
  if (!_renderer) return;
  const cc = _renderer.cameraController;
  if (vs.surfaceTarget && (!cc.surfaceNavigating || (cc.focusBody && cc.focusBody.body.name !== vs.surfaceTarget.bodyName))) clearSurfaceTargetPresentation();
  vs.cameraMode = cc.mode;
  vs.trackedBodyName = cc.focusBody?.body.name ?? null;
  vs.lookAtBodyName = cc.lookAtBody?.body.name ?? null;
  syncFlightState();
}

/** Mirror the controller's flight into `vs.flight`, writing only on a change. */
function syncFlightState() {
  const flight = _renderer?.cameraController.flight ?? null;
  const target = flight ? vs.surfaceTarget?.place?.name ?? flight.destination?.body.name ?? null : undefined;
  const current = vs.flight;
  if (!flight) {
    if (current !== null) vs.flight = null;
  } else if (current === null || current.target !== target || current.path !== flight.path) {
    vs.flight = { target: target ?? null, path: flight.path };
  }
}

// ── Renderer binding ──

/**
 * Canvas-relative boxes of the shell chrome marked `data-scene-occluder`
 * (floating panels, rail, timeline, view context), so scene annotations are
 * placed where they can be seen. Cached briefly: it is read every frame while
 * a callout is up, and chrome moves only on drag or resize.
 */
function sceneOccluderRects(canvas: () => HTMLCanvasElement): () => Array<{ x0: number; y0: number; x1: number; y1: number }> {
  let cached: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  let cachedAt = -Infinity;
  return () => {
    const now = performance.now();
    if (now - cachedAt < 250) return cached;
    cachedAt = now;
    const origin = canvas().getBoundingClientRect();
    cached = [...workspaceNode().querySelectorAll<HTMLElement>('[data-scene-occluder]')]
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0)
      .map((rect) => ({
        x0: rect.left - origin.left,
        y0: rect.top - origin.top,
        x1: rect.right - origin.left,
        y1: rect.bottom - origin.top,
      }));
    return cached;
  };
}

/** Counts scenes bound; see `sceneId`. */
let _sceneId = 0;
/**
 * Which scene is bound: changes with every `bindRenderer`, a reload of the
 * same catalog included, so IDs read from one scene are not taken for
 * another's.
 */
export function sceneId(): number { return _sceneId; }

export function bindRenderer(renderer: UniverseRenderer, universe: Universe) {
  unbindRenderer();
  _sceneId++;
  _renderer = renderer;
  _universe = universe;
  vs.observationsAvailable = renderer.hasObservations;
  vs.observationRevision++;
  _unsubscribers.push(renderer.events.on('observations:changed', ({ removed, updated }) => {
    if (vs.selectedObservation && removed.includes(vs.selectedObservation.name)) selectBody(null);
    const selected = vs.selectedObservation;
    if (selected && updated.includes(selected.name)) {
      const next = renderer.getObservationIntervals(-Infinity, Infinity, new Set())
        .find(interval => interval.observation?.name === selected.name &&
          interval.observation?.exposure?.groupIndex === selected.exposure?.groupIndex)?.observation;
      if (next) selectBody(next.name, next, true, false);
    }
    const changed = [...removed, ...updated];
    if (vs.observationPreview && changed.includes(vs.observationPreview.name)) previewObservationSelection(null);
    if (vs.observationHover && changed.includes(vs.observationHover.observation.name)) vs.observationHover = null;
    vs.observationsAvailable = renderer.hasObservations;
    vs.observationRevision++;
    const bounds = renderer.getObservationIntervals(-Infinity, Infinity, new Set()).reduce(
      ([min, max], interval) => [Math.min(min!, interval.startEt), Math.max(max!, interval.endEt)], [Infinity, -Infinity],
    );
    extendTimelineBase(bounds[0]!, bounds[1]!);
  }));
  renderer.cameraController.onCameraInput = () => emit('cameraInput', {});
  renderer.cameraController.onFlightEnd = (flight, outcome) =>
    emit('flightEnd', { id: flight.id, target: flight.destination?.body.name ?? null, path: flight.path, outcome });
  if (universe.activities) _unsubscribers.push(universe.activities.subscribe(() => syncActivities(universe)));
  vs.catalogName = vs.loadingCatalog || null;
  const syncPlaces = () => {
    vs.places = renderer.placeNames?.index ?? null;
    vs.placeBodies = [...(renderer.placeNames?.bodies ?? [])];
    if (vs.selectedPlaceRef && !vs.places?.byRef.has(vs.selectedPlaceRef)) selectPlace(null);
    if (vs.surfaceTarget?.place && !vs.places?.byRef.has(vs.surfaceTarget.place.ref)) releaseSurfaceTarget();
    vs.placeFailures = universe.geographicLayers?.loads.flatMap(load => load.status === 'error' ? load.diagnostics.map(d => `${load.id}: ${d.message}`) : []) ?? [];
  };
  syncPlaces();
  _unsubscribers.push(universe.events.on('geographic:changed', syncPlaces));
  // Other features are Surface layers' (geographic-layers.svelte.ts).
  vs.observationHover = null;
  _unsubscribers.push(renderer.events.on('observation:hover', hit => { vs.observationHover = hit; }));
  _unsubscribers.push(renderer.events.on('geographic:click', ref => {
    const place = viewportPlace(ref);
    if (place) selectPlace(place);
  }));
  _unsubscribers.push(renderer.events.on('geographic:dblclick', ref => {
    const place = viewportPlace(ref);
    if (place) navigateToPlace(place, 'fly', { source: 'viewport-dblclick' });
  }));
  renderer.setScreenOccluders?.(sceneOccluderRects(() => renderer.renderer.domElement));

  // A pinned point belongs to the scene it was probed in; the mode carries over.
  vs.probePin = null;
  renderer.setPointProbeActive(vs.probeActive);
  _unsubscribers.push(renderer.events.on('probe:pin', (point) => { vs.probePin = point; emit('probe', {}); }));
  // An instrument belongs to the scene it was chosen in.
  vs.instrumentSensor = null;

  // The Instrument view window is the viewer's presentation of the renderer's
  // instrument view, so a sensor chosen anywhere else — a script, the console —
  // shows in the window, and clearing it closes the window.
  _unsubscribers.push(renderer.events.on('instrument:sensor', ({ sensor }) => {
    emit('instrument', sensor);

    if (sensor == null) {
      closeTool('instrument');
    } else if (sensor !== vs.instrumentSensor || !isToolOpen('instrument')) {
      vs.instrumentSensor = sensor;
      openTool('instrument');
    }
  }));

  // Restore persisted display preferences
  const prefs = loadPrefs();
  if (Object.keys(prefs.surfaceBasemaps ?? {}).length || Object.keys(prefs.surfaceInterpolation ?? {}).length) {
    for (const body of universe.getAllBodies()) {
      const mesh = renderer.getBodyMesh(body.name);
      if (!mesh?.surfaceBasemaps) continue;
      const key = surfaceBasemapPreferenceKey(mesh);
      const choice = prefs.surfaceBasemaps?.[key];
      if (choice === null || typeof choice === 'string') mesh.setSurfaceBasemap(choice);
      for (const { id } of mesh.surfaceBasemaps.choices) {
        const interpolation = prefs.surfaceInterpolation?.[key]?.[id];
        if (interpolation === 'nearest' || interpolation === 'smooth') mesh.setImageryLayerInterpolation(id, interpolation);
      }
    }
  }
  vs.showTrajectories = prefs.showTrajectories;
  vs.showLabels = prefs.showLabels;
  vs.showGrid = prefs.showGrid;
  vs.grid = prefs.grid;
  vs.showAxes = prefs.showAxes;
  vs.showObservations = true;
  vs.observationOpacity = 1;
  vs.showAllObservationTimes = false;
  vs.observationImageMode = 'auto';
  vs.accumulateObservations = false;
  const frustumMode = prefs.sensorFrustumMode;
  vs.sensorFrustumMode = frustumMode === 'auto' || frustumMode === 'all' || frustumMode === 'off'
    ? frustumMode : !prefs.showSensors ? 'off' : renderer.hasObservations ? 'auto' : 'all';
  vs.showSensors = vs.sensorFrustumMode !== 'off';
  vs.showSensorLabels = prefs.showSensorLabels;
  vs.imageryLightingMode = 'original';
  vs.lightingMode = prefs.lightingMode;
  vs.terrainShadowMode = prefs.terrainShadowMode;
  renderer.setTrajectoriesVisible(prefs.showTrajectories);
  renderer.setLabelsVisible(prefs.showLabels);
  renderer.setGridSettings(prefs.grid);
  renderer.showBodyGrid(prefs.showGrid);
  renderer.showBodyAxes(prefs.showAxes);
  renderer.setSensorLabelsVisible(prefs.showSensorLabels);
  if (renderer.setSensorFrustumMode) renderer.setSensorFrustumMode(vs.sensorFrustumMode);
  else renderer.setSensorsVisible(vs.showSensors);
  renderer.setLightingMode(prefs.lightingMode);
  renderer.setTerrainShadowMode(prefs.terrainShadowMode);
  // Not re-saved: this is restoring what was saved, not a new choice.
  if (prefs.fov !== 60) setFov(prefs.fov, { persist: false });

  // Initial-asset gate — the tail of the same load the kernel phase started, so
  // it reports into the one bar rather than opening a second one. The renderer
  // starts its models, textures and trajectory caches during construction and
  // says when that set has settled; until then the loading UI stays up
  // (App.svelte gates on this, not on `sceneLoaded`) rather than showing a scene
  // of placeholder spheres. Bound here, before the loader finishes wiring the
  // scene, so no `assets:ready` can be missed.
  vs.assetsReady = false;
  vs.assetSummary = null;
  setPhaseProgress('assets', 0, { label: 'Loading models and textures', detail: '', count: '', figures: '' });
  _unsubscribers.push(renderer.events.on('assets:progress', (p) => {
    if (vs.assetsReady) return; // A late asset can finish after the initial deadline.
    // `total` still grows as nested assets are discovered, so this is a floor on
    // real progress, not a countdown — which is why setPhaseProgress clamps the
    // bar monotonic and nothing here claims 100% before 'assets:ready'.
    setPhaseProgress('assets', p.total > 0 ? p.settled / p.total : 0, {
      count: p.total > 0 ? `${p.settled} / ${p.total}` : '',
    });
  }));
  _unsubscribers.push(renderer.events.on('assets:ready', (summary) => {
    setAssetsReady(true, summary);
    endLoad();
    if (summary.failed > 0 || summary.timedOut) {
      console.warn(
        `[Cosmolabe] Initial assets settled with ${summary.failed} failure(s)` +
          `${summary.timedOut ? ` and ${summary.stillPending.length} still pending at the deadline` : ''}:`,
        summary.failures,
      );
    }
    for (const [index, failure] of summary.failures.entries()) {
      const detail = `${failure.owner} · ${failure.role}: ${failure.reason} (${failure.url})`;
      if (index === 0) recordViewerFault('Asset load', detail);
      else recordViewerLog('error', 'Asset load', detail, { showStatus: false });
    }
    if (summary.timedOut) {
      recordViewerLog('warning', 'Asset load', `${summary.stillPending.length} asset(s) were still pending at the initial load deadline.`);
    }
  }));
  // A renderer whose assets settled before this binding (an all-analytical
  // catalog with nothing to fetch) has already emitted; take the summary it kept.
  if (renderer.initialAssetsSummary) {
    setAssetsReady(true, renderer.initialAssetsSummary);
    endLoad();
  }

  _lastPlayback = null;
  const unsub = renderer.timeController.onTimeChange((newEt: number) => {
    vs.et = newEt;
    vs.timeText = etToUtcString(newEt);
    vs.playing = renderer.timeController.playing;
    vs.rate = renderer.timeController.rate;
    vs.rateText = rateLabel(renderer.timeController.rate);
    _timeCause = _hostTimeChange ? 'host' : renderer.timeController.playing ? 'playback' : 'viewer';
    if (_timeCause === 'playback') followClock(newEt);
    notifyPlayback(vs.playing, vs.rate);
    emit('time', newEt);
    _timeCause = 'viewer';
  });
  _unsubscribers.push(unsub);

  // Drive a per-frame tick so components that depend on live renderer state
  // (e.g. body mesh positions) can re-derive once per render, even while
  // playback is paused.
  let rafId = 0;
  const tick = () => {
    vs.frameTick++;
    // The controller changes what it tracks on its own between calls — a
    // crane queued behind a fly-to or the Z / C keys let go, a flight lands or
    // is stopped by a drag — and says nothing. A flight names its destination
    // from the start (`focusBody`), so the HUD does not read the previous body
    // for the length of the flight.
    const cc = renderer.cameraController;
    const frameFault = cc.frameFault;
    if (frameFault) setViewerFault('Camera frame', faultIdentity(frameFault.frameId, frameFault.reason), frameFault.message);
    else clearViewerFault('Camera frame');
    const focus = cc.focusBody?.body.name ?? null;
    if (vs.trackedBodyName !== focus) {
      vs.trackedBodyName = focus;
      syncPlaceSelection(focus);
    }
    if (vs.surfaceTarget && !cc.surfaceNavigating) clearSurfaceTargetPresentation();
    if (_terrainAnchor && vs.frameTick % 15 === 0) refineAnchoredTerrain();
    if (vs.frameTick % 30 === 0 && surfaceNavDebugEnabled()) logSurfaceNavTick();
    // A right-drag free look ends a look-at from inside the controller.
    const aim = cc.lookAtBody?.body.name ?? null;
    if (vs.lookAtBodyName !== aim) vs.lookAtBodyName = aim;
    syncFlightState();
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
  _unsubscribers.push(() => cancelAnimationFrame(rafId));

  syncTimeState();
  syncCameraState();
  initScrubberRange();
}

export function unbindRenderer() {
  vs.activities = [];
  vs.observationsAvailable = false;
  vs.observationHover = null;
  vs.observationPreview = null;
  vs.activityMetadataAvailable = false;
  setCatalogActivities([]);
  for (const unsub of _unsubscribers) unsub();
  _unsubscribers = [];
  if (_renderer) {
    _renderer.cameraController.onFlightEnd = null;
    _renderer.cameraController.onCameraInput = null;
  }
  _renderer = null;
  _universe = null;
  closeBodyInfo();
  if (vs.selectedBodyName !== null) selectBody(null);
  vs.probePin = null;
  vs.instrumentSensor = null;
  vs.note = null;
  vs.surfaceTarget = null;
  _terrainAnchor = null;
  vs.places = null;
  vs.selectedPlaceRef = null;
  vs.placeBodies = [];
  vs.hiddenPlaceLayers = [];
  vs.excludedPlaceLayers = [];
  vs.placeFailures = [];
  // The pins went with the renderer; keeping the names would unpin bodies in
  // the *next* scene that this one never highlighted.
  _highlightedBodies = [];
  vs.highlightedBodies = [];
  // With the renderer gone there is no scene, whatever the last one reached —
  // a load that tears the old scene down and then fails must not hand the
  // viewer chrome an empty canvas as though it were a finished scene.
  vs.catalogName = null;
  vs.sceneLoaded = false;
  vs.assetsReady = false;
  vs.assetSummary = null;
  emit('unload', {});
}

/**
 * Palette command: open the Instrument view window, or step to the next sensor
 * once it is on screen. Wraps around. The `I` shortcut only opens/raises.
 */
export function showNextInstrument() {
  if (!isPanelVisible('instrument')) {
    openTool('instrument');
    return;
  }
  const sensors = _renderer?.getSensorNames() ?? [];
  if (sensors.length === 0) return;
  const idx = vs.instrumentSensor ? sensors.indexOf(vs.instrumentSensor) : -1;
  vs.instrumentSensor = sensors[(idx + 1) % sensors.length];
  _renderer?.setInstrumentView(vs.instrumentSensor);
  openTool('instrument'); // raise it, so the change is seen
}

/** Browser and timeline hover share the renderer preview without changing selection. */
export function previewObservationSelection(selection: ObservationSelection | null): void {
  vs.observationPreview = selection;
  _renderer?.previewObservation(selection);
  const layer = _renderer?.observationProjections;
  if (layer) layer.highlighted = selection?.exposure?.recordId
    ? observationProjectionId(selection.name, selection.exposure.recordId) : null;
}

export function getRenderer(): UniverseRenderer | null {
  return _renderer;
}

/** The scene's universe, or null with no scene. */
export function getSceneUniverse(): Universe | null {
  return _universe;
}

// ── Commands ──

export function comparisonExposure(selection: ObservationSelection | null | undefined) {
  const exposure = selection?.exposure;
  if (!selection?.sensor || !exposure?.recordId || exposure.shutterEnabled === false ||
      !exposure.previewImage || !/^https?:\/\//i.test(exposure.previewImage)) return undefined;
  return _renderer?.getObservation(selection.name)?.groups.find(group =>
    group.recordId === exposure.recordId && group.image && group.exposureEt !== undefined &&
    (group.image.provenance ?? 'observed') === 'observed');
}

/** Opening the archived photo leaves the epoch, camera and same-record comparison in place. */
export function inspectObservationPhoto(selection: ObservationSelection | null, photo?: ObservationPhotoInspection): void {
  if (selection) selectBody(selection.name, selection, false, false);
  vs.observationPhoto = photo ?? null;
  openBodyInfo(selection?.name ?? vs.selectedBodyName);
}

export function compareObservationExposure(selection: ObservationSelection): void {
  const group = comparisonExposure(selection);
  if (!group?.recordId || !_renderer?.setInstrumentImageComparison(selection.name, group.recordId)) {
    throw new Error('This exposure comparison is unavailable.');
  }
  // Update the archive selection without ending the comparison we just opened.
  selectBody(selection.name, selection, true);
  openBodyInfo(selection.name);
  keepPlayheadInWindow(_renderer.timeController.et);
  openTool('instrument');
}

/**
 * Select an observation interval's record without moving the clock or the
 * window (#344): what a timeline bar click does. A plain interval has no
 * record to select; seeking to it is the navigator's.
 */
export function selectObservationInterval(interval: import('@cosmolabe/three').TimeInterval): void {
  const selection = interval.observation;
  if (!selection) return;
  selectBody(selection.name, selection, false, false);
  if (selection.exposure?.previewImage) openBodyInfo(selection.name);
}

export function inspectObservationInterval(interval: import('@cosmolabe/three').TimeInterval, opts?: {
  et?: number; openInspector?: boolean;
}): void {
  if (!interval.observation) { setTime(interval.startEt); return; }
  const selection = interval.observation;
  if (_renderer?.timeController.playing) togglePlay();
  selectBody(selection.name, selection);
  if (opts?.openInspector !== false && selection.exposure?.previewImage) openBodyInfo(selection.name);
  setTime(opts?.et ?? selection.exposure?.et ?? interval.startEt);
  if (!selection.exposure && interval.endEt > interval.startEt) {
    const padding = (interval.endEt - interval.startEt) * 0.06;
    setScrubberWindow(interval.startEt - padding, interval.endEt + padding);
  }
}

export function togglePlay() {
  if (!_renderer) return;
  _renderer.timeController.toggle();
  syncTimeState();
}

/**
 * Direction and speed, one operation for the R and arrow keys, the command
 * palette and the speed menu (#344 Dec 29): each keeps the clock playing or
 * paused as it was, the current epoch, and (for direction) the magnitude;
 * a speed step keeps the direction. None ever starts or stops playback.
 */
export function setDirection(sign: 1 | -1) {
  if (!_renderer) return;
  const tc = _renderer.timeController;
  const magnitude = Math.abs(tc.rate) || 1;
  if ((tc.rate < 0 ? -1 : 1) === sign && tc.rate !== 0) return;
  tc.setRate(sign * magnitude);
  syncTimeState();
}

export function reverse() {
  if (!_renderer) return;
  setDirection(_renderer.timeController.rate < 0 ? 1 : -1);
}

/** The next speed up (dir 1) or down (dir -1) from `rate`, same direction. */
export function speedStep(rate: number, dir: 1 | -1, tiers: readonly number[]): number {
  const speeds = tiers.filter(r => r > 0);
  const sign = rate < 0 ? -1 : 1, magnitude = Math.abs(rate);
  let i = speeds.findIndex(s => s >= magnitude - 1e-9);
  if (i < 0) i = speeds.length - 1;
  const exact = Math.abs(speeds[i]! - magnitude) <= 1e-9;
  const next = dir > 0 ? (exact ? Math.min(i + 1, speeds.length - 1) : i) : Math.max(i - 1, 0);
  return sign * speeds[next]!;
}

export function stepForward() {
  if (!_renderer) return;
  _renderer.timeController.stepForward();
  seekedTo(_renderer.timeController.requestedEt);
}

export function stepBackward() {
  if (!_renderer) return;
  _renderer.timeController.stepBackward();
  seekedTo(_renderer.timeController.requestedEt);
}

export function faster() {
  if (!_renderer) return;
  const tc = _renderer.timeController;
  tc.setRate(speedStep(tc.rate, 1, TimeController.rateTiers));
  syncTimeState();
}

export function slower() {
  if (!_renderer) return;
  const tc = _renderer.timeController;
  tc.setRate(speedStep(tc.rate, -1, TimeController.rateTiers));
  syncTimeState();
}

/**
 * Jump the playhead to `newEt`. The timeline keeps its zoom — it slides to
 * bring the new time into view if needed — and is rebuilt only when the new
 * time falls outside its range altogether.
 *
 * From the viewer (a click, a key, the navigator, a script) this is a
 * deliberate seek; inside `asHostTimeChange` it is an incoming clock update
 * from the host, which respects a detached window (see Follow below).
 */
export function setTime(newEt: number) {
  if (!_renderer) return;
  _renderer.timeController.setTime(newEt);
  if (_hostTimeChange) followClock(newEt);
  else seekedTo(newEt);
}

/**
 * Move the timeline window to show `et` when it has left it — after a seek,
 * and as playback runs off either end, so the timeline and the profiles
 * sampled across it describe the time being shown.
 */
// ── Follow playhead (#344) ──
//
// One policy for the timeline window, by why it or the clock moved:
//
// - Deliberate viewport navigation (pan, wheel zoom, minimap drag, any fit,
//   cluster zoom) detaches the window from the playhead:
//   `detachTimelineFollow`.
// - A deliberate seek (scrubber, step keys, Seek, an activity or event jump,
//   `setTime` from the viewer or a script) means you are watching the
//   playhead: Follow comes back on and the window brings it into view
//   (`seekedTo`). So do a named range, Mission and Recenter.
// - Clock updates nobody asked the timeline for — playback ticks and a
//   host's `setTime` — move the window only while Follow is on
//   (`followClock`). Play and pause change nothing.

/** A deliberate seek: follow again and bring the playhead into view. */
function seekedTo(et: number) {
  vs.followPlayhead = true;
  keepPlayheadInWindow(et);
}

/**
 * An incoming clock update (playback, a host): the window follows the
 * playhead only while Follow is on. Detached, it stays where the user put it;
 * a time beyond the whole navigable range still extends that range, so the
 * playhead stays reachable.
 */
let lastFollowEt: number | null = null;
function followClock(et: number) {
  const direction: 1 | -1 = lastFollowEt == null ? (vs.rate < 0 ? -1 : 1) : et >= lastFollowEt ? 1 : -1;
  lastFollowEt = et;
  if (vs.followPlayhead) slideWithPlayhead(et, direction);
  else if (et < vs.scrubBaseMin || et > vs.scrubBaseMax) extendTimelineBase(et, et);
}

/** Playback with Follow on: slide at the leading edge, never jump to center. */
function slideWithPlayhead(et: number, direction: 1 | -1) {
  const next = windowDuringPlayback(et, { min: vs.scrubMin, max: vs.scrubMax }, { min: vs.scrubBaseMin, max: vs.scrubBaseMax }, direction);
  if (!next) return keepPlayheadInWindow(et);
  if (next.min !== vs.scrubMin) {
    vs.scrubMin = next.min;
    vs.scrubMax = next.max;
  }
}

function keepPlayheadInWindow(et: number) {
  if (et >= vs.scrubMin && et <= vs.scrubMax) return;
  const next = windowFollowing(
    et,
    { min: vs.scrubMin, max: vs.scrubMax },
    { min: vs.scrubBaseMin, max: vs.scrubBaseMax },
  );
  if (!next) {
    initScrubberRange();
    // A time outside everything the scene's data spans (a host following a
    // live feed, an activity beyond the trajectories) extends the timeline to
    // it rather than leaving the playhead off the end.
    extendTimelineBase(et, et);
    return;
  }
  vs.scrubMin = next.min;
  vs.scrubMax = next.max;
}

/**
 * Set the playback rate.
 *
 * `syncTimeState()` is not optional here: `TimeController.setRate` notifies
 * nothing, so without it the rate pill keeps showing the old value while the
 * clock runs at the new one. Same for `setPlaying` below and `pause()`.
 */
export function setTimeRate(rate: number) {
  if (!_renderer) return;
  _renderer.timeController.setRate(rate);
  syncTimeState();
}

export function setPlaying(on: boolean) {
  if (!_renderer) return;
  const tc = _renderer.timeController;
  if (on) tc.play();
  else tc.pause();
  syncTimeState();
}

/**
 * Advance scene time by exactly `seconds`, whatever the clock is doing.
 *
 * The deterministic counterpart to a wall-clock wait: `step` notifies, so the
 * whole scene follows, and the amount does not depend on how long a frame took.
 */
export function runTo(seconds: number) {
  if (!_renderer) return;
  _renderer.timeController.step(seconds);
  syncTimeState();
}

export function scrubTo(fraction: number) {
  return scrubToEt(vs.scrubMin + fraction * (vs.scrubMax - vs.scrubMin));
}

/**
 * The one scrub path, by time (#344): the transport and the overview's
 * playhead grip both seek through it, so a streamed scene holds the clock
 * and shows the requested time the same way, and `cancelScrub` withdraws
 * either. Returns the requested time.
 */
export function scrubToEt(newEt: number) {
  if (!_renderer) return;
  const clock = _renderer.timeController;
  clock.setTime(Math.max(vs.scrubBaseMin, Math.min(vs.scrubBaseMax, newEt)));
  // Scrubbing is a deliberate seek inside the window: Follow comes back on.
  vs.followPlayhead = true;
  return clock.requestedEt;
}

/**
 * A deliberate jump to `et` (an overview event, #344): when `et` is outside
 * the detail window, the window moves to it, same span, centered; then the
 * clock seeks there. Follow is left exactly as it was (Aaron's choice on
 * Dec 24): only this jump moves the window, and playback or scrubbing
 * afterwards does not start following. Returns the requested time.
 */
export function jumpToEt(newEt: number) {
  const et = Math.max(vs.scrubBaseMin, Math.min(vs.scrubBaseMax, newEt));
  if (vs.scrubMax > vs.scrubMin && (et < vs.scrubMin || et > vs.scrubMax)) {
    const half = (vs.scrubMax - vs.scrubMin) / 2;
    const follow = vs.followPlayhead;
    setScrubberWindow(et - half, et + half);
    vs.followPlayhead = follow;
  }
  if (!_renderer) return undefined;
  const clock = _renderer.timeController;
  clock.setTime(et);
  return clock.requestedEt;
}

export function cancelScrub(requestedEt: number | undefined) {
  const clock = _renderer?.timeController;
  if (clock?.holding && clock.requestedEt === requestedEt) clock.setTime(clock.et);
}

/** The narrowest timeline window, in seconds: commands and faults are read at second scale. */
export const MIN_WINDOW_SECONDS = 2;

/**
 * Zoom the timeline window by one step about `anchorEt` — the pointer, when
 * the gesture has one — or the playhead.
 */
export function zoomScrubber(zoomIn: boolean, anchorEt: number = vs.et) {
  return zoomScrubberBy(zoomIn ? 0.8 : 1.25, anchorEt);
}

/**
 * Scale the timeline window by `factor` (< 1 zooms in) about `anchorEt`,
 * keeping the anchor's place in the window — a smooth gesture's many small
 * steps add up to one steady zoom. Clamped to the narrowest window and the
 * base range; false when the window did not change.
 */
export function zoomScrubberBy(factor: number, anchorEt: number = vs.et): boolean {
  if (!(factor > 0) || factor === 1) return false;
  const MIN_RANGE = MIN_WINDOW_SECONDS;
  const span = vs.scrubMax - vs.scrubMin;
  // Clamp anchor to the current view so playback drift doesn't blow up the range
  const anchor = Math.max(vs.scrubMin, Math.min(vs.scrubMax, anchorEt));
  const at = span > 0 ? (anchor - vs.scrubMin) / span : 0.5;
  const baseSpan = vs.scrubBaseMax - vs.scrubBaseMin;
  const next = Math.min(baseSpan, Math.max(Math.min(MIN_RANGE, span), span * factor));
  if (Math.abs(next - span) < 1e-9 * Math.max(1, span)) return false;
  let newMin = anchor - at * next;
  let newMax = newMin + next;
  // Always clamp to base range, keeping the span
  if (newMin < vs.scrubBaseMin) { newMin = vs.scrubBaseMin; newMax = newMin + next; }
  if (newMax > vs.scrubBaseMax) { newMax = vs.scrubBaseMax; newMin = Math.max(vs.scrubBaseMin, newMax - next); }
  vs.scrubMin = newMin;
  vs.scrubMax = newMax;
  vs.rangeChoice = null;
  return true;
}

export function panScrubber(centerFraction: number) {
  const span = vs.scrubMax - vs.scrubMin;
  const baseRange = vs.scrubBaseMax - vs.scrubBaseMin;
  const center = vs.scrubBaseMin + centerFraction * baseRange;
  let newMin = center - span / 2;
  let newMax = center + span / 2;

  if (newMin < vs.scrubBaseMin) {
    newMin = vs.scrubBaseMin;
    newMax = newMin + span;
  }
  if (newMax > vs.scrubBaseMax) {
    newMax = vs.scrubBaseMax;
    newMin = newMax - span;
  }

  vs.scrubMin = newMin;
  vs.scrubMax = newMax;
}

/**
 * Show exactly `[min, max]` on the timeline, as far as the base range and the
 * minimum span allow — the framing presets (fit results, fit an event).
 */
export function setScrubberWindow(min: number, max: number) {
  const MIN_RANGE = MIN_WINDOW_SECONDS;
  const base = vs.scrubBaseMax - vs.scrubBaseMin;
  if (!(base > 0) || !Number.isFinite(min) || !Number.isFinite(max)) return;
  const span = Math.min(base, Math.max(MIN_RANGE, max - min));
  if (!keepsChosenRange(span, vs.rangeChoice)) vs.rangeChoice = null;
  const center = (min + max) / 2;
  let lo = center - span / 2;
  lo = Math.max(vs.scrubBaseMin, Math.min(lo, vs.scrubBaseMax - span));
  vs.scrubMin = lo;
  vs.scrubMax = lo + span;
}

/**
 * Slide the timeline window by `seconds` (positive = later) without changing
 * its span, stopping at the base range's edges.
 */
export function panScrubberBy(seconds: number) {
  const span = vs.scrubMax - vs.scrubMin;
  if (!(span > 0) || !Number.isFinite(seconds)) return;
  const newMin = Math.max(vs.scrubBaseMin, Math.min(vs.scrubMin + seconds, vs.scrubBaseMax - span));
  vs.scrubMin = newMin;
  vs.scrubMax = newMin + span;
}

/** Set the scrubber to a specific duration (in seconds) centered on current time */
export function setZoomDuration(seconds: number) {
  // A named range is centered on the playhead, which it then follows.
  vs.followPlayhead = true;
  vs.rangeChoice = seconds;
  const half = seconds / 2;
  let newMin = vs.et - half;
  let newMax = vs.et + half;

  // Clamp to base range
  if (newMin < vs.scrubBaseMin) {
    newMin = vs.scrubBaseMin;
    newMax = newMin + seconds;
  }
  if (newMax > vs.scrubBaseMax) {
    newMax = vs.scrubBaseMax;
    newMin = newMax - seconds;
  }

  vs.scrubMin = newMin;
  vs.scrubMax = newMax;
}

/**
 * Detach the window from the playhead: a deliberate manual pan, zoom or fit.
 * The window then stays put through playback and host clock updates until a
 * deliberate seek, a named range or `recenterOnPlayhead`.
 */
export function detachTimelineFollow() {
  if (vs.followPlayhead) vs.followPlayhead = false;
}

/** Center the window on the playhead, keeping its span, and follow again. */
export function recenterOnPlayhead() {
  const span = vs.scrubMax - vs.scrubMin;
  vs.followPlayhead = true;
  if (!(span > 0)) return;
  if (vs.et < vs.scrubBaseMin || vs.et > vs.scrubBaseMax) extendTimelineBase(vs.et, vs.et);
  setScrubberWindow(vs.et - span / 2, vs.et + span / 2);
}

export function resetScrubberZoom() {
  vs.followPlayhead = true;
  vs.scrubMin = vs.scrubBaseMin;
  vs.scrubMax = vs.scrubBaseMax;
}

export function setBodyVisible(name: string, visible: boolean) {
  if (!_renderer) return;
  _renderer.setBodyVisible(name, visible);
  const b = vs.bodies.find(b => b.name === name);
  if (b) b.visible = visible;
}

export function showAllBodies() {
  if (!_renderer) return;
  for (const b of bodyChoices()) {
    b.visible = true;
    _renderer.setBodyVisible(b.name, true);
  }
}

export function hideAllBodies() {
  if (!_renderer) return;
  for (const b of bodyChoices()) {
    b.visible = false;
    _renderer.setBodyVisible(b.name, false);
  }
}

// ── Navigation verbs ──
//
// Select, Track (focus), Frame, Fly and Jump: the one implementation of each
// that the body browser, the command palette, the context menu, the info
// panel, event results, the keymap and `ViewerControl` all call. A surface
// that wants two of them — "go to this body" selects it and flies there —
// calls both; none of these implies another. Semantics: docs/navigation.md.

/**
 * The path a flight takes when the caller does not say: direct, for routine
 * navigation. Overview is a deliberate choice, offered on its own.
 */
export const DEFAULT_FLIGHT_PATH: FlightPath = 'direct';

/**
 * The mesh for `name`, with its position current in the camera's coordinates.
 *
 * Between frames a body's `position` is where the last frame drew it, relative
 * to the origin as of then. A script that seeks the clock, or tracks one body
 * and then another, in the same breath would otherwise navigate against a
 * stale or foreign position — hundreds of thousands of km off after a switch.
 */
function navigableMesh(name: string): BodyMesh | undefined {
  const bm = _renderer?.getBodyMesh(flightDestination(name));
  if (!bm) return undefined;
  _renderer!.refreshBodyPose(bm.body.name);
  return bm;
}

/**
 * Track (focus): make `name` the camera's anchor without moving the camera.
 * It stays where it is and turns to face the body.
 */
export function trackBody(name: string): boolean {
  if (!_renderer) return false;
  const bm = navigableMesh(name);
  if (!bm) return false;
  _renderer.cameraController.focus(bm);
  syncCameraState();
  return true;
}

/**
 * Frame: cut to a view that fits `name` — the tracked body when omitted — and
 * track it. False with no such body, or no name and nothing tracked.
 */
export function frameBody(name?: string): boolean {
  if (!_renderer) return false;
  const target = name ?? _renderer.cameraController.focusBody?.body.name;
  if (target === undefined) return false;
  const bm = navigableMesh(target);
  if (!bm) return false;
  _renderer.cameraController.frame(bm, { scaleFactor: _renderer.scaleFactor });
  syncCameraState();
  return true;
}

/** Fit a pair using the existing frame/orbit-target ownership. No animation can
 * reassert the pose after a person takes over. World positions are refreshed
 * after changing floating origin; no scientific/body coordinates are altered. */
export function frameBodyPair(target: string, observer: string): boolean {
  if (!_renderer?.getBodyMesh(target) || !_renderer.getBodyMesh(observer)) return false;
  if (!frameBody(target)) return false;
  const r = _renderer, a = navigableMesh(target)!, b = navigableMesh(observer)!;
  const cc = r.cameraController;
  if (cc.mode !== CameraModeName.FREE_ORBIT) cc.setMode(CameraModeName.FREE_ORBIT);
  r.refreshBodyPose(target); r.refreshBodyPose(observer);
  const pa = a.position.clone(), pb = b.position.clone();
  const axis = pb.clone().sub(pa), separation = axis.length();
  if (!Number.isFinite(separation)) return false;
  if (separation === 0) return true;
  axis.normalize();
  const center = pa.clone().add(pb).multiplyScalar(.5);
  const direction = cc.camera.position.clone().sub(cc.controls.target);
  direction.addScaledVector(axis, -direction.dot(axis));
  if (direction.lengthSq() < 1e-20) direction.crossVectors(axis, Math.abs(axis.y) < .9 ? new THREE.Vector3(0,1,0) : new THREE.Vector3(1,0,0));
  direction.normalize();
  // Leave margin around the pair for the ordinary docked inspection panels.
  const radius = separation / 2 + Math.max(a.displayRadius, b.displayRadius) * r.scaleFactor;
  const halfFov = Math.min(cc.camera.fov * Math.PI / 360, Math.atan(Math.tan(cc.camera.fov * Math.PI / 360) * cc.camera.aspect));
  cc.camera.position.copy(center).addScaledVector(direction, 2 * radius / Math.sin(halfFov));
  cc.controls.target.copy(center); cc.camera.lookAt(center); cc.camera.updateMatrixWorld(true);
  cc.syncOrbitTargetFromCamera(); syncCameraState();
  return true;
}

/**
 * Fly: animate to the view `frameBody` would cut to, then track the body.
 * `path` defaults to `DEFAULT_FLIGHT_PATH`; `seconds` to the path's own
 * duration. Manual navigation, or `stopFlight`, ends it where it is.
 */
export function flyToBody(name: string, opts: { path?: FlightPath; seconds?: number } = {}): boolean {
  if (!_renderer) return false;
  if (opts.seconds !== undefined && !(Number.isFinite(opts.seconds) && opts.seconds >= 0)) return false;
  // A flight of no duration has nowhere to animate: it is a jump.
  if (opts.seconds === 0) return jumpToBody(name);
  const bm = navigableMesh(name);
  if (!bm) return false;
  _renderer.cameraController.flyTo(bm, {
    scaleFactor: _renderer.scaleFactor,
    path: opts.path ?? DEFAULT_FLIGHT_PATH,
    duration: opts.seconds,
  });
  syncCameraState();
  return true;
}

/**
 * Jump: apply the view a flight to `name` would land on, at once.
 *
 * The pose is the frame's — Jump differs from Frame in what it is for (a
 * destination, like a flight's, rather than a re-fit of what is in view), not
 * in where an object's camera lands. A time jump is a separate `setTime`.
 */
export function jumpToBody(name: string): boolean {
  return frameBody(name);
}

/** End a flight where it is, tracking what it was flying to. */
export function stopFlight(): boolean {
  if (!_renderer) return false;
  const stopped = _renderer.cameraController.stopFlight();
  syncCameraState();
  return stopped;
}

/** Fly to the tracked body — the `F` key, by the default path unless `path` is given. */
export function flyToTracked(path?: FlightPath): boolean {
  const tracked = _renderer?.cameraController.focusBody?.body.name;
  return tracked !== undefined && flyToBody(tracked, { path });
}

/**
 * "Go to this body", as the body browser, the palette and a double-click in
 * the scene mean it: select it, and fly there.
 */
export function selectAndFlyTo(name: string, observation?: ObservationSelection): boolean {
  if (!observation && !hasBody(name)) return false;
  selectBody(name, observation);
  return flyToBody(flightDestination(name));
}

/**
 * Where the camera goes for a body. An observation is a footprint on its
 * target: its catalog body sits at the target's centre with no size of its
 * own, so a flight "to" it lands a few hundred km from the centre — inside
 * Titan or Saturn — and tracks a point nobody can see. Its target is the
 * destination instead; the observation stays the selection.
 */
export function flightDestination(name: string): string {
  const observation = _renderer?.describeObservation?.(name);
  if (observation) return observation.target;
  const body = _renderer?.getBodyMesh(name)?.body;
  return body && catalogObjectRole(body) === 'observation' && body.parentName ? body.parentName : name;
}

/**
 * `gotoObject`, Cosmographia's verb: a jump by default, a direct flight when
 * animated.
 *
 * Not animating is the default because a flight is a wall-clock animation
 * that only installs the new origin body on landing: a caller that renders a
 * frame and photographs it gets the camera mid-flight.
 */
export function gotoObject(
  name: string,
  opts: { animate?: boolean; duration?: number } = {},
): boolean {
  const destination = flightDestination(name);
  return opts.animate
    ? flyToBody(destination, { path: 'direct', seconds: opts.duration })
    : jumpToBody(destination);
}

/**
 * Fly over a lat/lon box `[west, south, east, north]` (degrees) on `bodyName`,
 * looking straight down with north up, close enough that the box fills the view.
 */
export function flyToRegion(bodyName: string, bounds: readonly [number, number, number, number], latitudeConvention: 'planetocentric' | 'geodetic'): boolean {
  if (!_renderer) return false;
  const bm = _renderer.getBodyMesh(bodyName);
  if (!bm) return false;
  const view = bm.imageryRegionView(bounds, _renderer.camera.aspect, _renderer.camera.fov, latitudeConvention);
  if (!view) return false;
  _terrainAnchor = null;
  clearSurfaceTargetPresentation();
  // Preserve the imagery coordinate convention and rendered surface height;
  // land with the regional image as the orbit pivot, rather than the body centre.
  _renderer.cameraController.flyToSurface(bm, {
    position: view.position.multiplyScalar(_renderer.scaleFactor),
    target: view.target.multiplyScalar(_renderer.scaleFactor),
    up: view.up,
  }, { path: 'arc', duration: 1.5 });
  syncCameraState();
  // flyTo tracks on landing; the HUD should read the new body for the flight.
  vs.trackedBodyName = bodyName;
  return true;
}

/**
 * Look straight down at a surface area: `northSpanDeg` of latitude by
 * `eastSpanDeg` of longitude around a centre, fitted to the view with north up.
 * Over a pole there is no north; the 0° meridian runs down the screen over the
 * north pole and up it over the south, as polar stereographic maps draw them.
 *
 * `datum` places the camera for bodies without streamed terrain (a reference
 * globe); `minSpanKm` keeps a point from putting the camera on the ground.
 * `seconds: 0` cuts rather than flies.
 */
export function flyOverSurface(
  bodyName: string,
  area: { latDeg: number; lonDeg: number; northSpanDeg: number; eastSpanDeg: number },
  opts: { datum?: TerrainDatum; minSpanKm?: number; seconds?: number } = {},
): boolean {
  if (!_renderer) return false;
  const bm = _renderer.getBodyMesh(bodyName);
  if (!bm) return false;
  const rad = Math.PI / 180;
  const cam = _renderer.camera;
  const pole = Math.abs(area.latDeg) >= 90 - 1e-9;
  const minSpan = opts.minSpanKm ?? 0;
  const heightKm = Math.max(minSpan, area.northSpanDeg * rad * bm.displayRadius);
  const widthKm = Math.max(minSpan, pole ? heightKm : area.eastSpanDeg * rad * bm.displayRadius * Math.cos(area.latDeg * rad));
  // Measured from the ground where it is resident, so a high plateau does not swallow the camera.
  const groundKm = bm.sampleTerrain(area.latDeg, area.lonDeg)?.elevationKm ?? 0;
  const altitudeKm = groundKm + 1.2 * Math.max(heightKm, widthKm / cam.aspect) / 2 / Math.tan(cam.fov * rad / 2);
  let position = bm.geodeticOffsetKm(area.latDeg, area.lonDeg, altitudeKm, new THREE.Vector3());
  if (!position && opts.datum) {
    const p = geodeticToBodyFixed({ latDeg: area.latDeg, lonDeg: area.lonDeg, heightKm: altitudeKm }, opts.datum);
    // Body-fixed is Z-up; the mesh frame is Y-up with -Z toward +90° lon.
    position = new THREE.Vector3(p.xKm, p.zKm, -p.yKm);
  }
  if (!position) return false;
  const cc = _renderer.cameraController;
  // Modes that frame something else (a spacecraft's LVLH, a surface camera)
  // would take the camera back on landing; orbit the body freely instead,
  // keeping the current up so the flight starts without a roll.
  const up = cc.camera.up.clone();
  cc.resetToFreeOrbit();
  cc.camera.up.copy(up);
  // One flight from wherever the camera is, switching origin on landing —
  // tracking first would cut to a default framing of the body.
  cc.flyTo(bm, {
    duration: opts.seconds ?? 1.5,
    offset: position.multiplyScalar(_renderer.scaleFactor),
    // North in the mesh frame; over a pole, toward the 180° meridian (north)
    // or the 0° meridian (south).
    up: pole ? new THREE.Vector3(area.latDeg > 0 ? -1 : 1, 0, 0) : new THREE.Vector3(0, 1, 0),
  });
  syncCameraState();
  // flyTo tracks on landing; the HUD should read the new body for the flight.
  vs.trackedBodyName = bodyName;
  return true;
}

// ── Surface navigation (#190) ──
//
// Navigation to a place on a body: by coordinates, from a pinned probe point,
// or from a point right-clicked in the scene. The target is resolved by core
// against the body's physical reference shape (and terrain, when decoded);
// these only choose the camera verb. None of them changes the selection, the
// simulation time or a measurement.

export type SurfaceNavigationResult = { ok: true; target: SurfaceNavigationTarget } | { ok: false; error: string };

/**
 * Resolve entered coordinates on `input.bodyName` without moving the camera,
 * for validation as the person types. Fails with a reason a person can act
 * on: no such body, no physical shape, no rotation model, bad input.
 */
export function resolveCoordinateTarget(input: GeographicCoordinateInput): SurfaceNavigationResult {
  const bm = _renderer?.getBodyMesh(input.bodyName);
  const body = _universe?.getBody(input.bodyName);
  if (!bm || !body) return { ok: false, error: `No body named "${input.bodyName}"` };
  const reference = navigationReference(navigationShapeOf(bm));
  if (!reference.ok) return { ok: false, error: reference.reason };
  if (!body.rotation) return { ok: false, error: `${input.bodyName} has no rotation model, so it has no body-fixed coordinates` };
  let target: SurfaceNavigationTarget;
  try {
    target = resolveGeographicTarget(input, reference.reference);
  } catch (e) {
    if (e instanceof GeographicNavigationError) return { ok: false, error: e.message };
    throw e;
  }
  if (reference.reference.irregular) {
    target = onShapeModel(target, dskRadialSurfaceKm(bm, target.positionKm), bm.dskPhysicalMetadata?.source.id ?? 'shape model');
  } else if (reference.reference.datum.origin === 'terrain') {
    const sample = bm.sampleTerrain(target.latGraphicDeg, target.lonEastDeg);
    target = sample
      ? withTerrainElevation(target, sample.elevationKm, sample.source.id, sample.tileId)
      : withoutTerrainCoverage(target);
  }
  return { ok: true, target };
}

/** Bodies the coordinate dialog can offer: globes with a physical reference and a rotation model. */
export function coordinateBodies(): string[] {
  if (!_renderer || !_universe) return [];
  const out: string[] = [];
  for (const body of _universe.getAllBodies()) {
    const bm = _renderer.getBodyMesh(body.name);
    if (bm && body.rotation && navigationReference(navigationShapeOf(bm)).ok) out.push(body.name);
  }
  return out;
}

function describeTarget(target: SurfaceNavigationTarget, viewpoint?: ViewpointDefinition, picked?: SurfacePoint, place?: SurfaceTargetInfo['place']): SurfaceTargetInfo {
  const { origin } = target;
  const input = origin.kind === 'coordinates' ? origin.input : null;
  const shape = target.datum?.origin === 'terrain' ? 'terrain datum' : 'reference shape';
  return {
    bodyName: target.bodyName,
    ...(place ? { place } : {}),
    // Entered coordinates keep the precision typed; a pick, its pointer's.
    coordinates: describeNavigationTarget(target, input
      ? Math.max(4, decimalsOf(input.latDeg), decimalsOf(input.lonDeg))
      : picked ? coordinateDecimals(picked) : 4),
    label: (() => {
      // A pick shows no more places than it resolves.
      const places = picked ? Math.max(coordinateDecimals(picked).lat, coordinateDecimals(picked).lon) : 4;
      return { wide: compactTargetLabel(target, Math.min(4, places)), narrow: compactTargetLabel(target, Math.min(2, places)) };
    })(),
    convention: input
      ? `${input.latitude}, ${input.longitudeDirection}-positive`
      : origin.kind === 'surface-point' ? `${origin.latitudeKind}, east-positive; picked on ${origin.source}` : '',
    surface: target.height.from === 'terrain-sample' ? `on terrain (${target.height.sourceId})`
      : target.height.from === 'shape-model' ? `on the shape model (${target.height.sourceId})`
      : target.height.from === 'surface-point' ? 'the picked point'
      : `on the ${shape}`,
    notes: target.notes,
    ...(viewpoint ? { viewpoint } : {}),
  };
}

/** Decimal places the person typed, so the readout does not drop entered precision. */
function decimalsOf(v: number): number {
  const text = String(v);
  const dot = text.indexOf('.');
  return dot < 0 || text.includes('e') ? 0 : Math.min(10, text.length - dot - 1);
}

/**
 * Fly or jump to `target` at a preset view (overhead, oblique, surface). An
 * arc that rises around the body, never through it; manual input stops it.
 * The target becomes the orbit pivot on landing.
 */
export function navigateToSurfaceTarget(
  target: SurfaceNavigationTarget,
  opts: { preset?: SurfaceViewPreset; animate?: boolean; rangeKm?: number; seconds?: number; place?: SurfaceTargetInfo['place'] } = {},
): SurfaceNavigationResult {
  if (!_renderer) return { ok: false, error: 'No scene' };
  if (opts.seconds !== undefined && !(Number.isFinite(opts.seconds) && opts.seconds >= 0)) {
    return { ok: false, error: 'Seconds must be zero or more' };
  }
  const bm = navigableMesh(target.bodyName);
  if (!bm) return { ok: false, error: `No body named "${target.bodyName}"` };
  let placement;
  try {
    placement = surfaceViewPlacement(target, opts.preset ?? 'overhead', {
      rangeKm: opts.rangeKm, groundRadiusAt: terrainGroundRadius(bm),
    });
  } catch (e) {
    if (e instanceof GeographicNavigationError || e instanceof ViewpointError) return { ok: false, error: e.message };
    throw e;
  }
  const pose = surfacePoseFromBodyFixed(placement, _renderer.scaleFactor);
  const cc = _renderer.cameraController;
  const before = surfaceNavDebugEnabled() ? surfaceNavSnapshot(_renderer, bm, target) : null;
  let plan: ReturnType<typeof cc.flyToSurface> | { kind: 'jump' };
  if (opts.animate === false || opts.seconds === 0) { cc.jumpToSurface(bm, pose); plan = { kind: 'jump' }; }
  else plan = cc.flyToSurface(bm, pose, { path: 'arc', duration: opts.seconds });
  syncCameraState();
  if (before) {
    const sf = _renderer.scaleFactor;
    surfaceNavLog('navigate', {
      body: target.bodyName, preset: placement.preset, rangeKm: placement.rangeKm, eyeLiftedKm: placement.liftedKm,
      target: describeTargetHeight(target), from: before,
      plan: plan.kind === 'flight' ? { kind: 'flight', riseKm: plan.rise / sf, chordKm: plan.chord / sf, seconds: plan.duration } : plan,
    });
  }
  _surfaceNavDebugUntil = performance.now() + 8000;
  clearSurfaceTargetPresentation();
  vs.surfaceTarget = describeTarget(target, placement.viewpoint, undefined, opts.place);
  syncFlightState();
  // A coordinate target stays anchored while terrain tiles refine or a shape model arrives.
  const coordinates = target.origin.kind === 'coordinates';
  _terrainAnchor = coordinates && target.datum?.origin === 'terrain'
    ? { anchor: new SurfaceTerrainAnchor(target, bm), viewpoint: placement.viewpoint }
    : coordinates && navigationShapeOf(bm).irregular
      ? { anchor: new SurfaceShapeAnchor(target, bm), viewpoint: placement.viewpoint }
      : null;
  return { ok: true, target };
}

/**
 * The coordinate target the camera is navigating to or pivoting about, kept
 * as its geographic anchor while terrain streams (#190). The frame loop
 * re-samples the terrain there whenever the body's sampler has decoded
 * something new: the first sample after a cold cache, and every finer tile
 * after a coarse parent that moves the ground by more than
 * `TERRAIN_REFINE_MIN_KM`, moves the target, its pivot and the camera onto
 * it together — so the camera never orbits a point inside a hill or above a
 * basin as LOD refines. The handoff is final when other navigation takes
 * the camera (the anchor is dropped then), never on the first sample.
 */
let _terrainAnchor: { anchor: SurfaceTerrainAnchor | SurfaceShapeAnchor; viewpoint: ViewpointDefinition } | null = null;

function refineAnchoredTerrain() {
  const held = _terrainAnchor;
  const cc = _renderer?.cameraController;
  if (!held || !cc) return;
  if (!cc.surfaceNavigating) { _terrainAnchor = null; return; }
  const bm = _renderer!.getBodyMesh(held.anchor.target.bodyName);
  if (!bm) return;
  let shiftKm: readonly [number, number, number] = [0, 0, 0];
  const result = held.anchor.update(bm, (shift) => {
    shiftKm = shift;
    return cc.retargetSurface(bm, bodyFixedToMeshLocal(shift, _renderer!.scaleFactor));
  });
  if (result === 'released') { _terrainAnchor = null; return; }
  if (!result) return;
  surfaceNavLog('terrain-refine', {
    revision: bm.terrainRevision, target: describeTargetHeight(result),
    shiftKm: Math.hypot(shiftKm[0], shiftKm[1], shiftKm[2]), during: cc.flight ? 'flight' : 'pivot',
  });
  const shift = (v: readonly number[] | undefined) => v && [v[0] + shiftKm[0], v[1] + shiftKm[1], v[2] + shiftKm[2]] as [number, number, number];
  held.viewpoint = { ...held.viewpoint, eye: shift(held.viewpoint.eye), target: shift(held.viewpoint.target) };
  vs.surfaceTarget = describeTarget(result, held.viewpoint, undefined, vs.surfaceTarget?.place);
}

/** Until when (performance.now ms) the diagnostics keep logging after a navigation. */
let _surfaceNavDebugUntil = 0;

/** One diagnostics line: the camera against the ground while on (or just after) a surface target. */
function logSurfaceNavTick() {
  const cc = _renderer?.cameraController;
  if (!_renderer || !cc) return;
  const name = vs.surfaceTarget?.bodyName ?? cc.focusBody?.body.name;
  const bm = name ? _renderer.getBodyMesh(name) : undefined;
  if (!bm || !(cc.surfaceNavigating || performance.now() < _surfaceNavDebugUntil)) return;
  surfaceNavLog('tick', {
    flight: cc.flight ? { phase: cc.flight.phase } : null, pivot: !!cc.surfacePivot,
    ...surfaceNavSnapshot(_renderer, bm, _terrainAnchor?.anchor.target ?? null),
  });
}

/** Resolve coordinates and fly (or jump) there. */
export function goToCoordinates(
  input: GeographicCoordinateInput,
  opts: { preset?: SurfaceViewPreset; animate?: boolean; rangeKm?: number; seconds?: number; place?: SurfaceTargetInfo['place'] } = {},
): SurfaceNavigationResult {
  const resolved = resolveCoordinateTarget(input);
  return resolved.ok ? navigateToSurfaceTarget(resolved.target, opts) : resolved;
}

/**
 * How a picked surface point is navigated to (#190):
 * - `zoom` ("Zoom to here"): a quarter of the way in along the line of
 *   sight, incremental, so each use comes closer.
 * - `frame` ("Frame here", "Fly to here"): a fixed range from the point for
 *   its body (`pointFrameRangeKm`), idempotent, so using it twice does not
 *   move again.
 */
export type SurfacePointVerb = 'zoom' | 'frame';

/**
 * Navigate to a picked surface point (#127's `SurfacePoint`, from the scene
 * hit or the pinned probe), keeping the view direction, with the point as
 * the orbit pivot: `zoom` incrementally or `frame` at a fixed range
 * (`SurfacePointVerb`); `animate` flies, otherwise it cuts.
 *
 * A point just clicked in the scene (`from: 'click'`) was seen along that
 * line, so the line is clear. A pinned probe point may since have turned
 * away; it gets the line only while it faces the camera, and otherwise an
 * overhead view at the same range by an arc around the body.
 */
export function navigateToSurfacePoint(
  point: SurfacePoint,
  opts: { animate?: boolean; from?: 'click' | 'pin'; verb?: SurfacePointVerb } = {},
): boolean {
  if (!_renderer) return false;
  const bm = navigableMesh(point.bodyName);
  if (!bm) return false;
  _terrainAnchor = null;
  const target = surfacePointTarget(point);
  const sf = _renderer.scaleFactor;
  const verb = opts.verb ?? 'frame';
  const rangeKm = pointFrameRangeKm(target.scaleKm);
  let clear = opts.from === 'click';
  if (!clear) {
    const inv = surfaceAttitude(bm).clone().invert();
    const eye = _renderer.camera.position.clone().sub(bm.position).applyQuaternion(inv).divideScalar(sf);
    // Body-fixed Z-up from the mesh's Y-up frame.
    const toEye: [number, number, number] = [eye.x - target.positionKm[0], -eye.z - target.positionKm[1], eye.y - target.positionKm[2]];
    const facing = toEye[0] * target.up[0] + toEye[1] * target.up[1] + toEye[2] * target.up[2];
    clear = facing > 0.2 * Math.hypot(...toEye);
  }
  const pose = !clear ? null
    : verb === 'zoom' ? zoomTowardSurfacePoint(bm, _renderer.camera, point, sf)
    : frameSurfacePoint(bm, _renderer.camera, point, sf, rangeKm);
  if (!pose) return navigateToSurfaceTarget(target, { preset: 'overhead', animate: opts.animate, rangeKm }).ok;
  const cc = _renderer.cameraController;
  if (opts.animate) cc.flyToSurface(bm, pose, { path: 'line' });
  else cc.jumpToSurface(bm, pose);
  syncCameraState();
  clearSurfaceTargetPresentation();
  vs.surfaceTarget = describeTarget(target, undefined, point);
  return true;
}

/** Clear the presentation of an active target, preserving independent inspection. */
function clearSurfaceTargetPresentation(): void {
  const ref = vs.surfaceTarget?.place?.ref;
  vs.surfaceTarget = null;
  if (ref && vs.selectedPlaceRef === ref) vs.selectedPlaceRef = null;
  if (_renderer && ref && _renderer.placeNames.selectedRef === ref) {
    _renderer.placeNames.selectedRef = vs.selectedPlaceRef;
  }
}

/** Next geographic Escape layer, after flight/tool and panel dismissal. */
export function dismissGeographicContext(): boolean {
  if (vs.surfaceTarget) return releaseSurfaceTarget();
  if (!vs.selectedPlaceRef) return false;
  vs.selectedPlaceRef = null;
  if (_renderer) _renderer.placeNames.selectedRef = null;
  return true;
}

/**
 * Clear the surface target (#190): no pivot on the ground, no terrain
 * following, no Target readout. The camera keeps its position and resumes
 * tracking the body's centre; a flight still on its way stops
 * where it is. Its active place highlight clears; independent inspection, time and panels are untouched. False when there
 * was no target.
 */
export function releaseSurfaceTarget(): boolean {
  const cc = _renderer?.cameraController;
  _terrainAnchor = null;
  const had = vs.surfaceTarget !== null || !!cc?.surfaceNavigating;
  clearSurfaceTargetPresentation();
  if (cc?.releaseSurface()) syncCameraState();
  return had;
}

/** Release the tracked object. The camera stays where it is. */
export function untrack() {
  if (!_renderer) return;
  _renderer.cameraController.stopTracking();
  syncCameraState();
}

/**
 * Aim the camera at an object. Unlike `lookAtBody`, this does not toggle —
 * a script that says "point at Titan" twice must not end up pointing at nothing.
 */
export function pointAtObject(name: string): boolean {
  if (!_renderer) return false;
  const bm = _renderer.getBodyMesh(name);
  if (!bm) return false;
  _renderer.cameraController.lookAt(bm);
  syncCameraState();
  return true;
}

/**
 * Apply a named catalog viewpoint, seeking the clock if it declares an epoch:
 * a jump by default, a flight with `animate` (a viewpoint that tracks a body
 * is always placed at once).
 */
export function applyViewpoint(name: string, opts: { animate?: boolean } = {}): boolean {
  if (!_renderer) return false;
  if (!_renderer.applyNamedViewpoint(name, opts)) return false;
  // A viewpoint can move the clock and change what is tracked, and neither
  // path notifies.
  syncTimeState();
  syncCameraState();
  return true;
}

/** The outcome of a one-shot semantic view, with the reason when it could not be placed. */
export type ViewResult = { ok: true } | { ok: false; reason: string };

/** The body a semantic view is relative to unless one is named. */
export function viewCenterName(): string {
  return vs.trackedBodyName ?? vs.selectedBodyName ?? _renderer?.cameraController.originBody?.body.name ?? '';
}

function semanticView(definition: ViewpointDefinition, center: string, place: boolean): ViewResult {
  if (!_renderer) return { ok: false, reason: 'No scene is loaded.' };
  const body = center ? _renderer.getBodyMesh(center) : undefined;
  if (!center || !body) return { ok: false, reason: 'Select or track an object first.' };
  try {
    const resolved = resolveViewpoint(_renderer.getContext().universe, definition, vs.et);
    if (!place) return { ok: true };
    const scale = _renderer.scaleFactor;
    _renderer.cameraController.establishView({
      position: new THREE.Vector3(...resolved.eye).multiplyScalar(scale),
      target: new THREE.Vector3(...resolved.target).multiplyScalar(scale),
      up: new THREE.Vector3(...resolved.up),
    }, { origin: body, track: body });
    syncCameraState();
    return { ok: true };
  } catch (error) {
    // Not an application fault: the reason belongs beside the control that asked.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * How far a semantic view stands off `center`: where Frame would land, so a
 * spacecraft is seen at its own scale however far away the camera was.
 */
function viewDistanceKm(center: string): number {
  const body = _renderer?.getBodyMesh(center);
  if (!_renderer || !body) return 1;
  return _renderer.cameraController.framingDistance(body, _renderer.scaleFactor) / _renderer.scaleFactor;
}

/** Place the camera along a direction from `centerName`, as a one-shot free-orbit view. */
export function setViewFromDirection(direction: ViewDirection, centerName = viewCenterName(), opts: { place?: boolean } = {}): ViewResult {
  return semanticView({ name: `${centerName}: vector view`, center: centerName, distance: viewDistanceKm(centerName), from: direction }, centerName, opts.place !== false);
}

/**
 * One-shot Top (orbital normal), Sun or Velocity view of `centerName`. It is an
 * ordinary semantic viewpoint, not a locked-frame mode: the camera ends in free
 * orbit. `place: false` only checks whether the view exists now.
 */
export function applyViewPreset(preset: ViewPreset, centerName = viewCenterName(), opts: { place?: boolean } = {}): ViewResult {
  return semanticView(presetViewpoint(preset, centerName, viewDistanceKm(centerName)), centerName, opts.place !== false);
}

/** Vertical field of view, in degrees. */
export function setFov(deg: number, opts: { persist?: boolean } = {}) {
  if (!_renderer) return;
  _renderer.camera.fov = deg;
  _renderer.camera.updateProjectionMatrix();
  if (opts.persist !== false) savePrefs({ fov: deg });
}

/**
 * Place the camera at an explicit eye position, in km.
 *
 * Positions are in km (the catalog convention); scene units are km × the
 * renderer's scale factor, so the conversion happens here — the same one
 * `camera-view-io.ts` does on the way in and out of its JSON.
 */
/**
 * The frame a scripted camera pose is written in, as a body's origin and its
 * body-to-world rotation — or null for the inertial frame, where pose vectors
 * are world vectors as they always were.
 *
 * In a body-fixed or spacecraft-fixed camera frame, a pose is in that body's
 * own axes (SPICE convention: Z the pole, X the prime meridian), the way
 * Cosmographia's `moveToPov` takes it (#152). These are the two orbit modes
 * whose camera rides on a body; the others place the camera themselves.
 */
function poseFrame(): { origin: THREE.Vector3; toWorld: THREE.Quaternion } | null {
  const cc = _renderer?.cameraController;
  if (!cc) return null;
  if (cc.mode !== CameraModeName.BODY_FIXED && cc.mode !== CameraModeName.SC_FIXED) return null;
  const body = cc.originBody;
  if (!body) return null;
  // Its position and orientation as of now, not as of the last frame drawn: a
  // script that seeks the clock or switches body and then places the camera in
  // the same breath — every `snapshot()` replay does — would otherwise convert
  // against where the body was, which after a switch is the old origin's
  // coordinates and hundreds of thousands of km off.
  _renderer!.refreshBodyPose(body.body.name);
  return { origin: body.position.clone(), toWorld: body.bodyToWorldQuaternion(new THREE.Quaternion()) };
}

export function setCameraPose(
  position: readonly [number, number, number],
  target?: readonly [number, number, number],
  up?: readonly [number, number, number],
): boolean {
  if (!_renderer) return false;
  const cc = _renderer.cameraController;
  const sf = _renderer.scaleFactor;
  const frame = poseFrame();
  /** A point in the pose's frame, in km, to world (scene) units. */
  const point = (v: readonly [number, number, number], out: THREE.Vector3) => {
    out.set(v[0] * sf, v[1] * sf, v[2] * sf);
    if (frame) out.applyQuaternion(frame.toWorld).add(frame.origin);
    return out;
  };
  cc.cancelAnimation();
  point(position, cc.camera.position);
  // The orbit target is where the camera *looks*; without it a pose says where
  // the camera stands and nothing about what it sees. Defaulting to the origin
  // keeps the two-argument form meaning what it used to: the origin is the
  // tracked body when one is tracked, and the world origin otherwise.
  point(target ?? [0, 0, 0], cc.controls.target);
  if (up) {
    cc.camera.up.set(up[0], up[1], up[2]).normalize();
    if (frame) cc.camera.up.applyQuaternion(frame.toWorld);
  }
  // The pose was converted against the body's orientation now. A co-rotating
  // frame otherwise turns the camera on the next frame by the rotation since
  // the last one drawn — after a seek in the same script, hours of it.
  if (frame) cc.syncModeFromCamera(_renderer.timeController.et);
  cc.syncOrbitTargetFromCamera();
  return true;
}

/**
 * The camera's pose in the frame `setCameraPose` takes it in, in km — so a
 * pose read back and written again lands in the same place, which is what
 * `snapshot()` relies on.
 */
export function getCameraPose(): {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
} | null {
  if (!_renderer) return null;
  const cc = _renderer.cameraController;
  const inv = 1 / _renderer.scaleFactor;
  const frame = poseFrame();
  const fromWorld = frame ? frame.toWorld.clone().invert() : null;
  const point = (w: THREE.Vector3): [number, number, number] => {
    const v = w.clone();
    if (frame) v.sub(frame.origin).applyQuaternion(fromWorld!);
    return [v.x * inv, v.y * inv, v.z * inv];
  };
  const up = cc.camera.up.clone();
  if (fromWorld) up.applyQuaternion(fromWorld);
  return { position: point(cc.camera.position), target: point(cc.controls.target), up: [up.x, up.y, up.z] };
}

/**
 * Swing the camera around what it orbits by `degrees`, the way it would move
 * on screen. Instant unless `seconds` is given. False in a camera frame that
 * owns the view's orientation, or for a non-finite angle or duration.
 */
export function circleCenter(
  direction: 'right' | 'left' | 'up' | 'down',
  degrees: number,
  seconds?: number,
): boolean {
  if (!_renderer) return false;
  if (!Number.isFinite(degrees) || !validMoveSeconds(seconds)) return false;
  const axis = direction === 'right' || direction === 'left' ? 'up' : 'right';
  const sign = direction === 'right' || direction === 'up' ? 1 : -1;
  return _renderer.cameraController.orbitTarget(axis, sign * THREE.MathUtils.degToRad(degrees), seconds);
}

/**
 * Move the camera away from what it orbits by `km` (toward it when negative).
 * Instant unless `seconds` is given. False where `circleCenter` is.
 */
export function dolly(km: number, seconds?: number): boolean {
  if (!_renderer || !Number.isFinite(km) || !validMoveSeconds(seconds)) return false;
  return _renderer.cameraController.dolly(km * _renderer.scaleFactor, seconds);
}

/**
 * Raise the camera and what it looks at by `km` along the view's up (lower
 * when negative). In free orbit that releases the tracked object when the
 * crane starts — at once for an instant crane, which is synced here, or once
 * a fly-to lands, which the frame tick picks up. False where `circleCenter` is.
 */
export function crane(km: number, seconds?: number): boolean {
  if (!_renderer || !Number.isFinite(km) || !validMoveSeconds(seconds)) return false;
  const ok = _renderer.cameraController.crane(km * _renderer.scaleFactor, seconds);
  if (ok) syncCameraState();
  return ok;
}

function validMoveSeconds(seconds: number | undefined): boolean {
  return seconds === undefined || (Number.isFinite(seconds) && seconds >= 0);
}

/** Show or hide one object's trajectory line. False if there is no such object. */
export function setTrajectoryVisible(name: string, visible: boolean): boolean {
  if (!_renderer || !_renderer.getBodyMesh(name)) return false;
  _renderer.setTrajectoryVisible(name, visible);
  return true;
}

/** Show or hide one object's label. False if there is no such object. */
export function setLabelVisible(name: string, visible: boolean): boolean {
  if (!_renderer || !_renderer.getBodyMesh(name)) return false;
  _renderer.setLabelVisible(name, visible);
  return true;
}

export function hasBody(name: string): boolean {
  return _renderer?.getBodyMesh(name) !== undefined;
}

/**
 * Names of the objects in the loaded scene — the ones a script can act on.
 *
 * Read through the renderer, not off `vs.bodies`, and the difference is real
 * rather than stylistic. `vs.bodies` mirrors `universe.getAllBodies()`, which
 * includes catalog items the renderer never gives a `BodyMesh`: `cassini-soi`
 * ships a "Saturn Rings" body drawn as part of Saturn. Listing it here while
 * `hasBody` — and therefore `gotoObject`, `track`, `showLabel` and every other
 * object verb — refuses it would make the "did you mean …?" suggester propose a
 * name that cannot work.
 */
export function bodyNames(): string[] {
  const auxiliary = new Set(vs.bodies.filter(body => body.role === 'observation' || body.role === 'instrument').map(body => body.name));
  return _renderer?.getBodyNames().filter(name => !auxiliary.has(name)) ?? [];
}

/**
 * Show a caption over the viewport.
 *
 * Omitting the duration leaves it up. Cosmographia's `displayNote` always takes
 * one, but a capture fires at an uncontrolled moment after the settle, so a
 * note that always expires cannot be photographed deterministically.
 */
export function displayNote(text: string, seconds?: number) {
  if (_noteTimer !== undefined) {
    clearTimeout(_noteTimer);
    _noteTimer = undefined;
  }
  vs.note = text.length > 0 ? text : null;
  if (seconds !== undefined && seconds > 0 && vs.note !== null) {
    _noteTimer = setTimeout(() => {
      vs.note = null;
      _noteTimer = undefined;
    }, seconds * 1000);
  }
}

/**
 * Whether the caption on screen is on a timer.
 *
 * A timed note is an event in a sequence, not state the view is in, so
 * `snapshot()` leaves it out: reproducing one would either resurrect a caption
 * that has already gone, or mean modelling how much of its duration is left. A
 * persistent note is view state and is reproduced.
 */
export function noteIsTimed(): boolean {
  return _noteTimer !== undefined;
}

let _noteTimer: ReturnType<typeof setTimeout> | undefined;

export function clearLookAt() {
  if (!_renderer) return;
  _renderer.cameraController.clearLookAt();
  syncCameraState();
}

export function lookAtBody(name: string) {
  if (!_renderer) return;
  const bm = _renderer.getBodyMesh(name);
  if (bm) {
    if (_renderer.cameraController.lookAtBody === bm) {
      _renderer.cameraController.clearLookAt();
    } else {
      _renderer.cameraController.lookAt(bm);
    }
    syncCameraState();
  }
}

/**
 * Show or hide a display layer.
 *
 * `persist: false` opts out of writing the user's saved preferences — a script
 * or an embed host driving the view should not silently rewrite what the person
 * chose in the Display panel and will see again on their next visit.
 */
/** UI and scripts use the same state operation. Scripts opt out of local preferences. */
export function setGridSettings(settings: Partial<GridSettings>, opts: { persist?: boolean } = {}): void {
  vs.grid = normalizeGridSettings({ ...vs.grid, ...settings });
  _renderer?.setGridSettings(vs.grid);
  if (opts.persist !== false) savePrefs({ grid: vs.grid });
}
export function setBodyGridOption(name: string, key: 'visible' | 'labels', value: boolean, opts: { persist?: boolean } = {}): void {
  setGridSettings({ perBody: { ...vs.grid.perBody, [name]: { ...vs.grid.perBody[name], [key]: value } } }, opts);
  if (key === 'visible' && value) setDisplayOption('grid', true, opts);
}

export function setObservationDisplay(settings: { visible?: boolean; opacity?: number; accumulate?: boolean; allTimes?: boolean }) {
  const visualizer = _renderer?.getObservationsVisualizer();
  if (!visualizer) return;
  if (settings.visible !== undefined) {
    vs.showObservations = settings.visible;
    visualizer.setVisible(settings.visible);
  }
  if (settings.opacity !== undefined) {
    vs.observationOpacity = settings.opacity;
    visualizer.setOpacityScale(settings.opacity);
  }
  if (settings.allTimes !== undefined || settings.accumulate !== undefined) {
    vs.showAllObservationTimes = settings.allTimes ?? false;
    visualizer.setShowAllTimes(vs.showAllObservationTimes);
  }
  if (settings.accumulate !== undefined) {
    vs.accumulateObservations = settings.accumulate;
    visualizer.setShowAll(settings.accumulate);
  }
}

export function setSensorFrustumMode(mode: SensorFrustumMode): void {
  if (!_renderer) return;
  _renderer.setSensorFrustumMode(mode);
  vs.sensorFrustumMode = mode;
  vs.showSensors = mode !== 'off';
  savePrefs({ showSensors: vs.showSensors, sensorFrustumMode: mode });
}

export function setDisplayOption(
  option: DisplayOption,
  value: boolean,
  opts: { persist?: boolean } = {},
) {
  if (!_renderer) return;
  const persist = opts.persist !== false;
  switch (option) {
    case 'trajectories':
      vs.showTrajectories = value;
      _renderer.setTrajectoriesVisible(value);
      if (persist) savePrefs({ showTrajectories: value });
      break;
    case 'labels':
      vs.showLabels = value;
      _renderer.setLabelsVisible(value);
      if (persist) savePrefs({ showLabels: value });
      break;
    case 'grid':
      vs.showGrid = value;
      _renderer.showBodyGrid(value);
      if (persist) savePrefs({ showGrid: value });
      break;
    case 'axes':
      vs.showAxes = value;
      _renderer.showBodyAxes(value);
      if (persist) savePrefs({ showAxes: value });
      break;
    case 'sensors':
      vs.showSensors = value;
      _renderer.setSensorsVisible(value);
      vs.sensorFrustumMode = _renderer.sensorFrustumMode ?? (value ? 'all' : 'off');
      if (persist) savePrefs({ showSensors: value, sensorFrustumMode: vs.sensorFrustumMode });
      break;
    case 'sensorLabels':
      vs.showSensorLabels = value;
      _renderer.setSensorLabelsVisible(value);
      if (persist) savePrefs({ showSensorLabels: value });
      break;
    default: {
      // Exhaustive: adding a DISPLAY_OPTIONS entry without a case here is a
      // compile error, not a toggle that quietly does nothing.
      const unreachable: never = option;
      throw new Error(`unhandled display option ${String(unreachable)}`);
    }
  }
}

/** Terrain-cast solar shadows (#205): off, or a quality that turns them on for any terrain with CPU heights, catalog or not. Remembered. */
export function setTerrainShadowMode(mode: 'off' | 'low' | 'medium' | 'high') {
  vs.terrainShadowMode = mode;
  _renderer?.setTerrainShadowMode(mode);
  savePrefs({ terrainShadowMode: mode });
}

export function setImageryLighting(mode: ImageryLightingMode) {
  vs.imageryLightingMode = mode;
  _renderer?.setImageryLightingMode(mode);
}

export function setLighting(mode: 'natural' | 'shadow' | 'flood') {
  if (!_renderer) return;
  vs.lightingMode = mode;
  _renderer.setLightingMode(mode);
  savePrefs({ lightingMode: mode });
}

/**
 * Switch camera mode on the controller's `modeSubject` — the same body the `M`
 * cycle uses, so the two agree after a free look lets go of the tracked body.
 * False, changing nothing, when the mode needs a body and there is none.
 */
export function setCameraMode(mode: CameraModeName): boolean {
  if (!_renderer) return false;
  const cc = _renderer.cameraController;
  const ok = cc.setModeForBody(mode, cc.modeSubject);
  syncCameraState();
  return ok;
}

/**
 * Switch camera mode, optionally re-parameterizing it onto a named object.
 *
 * The object is framed (`frameBody`) **before** the mode switch, and the order is not
 * cosmetic: `setModeForBody` only re-parameterizes the mode, so asking for
 * body-fixed/Mars while still tracking Cassini gives a camera locked to Mars's
 * rotation but orbiting Cassini — a picture that looks plausible and is wrong.
 */
export function setCameraModeForBody(mode: CameraModeName, bodyName?: string): boolean {
  if (!_renderer) return false;
  const cc = _renderer.cameraController;
  if (bodyName !== undefined && !frameBody(bodyName)) return false;
  const ok = cc.setModeForBody(mode, cc.trackedBody);
  syncCameraState();
  return ok;
}

export function cycleCamera(): CameraModeName {
  if (!_renderer) return CameraModeName.FREE_ORBIT;
  const next = _renderer.cameraController.cycleMode();
  syncCameraState();
  return next;
}

export function resetCamera() {
  if (!_renderer) return;
  _renderer.cameraController.resetToFreeOrbit();
  syncCameraState();
}

/** Physical objects in the loaded scene, with instruments opt-in for observer roles. */
export function bodyChoices(allowInstruments = false): BodyEntry[] {
  return vs.bodies.filter(body => body.role !== 'observation' && (allowInstruments || body.role !== 'instrument'));
}

export function syncBodies(universe: Universe) {
  const allBodies = universe.getAllBodies();
  vs.bodies = allBodies.map(b => ({
    name: b.name,
    visible: !b.startsHidden,
    classification: b.classification,
    role: catalogObjectRole(b),
    parentName: b.parentName,
  }));
  emit('load', vs.bodies.map(b => b.name));
  // Scene listeners first invalidate the old catalog's searches/selection.
  // Publish this catalog's activities afterwards so that reset cannot erase them.
  syncActivities(universe);
}

function syncActivities(universe: Universe) {
  vs.activities = [...universe.activities.list()];
  vs.activityMetadataAvailable = universe.activities.available;
  setCatalogActivities(vs.activities.map(activityEvent));
  emit('activities', vs.activities.length);
}

/**
 * Grow the timeline's full range to include [min, max], padded a little, and
 * the visible window with it when it was showing the whole range. Never
 * shrinks: data that arrives later only ever extends what can be navigated.
 */
export function extendTimelineBase(min: number, max: number) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return;
  if (min >= vs.scrubBaseMin && max <= vs.scrubBaseMax) return;
  const pad = Math.max(5, Math.min((max - min) * 0.05, 3600));
  const whole = vs.scrubMin === vs.scrubBaseMin && vs.scrubMax === vs.scrubBaseMax;
  vs.scrubBaseMin = Math.min(vs.scrubBaseMin, min - pad);
  vs.scrubBaseMax = Math.max(vs.scrubBaseMax, max + pad);
  vs.scrubBaseIsMission = false;
  if (whole) {
    vs.scrubMin = vs.scrubBaseMin;
    vs.scrubMax = vs.scrubBaseMax;
  }
}
