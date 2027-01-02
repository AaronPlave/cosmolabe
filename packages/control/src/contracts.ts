import type { ImageryFrameRegistration, ImageryDiscovery, ImageryDiscoveryOptions, ImageryDiscoveryPage, ImagerySelection, RuntimeImageryProvenance } from './imagery.js';
import type { MeasurementDefinition, TerrainDatum, GeographicLayerStyle, GeographicEditOperation, GeographicCoordinates, ConfiguredEventQuery, ContinuousProfileConfiguration, EventQuery, GeometryEvent } from '@cosmolabe/core';
import type { ViewStateV1 } from './view-state.js';
import type { GridSettings } from './grid.js';
/**
 * The `ViewerControl` port — the contract a Cosmolabe viewer offers a host.
 *
 * Two properties are deliberate and load-bearing:
 *
 * **It reads as well as writes.** A write-only port makes host control half a
 * feature: an app embedding the viewer can push state at it but never build UI
 * around it, and a command palette cannot label a toggle without knowing which
 * way it is currently set.
 *
 * **Optional methods are the capability declaration.** A host that cannot
 * record video simply does not implement `record`, and the interpreter raises a
 * located error at the statement that needed it. A silent no-op there is the
 * worst outcome available: the script "succeeds" and the recording does not
 * exist.
 *
 * Every write method returns `false` for "no such name", following
 * `applyNamedViewpoint`, `CameraController.goToViewpoint` and
 * `Universe.getBody`. The host does not raise: it does not know the line number.
 * The interpreter, which does, turns that `false` into a located error.
 */

/** Existing timeline profile definition; IDs belong to the current scene. */
export interface ScriptProfileDefinition {
  id: string;
  label?: string;
  profile: ContinuousProfileConfiguration;
  enabled?: boolean;
  visible?: boolean;
}
export interface ScriptProfileInfo {
  scene: number | null;
  status: 'available' | 'partial' | 'unavailable' | 'missing-profile' | 'scene-reloaded';
  definition: ScriptProfileDefinition | null;
  resolved: ContinuousProfileConfiguration | null;
  /**
   * The native timeline row as last drawn. `missing` counts every null sample,
   * including those still being computed (`pending`). `gaps` are runs of
   * settled missing samples with a drawn sample on each side, by those two
   * samples' epochs: where the trace breaks, not certified coverage intervals.
   */
  timeline: { present: boolean; traceVisible: boolean; window: { start: number; end: number }; samples: number; missing: number; pending: number; gaps: { start: number; end: number }[] };
  limitations: string[];
}
/** Exact evaluations of the existing display quantity; never interpolated. */
export interface ScriptProfileSample { et: number; utc: string; value: number | null }
export interface ScriptProfileSampleRequest { start: number; end: number; count?: number }
export interface ScriptProfileData {
  scene: number | null;
  id: string;
  /** `unsupported`: this read cannot be made here at all; `unsupported` says why. */
  status: ScriptProfileInfo['status'] | 'unsupported';
  /**
   * Why the read is unsupported, or null: `streamed-catalog` (direct reads
   * are not made in a streamed catalog; the timeline samples in a worker) or
   * `site-frame` (the profile's site frame does not turn with its body).
   */
  unsupported?: { reason: 'streamed-catalog' | 'site-frame'; message: string } | null;
  quantity: string | null;
  unit: string | null;
  bodies: ContinuousProfileConfiguration['bodies'] | null;
  requestedWindow: { start: number; end: number };
  /** Intersection with the configured profile window; null when disjoint. */
  window: { start: number; end: number } | null;
  samples: ScriptProfileSample[];
  missing: number;
  /** Runs of missing sampled epochs, not certified continuous coverage intervals. */
  gaps: { start: number; end: number; samples: number }[];
  /** Earliest on ties; extrema of these samples only, never refined/certified. */
  minimum: ScriptProfileSample | null;
  maximum: ScriptProfileSample | null;
  sampling: { method: 'exact-point' | 'uniform'; requestedCount: number; maxCount: number; stepSeconds: number | null; coverage: 'not-certified'; interpolation: 'none' };
  limitations: string[];
}
export interface ScriptProfileOptions {
  quantities: { id: string; label: string; unit: string }[];
  window: { start: number; end: number };
  limitations: string[];
}

/** A three-component vector, in the units the method documents. */
export type ScriptVec3 = readonly [number, number, number];

/**
 * A time a script asked for, before the host has resolved it.
 *
 * The port takes this rather than a number because resolving a calendar string
 * is the *host's* job and the answer depends on what it has loaded: with SPICE
 * furnished, `str2et` accepts day-of-year and JD forms; without it, only the
 * calendar forms core's `etFromCalendarString` handles. The language cannot
 * know which, so it hands over what the author wrote.
 */
export type ScriptTime =
  /** Seconds past J2000 (ephemeris time), given numerically. */
  | { readonly kind: 'et'; readonly et: number }
  /** A calendar string, exactly as written in the script. */
  | { readonly kind: 'calendar'; readonly text: string };

/**
 * How `flyTo` travels: straight at the destination, or by pulling back first
 * to show where the camera is looking and the destination together, then
 * approaching. An overview flight from a camera already that far back is a
 * direct one. See `docs/navigation.md`.
 */
export type FlightPath = 'direct' | 'overview';

/** A camera flight in progress, as `getFlight` reports it. */
export interface ScriptFlight {
  /**
   * Names the flight from its start to its end: `flightEnd` reports the same
   * id, so a caller can tell its own flight's end from another command's. An
   * overview keeps its id through its pull-back and approach.
   */
  readonly id: number;
  /** The object the flight lands on; null for a flight to a viewpoint. */
  readonly target: string | null;
  readonly path: FlightPath;
}

/** Which way `circleCenter` moves the camera on screen. */
export type CircleDirection = 'right' | 'left' | 'up' | 'down';

/** A frame captured by the `screenshot` verb. */
export interface ScriptImage {
  /** PNG data URL of the captured frame. */
  readonly dataUrl: string;
  /** The label the script asked for, if any. */
  readonly label?: string;
}

/**
 * Camera pose, as the port reports and accepts it.
 *
 * `target` is not optional decoration. Position and up alone do not say where
 * the camera is *pointing*: the viewer orbits and looks at `target`, so a pose
 * without it reproduces where the camera stands and not what it sees.
 *
 * All three are in the scene's current frame, which is the tracked object when
 * one is tracked and the world origin otherwise — so a pose captured while
 * tracking Titan is relative to Titan, and means something else if replayed
 * while tracking nothing. `snapshot()` emits the tracking first for that reason.
 */
export interface ScriptCamera {
  /** Eye position in km. */
  readonly position: ScriptVec3;
  /** The point the camera orbits and looks at, in km. */
  readonly target: ScriptVec3;
  /** Camera up vector (unit). */
  readonly up: ScriptVec3;
  /** Vertical field of view, in degrees. */
  readonly fov: number;
}

/**
 * Events a host can observe.
 *
 * Subscriptions belong to the viewer, not to a scene: they keep firing across
 * catalog loads, and end only with their disposer (or the viewer's disposal).
 */
export interface ScriptEventMap {
  probe: { scene: number };
  events: { scene: number };
  instruments: { scene: number; selected: string | null };
  bookmarks: { scene: number };
  places: { scene: number; selected: string | null };
  measurements: { scene: number; selected: string | null; count: number };
  geographic: { scene: number; selected: { layer: string; feature: string } | null };
  surface: { scene: number; body: string };

  /** The selected object changed. `name` is null when the selection cleared. */
  select: { name: string | null };
  /**
   * Scene time moved. Seeks are delivered at once; continuous playback is
   * coalesced to a few notifications a second, the last always carrying the
   * clock's current value. `cause` tells a host's own `setTime` (`host`)
   * from the viewer's scrubber, keys and scripts (`viewer`) and from the
   * running clock (`playback`), so a host mirroring time can ignore its echo.
   */
  time: { et: number; cause?: 'host' | 'viewer' | 'playback' };
  /** A scene's object list is up; its models and textures may still be loading. */
  load: { objects: readonly string[] };
  /** The scene's initial models, textures and trails settled: it is presentable. */
  ready: { objects: readonly string[] };
  /** Playback started, stopped or changed rate. */
  playback: { playing: boolean; rate: number };
  /** The scene's mission activities changed: a catalog load or a host update. */
  activities: { count: number };
  /** The selected mission activity changed; null when none is selected. */
  activitySelect: { id: string | null };
  /** The person navigated the camera, including between flights. */
  cameraInput: Record<string, never>;
  /**
   * A camera flight ended. `outcome` says how: it `arrived`; it was `stopped`
   * by `stopFlight` or another camera command (a cut, a reset, a newer
   * flight); or the person's own navigation — a drag, a wheel zoom, a pinch,
   * a movement key — `interrupted` it where it was. `id` is the ended
   * flight's `ScriptFlight.id`.
   *
   * Told once the command that ended the flight has finished, and an `arrived`
   * once the camera holds its landing (tracking and origin applied), so a
   * listener sees the camera as the flight left it and may issue another
   * camera command.
   */
  flightEnd: { id: number; target: string | null; path: FlightPath; outcome: FlightOutcome };
}

/** How a camera flight ended; see `ScriptEventMap.flightEnd`. */
export type FlightOutcome = 'arrived' | 'stopped' | 'interrupted';

export type ScriptEventName = keyof ScriptEventMap;

/** How `gotoCoordinates` reads its coordinates and places the camera. */
export interface CoordinateNavigationOptions {
  latitude?: 'planetocentric' | 'planetographic';
  longitude?: 'east' | 'west';
  view?: SurfaceView;
  /** Fly over this many seconds instead of cutting. */
  seconds?: number;
  /** Fly, over the viewer's own duration. */
  animate?: boolean;
  /** Altitude (overhead), slant range (oblique) or eye height (surface), km. */
  rangeKm?: number;
}

/** The views `gotoCoordinates` offers. */
export type SurfaceView = 'overhead' | 'oblique' | 'surface';

/**
 * The control and observation surface of a Cosmolabe viewer.
 *
 * This is the contract; `window.cosmo` is one binding of it. Nothing in the
 * design may require a global, and no method may reach for one — an embedded
 * app, a test, or a future integration holds an instance directly.
 */
/** Renderer-independent activity projection; all bounds are shared-clock ET. */
export interface ScriptActivity {
  readonly enabled?: boolean;
  readonly showInSummary?: boolean;
  /** Mission overview curation (`landmark`, `major`, `minor`) and a short label. */
  readonly overview?: { readonly priority?: 'landmark' | 'major' | 'minor'; readonly shortLabel?: string };
  readonly id: string; readonly name: string; readonly kind: string;
  readonly vehicle: string; readonly body: string;
  readonly mission?: string;
  readonly group?: string;
  readonly target?: string;
  /** The named place the catalog says the activity happened at (a flight's airfield, say); a name, not a link. */
  readonly site?: string;
  /**
   * What the record points at. `location` is a place ref: the only direct
   * link from an activity to a place. A record with a `site` and no
   * `location` is tied to a place by name alone, if at all.
   */
  readonly references?: {
    readonly trajectory?: string; readonly sourceSegment?: string; readonly location?: string; readonly viewpoint?: string;
    readonly objects?: readonly string[];
  };
  readonly start: number; readonly end: number;
  readonly temporality: 'instant' | 'interval';
  readonly provenance: { readonly source: string; readonly version: string; readonly authority: string; readonly timing: string; readonly limitations: string; readonly uncertaintySeconds?: number };
  /**
   * How the activity ended, when the catalog says. Absent means unknown, not
   * completed. A failed activity keeps its true start and end.
   */
  readonly outcome?: { readonly status: 'completed' | 'failed'; readonly reason?: string };
}
export interface ScriptActivityFilter { vehicle?: string; kind?: string }

/** Whether part of an object's state exists at an epoch, and why not (core's `StateAvailability`). */
export interface ScriptAvailability {
  /** Declared evaluable ET intervals, when the source supplies them. */
  readonly coverage?: readonly { readonly start: number; readonly end: number }[];
  readonly available: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly sourceId?: string;
  readonly classification?: string;
  /**
   * On an unavailable answer, the loaded kernels around the epoch, each with
   * its windows and how it bears on the epoch. Candidates only: the segment
   * SPICE would evaluate is not determined. Present only where SPICE names the
   * files (a CK rotation that declares its `ckId`, a SPICE trajectory).
   */
  readonly kernels?: readonly {
    readonly kernel: string;
    readonly coverage: readonly { readonly start: number; readonly end: number }[];
    readonly relation: 'covers-epoch' | 'last-before' | 'next-after';
  }[];
  /**
   * Set on an available attitude shown in its rotation's fallback frame (a
   * part's rest pose) because the primary frame had no data there. Such an
   * answer carries no coverage of the primary attitude.
   */
  readonly fallbackFrame?: string;
}

/** An object's state as an external system states it; see `getObjectState`. */
export interface ScriptObjectState {
  readonly et: number;
  readonly frame: string;
  readonly center: string | null;
  /** km, relative to `center`, in `frame`; null when unavailable. */
  readonly position: ScriptVec3 | null;
  /** Scalar-first quaternion taking vector coordinates from `frame` to the body frame (v_body = q v_frame q*); null when unavailable. */
  readonly attitude: readonly [number, number, number, number] | null;
  readonly positionAvailability: ScriptAvailability;
  readonly attitudeAvailability?: ScriptAvailability;
}

/**
 * The scene bound to the viewer, as `getScene` reports it.
 *
 * `id` changes with every scene bound, including a reload of the same
 * catalog. Place refs, imagery layer IDs and activity IDs are scoped to the
 * scene they were read from: a caller holding one across a load compares `id`
 * rather than letting it resolve against a different catalog's records.
 *
 * The actions that take one of those IDs (`gotoPlace`, `selectActivity`,
 * `seekActivity`, `setImageryVisible`, `setImageryOpacity`, `setImageryInterpolation`) accept the scene
 * the caller read it from, as `scene`, and throw instead of acting when the
 * viewer has since bound another. A caller that issues commands later than it
 * read them, such as an agent's queued tool call, passes it: two catalogs can
 * reuse a ref, and the older command would otherwise act on the newer scene's
 * record of that name.
 */
/** Current distance to a mapped Place anchor; separate from a time-dependent event search. */
export interface ScriptPlaceDistance {
  status: 'available' | 'unavailable';
  object: string; place: string; placeName: string; body: string; et: number;
  frame: string; datum: TerrainDatum;
  distanceKm: number | null;
  coverage: 'available-at-epoch' | 'unavailable';
  sourceClassification: string;
  accuracyKm: null;
  reason: string | null;
  limitations: readonly string[];
}

export interface ScriptScene {
  readonly id: number;
  /** The catalog's display name; null when it has none. */
  readonly catalog: string | null;
  /** The initial models, textures and trails have settled (the `ready` event). */
  readonly ready: boolean;
}

/**
 * A named place (#191): a point feature of one of the scene's geographic
 * layers — a Gazetteer name, or a mission or user site.
 *
 * `ref` is the stable reference (the layer and feature IDs, or the source's
 * own `placeRef`), unique within the scene; `name` is a display label and is
 * not. Coordinates are planetocentric latitude and east longitude, degrees,
 * as `gotoCoordinates` reads them by default.
 */
export interface ScriptPlace {
  readonly ref: string;
  readonly name: string;
  readonly body: string;
  /** The geographic layer the place comes from, and its feature within it. */
  readonly layer: { readonly id: string; readonly name: string };
  readonly feature: string;
  readonly kind: string;
  readonly origin: 'nomenclature' | 'geography' | 'mission/user';
  readonly latitude: number;
  readonly longitude: number;
  /** The source's indicative extent; absent when the source does not say. */
  readonly diameterKm?: number;
  /**
   * The source's own attributes for the place (a mission site's `Flight`,
   * `Earth_Date`, …), as the layer states them: strings, numbers and
   * booleans only, bounded. The evidence a caller can cite for what a place
   * is; absent when the layer carries none.
   */
  readonly fields?: Readonly<Record<string, string | number | boolean>>;
  /** Trusted local provenance: may contain private URLs/paths. Model-facing reads must project it separately. */
  readonly source: { readonly kind: 'catalog' | 'local-file' | 'user'; readonly identity?: string; readonly revision?: string };
  /** Null when the place can be navigated to; otherwise why not. */
  readonly unavailable: string | null;
}

/** One layer of a body's streamed imagery stack (#123), bottom to top. */
export interface ScriptImageryLayer {
  readonly runtime?: RuntimeImageryProvenance;
  readonly id: string;
  readonly name: string;
  /** Who serves the data. */
  readonly attribution: string;
  /** The full product name; null when the catalog gives none. */
  readonly description: string | null;
  readonly role: 'base' | 'overlay';
  /** False for the base, which cannot be turned off. */
  readonly optional: boolean;
  readonly visible: boolean;
  readonly opacity: number;
  /** Editable pixel interpolation where supported by the surface renderer. */
  readonly interpolation?: 'smooth' | 'nearest';
  /** Coverage `[west, south, east, north]` in degrees; null for a global layer. */
  readonly bounds: readonly [number, number, number, number] | null;
  /** Native ground resolution in m/px as the provider advertises it; null when unstated. */
  readonly resolutionMeters: number | null;
  /** The provider's illumination declaration for the raster, independent of any date. */
  readonly illumination?: 'baked' | 'reflectance' | 'night' | 'unknown';
  /**
   * Present only for time-indexed imagery: which observation (acquisition) day
   * the layer depicts, which is not the simulation epoch. `date` is the day on
   * screen, null when none is shown (see `state`). When `offsetDays` is not 0
   * the day shown is not the day requested.
   */
  readonly time?: {
    readonly policy: 'fixed' | 'follow-simulation' | 'latest';
    readonly semantics?: 'acquisition' | 'valid' | 'unspecified';
    readonly cadence: 'day';
    readonly date: string | null;
    readonly requestedDate: string | null;
    readonly state: 'exact' | 'nearest' | 'before-range' | 'after-range' | 'no-data' | 'not-yet-published' | 'invalid';
    readonly offsetDays: number;
    /** A change of what is shown (to another day, or to none) is waiting out the throttle; the layer is not settled. */
    readonly pending: boolean;
    readonly rangeStart: string | null;
    readonly rangeEnd: string | null;
    /** `baked`: the image carries the Sun of its acquisition, and the viewer still shades the globe by the simulated Sun, so lighting is applied twice. Nothing un-lights the image. */
    readonly illumination: 'baked' | 'reflectance' | 'unknown';
  };
  /**
   * Which product the layer is, as the catalog names it, apart from its
   * display name and who serves it. The endpoint is an HTTP(S) provider origin
   * only (null for other resources), never a path, userinfo, query or fragment.
   * It identifies the provider, not the dataset. Catalog layer IDs identify datasets
   * only when explicitly supplied by the catalog author.
   */
  readonly source: {
    readonly type: string;
    readonly endpoint: string | null;
    /** The service's layer identifier; null when the catalog gives none. */
    readonly layer: string | null;
    readonly tileMatrixSet: string | null;
    readonly crs?: string;
    readonly frame?: string;
    readonly frameRegistration?: ImageryFrameRegistration;
  };
  /** Request outcome so far this session: none yet, all good, some tiles failed, or the source failed. */
  readonly status: 'idle' | 'ok' | 'partial' | 'failed';
  /**
   * What the layer adds to the current view; null while it is not drawn. A
   * layer can be on and still draw nothing here: out of its coverage, or too
   * far out for its data.
   */
  readonly view: {
    readonly drawn?: boolean;
    readonly inCoverage: boolean;
    readonly zoomLevel: number | null;
    readonly minZoom: number;
    readonly missingTiles: number;
    readonly degradedTiles: number;
    /** Matrix readback for the virtual tiles currently used by the view. */
    readonly sourceMatrices?: {
      readonly finest: string;
      readonly requested: readonly string[];
      readonly displayed: readonly string[];
      readonly readBudgetTiles: number;
      readonly fallbackTiles: number;
    };
    readonly refiningTiles?: number;
    readonly atSourceLimit?: boolean;
    readonly cacheFull: boolean;
  } | null;
}

/** A body's streamed surface, as `getImagery` reports it. */
export interface ScriptImagery {
  readonly body: string;
  /**
   * What the body is drawing: its static map (`static`, `preloading`), the
   * streamed surface (`waiting` for tiles, `streamed`), or its static map
   * because the stream failed (`fallback`). Null without a streamed surface.
   */
  readonly surface: 'static' | 'preloading' | 'waiting' | 'streamed' | 'fallback' | null;
  /**
   * The streamed surface is imagery draped on the ellipsoid, with no
   * physical terrain behind it: imagery detail is not elevation.
   */
  readonly imageryOnly: boolean;
  readonly layers: readonly ScriptImageryLayer[];
}

/** One configured surface product. Null observations mean the runtime does not know. */
export interface ScriptSurfaceProduct {
  readonly kind: 'terrain' | 'cube-imagery' | 'baseMap' | 'normalMap' | 'displacementMap' | 'bumpMap' | 'imagery';
  readonly endpoint: string | null;
  readonly configured: true;
  /** Declared product metadata only; filenames do not establish scientific provenance. */
  readonly source: { readonly id: string | null; readonly revision: string | null; readonly kind: string | null; readonly attribution?: string | null; readonly url?: string | null };
  readonly frame: string | null;
  readonly datum: { readonly verticalDatum: string | null; readonly heightConvention: string | null; readonly referenceShape?: TrajectoryExtremaQuery['reference'] | null } | null;
  readonly resolutionMeters: number | null;
  /** Declared cube layout identifier; distinct from the body's render frame. */
  readonly crsId?: string | null;
  /** Pyramid levels describe representation detail, not source accuracy. */
  readonly lod?: { readonly minLevel: number; readonly maxLevel: number } | null;
  readonly runtime: {
    /** Manager/manifest initialized; does not mean every tile loaded. */
    readonly ready: boolean | null;
    /** At least some product data resident; does not establish complete coverage. */
    readonly loaded: boolean | null;
    readonly manifestFailed?: boolean | null;
    readonly failedRequests: number | null;
    readonly drawn: boolean | null;
    /** Complete current-view coverage, when explicitly observable. */
    readonly coversView: boolean | null;
    /** Cube base imagery covers every currently drawn terrain block; excludes missing geometry. */
    readonly coversDrawnTiles?: boolean | null;
  };
}

export interface ScriptSurfaceData {
  /** Physical catalog radii, independent of render scale and terrain heights. */
  readonly referenceShape?: TrajectoryExtremaQuery['reference'] | null;
  readonly body: string;
  readonly bodyFrame: string | null;
  readonly surface: ScriptImagery['surface'];
  readonly terrain: ScriptSurfaceProduct | null;
  readonly cubeImagery: ScriptSurfaceProduct | null;
  readonly textures: readonly ScriptSurfaceProduct[];
  /** Other configured imagery products, including those not initialized yet. */
  readonly imageryProducts: readonly ScriptSurfaceProduct[];
  /** Independently managed layers; an empty list says nothing about products above. */
  readonly overlays: readonly ScriptImageryLayer[];
}

/** Scene-scoped semantic reads and edits. Definitions come from core, never renderer samples. */
export interface ScriptSceneOptions { scene?: number }
export interface ScriptGeographicLayer {
  readonly id: string; readonly name: string; readonly body: string | null; readonly frame: string | null;
  readonly status: 'ready' | 'error'; readonly diagnostics: readonly { code: string; severity: 'warning' | 'error' }[];
  readonly features: number; readonly visible: boolean; readonly editable: boolean;
  readonly navigationUnavailable: string | null; readonly style: GeographicLayerStyle;
}
export interface ScriptGeographicFeature {
  readonly id: string; readonly name: string; readonly type: string;
  /** Original typed GeoJSON ID used by core edit operations; null for source-order-only IDs. */
  readonly sourceId: string | number | null;
  /** A Point feature's [longitude, latitude] in its layer's convention; absent for other geometry. */
  readonly point?: readonly [number, number];
}
export interface ScriptSurfaceAppearance {
  hillshade: boolean; contours?: boolean; contourOpacity?: number; contourColor?: string;
  contourDensity?: number; contourIntervalKm?: number; contourLabels?: boolean;
  azimuthDeg: number; elevationDeg: number; contrast: number;
  baseColor: 'imagery' | 'elevation' | 'neutral'; imageryAmount: number;
  palette: 'terrain' | 'blue-gold' | 'grayscale'; minKm: number; maxKm: number;
}
/** Current-view observations only. No region prefetch or planetary coverage claim. */
export type ScriptReadinessRequest =
  | { kind: 'assets' }
  | { kind: 'imagery'; body: string; layer: string }
  | { kind: 'cube-base'; body: string }
  | { kind: 'terrain'; body: string }
  /** Exact transient result and epoch; timeline permits absent glyphs, native-draw requires explanatory draw state. */
  | { kind: 'event'; reference: ScriptEventReference; et: number; policy: 'timeline' | 'native-draw' };
export interface ScriptReadiness {
  readonly scene: number | null;
  readonly status: 'ready' | 'partial' | 'unavailable' | 'failed' | 'timed-out' | 'cancelled' | 'stale';
  readonly request: ScriptReadinessRequest;
  readonly missing: readonly string[];
  readonly limitations: readonly string[];
}

/** Bounded composition of the existing Event Finder primitives, not another solver. */
export interface ScriptClosestApproachRequest {
  observer: string;
  target: string;
  /** Choose the user's temporal scope explicitly; a phase never defaults to the whole mission. */
  windowMode: 'coverage' | 'interval';
  /** Both UTC calendar/ET endpoints for interval mode; omitted for coverage mode. */
  start?: number | string;
  end?: number | string;
  present?: boolean;
  /** The range extremum to find: the closest approach (default) or the farthest point (apoapsis-like). Center-to-center distance either way. */
  extremum?: 'closest' | 'farthest';
}
export interface ScriptClosestApproachResult {
  /** Identity allocated for this attempt, even if preflight cannot save/run it. */
  query: string;
  status: 'computed' | 'sampled' | 'unavailable' | 'no-results' | 'interrupted';
  reason: 'invalid-window' | 'missing-dependency' | 'missing-coverage' | 'coverage-unassessed' | 'work-budget' | 'search-failed' | 'presentation-incomplete' | 'cancelled' | null;
/** Farthest searches: a coverage edge where the range exceeds every computed turning point. */
  edgeMaximum?: { et: number; km: number; location?: 'interval-boundary' | 'coverage-boundary' };
  computedEventVerified: boolean;
  /** True once native solver execution has begun; preflight rejections remain correctable. */
  searchStarted: boolean;
  /** A localized sample alternative was actually selected; exploratory traces never imply navigation. */
  sampledEpochSelected: boolean;
  windows: { start: number; end: number }[];
  stepSeconds: number | null;
  candidates: number;
  result: ScriptEventResultPage | null;
  presentation: ScriptEventFocusReceipt | null;
  samples: ScriptProfileData | null;
  /** Actual camera read after optional sampled-epoch framing; never an event reference. */
  sampledView: ScriptViewComposition | null;
  limitations: readonly string[];
}

/** Task intent; native metadata supplies datum, frame and numerical defaults. */
export interface ScriptExtremaRequest {
  objects: string[];
  body?: string;
  metric: 'elevation' | 'reference-sphere-height' | 'reference-ellipsoid-height' | 'terrain-clearance';
  extremum: 'maximum' | 'minimum';
  scope: { kind: 'activities'; activityKind?: string; ids?: string[]; window?: { start: number; end: number } }
    | { kind: 'windows'; windows: { start: number; end: number }[] };
}
export interface ScriptExtremaOptions {
  available: boolean;
  subjects: { object: string; bodies: string[]; activities: number; activityKinds: string[] }[];
  bodies: { body: string; frame: string; metrics: { metric: Exclude<ScriptExtremaRequest['metric'], 'elevation'>; available: boolean; reason: string | null }[] }[];
  truncated: boolean;
}
export interface ScriptExtremaResult {
  status: 'complete' | 'partial' | 'unavailable' | 'clarification' | 'cancelled' | 'stale';
  reason: 'ambiguous-metric' | 'invalid-scope' | 'missing-subject' | 'ambiguous-body' | 'unsupported-metric' | 'data-unavailable' | 'work-budget' | null;
  message: string;
  started: boolean;
  body: string | null;
  query: TrajectoryExtremaQuery | null;
  /** completed counts sampled-complete searches, not temporal coverage or compared candidates. */
  scope: { requested: number; completed: number; evaluated?: number; activityIds: string[] };
  options: ScriptExtremaOptions;
  response: TrajectoryExtremaResponse | null;
  /** Only when every requested interval has a sampled-complete result. Still not a certified global extremum. */
  winnerId: string | null;
  /** Best available numerical candidate; partial scope remains explicitly unranked. */
  candidateId: string | null;
  coverage: { assessed: boolean; incompleteIntervals: number; maximumGapSeconds: number; completeIntervals?: number; endpointReconciledIntervals?: number; unavailableSampleIntervals?: number };
  numerical?: { completeIntervals: number; budgetLimitedIntervals: number };
}

/** The timeline's track layout, as `getTimelineLayout` reports it (#344). */
export interface ScriptTimelineLayout {
  grouping: 'entity' | 'type' | 'none';
  order: string[];
  hidden: string[];
  removed: string[];
  collapsed: string[];
  heights: Record<string, number>;
  overview: boolean | null;
  dockHeight: number | null;
  /** Entities with a source and coverage track; `@tracked` follows the tracked entity. */
  sources: string[];
  /**
   * Which timeline events each profile track (by track id) draws behind its
   * trace: `related` (the default, omitted here), `all` or `none`.
   */
  annotations?: Record<string, 'related' | 'all' | 'none'>;
  tracks: { id: string; kind: string; label: string; entity: string | null; state: 'shown' | 'hidden' | 'removed' }[];
  shared: boolean;
}

export interface ViewerControl {
  getTrajectoryAnalysisOptions?(objects?: string[], body?: string): ScriptExtremaOptions;
  analyzeTrajectoryExtrema?(request: ScriptExtremaRequest, options?: TrajectoryAnalysisOptions): Promise<ScriptExtremaResult>;
  findTrajectoryExtrema?(query: TrajectoryExtremaQuery, options?: TrajectoryAnalysisOptions): Promise<TrajectoryExtremaResponse>;
  /** Seek/select the measured vehicle/activity, then frame the vehicle. Stale IDs refuse. */
  navigateToAnalysisResult?(resultId: string): boolean;
  selectPlace?(ref: string | null, opts?: ScriptSceneOptions): boolean;
  listPlaceSources?(): readonly { id: string; body: string; enabled: boolean; labelsVisible: boolean }[];
  setPlaceSourceEnabled?(layer: string, enabled: boolean, opts?: ScriptSceneOptions): boolean;
  showPlaceLabels?(layer: string, visible: boolean, opts?: ScriptSceneOptions): boolean;
  listMeasurements?(): readonly MeasurementDefinition[];
  getSelectedMeasurement?(): string | null;
  /** Upsert by ID, preserving unrelated work. Validates the whole definition first. */
  upsertMeasurement?(definition: MeasurementDefinition, opts?: ScriptSceneOptions): boolean;
  removeMeasurement?(id: string, opts?: ScriptSceneOptions): boolean;
  selectMeasurement?(id: string | null, opts?: ScriptSceneOptions): boolean;
  showMeasurement?(id: string, visible: boolean, opts?: ScriptSceneOptions): boolean;
  /** Merge is the default; replace is explicit. Omitted payload preserves current work. */
  restoreMeasurements?(state: { version: 1; items: MeasurementDefinition[]; selected?: string }, mode?: 'merge' | 'replace', opts?: ScriptSceneOptions): boolean;
  listGeographicLayers?(): readonly ScriptGeographicLayer[];
  listGeographicFeatures?(layer: string, opts?: { offset?: number; limit?: number }): { total: number; features: readonly ScriptGeographicFeature[] } | undefined;
  getSelectedGeographicFeature?(): { layer: string; feature: string } | null;
  setGeographicLayerVisible?(layer: string, visible: boolean, opts?: ScriptSceneOptions): boolean;
  setGeographicLayerStyle?(layer: string, style: GeographicLayerStyle | null, opts?: ScriptSceneOptions): boolean;
  selectGeographicFeature?(layer: string, feature: string, opts?: ScriptSceneOptions): boolean;
  clearGeographicSelection?(): void;
  gotoGeographicFeature?(layer: string, feature: string, opts?: ScriptSceneOptions & { animate?: boolean }): boolean;
  createAnnotationLayer?(body: string, name: string, coordinates: GeographicCoordinates, opts?: ScriptSceneOptions): string | false;
  /** Operations are core's validated edit/undo model; imported layers remain read-only. */
  editAnnotation?(layer: string, operation: GeographicEditOperation, opts?: ScriptSceneOptions): { featureId: string | number; ref: string } | false;
  getSurfaceAppearance?(body: string): { settings: ScriptSurfaceAppearance | null; unavailable: string | null } | undefined;
  setSurfaceAppearance?(body: string, patch: Partial<ScriptSurfaceAppearance>, opts?: ScriptSceneOptions): boolean;
  getSurfaceBasemaps?(body: string): { readonly selected: string | null; readonly choices: readonly { id: string; name: string }[] } | null;
  setSurfaceBasemap?(body: string, id: string | null, opts?: ScriptSceneOptions): boolean;
  getReadiness?(request: ScriptReadinessRequest, opts?: ScriptSceneOptions): ScriptReadiness;
  waitUntilReady?(request: ScriptReadinessRequest, opts?: ScriptSceneOptions & { timeoutMs?: number; signal?: ScriptCancelSignal }): Promise<ScriptReadiness>;

  listActivities?(filter?: ScriptActivityFilter): readonly ScriptActivity[];
  getActivity?(id: string): ScriptActivity | undefined;
  getSelectedActivity?(): ScriptActivity | undefined;
  /** Selection changes neither the clock nor the camera. */
  selectActivity?(id: string, opts?: { scene?: number }): boolean;
  /** Both edges of an instant seek its single epoch; does not move the camera. */
  seekActivity?(id: string, edge?: 'start' | 'end', opts?: { scene?: number }): boolean;
  /** Select only. Filter applies before deterministic start/end/ID ordering. */
  navigateActivity?(direction: 'previous' | 'next', filter?: ScriptActivityFilter): boolean;

  // ── Write: scene setup ──
  //
  // Select, Track (focus), Frame, Fly and Jump are the navigation vocabulary
  // every surface shares; `docs/navigation.md` defines each. None implies
  // another: selecting never moves the camera, and moving it never selects.

  /**
   * Cosmographia's name for `jumpTo`, or, given `seconds`, for a `direct`
   * `flyTo` over that many seconds.
   *
   * Cutting is the default because a fly-to is a wall-clock animation: a
   * caller that renders one frame and photographs it gets the camera
   * mid-flight, aimed at nothing in particular.
   */
  gotoObject(name: string, opts?: { seconds?: number }): boolean;
  /** Select `name` — what the info panel shows. Never moves the camera. */
  select(name: string): boolean;
  /** Clear the selection. */
  deselect(): void;
  /**
   * Focus: make `name` the camera's anchor — what it orbits and follows —
   * without moving the camera. It stays where it is and turns to face `name`.
   */
  track(name: string): boolean;
  /** Release the tracked object. The camera stays where it is. */
  untrack(): void;
  /**
   * Frame: cut to a view that fits `name` — the tracked object when omitted —
   * and track it. The camera keeps the side it sees the object from and moves
   * along that line until the object comfortably fills the view.
   * False with no name and nothing tracked.
   */
  frameObject(name?: string): boolean;
  /**
   * Fly: animate to the view `frameObject` would cut to, then track `name`.
   * `path` defaults to the viewer's, `direct` in this one; `seconds` to the
   * path's own duration. Returns at once — sequence with `wait`.
   *
   * The flight owns the camera until it lands. Navigation input from the
   * person, or `stopFlight`, ends it where it is with `name` tracked.
   */
  flyTo(name: string, opts?: { seconds?: number; path?: FlightPath }): boolean;
  /** Jump: apply the view a flight to `name` would land on, at once. */
  jumpTo(name: string): boolean;
  /**
   * Go to a place on body `name` by latitude and longitude (#190): the
   * coordinates are the target on the body, and `view` how the camera looks
   * at it (`overhead`, the default; `oblique`; `surface`). Cuts by default,
   * like `gotoObject`; given `seconds` (or `animate`), flies on an arc that
   * clears the body. Degrees; planetocentric and east-positive unless
   * `latitude`/`longitude` say otherwise. The target becomes the orbit pivot.
   * Neither time nor the selection changes.
   *
   * False when there is no object `name`. Coordinates that cannot be placed
   * — out of range, a body with no declared shape or rotation, a convention
   * its shape cannot honour — throw, saying why.
   */
  gotoCoordinates(name: string, latDeg: number, lonDeg: number, opts?: CoordinateNavigationOptions): boolean;
  /**
   * End a flight where it is. The camera keeps its position, and the object
   * it was flying to is tracked from there, so the camera turns to face it.
   * Does nothing when nothing is flying.
   */
  stopFlight(): void;
  /**
   * Aim the camera at `name` while continuing to orbit whatever it tracks.
   * Idempotent: pointing at the same object twice still points at it.
   */
  pointAtObject(name: string): boolean;
  /** Stop aiming at an object. The orbit centre returns to what is tracked. */
  clearLookAt(): void;
  /** Apply a named catalog viewpoint, seeking the clock if it declares an epoch. */
  viewpoint(name: string): boolean;
  /** Switch camera frame. `body` re-parameterizes the frame onto that object. */
  setFrame(mode: string, body?: string): boolean;
  /** Show or hide an object — mesh, trajectory, label, sensors and all. */
  setObjectVisible(name: string, visible: boolean): boolean;
  /** Show or hide one object's trajectory line. */
  showTrajectory(name: string, visible: boolean): boolean;
  /** Show or hide one object's label. */
  showLabel(name: string, visible: boolean): boolean;
  /** Show or hide a whole layer (every trajectory, every label, ...). */
  setLayer(layer: string, on: boolean): boolean;
  /** Optional for older embed hosts. */
  showBodyGrid?(name: string, visible: boolean): boolean;
  showBodyGridLabels?(name: string, visible: boolean): boolean;
  setGridScope?(scope: GridSettings['scope'], bodies?: string): boolean;
  setGridDensity?(density: GridSettings['density'], spacingDeg?: number): boolean;
  setGridLabels?(visible: boolean): boolean;
  setGridOpacity?(opacity: number): boolean;
  setGridMinorLines?(visible: boolean): boolean;
  setGridCoordinateFrame?(visible: boolean): boolean;
  /** Set the vertical field of view, in degrees. */
  setFov(deg: number): boolean;
  /**
   * Place the camera at an explicit pose. Positions are in km.
   *
   * This sets the camera's pose and nothing else: it does **not** clear what is
   * tracked or what is being pointed at, and both of those keep acting on the
   * camera afterwards. While an object is tracked the pose is relative to it and
   * the viewer re-centres on it each frame; while `pointAtObject` is in effect
   * the aim follows that object and overrides `target` on the next frame. Call
   * `untrack` / `clearLookAt` first if you want the pose to stand alone.
   *
   * `target` defaults to the scene origin — the tracked object when there is
   * one, the world origin otherwise.
   */
  setCamera(position: ScriptVec3, target?: ScriptVec3, up?: ScriptVec3): boolean;
  /**
   * Swing the camera around the point it orbits by `degrees`, keeping its
   * distance and its aim — Cosmographia's `circleCenterRight/Left/Up/Down`.
   *
   * `direction` is the way the camera moves on screen: `right` and `left` swing
   * it about the view's up vector, `up` and `down` about the view's right axis.
   * Instant by default; pass `seconds` to swing at a constant rate over that
   * long. Like a timed `gotoObject` it returns at once — sequence with `wait`.
   *
   * False in a camera frame that owns the view's orientation (LVLH, chase,
   * surface, instrument), where there is no orbit to swing.
   */
  circleCenter(direction: CircleDirection, degrees: number, opts?: { seconds?: number }): boolean;
  /**
   * Move the camera straight away from the point it orbits by `km`, toward it
   * when negative, keeping its aim — Cosmographia's `moveAwayFromCenter`. It
   * stops short of the point rather than passing through it, and a body's
   * surface still stops it.
   *
   * Timing and refusal are `circleCenter`'s.
   */
  dolly(km: number, opts?: { seconds?: number }): boolean;
  /**
   * Raise the camera and the point it looks at together by `km` along the
   * view's up, lower them when negative, so the same view slides up the
   * screen — Cosmographia's `craneUp`.
   *
   * In free orbit this releases a tracked object first, as the Z / C keys do:
   * tracking pins the orbit centre to the object every frame, which would turn
   * the crane into a tilt. Body-fixed and spacecraft-fixed frames keep it.
   * Timing and refusal are `circleCenter`'s.
   */
  crane(km: number, opts?: { seconds?: number }): boolean;

  // ── Write: time ──

  /** Seek the clock. Returns false if the host cannot resolve the time. */
  setTime(when: ScriptTime): boolean;
  /** Set playback rate in scene-seconds per wall-second. */
  setTimeRate(x: number): boolean;
  /** Start or stop playback. */
  setPlaying(on: boolean): boolean;
  /**
   * Advance *scene* time by exactly `seconds`, whatever the clock is doing.
   *
   * The deterministic counterpart to `wait`, and the primitive most
   * Cosmographia loops exist to express.
   */
  runTo(seconds: number): boolean;

  // ── Sequencing and output ──

  /**
   * Sleep for `seconds` of *wall-clock* time, to let streamed textures and
   * terrain settle. Touches no scene state.
   *
   * Optional because it means something different in every host — a sleep in a
   * browser, N rendered frames in an offscreen harness — and because a host
   * that captures deterministic frames should refuse it outright rather than
   * pretend.
   */
  wait?(seconds: number): void | Promise<void>;
  /** Show a caption over the viewport. Omit `seconds` to leave it up. */
  displayNote(text: string, seconds?: number): void;
  /** Capture the current frame. */
  screenshot?(label?: string): ScriptImage | false;
  /** Start or stop video recording. Idempotent in both directions. */
  record?(on: boolean): boolean;

  // ── Read ──

  /**
   * An object's position and attitude at `time` (default: now), in `frame`
   * (default `ECLIPJ2000`) relative to `center` (default: its parent). The
   * same evaluation the scene draws: where the viewer shows nothing, this
   * reports unavailable with the reason rather than a value. Undefined for
   * no such object.
   */
  getObjectState?(name: string, opts?: { time?: ScriptTime; frame?: string; center?: string }): ScriptObjectState | undefined;
  /** The timeline's visible window, ET. */
  getTimelineWindow?(): { start: number; end: number };
  /** Show [start, end] on the timeline, growing its range if needed. Moves neither the clock nor the scene. */
  setTimelineWindow?(start: ScriptTime, end: ScriptTime): boolean;
  /**
   * The timeline's track layout in effect (#344): grouping, order, hidden,
   * removed and collapsed tracks, heights, the overview toggle and the track
   * region's height, with every track the scene has and where it stands.
   * `shared` says a shared view's layout is laid over the personal one.
   */
  getTimelineLayout?(): ScriptTimelineLayout;
  /**
   * Change the personal timeline layout: the fields given replace the
   * current ones; null resets to the catalog's defaults. Hiding or removing
   * a track never changes its analysis or the 3D scene. False when the
   * timeline has no catalog yet.
   */
  setTimelineLayout?(layout: Partial<Omit<ScriptTimelineLayout, 'tracks' | 'shared'>> | null): boolean;

  /** Current scene time, in seconds past J2000. */
  getTime(): number;
  /** Current playback rate, in scene-seconds per wall-second. */
  getRate(): number;
  isPlaying(): boolean;
  getSelected(): string | null;
  getTracked(): string | null;
  /** The flight playing, or null when the camera is not being flown. */
  getFlight(): ScriptFlight | null;
  getCamera(): ScriptCamera;
  /**
   * The structured view state a snapshot serializes (#345): clock, selection,
   * frame, look-at, display layers, grid, caption, imagery, appearance, and
   * each object's trajectory and label visibility (null when it draws none).
   * The read that lets display and camera-mode operations prove their result.
   */
  getViewerState?(): ViewerState;
  /** Floating scene origin, independent of tracking (ECLIPJ2000 axes). */
  getCameraReference?(): string | null;
  /**
   * Where named objects sit in the current view (#345): projected centre,
   * bearing from the view axis, range, apparent size and analytic sphere
   * occlusion by nearer measured bodies. Geometry only — not pixel proof.
   * Unknown names come back with `available: false`. Moves nothing.
   */
  getViewComposition?(objects: readonly string[]): ScriptViewComposition;
  /** Restore the floating origin without moving or tracking the camera. */
  setCameraReference?(name: string | null): boolean;
  /**
   * Every object in the loaded scene, by name.
   *
   * "Object" means a body the viewer has actually drawn — one that can be
   * tracked, picked, hidden and labelled. That is narrower than the catalog's
   * item list: a `Rings` body is rendered as part of its parent and is not an
   * object in this sense. The two lists must not be confused, because this one
   * is what "did you mean …?" draws from, and suggesting a name that every verb
   * then refuses is worse than suggesting nothing.
   */
  listObjects(): readonly string[];
  /** Every named viewpoint the catalog defines. */
  listViewpoints(): readonly string[];
  /** Authored scene annotations and current navigation are separate evidence. */
  getViewpointInfo?(name: string): ScriptViewpointInfo | undefined;
  getObjectContext?(name: string): ScriptObjectContext | undefined;
  /**
   * The script that reproduces the current view.
   *
   * A serialization surface, not a state model: it derives its text from the
   * read side above and holds nothing of its own, so a share URL or any later
   * format stays an alternative rendering of one state rather than a competing
   * model of it.
   */
  snapshot(): string;
  /** Same configured Event Finder searches as the panel; no cached results in snapshots. */
  getSpatialContext?(object: string): ScriptSpatialContext;
  projectGroundPoint?(object: string, policy?: ScriptSurfacePolicy, opts?: ScriptSceneOptions): ScriptGroundProjection;
  pinGroundPoint?(object: string, policy?: ScriptSurfacePolicy, opts?: ScriptSceneOptions): ScriptGroundProjection;
  getProbePoint?(): ScriptProbePoint | null;
  clearProbePoint?(opts?: ScriptSceneOptions): void;
  /** Read-only registry and loaded-kernel window discovery, before saving a query. */
  getEventSearchOptions?(input?: { kind?: string; bodies?: EventQuery['bodies']; abcorr?: string }): {
    kinds: readonly { kind: string; label: string; roles: readonly { role: string; required?: boolean }[]; params: readonly unknown[]; step: number; abcorr: string }[];
    catalogWindow: { start: number; end: number };
    coverage: ScriptEventQueryInfo['coverage'];
    suggestedWindow: { start: number; end: number } | null;
    error: { code: string } | null;
  };
  findClosestApproach?(request: ScriptClosestApproachRequest, opts?: ScriptSceneOptions & { signal?: ScriptCancelSignal; computedEventsOnly?: boolean }): Promise<ScriptClosestApproachResult>;
  getProfileOptions?(): ScriptProfileOptions;
  listProfiles?(): { scene: number | null; total: number; items: ScriptProfileDefinition[] };
  getProfile?(id: string, opts?: ScriptSceneOptions): ScriptProfileInfo;
  getProfileValue?(id: string, et: number, opts?: ScriptSceneOptions): ScriptProfileData;
  sampleProfileData?(id: string, request: ScriptProfileSampleRequest, opts?: ScriptSceneOptions): ScriptProfileData;
  upsertProfile?(definition: ScriptProfileDefinition, opts?: ScriptSceneOptions): boolean;
  removeProfile?(id: string, opts?: ScriptSceneOptions): boolean;
  listEventQueries?(): readonly ConfiguredEventQuery[];
  upsertEventQuery?(definition: ScriptEventQuery, opts?: ScriptSceneOptions): boolean;
  openEventQuery?(id: string, opts?: ScriptSceneOptions): boolean;
  removeEventQuery?(id: string, opts?: ScriptSceneOptions): boolean;
  getEventSearch?(): ScriptEventSearch;
  runEventQuery?(id: string, opts?: ScriptSceneOptions & { timeoutMs?: number; signal?: ScriptCancelSignal }): Promise<ScriptEventSearch>;
  cancelEventQuery?(opts?: ScriptSceneOptions): boolean;
  listEventResults?(query: string, opts?: ScriptSceneOptions & { offset?: number; limit?: number }): { total: number; items: GeometryEvent[] };
  getEventQueryInfo?(query: string, opts?: ScriptSceneOptions): ScriptEventQueryInfo;
  getEventResultPage?(query: string, opts?: ScriptSceneOptions & { offset?: number; limit?: number; order?: 'chronological' | 'range-ascending' | 'range-descending' }): ScriptEventResultPage;
  getEventVisualization?(): ScriptEventVisualization;
  presentEventResult?(reference: ScriptEventReference, framing?: 'pair' | 'target', opts?: ScriptSceneOptions & { signal?: ScriptCancelSignal }): Promise<ScriptEventFocusReceipt>;
  focusEventResult?(reference: ScriptEventReference, anchor?: 'inspect' | 'start' | 'middle' | 'end', opts?: ScriptSceneOptions & { signal?: ScriptCancelSignal }): ScriptEventFocusReceipt;
  selectEventResult?(query: string, id: string, anchor?: 'inspect' | 'start' | 'middle' | 'end', opts?: ScriptSceneOptions): boolean;
  resolvePlace?(query: { body: string; layer?: string; feature: string | number }, opts?: ScriptSceneOptions): { status: 'available' | 'missing' | 'ambiguous' | 'unlinked'; matches: ScriptPlace[] };
  // ── Observation image projections (#150) ──

  /** Acquisitions and observation windows known to the loaded scene. */
  listObservations?(): readonly ScriptObservationRecord[];
  /** Seek moves the clock only. Instrument replay here requires already-resident live geometry. */
  selectObservation?(record: ScriptObservationRef, opts?: ScriptSceneOptions & {
    action?: 'select' | 'seek' | 'fly' | 'instrument'; component?: number; openInspector?: boolean;
  }): boolean;
  /** Prepare live position and pointing, then seek and open the instrument. Rejects with the reason if unavailable. */
  replayObservation?(record: ScriptObservationRef, opts?: ScriptSceneOptions & {
    component?: number; openInspector?: boolean; signal?: ScriptCancelSignal;
  }): Promise<boolean>;
  setObservationFootprintPinned?(record: ScriptObservationRef, pinned: boolean, opts?: ScriptSceneOptions & { component?: number }): boolean;
  clearObservationFootprintPins?(opts?: ScriptSceneOptions): void;
  setObservationDisplayMode?(channel: 'footprint' | 'image', mode: 'off' | 'auto' | 'all', opts?: ScriptSceneOptions): void;
  /** Acquisition-time images draped on their targets, linked to their observations. */
  listObservationProjections?(): readonly ScriptObservationProjection[];
  /** Exposures whose observation records declare an image product (from the loaded data). */
  listObservationImages?(): readonly ScriptObservationImage[];
  /** Project an exposure's declared image product: everything comes from the record's data. */
  showObservationImage?(observation: string, recordId: string, opts?: ScriptSceneOptions): ScriptObservationProjection;
  /**
   * Trusted host operation: project one exposure of an observation record. The record supplies
   * identity, target, epoch and provenance; anything its data does not declare (image URL, calibrated
   * camera, acquisition geometry) is vouched for by the host.
   */
  projectObservationImage?(request: ScriptObservationImageRequest, opts?: ScriptSceneOptions): ScriptObservationProjection;
  /**
   * Show/hide, fade or pin one projection, or set when it is shown: `observation` follows its record's
   * window, `declared-window` also honors a declared campaign, and `always` shows it at any simulation time. Pinning governs memory only. False when there is no such projection.
   */
  setObservationProjection?(id: string, patch: { visible?: boolean; opacity?: number; pinned?: boolean; timeDisplay?: 'observation' | 'declared-window' | 'always' }, opts?: ScriptSceneOptions): boolean;
  removeObservationProjection?(id: string, opts?: ScriptSceneOptions): boolean;

  listInstruments?(): readonly string[];
  getInstrument?(): ScriptInstrument | null;
  selectInstrument?(name: string | null, opts?: ScriptSceneOptions): boolean;
  listBookmarks?(): readonly ScriptBookmark[];
  saveBookmark?(name: string, opts?: ScriptSceneOptions): boolean;
  upsertBookmark?(bookmark: ScriptBookmark, opts?: ScriptSceneOptions): boolean;
  removeBookmark?(name: string, opts?: ScriptSceneOptions): boolean;
  /** Capture uses the existing ViewState v1 serializer and optional analysis envelopes. */
  getViewState?(): Promise<ViewStateV1>;
  restoreViewState?(state: unknown, opts?: ScriptSceneOptions & { signal?: ScriptCancelSignal }): Promise<boolean>;
  /** The scene bound now; null before any scene is up. */
  getScene?(): ScriptScene | null;

  // ── Places (#191) ──

  /**
   * Places whose name or alias matches every word of `query` by prefix,
   * ranked (an exact name first, then by extent). Sources the person excluded
   * from search are not searched. Bounded: `limit` defaults to 10, at most 100.
   */
  searchPlaces?(query: string, opts?: { body?: string; limit?: number }): readonly ScriptPlace[];
  /** Current straight-line distance to a Place's mapped reference anchor using shared spatial geometry. */
  getPlaceDistance?(object: string, ref: string): ScriptPlaceDistance | null;
  /** One place by `ref`; undefined when the scene has none by that ref. */
  /** One place by `ref`; undefined when the scene has none by that ref. */
  getPlace?(ref: string): ScriptPlace | undefined;
  /** The place the Navigate panel has selected, if any. */
  getSelectedPlace?(): ScriptPlace | undefined;
  /**
   * Fly to (default) or cut to a place, by the coordinate navigation
   * `gotoCoordinates` uses, framed by the place's extent, and select it.
   * False for no such ref; throws, with the reason, when the place exists but
   * cannot be navigated to, or when `scene` names a scene no longer bound.
   */
  gotoPlace?(ref: string, opts?: { animate?: boolean; view?: SurfaceView; scene?: number }): boolean;

  // ── Imagery (#123) ──

  /** Configured products and observed resource state. Undefined for no such object. */
  getSurfaceData?(body: string): ScriptSurfaceData | undefined;
  /** Independently managed imagery layers only; not a full surface inventory. */
  getImagery?(body: string): ScriptImagery | undefined;
  discoverImagery?(body: string, source: ImageryDiscovery, opts?: ScriptSceneOptions & ImageryDiscoveryOptions & { signal?: ScriptCancelSignal }): Promise<ImageryDiscoveryPage>;
  addImagery?(body: string, selection: ImagerySelection, opts?: ScriptSceneOptions & { signal?: ScriptCancelSignal }): Promise<ScriptImageryLayer>;
  removeImagery?(body: string, layer: string, opts?: ScriptSceneOptions): boolean;
  listImageryProviders?(): { id: string; label: string }[];
  /** False for no such object or layer, or for turning off a non-optional base. */
  setImageryVisible?(body: string, layer: string, visible: boolean, opts?: { scene?: number }): boolean;
  /** Opacity 0–1. False for no such object or layer, or an opacity out of range. */
  setImageryOpacity?(body: string, layer: string, opacity: number, opts?: { scene?: number }): boolean;
  /** False for a missing layer or a surface with fixed interpolation. */
  setImageryInterpolation?(body: string, layer: string, interpolation: NonNullable<ScriptImageryLayer['interpolation']>, opts?: ScriptSceneOptions): boolean;

  /** Subscribe to an event. Returns a disposer. */
  /** Move an overlay to its bottom-to-top stack index; the base remains at zero. */
  moveImageryLayer?(body: string, layer: string, index: number, opts?: ScriptSceneOptions): boolean;

  on<K extends ScriptEventName>(event: K, cb: (data: ScriptEventMap[K]) => void): () => void;
}

/** One object in `getViewComposition`. Angles in degrees, ranges in km. */
export interface ScriptComposedObject {
  readonly object: string;
  /** The scene draws this object; false for an unknown name. */
  readonly available: boolean;
  readonly drawEnabled: boolean;
  /** Eye to object centre. */
  readonly rangeKm: number | null;
  /** Measured radius; null when the body has only a placeholder size. */
  readonly radiusKm: number | null;
  readonly angularRadiusDeg: number | null;
  /** [horizontal (right +), vertical (up +)] angle of the centre from the view axis; |h| > 90 is behind. */
  readonly bearingDeg: readonly [number, number] | null;
  /** Normalized device coordinates of the centre, null when behind the camera. */
  readonly ndc: readonly [number, number] | null;
  /** Centre is in front of the camera and inside the viewport. */
  readonly inView: boolean;
  /** Nearest measured sphere covering the centre's line of sight: full = disc entirely behind it. */
  readonly occlusion: { readonly by: string; readonly kind: 'partial' | 'full'; readonly basis?: 'reference-sphere' | 'model-bounds' } | null;
}
export interface ScriptViewComposition {
  /** False after a seek/origin change until native body placement catches up. */
  readonly fresh?: boolean;
  readonly observedEt?: number | null;
  readonly scene: number | null;
  readonly et: number;
  readonly playing: boolean;
  readonly tracked: string | null;
  /** Eye to the point the camera orbits. */
  readonly orbitDistanceKm: number;
  /** Vertical field of view, degrees, and width/height. */
  readonly fovDeg: number;
  readonly aspect: number;
  readonly objects: readonly ScriptComposedObject[];
}

export interface ScriptEventQuery { id: string; label: string; query: EventQuery; enabled: boolean; visible: boolean }
export type ScriptSurfacePolicy = 'reference' | 'rendered' | 'terrain';
export interface ScriptSpatialContext {
  status: 'available' | 'no-scene' | 'scene-changing' | 'missing-entity';
  scene: number | null; et: number; object: string; parent: string | null;
  coordinates: GeographicCoordinates | null; parentCoordinates: GeographicCoordinates | null;
  state: ScriptObjectState | null;
  editableLayers: readonly { id: string; body: string; frame: string | null }[];
  selectedFeature: { layer: string; feature: string } | null;
  drawing: readonly { layers: readonly string[]; features: number; terrainCoverage: string }[];
}
export interface ScriptAnnotationPosition {
  layer: string | null; coordinates: GeographicCoordinates; position: readonly [number, number];
}
export interface ScriptGroundProjection {
  scene: number | null; et: number; object: string; body: string | null; frame: string | null;
  policy: ScriptSurfacePolicy; status: 'available' | 'unavailable' | 'stale';
  reason: string | null; referenceOnly: boolean;
  point: import('@cosmolabe/core').SurfacePoint | null;
  annotation: ScriptAnnotationPosition | null;
  limitations: readonly string[];
}
export interface ScriptProbePoint {
  scene: number | null; observedEt: number | null; placedEt: number | null; drawn: boolean;
  point: import('@cosmolabe/core').SurfacePoint;
  annotation: ScriptAnnotationPosition | null;
}
/** IDs alone are positional within a search. A reference is valid for one live result batch. */
export interface ScriptEventReference { scene: number; query: string; id: string; revision: number }
export interface ScriptEventProvenance {
  source: 'loaded-spice-kernels' | 'streamed-spice-manifest' | 'authoritative-trajectories'; kernelRevision: number; kernelCount: number;
  contextFrame: string; calculationFrames: readonly string[];
  timeUnit: 'ET seconds past J2000'; stepUnit: 's'; abcorr: string;
  limitations: string[];
}
export interface ScriptEventQueryInfo {
  status: 'available' | 'unavailable' | 'missing-query' | 'scene-reloaded';
  definition: ScriptEventQuery | null;
  coverage: import('@cosmolabe/core').CoverageAssessment | null;
  error: { code: string; message: string } | null;
  provenance: ScriptEventProvenance | null;
}
export interface ScriptEventResultPage {
  ranking?: { order: 'range-ascending' | 'range-descending'; compared: number };
  status: 'ready' | 'no-results' | 'not-searched' | 'searching' | 'failed' | 'stale-result' | 'missing-query' | 'scene-reloaded';
  total: number; offset: number; nextOffset: number | null;
  items: { reference: ScriptEventReference; event: GeometryEvent }[];
  query: ScriptEventQueryInfo;
  /**
   * Whether the search that produced these results examined its whole
   * window. `complete: false` lists the stretches it could not search (a
   * coverage gap, a spent evaluation budget): the results are then only
   * those in the searched stretches, however the search otherwise ended.
   */
  searched?: { complete: boolean; gaps: { code: string; message: string; window?: { start: number; end: number } }[] } | null;
}
export interface ScriptEventVisualization {
  presentation?: { tracked: string | null; reference: string | null; participants: { object: string; ndc: readonly number[]; inView: boolean; drawEnabled: boolean }[] };
  scene: number | null; selected: ScriptEventReference | null;
  et: number; playing: boolean; selectedObject: string | null; highlightedBodies: string[];
  timeline: { min: number; max: number; selectedInResults: boolean; selectedInVisibleLane: boolean };
  renderer: { observedEt: number | null; selected: { query: string; id: string } | null; markerGroups: number; visibleGlyphs: number; visibleSpans: number; occultationVisible: boolean } | null;
  status: 'observed' | 'partial'; limitations: string[];
}
export interface ScriptEventFocusReceipt {
  status: 'observed' | 'partial' | 'stale-result' | 'missing-result' | 'missing-query' | 'scene-reloaded' | 'cancelled' | 'invalid-reference' | 'unavailable';
  reference: ScriptEventReference; anchor: 'inspect' | 'start' | 'middle' | 'end';
  observation: ScriptEventVisualization;
}
export interface ScriptEventSearch {
  scene: number | null;
  query: string | null;
  status: 'idle' | 'running' | 'complete' | 'failed' | 'cancelled' | 'stale' | 'timed-out';
  /** Progress of the current solver call, not an ETA for the whole search. */
  progress: number | null;
  error: { code: string; message: string } | null;
  selected: { query: string; id: string } | null;
}
/** One projected observation image: what it is (from its record) and why it is or is not on screen. */
/** An acquisition or authored observation window in one loaded scene. */
export interface ScriptObservationRef {
  scene: number;
  observation: string;
  groupIndex: number;
}

export interface ScriptObservationRecord {
  ref: ScriptObservationRef;
  productId: string | null;
  label: string;
  /** Body the observation is drawn on. */
  target: string;
  /** Archive's planned target, when it differs from `target`. */
  intendedTarget: string | null;
  instrument: string | null;
  spacecraft: string | null;
  campaign: string | null;
  source: string | null;
  sourceUrl: string | null;
  projectionNote: string | null;
  /** Basis and known limits of the image's registration, when an image is supplied. */
  registration: readonly string[] | null;
  runtimeSource: string | null;
  provenance: 'observed' | 'planned' | 'simulated' | null;
  startEt: number;
  endEt: number;
  acquisitionEt: number | null;
  resolutionKm: number | null;
  illumination: { incidenceDeg?: number; emissionDeg?: number; phaseDeg?: number } | null;
  previewUrl: string | null;
  components: readonly {
    target: string;
    coverage: 'sensor' | 'footprint' | 'disk' | 'unavailable';
    projectionId: string | null;
    canFlyToFootprint: boolean;
  }[];
}

export interface ScriptObservationProjection {
  id: string;
  /** The observation (#28) record and exposure it belongs to; null for a projection added without one. */
  observation: string | null;
  recordId: string | null;
  productId: string | null;
  target: string;
  /** Body-fixed frame the pose is in. */
  frame: string;
  acquisitionEt: number;
  /** Epoch the target frame is evaluated at (acquisition − light time for LT/LT+S). */
  targetEpochEt: number;
  provenance: 'observed' | 'planned' | 'simulated';
  correction: 'NONE' | 'LT' | 'LT+S';
  poseSource: 'spice' | 'mission-state' | 'explicit';
  /** How an explicit pose was derived, as its record declares; null otherwise. */
  derivation: string | null;
  state: 'idle' | 'loading' | 'ready' | 'evicted' | 'unavailable';
  reason: string | null;
  message?: string;
  visible: boolean;
  opacity: number;
  pinned: boolean;
  /** Why it did or did not draw last frame (`drawn`, `outside-display-window`, `occlusion-pending`, …). */
  display: string;
  /** When it is shown: its own exposure group's window (inclusive; a zero-duration exposure is that instant), at any time, or a host-set window. */
  timeDisplay: 'observation' | 'always' | 'custom';
  displayWindow: { startEt: number | null; endEt: number | null };
  surface: string | null;
  occlusion: string;
}
/**
 * How an acquisition's pose is obtained at the exposure's shutter epoch: SPICE (observer and instrument
 * frame), MissionState (an observer entity plus the camera's mounting, geometric) or an explicit pose in
 * the target's body-fixed frame. Quaternions are scalar-first `[w, x, y, z]`.
 */
export type ScriptAcquisitionGeometry =
  | { source: 'spice'; observer: string; instrumentFrame: string; cameraToInstrument?: [number, number, number, number]; abcorr?: 'NONE' | 'LT' | 'LT+S' }
  | { source: 'mission-state'; observer: string; cameraToObserver: [number, number, number, number] }
  | { source: 'explicit'; positionKm: [number, number, number]; cameraToTarget: [number, number, number, number];
      /** Frame the pose is in; refused unless it is the target's body-fixed frame. */
      frame?: string;
      /** Convention it was derived with (default NONE); LT/LT+S need targetEpochEt = shutter − light time. */
      correction?: 'NONE' | 'LT' | 'LT+S'; targetEpochEt?: number; derivation?: string };
/**
 * Project one exposure of an observation record. Every field after `recordId` defaults to the image
 * product the exposure's data declares; a host supplies them only for an image the data does not declare.
 */
export interface ScriptObservationImageRequest {
  observation: string;
  recordId: string;
  /** Image in detector order (row 0 = line 1), exactly the calibrated size. */
  imageUrl?: string;
  camera?: { widthPx: number; heightPx: number; focalLengthPx: [number, number]; principalPointPx: [number, number]; radialK1?: number; calibrationSource: string };
  acquisition?: ScriptAcquisitionGeometry;
  productId?: string;
  /** Required for an exposure without a recorded shutter time unless its data declares one. */
  provenance?: 'observed' | 'planned' | 'simulated';
}
/** An exposure whose observation record declares an image product. */
export interface ScriptObservationImage {
  observation: string;
  recordId: string;
  target: string;
  productId: string | null;
  provenance: 'observed' | 'planned' | 'simulated' | null;
  acquisition: 'spice' | 'mission-state' | 'explicit';
  /** Shutter epoch, ET. */
  exposureEt: number;
  /** Its projection's id: listed by listObservationProjections once projected. */
  projectionId: string;
  projected: boolean;
}
export interface ScriptInstrument {
  sensor: string; spacecraft: string | null; target: string | null;
  fov: [number, number] | null; viewFov: [number, number];
  pointing: 'spice' | 'attitude' | 'acquisition' | 'unavailable' | 'target' | 'none';
  pointingUnavailable: string | null;
  /** Image product or record whose detector is being simulated, when comparing an exposure. */
  comparisonProductId?: string | null;
  /** Presentation only: never a calibrated observation or pixel export. */
  observation: 'synthetic-scene-view';
  observedEt: number | null;
  /** Exact clock freshness is separate from physical pointing of the last frame. */
  fresh?: boolean;
  renderError?: string | null;
}
export interface ScriptViewpointInfo {
  name: string;
  source: 'catalog-viewpoint' | 'session-viewpoint';
  epoch: number | null;
  authoredTime: string | number | null;
  origin: string | null; tracked: string | null; lookAt: string | null;
  camera: ScriptCamera | null;
  navigation: { poseMatches: boolean; epochMatches: boolean | null; observedEt: number; playing: boolean;
    positionErrorKm: number | null; targetErrorKm: number | null };
  limitations: string[];
}
export interface ScriptObjectContext {
  object: string; source: 'scene-configuration';
  existence: { start: number | null; end: number | null };
  trajectoryArcs: { start: number | null; end: number | null; center: string | null }[];
  geometryWindows: { start: number | null; end: number | null }[];
  truncated: boolean; limitations: string[];
}
export interface ScriptBookmark {
  name: string; camera: ScriptCamera; origin: string | null; tracked: string | null;
  lookAt: string | null; time?: number;
}

/** The state `snapshotScript` renders. Every field comes off the read side. */
export interface ViewerState extends ViewerSnapshotState {
  readonly objects: readonly { readonly name: string; readonly trajectory: boolean | null; readonly label: boolean | null }[];
}

export interface ViewerSnapshotState {
  /** Scene time in seconds past J2000. Used only when `timeText` is absent. */
  readonly time: number;
  /** Scene time as a UTC calendar string — what the snapshot prefers to emit. */
  readonly timeText?: string;
  readonly rate: number;
  readonly playing: boolean;
  readonly selected: string | null;
  readonly tracked: string | null;
  /** The object the camera is aimed at, if any. */
  readonly lookAt: string | null;
  readonly frame: { readonly mode: string; readonly body?: string };
  readonly camera: ScriptCamera;
  /** Layer name → on. Keys are `LAYERS` entries. */
  readonly layers: Readonly<Record<string, boolean>>;
  readonly grid?: GridSettings;
  readonly selectedPlace?: string;
  readonly eventQueries?: readonly ScriptEventQuery[];
  /** Diagnostic only: computed IDs are never replayed as portable result identities. */
  readonly eventSelection?: { query: string; id: string } | null;
  readonly bookmarks?: readonly ScriptBookmark[];
  readonly instrument?: string;
  readonly omitted?: readonly string[];
  readonly placeSources?: readonly { id: string; enabled: boolean; labelsVisible: boolean }[];
  /** Present => merge by stable ID; absent => preserve. No cached results or drafts. */
  readonly measurements?: { version: 1; items: MeasurementDefinition[]; selected?: string };
  /** Visibility, opacity and order only. A time-indexed layer's date policy and fixed day are not captured, so a replay does not restore a chosen date. */
  readonly imagery?: readonly { body: string; id: string; visible: boolean; opacity?: number; index?: number;
    interpolation?: ScriptImageryLayer['interpolation'] }[];
  readonly geographic?: readonly { id: string; visible: boolean; style: GeographicLayerStyle }[];
  readonly appearance?: readonly { body: string; settings: ScriptSurfaceAppearance }[];
  /**
   * A caption that will stay up until something clears it.
   *
   * A *timed* note is deliberately absent: it is an event in a sequence, not
   * state the view is in, and reproducing it would either resurrect a caption
   * that has already gone or require modelling how much of its duration is
   * left. A persistent note is view state and is reproduced.
   */
  readonly note?: string;
}

// ── The language ──

/** One coerced argument value, as the verb's `params` declared it. */
export type VerbValue = string | number | boolean | ScriptTime | ScriptVec3 | undefined;

/** One statement. Statement ≡ line, which is what makes `line` exact. */
export interface Statement {
  /** 1-based line number in the source. */
  readonly line: number;
  readonly verb: string;
  /** Arguments, already coerced to the verb's declared parameter types. */
  readonly args: readonly VerbValue[];
  /** The source line, verbatim, for error echo. */
  readonly text: string;
}

/** A parsed program. Blank lines and comments are gone; line numbers are not. */
export interface Program {
  readonly statements: readonly Statement[];
  readonly source: string;
}

export interface ParseOptions {
  /**
   * Verbs to reject at parse time, naming the line.
   *
   * The deterministic-capture harness passes `['wait']`: a golden that depends
   * on wall-clock is a coin flip. Rejecting at parse time means nothing runs,
   * rather than half a scene being applied before the offending line.
   */
  readonly forbid?: readonly string[];
}

/** The part of `AbortSignal` that `execute` uses. */
export interface ScriptCancelSignal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface ExecuteOptions {
  /**
   * Awaited before each statement, after the cancellation check and before
   * `onStatement`: a gate. Resolving lets the statement run; a promise that
   * has not resolved yet holds the run between statements. That is what a
   * console's Pause and Step are, and it is why pausing means "after the
   * current statement" — nothing in flight is frozen.
   *
   * Aborting `signal` while the gate is held ends the run at once, so Stop
   * works on a paused script.
   */
  beforeStatement?(statement: Statement): void | Promise<void>;
  /** Called before each statement runs — the console's streaming transcript. */
  onStatement?(statement: Statement): void;
  /**
   * Cancels the run. Checked before each statement, and it also interrupts
   * the statement in flight: `execute` stops awaiting it the moment the signal
   * fires, so a `wait 3600` does not hold a cancelled run — and a recording it
   * started — open for an hour. The host's call is abandoned rather than
   * undone; for `wait`, that is a timer nobody is listening to any more.
   *
   * Structural rather than `AbortSignal` so this package keeps no DOM types —
   * an `AbortSignal` satisfies it.
   */
  signal?: ScriptCancelSignal;
}

export interface ExecutionReport {
  /** How many statements ran. Equal to `program.statements.length` on success. */
  readonly ran: number;
  /** Frames the script captured, in the order it captured them. */
  readonly images: readonly ScriptImage[];
}
import type { TrajectoryExtremaQuery, TrajectoryExtremaResponse, TrajectoryAnalysisOptions } from '@cosmolabe/interop';
