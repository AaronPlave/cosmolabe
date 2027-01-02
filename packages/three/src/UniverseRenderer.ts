import type { TerrainTextureLimit } from './TerrainTextureBudget.js';
import { SouthPolarRasterLayer } from './surface/SouthPolarRasterLayer.js';
import { datumRadiusAtLat } from './TerrainSampler.js';
import { DEFAULT_GRID_SETTINGS, gridBodyState, normalizeGridSettings, type GridSettings } from '@cosmolabe/control';
import * as THREE from 'three';
import type { SolarShadowDebugMode, SolarShadowQuality, SolarShadowStatus } from './SolarShadowClipmap.js';
import { LIGHTING_MODES, aimSunLight, emissionShown, applyLightingMode, pickIlluminationReceiver, solarGeometryAt, type SolarGeometry, type ImageryLightingMode } from './SurfaceIllumination.js';
import { seatOnDrawnGlobe, PlaceRayQuery, type PlaceRayHit } from './geographic/PlaceRaycast.js';
import { placeAnchor, hasDrawnSurface, placeToWorldQuaternion } from './geographic/PlaceSurface.js';
import { ContourOcclusion } from './ContourOcclusion.js';
import { castRenderedSurfaces, type SurfaceRayHit } from './RenderedSurfaceQuery.js';
export { surfaceNormalWorld } from './RenderedSurfaceQuery.js';
import { ModelSurfaceDepth } from './ModelSurfaceDepth.js';
import { TrajectoryPlotFrame } from './TrajectoryPlotFrame.js';
import { applySurfaceBudget, budgetedPixelRatio, dskTileResources, resolveDeviceBudget, type DeviceBudget, type DeviceBudgetOption } from './DeviceBudget.js';
import { LoadLimiter, type GlobeTextureTier } from './GlobeTextureResidency.js';
import { chooseGlobeMapSource, declaredVariants, type GlobeMapRole } from './GlobeTextureSources.js';
import type { GlobeMapSource, GlobeTextureLoadOptions, GlobeTierLoader } from './BodyMesh.js';
import {
  CompositeTrajectory,
  SpiceTrajectory,
  WaypointTrajectory,
  EventBus,
  WORLD_FRAME,
  eventEnd,
  eventMidpoint,
  eventStart,
  focusForEvent,
  catalogTimeParser,
  catalogObjectRole,
  observationFromSensorActive,
  observationExposure,
  observationShutterEt,
  observationRecordWindow,
  resolveObservationImageProjection,
  observationProjectionId,
  pixelRayInTarget,
  type Vec3,
  type AcquisitionProvenance,
  type ObservationAcquisitionGeometry,
  type PinholeCamera,
  type ImageProjection,
  type Observation,
  type Universe,
  type Body,
  type GeometryEvent,
  type SpatialRelationship,
  type SpatialEndpoint,
  type BodyFixedPosition,
  type TerrainDatum,
  geodeticToBodyFixed,
  bodyFixedToSurfacePosition,
  isSupportedGeodeticDatum,
  etToDate,
} from '@cosmolabe/core';
import { siteFrameToBodyFrame, type SurfacePointAnchor } from '@cosmolabe/core';
import { siteSelfToleranceKm, surfaceHitHides } from './site-occlusion.js';
import { BodyMesh, type SurfaceBasemapOptions } from './BodyMesh.js';
import { viewAngles } from './GlobeLimb.js';
import type { DskBaseMapDetails } from './DskBaseMap.js';
import { patchLogDepthCoverage, patchLogDepthPrecision } from './LogDepth.js';
import { applySceneExposure } from './DisplayResponse.js';
import { SceneBuffer, sceneBufferPixelBytes, type SceneBufferInfo } from './SceneBuffer.js';
import { AnnotationPass } from './RenderPass.js';
import { SunGlareEffect } from './SunGlareEffect.js';
import { SOLAR_LAYER, type SunVisual } from './SunVisual.js';
import {
  DEFAULT_SOLAR_EXPOSURE_POLICY, SOLAR_REFERENCE_DISTANCE_KM,
  resolveSolarExposure, solarExposureMetadata, solarIlluminance, type ResolvedSolarExposure, type SolarExposurePolicy,
} from './SolarRadiometry.js';
import { METER_MAX_STOPS, meteredStops, pictureSamples, type MeteredBody, type SeenBody, type SunVisibilityAt } from './ExposureMeter.js';
import { airStops, openSkyStops, PictureFrame, sunBehind, type OpenSkySource } from './OpenSkyMeter.js';
import { RingMesh } from './RingMesh.js';
import { RING_TEXTURE_PENDING, ringShadowOf } from './RingShadow.js';
import { eclipseVisibilityAt, selectShadowOccluders } from './EclipseShadow.js';
import {
  AssetLoadTracker,
  DEFAULT_INITIAL_ASSET_TIMEOUT_MS,
  type InitialAssetsSummary,
} from './AssetLoadTracker.js';
import { TrajectoryLine, type PositionResolver, type TrajectoryLineOptions } from './TrajectoryLine.js';
import { TrajectoryOverviewPath } from './TrajectoryOverviewPath.js';
import type { LeadPolicy, LeadRequest } from './TrajectoryLead.js';
import { TrajectoryCache } from './TrajectoryCache.js';
import type { CacheBuildRequest } from './SpiceCacheWorker.js';
import { SensorFrustum, sensorPointing, type SensorClipSummary, type SensorFovClipper } from './SensorFrustum.js';
import type { FovBoundaryShape } from './surface/FovClipper.js';
import { SensorFovClipping } from './SensorFovClipping.js';
import { InstrumentView, type InstrumentViewOptions } from './InstrumentView.js';
import { dskShapeProviderOf } from './DskShapeProvider.js';
import type { DskVisualTilesConfig } from './DskVisualTiles.js';
import { instrumentFovProviderOf, FOV_MAX_BOUNDS } from './InstrumentFovProvider.js';
import { EventMarkers, eventAnchorOpacityAtSphere, eventMarkerColor, pickEventMarkerGroups } from './EventMarkers.js';
import { EventCallout, type CalloutObstacles, type ScreenRect } from './EventCallout.js';
import { geographicStatusPosition, geographicStatusText } from './geographic/GeographicStatus.js';
import { PointProbeOverlay } from './PointProbe.js';
import { pointerResolution, resolveSceneHit, resolveSurfaceAltitude, type HitLayer, type PickIntent, type PointerResolution, type SceneHit, type SurfaceDatum, type SurfacePoint } from './SceneHit.js';
import { OccultationGeometry } from './OccultationGeometry.js';
import { AtmosphereMesh, resolveAtmosphereParams } from './AtmosphereMesh.js';
import { viewAtmosphereFrom, makeAerialPerspectiveUniforms, setAtmosphereLightingTerms, type AerialPerspectiveUniforms, type AtmosphereLightingTerms } from './AerialPerspective.js';
import { StarField, type StarFieldOptions } from './StarField.js';
import { LabelManager, type LabelManagerOptions } from './LabelManager.js';
import { PositionGlyphs, glyphDrawn, needsAttitudeGlyph, wantsPointMarker, glyphReplacesPlaceholder, isNaturalBody, placeholderMeshScale, type PositionGlyphReadout } from './PositionGlyphs.js';
import { CameraController } from './controls/CameraController.js';
import { CameraModeName } from './controls/CameraModes.js';
import type { InstrumentMode } from './controls/modes/InstrumentMode.js';
import { TimeController } from './controls/TimeController.js';
import { surfaceScreenPixels } from './surfaceViews.js';
import { applyNamedViewpoint, type ApplyViewpointOptions } from './controls/applyNamedViewpoint.js';
import { cameraViewpointFromDefinition } from './controls/catalogViewpoint.js';
import type { TerrainDebugMode } from './TerrainManager.js';
import { RuntimeImagery } from './RuntimeImagery.js';
import { resolveGlobeSurfaceConfig } from './ImageryLayers.js';
import type { ViewSolarShadowStatus } from './ViewSolarShadow.js';
import type { SurfaceTileConfig } from './SurfaceTileOverlay.js';
import { SURFACE_TILE_HOLDOUT_LAYER } from './SurfaceTileHoldout.js';
import { BloomEffect, type BloomConfig } from './BloomEffect.js';
import type { RendererPlugin } from './plugins/RendererPlugin.js';
import type { RendererContext } from './plugins/RendererContext.js';
import type { BodyVisualizer } from './plugins/BodyVisualizer.js';
import { ObservationsVisualizer, type ObservationSelection } from './plugins/ObservationsVisualizer.js';
import type { AttachedVisual, AttachOptions } from './plugins/AttachedVisual.js';
import type { RendererEventMap } from './events/RendererEventMap.js';
import { SpatialRelationshipLayer, type SpatialInteraction } from './SpatialRelationshipLayer.js';
import { GeographicVectorLayer, sameGeographicFeature } from './geographic/GeographicVectorLayer.js';
import { ObservationProjectionLayer, type ObservationProjectionStatus } from './surface/ObservationProjectionLayer.js';
import { ReferenceEllipsoidSurface } from './surface/ReferenceEllipsoidSurface.js';
import type { ProjectionImageSource } from './surface/ProjectionResidency.js';
import type { GeographicFeatureRef } from './geographic/GeographicIndex.js';
import { PlaceNames } from './geographic/PlaceNames.js';
import type { PlaceAnchor } from './geographic/PlaceSurface.js';
import { tileFade } from './geographic/TileFade.js';
import { EntityOcclusion } from './EntityOcclusion.js';

// Reusable temporaries for clampCameraAboveSurfaces (avoid per-frame allocation)
const _clampTmpVec = /* @__PURE__ */ new THREE.Vector3();
const _clampTmpVec2 = /* @__PURE__ */ new THREE.Vector3();
const _clampTmpQuat = /* @__PURE__ */ new THREE.Quaternion();
const _tmpRingNormal = /* @__PURE__ */ new THREE.Vector3();
const _NAN3: [number, number, number] = [NaN, NaN, NaN];

/** A detector camera held at one epoch, placed relative to a rendered body. */
export interface FrozenInstrumentCamera {
  readonly camera: PinholeCamera;
  /** Epoch the pose was resolved at; the view is drawn at no other. */
  readonly et: number;
  readonly target: string;
  /**
   * What `positionKm` and `cameraToTarget` are expressed in: the target's
   * body-fixed frame, as an `ImageProjection` pose, or world (ECLIPJ2000) axes
   * centred on it, which needs no target attitude.
   */
  readonly axes: 'target' | 'world';
  readonly positionKm: readonly [number, number, number];
  /** Scalar-first detector (right, down, forward) → `axes` rotation. */
  readonly cameraToTarget: readonly [number, number, number, number];
}

/** @deprecated Prefer `pickScene(x, y, 'probe')` and its `SurfacePoint`. */
export interface SurfacePickResult {
  /** Name of the body that was clicked */
  bodyName: string;
  /** Latitude in degrees north; see point.latitudeKind for its convention. */
  latDeg: number;
  /** Geodetic longitude in degrees (positive east) */
  lonDeg: number;
  /** Altitude above the declared datum in km; null for DSKs without one. */
  altKm: number | null;
  /** Distance from camera to pick point in km */
  cameraDistanceKm: number;
  /** Exact rendered hit in body-fixed ECEF km, used to keep the marker on the clicked surface. */
  bodyFixedHitKm: readonly [number, number, number];
  /** The same hit as a surface point with explicit source and datum. */
  point: SurfacePoint;
  /**
   * The same camera ray answered by the body's CPU terrain through the #148
   * ray-query port, when it has one (experimental cube-sphere grids, #149).
   * Independent of rendered meshes; `renderedOffsetKm` is its distance from
   * the rendered hit above.
   */
  physical?: PhysicalPickSummary;
  /**
   * The rendered hit is on a cube-sphere skirt (#149): the wall that covers a
   * mixed-LOD gap, seen through it, not the surface. `physical` still answers
   * from the CPU surface; the two differ by at most that gap.
   */
  renderedSkirt?: boolean;
}

export type PhysicalPickSummary =
  | { kind: 'hit'; detail: 'sufficient' | 'coarse'; tileId?: string; bodyFixedKm: readonly [number, number, number];
      normal: readonly [number, number, number]; renderedOffsetKm: number | null; sourceVersion?: string;
      /** For DSKs, this bound measures Float32 rounding of the named source plates. */
      dskAccuracy?: { representationErrorKm: number | null; sourceUncertaintyKm: number | null } }
  | { kind: 'miss' | 'unavailable'; reason?: string };

/** Builds trajectory caches off the main thread (`SpiceCacheWorker`, `TrajectoryCacheWorker`). */
export interface TrajectoryCacheBuilder {
  buildCache(request: CacheBuildRequest): Promise<TrajectoryCache>;
}

export interface UniverseRendererOptions {
  /** km → scene units. Default 1e-6 (1 km = 0.000001 scene units) for solar system scale */
  scaleFactor?: number;
  /** Show trajectory trails */
  showTrajectories?: boolean;
  /** Default trajectory options */
  trajectoryOptions?: TrajectoryLineOptions;
  /** Show star background */
  showStars?: boolean;
  /** Star field options */
  starFieldOptions?: StarFieldOptions;
  /** Show body labels */
  showLabels?: boolean;
  /** Label options */
  labelOptions?: LabelManagerOptions;
  /** Show sensor frustum visualizations (default true) */
  showSensors?: boolean;
  /** Show sensor frustum labels (default true). Has no visible effect when showSensors is false. */
  showSensorLabels?: boolean;
  /**
   * Terminate sensor FOV geometry at the first physical body surface each
   * boundary ray hits (default true). Disable only to diagnose the raw FOV.
   */
  clipSensorsToSurfaces?: boolean;
  /** Enable hardware antialiasing at the display's native pixel density (default true). */
  antialias?: boolean;
  /** Bodies to show trajectories for (if not set, shows for spacecraft/comet/asteroid) */
  trajectoryFilter?: (body: Body) => boolean;
  /** Minimum screen pixels for any body (ensures visibility). Default 4. Set 0 for real scale. */
  minBodyPixels?: number;
  /**
   * Draw a small unlit position glyph (dot; open ring when selected/tracked) at
   * entities whose shape is too small to recognise, handing off to the model or
   * globe as it resolves (#337). Default true.
   */
  positionGlyphs?: boolean;
  /** Resolve a model source path (from catalog geometry.source) to a loadable URL */
  modelResolver?: (source: string) => string | undefined;
  /** Resolve a texture path (from catalog geometry.baseMap/normalMap) to a loadable URL.
   *  Falls back to modelResolver if not provided. */
  textureResolver?: (source: string) => string | undefined;
  /** Optional Web Worker for async trajectory cache builds.
   *  When provided, spacecraft caches are built off the main thread and
   *  hot-swapped onto trajectory lines when ready. A `SpiceCacheWorker`, or a
   *  `TrajectoryCacheWorker` that starts one only when a cache is asked for. */
  cacheWorker?: TrajectoryCacheBuilder;
  /**
   * What the device may spend on render resolution and memory (#88): pixel
   * ratio and drawing-buffer caps, MSAA, bloom resolution, on-demand globe
   * maps, and ceilings on terrain and imagery caches. `'auto'` (default)
   * detects a phone or low-memory device and leaves a desktop unlimited; a
   * tier name forces one; an object overrides individual limits.
   */
  deviceBudget?: DeviceBudgetOption;
  /**
   * Bake trajectory caches only around the current time: from a trail's length
   * plus this many seconds behind it, to this many seconds ahead. Off by
   * default (caches span the trajectory's whole coverage). A host whose kernel
   * pool changes with the clock (#440) rebuilds caches as kernels come and go,
   * and baking only what can be drawn keeps each rebuild short; the line's live
   * bridge covers the time between the cache's end and the clock.
   */
  trajectoryCacheMargin?: number;
  /** Optical glare + selective bloom. Pass `{ enabled: true }` to opt in;
   *  solar photospheres use a dedicated HDR source; other emissive bodies bloom.
   *  Default: disabled. */
  bloom?: BloomConfig;
  /** Presentation exposure of everything the scene lights. Defaults to `automatic`:
   *  each body lit as at its own Sun distance, and each view metered at its camera.
   *  `normalized` is the same without the metering.
   *  `fixed-reference` uses one multiplier for the whole scene. See docs/exposure-policy.md. */
  solarExposure?: SolarExposurePolicy;
  /** Stars brighter than they are, at any exposure (default false: physical flux). See `UniverseRenderer.enhancedStars`. */
  enhancedStars?: boolean;
  /** Deadline in ms for the initial asset set (the models and textures the
   *  catalog names up front, plus the worker-built trajectory caches its
   *  spacecraft need). Past it, `waitForInitialAssets()` resolves with whatever
   *  arrived so a stalled fetch or a wedged worker can't leave a scene loading
   *  forever. Default 60000. */
  initialAssetTimeoutMs?: number;
  /** Custom geometry-type visualizers (Pattern D). Registered BEFORE the
   *  initial buildScene() so bodies with matching geometryType render via the
   *  visualizer instead of the default placeholder sphere. Equivalent to
   *  calling `useVisualizer(...)` for each before any bodies are processed. */
  visualizers?: BodyVisualizer[];
}

// Classes that should NOT show trajectories by default
const EXCLUDED_TRAJECTORY_CLASSES = new Set(['star', 'barycenter']);

/** Layer 2: overlay objects excluded from instrument PiP (trajectories, frustums, markers) */
const OVERLAY_LAYER = 2;
/** Annotations that plugins and bodies add to the main scene; unlike OVERLAY_LAYER, instruments see them too. */
const SCENE_ANNOTATION_LAYER = 6;
/** See `UniverseRenderer.opticalEffects`. */
export type OpticalEffectState = 'on' | 'off' | 'unsupported' | 'memory';

/** Worlds with ground or air that can set the exposure around them. A spacecraft does not. */
const METERED_CLASSES: ReadonlySet<string> = new Set(['planet', 'moon', 'dwarfPlanet', 'dwarf-planet', 'asteroid', 'comet']);
/** Projected radius (CSS px) from which a model is drawn, and from which it is opaque. */
const MODEL_SHOW_PX = 2, MODEL_FADE_PX = 5;
/** Opacity of a model whose projected radius is `px`, or null where it is too small to draw. Something locked to the ground is always drawn. */
const modelOpacityAt = (bm: BodyMesh, px: number): number | null => bm.body.geometryData?.surfaceLock ? 1
  : px >= MODEL_SHOW_PX ? Math.min(1, (px - MODEL_SHOW_PX) / (MODEL_FADE_PX - MODEL_SHOW_PX)) : null;
/** World directions spread over what a camera shows, for `pictureSamples`. */
const pictureRays = (camera: THREE.Camera): THREE.Vector3[] => pictureSamples.map(([x, y]) =>
  new THREE.Vector3(x, y, 0.5).applyMatrix4(camera.projectionMatrixInverse).applyQuaternion(camera.quaternion).normalize());

/** Resolution steps of 0.7 the light buffer may take before eight bits are tried: down to a sixth of the pixels. */
const SCENE_BUFFER_STEPS = 5;
/** The same for a buffer that fitted before: it cannot fall back to eight bits, so it may shrink further, to 3 % of the pixels. */
const SCENE_BUFFER_LATER_STEPS = 10;
/** Least time between attempts at more pixels, or at any buffer, after one did not fit. */
const SCENE_BUFFER_RETRY_MS = 2000;

const EVENT_TRAJECTORY_PRIORITY: Record<string, number> = {
  spacecraft: 6,
  comet: 5,
  asteroid: 5,
  moon: 4,
  other: 3,
  planet: 2,
  star: 1,
  barycenter: 0,
};

interface EventMarkerPlacement {
  markers: EventMarkers;
  line: TrajectoryLine;
  events: GeometryEvent[];
}

/** Choose the participant whose rendered path most usefully explains an event. */
export function selectEventTrajectoryBody(candidates: readonly Body[], primary?: string): Body | undefined {
  return [...candidates].sort((a, b) => {
    const aPriority = EVENT_TRAJECTORY_PRIORITY[a.classification ?? 'other'] ?? 3;
    const bPriority = EVENT_TRAJECTORY_PRIORITY[b.classification ?? 'other'] ?? 3;
    if (aPriority !== bPriority) return bPriority - aPriority;
    if (a.name === primary) return -1;
    if (b.name === primary) return 1;
    return 0;
  })[0];
}

/** `UniverseRenderer.projectObservationImage`: a record's exposure, plus anything its data does not declare. */
export interface ObservationImageProjectionRequest {
  readonly observation: string;
  readonly recordId: string;
  /** Default: the exposure's declared image URL. */
  readonly image?: ProjectionImageSource;
  /** Default: the declared calibrated camera. */
  readonly camera?: PinholeCamera;
  /** Default: the declared acquisition geometry. */
  readonly acquisition?: ObservationAcquisitionGeometry;
  readonly productId?: string;
  /** Default: the declared provenance, else `observed` for a recorded exposure; required otherwise. */
  readonly provenance?: AcquisitionProvenance;
  readonly visible?: boolean;
  readonly opacity?: number;
  readonly pinned?: boolean;
  /** Default: the exposure record's own window (its group). `null`: always (no window). */
  readonly display?: { startEt?: number; endEt?: number } | null;
}

/**
 * The resolver a trajectory line's trail and its event annotations both
 * sample through, so the two cannot drift apart. Composite arcs carry their
 * own fixed resolver (undefined here). Parent-relative trails use the frame
 * registry's per-leg transform (`relativePositionInWorld`: the body's offset
 * rotated from its own frame into the world frame, lifting body-fixed
 * offsets out of the parent's rotating frame). Everything else is absolute.
 */
export function trajectoryLineResolver(universe: Universe, line: TrajectoryLine): PositionResolver | undefined {
  if ((line as any)._arcCenterName) return undefined;
  if (line.body.parentName) {
    return (name, t) => (universe.getBody(name) ? universe.relativePositionInWorld(name, t) : [NaN, NaN, NaN]);
  }
  return (name, t) => universe.absolutePositionOf(name, t);
}

/**
 * Which of a body's trajectory lines draw an event, and the epochs each one
 * covers. An interval can begin on one composite arc and end on another, so
 * every overlapping line gets its piece of the same logical event; instants
 * (and intervals no line claims) go to the line owning their midpoint.
 */
export function eventPiecesOnLines<K>(
  event: GeometryEvent,
  lines: ReadonlyArray<readonly [K, TrajectoryLine]>,
): Array<{ key: K; line: TrajectoryLine; start: number; end: number }> {
  const start = eventStart(event);
  const end = eventEnd(event);
  const pieces: Array<{ key: K; line: TrajectoryLine; start: number; end: number }> = [];
  if (event.temporality === 'interval') {
    for (const [key, line] of lines) {
      const [lo, hi] = line.timeBounds();
      // Positive-duration overlap only: an interval starting exactly on an
      // arc boundary gets no empty piece (and no duplicate cap) on the arc before.
      if (lo < end && hi > start) pieces.push({ key, line, start: Math.max(start, lo), end: Math.min(end, hi) });
    }
  }
  if (pieces.length === 0) {
    const mid = eventMidpoint(event);
    const entry = lines.find(([, line]) => line.containsTime(mid)) ?? lines[0];
    if (entry) pieces.push({ key: entry[0], line: entry[1], start, end });
  }
  return pieces;
}

/** Event context has a small independent connection and visual budget. */
export const EVENT_LEAD_POLICY: Readonly<LeadPolicy> = {
  maxContinuous: 6 * 3600,
  contextPad: 1800,
  stubDuration: 1800,
  maxScreenLength: 1.5,
  maxTurn: Math.PI,
};

export function eventLeadRequest(
  events: readonly GeometryEvent[],
  ref: Pick<GeometryEvent, 'id' | 'queryId'> | null,
  bounds: readonly [number, number] = [-Infinity, Infinity],
): LeadRequest | null {
  const event = ref && events.find((e) => e.id === ref.id && e.queryId === ref.queryId);
  if (!event) return null;
  const target = { start: Math.max(eventStart(event), bounds[0]), end: Math.min(eventEnd(event), bounds[1]) };
  return target.end >= target.start ? {
    target,
    policy: { ...EVENT_LEAD_POLICY },
  } : null;
}

/**
 * How far an overlay point may sit off the drawn surface, in km: cached
 * drawn-surface heights, float32 vertices and interpolation between them
 * (about 0.35 m of float32 resolution at Mars' radius). The line of sight
 * stops this far short of the point *along the surface normal*: that is,
 * `OVERLAY_HEIGHT_TOLERANCE_KM / sin(angle to the surface)` along the ray,
 * capped at grazing angles. A fraction of the whole distance would skip
 * real terrain near a distant point (400 m at 100 km for 0.4%).
 */
export const OVERLAY_HEIGHT_TOLERANCE_KM = 0.003;
/** How far a re-attached place label may move (body-fixed km) and still
 * reuse a line-of-sight result computed against the previous drawn surface. */
const PLACE_ATTACHMENT_TOLERANCE_KM = 0.001;
/** The grazing cap: the sine below which the stop-short distance stops growing (~1.7°). */
const OVERLAY_MIN_GRAZING_SINE = 0.03;
/**
 * Mid cross-fade (about 300 ms), a terrain tile and the LOD replacing it both
 * draw, dithered, and differ by their LOD error: a point sampled on one can lie
 * metres (Gale floor, close) to over a hundred metres under the other. A fading
 * tile's own height at the point, measured down the normal from this far above,
 * is that disagreement; the tile hides the point only beyond twice it (plus the
 * height tolerance) along the line of sight, so a real ridge still hides it.
 */
const OVERLAY_FADING_PROBE_KM = 1;
const _modelAtmP = new THREE.Vector3();
const _modelAtmSun = new THREE.Vector3();

/** Whether the ray's first `length` units pass through the sphere. */
function segmentHitsSphere(ray: THREE.Ray, length: number, center: THREE.Vector3, radius: number): boolean {
  const oc = ray.origin.clone().sub(center);
  const b = oc.dot(ray.direction), c = oc.lengthSq() - radius * radius;
  if (c < 0) return true; // the camera is inside the sphere: below any surface
  const disc = b * b - c;
  if (disc < 0) return false;
  const t = -b - Math.sqrt(disc);
  return t > 0 && t < length;
}

export type SensorFrustumMode = 'off' | 'auto' | 'all';
export type SensorFrustumOverride = 'auto' | 'show' | 'hide';

export class UniverseRenderer {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly cameraController: CameraController;
  readonly timeController: TimeController;

  private readonly universe: Universe;
  private readonly spatialRelationships: SpatialRelationshipLayer;
  private readonly spatialScene = new THREE.Scene();
  private readonly sceneBuffer: SceneBuffer;
  /** Most pixels the light buffer was found to fit in; learned from a failed allocation and kept. */
  private sceneBufferPixels = Infinity;
  /** The canvas size and ratio those were last asked for at, and when a buffer last did not fit. */
  private sceneBufferWanted = '';
  private sceneBufferFailedAt = -Infinity;
  private sceneBufferWarned = false;
  private readonly annotationPass = new AnnotationPass(SCENE_ANNOTATION_LAYER);
  /** Batched geographic rendering, placement, selection and accuracy status. */
  readonly geographicVectors: GeographicVectorLayer;
  readonly surfaceRasters: SouthPolarRasterLayer;
  /** Acquisition-time observation images projected onto physical surfaces (#150). Instance-bound public API. */
  readonly observationProjections: ObservationProjectionLayer;
  readonly placeNames: PlaceNames;
  private hoveredGeographicFeature: GeographicFeatureRef | null = null;
  private lastGeographicHoverMs = -Infinity;
  private readonly geographicStatus: HTMLDivElement;
  private spatialCalloutRects: ScreenRect[] = [];
  private eventCalloutRect: ScreenRect | null = null;
  private spatialInteraction: SpatialInteraction | null = null;
  private lastSpatialPickMs = -Infinity;
  private lastTapConsumed = false;
  readonly scaleFactor: number;
  private readonly minBodyPixels: number;
  private readonly modelSurfaceDepth = new ModelSurfaceDepth();
  private readonly overlaySurfaceDepth = new ModelSurfaceDepth({ logarithmicDepth: true, side: THREE.DoubleSide, layer: 0, measureDistance: false });
  /** Depth-only stand-in for objects on SURFACE_TILE_HOLDOUT_LAYER in the tile pass. */
  private readonly surfaceTileHoldoutMaterial = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true, depthTest: true, side: THREE.DoubleSide });
  private readonly siteForegroundDepth = new ModelSurfaceDepth({ logarithmicDepth: true, side: THREE.DoubleSide, layer: 0, measureDistance: false, clipAtDistance: true });
  private readonly bodyMeshes = new Map<string, BodyMesh>();
  readonly runtimeImagery = new RuntimeImagery(body => this.getBodyMesh(body)?.runtimeImageryTarget);
  private readonly trajectoryLines = new Map<string, TrajectoryLine>();
  private readonly trajectoryPlotFrames = new WeakMap<TrajectoryLine, TrajectoryPlotFrame>();
  private readonly sensorFrustums = new Map<string, SensorFrustum>();
  private readonly ringMeshes = new Map<string, { ring: RingMesh; parentName: string }>();
  private readonly eventMarkerGroups = new Map<string, EventMarkerPlacement>();
  private _eventPreview: { id: string; queryId: string } | null = null;
  private _eventPreviewBoundary: 'start' | 'end' | undefined;
  private _selectedEvent: { id: string; queryId: string } | null = null;
  private _eventObservedEt: number | null = null;
  private _eventObservedView: string | null = null;
  private _hoveredSceneEvent: string | null = null;
  /** Epoch under the pointer when the scene hover is on an interval span. */
  private _sceneEventHit: { id: string; queryId: string; et: number } | null = null;
  /** Hover copy for the previewed feature; selection copy persists until cleared. */
  private _eventPreviewAnnotation = '';
  private _selectedEventAnnotation = '';
  private readonly _eventCallout: EventCallout;
  private _screenOccluders: (() => readonly ScreenRect[]) | null = null;
  private _occultationGeometry: OccultationGeometry | null = null;
  private readonly atmosphereMeshes = new Map<string, { atm: AtmosphereMesh; parentName: string }>();
  /** One AP uniform set per atmosphere body, shared between body sphere + terrain materials. */
  private readonly aerialPerspectiveUniforms = new Map<string, AerialPerspectiveUniforms>();
  private _coverageWarned = false;
  private _lastOriginAbsPos: [number, number, number] = [0, 0, 0];
  private readonly plugins: RendererPlugin[] = [];
  private readonly options: UniverseRendererOptions;
  private readonly cacheWorker?: TrajectoryCacheBuilder;
  /** The device's render and memory budget, resolved once at construction (#88). */
  readonly deviceBudget: DeviceBudget;
  /** Shared by every on-demand globe map, so their decodes run one at a time. */
  private readonly globeTextureLimiter: LoadLimiter;
  private readonly globeTextureBounds = new THREE.Sphere();
  private readonly globeTextureViewProjection = new THREE.Matrix4();
  private cacheGeneration = 0;
  private readonly trajectoryCacheBuilders = new Map<TrajectoryLine, (useWorker: boolean, initial: boolean) => void>();
  private readonly offKernelPoolChanged: () => void;
  private _ctx!: RendererContext;

  private labelManager: LabelManager | null = null;
  private readonly positionGlyphs: PositionGlyphs;
  private _positionGlyphsEnabled = true;
  /** Bodies whose small placeholder sphere the glyph has hidden (restored when it hands off). */
  private readonly _placeholderHiddenByGlyph = new Set<string>();
  private _devicePixelObserver: ResizeObserver | null = null;
  private _devicePixelBox: {
    pixels: ResizeObserverSize;
    cssWidth: number;
    cssHeight: number;
    dpr: number;
  } | null = null;
  private readonly _labelBufferSize = new THREE.Vector2();
  private starField: StarField | null = null;
  private ambientLight: THREE.AmbientLight | null = null;
  private sunLight: THREE.DirectionalLight | null = null;
  private animFrameId = 0;
  private readonly labelContainer: HTMLDivElement;
  private _dblClickRaycaster: THREE.Raycaster | null = null;
  // Hover highlight (NASA-Eyes style). Pointer picks are coalesced to ≤1/frame
  // via rAF; only a *change* in hovered body does any work.
  private _hoveredBody: string | null = null;
  private _selectedBodyName: string | null = null;
  private _programmaticHoveredBody: string | null = null;
  private _highlightedBodyNames = new Set<string>();
  private _hoveredObservation: ObservationSelection | null = null;
  private _observationHoverView = '';
  private _observationHoverCost = 0;
  private _hoverPickTimer = 0;
  private _lastHoverPickMs = 0;
  private _pointerInside = false;
  private _pickViewKey = '';
  private _lastPointer = { x: 0, y: 0 };
  /** In-flight touch contact, for tap detection (see `_onTouchPointerDown`). */
  private _tapCandidate: { id: number; x: number; y: number; t: number } | null = null;
  /** When the last tap was turned into a selection, to drop its synthetic click. */
  private _lastTapMs = -Infinity;
  /** A tap is a contact that stays under this many pixels, for under this long. */
  private static readonly _tapSlopPx = 12;
  private static readonly _tapMaxMs = 500;
  /** Throttle hover picks to ~30 Hz — snappy without picking on every single
   *  frame. The pick is cheap (label-only, against cached screen boxes). */
  private static readonly _hoverPickIntervalMs = 33;
  private instrumentView: InstrumentView | null = null;
  private instrumentImageCenterBody: string | null = null;
  private instrumentImageCenterUnavailable = false;
  private instrumentSunElevationDeg: number | null = null;
  private instrumentTerrainShadow: ViewSolarShadowStatus['state'] | null = null;
  private instrumentObservedEt: number | null = null;
  private instrumentObservedPointing: import('./InstrumentView.js').InstrumentPointing = 'none';
  private instrumentComparison: { sensor: string; projection: ImageProjection } | null = null;
  /** A frozen detector camera, and the main camera as it was before being held at the same pose. */
  private _mainViewUnseen = false;
  private frozenCamera: (FrozenInstrumentCamera & { readonly restore: THREE.PerspectiveCamera }) | null = null;
  private instrumentObservedUnavailable: string | null = null;
  private instrumentRenderError: string | null = null;
  /** Separate scene for camera-relative rendering of surface tile overlays. */
  private readonly tileScene: THREE.Scene;
  /** Separate scene rendered last so the probe markers are never overdrawn by tileScene/models. */
  private readonly _markerScene: THREE.Scene;
  /** Point Probe reticle, pinned marker and their callouts (#127). */
  private readonly _probe: PointProbeOverlay;
  private _probeActive = false;
  /** Track the whole press: orbiting out and back is still a drag, not a point pick. */
  private _activePickPointers = new Set<number>();
  private _hoverBlockedUntil = 0;
  private _lastClickValid = false;
  private _doubleClickValid = false;
  private _pickPress: { id: number; x: number; y: number; dragged: boolean } | null = null;
  /** A hovering (mouse or pen) pointer is over the canvas: the probe re-picks under it. */
  private _hoverPointerInside = false;
  /** The pointer moved since the last probe pick; the next frame re-picks. */
  private _probeHoverDirty = false;
  /** How long the last probe pick took, ms; a slow one spaces out the next. */
  private _probePickCostMs = 0;
  /** The last pin occlusion cast (`_pinOccluded`) and what it was cast for. */
  /** BVH line of sight for overlays (`projectGeographicPositions` with `occlusion`). */
  private readonly overlayOcclusion = new ContourOcclusion();
  private readonly entityOcclusion = new EntityOcclusion(body => this.drawnSurfaceMeshes(body));
  private readonly dskFrusta = [new THREE.Frustum(), new THREE.Frustum()];
  private readonly dskViewProjection = new THREE.Matrix4();
  private readonly dskBounds = new THREE.Sphere();
  private readonly _pinOcclusion = {
    point: null as SurfacePoint | null,
    view: new THREE.Matrix4(),
    world: new THREE.Vector3(),
    hidden: false,
    atMs: 0,
    costMs: 0,
  };
  /** Pin re-seating (`_refinePin`): when it last ran and what it cost. */
  private readonly _pinRefine = { atMs: 0, costMs: 0 };
  private static readonly _pinRefineIntervalMs = 250;
  /** How far above and below the pin the re-seating ray looks, km. */
  private static readonly _pinRefineSpanKm = 30;
  /** Changes smaller than this (10 cm) leave the pin as it is. */
  private static readonly _pinRefineEpsKm = 1e-4;
  /**
   * A surface hit this close to the pin (km, any camera range) is the pin's
   * own surface: tessellation and float error, not an occluder.
   */
  private static readonly _pinSurfaceToleranceKm = 0.01;
  /** Camera pose at the last probe hover pick. */
  private readonly _probePickView = new THREE.Matrix4();
  private readonly _surfaceRaycaster = new THREE.Raycaster();
  /** Label boxes the event annotation and probe callouts reserve this frame. */
  /** Boxes the probe's callouts occupied in the last frame they were placed. */
  private probeCalloutRects: ScreenRect[] = [];
  private _renderDebugFrame = 0;
  /** Sun radius in km — used for eclipse penumbra computation */
  private readonly _sunRadiusKm = 695700;
  /** Bodies smaller than this (km) are never eclipse occluders */
  private readonly _shadowMinOccluderKm = 100;
  /** Per-body occluder list, rebuilt each frame by updateShadowOccluders() */
  private readonly _shadowOccluderCache = new Map<string, { pos: THREE.Vector3; radius: number }[]>();
  /** Current lighting mode — eclipse shadows only apply in 'natural' mode */
  private _imageryLightingMode: ImageryLightingMode = 'original';
  private _lightingMode: 'natural' | 'shadow' | 'flood' = 'natural';
  /** Selective bloom / Sun glare overlay (null when disabled). */
  private bloomEffect: BloomEffect | null = null;
  private sunGlareEffect: SunGlareEffect | null = null;
  private readonly solarSources = new Map<THREE.Mesh, SunVisual>();
  private solarExposure: ResolvedSolarExposure = resolveSolarExposure(DEFAULT_SOLAR_EXPOSURE_POLICY);
  /** Current global show-sensors state — applied to every sensor frustum. */
  private _sensorFrustumMode: SensorFrustumMode = 'all';
  private _sensorEnabledMode: Exclude<SensorFrustumMode, 'off'> = 'all';
  private readonly _sensorOverrides = new Map<string, SensorFrustumOverride>();
  private readonly _sensorAcquisitions = new Map<string, import('./plugins/PluginUI.js').TimeInterval[]>();
  /** Current global sensor-label state — applied to each frustum's label sprite. */
  private _sensorLabelsVisible = true;
  /** Physical-surface FOV clipping (issue #27); null when disabled. */
  private readonly _sensorClipping = new SensorFovClipping();
  private _sensorClippingEnabled = true;

  /** Renderer-level event bus. Forwards universe events and adds renderer-specific events. */
  readonly events = new EventBus<RendererEventMap>();

  /**
   * Tracks the models, textures and trajectory caches the initial `buildScene()`
   * starts. The scene graph exists long before those land, so anything that wants
   * to show a finished scene (rather than placeholder spheres, untextured globes
   * and spacecraft with no trail yet) waits on `waitForInitialAssets()` instead
   * of on the constructor returning.
   */
  readonly assets = new AssetLoadTracker();
  private _initialAssets: Promise<InitialAssetsSummary> | null = null;
  private _initialAssetsSummary: InitialAssetsSummary | null = null;

  // Body visualizer registry (Pattern D)
  private readonly _visualizers = new Map<string, BodyVisualizer>();
  getObservationCoverageStatus(selection: ObservationSelection): string | null {
    const object = this._customVisuals.get(selection.name) ?? this._standaloneObservations.get(selection.name);
    return object && selection.exposure ? this._observations.coverageStatus(object, selection.exposure) : null;
  }

  private readonly observationImageFocus = new WeakMap<ObservationSelection, { positionKm: Vec3; extentKm: number; source: 'dsk' | 'ellipsoid' }>();

  /** Physical coverage in the displayed body-fixed frame, independent of the current clock. */
  getObservationSurfaceFocus(selection: ObservationSelection): { positionKm: Vec3; extentKm: number; source: 'dsk' | 'ellipsoid' } | null {
    const { exposure, target, name } = selection;
    const body = this.bodyMeshes.get(target);
    if (!body || !exposure || exposure.shutterEnabled === false) return null;
    const cached = this.observationImageFocus.get(selection);
    if (cached) return cached;
    const source: 'dsk' | 'ellipsoid' = body.dskPhysicalMetadata ? 'dsk' : 'ellipsoid';
    const extent = (positionKm: Vec3, points: Vec3[], shape: 'dsk' | 'ellipsoid') => {
      const extentKm = Math.max(0, ...points.map(p => Math.hypot(p[0] - positionKm[0], p[1] - positionKm[1], p[2] - positionKm[2])));
      return extentKm > 0 ? { positionKm, extentKm, source: shape } : null;
    };

    const registered = exposure.recordId && this.observationProjections.residency.get(observationProjectionId(name, exposure.recordId));
    let projection = registered ? registered.projection : null;
    const observation = exposure.recordId && this.getObservation(name);
    if (!projection && observation && exposure.recordId && observation.groups[exposure.groupIndex]?.image) {
      try { projection = this.resolveImageProjection(observation, { recordId: exposure.recordId }); }
      catch { /* A declared image without a resolved pose supplies no coverage. */ }
    }
    const radii = body.body.radii;
    if (projection?.pose.frame === body.bodyFixedFrame && (source === 'dsk' || body.body.geometryType === 'Globe' && radii)) {
      const reference = source === 'ellipsoid' && radii ? new ReferenceEllipsoidSurface(target, body.bodyFixedFrame, radii) : null;
      const { widthPx, heightPx } = projection.camera;
      const points: Vec3[] = [];
      // Use the registered detector centre and edges, including edge midpoints
      // when corners miss the limb. All rays share the frozen acquisition pose.
      for (const [x, y] of [[.5, .5], [0, 0], [.5, 0], [1, 0], [1, .5], [1, 1], [.5, 1], [0, 1], [0, .5]]) {
        const { originKm: [xKm, yKm, zKm], direction } = pixelRayInTarget(projection, x * widthPx, y * heightPx);
        const ray = { origin: { xKm, yKm, zKm }, direction, nearKm: 0, farKm: Math.hypot(xKm, yKm, zKm) * 2 };
        const options = { maxMeshErrorKm: 0.001 };
        const hit = reference ? reference.intersectRay(ray, options) : body.intersectDskRay(ray, options);
        if (hit?.kind === 'hit') points.push([hit.position.xKm, hit.position.yKm, hit.position.zKm]);
      }
      const focus = points.length > 1 ? extent(points[0], points, source) : null;
      if (focus) {
        this.observationImageFocus.set(selection, focus);
        return focus;
      }
    }

    const visual = this._customVisuals.get(name) ?? this._standaloneObservations.get(name);
    const computed = visual && this._observations.exposureFootprint(visual, exposure, body.bodyFixedFrame);
    if (!computed) return null;
    const { footprint } = computed;
    const points = footprint.contour ?? footprint.boundary.filter((point): point is Vec3 => point !== null);
    const center = footprint.interior ?? footprint.boresight ?? points[0];
    return center ? extent(center, points, computed.source) : null;
  }

  previewObservation(selection: ObservationSelection | null): void {
    const object = selection ? this._customVisuals.get(selection.name) ?? this._standaloneObservations.get(selection.name) : undefined;
    this._observations?.setHover(object, selection ?? undefined);
  }

  /** The built-in observation footprint renderer: Cosmographia `Observations`
   *  items, and sensors' `active` windows (`_standaloneObservations`). */
  private readonly _observations = new ObservationsVisualizer();
  private readonly _standaloneObservations = new Map<string, THREE.Object3D>();
  private readonly _observationImageLoaders = new Map<string, ReadonlyMap<string, ProjectionImageSource>>();
  private readonly _observationSources = new Map<string, string[]>();
  private readonly _observationOwners = new Map<string, { source: string; label: string }>();
  private observationSourceRevision = 0;
  private readonly _customVisuals = new Map<string, THREE.Object3D>();

  // Attached visuals (Pattern F)
  private readonly _attachedVisuals: Array<{
    bodyName: string;
    object: THREE.Object3D;
    followRotation: boolean;
    autoHide: boolean;
  }> = [];

  constructor(
    canvas: HTMLCanvasElement,
    universe: Universe,
    options: UniverseRendererOptions = {},
  ) {
    this.universe = universe;
    this.options = options;
    this.scaleFactor = options.scaleFactor ?? 1e-6;
    this.minBodyPixels = options.minBodyPixels ?? 4;
    this.cacheWorker = options.cacheWorker;
    this.deviceBudget = resolveDeviceBudget(options.deviceBudget);
    this.globeTextureLimiter = new LoadLimiter(this.deviceBudget.maxConcurrentGlobeTextureLoads);
    const antialias = (options.antialias ?? true) && this.deviceBudget.antialias;
    // Reject a bad policy before any GPU resource exists; applied once the renderer does.
    this.solarExposure = resolveSolarExposure(options.solarExposure ?? DEFAULT_SOLAR_EXPOSURE_POLICY);
    this._enhancedStars = options.enhancedStars ?? false;

    // Renderer
    patchLogDepthPrecision();
    patchLogDepthCoverage();
    // The viewer's backdrop or a previous scene may have used this canvas's
    // context. Three creates default 3D textures before resetting unpack state;
    // flags left by a 2D upload make that initialization invalid in WebGL2.
    const context = canvas.getContext('webgl2', { alpha: false, antialias, stencil: true });
    context?.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, 0);
    context?.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    // So may blending, which Three.js takes to be off: in the first frame, overlapping opaque surfaces would add up.
    context?.disable(context.BLEND);
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      context: context ?? undefined,
      antialias,
      stencil: true, // Marks where models and tiles cover annotations; see SceneBuffer.
      logarithmicDepthBuffer: true,
    });
    // Lit passes write light × exposure into one buffer; the response, the sRGB
    // encoding and the dither run once, when the buffer is shown (#212).
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    applySceneExposure(this.renderer, this.solarExposure.multiplier);
    this.sceneBuffer = new SceneBuffer(this.renderer, {
      samples: options.antialias ?? true ? this.deviceBudget.sceneBufferSamples : 0, maxBytes: this.deviceBudget.sceneBufferBytes,
      authoredBytes: this.deviceBudget.sceneBufferAuthoredBytes,
    });
    this.renderer.setPixelRatio(this.budgetedPixelRatio());
    this.renderer.setSize(canvas.clientWidth, canvas.clientHeight);
    // The backing store follows the canvas's device-pixel box (see
    // _syncBackingStore), which only a ResizeObserver reports.
    if (typeof ResizeObserver !== 'undefined') {
      this._devicePixelObserver = new ResizeObserver(([entry]) => {
        const pixels = entry?.devicePixelContentBoxSize?.[0];
        this._devicePixelBox = pixels ? {
          pixels,
          // clientWidth/clientHeight are integer CSS pixels too. Keep the
          // observed content size paired with its device-pixel measurement.
          cssWidth: Math.round(entry.contentRect.width),
          cssHeight: Math.round(entry.contentRect.height),
          dpr: window.devicePixelRatio,
        } : null;
      });
      try {
        this._devicePixelObserver.observe(canvas, { box: 'device-pixel-content-box' });
      } catch {
        // Not supported (Safari): fall back to the rounded CSS size × DPR.
      }
    }
    // Shadow maps for small mesh-on-terrain shadows (helicopter, drones, etc.).
    // Driven by the model-shadow DirectionalLight set up alongside the sun
    // PointLight; planet/moon eclipse shadows go through the analytical
    // EclipseShadow shader, not these.
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // Scene
    this.scene = new THREE.Scene();
    // Very dim ambient — just enough to see body silhouettes on the dark side.
    // In space the unlit hemisphere is essentially black; 0x080808 ≈ 3%.
    this.ambientLight = new THREE.AmbientLight(0x080808);
    this.ambientLight.layers.enableAll();
    this.scene.add(this.ambientLight);

    this._positionGlyphsEnabled = options.positionGlyphs ?? true;
    this.positionGlyphs = new PositionGlyphs(OVERLAY_LAYER);
    this.scene.add(this.positionGlyphs.group);

    // Separate scene for surface tile CRR rendering (`surfaceTiles` overlays).
    // Full ambient light, in every lighting mode: these overlays are mission-site
    // photogrammetry with baked lighting, i.e. `illumination: 'baked'` in the
    // contract of SurfaceIllumination.ts, displayed as-is. This is deliberately
    // NOT the streamed-terrain path: `TerrainManager` tiles live in the main
    // scene and are lit by the Sun light below (#204).
    this.tileScene = new THREE.Scene();
    this.tileScene.add(new THREE.AmbientLight(0xffffff, 1));

    // Marker scene renders last so it's never overdrawn by tileScene/model passes.
    this._markerScene = new THREE.Scene();

    // Camera
    this.camera = new THREE.PerspectiveCamera(
      60, canvas.clientWidth / canvas.clientHeight, 1e-6, 1e12,
    );
    this.camera.position.set(0, 0, 500 * this.scaleFactor);

    // Camera controller
    this.cameraController = new CameraController(this.camera, canvas);

    // Time controller
    this.timeController = new TimeController(universe.time);
    this.timeController.onTimeChange((et) => {
      if (this.instrumentComparison &&
          (this.timeController.playing || et !== this.instrumentComparison.projection.pose.acquisitionEt)) {
        this.endInstrumentImageComparison();
      }
      universe.setTime(et);
    });

    // Label overlay container
    this.labelContainer = document.createElement('div');
    this.labelContainer.style.position = 'absolute';
    this.labelContainer.style.top = '0';
    this.labelContainer.style.left = '0';
    this.labelContainer.style.width = '100%';
    this.labelContainer.style.height = '100%';
    this.labelContainer.style.pointerEvents = 'none';
    this.labelContainer.style.overflow = 'hidden';
    canvas.parentElement?.appendChild(this.labelContainer);
    this._eventCallout = new EventCallout(this.labelContainer);
    this._probe = new PointProbeOverlay(this._markerScene, this.labelContainer);
    this.spatialRelationships = new SpatialRelationshipLayer(
      universe, this.scaleFactor, this.camera, canvas, this.labelContainer,
      () => this.spatialCalloutObstacles(),
      name => this.bodyMeshes.get(name)?.axesLengthKm(),
    );
    this.spatialRelationships.attach(this.spatialScene);
    this.surfaceRasters = new SouthPolarRasterLayer(universe, this.scaleFactor);
    this.observationProjections = new ObservationProjectionLayer(this.scaleFactor, { sameFrame: (a, b) => universe.frames.sameFrame(a, b) });
    this.geographicVectors = new GeographicVectorLayer(universe, this.scaleFactor, (feature) => this.events.emit('geographic:select', feature));
    this.placeNames = new PlaceNames(universe, this.labelContainer);
    this.geographicStatus = document.createElement('div');
    this.geographicStatus.className = 'cl-geographic-status';
    this.geographicStatus.style.cssText = 'position:absolute;width:max-content;max-width:min(330px,calc(100% - 32px));padding:5px 8px;color:#d5e1e8;background:#111b24cc;border-radius:4px;font:11px sans-serif;pointer-events:none;display:none';
    this.labelContainer.appendChild(this.geographicStatus);

    // Forward universe events on the renderer event bus
    for (const event of ['time:change', 'body:added', 'body:removed', 'body:trajectoryChanged', 'body:rotationChanged', 'catalog:loaded'] as const) {
      universe.events.on(event, (data: any) => this.events.emit(event, data));
    }

    // Create renderer context for plugins
    this._ctx = {
      scene: this.scene,
      camera: this.camera,
      webglRenderer: this.renderer,
      canvas,
      universe: this.universe,
      scaleFactor: this.scaleFactor,
      events: this.events,
      state: this.universe.state,
      getBodyMesh: (name: string) => this.bodyMeshes.get(name),
      getTrajectoryLine: (name: string) => this.trajectoryLines.get(name),
      renderFrame: () => this.renderFrame(),
      registerImageryProvider: provider => this.runtimeImagery.register(provider),
      attachToBody: (bodyName: string, object: THREE.Object3D, options?: AttachOptions): AttachedVisual => {
        this.scene.add(object);
        const entry = {
          bodyName,
          object,
          followRotation: options?.followRotation ?? false,
          autoHide: options?.autoHide ?? true,
        };
        this._attachedVisuals.push(entry);
        return {
          object,
          bodyName,
          detach: () => {
            this.scene.remove(object);
            const idx = this._attachedVisuals.indexOf(entry);
            if (idx >= 0) this._attachedVisuals.splice(idx, 1);
          },
        };
      },
    };

    // Listen for trajectory changes to invalidate cached trail samples
    universe.events.on('body:trajectoryChanged', ({ body }) => {
      // Invalidate all trajectory lines for this body (including composite arc lines)
      for (const tl of this.trajectoryLines.values()) {
        if (tl.body === body) tl.invalidate();
      }
    });

    this.offKernelPoolChanged = universe.events.on('kernels:changed', () => {
      this.cacheGeneration++;
      for (const line of this.trajectoryLines.values()) {
        this.trajectoryPlotFrames.get(line)?.refreshAnchor();
        line.invalidateEphemeris();
      }
    });

    // Selective bloom / Sun glare. Constructed before buildScene so emissive
    // bodies can be routed onto BLOOM_LAYER as they're added.
    if (options.bloom?.enabled) {
      this.setBloom({ ...options.bloom, enabled: true });
    }

    // Register custom-geometry visualizers BEFORE buildScene so matching
    // bodies are routed to the visualizer instead of getting a default mesh.
    // `Observations` is a Cosmographia geometry type, so it is built in; a
    // host's own visualizer for it replaces this one.
    this._visualizers.set('Observations', this._observations);
    if (options.visualizers) {
      for (const vis of options.visualizers) {
        this._visualizers.set(vis.geometryType, vis);
      }
    }

    // Build scene from universe
    this.buildScene();

    // Start draining the initial asset set immediately, so `assets:ready` fires
    // (and the summary is available) even for a consumer that never awaits it.
    this.assets.onProgress((p) => this.events.emit('assets:progress', p));
    void this.waitForInitialAssets();

    // Single + double click: pick body and emit corresponding event. Click
    // emits synchronously so selection feels instant; dblclick fires after the
    // native browser dblclick (which always follows one or two `click` events).
    // Consumer selection handlers should be idempotent.
    this._dblClickRaycaster = new THREE.Raycaster();
    canvas.addEventListener('click', this._onClick);
    this._onDblClick = this._onDblClick.bind(this);
    canvas.addEventListener('dblclick', this._onDblClick);

    // Touch: a browser synthesizes a click for a tap, but only when it decides
    // the gesture was a tap — and the camera controls capture the pointer for
    // an orbit, which can swallow it. Detecting the tap ourselves makes
    // selection work the same on glass as under a mouse.
    canvas.addEventListener('pointerdown', this._onTouchPointerDown);
    canvas.addEventListener('pointerup', this._onTouchPointerUp);
    canvas.addEventListener('pointercancel', this._onTouchPointerCancel);
    canvas.addEventListener('lostpointercapture', this._onPickLostCapture);
    canvas.addEventListener('pointerdown', this._onPickPointerDown, true);
    canvas.addEventListener('wheel', this._onSceneWheel, { passive: true, capture: true });
    window.addEventListener('pointerup', this._onPickPointerUp, true);
    window.addEventListener('pointercancel', this._onPickPointerUp, true);

    // Hover highlight: emphasize the hovered body's trajectory line + label.
    canvas.addEventListener('pointermove', this._onPointerMove);
    canvas.addEventListener('pointerleave', this._onPointerLeave);
  }

  /**
   * Resolve once every asset the initial `buildScene()` started has loaded or
   * failed — model meshes, globe base/normal/displacement/bump maps, level-0
   * tiled base maps, ring textures, `.cmod` material textures, and the
   * worker-built trajectory caches whose trails stay hidden until they land.
   *
   * This is the signal to gate an initial-load UI on: the scene graph is ready
   * the moment the constructor returns, but the bodies in it are placeholder
   * spheres and untextured globes, and its spacecraft have no trails, until this
   * settles. Assets that stream later (terrain tiles, bodies added after the
   * initial catalog) are deliberately not part of it — they are expected to
   * arrive with the scene already on screen.
   *
   * Never rejects, and never stays pending: failures are counted in the summary,
   * and a load that neither resolves nor rejects is abandoned at
   * `initialAssetTimeoutMs`. Memoized — every caller gets the same summary.
   */
  waitForInitialAssets(): Promise<InitialAssetsSummary> {
    this._initialAssets ??= this.assets
      .settle({ timeoutMs: this.options.initialAssetTimeoutMs ?? DEFAULT_INITIAL_ASSET_TIMEOUT_MS })
      .then((summary) => {
        this._initialAssetsSummary = summary;
        this.events.emit('assets:ready', summary);
        return summary;
      });
    return this._initialAssets;
  }

  /** Summary of the initial asset set, or null while it is still loading. */
  get initialAssetsSummary(): InitialAssetsSummary | null {
    return this._initialAssetsSummary;
  }

  /**
   * Install a plugin for this scene. If its setup throws, it is removed and
   * disposed (so whatever it added before failing is released) and the error
   * is rethrown; the renderer is left as it was.
   */
  use(plugin: RendererPlugin): void {
    this.plugins.push(plugin);
    try {
      this.universe.use(plugin);
      plugin.onSceneSetup?.(this._ctx);
    } catch (error) {
      this.plugins.splice(this.plugins.indexOf(plugin), 1);
      this.universe.unuse(plugin);
      try { plugin.dispose?.(); } catch (disposeError) {
        console.warn(`[Cosmolabe] plugin ${plugin.name} failed to dispose after a failed setup:`, disposeError);
      }
      throw error;
    }
  }

  /** Get all registered plugins (read-only). */
  getPlugins(): readonly RendererPlugin[] {
    return this.plugins;
  }

  /** Get the renderer context (for plugin UI slot execution). */
  getContext(): RendererContext {
    return this._ctx;
  }

  private _archiveFootprintPreview: THREE.Object3D | null = null;

  /** Transient archive outline. It has no timeline record or selection identity. */
  setArchiveFootprintPreview(observation: Observation | null): void {
    const name = '__archive-footprint-preview';
    if (this._archiveFootprintPreview) {
      this._observations.clearPins(name);
      this._observations.dispose(this._archiveFootprintPreview);
      this._archiveFootprintPreview.removeFromParent();
      this._archiveFootprintPreview = null;
    }
    if (observation?.coverage.kind !== 'footprint') return;
    const visual = this._observations.createVisualForObservation(observation, this._ctx, name);
    this._observations.setPinned(name, 0, true);
    this._archiveFootprintPreview = visual;
    this.scene.add(visual);
  }

  /** Replace one runtime source atomically. An enrichment can retain its record name and display state. */
  replaceObservationSource(source: string, observations: readonly Observation[],
    imageLoaders?: ReadonlyMap<string, ReadonlyMap<string, ProjectionImageSource>>,
    retainName?: string): readonly string[] {
    if (!source.trim()) throw new Error('An observation source identifier is required');
    const previous = this._observationSources.get(source) ?? [];
    if (retainName !== undefined) {
      const existing = this.getObservation(retainName);
      const next = observations[0];
      if (previous.length !== 1 || previous[0] !== retainName || observations.length !== 1 || !existing || !next ||
          existing.target !== next.target || existing.groups.length !== next.groups.length ||
          existing.groups.some((group, i) => {
            const update = next.groups[i];
            return group.recordId !== update?.recordId || (group.image !== undefined &&
              (group.exposureEt !== update?.exposureEt || JSON.stringify(group.image) !== JSON.stringify(update?.image)));
          })) {
        throw new Error('An observation upgrade must keep its target, exposure identities and registered images');
      }
    }
    const retainedOwner = retainName === undefined ? undefined : this._observationOwners.get(retainName);
    const prepared = new Map<string, THREE.Object3D>();
    const revision = this.observationSourceRevision + 1;
    try {
      for (const observation of observations) {
        const name = retainName ?? `observation:${JSON.stringify([source, observation.name, revision])}`;
        if (!observation.name.trim() || prepared.has(name) || this.universe.getBody(name)) {
          throw new Error(`Invalid or duplicate observation name: ${observation.name}`);
        }
        if (!this.universe.getBody(observation.target)) throw new Error(`Target ${observation.target} is outside the scene`);
        if (!observation.groups.length || observation.groups.some(group =>
          !Number.isFinite(group.startEt) || !Number.isFinite(group.endEt) || group.endEt < group.startEt ||
          !Number.isFinite(group.obsRate) || group.obsRate < 0 ||
          (group.exposureEt !== undefined && (!Number.isFinite(group.exposureEt) || group.exposureEt < group.startEt || group.exposureEt > group.endEt)))) {
          throw new Error(`Invalid observation interval: ${observation.name}`);
        }
        const recordIds = observation.groups.flatMap(group => group.recordId == null ? [] : [group.recordId]);
        if (new Set(recordIds).size !== recordIds.length) throw new Error(`Duplicate record ID: ${observation.name}`);
        const record = { ...structuredClone(observation), name };
        prepared.set(name, this._observations.createVisualForObservation(record, this._ctx, name));
      }
    } catch (error) {
      for (const visual of prepared.values()) this._observations.dispose(visual);
      throw error;
    }
    this.observationSourceRevision = revision;
    const removed = retainName ? [] : previous;
    const removedNames = new Set(removed);
    for (const status of this.observationProjections.statuses()) {
      const owner = this.observationProjections.residency.get(status.id)?.projection.observation;
      if (owner && removedNames.has(owner)) this.observationProjections.remove(status.id);
    }
    for (const name of previous) {
      const visual = this._standaloneObservations.get(name)!;
      if (name !== retainName) {
        this._observations.clearPins(name);
        this._observationImageLoaders.delete(name);
      }
      this._observations.dispose(visual);
      visual.removeFromParent();
      this._standaloneObservations.delete(name);
      this._observationOwners.delete(name);
    }
    for (const [name, visual] of prepared) {
      this._standaloneObservations.set(name, visual);
      this.scene.add(visual);
    }
    const names = [...prepared.keys()];
    observations.forEach((observation, i) => {
      this._observationOwners.set(names[i]!, retainedOwner ?? { source, label: observation.name });
      const loaders = imageLoaders?.get(observation.name);
      if (loaders) this._observationImageLoaders.set(names[i]!, new Map(loaders));
    });
    if (names.length) this._observationSources.set(source, names);
    else this._observationSources.delete(source);
    if (removed.length || names.length) this.events.emit('observations:changed', { removed, updated: retainName ? [retainName] : [] });
    return names;
  }

  runtimeObservationSource(name: string): string | null {
    return this._observationOwners.get(name)?.source ?? null;
  }

  runtimeObservationLabel(name: string): string | null {
    return this._observationOwners.get(name)?.label ?? null;
  }

  getObservationIntervals(startEt: number, endEt: number, represented: ReadonlySet<string>): import('./plugins/PluginUI.js').TimeInterval[] {
    const intervals: import('./plugins/PluginUI.js').TimeInterval[] = [];
    for (const [name, visual] of this._customVisuals) {
      if (!represented.has(name)) intervals.push(...this._observations.intervals(visual, startEt, endEt));
    }
    for (const visual of this._standaloneObservations.values()) intervals.push(...this._observations.intervals(visual, startEt, endEt));
    return intervals;
  }

  get hasObservations(): boolean {
    return this._standaloneObservations.size > 0 ||
      [...this._customVisuals.values()].some(visual => this._observations.describe(visual) !== null);
  }

  /** The observation (#28) record an `Observations` item or a sensor's active windows draw. */
  getObservation(name: string): Observation | null {
    const visual = this._customVisuals.get(name) ?? this._standaloneObservations.get(name);
    return visual ? this._observations.observation(visual) : null;
  }

  /**
   * Project one exposure of an observation record (#28) at its acquisition-time pose (#150).
   * Identity, target, shutter epoch and default display window come from the record; the image,
   * calibrated camera and acquisition geometry come from the exposure's declared `image` product
   * unless the request supplies them. The geometry is one of SPICE (observer + instrument frame),
   * MissionState (observer entity + camera mounting) or an explicit resolved pose — no kernels or
   * synthetic spacecraft are needed for the latter two. Throws when the geometry cannot be resolved.
   */
  projectObservationImage(request: ObservationImageProjectionRequest): ObservationProjectionStatus {
    const observation = this.getObservation(request.observation);
    if (!observation) throw new Error(`No observation "${request.observation}" in the scene`);
    const group = observationExposure(observation, request.recordId);
    const declared = group.image;
    const image: ProjectionImageSource | undefined = request.image
      ?? this._observationImageLoaders.get(observation.name)?.get(request.recordId)
      ?? (declared ? { kind: 'url', url: this.resolveObservationImageUrl(declared.url) } : undefined);
    if (!image) throw new Error(`Exposure ${request.recordId} of "${observation.name}" declares no image product; supply its image`);
    const projection = this.resolveImageProjection(observation, request);
    return this.observationProjections.replace({
      projection, image, visible: request.visible, opacity: request.opacity, pinned: request.pinned,
      display: request.display === null ? undefined : request.display ?? observationRecordWindow(observation, request.recordId),
    });
  }

  private resolveImageProjection(observation: Observation, request: Pick<ObservationImageProjectionRequest,
    'recordId' | 'camera' | 'acquisition' | 'productId' | 'provenance'>): ImageProjection {
    const frame = this.bodyMeshes.get(observation.target)?.bodyFixedFrame ?? this.universe.frames.bodyFixedFrameFor(observation.target);
    if (!frame) throw new Error(`No body-fixed frame for ${observation.target}`);
    const { recordId, camera, acquisition, productId, provenance } = request;
    return resolveObservationImageProjection({
      observation, frame, recordId, camera, acquisition, productId, provenance,
    }, { spice: this.universe.spiceInstance, universe: this.universe });
  }

  /** Open the simulated feed in the archived detector frame at the shutter epoch. */
  setInstrumentImageComparison(observationName: string, recordId: string): boolean {
    const observation = this.getObservation(observationName);
    if (!observation?.sensor || !this.sensorFrustums.has(observation.sensor)) return false;
    const group = observationExposure(observation, recordId);
    if (!group.image || group.exposureEt === undefined || (group.image.provenance ?? 'observed') !== 'observed') return false;
    const projection = this.resolveImageProjection(observation, { recordId });
    const et = projection.pose.acquisitionEt;
    if (et < this.timeController.minEt || et > this.timeController.maxEt) return false;
    this.timeController.pause();
    this.timeController.setTime(et);
    this.instrumentComparison = { sensor: observation.sensor, projection };
    this.setInstrumentView(observation.sensor);
    return true;
  }

  endInstrumentImageComparison(): void {
    const comparison = this.instrumentComparison;
    if (!comparison) return;
    this.instrumentComparison = null;
    this.instrumentObservedEt = null;
    if (this.instrumentView?.sensorName === comparison.sensor) this.activateInstrument(comparison.sensor);
  }

  /**
   * Draw the instrument view from a detector camera frozen at one epoch, with
   * no scene sensor or archived photo (`scripts/capture.mjs`), or null to stop.
   * The clock is paused at the epoch, and the main camera is held at the same
   * pose, because streamed terrain detail follows it. The view is drawn only
   * at that epoch: moved elsewhere, it reports itself unavailable.
   */
  setFrozenInstrumentCamera(frozen: FrozenInstrumentCamera | null): void {
    this.setInstrumentView(null);
    if (!frozen) return;
    if (!this.bodyMeshes.has(frozen.target)) throw new Error(`No rendered body ${frozen.target}`);
    this.timeController.pause();
    this.timeController.setTime(frozen.et);
    this.frozenCamera = { ...structuredClone(frozen), restore: new THREE.PerspectiveCamera().copy(this.camera, false) };
    this.ensureInstrumentView().setAcquisitionCamera(frozen.camera);
  }

  /** Every exposure in the scene whose record declares an image product, and its projection id. */
  listObservationImages(): { observation: string; recordId: string; target: string; productId: string | null;
    provenance: 'observed' | 'planned' | 'simulated' | null; acquisition: 'spice' | 'mission-state' | 'explicit'; exposureEt: number; projectionId: string }[] {
    const out: ReturnType<UniverseRenderer['listObservationImages']> = [];
    for (const name of new Set([...this._customVisuals.keys(), ...this._standaloneObservations.keys()])) {
      const observation = this.getObservation(name);
      if (!observation) continue;
      for (const g of observation.groups) {
        if (!g.image || !g.recordId) continue;
        out.push({
          observation: observation.name, recordId: g.recordId, target: observation.target, productId: g.image.productId ?? null,
          provenance: g.image.provenance ?? (g.exposureEt !== undefined ? 'observed' as const : null),
          acquisition: g.image.acquisition.source, exposureEt: observationShutterEt(g), projectionId: observationProjectionId(observation.name, g.recordId),
        });
      }
    }
    return out;
  }

  private resolveObservationImageUrl(url: string): string {
    return this.options.textureResolver?.(url) ?? this.options.modelResolver?.(url) ?? url;
  }

  describeObservation(name: string): ObservationSelection | null {
    const visual = this._customVisuals.get(name) ?? this._standaloneObservations.get(name);
    return visual ? this._observations.describe(visual) : null;
  }

  /** The built-in observation footprint renderer — for focusing the selected
   *  observation or showing them all (`setFocus`, `setShowAll`). */
  getObservationsVisualizer(): ObservationsVisualizer {
    return this._observations;
  }

  /** Register a custom geometry type visualizer. */
  useVisualizer(vis: BodyVisualizer): void {
    this._visualizers.set(vis.geometryType, vis);
  }

  private _instantFades = false;
  /**
   * For still pictures: labels, place names, position dots and their occlusion
   * take the state the view alone decides, at once, instead of easing into it.
   */
  setInstantFades(on: boolean): void {
    this._instantFades = this.entityOcclusion.instantFades = this.positionGlyphs.instantFades = this.placeNames.instantFades = on;
    if (this.labelManager) this.labelManager.instantFades = on;
  }

  /** Start the render loop, and the clock with it unless `play` is false. */
  start({ play = true }: { play?: boolean } = {}): void {
    if (this.animFrameId) return;
    if (play) this.timeController.play();
    this.renderLoop();
  }

  /** Stop the render loop */
  stop(): void {
    this.timeController.pause();
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = 0;
    }
  }

  /**
   * Compute a body's absolute position in km by walking up the parent chain.
   * Delegates to Universe.absolutePositionOf().
   */
  absolutePositionOf = (bodyName: string, et: number): [number, number, number] => {
    return this.universe.absolutePositionOf(bodyName, et, 'display');
  };

  /** Replace the persistent, semantic measurements and direction indicators. */
  setSpatialRelationships(relationships: readonly SpatialRelationship[]): void {
    this.spatialRelationships.setRelationships(relationships);
    const selected = relationships.some(item => item.selected && item.visible !== false);
    for (const line of this.trajectoryLines.values()) line.setMeasurementContext(selected);
  }

  setSpatialPickPreview(endpoint: SpatialEndpoint | null): void { this.spatialRelationships.setPickPreview(endpoint); }
  /** Reuse the surface cursor without changing the independently pinned probe point. */
  setSpatialSurfacePreview(point: SurfacePoint | null): void {
    this._probe.setHover(point);
    this.renderer.domElement.style.cursor = point ? 'none' : 'crosshair';
  }
  clearSpatialPickPreview(): void {
    this.setObservationHover(null);
    this.spatialRelationships.setPickPreview(null); this.setHoveredBody(null);
    this._probe.setHover(null);
    this._probeHoverDirty = true;
    this.renderer.domElement.style.cursor = '';
  }
  setSpatialDraftEndpoints(endpoints: readonly SpatialEndpoint[]): void { this.spatialRelationships.setDraftEndpoints(endpoints); }

  private pointerTool: { pick(x: number, y: number): void; preview(x: number, y: number): void } | null = null;

  /** A temporary surface tool owns mouse/touch clicks and hover independently of measurements. */
  setSurfacePointerTool(tool: { pick(x: number, y: number): void; preview(x: number, y: number): void } | null): void {
    this.clearSpatialPickPreview();
    this.pointerTool = tool;
    this._probeHoverDirty = true;
    this.renderer.domElement.style.cursor = tool ? 'crosshair' : '';
  }

  /** Host callbacks keep drafts and selection in one place, across mouse, touch and cards. */
  setSpatialInteraction(interaction: SpatialInteraction): void {
    this.spatialInteraction = interaction;
    this.spatialRelationships.setInteraction(interaction);
  }

  /**
   * Bring one body's scene position and orientation up to date for the current
   * clock and origin, ahead of the next frame, and say whether that worked.
   *
   * Both are otherwise only updated by `renderFrame`, so between frames they
   * describe the frame already drawn. That is stale right after the clock
   * seeks, or after `trackBody` moves the origin (which already puts the camera
   * and orbit target in the new origin's coordinates). A caller converting
   * into a body's own axes in that window — a script that sets the time,
   * tracks a body and places the camera in one go, as a `snapshot()` replay
   * does — needs the body where the next frame will put it.
   *
   * This is the same computation the next `renderFrame` makes, so it changes
   * nothing a frame would not. Returns false when the body or the origin has no
   * coverage at this time, leaving the body as last drawn.
   */
  refreshBodyPose(name: string): boolean {
    const bm = this.bodyMeshes.get(name);
    if (!bm) return false;
    const et = this.timeController.et;
    const originName = this.cameraController.originBody?.body.name;
    const origin = originName ? this.absolutePositionOf(originName, et) : [0, 0, 0];
    const abs = this.absolutePositionOf(name, et);
    if (isNaN(abs[0]) || isNaN(origin[0])) return false;
    bm.updatePosition([abs[0] - origin[0], abs[1] - origin[1], abs[2] - origin[2]], et, this.scaleFactor);
    return true;
  }


  /** Whether the main view's streaming counters describe its current camera, epoch and source configuration. */
  surfaceViewIsCurrent(body: string): boolean {
    return this.bodyMeshes.get(body)?.surfaceViewIsCurrent(this.camera, this.renderer, this.timeController.et) ?? false;
  }

  /** Render a single frame at current time */
  private bodyPoseEpoch: number | null = null;
  private bodyPoseOrigin: string | null = null;
  /** Epoch/origin of the rendered body placements, separate from the live clock. */
  getBodyPoseContext() { return { et: this.bodyPoseEpoch, origin: this.bodyPoseOrigin }; }

  renderFrame(): void {
    try {
      this.drawFrame();
      // The first photograph, drape or ring needs a target this buffer had no room for beside it: draw
      // the frame again in one that has. At most once; a frame that is left short is replaced by the next.
      if (this.sceneBuffer.outgrown) {
        this.annotationPass.end();
        if (this._mainViewUnseen || this.frozenCamera) this.renderer.setScissorTest(false);
        this.drawFrame();
      }
      if (this.sceneBuffer.endFrame()) this.sceneBufferPixels = Infinity;
    } finally {
      this.annotationPass.end();
      if (this._mainViewUnseen || this.frozenCamera) this.renderer.setScissorTest(false);
    }
  }

  private drawFrame(): void {
    this._syncBackingStore();
    // Passes would draw raw light to the canvas. The picture stays out until a buffer fits again.
    if (!this.sceneBuffer.ready) return;
    const et = this.timeController.et;
    const canvasHeight = this.renderer.domElement.clientHeight;
    const halfFovTan = Math.tan((this.camera.fov * Math.PI / 180) / 2);

    // Apply deferred origin switch from fly-to completion BEFORE computing
    // body positions, so camera and body coordinates use the same origin.
    this.cameraController.applyPendingOriginSwitch();

    // Origin body: its absolute position becomes scene origin (0,0,0).
    // This keeps the camera near the origin, avoiding Float32 precision loss in the GPU.
    // Uses originBody (persists after un-tracking) rather than trackedBody to prevent
    // the scene from jumping when the user pans or translates away from a tracked body.
    //
    // If the origin body has no coverage at this time (e.g. SPK gap), use the last
    // valid origin position. This keeps the camera stable — no jump — and lets other
    // bodies (moons, planets) continue rendering. The origin body simply disappears
    // during the gap and reappears when coverage resumes.
    const originBodyName = this.cameraController.originBody?.body.name;
    let originAbsPos: [number, number, number] = originBodyName
      ? this.absolutePositionOf(originBodyName, et)
      : [0, 0, 0];
    if (isNaN(originAbsPos[0])) {
      // Reuse last valid origin position — avoids camera jump on coverage gaps
      originAbsPos = this._lastOriginAbsPos;
      if (!this._coverageWarned) {
        console.warn(`[Cosmolabe] No coverage for ${originBodyName} at ET=${et.toFixed(0)} — holding last origin position`);
        this._coverageWarned = true;
      }
    } else {
      this._lastOriginAbsPos = originAbsPos;
      this._coverageWarned = false;
    }

    // Update body positions relative to origin body
    for (const bm of this.bodyMeshes.values()) {
      // A body outside its existence window, or with no position to draw at
      // (an ephemeris gap, a lander before its SPK starts), is hidden rather
      // than left frozen where it was last seen.
      const present = this.universe.isPresentAt(bm.body.name, et);
      const absPos = present ? this.absolutePositionOf(bm.body.name, et) : _NAN3;
      bm.present = present && !isNaN(absPos[0]);
      if (!bm.present) continue;
      const relPos: [number, number, number] = [
        absPos[0] - originAbsPos[0],
        absPos[1] - originAbsPos[1],
        absPos[2] - originAbsPos[2],
      ];
      bm.updatePosition(relPos, et, this.scaleFactor);

      // Cosmographia-style visibility: real scale always, fade/hide when too small.
      // Show placeholder marker when model is below threshold, show model when large enough.
      const dist = bm.position.distanceTo(this.camera.position);
      const realSceneRadius = bm.displayRadius * this.scaleFactor;
      const screenPixels = dist > 0 ? (realSceneRadius / dist) * canvasHeight / (2 * halfFovTan) : 1000;

      bm.scale.setScalar(1); // Always real scale

      // The unlit position glyph replaces the legacy lit minimum-size
      // placeholder (and the sphere standing in while a model fades in) for
      // eligible, still-unresolved artificial bodies. Disabled glyphs or ineligible bodies
      // keep exactly the old behaviour.
      // Natural bodies are never replaced: they keep their real-scale rendering (and,
      // at the library default, the legacy minimum-size sphere) with no point marker.
      const glyphActive = glyphReplacesPlaceholder(
        this._positionGlyphsEnabled, wantsPointMarker(bm, this._customVisuals.has(bm.body.name)), screenPixels);

      if (bm.body.attached) {
        // Components use their parent model’s resolution, without a placeholder.
        bm.mesh.visible = false;
        bm.setModelVisible(bm.attitudeAvailable);
      } else if (bm.isPoint) {
        // Nothing physical to draw at any distance; the glyph is the whole representation.
        bm.mesh.visible = false;
      } else if (needsAttitudeGlyph(bm)) {
        // Position known, attitude not: the marker, never a model at a held attitude.
        bm.setModelVisible(false);
        bm.mesh.visible = false;
        this._placeholderHiddenByGlyph.add(bm.body.name);
      } else if (bm.hasModel && !bm.attitudeAvailable) {
        bm.setModelVisible(false);
        bm.mesh.visible = !glyphActive;
      } else if (bm.hasModel) {
        this._placeholderHiddenByGlyph.delete(bm.body.name);
        // Surface-locked bodies (rovers, landers): always show the model at full
        // opacity. They're tiny at planetary scale but there's no reason to hide
        // real geometry behind a placeholder dot — the model renders as a speck
        // until you're close enough to resolve it, same as in reality.
        const opacity = modelOpacityAt(bm, screenPixels);
        if (opacity !== null) {
          bm.setModelVisible(true);
          bm.mesh.visible = false;
          bm.setModelOpacity(opacity);
        } else if (this.minBodyPixels > 0) {
          // Too small for model: show placeholder as a dot (respects minBodyPixels)
          bm.setModelVisible(false);
          bm.mesh.visible = !glyphActive;
        } else {
          // No minBodyPixels: hide everything when too small
          bm.setModelVisible(false);
          bm.mesh.visible = false;
        }
      } else if (glyphActive && screenPixels < this.minBodyPixels) {
        // No model: the clamped minimum-size sphere would draw an inflated lit
        // body at this position. The glyph marks it instead.
        if (bm.mesh.visible) { bm.mesh.visible = false; this._placeholderHiddenByGlyph.add(bm.body.name); }
      } else if (this._placeholderHiddenByGlyph.delete(bm.body.name)) {
        bm.mesh.visible = true;
      }

      // Placeholder sphere: an artificial placeholder is clamped to minBodyPixels so
      // it's always a visible dot. Natural bodies always render at their real
      // projected size, whatever the setting (see placeholderMeshScale).
      // applyMeshScale(factor) sets rendered radius = displayRadius * factor, so the
      // clamp factor is minSceneRadius / displayRadius (not / realSceneRadius).
      if (bm.mesh.visible) {
        bm.applyMeshScale(placeholderMeshScale({
          natural: isNaturalBody(bm), sun: !!bm.sunVisual, minBodyPixels: this.minBodyPixels,
          screenPixels, dist, halfFovTan, canvasHeight, displayRadius: bm.displayRadius, scaleFactor: this.scaleFactor,
        }));
      }
    }

    this.showAttachedModels();

    this._occultationGeometry?.update(et);

    // Clamp surface-locked bodies (rovers, landers) to the parent's terrain surface.
    // The body's SPICE trajectory gives the surface position, but ellipsoid-vs-sphere
    // and terrain LOD mismatches can make it float or clip. This adjusts the radial
    // distance to match the rendered terrain.
    this.clampSurfaceLockedBodies();
    this.bodyPoseEpoch = et;
    this.bodyPoseOrigin = originBodyName ?? null;

    // Now that body positions are fresh under the new origin, re-derive any
    // stateful camera mode (Surface Explorer) from the current camera position.
    // Pairs with applyPendingOriginSwitch above; if we synced there, body
    // positions were still stale and the mode would compute wrong lat/lon.
    this.cameraController.syncPendingModeFromCamera();

    // Update ring positions (follow parent body position and rotation)
    for (const [, { ring, parentName }] of this.ringMeshes) {
      const parentBm = this.bodyMeshes.get(parentName);
      if (parentBm) {
        ring.position.copy(parentBm.position);
        // Ring rotation = parent body's SPICE rotation (the ring mesh is in the
        // XZ plane; the Globe pre-rotation in meshRotationQ maps it to the
        // body-fixed equatorial plane)
        ring.quaternion.copy(parentBm.mesh.quaternion);
        ring.applyScale(this.scaleFactor);
        // Push ring frame to the parent body so its fragment shader can
        // project ring opacity onto the body as a shadow stripe.
        _tmpRingNormal.set(0, 1, 0).applyQuaternion(parentBm.mesh.quaternion);
        parentBm.setRingShadowFrame(parentBm.position, _tmpRingNormal);
      }
    }

    // Update trajectory lines.
    // Vertices are offset in Float64 (km) so they're near origin in scene space,
    // eliminating Float32 precision jitter on the GPU.
    for (const tl of this.trajectoryLines.values()) {
      try {
      const arcCenter = (tl as any)._arcCenterName as string | undefined;
      const parentName = tl.body.parentName;
      const centerName = arcCenter ?? parentName;

      const plotFrame = this.trajectoryPlotFrames.get(tl);
      if (plotFrame) {
        tl.update(et, this.scaleFactor, undefined, this.camera);
        if (!tl.visible) continue;
        const center = centerName ? this.absolutePositionOf(centerName, et) : [0, 0, 0];
        if (!center.every(Number.isFinite)) { tl.visible = false; continue; }
        plotFrame.place(tl, [center[0] - originAbsPos[0], center[1] - originAbsPos[1], center[2] - originAbsPos[2]], this.scaleFactor, et);
        continue;
      }

      // Object3D at origin — all offset is baked into vertices via vertexOffset
      tl.position.set(0, 0, 0);

      if (centerName) {
        // vertexOffset = (centerAbs - originAbs) in km, so vertices become origin-relative
        const centerAbsNow = this.absolutePositionOf(centerName, et);
        // Skip if center position is NaN (SPICE kernel out of coverage)
        if (isNaN(centerAbsNow[0])) { tl.visible = false; continue; }
        const vertOff: [number, number, number] = [
          centerAbsNow[0] - originAbsPos[0],
          centerAbsNow[1] - originAbsPos[1],
          centerAbsNow[2] - originAbsPos[2],
        ];

        if (!arcCenter && parentName) {
          // Per-frame trail sampler. `stateAt(t).position` is the body's
          // offset from its parent in the body's own frame
          // (e.g. EME2000 for Saturn moons declaring
          // `trajectoryFrame: "J2000"`). The trail's `vertOff` is the
          // parent's position in cosmolabe's world frame (EclipticJ2000),
          // so the per-sample offset must be rotated into that same world
          // frame before the two are summed at the vertex. Align straight
          // to the world frame — NOT merely to the direct parent's frame —
          // because `absolutePositionOf` (which drives the body marker)
          // applies every frame change up the whole parent chain to the
          // body's offset, including ones ABOVE the direct parent (e.g.
          // Europa Clipper's J2000 offset gets rotated by the Jupiter→Sun
          // obliquity even though Clipper and Jupiter share J2000). Aligning
          // child→world here keeps cached/live trails in lockstep with the
          // marker; aligning child→parent left the body drawn ~23.4° off
          // its trail whenever the obliquity entered higher in the chain.
          //
          // `relativePositionInWorld` is the per-leg step of
          // `absolutePositionOf` without the sum: the body's offset rotated
          // from its own frame into the world frame through the frame
          // registry. For body-fixed children (MoonFall hoppers, Ingenuity,
          // ground stations) that includes lifting the offset out of the
          // parent's rotating frame, so the trail turns with the parent
          // exactly as the marker does. Event annotations sample through the
          // same `trajectoryLineResolver`, so they cannot drift off the trail.
          const relativeResolver = trajectoryLineResolver(this.universe, tl);
          tl.update(et, this.scaleFactor, relativeResolver, this.camera, undefined, vertOff);
        } else {
          tl.update(et, this.scaleFactor, undefined, this.camera, undefined, vertOff);
        }
      } else {
        // Absolute positions — offset by origin
        const vertOff: [number, number, number] = [
          -originAbsPos[0],
          -originAbsPos[1],
          -originAbsPos[2],
        ];
        tl.update(et, this.scaleFactor, this.absolutePositionOf, this.camera, undefined, vertOff);
      }
      } catch (err) {
        tl.visible = false; // Missing transforms must not leave a previously oriented surface trail visible.
        console.error(`[Cosmolabe] Trail update error for ${tl.body.name}:`, err);
      }
    }

    this.syncInstrumentMode();

    // Update sensor frustums (origin-relative, same as body meshes)
    const originRelResolver = (name: string, t: number): [number, number, number] => {
      const abs = this.absolutePositionOf(name, t);
      return [abs[0] - originAbsPos[0], abs[1] - originAbsPos[1], abs[2] - originAbsPos[2]];
    };
    const spiceInst = this.universe.spiceInstance;
    // Clip only sensors that are drawn; resolve body surfaces once per frame.
    const clipping = this._sensorClippingEnabled ? this._sensorClipping : null;
    let clippingReady = false;
    const tracked = this.cameraController.trackedBody?.body.name;
    for (const sf of this.sensorFrustums.values()) {
      // A sensor is drawn only while its own body is: an instrument does not
      // outlive its spacecraft (Universe.isPresentAt follows the parent chain).
      const sensorBody = this.bodyMeshes.get(sf.body.name);
      // Nor is a sensor drawn while its spacecraft's supplied attitude is missing.
      const instrument = catalogObjectRole(sf.body) === 'instrument';
      const carrierName = instrument ? sf.body.parentName : undefined;
      const carrier = carrierName ? this.bodyMeshes.get(carrierName) : undefined;
      sf.present = (sensorBody?.present ?? true) && sensorBody?.attitudeAvailable !== false && carrier?.attitudeAvailable !== false;
      const active = this._sensorAcquisitions?.get(sf.body.name)?.some(interval =>
        interval.observation?.exposure?.shutterEnabled !== false && interval.startEt <= et && et <= interval.endEt);
      const override = this._sensorOverrides?.get(sf.body.name);
      const relevant = active || this.activeInstrumentView === sf.body.name || tracked === sf.body.name ||
        (!!carrierName && tracked === carrierName && !this._sensorAcquisitions?.has(sf.body.name));
      sf.userVisible = this._sensorFrustumMode !== 'off' && override !== 'hide' &&
        carrier?.userVisible !== false && (instrument || sensorBody?.userVisible !== false) && (override === 'show' || this._sensorFrustumMode === 'all' || !!relevant);
      sf.labelSprite.visible = this._sensorLabelsVisible;
      if (!sf.present || !sf.userVisible) continue;
      const targetBody = sf.targetName ? this.universe.getBody(sf.targetName) : undefined;
      const pointing = sensorPointing(this.universe, sf, et, spiceInst);
      sf.pointingUnavailable = pointing.unavailable ?? null;
      // A sensor that cannot be truthfully pointed is not drawn pointing somewhere.
      if (pointing.unavailable) { sf.present = false; continue; }
      const spiceRot = pointing.rotation;
      let clip: SensorFovClipper | undefined;
      if (clipping && sf.visible) {
        if (!clippingReady) {
          clipping.begin(et, originAbsPos, this.bodyMeshes.values(), this.absolutePositionOf);
          clippingReady = true;
        }
        clip = clipping.clipperFor(sf.body.name, pointing.from);
      }
      const at = originRelResolver(sf.body.name, et), eye = this.camera.position;
      const cameraKm = Math.hypot(at[0] - eye.x / this.scaleFactor, at[1] - eye.y / this.scaleFactor, at[2] - eye.z / this.scaleFactor);
      sf.update(et, this.scaleFactor, targetBody, originRelResolver, spiceRot, clip, cameraKm);
    }

    if (!clippingReady && this.instrumentView?.active) {
      this._sensorClipping.begin(et, originAbsPos, this.bodyMeshes.values(), this.absolutePositionOf);
    }

    this.updateTrajectoryOverviews(et, originAbsPos);

    // Event annotations use the owning TrajectoryLine's exact resolver and
    // current center offset. This is essential for parent-relative and
    // composite trajectories: a Jupiter-centered Clipper path must not be
    // reconstructed as a heliocentric absolute position.
    for (const { markers, line } of this.eventMarkerGroups.values()) {
      const arcCenter = (line as any)._arcCenterName as string | undefined;
      const parentName = line.body.parentName;
      const centerName = arcCenter ?? parentName;
      const center = centerName ? this.absolutePositionOf(centerName, et) : null;
      if (!line.visible || (center && !center.every(Number.isFinite))) {
        markers.visible = false;
        markers.update(this.scaleFactor, [0, 0, 0], () => [NaN, NaN, NaN], null);
        continue;
      }
      markers.visible = this.bodyMeshes.get(markers.body.name)?.visible ?? true;
      const framedPlot = this.trajectoryPlotFrames.has(line);
      const vertexOffset: [number, number, number] = framedPlot ? [0, 0, 0] : centerName
        ? [
            center![0] - originAbsPos[0],
            center![1] - originAbsPos[1],
            center![2] - originAbsPos[2],
          ]
        : [-originAbsPos[0], -originAbsPos[1], -originAbsPos[2]];
      const fallbackResolver = trajectoryLineResolver(this.universe, line);
      markers.update(
        this.scaleFactor,
        vertexOffset,
        (name, t) => line.positionAt(t, fallbackResolver),
        // Ordinary results retain trail visibility. Only the active event
        // may use the future path revealed for its context.
        line.visibleTimeRange(et),
        (t) => line.trailAlphaAt(t, et),
        this.camera,
        this.renderer.getPixelRatio(),
        { width: this.renderer.domElement.clientWidth, height: this.renderer.domElement.clientHeight },
        { range: line.drawnTimeRange(et), alphaAt: (t) => line.pathAlphaAt(t, et) },
      );
    }
    // Update sun light position + shadow camera frustum. The light shines from
    // the sun toward the (first) body flagged with castShadow; the shadow
    // camera is a tight ortho frustum around that body so the helicopter /
    // drone casts a real silhouette on the parent body's terrain.
    if (this.sunLight) {
      const sun = this.bodyMeshes.get('Sun');
      if (sun) this.updateSunLightAndShadow(sun);
    }

    this.updateShadowOccluders();
    this.updateSolarIlluminance();

    // Adapt camera speeds to altitude above nearest body (before controls process input)
    this.cameraController.adaptSpeeds(this.bodyMeshes.values(), this.scaleFactor, (bm) => this.groundRadiusUnderCameraKm(bm));

    // Provide SPICE + universe context for camera modes
    this.cameraController.setModeContext(
      spiceInst ?? null, et, this.scaleFactor, this.bodyMeshes,
      (ndcX: number, ndcY: number) => this.pickSurface(ndcX, ndcY),
      this._markerScene,
    );

    // Camera
    this.cameraController.update();

    // Prevent camera from going inside any body's surface
    if (!this.frozenCamera) this.clampCameraAboveSurfaces();

    // Plugins — before render
    for (const plugin of this.plugins) {
      plugin.onBeforeRender?.(et, this._ctx);
    }

    // Update attached visuals — position them relative to their parent body
    this.updateAttachedVisuals(et);

    // Update custom body visuals (from BodyVisualizer registry)
    this.updateCustomVisuals(et);

    // Dynamic near/far. The log depth buffer handles depth precision across cosmic
    // scales, so the near plane only affects geometry clipping. Use a small multiplier
    // (1e-8) so terrain within meters of the camera isn't clipped at ground level
    // (the old 1e-5 multiplier produced a 34m near plane at Mars surface).
    const camDist = this.camera.position.distanceTo(this.cameraController.controls.target);
    this.camera.near = Math.max(1e-12, camDist * 1e-8);
    this.camera.far = Math.max(1e6, camDist * 1e6);
    this.camera.updateProjectionMatrix();

    // Update streaming terrain tiles AFTER camera controller + clamp + near/far.
    // The tiles renderer's prepareForTraversal() reads camera.matrixWorldInverse,
    // camera.projectionMatrix, and group.matrixWorld. By updating here we ensure
    // all three are current-frame values (camera is not in the scene graph, so
    // we must explicitly update its world matrix).
    this.camera.updateMatrixWorld();
    const instrument = this.prepareInstrumentFeed(et, spiceInst, originRelResolver);
    if (this.frozenCamera && instrument?.pointing === 'acquisition') this.camera.copy(instrument.camera, false);
    const instrumentOnly = instrument?.fullScreen && instrument.pointing !== 'unavailable' && instrument.pointing !== 'none';
    const dskViews: import('./DskVisualTiles.js').DskView[] = [];
    if (!instrumentOnly) {
      dskViews.push({ camera: this.camera, height: canvasHeight * this.renderer.getPixelRatio(), target: this.cameraController.controls.target });
    }
    if (instrument && instrument.pointing !== 'unavailable' && instrument.pointing !== 'none') {
      dskViews.push({ camera: instrument.camera, height: instrument.imageHeight * this.renderer.getPixelRatio() });
    }
    // Every view that draws this frame — the main camera and an active
    // instrument camera, in its picture-in-picture or full-screen viewport —
    // is demand on on-demand globe maps (#88).
    this.updateGlobeTextureResidency(dskViews);
    let dskFrustaReady = false;
    let dskCameraMoved = false;
    let dormantDsk: { body: BodyMesh; since: number } | null = null;
    // Streaming can expose a coarse triangle above the previous selection.
    // Account for that newly selected surface before this frame is drawn, and
    // before view-dependent transport/labels consume the final camera.
    for (const bm of this.bodyMeshes.values()) {
      if (bm.hasTerrain || bm.hasSurfaceTiles || bm.hasViewDependentDsk) {
        bm.updateMatrixWorld(true);
        const dist = bm.position.distanceTo(this.camera.position);
        const realSceneRadius = bm.displayRadius * this.scaleFactor;
        const screenPx = dist > 0 ? (realSceneRadius / dist) * canvasHeight / (2 * halfFovTan) : 1000;
        if (bm.hasViewDependentDsk) {
          if (!dskFrustaReady) {
            dskViews.forEach(({ camera }, i) => this.dskFrusta[i].setFromProjectionMatrix(
              this.dskViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
            ));
            dskFrustaReady = true;
          }
          this.dskBounds.center.copy(bm.position);
          this.dskBounds.radius = bm.dskNavigationLimitKm * this.scaleFactor;
          const visibleViews = bm.visible && bm.attitudeAvailable
            ? dskViews.filter((_view, i) => this.dskFrusta[i].intersectsSphere(this.dskBounds))
            : [];
          const dskScreenPx = Math.max(0, ...visibleViews.map(({ camera, height }) =>
            realSceneRadius * height * camera.projectionMatrix.elements[5] /
            (2 * Math.max(1e-15, bm.position.distanceTo(camera.position)))));
          bm.updateDeferredDsk(visibleViews.length > 0, dskScreenPx);
          bm.updateDskRefinement(visibleViews, this.camera, this.renderer, dskScreenPx,
            this.bodyMeshes.get('Sun')?.position, this.universe, this.bodyMeshes.values());
          if (!this.frozenCamera && this.cameraController.guardRefinedDsk(bm)) dskCameraMoved = true;
          // Keep one bounded dormant visual working set across orbit changes.
          // Physical DSKs have their own lifetime and do not pin the page pool.
          const since = bm.suspendedDskRefinementAt;
          if (since !== null) {
            if (!dormantDsk || since > dormantDsk.since) {
              dormantDsk?.body.releaseDskRefinement();
              dormantDsk = { body: bm, since };
            } else bm.releaseDskRefinement();
          }
        }
        if (bm.hasTerrain) {
          // Time-indexed imagery follows the simulation's UTC day (#214).
          if (bm.followsImageryTime) bm.updateImageryTime(etToDate(et).getTime());
          // An instrument view that sees the body drives its own terrain and
          // imagery detail and keeps the streamed surface shown, whatever the
          // main camera does (the DSK path's multi-view demand, generalized).
          const views = this.surfaceViewsOf(bm, dskViews);
          // While the instrument waits for pointing it has no view. Keep the
          // surface it was drawing, or a seek would swap in the static globe.
          if (views.length) this.instrumentSurfaces.add(bm);
          else if (!instrument || instrument.pointing !== 'unavailable') this.instrumentSurfaces.delete(bm);
          const viewPx = Math.max(screenPx, ...views.map(view => view.screenPx),
            this.instrumentSurfaces.has(bm) ? bm.terrainShowAtPixels : 0);
          bm.updateTerrain(this.camera, this.renderer, viewPx, null, views);
          bm.observeSurfaceView(this.camera, this.renderer, et);
          if (bm.hasSolarShadow) this.updateTerrainSolarShadow(bm, views, !instrumentOnly);
        }
        if (bm.hasSurfaceTiles) bm.updateSurfaceTiles(this.camera, this.renderer, screenPx, this.surfaceViewsOf(bm, dskViews));
      }
    }
    // #205: a vehicle near terrain with solar shadows gets only the Sun that terrain leaves it, landed or flying.
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.hasModel) continue;
      const parent = bm.body.parentName ? this.bodyMeshes.get(bm.body.parentName) : undefined;
      bm.setTerrainSunVisibility(parent?.hasSolarShadow ? parent.solarSunFractionAt(bm.position) : 1);
    }
    if (!this.frozenCamera && (this.clampCameraAboveSurfaces({ cubeOnly: true, resetCorrection: false }) || dskCameraMoved)) {
      const distance = this.camera.position.distanceTo(this.cameraController.controls.target);
      this.camera.near = Math.max(1e-12, distance * 1e-8);
      this.camera.far = Math.max(1e6, distance * 1e6);
      this.camera.updateProjectionMatrix();
      this.camera.updateMatrixWorld();
    }
    // View transport must use the final current-frame camera, after tracking,
    // surface clamping, and refreshed eclipse occluders.
    this.updateAtmospheres(this.camera);
    // After the atmosphere uniforms are current: selection reads their geometry.
    for (const bm of this.bodyMeshes.values()) if (bm.hasModel) bm.setModelAtmosphere(this.modelAtmosphere(bm));
    this.spatialRelationships.setVisible(!(this.cameraController.mode === CameraModeName.INSTRUMENT && this.instrumentView?.active));
    this.spatialCalloutRects = this.spatialRelationships.update(et, this._lastOriginAbsPos);
    this.applyReservedRects();
    // Update labels
    const bodyMeshArr = Array.from(this.bodyMeshes.values());
    this.entityOcclusion.beginFrame();
    const anchorVisibility = (body: BodyMesh) => this.entityOcclusion.visibility(body, this.camera, bodyMeshArr);
    if (this.labelManager) {
      this.labelManager.setTrackedName(this.cameraController.trackedBody?.body.name ?? null);
      const buffer = this.renderer.getDrawingBufferSize(this._labelBufferSize);
      this.labelManager.update(
        bodyMeshArr,
        this.camera,
        { width: this.renderer.domElement.clientWidth, height: this.renderer.domElement.clientHeight },
        { width: buffer.x, height: buffer.y, pixelRatio: this.renderer.getPixelRatio() },
        anchorVisibility,
      );

      // Apply occlusion fade to sensor frustum labels
      const camPos = this.camera.position;
      for (const sf of this.sensorFrustums.values()) {
        this.labelManager.applyOcclusionFade(
          sf.labelSprite, sf.position, sf.position.distanceTo(camPos), bodyMeshArr, camPos,
        );
      }
    }

    // Position glyphs use the final camera. Only optional markers follow label layout.
    {
      const buffer = this.renderer.getDrawingBufferSize(this._labelBufferSize);
      this.positionGlyphs.update(bodyMeshArr, this.camera, {
        viewport: { width: this.renderer.domElement.clientWidth, height: this.renderer.domElement.clientHeight },
        device: { width: buffer.x, height: buffer.y, pixelRatio: this.renderer.getPixelRatio() },
        isEligible: (bm) => glyphDrawn(bm, this._positionGlyphsEnabled, this._customVisuals.has(bm.body.name)),
        isPinned: (name) => name === this._selectedBodyName,
        selectionActive: !!this._selectedBodyName,
        trackedName: this.cameraController.trackedBody?.body.name ?? null,
        hoveredName: this.effectiveHoveredBody(),
        labelState: (name) => this.labelManager?.getLabelState(name) ?? null,
        anchorVisibility,
      });
    }

    // Solar optics use the final camera, physical body radius, and the same
    // transmittance LUT/profile as the visible atmosphere shell.
    const bufferHeight = this.renderer.getDrawingBufferSize(new THREE.Vector2()).y;
    const atmospheres = [...this.atmosphereMeshes.values()].map(entry => entry.atm);
    const showOptics = !(this.instrumentView?.active && this.instrumentView.fullScreen);
    const solarHaloStrength = this.bloomEffect?.enabled ? this.bloomEffect.strength / 0.8 : 0;
    let drawSolarOptics = false;
    for (const [mesh, solar] of this.solarSources) {
      const center = mesh.getWorldPosition(new THREE.Vector3());
      const owner = mesh.parent as BodyMesh;
      solar.update(this.camera, center, owner.displayRadius * this.scaleFactor, bufferHeight, owner.displayRadius, this.solarExposure);
      solar.selectAtmosphere(this.camera, center, atmospheres);
      if (!showOptics) solar.uniforms.resolvedWeight.value = 1;
      if (showOptics && mesh.visible && (solarHaloStrength > 0 || solar.uniforms.resolvedWeight.value < 1)) {
        if (this.solarOptics()) drawSolarOptics = true;
        else solar.drawWithoutOptics();
      }
    }

    // Event span strokes are fat lines whose shader trims segments behind the
    // camera to this (very close) near plane in float32, unstably. Clip them
    // here, in double precision and against this frame's final camera, just
    // beyond the near plane. The strokes are written camera-relative, so a
    // depth this small stays exact even when the camera is far from the scene
    // origin and the path runs right past it.
    const strokeMinDepth = this.camera.near * 10;
    for (const { markers } of this.eventMarkerGroups.values()) {
      markers.clipStrokesToCamera(this.camera, strokeMinDepth);
    }

    const contourLabelObstacles = [
      ...(this.labelManager?.getScreenRects() ?? []),
      ...this.spatialCalloutRects, ...this.probeCalloutRects,
      ...(this.eventCalloutRect ? [this.eventCalloutRect] : []),
      ...(this._screenOccluders?.() ?? []),
    ];
    this.syncBodyGrids();
    this.labelManager?.beginContextAnnotations(contourLabelObstacles);
    const gridViewport = {
      width: this.renderer.domElement.clientWidth, height: this.renderer.domElement.clientHeight,
      pixelRatio: this.renderer.getPixelRatio(),
    };
    for (const bm of bodyMeshArr) bm.updateGrid(this.camera, gridViewport, this.labelManager, bodyMeshArr);
    contourLabelObstacles.push(...(this.labelManager?.getContextAnnotationRects('selected-place') ?? []));
    this.placeNames.update(this.camera, this.bodyMeshes, this.scaleFactor,
      this.renderer.domElement.clientWidth, this.renderer.domElement.clientHeight,
      contourLabelObstacles, world => {
        const direction = world.clone().sub(this.camera.position);
        const distance = direction.length();
        this._surfaceRaycaster.set(this.camera.position, direction.divideScalar(distance));
        this._surfaceRaycaster.far = distance;
        const hit = this._castSurfaces();
        this._surfaceRaycaster.far = Infinity;
        return !!hit && hit.distance < distance - 0.01 * this.scaleFactor;
      }, (_place, body, anchor) => this._renderedPlaceAnchor(body, anchor),
      (place, body, previous, refresh) => this._placeWork(place, body, previous, refresh));
    // A name the user selected outranks the label of the body it is on.
    this.labelManager?.setReservedRects(this.placeNames.selectedRect ? [this.placeNames.selectedRect] : [], 'selected-place');
    contourLabelObstacles.push(...this.placeNames.getScreenRects());
    for (const bm of this.bodyMeshes.values()) {
      if (bm.hasTerrain) bm.updateTerrainLabels(this.camera, this.renderer, contourLabelObstacles);
    }

    // Count every pass in this frame, including the early instrument feed.
    this.renderer.info.autoReset = false;
    this.renderer.info.reset();
    this.observationProjections.setTime(et);
    this.observationProjections.begin();

    // Before the first view, so an object added since the last frame is right in every one.
    this.annotationPass.begin(this.scene);

    // A windowed instrument feed renders before the main passes: Pass 1 clears
    // the whole buffer, so the pixels it borrowed under its window never reach
    // a screenshot, a video frame or the screen (#192).
    if (instrument && !instrument.fullScreen) this.renderInstrumentFeed(et, instrument);

    // --- Multi-pass rendering ---
    this.surfaceRasters.begin();
    this.geographicVectors.begin();
    this.renderer.autoClear = false;
    this._renderDebugFrame++;

    if (drawSolarOptics) {
      drawSolarOptics = this.sunGlareEffect!.beginFrame(this.camera, this.solarSources, solarHaloStrength);
    }

    // Nobody sees the main view of a capture's detector picture, or of its frames before the picture.
    // It still runs, since streaming, shadows and readiness follow it, but fills one pixel.
    const mainUnseen = this._mainViewUnseen || !!this.frozenCamera && instrument?.pointing === 'acquisition' && !instrument.fullScreen;
    if (mainUnseen) {
      this.renderer.setScissor(0, 0, 1, 1);
      this.renderer.setScissorTest(true);
    }

    // Pass 1: Bodies and atmosphere (layer 0) — log depth for cosmic scale.
    // Everything up to `present` is scene light. Annotations draw after it, on the canvas.
    this.sceneBuffer.bind();
    this.camera.layers.set(0);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.scene, this.camera);

    this.surfaceRasters.render(this.renderer, this.camera, this.bodyMeshes.values());
    if (!instrumentOnly) this.observationProjections.render(this.renderer, this.camera, this.bodyMeshes.values());
    this.geographicVectors.render(this.renderer, this.camera, this.bodyMeshes.values());

    if (drawSolarOptics) this.sunGlareEffect?.captureOccluders(this.scene, this.camera);

    // Solar disks apply transmission before exposure, after atmosphere shells.
    // Keep Pass 1's opaque depth so foreground planets still mask the disk.
    if (this.solarSources.size > 0) {
      const savedMask = this.camera.layers.mask;
      try {
        this.camera.layers.set(SOLAR_LAYER);
        this.renderer.render(this.scene, this.camera);
      } finally {
        this.camera.layers.mask = savedMask;
      }
    }

    // Fading terrain may not write depth; one-sided tiles also leave no depth
    // from below. Rebuild physical cube depth from both sides for overlays,
    // borrowing the exact selected geometry without changing color or buffers.
    const cubeDepthMeshes: THREE.Mesh[] = [];
    for (const bm of this.bodyMeshes.values()) {
      const group = bm.terrainCubeStats ? bm.terrainTileGroup : null;
      if (group?.visible) group.traverseVisible(object => {
        const mesh = object as THREE.Mesh;
        if (mesh.isMesh && (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).some(m => !m.depthWrite)) cubeDepthMeshes.push(mesh);
      });
    }
    this.overlaySurfaceDepth.update(cubeDepthMeshes, this.camera.position);
    if (cubeDepthMeshes.length) this.renderer.render(this.overlaySurfaceDepth.scene, this.camera);

    // Pass 1.5: Surface tiles — camera-relative rendering in separate scene.
    // Surface tiles live in tileScene (not the main scene) to avoid layer/z-fighting
    // issues with terrain. Positions are computed in float64, camera is moved to
    // origin, and the small delta is cast to float32 for the GPU. Depth is cleared
    // so tiles composite on top of Pass 1's terrain.
    this.renderSurfaceTiles(this.camera, { instrumentOnly: !!instrumentOnly, drawSolarOptics });

    this.surfaceRasters.end();
    this.geographicVectors.end();
    const vectorText = geographicStatusText(this.geographicVectors.diagnostics.length);
    if (this.geographicStatus.textContent !== vectorText) {
      this.geographicStatus.textContent = vectorText;
      this.geographicStatus.style.display = vectorText ? '' : 'none';
    }
    this.geographicStatus.title = this.geographicVectors.diagnostics.slice(0, 3).map(d => d.message).join(' ');
    if (vectorText) {
      const position = geographicStatusPosition(this.renderer.domElement.clientWidth, this.renderer.domElement.clientHeight,
        this.geographicStatus.offsetWidth, this.geographicStatus.offsetHeight, this._screenOccluders?.() ?? []);
      this.geographicStatus.style.visibility = position ? '' : 'hidden';
      if (position) {
        this.geographicStatus.style.left = `${position.left}px`;
        this.geographicStatus.style.top = `${position.top}px`;
      }
    }

    // Pass 2: Models (layer 1) — standard depth with tight near/far
    // Models strip logdepthbuf shader chunks so hardware depth interpolation
    // handles face sorting with full float32 precision.
    let hasVisibleModels = false;
    let minModelDist = Infinity;
    let maxModelDist = 0;
    for (const bm of this.bodyMeshes.values()) {
      if (bm.isModelVisible && bm.modelContainer!.layers.isEnabled(1)) {
        const d = bm.position.distanceTo(this.camera.position);
        if (d > 0) {
          hasVisibleModels = true;
          if (d < minModelDist) minModelDist = d;
          if (d > maxModelDist) maxModelDist = d;
        }
      }
    }

    if (hasVisibleModels) {
      this.sceneBuffer.keepDepth();
      const savedNear = this.camera.near;
      const savedFar = this.camera.far;

      // Visual reconstructions occlude models with their actual selected
      // triangles, while remaining excluded from every physical query API.
      const modelOccluders = [...this.bodyMeshes.values()].flatMap(bm => bm.getDskDepthMeshes());
      for (const bm of this.bodyMeshes.values()) {
        for (const overlay of bm.getSurfaceOverlays()) {
          if (!overlay.group.visible) continue;
          overlay.group.traverseVisible(object => {
            const mesh = object as THREE.Mesh;
            if (mesh.isMesh) modelOccluders.push(mesh);
          });
        }
      }
      const surfaceDistance = this.modelSurfaceDepth.update(modelOccluders, this.camera.position, minModelDist);
      // Include foreground physical plates in the tight linear depth range.
      this.camera.near = Math.max(1e-15, Math.min(minModelDist, surfaceDistance) * 0.1);
      this.camera.far = Math.max(maxModelDist * 10, minModelDist * 100);
      this.camera.updateProjectionMatrix();

      this.camera.layers.set(1);
      this.renderer.clearDepth();
      this.renderer.render(this.modelSurfaceDepth.scene, this.camera);
      this.sceneBuffer.drawForeground(() => this.renderer.render(this.scene, this.camera));
      // Observation drapes on art models share this pass's depth convention and near/far.
      if (!instrumentOnly) this.observationProjections.renderModels(this.renderer, this.camera);

      // Restore camera
      this.camera.near = savedNear;
      this.camera.far = savedFar;
      this.camera.updateProjectionMatrix();
    }

    // The one display step: response, sRGB encoding, dither. It leaves the canvas bound, with
    // the depth of bodies and the Sun, and the nearest depth where tiles or models are drawn.
    this.sceneBuffer.present();

    // Analysis overlays in front of bodies remain visible, while trajectories
    // and sensor frustums behind them or the Sun remain occluded.
    const overlayMask = this.camera.layers.mask;
    try {
      this.sceneBuffer.drawBehindForeground(() => {
        this.annotationPass.draw(this.renderer, this.scene, this.camera);
        this.camera.layers.set(OVERLAY_LAYER);
        this.renderer.render(this.scene, this.camera);
      });
    } finally {
      this.camera.layers.mask = overlayMask;
    }

    this.camera.layers.enableAll();
    // Dedicated annotation pass after terrain and models. Measurements never draw
    // in the main/model passes; instrument/PiP composition stays above this pass.
    if (!(this.cameraController.mode === CameraModeName.INSTRUMENT && this.instrumentView?.active)) {
      this.renderer.render(this.spatialScene, this.camera);
    }

    // Full-canvas Instrument camera mode draws over the finished main frame.
    if (instrument?.fullScreen) this.renderInstrumentFeed(et, instrument);
    this.observationProjections.end();

    // Event glyphs are atomic annotations: fade the entire sprite from its
    // anchor's visibility after the camera has moved this frame. Trajectory
    // lines stay in the main scene and retain normal depth occlusion.
    for (const { markers } of this.eventMarkerGroups.values()) {
      markers.applyAnchorOpacity((anchor) => this.eventAnchorOpacity(anchor));
    }
    const eventViewport = { width: this.renderer.domElement.clientWidth, height: this.renderer.domElement.clientHeight };
    const occupiedGlyphs = new Map<string, Array<[number, number]>>();
    for (const emphasized of [true, false]) {
      for (const { markers } of this.eventMarkerGroups.values()) {
        if (markers.visible) markers.thinCoincidentGlyphs(this.camera, eventViewport, occupiedGlyphs, emphasized);
      }
    }
    this.revalidateMeasurementPreview();
    this.revalidateObservationHover();
    this.revalidateSceneEventHover();
    this.revalidateGeographicHover();
    this.updateEventAnnotation();
    this.updateProbeHover();
    this.updateProbeOverlay();

    // Final pass: markers (pick marker, orbit pivot dot, etc.) — always on top.
    // Only when something in it is drawn: the probe's markers live here
    // hidden for users who never probe.
    if (this._markerScene.children.some((child) => child.visible)) {
      this.renderer.render(this._markerScene, this.camera);
    }
    this._probeObservedEt = et;
    this._probeObservedView = this.viewObservationSignature();
    this._eventObservedEt = et;
    this._eventObservedView = this.viewObservationSignature();

    // The unresolved photosphere is visible with or without the optional halo.
    if (showOptics && !mainUnseen) this.bloomEffect?.render();
    if (drawSolarOptics) {
      this.sunGlareEffect?.render(this.scene, this.camera, this.solarSources, solarHaloStrength, this.bodyMeshes.values());
    }

    // Plugins see the scene as they left it.
    this.annotationPass.end();

    // Plugins — after render
    for (const plugin of this.plugins) {
      plugin.onAfterRender?.(et, this._ctx);
    }

    // Plugins — overlay update
    for (const plugin of this.plugins) {
      plugin.onOverlayUpdate?.(et, this.labelContainer, this._ctx);
    }

  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    // A resize can be the first sign of a DPR change (window moved between
    // monitors); fit the backing store to the device pixels the browser uses now.
    this._syncBackingStore();
    this.instrumentView?.onResize();
    this.events.emit('renderer:resize', { width, height });
    for (const plugin of this.plugins) {
      plugin.onResize?.(width, height);
    }
  }

  /** Sensor the full-canvas Instrument camera mode activated itself, to undo on exit. */
  private instrumentModeSensor: string | null = null;

  /**
   * Coordinate the legacy full-canvas Instrument camera mode with the instrument
   * view: the mode shows the active feed full-canvas, activates its own sensor
   * only when none is active, and deactivates on exit only what it activated.
   */
  private syncInstrumentMode(): void {
    const isInstrumentMode = this.cameraController.mode === CameraModeName.INSTRUMENT;
    if (isInstrumentMode && !this.instrumentView?.active) {
      const instrMode = this.cameraController.getModeInstance<InstrumentMode>(CameraModeName.INSTRUMENT);
      if (instrMode?.sensorName && this.activateInstrument(instrMode.sensorName)) {
        this.instrumentModeSensor = instrMode.sensorName;
      }
    } else if (!isInstrumentMode && this.instrumentModeSensor != null) {
      this.instrumentModeSensor = null;
      this.instrumentView?.setSensor(null);
    }
    if (this.instrumentView) this.instrumentView.fullScreen = isInstrumentMode;
  }

  private prepareInstrumentFeed(
    et: number,
    spiceInst: Universe['spiceInstance'],
    originRelResolver: (name: string, t: number) => [number, number, number],
  ): InstrumentView | null {
    const iv = this.instrumentView;
    if (!iv?.measure(this.renderer.domElement)) return null;
    try {
      const frozen = this.frozenCamera;
      if (frozen && et !== frozen.et) {
        iv.markUnavailable('The clock has left the exposure this camera is frozen at.');
        return iv;
      }
      const pose = frozen ?? this.instrumentComparison?.projection.pose;
      if (pose) {
        const inWorldAxes = frozen?.axes === 'world';
        const target = this.bodyMeshes.get(pose.target);
        if (!target?.present || (!inWorldAxes && !target.attitudeAvailable)) {
          iv.markUnavailable('The target frame is unavailable at this exposure.');
          return iv;
        }
        const rotation = new THREE.Quaternion();
        if (!inWorldAxes) target.bodyToWorldQuaternion(rotation);
        const position = new THREE.Vector3().fromArray(pose.positionKm)
          .applyQuaternion(rotation).multiplyScalar(this.scaleFactor).add(target.position);
        const [w, x, y, z] = pose.cameraToTarget;
        iv.updateAcquisition(position, rotation.multiply(new THREE.Quaternion(x, y, z, w)), this.scaleFactor);
        return iv;
      }
      const sf = this.sensorFrustums.get(iv.sensorName!);
      if (!sf) return null;
      const targetBody = sf.targetName ? this.universe.getBody(sf.targetName) : undefined;
      const pointing = sensorPointing(this.universe, sf, et, spiceInst);
      const unavailable = pointing.unavailable ?? (sf.present ? null : `${sf.body.name} or its spacecraft has no state or attitude at this time.`);
      if (unavailable) iv.markUnavailable(unavailable);
      else iv.update(et, this.scaleFactor, originRelResolver, targetBody, pointing.rotation, pointing.from === 'attitude' ? 'attitude' : 'spice');
      return iv;
    } catch (err) {
      this.instrumentRenderError = 'Instrument camera could not be positioned.';
      console.warn('[Cosmolabe] Instrument view pose error:', err);
      return null;
    }
  }

  /**
   * Keep running frames without filling the main view: loading, streaming and
   * shadows go on, and one pixel is drawn. For a host that shows only its last
   * frame, such as a capture, which turns it off before that frame.
   */
  setMainViewUnseen(unseen: boolean): void {
    this._mainViewUnseen = unseen;
  }

  private renderInstrumentFeed(et: number, iv: InstrumentView): void {
    try {
      if (iv.pointing === 'unavailable') {
        this.instrumentImageCenterBody = null;
        this.instrumentImageCenterUnavailable = false;
        this.instrumentSunElevationDeg = null;
        this.instrumentTerrainShadow = null;
        iv.presentUnavailable();
        this.instrumentObservedEt = et;
        this.instrumentObservedPointing = iv.pointing;
        this.instrumentObservedUnavailable = iv.unavailableReason;
        this.instrumentRenderError = null;
        return;
      }
      // The instrument has its own observer position and may be inside a
      // different shell. Refresh its sky lookup and surface transport too.
      this.renderInstrumentScene();
      const center = iv.pointing !== 'none'
        ? this._sensorClipping.imageCenter(
          iv.camera.position.clone().divideScalar(this.scaleFactor).toArray(),
          (iv.pointing === 'acquisition'
            ? new THREE.Vector3(0, 0, 0.5).unproject(iv.camera).sub(iv.camera.position).normalize()
            : iv.camera.getWorldDirection(new THREE.Vector3())).toArray(),
          iv.sensorName ?? '',
          iv.camera.far / this.scaleFactor,
        ) ?? null
        : null;
      this.instrumentImageCenterBody = center?.hit?.candidateId ?? null;
      this.instrumentImageCenterUnavailable = center?.unavailable ?? false;
      this.instrumentSunElevationDeg = center?.hit ? this.imageCenterSunElevation(iv.camera, center.hit.candidateId, center.hit.surfaceDistanceKm) : null;
      const body = this.instrumentImageCenterBody;
      this.instrumentTerrainShadow = (body && this.viewShadowStatus(body, iv.camera, 5)?.state) || null;
      iv.setStatus(this.instrumentStatus());
      // Publish only after a successful draw. The clock has an independent RAF:
      // a later clock tick makes this receipt stale, not physically unpointable.
      this.instrumentObservedEt = et;
      this.instrumentObservedPointing = iv.pointing;
      this.instrumentObservedUnavailable = iv.unavailableReason;
      this.instrumentRenderError = null;
    } catch (err) {
      this.instrumentRenderError = 'Instrument frame could not be rendered.';
      console.warn('[Cosmolabe] Instrument view render error:', err);
    }
  }

  private imageCenterSunElevation(camera: THREE.Camera, bodyName: string, distanceKm: number): number | null {
    const body = this.bodyMeshes.get(bodyName), sun = this.bodyMeshes.get('Sun');
    if (!body || !sun || body === sun) return null;
    // An off-centre acquisition camera's image centre is not its optical axis.
    const point = new THREE.Vector3(0, 0, 0.5).unproject(camera).sub(camera.position)
      .setLength(distanceKm * this.scaleFactor).add(camera.position);
    const up = point.clone().sub(body.position).normalize();
    return THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(up.dot(sun.position.clone().sub(point).normalize()), -1, 1)));
  }

  private instrumentSurfaceRefining(): boolean {
    const name = this.instrumentImageCenterBody;
    return !!name && !this.instrumentRenderError && this.bodyMeshes.get(name)?.surfaceRefining === true;
  }

  /** One line for the default inset, which has no host UI to explain a dark or coarse image. */
  private instrumentStatus(): string | null {
    const sun = this.instrumentSunElevationDeg;
    if (sun !== null && sun < 0) return `Sun ${Math.abs(sun).toFixed(0)}° below horizon`;
    if (this.instrumentSurfaceRefining()) return 'Loading surface…';
    const shadows = this.instrumentTerrainShadow;
    return shadows === 'building' ? 'Building terrain shadows…' : shadows === 'partial' ? 'Terrain shadows incomplete'
      : shadows === 'source-limited' ? 'Terrain too coarse for shadows here' : null;
  }

  /** Size, samples, format and memory of the scene-linear buffer; null before the first frame. */
  getSceneBufferInfo(): SceneBufferInfo | null {
    const { info } = this.sceneBuffer;
    return info && this.sceneBufferPixels < Infinity && this.sceneBuffer.ready ? { ...info, limited: [...info.limited, 'resolution'] } : info;
  }

  /** Components are drawn as far as the model they belong to is. */
  private showAttachedModels(): void {
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.body.attached || !bm.present) continue;
      let parentName = bm.body.parentName;
      let opacity = 1;
      for (let depth = 0; parentName && depth < 64; depth++) {
        const parent = this.bodyMeshes.get(parentName);
        if (!parent?.visible || !parent.attitudeAvailable || !parent.isModelVisible) break;
        if (!parent.body.attached) opacity = parent.modelOpacity;
        parentName = parent.body.attached ? parent.body.parentName : undefined;
      }
      bm.present = !!bm.body.parentName && !parentName && bm.attitudeAvailable && bm.hasModel && opacity > 0;
      bm.setModelVisible(bm.present);
      if (bm.present) bm.setModelOpacity(opacity);
    }
  }

  /**
   * What an instrument's picture holds is decided at its own camera and image height, whatever the main view shows:
   * the same fade of small models, and no marker. The spacecraft that carries it is left out when its model is all around the
   * camera: an instrument looks out of it, and would see its inside. Returns what puts the main view's state back.
   */
  private showForInstrument(view: InstrumentView): () => void {
    const camera = view.camera, perRadius = view.imageHeight * camera.projectionMatrix.elements[5] / 2;
    const were = [...this.bodyMeshes.values()].map(bm => ({ bm, present: bm.present, model: bm.isModelVisible, opacity: bm.modelOpacity, mesh: bm.mesh.visible, scale: bm.mesh.scale.clone() }));
    const carriers = new Set<BodyMesh>();
    for (let name = view.sensorName; name && view.pointing !== 'acquisition';) {
      const body = this.universe.getBody(name), bm = this.bodyMeshes.get(name);
      if (bm?.hasModel && !isNaturalBody(bm)) { if (bm.modelEncloses(camera.position)) carriers.add(bm); if (!bm.body.attached) break; }
      name = body?.parentName;
    }
    for (const bm of this.bodyMeshes.values()) {
      if (bm.body.attached || !bm.present || bm.isPoint || bm.sunVisual) continue;
      if (bm.hasModel) {
        const natural = isNaturalBody(bm);
        if (!bm.attitudeAvailable) { if (!natural) bm.mesh.visible = false; continue; }
        const distance = bm.position.distanceTo(camera.position);
        const opacity = carriers.has(bm) ? null : modelOpacityAt(bm, distance > 0 ? bm.displayRadius * this.scaleFactor / distance * perRadius : Infinity);
        bm.setModelVisible(opacity !== null);
        bm.mesh.visible = opacity === null && natural && this.minBodyPixels > 0;
        if (opacity !== null && opacity !== bm.modelOpacity) bm.setModelOpacity(opacity);
      } else if (bm.mesh.visible && !isNaturalBody(bm)) bm.applyMeshScale(this.scaleFactor); // Not the main view's least size.
    }
    this.showAttachedModels();
    return () => {
      for (const { bm, present, model, opacity, mesh, scale } of were) {
        bm.present = present;
        bm.setModelVisible(model);
        if (opacity !== bm.modelOpacity) bm.setModelOpacity(opacity);
        bm.mesh.visible = mesh;
        bm.mesh.scale.copy(scale);
      }
    };
  }

  private renderInstrumentScene(): void {
    const view = this.instrumentView;
    if (!view) return;
    const restore = this.showForInstrument(view);
    try {
      this.updateAtmospheres(view.camera);
      for (const bm of this.bodyMeshes.values()) bm.beginSurfaceView(view.camera);
      // Archive comparison must show the independent surface and basemap.
      view.render(this.renderer, this.scene, this.sceneBuffer, () => {
        // The main view's order: projections onto the surface share its depth, before the
        // site tile pass clears depth and redraws it in its own camera-relative range.
        const projections = view.pointing !== 'acquisition';
        if (projections) this.observationProjections.renderInstrument(this.renderer, view.camera, this.bodyMeshes.values());
        this.renderSurfaceTiles(view.camera, null, projections);
      }, this.annotationPass);
    } finally {
      // A failed feed must also restore the main camera's surface state.
      restore();
      for (const bm of this.bodyMeshes.values()) bm.endSurfaceView(this.camera);
      this.updateAtmospheres(this.camera, false);
    }
  }

  /** Refresh observer state; restoration reuses the main observer's sky LUT. */
  private updateAtmospheres(camera: THREE.Camera, renderSkyView = true): void {
    const instrument = camera === this.instrumentView?.camera ? this.instrumentView : null;
    const height = instrument?.imageHeightPx(this.renderer.getPixelRatio()) ?? this.renderer?.getDrawingBufferSize(this._labelBufferSize).y ?? 1;
    const { pixel, corner } = viewAngles(camera.projectionMatrix, height);
    for (const bm of this.bodyMeshes.values()) if (bm.visible) bm.updateLimb(camera, pixel, corner);
    if (this.atmosphereMeshes.size > 0) {
      const sunBm = this.bodyMeshes.get('Sun');
      const sunPos = sunBm ? sunBm.position : new THREE.Vector3(0, 0, 0);
      for (const [, { atm, parentName }] of this.atmosphereMeshes) {
        const parentBm = this.bodyMeshes.get(parentName);
        if (parentBm) {
          atm.position.copy(parentBm.position);
          // Match body rotation so the oblateness axis aligns with the actual pole.
          // ellipsoidRatios are in geometry space (geoY = body-fixed Z/pole) which
          // requires the same Globe pre-rotation + SPICE attitude as the body mesh.
          atm.quaternion.copy(parentBm.mesh.quaternion);
          // Unit sphere * shellRadius * scaleFactor = scene-space shell.
          // Match the body's ellipsoid ratios so the atmosphere follows oblateness.
          const s = atm.shellRadius * this.scaleFactor;
          const er = parentBm.ellipsoidRatios;
          atm.scale.set(s * er[0], s * er[1], s * er[2]);
          atm.updateMatrixWorld(true);
          atm.setSurfaceDepth(parentBm.surfaceDepthKm);
          const atmOccluders = this._shadowOccluderCache.get(parentName);
          atm.update(
            camera.position, sunPos,
            atmOccluders, parentBm.position,
            this._sunRadiusKm * this.scaleFactor,
            atm.shellRadius * this.scaleFactor,
            camera === this.instrumentView?.camera ? 'instrument' : 'main',
            renderSkyView,
            this.solarExposure.policy,
          );

          // Aerial perspective uniforms — refresh per frame so terrain compositing
          // tracks the sun and camera. Coefficients are scaled to 1/scene-unit.
          const apu = this.aerialPerspectiveUniforms.get(parentName);
          if (apu) {
            apu.uAPLightColor.value.copy((atm.material as THREE.ShaderMaterial).uniforms.lightColor.value);
            const sf = this.scaleFactor;
            apu.uAPSunWorldPos.value.copy(sunPos);
            apu.uAPPlanetWorldPos.value.copy(parentBm.position);
            // The globe is a child of BodyMesh, whose position changes each
            // frame. Refresh ancestors too: updateMatrixWorld on the child
            // alone reuses the parent's previous-frame translation.
            parentBm.mesh.updateWorldMatrix(true, false);
            apu.uAPWorldToPlanet.value.copy(parentBm.mesh.matrixWorld).invert();
            apu.uAPPlanetToWorld.value.copy(parentBm.mesh.matrixWorld);
            apu.uAPPlanetRadius.value = atm.planetRadius * sf;
            apu.uAPShellRadius.value = atm.shellRadius * sf;
            viewAtmosphereFrom(apu, camera.position);
            // Schlick g→k (matches AtmosphereMesh).
            const g = atm.model.mie.g;
            apu.uAPMieK.value = 1.55 * g - 0.55 * g * g * g;
            apu.uAPStrength.value = 1;
          }
        }
      }
    }
    this.exposeFor(camera);
  }

  /**
   * Set the exposure of the view about to be drawn. In `automatic` each view has
   * its own, metered at its own camera: an orbiter's instrument and a main view
   * on the ground stand in different light. Fill light and city lights are not
   * measured light, so they take back what the exposure adds.
   */
  private exposeFor(camera: THREE.Camera): void {
    const automatic = this.solarExposure.policy === 'automatic';
    // The other lighting modes replace sunlight by a light of their own, which is the same day and night.
    const stops = automatic && this._lightingMode === 'natural' ? meteredStops(this.meteredBodies(camera), this.openSkyFor(camera)) + this.solarExposure.compensation : automatic ? 0 : this.solarExposure.stops;
    if (automatic) this._shownStops[camera === this.camera ? 'main' : 'instrument'] = stops;
    const multiplier = automatic ? 2 ** stops : this.solarExposure.multiplier;
    this.renderer.toneMappingExposure = multiplier;
    this.solarExposure.multiplier = multiplier;
    const physical = this.starsArePhysical;
    // Where nothing meters the light, a daytime sky has to hide the stars in another way.
    this.starField?.setPhysicalExposure(physical ? multiplier : null, physical || this._enhancedStars ? 1 : this.openSkyUnderAir(camera, METER_MAX_STOPS) / METER_MAX_STOPS);
    const shown = automatic ? 1 / multiplier : 1;
    if (this.ambientLight) this.ambientLight.intensity = shown;
    emissionShown.value = shown;
  }

  /** What a view of open space opens to. A scene without a Sun says nothing about its light, so it stays as it is. */
  private openSkyFor(camera: THREE.Camera): number {
    return this.bodyMeshes.has('Sun') ? this.openSkyUnderAir(camera, openSkyStops(camera, this.openSkySources(camera))) : 0;
  }

  private readonly _shownStops = { main: 0, instrument: 0 };

  /** Whether a body is a world that lights the views near it. */
  private isMeteredWorld(bm: BodyMesh): boolean {
    return METERED_CLASSES.has(bm.body.classification ?? '') && bm.hasMeasuredRadius && bm.present && bm.visible;
  }

  /** Everything in the scene that could be sunlit, and the Sun, as `openSkyStops` takes them. */
  private *openSkySources(camera: THREE.Camera): Iterable<OpenSkySource> {
    const sun = this.bodyMeshes.get('Sun');
    if (!sun) return;
    const eye = camera.position, sf = this.scaleFactor, sunRadius = this._sunRadiusKm * sf;
    const worlds = [...this.bodyMeshes.values()].filter(bm => bm !== sun && this.isMeteredWorld(bm));
    const disks = worlds.map(bm => ({ bm, pos: bm.position, radius: bm.displayRadius * sf }));
    // A smaller disk in front hides, or shades, its own size at most.
    const hidden = (at: THREE.Vector3, radius: number, by: { pos: THREE.Vector3; radius: number }) =>
      (1 - eclipseVisibilityAt(eye.x, eye.y, eye.z, at, radius, [by])) * Math.min(1, by.radius * eye.distanceTo(at) / (Math.max(radius, 1e-12) * eye.distanceTo(by.pos))) ** 2;
    const left = (bm: BodyMesh, at: THREE.Vector3, radius: number) => {
      let share = 1;
      for (const by of disks) {
        if (by.bm === bm) continue;
        share *= 1 - hidden(at, radius, by);
        if (share > 0) share *= 1 - (1 - eclipseVisibilityAt(at.x, at.y, at.z, sun.position, sunRadius, [by])) * Math.min(1, by.radius / Math.max(radius, 1e-12)) ** 2;
      }
      return share;
    };
    if (sun.present && sun.visible) {
      const center = sun.position.clone().sub(eye);
      const left = disks.reduce((share, by) => share * (1 - sunBehind(center, sunRadius, by.pos.clone().sub(eye), by.radius)), 1);
      yield { kind: 'sun', center, radius: sunRadius, left,
        light: (SOLAR_REFERENCE_DISTANCE_KM * sf / Math.max(sunRadius, eye.distanceTo(sun.position))) ** 2 };
    }
    for (const { bm, pos, radius } of disks) {
      const atm = this.atmosphereMeshes.get(bm.body.name)?.atm, sky = atm?.visible ? atm.skyMeter : null;
      // Ground this close is not a disk that others could hide.
      const center = pos.clone().sub(eye), near = center.length() < 2 * radius;
      yield { kind: 'globe', center, radius, sky, shown: bm.hasModel ? bm.drawnShare : 1, toSun: sun.position.clone().sub(pos).normalize(), left: near ? 1 : left(bm, pos, radius) };
    }
    for (const bm of this.bodyMeshes.values()) {
      if (bm === sun || !bm.present || !bm.visible || bm.drawnShare <= 0 || this.isMeteredWorld(bm)) continue;
      // A placeholder drawn at its least size marks a position: it counts for no more than its true size.
      const radius = bm.isModelVisible ? bm.renderedRadius : bm.displayRadius * sf;
      yield { kind: 'object', center: bm.position.clone().sub(eye), radius, shown: bm.drawnShare, left: left(bm, bm.position, radius) };
    }
    for (const { ring, parentName } of this.ringMeshes.values()) {
      const parent = this.bodyMeshes.get(parentName);
      if (!parent || !ring.visible || !parent.present || !parent.visible) continue;
      yield { kind: 'ring', center: ring.position.clone().sub(eye), inner: ring.innerRadius * sf, outer: ring.outerRadius * sf, planetRadius: parent.displayRadius * sf,
        normal: new THREE.Vector3(0, 1, 0).applyQuaternion(ring.quaternion), toSun: sun.position.clone().sub(ring.position).normalize(), left: 1 };
    }
  }

  /** What the air over each world leaves of `openSkyStops` by day: the sky is in every picture there. */
  private openSkyUnderAir(camera: THREE.Camera, stops: number): number {
    const sun = this.bodyMeshes.get('Sun');
    if (!sun) return stops;
    for (const [name, { atm }] of this.atmosphereMeshes) {
      const bm = this.bodyMeshes.get(name);
      if (!bm || !atm.visible || !this.isMeteredWorld(bm)) continue;
      const up = camera.position.clone().sub(bm.position), altitude = up.length() / this.scaleFactor - bm.displayRadius;
      if (altitude > 3 * atm.model.heightKm) continue;
      const mu = up.normalize().dot(sun.position.clone().sub(bm.position).normalize());
      const { x, y, z } = camera.position;
      stops = Math.min(stops, airStops(atm.skyMeter, altitude, mu, eclipseVisibilityAt(x, y, z, sun.position, this._sunRadiusKm * this.scaleFactor, this._shadowOccluderCache.get(name) ?? [])));
    }
    return stops;
  }

  /** Every world whose ground or air could light the camera. */
  private *meteredBodies(camera: THREE.Camera): Iterable<MeteredBody> {
    const sun = this.bodyMeshes.get('Sun');
    if (!sun) return;
    const sf = this.scaleFactor, sunRadius = this._sunRadiusKm * sf;
    const lights = (bm: BodyMesh) => this.isMeteredWorld(bm);
    let rays: THREE.Vector3[] | null = null;
    for (const [name, bm] of this.bodyMeshes) {
      if (!lights(bm)) continue;
      const atm = this.atmosphereMeshes.get(name)?.atm;
      const reach = Math.max((atm?.shellRadius ?? 0), bm.displayRadius * 1.3) * sf;
      if (camera.position.distanceTo(bm.position) > reach) continue;
      // The frame of the atmosphere's shaders: the ellipsoid as a sphere of its largest radius.
      const [ex, ey, ez] = bm.ellipsoidRatios, k = 1 / sf;
      const turn = bm.mesh.quaternion.clone().invert();
      const local = (v: THREE.Vector3) => v.applyQuaternion(turn).multiply(new THREE.Vector3(k / ex, k / ey, k / ez));
      const at = local(camera.position.clone().sub(bm.position)), r = at.length();
      if (r === 0) continue;
      const toSun = local(sun.position.clone().sub(bm.position)).normalize();
      const occluders = atm?.visible ? this._shadowOccluderCache.get(name) : undefined;
      let visible: SunVisibilityAt | null = null;
      const up = camera.position.clone().sub(bm.position).normalize(), eye = camera.position, sunAt = sun.position;
      const along = sunAt.clone().sub(eye).normalize().addScaledVector(up, -sunAt.clone().sub(eye).normalize().dot(up));
      // With the Sun straight up or down any level direction will do: from the axis furthest from `up`.
      if (along.lengthSq() < 1e-12) along.set(Math.abs(up.x) < 0.6 ? 1 : 0, Math.abs(up.x) < 0.6 ? 0 : 1, 0).cross(up);
      along.normalize();
      const across = along.clone().cross(up);
      if (occluders?.length) {
        visible = (x, y, z) => eclipseVisibilityAt(
          eye.x + (along.x * x + up.x * y + across.x * z) * sf,
          eye.y + (along.y * x + up.y * y + across.y * z) * sf,
          eye.z + (along.z * x + up.z * y + across.z * z) * sf, sunAt, sunRadius, occluders);
      }
      yield { radiusKm: bm.displayRadius, altitudeKm: r - bm.displayRadius, sunUp: at.dot(toSun) / r,
        sunRadius: sunRadius / camera.position.distanceTo(sun.position), sky: atm?.visible ? atm.skyMeter : null, visible,
        view: (rays ??= pictureRays(camera)).flatMap((ray, i) => [ray.dot(along), ray.dot(up), ray.dot(across), pictureSamples[i][2]]),
        seen: [...this.bodyMeshes.values()].filter(other => other !== bm && lights(other)).map((other, _i, all) => this.seenBody(camera, other, up, sun.position, all)) };
    }
  }

  /** How much of a picture another world fills, and how much of that is lit. Continuous as it enters or leaves the frame, a shadow, or the back of another. */
  private seenBody(camera: THREE.Camera, bm: BodyMesh, up: THREE.Vector3, sunAt: THREE.Vector3, others: readonly BodyMesh[]): SeenBody {
    const to = bm.position.clone().sub(camera.position), distance = to.length();
    const ahead = to.clone().applyQuaternion(camera.quaternion.clone().invert()), p = camera.projectionMatrix.elements;
    const angle = Math.asin(Math.min(0.98, bm.displayRadius * this.scaleFactor / distance));
    let share = 0;
    if (ahead.z < 0) {
      // Weighed as the sky is (`pictureSamples`): the middle most and the edge not at all. By plain area, the
      // first sliver of a Moon at the edge of a night picture would close the exposure by stops at once.
      const upTo = (v: number) => { const c = Math.max(-1, Math.min(1, v)); return c * (3 - c * c) / 4; };
      const across = (at: number, half: number) => upTo(at + half) - upTo(at - half);
      const size = Math.tan(angle);
      share = Math.PI / 4 * across((p[0] * ahead.x + p[8] * ahead.z) / -ahead.z, p[0] * size) * across((p[5] * ahead.y + p[9] * ahead.z) / -ahead.z, p[5] * size);
    }
    // By night even a sliver counts for stops. So a tenth of its weight in the middle of the picture comes in over half
    // the picture's height before the world itself does, evenly in stops, until more than that is in the picture.
    const pull = new PictureFrame(camera).pull(to.clone().divideScalar(distance), angle);
    if (pull > 0) {
      const whole = Math.PI / 4 * Math.min(1, 1.5 * p[0] * Math.tan(angle)) * Math.min(1, 1.5 * p[5] * Math.tan(angle));
      share = Math.max(share, 1e-10 * (Math.max(1e-10, 0.1 * whole) / 1e-10) ** pull - 1e-10);
    }
    let lit = 0.5 - 0.5 * sunAt.clone().sub(bm.position).normalize().dot(to.normalize());
    if (share > 0) {
      const eye = camera.position, sf = this.scaleFactor, radius = bm.displayRadius * sf;
      for (const other of others) {
        // A smaller disk in front hides its own size of it at most.
        const front = { pos: other.position, radius: other.displayRadius * sf };
        if (other !== bm) share *= 1 - (1 - eclipseVisibilityAt(eye.x, eye.y, eye.z, bm.position, radius, [front])) * Math.min(1, (front.radius * distance / (radius * eye.distanceTo(other.position))) ** 2);
      }
      for (const shade of this._shadowOccluderCache.get(bm.body.name) ?? []) {
        lit *= 1 - (1 - eclipseVisibilityAt(bm.position.x, bm.position.y, bm.position.z, sunAt, this._sunRadiusKm * sf, [shade])) * Math.min(1, (shade.radius / radius) ** 2);
      }
    }
    return { share, lit, up: to.dot(up) };
  }

  /**
   * The ratio the drawing buffer renders at: the browser's current
   * devicePixelRatio, held to the device budget's ratio and buffer-area caps
   * for the canvas's current CSS size (#88). On a desktop, the device's own.
   *
   * Read on every backing-store sync rather than once, so a resize, a rotation
   * or a monitor move is held to the same budget as the first frame was.
   */
  private budgetedPixelRatio(): number {
    const canvas = this.renderer?.domElement;
    const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio;
    const width = canvas?.clientWidth ?? 0, height = canvas?.clientHeight ?? 0;
    const ratio = budgetedPixelRatio(dpr, width, height, this.deviceBudget);
    // Below one buffer pixel per CSS pixel if need be: the alternative is no picture.
    return width * height * ratio * ratio > this.sceneBufferPixels ? Math.sqrt(this.sceneBufferPixels / (width * height)) : ratio;
  }

  /**
   * On-demand globe map loads running or queued (#88). Zero on a desktop,
   * whose maps load with the scene's initial assets.
   */
  get pendingGlobeMapLoads(): number {
    return this.globeTextureLimiter.active + this.globeTextureLimiter.waiting;
  }

  /** A bloom config with the device's resolution scale, unless the caller set one. */
  private bloomConfigFor(config: BloomConfig | undefined): BloomConfig {
    return { resolutionScale: this.deviceBudget.bloomResolutionScale, ...config };
  }

  /**
   * Keep the WebGL backing store at exactly the canvas's device-pixel size, at
   * the browser's current devicePixelRatio (held to the device budget, see
   * `budgetedPixelRatio`). Run every frame and on resize, so a
   * monitor move, zoom or display-scaling change is never missed.
   *
   * Three sizes the buffer `floor(cssSize × dpr)`. At a fractional DPR that is
   * up to a pixel short of the box the browser composites into (1388 for
   * 1111 × 1.25 = 1388.75 → 1389), and the compositor then stretches the whole
   * canvas, smearing every label by up to half a pixel. The buffer is fitted
   * to the device-pixel content box the browser reports instead, or to the
   * rounded product where it reports none.
   */
  private _syncBackingStore(): void {
    if (typeof window === 'undefined') return;
    const { domElement: canvas } = this.renderer;
    // Pixels given up are asked for again when the canvas changes size, but not at every step of a drag.
    const wanted = `${canvas.clientWidth}x${canvas.clientHeight}@${window.devicePixelRatio}`;
    const now = performance.now();
    if (now - this.sceneBufferFailedAt < SCENE_BUFFER_RETRY_MS) {
      if (!this.sceneBuffer.ready) return;
    } else if (this.sceneBufferPixels < Infinity && (wanted !== this.sceneBufferWanted || !this.sceneBuffer.ready)) {
      this.sceneBufferPixels = Infinity;
    }
    if (this.sceneBufferPixels === Infinity) this.sceneBufferWanted = wanted;
    for (let step = 0; ; step++) {
      this.sizeBackingStore();
      // The light buffer has the canvas's size, so when it does not fit, both shrink.
      const last = step === (this.sceneBuffer.keepsLight ? SCENE_BUFFER_LATER_STEPS : SCENE_BUFFER_STEPS);
      if (this.sceneBuffer.fit(canvas.width, canvas.height, last)) return;
      this.sceneBufferFailedAt = now;
      if (last) {
        // Not `ready`: `drawFrame` waits.
        if (!this.sceneBufferWarned) console.warn('[Cosmolabe] No graphics memory left for the picture at any size; trying again every few seconds.');
        this.sceneBufferWarned = true;
        return;
      }
      const { sceneBufferBytes } = this.deviceBudget;
      this.sceneBufferPixels = Math.min(canvas.width * canvas.height * 0.7, sceneBufferBytes / sceneBufferPixelBytes(0));
    }
  }

  private sizeBackingStore(): void {
    const dpr = this.budgetedPixelRatio();
    if (dpr !== this.renderer.getPixelRatio()) this.renderer.setPixelRatio(dpr);
    const pr = this.renderer.getPixelRatio();
    const canvas = this.renderer.domElement;
    const observed = this._devicePixelBox;
    // A frame can resize before ResizeObserver delivers the new measurement.
    // Even a one-pixel-old box passes the DPR tolerance below, so only use an
    // observation made for the current CSS size and DPR.
    const box = observed?.cssWidth === canvas.clientWidth
      && observed.cssHeight === canvas.clientHeight && observed.dpr === pr
      ? observed.pixels : null;
    // Emulated DPRs (devtools, CDP) report the box in CSS pixels; trust it only
    // when it agrees with the DPR.
    const fit = (reported: number | undefined, css: number) =>
      reported !== undefined && Math.abs(reported - css * pr) < 1.5 ? reported : Math.round(css * pr);
    const width = fit(box?.inlineSize, canvas.clientWidth);
    const height = fit(box?.blockSize, canvas.clientHeight);
    if (width >= 1 && height >= 1 && (width !== canvas.width || height !== canvas.height)) {
      // The quarter pixel keeps three's floor()/round() of size × ratio on
      // `width` despite floating-point error. Leaves the CSS size alone.
      this.renderer.setDrawingBufferSize((width + 0.25) / pr, (height + 0.25) / pr, pr);
    }
    this.bloomEffect?.setSize(); // no-op unless the buffer changed
  }

  /**
   * How bright scene light is shown (see `SolarExposurePolicy`): `automatic`,
   * the default, metered at each view's camera, plus any `compensation` in stops; `normalized`, always the same;
   * or `fixed-reference` with one multiplier for surfaces, sky, Sun and stars. Applies to the main and instrument views from the next
   * frame. Annotations and photographs displayed as-is never change.
   */
  setSolarExposurePolicy(policy: SolarExposurePolicy): void {
    // Validate before mutating, so a bad external configuration cannot poison a frame.
    this.solarExposure = resolveSolarExposure(policy);
    this._shownStops.main = this._shownStops.instrument = this.solarExposure.stops;
    this.renderer.toneMappingExposure = this.solarExposure.multiplier;
  }

  /** The exposure contract of a view's last frame, for screenshots and exports. */
  getSolarExposureMetadata(view: 'main' | 'instrument' = 'main'): ReturnType<typeof solarExposureMetadata> {
    const { policy, multiplier, compensation } = this.solarExposure;
    return solarExposureMetadata(policy === 'fixed-reference' ? { mode: policy, multiplier } : policy === 'automatic' ? { mode: policy, compensation } : { mode: policy }, this._shownStops[view], !this.starsArePhysical);
  }

  /**
   * Draw the stars brighter than they are, the same at every exposure, in the main and
   * instrument views: for finding constellations, not for what a camera would see. Off by
   * default. The air still dims them, but they also show in a daytime sky.
   */
  get enhancedStars(): boolean { return this._enhancedStars; }
  set enhancedStars(on: boolean) { this._enhancedStars = on; }
  private _enhancedStars = false;

  /**
   * Whether stars have their true flux. Only an exposure that suits a dark sky can show that: one that is metered, or
   * chosen in stops. `normalized`, the `shadow` and `flood` lighting modes and a scene without a Sun are exposed as
   * for sunlit ground, where true stars would vanish, so enhanced ones are drawn there, faded by a daytime sky.
   */
  get starsArePhysical(): boolean {
    const { policy } = this.solarExposure;
    return !this._enhancedStars && (policy === 'fixed-reference' || policy === 'automatic' && this._lightingMode === 'natural' && this.bodyMeshes.has('Sun'));
  }

  /** Sunlight per body: 1 everywhere in `automatic` and `normalized`, (1 AU / d)² in `fixed-reference`. */
  private updateSolarIlluminance(): void {
    const sun = this.bodyMeshes.get('Sun');
    const { policy } = this.solarExposure;
    const at = (position: THREE.Vector3) => sun ? solarIlluminance(policy, position.distanceTo(sun.position) / this.scaleFactor) : 1;
    for (const bm of this.bodyMeshes.values()) if (bm !== sun) bm.setSolarIlluminance(at(bm.position));
    for (const [, { ring, parentName }] of this.ringMeshes) {
      const parent = this.bodyMeshes.get(parentName);
      if (parent) ring.setSolarIlluminance(at(parent.position));
    }
  }

  private bloomWanted = false;

  /**
   * What the optical passes really do, whatever was asked for. `unsupported`: the
   * device cannot draw to half floats. `memory`: their targets do not fit at this
   * size. The Sun itself is always drawn; without its optical core (`sun` not
   * `on`) a distant one is a plain dot.
   */
  get opticalEffects(): { bloom: OpticalEffectState; glare: OpticalEffectState; sun: OpticalEffectState; atmospheres: OpticalEffectState } {
    if (!this.sceneBuffer.canDrawHalfFloat) {
      const asked = this.bloomWanted ? 'unsupported' : 'off';
      return { bloom: asked, glare: asked, sun: 'unsupported', atmospheres: 'unsupported' };
    }
    const enabled = this.bloomEffect?.enabled === true, sun = this.solarOpticsFailedAt > -Infinity ? 'memory' : 'on';
    return {
      bloom: !enabled ? 'off' : this.bloomEffect!.outOfMemory ? 'memory' : 'on',
      glare: !enabled ? 'off' : sun === 'memory' || this.sunGlareEffect?.haloOutOfMemory ? 'memory' : 'on',
      sun, atmospheres: 'on',
    };
  }

  /** The Sun's optical pass, or null while this device has no half floats or no memory for it. */
  private solarOptics(): SunGlareEffect | null {
    if (this.sunGlareEffect || !this.sceneBuffer.canDrawHalfFloat) return this.sunGlareEffect;
    const now = performance.now();
    if (now - this.solarOpticsFailedAt < SCENE_BUFFER_RETRY_MS) return null;
    const effect = new SunGlareEffect(this.renderer);
    if (!effect.usable) {
      effect.dispose();
      this.solarOpticsFailedAt = now;
      return null;
    }
    this.solarOpticsFailedAt = -Infinity;
    return this.sunGlareEffect = effect;
  }
  private solarOpticsFailedAt = -Infinity;

  /** Get the bloom effect (null when disabled, or on a device that cannot draw it; see `opticalEffects`). */
  getBloomEffect(): BloomEffect | null {
    return this.bloomEffect;
  }

  /**
   * Toggle or update the bloom / Sun glare effect at runtime.
   * Pass `{ enabled: true }` to lazily construct it on first call.
   */
  setBloom(config: BloomConfig): void {
    if (config.enabled !== undefined) this.bloomWanted = config.enabled;
    if (config.enabled === false) this.sunGlareEffect?.releaseHaloTargets();
    if (config.enabled) {
      // What did not fit may fit now.
      if (this.sunGlareEffect?.haloOutOfMemory) this.sunGlareEffect.releaseHaloTargets();
      this.bloomEffect?.retry();
      this.solarOpticsFailedAt = -Infinity;
    }
    if (config.enabled && !this.bloomEffect) {
      if (!this.sceneBuffer.canDrawHalfFloat) return; // `opticalEffects` says so.
      const canvas = this.renderer.domElement;
      this.bloomEffect = new BloomEffect(
        this.renderer, this.scene, this.camera,
        canvas.clientWidth, canvas.clientHeight,
        this.bloomConfigFor(config),
      );
      return;
    }
    this.bloomEffect?.setConfig(config);
  }

  getBodyMesh(name: string): BodyMesh | undefined {
    return this.bodyMeshes.get(name);
  }

  /**
   * Height (km above the datum, along the geodetic normal) of the surface
   * actually drawn at each position: the globe's facets or the resident
   * terrain tiles, whichever is visible. Geographic vectors drape on those same
   * triangles, and a geodetic position is the same latitude/longitude anywhere
   * along its normal, so an overlay placed at this height sits exactly on the
   * drawn feature, even where a coarse globe mesh lies below the ellipsoid.
   * Null where nothing drawn is hit. Surface tile overlays are not consulted.
   */
  renderedSurfaceHeightsKm(bodyName: string, positions: readonly BodyFixedPosition[], datum: TerrainDatum): (number | null)[] {
    const bm = this.bodyMeshes.get(bodyName);
    if (!bm?.visible) return positions.map(() => null);
    const targets: THREE.Object3D[] = [];
    if (bm.mesh.visible) targets.push(bm.mesh);
    if (bm.terrainTileGroup?.visible) targets.push(bm.terrainTileGroup);
    const rotation = bm.bodyToWorldQuaternion(new THREE.Quaternion());
    const toWorld = new THREE.Matrix4().compose(bm.position, rotation, new THREE.Vector3().setScalar(this.scaleFactor));
    const shape = datum.referenceShape;
    // From above any relief (Olympus Mons is ~22 km) down the normal, to well below the datum.
    const aboveKm = 40 + 0.01 * (shape.kind === 'sphere' ? shape.radiusKm : shape.radiiKm[0]);
    const ray = new THREE.Raycaster();
    const origin = new THREE.Vector3(), direction = new THREE.Vector3();
    const visible = (hit: THREE.Intersection) => {
      for (let object: THREE.Object3D | null = hit.object; object; object = object.parent) if (!object.visible) return false;
      return true;
    };
    return positions.map((position) => {
      const top = geodeticToBodyFixed({ ...position, heightKm: aboveKm }, datum);
      const ground = geodeticToBodyFixed({ ...position, heightKm: 0 }, datum);
      origin.set(top.xKm, top.yKm, top.zKm).applyMatrix4(toWorld);
      direction.set(ground.xKm, ground.yKm, ground.zKm).applyMatrix4(toWorld).sub(origin).normalize();
      ray.set(origin, direction);
      ray.far = 2 * aboveKm * this.scaleFactor;
      const hit = ray.intersectObjects(targets, true).find(visible);
      return hit ? aboveKm - hit.distance / this.scaleFactor : null;
    });
  }

  /**
   * Canvas CSS-pixel positions of geodetic points on a body, for host overlays
   * such as a selected feature's callout, labels or edit handles. A 2D
   * position sits on the datum (height 0), or on the resident CPU terrain
   * sample when `sampleTerrain` is set and that terrain shares the datum's
   * reference shape.
   *
   * `inFront` is false behind the camera's near plane. `facing` is false where
   * the body hides the point: cheaply, when the line from the camera passes
   * through a sphere safely inside the body (so a point higher than a low
   * camera, on a crater rim or a slope, is never rejected); and with
   * `occlusion`, when that line first meets the surface actually drawn (globe
   * facets or terrain tiles). Use `occlusion` for the few overlays shown, not
   * for choosing among many candidates. Null for a body that is not drawn.
   */
  projectGeographicPositions(
    bodyName: string, positions: readonly BodyFixedPosition[], datum: TerrainDatum, options: { sampleTerrain?: boolean; occlusion?: boolean } = {},
  ): { x: number; y: number; facing: boolean; inFront: boolean }[] | null {
    const bm = this.bodyMeshes.get(bodyName);
    if (!bm?.visible) return null;
    const canvas = this.renderer.domElement;
    const rotation = bm.bodyToWorldQuaternion(new THREE.Quaternion());
    const toWorld = new THREE.Matrix4().compose(bm.position, rotation, new THREE.Vector3().setScalar(this.scaleFactor));
    const toView = this.camera.matrixWorldInverse;
    const terrain = options.sampleTerrain ? bm.terrainDatum : null;
    const sameShape = terrain && JSON.stringify(terrain.referenceShape) === JSON.stringify(datum.referenceShape);
    const shape = datum.referenceShape;
    // Below any drawn surface: the lowest radius less 1% (Hellas is ~8 km deep on Mars, ~0.25%).
    const inner = 0.99 * (shape.kind === 'sphere' ? shape.radiusKm : Math.min(...shape.radiiKm)) * this.scaleFactor;
    const center = bm.position, eye = this.camera.position;
    const surfaces = options.occlusion ? this.drawnSurfaceMeshes(bm) : [];
    const world = new THREE.Vector3(), view = new THREE.Vector3(), toPoint = new THREE.Vector3(), normal = new THREE.Vector3(), ray = new THREE.Ray();
    const above = new THREE.Ray();
    const near = (this.camera as THREE.PerspectiveCamera).near ?? 0;
    return positions.map((position) => {
      const heightKm = position.heightKm ?? (sameShape ? bm.sampleTerrain(position.latDeg, position.lonDeg)?.elevationKm : undefined) ?? 0;
      const p = geodeticToBodyFixed({ ...position, heightKm }, datum);
      world.set(p.xKm, p.yKm, p.zKm).applyMatrix4(toWorld);
      toPoint.copy(world).sub(eye);
      const distance = toPoint.length();
      ray.set(eye, toPoint.divideScalar(distance || 1));
      let facing = !segmentHitsSphere(ray, distance, center, inner);
      if (facing && surfaces.length) {
        // Stop just short of the point, which lies on the drawn surface itself:
        // by the height tolerance along the normal, however far away it is.
        const lat = position.latDeg * Math.PI / 180, lon = position.lonDeg * Math.PI / 180;
        normal.set(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)).applyQuaternion(rotation);
        const sine = Math.max(Math.abs(normal.dot(ray.direction)), OVERLAY_MIN_GRAZING_SINE);
        const far = Math.max(0, distance - OVERLAY_HEIGHT_TOLERANCE_KM * this.scaleFactor / sine);
        facing = !surfaces.some((mesh) => {
          if (!tileFade(mesh.material)) return this.overlayOcclusion.intersects(mesh, ray, far);
          above.origin.copy(world).addScaledVector(normal, OVERLAY_FADING_PROBE_KM * this.scaleFactor); above.direction.copy(normal).negate();
          const t = this.overlayOcclusion.firstHit(mesh, above, 2 * OVERLAY_FADING_PROBE_KM * this.scaleFactor);
          const disagreement = t === null ? 0 : Math.abs(OVERLAY_FADING_PROBE_KM * this.scaleFactor - t);
          return this.overlayOcclusion.intersects(mesh, ray, Math.max(0, far - 2 * disagreement / sine));
        });
      }
      const inFront = view.copy(world).applyMatrix4(toView).z < -near;
      world.project(this.camera);
      return { x: (world.x + 1) / 2 * canvas.clientWidth, y: (1 - world.y) / 2 * canvas.clientHeight, facing, inFront };
    });
  }

  /**
   * Identifies the surface a body is drawn with now: which globe and terrain
   * tile meshes are visible. It changes when terrain refines or retires tiles
   * (or a fade ends), so callers caching drawn-surface heights
   * (`renderedSurfaceHeightsKm`) know to sample again. Computed at most once
   * per rendered frame. Null for a body that is not drawn.
   */
  drawnSurfaceKey(bodyName: string): string | null {
    const bm = this.bodyMeshes.get(bodyName);
    if (!bm?.visible) return null;
    const frame = this.renderer.info.render.frame;
    const cached = this._surfaceKeys.get(bodyName);
    if (cached && cached.frame === frame) return cached.key;
    let count = 0, sum = 0, mix = 0;
    for (const mesh of this.drawnSurfaceMeshes(bm)) { count++; sum += mesh.id; mix = (mix * 31 + mesh.id) >>> 0; }
    const key = `${count}:${sum}:${mix}`;
    this._surfaceKeys.set(bodyName, { frame, key });
    return key;
  }
  private readonly _surfaceKeys = new Map<string, { frame: number; key: string }>();

  /** The meshes of a body's surface as drawn this frame: globe facets and visible terrain tiles. */
  private drawnSurfaceMeshes(bm: BodyMesh): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    const roots = [bm.mesh, bm.terrainTileGroup].filter((o): o is THREE.Object3D => !!o && o.visible);
    for (const root of roots) root.traverseVisible((o) => { if (o instanceof THREE.Mesh && o.geometry instanceof THREE.BufferGeometry) meshes.push(o); });
    return meshes;
  }

  /** Show or clear the selected event's observer/occulter/background geometry. */
  setOccultationGeometry(
    event: {
      observer: string;
      front: string;
      back: string;
      state?: string;
      startEt: number;
      endEt: number;
    } | null,
  ): boolean {
    if (this._occultationGeometry) {
      this.scene.remove(this._occultationGeometry);
      this._occultationGeometry.dispose();
      this._occultationGeometry = null;
    }
    if (!event) return true;

    const observer = this.bodyMeshes.get(event.observer);
    const front = this.bodyMeshes.get(event.front);
    const back = this.bodyMeshes.get(event.back);
    if (!observer || !front || !back) return false;
    this._occultationGeometry = new OccultationGeometry({
      observer,
      front,
      back,
      state: event.state,
      startEt: event.startEt,
      endEt: event.endEt,
    });
    this.scene.add(this._occultationGeometry);
    return true;
  }

  /**
   * Names of the bodies that actually have a mesh in this scene.
   *
   * Not the same list as `universe.getAllBodies()`, and the difference is the
   * point: `buildScene` gives some catalog items no `BodyMesh` at all — a
   * `Rings` body is drawn as its parent's ring and skipped here, and
   * `cassini-soi` ships one ("Saturn Rings"). Anything that resolves a name for
   * picking, tracking or visibility has to ask this list rather than the
   * universe's, or it will offer a name that every one of those operations then
   * refuses.
   */
  getBodyNames(): string[] {
    return [...this.bodyMeshes.keys()];
  }

  /**
   * Go to a registered viewpoint by name: track its body, move the camera, and
   * — when the viewpoint carries an `epoch` (a catalog Viewpoint's `time`) —
   * seek the clock to that moment. Returns false if no viewpoint by that name.
   */
  applyNamedViewpoint(name: string, opts: ApplyViewpointOptions = {}): boolean {
    return applyNamedViewpoint(this, name, opts);
  }

  /**
   * Register the universe's catalog viewpoints with the camera controller.
   * Each is re-resolved when applied — at its own epoch, or at the current
   * time when it names none — so relationships such as "over Jezero" or
   * "behind Rosetta, looking at Mars" hold whenever they are chosen.
   */
  addCatalogViewpoints(): void {
    for (const def of this.universe.viewpoints) {
      this.cameraController.addViewpoint(
        cameraViewpointFromDefinition(this.universe, def, this.scaleFactor, this.universe.time),
      );
    }
  }

  getTrajectoryLine(name: string): TrajectoryLine | undefined {
    return this.trajectoryLines.get(name);
  }

  /**
   * Replace the enabled event results drawn on their explanatory trajectory arcs.
   * `selectedAnnotation` is the selected event's persistent callout: newline-
   * separated lines, title first (at most three lines). Empty shows none.
   */
  setEventResults(
    events: readonly GeometryEvent[],
    selected: Pick<GeometryEvent, 'id' | 'queryId'> | null = null,
    selectedAnnotation = '',
  ): void {
    this.lastEventResults = [events, selected, selectedAnnotation];
    this._eventObservedEt = null;
    this._selectedEvent = selected;
    this._selectedEventAnnotation = selected ? selectedAnnotation : '';
    for (const { markers } of this.eventMarkerGroups.values()) {
      markers.removeFromParent();
      markers.dispose();
    }
    this.eventMarkerGroups.clear();
    for (const line of this.trajectoryLines.values()) {
      line.clearColorSegments();
      line.setLeadRequest(UniverseRenderer.EVENT_PREVIEW_LEAD, null);
      line.setLeadRequest(UniverseRenderer.EVENT_SELECTION_LEAD, null);
    }

    const linesForBody = (name: string): Array<[string, TrajectoryLine]> =>
      [...this.trajectoryLines].filter(([key]) => key === name || key.startsWith(`${name}__arc`));
    type Piece = { event: GeometryEvent; start: number; end: number };
    const grouped = new Map<string, { body: Body; line: TrajectoryLine; pieces: Piece[] }>();

    for (const event of events) {
      const focus = focusForEvent(event);
      const candidates = focus.bodies.flatMap((name) => {
        const body = this.universe.getBody(name);
        return body && linesForBody(name).length > 0 ? [body] : [];
      });
      const body = selectEventTrajectoryBody(candidates, focus.primary);
      if (!body) continue;

      for (const piece of eventPiecesOnLines(event, linesForBody(body.name))) {
        const bucket = grouped.get(piece.key) ?? { body, line: piece.line, pieces: [] };
        bucket.pieces.push({ event, start: piece.start, end: piece.end });
        grouped.set(piece.key, bucket);
      }
    }

    for (const [lineKey, { body, line, pieces }] of grouped) {
      const lineEvents = pieces.map(({ event }) => event);
      // Span strokes retrace this line's drawn vertices — trail, live head
      // sample, and future lead — so they reach the body while the event is
      // underway and follow the lead when it is still ahead.
      const markers = new EventMarkers(body, { sampleAvailable: t => line.sampleAvailableAt(t), depthTest: this.trajectoryPlotFrames.has(line), path: () => line.drawnPath(),
        transform: () => this.trajectoryPlotFrames.has(line) ? line.matrixWorld : undefined });
      markers.setMarkers(pieces.map(({ event, start, end }) => ({
        id: event.id,
        queryId: event.queryId,
        kind: event.kind,
        label: event.label,
        glyph: 'diamond',
        color: eventMarkerColor(event.kind, event.state),
        temporality: event.temporality,
        startEt: eventStart(event),
        endEt: eventEnd(event),
        pieceStartEt: start,
        pieceEndEt: end,
        selected: selected?.id === event.id && selected.queryId === event.queryId,
      })));
      markers.setPreview(this._eventPreview);
      markers.layers.set(OVERLAY_LAYER);
      markers.traverse((child) => child.layers.set(OVERLAY_LAYER));
      // The span strokes are depth-tested with the trail they emphasize.
      for (const stroke of [markers.spanEmphasis, markers.spanPreview]) {
        stroke.layers.set(OVERLAY_LAYER);
        this.scene.add(stroke);
      }
      markers.visible = this.bodyMeshes.get(body.name)?.visible ?? true;
      this.eventMarkerGroups.set(lineKey, { markers, line, events: lineEvents });
      (this.trajectoryPlotFrames.has(line) ? this.scene : this._markerScene).add(markers);
    }
    this.refreshEventLineColors();
  }

  private viewObservationSignature(): string {
    return [...this.camera.position.toArray(), ...this.camera.quaternion.toArray(), ...this.camera.projectionMatrix.elements,
      this.renderer.domElement.clientWidth, this.renderer.domElement.clientHeight, !!this.instrumentView?.fullScreen].join(',');
  }

  /** Native event draw state at the reported epoch and current camera/viewport.
   * A clock tick alone does not erase the preceding frame; strict consumers
   * still compare observedEt with their requested epoch. */
  getEventVisualization() {
    const selected = this._selectedEvent;
    let markerGroups = 0, visibleGlyphs = 0, visibleSpans = 0;
    if (selected) for (const group of this.eventMarkerGroups.values()) {
      if (!group.events.some(e => e.id === selected.id && e.queryId === selected.queryId)) continue;
      markerGroups++;
      const visible = group.markers.visibilityFor(selected.id, selected.queryId);
      visibleGlyphs += visible.glyphs; visibleSpans += visible.spans;
    }
    const observedEt = this._eventObservedView === this.viewObservationSignature() && !this.instrumentView?.fullScreen ? this._eventObservedEt : null;
    return { observedEt, selected: selected ? { query: selected.queryId, id: selected.id } : null,
      markerGroups, visibleGlyphs: observedEt === null ? 0 : visibleGlyphs, visibleSpans: observedEt === null ? 0 : visibleSpans,
      occultationVisible: observedEt !== null && !!this._occultationGeometry?.visible };
  }

  /**
   * Preview never seeks time or changes the committed event selection.
   * `annotation` is the transient callout copy (newline-separated, title first);
   * `boundary` attaches it to that interval cap instead of the event point.
   */
  setEventPreview(preview: { id: string; queryId: string } | null, annotation = '', boundary?: 'start' | 'end'): void {
    const sameEvent = this._eventPreview?.id === preview?.id && this._eventPreview?.queryId === preview?.queryId;
    if (sameEvent &&
      this._eventPreviewAnnotation === annotation && this._eventPreviewBoundary === boundary) return;
    this._eventPreview = preview;
    this._eventPreviewBoundary = boundary;
    this._eventPreviewAnnotation = preview ? annotation : '';
    if (!sameEvent) {
      for (const { markers } of this.eventMarkerGroups.values()) markers.setPreview(preview);
      this.refreshEventLineColors();
    }
  }

  /** Lead request keys owned by event preview and selection. */
  static readonly EVENT_PREVIEW_LEAD = 'event-preview';
  static readonly EVENT_SELECTION_LEAD = 'event-selection';

  /**
   * Colors event spans on their lines, and asks those same lines for enough
   * future path to place the previewed and selected events (#105). Doing it
   * here, where preview and selection already land from every surface — the
   * list, the timeline, 3D marker hover — keeps one interaction state, and
   * puts the lead on exactly the line the event's markers are drawn on.
   */
  private refreshEventLineColors(): void {
    const contextActive = this._eventPreview !== null || this._selectedEvent !== null;
    const groups = [...this.eventMarkerGroups.values()];
    const requestFor = (line: TrajectoryLine, ref: Pick<GeometryEvent, 'id' | 'queryId'> | null): LeadRequest | null => {
      if (!ref) return null;
      const own = groups.find((group) => group.line === line);
      const request = eventLeadRequest(own?.events ?? [], ref, line.timeBounds());
      if (request) return request;
      // A distant event can be on another composite arc. Give the current
      // arc of that same body a short stub without drawing intervening arcs.
      const owner = groups.find((group) =>
        group.line.body.name === line.body.name && group.events.some((event) => event.id === ref.id && event.queryId === ref.queryId));
      const context = eventLeadRequest(owner?.events ?? [], ref);
      return context ? { ...context, policy: { ...EVENT_LEAD_POLICY, maxContinuous: 0 } } : null;
    };
    for (const line of this.trajectoryLines.values()) {
      line.setEventContext(contextActive);
      line.setLeadRequest(UniverseRenderer.EVENT_PREVIEW_LEAD, requestFor(line, this._eventPreview));
      line.setLeadRequest(UniverseRenderer.EVENT_SELECTION_LEAD, requestFor(line, this._selectedEvent));
    }
    for (const { line, markers, events } of this.eventMarkerGroups.values()) {
      markers.setContextActive(contextActive);
      const intervals = events.filter((event) => event.temporality === 'interval');
      intervals.sort((a, b) => {
        const rank = (event: GeometryEvent) =>
          this._eventPreview?.id === event.id && this._eventPreview.queryId === event.queryId ? 2 :
            this._selectedEvent?.id === event.id && this._selectedEvent.queryId === event.queryId ? 1 : 0;
        return rank(b) - rank(a);
      });
      // On the 1px trail, hierarchy is carried by intensity: an ordinary span
      // is its semantic color, a previewed one lifts toward white, and the
      // selected one is gold, lifted over the trail's rest opacity. The
      // selected span also gets a slightly wider stroke (EventMarkers
      // .spanEmphasis) so cap → span → glyph → cap reads as one object.
      line.setColorSegments(intervals.map((event) => {
        const selected = this._selectedEvent?.id === event.id && this._selectedEvent.queryId === event.queryId;
        const preview = this._eventPreview?.id === event.id && this._eventPreview.queryId === event.queryId;
        return {
          startEt: eventStart(event), endEt: eventEnd(event),
          color: selected ? 0xffc857
            : preview ? new THREE.Color(eventMarkerColor(event.kind, event.state)).lerp(new THREE.Color(0xffffff), 0.28)
              : eventMarkerColor(event.kind, event.state),
          intensity: selected ? 1.45 : preview ? 1.2 : 1,
          future: selected || preview,
        };
      }));
    }
  }

  /**
   * Host UI that covers parts of the canvas (floating panels, docks), in
   * canvas CSS pixels. Scene annotations such as event callouts avoid these
   * areas. Called while an annotation is visible; the host may cache.
   */
  setScreenOccluders(provider: (() => readonly ScreenRect[]) | null): void {
    this._screenOccluders = provider;
  }

  /**
   * One callout at a time: the hovered feature's, else the selected event's.
   * Hovering the selected event's point shows its (fuller) selection copy.
   */
  private updateEventAnnotation(): void {
    const width = this.renderer.domElement.clientWidth;
    const height = this.renderer.domElement.clientHeight;
    const selectedKey = this._selectedEvent;
    const isSelected = (target: { id: string; queryId: string }) =>
      selectedKey?.id === target.id && selectedKey.queryId === target.queryId;
    // Candidates in priority order. A preview whose anchor is off-trail or
    // hidden (the pointer rests where the event used to be) yields to the
    // selection rather than blanking it.
    const candidates: Array<{
      target: { id: string; queryId: string }; boundary?: 'start' | 'end'; hitEt?: number; text: string;
    }> = [];
    if (this._eventPreview && this._eventPreviewAnnotation) {
      const boundary = this._eventPreviewBoundary;
      const useSelectionCopy = !boundary && isSelected(this._eventPreview) && this._selectedEventAnnotation;
      // A span hovered in the scene anchors where the pointer is on it, not
      // at the interval's midpoint (which may be far away or off the trail).
      const hit = this._sceneEventHit;
      const hitEt = !boundary && hit && hit.id === this._eventPreview.id && hit.queryId === this._eventPreview.queryId
        ? hit.et : undefined;
      candidates.push({
        target: this._eventPreview,
        boundary,
        hitEt,
        text: useSelectionCopy ? this._selectedEventAnnotation : this._eventPreviewAnnotation,
      });
    }
    if (selectedKey && this._selectedEventAnnotation) {
      candidates.push({ target: selectedKey, text: this._selectedEventAnnotation });
    }

    for (const { target, boundary, hitEt, text } of candidates) {
      // An interval split across arcs lives in several groups; the first
      // with a usable anchor (the hit point, the cap, or the midpoint piece)
      // hosts the callout.
      // The midpoint-owning piece is preferred; if it has no usable anchor
      // (its arc is not drawn yet), a visible piece's cap or span stands in.
      let placement: EventMarkerPlacement | undefined;
      let event: GeometryEvent | undefined;
      const p = new THREE.Vector3();
      for (const fallback of hitEt === undefined && !boundary ? [false, true] : [false]) {
        for (const group of this.eventMarkerGroups.values()) {
          if (!group.markers.visible) continue;
          const found = group.events.find((item) => item.id === target.id && item.queryId === target.queryId);
          if (!found) continue;
          const anchor = hitEt !== undefined
            ? group.markers.anchorAt(target.id, target.queryId, hitEt)
            : group.markers.anchorFor(target.id, target.queryId, boundary, fallback);
          if (!anchor || this.eventAnchorOpacity(anchor) <= 0.15) continue;
          p.copy(anchor).project(this.camera);
          // Off-screen anchors get no callout (it would point at nothing); an
          // off-screen preview yields to an on-screen selection.
          if (p.z < -1 || p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) continue;
          placement = group;
          event = found;
          break;
        }
        if (placement) break;
      }
      if (!placement || !event) continue;

      const selected = isSelected(target);
      this._eventCallout.setContent({
        lines: text.split('\n').filter((line) => line.length > 0).slice(0, 3),
        color: selected ? '#ffc857' : `#${new THREE.Color(eventMarkerColor(event.kind, event.state)).getHexString()}`,
        tone: selected ? 'selected' : 'preview',
        feature: boundary && placement.markers.layoutFor(target.id, target.queryId) !== 'point' ? 'boundary' : 'point',
      });
      const box = this._eventCallout.update(
        { x: (p.x + 1) * width / 2, y: (1 - p.y) * height / 2 },
        { width, height },
        this.eventCalloutObstacles(placement.line, width, height,
          placement.markers.visibleSpanPoints(target.id, target.queryId)),
      );
      // The active annotation outranks every label: ordinary labels under it
      // fade, pinned ones step aside (LabelManager collision pass).
      this.eventCalloutRect = box;
      this.applyReservedRects();
      return;
    }
    if (candidates.length === 0) this._eventCallout.setContent(null);
    this._eventCallout.hide();
    this.eventCalloutRect = null;
    this.applyReservedRects();
  }

  /** What a callout should avoid: drawn labels, the owning path, and body discs. */
  private eventCalloutObstacles(
    line: TrajectoryLine,
    width: number,
    height: number,
    span: readonly THREE.Vector3[] = [],
  ): CalloutObstacles {
    const rects: Array<ScreenRect & { weight?: number }> = (this.labelManager?.getScreenRects() ?? [])
      .map((rect) => ({ ...rect, weight: rect.pinned ? 3 : 1 }));

    rects.push(...this.spatialCalloutRects.map(rect => ({ ...rect, weight: 3 })));
    rects.push(...this.probeCalloutRects.map(rect => ({ ...rect, weight: 3 })));
    const path: number[] = [];
    const point = new THREE.Vector3();
    // The annotated interval itself matters most; weight it by listing it twice.
    for (let pass = 0; pass < 2 && span.length > 1; pass++) {
      for (const p of span) {
        point.copy(p).project(this.camera);
        if (point.z < -1 || point.z > 1) path.push(NaN, NaN);
        else path.push((point.x + 1) * width / 2, (1 - point.y) * height / 2);
      }
      path.push(NaN, NaN);
    }

    // Adaptive trail sampling is densest where the path bends, so chords of a
    // strided walk can cut far from the drawn curve; keep it near full rate.
    line.updateMatrixWorld();
    // The whole drawn path: the trail and any future lead.
    for (const { positions, count } of line.drawnPath()) {
      const stride = Math.max(1, Math.ceil(count / 12000));
      for (let i = 0; i < count; i = Math.min(i + stride, i === count - 1 ? count : count - 1)) {
        // Strided chords plus the newest vertex, which is where the craft is.
        point.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2])
          .applyMatrix4(line.matrixWorld).project(this.camera);
        if (point.z < -1 || point.z > 1) {
          path.push(NaN, NaN);
          continue;
        }
        path.push((point.x + 1) * width / 2, (1 - point.y) * height / 2);
      }
      // Runs are separate strokes; never join one's end to the next's start.
      path.push(NaN, NaN);
    }

    const discs: Array<{ x: number; y: number; r: number }> = [];
    const focalLengthPx = height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.visible || !(bm.mesh.visible || bm.isModelVisible || bm.visibleDskProxy || bm.hasSurfaceTiles)) continue;
      const distance = bm.position.distanceTo(this.camera.position);
      if (!(distance > 0)) continue;
      const r = bm.displayRadius * this.scaleFactor * focalLengthPx / distance;
      if (r < 3) continue;
      point.copy(bm.position).project(this.camera);
      if (point.z < -1 || point.z > 1) continue;
      discs.push({ x: (point.x + 1) * width / 2, y: (1 - point.y) * height / 2, r });
    }
    return { rects, path, discs, blockers: this._screenOccluders?.() ?? [] };
  }

  /** Shared label/body/host obstacles for relationship callouts. */
  private spatialCalloutObstacles(): CalloutObstacles {
    const width = this.renderer.domElement.clientWidth;
    const height = this.renderer.domElement.clientHeight;
    const rects: Array<ScreenRect & { weight?: number }> = (this.labelManager?.getScreenRects() ?? [])
      .map((rect) => ({ ...rect, weight: rect.pinned ? 3 : 1 }));
    rects.push(...this.probeCalloutRects.map(rect => ({ ...rect, weight: 3 })));
    const discs: Array<{ x: number; y: number; r: number }> = [];
    const point = new THREE.Vector3();
    const focalLengthPx = height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.visible || !(bm.mesh.visible || bm.isModelVisible || bm.visibleDskProxy || bm.hasSurfaceTiles)) continue;
      const distance = bm.position.distanceTo(this.camera.position);
      if (!(distance > 0)) continue;
      const r = bm.displayRadius * this.scaleFactor * focalLengthPx / distance;
      point.copy(bm.position).project(this.camera);
      if (r >= 3 && point.z >= -1 && point.z <= 1) {
        discs.push({ x: (point.x + 1) * width / 2, y: (1 - point.y) * height / 2, r });
      }
    }
    return { rects, path: [], discs, blockers: this._screenOccluders?.() ?? [] };
  }

  /** Match the whole-glyph limb fade for annotation and picking. */
  private eventAnchorOpacity(anchor: THREE.Vector3): number {
    const height = this.renderer.domElement.clientHeight;
    const focalLengthPx = height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
    let opacity = 1;
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.visible || !(bm.mesh.visible || bm.isModelVisible || bm.visibleDskProxy || bm.hasSurfaceTiles)) continue;
      const dskHidden = bm.dskOccludes(this.camera.position, anchor);
      if (dskHidden !== null) {
        if (dskHidden) return 0;
        continue;
      }
      const radius = bm.displayRadius * this.scaleFactor;
      opacity = Math.min(opacity, eventAnchorOpacityAtSphere(
        anchor, this.camera.position, bm.position, radius, focalLengthPx,
      ));
      if (opacity === 0) break;
    }
    return opacity;
  }

  /** One catalog sensor by name. */
  getSensorFrustum(name: string): SensorFrustum | undefined {
    return this.sensorFrustums.get(name);
  }

  /** Get all sensor frustum names (for UI instrument selection). */
  getSensorNames(): string[] {
    return [...this.sensorFrustums.keys()];
  }

  /**
   * Show/hide the instrument view. Pass a sensor name to activate, or null to
   * deactivate. Where the feed is presented is a separate concern — see
   * `setInstrumentViewSurface` — so a script switching sensors never takes the
   * feed out of a host's window.
   */
  setInstrumentView(sensorName: string | null, options?: InstrumentViewOptions): void {
    if (sensorName !== this.instrumentComparison?.sensor) this.instrumentComparison = null;
    if (this.frozenCamera) {
      this.camera.copy(this.frozenCamera.restore, false);
      // The canvas may have been resized while the detector had the camera.
      const size = this.renderer.getSize(new THREE.Vector2());
      this.camera.aspect = size.x / size.y;
      this.camera.updateProjectionMatrix();
    }
    this.frozenCamera = null;
    // An explicit choice replaces whatever the Instrument camera mode activated.
    this.instrumentModeSensor = null;
    this.instrumentObservedEt = null;
    this.instrumentImageCenterBody = null;
    this.instrumentImageCenterUnavailable = false;
    this.instrumentSunElevationDeg = null;
    this.instrumentObservedPointing = 'none';
    this.instrumentObservedUnavailable = null;
    this.instrumentRenderError = null;
    if (options?.surface !== undefined) this.setInstrumentViewSurface(options.surface);
    if (sensorName == null) {
      if (!this.instrumentView?.active) return;
      this.instrumentView.setSensor(null);
      this.events.emit('instrument:sensor', { sensor: null });
      return;
    }
    if (this.activateInstrument(sensorName, options)) {
      this.events.emit('instrument:sensor', { sensor: sensorName });
    }
  }

  /** Host-owned canvas the instrument feed is presented in (`InstrumentViewOptions.surface`); null for the corner inset. */
  private instrumentSurface: HTMLCanvasElement | null = null;

  /**
   * Present the instrument feed in `surface`, a canvas the host places and
   * sizes, or null to fall back to the fixed corner inset. Independent of which
   * sensor is active. A surface that is detached from the document (e.g. its
   * window minimized) renders nothing.
   */
  setInstrumentViewSurface(surface: HTMLCanvasElement | null): void {
    this.instrumentSurface = surface;
    this.instrumentView?.setSurface(surface);
  }

  /** The instrument view, created on first use. */
  private ensureInstrumentView(options?: InstrumentViewOptions): InstrumentView {
    return this.instrumentView ??= new InstrumentView(
      this.renderer.domElement.parentElement!,
      { ...options, surface: this.instrumentSurface },
    );
  }

  private activateInstrument(sensorName: string, options?: InstrumentViewOptions): boolean {
    const sf = this.sensorFrustums.get(sensorName);
    if (!sf) {
      console.warn(`[Cosmolabe] No sensor frustum found for "${sensorName}"`);
      return false;
    }

    const instrumentView = this.ensureInstrumentView(options);

    // Try to get FOV boundary from SPICE for drawing the actual sensor footprint
    let fovBoundary: import('./InstrumentView.js').FovBoundary | undefined;
    const geo = sf.body.geometryData as Record<string, unknown> | undefined;
    const spiceId = geo?.spiceId as number | undefined;
    const fovProvider = instrumentFovProviderOf(this.universe.spiceInstance);
    if (spiceId != null && fovProvider) {
      try {
        const fov = fovProvider.getfov(spiceId, FOV_MAX_BOUNDS);
        fovBoundary = {
          shape: fov.shape,
          boresight: fov.boresight,
          bounds: fov.bounds,
        };
      } catch { /* IK not loaded */ }
    }

    instrumentView.setSensor(sf, fovBoundary);
    if (this.instrumentComparison?.sensor === sensorName) {
      instrumentView.setAcquisitionCamera(this.instrumentComparison.projection.camera);
    } else this.instrumentComparison = null;
    return true;
  }

  /** Check the same live position and pointing sources used by the instrument feed, at an arbitrary epoch. */
  instrumentReplayUnavailable(sensor: string, target: string, et: number): string | null {
    const sf = this.sensorFrustums.get(sensor);
    if (!sf) return 'This scene has no instrument for this observation.';
    const universe = this.universe;
    for (const name of [sensor, target]) {
      if (!universe.isPresentAt(name, et) || !universe.absolutePositionOf(name, et).every(Number.isFinite)) {
        return `${name} has no live position at the acquisition time.`;
      }
    }
    const pointing = sensorPointing(universe, sf, et, universe.spiceInstance);
    return pointing.unavailable ?? (pointing.rotation ? null : 'The instrument has no measured or supplied attitude at the acquisition time.');
  }

  /**
   * The active instrument view as a host window needs it: identity, the
   * physical FOV, how it is pointed, and where the image sat in its surface on
   * the last frame (null when nothing was drawn — hidden, minimized, or
   * full-canvas). Null with no active view.
   */
  getInstrumentViewInfo(): {
    sensor: string; spacecraft: string | null; target: string | null;
    imageCenterBody: string | null;
    imageCenterSurfaceUnavailable: boolean;
    /**
     * Sun elevation in degrees where the image center meets a body, above the
     * plane normal to that body's radius. Null without a surface hit. Negative
     * values are the body's night side, where a black image is the correct one.
     */
    sunElevationDeg: number | null;
    /** The imaged surface is still replacing coarse geometry or imagery with finer data. */
    surfaceRefining: boolean;
    /** Terrain-cast shadows in this image: `ready` only when the imaged ground has its intended detail. Null where they do not apply. */
    terrainShadow: ViewSolarShadowStatus['state'] | null;
    /** Sensor coverage, degrees; null when neither the catalog nor an IK gives one. */
    fov: [number, number] | null;
    /** Rendered image extent, degrees (coverage plus a small margin for SPICE boundaries; square around a line sensor). */
    viewFov: [number, number];
    pointing: import('./InstrumentView.js').InstrumentPointing;
    /** Why the instrument has no pointing (`pointing === 'unavailable'`). */
    pointingUnavailable: string | null;
    imageRect: import('./InstrumentView.js').Rect | null;
    comparisonProductId: string | null;
    observedEt: number | null;
    fresh: boolean;
    renderError: string | null;
  } | null {
    const iv = this.instrumentView;
    if (!iv?.active) return null;
    const sf = this.sensorFrustums.get(iv.sensorName ?? '');
    return {
      sensor: iv.sensorName ?? '',
      spacecraft: sf
        ? (catalogObjectRole(sf.body) === 'instrument' ? sf.body.parentName ?? null : sf.body.name)
        : null,
      target: sf?.targetName ?? null,
      imageCenterBody: this.instrumentRenderError ? null : this.instrumentImageCenterBody,
      imageCenterSurfaceUnavailable: this.instrumentImageCenterUnavailable,
      sunElevationDeg: this.instrumentRenderError ? null : this.instrumentSunElevationDeg,
      surfaceRefining: this.instrumentSurfaceRefining(),
      terrainShadow: this.instrumentRenderError ? null : this.instrumentTerrainShadow,
      fov: iv.fov,
      viewFov: iv.viewFov,
      observedEt: this.instrumentObservedEt,
      fresh: this.instrumentObservedEt === this.timeController.et && this.instrumentRenderError === null,
      renderError: this.instrumentRenderError,
      pointing: this.instrumentObservedPointing,
      pointingUnavailable: this.instrumentObservedUnavailable,
      imageRect: iv.imageRect,
      comparisonProductId: this.instrumentComparison?.projection.productId
        ?? this.instrumentComparison?.projection.recordId ?? null,
    };
  }

  /** Get the currently active instrument view sensor name, if any. */
  get activeInstrumentView(): string | undefined {
    return this.instrumentView?.active ? this.instrumentView.sensorName : undefined;
  }

  /** Toggle terrain debug tile bounds for a body (or all terrain bodies) */
  showTerrainDebug(show: boolean, bodyName?: string): void {
    if (bodyName) {
      this.bodyMeshes.get(bodyName)?.setTerrainDebug(show);
    } else {
      for (const bm of this.bodyMeshes.values()) {
        if (bm.hasTerrain) bm.setTerrainDebug(show);
      }
    }
  }

  /** Color terrain tiles by a diagnostic quantity for a body (or all terrain bodies). See `TerrainDebugMode`. */
  setTerrainDebugMode(mode: TerrainDebugMode, bodyName?: string): void {
    if (bodyName) {
      this.bodyMeshes.get(bodyName)?.setTerrainDebugMode(mode);
    } else {
      for (const bm of this.bodyMeshes.values()) {
        if (bm.hasTerrain) bm.setTerrainDebugMode(mode);
      }
    }
  }

  /** Log terrain tile stats (call from console: renderer.logTerrainStats()) */
  logTerrainStats(bodyName?: string): void {
    if (bodyName) {
      this.bodyMeshes.get(bodyName)?.logTerrainStats();
    } else {
      for (const bm of this.bodyMeshes.values()) {
        if (bm.hasTerrain) {
          console.log(`--- ${bm.body.name} ---`);
          bm.logTerrainStats();
        }
      }
    }
  }

  // Note: previous calibration helpers (dumpAbsoluteAlts, dumpGeoidCalibration,
  // dumpAirfieldsCalibration) were removed when the Ingenuity preprocessor
  // switched from "calibrate trajectory to currently-rendered terrain" to
  // "bake trajectory against the IAU Mars ellipsoid + MMGIS Elev_Geoid
  // analytically." The trajectory is now data-correct against MOLA regardless
  // of any specific terrain renderer's mesh registration. If a renderer's
  // mesh disagrees with MOLA, address it by swapping the terrain source.


  /** Toggle body-fixed orientation axes for a body (or all bodies if no name given).
   *  Red=X (prime meridian), Green=Y, Blue=Z (pole). */
  showBodyAxes(show: boolean, bodyName?: string): void {
    if (bodyName) {
      this.bodyMeshes.get(bodyName)?.showAxes(show);
    } else {
      for (const bm of this.bodyMeshes.values()) {
        bm.showAxes(show);
      }
    }
  }

  private _gridVisible = false;
  private _gridSettings: GridSettings = normalizeGridSettings(DEFAULT_GRID_SETTINGS);

  get gridSettings(): GridSettings { return normalizeGridSettings(this._gridSettings); }
  setGridSettings(settings: Partial<GridSettings>): void {
    this._gridSettings = normalizeGridSettings({ ...this._gridSettings, ...settings });
    this.syncBodyGrids();
  }

  /** Existing optional-body path is retained and stored before catalog loading. */
  showBodyGrid(show: boolean, bodyName?: string): void {
    if (bodyName) {
      this._gridSettings = normalizeGridSettings({ ...this._gridSettings, perBody: {
        ...this._gridSettings.perBody, [bodyName]: { ...this._gridSettings.perBody[bodyName], visible: show },
      } });
      if (show) this._gridVisible = true;
    } else this._gridVisible = show;
    this.syncBodyGrids();
  }

  showBodyGridLabels(show: boolean, bodyName?: string): void {
    this.setGridSettings(bodyName ? { perBody: { ...this._gridSettings.perBody,
      [bodyName]: { ...this._gridSettings.perBody[bodyName], labels: show } } } : { labels: show });
  }

  private syncBodyGrids(): void {
    const tracked = (this.cameraController.trackedBody ?? this.cameraController.originBody)?.body.name ?? null;
    for (const [name, bm] of this.bodyMeshes) {
      const state = gridBodyState(this._gridSettings, this._gridVisible, name, tracked);
      bm.showGrid(state.visible, state.labels, this._gridSettings);
      bm.setGridAnnotationScene(this._markerScene);
    }
  }

  /** Host measurements/probe callouts share the renderer's annotation reservations. */
  setAnnotationReservedRects(rects: readonly { x0: number; y0: number; x1: number; y1: number }[], source = 'host'): void {
    this.labelManager?.setReservedRects(rects, source);
  }

  /**
   * Set the scene lighting mode.
   * - `'natural'`: Realistic — very dim ambient, strong sun (default)
   * - `'shadow'`: Enhanced — brighter ambient so dark-side detail is visible, softer sun
   * - `'flood'`: Uniform — full ambient, no directional shadows
   */
  private _atmosphereLightingTerms: AtmosphereLightingTerms = 'total';

  /**
   * Debug decomposition of atmosphere-lit surfaces and models (#209): only the
   * transmitted direct Sun, only diffuse sky irradiance, or both (default).
   * Only these incident terms change: the generic ambient light and aerial
   * perspective (haze in front of the surface) remain in every mode.
   */
  setAtmosphereLightingTerms(terms: AtmosphereLightingTerms): void {
    this._atmosphereLightingTerms = terms;
    for (const apu of this.aerialPerspectiveUniforms.values()) setAtmosphereLightingTerms(apu, terms);
  }

  get atmosphereLightingTerms(): AtmosphereLightingTerms { return this._atmosphereLightingTerms; }

  /**
   * The atmosphere that lights or veils a model (#209, #210), by physical position, not catalog
   * ancestry (a lunar rover is not in Earth's air): one the model is inside, else one its Sun ray
   * (limb, eclipse) or the main camera's sight line crosses. Mirrors the shader's planet-space tests.
   * The current choice is kept within two shell radii, so an orbit crossing the terminator does
   * not recompile the model twice a revolution; out there the shader's own
   * shell tests leave the Sun unattenuated and add no sky or haze.
   */
  private modelAtmosphere(bm: BodyMesh): AerialPerspectiveUniforms | null {
    let best: AerialPerspectiveUniforms | null = null, bestRatio = Infinity;
    for (const apu of this.aerialPerspectiveUniforms.values()) {
      if (apu.uAPStrength.value <= 0) continue;
      const toPlanet = apu.uAPWorldToPlanet.value, k = apu.uAPModelUnitScale.value, shell = apu.uAPShellRadius.value;
      const p = _modelAtmP.copy(bm.position).applyMatrix4(toPlanet).multiplyScalar(k), r = p.length();
      const crosses = (towards: THREE.Vector3): boolean => {
        const reach = towards.sub(p).length(), b = p.dot(towards.divideScalar(reach || 1));
        return b < 0 && r * r - b * b < shell * shell && reach > -b - Math.sqrt(shell * shell - r * r + b * b);
      };
      const used = r < shell || crosses(_modelAtmSun.copy(apu.uAPSunWorldPos.value).applyMatrix4(toPlanet).multiplyScalar(k))
        || crosses(_modelAtmSun.copy(apu.uAPEye.value));
      if ((used || (apu === bm.modelAtmosphereUniforms && r < 2 * shell)) && r / shell < bestRatio) {
        best = apu;
        bestRatio = r / shell;
      }
    }
    return best;
  }

  setLightingMode(mode: 'natural' | 'shadow' | 'flood'): void {
    this._lightingMode = mode;
    // One definition of each mode (SurfaceIllumination.ts) for every surface:
    // fallback globe, streamed terrain and imagery-only tiles all take this
    // ambient/Sun pair. Only `natural` is a physical claim. Baked photogrammetry
    // in `tileScene` is mode-independent by design.
    applyLightingMode(mode, this.ambientLight, this.sunLight);
    for (const bm of this.bodyMeshes.values()) bm.setSurfaceLightingMode(mode);
  }

  get hasAcquiredImagery(): boolean {
    for (const body of this.bodyMeshes.values()) if (body.userVisible && body.hasAcquiredImagery) return true;
    return false;
  }

  setImageryLightingMode(mode: ImageryLightingMode): void {
    this._imageryLightingMode = mode;
    for (const body of this.bodyMeshes.values()) body.setImageryLightingMode(mode);
  }

  /** Toggle visibility of a body's mesh, trajectory line(s), and label */
  setBodyVisible(name: string, visible: boolean): void {
    const bm = this.bodyMeshes.get(name);
    if (bm) bm.userVisible = visible;

    // Single trajectory
    const tl = this.trajectoryLines.get(name);
    if (tl) tl.setUserVisible(visible);

    // Composite arcs (keyed as "name__arc0", "name__arc1", etc.)
    for (const [key, line] of this.trajectoryLines) {
      if (key.startsWith(`${name}__arc`)) line.setUserVisible(visible);
    }

    // Sensor frustums
    if (this.sensorFrustums.has(name)) this.setSensorFrustumOverride(name, visible ? 'show' : 'hide');

    // Ring mesh (direct match or parent body match)
    const rm = this.ringMeshes.get(name);
    if (rm) rm.ring.visible = visible;
    // Also hide rings when parent body is hidden
    for (const [, { ring, parentName }] of this.ringMeshes) {
      if (parentName === name) ring.visible = visible;
    }

    // Atmosphere shell
    const atm = this.atmosphereMeshes.get(name);
    if (atm) atm.atm.visible = visible;

    // Event markers
    for (const { markers } of this.eventMarkerGroups.values()) {
      if (markers.body.name === name) markers.visible = visible;
    }

    // Label
    this.labelManager?.setLabelVisible(name, visible);
  }

  /**
   * Show or hide **one object's** trajectory line, composite arcs included.
   *
   * The per-object counterpart to `setTrajectoriesVisible`, beside the
   * per-object `setBodyVisible` above. Silent when the object draws no
   * trajectory: plenty of bodies legitimately have none (a fixed point, a
   * barycentre), and that is not an error a script should stop on. Whether the
   * object exists at all is a question the caller can answer, and answers
   * better — it knows the name it was given.
   */
  setTrajectoryVisible(name: string, visible: boolean): void {
    const tl = this.trajectoryLines.get(name);
    if (tl) tl.setUserVisible(visible);
    // Composite arcs (keyed as "name__arc0", "name__arc1", ...), same as
    // setBodyVisible: a composite trajectory is many lines under one name, and
    // hiding only the first leaves most of the trail on screen.
    for (const [key, line] of this.trajectoryLines) {
      if (key.startsWith(`${name}__arc`)) line.setUserVisible(visible);
    }
  }

  /**
   * Ask for (or, with null, withdraw) future trajectory ahead of current
   * simulation time on one object's line(s), composite arcs included.
   *
   * `key` names the consumer — an event hover preview, a selected event, a
   * focus mode — so several can ask at once and each withdraws only its own.
   * Each line windows the requests by its lead policy and clips them to its
   * coverage, so an arc only draws the part of a request it actually covers.
   * Silent when the object draws no trajectory.
   */
  setTrajectoryLead(name: string, key: string, request: LeadRequest | null): void {
    for (const tl of this.trajectoryLinesOf(name)) tl.setLeadRequest(key, request);
  }

  /** Withdraw one consumer's lead request from every trajectory line. */
  clearTrajectoryLead(key: string): void {
    for (const tl of this.trajectoryLines.values()) tl.setLeadRequest(key, null);
  }

  /** The line(s) drawing one object's trajectory: itself, or its arcs. */
  private *trajectoryLinesOf(name: string): Iterable<TrajectoryLine> {
    const tl = this.trajectoryLines.get(name);
    if (tl) yield tl;
    for (const [key, line] of this.trajectoryLines) {
      if (key.startsWith(`${name}__arc`)) yield line;
    }
  }

  /** Show or hide all trajectory lines. */
  setTrajectoriesVisible(visible: boolean): void {
    for (const tl of this.trajectoryLines.values()) {
      tl.setUserVisible(visible);
    }
  }

  /** Whether one object's trajectory is shown; null when it draws none. */
  isTrajectoryVisible(name: string): boolean | null {
    const lines = [...this.trajectoryLinesOf(name)];
    return lines.length ? lines.every(l => l.isUserVisible) : null;
  }

  private readonly trajectoryOverrides = new Map<string, { past: number; future: number }>();
  private readonly trajectoryColorOverrides = new Map<string, Partial<Record<'past' | 'future', string>>>();
  private readonly trajectoryDefaults = new Map<string, {
    durations: { past: number; future: number };
    colors: { past: string; future: string };
  }>();

  private activeTrajectoryDefaults(name: string) {
    const trajectory = this.universe.getBody(name)?.trajectory;
    if (!(trajectory instanceof CompositeTrajectory)) return this.trajectoryDefaults.get(name);
    const et = this.timeController.et;
    let first;
    for (let i = trajectory.arcs.length - 1; i >= 0; i--) {
      const defaults = this.trajectoryDefaults.get(`${name}__arc${i}`);
      if (!defaults) continue;
      const arc = trajectory.arcs[i];
      if (et >= arc.startTime && et <= arc.endTime || i === trajectory.arcs.length - 1 && et >= arc.startTime) return defaults;
      first = defaults;
    }
    return first;
  }

  trajectoryColors(name: string): { past: string; future: string; overridden: boolean } | null {
    const override = this.trajectoryColorOverrides.get(name);
    const defaults = this.activeTrajectoryDefaults(name)?.colors;
    return defaults ? { ...defaults, ...override, overridden: !!override } : null;
  }

  setTrajectoryColor(name: string, side: 'past' | 'future', color: string): void {
    const colors = { ...this.trajectoryColorOverrides.get(name), [side]: color };
    this.trajectoryColorOverrides.set(name, colors);
    for (const line of this.trajectoryLinesOf(name)) line.setTrajectoryColors(colors);
  }

  resetTrajectoryColors(name: string): void {
    this.trajectoryColorOverrides.delete(name);
    for (const line of this.trajectoryLinesOf(name)) line.setTrajectoryColors({});
  }
  private lastEventResults: Parameters<UniverseRenderer['setEventResults']> | null = null;

  /**
   * The requested past and future durations, in seconds. Without a runtime
   * override, use the catalog defaults for the active arc.
   */
  trajectoryDurations(name: string): { past: number; future: number; catalog: { past: number; future: number } | null; overridden: boolean } | null {
    const catalog = this.activeTrajectoryDefaults(name)?.durations ?? null;
    const override = this.trajectoryOverrides.get(name);
    const requested = override ?? catalog;
    return requested ? { ...requested, catalog, overridden: !!override } : null;
  }

  /** The longest per-body overrides, each way, for shared kernel planning. */
  trajectoryOverrideSpan(): readonly [number, number] | null {
    if (this.trajectoryOverrides.size === 0) return null;
    let past = 0;
    let future = 0;
    for (const requested of this.trajectoryOverrides.values()) {
      past = Math.max(past, requested.past);
      future = Math.max(future, requested.future);
    }
    return [past, future];
  }

  trajectoryDrawnExtents(name: string): { past: number; future: number } {
    const et = this.bodyPoseEpoch ?? this.timeController.et;
    let start = et;
    let end = et;
    for (const line of this.trajectoryLinesOf(name)) {
      for (const run of line.drawnPath()) {
        if (run.count < 2) continue;
        start = Math.min(start, run.times[0]);
        end = Math.max(end, run.times[run.count - 1]);
      }
    }
    return { past: et - start, future: end - et };
  }

  /**
   * Draw `past` seconds of one object's trajectory behind the current time
   * and `future` ahead, in place of the catalog's plot durations (every arc
   * of a composite trajectory alike); null returns to the catalog's. The
   * object's lines are rebuilt; its visibility and event emphasis are kept.
   */
  setTrajectoryDurations(name: string, durations: { past: number; future: number } | null): void {
    const body = this.universe.getBody(name);
    if (!body) return;
    if (durations) {
      if (!Number.isFinite(durations.past + durations.future)) return;
      const past = Math.max(0, durations.past);
      const future = Math.max(0, durations.future);
      if (!(past + future > 0)) return;
      this.trajectoryOverrides.set(name, { past, future });
    } else {
      this.trajectoryOverrides.delete(name);
    }
    const visible = this.isTrajectoryVisible(name);
    for (const [key, tl] of [...this.trajectoryLines]) {
      if (key !== name && !key.startsWith(`${name}__arc`)) continue;
      tl.removeFromParent();
      tl.dispose();
      this.trajectoryLines.delete(key);
      this.trajectoryCacheBuilders.delete(tl);
      this.bakedWindows?.delete(tl);
    }
    this.buildTrajectoryLinesFor(body);
    if (visible === false) this.setTrajectoryVisible(name, false);
    if (this.lastEventResults) this.setEventResults(...this.lastEventResults);
  }

  /** Whether one object's label is shown; null when it has none. */
  isLabelVisible(name: string): boolean | null {
    return this.labelManager?.isLabelVisible(name) ?? null;
  }

  /** Show or hide **one object's** label, creating it when the catalog hid it. */
  setLabelVisible(name: string, visible: boolean): void {
    this.labelManager?.setLabelVisible(name, visible, this.bodyMeshes.get(name));
  }

  /** Show or hide all body labels. */
  setLabelsVisible(visible: boolean): void {
    this.labelManager?.setAllVisible(visible);
  }

  /**
   * Pin or unpin a body's label. Pinned labels survive the screen-space
   * collision pass and skip the NASA-Eyes self-size fade — they always
   * render unless geometrically occluded. Typical use: pin the currently
   * selected and camera-tracked bodies so the user's focus reads even when
   * a higher-priority planet would otherwise win collision arbitration, and
   * even when the body has grown large enough on screen that the self-size
   * fade would normally drop the label. Pass the body's display name.
   */
  setLabelPinned(name: string, pinned: boolean): void {
    this.labelManager?.setLabelPinned(name, pinned);
    if (pinned) this._highlightedBodyNames.add(name);
    else this._highlightedBodyNames.delete(name);
    this.refreshBodyEmphasis();
  }

  /**
   * Observable state of every entity currently drawn as a position glyph (#337):
   * anchor in canvas CSS px, projected extent of its actual representation,
   * glyph weight/ring/footprint, and whether the anchor is inside the canvas.
   * Depth occlusion is applied on the GPU and is deliberately not reported —
   * callers must not read a listed entity as proof its pixels are visible.
   */
  getPositionGlyphReadout(): PositionGlyphReadout[] {
    return this.positionGlyphs.readout();
  }

  /** Turn position glyphs on or off at runtime. */
  setPositionGlyphsEnabled(enabled: boolean): void {
    this._positionGlyphsEnabled = enabled;
  }

  /** Unpin all labels (e.g. on selection clear). */
  clearPinnedLabels(): void {
    this.labelManager?.clearPinnedLabels();
    this._highlightedBodyNames.clear();
    this.refreshBodyEmphasis();
  }

  /**
   * Set a multiplicative opacity factor on a single body's label. Composes
   * on top of the automated occlusion / self-size / collision fades, so
   * host apps can dim non-selected labels alongside their non-selected
   * markers / trajectories without fighting cosmolabe's internal logic.
   * Default 1 (no effect).
   */
  setLabelOpacityMultiplier(name: string, multiplier: number): void {
    this.labelManager?.setLabelOpacityMultiplier(name, multiplier);
  }

  /** Show or hide all sensor frustums (and their labels). */
  setSensorsVisible(visible: boolean): void {
    this.setSensorFrustumMode(visible ? this._sensorEnabledMode : 'off');
  }

  get sensorFrustumMode(): SensorFrustumMode { return this._sensorFrustumMode; }

  setSensorFrustumMode(mode: SensorFrustumMode): void {
    if (mode !== 'off') this._sensorEnabledMode = mode;
    this._sensorFrustumMode = mode;
    if (mode === 'off') for (const sf of this.sensorFrustums.values()) sf.userVisible = false;
  }

  getSensorFrustumOverride(name: string): SensorFrustumOverride {
    return this._sensorOverrides.get(name) ?? 'auto';
  }

  setSensorFrustumOverride(name: string, override: SensorFrustumOverride): void {
    if (override === 'auto') this._sensorOverrides.delete(name);
    else this._sensorOverrides.set(name, override);
    const sf = this.sensorFrustums.get(name);
    if (sf && override === 'hide') sf.userVisible = false;
  }

  /** Show or hide all sensor frustum labels. No visible effect while sensors are hidden. */
  setSensorLabelsVisible(visible: boolean): void {
    this._sensorLabelsVisible = visible;
    for (const sf of this.sensorFrustums.values()) {
      sf.labelSprite.visible = visible && sf.labelAllowed;
    }
  }

  /**
   * Enable or disable terminating sensor FOVs at physical body surfaces.
   * Clipping is the default; disabling it is a diagnostic view of the raw FOV.
   */
  setSensorClipping(enabled: boolean): void {
    this._sensorClippingEnabled = enabled;
  }

  /** Whether sensor FOVs are clipped at physical surfaces. */
  get sensorClipping(): boolean { return this._sensorClippingEnabled; }

  /**
   * What a sensor's last drawn FOV hit: which bodies, and whether each answer
   * came from a reference shape, terrain or a mesh, and if any was coarse.
   */
  getSensorClipSummary(sensorName: string): SensorClipSummary | null {
    return this.sensorFrustums.get(sensorName)?.clipSummary ?? null;
  }

  /** Current global sensors-visible state. */
  get sensorsVisible(): boolean { return this._sensorFrustumMode !== 'off'; }
  /** Current global sensor-labels-visible state. */
  get sensorLabelsVisible(): boolean { return this._sensorLabelsVisible; }

  // ── Point Probe (#127) ──

  /**
   * Turn the Point Probe on or off. While it is on, the pointer previews the
   * surface under it (reticle + coordinates), a click or tap pins that point
   * (`probe:pin`), and normal click selection is suspended. Turning it off
   * keeps the pinned point: clearing it is a separate action.
   */
  setPointProbeActive(active: boolean): void {
    if (this._probeActive === active) return;
    this._probeActive = active;
    this._pickPress = null;
    if (active) {
      this._probeHoverDirty = true;
      this.setObservationHover(null);
      // Selection hover would compete with the probe for the same pointer.
      if (this._hoveredBody) this._applyHover(null);
      if (this._hoveredSceneEvent) {
        this._hoveredSceneEvent = null;
        this._sceneEventHit = null;
        this.events.emit('event:hover', null);
      }
    } else {
      this._setProbeHover(null);
    }
    this.renderer.domElement.style.cursor = '';
  }

  get pointProbeActive(): boolean { return this._probeActive; }

  /** The pinned probe point, if any. */
  get probePin(): SurfacePoint | null { return this._probe.pinned; }

  /** Pin (or clear, with null) a surface point. Emits `probe:pin` when it changes. */
  private _probePinRefines = true;
  private _probeObservedEt: number | null = null;
  private _probeObservedView: string | null = null;
  private _probePlacedEt: number | null = null;
  setProbePin(point: SurfacePoint | null, options: { refine?: boolean } = {}): void {
    this._probePinRefines = options.refine !== false;
    this._probeObservedEt = null;
    this._probePlacedEt = point ? this.timeController.et : null;
    if (point === this._probe.pinned) return;
    this._probe.setPin(point);
    this.events.emit('probe:pin', point);
  }

  /** Observed native pin state; draw-enabled is not an unoccluded-pixels guarantee. */
  getProbeVisualization() {
    const sameView = this._probeObservedView === this.viewObservationSignature() && !this.instrumentView?.fullScreen;
    return { observedEt: sameView ? this._probeObservedEt : null, placedEt: this._probePlacedEt, drawn: sameView && this._probeObservedEt !== null && this._probe.pinnedVisible };
  }

  /** Body-fixed radial projection, independent of camera pixels. Reference
   * points remain fixed to the declared shape; rendered/terrain points use the
   * exact same authoritative surface cast and conversion as Point Probe. */
  projectSurfacePoint(bodyName: string, latDeg: number, lonDeg: number, policy: 'reference' | 'rendered' | 'terrain'): SurfacePoint | null {
    if (!['reference', 'rendered', 'terrain'].includes(policy)) return null;
    const bm = this.bodyMeshes.get(bodyName), radii = bm?.body.radii;
    if (!bm || !radii || !radii.every(r => Number.isFinite(r) && r > 0)
      || radii[0] !== radii[1] || radii[2] > radii[0] || !Number.isFinite(latDeg) || Math.abs(latDeg) > 90 || !Number.isFinite(lonDeg)) return null;
    const referenceShape: TerrainDatum['referenceShape'] = radii[0] === radii[2]
      ? { kind: 'sphere', radiusKm: radii[0] } : { kind: 'ellipsoid', radiiKm: [...radii] };
    const datum = { referenceShape, verticalDatum: referenceShape.kind === 'sphere' ? 'reference-sphere' as const : 'ellipsoid' as const,
      heightConvention: 'radial' as const, origin: 'body-shape' as const };
    const r = datumRadiusAtLat(datum, latDeg), lat = latDeg * Math.PI / 180, lon = lonDeg * Math.PI / 180;
    const fixed: [number, number, number] = [r * Math.cos(lat) * Math.cos(lon), r * Math.cos(lat) * Math.sin(lon), r * Math.sin(lat)];
    if (policy === 'reference') return { placement: 'semantic', bodyName, frame: bm.bodyFixedFrame, source: 'ellipsoid', bodyFixedPositionKm: fixed,
      latDeg, lonDeg, latitudeKind: 'planetocentric', resolution: { surfaceKm: 0, latDeg: 0, lonDeg: 0 },
      hit: { heightKm: 0, datum }, ...resolveSurfaceAltitude('ellipsoid', { heightKm: 0, datum }) };
    if (!bm.visible) return null;
    const center = bm.getWorldPosition(new THREE.Vector3());
    const direction = new THREE.Vector3(fixed[0], fixed[2], -fixed[1]).normalize().applyQuaternion(bm.mesh.quaternion);
    const span = (Math.max(...radii) * 2 + 30) * this.scaleFactor;
    const ray = new THREE.Raycaster(center.clone().addScaledVector(direction, span), direction.clone().negate(), 0, span * 2);
    const hit = castRenderedSurfaces(ray, [bm], this.scaleFactor);
    if (!hit || hit.renderedSkirt || hit.annotationBlocker) return null;
    const point = this._surfacePointFromHit(hit, () => ({ surfaceKm: 0, latDeg: 0, lonDeg: 0 }));
    if (!point || policy === 'terrain' && (point.source !== 'terrain' || !point.terrainSample?.describesHit)) return null;
    return { ...point, placement: 'semantic' };
  }

  /** @deprecated Use `setProbePin(result?.point ?? null)`. */
  setPickMarker(result: SurfacePickResult | null): void {
    this.setProbePin(result?.point ?? null);
  }

  private _setProbeHover(point: SurfacePoint | null): void {
    const prev = this._probe.hovered;
    if (point === prev || (!point && !prev)) return;
    this._probe.setHover(point);
    this.events.emit('probe:hover', point);
  }

  /** Probe hover at the last pointer position; the cursor says whether it is probeable. */
  /**
   * Probe hover, picked in the frame itself rather than on a timer: the
   * reticle is drawn where the pointer is in the frame it appears in, so it
   * stays under the cursor instead of trailing it. Over a surface the reticle
   * is the cursor (the system cursor hides); off one, the normal cursor shows.
   */
  private _probeHoverAt(screenX: number, screenY: number): void {
    const hit = this.pickScene(screenX, screenY, 'probe');
    this._setProbeHover(hit?.kind === 'surface' ? hit.point : null);
    this.renderer.domElement.style.cursor = hit ? 'none' : '';
  }

  /**
   * Re-pick every frame the pointer moved. A resting pointer is re-picked at a
   * modest rate too: camera motion or a rotating body slides the surface under
   * it without any pointermove — onto a surface, off one, or across it.
   */
  /** Surface endpoints and Point Probe share one responsive surface cursor. */
  private _surfaceCursorOwnsPointer(): boolean {
    return !!this.pointerTool || !!this.spatialInteraction?.surfacePicking?.() || (this._probeActive && !this.spatialInteraction?.picking());
  }

  private updateProbeHover(): void {
    if (!this._surfaceCursorOwnsPointer() || !this._hoverPointerInside) {
      // No surface cursor owns the pointer (or it left the canvas).
      if (this._probeActive && this._probe.hovered) this._setProbeHover(null);
      return;
    }
    const now = performance.now();
    const since = now - this._lastHoverPickMs;
    // A moving camera slides the surface under a resting pointer: the reading
    // follows every frame the budget allows, not only on the resting timer.
    if (!this.camera.matrixWorld.equals(this._probePickView)) this._probeHoverDirty = true;
    if (!this._probeHoverDirty && since < UniverseRenderer._hoverPickIntervalMs * 3) return;
    // Budget: a cheap pick runs every frame; one that took long (dense
    // terrain, many overlay tiles) leaves at least four times its cost
    // between picks, so it never takes more than a fifth of the frame time.
    if (since < this._probePickCostMs * 4) return;
    this._probeHoverDirty = false;
    this._lastHoverPickMs = now;
    this._probePickView.copy(this.camera.matrixWorld);
    if (this.pointerTool) {
      this.pointerTool.preview(this._lastPointer.x, this._lastPointer.y);
    } else if (this.spatialInteraction?.surfacePicking?.()) {
      this.spatialInteraction.preview?.(this._lastPointer.x, this._lastPointer.y);
    } else {
      this._probeHoverAt(this._lastPointer.x, this._lastPointer.y);
    }
    this._probePickCostMs = performance.now() - now;
  }

  private updateProbeOverlay(): void {
    const width = this.renderer.domElement.clientWidth;
    const height = this.renderer.domElement.clientHeight;
    this._refinePin();
    if (this._probe.pinned || this._probe.hovered || this._probe.savedSite) {
      const rects = [
        ...(this.labelManager?.getScreenRects() ?? []).map((rect) => ({ ...rect, weight: rect.pinned ? 3 : 1 })),
        ...this.spatialCalloutRects.map((rect) => ({ ...rect, weight: 4 })),
        ...(this.eventCalloutRect ? [{ ...this.eventCalloutRect, weight: 4 }] : []),
      ];
      this.probeCalloutRects = this._probe.update(this.camera, { width, height }, {
        resolve: (point) => this.surfacePointWorld(point),
        pinOccluded: (point, world) => this._pinOccluded(point, world),
        siteOccluded: (point, world) => this._siteOccluded(point, world),
        pointer: this._hoverPointerInside ? this._lastPointer : null,
      }, { rects, path: [], discs: [], blockers: this._screenOccluders?.() ?? [] });
    } else {
      this._probe.update(this.camera, { width, height }, {
        resolve: () => null, pinOccluded: () => true, pointer: null,
      }, { rects: [], path: [], discs: [] });
      this.probeCalloutRects = [];
    }
    this.applyReservedRects();
  }

  /**
   * Label space the annotations claim this frame: measurement, event and probe
   * callouts together. Each annotation updates its own boxes and calls this,
   * so none overwrites another's. Ordinary labels under them fade, pinned
   * ones step aside (LabelManager collision pass).
   */
  private applyReservedRects(): void {
    this.labelManager?.setReservedRects([
      ...this.spatialCalloutRects,
      ...(this.eventCalloutRect ? [this.eventCalloutRect] : []),
      ...this.probeCalloutRects,
    ]);
  }

  /**
   * Whether rendered surface lies between the camera and the pinned point:
   * a ray from the camera to the pin, against the same authoritative globes
   * and terrain the probe picks from, so a ridge hides it and terrain rising
   * into view past the horizon does not. Visual-only sites do not move pins.
   *
   * The pin sits on the surface as rendered (`_refinePin` re-seats it as
   * terrain refines), so only a hit within a fixed physical distance of it
   * is its own surface; anything farther in front hides it, at any camera
   * range. When finer terrain has just covered the pin, the next frame
   * re-seats it without waiting for its usual interval.
   *
   * Recast only when the camera or the pin moved, and spaced by the cost of
   * the last cast like the hover pick; in between, the last answer stands.
   */
  private _pinOccluded(point: SurfacePoint, world: THREE.Vector3): boolean {
    return this._surfaceOccludes(this._pinOcclusion, point, world, UniverseRenderer._pinSurfaceToleranceKm);
  }

  /**
   * The occlusion test the pin and the saved site share: a ray from the camera
   * to the point, against the same authoritative globes and terrain the probe
   * picks from. Surface the ray meets before the point hides it unless the hit
   * lies within `toleranceKm` of the point itself (its own surface). Recast
   * only when the camera or the point moved, spaced by the cost of the last
   * cast like the hover pick; in between, the last answer stands.
   */
  private _surfaceOccludes(cache: { point: SurfacePoint | null; view: THREE.Matrix4; world: THREE.Vector3; hidden: boolean; atMs: number; costMs: number },
    point: SurfacePoint, world: THREE.Vector3, toleranceKm: number): boolean {
    const now = performance.now();
    if (cache.point === point && this.camera.matrixWorld.equals(cache.view) && world.equals(cache.world)) {
      return cache.hidden;
    }
    if (cache.point === point && now - cache.atMs < cache.costMs * 4) return cache.hidden;

    const toPoint = world.clone().sub(this.camera.position);
    const dist = toPoint.length();
    let hidden = false;
    if (dist > 0) {
      const tolerance = toleranceKm * this.scaleFactor;
      const raycaster = this._surfaceRaycaster;
      raycaster.set(this.camera.position, toPoint.divideScalar(dist));
      // Past the point by the tolerance: its own overlay may sit a hair beyond it.
      raycaster.far = dist + tolerance;
      const nearest = this._castSurfaces();
      raycaster.far = Infinity;
      hidden = surfaceHitHides(nearest, dist, world, tolerance);
    }
    cache.point = point;
    cache.view.copy(this.camera.matrixWorld);
    cache.world.copy(world);
    cache.hidden = hidden;
    cache.atMs = now;
    cache.costMs = performance.now() - now;
    return hidden;
  }

  /**
   * Whether surface stands between the camera and the saved search site. The
   * site keeps its stored body-fixed position (often on the reference shape,
   * which terrain can stand above or below), so surface within a body-scaled
   * distance of it is its own ({@link siteSelfToleranceKm}: 2% of the body's
   * smallest radius, 10 m to 15 km); any other surface in front hides it —
   * a ridge, a far limb, or the near side of a small body seen from beyond.
   */
  private _siteOccluded(point: SurfacePoint, world: THREE.Vector3): boolean {
    const radii = this.bodyMeshes.get(point.bodyName)?.body.radii;
    return this._surfaceOccludes(this._siteOcclusion, point, world, siteSelfToleranceKm(radii));
  }
  private readonly _siteOcclusion = { point: null as SurfacePoint | null, view: new THREE.Matrix4(), world: new THREE.Vector3(), hidden: false, atMs: 0, costMs: 0 };
  /** Why the saved site has no marker (its frame cannot be placed on the drawn body), or null. */
  private _siteMarkerProblem: string | null = null;

  /**
   * Show a saved search site's marker (#471 review), or clear it with null:
   * the site's stored body-fixed anchor, drawn in the Point Probe style but
   * distinct from the pin, never re-seated to rendered terrain, and
   * independent of the probe (clearing the pin leaves it).
   */
  setSurfaceSiteMarker(site: SurfacePointAnchor | null): void {
    this._siteMarkerProblem = null;
    this._siteMarkerSource = site;
    if (!site) { this._probe.setSite(null); return; }
    // The marker is drawn in the rendered mesh's body-fixed frame. A site
    // stated in another frame of the same body is mapped into it (a fixed
    // offset, so once); one that cannot be is not drawn at all.
    let anchor = site;
    const bm = this.bodyMeshes.get(site.bodyName);
    const frame = bm?.bodyFixedFrame;
    if (bm && frame) {
      const mapped = siteFrameToBodyFrame(this.universe, site.bodyName, site.frame, frame, this.timeController.et);
      if (!mapped.ok) { this._siteMarkerProblem = mapped.reason; this._probe.setSite(null); return; }
      if (site.frame !== frame) {
        anchor = { ...site, frame, bodyFixedPositionKm: mapped.map(site.bodyFixedPositionKm) };
      }
    } else if (!bm) {
      this._siteMarkerProblem = `${site.bodyName} is not drawn in this scene.`;
    }
    this._probe.setSite({ ...anchor, resolution: { surfaceKm: 0, latDeg: 0, lonDeg: 0 }, altitude: { km: anchor.hit.heightKm, from: 'rendered-hit', datum: anchor.hit.datum } });
  }
  private _siteMarkerSource: SurfacePointAnchor | null = null;

  /**
   * Observed state of the saved site marker: the site as set, whether it is
   * drawn this frame (draw-enabled, not an unoccluded-pixels guarantee), and
   * why it cannot be drawn at all, if so.
   */
  getSurfaceSiteMarker(): { site: SurfacePointAnchor | null; drawn: boolean; problem: string | null } {
    return { site: this._siteMarkerSource, drawn: this._probe.siteVisible, problem: this._siteMarkerProblem };
  }

  /**
   * Scene position of a surface point this frame — it follows the body's
   * rotation and motion — or null when its body is not in the scene.
   */
  surfacePointScenePosition(point: SurfacePoint): THREE.Vector3 | null {
    return this.surfacePointWorld(point)?.world ?? null;
  }

  private surfacePointWorld(point: SurfacePoint): {
    world: THREE.Vector3; bodyCenter: THREE.Vector3; normal: THREE.Vector3 | null;
  } | null {
    const bm = this.bodyMeshes.get(point.bodyName);
    if (!bm || !bm.visible) return null;
    const [ecefX, ecefY, ecefZ] = point.bodyFixedPositionKm;
    // Invert surface discovery using the same rendered frame and axes.
    // DSK vertices/normals remain native Z-up; globes use geometry Y-up.
    const isDsk = point.source === 'dsk';
    const rotation = isDsk ? bm.bodyToWorldQuaternion(new THREE.Quaternion()) : bm.mesh.quaternion;
    const bodyCenter = new THREE.Vector3();
    bm.getWorldPosition(bodyCenter);
    const world = (isDsk
      ? new THREE.Vector3(ecefX, ecefY, ecefZ)
      : new THREE.Vector3(ecefX, ecefZ, -ecefY))
      .applyQuaternion(rotation)
      .multiplyScalar(this.scaleFactor)
      .add(bodyCenter);
    const n = point.surfaceNormal;
    const normal = n ? (isDsk
      ? new THREE.Vector3(n[0], n[1], n[2])
      : new THREE.Vector3(n[0], n[2], -n[1])).applyQuaternion(rotation) : null;
    return { world, bodyCenter, normal };
  }

  /** Presentation anchor on the currently drawn surface, like probe pin
   * re-seating. This is a ray hit, not a conversion of an unknown areoid datum.
   * Keep explicit source heights intact; PlaceNames only calls for heightless points. */
  private *_placeWork(place: import('@cosmolabe/core').Place, body: BodyMesh, previous: PlaceAnchor | undefined, refresh: boolean):
    Generator<void, import('./geographic/PlaceNames.js').PlaceWorkResult | null> {
    for (;;) {
      // A plain globe never changes shape: one attachment lasts.
      const plainGlobe = body.body.geometryType === 'Globe' && !body.hasTerrain;
      if (previous?.source === 'rendered-surface' && plainGlobe) refresh = false;
      // Reference/source height conversion is cheap; rendered triangles supply
      // heightless label attachment without an analytical CPU terrain sample.
      let anchor = refresh ? placeAnchor(place, body, 'reference') : previous;
      if (!anchor) return null;
      const bodies = [...this.bodyMeshes.values()];
      // Attachment and line of sight are one transaction over the rendered
      // surface: both rays are settled against the same drawn frame below.
      let attach: ReturnType<UniverseRenderer['_placeAttachQuery']> | undefined;
      let attachedKm: THREE.Vector3 | undefined;
      if (refresh && plainGlobe && anchor.source !== 'source-height') {
        const ray = this._placeSurfaceRay(body, anchor);
        const seat = seatOnDrawnGlobe(body, ray.local, ray.normal, body.displayRadius * .01 + 30, this.scaleFactor);
        if (seat) anchor = { offsetKm: seat, source: 'rendered-surface' };
      } else if (refresh && hasDrawnSurface(body) && anchor.source !== 'source-height') {
        attach = this._placeAttachQuery(body, this._placeSurfaceRay(body, anchor));
        this.placeNames.metrics.raycasts++;
        const hit = yield* attach.query.run();
        if (hit) {
          attachedKm = attach.offsetKm(hit);
          anchor = { offsetKm: attachedKm.clone(), source: 'rendered-surface' };
        } else {
          attach = undefined;
          // Hold the last position, so that a gap between tiles does not throw
          // the label about, but stop claiming that a surface is there.
          if (previous?.source === 'rendered-surface' || previous?.source === 'last-surface') anchor = { offsetKm: previous.offsetKm, source: 'last-surface' };
        }
      }
      const scale = this.scaleFactor;
      const world = anchor.offsetKm.clone().multiplyScalar(scale).applyQuaternion(placeToWorldQuaternion(body)).add(body.position);
      const eye = this.camera.position.clone(), direction = world.clone().sub(eye), distance = direction.length();
      this.placeNames.metrics.raycasts++;
      const sight = new PlaceRayQuery(new THREE.Ray(eye, direction.divideScalar(distance)), distance, bodies, scale, !previous);
      yield* sight.run();
      // Tiles load, unload, show and hide (REPLACE and ADD handoffs) while
      // these rays span frames. Each query rescans only what changed under
      // it, until both describe the same drawn frame: the attached surface
      // still puts the label at the same point, and the line of sight covers
      // every occluder drawn now, including any that arrived meanwhile.
      let moved = false;
      for (;;) {
        if (attach && attachedKm && !attach.query.isCurrent()) {
          this.placeNames.metrics.revalidations++;
          yield* attach.query.revalidate();
          const hit = attach.query.best;
          if (!hit || attach.offsetKm(hit).distanceTo(attachedKm) > PLACE_ATTACHMENT_TOLERANCE_KM) { moved = true; break; }
          continue;
        }
        if (!sight.isCurrent()) {
          this.placeNames.metrics.revalidations++;
          yield* sight.revalidate();
          continue;
        }
        break;
      }
      // The label's surface point moved: its line of sight is for another point.
      if (moved) { refresh = true; previous = undefined; yield; continue; }
      const hit = sight.best;
      return { anchor, eye, point: world, hidden: !!hit && hit.distance < distance - .01 * scale };
    }
  }

  /** Body-fixed (globe mesh axes, km) start point and datum normal of a
   * place's attachment ray. */
  private _placeSurfaceRay(body: BodyMesh, anchor: PlaceAnchor): { local: THREE.Vector3; normal: THREE.Vector3 } {
    const local = anchor.offsetKm.clone();
    let normal = local.clone().normalize();
    const datum = body.terrainDatum;
    const geo = body.terrainBodyFixedToGeodetic({ xKm: local.x, yKm: -local.z, zKm: local.y });
    // Keep the old sampler's location when the place and terrain declare
    // different reference shapes. Only the coordinate conversion is needed;
    // rendered triangles supply the height along that same datum normal.
    if (datum && geo && isSupportedGeodeticDatum(datum)) {
      const zero = geodeticToBodyFixed({ ...geo, heightKm: 0 }, datum);
      const above = geodeticToBodyFixed({ ...geo, heightKm: 1 }, datum);
      local.set(zero.xKm, zero.zKm, -zero.yKm);
      normal = new THREE.Vector3(above.xKm-zero.xKm, above.zKm-zero.zKm, -(above.yKm-zero.yKm)).normalize();
    }
    return { local, normal };
  }

  /** Cooperative hit of a place's datum normal on the surface drawn for
   * `body`, read back in body-fixed km at the pose the query started in. */
  private _placeAttachQuery(body: BodyMesh, ray: { local: THREE.Vector3; normal: THREE.Vector3 }) {
    const scale = this.scaleFactor, rotation = placeToWorldQuaternion(body), origin = body.position.clone();
    const inverse = rotation.clone().invert();
    const world = ray.local.clone().multiplyScalar(scale).applyQuaternion(rotation).add(origin);
    const up = ray.normal.clone().applyQuaternion(rotation);
    const span = (body.displayRadius * .01 + 30) * scale;
    const query = new PlaceRayQuery(new THREE.Ray(world.clone().addScaledVector(up, span), up.negate()), span * 2, [body], scale);
    return { query, offsetKm: (hit: PlaceRayHit) => hit.point.clone().sub(origin).applyQuaternion(inverse).divideScalar(scale) };
  }

  private _renderedPlaceAnchor(body: BodyMesh, anchor: PlaceAnchor): PlaceAnchor | null {
    if (!hasDrawnSurface(body)) return null;
    const rotation = placeToWorldQuaternion(body), local = anchor.offsetKm.clone();
    const up = local.clone().normalize().applyQuaternion(rotation);
    const world = local.multiplyScalar(this.scaleFactor).applyQuaternion(rotation).add(body.position);
    const span = (body.displayRadius * .01 + 30) * this.scaleFactor;
    const raycaster = this._surfaceRaycaster;
    raycaster.set(world.clone().addScaledVector(up, span), up.negate());
    raycaster.far = span * 2;
    try {
      const hit = this._castSurfaces();
      if (!hit || hit.bm !== body) return null;
      return {
        offsetKm: hit.worldPoint.clone().sub(body.position).applyQuaternion(rotation.invert()).divideScalar(this.scaleFactor),
        source: 'rendered-surface',
      };
    } finally { raycaster.far = Infinity; }
  }

  /**
   * Re-seat the pin on the surface as it is rendered now. A pin placed from
   * far off sits on the coarse terrain loaded then; as finer terrain tiles
   * arrive, the surface at its spot moves — by kilometres in
   * places — and the pin would float above it or sink into it, and read the
   * coarse height. A short radial ray through the pin finds the surface there
   * now; when it differs, the pin and its reading move to it (same place,
   * finer answer). Checked a few times a second, spaced by its own cost.
   */
  private _refinePin(): void {
    const pin = this._probe.pinned;
    const state = this._pinRefine;
    // DSK plates are a stable body-fixed surface, not a streamed heightfield.
    // A radial recast can hit another lobe of a concave shape and move the pin.
    if (!pin || pin.source === 'dsk' || this._probePinRefines === false) return;
    const now = performance.now();
    // A pin its own refined surface now covers is re-seated at once.
    const interval = this._pinOcclusion.point === pin && this._pinOcclusion.hidden
      ? 0 : UniverseRenderer._pinRefineIntervalMs;
    if (now - state.atMs < Math.max(interval, state.costMs * 4)) return;
    state.atMs = now;
    const anchor = this.surfacePointWorld(pin);
    if (!anchor) return;
    const up = anchor.world.clone().sub(anchor.bodyCenter).normalize();
    const span = UniverseRenderer._pinRefineSpanKm * this.scaleFactor;
    const raycaster = this._surfaceRaycaster;
    raycaster.set(anchor.world.clone().addScaledVector(up, span), up.negate());
    raycaster.far = span * 2;
    const hit = this._castSurfaces();
    raycaster.far = Infinity;
    state.costMs = performance.now() - now;
    if (!hit || hit.bm !== this.bodyMeshes.get(pin.bodyName)) return;
    const point = this._surfacePointFromHit(hit, () => pin.resolution);
    if (!point) return;
    const moved = Math.hypot(
      point.bodyFixedPositionKm[0] - pin.bodyFixedPositionKm[0],
      point.bodyFixedPositionKm[1] - pin.bodyFixedPositionKm[1],
      point.bodyFixedPositionKm[2] - pin.bodyFixedPositionKm[2],
    );
    const heightChanged = point.altitude.km === null || pin.altitude.km === null
      ? point.altitude.km !== pin.altitude.km
      : Math.abs(point.altitude.km - pin.altitude.km) > UniverseRenderer._pinRefineEpsKm;
    const restated = point.source !== pin.source || heightChanged ||
      point.terrainSample?.tileId !== pin.terrainSample?.tileId;
    if (moved <= UniverseRenderer._pinRefineEpsKm && !restated) return;
    point.placement = pin.placement;
    this._probe.setPin(point, true);
    this.events.emit('probe:pin', point);
  }

  // ── Shared scene hit-testing (#127) ──

  /**
   * What is under a canvas position, for a given interaction intent. One
   * discovery path for every tool; the intent picks the precedence
   * (see `PICK_PRECEDENCE`): selection takes an event, label or geographic
   * feature before the body behind it; the probe takes the rendered surface.
   *
   * @param screenX - CSS pixels from the canvas's left edge
   * @param screenY - CSS pixels from the canvas's top edge
   */
  pickScene(
    screenX: number,
    screenY: number,
    intent: PickIntent,
    options: {
      labelSlopPx?: number;
      markerRadiusPx?: number;
      bodyMeshes?: boolean;
      /** Visual tools can omit CPU terrain sampling and coverage requests. */
      renderedOnly?: boolean;
    } = {},
  ): SceneHit | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndcX = (screenX / rect.width) * 2 - 1;
    const ndcY = -(screenY / rect.height) * 2 + 1;
    let entity: ReturnType<UniverseRenderer['_discoverEntity']> | undefined;
    const discoverBody = () => entity === undefined ? (entity = this._discoverEntity(ndcX, ndcY)) : entity;
    const discover: Record<HitLayer, () => SceneHit | null> = {
      event: () => {
        const hit = this.pickSceneEvent(screenX, screenY, options.markerRadiusPx ?? 11);
        return hit ? {
          kind: 'event', eventId: hit.marker.id, queryId: hit.marker.queryId, et: hit.et,
          ...(hit.boundary ? { boundary: hit.boundary } : {}),
        } : null;
      },
      label: () => {
        const bodyName = this._discoverLabel(screenX, screenY, options.labelSlopPx ?? 20);
        if (!bodyName) return null;
        // The target's own label can overlap the footprint near disk center.
        if (intent === 'select' && options.bodyMeshes !== false) {
          const hit = discoverBody();
          if (hit?.observation?.target === bodyName) return discover['geographic-feature']() ?? hit;
        }
        return { kind: 'entity', bodyName, via: 'label' };
      },
      body: () => {
        if (options.bodyMeshes === false) return null;
        return discoverBody();
      },
      surface: () => {
        const hit = this._discoverSurface(ndcX, ndcY, !options.renderedOnly);
        return hit ? { kind: 'surface', point: hit.point, cameraRangeKm: hit.cameraRangeKm } : null;
      },
      'geographic-feature': () => {
        const label = this.placeNames.pick(screenX, screenY);
        if (label) return { kind: 'geographic-feature', ...label };
        if (!this.geographicVectors.featureCount) return null;
        const surface = this._discoverSurface(ndcX, ndcY, !options.renderedOnly);
        const feature = this.geographicVectors.pick(screenX, screenY, rect.width, rect.height, this.camera, this.bodyMeshes, surface);
        return feature ? { kind: 'geographic-feature', ...feature } : null;
      },
    };
    return resolveSceneHit(intent, discover);
  }

  /**
   * Raycast from an NDC coordinate against all body surfaces, terrain tiles, and surface tile
   * overlays. Returns geodetic lat/lon/altitude on the closest hit, or null if nothing is hit.
   * Kept for camera modes and existing hosts; new code should use `pickScene`.
   * @param ndcX - Normalized device X (-1 = left, +1 = right)
   * @param ndcY - Normalized device Y (-1 = bottom, +1 = top)
   */
  pickSurface(ndcX: number, ndcY: number): SurfacePickResult | null {
    const hit = this._discoverSurface(ndcX, ndcY);
    if (!hit) return null;
    const { point, ray } = hit;
    const physical = this.physicalPick(ray.bm, ray.bm.getWorldPosition(new THREE.Vector3()), point.bodyFixedPositionKm, hit.cameraRangeKm);
    return {
      bodyName: point.bodyName,
      latDeg: point.latDeg,
      lonDeg: point.lonDeg,
      altKm: point.altitude.km,
      cameraDistanceKm: hit.cameraRangeKm,
      bodyFixedHitKm: point.bodyFixedPositionKm,
      point,
      ...(physical ? { physical } : {}),
      ...(ray.renderedSkirt ? { renderedSkirt: true } : {}),
    };
  }

  /** Presentation-only range query over the same rendered surfaces as probe and measurements. */
  pickSurfaceTintHeight(screenX: number, screenY: number): { bodyName: string; heightKm?: number } | null {
    const canvas = this.renderer.domElement;
    this._surfaceRaycaster.setFromCamera(new THREE.Vector2(screenX / canvas.clientWidth * 2 - 1,
      1 - screenY / canvas.clientHeight * 2), this.camera);
    this._surfaceRaycaster.far = Infinity;
    const hit = this._castSurfaces();
    return hit ? { bodyName: hit.bm.body.name, heightKm: hit.tintHeightKm } : null;
  }

  /** Answer a pick ray with the body's CPU surface (#148), from the camera through the rendered hit. */
  private physicalPick(bm: BodyMesh, bodyCenter: THREE.Vector3, hitKm: readonly [number, number, number], distanceKm: number): PhysicalPickSummary | null {
    const dsk = bm.body.geometryType === 'Dsk';
    const rotation = dsk ? bm.bodyToWorldQuaternion(new THREE.Quaternion()) : bm.mesh.quaternion.clone();
    const cam = this.camera.position.clone().sub(bodyCenter).divideScalar(this.scaleFactor)
      .applyQuaternion(rotation.invert());
    const origin = dsk ? { xKm: cam.x, yKm: cam.y, zKm: cam.z } : { xKm: cam.x, yKm: -cam.z, zKm: cam.y };
    const direction = [hitKm[0] - origin.xKm, hitKm[1] - origin.yKm, hitKm[2] - origin.zKm] as const;
    if (Math.hypot(...direction) === 0) return null;
    // Twice the rendered distance: a coarser CPU surface may lie behind the rendered one.
    const ray = { origin, direction, nearKm: 0, farKm: distanceKm * 2 };
    const options = { maxMeshErrorKm: 0.001 };
    const result = dsk ? bm.intersectDskRay(ray, options) : bm.intersectTerrainRay(ray, options);
    if (!result) return null;
    if (result.kind !== 'hit') return { kind: result.kind, ...(result.kind === 'unavailable' ? { reason: result.reason } : {}) };
    const p = result.position;
    return {
      kind: 'hit', detail: result.detail, tileId: result.tileId, normal: result.normal,
      bodyFixedKm: [p.xKm, p.yKm, p.zKm],
      renderedOffsetKm: dsk
        ? bm.dskVisualOffset(this.camera.position, this._surfaceRaycaster.ray.direction, result.distanceKm)
        : Math.hypot(p.xKm - hitKm[0], p.yKm - hitKm[1], p.zKm - hitKm[2]),
      sourceVersion: result.metadata.source.version,
      ...(dsk ? { dskAccuracy: { representationErrorKm: result.accuracy.meshDeviationBoundKm,
        sourceUncertaintyKm: result.accuracy.sourceUncertaintyKm ?? null } } : {}),
    };
  }

  /**
   * Cast against authoritative globe, DSK and rendered terrain surfaces.
   * Site reconstructions are visual-only: their triangles must never become
   * probe points, measurement endpoints, navigation pivots or refined pins.
   * Visual composition and model occlusion use separate rendering passes.
   */
  private _castSurfaces(): SurfaceRayHit | null {
    return castRenderedSurfaces(this._surfaceRaycaster, [...this.bodyMeshes.values()], this.scaleFactor);
  }

  /**
   * Surface discovery: the authoritative surface under an NDC position, as a
   * `SurfacePoint`. Visual-only reconstructions never participate.
   */
  private _discoverSurface(ndcX: number, ndcY: number, sampleTerrain = true): { point: SurfacePoint; cameraRangeKm: number; ray: SurfaceRayHit } | null {
    // Reused: this runs every frame the pointer moves while probing.
    const raycaster = this._surfaceRaycaster;
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    raycaster.far = Infinity;
    const hit = this._castSurfaces();
    if (!hit) return null;
    const cameraRangeKm = hit.worldPoint.distanceTo(this.camera.position) / this.scaleFactor;
    const point = this._surfacePointFromHit(hit, (radiusKm, latDeg) => {
      // A pixel's width across the ray at that range, stretched by the angle
      // the ray meets the surface at (the radial direction if it has no face).
      const pixelSpanKm = cameraRangeKm * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2) /
        Math.max(1, this.renderer.domElement.clientHeight);
      const center = hit.bm.getWorldPosition(new THREE.Vector3());
      const normal = hit.normal ?? hit.worldPoint.clone().sub(center).normalize();
      return pointerResolution(pixelSpanKm, normal.dot(raycaster.ray.direction), radiusKm, latDeg);
    }, sampleTerrain);
    return point ? { point, cameraRangeKm, ray: hit } : null;
  }

  /**
   * A rendered surface hit as a `SurfacePoint`: body-fixed position,
   * coordinates, the hit's height and datum, and the terrain sample there.
   * `resolutionAt` says how finely the point was placed.
   */
  private _surfacePointFromHit(
    ray: SurfaceRayHit,
    resolutionAt: (radiusKm: number, latDeg: number) => PointerResolution,
    sampleTerrain = true,
  ): SurfacePoint | null {
    const bm = ray.bm;
    const bodyCenter = new THREE.Vector3();
    bm.getWorldPosition(bodyCenter);

    // Vector from body center to hit, converted to km in the inertial Y-up frame
    const km = ray.worldPoint.clone().sub(bodyCenter).divideScalar(this.scaleFactor);

    // Globes use Y-up geometry; DSKs retain native body-fixed Z-up axes.
    // Use the rendered DSK attitude instead of the hidden placeholder.
    const isDsk = ray.source === 'dsk';
    const toBodyFixed = isDsk
      ? bm.bodyToWorldQuaternion(new THREE.Quaternion()).invert()
      : bm.mesh.quaternion.clone().invert();
    km.applyQuaternion(toBodyFixed);

    // Body-fixed geometry Y-up → body-fixed ECEF Z-up:
    //   geoX = bodyX, geoY = bodyZ (pole), geoZ = -bodyY
    const ecefX = km.x;
    const ecefY = isDsk ? km.y : -km.z;
    const ecefZ = isDsk ? km.z : km.y;

    const r = Math.sqrt(ecefX * ecefX + ecefY * ecefY + ecefZ * ecefZ);
    if (r < 1e-10) return null;

    const coordinates = isDsk ? null : bm.surfaceCoordinates;
    const terrainPosition = coordinates ? bodyFixedToSurfacePosition({ xKm: ecefX, yKm: ecefY, zKm: ecefZ }, coordinates) : null;
    const latDeg = terrainPosition?.latDeg ?? (Math.asin(Math.max(-1, Math.min(1, ecefZ / r))) * (180 / Math.PI));
    const lonDeg = terrainPosition?.lonDeg ?? (Math.atan2(ecefY, ecefX) * (180 / Math.PI));
    // The rendered intersection is the point. Decoded CPU terrain at the
    // same place is its own record, and becomes the point's altitude only
    // when the terrain is the surface that was hit.
    const terrainSample = isDsk || !sampleTerrain ? null : bm.sampleTerrainBodyFixed({ xKm: ecefX, yKm: ecefY, zKm: ecefZ });
    const resolution = resolutionAt(r, latDeg);
    // An irregular plate surface does not define a spherical altitude datum.
    const hit: SurfacePoint['hit'] = { heightKm: null, datum: null };
    if (!isDsk) {
      const hitHeightKm = terrainPosition?.heightKm ?? (r - bm.terrainReferenceRadiusAt(latDeg));
      const terrainDatum = bm.terrainDatum;
      const radii = bm.body.radii;
      // Equal radii are a sphere, whatever field they came in.
      const oblate = !!radii && (radii[0] !== radii[1] || radii[0] !== radii[2]);
      // The hit uses the grid/probe coordinate reference. A decoded terrain
      // sample keeps its independent physical datum and provenance below.
      const hitDatum: SurfaceDatum = terrainPosition && terrainDatum && isSupportedGeodeticDatum(terrainDatum)
        ? { ...terrainDatum, origin: 'terrain' }
        : {
            referenceShape: radii && oblate
              ? { kind: 'ellipsoid', radiiKm: [radii[0], radii[1], radii[2]] }
              : { kind: 'sphere', radiusKm: radii ? radii[0] : bm.displayRadius },
            verticalDatum: oblate ? 'ellipsoid' : 'reference-sphere',
            heightConvention: coordinates?.datum.heightConvention ?? 'radial',
            origin: 'body-shape',
          };
      hit.heightKm = hitHeightKm;
      hit.datum = hitDatum;
    }
    const sample = terrainSample ? {
      elevationKm: terrainSample.elevationKm,
      datum: { ...terrainSample.datum, origin: 'terrain' as const },
      sourceId: terrainSample.source.id,
      ...(terrainSample.tileId ? { tileId: terrainSample.tileId } : {}),
    } : undefined;

    const point: SurfacePoint = {
      bodyName: bm.body.name,
      frame: bm.bodyFixedFrame,
      bodyFixedPositionKm: [ecefX, ecefY, ecefZ],
      source: ray.source,
      latDeg,
      lonDeg,
      latitudeKind: coordinates?.latitudeType ?? 'planetocentric',
      resolution,
      hit,
      ...resolveSurfaceAltitude(ray.source, hit, sample),
    };
    if (ray.normal) {
      // Match the position conversion; DSK normals are already Z-up.
      const n = ray.normal.clone().applyQuaternion(toBodyFixed).normalize();
      point.surfaceNormal = isDsk ? [n.x, n.y, n.z] : [n.x, -n.z, n.y];
    }
    return point;
  }

  /** Cached terrain elevation per body for camera clamp (samples every 5 frames). */
  private _terrainClampCache = new Map<string, { elevationKm: number; frame: number }>();
  /** Cached terrain elevation per surface-locked body (samples every 10 frames). */
  private _surfaceLockElevCache = new Map<string, { elevationKm: number; frame: number }>();
  /** Per-waypoint terrain elevations cached for WaypointTrajectory bodies in
   *  aboveTerrain mode. Built up as tiles load; once we have ≥1 sample we use
   *  these (interpolated along time) as the ground reference instead of
   *  sampling the body's current local terrain — that keeps the body flying
   *  at constant altitude relative to the takeoff/landing terrain rather than
   *  bobbing with every terrain feature it crosses. Outer key = body name. */
  private _waypointTerrainCache = new Map<string, Map<number, number>>();

  /**
   * Reposition the sun DirectionalLight and its shadow camera frustum.
   * The light's position is the sun. Its target is the first body flagged
   * `castShadow: true` (small spacecraft on a body's surface), so the shadow
   * camera ortho frustum can sit tightly around the caster. With no caster,
   * shadow casting is disabled.
   */
  private updateSunLightAndShadow(sun: BodyMesh): void {
    const light = this.sunLight!;
    light.position.copy(sun.position);

    let caster: BodyMesh | null = null;
    for (const bm of this.bodyMeshes.values()) {
      if (bm.body.geometryData?.castShadow === true) { caster = bm; break; }
    }

    if (!caster) {
      light.castShadow = false;
      // Aim at the streamed surface being viewed, so its Sun direction is the
      // Sun direction *there*. The scene origin is the camera's origin body,
      // which is only the same on that body. No such surface: origin, as before.
      const receiver = this.illuminationReceiver();
      if (!receiver || !aimSunLight(light, sun.position, receiver)) {
        light.position.copy(sun.position);
        light.target.position.set(0, 0, 0);
        light.target.updateMatrixWorld();
      }
      return;
    }

    light.castShadow = true;
    light.target.position.copy(caster.position);
    light.target.updateMatrixWorld();

    // Tight ortho frustum centered on the caster. Sized for small surface
    // assets (helicopter / drone, ~1–2 m mesh, casting a few-m shadow on the
    // adjacent terrain). `scaleFactor` is 1e-6 — 1 m = 1e-9 scene units, so a
    // ±50 m frustum is ±5e-8 (NOT ±5e-5; previous version was 1000× too big,
    // making the 1.2 m helicopter sub-pixel in a 1024² shadow map → invisible).
    const cam = light.shadow.camera;
    const dist = sun.position.distanceTo(caster.position);
    const halfSize = 5e-8;   // ±50 m perpendicular to sun direction
    const halfDepth = 1e-7;  // ±100 m along sun direction
    cam.near = Math.max(1e-9, dist - halfDepth);
    cam.far = dist + halfDepth;
    cam.left = -halfSize;
    cam.right = halfSize;
    cam.top = halfSize;
    cam.bottom = -halfSize;
    cam.updateProjectionMatrix();
  }

  private readonly _shadowQuat = new THREE.Quaternion();

  /** Additional views (an active instrument view) whose frustum contains `bm`, with the pixels it subtends there. */
  private surfaceViewsOf(bm: BodyMesh, views: readonly import('./DskVisualTiles.js').DskView[]): (import('./DskVisualTiles.js').DskView & { screenPx: number })[] {
    const out: (import('./DskVisualTiles.js').DskView & { screenPx: number })[] = [];
    if (!bm.visible) return out;
    const radius = bm.displayRadius * this.scaleFactor;
    for (const view of views) {
      if (view.camera === this.camera) continue;
      this.surfaceFrustum.setFromProjectionMatrix(this.dskViewProjection.multiplyMatrices(view.camera.projectionMatrix, view.camera.matrixWorldInverse));
      this.dskBounds.center.copy(bm.position);
      this.dskBounds.radius = radius;
      if (!this.surfaceFrustum.intersectsSphere(this.dskBounds)) continue;
      out.push({ ...view, screenPx: surfaceScreenPixels(view, bm.position, radius) });
    }
    return out;
  }
  private readonly surfaceFrustum = new THREE.Frustum();
  /** Bodies whose streamed surface the active instrument view draws. */
  private readonly instrumentSurfaces = new WeakSet<BodyMesh>();

  /**
   * #205: refresh a body's terrain shadow around what each camera is looking at.
   * Each view has its own fixed-size clipmap, centred on and expressed for its own camera.
   */
  private updateTerrainSolarShadow(bm: BodyMesh, views: readonly import('./DskVisualTiles.js').DskView[] = [], mainDrawn = true): void {
    const sun = this.bodyMeshes.get('Sun');
    if (!sun || sun === bm) return;
    this.camera.updateMatrixWorld();
    const body = { bodyPosition: bm.position, bodyToScene: bm.bodyToWorldQuaternion(this._shadowQuat),
      sunPosition: sun.position, scaleFactor: this.scaleFactor };
    bm.updateSolarShadow({ ...body, camera: this.camera, focus: this.terrainShadowFocus(bm) },
      views.map(({ camera, height }) => {
        const focus = this.terrainShadowFocus(bm, camera, null);
        return { ...body, camera, focus, footprint: this.imagedFootprint(bm, camera, height, focus) };
      }), mainDrawn);
  }

  /** Directions from the body's centre to the ground under points spread across a camera's image, on its reference sphere; scene axes. */
  private imagedGround(bm: BodyMesh, camera: THREE.Camera, points: readonly (readonly [number, number])[]): THREE.Vector3[] {
    const sphere = new THREE.Sphere(bm.position, bm.displayRadius * this.scaleFactor), ray = new THREE.Ray(camera.position);
    return points.flatMap(([x, y]) => {
      ray.direction.set(x, y, 0.5).unproject(camera).sub(camera.position).normalize();
      const hit = ray.intersectSphere(sphere, new THREE.Vector3());
      return hit ? [hit.sub(bm.position).normalize()] : [];
    });
  }

  /** Half-extent of the ground a camera images around `focus`, and the ground size of one pixel at its centre, km. */
  private imagedFootprint(bm: BodyMesh, camera: THREE.PerspectiveCamera, height: number, focus: THREE.Vector3): { halfKm: number; pixelKm: number } {
    const centre = focus.clone().sub(bm.position).normalize(), edge = [-1, 0, 1];
    const rays = edge.flatMap(x => edge.map(y => [x, y] as const));
    const ground = this.imagedGround(bm, camera, rays);
    const range = camera.position.distanceTo(focus) / this.scaleFactor;
    // Past the limb the ground runs to the horizon.
    const R = bm.displayRadius, radius = camera.position.distanceTo(bm.position) / this.scaleFactor;
    const horizon = ground.length < rays.length ? Math.acos(Math.min(1, R / Math.max(R, radius))) : 0;
    return { halfKm: R * Math.max(horizon, ...ground.map(d => d.angleTo(centre))),
      pixelKm: 2 * range / (camera.projectionMatrix.elements[5] * Math.max(1, height)) };
  }

  /**
   * Terrain-shadow diagnostics per view, main first: which maps are bound, their tier, how much of the imaged ground
   * they cover and at what detail, unknown terrain, and whether they are building or lag the Sun. Not for the ordinary UI.
   */
  terrainShadowViews(bodyName: string): ViewSolarShadowStatus[] {
    const instrument = this.instrumentView;
    return [null, ...(instrument?.active ? [instrument.camera] : [])].flatMap(camera => this.viewShadowStatus(bodyName, camera, 15) ?? []);
  }

  /** For still pictures, when the view is placed: choose streamed imagery's detail and grid spacing anew, not kept from the view before. */
  restartDetail(): void { for (const bm of this.bodyMeshes.values()) bm.restartDetail(); }
  /** For still pictures, when the ground is loaded: build terrain shadows anew, not kept where an earlier view put them, in few long frames. */
  restartTerrainShadows(budgetMs = 200): void { for (const bm of this.bodyMeshes.values()) bm.restartSolarShadows(budgetMs); }
  /** The terrain shadows drawn in the main view, or with `instrument` in the detector's, will not change while the view and the loaded terrain stay. */
  terrainShadowsSettled(instrument = false): boolean {
    const camera = instrument && this.instrumentView?.active ? this.instrumentView.camera : null;
    return [...this.bodyMeshes.values()].every(bm => !bm.hasSolarShadow || !bm.visible || bm.solarShadowSettled(camera));
  }

  /** `camera` null: the main view. `n` × `n` points across the image. */
  private viewShadowStatus(bodyName: string, camera: THREE.PerspectiveCamera | null, n: number): ViewSolarShadowStatus | null {
    const bm = this.bodyMeshes.get(bodyName);
    if (!bm?.hasSolarShadow) return null;
    const eye = camera ?? this.camera, at = Array.from({ length: n }, (_, i) => -0.97 + 1.94 * i / (n - 1));
    const toBody = bm.bodyToWorldQuaternion(new THREE.Quaternion()).invert();
    const ground = this.imagedGround(bm, eye, at.flatMap(x => at.map(y => [x, y] as const)));
    const height = (camera ? this.instrumentView!.imageHeight : this.renderer.domElement.clientHeight) * this.renderer.getPixelRatio();
    const focus = this.terrainShadowFocus(bm, eye, camera ? null : undefined);
    return bm.viewShadowStatus(camera, ground.map(d => d.applyQuaternion(toBody).toArray()), this.imagedFootprint(bm, eye, height, focus));
  }

  /**
   * Clipmap centre: the ground under the camera, moved toward what the camera looks at (the orbit target when it is a
   * surface point, else where the view ray meets the body) by at most four camera altitudes: an orbit view tilted up to
   * ~75° keeps its target at the centre, and a grazing view or a far target cannot pull the fine levels away from the
   * terrain in front of the camera (a ground point's level texel stays within ~5/128 of its distance from the camera).
   */
  private terrainShadowFocus(bm: BodyMesh, camera: THREE.Camera = this.camera,
    orbitTarget: THREE.Vector3 | null = this.cameraController.controls.target): THREE.Vector3 {
    const centre = bm.position, cam = camera.position, R = bm.displayRadius * this.scaleFactor;
    const up = cam.clone().sub(centre);
    const altitude = up.length() - R;
    up.normalize();
    const nadir = centre.clone().addScaledVector(up, R);
    if (!(altitude > 0)) return nadir;
    const targetR = orbitTarget?.distanceTo(centre) ?? 0;
    let look: THREE.Vector3 | null = orbitTarget && targetR > 0.8 * R && targetR < 1.2 * R ? orbitTarget.clone() : null;
    if (!look) {
      const ray = new THREE.Ray(cam.clone(), camera.getWorldDirection(new THREE.Vector3()));
      look = ray.intersectSphere(new THREE.Sphere(centre, R), new THREE.Vector3());
    }
    if (!look) return nadir;
    const shift = look.sub(nadir);
    shift.addScaledVector(up, -shift.dot(up));
    if (shift.length() > 4 * altitude) shift.setLength(4 * altitude);
    return nadir.add(shift);
  }

  /**
   * Terrain-cast solar shadows (#205) on terrain with CPU heights (cube-sphere grids, quantized mesh): `'off'`, or a
   * quality (`low` | `medium` | `high`) that turns them on **even where the catalog does not configure them**; `null`
   * (the default) follows the catalog. Applies to bodies whose terrain loads later too. Off in `flood` mode, which has no Sun.
   */
  setTerrainShadowMode(mode: 'off' | SolarShadowQuality | null): void {
    this._terrainShadowMode = mode;
    for (const bm of this.bodyMeshes.values()) bm.setSolarShadowMode(mode);
  }
  private _terrainShadowMode: 'off' | SolarShadowQuality | null = null;

  /**
   * What the viewer's control shows: null when no body has terrain a shadow can be built from, else the effective mode
   * (the choice made, or what the catalog configured: `off` when nothing is), and the least-finished clipmap state and
   * largest unknown fraction across the bodies that have one, whether their drawn terrain is acquisition-lit, and the
   * bodies whose shadows, though asked for, are off because of the device's texture units, with why (#428).
   */
  terrainShadowSummary(): { mode: 'off' | SolarShadowQuality; state: SolarShadowStatus['state'] | null; unknownFraction: number; coarseFraction: number; bakedOnly: boolean; limited: { body: string; limit: TerrainTextureLimit }[] } | null {
    const rank: Record<SolarShadowStatus['state'], number> = { off: 0, 'out-of-range': 1, building: 2, partial: 3, ready: 4 };
    const order = ['off', 'low', 'medium', 'high'] as const;
    const limited: { body: string; limit: TerrainTextureLimit }[] = [];
    let supported = false, bakedOnly = true, mode: 'off' | SolarShadowQuality = 'off', worst: SolarShadowStatus['state'] | null = null, unknown = 0, coarse = 0;
    for (const [name, bm] of this.bodyMeshes) {
      const support = bm.solarShadowSupport;
      if (!support?.supported) continue;
      supported = true;
      bakedOnly &&= support.bakedOnly;
      if (support.limit) limited.push({ body: name, limit: support.limit });
      // The control shows the choice made; the reason a body cannot draw it goes beside it (`limited`).
      const shown = support.limit ? support.requested ?? support.mode : support.mode;
      if (order.indexOf(shown) > order.indexOf(mode)) mode = shown;
      const s = bm.solarShadowStatus;
      if (!s || support.mode === 'off') continue;
      if (worst === null || rank[s.state] < rank[worst]) worst = s.state;
      unknown = Math.max(unknown, ...s.levels.map(l => l.unknownFraction));
      coarse = Math.max(coarse, s.levels[0]?.coarseFraction ?? 0);
    }
    return supported ? { mode, state: worst, unknownFraction: unknown, coarseFraction: coarse, bakedOnly, limited } : null;
  }

  /** Residency and quality of a body's terrain-shadow clipmap, or null when it has none. */
  terrainShadowStatus(bodyName: string): SolarShadowStatus | null {
    return this.bodyMeshes.get(bodyName)?.solarShadowStatus ?? null;
  }

  /** Debug view of the terrain shadow: see `SolarShadowDebugMode`. */
  setTerrainShadowDebug(mode: SolarShadowDebugMode): void {
    for (const bm of this.bodyMeshes.values()) bm.setSolarShadowDebug(mode);
  }

  private readonly _illumCandidates: { position: THREE.Vector3; radius: number }[] = [];

  /** Scene position of the streamed surface the Sun light should be aimed at, or null. */
  private illuminationReceiver(): THREE.Vector3 | null {
    const candidates = this._illumCandidates;
    candidates.length = 0;
    for (const bm of this.bodyMeshes.values()) {
      if (!(bm.hasTerrain || bm.hasSurfaceTiles) || !bm.present || !bm.visible) continue;
      candidates.push({ position: bm.position, radius: bm.displayRadius * this.scaleFactor });
    }
    return pickIlluminationReceiver(this.camera.position, candidates)?.position ?? null;
  }

  /**
   * Sun elevation/azimuth and incidence at a planetocentric latitude/longitude
   * on `bodyName`, at the current simulation time. For fixed-pose diagnostics
   * and screenshot captions (#204). Null if the body or Sun is not in the scene.
   */
  solarGeometryAt(bodyName: string, latitudeDeg: number, longitudeDeg: number): SolarGeometry | null {
    const bm = this.bodyMeshes.get(bodyName);
    const sun = this.bodyMeshes.get('Sun');
    if (!bm || !sun) return null;
    // Body-fixed (Z north) to world. `mesh.quaternion` also carries the globe
    // geometry's own axis rotation, so it is not that frame.
    return solarGeometryAt(bm.position, bm.bodyToWorldQuaternion(new THREE.Quaternion()), sun.position,
      bm.displayRadius * this.scaleFactor, latitudeDeg, longitudeDeg);
  }

  /**
   * Fixed-pose diagnostic of the **unshadowed direct solar term** a surface
   * receiver gets in the current lighting mode (#204): `sunIntensity × cos(incidence)`
   * for a surface whose normal is the local radial, or for `normal` (body-fixed
   * east/north/up components) to probe a slope. Zero past the terminator and in
   * `flood`. Ambient and baked terms are not included, and neither is terrain
   * occlusion (#205): a receiver facing the Sun can still be behind a ridge.
   * The result does not depend on the camera or on what it can see.
   */
  directSolarTermAt(
    bodyName: string, latitudeDeg: number, longitudeDeg: number,
    normal: { east: number; north: number; up: number } = { east: 0, north: 0, up: 1 },
  ): (SolarGeometry & { mode: 'natural' | 'shadow' | 'flood'; physical: boolean; directTerm: number }) | null {
    const g = this.solarGeometryAt(bodyName, latitudeDeg, longitudeDeg);
    if (!g) return null;
    const el = g.elevationDeg * Math.PI / 180, az = g.azimuthDeg * Math.PI / 180;
    const n = new THREE.Vector3(normal.east, normal.north, normal.up).normalize();
    // Sun direction in the local east/north/up frame.
    const cosEl = Math.cos(el);
    const sunEnu = new THREE.Vector3(cosEl * Math.sin(az), cosEl * Math.cos(az), Math.sin(el));
    const params = LIGHTING_MODES[this._lightingMode];
    return { ...g, mode: this._lightingMode, physical: params.physical,
      directTerm: params.sunIntensity * Math.max(0, n.dot(sunEnu)) };
  }

  /** Recompute eclipse shadow occluder lists for all bodies and push to shader uniforms. */
  private updateShadowOccluders(): void {
    // Eclipse shadows only apply in natural lighting; flood/shadow modes illuminate uniformly.
    const sunBmAny = this.bodyMeshes.get('Sun');
    if (this._lightingMode !== 'natural') {
      for (const bm of this.bodyMeshes.values()) {
        if (bm.hasShadowReceiving) bm.setShadowOccluders([], new THREE.Vector3(), 0);
      }
      // Rings keep sun-direction shading but drop the eclipse occluders so the
      // look stays consistent with the bodies in flood/shadow modes.
      const sunPosFb = sunBmAny ? sunBmAny.position : new THREE.Vector3();
      const sunRadiusFb = this._sunRadiusKm * this.scaleFactor;
      for (const [, { ring }] of this.ringMeshes) {
        ring.setShadowOccluders([], sunPosFb, sunRadiusFb);
      }
      return;
    }
    const sunBm = sunBmAny;
    if (!sunBm) return;
    const sunPos = sunBm.position;
    const sunRadius = this._sunRadiusKm * this.scaleFactor;

    // Candidate occluders: non-star, non-emissive, large enough to cast a meaningful shadow.
    // Small bodies (spacecraft, drones) use Three.js shadow maps via the dedicated
    // model-shadow DirectionalLight — eclipse-shader occlusion handles only planet/moon scale.
    const candidates = [...this.bodyMeshes.values()].filter(bm =>
      bm.body.classification !== 'star' &&
      bm.body.geometryData?.emissive !== true &&
      // A body with no declared radii and no loaded model falls back to a
      // per-classification display size — 100 km for barycenters and anything
      // unclassified, which is exactly the threshold below. Those spheres are
      // framing hints, not geometry, and a barycenter sitting on its planet's
      // center (or on the sun) casts a shadow nothing in the scene explains.
      bm.hasMeasuredRadius &&
      // A body not in the scene right now casts nothing.
      bm.present &&
      bm.displayRadius >= this._shadowMinOccluderKm &&
      // Bodies rendered by a custom visualizer don't have a real sphere — their
      // displayRadius is just a hint for label/flyTo framing, not the actual
      // visual size. Excluding them prevents spurious shadow disks under
      // surface-locked bodies (ground stations, rovers).
      !this._visualizers.has(bm.body.geometryType ?? '') &&
      // Surface-locked bodies sit on (or just above) the parent's surface — handled
      // by the per-mesh shadow map instead of the analytical eclipse shader.
      !bm.body.geometryData?.surfaceLock,
    );

    this._shadowOccluderCache.clear();
    for (const receiver of this.bodyMeshes.values()) {
      if (receiver.body.classification === 'star') continue;
      if (receiver.body.geometryData?.emissive === true) continue;

      // Keep only the occluders whose penumbra actually reaches this receiver,
      // ranked by how centered the receiver sits in it. Ranking by apparent
      // size instead would hand the slots to the same few moons every frame
      // regardless of where they are in their orbits — see
      // `selectShadowOccluders`.
      const occluders = selectShadowOccluders(
        candidates
          .filter(c => c !== receiver)
          .map(c => ({ pos: c.position, radius: c.displayRadius * this.scaleFactor })),
        receiver.position,
        receiver.displayRadius * this.scaleFactor,
        sunPos,
        sunRadius,
      );

      this._shadowOccluderCache.set(receiver.body.name, occluders);
      if (receiver.hasShadowReceiving) {
        receiver.setShadowOccluders(occluders, sunPos, sunRadius);
      }
    }

    // Rings: same relevance test from the ring's perspective. Unlike bodies,
    // the parent planet is NOT filtered out — it sits at the ring's center and
    // is the dominant shadow caster (the dark arc on the night-side rings).
    for (const [, { ring }] of this.ringMeshes) {
      const ringOccluders = selectShadowOccluders(
        candidates.map(c => ({ pos: c.position, radius: c.displayRadius * this.scaleFactor })),
        ring.position,
        ring.outerRadius * this.scaleFactor,
        sunPos,
        sunRadius,
      );
      ring.setShadowOccluders(ringOccluders, sunPos, sunRadius);
    }
  }

  /**
   * Clamp surface-locked bodies (rovers, landers) to the parent's terrain surface.
   * Adjusts the body's radial distance from its parent so it sits on the rendered terrain.
   */
  private clampSurfaceLockedBodies(): void {
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.body.geometryData?.surfaceLock) continue;
      // surfaceLock = terrain-clamp + always-show-model behavior. Only
      // WaypointTrajectory wants the terrain clamp (its `alt` is authored as
      // height-above-terrain or above-reference, and the renderer pins the
      // body to the sampled terrain). Other trajectory types — InterpolatedStates,
      // SpiceTrajectory, Composite arcs — have absolute Cartesian positions and
      // must NOT be clamped; for them surfaceLock only governs visibility.
      const traj = bm.body.trajectory;
      if (!(traj instanceof WaypointTrajectory)) continue;
      if (traj.useAbsoluteAlt || bm.body.surfaceTrajectory) continue;
      const lockSpec = bm.body.geometryData.surfaceLock;
      // "aboveTerrain" mode: trajectory altitude is height above local terrain.
      // Renderer samples terrain at the body's lat/lon and offsets the body
      // (or its parent, if the body is the origin) so the body sits exactly
      // `trajectory_alt` above the live terrain — works across varying terrain.
      const aboveTerrain = lockSpec === 'aboveTerrain'
        || (typeof lockSpec === 'object' && lockSpec !== null && (lockSpec as { mode?: string }).mode === 'aboveTerrain');
      const isOrigin = bm.body.name === this.cameraController.originBody?.body.name;
      // Snap mode on the origin body would move it off (0,0,0) and break CRR.
      // aboveTerrain on the origin body is handled below by shifting the parent
      // body instead, keeping the origin body at (0,0,0).
      if (isOrigin && !aboveTerrain) continue;
      const parentName = bm.body.parentName;
      if (!parentName) continue;
      const parentBm = this.bodyMeshes.get(parentName);
      if (!parentBm || !parentBm.hasTerrain) continue;

      // Get body direction from parent center
      const toBody = _clampTmpVec.copy(bm.position).sub(parentBm.position);
      const dist = toBody.length();
      if (dist < 1e-20) continue;

      // Convert to body-fixed lat/lon for terrain sampling
      const sf = this.scaleFactor;
      const invQ = _clampTmpQuat.copy(parentBm.mesh.quaternion).invert();
      const kmVec = _clampTmpVec2.copy(toBody).divideScalar(sf).applyQuaternion(invQ);
      const ecefX = kmVec.x;
      const ecefY = -kmVec.z;
      const ecefZ = kmVec.y;
      const r = Math.sqrt(ecefX * ecefX + ecefY * ecefY + ecefZ * ecefZ);
      if (r < 1e-10) continue;

      const bodyFixedPoint = { xKm: ecefX, yKm: ecefY, zKm: ecefZ };
      const terrainPosition = parentBm.terrainBodyFixedToGeodetic(bodyFixedPoint);
      if (!terrainPosition) continue;
      const latDeg = terrainPosition.latDeg;

      // Sample terrain elevation at most every 10 frames — surface-locked bodies move slowly
      // and CPU sampling is cached to avoid unnecessary work. Use the cached
      // elevation on intermediate frames.
      const bodyKey = bm.body.name;
      const frame = this._renderDebugFrame;
      const cached = this._surfaceLockElevCache.get(bodyKey);
      let sample: { elevationKm: number } | null = null;
      if (!cached || frame - cached.frame >= 10) {
        sample = parentBm.sampleTerrainBodyFixed(bodyFixedPoint);
        if (sample) this._surfaceLockElevCache.set(bodyKey, { elevationKm: sample.elevationKm, frame });
      } else {
        sample = cached;
      }

      // For WaypointTrajectory bodies in aboveTerrain mode, sample terrain at
      // each waypoint's lat/lon (whenever the tile arrives) and cache. Once we
      // have ≥1 sample, use the cached samples interpolated along time as the
      // ground reference instead of the body's CURRENT local terrain — keeps
      // the body at constant absolute altitude rather than bumping with every
      // hill it crosses.
      let waypointGroundKm: number | null = null;
      if (aboveTerrain && bm.body.trajectory instanceof WaypointTrajectory) {
        const wps = bm.body.trajectory.waypoints;
        let perBodyCache = this._waypointTerrainCache.get(bodyKey);
        if (!perBodyCache) {
          perBodyCache = new Map();
          this._waypointTerrainCache.set(bodyKey, perBodyCache);
        }
        if (perBodyCache.size < wps.length && frame % 10 === 0) {
          for (let wi = 0; wi < wps.length; wi++) {
            if (perBodyCache.has(wi)) continue;
            const w = wps[wi];
            const s = parentBm.sampleTerrainElevation(w.latDeg, w.lonDeg);
            if (s) perBodyCache.set(wi, s.elevationKm);
          }
        }
        if (perBodyCache.size > 0) {
          // Build the (et, terrainElev) curve from whatever waypoints we've
          // sampled so far; linearly interpolate at the body's current time.
          const known: Array<{ et: number; elev: number }> = [];
          for (let wi = 0; wi < wps.length; wi++) {
            const elev = perBodyCache.get(wi);
            if (elev != null) known.push({ et: wps[wi].et, elev });
          }
          if (known.length > 0) {
            const et = this.universe.time;
            if (et <= known[0].et || known.length === 1) {
              waypointGroundKm = known[0].elev;
            } else if (et >= known[known.length - 1].et) {
              waypointGroundKm = known[known.length - 1].elev;
            } else {
              let i = 0;
              while (i < known.length - 1 && et > known[i + 1].et) i++;
              const a = known[i], b = known[i + 1];
              const u = (et - a.et) / (b.et - a.et);
              waypointGroundKm = a.elev + u * (b.elev - a.elev);
            }
          }
        }
      }

      const referenceRadiusKm = parentBm.terrainReferenceRadiusAt(latDeg);
      const spiceElevKm = dist / sf - referenceRadiusKm;
      if (sample) {
        let targetR: number | null = null;
        if (aboveTerrain) {
          // trajectory's "altitude" is height above terrain. Prefer the
          // pre-sampled waypoint reference (smooth) when available; fall back
          // to the body's current local terrain sample otherwise.
          const groundKm = waypointGroundKm ?? sample.elevationKm;
          targetR = (referenceRadiusKm + groundKm + spiceElevKm + 0.00001) * sf;
        } else if (Math.abs(sample.elevationKm - spiceElevKm) < 1.0) {
          // snap mode: pin to terrain when trajectory and terrain agree within 1 km.
          targetR = (referenceRadiusKm + sample.elevationKm + 0.00001) * sf;
        }
        if (targetR !== null && Math.abs(dist - targetR) > 1e-15) {
          if (isOrigin) {
            // Body is at (0,0,0) and we must keep it there for CRR. Instead,
            // scale the parent's position so that |body - parent| = targetR.
            // This shifts the parent (and visually, the planet's surface) so
            // the body still appears at the right altitude above terrain.
            const scale = targetR / dist;
            parentBm.position.multiplyScalar(scale);
          } else {
            toBody.normalize().multiplyScalar(targetR);
            bm.position.copy(parentBm.position).add(toBody);
          }
        }
      }
    }
  }

  /**
   * The ground's distance from `bm`'s centre under the camera, km, from the
   * terrain elevation the surface clamp last sampled there; null without
   * terrain or before the clamp has sampled it. Lets control speeds measure
   * height above a crater floor or a basin below the datum, not above the
   * reference radius.
   */
  private groundRadiusUnderCameraKm(bm: BodyMesh): number | null {
    if (!bm.hasTerrain) return null;
    const cached = this._terrainClampCache.get(bm.body.name);
    if (!cached) return null;
    const sf = this.scaleFactor;
    const local = _clampTmpVec.copy(this.camera.position).sub(bm.position).divideScalar(sf)
      .applyQuaternion(_clampTmpQuat.copy(bm.mesh.quaternion).invert());
    // Y-up mesh frame → body-fixed Z-up.
    const position = bm.terrainBodyFixedToGeodetic({ xKm: local.x, yKm: -local.z, zKm: local.y });
    return position ? bm.terrainReferenceRadiusAt(position.latDeg) + cached.elevationKm : null;
  }

  /**
   * Push camera out if it's inside any body's surface.
   * For bodies with terrain, queries actual terrain elevation at the camera's
   * lat/lon so the camera can descend into craters but never go below the
   * visible terrain surface.
   */
  /**
   * How far, km, this frame's surface clamp pushed the camera out of a body's
   * ground (0 when it did not): a diagnostic for navigation that lands near
   * terrain, such as surface navigation's (#190) instrumentation.
   */
  get cameraClampCorrectionKm(): number { return this._cameraClampCorrectionKm; }
  private _cameraClampCorrectionKm = 0;
  private _pendingCubeCameraClamp: { body: BodyMesh; focus: BodyMesh; requested: THREE.Vector3;
    clamped: THREE.Vector3; target: THREE.Vector3 } | null = null;

  private clampCameraAboveSurfaces({ cubeOnly = false, resetCorrection = true }: { cubeOnly?: boolean; resetCorrection?: boolean } = {}): boolean {
    const cam = this.camera.position;
    if (resetCorrection) this._cameraClampCorrectionKm = 0;
    let pushed = false;
    const MARGIN_KM = 0.002; // 2m above terrain surface (eye-height for ground-level viewing)

    // When the camera is tracking OR flying to a surface-locked body
    // (rover/lander), skip the clamp on its parent body. The clamp prevents
    // going through terrain, but inspecting a surface-locked body requires the
    // camera to share the body's altitude — at the rover's location, the
    // terrain IS the rover's altitude, so the clamp would push the camera away
    // at exactly the distance that's "max zoom in" to the rover. Using
    // focusBody (vs trackedBody) makes the skip engage during the flyTo
    // animation too, so the zoom doesn't visibly bounce off the clamp surface.
    const focus = this.cameraController.focusBody;
    const skipParentName = focus?.body.geometryData?.surfaceLock
      ? focus.body.parentName
      : null;

    // A cold cut to an absolute rover pose can encounter a coarse resident
    // triangle kilometres above the eventual ground. Keep the camera safe
    // while loading, then recover the requested pose if it has stayed parked.
    // Any camera/target input cancels this reservation. Never move the rover
    // or its site mesh, and never recover below either physical or drawn ground.
    const pending = this._pendingCubeCameraClamp;
    if (resetCorrection && pending) {
      const bm = pending.body;
      const inv = bm.mesh.quaternion.clone().invert();
      const local = (p: THREE.Vector3) => p.clone().sub(bm.position).divideScalar(this.scaleFactor).applyQuaternion(inv);
      const parked = focus === pending.focus && this.bodyMeshes.get(bm.body.name) === bm
        && local(cam).distanceTo(pending.clamped) < 1e-7
        && local(this.cameraController.controls.target).distanceTo(pending.target) < 1e-7;
      if (!parked) this._pendingCubeCameraClamp = null;
      else {
        const p = pending.requested;
        const nav = bm.terrainNavigationSurface({ xKm: p.x, yKm: -p.z, zKm: p.y });
        if (nav?.radiusKm != null) {
          const restored = p.clone().setLength(Math.max(p.length(), nav.radiusKm + MARGIN_KM));
          cam.copy(restored).applyQuaternion(bm.mesh.quaternion).multiplyScalar(this.scaleFactor).add(bm.position);
          pending.clamped.copy(restored);
          if (nav.settled) this._pendingCubeCameraClamp = null;
        }
      }
    }

    // DEBUG: enable with window.__clampDebug = true
    if (typeof window !== 'undefined' && (window as any).__clampDebug) {
      console.log(`[clamp] focus=${focus?.body.name ?? 'null'} surfaceLock=${focus?.body.geometryData?.surfaceLock ?? false} skip=${skipParentName ?? 'none'}`);
    }

    for (const bm of this.bodyMeshes.values()) {
      if (bm.body.geometryType !== 'Globe' && bm.body.geometryType !== 'Ellipsoid') continue;
      if (cubeOnly && !bm.terrainCubeStats) continue;
      if (skipParentName && bm.body.name === skipParentName && !bm.terrainCubeStats) continue;

      const toBody = _clampTmpVec.copy(cam).sub(bm.position);
      const dist = toBody.length();
      if (dist < 1e-20) continue;

      // Base clamp: reference sphere
      let clampRadiusKm = bm.displayRadius;
      let hasTerrainSample = false;
      let transientCubeClamp = false;

      // Terrain-aware clamp: query actual elevation at camera position
      if (bm.hasTerrain) {
        // Convert camera direction to body-fixed coordinates for lat/lon
        const sf = this.scaleFactor;
        const invQ = _clampTmpQuat.copy(bm.mesh.quaternion).invert();
        const kmVec = _clampTmpVec2.copy(toBody).divideScalar(sf).applyQuaternion(invQ);

        // Y-up geometry → ECEF Z-up
        const ecefX = kmVec.x;
        const ecefY = -kmVec.z;
        const ecefZ = kmVec.y;
        const r = Math.sqrt(ecefX * ecefX + ecefY * ecefY + ecefZ * ecefZ);

        if (r > 1e-10) {
          const bodyFixedPoint = { xKm: ecefX, yKm: ecefY, zKm: ecefZ };
          const terrainPosition = bm.terrainBodyFixedToGeodetic(bodyFixedPoint);
          if (!terrainPosition) continue;
          const latDeg = terrainPosition.latDeg;
          const cubeNavigation = bm.terrainNavigationSurface(bodyFixedPoint);
          transientCubeClamp = cubeNavigation != null && !cubeNavigation.settled;

          // Sample terrain every 5 frames, use cached value between samples.
          // Use terrain elevation for both positive (mountains) and negative (basins/craters)
          // elevations so the camera can descend into regions below the reference sphere
          // (e.g., Dingo Gap on Mars at ~-4.5 km below the reference sphere).
          const bodyName = bm.body.name;
          const cached = this._terrainClampCache.get(bodyName);
          const frame = this._renderDebugFrame;
          if (cubeNavigation?.radiusKm != null) {
            // A finer independent CPU grid may be below a still-drawn coarse
            // triangle. Keep the eye above both; never mutate the CPU field to
            // match transient visual LOD. No five-frame cache across LOD swaps.
            clampRadiusKm = cubeNavigation.radiusKm;
            hasTerrainSample = true;
          } else if (!cached || frame - cached.frame >= 5) {
            const sample = bm.sampleTerrainBodyFixed(bodyFixedPoint);
            if (sample) {
              const elev = sample.elevationKm;
              this._terrainClampCache.set(bodyName, { elevationKm: elev, frame });
              clampRadiusKm = bm.terrainReferenceRadiusAt(latDeg) + elev;
              hasTerrainSample = true;
            }
          } else {
            clampRadiusKm = bm.terrainReferenceRadiusAt(latDeg) + cached.elevationKm;
            hasTerrainSample = true;
          }
        }
      }

      const surfaceR = (clampRadiusKm + MARGIN_KM) * this.scaleFactor;
      // When no terrain data is available, only clamp if the camera is above (or at) the
      // reference sphere. If it's already below the sphere (as at Dingo Gap where terrain
      // is ~4.5 km below the Mars reference sphere), don't push it back up — the surface
      // explorer's altKm controls have already positioned it correctly.
      const sphereR = bm.displayRadius * this.scaleFactor;
      if (dist < surfaceR && (hasTerrainSample || dist >= sphereR)) {
        if (typeof window !== 'undefined' && (window as any).__clampDebug) {
          console.log(`[clamp] PUSH on ${bm.body.name}: dist=${dist.toExponential(3)} surfaceR=${surfaceR.toExponential(3)} hasTerrain=${hasTerrainSample}`);
        }
        if (transientCubeClamp && focus && bm.body.name === skipParentName) {
          const inv = bm.mesh.quaternion.clone().invert();
          const requested = cam.clone().sub(bm.position).divideScalar(this.scaleFactor).applyQuaternion(inv);
          if (!this._pendingCubeCameraClamp) this._pendingCubeCameraClamp = {
            body: bm, focus, requested, clamped: requested.clone(),
            target: this.cameraController.controls.target.clone().sub(bm.position).divideScalar(this.scaleFactor).applyQuaternion(inv),
          };
          this._pendingCubeCameraClamp.clamped.copy(requested).setLength(surfaceR / this.scaleFactor);
        }
        // Push camera out to just above surface along the same direction
        this._cameraClampCorrectionKm = Math.max(this._cameraClampCorrectionKm, (surfaceR - dist) / this.scaleFactor);
        toBody.normalize().multiplyScalar(surfaceR);
        cam.copy(bm.position).add(toBody);
        pushed = true;
      }
    }
    return pushed;
  }

  /** Position attached visuals relative to their parent body each frame. */
  private updateAttachedVisuals(et: number): void {
    for (const av of this._attachedVisuals) {
      const body = this.universe.getBody(av.bodyName);
      if (!body) continue;
      const bm = this.bodyMeshes.get(av.bodyName);
      if (av.autoHide && bm) {
        av.object.visible = bm.visible;
      }
      if (!av.object.visible) continue;
      // Position at the body's scene-space location
      if (bm) {
        av.object.position.copy(bm.position);
      } else {
        const state = body.stateAt(et);
        av.object.position.set(
          state.position[0] * this.scaleFactor,
          state.position[1] * this.scaleFactor,
          state.position[2] * this.scaleFactor,
        );
      }
      if (av.followRotation && bm) {
        av.object.quaternion.copy(bm.quaternion);
      }
    }
  }

  /** Update custom body visuals from the BodyVisualizer registry. */
  private updateCustomVisuals(et: number): void {
    for (const visual of this._standaloneObservations.values()) this._observations.updateObservation(visual, et, this._ctx);
    if (this._archiveFootprintPreview) this._observations.updateObservation(this._archiveFootprintPreview, et, this._ctx);
    for (const [bodyName, obj] of this._customVisuals) {
      const body = this.universe.getBody(bodyName);
      if (!body) continue;
      const vis = this._visualizers.get(body.geometryType ?? '');
      if (!vis) continue;
      const bm = this.bodyMeshes.get(bodyName);
      // Custom visuals live outside BodyMesh, so inherit its effective visibility explicitly —
      // unless the visualizer keeps this one while it is absent (a selected observation).
      const present = bm ? bm.present : this.universe.isPresentAt(bodyName, et);
      const userVisible = bm ? bm.userVisible : true;
      obj.visible = userVisible && (present || vis.showsWhenAbsent?.(obj) === true);
      if (!obj.visible) continue;
      const pos: [number, number, number] = bm
        ? [bm.position.x, bm.position.y, bm.position.z]
        : [
            body.stateAt(et).position[0] * this.scaleFactor,
            body.stateAt(et).position[1] * this.scaleFactor,
            body.stateAt(et).position[2] * this.scaleFactor,
          ];
      vis.updateVisual(obj, body, et, pos, this._ctx);
    }
  }

  dispose(): void {
    this.offKernelPoolChanged();
    this.stop();
    // Plugins first, while the scene, context, events and imagery registry
    // they release into are still usable.
    this.disposePlugins();
    this.cacheGeneration++;
    this.trajectoryCacheBuilders.clear();
    this.bakedWindows?.clear();
    for (const paths of this.overviewPaths.values()) for (const p of paths) p.dispose();
    this.overviewPaths.clear();
    this.runtimeImagery.dispose();
    this.renderer.domElement.removeEventListener('click', this._onClick);
    this.renderer.domElement.removeEventListener('dblclick', this._onDblClick);
    this.renderer.domElement.removeEventListener('pointerdown', this._onTouchPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this._onTouchPointerUp);
    this.renderer.domElement.removeEventListener('pointercancel', this._onTouchPointerCancel);
    this.renderer.domElement.removeEventListener('lostpointercapture', this._onPickLostCapture);
    this.renderer.domElement.removeEventListener('pointerdown', this._onPickPointerDown, true);
    this.renderer.domElement.removeEventListener('wheel', this._onSceneWheel, true);
    window.removeEventListener('pointerup', this._onPickPointerUp, true);
    window.removeEventListener('pointercancel', this._onPickPointerUp, true);
    this.renderer.domElement.removeEventListener('pointermove', this._onPointerMove);
    this.renderer.domElement.removeEventListener('pointerleave', this._onPointerLeave);
    if (this._hoverPickTimer) clearTimeout(this._hoverPickTimer);
    this.timeController.dispose();
    this.cameraController.dispose();
    this.surfaceRasters.dispose();
    this.observationProjections.dispose();
    this.geographicVectors.dispose();
    for (const bm of this.bodyMeshes.values()) bm.dispose();
    for (const [, { ring }] of this.ringMeshes) ring.dispose();
    for (const [, { atm }] of this.atmosphereMeshes) atm.dispose();
    for (const tl of this.trajectoryLines.values()) tl.dispose();
    for (const sf of this.sensorFrustums.values()) sf.dispose();
    this._sensorClipping?.dispose();
    for (const { markers } of this.eventMarkerGroups.values()) markers.dispose();
    this._eventCallout.dispose();
    this._probe.dispose();
    this.spatialRelationships.dispose();
    this.setOccultationGeometry(null);
    this.starField?.dispose();
    this.labelManager?.dispose();
    this.positionGlyphs.dispose();
    this.placeNames.dispose();
    this.instrumentView?.dispose();
    this.labelContainer.remove();
    this._devicePixelObserver?.disconnect();
    this._devicePixelObserver = null;
    // Clean up custom visuals
    for (const [bodyName, obj] of this._customVisuals) {
      const body = this.universe.getBody(bodyName);
      const vis = body ? this._visualizers.get(body.geometryType ?? '') : undefined;
      vis?.dispose?.(obj);
    }
    this._customVisuals.clear();
    this.setArchiveFootprintPreview(null);
    for (const visual of this._standaloneObservations.values()) this._observations.dispose(visual);
    this._standaloneObservations.clear();
    this._observationSources.clear();
    this._observationOwners.clear();
    this._observationImageLoaders.clear();
    // Clean up attached visuals
    for (const av of this._attachedVisuals) {
      this.scene.remove(av.object);
    }
    this._attachedVisuals.length = 0;
    this.sunGlareEffect?.dispose();
    this.sunGlareEffect = null;
    this.solarSources.clear();
    this.bloomEffect?.dispose();
    this.bloomEffect = null;
    this.modelSurfaceDepth.dispose();
    this.overlaySurfaceDepth.dispose();
    this.sceneBuffer.dispose();
    this.siteForegroundDepth.dispose();
    this.surfaceTileHoldoutMaterial.dispose();
    this.renderer.dispose();
    this.events.dispose();
  }

  /**
   * `use` installed each plugin on the universe too. The renderer disposes
   * them once, here, so the universe (disposed after it) must not again. A
   * disposer that throws is reported; the others, and the rest of teardown,
   * still run.
   */
  private disposePlugins(): void {
    for (const plugin of this.plugins.splice(0)) {
      this.universe.unuse(plugin);
      try {
        plugin.dispose?.();
      } catch (error) {
        console.warn(`[Cosmolabe] plugin ${plugin.name} failed to dispose:`, error);
      }
    }
  }

  /**
   * Draw the mission-site tiles over the surface `camera` has just drawn. `main` adds the main view's own overlays;
   * an instrument passes null, inside `beginSurfaceView` / `endSurfaceView`, so the tiles shown are the ones it sees.
   * `instrumentProjections`: drape the instrument's observation projections on the tiles too, inside its viewport.
   *
   * The pass moves `camera` to the origin with its own near/far and puts the site transforms and grid origin in
   * camera-relative form. All of that is restored on every exit, a failed draw included: the instrument pass shares
   * this camera state with what it draws next, and the main view with the rest of its frame.
   */
  private renderSurfaceTiles(camera: THREE.PerspectiveCamera, main: { instrumentOnly: boolean; drawSolarOptics: boolean } | null,
    instrumentProjections = false): void {
    let hasVisibleTiles = false;
    let minTileDist = Infinity;
    let maxTileDist = 0;
    let foregroundLimit = Infinity;

    for (const bm of this.bodyMeshes.values()) {
      if (!bm.hasSurfaceTiles) continue;
      for (const overlay of bm.getSurfaceOverlays()) {
        if (!overlay.group.visible) continue;
        const d = overlay.distanceTo(
          camera.position, bm.position,
          bm.mesh.quaternion, this.scaleFactor,
        );
        if (d > 0) {
          hasVisibleTiles = true;
          if (d < minTileDist) minTileDist = d;
          if (d > maxTileDist) maxTileDist = d;
          foregroundLimit = Math.min(foregroundLimit, overlay.foregroundDistanceTo(
            camera.position, bm.position, bm.mesh.quaternion, this.scaleFactor));
        }
      }
    }

    if (!hasVisibleTiles) return;
    const savedPos = camera.position.clone();
    const savedNear = camera.near;
    const savedFar = camera.far;
    let gridRelative = false;
    try {
      // Tight near/far for full depth precision on small surface geometry
      camera.near = Math.max(1e-10, Math.min(savedNear, minTileDist * 0.01));
      camera.far = Math.max(maxTileDist * 10, minTileDist * 1000);
      camera.position.set(0, 0, 0);
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
      // Apply camera-relative transforms: body center offset from saved camera pos
      for (const bm of this.bodyMeshes.values()) {
        if (!bm.hasSurfaceTiles) continue;
        for (const overlay of bm.getSurfaceOverlays()) {
          if (!overlay.group.visible) continue;
          overlay.setCameraRelativeTransform(
            bm.position, bm.mesh.quaternion,
            this.scaleFactor, savedPos,
          );
        }
      }

      // Rebuild proven foreground planetary relief in this pass's logarithmic/CRR
      // depth space. Only terrain beyond the nearest site envelope is cleared;
      // close ridges must still hide distant reconstructed pixels. Anything drawn
      // after this pass with the restored camera must not depth-test against it.
      this.sceneBuffer.keepDepth();
      this.renderer.clearDepth();
      const foreground: THREE.Mesh[] = [];
      for (const bm of this.bodyMeshes.values()) {
        if (!bm.visible) continue;
        const collect = (group: THREE.Object3D) => group.traverseVisible(object => {
          if ((object as THREE.Mesh).isMesh) foreground.push(object as THREE.Mesh);
        });
        if (bm.mesh.visible) collect(bm.mesh);
        for (const mesh of bm.getDskDepthMeshes()) if (mesh.visible) collect(mesh);
        if (bm.terrainTileGroup?.visible) collect(bm.terrainTileGroup);
      }
      this.siteForegroundDepth.clipDistance.value = foregroundLimit;
      this.siteForegroundDepth.update(foreground, savedPos, Infinity, savedPos);
      this.renderer.render(this.siteForegroundDepth.scene, camera);
      this.renderSurfaceTileHoldouts(camera, savedPos, !main);
      if (main) {
        gridRelative = true;
        for (const bm of this.bodyMeshes.values()) bm.setGridCameraRelativeOrigin(savedPos);
      }
      const drawTiles = () => this.renderer.render(this.tileScene, camera);
      this.sceneBuffer.drawForeground(drawTiles);
      if (main) {
        gridRelative = false;
        for (const bm of this.bodyMeshes.values()) bm.setGridCameraRelativeOrigin(null);
        this.surfaceRasters.render(this.renderer, camera, this.bodyMeshes.values(), true, savedPos);
        if (!main.instrumentOnly) this.observationProjections.render(this.renderer, camera, this.bodyMeshes.values(), true, savedPos);
        this.geographicVectors.render(this.renderer, camera, this.bodyMeshes.values(), true, savedPos);
        if (main.drawSolarOptics) this.sunGlareEffect?.captureOccluders(this.tileScene, camera, savedPos);
      } else if (instrumentProjections) {
        // The same site drape the main view gets, in this pass's depth, kept inside the instrument's viewport.
        this.observationProjections.renderInstrumentOverlay(this.renderer, camera, this.bodyMeshes.values(), savedPos);
      }
    } finally {
      if (gridRelative) for (const bm of this.bodyMeshes.values()) bm.setGridCameraRelativeOrigin(null);
      camera.position.copy(savedPos);
      camera.near = savedNear;
      camera.far = savedFar;
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
      for (const bm of this.bodyMeshes.values()) {
        if (bm.hasSurfaceTiles) bm.updateSurfaceTileTransforms();
      }
    }
  }

  /**
   * Write the depth of main-scene objects on SURFACE_TILE_HOLDOUT_LAYER into the
   * surface tile pass, so tiles behind them do not paint over what Pass 1 drew.
   * The camera returns to its real position for this render: view-space depth,
   * and so the depth written, is the same as in the camera-relative tile render,
   * which uses the same near/far. Only depth is written: a translucent holdout
   * keeps the pixel Pass 1 already blended, and is not recomposited against the
   * tiles drawn behind it.
   *
   * Only drawable geometry counts. Lights have every layer enabled, so counting
   * any object on the layer would run this pass in every scene with tiles.
   *
   * `models`: also hold out layer 1, for a view that has already drawn its models
   * (the main view draws them after the tiles).
   */
  private renderSurfaceTileHoldouts(camera: THREE.PerspectiveCamera, cameraPosition: THREE.Vector3, models: boolean): void {
    let any = false;
    this.scene.traverseVisible(object => {
      if (!any && (isHoldoutGeometry(object) || (models && isHoldoutGeometry(object, 1)))) any = true;
    });
    if (!any) return;
    const savedMask = camera.layers.mask;
    const savedOverride = this.scene.overrideMaterial;
    const tilePassPosition = camera.position.clone();
    try {
      camera.position.copy(cameraPosition);
      camera.updateMatrixWorld(true);
      camera.layers.set(SURFACE_TILE_HOLDOUT_LAYER);
      if (models) camera.layers.enable(1);
      this.scene.overrideMaterial = this.surfaceTileHoldoutMaterial;
      this.renderer.render(this.scene, camera);
    } finally {
      this.scene.overrideMaterial = savedOverride;
      camera.layers.mask = savedMask;
      camera.position.copy(tilePassPosition);
      camera.updateMatrixWorld(true);
    }
  }

  private buildScene(): void {
    const bodies = this.universe.getAllBodies();

    // Probe SpiceTrajectory bodies to detect which ones have valid kernel data.
    // This sets the `failed` flag so shouldShowTrajectory can filter them out.
    const et = this.timeController.et;
    for (const body of bodies) {
      if (body.trajectory instanceof SpiceTrajectory) {
        body.trajectory.stateAt(et);
      }
    }

    for (const body of bodies) {
      // Sensor bodies get a frustum in addition to a body mesh + trajectory
      if (body.geometryType === 'Sensor') {
        // If spiceId is present and SPICE is available, derive FOV params from the IK kernel
        const spiceFov = this.enrichSensorFromSpice(body);
        const sf = new SensorFrustum(body);
        sf.labelSprite.visible = this._sensorLabelsVisible && sf.labelAllowed;
        if (spiceFov) {
          sf.spiceFovFrame = spiceFov.frame;
          sf.spiceFovBoundary = spiceFov.boundary;
        } else if (typeof body.geometryData?.spiceFrame === 'string') {
          // No instrument kernel: the catalog gives the angles, SPICE still points it.
          sf.spiceFovFrame = body.geometryData.spiceFrame;
        }
        // Fetch sensor orientation in the scene's world frame (ECLIPJ2000).
        // `Universe.absolutePositionOf` aligns every body's position into
        // EclipticJ2000, so the scene is uniformly ecliptic regardless of a
        // body's declared `trajectoryFrame`. The boresight must be fetched in
        // that same frame (pxform does the J2000→ecliptic obliquity rotation
        // internally) — otherwise an equatorial-frame parent (e.g. Cassini,
        // trajectoryFrame "J2000") leaves the frustum/PiP boresight ~23.4° off
        // the ecliptic scene. `SensorFrustum.spiceInertialFrame` already
        // defaults to 'ECLIPJ2000'; nothing more to set here.
        sf.layers.set(OVERLAY_LAYER);
        sf.traverse(c => c.layers.set(OVERLAY_LAYER));
        this.sensorFrustums.set(body.name, sf);
        this.scene.add(sf);

        // A sensor's ROADMAP `active: [{ start, end }]` windows are an
        // observation of its target: footprints painted inside the windows,
        // through the same model and renderer as an `Observations` item.
        if (body.geometryData?.active !== undefined) {
          let obs: Observation | undefined;
          try {
            const spice = this.universe.spiceInstance;
            obs = observationFromSensorActive(
              body.name, body.geometryData, catalogTimeParser(spice ? (t) => spice.str2et(t) : undefined),
            );
          } catch (err) {
            console.warn(`[Cosmolabe] sensor "${body.name}": ${(err as Error).message}`);
          }
          if (obs) {
            let name = `${body.name} (active)`;
            while (this.universe.getBody(name) || this._standaloneObservations.has(name)) name += ' ·';
            const visual = this._observations.createVisualForObservation({ ...obs, name }, this._ctx);
            this._standaloneObservations.set(name, visual);
            this.scene.add(visual);
          }
        }
      }

      // Rings get an annulus mesh attached to the parent body
      if (body.geometryType === 'Rings' && body.geometryData && body.parentName) {
        const inner = body.geometryData.innerRadius as number;
        const outer = body.geometryData.outerRadius as number;
        const parentName = body.parentName;
        if (inner > 0 && outer > inner) {
          const ring = new RingMesh(inner, outer);
          ring.applyScale(this.scaleFactor);
          this.ringMeshes.set(body.name, { ring, parentName });
          this.scene.add(ring);

          // Load ring texture; once it lands, also wire ring-shadow-on-body
          // onto the parent so the rings cast a stripe across the planet.
          const texPath = body.geometryData.texture as string | undefined;
          if (texPath) {
            const resolver = this.options.textureResolver ?? this.options.modelResolver;
            const url = resolver?.(texPath);
            if (url) {
              const load = ring.loadTexture(url).then(tex => {
                // RingMesh reports a failed load as null; make that a rejection
                // so the initial-asset summary carries it as a failure rather
                // than as a texture that quietly never arrived.
                if (!tex) throw new Error(`ring texture failed to load: ${url}`);
                // The receiver's programs already have the ring variant (below): a uniform swap.
                this.bodyMeshes.get(parentName)?.enableRingShadowReceiving(
                  tex, inner * this.scaleFactor, outer * this.scaleFactor);
              });
              this.assets.track(
                { kind: 'texture', owner: body.name, role: 'ringTexture', url },
                load,
              );
            } else {
              this.assets.fail(
                { kind: 'texture', owner: body.name, role: 'ringTexture', url: texPath },
                'texture path did not resolve to a URL',
              );
            }
          }
        }
        continue;
      }

      // Check BodyVisualizer registry for custom geometry types
      const customVis = this._visualizers.get(body.geometryType ?? '');
      if (customVis) {
        const obj = customVis.createVisual(body, this._ctx);
        this._customVisuals.set(body.name, obj);
        this.scene.add(obj);
        // Still create a BodyMesh for picking/tracking but hide the sphere
      }

      // Create body mesh (needed for click/track even for sensor bodies)
      const bm = new BodyMesh(body, this.universe.frames, this.renderer);
      bm.mesh.scale.setScalar(this.scaleFactor);
      // Hide placeholder sphere for instrument-class sensors (e.g. ISS NAC on Cassini)
      // but keep it for spacecraft-class sensors (e.g. WeatherSat in sensor demo)
      if (body.geometryType === 'Sensor' && body.classification === 'instrument') bm.mesh.visible = false;
      // Hide placeholder sphere for bodies with a custom visualizer — the
      // visualizer fully owns the body's appearance, and the placeholder
      // would otherwise render alongside it (z-fighting / engulf-on-flyTo).
      if (customVis) bm.mesh.visible = false;
      // Attach before any load below: the mesh registers its own models and
      // textures with the tracker as it starts them.
      bm.assets = this.assets;
      bm.onGlobeMapActivity = activity => this.events.emit('resource:activity', activity);
      bm.setSurfaceLightingMode(this._lightingMode);
      bm.setImageryLightingMode(this._imageryLightingMode);
      bm.setSolarShadowMode(this._terrainShadowMode);
      this.bodyMeshes.set(body.name, bm);
      if (bm.sunVisual) this.solarSources.set(bm.mesh, bm.sunVisual);
      this.scene.add(bm);
      bm.enableShadowReceiving();

      // Load 3D model if geometry type is Mesh
      if (body.geometryType === 'Mesh' && body.geometryData?.source) {
        const source = body.geometryData.source as string;
        const resolver = this.options.modelResolver;
        const url = resolver?.(source);
        if (url) {
          // Held, not tracked: the model itself is the countable asset (BodyMesh
          // registers it), and a `.cmod`'s material textures only join the set
          // once the mesh has parsed — holding the call keeps the initial gate
          // open until they have.
          this.assets.hold(bm.loadModel(url, this.scaleFactor, source, resolver));
        } else {
          this.assets.fail(
            { kind: 'model', owner: body.name, role: 'model', url: source },
            'model source did not resolve to a URL',
          );
        }
      }

      // A DSK shape model: the body's own surface, read by SPICE and drawn in
      // its body-fixed frame (DskShapeProvider.ts). It needs a SPICE engine to
      // read the file, and fails as an asset — not silently — without one.
      if (body.geometryType === 'Dsk' && body.geometryData?.source) {
        const source = body.geometryData.source as string;
        const url = this.options.modelResolver?.(source);
        const provider = dskShapeProviderOf(this.universe.spiceInstance);
        if (!url) {
          this.assets.fail(
            { kind: 'model', owner: body.name, role: 'model:dsk', url: source },
            'DSK source did not resolve to a URL',
          );
        } else if (!provider) {
          this.assets.fail(
            { kind: 'model', owner: body.name, role: 'model:dsk', url },
            'reading a DSK needs a SPICE engine, and this scene has none',
          );
        } else {
          const baseMap = body.geometryData.baseMap;
          const resolveTexture = this.options.textureResolver ?? this.options.modelResolver;
          const textureUrl = typeof baseMap === 'string' ? resolveTexture?.(baseMap) : undefined;
          if (typeof baseMap === 'string' && !textureUrl) {
            this.assets.fail({ kind: 'texture', owner: body.name, role: 'baseMap', url: baseMap }, 'DSK base map did not resolve to a URL');
          }
          const refinement = body.geometryData.refinement as DskVisualTilesConfig | undefined;
          const basemaps = body.geometryData.surfaceBasemaps as SurfaceBasemapOptions | undefined;
          if (textureUrl) bm.configureDskBaseMap(textureUrl, body.geometryData.baseMapDetails as DskBaseMapDetails | undefined,
            refinement ? undefined : basemaps);
          if (refinement) bm.configureDskRefinement({ ...refinement, resources: dskTileResources(this.deviceBudget) }, basemaps);
          if (body.geometryData.deferLoad === true && body.radii) {
            bm.deferDsk(url, source, provider);
            const proxy = body.geometryData.visualProxy;
            if (typeof proxy === 'string') {
              const proxyUrl = this.options.modelResolver?.(proxy);
              if (proxyUrl) void bm.loadDskProxy(proxyUrl);
              else console.warn(`[Cosmolabe] DSK visual proxy did not resolve for ${body.name}: ${proxy}`);
            }
          } else this.assets.hold(bm.loadDsk(url, this.scaleFactor, provider, source));
        }
      }

      // TimeSwitched: one shape per time window (Cosmographia). Entries were
      // given ET windows by the catalog loader.
      if (body.geometryType === 'TimeSwitched' && Array.isArray(body.geometryData?.sequence)) {
        const entries = (body.geometryData.sequence as Record<string, unknown>[])
          .filter((e) => e && typeof e.geometry === 'object')
          .map((e) => ({
            startEt: typeof e.startEt === 'number' ? e.startEt : -Infinity,
            endEt: typeof e.endEt === 'number' ? e.endEt : Infinity,
            geometry: e.geometry as Record<string, unknown>,
          }));
        this.assets.hold(bm.loadTimeSwitched(
          entries,
          this.scaleFactor,
          dskShapeProviderOf(this.universe.spiceInstance),
          this.options.modelResolver,
        ));
      }

      // Load textures for Globe geometry (baseMap, normalMap, displacementMap).
      // On a constrained device each map is the catalog's declared variant that
      // fits the device, or the original measured before it is decoded, and
      // loads when something draws the body big enough to show it (#88): see
      // `chooseGlobeMapSource` and `deferGlobeTextures`.
      if (body.geometryType === 'Globe' && body.geometryData) {
        const resolver = this.options.textureResolver ?? this.options.modelResolver;
        const geo = body.geometryData;
        if (resolver) {
          const maxTexels = this.deviceBudget.maxGlobeTextureTexels;
          const choose = (role: GlobeMapRole): GlobeMapSource | undefined => {
            const primary = geo[role];
            if (typeof primary !== 'string') return undefined;
            const choice = chooseGlobeMapSource(primary, declaredVariants(geo, role), maxTexels, resolver);
            if (!choice) return undefined;
            if (choice.variant) console.log(`[Cosmolabe] ${body.name} ${role}: using the ${choice.width}×${choice.height} variant for this device`);
            return { url: choice.url, width: choice.width, height: choice.height };
          };
          const normalMap = choose('normalMap');
          const displacementMap = choose('displacementMap');
          const dispScale = typeof geo.displacementScale === 'number' ? geo.displacementScale as number : undefined;
          const dispBias = typeof geo.displacementBias === 'number' ? geo.displacementBias as number : undefined;
          const bumpMap = choose('bumpMap');
          const bumpScaleVal = typeof geo.bumpScale === 'number' ? geo.bumpScale as number : undefined;
          const hasDetail = !!(normalMap || displacementMap || bumpMap);
          const tileUrls = geo.baseMap && typeof geo.baseMap === 'object'
            ? this.resolveTileUrls(geo.baseMap as Record<string, unknown>, resolver)
            : null;
          const baseMap = choose('baseMap');
          type TierLoad = (options: GlobeTextureLoadOptions) => Promise<void>;
          const loaders: Partial<Record<GlobeTextureTier, TierLoad>> = {};
          if (tileUrls) loaders.base = options => bm.loadTiledBaseMap(tileUrls, this.renderer, options);
          else if (baseMap) loaders.base = options => bm.loadGlobeTextures(baseMap, undefined, undefined, undefined, undefined, undefined, undefined, this.renderer, options);
          if (hasDetail) loaders.detail = options => bm.loadGlobeTextures(undefined, normalMap, displacementMap, dispScale, dispBias, bumpMap, bumpScaleVal, this.renderer, options);

          if (this.deviceBudget.globeTexturesOnDemand) {
            const deferred: Partial<Record<GlobeTextureTier, GlobeTierLoader>> = {};
            for (const tier of ['base', 'detail'] as const) {
              const load = loaders[tier];
              if (load) deferred[tier] = ({ signal, stillWanted }) => load({ track: false, signal, stillWanted, maxTexels, rethrow: true });
            }
            bm.deferGlobeTextures(deferred, this.globeTextureLimiter);
          } else if (typeof geo.baseMap === 'string') {
            // Simple string path: one call, so base and relief load in the order they always have.
            if (baseMap || hasDetail) {
              this.assets.hold(bm.loadGlobeTextures(baseMap, normalMap, displacementMap, dispScale, dispBias, bumpMap, bumpScaleVal, this.renderer, { maxTexels }));
            }
          } else {
            // Tiled texture (NameTemplate or MultiWMS) — load level-0 tiles
            if (loaders.base) this.assets.hold(loaders.base({ maxTexels }));
            // Also load normalMap / displacementMap / bumpMap if present
            if (loaders.detail) this.assets.hold(loaders.detail({ maxTexels }));
          }
        }
      }

      // Initialize the streamed surface for Globe bodies: terrain, imagery, or
      // imagery draped on terrain (`Globe.imagery` / `Globe.terrain`, #123).
      const surfaceCfg = body.geometryType === 'Globe'
        ? resolveGlobeSurfaceConfig(body.geometryData, (msg) => console.warn(`[Cosmolabe] ${body.name}: ${msg}`))
        : null;
      if (surfaceCfg) {
        const terrainCfg = surfaceCfg;
        // Use the displacement map as a normal map source for terrain tiles.
        // Terrain tiles only have vertex normals from the mesh geometry — per-pixel
        // normals from the heightmap smooth shadow boundaries at the terminator.
        if (!terrainCfg.normalMapUrl && typeof body.geometryData?.displacementMap === 'string') {
          const resolver = this.options.textureResolver ?? this.options.modelResolver;
          // The device's variant, and on a constrained device only one whose
          // size is declared: terrain tiles decode it without a size check.
          const maxTexels = this.deviceBudget.maxGlobeTextureTexels;
          const choice = chooseGlobeMapSource(body.geometryData.displacementMap, declaredVariants(body.geometryData, 'displacementMap'), maxTexels, resolver);
          if (choice && (!Number.isFinite(maxTexels) || choice.variant)) terrainCfg.normalMapUrl = choice.url;
        }
        applySurfaceBudget(terrainCfg, this.deviceBudget);
        bm.initTerrain(terrainCfg, this.renderer);
        console.log(`[Cosmolabe] Initialized terrain for ${body.name}: ${terrainCfg.type} ${terrainCfg.url ?? (terrainCfg.cesiumIonAssetId != null ? `ion:${terrainCfg.cesiumIonAssetId}` : `${bm.imageryLayers.length} imagery layer(s)`)}`);
      }

      // Initialize surface tile overlays for Globe bodies (e.g. Dingo Gap local-frame tiles).
      // Overlay groups are added to a separate tileScene for camera-relative rendering.
      if (body.geometryType === 'Globe' && body.geometryData?.surfaceTiles) {
        const tiles = body.geometryData.surfaceTiles as SurfaceTileConfig[];
        for (const tileCfg of tiles) {
          const overlay = bm.addSurfaceTiles(tileCfg);
          this.tileScene.add(overlay.group);

          console.log(`[Cosmolabe] Initialized surface tiles "${tileCfg.name}" on ${body.name}`);
        }
      }

      // Create atmosphere shell for Globe bodies with atmosphere data
      if (body.geometryType === 'Globe' && body.geometryData) {
        const atmValue = body.geometryData.atmosphere;
        const atmParams = resolveAtmosphereParams(atmValue, body.name);
        if (atmParams && this.sceneBuffer.canDrawHalfFloat) {
          const radius = bm.displayRadius;
          // Pass renderer so AtmosphereMesh can build its multi-scattering LUT
          // (one-time render-to-texture; ~150 KB GPU memory per atmosphere).
          const atm = new AtmosphereMesh(radius, atmParams, this.renderer);
          this.atmosphereMeshes.set(body.name, { atm, parentName: body.name });
          this.scene.add(atm);
          // Aerial perspective: enable on the body sphere + any terrain so distant
          // terrain fades toward sky color. Static uniforms (coefficients, radii)
          // are set once here; camera/sun positions are refreshed per-frame.
          // Share the parent atmosphere's LUT so MS lookups stay consistent.
          const apu = makeAerialPerspectiveUniforms(atm.model, radius, this.scaleFactor, atm.transmittanceLUT);
          apu.uAPMultiScatterLUT.value = atm.multiScatterLUT;
          apu.uAPSkyIrradianceLUT.value = atm.skyIrradianceLUT;
          // AP-injected programs sample the three tables through one atlas (#428).
          atm.lutAtlas?.bindUniforms(apu);
          apu.uAPHasSkyIrradiance.value = atm.skyIrradianceLUT !== null;
          setAtmosphereLightingTerms(apu, this._atmosphereLightingTerms);
          this.aerialPerspectiveUniforms.set(body.name, apu);
          bm.enableAerialPerspective(apu);
        }
      }

      if (body.trajectoryOverview && this.options.showTrajectories !== false) this.buildTrajectoryOverview(body);

      this.buildTrajectoryLinesFor(body);

    }

    // Ring receivers are structural: compile the ring variant now, with a transparent
    // stand-in, so programs keyed and built before the ring texture lands stay valid.
    for (const [, { ring, parentName }] of this.ringMeshes) {
      this.bodyMeshes.get(parentName)?.enableRingShadowReceiving(
        RING_TEXTURE_PENDING, ring.innerRadius * this.scaleFactor, ring.outerRadius * this.scaleFactor);
      const air = this.aerialPerspectiveUniforms.get(parentName);
      if (air) {
        this.atmosphereMeshes.get(parentName)!.atm.receiveRingShadow(ringShadowOf(air));
        ring.enableAerialPerspective(air);
      }
    }

    // Sun light. Directional rather than point because (a) the sun is far
    // enough at any reasonable focus body that parallel light is physically
    // correct, and (b) Three.js shadow maps need a DirectionalLight (or Spot)
    // with a manageable ortho/perspective frustum — used here for the
    // helicopter-style mesh-on-terrain shadows.
    const sun = this.bodyMeshes.get('Sun');
    if (sun) {
      const light = new THREE.DirectionalLight(0xffffff, 2);
      light.layers.enableAll();
      light.position.copy(sun.position);
      light.castShadow = true;
      light.shadow.mapSize.set(1024, 1024);
      // `bias` is in NDC depth over the shadow camera's near→far range. With
      // our shadow camera spanning ~200 m of depth (1e-7 scene units), a bias
      // of 1e-4 NDC ≈ 2 cm of real-world depth offset — enough to suppress
      // self-shadow acne without obvious peter-panning.
      light.shadow.bias = 1e-4;
      // `normalBias` is in WORLD (scene) units. 1m = 1e-9 scene units, so
      // 1e-9 nudges the shadow query 1 m along the surface normal.
      light.shadow.normalBias = 1e-9;
      this.sunLight = light;
      this.scene.add(light);
      this.scene.add(light.target);
    }

    // Star field
    if (this.options.showStars !== false) {
      this.starField = new StarField(this.options.starFieldOptions);
      this.scene.add(this.starField);
    }

    // Labels
    if (this.options.showLabels !== false) {
      this.labelManager = new LabelManager(this.labelContainer, this.options.labelOptions);
      this.labelManager.instantFades = this._instantFades;
      for (const bm of this.bodyMeshes.values()) {
        if (bm.body.labelVisible) this.labelManager.addLabel(bm);
      }
    }

    this._sensorAcquisitions.clear();
    for (const visual of [...this._customVisuals.values(), ...this._standaloneObservations.values()]) {
      const sensor = this._observations.describe(visual)?.sensor;
      if (!sensor) continue;
      const intervals = this._observations.intervals(visual, -Infinity, Infinity);
      const existing = this._sensorAcquisitions.get(sensor);
      if (existing) existing.push(...intervals);
      else this._sensorAcquisitions.set(sensor, intervals);
    }

    // A catalog can start a body hidden; the user's own choice then rules.
    for (const body of bodies) if (body.startsHidden) this.setBodyVisible(body.name, false);

    // Sensor visibility (apply after frustums are built)
    if (this.options.showSensorLabels === false) this.setSensorLabelsVisible(false);
    if (this.options.showSensors === false) this.setSensorsVisible(false);
    if (this.options.clipSensorsToSurfaces === false) this.setSensorClipping(false);
  }

  /**
   * If a Sensor body has a spiceId and SPICE is available, enrich its geometryData
   * with FOV parameters (shape, horizontalFov, verticalFov) derived from the IK kernel.
   * Catalog-specified values take precedence — SPICE only fills in what's missing.
   * Returns the SPICE instrument frame name if available (for caching on SensorFrustum),
   * plus the instrument-frame polygon boundary for RECTANGLE/POLYGON FOVs so the
   * drawn (and clipped) perimeter follows the IK bounds rather than a fitted box.
   */
  private enrichSensorFromSpice(body: Body): { frame: string; boundary?: FovBoundaryShape } | undefined {
    const geo = body.geometryData as Record<string, unknown> | undefined;
    if (!geo) return;
    const spiceId = geo.spiceId as number | undefined;
    if (spiceId == null) return;
    const fovProvider = instrumentFovProviderOf(this.universe.spiceInstance);
    if (!fovProvider) return;

    try {
      const fov = fovProvider.getfov(spiceId, FOV_MAX_BOUNDS);

      // Cache the frame name for per-frame pxform calls (avoids calling getfov every frame)
      const fovFrame = fov.frame;

      // Derive shape if not specified in catalog
      if (!geo.shape) {
        geo.shape = fov.shape === 'RECTANGLE' ? 'rectangular' : 'elliptical';
      }

      // Derive FOV angles from boundary vectors if not specified in catalog.
      // SPICE boundary vectors are NOT necessarily unit vectors — they're direction
      // vectors like (5e-6, -0.025, 1.0). We must normalize before computing angles.
      if (geo.horizontalFov == null || geo.verticalFov == null) {
        const bs = fov.boresight;
        const bsLen = Math.sqrt(bs[0] ** 2 + bs[1] ** 2 + bs[2] ** 2);
        const bsN = [bs[0] / bsLen, bs[1] / bsLen, bs[2] / bsLen];

        if (fov.shape === 'CIRCLE' && fov.bounds.length >= 1) {
          // Single half-angle from boresight to (normalized) boundary vector
          const b = fov.bounds[0];
          const bLen = Math.sqrt(b[0] ** 2 + b[1] ** 2 + b[2] ** 2);
          const dot = (bsN[0] * b[0] + bsN[1] * b[1] + bsN[2] * b[2]) / bLen;
          const fovDeg = Math.acos(Math.min(1, Math.abs(dot))) * 2 * 180 / Math.PI;
          if (geo.horizontalFov == null) geo.horizontalFov = fovDeg;
          if (geo.verticalFov == null) geo.verticalFov = fovDeg;
        } else if (fov.shape === 'ELLIPSE' && fov.bounds.length >= 2) {
          for (let bi = 0; bi < 2; bi++) {
            const b = fov.bounds[bi];
            const bLen = Math.sqrt(b[0] ** 2 + b[1] ** 2 + b[2] ** 2);
            const dot = (bsN[0] * b[0] + bsN[1] * b[1] + bsN[2] * b[2]) / bLen;
            const fovDeg = Math.acos(Math.min(1, Math.abs(dot))) * 2 * 180 / Math.PI;
            if (bi === 0 && geo.horizontalFov == null) geo.horizontalFov = fovDeg;
            if (bi === 1 && geo.verticalFov == null) geo.verticalFov = fovDeg;
          }
        } else if (fov.bounds.length >= 1) {
          // RECTANGLE or POLYGON: build orthonormal frame around boresight,
          // project all boundary corners to find max H and V half-angles.
          const refUp = Math.abs(bsN[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
          const right = [
            bsN[1] * refUp[2] - bsN[2] * refUp[1],
            bsN[2] * refUp[0] - bsN[0] * refUp[2],
            bsN[0] * refUp[1] - bsN[1] * refUp[0],
          ];
          const rLen = Math.sqrt(right[0] ** 2 + right[1] ** 2 + right[2] ** 2);
          right[0] /= rLen; right[1] /= rLen; right[2] /= rLen;
          const up = [
            bsN[1] * right[2] - bsN[2] * right[1],
            bsN[2] * right[0] - bsN[0] * right[2],
            bsN[0] * right[1] - bsN[1] * right[0],
          ];
          let maxH = 0, maxV = 0;
          for (const b of fov.bounds) {
            const along = b[0] * bsN[0] + b[1] * bsN[1] + b[2] * bsN[2];
            const hComp = Math.abs(b[0] * right[0] + b[1] * right[1] + b[2] * right[2]);
            const vComp = Math.abs(b[0] * up[0] + b[1] * up[1] + b[2] * up[2]);
            maxH = Math.max(maxH, Math.atan2(hComp, along));
            maxV = Math.max(maxV, Math.atan2(vComp, along));
          }
          if (geo.horizontalFov == null) geo.horizontalFov = maxH * 2 * 180 / Math.PI;
          if (geo.verticalFov == null) geo.verticalFov = maxV * 2 * 180 / Math.PI;
          // Use rectangular shape for FOVs with distinct H/V extents
          if (!geo.shape && maxH > 0 && maxV > 0 && Math.abs(maxH - maxV) / Math.max(maxH, maxV) > 0.1) {
            geo.shape = 'rectangular';
          }
        }
      }
      const boundary: FovBoundaryShape | undefined = (fov.shape === 'RECTANGLE' || fov.shape === 'POLYGON') && fov.bounds.length >= 3
        ? { kind: 'polygon', vertices: fov.bounds.map(b => [b[0], b[1], b[2]] as const) }
        : undefined;
      return { frame: fovFrame, boundary };
    } catch {
      // IK kernel not loaded or instrument ID not found — use catalog values
      return undefined;
    }
  }

  /** Display-only whole-mission paths, by body name (see {@link TrajectoryOverviewPath}). */
  private readonly overviewPaths = new Map<string, TrajectoryOverviewPath[]>();
  private readonly hiddenOverviews = new Set<string>();

  private buildTrajectoryOverview(body: Body): void {
    const cfg = body.trajectoryOverview!;
    const paths: TrajectoryOverviewPath[] = [];
    for (const seg of cfg.segments) {
      const n = seg.epochs.length;
      const offsets = new Float64Array(n * 3);
      try {
        for (let i = 0; i < n; i++) {
          const t = seg.epochs[i];
          const p = seg.trajectory.stateAt(t).position;
          const w = this.universe.toWorldFrame([p[0], p[1], p[2]], seg.frame, seg.center, t);
          offsets[i * 3] = w[0];
          offsets[i * 3 + 1] = w[1];
          offsets[i * 3 + 2] = w[2];
        }
      } catch (err) {
        console.warn(`[Cosmolabe] Overview path for ${body.name} could not be placed:`, err);
        continue;
      }
      const path = new TrajectoryOverviewPath(body.name, seg.center, seg.epochs, offsets, cfg.color ?? [0.35, 0.55, 1], cfg.opacity, seg.fadeNear, seg.showBeyond);
      path.layers.set(OVERLAY_LAYER);
      this.scene.add(path);
      paths.push(path);
    }
    if (paths.length) this.overviewPaths.set(body.name, paths);
  }

  /** Whether a body has a whole-mission overview path. */
  hasTrajectoryOverview(bodyName: string): boolean {
    return this.overviewPaths.has(bodyName);
  }

  trajectoryOverviewVisible(bodyName: string): boolean {
    return this.overviewPaths.has(bodyName) && !this.hiddenOverviews.has(bodyName);
  }

  setTrajectoryOverviewVisible(bodyName: string, visible: boolean): void {
    if (visible) this.hiddenOverviews.delete(bodyName);
    else this.hiddenOverviews.add(bodyName);
    for (const p of this.overviewPaths.get(bodyName) ?? []) p.visible = visible;
  }

  private updateTrajectoryOverviews(et: number, originAbsPos: readonly number[]): void {
    if (this.overviewPaths.size === 0) return;
    const s = this.scaleFactor;
    const cam: [number, number, number] = [this.camera.position.x / s, this.camera.position.y / s, this.camera.position.z / s];
    for (const [name, paths] of this.overviewPaths) {
      if (this.hiddenOverviews.has(name)) continue;
      // The live trail and lead are exact: the overview steps aside where they draw.
      const live: [number, number][] = [];
      for (const [key, tl] of this.trajectoryLines) {
        if ((key === name || key.startsWith(`${name}__arc`)) && tl.visible) {
          const r = tl.drawnTimeRange(et);
          if (r) live.push(r);
        }
      }
      for (const p of paths) {
        const c = this.absolutePositionOf(p.centerName, et);
        if (!c.every(Number.isFinite)) {
          p.visible = false;
          continue;
        }
        p.visible = true;
        p.place([c[0] - originAbsPos[0], c[1] - originAbsPos[1], c[2] - originAbsPos[2]], s, cam, live);
      }
    }
  }

  /**
   * Build one body's trajectory line(s): a single line, or one per arc of a
   * composite trajectory. Catalog plot settings apply, then any runtime
   * override from {@link setTrajectoryDurations}.
   */
  private buildTrajectoryLinesFor(body: Body): void {
    if (!this.shouldShowTrajectory(body)) return;
    if (body.trajectory instanceof CompositeTrajectory) {
      // Multi-arc: create one TrajectoryLine per arc so they render independently
      this.buildCompositeTrajectoryLines(body, body.trajectory);
    } else {
      // Standard single trajectory
      const trajOpts = { ...this.options.trajectoryOptions };
      const plotCfg = body.trajectoryPlot;

      // If catalog specifies explicit duration, use it. Otherwise derive from orbit period.
      if (plotCfg?.duration && plotCfg.duration > 0) {
        trajOpts.trailDuration = plotCfg.duration;
      } else {
        const exactPeriod = body.trajectory.period;
        let orbitPeriod = exactPeriod ?? 0;
        if (!orbitPeriod) {
          const state = body.stateAt(this.timeController.et);
          const r = Math.sqrt(state.position[0] ** 2 + state.position[1] ** 2 + state.position[2] ** 2);
          const v = Math.sqrt(state.velocity[0] ** 2 + state.velocity[1] ** 2 + state.velocity[2] ** 2);
          orbitPeriod = (r > 0 && v > 0) ? 2 * Math.PI * r / v : 0;
        }

        // Default = 0.99 × period (matching Cosmographia).
        // Cap at 10 years to keep sampling density reasonable.
        const MAX_TRAIL = 86400 * 365.25 * 10;
        if (orbitPeriod > 0) {
          trajOpts.trailDuration = Math.min(orbitPeriod * 0.99, MAX_TRAIL);
        }
      }

      // Apply catalog lead duration
      if (plotCfg?.lead != null) trajOpts.leadDuration = plotCfg.lead;
      else if (trajOpts.leadDuration == null) trajOpts.leadDuration = 0;

      const catalogFuture = trajOpts.leadDuration;
      const catalogTotal = trajOpts.trailDuration ?? 86400;
      const override = this.trajectoryOverrides?.get(body.name);
      if (override) {
        trajOpts.trailDuration = override.past + override.future;
        trajOpts.leadDuration = override.future;
      }

      // Apply catalog sample count
      if (plotCfg?.sampleCount) trajOpts.maxPoints = plotCfg.sampleCount;

      // Apply catalog color (accepts "#rrggbb", "rrggbb", or [r, g, b] floats 0-1)
      const color = plotColor(plotCfg?.color);
      if (color !== undefined) trajOpts.color = color;

      // Apply catalog opacity
      if (plotCfg?.opacity != null) trajOpts.opacity = plotCfg.opacity;

      // Apply catalog fade fraction
      if (plotCfg?.fade != null) trajOpts.fadeFraction = plotCfg.fade;

      // Keep explicit limits and the body's existence window while re-reading
      // ephemeris-derived bounds after changes to the live kernel pool.
      const { minTime, maxTime } = trajOpts;
      trajOpts.timeBounds = () => ({
        minTime: body.existsFrom == null ? minTime ?? body.trajectory.startTime
          : Math.max(body.existsFrom, minTime ?? body.trajectory.startTime ?? -Infinity),
        maxTime: body.existsUntil == null ? maxTime ?? body.trajectory.endTime
          : Math.min(body.existsUntil, maxTime ?? body.trajectory.endTime ?? Infinity),
      });

      // Periodic orbits whose trail covers roughly one period are spatially
      // static — sample once at scene load, never resample. Critical for the
      // 300-asteroid demo: without this, fast time playback would resample
      // 300 × 500 SPICE calls per frame.
      if (UniverseRenderer.STATIC_ORBIT_CLASSES.has(body.classification ?? '')) {
        trajOpts.staticOrbit = true;
      }

      const plotFrame = plotCfg?.frame ? new TrajectoryPlotFrame(this.universe, body.frame, plotCfg.frame,
        body.parentName, t => body.stateAt(t).position, () => body.trajectory.startTime ?? this.timeController.et) : null;
      if (plotFrame) trajOpts.fixedResolver = plotFrame.resolve;
      if (plotCfg?.sampleInterval) trajOpts.cacheResampleInterval = plotCfg.sampleInterval;
      if (body.surfaceTrajectory) trajOpts.sampleAvailable = t => this.universe.trajectoryPlacementAvailable(body, t);
      const tl = new TrajectoryLine(body, trajOpts);
      this.trajectoryDefaults.set(body.name, {
        durations: { past: Math.max(0, catalogTotal - catalogFuture), future: catalogFuture },
        colors: tl.catalogColors,
      });
      tl.setTrajectoryColors(this.trajectoryColorOverrides.get(body.name) ?? {});
      if (plotFrame) this.trajectoryPlotFrames.set(tl, plotFrame);
      tl.layers.set(OVERLAY_LAYER);
      tl.traverse(c => c.layers.set(OVERLAY_LAYER));
      this.trajectoryLines.set(body.name, tl);
      this.scene.add(tl);

      // Build trajectory cache for long-duration spacecraft trails.
      // Skip for natural bodies — their smooth orbits work fine with legacy sampling.
      if (this.shouldBuildCache(body, trajOpts)) {
        const build = (useWorker: boolean, initial: boolean) => {
          if (useWorker && this.cacheWorker && body.trajectory instanceof SpiceTrajectory && !plotFrame) {
            if (initial) tl.setCachePending(true);
            this.dispatchAsyncCacheBuild(body, tl, trajOpts, initial);
          } else {
            this.buildCacheSync(body, tl, trajOpts);
          }
        };
        this.trajectoryCacheBuilders.set(tl, build);
        build(true, true);
      }

      // Event markers (periapsis/apoapsis) disabled for now — revisit when
      // we have subsystem zoom and per-body marker configuration.
    }
  }

  /** Complete position windows of the streamed pool, refreshed before rebuilding arcs. */
  streamedPositionWindows: readonly { start: number; end: number }[] | null = null;

  private readonly streamedArcSamples = new WeakMap<TrajectoryLine, Map<number, [number, number, number]>>();
  readonly streamedTrajectoryTiming = { sampleMs: 0, hits: 0, misses: 0 };

  /** Forget samples whose source pool could have changed their exact state. */
  invalidateStreamedArcSamples(changed?: readonly { start: number; end: number }[]): void {
    for (const line of this.trajectoryCacheBuilders.keys()) {
      const samples = this.streamedArcSamples.get(line);
      if (!samples) continue;
      if (!changed) samples.clear();
      else for (const et of samples.keys()) {
        if (changed.some(({ start, end }) => et >= start && et <= end)) samples.delete(et);
      }
    }
  }

  private buildCompositeTrajectoryLines(body: Body, composite: CompositeTrajectory): void {
    for (let i = 0; i < composite.arcs.length; i++) {
      const arc = composite.arcs[i];

      // Per-arc opt-out (e.g., a landed/surface arc where the inertial-frame
      // samples trace a body-rotation circle that visually contradicts the
      // "spacecraft is parked" story). Body positioning still uses the arc's
      // samples — only the trajectory line is suppressed.
      if (arc.showLine === false) continue;

      // Skip degenerate arcs (failed xyzv load → FixedPoint(0,0,0)). A probe
      // that throws is not evidence of one: a clock-driven kernel pool (#440)
      // may simply not hold the midpoint yet, and the line must still exist
      // for when it does. Its samples are gated by coverage like any other.
      try {
        const mid = (arc.startTime + arc.endTime) / 2;
        const s = arc.trajectory.stateAt(mid);
        const mag = Math.abs(s.position[0]) + Math.abs(s.position[1]) + Math.abs(s.position[2]);
        if (mag === 0) continue;
      } catch {
        if (!readsSpice(arc.trajectory)) continue;
      }

      const arcPeriod = arc.trajectory.period ?? 0;
      const arcDuration = arc.endTime - arc.startTime;
      const arcCenterName = arc.centerName;

      // Body-fixed arcs describe a path attached to their source frame. Sample
      // that path once locally and orient it at the rendered epoch, just like
      // the marker. Inertial arcs retain historical-epoch world-frame trails.
      // An explicit plot frame always wins (including an inertial opt-out).
      const arcFrame = body.arcFrame(arc);
      const arcCenterBodyName = arcCenterName ?? body.parentName;
      const plotCfg = { ...body.trajectoryPlot, ...arc.plot };
      if (plotCfg.visible === false) continue;
      const sourceFrame = this.universe.resolveFrame(arcFrame, arcCenterBodyName);
      const plotFrameName = plotCfg.frame ??
        (this.universe.frames.get(sourceFrame)?.kind === 'body-fixed' ? arcFrame : undefined);
      const plotFrame = plotFrameName ? new TrajectoryPlotFrame(this.universe, arcFrame, plotFrameName,
        arcCenterBodyName, t => arc.trajectory.stateAt(t).position, () => Math.max(arc.startTime, arc.trajectory.startTime ?? -Infinity)) : null;
      const resolveArc = plotFrame?.resolve ?? ((_name: string, t: number): [number, number, number] => {
        const state = arc.trajectory.stateAt(t);
        return this.universe.toWorldFrame(
          [state.position[0], state.position[1], state.position[2]],
          arcFrame,
          arcCenterBodyName,
          t,
        );
      });

      const spiceArc = arc.trajectory instanceof SpiceTrajectory ? arc.trajectory : null;
      const usesSpice = spiceArc !== null;
      // Only direct inertial arcs can reuse samples across CK changes or
      // draw at a current epoch where the arc has no sample.
      const fixedInertial = (frame: string) =>
        this.universe.frames.sameFrame(frame, 'J2000') || this.universe.frames.sameFrame(frame, WORLD_FRAME);
      const drawAroundGaps = !!spiceArc && this.options.trajectoryCacheMargin != null && !plotFrame &&
        !body.surfaceTrajectory && fixedInertial(sourceFrame) && fixedInertial(spiceArc.spiceFrame);
      const sampleConnected = (lo: number, hi: number) => {
        if (!spiceArc || !this.streamedPositionWindows) return true;
        return this.streamedPositionWindows.some((w) => w.start <= lo && hi <= w.end) &&
          (!drawAroundGaps || spiceArc.coverage.some((w) => w.start <= lo && hi <= w.end));
      };
      const sampleAvailable = (t: number) => sampleConnected(t, t) &&
        (!body.surfaceTrajectory || this.universe.trajectoryPlacementAvailable(body, t, { frame: arcFrame, centerName: arcCenterBodyName }));
      const arcResolver: PositionResolver = (name, t) => !sampleAvailable(t)
        ? [NaN, NaN, NaN] : resolveArc(name, t);

      // An arc's own trajectoryPlot overrides the body's field by field: a
      // cruise arc can keep years of trail while the orbit phase keeps days.

      // Determine trail duration: use catalog value if specified, otherwise estimate from
      // orbit period or cap at 1 year. Showing the entire multi-year arc wastes vertex budget
      // on distant segments and produces coarse close-up detail.
      let trailDur: number;
      if (plotCfg?.duration && plotCfg.duration > 0) {
        trailDur = plotCfg.duration;
      } else if (arcPeriod > 0) {
        trailDur = arcPeriod * 0.99;
      } else {
        // Estimate period from state at midpoint
        // A state the pool cannot give at the midpoint (a streamed pool that
        // does not hold it yet, #440) says nothing about the arc: fall back to
        // the cap rather than failing the arc.
        const mid = (arc.startTime + arc.endTime) / 2;
        let estPeriod = 0;
        try {
          const s = arc.trajectory.stateAt(mid);
          const r = Math.sqrt(s.position[0] ** 2 + s.position[1] ** 2 + s.position[2] ** 2);
          const v = Math.sqrt(s.velocity[0] ** 2 + s.velocity[1] ** 2 + s.velocity[2] ** 2);
          estPeriod = (r > 0 && v > 0) ? 2 * Math.PI * r / v : 0;
        } catch {
          estPeriod = 0;
        }
        trailDur = estPeriod > 0
          ? Math.min(estPeriod * 0.99, 365.25 * 86400)  // cap at 1 year
          : Math.min(arcDuration, 365.25 * 86400);
      }

      // Last arc can extrapolate freely (body position does too);
      // intermediate arcs cap at endTime to avoid overlap with the next arc.
      const isLastArc = i === composite.arcs.length - 1;

      const override = this.trajectoryOverrides?.get(body.name);
      const total = override ? override.past + override.future : trailDur;
      const lead = override ? override.future : plotCfg.lead ?? 0;
      const past = Math.max(0, total - lead);
      const tl = new TrajectoryLine(body, {
        trailDuration: total,
        leadDuration: lead,
        timeBounds: () => ({
          minTime: Math.max(arc.startTime, body.existsFrom ?? -Infinity),
          maxTime: plotFrame ? Math.min(arc.endTime, arc.trajectory.endTime ?? Infinity, body.existsUntil ?? Infinity)
            : isLastArc ? body.existsUntil : Math.min(arc.endTime, body.existsUntil ?? Infinity),
        }),
        fixedResolver: arcResolver,
        sampleAvailable,
        sampleConnected,
        drawAroundGaps,
        activeOnly: !!plotFrame && this.universe.frames.get(plotFrame.frame)?.kind === 'body-fixed',
        cacheResampleInterval: plotCfg.sampleInterval,
        fadeFraction: plotCfg?.fade ?? 1.0,
        color: plotColor(plotCfg.color),
        opacity: plotCfg.opacity,
        // Per-arc sample-count override lets long cruise arcs request a
        // higher vertex budget than the default cap (~500) so the orbit
        // line doesn't appear as a faceted polygon at high eccentricity.
        numKeySamples: arc.numKeySamples,
      });
      if (plotFrame) this.trajectoryPlotFrames.set(tl, plotFrame);
      const catalogFuture = plotCfg.lead ?? 0;
      const key = `${body.name}__arc${i}`;
      this.trajectoryDefaults.set(key, {
        durations: { past: Math.max(0, trailDur - catalogFuture), future: catalogFuture },
        colors: tl.catalogColors,
      });
      tl.setTrajectoryColors(this.trajectoryColorOverrides.get(body.name) ?? {});
      // Tag with arc center name so the update loop can position it correctly
      (tl as any)._arcCenterName = arcCenterName;
      tl.layers.set(OVERLAY_LAYER);
      tl.traverse(c => c.layers.set(OVERLAY_LAYER));
      this.trajectoryLines.set(key, tl);
      this.scene.add(tl);

      const samples = drawAroundGaps ? new Map<number, [number, number, number]>() : null;
      if (samples) this.streamedArcSamples.set(tl, samples);

      // Build a per-arc TrajectoryCache. The single-trajectory path runs
      // `buildCacheSync` for long-duration spacecraft trails (above) —
      // composite-arc trails benefit equally, and skipping the cache
      // forces the live-sampling path to spread a fixed budget uniformly
      // in time. Uniform time = sparse vertex density at high-curvature
      // regions (e.g. tight lunar-orbit phases at the end of a cruise),
      // where Visvalingam-Whyatt's curvature-aware concentration is
      // exactly what we want. `TrajectoryCache.build` uses the arc's
      // own bounds (not the routing-extended endTime) so we don't waste
      // vertices on a clamped-to-last-sample post-arc gap.
      const build = () => {
        tl.invalidateEphemeris();
        try {
          // The arc's trajectory may cover far more than the arc: a Spice arc's
          // bounds are the target's whole SPK coverage (Rosetta's comet-relative
          // arc would otherwise spread its budget over 2004-2016). Inner edges
          // are the arc's own; the outer ones stay open, since the body keeps
          // using its first and last arcs beyond them.
          const coverStart = arc.trajectory.startTime;
          const coverEnd = arc.trajectory.endTime;
          let trajStart = coverStart != null && i > 0 ? Math.max(coverStart, arc.startTime) : coverStart;
          let trajEnd = coverEnd != null && !isLastArc ? Math.min(coverEnd, arc.endTime) : coverEnd;
          // The window applies to SPICE-backed arcs (a clock-driven pool, #440);
          // a precomputed trajectory is baked whole.
          const margin = arc.trajectory instanceof SpiceTrajectory ? this.cacheMarginFor(past, lead) : undefined;
          this.bakedWindows?.delete(tl);
          if (margin != null && trajStart != null && trajEnd != null) {
            const now = this.timeController.et;
            const lo = now - past - margin;
            const hi = now + lead + margin;
            this.bakedWindows?.set(tl, { start: lo, end: hi, clippedStart: lo > trajStart, clippedEnd: hi < trajEnd, trail: past, lead, margin });
            trajStart = Math.max(trajStart, lo);
            trajEnd = Math.min(trajEnd, hi);
          }
          if (trajStart != null && trajEnd != null && trajEnd > trajStart) {
            // Cached vertices and the live head must share coordinates: local
            // anchored plot coordinates for framed paths, historical world
            // coordinates otherwise. Reuse the exact runtime resolver.
            const cacheResolver = (t: number): [number, number, number] => {
              const cached = samples?.get(t);
              if (cached) {
                this.streamedTrajectoryTiming.hits++;
                return cached;
              }
              const start = samples ? performance.now() : 0;
              try {
                const pos = arcResolver(body.name, t);
                if (samples && Number.isFinite(pos[0])) samples.set(t, pos);
                return pos;
              } catch {
                return [NaN, NaN, NaN];
              } finally {
                if (samples) {
                  this.streamedTrajectoryTiming.misses++;
                  this.streamedTrajectoryTiming.sampleMs += performance.now() - start;
                }
              }
            };
            const t0 = performance.now();
            // With a clock-driven pool the target's coverage can have holes
            // (kernels not resident there); sampling into one throws in CSPICE
            // for every probe, so bake only what the pool covers.
            const pool = margin != null ? (arc.trajectory as { coverage?: readonly { start: number; end: number }[] }).coverage : undefined;
            let coverageWindows = pool
              ? pool.map((w) => ({ start: Math.max(w.start, trajStart!), end: Math.min(w.end, trajEnd!) })).filter((w) => w.end > w.start)
              : [{ start: trajStart, end: trajEnd }];
            if (usesSpice && this.streamedPositionWindows) {
              coverageWindows = coverageWindows.flatMap((w) => this.streamedPositionWindows!.map((ready) => ({
                start: Math.max(w.start, ready.start), end: Math.min(w.end, ready.end),
              })).filter(({ start, end }) => end > start));
            }
            const cache = coverageWindows.length === 0 ? null : TrajectoryCache.build(cacheResolver, trajStart, trajEnd, {
              maxPoints: 100_000,
              alignCoarseGrid: samples !== null,
              deviationThreshold: plotCfg.cacheToleranceKm,
              maxDeviationKm: plotCfg.cacheMaxDeviationKm,
              ...(plotCfg.sampleInterval ? { coarseInterval: plotCfg.sampleInterval, minInterval: Math.min(30, plotCfg.sampleInterval / 4) } : {}),
              coverageWindows,
            });
            if (samples) {
              for (const t of samples.keys()) if (t < trajStart || t > trajEnd) samples.delete(t);
              while (samples.size > 100_000) samples.delete(samples.keys().next().value!);
            }
            if (cache && cache.count > 0) {
              tl.setCache(cache);
              console.log(
                `[Cosmolabe] Arc cache built for ${body.name} arc${i}: ` +
                  `${cache.count} pts in ${(performance.now() - t0).toFixed(0)}ms`,
              );
            }
          }
        } catch (err) {
          // Fall back to live sampling — the line works either way, just
          // with the lower coarse cap.
          console.warn(
            `[Cosmolabe] Arc cache failed for ${body.name} arc${i}, ` +
              `using live sampling:`,
            err,
          );
        }
      };
      this.trajectoryCacheBuilders.set(tl, build);
      build();
    }
  }

  /** Bodies whose probe-state threw inside shouldShowTrajectory — one warn per body. */
  private readonly _trajectoryProbeWarned = new Set<string>();

  private shouldShowTrajectory(body: Body): boolean {
    if (this.options.showTrajectories === false || body.attached) return false;

    // Respect catalog's trajectoryPlot.visible setting
    if (body.trajectoryPlot?.visible === false) return false;

    // Skip degenerate trajectories: sample position at two times and reject if always at origin.
    // This catches FixedPoint(0,0,0), CompositeTrajectory with all-broken arcs,
    // InterpolatedStates without data, failed SPICE, etc.
    try {
      const et = this.timeController.et;
      const s1 = body.stateAt(et);
      const s2 = body.stateAt(et + 86400);
      const mag1 = Math.abs(s1.position[0]) + Math.abs(s1.position[1]) + Math.abs(s1.position[2]);
      const mag2 = Math.abs(s2.position[0]) + Math.abs(s2.position[1]) + Math.abs(s2.position[2]);
      if (mag1 === 0 && mag2 === 0) return false;
    } catch (err) {
      // Most common cause: stateAt() called outside the trajectory's valid range
      // (e.g., TLE epoch 2026 but ET still at J2000=0 because Universe.setTime()
      // wasn't called before UniverseRenderer was constructed). Without this warn
      // the trajectory just silently never appears, which is brutal to debug.
      // One warn per body so the console stays readable.
      if (!this._trajectoryProbeWarned.has(body.name)) {
        this._trajectoryProbeWarned.add(body.name);
        console.warn(
          `[UniverseRenderer] Trajectory probe threw for body "${body.name}" at et=${this.timeController.et}; ` +
          `hiding trajectory. Check that Universe.setTime() was called before renderer construction ` +
          `(or that the body's trajectory covers the current ET).`,
          err,
        );
      }
      return false;
    }

    if (this.options.trajectoryFilter) return this.options.trajectoryFilter(body);
    // Default: show trajectories for all bodies except stars and barycenters
    return !EXCLUDED_TRAJECTORY_CLASSES.has(body.classification ?? '');
  }

  // ─── Trajectory cache helpers ────────────────────────────────────────

  /**
   * Rebuild discarded caches after the host has synchronized its SPICE worker.
   * `spiceOnly` skips lines whose trajectory reads nothing from SPICE (a
   * precomputed overview), for a host whose kernel pool changed (#440).
   */
  /**
   * How far past what a line draws its cache is baked when the host bakes
   * around the clock ({@link UniverseRendererOptions.trajectoryCacheMargin}):
   * the host's margin, or a tenth of the drawn span when that is longer, so a
   * year-long cruise trail is not rebaked every couple of days of scene time.
   */
  private cacheMarginFor(trail: number, lead: number): number | undefined {
    const base = this.options.trajectoryCacheMargin;
    return base == null ? undefined : Math.max(base, 0.1 * (trail + lead));
  }

  /** The window each clock-baked cache covers (only with a cache margin). */
  private readonly bakedWindows = new Map<TrajectoryLine, {
    start: number; end: number; clippedStart: boolean; clippedEnd: boolean; trail: number; lead: number; margin: number;
  }>();

  /**
   * For a host baking caches around the clock (#440): rebuild every SPICE-read
   * line (`all`, after the kernel pool's SPKs changed), or only the lines whose
   * drawn span is within half a margin of leaving the window they were baked
   * for. Lines that read nothing from SPICE are never touched. Returns how many
   * were rebuilt.
   */
  refreshTrajectoryCaches(all: boolean): number {
    const now = this.timeController.et;
    let n = 0;
    for (const [line, build] of this.trajectoryCacheBuilders) {
      if (!readsSpice(line.body.trajectory)) continue;
      if (!all) {
        const w = this.bakedWindows?.get(line);
        if (!w) continue;
        const slack = w.margin / 2;
        // An arc that draws nothing near now (Cassini's tour arc during
        // cruise) has nothing to refresh until the clock nears it.
        if (!line.boundsOverlap(now - w.trail - slack, now + w.lead + slack)) continue;
        const startStale = w.clippedStart && now - w.trail - slack < w.start;
        const endStale = w.clippedEnd && now + w.lead + slack > w.end;
        if (!startStale && !endStale) continue;
      }
      n++;
      try {
        build(false, false);
      } catch (err) {
        console.warn(`[Cosmolabe] Could not rebuild trajectory cache for ${line.body.name}:`, err);
      }
    }
    return n;
  }

  /**
   * Sample every trail again around the clock's epoch. Lines otherwise keep
   * samples from up to a resample interval ago, so what they draw depends a
   * little on where the clock has been: for still pictures.
   */
  resampleTrajectories(): void {
    this.refreshTrajectoryCaches(true);
    for (const line of this.trajectoryLines.values()) line.invalidate();
  }

  rebuildTrajectoryCaches(useWorker: boolean, spiceOnly = false): void {
    for (const [line, build] of this.trajectoryCacheBuilders) {
      if (spiceOnly && !readsSpice(line.body.trajectory)) continue;
      try {
        build(useWorker, false);
      } catch (err) {
        console.warn(`[Cosmolabe] Could not rebuild trajectory cache for ${line.body.name}:`, err);
      }
    }
  }

  private static readonly CACHE_EXCLUDED = new Set(['planet', 'moon', 'star', 'barycenter', 'asteroid', 'dwarfPlanet', 'comet']);
  /** Classifications whose orbit ellipse is fixed in space — sample once, skip resamples.
   * Scoped to asteroids because the swarm-of-300 demo would otherwise issue
   * 300 × 500 live SPICE calls per frame at fast playback. Planets/moons use
   * cheap analytical evaluators (Keplerian, MarsSat, L1, TASS17, Gust86) so
   * per-frame resampling is fine, and they need a real fading trail rather
   * than a static full-orbit ring. */
  private static readonly STATIC_ORBIT_CLASSES = new Set(['asteroid']);

  /**
   * Rotate a freshly-built cache's interleaved positions from the body's
   * trajectory frame into cosmolabe's world frame (EclipticJ2000) in place,
   * so cached trail vertices match `absolutePositionOf`-driven markers. Used
   * for the async worker path, which bakes points in the raw SPICE frame.
   * No-op when the body's frame is already the world frame.
   */
  private alignCacheToWorldFrame(
    cache: { times: Float64Array; positions: Float64Array; count: number },
    body: Body,
  ): void {
    // This path bakes SPICE-sampled inertial trajectories; body-fixed bodies
    // use the composite-arc path instead. The frame can be time-dependent
    // (TEME, a CK frame), so each sample rotates at its own epoch.
    const frames = this.universe.frames;
    const srcFrame = this.universe.resolveFrame(body.frame, body.parentName);
    if (frames.sameFrame(srcFrame, WORLD_FRAME) && !body.surfaceTrajectory) return;
    const p = cache.positions;
    for (let i = 0; i < cache.count; i++) {
      const j = i * 3;
      const a = this.universe.trajectoryPlacementAvailable(body, cache.times[i])
        ? this.universe.toWorldFrame([p[j], p[j + 1], p[j + 2]], srcFrame, body.parentName, cache.times[i])
        : [NaN, NaN, NaN];
      p[j] = a[0];
      p[j + 1] = a[1];
      p[j + 2] = a[2];
    }
  }

  private shouldBuildCache(body: Body, trajOpts: TrajectoryLineOptions): boolean {
    const trailDur = trajOpts.trailDuration ?? 86400;
    if (trailDur <= 86400 * 7) return false;
    if (UniverseRenderer.CACHE_EXCLUDED.has(body.classification ?? '')) return false;
    // Skip cache for periodic orbits. The trail covers ~one period (capped at 10y),
    // and at typical scales that's many orbital cycles' worth of cache range
    // (search ±4× trail). Visvalingam simplification on a multi-cycle closed loop
    // distributes points unevenly — windows can land in low-density regions and
    // render nearly empty trails. Live sampling stays uniform and Keplerian /
    // analytical eval is cheap, so the cache buys nothing here.
    if (body.trajectory.period && body.trajectory.period > 0) return false;
    return true;
  }

  /**
   * Dispatch an async cache build to the Web Worker. Trail stays hidden until
   * ready — which is why the build is registered with the initial-asset tracker:
   * a scene handed over mid-build is one where Cassini has no trail yet, the
   * same overclaim as a body still wearing its placeholder sphere.
   */
  private dispatchAsyncCacheBuild(body: Body, tl: TrajectoryLine, trajOpts: TrajectoryLineOptions, initial: boolean): void {
    const generation = this.cacheGeneration;
    const current = () => this.cacheGeneration === generation && this.trajectoryLines.get(body.name) === tl;
    const spiceTraj = body.trajectory as SpiceTrajectory;
    const trailDur = trajOpts.trailDuration ?? 86400;
    const currentEt = this.timeController.et;

    const request: CacheBuildRequest = {
      bodyName: body.name,
      target: spiceTraj.spiceTarget,
      center: spiceTraj.spiceCenter,
      frame: spiceTraj.spiceFrame,
      naifId: body.naifId,
      searchStart: currentEt - trailDur * 4,
      searchEnd: currentEt + trailDur * 4,
      config: { maxPoints: 100_000 },
    };

    const t0 = performance.now();
    // One handler pair, not `.then().catch()`: the fallback below throws when it
    // cannot produce a trail either, and that rejection is the tracker's failure
    // record — a `.catch()` chained after the success handler would swallow it.
    const build = this.cacheWorker!.buildCache(request).then(
      (cache) => {
        if (!current()) return;
        if (cache.count > 0) {
          // The worker sampled in the trajectory's SPICE frame (`request.frame`,
          // e.g. J2000-equatorial). Rotate the baked points into the world frame
          // so the cached trail lines up with the `absolutePositionOf` marker.
          this.alignCacheToWorldFrame(cache, body);
          tl.setCache(cache);
          tl.setCachePending(false);
          console.log(`[Cosmolabe] Async cache ready for ${body.name}: ${cache.count} points in ${(performance.now() - t0).toFixed(0)}ms`);
          this.events.emit('trajectory:cacheReady' as any, { bodyName: body.name });
          return;
        }
        // Empty cache — worker's SPICE may lack kernels. Fall back to sync.
        console.warn(`[Cosmolabe] Worker returned empty cache for ${body.name}, falling back to sync`);
        this.fallBackToSyncCache(body, tl, trajOpts, 'worker returned an empty cache');
      },
      (err) => {
        if (!current()) return;
        console.warn(`[Cosmolabe] Worker cache failed for ${body.name}, falling back to sync:`, err);
        this.fallBackToSyncCache(
          body, tl, trajOpts,
          `worker cache failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
    if (!initial) {
      void build.catch(err => console.warn(`[Cosmolabe] Could not rebuild trajectory cache for ${body.name}:`, err));
      return;
    }
    this.assets.track(
      {
        kind: 'trajectory',
        owner: body.name,
        role: 'trajectoryCache',
        url: `spice:${request.target}@${request.center}/${request.frame}`,
      },
      build,
    );
  }

  /**
   * Main-thread rebuild after the worker path came up empty, plus the trail
   * reveal that must happen either way — a body whose cache could not be built
   * still renders through legacy per-frame sampling, so hiding it would be worse
   * than showing it. Throws when there is no trail to show at all, which is what
   * turns the worker's failure into a reported one rather than a silent gap.
   */
  private fallBackToSyncCache(
    body: Body,
    tl: TrajectoryLine,
    trajOpts: TrajectoryLineOptions,
    reason: string,
  ): void {
    try {
      if (!this.buildCacheSync(body, tl, trajOpts)) throw new Error(`${reason}; the sync fallback found no states either`);
    } finally {
      tl.setCachePending(false);
    }
  }

  /** Synchronous cache build on the main thread (fallback when no worker).
   *  Returns whether it produced any samples — false means the trajectory had no
   *  states to bake, and the trail falls back to legacy per-frame sampling. */
  private buildCacheSync(body: Body, tl: TrajectoryLine, trajOpts: TrajectoryLineOptions): boolean {
    const trailDur = trajOpts.trailDuration ?? 86400;
    const currentEt = this.timeController.et;
    let searchStart = currentEt - trailDur * 4;
    let searchEnd = currentEt + trailDur * 4;

    // Bake samples in the world frame (EclipticJ2000), rotated from the
    // body's own frame, so cached trail vertices match the marker that
    // `absolutePositionOf` places. Without this the body draws ~23.4° (the
    // J2000 obliquity) off its trail for any equatorial-frame trajectory.
    const resolver = (t: number): [number, number, number] => {
      try {
        return tl.positionAt(t, (_name, epoch) => this.universe.relativePositionInWorld(body.name, epoch));
      } catch {
        return [NaN, NaN, NaN];
      }
    };

    const spice = this.universe.spiceInstance;
    let coverageWindows: Array<{ start: number; end: number }> | undefined;
    if (spice && body.naifId != null) {
      try {
        coverageWindows = spice.spkcov(body.naifId);
        if (coverageWindows && coverageWindows.length > 0) {
          const MAX_CACHE_RANGE = 86400 * 365.25 * 30;
          const covStart = coverageWindows[0].start;
          const covEnd = coverageWindows[coverageWindows.length - 1].end;
          if (covEnd - covStart <= MAX_CACHE_RANGE) {
            searchStart = covStart;
            searchEnd = covEnd;
          }
        }
      } catch { /* spkcov not available */ }
    }

    // For non-SPICE trajectories that expose their own time bounds (e.g.
    // `InterpolatedStates`, `Waypoints`), use those as authoritative coverage
    // instead of letting the cache builder probe at 1-day intervals. The
    // probe path assumes out-of-range returns NaN; trajectories that *clamp*
    // to their first/last sample (the natural choice for state-vector
    // ephemerides — there's no "no data" failure mode) fool the probe into
    // reporting wildly over-broad coverage, which spreads simplification
    // points across irrelevant time and produces sparse cache windows.
    if (!coverageWindows
        && body.trajectory.startTime != null
        && body.trajectory.endTime != null) {
      coverageWindows = [{
        start: body.trajectory.startTime,
        end: body.trajectory.endTime,
      }];
      searchStart = body.trajectory.startTime;
      searchEnd = body.trajectory.endTime;
    }

    // Cap the cache range to ±1 period for periodic trajectories. Without this,
    // Visvalingam-Whyatt simplification of a multi-cycle closed loop distributes
    // points unevenly across cycles — some windows land in low-density regions
    // and render nearly-empty trails. One period of data is plenty: trail length
    // is at most ~1 period anyway. shouldBuildCache already skips most of these
    // up front; this is a safety net for any periodic trajectory that slips past
    // (e.g. a SPICE-backed body without a planet/moon classification).
    const periodSec = body.trajectory.period;
    if (periodSec && periodSec > 0) {
      searchStart = Math.max(searchStart, currentEt - periodSec);
      searchEnd = Math.min(searchEnd, currentEt + periodSec);
    }

    const lead = trajOpts.leadDuration ?? 0;
    const margin = body.trajectory instanceof SpiceTrajectory ? this.cacheMarginFor(trailDur, lead) : undefined;
    this.bakedWindows?.delete(tl);
    if (margin != null) {
      const lo = currentEt - trailDur - margin;
      const hi = currentEt + lead + margin;
      this.bakedWindows?.set(tl, { start: lo, end: hi, clippedStart: lo > searchStart, clippedEnd: hi < searchEnd, trail: trailDur, lead, margin });
      searchStart = Math.max(searchStart, lo);
      searchEnd = Math.min(searchEnd, hi);
    }

    const t0 = performance.now();
    const cache = TrajectoryCache.build(resolver, searchStart, searchEnd, {
      maxPoints: 100_000,
      ...(body.trajectoryPlot?.sampleInterval ? { coarseInterval: body.trajectoryPlot.sampleInterval, minInterval: Math.min(30, body.trajectoryPlot.sampleInterval / 4) } : {}),
      coverageWindows,
    });
    if (cache.count === 0) return false;
    tl.setCache(cache);
    const method = coverageWindows ? 'spkcov' : 'probe';
    console.log(`[Cosmolabe] Built sync cache for ${body.name} (${method}): ${cache.count} points in ${(performance.now() - t0).toFixed(0)}ms`);
    return true;
  }

  /**
   * Resolve level-0 tile URLs from a NameTemplate or MultiWMS baseMap spec.
   * Level 0 = 2 columns × 1 row (two equirectangular half-globe tiles).
   */
  /**
   * Tell each on-demand globe (#88) whether any view that draws this frame can
   * see it, and how large it is there, so its maps load as it comes close and
   * are freed as it recedes. A view is the main camera or an instrument camera
   * (picture-in-picture or full screen); its `height` is in drawing-buffer
   * pixels, converted to CSS pixels to match the residency thresholds. The
   * globe's maps count as drawn while the sphere or a runtime-imagery
   * reference surface sampling them is visible (`BodyMesh.globeMapsDrawn`).
   */
  private updateGlobeTextureResidency(views: readonly { camera: THREE.Camera; height: number }[]): void {
    if (!this.deviceBudget.globeTexturesOnDemand) return;
    const pixelRatio = this.renderer.getPixelRatio() || 1;
    const frusta = views.map(({ camera }) => {
      camera.updateMatrixWorld();
      return new THREE.Frustum().setFromProjectionMatrix(
        this.globeTextureViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      );
    });
    const now = performance.now();
    for (const bm of this.bodyMeshes.values()) {
      if (!bm.hasDeferredGlobeTextures) continue;
      const radius = bm.displayRadius * this.scaleFactor;
      this.globeTextureBounds.center.copy(bm.position);
      this.globeTextureBounds.radius = radius;
      let inView = false;
      let projected = 0;
      if (bm.present && bm.visible && bm.globeMapsDrawn) {
        views.forEach(({ camera, height }, i) => {
          if (!frusta[i].intersectsSphere(this.globeTextureBounds)) return;
          inView = true;
          const dist = bm.position.distanceTo(camera.position);
          const scale = (camera as THREE.PerspectiveCamera).projectionMatrix.elements[5];
          const px = dist > radius ? radius * (height / pixelRatio) * scale / (2 * dist) : Infinity;
          projected = Math.max(projected, px);
        });
      }
      bm.updateGlobeTextureResidency(inView, projected, now);
    }
  }

  private resolveTileUrls(
    spec: Record<string, unknown>,
    resolver: (source: string) => string | undefined,
  ): [string, string] | undefined {
    let template: string | undefined;

    if (spec.type === 'NameTemplate' && typeof spec.template === 'string') {
      // Pattern: "textures/mars/mars_%level_%column_%row.dds"
      template = spec.template as string;
      // Generate level-0 tile paths (2 columns, 1 row)
      const tile0 = template.replace('%level', '0').replace('%column', '0').replace('%row', '0');
      const tile1 = template.replace('%level', '0').replace('%column', '1').replace('%row', '0');
      const url0 = resolver(tile0);
      const url1 = resolver(tile1);
      if (url0 && url1) return [url0, url1];
    }

    if (spec.type === 'MultiWMS' && typeof spec.topLayer === 'string') {
      // Pattern: "textures/earth/bmng-feb-nb_%1_%2_%3.jpg" (%1=level, %2=column, %3=row)
      template = spec.topLayer as string;
      const tile0 = template.replace('%1', '0').replace('%2', '0').replace('%3', '0');
      const tile1 = template.replace('%1', '0').replace('%2', '1').replace('%3', '0');
      const url0 = resolver(tile0);
      const url1 = resolver(tile1);
      if (url0 && url1) return [url0, url1];
    }

    return undefined;
  }

  /**
   * Pick the nearest body at a screen position — checks labels first (screen-space),
   * then raycasts against body meshes. Returns the body name or null.
   *
   * `labelOnly` skips the mesh raycast and only does the cheap screen-space label
   * pick — used for per-move hover so mousing around doesn't raycast every body
   * mesh each frame. `labelSlopPx` is how far outside a label's box still counts
   * as a hit — small for hover (precise), generous for click-to-select.
   */
  pickBody(screenX: number, screenY: number, labelOnly = false, labelSlopPx = 20): string | null {
    const label = this._discoverLabel(screenX, screenY, labelSlopPx);
    if (label || labelOnly) return label;
    const rect = this.renderer.domElement.getBoundingClientRect();
    return this._discoverBodyMesh((screenX / rect.width) * 2 - 1, -(screenY / rect.height) * 2 + 1);
  }

  /** Label discovery: screen-space label boxes, which are always in front. */
  private _discoverLabel(screenX: number, screenY: number, labelSlopPx: number): string | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const label = this.labelManager?.pickNearest(screenX, screenY, this.camera, rect.width, rect.height, labelSlopPx);
    if (label) return label;
    const onlyPoints = this._positionGlyphsEnabled && this.labelManager ? undefined
      : (name: string) => {
        const bm = this.bodyMeshes.get(name);
        return !!bm && (bm.isPoint || needsAttitudeGlyph(bm));
      };
    return this.positionGlyphs.pickNearest(screenX, screenY, 6, onlyPoints);
  }

  /**
   * Body discovery: raycast placeholder spheres, visible DSK plates and terrain
   * meshes. When the camera is near a planet's surface the placeholder sphere
   * is hidden (see BodyMesh frame logic) and only the terrain mesh is visible —
   * so the terrain group is raycast too, otherwise the planet becomes unpickable.
   */
  /**
   * Everything a body pick can hit: visible placeholder spheres, visible DSK
   * plates and, where a sphere is hidden (camera near the surface), terrain.
   * `exclude` leaves one body out, e.g. a marker's own geometry.
   */
  private _pickTargets(exclude?: string): { meshTargets: THREE.Object3D[]; terrainOwner: Map<THREE.Object3D, BodyMesh> } {
    const meshTargets: THREE.Object3D[] = [];
    const terrainOwner = new Map<THREE.Object3D, BodyMesh>();
    for (const bm of this.bodyMeshes.values()) {
      // Raycasting ignores visibility, including bodies outside their existence window.
      if (!bm.visible || bm.body.name === exclude) continue;
      if (bm.mesh.visible) {
        meshTargets.push(bm.mesh);
      } else {
        const proxy = bm.dskProxyPickTarget;
        if (proxy) meshTargets.push(proxy);
        meshTargets.push(...bm.getDskMeshes());
        const terrain = bm.terrainTileGroup;
        if (terrain && terrain.visible) {
          meshTargets.push(terrain);
          terrainOwner.set(terrain, bm);
        }
      }
    }
    return { meshTargets, terrainOwner };
  }

  private _discoverBodyMesh(ndcX: number, ndcY: number): string | null {
    return this._discoverEntity(ndcX, ndcY)?.bodyName ?? null;
  }

  private _discoverEntity(ndcX: number, ndcY: number): Extract<SceneHit, { kind: 'entity' }> | null {
    if (!this._dblClickRaycaster) return null;
    this._dblClickRaycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const { meshTargets, terrainOwner } = this._pickTargets();
    const hits = this._dblClickRaycaster.intersectObjects(meshTargets, true);
    if (hits.length === 0) return null;
    // Walk up from hit to find owning BodyMesh: either via terrainOwner map
    // (terrain hits) or via the placeholder sphere ancestry chain.
    let obj: THREE.Object3D | null = hits[0].object;
    let bodyName: string | null = null;
    while (obj && !bodyName) {
      if (this.bodyMeshes.has(obj.name)) bodyName = obj.name;
      else bodyName = terrainOwner.get(obj)?.body.name ?? null;
      obj = obj.parent;
    }
    if (!bodyName) return null;
    if (hits[0].object.userData.dskProxy) return { kind: 'entity', bodyName, via: 'mesh' };
    // A footprint drawn on that body at the hit point selects its observation
    // rather than the ground under it.
    return this._surfaceVisualAt(bodyName, hits[0].point) ?? { kind: 'entity', bodyName, via: 'mesh' };
  }

  /**
   * The custom visual (an observation's footprints) drawn on `bodyName` at a
   * surface point, if any. Asked of the visualizer as a containment test on
   * the surface the raycast already found — not by raycasting the visual's own
   * triangles, whose count is the drawing budget's, not a click's.
   */
  private _surfaceVisualAt(bodyName: string, worldPoint: THREE.Vector3): Extract<SceneHit, { kind: 'entity' }> | null {
    let best: ObservationSelection | null = null;
    let custom: string | null = null;
    for (const [name, visual] of this._customVisuals) {
      if (!visual.visible) continue;
      const vis = this._visualizers.get(this.universe.getBody(name)?.geometryType ?? '');
      if (vis instanceof ObservationsVisualizer) {
        const hit = vis.selectionAt(visual, bodyName, worldPoint);
        if (hit && (!best || (hit.exposure?.et ?? -Infinity) > (best.exposure?.et ?? -Infinity))) best = hit;
      } else if (custom === null && vis?.pickOnSurface?.(visual, bodyName, worldPoint)) custom = name;
    }
    for (const visual of this._standaloneObservations?.values() ?? []) {
      const hit = this._observations.selectionAt(visual, bodyName, worldPoint);
      if (hit && (!best || (hit.exposure?.et ?? -Infinity) > (best.exposure?.et ?? -Infinity))) best = hit;
    }
    if (best) return { kind: 'entity', bodyName: best.name, via: 'mesh', observation: best };
    return custom ? { kind: 'entity', bodyName: custom, via: 'mesh' } : null;
  }

  /**
   * Single-click handler: picks the body and emits 'body:click' synchronously
   * so selection feels instant. A subsequent native dblclick will still
   * trigger `_onDblClick`, so consumers should design selection handlers to be
   * idempotent (re-selecting the same body should be a no-op).
   */
  private _onClick = (event: MouseEvent): void => {
    // A tap we already handled also arrives here as a synthetic click; picking
    // twice would emit `body:click` twice for the one gesture.
    if (performance.now() - this._lastTapMs < 700) {
      this.clearBodyHover();
      if (this.lastTapConsumed) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    // Every scene pick leaves camera drags alone. Remember the
    // maximum excursion, including a drag that returns to its starting pixel.
    const press = this._pickPress;
    this._pickPress = null;
    this._lastClickValid = !!press && !press.dragged && event.button === 0 &&
      (event.clientX - press.x) ** 2 + (event.clientY - press.y) ** 2 <= 25;
    this._doubleClickValid = event.detail < 2 ? this._lastClickValid : this._doubleClickValid && this._lastClickValid;
    if (!this._lastClickValid) {
      this.clearBodyHover();
      event.preventDefault(); event.stopImmediatePropagation();
      return;
    }
    const rect = this.renderer.domElement.getBoundingClientRect();
    // Selection listeners run synchronously. Let selection take ownership of
    // the label and trajectory before releasing the temporary hover emphasis.
    const consumed = this._selectAt(event.clientX - rect.left, event.clientY - rect.top);
    this.clearBodyHover();
    if (consumed) {
      event.preventDefault(); event.stopImmediatePropagation();
    }
  };

  private _onPickLostCapture = (event: PointerEvent): void => {
    // Losing capture cancels the press. The window still tracks the contact
    // until its release or cancellation so it can never arm another tap.
    if (!this._activePickPointers.has(event.pointerId)) return;
    if (this._pickPress) this._pickPress.dragged = true;
    this._tapCandidate = null;
    this._doubleClickValid = false;
    this._onPointerLeave();
  };

  private _onSceneWheel = (): void => {
    this._hoverBlockedUntil = performance.now() + 150;
    this._onPointerLeave();
  };

  private _onPickPointerDown = (event: PointerEvent): void => {
    this._activePickPointers.add(event.pointerId);
    if (this._activePickPointers.size > 1) {
      if (this._pickPress) this._pickPress.dragged = true;
      this._tapCandidate = null;
    } else {
      this._pickPress = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: event.button !== 0 };
    }
    this._lastClickValid = false;
    this.clearPointerHover(this.canHoldBodyHover(event) && !this._hoveredObservation &&
      !this._customVisuals?.has(this._hoveredBody ?? '') && !this._surfaceCursorOwnsPointer() &&
      !this.spatialInteraction?.picking() && !this.instrumentView?.fullScreen);
  };

  /** A single primary mouse or pen press can hold the existing hover until click. */
  private canHoldBodyHover(event: PointerEvent): boolean {
    const press = this._pickPress;
    return this._activePickPointers.size === 1 && press?.id === event.pointerId && !press.dragged &&
      event.isPrimary && event.pointerType !== 'touch' && event.buttons === 1;
  }

  private _onPickPointerUp = (event: PointerEvent): void => {
    this._activePickPointers.delete(event.pointerId);
    const press = this._pickPress;
    if (press?.id !== event.pointerId) return;
    if (event.type === 'pointercancel' ||
      (event.clientX - press.x) ** 2 + (event.clientY - press.y) ** 2 > 25) press.dragged = true;
    if (press.dragged) this.clearBodyHover();
  };

  /**
   * Act on a click or tap at canvas coordinates. A pending measurement
   * endpoint pick takes the gesture first, whatever else is on (the probe
   * included). With the Point Probe on, it pins the surface point. Otherwise
   * it selects: a measurement, then (`pickScene(…, 'select')`) an event glyph,
   * a label, geographic feature or body, emitting its semantic click; empty space
   * selects nothing. Returns whether the gesture was consumed.
   */
  private _selectAt(screenX: number, screenY: number, markerRadiusPx = 11): boolean {
    if (this.pointerTool) {
      this.pointerTool.pick(screenX, screenY);
      this.lastSpatialPickMs = performance.now();
      return true;
    }
    if (this.spatialInteraction?.beforePick(screenX, screenY)) {
      this.lastSpatialPickMs = performance.now();
      return true;
    }
    if (this._probeActive) {
      const hit = this.pickScene(screenX, screenY, 'probe');
      if (hit?.kind === 'surface') this.setProbePin(hit.point);
      return false;
    }
    const measurement = this.spatialRelationships.pick(screenX, screenY, markerRadiusPx);
    if (measurement && this.spatialInteraction) {
      this.geographicVectors.setSelected(null);
      this.spatialInteraction.onSelect(measurement);
      this.lastSpatialPickMs = performance.now();
      return true;
    }
    const hit = this.pickScene(screenX, screenY, 'select', { markerRadiusPx });
    if (hit?.kind === 'geographic-feature') {
      const { layerId, featureId, bodyName } = hit;
      const feature = { layerId, featureId, bodyName };
      this.geographicVectors.setSelected(feature);
      this.events.emit('geographic:click', feature);
      return true;
    }
    this.geographicVectors.setSelected(null);
    if (hit?.kind === 'event') {
      this.events.emit('event:click', { id: hit.eventId, queryId: hit.queryId, et: hit.et });
      return false;
    }
    if (!hit) this.events.emit('scene:click', {});
    if (hit?.kind !== 'entity') return false;

    const et = this.universe.time;
    this.events.emit('body:click', { bodyName: hit.bodyName, et, screenX, screenY, ...(hit.observation ? { observation: hit.observation } : {}) });
    return false;
  }

  private pickSceneEvent(screenX: number, screenY: number, radiusPx = 11): ReturnType<typeof pickEventMarkerGroups> {
    const width = this.renderer.domElement.clientWidth;
    const height = this.renderer.domElement.clientHeight;
    const groups = Array.from(this.eventMarkerGroups.values(), ({ markers }) => markers);
    const candidates = groups.filter((group) => group.visible)
      .map((group) => group.pick(this.camera, screenX, screenY, width, height, radiusPx,
        (point) => this.eventAnchorOpacity(point) > 0.15))
      .filter((hit) => hit != null);
    // Any glyph under the pointer beats a span, across trajectories too.
    candidates.sort((a, b) => Number(!!a!.span) - Number(!!b!.span) ||
      a!.distanceSq - b!.distanceSq || b!.renderOrder - a!.renderOrder);
    return candidates[0] ?? null;
  }

  /**
   * Touch tap detection. A second contact cancels the candidate, so a two-finger
   * pinch or pan never ends in a selection.
   */
  private _onTouchPointerDown = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return;
    this._doubleClickValid = false;
    // Capture already registered this pointer and invalidated the candidate
    // if another contact is down. Only a new, single-contact press can arm it.
    if (this._activePickPointers.size !== 1) return;
    this._tapCandidate = { id: event.pointerId, x: event.clientX, y: event.clientY, t: performance.now() };
  };

  /**
   * Cancel the candidate the moment the contact leaves the slop radius, rather
   * than judging it on where the finger finally lands: a drag that wanders off
   * and comes back would otherwise read as a tap and select a body the user was
   * only navigating past.
   */
  private _trackTapCandidate(event: PointerEvent): void {
    const candidate = this._tapCandidate;
    if (!candidate || candidate.id !== event.pointerId) return;
    const dx = event.clientX - candidate.x;
    const dy = event.clientY - candidate.y;
    const slop = UniverseRenderer._tapSlopPx;
    if (dx * dx + dy * dy > slop * slop) this._tapCandidate = null;
  }

  private _onTouchPointerUp = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return;
    this._lastTapMs = performance.now();
    this._trackTapCandidate(event);
    const candidate = this._tapCandidate;
    if (!candidate || candidate.id !== event.pointerId) return;
    this._tapCandidate = null;

    if (performance.now() - candidate.t > UniverseRenderer._tapMaxMs) return; // a press, not a tap

    const rect = this.renderer.domElement.getBoundingClientRect();
    this._doubleClickValid = true;
    this.lastTapConsumed = this._selectAt(event.clientX - rect.left, event.clientY - rect.top, 14);
    this._lastTapMs = performance.now();
  };

  private _onTouchPointerCancel = (event: PointerEvent): void => {
    if (this._pickPress?.id === event.pointerId) this._pickPress.dragged = true;
    if (event.pointerType !== 'touch') return;
    this._tapCandidate = null;
    this._lastTapMs = performance.now();
  };

  /**
   * Double-click uses scene selection precedence before the body fallback.
   * The consumer (viewer app) decides what to do — flyTo, show info, etc.
   */
  private _onDblClick(event: MouseEvent): void {
    if (this._doubleClickValid === false || this.pointerTool || this.spatialInteraction?.picking() || performance.now() - this.lastSpatialPickMs < 800) {
      event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    // Probing nearby points in quick succession is not a request to fly away.
    if (this._probeActive) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const screenX = event.clientX - rect.left;
    const screenY = event.clientY - rect.top;

    if (this.spatialRelationships.pick(screenX, screenY, 11)) return;
    const hit = this.pickScene(screenX, screenY, 'select');
    if (hit?.kind === 'geographic-feature') {
      const { layerId, featureId, bodyName } = hit;
      this.events.emit('geographic:dblclick', { layerId, featureId, bodyName });
      return;
    }
    if (hit?.kind !== 'entity') return;
    const bodyName = hit.bodyName;

    const bm = this.bodyMeshes.get(bodyName);
    if (!bm) return;

    const et = this.universe.time;
    this.universe.state.set('selectedBody', bodyName);

    // Emit the new event — consumer handles flyTo, info panels, etc.
    this.events.emit('body:dblclick', { bodyName, et, screenX, screenY, ...(hit.observation ? { observation: hit.observation } : {}) });

    // Backward compat: still emit body:picked and call plugin onPick hooks
    this.events.emit('body:picked', { bodyName, et });
    for (const plugin of this.plugins) {
      plugin.onPick?.(bm.body, et, this._ctx);
    }
  };

  /**
   * Pointer-move handler for hover highlight. Coalesces high-rate pointer events
   * to one pick per animation frame, then debounces on the picked body's
   * identity so the highlight only changes when the hovered body actually
   * changes.
   */
  private _onPointerMove = (event: PointerEvent): void => {
    const press = this._pickPress;
    if (press?.id === event.pointerId && (event.clientX - press.x) ** 2 + (event.clientY - press.y) ** 2 > 25) press.dragged = true;
    if (event.pointerType === 'touch') this._trackTapCandidate(event);
    if (event.buttons || this._activePickPointers.size) {
      if (!this.canHoldBodyHover(event)) this.clearPointerHover();
      return;
    }
    this._pointerInside = true;
    // A touch has no hover to keep up; only a resting mouse or pen does.
    this._hoverPointerInside = event.pointerType !== 'touch';
    const rect = this.renderer.domElement.getBoundingClientRect();
    this._lastPointer.x = event.clientX - rect.left;
    this._lastPointer.y = event.clientY - rect.top;
    // Both surface-picking tools run in the next rendered frame, with the
    // same adaptive cost budget. Object/label hover keeps its cheap timer.
    if (this._surfaceCursorOwnsPointer()) {
      this._probeHoverDirty = true;
      return;
    }
    if (this._hoverPickTimer) return; // a pick is already scheduled
    const wait = Math.max(
      0,
      (this.spatialInteraction?.picking() ? this.spatialInteraction.previewIntervalMs?.() ?? 75 : Math.max(UniverseRenderer._hoverPickIntervalMs, 10 * this._observationHoverCost)) - (performance.now() - this._lastHoverPickMs),
    );
    this._hoverPickTimer = window.setTimeout(() => {
      this._hoverPickTimer = 0;
      this._lastHoverPickMs = performance.now();
      this.updateObjectHover();
    }, wait);
  };

  /** Hover uses discrete labels and annotations, never globe meshes. */
  private updateObjectHover(): void {
    // Probe mode may have started while this pick was queued.
    if (this._activePickPointers?.size || performance.now() < this._hoverBlockedUntil || this._surfaceCursorOwnsPointer() || this.instrumentView?.fullScreen) {
      this.setObservationHover(null);
      return;
    }
    if (this.spatialInteraction?.picking()) {
      this.setObservationHover(null);
      this.spatialInteraction.preview?.(this._lastPointer.x, this._lastPointer.y);
      this.renderer.domElement.style.cursor = 'crosshair';
      return;
    }
    const started = performance.now();
    const measurement = this.spatialInteraction?.picking() ? null : this.spatialRelationships.pick(this._lastPointer.x, this._lastPointer.y, 7);
    this.spatialInteraction?.onHover(measurement);
    const eventHit = measurement || this.spatialInteraction?.picking() ? null : this.pickSceneEvent(this._lastPointer.x, this._lastPointer.y, 11);
    this.recordSceneEventHit(eventHit);
    const eventKey = eventHit ? `${eventHit.marker.queryId}:${eventHit.marker.id}:${eventHit.boundary ?? ''}` : null;
    if (eventKey !== this._hoveredSceneEvent) {
      this._hoveredSceneEvent = eventKey;
      this.events.emit('event:hover', eventHit ? {
        id: eventHit.marker.id, queryId: eventHit.marker.queryId,
        boundary: eventHit.boundary, et: eventHit.span ? eventHit.et : undefined,
      } : null);
    }
    const sceneHit = eventHit || measurement ? null : this.pickScene(this._lastPointer.x, this._lastPointer.y, 'select', { labelSlopPx: 3 });
    const geographic = sceneHit?.kind === 'geographic-feature' ? { layerId: sceneHit.layerId, featureId: sceneHit.featureId, bodyName: sceneHit.bodyName } : null;
    this.setGeographicHover(geographic);
    const observation = sceneHit?.kind === 'entity' ? sceneHit.observation ?? null : null;
    this.setObservationHover(observation);
    this._observationHoverCost = performance.now() - started;
    const next = sceneHit?.kind === 'entity' && (sceneHit.via === 'label' || observation || this._customVisuals?.has(sceneHit.bodyName))
      ? observation?.target ?? sceneHit.bodyName : null;
    if (next !== this._hoveredBody) this._applyHover(next);
    this.renderer.domElement.style.cursor =
      this.spatialInteraction?.picking() ? 'crosshair' : measurement || eventHit || geographic || next ? 'pointer' : '';
  }

  private setObservationHover(observation: ObservationSelection | null): void {
    if (!observation && !this._hoveredObservation) return;
    this._hoveredObservation = observation;
    this.previewObservation(observation);
    const { x, y } = this._lastPointer;
    this.events.emit('observation:hover', observation ? { observation, x, y } : null);
  }

  private revalidateObservationHover(): void {
    if (!this._hoveredObservation || !this._hoverPointerInside || this._hoverPickTimer) return;
    if (performance.now() - this._lastHoverPickMs < Math.max(UniverseRenderer._hoverPickIntervalMs, 10 * this._observationHoverCost)) return;
    const object = this._customVisuals.get(this._hoveredObservation.name) ?? this._standaloneObservations.get(this._hoveredObservation.name);
    if (!object?.visible || this._surfaceCursorOwnsPointer() || this.instrumentView?.fullScreen) {
      this.setObservationHover(null);
      return;
    }
    const view = [...this.camera.matrixWorld.elements, ...this.camera.projectionMatrix.elements, this.timeController.et].join(',');
    if (view === this._observationHoverView) return;
    this._observationHoverView = view;
    this._lastHoverPickMs = performance.now();
    this.updateObjectHover();
  }

  /**
   * A scene hover stays valid only while the event is still under the
   * pointer. Camera motion or playback can carry the marker away from a
   * resting pointer, which never fires pointermove; re-pick at the hover rate.
   */
  private revalidateMeasurementPreview(): void {
    if (!this._pointerInside || !this.spatialInteraction?.picking() || this.spatialInteraction.surfacePicking?.()) { this._pickViewKey = ''; return; }
    const view = [...this.camera.matrixWorld.elements, ...this.camera.projectionMatrix.elements, this.timeController.et].join(',');
    if (view === this._pickViewKey || this._hoverPickTimer) return;
    if (performance.now() - this._lastHoverPickMs < (this.spatialInteraction.previewIntervalMs?.() ?? 75)) return;
    this._pickViewKey = view; this._lastHoverPickMs = performance.now();
    this.spatialInteraction.preview?.(this._lastPointer.x, this._lastPointer.y);
  }

  private revalidateSceneEventHover(): void {
    if (!this._hoveredSceneEvent || this._hoverPickTimer) return;
    if (performance.now() - this._lastHoverPickMs < UniverseRenderer._hoverPickIntervalMs * 4) return;
    this._lastHoverPickMs = performance.now();
    const hit = this.pickSceneEvent(this._lastPointer.x, this._lastPointer.y, 11);
    this.recordSceneEventHit(hit);
    const key = hit ? `${hit.marker.queryId}:${hit.marker.id}:${hit.boundary ?? ''}` : null;
    if (key === this._hoveredSceneEvent) return;
    this._hoveredSceneEvent = key;
    this.events.emit('event:hover', hit ? {
      id: hit.marker.id, queryId: hit.marker.queryId, boundary: hit.boundary,
      et: hit.span ? hit.et : undefined,
    } : null);
    if (!hit) this.renderer.domElement.style.cursor = '';
  }

  /**
   * Remember where on a span the pointer is (an epoch, not a scene point, so
   * the anchor stays on the span as the origin shifts or time plays).
   */
  private recordSceneEventHit(hit: ReturnType<typeof pickEventMarkerGroups>): void {
    this._sceneEventHit = hit?.span ? { id: hit.marker.id, queryId: hit.marker.queryId, et: hit.et } : null;
  }

  private _onPointerLeave = (event?: PointerEvent): void => {
    if (event && this._pickPress) this._pickPress.dragged = true;
    if (event) this._tapCandidate = null;
    this.clearPointerHover();
  };

  private clearBodyHover(): void {
    if (this._hoveredBody) this._applyHover(null);
  }

  private clearPointerHover(keepBodyHover = false): void {
    this.setObservationHover(null);
    this.setGeographicHover(null);
    this._pointerInside = false; this._pickViewKey = '';
    this._hoverPointerInside = false;
    this.spatialInteraction?.onHover(null);
    this.spatialInteraction?.clearPreview?.();
    this._sceneEventHit = null;
    if (this._hoverPickTimer) {
      clearTimeout(this._hoverPickTimer);
      this._hoverPickTimer = 0;
    }
    this._setProbeHover(null);
    if (!keepBodyHover) this.clearBodyHover();
    if (this._hoveredSceneEvent) {
      this._hoveredSceneEvent = null;
      this.events.emit('event:hover', null);
    }
    this.renderer.domElement.style.cursor = keepBodyHover && this._hoveredBody ? 'pointer' : '';
  }

  private setGeographicHover(feature: GeographicFeatureRef | null): void {
    if (sameGeographicFeature(feature, this.hoveredGeographicFeature)) return;
    this.hoveredGeographicFeature = feature;
    this.geographicVectors.setHovered(feature);
    this.events.emit('geographic:hover', feature);
  }

  private revalidateGeographicHover(): void {
    if (!this._hoverPointerInside || this._surfaceCursorOwnsPointer() || this.spatialInteraction?.picking() || !this.geographicVectors.featureCount) {
      this.setGeographicHover(null); return;
    }
    const now = performance.now();
    if (now - this.lastGeographicHoverMs < 200 || this._hoverPickTimer) return;
    this.lastGeographicHoverMs = now;
    const measurement = this.spatialRelationships.pick(this._lastPointer.x, this._lastPointer.y, 7);
    const hit = measurement ? null : this.pickScene(this._lastPointer.x, this._lastPointer.y, 'select', { labelSlopPx: 3, bodyMeshes: false });
    this.setGeographicHover(hit?.kind === 'geographic-feature' ? { layerId: hit.layerId, featureId: hit.featureId, bodyName: hit.bodyName } : null);
  }

  private effectiveHoveredBody(): string | null {
    return this._programmaticHoveredBody ?? this._hoveredBody ?? null;
  }

  private emitHoverChange(previous: string | null): void {
    const bodyName = this.effectiveHoveredBody();
    if (bodyName !== previous) this.events.emit('body:hovered', { bodyName });
  }

  /** Apply pointer hover while preserving selection and programmatic emphasis. */
  private _applyHover(next: string | null): void {
    const previous = this.effectiveHoveredBody();
    this._hoveredBody = next;

    // A body's trajectory may be split into `${name}__arc{i}` lines, so match on
    // the line's own body name rather than the map key — this emphasizes every
    // arc of the hovered body.
    for (const tl of this.trajectoryLines.values()) {
      tl.setEmphasis((tl.body.name === next || tl.body.name === this._selectedBodyName || tl.body.name === this._programmaticHoveredBody || this._highlightedBodyNames?.has(tl.body.name)) ? 'highlight' : 'rest');
    }

    this.labelManager?.setLabelHighlighted(next);
    this.renderer.domElement.style.cursor = next ? 'pointer' : '';
    this.emitHoverChange(previous);
  }

  /** Persistent user selection, independent of host pins and pointer hover. */
  setSelectedBody(name: string | null): void {
    this._selectedBodyName = name;
    this.refreshBodyEmphasis();
  }

  private refreshBodyEmphasis(): void {
    const names = new Set(this._highlightedBodyNames);
    if (this._selectedBodyName) names.add(this._selectedBodyName);
    if (this._programmaticHoveredBody) names.add(this._programmaticHoveredBody);
    this.labelManager?.setPersistentHighlights(names);
    for (const tl of this.trajectoryLines.values()) tl.setEmphasis(
      names.has(tl.body.name) || tl.body.name === this._hoveredBody ? 'highlight' : 'rest');
  }

  /**
   * Programmatic hover takes precedence in glyph readouts and body:hovered.
   * It survives pointer hover cleanup. Pass null to hand hover back to the pointer.
   */
  setHoveredBody(name: string | null): void {
    const previous = this.effectiveHoveredBody();
    this._programmaticHoveredBody = name;
    this.refreshBodyEmphasis();
    this.emitHoverChange(previous);
  }

  private renderLoop = (): void => {
    this.animFrameId = requestAnimationFrame(this.renderLoop);
    this.renderFrame();
  };
}

/** A catalog trail colour ("#rrggbb", "rrggbb", or [r, g, b] in 0–1) as a hex number. */
function plotColor(c: string | number[] | undefined): number | undefined {
  if (typeof c === 'string') {
    const n = parseInt(c.startsWith('#') ? c.slice(1) : c, 16);
    return Number.isNaN(n) ? undefined : n;
  }
  if (Array.isArray(c) && c.length >= 3) {
    const ch = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
    return (ch(c[0]!) << 16) | (ch(c[1]!) << 8) | ch(c[2]!);
  }
  return undefined;
}

/** Drawable geometry on the holdout layer; lights and groups enable every layer. */
function isHoldoutGeometry(object: THREE.Object3D, layer = SURFACE_TILE_HOLDOUT_LAYER): boolean {
  if (!object.layers.isEnabled(layer)) return false;
  const o = object as Partial<THREE.Mesh & THREE.Line & THREE.Points & THREE.Sprite>;
  return o.isMesh === true || o.isLine === true || o.isPoints === true || o.isSprite === true;
}

/** Whether a trajectory (or any arc of a composite one) is sampled from SPICE. */
function readsSpice(trajectory: unknown): boolean {
  if (trajectory instanceof SpiceTrajectory) return true;
  const arcs = (trajectory as { arcs?: readonly { trajectory: unknown }[] } | null)?.arcs;
  return Array.isArray(arcs) && arcs.some((a) => readsSpice(a.trajectory));
}
