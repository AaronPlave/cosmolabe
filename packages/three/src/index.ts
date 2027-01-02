export { ReadoutTerrain } from './ReadoutTerrain.js';
export type { SolarExposurePolicy, SolarExposureMetadata } from './SolarRadiometry.js';
export { displayResponse, DISPLAY_RESPONSE_NAME, showAsIs } from './DisplayResponse.js';
export { setRenderPass, type RenderPass } from './RenderPass.js';
export type { SceneBufferInfo, SceneBufferLimit } from './SceneBuffer.js';

/** @internal Shared by the viewer's streamed kernel loader. */
export { fetchWithRetry } from './fetchWithRetry.js';

// Main renderer
export { UniverseRenderer } from './UniverseRenderer.js';
export type { OpticalEffectState, UniverseRendererOptions, SurfacePickResult, PhysicalPickSummary, TrajectoryCacheBuilder } from './UniverseRenderer.js';
export {
  PICK_PRECEDENCE, resolveSceneHit, resolveSurfaceAltitude, coordinateDecimals, pointerResolution, formatLatitude, formatLongitude, formatHeight,
  describeDatum, describeSource, surfacePointToText,
} from './SceneHit.js';
export type {
  SceneHit, SurfacePoint, SurfaceDatum, PointerResolution, SurfaceHitSource, PickIntent, HitLayer,
} from './SceneHit.js';

// Scene components
export { BodyMesh, GlobeTextureLoadError } from './BodyMesh.js';
export type { ModelResolver, SurfaceBasemapOptions, SurfaceBasemapSelection, GlobeMapSource, GlobeTextureLoadOptions, GlobeTierLoader } from './BodyMesh.js';
export { TrajectoryLine } from './TrajectoryLine.js';
export type { TrajectoryLineOptions, PositionResolver, ColorSegment, DrawnTrail } from './TrajectoryLine.js';
export { TrajectoryLead, resolveLeadWindows, leadFade } from './TrajectoryLead.js';
export type { LeadRequest, LeadPolicy, LeadSpan, LeadWindow, LeadWindowKind, DrawnLead } from './TrajectoryLead.js';
export { TrajectoryCache } from './TrajectoryCache.js';
export type { TrajectoryCacheConfig } from './TrajectoryCache.js';
export {
  SpiceCacheWorker,
  GeometrySearchCancelled,
} from './SpiceCacheWorker.js';
export {
  TrajectoryCacheWorker,
  type TrajectoryCacheWorkerOptions,
  type TrajectoryWorkerActivity,
} from './TrajectoryCacheWorker.js';
export {
  CONSTRAINED_DEVICE_BUDGET,
  STANDARD_DEVICE_BUDGET,
  applySurfaceBudget,
  dskTileResources,
  budgetedBytes,
  budgetedPixelRatio,
  browserDeviceSignals,
  detectDeviceTier,
  resolveDeviceBudget,
  type DeviceBudget,
  type DeviceBudgetOption,
  type DeviceSignals,
  type DeviceTier,
  type DskTileResources,
} from './DeviceBudget.js';
export {
  GLOBE_MAP_ROLES,
  GlobeMapTooLarge,
  chooseGlobeMapSource,
  declaredVariants,
  parseImageSize,
  probeImageSize,
  ddsPixelFormat,
  stitchedTileSize,
  GlobeMapRefused,
  GlobeMapTilesMismatched,
  type GlobeMapChoice,
  type GlobeMapRole,
  type GlobeMapVariant,
  type ImageSize,
} from './GlobeTextureSources.js';
export {
  GlobeTextureResidency,
  LoadLimiter,
  type GlobeTextureActions,
  type GlobeTextureResidencyOptions,
  type GlobeTextureTier,
} from './GlobeTextureResidency.js';
export {
  GeometrySearchWorker,
  type GeometrySearch,
  type GeometrySearchScope,
  type GeometrySearchWorkerOptions,
} from './GeometrySearchWorker.js';
export { spiceAltitude, type SpiceAltitudeSource } from './spice-altitude.js';
export { spiceAngle, type SpiceAngleSource } from './spice-angle.js';
export { spiceCoverageSource } from './spice-coverage-source.js';
export type {
  CacheBuildRequest,
  GeometrySearchOptions,
  GeometrySearchProgress,
  KernelSource,
  WorkerGeometrySearch,
} from './SpiceCacheWorker.js';
export { SensorFrustum } from './SensorFrustum.js';
export { sensorCameraPose } from './SensorCameraPose.js';
export type { SensorFrustumOptions, SensorFovClipper, SensorClipSummary } from './SensorFrustum.js';
export { InstrumentView } from './InstrumentView.js';
export { fitImageRect } from './InstrumentView.js';
export type { InstrumentViewOptions, FovBoundary, FovOutline, Rect as InstrumentImageRect } from './InstrumentView.js';
export { instrumentFovProviderOf } from './InstrumentFovProvider.js';
export type { InstrumentFov, InstrumentFovProvider } from './InstrumentFovProvider.js';
export { dskShapeProviderOf, dskToBufferGeometry } from './DskShapeProvider.js';
export type { DskShape, DskShapeProvider } from './DskShapeProvider.js';
export { RingMesh } from './RingMesh.js';
export { AssetLoadTracker, DEFAULT_INITIAL_ASSET_TIMEOUT_MS } from './AssetLoadTracker.js';
export type {
  AssetKind,
  AssetRequest,
  AssetFailure,
  AssetProgress,
  InitialAssetsSummary,
} from './AssetLoadTracker.js';
export { AtmosphereMesh, resolveAtmosphereParams, getAtmospherePreset } from './AtmosphereMesh.js';
export type { AtmosphereParams } from './AtmosphereMesh.js';
export { BloomEffect, BLOOM_LAYER } from './BloomEffect.js';
export type { BloomConfig } from './BloomEffect.js';
export { StarField } from './StarField.js';
export type { StarFieldOptions, StarCatalogStatus } from './StarField.js';
export { LabelManager } from './LabelManager.js';
export type { LabelManagerOptions } from './LabelManager.js';
export { glyphWeight, GLYPH_FULL_PX, GLYPH_GONE_PX } from './PositionGlyphs.js';
export type { PositionGlyphReadout, GlyphRing } from './PositionGlyphs.js';
export { EventMarkers } from './EventMarkers.js';
export type { EventMarker, EventMarkerType, EventMarkersOptions, EventLeadVisibility } from './EventMarkers.js';
export type { ScreenRect } from './EventCallout.js';
export { OccultationGeometry } from './OccultationGeometry.js';
export type { OccultationGeometryParticipants } from './OccultationGeometry.js';
export { GeometryReadout } from './GeometryReadout.js';
export type { GeometryReadoutOptions } from './GeometryReadout.js';
export { SpatialRelationshipLayer, type SpatialInteraction } from './SpatialRelationshipLayer.js';

// Controls
export { TimeController, rateLabel } from './controls/TimeController.js';
export type { TimeListener, TimeRequestListener, TimeRequestSource } from './controls/TimeController.js';
export { CameraController, SURFACE_PIVOT_CLEARANCE_KM, surfaceAttitude } from './controls/CameraController.js';
export type {
  CameraFlight, CameraFlightOutcome, CameraViewpoint, FlightPath, FlyToOptions, ViewpointPose,
  SurfacePose, SurfaceFlightPath, SurfaceFlightOptions, SurfaceFlightPlan,
} from './controls/CameraController.js';
export {
  bodyFixedToMeshLocal, meshLocalToBodyFixed, navigationShapeOf, terrainGroundRadius, dskRadialSurfaceKm,
  surfacePoseFromBodyFixed, zoomTowardSurfacePoint, frameSurfacePoint, surfacePointCoordinatePair, SurfaceTerrainAnchor, SurfaceShapeAnchor, SURFACE_ZOOM_FRACTION, SURFACE_ZOOM_MIN_RANGE_KM,
} from './SurfaceNavigation.js';
export type { AnchorTerrain } from './SurfaceNavigation.js';
export { applyNamedViewpoint } from './controls/applyNamedViewpoint.js';
export { cameraViewpointFromDefinition, resolveCameraViewpoint } from './controls/catalogViewpoint.js';
export type { ViewpointHost, ApplyViewpointOptions } from './controls/applyNamedViewpoint.js';
export { KeyboardControls, CAMERA_KEY_BINDINGS } from './controls/KeyboardControls.js';
export type { KeyboardControlsConfig } from './controls/KeyboardControls.js';
export { CameraModeName } from './controls/CameraModes.js';
export type { ICameraMode, CameraModeContext, CameraModeParams, CameraModeSpice } from './controls/CameraModes.js';
export { FrameLockedMode, FRAME_AXIS_BASIS } from './controls/modes/FrameLockedMode.js';
export type { FrameLockBehavior, FrameLockedModeOptions, AxisBasis } from './controls/modes/FrameLockedMode.js';
export { bodyRotationFrame, spiceFrame, lvlhFrame, frameToWorldQuat } from './controls/frameOrientation.js';
export type { FrameOrientationSource } from './controls/frameOrientation.js';

// Terrain
export { DEFAULT_SURFACE_APPEARANCE, normalizeSurfaceAppearance, ELEVATION_PALETTES } from './SurfaceAppearance.js';
export type { SurfaceAppearanceSettings, SurfaceBaseColor, ElevationPalette } from './SurfaceAppearance.js';
export { TerrainManager, TERRAIN_DEBUG_MODES } from './TerrainManager.js';
export type { TerrainConfig, TerrainImageryConfig, TerrainDebugMode, TerrainPerformanceMetrics, TerrainTiming, SurfaceAppearanceStatus } from './TerrainManager.js';
export { LIGHTING_MODES, DEFAULT_IMAGERY_ILLUMINATION, combineImageryIllumination, imageryAsIsWeight, isImageryIllumination, isPhysicallyRelit, sunDirectionAt, incidenceCosine, directTerm, solarGeometryAt } from './SurfaceIllumination.js';
// `ImageryIllumination` is already the time-indexed imagery label (ImageryTime.ts, #214); the relighting provenance is exported under its own name.
export { clipmapSourceFromSurface } from './SolarShadowSurfaceSource.js';
export type { ClipmapSource } from './SolarShadowClipmap.js';
export { horizonAlong, solarVisibility, sunFraction, occluderRangeKm } from './TerrainSunVisibility.js';
export type { HeightKm, HorizonResult, SolarVisibility } from './TerrainSunVisibility.js';
export type { SolarShadowConfig, SolarShadowQuality, SolarShadowStatus, SolarShadowLevelStatus, SolarShadowDebugMode, SolarShadowBuildReason, ClipmapLevelConfig } from './SolarShadowClipmap.js';
export type { ViewSolarShadowStatus } from './ViewSolarShadow.js';
export type { ImageryIllumination as ImageryRelightProvenance, SurfaceIlluminationSummary, LightingMode, ImageryLightingMode, LightingModeParams, SolarGeometry } from './SurfaceIllumination.js';
export { resolveGlobeSurfaceConfig, describeImageryLayers, nativeMetersPerPixel, overlapsBounds, classifyImageryCoverage } from './ImageryLayers.js';
export { resolveImageryTime, parseTimeExtent, ImageryTimeFollower, DEFAULT_IMAGERY_THROTTLE, dayNumber, utcDay } from './ImageryTime.js';
export type { ImageryLayerTime, ImageryTemporalConfig, ImageryTimePolicy, ImageryTimeState, ImageryTimeSemantics, ImageryCadence, ImageryIllumination, ImageryOutOfRange, ResolvedImageryTime, ImageryAvailability } from './ImageryTime.js';
export type { ImageryInterpolation, ImageryLayerInfo, ImageryLayerSource, ImageryLatitudeConvention, ImageryLayerRole, ImageryLayerStatus, ImageryLayerView } from './ImageryLayers.js';
export type { SurfaceTransitionState } from './BodyMesh.js';
export { TerrainSampler, geodeticToBodyFixed, bodyFixedToGeodetic, datumRadiusAtLat } from './TerrainSampler.js';
export {
  summarizeDifferences, fitPlane, tileKeyId, parseTileKey, geographicTileBounds, geographicTilesCovering,
  tileParent, tileChildren, tileNeighbor, singleTileLayer, samplerLayer, sharedEdgeReport, seamReport,
  parentChildReport, pyramidReport, registrationReport, boundaryContinuityReport, controlPointReport,
  samplingCostReport, QuantizedMeshTileset,
} from './TerrainValidation.js';
export type {
  DifferenceStats, PlanarFit, TileKey, GeoBounds, TerrainLayer, EdgeReport, KeyedTile, LevelStats, SeamReport,
  ParentChildReport, PyramidReport, RegistrationReport, BoundaryContinuityReport, ControlPoint,
  ControlPointLayerValue, ControlPointReport, SamplingCostRow, QuantizedMeshLayerJson, QuantizedMeshTilesetOptions,
} from './TerrainValidation.js';
export type { TerrainDatum, TerrainSourceMetadata, TerrainSample, TerrainHeightTile, TerrainMeshTile, TerrainTile, BodyFixedPosition, BodyFixedCartesian } from './TerrainSampler.js';
export { SurfaceTileOverlay, SURFACE_TILE_LAYER, SURFACE_TILE_HOLDOUT_LAYER } from './SurfaceTileOverlay.js';
export type { SurfaceTileConfig } from './SurfaceTileOverlay.js';
export type { SiteMeshConfig, SiteMeshRegistration } from './SiteMeshPlacement.js';

// Plugin interface
export type { RendererPlugin } from './plugins/RendererPlugin.js';
export { installMissionPlugins } from './plugins/MissionPlugin.js';
export type { MissionPluginRegistration } from './plugins/MissionPlugin.js';
export type { RendererContext } from './plugins/RendererContext.js';
export type { BodyVisualizer } from './plugins/BodyVisualizer.js';
export { ObservationsVisualizer } from './plugins/ObservationsVisualizer.js';
export type { AttachedVisual, AttachOptions } from './plugins/AttachedVisual.js';
export type { RendererEventMap, ResourceActivity } from './events/RendererEventMap.js';

// Plugin UI slots
export type {
  PluginUISlots,
  PluginOverlay,
  PluginInfoSection,
  InfoRow,
  InfoSectionResult,
  PluginTimelineTrack,
  TimeInterval,
  PluginCommand,
  PluginToolbarItem,
} from './plugins/PluginUI.js';

// Stock plugins
export { TrajectoryColorPlugin } from './plugins/stock/TrajectoryColorPlugin.js';
export type { TrajectoryColorSegment } from './plugins/stock/TrajectoryColorPlugin.js';
export { ManeuverVectorPlugin } from './plugins/stock/ManeuverVectorPlugin.js';
export type { ManeuverEvent } from './plugins/stock/ManeuverVectorPlugin.js';
export { CommLinkPlugin } from './plugins/stock/CommLinkPlugin.js';
export type { CommLink } from './plugins/stock/CommLinkPlugin.js';
export { ScreenshotPlugin } from './plugins/stock/ScreenshotPlugin.js';
export { VideoRecordPlugin } from './plugins/stock/VideoRecordPlugin.js';
export { OrbitalInfoPlugin } from './plugins/stock/OrbitalInfoPlugin.js';
export { AsteroidSwarmPlugin } from './plugins/AsteroidSwarmPlugin.js';
export type { AsteroidSwarmPluginOptions } from './plugins/AsteroidSwarmPlugin.js';

// Capture
export { captureFrameDataUrl, captureFilename, downloadDataUrl } from './scripting/captureFrame.js';
export type { CaptureHost } from './scripting/captureFrame.js';

// Opt-in CPU physical-surface proof (see docs/design/physical-surface-adr.md).
export { CpuMeshSurface } from './surface/CpuMeshSurface.js';
export type { CpuSurfaceMesh } from './surface/CpuMeshSurface.js';
export { GlobeTileSurface } from './surface/GlobeTileSurface.js';
export { requestSurfaceIntersection } from './surface/PhysicalSurface.js';
export type { IrregularQueryResult, IrregularQueryFailure } from './surface/IrregularSurfaceQuery.js';
export type {
  PhysicalSurface, PhysicalSurfaceMetadata, SurfaceRay, SurfaceVector, SurfaceQueryOptions,
  SurfaceAccuracy, SurfaceHit, SurfaceIntersection, SurfaceQueryLoader,
} from './surface/PhysicalSurface.js';
export { pickPhysicalSurface, cameraPositionFromSurfacePick, surfaceRayBetween } from './surface/SurfaceConsumers.js';
export { ReferenceEllipsoidSurface } from './surface/ReferenceEllipsoidSurface.js';
export { ResidentTerrainSurface } from './surface/ResidentTerrainSurface.js';
export {
  clipFovPerimeter, resolveFovRay, fovBoundaryDirection, fovBaseParams, rectangularFov, surfaceSource,
} from './surface/FovClipper.js';
export type {
  FovBoundaryShape, FovSurfaceCandidate, FovSurfaceSource, FovRayHit, FovPerimeterSample, FovClipOptions,
} from './surface/FovClipper.js';
export type { MapImageLayer, ObservationImageProjection, ObservationRayResolver } from './surface/SurfaceImagery.js';
export { CubeSphereSampler, cubeFaceBasis, cubeFaceToDirection, directionToCubeFace, cubeTileAt, cubeTileId } from './surface/CubeSphere.js';
export type { CubeFace, CubeFaceCoordinate, CubeTileAddress, CubeHeightTile } from './surface/CubeSphere.js';
export { CubeSphereGridSource, CubeGridSurface, cubeTileMesh } from './surface/CubeSphereGrids.js';
export type { CubeGridManifest, CubeCoverage, CubeCoverageState, CubeGridSourceOptions, CubeGridSourceStats } from './surface/CubeSphereGrids.js';
export {
  CubeImageryAvailability, directionToTexel, faceToTexel, imageryTextureTransform, imageryTileRect, parseImageryAddress,
  selectImageryBlocks, texelCenterDirection, texelCenterToFace, texelGroundSizeKm, tileProjectiveBasis, validateCubeImageryManifest,
} from './surface/CubeImagery.js';
export type { CubeImageryManifest, ImageryAddress, ImageryBlock } from './surface/CubeImagery.js';
export { CubeImageryLayer } from './CubeImageryLayer.js';
export type { CubeImageryConfig, CubeImageryStats, CubeImageryDebug } from './CubeImageryLayer.js';
export { imageryInView, type ImageryViewSnapshot } from './surface/ImageryView.js';
export { geographicPositionOnSurface } from './surface/GeographicSurface.js';
export { placeAnchor } from './geographic/PlaceSurface.js';
export { GeographicVectorLayer, sameGeographicFeature } from './geographic/GeographicVectorLayer.js';
export { geographicSurfaceNote } from './geographic/GeographicStatus.js';
export type { GeographicPlacement, GeographicVectorStatus } from './geographic/GeographicVectorLayer.js';
export type { GeographicFeatureRef, GeographicRenderDiagnostic } from './geographic/GeographicIndex.js';

export { PersistentLabels, AnnotationBudget, labelOverlaps } from './annotations/PersistentLabels.js';
export type { LabelCandidate, PersistentLabel } from './annotations/PersistentLabels.js';

export type { PolarRasterManifest, SouthPolarRaster } from './surface/SouthPolarRaster.js';

export { setVirtualImageryWorkerFactory, SourceTileCache, type VirtualSourceCoverage, type SourceTileCacheStats } from './VirtualCubeImagery.js';

export type { ImageryProvider, ImageryProviderProduct, ImageryDiscovery, ImageryProduct, ImagerySelection, RuntimeImageryProvenance } from './RuntimeImagery.js';

export type { ObservationSelection, ObservationExposure } from './plugins/ObservationsVisualizer.js';

export { observationExposure } from './plugins/ObservationsVisualizer.js';

export type { FrozenInstrumentCamera, SensorFrustumMode, SensorFrustumOverride } from './UniverseRenderer.js';
// Acquisition-time observation image projection (#150)
export { ObservationProjectionLayer } from './surface/ObservationProjectionLayer.js';
export type {
  ProjectionSpec, ProjectionDisplay, ProjectionSurfaceKind, ProjectionSurfaceBody,
  ObservationProjectionStatus, ObservationProjectionMetrics, ObservationProjectionOptions,
} from './surface/ObservationProjectionLayer.js';
export { ProjectionResidency, projectionImageBytes } from './surface/ProjectionResidency.js';
export type { ProjectionImage, ProjectionImageSource, ProjectionState, ProjectionUnavailableReason, ResidencyOptions } from './surface/ProjectionResidency.js';

export {
  acquisitionAttitudeSource, acquisitionPose, queryAcquisitionGeometry,
  type AcquisitionGeometryRequest, type AcquisitionGeometryQuery, type AcquisitionGeometryResult,
} from './acquisition-geometry.js';
