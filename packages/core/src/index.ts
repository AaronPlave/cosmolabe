export { Body, catalogObjectRole } from './Body.js';
export type { CatalogObjectRole, BodyProperties, TrajectoryPlotConfig, TrajectoryOverviewConfig, BodyChangeField, BodyChangeCallback, LegacyTrajectoryFrame } from './Body.js';
export { Universe } from './Universe.js';
export type { TimelineExtent } from './timeline-extent.js';
export { StateUnavailableError, intersectCoverage, coverageAround, kernelsAround, unionCoverage, shrinkCoverage } from './availability.js';
export type { StateAvailability, UnavailableReason, CoverageInterval, KernelCoverage, KernelCandidate, StateDependency } from './availability.js';
export { kernelSourcesOf, spkSourcesOf, setKernelArchive, kernelArchiveOf } from './kernel-sources.js';
export type { KernelSourceProvider, KernelArchiveProvider, ArchiveIndex, ArchiveReadiness, KernelResidencyState } from './kernel-sources.js';
export { frameMetadataOf, resolveCkStructure } from './frame-metadata.js';
export type { FrameInfo, FrameMetadataProvider, CkResolution } from './frame-metadata.js';
export { MissionStateManager, MissionStateTrajectory, MissionStateRotation } from './mission-state.js';
export type {
  MissionStateSource, MissionStateSink, MissionStateChannel, MissionStateChange, PositionConvention, AttitudeConvention,
  PositionSample, AttitudeSample, StateBatch, PositionBatch, AttitudeBatch, SuppliedBatch, SampleTime, SourceStatus, ChannelCoverage,
} from './mission-state.js';
export type { UniverseOptions } from './Universe.js';
export { CatalogLoader, collectKernelRefs } from './catalog/CatalogLoader.js';
export type { CatalogJson, CatalogItem, TrajectorySpec, RotationModelSpec, GeometrySpec, LoadedCatalog, CatalogLoaderOptions, TrajectoryFactory, RotationFactory, TrajectoryFactoryContext, RotationFactoryContext, KernelRef, SpkImportSpec } from './catalog/CatalogLoader.js';
// Viewpoints — the catalog `Viewpoint` item, its semantic camera relationships
// (look-at, placement and up directions, frames, epoch), resolution at an
// epoch, and the portable JSON form a shareable view state composes.
export {
  resolveViewpoint,
  parseViewpoint,
  validateViewpoint,
  viewpointToJson,
  viewpointBodies,
  presetViewpoint,
  ViewpointError,
} from './viewpoint.js';
export type {
  ViewpointDefinition,
  ViewDirection,
  ViewAxis,
  ViewPreset,
  ResolvedViewpoint,
  ViewpointScene,
} from './viewpoint.js';
export { loadCatalogFromUrl } from './catalog/CatalogResolver.js';
export { validateCatalog } from './catalog/CatalogSchema.js';
export type { CatalogDiagnostic, CatalogValidationOptions } from './catalog/CatalogSchema.js';
export type { ResolvedCatalog, ResolvedCatalogGraph, ResolvedKernel, CatalogFetcher } from './catalog/CatalogResolver.js';

// Built-in catalogs (Sun, Earth system, planets, asteroids, …) for programmatic
// catalog composition.
export { builtinCatalogs } from './builtin-catalogs/index.js';
export type { BuiltinCatalogName } from './builtin-catalogs/index.js';

// Trajectories
export {
  OBLIQUITY_J2000_ARCSEC,
  OBLIQUITY_J2000_DEG,
  OBLIQUITY_J2000_RAD,
} from './constants.js';
export type { CartesianState, Trajectory } from './trajectories/Trajectory.js';
export { FixedPointTrajectory } from './trajectories/FixedPoint.js';
export { KeplerianTrajectory } from './trajectories/Keplerian.js';
export type { KeplerianElements } from './trajectories/Keplerian.js';
export { SpiceTrajectory } from './trajectories/SpiceTrajectory.js';
export { InterpolatedStatesTrajectory } from './trajectories/InterpolatedStates.js';
export type { StateRecord } from './trajectories/InterpolatedStates.js';
export {
  oemToStateRecords,
  oemEpochToEt,
  oemRefFrameToInertial,
  oemFrameName,
  refineOemFrame,
  checkOemFrame,
  type OemFrameCheck,
} from './trajectories/OemAdapter.js';
export { CompositeTrajectory } from './trajectories/CompositeTrajectory.js';
export type { TrajectoryArc } from './trajectories/CompositeTrajectory.js';
export { TLETrajectory } from './trajectories/TLETrajectory.js';
export { tlePredictionSource, type TlePredictionOptions, type TlePredictionSource } from './tle-prediction-source.js';
export type { TLEData, TLETrajectoryOptions } from './trajectories/TLETrajectory.js';
export { WaypointTrajectory } from './trajectories/WaypointTrajectory.js';
export type { Waypoint } from './trajectories/WaypointTrajectory.js';
export { createBuiltinTrajectory } from './trajectories/BuiltinTrajectory.js';
export { parseXyzv } from './trajectories/XyzvParser.js';

// Rotations
export type { Quaternion, RotationModel, InertialFrameName } from './rotations/RotationModel.js';
export { DEFAULT_INERTIAL_FRAME } from './rotations/RotationModel.js';
export { UniformRotation } from './rotations/UniformRotation.js';
export { IauMoonRotation } from './rotations/IauMoonRotation.js';
export { EarthOrientationRotation } from './rotations/EarthOrientationRotation.js';
export { SpiceRotation } from './rotations/SpiceRotation.js';
export { TrajectoryNadirRotation } from './rotations/TrajectoryNadirRotation.js';
export { NadirRotation } from './rotations/NadirRotation.js';
export { SurfaceUpRotation } from './rotations/SurfaceUpRotation.js';
export { FixedRotation } from './rotations/FixedRotation.js';
export { FixedEulerRotation } from './rotations/FixedEulerRotation.js';
export { InterpolatedRotation, parseQFile } from './rotations/InterpolatedRotation.js';
export { CompositeRotation } from './rotations/CompositeRotation.js';
export type { RotationArc } from './rotations/CompositeRotation.js';
export type { OrientationRecord } from './rotations/InterpolatedRotation.js';

// Kinematics — frame-aware sub-point and body-fixed velocity geometry, plus
// the inter-inertial-frame composition utility (`alignPositionToFrame`) that
// underlies BodyMesh.updatePosition and subPointOf. Apps that build their own
// body-fixed math (sub-points for 2D ground tracks, surface velocities for
// custom HUDs) should reach for these rather than reinvent the obliquity
// rotation and quaternion-rotate-vec primitives.
//
// `subPointOf` and `bodyFixedVelocityMagnitudeOf` take a `BodyLookup` —
// `(name) => universe.getBody(name)` — rather than living on `Universe`,
// which held them only for that lookup. New geometry belongs here or in
// `geometry/`, not as another method on the model.
export {
  alignPositionToFrame,
  bodyTrajectoryFrameName,
  bodyPositionFrame,
  rotateVecByQuat,
  multiplyQuat,
  frameAlignmentQuat,
  composeBodyToWorldQuat,
  bodyFixedOffsetToWorld,
  subPointOf,
  bodyFixedVelocityMagnitudeOf,
  subPointAt,
  bodyFixedSpeedAt,
} from './kinematics.js';
export type { BodyLookup, SubPointGeometry, GeometryResult } from './kinematics.js';

// The SPICE surface core still calls — transitional, and deliberately narrow:
// only what core's own call sites use, not the heritage adapter's full surface.
// core takes an engine by injection. @cosmolabe/frames' createHeritageSpice
// satisfies this structurally, pinned by spice-injection-conformance.test.ts.
// It shrinks as call sites migrate to the M-0002 contracts.
// See src/spice-injection.ts.
export type {
  AberrationCorrection,
  IlluminationAngles,
  KernelSource,
  OrbitalElements,
  RotationMatrix,
  SpiceInstance,
  StateVector,
  SubPoint,
  TimeWindow,
  Vec3,
} from './spice-injection.js';

// Frames — the named-frame registry (#101). `Universe.frames` is the instance
// wired to a universe's SPICE and bodies; `DEFAULT_FRAMES` holds the built-in
// frames only.
export {
  FrameRegistry,
  DEFAULT_FRAMES,
  BUILTIN_FRAMES,
  BODY_FIXED,
  WORLD_FRAME,
  bodyFixedFrameName,
  normalizeFrameKey,
  isStateDependentFrameName,
  type FrameDefinition,
  type FrameKind,
  type FixedFrameSpec,
  type FrameRegistryOptions,
} from './frames/FrameRegistry.js';
export {
  precessionMatrix,
  nutationMatrix,
  nutationAngles,
  meanObliquity,
  equationOfEquinoxes,
  gmst,
  j2000ToMod,
  j2000ToTod,
  j2000ToTeme,
  j2000ToEarthFixed,
} from './frames/earthOrientation.js';
export { mat3Mul, mat3Transpose, mat3Vec, mat3ToQuat, quatToMat3 } from './frames/mat3.js';
export type { Frame } from './frames/Frame.js';
export { transformVector } from './frames/Frame.js';
export { InertialFrame, EclipticJ2000, ICRF, EquatorJ2000 } from './frames/InertialFrame.js';
export { BodyFixedFrame } from './frames/BodyFixedFrame.js';
export { TwoVectorFrame } from './frames/TwoVectorFrame.js';

// Geometry
export { GeometryCalculator } from './geometry/GeometryCalculator.js';
export type { BodyGeometry, GeometryConfig } from './geometry/GeometryCalculator.js';
export { EventFinder } from './geometry/EventFinder.js';
export type { EventType, EventFinderConfig } from './geometry/EventFinder.js';
export type {
  AnalysisContext,
  AnalysisQuantity,
  AnalysisReferenceContext,
  ConfiguredAnalysisItem,
  ConfiguredContinuousProfile,
  ConfiguredEventQuery,
  ContinuousProfileConfiguration,
  EventQueryConfiguration,
  ResolvedContinuousProfile,
} from './geometry/analysis.js';
export { resolveContinuousProfile, resolveEventQuery } from './geometry/analysis.js';
export {
  endpointLabel,
  resolveSpatialEndpoint,
  resolveSpatialRelationship,
  resolveReferenceVector,
  resolveFrameAxes,
  frameAvailability,
  resolveVelocity,
  defaultVelocityCenter,
  relationshipVectors,
  referenceVectorLabel,
  referenceRelationship,
  formatSpatialDistance,
  formatSpatialSpeed,
} from './geometry/spatial-relationships.js';
export type {
  SpatialEndpoint, SpatialRelationship, ResolvedSpatialRelationship,
  ReferenceVector, ResolvedReferenceVector, ReferenceRequest, FrameAxis, SpatialResolutionCache,
} from './geometry/spatial-relationships.js';

// Geometry/event finder — the shared query + result model every geometry
// search is expressed in, the SPICE GF boundary it runs against, and the
// timeline/3D integration selecting an event drives. See docs/event-model.md.
export * from './geometry/events/index.js';
export { relativeMotion, differentiate, continuousState, frameContinuous, type RelativeMotion, type VelocitySource } from './geometry/relative-motion.js';

// Observations (#28, Phase 2) — one model for Cosmographia observations,
// sensor `active` windows and planetary-archive products, plus the sensor
// footprint computation (a narrow FootprintGeometryProvider, not SpiceInstance).
export * from './observations/index.js';

// Plugins
export type { CosmolabePlugin } from './plugins/Plugin.js';
export type { ResourceLayer } from './plugins/ResourceLayer.js';

// Events
export { EventBus } from './events/EventBus.js';
export type { EventHandler } from './events/EventBus.js';
export type { UniverseEventMap } from './events/EventTypes.js';

// State
export { StateStore } from './state/StateStore.js';
export type { StateListener } from './state/StateStore.js';
export type { UniverseState } from './state/StateTypes.js';
export { DEFAULT_UNIVERSE_STATE } from './state/StateTypes.js';

// Time
export {
  utcMsFromCalendarString,
  etFromCalendarString,
  deltaAtSeconds,
  J2000_UNIX_MS,
  etToDate,
  etFromDate,
} from './time.js';

export * from './surface-coordinates.js';
export * from './plugins/PluginData.js';
export { hasLineOfSight } from './plugins/contact-geometry.js';

// Planetary geographic vector data and shared physical coordinate primitives.
export * from './geographic/index.js';
export * from './surface-plan/index.js';

export * from './geometry/surface-point.js';
export * from './geometry/surface-target.js';
export * from './geometry/sampled-site-analysis.js';
export * from './geometry/scalar-search.js';
export * from './geometry/site-geometry.js';

export * from './MissionActivity.js';
export { surfaceTrajectoryAvailability } from './geometry/surface-trajectory.js';
export type { SurfaceTrajectoryProvenance, SurfaceTrajectoryAvailability, SurfaceTrajectoryDiagnostic } from './geometry/surface-trajectory.js';
export { LUNAR_SURFACE_FRAME, lunarProductFrame } from './geographic/lunar-frame.js';
export { assessTrajectoryCoverage, findTrajectoryExtrema, validateTrajectoryExtremaQuery, universeTrajectoryAnalysisProvider, trajectoryExtremumEvent } from './geometry/trajectory-extrema.js';
export type { TrajectoryAnalysisProvider, TrajectoryHeightMetric, TrajectoryExtremaQuery, TrajectoryExtremum, TrajectoryExtremaResponse, TrajectoryAnalysisOptions, TrajectoryAnalysisProgress } from './geometry/trajectory-extrema.js';

export type { MeasurementDefinition } from './geometry/measurement-definition.js';

export type { SurfaceRasterDefinition } from './catalog/SurfaceRaster.js';
