/**
 * The embeddable workspace's public types — everything a host programs
 * against. Kept free of Svelte so its declarations can be published
 * (`embed-types.ts` is the declaration entry; `embed.ts` the implementation).
 */
import type {
  CatalogJson, MissionActivity, MissionActivitySpec, MissionStateChange, MissionStateSource, SourceStatus,
} from '@cosmolabe/core';
import type { AgentTools, AgentTransport, CapabilityTools, CapabilityToolsOptions, ViewerControl } from '@cosmolabe/control';

/** Major workspace features a host can leave out. All on in the standalone app. */
export interface WorkspaceUi {
  timeline: boolean;
  toolRail: boolean;
  /** Tool panels, inspector and probe readout. */
  analysisPanels: boolean;
  catalogBrowser: boolean;
  homeScreen: boolean;
  /** Keyboard shortcuts while the workspace has focus. */
  shortcuts: boolean;
  /**
   * Open an inspector (body details, the selected event's card and callout)
   * whenever something is selected. Off: selection only highlights, and
   * details open when asked for (selecting the same thing again, or the
   * context menu's Details). On in the standalone app, off when embedded.
   */
  autoInspect: boolean;
}

export interface MountOptions {
  /** Major workspace features. Defaults: everything but the catalog browser and home screen. */
  ui?: Partial<WorkspaceUi>;
  /**
   * Where the package's data assets (`cspice.wasm`, `stars.bin`) are served.
   * Defaults to the `assets/` directory beside the module, which is right
   * whenever the package's files are served as built. JavaScript chunks and
   * workers always load relative to the module.
   */
  assetBaseUrl?: string | URL;
  /** Mission-state sources to register at mount; more can be added later. */
  missionState?: readonly MissionStateSource[];
  /**
   * The Ask Cosmolabe prompt (#311), through the host's own model transport.
   * Omitted: no prompt. A host can still drive `agentTools` from an agent of
   * its own without offering the prompt.
   */
  /** Fixed tools are the default; discovery is opt-in pending broader performance evidence. */
  ask?: { transport: AgentTransport; toolMode?: 'fixed' | 'discovery' };
  /** Trusted discovery/permission policy shared by capabilities and embedded Ask. */
  capabilities?: Pick<CapabilityToolsOptions, 'omitted' | 'allowExternal' | 'confirmExternal' | 'onReceipt'>;
}

/** A catalog given as data. Relative paths inside it resolve against `baseUrl` (default: the page). */
export interface CatalogInput {
  json: CatalogJson;
  baseUrl?: string | URL;
  /** Display name; defaults to the catalog's own. */
  name?: string;
}

/** The host's view of mission-state sources; see `MissionStateSource`. */
export interface MissionStateApi {
  addSource(source: MissionStateSource): void;
  replaceSource(source: MissionStateSource): void;
  removeSource(id: string): boolean;
  sourceIds(): string[];
  status(id: string): SourceStatus | undefined;
  onChange(listener: (change: MissionStateChange) => void): () => void;
}

/**
 * Host-owned mission activities, shown on the existing timeline lanes.
 * Each owner's records replace that owner's previous ones atomically and never
 * touch catalog-owned records; they persist across catalog loads.
 */
export interface HostActivities {
  /** Validate (strictly, atomically) and show `specs` as `owner`'s activities. Throws on invalid input or an ID clash. */
  replace(owner: string, specs: readonly MissionActivitySpec[]): readonly MissionActivity[];
  remove(owner: string): boolean;
  owners(): string[];
}

/**
 * One observation a host supplies (e.g. a simulation's imaging result): the
 * core `Observation` fields in their Cosmographia-style form — `groups` of
 * `{ startTime, endTime, obsRate? }` (ISO UTC ending in Z, or ET seconds), a
 * given `coverage` (`{ kind: 'footprint', polygonLonLat }`, one polygon per
 * group for per-exposure footprints) — plus `observer`, `instrument`,
 * `provenance` and a `requestedRegion` it was evaluated against.
 */
export interface HostObservationSpec {
  name: string;
  /** The observed body (its body-fixed frame is the polygons' frame). */
  target: string;
  groups: readonly { startTime: string | number; endTime: string | number; obsRate?: number }[];
  /** Vertices are `[lon, lat]` (draped on streamed terrain) or `[lon, lat, heightKm]` above `heightDatum` (placed exactly, never re-draped). */
  coverage: { kind: 'footprint'; polygonLonLat: readonly (readonly (readonly [number, number] | readonly [number, number, number])[])[] };
  instrument?: string;
  observer?: string;
  campaign?: string;
  provenance?: import('@cosmolabe/core').DataProvenance;
  requestedRegion?: { name?: string; label?: string; polygonLonLat: readonly (readonly [number, number] | readonly [number, number, number])[] };
  /** Required with heights: the sphere they are measured from (e.g. the producer's terrain reference radius). */
  heightDatum?: { kind: 'sphere'; radiusKm: number };
  footprintColor?: readonly [number, number, number];
  footprintOpacity?: number;
  fillInObservations?: boolean;
}

/**
 * What a host's simulation says an instrument is doing: `acquiring`
 * (exposing / collecting), `standby` (powered, not acquiring) or `off`, over
 * [start, end) intervals (ISO UTC ending in Z, or ET seconds). A time no
 * interval covers is unknown — never treated as acquiring.
 */
export interface HostSensorStateSpec {
  /** The catalog's Sensor body name. */
  sensor: string;
  /** May be empty: the sensor is then host-managed with its state unknown (not acquiring) throughout. */
  intervals: readonly { start: string | number; end: string | number; state: 'off' | 'standby' | 'acquiring' }[];
}

/**
 * Host-owned sensor activity. A sensor with host state shows its FOV while
 * acquiring, while inspected (instrument view open, or selected), or when
 * `showIdle(true)`; a sensor no host reports on keeps the catalog behaviour.
 */
export interface HostSensors {
  /** Validate (all or nothing) and set `owner`'s sensor states, replacing its previous ones. Throws on invalid input. */
  replace(owner: string, specs: readonly HostSensorStateSpec[]): void;
  remove(owner: string): boolean;
  /** "Show FOV": draw host-reported sensors' FOVs whatever their state. */
  showIdle(shown: boolean): void;
  /** The state now: null when no host reports on the sensor, 'unknown' outside every interval. */
  stateAt(sensor: string): 'off' | 'standby' | 'acquiring' | 'unknown' | null;
}

/** What the operator clicked: one footprint of a host observation, or its requested region. */
export interface HostObservationPick {
  owner: string;
  name: string;
  /** Polygon index; null when the requested region was clicked. */
  footprint: number | null;
  region: boolean;
  /** The footprint's exposure epoch (ET), when the observation has one group per polygon. */
  et: number | null;
}

/**
 * Host-owned observations: read-only scene content (not editable geography),
 * drawn whatever the clock and draped on streamed terrain. Each owner's list
 * replaces its previous one; they persist across catalog loads.
 */
export interface HostObservations {
  /** Validate (all or nothing) and show `specs` as `owner`'s observations. Throws on invalid input. */
  replace(owner: string, specs: readonly HostObservationSpec[]): void;
  remove(owner: string): boolean;
  /** Emphasize one footprint or a requested region; null clears. */
  select(selection: { owner: string; name: string; footprint?: number | null; region?: boolean } | null): void;
  /** Called when the operator clicks a host observation in the scene. */
  onSelect(listener: (pick: HostObservationPick) => void): () => void;
}

/**
 * What a host action was used on: the host's tool itself, a surface point
 * (planetocentric latitude, east longitude in [-180, 180), from the point's
 * body-fixed position in `frame`), or a shape (its geometry as GeoJSON
 * coordinates, `[lon, lat]` degrees normalized to north/east and [-180, 180)
 * on the layer's `datum`, which the host should check rather than assume).
 */
export type HostActionTarget =
  | { kind: 'tool' }
  | { kind: 'surface-point'; body: string; frame: string | null; latDeg: number; lonDeg: number; bodyFixedKm: readonly [number, number, number] }
  | {
    kind: 'feature'; body: string; frame: string; layerId: string; featureId: string; name: string;
    geometry: { type: string; coordinates: unknown };
    datum: { kind: 'sphere'; radiusKm: number } | { kind: 'ellipsoid'; radiiKm: readonly [number, number, number] };
    properties: Record<string, unknown>;
  };

export interface HostActionEvent {
  /** The action's, field's or toggle's id. */
  action: string;
  target: HostActionTarget;
  /** A field's new text, or a toggle's new state. */
  value?: string | boolean;
}

/** A button. `disabled` as a string says why. `draw` starts the workspace's own drawing tool on `body` instead of calling the host. */
export interface HostAction {
  id: string;
  label: string;
  hint?: string;
  primary?: boolean;
  disabled?: boolean | string;
  draw?: 'polygon' | 'point';
  body?: string;
}

export interface HostToolSection {
  title?: string;
  /** Label/value pairs. */
  rows?: readonly (readonly [string, string])[];
  notes?: readonly HostNotice[];
  fields?: readonly { id: string; label: string; type: 'text' | 'number' | 'datetime'; value: string; hint?: string; disabled?: boolean }[];
  toggles?: readonly { id: string; label: string; checked: boolean; hint?: string }[];
  /** A list, each entry with its own actions (e.g. staged targets). */
  items?: readonly { id: string; label: string; detail?: string; tone?: HostNotice['tone'] | 'success'; actions?: readonly HostAction[] }[];
  actions?: readonly HostAction[];
}

/** The host's tool: one rail entry and panel, closed until the operator opens it. */
export interface HostToolSpec {
  label: string;
  icon?: 'plan' | 'target' | 'satellite';
  sections: readonly HostToolSection[];
}

/** An action offered on a surface point (context menu, point probe) or a selected shape (its callout). */
export interface HostContextAction {
  id: string;
  label: string;
  hint?: string;
  on: 'surface-point' | 'feature';
  /** For shapes: the geometry types it takes (any when absent). */
  geometry?: readonly ('Point' | 'MultiPoint' | 'LineString' | 'MultiLineString' | 'Polygon' | 'MultiPolygon')[];
  /** Only on this body. */
  body?: string;
  disabled?: boolean | string;
}

/** A brief message over the scene, for what needs the operator's attention. */
export interface HostNotice {
  tone: 'info' | 'warning' | 'error' | 'success';
  text: string;
}

/** Host UI drawn in the workspace's own chrome; see `lib/host-extension.svelte.ts`. */
export interface HostExtensions {
  /** Offer (or update, or with null withdraw) the host's tool. It does not open by itself. */
  setTool(spec: HostToolSpec | null): void;
  openTool(): void;
  closeTool(): void;
  isToolOpen(): boolean;
  setContextActions(actions: readonly HostContextAction[]): void;
  /** Null clears. The operator can dismiss it. */
  setNotice(notice: HostNotice | null): void;
  onAction(listener: (event: HostActionEvent) => void): () => void;
}

/**
 * A read-only planning layer (targets, regions, coverage): drawn, labelled
 * and selectable like any geographic layer, never editable, kept across
 * catalog loads. `coordinates` states its conventions; `style` is a
 * geographic layer style (version 1), e.g. `{ version: 1, point: { shape:
 * 'crosshair', sizePx: 22 }, labels: { field: 'name' } }`.
 */
export interface HostLayerSpec {
  id: string;
  name: string;
  body: string;
  coordinates: import('@cosmolabe/core').GeographicCoordinates;
  geojson: { type: 'FeatureCollection'; features: readonly unknown[] };
  color?: string;
  style?: Record<string, unknown>;
  visible?: boolean;
}

export interface HostLayers {
  /** Validate (all or nothing) and show `owner`'s layers, replacing its previous ones. Throws on invalid input. */
  replace(owner: string, specs: readonly HostLayerSpec[]): void;
  remove(owner: string): boolean;
}

/** A host owner whose activities could not be shown in a newly loaded scene. */
export interface ActivityConflict {
  readonly owner: string;
  readonly message: string;
}

export interface CosmolabeViewer {
  /** The viewer's control port, with every optional capability implemented. */
  readonly control: Required<ViewerControl>;
  /**
   * `control` as typed tools for a language-model agent: JSON-schema inputs,
   * strict validation, bounded scene reads, observed flight completion,
   * supersession and manual-takeover guards. The same tools the built-in
   * prompt uses; see docs/agent-tools.md.
   */
  readonly agentTools: AgentTools;
  /** Versioned discovery and verified receipts for this viewer's shared control operations. */
  readonly capabilities: CapabilityTools;
  readonly missionState: MissionStateApi;
  readonly activities: HostActivities;
  readonly observations: HostObservations;
  readonly sensors: HostSensors;
  readonly extensions: HostExtensions;
  readonly layers: HostLayers;
  /**
   * Called when the operator changes the native timeline's window (zoom,
   * pan, follow) — not when the host set it with `setTimeWindow`. UTC ISO.
   */
  onTimeWindow(listener: (window: { start: string; end: string }) => void): () => void;
  /**
   * Change workspace features after mount (e.g. show the native timeline when
   * the host expands the viewer). Only the given keys change.
   */
  setUi(partial: Partial<WorkspaceUi>): void;
  /**
   * Show exactly [start, end] (ISO UTC ending in Z, or ET seconds) on the
   * native timeline — the host's own view window — without moving the clock.
   * The timeline's navigable range grows to include it.
   */
  setTimeWindow(window: { start: string | number; end: string | number }): void;
  /**
   * Load a catalog (URL, or data), replacing the scene. Resolves when the
   * scene's initial assets have settled; rejects — leaving the previous scene
   * up — when it cannot load. Rejects with `ActivityConflictError` when the
   * scene loaded but host activities clash with its records.
   */
  loadCatalog(catalog: string | URL | CatalogInput): Promise<void>;
  /** Release everything. Idempotent. Every handle from this mount (control, missionState, activities) throws afterwards. */
  dispose(): Promise<void>;
}

