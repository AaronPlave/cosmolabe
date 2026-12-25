/**
 * The embeddable workspace's public types — everything a host programs
 * against. Kept free of Svelte so its declarations can be published
 * (`embed-types.ts` is the declaration entry; `embed.ts` the implementation).
 */
import type {
  CatalogJson, MissionActivity, MissionActivitySpec, MissionStateChange, MissionStateSource, Observation, SourceStatus,
} from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { AgentTools, AgentTransport, CapabilityTools, CapabilityToolsOptions, ImageryProvider as ControlImageryProvider, ViewerControl } from '@cosmolabe/control';

export type ImageryProvider = ControlImageryProvider<AbortSignal>;

/**
 * A renderer plugin for one scene. Its hooks receive the renderer's context
 * (`RendererContext` in `@cosmolabe/three`, with the scene, camera and body
 * meshes); the packaged types leave it opaque, since hosts do not install
 * three.js. A custom plugin is written against `@cosmolabe/three`'s
 * `RendererPlugin`, which fits this shape.
 */
export interface RendererPlugin {
  readonly name: string;
  onSceneSetup?(context: RendererPluginContext): void;
  onBeforeRender?(et: number, context: RendererPluginContext): void;
  onAfterRender?(et: number, context: RendererPluginContext): void;
  dispose?(): void;
}

/** The renderer's context, as the packaged types see it. */
export interface RendererPluginContext {
  readonly scene: unknown;
  readonly camera: unknown;
}

/** What a registration can ask of a scene before it is offered a plugin. */
export interface RendererPluginScene {
  /** Whether the loaded scene has a body of this name. */
  hasBody(name: string): boolean;
}

/** A trusted plugin the host offers to each scene it loads. */
export interface RendererPluginRegistration {
  /** Stable identifier; a registration whose id a built-in plugin or an earlier registration has is ignored. */
  readonly id: string;
  /** Whether this scene gets the plugin. Called once per scene. Omitted: every scene. */
  appliesTo?(scene: RendererPluginScene): boolean;
  /** A fresh plugin for one scene; the workspace owns it from here. */
  create(): RendererPlugin;
}

/** Major workspace features a host can leave out. All on in the standalone app. */
export interface WorkspaceUi {
  timeline: boolean;
  toolRail: boolean;
  /** Tool panels, inspector and probe readout. */
  analysisPanels: boolean;
  /** Offer the Observations browser when the scene contains records. */
  observationBrowser: boolean;
  catalogBrowser: boolean;
  homeScreen: boolean;
  /** Keyboard shortcuts while the workspace has focus. */
  shortcuts: boolean;
}

export interface ObservationArchiveQuery {
  /** The selected target. Ignored when `allTargets` is set. */
  target: string;
  /**
   * Search every archive target at once (providers with `supportsAllTargets`).
   * Requires a UTC range or product ID; body-specific filters (region,
   * resolution) do not apply. Records carry the archive's own target labels, and
   * `surfaceTargets` when the archive can say which bodies they show.
   */
  allTargets?: boolean;
  start?: string;
  end?: string;
  product?: string;
  detector?: string;
  offset: number;
  region?: { west: number; east: number; south: number; north: number };
  spatialMatch?: 'overlap' | 'inside';
  sort?: 'time' | 'resolution';
  maxResolutionM?: number;
  illumination?: Partial<Record<'incidence' | 'emission' | 'phase', { min?: number; max?: number }>>;
  replayOnly?: boolean;
}

export interface ObservationArchiveAvailability {
  surface: 'image' | 'footprint' | 'none' | 'unverified';
  replay: 'resident' | 'on-demand' | 'none' | 'unverified';
  message?: string;
  projectionReason?: string;
  /** Image calibration is known to be unsupported even if footprint geometry is unchecked. */
  imageCalibrationUnsupported?: boolean;
  replayReason?: string;
  retryInspection?: boolean;
}

export interface ObservationArchiveDetails {
  previewUrl?: string;
  sourceUrl?: string;
  calibratedUrl?: string;
  calibratedLookupFailed?: boolean;
  geometrySourceRevision?: string;
  availability?: ObservationArchiveAvailability;
  /**
   * The scene body the acquisition geometry was verified on, when it is not the record's own
   * `target`: the record is then shown on this body and keeps its target as the intended one.
   */
  surfaceTarget?: string;
  /** What a drawn image's registration rests on (detector, pointing, surface), and its known limits. */
  registration?: readonly string[];
  /**
   * Geometry checks beyond what the details' actions need (e.g. coverage across
   * an exposure, native-precision comparison), run only when asked and never
   * holding back replay. Resolves to the complete provenance notes, which it
   * also records in `availability.projectionReason`.
   */
  refine?(signal: AbortSignal): Promise<string>;
}

export interface ObservationArchiveProvider {
  readonly id: string;
  readonly name: string;
  readonly archiveName?: string;
  readonly targets: readonly string[];
  readonly detectors?: readonly string[];
  readonly defaults: Omit<ObservationArchiveQuery, 'offset'>;
  readonly needsRegion?: boolean;
  readonly resolutionLabel?: string;
  readonly supportsResolutionSort?: boolean;
  readonly supportsResolutionFilter?: boolean;
  readonly illuminationFilters?: readonly ('incidence' | 'emission' | 'phase')[];
  readonly supportsContainment?: boolean;
  readonly supportsReplay?: boolean;
  /** The archive can search UTC ranges and product IDs without naming a target. */
  readonly supportsAllTargets?: boolean;
  defaultReplayOnly?(target: string): boolean;
  /** Match catalog product IDs and resolve archive imagery independently of geometry. */
  photo?: {
    matches(productId: string): boolean;
    resolve(productId: string, size: 'thumbnail' | 'browse', signal: AbortSignal): Promise<string | undefined>;
  };
  previewFootprint?(record: ArchiveObservation, details?: ObservationArchiveDetails): Observation | null;
  availability?(record: ArchiveObservation): ObservationArchiveAvailability;
  /** Whether the live scene can replay this inspected acquisition immediately. */
  replayResident?(record: ArchiveObservation, details: ObservationArchiveDetails): boolean;
  /** Prepare live geometry for an inspected acquisition without moving the clock. */
  replay?(record: ArchiveObservation, details: ObservationArchiveDetails, signal: AbortSignal): Promise<void>;
  /** Optional archive metadata extent filter. Footprint containment is defined separately. */
  readonly supportsRegionBounds?: boolean;
  search(query: ObservationArchiveQuery, signal: AbortSignal): Promise<{
    records: readonly ArchiveObservation[];
    thumbnails?: ReadonlyMap<string, string>;
    total: number | null;
    more: boolean;
    status?: string;
    nextOffset?: number;
  }>;
  inspect(record: ArchiveObservation, signal: AbortSignal): Promise<ObservationArchiveDetails>;
  /** Optional calibrated conversion. The loader receives the projection residency cancellation signal. */
  load?(record: ArchiveObservation, details: ObservationArchiveDetails,
    signal: AbortSignal): Promise<{
      observation: Observation;
      image?: {
        kind: 'loader';
        /** Pixels in detector row order, as an ImageBitmap, canvas or raw RGBA8 buffer. */
        load(signal: AbortSignal): Promise<{ width: number; height: number; source: unknown; close?(): void }>;
      };
    }>;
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
  /** Trusted providers installed in each scene of this workspace. */
  imageryProviders?: readonly ImageryProvider[];
  /** Trusted, opt-in archive search adapters. Omitted: no archive search in embeds. */
  observationArchives?: readonly ObservationArchiveProvider[];
  /**
   * Trusted renderer plugins offered to each scene this workspace loads, after
   * the built-in ones. Each scene that a registration applies to gets a fresh
   * plugin from `create`, disposed when the scene is replaced or the workspace
   * unmounts; a registration that throws disables only itself. Catalogs stay
   * data: they never name or load a plugin. Stock registrations are in
   * `@cosmolabe/viewer/renderer-plugins`.
   */
  rendererPlugins?: readonly RendererPluginRegistration[];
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
  /** Scene-scoped observations. A catalog load releases every runtime source. */
  readonly observations: {
    replace(source: string, records: readonly Observation[]): readonly string[];
    remove(source: string): void;
  };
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

