import { bodyFixedFrameName } from '@cosmolabe/core';
import * as THREE from 'three';
import type { SurfaceAppearanceSettings } from './SurfaceAppearance.js';
import type { ScreenRect } from './EventCallout.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { SunVisual, SOLAR_LAYER } from './SunVisual.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { TDSLoader } from 'three/examples/jsm/loaders/TDSLoader.js';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { parseCmod, type CmodTextureResolver } from './CmodLoader.js';
import type { AssetLoadTracker } from './AssetLoadTracker.js';
import type { ViewSolarShadowStatus } from './ViewSolarShadow.js';
import type { SolarShadowDebugMode, SolarShadowFrame, SolarShadowQuality, SolarShadowStatus } from './SolarShadowClipmap.js';
import { TerrainManager, type TerrainConfig, type TerrainDebugMode, type TerrainPerformanceMetrics, type TerrainView } from './TerrainManager.js';
import { geodeticToBodyFixed, type BodyFixedCartesian, type BodyFixedPosition, type TerrainDatum, type TerrainSample, type TerrainSampler, type TerrainSamplerDiagnostics } from './TerrainSampler.js';
import type { CubeCoverage } from './surface/CubeSphereGrids.js';
import { normalizedRay, type PhysicalSurfaceMetadata, type SurfaceIntersection, type SurfaceQueryOptions, type SurfaceRay } from './surface/PhysicalSurface.js';
import { classifyImageryCoverage, type ImageryInterpolation, type ImageryLayerInfo, type ImageryLatitudeConvention } from './ImageryLayers.js';
import type { ImageryTimePolicy } from './ImageryTime.js';
import { isDrawnCubeImagerySource } from './CubeImageryLayer.js';
import { drawsAuthoredColour } from './DisplayResponse.js';
import { createSurfaceAsIsUniforms, injectAsIsDisplayIntoShader, LIGHTING_MODES, LUNAR_NATURAL_NIGHT_FLOOR, surfaceShowsAsIs, validAirlessPhotometry, type ImageryLightingMode, type LightingMode } from './SurfaceIllumination.js';
import { injectMatteSurfaceIntoShader, MATTE_SURFACE_CACHE_KEY, usesMatteSurface } from './SurfaceMaterial.js';

/**
 * Which surface a Globe with a streamed surface is drawing:
 * - `static` — far away; the static `baseMap` sphere.
 * - `preloading` — sphere shown, tiles streaming behind it.
 * - `waiting` — close enough to swap, but the first tiles are still arriving.
 * - `streamed` — streamed imagery/terrain tiles.
 * - `fallback` — the stream failed to load; the static sphere stays.
 */
export type SurfaceTransitionState = 'static' | 'preloading' | 'waiting' | 'streamed' | 'fallback';
import { injectShadowIntoShader, makeShadowUniforms, MAX_SHADOW_OCCLUDERS, type ShadowUniforms } from './EclipseShadow.js';
import { GlobeLimb, pickExactHorizon } from './GlobeLimb.js';
import { aerialPerspectiveCacheKey, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, type AerialPerspectiveUniforms } from './AerialPerspective.js';
import { injectRingShadowIntoShader, makeRingShadowUniforms, type RingShadowUniforms } from './RingShadow.js';
import { BLOOM_LAYER } from './BloomEffect.js';
import { isMesh } from './internal/three-typeguards.js';
import { SurfaceTileOverlay, type SurfaceTileConfig, type SurfaceTileView } from './SurfaceTileOverlay.js';
import { bodySurfaceCoordinates, isSupportedGeodeticDatum, composeBodyToWorldQuat, SpiceRotation, StateUnavailableError, type Body, type FrameRegistry, type SurfaceCoordinates, type Universe } from '@cosmolabe/core';

import { AdaptiveGraticule } from './AdaptiveGraticule.js';
import { GlobeTextureResidency, type GlobeTextureResidencyOptions, type GlobeTextureTier, type LoadLimiter } from './GlobeTextureResidency.js';
import { GlobeMapRefused, GlobeMapTooLarge, readImageResponse, stitchedTileSize, type ImageSize } from './GlobeTextureSources.js';
import type { ResourceActivity } from './events/RendererEventMap.js';
import type { GridSettings } from '@cosmolabe/control';
import type { LabelManager } from './LabelManager.js';

import { dskToBufferGeometry, gunzipIfNeeded, type DskShapeProvider } from './DskShapeProvider.js';
import { buildIndirectBvh } from './IndirectBvh.js';
import { DskBaseMap, injectDskBaseMap, type DskBaseMapDetails } from './DskBaseMap.js';
import type { TerrainTextureLimit } from './TerrainTextureBudget.js';
import { DskVisualTiles, type DskView, type DskVisualTilesConfig } from './DskVisualTiles.js';
import { IrregularSurfaceQuery, type IrregularQueryResult } from './surface/IrregularSurfaceQuery.js';
import { IrregularTileAssets } from './surface/IrregularTileAssets.js';
import { IrregularSolarShadow, type IrregularShadowCaster } from './IrregularSolarShadow.js';

const DSK_KM_TO_METERS = new THREE.Matrix4().makeScale(1000, 1000, 1000);
const GLTF_TO_BODY_FIXED = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

const DEFAULT_BODY_COLORS: Record<string, number> = {
  star: 0xffdd44,
  planet: 0x8888cc,
  moon: 0xaaaaaa,
  spacecraft: 0x44ff44,
  asteroid: 0x886644,
  comet: 0x668899,
  barycenter: 0x444444,
};

/** Resolve a model source path to a URL or blob URL for loading */
export type ModelResolver = (source: string) => string | undefined;

/** Check if an ArrayBuffer starts with the DDS magic bytes "DDS " (0x44445320) */
function isDDSMagic(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const h = new Uint8Array(buffer, 0, 4);
  return h[0] === 0x44 && h[1] === 0x44 && h[2] === 0x53 && h[3] === 0x20;
}

/**
 * Make a DDS globe map sample north-up. A DDS stores its top (north) row
 * first and is uploaded as-is, because `CompressedTexture` ignores `flipY`,
 * so on the sphere (v = 0 at the south pole) it would show upside-down where
 * the same map as a JPG/PNG is correct. Flipping v in the texture transform
 * costs nothing and leaves the compressed mip chain untouched.
 *
 * Globe maps only: .cmod mesh models load their DDS through CmodLoader with
 * UVs authored for the unflipped texture.
 */
function flipGlobeDDS(texture: THREE.CompressedTexture): void {
  texture.repeat.y = -1;
  texture.offset.y = 1;
}

const _tmpQ = new THREE.Quaternion();

export interface SurfaceBasemapOptions {
  choices: string[];
  default: string | null;
}

export interface SurfaceBasemapSelection {
  selected: string | null;
  choices: readonly { id: string; name: string }[];
}

/**
 * A texture's size and estimated GPU bytes: a compressed texture's payload, or
 * RGBA8 with a full mip chain (×4/3) for anything decoded from an image.
 */
export function estimateTextureBytes(texture: THREE.Texture): { width?: number; height?: number; bytes?: number } {
  const image = texture.image as { width?: number; height?: number } | undefined;
  const width = image?.width;
  const height = image?.height;
  const mipmaps = (texture as THREE.CompressedTexture).mipmaps as Array<{ data?: { byteLength?: number } }> | undefined;
  if ((texture as THREE.CompressedTexture).isCompressedTexture && Array.isArray(mipmaps)) {
    return { width, height, bytes: mipmaps.reduce((sum, level) => sum + (level?.data?.byteLength ?? 0), 0) };
  }
  if (!width || !height) return { width, height };
  return { width, height, bytes: Math.round(width * height * 4 * 4 / 3) };
}

/** A globe map: its URL, or its URL with the size a catalog declared for it. */
export type GlobeMapSource = string | { url: string; width?: number; height?: number };

/** How `BodyMesh.loadGlobeTextures` loads, for eager and on-demand maps alike. */
export interface GlobeTextureLoadOptions {
  /** Register each map with the initial-asset tracker. Default true. */
  track?: boolean;
  /** Cancels the fetches; checked again before each map is applied or uploaded. */
  signal?: AbortSignal;
  /** Asked before each map is applied or uploaded; false drops it. */
  stillWanted?: () => boolean;
  /** Refuse, before decoding, any map larger than this many texels (#88). */
  maxTexels?: number;
  /** Reject with the failures instead of only logging them. */
  rethrow?: boolean;
}

/** Loads one on-demand tier; rejects with what failed. */
export type GlobeTierLoader = (context: { signal: AbortSignal; stillWanted: () => boolean }) => Promise<void>;

/**
 * Some of a globe's maps failed to load, for reasons a retry could fix. A map
 * refused for its size is not among them: it is remembered and skipped.
 */
export class GlobeTextureLoadError extends Error {
  constructor(body: string, readonly failures: readonly unknown[]) {
    super(`${failures.length} globe map(s) failed for ${body}: ${failures.map(f => f instanceof Error ? f.message : String(f)).join('; ')}`);
    this.name = 'GlobeTextureLoadError';
  }
}

function globeMapUrl(source: GlobeMapSource | undefined): string | undefined {
  return typeof source === 'string' ? source : source?.url;
}

function abortError(): Error {
  const error = new Error('Globe map load cancelled');
  error.name = 'AbortError';
  return error;
}

function isAbort(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError';
}

/** A signal that aborts when any of these do. */
function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal {
  const live = signals.filter((s): s is AbortSignal => !!s);
  if (live.length === 1) return live[0];
  const controller = new AbortController();
  for (const signal of live) {
    if (signal.aborted) { controller.abort(signal.reason); break; }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** Decode fetched image bytes as an element, as the tiled base map's canvas stitch needs. */
async function decodeImageElement(bytes: Uint8Array<ArrayBuffer>): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(new Blob([bytes]));
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export class BodyMesh extends THREE.Object3D {
  readonly body: Body;
  readonly mesh: THREE.Mesh;
  /** Analytic photosphere/optical source for stars, otherwise generic body material. */
  readonly sunVisual: SunVisual | null;
  /** Display radius in km (before scale factor). Updated when a model with known size loads. */
  displayRadius: number;
  /**
   * Whether `displayRadius` came from real geometry (catalog radii, or a loaded
   * model's measured extent) rather than the per-classification fallback in
   * `getDisplayRadius()`.
   *
   * Eclipse-shadow occluder selection reads this: a barycenter or any
   * size-less body falls back to 100 km, which is exactly the occluder
   * threshold, so without this flag those placeholder spheres enter the
   * candidate list and cast shadows that have no body behind them.
   */
  private _hasMeasuredRadius: boolean;
  /** Container for loaded 3D model (replaces placeholder sphere) */
  modelContainer: THREE.Object3D | null = null;
  /**
   * Local-space bbox of the loaded model BEFORE `modelBaseScale` is applied
   * to `modelContainer`. Used by LabelManager to project the model's actual
   * silhouette to screen pixels (so labels clear thin protrusions like solar
   * panels and booms that aren't captured by `displayRadius`). Combined with
   * `modelContainer.matrixWorld` (which already bakes in scale + rotation)
   * gives the up-to-date world-space corners each frame.
   */
  modelLocalBox: THREE.Box3 | null = null;
  private loadedModel = false;
  /** Base scale applied to the model container (before dynamic sizing) */
  private modelBaseScale = 1;
  /** Fixed rotation from model-native axes to body frame (composed with SPICE attitude) */
  meshRotationQ = new THREE.Quaternion();
  /** Orientation axes helper (red=X/prime meridian, green=Y, blue=Z/pole) */
  private axesHelper: THREE.AxesHelper | null = null;
  private axesVisible = false;
  /** Lat/lon grid overlay */
  private graticule: AdaptiveGraticule | null = null;
  private gridLabelsVisible = true;
  private gridCoordinateKey = '';
  private imageryFootprint: THREE.Group | null = null;

  private gridVisible = false;
  /** Scene scale factor (km → scene units). Set each frame by updatePosition. */
  scaleFactor = 1;
  /** Streaming terrain manager (3D Tiles). Null if no terrain configured. */
  private terrainManager: TerrainManager | null = null;
  private runtimeGlobe = false;
  private disposed = false;
  private dskBaseMap: DskBaseMap | null = null;
  private readonly dskImagery = new Map<string, DskBaseMap>();
  private basemapProvider: { selection: SurfaceBasemapSelection; select: (id: string | null) => void } | null = null;
  private dskSolarShadow: IrregularSolarShadow | null = null;
  private staticDskCasters: readonly IrregularShadowCaster[] | null = null;
  private readonly dskSun = new THREE.Vector3();
  private readonly dskSunRotation = new THREE.Quaternion();
  private dskTileConfig: DskVisualTilesConfig | null = null;
  private dskTiles: DskVisualTiles | null = null;
  private dskTileAssets?: IrregularTileAssets;
  private dskQuery?: IrregularSurfaceQuery;
  private deferredDsk: { url: string; source: string; provider: DskShapeProvider } | null = null;
  private dskProxy: THREE.Object3D | null = null;
  private dskRequest: AbortController | null = null;
  private dskRetry: { attempts: number; failedAt: number | null } | null = null;
  private dskOutsideSince: number | null = null;
  private dskPhysical: { tree: MeshBVH; metadata: PhysicalSurfaceMetadata; deviationKm: number; radiusKm: number } | null = null;
  private nextGlobeImageryId = 0;
  /** The scene's lighting mode, forwarded to streamed terrain for baked imagery's night floor (#204). */
  private lightingMode: LightingMode = 'natural';
  private imageryLightingMode: ImageryLightingMode = 'original';
  private readonly lunarGlobeLighting;
  /** Whether terrain tiles are currently visible (vs static sphere fallback) */
  private terrainVisible = false;
  /** Surface tile overlays (local-frame tilesets positioned on the globe) */
  private surfaceOverlays: SurfaceTileOverlay[] = [];
  private _surfaceState: SurfaceTransitionState = 'static';
  private loggedStreamFallback = false;
  /**
   * Initial-asset tracker, set by UniverseRenderer right after construction.
   * Every model/texture load this mesh starts registers with it, so the viewer
   * can hold its loading UI until the body actually has its geometry and maps
   * rather than its placeholder sphere. Null when nobody is gating on assets.
   */
  assets: AssetLoadTracker | null = null;
  /** Whether eclipse shadow receiving is enabled on this body's materials */
  private shadowEnabled = false;
  /** Whether aerial perspective is enabled on this body's materials */
  private aerialPerspectiveEnabled = false;
  /** Aerial-perspective uniforms — set by UniverseRenderer when an atmosphere covers this body. */
  private aerialPerspectiveUniforms: AerialPerspectiveUniforms | null = null;
  /** Suppress repeated rotation-failure warnings after first occurrence */
  private _rotationFailed = false;
  /**
   * False while a coverage-aware rotation model reports no attitude at the
   * current epoch. The renderer then draws the position marker rather than a
   * model frozen in its last orientation.
   */
  attitudeAvailable = true;
  attitudeUnavailableReason: 'coverage' | 'pending' | 'unavailable' | 'error' | null = null;
  /** Shared uniform values — patched into every compiled shader by reference */
  private readonly shadowUniforms: ShadowUniforms = makeShadowUniforms();
  /** Ring-on-body shadow uniforms — only used when this body has rings. */
  private readonly ringShadowUniforms: RingShadowUniforms = makeRingShadowUniforms();
  /** Whether ring-shadow receiving has been wired into this body's material. */
  private ringShadowEnabled = false;
  /**
   * Axis ratios for triaxial ellipsoid in geometry space [geoX, geoY, geoZ].
   * Maps body-fixed [rx, ry, rz] → geometry axes accounting for the Globe pre-rotation
   * (geometry Y = body-fixed Z pole). Default [1,1,1] for spherical bodies.
   */
  readonly ellipsoidRatios: [number, number, number] = [1, 1, 1];

  /** The user's show/hide choice (`UniverseRenderer.setBodyVisible`). */
  private _userVisible = true;
  /** Whether the body is in the scene at the current time: inside its
   *  existence window with a position to draw at. Set by the renderer each frame. */
  private _present = true;

  /** The user's show/hide choice, independent of whether the body is present. */
  get userVisible(): boolean { return this._userVisible; }
  set userVisible(v: boolean) { this._userVisible = v; this.visible = v && this._present; }
  /** Whether the body is in the scene now. Drawn only when present and user-visible. */
  get present(): boolean { return this._present; }
  set present(v: boolean) {
    if (v === this._present) return;
    this._present = v;
    this.visible = v && this._userVisible;
  }

  /**
   * The body-fixed frame as rendered: the rotation taking body-fixed axes
   * (SPICE convention — Z the pole, X the prime meridian) to world axes.
   *
   * Read from the mesh rather than recomputed from the rotation model, so it is
   * right in both cases a camera can meet: a body with a rotation model, and
   * one without, whose globe keeps the geometry's own pole (world +Y).
   */
  bodyToWorldQuaternion(out: THREE.Quaternion): THREE.Quaternion {
    const rendered = (this.modelContainer ?? this.mesh).quaternion;
    return out.copy(this.meshRotationQ).invert().premultiply(rendered);
  }

  get bodyFixedFrame(): string {
    return this.body.rotation?.bodyFixedFrame ?? this.frames?.bodyFixedFrameFor(this.body.name) ?? bodyFixedFrameName(this.body.name);
  }

  get hasModel(): boolean { return this.modelContainer !== null; }
  private _modelOpacity = 1;
  get modelOpacity(): number { return this._modelOpacity; }
  get isModelVisible(): boolean { return this.modelContainer?.visible ?? false; }

  /** Visible art meshes that opted into physical shadow casting. */
  visitModelShadowCasters(visit: (mesh: THREE.Mesh) => void): void {
    if (!this.visible || !this.attitudeAvailable || !this.isModelVisible || this.modelOpacity <= 0) return;
    this.modelContainer!.updateWorldMatrix(true, true);
    this.modelContainer!.traverseVisible(object => {
      if (isMesh(object) && object.castShadow && !object.userData.dskSurface) visit(object);
    });
  }
  get visibleDskProxy(): THREE.Object3D | null {
    return this.visible && this.dskProxy?.visible ? this.dskProxy : null;
  }
  /** Keep entity selection available if a visual cut arrives before the native DSK. */
  get dskProxyPickTarget(): THREE.Object3D | null {
    if (!this.visible || !this.attitudeAvailable || this.modelContainer) return null;
    return this.visibleDskProxy ?? (this.dskTiles?.tiles.group.visible ? this.dskProxy : null);
  }

  /** Visible authoritative meshes, including the active TimeSwitched entry. */
  getDskMeshes(): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    if (this.visible && this.isModelVisible) this.modelContainer!.traverseVisible((object) => {
      if (isMesh(object) && object.userData.dskSurface) meshes.push(object);
    });
    return meshes;
  }

  private readonly dskRaycaster = new THREE.Raycaster();
  private readonly dskRayDirection = new THREE.Vector3();

  /** Null means no rendered DSK; otherwise test the actual plates, not a sphere. */
  dskOccludes(origin: THREE.Vector3, point: THREE.Vector3): boolean | null {
    const meshes = this.getDskMeshes();
    if (!meshes.length) return null;
    const direction = this.dskRayDirection.copy(point).sub(origin);
    const distance = direction.length();
    if (distance === 0) return false;
    this.updateWorldMatrix(true, true);
    const caster = this.dskRaycaster;
    caster.set(origin, direction.divideScalar(distance));
    caster.near = 0;
    caster.far = distance * (1 - 1e-7);
    caster.firstHitOnly = true;
    return caster.intersectObjects(meshes, false).length > 0;
  }

  get dskPhysicalMetadata(): PhysicalSurfaceMetadata | null {
    const source = this.body.geometryData?.source;
    return this.body.geometryType === 'Dsk' && typeof source === 'string'
      ? this.dskPhysical?.metadata ?? this.dskMetadata(source) : null;
  }

  /** The pinned source plates in Cartesian body-fixed kilometres. */
  intersectDskRay(query: SurfaceRay, options: SurfaceQueryOptions): SurfaceIntersection | null {
    const source = this.body.geometryData?.source;
    if (this.body.geometryType !== 'Dsk' || typeof source !== 'string') return null;
    const direction = normalizedRay(query, options);
    const shape = this.dskPhysical;
    if (!shape) return { kind: 'unavailable', reason: 'not-resident', metadata: this.dskMetadata(source) };
    const { origin } = query;
    const ray = new THREE.Ray(new THREE.Vector3(origin.xKm, origin.yKm, origin.zKm), new THREE.Vector3(...direction));
    const result = shape.tree.raycastFirst(ray, THREE.DoubleSide, query.nearKm, query.farKm);
    const accuracy = { meshDeviationBoundKm: shape.deviationKm };
    const detail = shape.deviationKm <= options.maxMeshErrorKm ? 'sufficient' : 'coarse';
    const metadata = shape.metadata;
    if (!result?.face || result.faceIndex == null) return { kind: 'miss', metadata, accuracy, detail };
    const { x, y, z } = result.point;
    return { kind: 'hit', position: { xKm: x, yKm: y, zKm: z }, normal: result.face.normal.toArray(),
      distanceKm: result.distance, triangleIndex: result.faceIndex, metadata, accuracy, detail };
  }

  private dskMetadata(source: string): PhysicalSurfaceMetadata {
    const version = source.split(/[?#]/)[0]!.split('/').pop()!.replace(/\.gz$/i, '');
    return { bodyId: this.body.name, frame: this.bodyFixedFrame, source: { id: version, version, kind: 'triangle-mesh' },
      shape: { kind: 'mesh' }, coverage: this.dskPhysical ? 'complete-product' : 'partial-product' };
  }

  /** Async access to the canonical packed source, independent of camera residency.
   * Exact mission DSK workflows use intersectDskRay explicitly. */
  get hasCanonicalDskQuery(): boolean { return this.dskQuery !== undefined; }

  requestDskIntersections(query: SurfaceRay, options: SurfaceQueryOptions & { allHits?: boolean },
    signal: AbortSignal): Promise<IrregularQueryResult | null> {
    return this.dskQuery?.intersect(query, options, signal) ?? Promise.resolve(null);
  }

  /** Inward ray from outside the shape along body-fixed `direction`: its first hit is the outermost plate there. */
  dskRadialRay(direction: SurfaceRay['direction']): SurfaceRay | null {
    const length = Math.hypot(...direction);
    if (!length) return null;
    const radius = this.dskNavigationLimitKm / length;
    return { origin: { xKm: direction[0] * radius, yKm: direction[1] * radius, zKm: direction[2] * radius },
      direction: [-direction[0], -direction[1], -direction[2]], nearKm: 0, farKm: this.dskNavigationLimitKm };
  }

  async requestDskRadialSurface(direction: SurfaceRay['direction'], source: 'canonical' | 'native',
    signal: AbortSignal): Promise<SurfaceIntersection | IrregularQueryResult | null> {
    signal.throwIfAborted();
    const ray = this.dskRadialRay(direction);
    if (!ray) return null;
    // The canonical product answers to its own quantization bound (8 m for Enceladus,
    // 25 m for Rhea), which the result reports; a tighter request would always fail.
    if (source === 'native') return this.intersectDskRay(ray, { maxMeshErrorKm: 0.001 });
    return this.requestDskIntersections(ray, { maxMeshErrorKm: Math.max(0.001, this.dskQuery?.deviationKm ?? 0) }, signal);
  }
  get hasShadowReceiving(): boolean { return this.shadowEnabled; }
  /** True when `displayRadius` reflects real geometry rather than a classification fallback. */
  get hasMeasuredRadius(): boolean { return this._hasMeasuredRadius; }
  get hasAerialPerspective(): boolean { return this.aerialPerspectiveEnabled; }

  /**
   * How much of this body is drawn, 0 to 1: its model at its opacity, or its globe or placeholder. A dot that stands in
   * for a model too small to draw marks a position and is 0, as the model is when it takes over.
   */
  get drawnShare(): number {
    if (this.isModelVisible) return this._modelOpacity;
    return this.mesh.visible && !(this.hasModel && this.attitudeAvailable) ? 1 : 0;
  }

  /** Whether a point of the scene is inside the box around this body's model: then the model is all around it. */
  modelEncloses(point: THREE.Vector3): boolean {
    if (!this.modelContainer || !this.modelLocalBox) return false;
    this.updateWorldMatrix(true, false);
    this.modelContainer.updateWorldMatrix(false, false);
    return this.modelLocalBox.containsPoint(this.modelContainer.worldToLocal(point.clone()));
  }

  /** Radius, in scene units, of a sphere around what is drawn for this body: its model, or else its globe or placeholder. */
  get renderedRadius(): number {
    const box = this.isModelVisible ? this.modelLocalBox : null;
    if (!box) return this.displayRadius * this.mesh.scale.x;
    const far = (lo: number, hi: number) => Math.max(Math.abs(lo), Math.abs(hi));
    return Math.hypot(far(box.min.x, box.max.x), far(box.min.y, box.max.y), far(box.min.z, box.max.z)) * this.modelContainer!.scale.x;
  }

  /** Apply a multiplier on top of the model's base scale (for minBodyPixels) */
  setModelScale(multiplier: number): void {
    if (this.modelContainer) {
      this.modelContainer.scale.setScalar(this.modelBaseScale * multiplier);
    }
  }

  /** Show or hide the loaded model */
  setModelVisible(visible: boolean): void {
    if (this.modelContainer) {
      this.modelContainer.visible = visible;
    }
  }

  /** Set model opacity (0-1) for fade-in effect */
  setModelOpacity(opacity: number): void {
    this._modelOpacity = opacity;
    if (!this.modelContainer) return;
    this.modelContainer.traverse((child) => {
      if (isMesh(child) && child.material) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const mat of mats) {
          mat.opacity = opacity;
          mat.transparent = opacity < 1;
        }
      }
    });
  }

  /** The frame registry orientation is composed through: the universe's, so
   *  a rotation in a declared or SPICE frame orients the mesh exactly as the
   *  universe positions it. Falls back to the built-in frames when unset. */
  readonly frames?: FrameRegistry;

  constructor(body: Body, frames?: FrameRegistry, private readonly imageryRenderer?: THREE.WebGLRenderer) {
    super();
    this.body = body;
    this.frames = frames;
    this.name = body.name;

    this.displayRadius = this.getDisplayRadius();
    this._hasMeasuredRadius = !!body.radii;
    // Globe bodies get higher segment count for texture quality and smooth silhouettes
    // (faceted polygon edges visible through thick atmospheres like Titan's).
    // Bump up further when displacement map is present for vertex-level detail.
    const isGlobe = body.geometryType === 'Globe';
    const hasDisplacement = !!(body.geometryData?.displacementMap);
    const wSegs = isGlobe ? (hasDisplacement ? 512 : 128) : 32;
    const hSegs = isGlobe ? (hasDisplacement ? 384 : 96) : 24;
    const geometry = new THREE.SphereGeometry(this.displayRadius, wSegs, hSegs);
    const color = DEFAULT_BODY_COLORS[body.classification ?? ''] ?? 0xcccccc;
    // Globe uses StandardMaterial (PBR) for displacement map + better lighting;
    // non-Globe uses Phong (lighter weight).
    const material = isGlobe
      ? new THREE.MeshStandardMaterial({ color, metalness: 0, roughness: 0.85 })
      : new THREE.MeshPhongMaterial({ color });

    // Stars and emissive bodies (e.g. Sun with "emissive": true in Cosmographia geometry) emit light
    const isEmissive = body.classification === 'star' || body.geometryData?.emissive === true;
    if (isEmissive) {
      material.emissive = new THREE.Color(0xffdd44);
      material.emissiveIntensity = 0.8;
    }

    this.sunVisual = body.name === 'Sun' ? new SunVisual() : null;
    this.mesh = new THREE.Mesh(geometry, this.sunVisual?.material ?? material);
    this.lunarGlobeLighting = isGlobe && body.name === 'Moon' ? createSurfaceAsIsUniforms() : null;
    if (isGlobe && !this.sunVisual && !hasDisplacement) pickExactHorizon(this.mesh);
    const matte = isGlobe && !isEmissive
      && usesMatteSurface(body.geometryData?.surfaceMaterial, body.name === 'Moon' || body.name === 'Mars');
    const lighting = this.lunarGlobeLighting;
    if (matte || lighting) {
      material.onBeforeCompile = shader => {
        if (matte) injectMatteSurfaceIntoShader(shader);
        if (lighting) injectAsIsDisplayIntoShader(shader, lighting, true);
      };
      material.customProgramCacheKey = () => (lighting ? '_lunar_globe' : '') + (matte ? MATTE_SURFACE_CACHE_KEY : '');
    }
    if (lighting) {
      drawsAuthoredColour(material, () => surfaceShowsAsIs(lighting));
      lighting.nightFloor.value = LUNAR_NATURAL_NIGHT_FLOOR;
      this.mesh.onBeforeRender = (_renderer, _scene, camera) => {
        lighting.centerView.value.setFromMatrixPosition(this.mesh.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
      };
    }
    if (this.sunVisual) {
      material.dispose();
      this.mesh.layers.set(SOLAR_LAYER);
    }
    // Generic emissive objects bloom; stellar photospheres own their optical path.
    // No effect when bloom is disabled; BloomEffect renders this layer offscreen.
    if (isEmissive && !this.sunVisual) this.mesh.layers.enable(BLOOM_LAYER);
    this.add(this.mesh);

    // Globe bodies: pre-rotate geometry so Three.js Y-pole aligns with body-fixed Z-pole.
    // SphereGeometry has Y=pole; SPICE body-fixed frame has Z=pole.
    // rotateX(π/2) maps: geoY→bodyZ (pole), geoZ→body-Y, geoX→bodyX (prime meridian).
    // UV mapping stays correct: texture center (U=0.5) → body +X (prime meridian).
    if (isGlobe) {
      this.meshRotationQ.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

      // Triaxial ellipsoid: scale axes non-uniformly.
      // Body-fixed radii [rx, ry, rz] map to geometry axes [geoX, geoY, geoZ] as:
      //   geoX = bodyX (rx), geoY = bodyZ (rz), geoZ = bodyY (ry)
      if (body.radii) {
        const maxR = this.displayRadius;
        const [rx, ry, rz] = body.radii;
        this.ellipsoidRatios = [rx / maxR, rz / maxR, ry / maxR];
      }
    }
  }

  /**
   * Fetch + parse a model file into an Object3D. Rejects on every failure —
   * transport, parse, and unsupported format alike — so one caller can both warn
   * and report the failure to the asset tracker.
   */
  private async fetchModel(
    ext: string,
    url: string,
    sourcePath?: string,
    modelResolver?: ModelResolver,
    geometry: Record<string, unknown> = this.body.geometryData ?? {},
  ): Promise<THREE.Object3D> {
    if (ext === 'glb' || ext === 'gltf') {
      const loader = new GLTFLoader();
      const dracoLoader = new DRACOLoader();
      // Google's CDN ships the matched decoder.js + decoder.wasm and serves
      // them with CORS, so we don't have to bundle the WASM blob ourselves.
      dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
      loader.setDRACOLoader(dracoLoader);
      const gltf = await loader.loadAsync(url);
      return gltf.scene;
    }
    if (ext === 'obj') {
      const loader = new OBJLoader();
      return await loader.loadAsync(url);
    }
    if (ext === 'cmod') {
      const resp = await fetch(url);
      const buf = await resp.arrayBuffer();
      // Build texture resolver: texture filenames are relative to the cmod file's directory
      let textureResolver: CmodTextureResolver | undefined;
      if (modelResolver && sourcePath) {
        const dir = sourcePath.substring(0, sourcePath.lastIndexOf('/') + 1);
        textureResolver = (texName: string) => modelResolver(dir + texName);
      }
      // The material textures are registered with the tracker as they are
      // discovered — they are only knowable once the mesh header has parsed,
      // which is why the tracker also holds this whole call (see AssetLoadTracker).
      const parsed = await parseCmod(buf, textureResolver, {
        assets: this.assets ?? undefined,
        owner: this.body.name,
      });
      if (!parsed) throw new Error(`Failed to parse .cmod (${url})`);
      return parsed;
    }
    if (ext === '3ds') {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      const buf = await resp.arrayBuffer();
      const manager = this.textureManagerFor(sourcePath, modelResolver);
      const object = new TDSLoader(manager).parse(buf, '');
      object.traverse((child) => {
        if (!isMesh(child)) return;
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        for (const material of materials) {
          if (!(material instanceof THREE.MeshPhongMaterial)) continue;
          if (material.map) material.map.colorSpace = THREE.SRGBColorSpace;
          // Legacy 3DS has only a bump slot. Some packages supply a tangent
          // normal map there; the catalog must explicitly identify it.
          if (geometry.bumpMapType === 'normal' && material.bumpMap) {
            material.normalMap = material.bumpMap;
            material.bumpMap = null;
          }
        }
      });
      return object;
    }
    throw new Error(`Unsupported model format: .${ext}`);
  }

  /**
   * A LoadingManager for a legacy model's material textures (.3ds): each map
   * name resolves relative to the model file through the catalog's resolver —
   * which is what lets a dropped model find its dropped textures — and each
   * one is registered with the asset tracker as it starts, like a .cmod's.
   */
  private textureManagerFor(sourcePath?: string, modelResolver?: ModelResolver): THREE.LoadingManager {
    const manager = new THREE.LoadingManager();
    const dir = sourcePath ? sourcePath.substring(0, sourcePath.lastIndexOf('/') + 1) : '';
    manager.setURLModifier((name) => {
      // 3DS files written on Windows carry backslash paths.
      const rel = name.replace(/\\/g, '/');
      return (modelResolver && sourcePath ? modelResolver(dir + rel) : undefined) ?? rel;
    });
    const assets = this.assets;
    if (!assets) return manager;
    const settle = new Map<string, { ok: () => void; fail: (e: Error) => void }>();
    const { itemStart, itemEnd, itemError } = manager;
    manager.itemStart = (url: string) => {
      itemStart.call(manager, url);
      const p = new Promise<void>((ok, fail) => settle.set(url, { ok, fail }));
      assets.track({ kind: 'texture', owner: this.body.name, role: `3ds:${url.split('/').pop()}`, url }, p);
    };
    // A failed image reports itemError and then itemEnd; the promise keeps the first.
    manager.itemError = (url: string) => {
      itemError.call(manager, url);
      settle.get(url)?.fail(new Error(`texture failed to load: ${url}`));
    };
    manager.itemEnd = (url: string) => {
      itemEnd.call(manager, url);
      settle.get(url)?.ok();
    };
    return manager;
  }

  /**
   * Load a 3D model (GLTF/GLB, OBJ, CMOD, or legacy 3DS) to replace the placeholder sphere.
   * Applies size scaling, mesh offset, and mesh rotation from the geometry spec.
   */
  async loadModel(url: string, scaleFactor: number, sourcePath?: string, modelResolver?: ModelResolver): Promise<void> {
    if (this.loadedModel) return;
    this.loadedModel = true;

    // Use sourcePath for extension detection (blob URLs have no extension)
    const extSource = sourcePath ?? url;
    const ext = extSource.split('.').pop()?.toLowerCase() ?? '';
    let object: THREE.Object3D;

    // The fetch/parse is a promise the tracker can see, so a body that is still
    // a placeholder sphere keeps the initial-load gate closed — and a body whose
    // model never arrives is reported as a failure rather than gating forever.
    const load = this.fetchModel(ext, url, sourcePath, modelResolver);
    this.assets?.track({ kind: 'model', owner: this.body.name, role: `model:${ext || 'unknown'}`, url }, load);
    try {
      object = await load;
    } catch (e) {
      console.warn(`[Cosmolabe] Failed to load model for ${this.body.name}: ${e instanceof Error ? e.message : e}`);
      return;
    }

    this.installModel(object, scaleFactor, false);
  }

  /**
   * Load a SPICE DSK shape model as this body's surface.
   *
   * Unlike an art model, a DSK is authoritative: its vertices are already km
   * in the body-fixed frame, centred on the body, so `size`, `meshRotation`
   * and `meshOffset` do not apply and are ignored. The body's rotation model
   * places it, which is why a Dsk body needs one naming the same frame the DSK
   * does; a mismatch is reported rather than silently drawn in the wrong
   * orientation.
   */
  configureDskBaseMap(url: string, details?: DskBaseMapDetails, choices?: SurfaceBasemapOptions): void {
    const id = 'dsk-basemap';
    const baseMap = this.dskBaseMap = new DskBaseMap(url, details?.attribution ?? this.body.description ?? '', details);
    this.dskImagery.set(id, baseMap);
    if (choices?.choices?.length === 1 && choices.choices[0] === id && (choices.default === id || choices.default === null)) {
      baseMap.interpolationSupported = true;
      this.configureDskBasemapChoices(choices, [{ id, name: baseMap.info.name }]);
    }
  }

  private configureDskBasemapChoices(options: SurfaceBasemapOptions, choices: SurfaceBasemapSelection['choices']): void {
    const select = (id: string | null) => {
      for (const choice of choices) this.dskImagery.get(choice.id)!.setVisible(choice.id === id);
      this.updateDskImagery();
    };
    this.basemapProvider = { selection: { selected: options.default, choices }, select };
    select(options.default);
  }

  configureDskRefinement(config: DskVisualTilesConfig, basemaps?: SurfaceBasemapOptions): void {
    const choices = basemaps ?? (config.defaultBasemap === undefined ? undefined : {
      default: config.defaultBasemap,
      choices: Array.isArray(config.imagery) ? config.imagery.filter(layer => layer?.basemap).map(layer => layer.id) : [],
    });
    if (config.frame !== this.bodyFixedFrame || typeof config.url !== 'string'
      || (config.interiorRadiusMeters !== undefined
        && (!Number.isFinite(config.interiorRadiusMeters) || config.interiorRadiusMeters <= 0))
      || (config.outerRadiusMeters !== undefined && (!Number.isFinite(config.outerRadiusMeters)
        || config.outerRadiusMeters <= (config.interiorRadiusMeters ?? 0)))
      || (config.photometry !== undefined && (!config.photometry || !validAirlessPhotometry(config.photometry)))
      || !config.sourceVersion || !Array.isArray(config.imagery) || config.imagery.length > 5
      || (choices !== undefined && (!Array.isArray(choices.choices) || !choices.choices.length
        || new Set(choices.choices).size !== choices.choices.length
        || (choices.default !== null && !choices.choices.includes(choices.default))
        || choices.choices.some(id => !config.imagery.some(layer => layer?.id === id))
        || config.imagery.some(layer => layer?.type !== 'cube')))
      || !config.imagery.every(layer => typeof layer?.id === 'string' && layer.id.length > 0
        && typeof layer.url === 'string' && layer.url.length > 0
        && (layer.type === 'cube' || ((layer.type === undefined || layer.type === 'xyz')
          && ['{x}', '{y}', '{z}'].every(token => layer.url.includes(token))))
        && typeof layer.name === 'string' && typeof layer.attribution === 'string'
        && Number.isInteger(layer.maxLevel) && layer.maxLevel >= 0 && layer.maxLevel <= 8
        && Number.isFinite(layer.resolutionMeters) && layer.resolutionMeters > 0
        && ['reflectance', 'baked', 'unknown'].includes(layer.illumination))
      || new Set(config.imagery.map(layer => layer.id)).size !== config.imagery.length) {
      console.warn(`[Cosmolabe] Ignoring unregistered DSK refinement for ${this.body.name}`);
      return;
    }
    this.dskTileConfig = config;
    const product = config.physicalProduct;
    if (product && typeof product.version === 'string' && product.version.length > 0
      && Number.isFinite(product.quantizationMeters) && product.quantizationMeters > 0) {
      this.dskQuery?.dispose();
      this.dskTileAssets?.dispose();
      this.dskTileAssets = new IrregularTileAssets();
      this.dskQuery = new IrregularSurfaceQuery(config.url, product, { bodyId: this.body.name, frame: config.frame,
        shape: { kind: 'mesh' }, source: { id: config.sourceVersion, version: product.version, kind: 'triangle-mesh' },
        coverage: 'partial-product' }, this.dskTileAssets);
    }
    if (config.solarShadows) this.dskSolarShadow = new IrregularSolarShadow(
      config.outerRadiusMeters ?? this.displayRadius * 1000, config.interiorRadiusMeters);
    for (const layer of config.imagery) {
      // Finer streamed detail of the static base map is one product: it shares
      // the base map's row, visibility, opacity and interpolation.
      if (layer.refinesBaseMap && this.dskBaseMap && !choices) this.dskImagery.set(layer.id, this.dskBaseMap);
      else if (!this.dskImagery.has(layer.id)) this.dskImagery.set(layer.id, new DskBaseMap(layer.url, layer.attribution));
      this.dskImagery.get(layer.id)!.interpolationSupported = true;
    }
    if (choices) {
      this.configureDskBasemapChoices(choices, choices.choices.map(id => {
        const { name } = config.imagery.find(layer => layer.id === id)!;
        return { id, name };
      }));
    }
  }

  deferDsk(url: string, source: string, provider: DskShapeProvider): void {
    this.deferredDsk = { url, source, provider };
  }

  /** Prefetch a small, self-contained GLB in metres with the glTF Y-up convention. */
  async loadDskProxy(url: string): Promise<void> {
    // Match the relief's color even while the small proxy is in flight.
    (this.mesh.material as THREE.MeshPhongMaterial).color.set(this.dskColor({}));
    try {
      const proxy = await this.fetchModel('glb', url);
      if (this.disposed) {
        this.disposeModel(proxy);
        return;
      }
      proxy.name = `${this.body.name} visual proxy`;
      proxy.visible = false;
      proxy.traverse(child => { if (isMesh(child)) child.userData.dskProxy = true; });
      this.applyModelShaders(proxy);
      this.dskProxy = proxy;
      this.add(proxy);
    } catch (error) {
      if (!this.disposed) console.warn(`[Cosmolabe] Failed to load DSK visual proxy for ${this.body.name}:`, error);
    }
  }

  private showDskFallback(show: boolean): void {
    const proxy = this.dskProxy;
    if (proxy) {
      proxy.visible = show && this.attitudeAvailable;
      if (this.attitudeAvailable) {
        this.bodyToWorldQuaternion(proxy.quaternion).multiply(GLTF_TO_BODY_FIXED);
        proxy.scale.setScalar(this.scaleFactor * 0.001);
        proxy.updateWorldMatrix(true, true);
      }
    }
    this.mesh.visible = show && !proxy?.visible;
  }

  get hasViewDependentDsk(): boolean { return this.deferredDsk !== null || this.dskTileConfig !== null || this.staticDskCasters !== null; }

  get hasDskNavigationSurface(): boolean {
    return this.dskTileConfig !== null && (this.dskPhysical !== null || this.dskTiles?.tiles.group.visible === true);
  }

  get dskNavigationLimitKm(): number {
    return Math.max(this.displayRadius, this.dskPhysical?.radiusKm ?? 0, (this.dskTileConfig?.outerRadiusMeters ?? 0) / 1000) + 0.002;
  }

  /** Interactive eye-height floor, independent of source-qualified DSK queries. */
  dskNavigationRadiusKm(worldOffset: THREE.Vector3): number | null {
    const shape = this.dskPhysical;
    if (!this.dskTileConfig) return null;
    const direction = worldOffset.clone().applyQuaternion(this.bodyToWorldQuaternion(new THREE.Quaternion()).invert()).normalize();
    const outside = Math.max(this.displayRadius * 2, (this.dskTileConfig.outerRadiusMeters ?? 0) / 1000);
    const ray = new THREE.Ray(direction.clone().multiplyScalar(outside), direction.negate());
    const hit = shape?.tree.raycastFirst(ray, THREE.DoubleSide, 0, outside);
    const visual = this.dskTiles?.navigationRadiusKm(ray);
    return hit || visual != null ? Math.max(hit?.point.length() ?? 0, visual ?? 0) : null;
  }

  get suspendedDskRefinementAt(): number | null {
    return this.dskTiles?.suspendedAt ?? null;
  }

  /**
   * How far the irregular shape this view asks for has got: its on-demand DSK
   * and the refinement tiles over it. Null for a body with neither.
   */
  get dskViewStatus(): { shape: 'idle' | 'loading' | 'ready' | 'failed'; pending: number; failed: number } | null {
    if (!this.hasViewDependentDsk) return null;
    const tiles = this.dskTiles?.tiles as { stats?: Record<string, number> } | undefined;
    const stats = tiles?.stats ?? {};
    return {
      shape: !this.deferredDsk || this.dskPhysical ? 'ready' : this.dskRetry?.failedAt != null ? 'failed' : this.dskRequest ? 'loading' : 'idle',
      pending: (stats.queued ?? 0) + (stats.downloading ?? 0) + (stats.parsing ?? 0),
      failed: stats.failed ?? 0,
    };
  }

  releaseDskRefinement(): void {
    this.dskTiles?.dispose();
    this.dskTiles = null;
    this.dskSolarShadow?.release();
    if (this.modelContainer && this.basemapProvider) this.applyModelShaders(this.modelContainer, true);
  }

  get dskRefinementStats() {
    const tiles = this.dskTiles?.tiles;
    const cache = tiles?.lruCache as ({ cachedBytes?: number } & { maxBytesSize: number }) | undefined;
    return tiles ? { visibleTiles: this.dskTiles!.committedTiles, activeTiles: tiles.activeTiles.size,
      imagery: this.dskTiles!.imagery?.stats ?? null,
      shadows: this.dskSolarShadow?.stats ?? null,
      cachedBytes: cache?.cachedBytes ?? null, cacheLimitBytes: cache?.maxBytesSize,
      sourceVersion: this.dskTileConfig!.sourceVersion } : null;
  }

  private get dskDisplayMaterial(): THREE.Material | undefined {
    const mesh = this.modelContainer?.children[0];
    return mesh && isMesh(mesh) && !Array.isArray(mesh.material) ? mesh.material : undefined;
  }

  /** Selected visual meshes for depth passes. Physical raycasts use getDskMeshes. */
  getDskDepthMeshes(): THREE.Mesh[] {
    const proxy = this.visibleDskProxy;
    const group = this.visible && this.dskTiles?.tiles.group.visible ? this.dskTiles.tiles.group : proxy;
    if (!group) return this.getDskMeshes();
    const meshes: THREE.Mesh[] = [];
    group.traverseVisible(object => { if (isMesh(object)) meshes.push(object); });
    return meshes;
  }

  /** The streamed detail tiles while they replace the native shape on screen.
   * For annotations, which must sit on what is drawn; physical raycasts use
   * getDskMeshes. */
  get drawnDskRefinement(): THREE.Object3D | null {
    return this.visible && this.dskTiles?.tiles.group.visible ? this.dskTiles.tiles.group : null;
  }

  dskRefinementTree(geometry: THREE.BufferGeometry): MeshBVH | undefined { return this.dskTiles?.surfaceTree(geometry); }

  dskVisualOffset(origin: THREE.Vector3, direction: THREE.Vector3, physicalDistanceKm: number): number | null {
    if (!this.dskTiles?.tiles.group.visible) return 0;
    const ray = new THREE.Raycaster(origin, direction);
    const hit = ray.intersectObjects(this.getDskDepthMeshes(), false)[0];
    return hit ? Math.abs(hit.distance / this.scaleFactor - physicalDistanceKm) : null;
  }

  updateDskDisplay(camera: THREE.Camera): void {
    this.dskTiles?.updateDisplayCenter(this.position, camera);
  }

  updateDskRefinement(views: readonly DskView[], camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, projectedRadius: number,
    sunPosition?: THREE.Vector3, universe?: Universe, models?: Iterable<BodyMesh>): void {
    const config = this.dskTileConfig;
    const object = this.modelContainer;
    const shadow = this.dskSolarShadow;
    const shadowMode = this.lightingMode === 'flood' ? 'off' : this.solarShadowMode ?? 'medium';
    const sun = sunPosition && shadow ? this.dskSun.subVectors(sunPosition, this.position)
      .applyQuaternion(this.bodyToWorldQuaternion(this.dskSunRotation).invert()).normalize() : null;
    shadow?.setSun(sun ?? this.dskSun.set(0, 0, 0), this.lightingMode === 'natural');
    if (!config) {
      if (shadow && sun && views.length && projectedRadius >= 12 && shadowMode !== 'off') {
        shadow.update(renderer, sun, this.staticDskCasters, shadowMode);
        this.updateDskModelShadows(renderer, shadow, sun, models);
      } else shadow?.suspend();
      if (this.dskProxy && !object) this.showDskFallback(true);
      return;
    }
    const material = this.dskDisplayMaterial;
    const threshold = this.basemapProvider ? 12 : this.dskTiles ? 18 : 24;
    if (views.length && projectedRadius >= threshold) {
      if (!this.dskTiles) {
        this.dskTiles = new DskVisualTiles(config, this.displayRadius, this.body.name,
          id => this.dskImagery.get(id), this.dskBaseMap, this.dskSolarShadow, !!this.basemapProvider, this.dskTileAssets);
        this.add(this.dskTiles.tiles.group);
        this.updateDskImagery();
        if (object && this.basemapProvider) this.applyModelShaders(object, true);
      }
      const tiles = this.dskTiles.tiles.group;
      this.bodyToWorldQuaternion(tiles.quaternion);
      tiles.scale.setScalar(this.scaleFactor * 0.001);
      tiles.updateWorldMatrix(true, true);
      tiles.visible = this.dskTiles.update(views, renderer, this.displayRadius * this.scaleFactor,
        shadowMode === 'off' ? null : sun, shadowMode);
      this.updateDskDisplay(camera);
      if (sun && shadow && shadowMode !== 'off') {
        const et = this.lastEt;
        shadow.update(renderer, sun, this.dskTiles.shadowCasters,
          shadowMode, this.dskTiles.localShadowCasters, universe && et !== undefined ? {
            et,
            sunAt: (epoch, out) => {
              try {
                const rotation = universe.bodyToWorldQuat(this.body, epoch);
                if (!rotation) return false;
                const body = universe.absolutePositionOf(this.body.name, epoch, 'display');
                const light = universe.absolutePositionOf('Sun', epoch, 'display');
                out.set(light[0] - body[0], light[1] - body[1], light[2] - body[2])
                  .applyQuaternion(this.dskSunRotation.set(rotation[1], rotation[2], rotation[3], rotation[0]).invert()).normalize();
                return Number.isFinite(out.lengthSq()) && out.lengthSq() > 0;
              } catch {
                return false;
              }
            },
          } : undefined);
        this.updateDskModelShadows(renderer, shadow, sun, models);
      } else shadow?.release();
      if (!object) this.showDskFallback(!tiles.visible);
      if (material) material.visible = !tiles.visible;
    } else {
      this.dskTiles?.suspend();
      this.dskSolarShadow?.suspend();
      if (!object) this.showDskFallback(true);
      if (material) {
        material.visible = true;
        // Native relief can still draw cached photography after streaming stops.
        this.dskTiles?.updateDisplayCenter(this.position, camera);
      }
    }
  }

  private updateDskModelShadows(renderer: THREE.WebGLRenderer, shadow: IrregularSolarShadow,
    sun: THREE.Vector3, models?: Iterable<BodyMesh>): void {
    const casters: IrregularShadowCaster[] = [];
    const meters = 1000 / this.scaleFactor;
    const radius = (this.dskTileConfig?.outerRadiusMeters ?? this.displayRadius * 1000);
    const limit = (radius + 100) / meters;
    const toBody = new THREE.Matrix4().makeRotationFromQuaternion(this.bodyToWorldQuaternion(new THREE.Quaternion()).invert());
    toBody.scale(new THREE.Vector3().setScalar(meters));
    const offset = new THREE.Vector3();
    for (const body of models ?? []) {
      if (body === this || body.displayRadius * 1000 > 25 || body.position.distanceToSquared(this.position) > limit * limit) continue;
      body.visitModelShadowCasters(mesh => {
        if (casters.length >= 96) return;
        const meshToBody = mesh.matrixWorld.clone();
        meshToBody.setPosition(offset.setFromMatrixPosition(meshToBody).sub(this.position)).premultiply(toBody);
        casters.push({ geometry: mesh.geometry, meshToBody });
      });
    }
    shadow.updateModels(renderer, sun, casters);
  }

  private updateDskImagery(): void {
    const baked = this.dskTileConfig?.imagery.some(layer => layer.illumination === 'baked' && (this.dskImagery.get(layer.id)?.opacity.value ?? 0) > 0);
    this.dskTiles?.setLighting(this.lightingMode, this.imageryLightingMode, baked === true);
    for (const [id, layer] of this.dskImagery) this.dskTiles?.setLayer(id, layer.opacity.value);
  }

  updateDeferredDsk(inView: boolean, projectedRadius: number, now = performance.now()): void {
    const source = this.deferredDsk;
    if (!source) return;
    if (inView && projectedRadius >= 12) {
      this.dskOutsideSince = null;
      const retry = this.dskRetry;
      if (this.dskRequest || (retry?.failedAt != null && now - retry.failedAt < Math.min(8000, 500 * 2 ** (retry.attempts - 1)))) return;
      const request = this.dskRequest = new AbortController();
      this.dskRetry = { attempts: (retry?.attempts ?? 0) + 1, failedAt: null };
      void this.loadDsk(source.url, this.scaleFactor, source.provider, source.source, request.signal);
      return;
    }
    if (!this.dskRequest || (inView && projectedRadius >= 6)) {
      if (!inView || projectedRadius < 6) this.dskRetry = null;
      this.dskOutsideSince = null;
      return;
    }
    this.dskOutsideSince ??= now;
    // Cancel pending work as soon as its view is lost. Keep a resident shape
    // briefly across camera moves so a turn back does not refetch it.
    if (this.modelContainer && now - this.dskOutsideSince < 2000) return;
    this.dskRequest.abort();
    this.dskRequest = null;
    this.dskRetry = null;
    this.loadedModel = false;
    this.dskPhysical = null;
    if (this.staticDskCasters) {
      this.staticDskCasters = null;
      this.dskSolarShadow?.dispose();
      this.dskSolarShadow = null;
    } else this.dskSolarShadow?.release();
    this.dskTiles?.suspend();
    if (this.modelContainer) {
      const material = this.dskDisplayMaterial;
      if (material) this.dskTiles?.unbindCoarseMaterial(material);
      this.mesh.quaternion.copy(this.modelContainer.quaternion);
      this.disposeModel(this.modelContainer);
      this.remove(this.modelContainer);
      this.modelContainer = null;
      this.modelLocalBox = null;
      this.showDskFallback(true);
    }
    this.dskBaseMap?.release();
  }

  async loadDsk(url: string, scaleFactor: number, provider: DskShapeProvider, sourcePath?: string, deferredSignal?: AbortSignal): Promise<void> {
    if (this.loadedModel) return;
    this.loadedModel = true;
    const signal = deferredSignal ?? (this.dskRequest = new AbortController()).signal;
    const load = this.buildDskObject(url, provider, sourcePath, this.body.geometryData ?? {}, signal);
    if (!deferredSignal) this.assets?.track({ kind: 'model', owner: this.body.name, role: 'model:dsk', url }, load);
    let object: THREE.Object3D;
    try {
      object = await load;
    } catch (e) {
      if (!signal.aborted && !this.disposed && this.dskRequest?.signal === signal) {
        if (deferredSignal && this.dskRetry) this.dskRetry.failedAt = performance.now();
        this.dskRequest = null;
        this.loadedModel = false;
        console.warn(`[Cosmolabe] Failed to load DSK for ${this.body.name}: ${e instanceof Error ? e.message : e}`);
      }
      return;
    }
    if (this.disposed || signal.aborted) {
      this.disposeModel(object);
      return;
    }
    this.dskRetry = null;
    if (deferredSignal) this.bodyToWorldQuaternion(object.quaternion);
    const mesh = object.children[0] as THREE.Mesh;
    const tree = mesh.geometry.boundsTree as MeshBVH;
    if (!this.dskTileConfig && this.body.geometryData?.solarShadows === true) {
      // A static shadow source is an opt-in closed DSK enclosing the origin.
      // Reuse its registered plates for drawing, casting, and physical rays.
      const bounds = mesh.geometry.boundingSphere!;
      const outer = (bounds.radius + bounds.center.length() + mesh.userData.dskRoundingKm) * 1000;
      const nearest = tree.closestPointToPoint(new THREE.Vector3());
      const interior = Math.max(0, (nearest?.distance ?? 0) - mesh.userData.dskRoundingKm) * 1000;
      this.staticDskCasters = [{ geometry: mesh.geometry, meshToBody: DSK_KM_TO_METERS }];
      this.dskSolarShadow = new IrregularSolarShadow(outer, interior, true);
    }
    this.installModel(object, deferredSignal ? this.scaleFactor : scaleFactor, true);
    const bounds = mesh.geometry.boundingSphere!;
    this.dskPhysical = {
      tree, radiusKm: bounds.radius + bounds.center.length() + mesh.userData.dskRoundingKm, deviationKm: mesh.userData.dskRoundingKm,
      metadata: { ...this.dskMetadata(sourcePath ?? url), coverage: 'complete-product' },
    };
    const baseMap = this.dskBaseMap;
    if (baseMap) {
      try {
        const loadMap = baseMap.load(signal);
        if (!deferredSignal) this.assets?.track({ kind: 'texture', owner: this.body.name, role: 'baseMap', url: baseMap.url }, loadMap);
        const texture = await loadMap;
        if (signal.aborted) return;
        const material = (object.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>).material;
        material.map = texture;
        this.applyModelShaders(object, true);
      } catch (e) {
        if (!signal.aborted) console.warn(`[Cosmolabe] Failed to load DSK base map for ${this.body.name}:`, e);
      }
    }
  }

  /** Fetch, read and mesh one DSK; `geo` is the geometry spec it came from (for `color`). */
  private async buildDskObject(
    url: string,
    provider: DskShapeProvider,
    sourcePath: string | undefined,
    geo: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<THREE.Object3D> {
    const name = (sourcePath ?? url).split(/[?#]/)[0]!.split('/').pop()!.replace(/\.gz$/i, '') || 'shape.bds';
    const resp = await fetch(url, { signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
    const bytes = await gunzipIfNeeded(new Uint8Array(await resp.arrayBuffer()));
    signal?.throwIfAborted();
    const shape = provider.readDsk(name, bytes);
    this.checkDskFrame(name, shape.centerId, shape.frame);
    const material = new THREE.MeshStandardMaterial({ color: this.dskColor(geo), roughness: 1, metalness: 0 });
    const mesh = new THREE.Mesh(dskToBufferGeometry(shape), material);
    const stored = mesh.geometry.getAttribute('position').array;
    let roundingKm = 0;
    for (let i = 0; i < stored.length; i++) roundingKm = Math.max(roundingKm, Math.abs(stored[i]! - shape.vertices[i]!));
    // Coordinate-wise maximum bounds the displacement of every point on
    // its corresponding source triangle (convex weights). Source accuracy
    // and discrepancy from other mission meshes are separate quantities.
    mesh.userData.dskRoundingKm = roundingKm * Math.sqrt(3);
    // Accelerate this authoritative surface only; preserve native plate/index
    // order for probe normals and provenance. Other scene meshes are untouched.
    mesh.geometry.boundsTree = await buildIndirectBvh(mesh.geometry);
    if (signal?.aborted) {
      mesh.geometry.dispose();
      material.dispose();
      signal.throwIfAborted();
    }
    mesh.geometry.addEventListener('dispose', () => { mesh.geometry.boundsTree = undefined; });
    mesh.raycast = acceleratedRaycast;
    mesh.userData.dskSurface = true;
    mesh.name = `${this.body.name} DSK`;
    const group = new THREE.Group();
    group.add(mesh);
    return group;
  }

  /** The TimeSwitched entries, when the body's geometry is one; see `applyTimeSwitch`. */
  private timeSwitch: { startEt: number; endEt: number; object: THREE.Object3D }[] | null = null;

  /**
   * Load a `TimeSwitched` geometry: one shape per time window, drawn only
   * inside its window (Cosmographia's `sequence`). Rosetta is the case this is
   * for: its bus with Philae attached until separation, the bare bus after.
   *
   * Each entry is a `Dsk` or a `Mesh`. A Dsk entry is body-fixed km as it
   * stands; a Mesh entry carries its own `size`, `meshRotation` and
   * `meshOffset`, applied to that entry alone. The whole set is installed as
   * one model, so sizing, picking and labels see the union of the shapes.
   * An entry that fails to load is reported and left out; the rest still draw.
   */
  async loadTimeSwitched(
    entries: readonly TimeSwitchedEntry[],
    scaleFactor: number,
    provider: DskShapeProvider | null,
    modelResolver?: ModelResolver,
  ): Promise<void> {
    if (this.loadedModel) return;
    this.loadedModel = true;
    const loads = entries.map(async (entry) => {
      const geo = entry.geometry;
      const source = typeof geo.source === 'string' ? geo.source : undefined;
      const url = source ? modelResolver?.(source) : undefined;
      const type = geo.type;
      const role = `timeSwitched:${type}`;
      if (!source || !url) {
        this.assets?.fail({ kind: 'model', owner: this.body.name, role, url: source ?? '' }, 'TimeSwitched entry source did not resolve to a URL');
        return null;
      }
      if (type === 'Dsk' && !provider) {
        this.assets?.fail({ kind: 'model', owner: this.body.name, role, url }, 'reading a DSK needs a SPICE engine, and this scene has none');
        return null;
      }
      const load = type === 'Dsk'
        ? this.buildDskObject(url, provider!, source, geo)
        : type === 'Mesh'
          ? this.fetchModel(source.split('.').pop()?.toLowerCase() ?? '', url, source, modelResolver, geo).then((o) => alignMeshEntry(o, geo))
          : Promise.reject(new Error(`TimeSwitched entries must be Dsk or Mesh, not ${String(type)}`));
      this.assets?.track({ kind: 'model', owner: this.body.name, role, url }, load);
      try {
        return { startEt: entry.startEt, endEt: entry.endEt, object: await load };
      } catch (e) {
        console.warn(`[Cosmolabe] ${this.body.name}: TimeSwitched entry ${source} failed: ${e instanceof Error ? e.message : e}`);
        return null;
      }
    });
    const loaded = (await Promise.all(loads)).filter((x): x is NonNullable<typeof x> => x !== null);
    if (loaded.length === 0) return;
    const group = new THREE.Group();
    for (const l of loaded) group.add(l.object);
    this.timeSwitch = loaded;
    this.installModel(group, scaleFactor, true);
    if (this.lastEt !== undefined) this.applyTimeSwitch(this.lastEt);
  }

  private lastEt: number | undefined;

  /** Show only the TimeSwitched entry whose window holds `et` (start inclusive, end exclusive). */
  private applyTimeSwitch(et: number): void {
    if (!this.timeSwitch) return;
    for (const e of this.timeSwitch) e.object.visible = et >= e.startEt && et < e.endEt;
  }

  private dskColor(geo: Record<string, unknown>): THREE.ColorRepresentation {
    const c = geo.color ?? this.body.geometryData?.color;
    if (Array.isArray(c) && c.length >= 3) return new THREE.Color(c[0] as number, c[1] as number, c[2] as number);
    if (typeof c === 'string') return c;
    return DEFAULT_BODY_COLORS[this.body.classification ?? ''] ?? 0xcccccc;
  }

  /** Refuse known incompatible coordinates; a NAIF structure origin is distinct from its spacecraft CoM. */
  private checkDskFrame(name: string, centerId: number, frame: string): void {
    const naifId = this.body.naifId;
    if (naifId != null && centerId !== naifId) {
      throw new Error(`DSK ${name} describes NAIF body ${centerId}, but it is drawn on ${this.body.name} (${naifId}); use the DSK origin's trajectory`);
    }
    const rotation = this.body.rotation;
    if (!rotation) {
      console.warn(`[Cosmolabe] ${this.body.name} has a DSK surface but no rotationModel; the shape will not turn with the body`);
      return;
    }
    if (frame && rotation instanceof SpiceRotation && rotation.bodyFixedFrame.toUpperCase() !== frame.toUpperCase()) {
      throw new Error(`DSK ${name} is in frame ${frame}, but ${this.body.name} rotates into ${rotation.bodyFixedFrame}`);
    }
  }

  /**
   * Put a parsed model in place of the placeholder sphere: sizing, the model
   * render layer, shadows and the log-depth strip. `bodyFixedKm` marks geometry
   * that is already km in the body-fixed frame (a DSK), which skips the
   * catalog's size and mesh-alignment fields.
   */
  private installModel(object: THREE.Object3D, scaleFactor: number, bodyFixedKm: boolean): void {
    const geo: Record<string, unknown> = bodyFixedKm ? {} : (this.body.geometryData ?? {});

    // Store mesh rotation for composition with SPICE attitude (Cosmographia quaternion: [w, x, y, z])
    const meshRotation = geo.meshRotation as number[] | undefined;
    if (meshRotation && meshRotation.length >= 4) {
      this.meshRotationQ.set(
        meshRotation[1] as number,
        meshRotation[2] as number,
        meshRotation[3] as number,
        meshRotation[0] as number,
      );
    }

    // Compute bounding box for size scaling
    const box = new THREE.Box3().setFromObject(object);
    const objectSize = new THREE.Vector3();
    box.getSize(objectSize);
    const maxExtent = Math.max(objectSize.x, objectSize.y, objectSize.z);
    // Cache for LabelManager screen-silhouette projection.
    this.modelLocalBox = box.clone();

    // Analyze model geometry: identify key features and suggest meshRotation
    this.analyzeModelGeometry(object, box);

    // Scale: "size" field is diameter in km; scale model to fit
    const sizeKm = (geo.size as number) ?? (geo.scale as number) ?? 0;
    if (sizeKm > 0 && maxExtent > 0) {
      this.modelBaseScale = (sizeKm / maxExtent) * scaleFactor;
      // Update displayRadius to match actual model size (diameter/2)
      this.displayRadius = sizeKm / 2;
    } else {
      // No size specified — assume model is in km, apply scene scale factor
      this.modelBaseScale = scaleFactor;
      // Update displayRadius from model's actual extent (in km)
      this.displayRadius = maxExtent / 2;
    }
    // Either branch replaces the classification fallback with a measured size.
    this._hasMeasuredRadius = true;
    object.scale.setScalar(this.modelBaseScale);

    // Apply mesh offset (in model-native units, re-centers geometry on body position)
    const meshOffset = geo.meshOffset as number[] | undefined;
    if (meshOffset && meshOffset.length >= 3) {
      object.position.set(
        meshOffset[0] * this.modelBaseScale,
        meshOffset[1] * this.modelBaseScale,
        meshOffset[2] * this.modelBaseScale,
      );
    }

    // Art models use layer 1 with tight standard depth. Physical DSK meshes
    // share layer 0 and logarithmic depth with globes and trajectories.
    const emissiveModel = this.body.classification === 'star' || this.body.geometryData?.emissive === true;
    // Three.js shadow-map casting flag, read from the catalog. Used by the
    // sun DirectionalLight to render this mesh's silhouette into the shadow
    // map, which the parent body's terrain shader then samples. Independent
    // of the eclipse-shadow analytical system.
    const castShadowFlag = this.body.geometryData?.castShadow === true;
    let hasArtModel = false;
    object.traverse((child) => {
      const dskSurface = isMesh(child) && child.userData.dskSurface === true;
      if (isMesh(child) && !dskSurface) hasArtModel = true;
      // Physical DSKs share globe/trajectory depth. Art models retain their
      // separate tight-depth pass; drawing DSKs there paints over foregrounds.
      child.layers.set(dskSurface ? 0 : 1);
      if (emissiveModel) child.layers.enable(BLOOM_LAYER);
      if (castShadowFlag && isMesh(child)) child.castShadow = true;

      if (isMesh(child)) {
        if (!child.material) {
          child.material = new THREE.MeshPhongMaterial({
            color: DEFAULT_BODY_COLORS[this.body.classification ?? ''] ?? 0xcccccc,
          });
        }
      }
    });
    this.applyModelShaders(object);
    object.layers.set(hasArtModel ? 1 : 0);

    // Replace placeholder sphere with loaded model
    this.mesh.visible = false;
    if (this.dskProxy) this.dskProxy.visible = false;
    this.modelContainer = object;
    this.add(object);

  }

  /**
   * Model material shaders: art models leave logarithmic depth for the tight
   * model pass; every model receives eclipse shadows, and, in or near a body's
   * atmosphere, that body's Sun extinction, sky light and haze (#209, #210).
   * Re-run when the atmosphere changes; `needsUpdate` recompiles.
   */
  private applyModelShaders(object: THREE.Object3D, recompile = false): void {
    const receiveShadow = this.shadowEnabled;
    const su = this.shadowUniforms;
    const atm = receiveShadow ? this.modelAtmosphere : null;
    object.traverse((child) => {
      if (!isMesh(child)) return;
      const dskSurface = child.userData.dskSurface === true;
      const logDepth = dskSurface || child.userData.dskProxy === true;
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const mat of mats) {
        const dskBaseMap = dskSurface && mat instanceof THREE.MeshStandardMaterial && mat.map && this.dskBaseMap;
        const cube = dskSurface && this.basemapProvider ? this.dskTiles : null;
        const solar = dskSurface ? this.dskSolarShadow : null;
        cube?.unbindCoarseMaterial(mat);
        mat.onBeforeCompile = (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }) => {
          if (dskBaseMap) injectDskBaseMap(shader, dskBaseMap.opacity, dskBaseMap.nearest);
          cube?.applyDisplay(shader);
          solar?.inject(shader, DSK_KM_TO_METERS, this.staticDskCasters ? 0 : null);
          if (!logDepth) {
            shader.vertexShader = shader.vertexShader
              .replace('#include <logdepthbuf_pars_vertex>', '')
              .replace('#include <logdepthbuf_vertex>', '');
            shader.fragmentShader = shader.fragmentShader
              .replace('#include <logdepthbuf_pars_fragment>', '')
              .replace('#include <logdepthbuf_fragment>', '');
          }
          if (receiveShadow) injectShadowIntoShader(shader, su);
          // After the shadow injection: it owns uTerrainSunVisibility.
          if (atm) injectAtmosphericLightingIntoShader(shader, atm as unknown as Record<string, { value: unknown }>, true);
        };
        mat.customProgramCacheKey = () => `${logDepth ? 'dsk_logdepth' : 'model_nologdepth'}${dskBaseMap ? '_basemap' : ''}${receiveShadow ? '_shadow_v2' : ''}${atm ? '_atm_v3' + aerialPerspectiveCacheKey(atm as unknown as Record<string, { value: unknown }>) : ''}${solar ? (solar.globalOnly ? '_irregular_global_sun' : '_irregular_sun') : ''}${cube ? '_baked_display' : ''}${cube?.config.photometry ? '_photometry' : ''}`;
        if (cube && solar && !this.authoringMaterials.has(mat)) {
          this.authoringMaterials.add(mat);
          drawsAuthoredColour(mat, () => this.dskSolarShadow?.showsDiagnostic ?? false);
        }
        cube?.bindCoarseMaterial(mat);
        if (recompile) mat.needsUpdate = true;
      }
    });
  }

  /** One strip per camera: the main view and an instrument's alternate every frame. */
  private readonly limbs = new Map<THREE.Camera, GlobeLimb>();
  private limb: GlobeLimb | null = null;

  /**
   * Draw this globe out to its exact horizon for the camera about to be used. A displaced globe
   * has no exact horizon, and streamed terrain hides the globe altogether.
   */
  updateLimb(camera: THREE.Camera, pixelAngle: number, viewAngle: number): void {
    if (this.body.geometryType !== 'Globe' || this.sunVisual || this.body.geometryData?.displacementMap) return;
    let limb = this.limbs.get(camera);
    if (!limb) {
      // An instrument view that was closed and opened again has another camera: the oldest strip goes.
      if (this.limbs.size > 1) { const [old, strip] = this.limbs.entries().next().value!; this.limbs.delete(old); this.remove(strip); strip.dispose(); }
      this.limbs.set(camera, limb = new GlobeLimb(this.mesh));
      this.add(limb);
    }
    for (const other of this.limbs.values()) other.visible = false;
    limb.update(camera, pixelAngle, viewAngle);
    this.limb = limb;
  }

  /** The strip between this globe's triangles and its horizon, if the last `updateLimb` for this camera draws one. */
  drawnLimb(camera: THREE.Camera): GlobeLimb | null {
    const limb = this.limbs.get(camera);
    return limb?.visible && this.mesh.visible ? limb : null;
  }

  /** How far below the reference surface this body's drawn ground can lie in the view last given to `updateLimb`, km. Real basins: Mars 8.2, Earth 11, the Moon 9. */
  get surfaceDepthKm(): number {
    return this.mesh.visible && !this.body.geometryData?.displacementMap ? this.limb?.overlap ?? 0 : 0.0025 * this.displayRadius;
  }

  private readonly authoringMaterials = new WeakSet<THREE.Material>();
  private modelAtmosphere: AerialPerspectiveUniforms | null = null;
  get modelAtmosphereUniforms(): AerialPerspectiveUniforms | null { return this.modelAtmosphere; }

  /**
   * Light and haze this body's model with the atmosphere it is in, near or behind, or none.
   * Cheap when unchanged; call every frame.
   */
  setModelAtmosphere(uniforms: AerialPerspectiveUniforms | null): void {
    if (uniforms === this.modelAtmosphere) return;
    this.modelAtmosphere = uniforms;
    if (this.modelContainer) this.applyModelShaders(this.modelContainer, true);
    if (this.dskProxy) this.applyModelShaders(this.dskProxy, true);
  }

  /**
   * Enable eclipse shadow receiving on this body's placeholder sphere material.
   * No-op for stars and emissive bodies. Safe to call multiple times.
   * Must be called before loadModel() for the shadow to apply to loaded models.
   */
  enableShadowReceiving(): void {
    if (this.shadowEnabled) return;
    if (this.body.classification === 'star' || this.body.geometryData?.emissive === true) return;
    this.shadowEnabled = true;

    const su = this.shadowUniforms;
    const mat = this.mesh.material as THREE.Material & {
      onBeforeCompile?: (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }, renderer: unknown) => void;
      customProgramCacheKey?: () => string;
      needsUpdate: boolean;
    };

    // Bind to mat so prototype methods (e.g. default customProgramCacheKey which reads
    // this.onBeforeCompile) don't fail when called without a receiver.
    const prevOBC = mat.onBeforeCompile?.bind(mat);
    const prevKey = mat.customProgramCacheKey();
    mat.onBeforeCompile = (shader, renderer) => {
      prevOBC?.(shader, renderer);
      injectShadowIntoShader(shader, su);
    };
    mat.customProgramCacheKey = () => prevKey + '_shadow_v2';
    mat.needsUpdate = true;

    // Also enable on terrain tiles if already initialized
    this.terrainManager?.enableShadowReceiving(this.shadowUniforms);
  }

  /**
   * Enable aerial-perspective compositing on this body's placeholder sphere
   * material and any terrain tiles. Mirrors enableShadowReceiving — composes
   * with whatever onBeforeCompile already exists. The uniforms object is
   * shared by reference; UniverseRenderer updates it per-frame for moving sun
   * and camera. No-op for stars and emissive bodies.
   */
  enableAerialPerspective(uniforms: AerialPerspectiveUniforms): void {
    if (this.aerialPerspectiveEnabled) return;
    if (this.body.classification === 'star' || this.body.geometryData?.emissive === true) return;
    this.aerialPerspectiveEnabled = true;
    this.aerialPerspectiveUniforms = uniforms;
    // Share live scene-space eclipse and ring inputs with AP sample visibility.
    Object.assign(uniforms, this.shadowUniforms, this.ringShadowUniforms);

    const mat = this.mesh.material as THREE.Material & {
      onBeforeCompile?: (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }, renderer: unknown) => void;
      customProgramCacheKey?: () => string;
      needsUpdate: boolean;
    };

    const prevOBC = mat.onBeforeCompile?.bind(mat);
    mat.onBeforeCompile = (shader, renderer) => {
      prevOBC?.(shader, renderer);
      injectAerialPerspectiveIntoShader(
        shader, uniforms as unknown as Record<string, { value: unknown }>,
        !this.body.geometryData?.displacementMap,
      );
    };
    // Bump cache key so the program is recompiled with both injections combined.
    const prevKey = (mat.customProgramCacheKey ?? (() => ''))();
    mat.customProgramCacheKey = () => prevKey + '_ap_v6' + aerialPerspectiveCacheKey(uniforms as unknown as Record<string, { value: unknown }>);
    mat.needsUpdate = true;

    // Forward to terrain tiles if already initialized (or queued for future tiles).
    this.terrainManager?.enableAerialPerspective(uniforms);
  }

  /**
   * Enable ring-on-body shadow receiving on this body's placeholder sphere
   * material. The ring texture, inner/outer radii (in scene units), and a
   * per-frame frame (center + normal) are sampled in the fragment shader to
   * project the rings' opacity onto the body as a dark stripe.
   *
   * Composes with whatever onBeforeCompile is already installed (eclipse
   * shadow, aerial perspective). Requires enableShadowReceiving to have run
   * first because the ring-shadow GLSL reuses SHADOW_FRAG_PARS uniforms.
   * No-op for stars and emissive bodies.
   */
  enableRingShadowReceiving(texture: THREE.Texture, innerRadius: number, outerRadius: number): void {
    if (this.body.classification === 'star' || this.body.geometryData?.emissive === true) return;
    const u = this.ringShadowUniforms;
    u.uRingMap.value = texture;
    u.uRingInnerRadius.value = innerRadius;
    u.uRingOuterRadius.value = outerRadius;
    // A later call (the loaded texture replacing RING_TEXTURE_PENDING) keeps the ring program variant.
    if (this.ringShadowEnabled) return;
    this.ringShadowEnabled = true;

    const mat = this.mesh.material as THREE.Material & {
      onBeforeCompile?: (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }, renderer: unknown) => void;
      customProgramCacheKey?: () => string;
      needsUpdate: boolean;
    };

    const prevOBC = mat.onBeforeCompile?.bind(mat);
    mat.onBeforeCompile = (shader, renderer) => {
      prevOBC?.(shader, renderer);
      injectRingShadowIntoShader(shader, u as unknown as Record<string, { value: unknown }>);
    };
    const prevKey = (mat.customProgramCacheKey ?? (() => ''))();
    mat.customProgramCacheKey = () => prevKey + '_rs_v2';
    mat.needsUpdate = true;
  }

  /**
   * Apply this body's atmospheric shader effects to a consumer-supplied
   * material. Wraps the material's `onBeforeCompile` so the per-frame
   * uniforms cosmolabe maintains on the body's main mesh also drive shading
   * on the consumer's mesh.
   *
   * Use this for child meshes parented to a BodyMesh that should render as
   * if they live inside the body's atmosphere — e.g. cloud shells, ice
   * extents, surface decorations.
   *
   * @param opts.shadow Inject eclipse-shadow occlusion. Default true.
   * @param opts.aerialPerspective Inject atmospheric scattering / extinction
   *        (integrated over the atmospheric portion of the view ray). Default true.
   *
   * Skips silently when this body has neither effect active (stars, emissive
   * bodies, bodies with no atmosphere). Safe to call once per material.
   */
  applyAtmosphericsToChildMaterial(
    material: THREE.Material,
    opts: { shadow?: boolean; aerialPerspective?: boolean } = {},
  ): void {
    if (this.body.classification === 'star' || this.body.geometryData?.emissive === true) return;
    const wantShadow = opts.shadow ?? true;
    const wantAP = opts.aerialPerspective ?? true;

    const su = wantShadow && this.shadowEnabled ? this.shadowUniforms : null;
    const apu = wantAP ? this.aerialPerspectiveUniforms : null;
    if (!su && !apu) return;

    const mat = material as THREE.Material & {
      onBeforeCompile?: (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }, renderer: unknown) => void;
      customProgramCacheKey?: () => string;
      needsUpdate: boolean;
    };

    // Material is expected to be fresh (never compiled). We replace
    // `onBeforeCompile` outright and set a stable `customProgramCacheKey`
    // — same shape TerrainManager.customizeTileMaterial uses for tile
    // materials. The "wrap previous + set needsUpdate" pattern used by the
    // body's own enable* methods is for materials that may already have
    // compiled; on a fresh transparent child material it breaks rendering
    // in some Three.js paths.
    mat.onBeforeCompile = (shader) => {
      if (su) injectShadowIntoShader(shader, su);
      if (apu) injectAerialPerspectiveIntoShader(shader, apu as unknown as Record<string, { value: unknown }>);
    };
    const suffix = (su ? '_shadow_v2' : '') + (apu ? '_ap_v4' : '') + '_child';
    mat.customProgramCacheKey = () => suffix + (apu ? aerialPerspectiveCacheKey(apu as unknown as Record<string, { value: unknown }>) : '');
  }

  /** Update ring-on-body frame in world space (per-frame). */
  setRingShadowFrame(centerWorld: THREE.Vector3, normalWorld: THREE.Vector3): void {
    const u = this.ringShadowUniforms;
    u.uRingCenterWorld.value.copy(centerWorld);
    u.uRingNormalWorld.value.copy(normalWorld);
  }

  /** Update eclipse shadow occluder uniforms for this frame. Call after body positions are updated. */
  setShadowOccluders(
    occluders: { pos: THREE.Vector3; radius: number }[],
    sunPos: THREE.Vector3,
    sunRadius: number,
  ): void {
    const u = this.shadowUniforms;
    const count = Math.min(occluders.length, MAX_SHADOW_OCCLUDERS);
    u.uShadowOccluderCount.value = count;
    u.uSunWorldPos.value.copy(sunPos);
    u.uSunRadius.value = sunRadius;
    for (let i = 0; i < count; i++) {
      u.uShadowOccluderPos.value[i].copy(occluders[i].pos);
      u.uShadowOccluderRadius.value[i] = occluders[i].radius;
    }
  }

  /**
   * Length of this body's axes, in km: twice the effective display radius,
   * so they clear the surface. The effective radius is the loaded model's
   * when there is one. Shared by these axes and the analytical body axes
   * (`SpatialRelationshipLayer`), so both agree on one size.
   */
  axesLengthKm(): number {
    return this.displayRadius * 2;
  }

  /** Show or hide body-fixed orientation axes (red=X/prime meridian, green=Y, blue=Z/pole). */
  showAxes(show: boolean): void {
    this.axesVisible = show;
    if (show && !this.axesHelper) {
      // Unit axes, scaled each frame: a model loaded later changes the display radius.
      this.axesHelper = new THREE.AxesHelper(1);
      this.axesHelper.scale.setScalar(this.axesLengthKm() * this.scaleFactor);
      this.axesHelper.renderOrder = 999;
      (this.axesHelper.material as THREE.Material).depthTest = false;
      this.add(this.axesHelper);
    }
    if (this.axesHelper) {
      this.axesHelper.visible = show;
    }
  }

  /** Canonical physical coordinates shared by grid, probe and coordinate entry. */
  get surfaceCoordinates(): SurfaceCoordinates | null {
    const coordinates = bodySurfaceCoordinates(this.body);
    if (!coordinates) return null;
    const datum = this.terrainDatum;
    return { ...coordinates, frame: this.bodyFixedFrame, ...(datum && isSupportedGeodeticDatum(datum) ? { datum, latitudeType: 'geodetic' as const } : {}) };
  }

  showGrid(show: boolean, labels = this.gridLabelsVisible, settings?: GridSettings): void {
    this.gridVisible = show;
    this.gridLabelsVisible = labels;
    const coordinates = this.surfaceCoordinates;
    if (show && coordinates && this.body.geometryType === 'Globe' && !this.graticule) {
      this.graticule = new AdaptiveGraticule(this, coordinates);
      this.terrainManager?.enableGraticule(this.graticule.uniforms, this.graticule.bodyFromWorld);
      for (const overlay of this.surfaceOverlays) {
        overlay.tiles.forEachLoadedModel((scene: THREE.Object3D) => this.graticule!.attachSurfaceOverlay(scene));
        overlay.tiles.addEventListener('load-model', event => {
          const scene = (event as unknown as { scene?: THREE.Object3D }).scene;
          if (scene) this.graticule?.attachSurfaceOverlay(scene);
          this.graticule?.invalidateSurface();
        });
        overlay.tiles.addEventListener('dispose-model', () => this.graticule?.invalidateSurface());
      }
    }
    if (this.graticule && coordinates) {
      const key = JSON.stringify(coordinates);
      if (key !== this.gridCoordinateKey) { this.gridCoordinateKey = key; this.graticule.setCoordinates(coordinates); }
    }
    this.graticule?.configure(show, labels, settings);
  }

  updateGrid(camera: THREE.PerspectiveCamera, viewport: { width: number; height: number; pixelRatio?: number }, labels: LabelManager | null, occluders?: readonly BodyMesh[]): void {
    this.graticule?.update(camera, viewport, labels, occluders);
  }

  setGridCameraRelativeOrigin(origin: THREE.Vector3 | null): void { this.graticule?.setCameraRelativeOrigin(origin); }

  setGridAnnotationScene(scene: THREE.Scene): void { this.graticule?.setAnnotationScene(scene); }

  get gridMetrics() { return this.graticule?.metrics ?? null; }

  /** Update position from absolute coordinates (km) and apply rotation. */
  updatePosition(absolutePos: [number, number, number], et: number, scaleFactor: number): void {
    this.scaleFactor = scaleFactor;
    this.lastEt = et;
    this.applyTimeSwitch(et);
    this.position.set(
      absolutePos[0] * scaleFactor,
      absolutePos[1] * scaleFactor,
      absolutePos[2] * scaleFactor,
    );
    this.axesHelper?.scale.setScalar(this.axesLengthKm() * scaleFactor);

    // Apply rotation if available (try/catch: CK-based rotations may not cover all times)
    if (this.body.attached && !this.userVisible) return;
    try {
      const q = this.body.rotationAt(et);
      const rotation = this.body.rotation;
      if (!q && this.body.geometryData?.requireAttitude === true) {
        throw new Error('No rotation model is available for this geometry');
      }
      if (q && rotation) {
        const target = this.modelContainer ?? this.mesh;
        // Compose the body→world orientation in core so position (Universe)
        // and orientation (here) share ONE obliquity implementation — see
        // composeBodyToWorldQuat. It conjugates the source→body rotation and
        // composes the source→EclipticJ2000 frame alignment (the ~23.4°
        // obliquity for EquatorJ2000-sourced rotations like Earth's; identity
        // for ECLIPJ2000 / SPICE-named frames). Returns [w,x,y,z]; THREE
        // stores [x,y,z,w].
        const bw = composeBodyToWorldQuat(q, rotation.sourceFrame, undefined, et, this.frames);
        const bodyToWorld = _tmpQ.set(bw[1], bw[2], bw[3], bw[0]);
        // Compose: (body → world) * (model → body) = model → world
        target.quaternion.multiplyQuaternions(bodyToWorld, this.meshRotationQ);
        if (this.axesHelper) {
          // Axes show the body frame oriented in world space.
          this.axesHelper.quaternion.copy(bodyToWorld);
        }
      }
      if (this.body.rotation?.bodyFixedFrame?.startsWith('MOON_')) this.visible = this._userVisible && this._present;
      this._rotationFailed = false;
      if (!this.attitudeAvailable && this.axesHelper) this.axesHelper.visible = this.axesVisible;
      this.attitudeAvailable = true;
      this.attitudeUnavailableReason = null;
    } catch (err) {
      const reason = err instanceof StateUnavailableError ? err.availability.reason : 'error';
      const expected = err instanceof StateUnavailableError && reason !== 'error';
      if (err instanceof StateUnavailableError || this.body.geometryData?.requireAttitude === true) {
        // Keep the position marker while the model's attitude is unavailable.
        this.attitudeAvailable = false;
        this.attitudeUnavailableReason =
          reason === 'gap' || reason === 'before-coverage' || reason === 'after-coverage' ? 'coverage'
            : reason === 'pending' ? 'pending' : expected ? 'unavailable' : 'error';
        if (this.axesHelper) this.axesHelper.visible = false;
        if (expected) return;
      }
      // Explicit lunar orientation cannot use a stale or identity attitude.
      if (this.body.rotation?.bodyFixedFrame?.startsWith('MOON_')) this.visible = false;
      if (!this._rotationFailed) {
        console.warn(`[Cosmolabe] Rotation failed for "${this.body.name}":`, (err as Error)?.message ?? err);
        this._rotationFailed = true;
      }
    }
  }

  /** A `Point` body has a position and no physical extent: only its glyph marks it. */
  get isPoint(): boolean { return this.body.geometryType === 'Point'; }

  private getDisplayRadius(): number {
    if (this.isPoint) return 0;
    if (this.body.radii) {
      return Math.max(this.body.radii[0], this.body.radii[1], this.body.radii[2]);
    }
    // Fallback display sizes by classification
    switch (this.body.classification) {
      case 'star': return 696000;    // Sun ~696,000 km
      case 'planet': return 6371;    // Earth-like default
      case 'moon': return 1737;
      case 'spacecraft': return 10;
      case 'instrument': return 1;   // Instrument on a spacecraft
      default: return 100;
    }
  }

  /**
   * Analyze model geometry to identify key spacecraft features (dish, boom)
   * and compute/log the meshRotation quaternion analytically.
   * TODO: Fix 180° Y-axis offset — computed quaternion is in the wrong hemisphere.
   * The analytical value needs premultiplication by [0,0,1,0] (180° Y) to match reality.
   */
  private analyzeModelGeometry(object: THREE.Object3D, bbox: THREE.Box3): void {
    const bboxSize = new THREE.Vector3();
    const bboxCenter = new THREE.Vector3();
    bbox.getSize(bboxSize);
    bbox.getCenter(bboxCenter);
    // console.log(`[Cosmolabe] Model ${this.body.name}: bbox size (${bboxSize.x.toFixed(2)}, ${bboxSize.y.toFixed(2)}, ${bboxSize.z.toFixed(2)}), center (${bboxCenter.x.toFixed(2)}, ${bboxCenter.y.toFixed(2)}, ${bboxCenter.z.toFixed(2)})`);

    // 1. Collect per-mesh data: name, vertex count, center, average normal, coherence
    object.updateMatrixWorld(true);
    interface MeshInfo {
      name: string;
      vertexCount: number;
      center: THREE.Vector3;
      avgNormal: THREE.Vector3;
      /** 0-1: how aligned normals are (1 = flat surface like a dish, 0 = sphere) */
      coherence: number;
    }
    const meshInfos: MeshInfo[] = [];
    const allVertices: THREE.Vector3[] = [];

    object.traverse((child) => {
      if (!isMesh(child) || !child.geometry) return;
      const pos = child.geometry.getAttribute('position');
      const norm = child.geometry.getAttribute('normal');
      if (!pos) return;

      const center = new THREE.Vector3();
      const normalSum = new THREE.Vector3();
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(child.matrixWorld);

      for (let i = 0; i < pos.count; i++) {
        const v = new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i));
        v.applyMatrix4(child.matrixWorld);
        center.add(v);
        allVertices.push(v);

        if (norm) {
          const n = new THREE.Vector3(norm.getX(i), norm.getY(i), norm.getZ(i));
          n.applyMatrix3(normalMatrix);
          normalSum.add(n);
        }
      }

      center.divideScalar(pos.count);
      const coherence = norm ? normalSum.length() / pos.count : 0;
      const avgNormal = normalSum.normalize();

      meshInfos.push({ name: child.name || '(unnamed)', vertexCount: pos.count, center, avgNormal, coherence });
    });

    // Log meshes sorted by vertex count
    // console.log(`[Cosmolabe] Model meshes (${meshInfos.length} total, ${allVertices.length} verts):`);
    for (const m of meshInfos.sort((a, b) => b.vertexCount - a.vertexCount).slice(0, 15)) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- read by the commented-out diagnostic log
      const c = m.center;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- read by the commented-out diagnostic log
      const n = m.avgNormal;
      // console.log(`  "${m.name}": ${m.vertexCount} verts, center=(${c.x.toFixed(2)},${c.y.toFixed(2)},${c.z.toFixed(2)}), normal=(${n.x.toFixed(3)},${n.y.toFixed(3)},${n.z.toFixed(3)}), coherence=${m.coherence.toFixed(3)}`);
    }

    // 2. Compute centroid
    const centroid = new THREE.Vector3();
    for (const v of allVertices) centroid.add(v);
    centroid.divideScalar(allVertices.length);
    // console.log(`[Cosmolabe] Centroid: (${centroid.x.toFixed(2)},${centroid.y.toFixed(2)},${centroid.z.toFixed(2)})`);

    // 3. Identify features by mesh name (case-insensitive substring match)
    const findMesh = (keywords: string[]) =>
      meshInfos.find(m => keywords.some(k => m.name.toLowerCase().includes(k)));

    const dishMesh = findMesh(['dish', 'hga', 'antenna_main']);
    const huygensMesh = findMesh(['huygens']);

    if (dishMesh) {
      // HGA boresight: direction from centroid toward the dish center (outward from spacecraft)
      const hgaDir = dishMesh.center.clone().sub(centroid).normalize();
      // console.log(`[Cosmolabe] HGA dish: "${dishMesh.name}" at (${dishMesh.center.x.toFixed(2)},${dishMesh.center.y.toFixed(2)},${dishMesh.center.z.toFixed(2)}), boresight dir=(${hgaDir.x.toFixed(3)},${hgaDir.y.toFixed(3)},${hgaDir.z.toFixed(3)})`);

      // Second constraint: Huygens probe position → body +X, or fallback to geometric analysis
      let secondDir: THREE.Vector3;
      let secondBodyDir: THREE.Vector3;
      if (huygensMesh) {
        secondDir = huygensMesh.center.clone().sub(centroid).normalize();
        secondBodyDir = new THREE.Vector3(1, 0, 0); // Huygens = body +X
        // console.log(`[Cosmolabe] Huygens: "${huygensMesh.name}" at (${huygensMesh.center.x.toFixed(2)},${huygensMesh.center.y.toFixed(2)},${huygensMesh.center.z.toFixed(2)}), dir=(${secondDir.x.toFixed(3)},${secondDir.y.toFixed(3)},${secondDir.z.toFixed(3)})`);
      } else {
        // Fallback: farthest vertex from centroid (likely boom tip) → body +Y
        let maxDist = 0;
        let tip = centroid.clone();
        for (const v of allVertices) {
          const d = v.distanceTo(centroid);
          if (d > maxDist) { maxDist = d; tip = v.clone(); }
        }
        secondDir = tip.clone().sub(centroid).normalize();
        secondBodyDir = new THREE.Vector3(0, 1, 0); // boom = body +Y
        // console.log(`[Cosmolabe] Boom tip: (${tip.x.toFixed(2)},${tip.y.toFixed(2)},${tip.z.toFixed(2)}), dir=(${secondDir.x.toFixed(3)},${secondDir.y.toFixed(3)},${secondDir.z.toFixed(3)})`);
      }

      // 4. Compute rotation from two direction pairs:
      //    modelDir1 → bodyDir1 (HGA boresight → +Z)
      //    modelDir2 → bodyDir2 (Huygens → +X, or boom → +Y)
      const bodyHGA = new THREE.Vector3(0, 0, 1); // HGA boresight = body +Z

      // Orthonormalize model frame (primary: HGA direction)
      const mA = hgaDir.clone();
      const mB = secondDir.clone().sub(mA.clone().multiplyScalar(secondDir.dot(mA))).normalize();
      const mC = new THREE.Vector3().crossVectors(mA, mB);

      // Orthonormalize body frame (primary: +Z)
      const bA = bodyHGA.clone();
      const bB = secondBodyDir.clone().sub(bA.clone().multiplyScalar(secondBodyDir.dot(bA))).normalize();
      const bC = new THREE.Vector3().crossVectors(bA, bB);

      // Rotation = bodyFrame * modelFrame^(-1)
      const modelFrame = new THREE.Matrix4().makeBasis(mA, mB, mC);
      const bodyFrame = new THREE.Matrix4().makeBasis(bA, bB, bC);
      const rotation = bodyFrame.clone().multiply(modelFrame.clone().invert());

      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- read by the commented-out diagnostic log
      const q = new THREE.Quaternion().setFromRotationMatrix(rotation);
      // console.log(`[Cosmolabe] Computed meshRotation [w,x,y,z]: [${q.w.toFixed(4)}, ${q.x.toFixed(4)}, ${q.y.toFixed(4)}, ${q.z.toFixed(4)}]`);
    } else {
      // console.log(`[Cosmolabe] No dish mesh found — cannot compute meshRotation analytically`);
    }
  }

  /**
   * Apply scale factor to the placeholder mesh, accounting for triaxial ellipsoid ratios.
   * Use this instead of `mesh.scale.setScalar()` to preserve oblateness.
   */
  applyMeshScale(factor: number): void {
    this.mesh.scale.set(
      factor * this.ellipsoidRatios[0],
      factor * this.ellipsoidRatios[1],
      factor * this.ellipsoidRatios[2],
    );
  }

  /** Whether this body has streaming terrain active */
  get hasTerrain(): boolean { return this.terrainManager !== null; }
  /** Terrain-cast solar shadows (#205): per-frame update, status, toggle and debug view. Inert unless `terrain.solarShadows` is set. */
  updateSolarShadow(frame: SolarShadowFrame, views: readonly SolarShadowFrame[] = [], mainDrawn = true): void { this.terrainManager?.updateSolarShadow(frame, views, mainDrawn); }
  /** See `TerrainManager.viewShadowStatus`. */
  viewShadowStatus(camera: THREE.Camera | null, directions: readonly [number, number, number][], extent: { halfKm: number; pixelKm: number }): ViewSolarShadowStatus | null {
    return this.terrainManager?.viewShadowStatus(camera, directions, extent) ?? null;
  }
  /** Sun fraction this body's terrain leaves a scene point (a vehicle), this frame; 1 without terrain shadows. */
  solarSunFractionAt(scenePos: THREE.Vector3): number { return this.terrainManager?.solarSunFractionAt(scenePos) ?? 1; }
  /** Sunlight on this body relative to 1 AU, as drawn: see `solarIlluminance`. */
  setSolarIlluminance(value: number): void {
    this.shadowUniforms.uSolarIlluminance.value = value;
    if (this.dskTiles) this.dskTiles.solarIlluminance.value = value;
  }

  /** Dim this body's (model's) sunlight by the fraction of the Sun terrain leaves it (#205). */
  setTerrainSunVisibility(fraction: number): void { this.shadowUniforms.uTerrainSunVisibility.value = fraction; }
  get hasSolarShadow(): boolean { return this.terrainManager?.hasSolarShadow ?? false; }
  get solarShadowStatus(): SolarShadowStatus | null { return this.terrainManager?.solarShadowStatus ?? null; }
  /** See `UniverseRenderer.restartDetail`. */
  restartDetail(): void { this.terrainManager?.restartImageryDetail(); this.graticule?.restart(); }
  /** See `TerrainManager.restartSolarShadows`. */
  restartSolarShadows(budgetMs: number): void { this.terrainManager?.restartSolarShadows(budgetMs); }
  /** See `TerrainManager.solarShadowSettled`. */
  solarShadowSettled(camera: THREE.Camera | null): boolean { return this.terrainManager?.solarShadowSettled(camera) ?? true; }
  // Kept here as well, so a choice made before the terrain exists (it is created lazily) applies when it does.
  private solarShadowMode: 'off' | SolarShadowQuality | null = null;
  /** The viewer's terrain-shadow choice: `null` follows the catalog; `off`, or a quality that also turns it on. */
  setSolarShadowMode(mode: 'off' | SolarShadowQuality | null): void {
    this.solarShadowMode = mode;
    this.terrainManager?.applySolarShadowMode(mode);
    if (mode === 'off') this.dskSolarShadow?.release();
  }
  /**
   * Whether this body's terrain has heights a shadow can be built from, the effective mode, and, when shadows asked for
   * are off because of the device's texture units (#428), the mode asked for and why.
   */
  get solarShadowSupport(): { supported: boolean; mode: 'off' | SolarShadowQuality; bakedOnly: boolean; requested?: 'off' | SolarShadowQuality; limit?: TerrainTextureLimit | null } | null {
    const t = this.terrainManager;
    return t ? {
      supported: t.supportsSolarShadow,
      mode: t.solarShadowMode,
      requested: t.requestedSolarShadowMode,
      limit: t.solarShadowLimit,
      bakedOnly: this.visible && this.terrainVisible && t.surfaceStatus.tiles.drawn > 0 && t.surfaceIllumination === 'baked',
    } : this.dskSolarShadow ? {
      supported: true,
      mode: this.solarShadowMode ?? 'medium',
      bakedOnly: this.imageryLightingMode === 'original'
        && this.dskTileConfig?.imagery.some(layer => layer.id === this.surfaceBasemaps?.selected && layer.illumination === 'baked') === true,
    } : null;
  }
  get irregularShadowReady(): boolean | null { return this.dskSolarShadow?.ready ?? null; }
  setSolarShadowDebug(mode: SolarShadowDebugMode): void {
    this.terrainManager?.setSolarShadowDebug(mode);
    this.dskSolarShadow?.setDebug(mode);
  }
  get hasAcquiredImagery(): boolean {
    return this.terrainManager?.hasAcquiredImagery ?? this.dskTileConfig?.imagery.some(layer => layer.illumination === 'baked') ?? false;
  }

  setImageryLightingMode(mode: ImageryLightingMode): void {
    this.imageryLightingMode = mode;
    this.terrainManager?.setImageryLightingMode(mode);
    this.updateDskImagery();
  }

  setSurfaceLightingMode(mode: LightingMode): void {
    this.lightingMode = mode;
    const globe = this.lunarGlobeLighting;
    if (globe) {
      globe.natural.value = mode === 'natural';
      globe.nightFloor.value = mode === 'natural' ? LUNAR_NATURAL_NIGHT_FLOOR : LIGHTING_MODES[mode].bakedNightFloor;
      globe.surfaceAsIs.value = mode === 'flood' ? 1 : 0;
    }
    this.terrainManager?.setLightingMode(mode);
    this.updateDskImagery();
  }

  get surfaceAppearance(): SurfaceAppearanceSettings | null { return this.terrainManager?.surfaceAppearance ?? null; }
  get surfaceContourIntervalKm(): number | null { return this.terrainManager?.surfaceContourIntervalKm ?? null; }
  get surfaceAppearanceDatum() { return this.terrainManager?.surfaceAppearanceDatum ?? null; }
  get surfaceAppearanceStatus() { return this.terrainManager?.surfaceAppearanceStatus ?? null; }
  setSurfaceAppearance(settings: SurfaceAppearanceSettings): void { this.terrainManager?.setSurfaceAppearance(settings); }
  /** Decoded CPU terrain for physical-surface queries, or null without streamed terrain. */
  get terrainSampler(): TerrainSampler | null { return this.terrainManager?.sampler ?? null; }

  /**
   * Revision of the CPU terrain `sampleTerrain` answers from — the cube grids
   * when configured, the tile sampler otherwise — or null without terrain.
   * Not `terrainSampler.revision`, which cube grids never move.
   */
  get terrainRevision(): number | null { return this.terrainManager?.cpuRevision ?? null; }

  /** Get the terrain tile group for raycasting (null if no terrain or not visible) */
  get terrainTileGroup(): THREE.Object3D | null {
    return this.terrainManager?.group ?? null;
  }

  /** Conservative terrain interior, in scene units. Zero if unavailable. */
  get terrainInnerRadius(): number {
    return (this.terrainManager?.occlusionInnerRadiusKm ?? 0) * this.scaleFactor;
  }

  /**
   * Prepare this body's streamed surface (terrain or irregular shape) to be
   * drawn by a camera other than the main one: draw cull, terminator, solar
   * shadow and site tiles. Always paired with `endSurfaceView`, in a `finally`.
   */
  beginSurfaceView(camera: THREE.Camera): void {
    this.terrainManager?.beginViewPass(camera);
    this.updateDskDisplay(camera);
    this.showSurfaceTilesFor(camera);
  }

  /** Restore the main camera's state after `beginSurfaceView`. */
  endSurfaceView(mainCamera: THREE.Camera): void {
    this.terrainManager?.endViewPass();
    this.updateDskDisplay(mainCamera);
    this.showSurfaceTilesFor(mainCamera);
  }

  /** Pixels at which the streamed surface replaces the static one; 0 without streamed terrain. */
  get terrainShowAtPixels(): number { return this.terrainManager?.showAtPixels ?? 0; }
  /** The streamed surface is still replacing coarse geometry or imagery with the detail its views asked for. */
  get surfaceRefining(): boolean {
    const terrain = this.terrainManager, dsk = this.dskTiles?.tiles;
    if (!terrain && !dsk) return false;
    if (this._surfaceState === 'preloading' || this._surfaceState === 'waiting') return true;
    if (terrain && this._surfaceState !== 'streamed') return false;
    const network = terrain ? terrain.metrics.network : (dsk as unknown as { stats: { queued: number; downloading: number; parsing: number } }).stats;
    const imagery = terrain ? terrain.cubeImageryStats : this.dskTiles!.imagery?.stats;
    return network.queued + network.downloading + network.parsing > 0
      || !!imagery && imagery.fallbackBlocks > 0 && imagery.queued + imagery.inFlight > 0 && !imagery.budgetLimited;
  }

  /** Toggle debug tile bounds on terrain */
  setTerrainDebug(show: boolean): void {
    this.terrainManager?.setDebug(show);
  }

  /** Color terrain tiles by a diagnostic quantity; `'none'` restores normal rendering. */
  setTerrainDebugMode(mode: TerrainDebugMode): void {
    this.terrainManager?.setDebugMode(mode);
  }

  /** Active terrain debug surface mode, or null when this body has no streamed terrain. */
  get terrainDebugMode(): TerrainDebugMode | null {
    return this.terrainManager?.debugSurfaceMode ?? null;
  }

  /** Terrain cost/load snapshot, or null when this body has no streamed terrain. */
  get terrainMetrics(): TerrainPerformanceMetrics | null {
    return this.terrainManager?.metrics ?? null;
  }

  private surfaceObservation: string | null = null;
  private imagerySettingsRevision = 0;
  private surfaceViewKey(camera: THREE.Camera, renderer: THREE.WebGLRenderer, et: number): string {
    return JSON.stringify([et, camera.position.toArray(), camera.quaternion.toArray(), camera.projectionMatrix.elements,
      renderer.domElement.width, renderer.domElement.height, this.position.toArray(), this.mesh.quaternion.toArray(), this.visible, this.surfaceTransitionState, this.imagerySettingsRevision, this.terrainManager?.imageryTimeRevision ?? 0]);
  }
  /** Record the camera/configuration used by the main view's actual streaming update. */
  observeSurfaceView(camera: THREE.Camera, renderer: THREE.WebGLRenderer, et: number): void {
    this.surfaceObservation = this.terrainVisible && this.terrainManager?.viewUpdateSucceeded
      ? this.surfaceViewKey(camera, renderer, et) : null;
  }
  /** A camera/time/viewport/source change invalidates old counters until another streaming update. */
  surfaceViewIsCurrent(camera: THREE.Camera, renderer: THREE.WebGLRenderer, et: number): boolean {
    return this.surfaceObservation !== null && this.surfaceObservation === this.surfaceViewKey(camera, renderer, et);
  }

  /** Lightweight surface inventory observations, without memory accounting. */
  get terrainViewCoverage() { return this.terrainManager?.viewCoverage ?? null; }

  get terrainSurfaceStatus() { return this.terrainManager?.surfaceStatus ?? null; }

  /** Sample decoded CPU terrain. Null is the explicit unloaded-data fallback. */
  sampleTerrain(latDeg: number, lonDeg: number, deriveNormal = false): TerrainSample | null {
    return this.terrainManager?.sample(latDeg, lonDeg, deriveNormal) ?? null;
  }

  /** Read-only planning query; unlike analytical sampling, never refines CPU grids. */
  sampleResidentTerrain(latDeg: number, lonDeg: number): TerrainSample | null {
    return this.terrainManager?.sampleResident(latDeg, lonDeg) ?? null;
  }

  /** Same resident data, with bounded preparation/intersection chunks for live UI. */
  *sampleResidentTerrainSteps(latDeg: number, lonDeg: number): Generator<void, TerrainSample | null> {
    return this.terrainManager ? yield* this.terrainManager.sampleResidentSteps(latDeg, lonDeg) : null;
  }

  /** Async source analysis; never depends on renderer zoom or substitutes a sphere. */
  async requestTerrainAnalysisSample(latDeg: number, lonDeg: number, signal?: { readonly aborted: boolean }): Promise<TerrainSample | null> {
    return await this.terrainManager?.requestAnalysisSample(latDeg, lonDeg, signal) ?? null;
  }

  sampleTerrainBodyFixed(point: BodyFixedCartesian, deriveNormal = false): TerrainSample | null {
    return this.terrainManager?.sampleBodyFixed(point, deriveNormal) ?? null;
  }

  terrainBodyFixedToGeodetic(point: BodyFixedCartesian): BodyFixedPosition | null {
    return this.terrainManager?.bodyFixedToGeodetic(point) ?? null;
  }

  /** @deprecated Use sampleTerrain. Retained for compatibility with callers. */
  sampleTerrainElevation(latDeg: number, lonDeg: number): TerrainSample | null {
    return this.sampleTerrain(latDeg, lonDeg);
  }

  /** Physical terrain datum radius, never the renderer's displayRadius. */
  terrainReferenceRadiusAt(latDeg: number): number {
    return this.terrainManager?.sampler.referenceRadiusAt(latDeg) ?? this.surfaceRadiusAtLat(latDeg);
  }

  /** Current CPU terrain cache state for diagnostics and UI. */
  get terrainDiagnostics(): TerrainSamplerDiagnostics | null {
    return this.terrainManager?.cpuDiagnostics ?? null;
  }

  /** The terrain product's declared datum, or null when this body has no streamed terrain. */
  get terrainDatum(): TerrainDatum | null {
    return this.terrainManager?.sampler.datum ?? null;
  }

  get terrainFrameAvailability(): TerrainManager['frameAvailability'] | null { return this.terrainManager?.frameAvailability ?? null; }

  /** Product declarations from the loaded terrain and cube imagery sources. */
  get terrainSourceMetadata() { return this.terrainManager ? { ...this.terrainManager.cpuSource } : null; }
  get terrainCubeImageryMetadata() { return this.terrainManager?.cubeImageryMetadata ?? null; }

  /** Immutable revision of the active physical terrain, when declared. */
  get terrainSourceRevision(): string | undefined { return this.terrainManager?.cpuSource.version; }

  /** Configured terrain source identifier for diagnostics and UI. */
  get terrainSourceId(): string | null {
    return this.terrainManager?.cpuSource.id ?? null;
  }

  /** Experimental cube-sphere CPU coverage at a point (#149); null when the terrain has no cube grids. */
  terrainCubeCoverage(latDeg: number, lonDeg: number): CubeCoverage | null {
    return this.terrainManager?.cubeCoverage(latDeg, lonDeg) ?? null;
  }

  /** Experimental cube-sphere CPU grid residency (#149); null when the terrain has no cube grids. */
  get terrainCubeStats(): TerrainManager['cubeStats'] {
    return this.terrainManager?.cubeStats ?? null;
  }

  /** Experimental cube-face imagery residency/requests/blocks (#149); null when the terrain has no cube imagery. */
  get terrainCubeImageryStats(): TerrainManager['cubeImageryStats'] {
    return this.terrainManager?.cubeImageryStats ?? null;
  }

  /** #148 ray query against CPU terrain in body-fixed km; null when this terrain has no Cartesian CPU surface. */
  intersectTerrainRay(ray: SurfaceRay, options: SurfaceQueryOptions): SurfaceIntersection | null {
    return this.terrainManager?.intersectSurfaceRay(ray, options) ?? null;
  }

  /** Visual/physical loading agreement, separate from scientific terrain samples. */
  terrainNavigationSurface(point: BodyFixedCartesian): ReturnType<TerrainManager['navigationSurface']> {
    return this.terrainManager?.navigationSurface(point) ?? null;
  }

  /**
   * IAU oblate-ellipsoid radius (km) at the given geodetic latitude.
   * For Mars at Jezero's 18°N this is ~2.2 km smaller than the equatorial
   * `displayRadius`; near the poles the gap is ~20 km. Use this in altitude
   * readouts so users see sensible numbers at high latitudes.
   *
   * Falls back to `displayRadius` (sphere) when `body.radii` is unset or
   * its X/Z components are equal.
   */
  surfaceRadiusAtLat(latDeg: number): number {
    const radii = this.body.radii;
    if (!radii || radii[0] === radii[2]) return this.displayRadius;
    const lat = latDeg * Math.PI / 180;
    const cosLat = Math.cos(lat), sinLat = Math.sin(lat);
    const a = radii[0], c = radii[2];
    return (a * c) / Math.sqrt(c * c * cosLat * cosLat + a * a * sinLat * sinLat);
  }

  /** Log terrain tile stats to console */
  logTerrainStats(): void {
    this.terrainManager?.logStats();
  }

  /**
   * Initialize streaming terrain tiles for this globe body.
   * Creates a TerrainManager and adds its group as a child of this BodyMesh.
   */
  initTerrain(config: TerrainConfig, renderer: THREE.WebGLRenderer): void {
    if (this.terrainManager) return; // Already initialized
    // Pass body radii through so TerrainManager can build an oblate ellipsoid.
    // For Mars this matters: at Jezero's 18.44°N the IAU radius is 2.24 km
    // smaller than equatorial — treating Mars as a sphere puts terrain that
    // much too high vs the trajectory's lat-aware positions.
    const bodyRadii: [number, number, number] | number = this.body.radii
      ? [this.body.radii[0], this.body.radii[1], this.body.radii[2]]
      : this.displayRadius;
    const frame = this.bodyFixedFrame;
    if (config.frame && frame && config.frame !== frame) {
      throw new Error(`Terrain frame ${config.frame} does not match ${this.body.name} attitude ${frame}`);
    }
    this.terrainManager = new TerrainManager({ ...config, frame: config.frame ?? ((frame?.startsWith('MOON_') || frame === 'IAU_MOON') ? frame : undefined), bodyId: this.body.name }, bodyRadii, renderer);
    this.attachTerrainManager(this.terrainManager);

    // Downgrade the static sphere — it's now just a distant fallback.
    // Remove displacement map (invisible at distance, causes z-fighting with terrain).
    const mat = this.mesh.material as THREE.MeshStandardMaterial;
    if (mat.displacementMap) {
      mat.displacementMap.dispose();
      mat.displacementMap = null;
      mat.displacementScale = 0;
      mat.displacementBias = 0;
      mat.needsUpdate = true;
    }
    // Swap to a lower-segment sphere (32x24 is plenty for distant views)
    const oldGeo = this.mesh.geometry;
    this.mesh.geometry = new THREE.SphereGeometry(this.displayRadius, 64, 48);
    oldGeo.dispose();
  }

  private attachTerrainManager(manager: TerrainManager): void {
    manager.setLightingMode(this.lightingMode);
    manager.setImageryLightingMode(this.imageryLightingMode);
    manager.applySolarShadowMode(this.solarShadowMode);
    manager.tiles.addEventListener('load-model', () => this.graticule?.invalidateSurface());
    manager.tiles.addEventListener('dispose-model', () => this.graticule?.invalidateSurface());
    if (this.graticule) {
      const coordinates = this.surfaceCoordinates;
      if (coordinates) this.graticule.setCoordinates(coordinates);
      manager.enableGraticule(this.graticule.uniforms, this.graticule.bodyFromWorld);
    }

    if (this.aerialPerspectiveUniforms) manager.enableAerialPerspective(this.aerialPerspectiveUniforms);
    if (this.shadowEnabled) manager.enableShadowReceiving(this.shadowUniforms);
    this.add(manager.group);
    // Terrain starts hidden; updateTerrain will show it based on camera distance
    manager.group.visible = false;
  }

  /**
   * Per-frame terrain update. Handles tile LOD streaming and sphere↔tiles transition.
   *
   * The static sphere (the Globe's `baseMap`) is what shows from far away, and
   * it stays up until the streamed surface can replace it cleanly: inside the
   * show zone the tiles keep streaming behind it until `isReadyToShow`, so the
   * swap never reveals an untextured or half-loaded globe. A stream that
   * cannot load at all (`hasStreamFailed`) leaves the sphere up for good.
   *
   * @param camera Scene camera
   * @param renderer WebGL renderer
   * @param screenPixels How many pixels the body subtends in the largest view that sees it
   * @param views Additional views (an instrument view) that select their own terrain and imagery detail
   */
  updateTerrain(camera: THREE.Camera, renderer: THREE.WebGLRenderer, screenPixels: number, labelObstacles: readonly ScreenRect[] | null = [],
    views: readonly TerrainView[] = []): void {
    const tm = this.terrainManager;
    if (!tm) return;

    if (this.runtimeGlobe && (!this.visible || !this.attitudeAvailable || !tm.hasVisibleImageryLayers)) {
      this.showStaticSurface();
      this._surfaceState = 'static';
      return;
    }

    if (tm.hasStreamFailed()) {
      if (this._surfaceState !== 'fallback') {
        if (!this.loggedStreamFallback) {
          this.loggedStreamFallback = true;
          console.warn(`[Cosmolabe] Streamed surface for ${this.body.name} failed to load; showing the static map.`);
        }
        this.showStaticSurface();
        this._surfaceState = 'fallback';
      }
      return;
    }

    // Two thresholds: pre-load starts fetching tiles while sphere is still showing,
    // so by the time we swap, higher-LOD tiles are already cached → less pop-in.
    // Defaults 40 / 80 are tunable per-body via TerrainConfig.preloadAtPixels/showAtPixels.
    if (screenPixels < tm.preloadAtPixels) {
      // Camera is far — hide terrain, show static sphere
      this.showStaticSurface();
      tm.resetShowWait();
      this._surfaceState = 'static';
      return;
    }

    // Apply the same rotation as the static mesh so terrain aligns with body
    // orientation, and the scene scale factor. Force the world matrix update
    // before tile LOD computation: setCamera() uses the group's world matrix to
    // transform the camera into tile space, and stale matrices from the
    // previous frame's render pass select the wrong LOD after panning/zooming.
    tm.group.quaternion.copy(this.mesh.quaternion);
    tm.group.scale.setScalar(this.scaleFactor);
    tm.group.updateMatrixWorld(true);
    // Update tile LOD — pass body center position so the coverage camera
    // can ensure tiles load even when the main camera faces away.
    tm.update(camera, renderer, this.position, labelObstacles, views);

    if (screenPixels < tm.showAtPixels) {
      // Pre-load zone: tiles fetch while the sphere stays visible.
      this.showStaticSurface();
      tm.resetShowWait();
      this._surfaceState = 'preloading';
      return;
    }

    if (!this.terrainVisible && !tm.isReadyToShow()) {
      // Show zone, but the first tiles are still arriving: keep the sphere.
      this._surfaceState = 'waiting';
      return;
    }

    // Show terrain tiles, hide the placeholder sphere entirely. We used to
    // keep the sphere shrunk 0.5% behind tiles as a "fill the gaps while
    // tiles stream in" fallback, but with hierarchical 3D Tiles assets
    // (e.g. Cesium Mars) whose root doesn't always cover the whole globe,
    // the sphere bleeds through with mismatched shading + different LOD
    // texture, producing a patchwork that looks worse than the brief blank
    // gaps during initial tile load.
    if (!this.terrainVisible) {
      tm.group.visible = true;
      this.terrainVisible = true;
    }
    this.mesh.visible = false;
    this._surfaceState = 'streamed';
  }

  /** Defer contour layout until the renderer has its final post-selection camera. */
  updateTerrainLabels(camera: THREE.Camera, renderer: THREE.WebGLRenderer, labelObstacles: readonly ScreenRect[]): void {
    if (this.terrainVisible) this.terrainManager?.updateContourLabels(camera, renderer, labelObstacles);
  }

  private showStaticSurface(): void {
    if (!this.terrainVisible) return;
    this.terrainManager!.group.visible = false;
    this.terrainVisible = false;
    this.mesh.visible = true;
  }

  /** Which surface the body is drawing, for diagnostics. Null without a streamed surface. */
  get surfaceTransitionState(): SurfaceTransitionState | null {
    return this.terrainManager ? this._surfaceState : null;
  }

  // ---------------------------------------------------------------------------
  // Imagery layers (#123) — see TerrainManager for the semantics
  // ---------------------------------------------------------------------------

  private get runtimeGlobeRadii(): [number, number, number] | undefined {
    const { radii, geometryType, geometryData, classification, rotation } = this.body;
    if (this.disposed || geometryType !== 'Globe' || !rotation?.bodyFixedFrame || !radii || classification === 'star'
      || classification === 'asteroid' || classification === 'comet' || geometryData?.emissive
      || geometryData?.surfaceTiles || !radii.every(r => Number.isFinite(r) && r > 0)) return;
    // A spherical Globe displaces along its radial normals. Triaxial Globe
    // scaling instead transforms displaced positions along each mesh axis.
    if (geometryData?.displacementMap && !radii.every(radius => radius === radii[0])) return;
    return [radii[0], radii[1], radii[2]];
  }

  get canAddRuntimeImagery(): boolean {
    return this.terrainManager?.runtimeImagerySupported ?? (!!this.imageryRenderer && !!this.runtimeGlobeRadii);
  }

  /** Discovery exposes the reference frame without creating a streaming surface. */
  get runtimeImageryTarget() {
    if (!this.canAddRuntimeImagery) return undefined;
    const frame = this.bodyFixedFrame;
    return {
      frame,
      naifId: this.body.naifId,
      layers: () => this.imageryLayers,
      add: async (...args: Parameters<TerrainManager['addRuntimeImagery']>) => {
        if (this.disposed || this.bodyFixedFrame !== frame) throw new Error('The imagery surface changed during setup');
        if (!this.terrainManager) {
          const radii = this.runtimeGlobeRadii;
          const renderer = this.imageryRenderer;
          if (!radii || !renderer) throw new Error('This globe has no supported reference surface');
          const geometry = this.body.geometryData;
          const height = typeof geometry?.displacementScale === 'number' ? geometry.displacementScale : 10;
          const bias = typeof geometry?.displacementBias === 'number' ? geometry.displacementBias : 0;
          const relief = geometry?.displacementMap && this.mesh.geometry instanceof THREE.SphereGeometry ? {
            minHeight: Math.min(bias, bias + height) * 1000,
            maxHeight: Math.max(bias, bias + height) * 1000,
            segments: [this.mesh.geometry.parameters.widthSegments, this.mesh.geometry.parameters.heightSegments] as const,
          } : undefined;
          this.terrainManager = new TerrainManager({
            type: 'imagery', frame, bodyId: this.body.name, maxCacheBytes: 64 * 1024 * 1024,
          }, radii, renderer, {
            material: this.mesh.material as THREE.MeshStandardMaterial, radii, relief,
          });
          this.runtimeGlobe = true;
          this.attachTerrainManager(this.terrainManager);
        }
        const manager = this.terrainManager;
        try {
          const layer = await manager.addRuntimeImagery(args[0], args[1], args[2],
            this.runtimeGlobe ? `runtime-${++this.nextGlobeImageryId}` : undefined);
          this.imagerySettingsRevision++;
          return layer;
        } finally {
          this.releaseRuntimeGlobeIfEmpty();
        }
      },
      remove: (id: string) => {
        const changed = this.terrainManager?.removeRuntimeImagery(id) ?? false;
        if (changed) this.imagerySettingsRevision++;
        this.releaseRuntimeGlobeIfEmpty();
        return changed;
      },
    };
  }

  private releaseRuntimeGlobeIfEmpty(): void {
    const manager = this.terrainManager;
    if (!this.runtimeGlobe || !manager || manager.hasImageryLayers) return;
    this.showStaticSurface();
    this.remove(manager.group);
    manager.dispose();
    this.terrainManager = null;
    this.runtimeGlobe = false;
    this._surfaceState = 'static';
    this.graticule?.invalidateSurface();
  }

  get activeImageryLayerLimit(): number | null {
    return this.terrainManager?.activeImageryLayerLimit ?? null;
  }

  /** This body's streamed imagery stack, bottom → top; empty without one. */
  get imageryLayers(): ImageryLayerInfo[] {
    if (this.terrainManager) return this.terrainManager.imageryLayers;
    const layers: ImageryLayerInfo[] = this.dskBaseMap ? [this.dskBaseMap.info] : [];
    for (const details of this.dskTileConfig?.imagery ?? []) {
      const layer = this.dskImagery.get(details.id);
      if (!layer || layer === this.dskBaseMap) continue;
      const status = this.dskTiles?.info(details.id);
      const info: ImageryLayerInfo = { ...layer.info, ...status, id: details.id,
        opacity: layer.info.opacity, visible: layer.info.visible, interpolation: layer.info.interpolation,
        name: details.name, attribution: details.attribution, maxLevel: details.maxLevel,
        resolutionMeters: details.resolutionMeters, illumination: details.illumination };
      const index = layers.findIndex(row => row.id === details.id);
      if (index >= 0) layers[index] = info;
      else layers.unshift(info);
    }
    return layers;
  }

  /** The configured WMTS URL for the local inspector. */
  getImageryLayerServiceUrl(id: string): string | null {
    return this.terrainManager?.getImageryLayerServiceUrl(id) ?? null;
  }

  setImageryLayerVisible(id: string, visible: boolean): boolean {
    if (this.surfaceBasemaps?.choices.some(choice => choice.id === id)) {
      if (visible) return this.setSurfaceBasemap(id);
      return this.surfaceBasemaps.selected === id && this.setSurfaceBasemap(null);
    }
    const layer = this.dskImagery.get(id);
    const changed = layer?.setVisible(visible) ?? this.terrainManager?.setImageryLayerVisible(id, visible) ?? false;
    if (layer && changed) this.updateDskImagery();
    if (changed) this.imagerySettingsRevision++;
    return changed;
  }

  setImageryLayerInterpolation(id: string, interpolation: ImageryInterpolation): boolean {
    const layer = this.dskImagery.get(id);
    const changed = layer?.setInterpolation(interpolation) ?? this.terrainManager?.setImageryLayerInterpolation(id, interpolation) ?? false;
    if (layer && changed) {
      for (const [shared, state] of this.dskImagery) if (state === layer) this.dskTiles?.setLayerInterpolation(shared, interpolation);
    }
    if (changed) this.imagerySettingsRevision++;
    return changed;
  }

  setImageryLayerOpacity(id: string, opacity: number): boolean {
    if (this.surfaceBasemaps?.choices.some(choice => choice.id === id)) return false;
    const layer = this.dskImagery.get(id);
    const changed = layer?.setOpacity(opacity) ?? this.terrainManager?.setImageryLayerOpacity(id, opacity) ?? false;
    if (layer && changed) this.updateDskImagery();
    if (changed) this.imagerySettingsRevision++;
    return changed;
  }

  get surfaceBasemaps(): Readonly<SurfaceBasemapSelection> | null {
    return this.basemapProvider?.selection ?? null;
  }

  setSurfaceBasemap(id: string | null): boolean {
    const provider = this.basemapProvider;
    if (!provider || (id !== null && !provider.selection.choices.some(choice => choice.id === id))) return false;
    if (id === provider.selection.selected) return true;
    provider.select(id);
    provider.selection = { ...provider.selection, selected: id };
    this.imagerySettingsRevision++;
    return true;
  }

  moveImageryLayer(id: string, toIndex: number): boolean {
    const changed = this.terrainManager?.moveImageryLayer(id, toIndex) ?? false;
    if (changed) this.imagerySettingsRevision++;
    return changed;
  }

  /** Whether any imagery layer's day follows the simulation clock, so it needs `updateImageryTime` each frame. */
  get followsImageryTime(): boolean {
    return this.terrainManager?.followsSimulationTime ?? false;
  }

  /** Offer the simulation instant (UTC ms) to time-following imagery layers (#214). */
  updateImageryTime(simulationMs: number): void {
    this.terrainManager?.updateImageryTime(simulationMs);
  }

  /** Fix a time-indexed imagery layer to a UTC day, or switch how it follows time. */
  setImageryLayerTime(id: string, patch: { policy?: ImageryTimePolicy; date?: string }): boolean {
    const changed = this.terrainManager?.setImageryLayerTime(id, patch) ?? false;
    if (changed) this.imagerySettingsRevision++;
    return changed;
  }

  /** Whether the streamed surface is imagery on the ellipsoid (no physical terrain). */
  get isImageryOnlySurface(): boolean {
    return this.terrainManager?.imageryOnly ?? false;
  }

  /** Per-terrain-tile imagery composite resolution in px, or null without a streamed surface. */
  get overlayResolution(): number | null {
    return this.terrainManager?.overlayResolution ?? null;
  }

  setOverlayResolution(px: number): void {
    this.terrainManager?.setOverlayResolution(px);
  }

  /**
   * A geodetic position on the streamed surface's ellipsoid (the one imagery
   * tiles lie on), as an offset from the body centre in km, in the mesh frame
   * (apply `mesh.quaternion` for world axes). Null without a streamed surface.
   */
  geodeticOffsetKm(latDeg: number, lonDeg: number, heightKm: number, out: THREE.Vector3): THREE.Vector3 | null {
    const datum = this.terrainDatum;
    if (!datum) return null;
    const p = geodeticToBodyFixed({ latDeg, lonDeg, heightKm }, datum);
    // Body-fixed is Z-up; the sphere's geometry space is Y-up with -Z toward +90° lon.
    return out.set(p.xKm, p.zKm, -p.yKm);
  }

  /** One coordinate/visible-surface resolver shared by imagery highlighting and navigation. */
  private imageryProjection(latitudeConvention: ImageryLatitudeConvention, drape = true) {
    const shape = this.terrainDatum?.referenceShape;
    const radii = shape?.kind === 'sphere' ? [shape.radiusKm, shape.radiusKm, shape.radiusKm]
      : shape?.radiiKm ?? this.runtimeGlobeRadii;
    if (!radii) return null;
    const planetocentric = latitudeConvention === 'planetocentric';
    // Radii are Z-up in the body's fixed frame and the globe mesh is Y-up.
    const [a, b, c] = radii;
    const at = (latDeg: number, lonDeg: number) => {
      const lat = latDeg * Math.PI / 180, lon = lonDeg * Math.PI / 180;
      const d = new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon));
      if (planetocentric) return d.divideScalar(Math.hypot(d.x / a, d.y / c, d.z / b));
      // The geodetic direction is the surface normal, including on triaxial globes.
      const normalLength = Math.hypot(a * d.x, c * d.y, b * d.z);
      return d.set(a * a * d.x, c * c * d.y, b * b * d.z).divideScalar(normalLength);
    };
    const normal = (point: THREE.Vector3) => planetocentric ? point.clone().normalize()
      : new THREE.Vector3(point.x / a ** 2, point.y / c ** 2, point.z / b ** 2).normalize();
    const terrain = this.terrainTileGroup;
    // Static globe displacement is a shader effect. Preview against the reference
    // figure, without claiming to know the height shown by the displacement map.
    if (!drape || !terrain?.visible) return { at, project: (point: THREE.Vector3) => point, normal, revision: '' };
    const reachKm = Math.max(...radii) * 2;
    const frame = terrain.matrixWorld, inverse = new THREE.Matrix4();
    const caster = new THREE.Raycaster(), meshes: THREE.Object3D[] = [];
    caster.firstHitOnly = true;
    const origin = new THREE.Vector3(), direction = new THREE.Vector3();
    terrain.traverse(o => {
      if (!isMesh(o) || o.name.startsWith('cube-imagery-block')) return;
      // #272 hides the original when clipped imagery blocks draw its same
      // surface. Reuse the shared picking contract for that original only.
      for (let parent: THREE.Object3D | null = o; parent; parent = parent.parent) {
        if (!parent.visible && !isDrawnCubeImagerySource(parent)) return;
      }
      meshes.push(o);
    });
    const project = (point: THREE.Vector3) => {
      direction.copy(normal(point));
      origin.copy(point).addScaledVector(direction, reachKm).applyMatrix4(frame);
      direction.negate().transformDirection(frame);
      caster.set(origin, direction);
      const hit = caster.intersectObjects(meshes, false)[0];
      return hit ? hit.point.clone().applyMatrix4(inverse.copy(frame).invert()) : point;
    };
    // Body/camera motion changes world matrices but not a footprint's local
    // drape. Only selected geometry, draw ranges and tile-local transforms do.
    const revision = meshes.map(mesh => {
      const m = mesh as THREE.Mesh;
      const transforms: string[] = [];
      for (let parent: THREE.Object3D | null = m; parent && parent !== terrain; parent = parent.parent) {
        transforms.push(parent.uuid, parent.matrix.elements.join(','));
      }
      const position = m.geometry.getAttribute('position');
      const positionVersion = position instanceof THREE.InterleavedBufferAttribute ? position.data.version : position?.version;
      return [m.uuid, m.geometry.uuid, positionVersion, m.geometry.index?.version,
        m.geometry.drawRange.start, m.geometry.drawRange.count, ...transforms].join(':');
    }).join('|');
    return { at, project, normal, revision };
  }

  /** Overhead imagery view in unscaled mesh-frame km, centred on the same surface as its outline. */
  imageryRegionView(bounds: readonly [number, number, number, number], aspect: number, fovDeg: number, latitudeConvention: ImageryLatitudeConvention = 'geodetic') {
    const coverage = classifyImageryCoverage(bounds);
    if (!coverage?.localized) return null;
    const projection = this.imageryProjection(latitudeConvention);
    if (!projection) return null;
    const [w, s, , n] = bounds, e = coverage.eastUnwrapped;
    const lat = (s + n) / 2, lon = (w + e) / 2, rad = Math.PI / 180;
    const reference = projection.at(lat, lon), normal = projection.normal(reference);
    const target = projection.project(reference);
    const heightKm = (n - s) * rad * this.displayRadius;
    const widthKm = (e - w) * rad * this.displayRadius * Math.cos(lat * rad);
    const rangeKm = 1.2 * Math.max(heightKm, widthKm / aspect) / (2 * Math.tan(fovDeg * rad / 2));
    const up = new THREE.Vector3(-Math.sin(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad), Math.sin(lat * rad) * Math.sin(lon * rad));
    return { position: target.clone().addScaledVector(normal, rangeKm), target, up };
  }

  private imageryFootprintKey: string | null = null;

  /** Outline advertised coverage on the reference figure or the terrain in view. */
  showImageryFootprint(bounds: readonly [number, number, number, number] | null, latitudeConvention: ImageryLatitudeConvention = 'geodetic'): void {
    const key = bounds ? JSON.stringify([bounds, latitudeConvention]) : null;
    if (key === this.imageryFootprintKey) return;
    this.imageryFootprintKey = null;
    if (this.imageryFootprint) {
      this.remove(this.imageryFootprint);
      this.imageryFootprint.traverse((o) => {
        if (o instanceof THREE.Line || o instanceof THREE.Points) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
      this.imageryFootprint = null;
    }
    const coverage = classifyImageryCoverage(bounds);
    if (!bounds || !coverage || coverage.nearGlobal) return;
    const projection = this.imageryProjection(latitudeConvention, false);
    if (!projection) return;
    const [w, s, , n] = bounds;
    const { eastUnwrapped: e, fullLongitude, localized, southPole, northPole } = coverage;
    const { at } = projection;
    const parallels = (latitude: number, from: number, to: number) => {
      const steps = Math.max(32, Math.ceil(Math.abs(to - from) / 2));
      return Array.from({ length: steps }, (_, i) => at(latitude, from + (to - from) * i / steps));
    };
    const meridians = (longitude: number, from: number, to: number) =>
      Array.from({ length: 32 }, (_, i) => at(from + (to - from) * i / 32, longitude));
    const paths = fullLongitude
      ? [...(southPole ? [] : [parallels(s, w, w + 360)]), ...(northPole ? [] : [parallels(n, w, w + 360)])]
      : [[...parallels(s, w, e), ...meridians(e, s, n), ...parallels(n, e, w), ...meridians(w, n, s)]];
    const color = new THREE.Color(0xffcc33);
    const style = { toneMapped: false, vertexColors: true, depthTest: false, depthWrite: false, transparent: true };
    const withAlpha = (points: THREE.Vector3[]) => {
      const g = new THREE.BufferGeometry().setFromPoints(points);
      const rgba = new Float32Array(points.length * 4);
      for (let i = 0; i < points.length; i++) color.toArray(rgba, i * 4);
      return g.setAttribute('color', new THREE.BufferAttribute(rgba, 4));
    };
    const outlines = paths.map(points => {
      const line = new THREE.LineLoop(withAlpha(points), new THREE.LineBasicMaterial(style));
      line.geometry.setDrawRange(0, points.length);
      return line;
    });
    const marker = localized ? at((s + n) / 2, (w + e) / 2) : null;
    const dot = marker ? new THREE.Points(
      withAlpha([marker]), new THREE.PointsMaterial({ ...style, size: 7, sizeAttenuation: false }),
    ) : null;
    const group = new THREE.Group();
    const centre = new THREE.Vector3(), v = new THREE.Vector3(), toCamera = new THREE.Vector3();
    const points = paths.flat();
    if (marker) points.push(marker);
    const referencePositions = new Float32Array(points.length * 3);
    points.forEach((point, i) => point.toArray(referencePositions, i * 3));
    const drawables = dot ? [...outlines, dot] : outlines;
    const setPositions = (positions: Float32Array) => {
      let offset = 0;
      for (const outline of drawables) {
        const position = outline.geometry.getAttribute('position') as THREE.BufferAttribute;
        position.array.set(positions.subarray(offset, offset + position.array.length));
        offset += position.array.length;
        position.needsUpdate = true;
      }
    };
    const frame = new THREE.Matrix4();
    // Draw on the ellipsoid first, then refine on subsequent frames.
    let firstFrame = true;
    let updatedAt = -Infinity;
    let drapedRevision: string | null = null;
    let drapedTerrain: THREE.Object3D | null = null;
    let pending: { projection: NonNullable<ReturnType<BodyMesh['imageryProjection']>>; next: number; positions: Float32Array } | null = null;
    const refresh = (terrain: THREE.Object3D | null) => {
      if (terrain !== drapedTerrain) {
        if (drapedTerrain) setPositions(referencePositions);
        drapedTerrain = terrain;
        drapedRevision = null;
        updatedAt = -Infinity;
        pending = null;
      }
      if (!terrain) return;
      if (performance.now() - updatedAt >= 250) {
        updatedAt = performance.now();
        const current = this.imageryProjection(latitudeConvention);
        if (current && current.revision !== drapedRevision) {
          drapedRevision = current.revision;
          pending = { projection: current, next: 0, positions: new Float32Array(points.length * 3) };
        }
      }
      // Retain the last complete drape while projecting new samples in small batches.
      const deadline = performance.now() + 2;
      while (pending && pending.next < points.length && performance.now() < deadline) {
        pending.projection.project(points[pending.next]).toArray(pending.positions, pending.next * 3);
        pending.next++;
      }
      if (pending?.next === points.length) {
        setPositions(pending.positions);
        pending = null;
      }
    };
    for (const o of drawables) {
      o.renderOrder = 999;
      o.frustumCulled = false;
      o.onBeforeRender = (_r, _s, camera) => {
        const group = this.terrainTileGroup;
        const terrain = group?.visible ? group : null;
        if (o === (dot ?? outlines[0])) {
          if (!firstFrame) refresh(terrain);
          firstFrame = false;
        }
        // Vertices use the ellipsoid plus any completed terrain drape.
        if (terrain) frame.copy(terrain.matrixWorld);
        else frame.copy(this.mesh.matrixWorld).scale(new THREE.Vector3(...this.ellipsoidRatios.map(r => 1 / r)));
        o.matrixWorld.copy(frame);
        centre.setFromMatrixPosition(o.matrixWorld);
        const position = o.geometry.getAttribute('position');
        const rgba = o.geometry.getAttribute('color') as THREE.BufferAttribute;
        for (let i = 0; i < position.count; i++) {
          v.fromBufferAttribute(position, i).applyMatrix4(o.matrixWorld);
          toCamera.subVectors(camera.position, v);
          // Retain a faint far-side cue only for products with a localized footprint.
          rgba.setW(i, toCamera.dot(v.sub(centre)) > 0 ? 1 : 0);
        }
        rgba.needsUpdate = true;
      };
      group.add(o);
    }
    this.imageryFootprintKey = key;
    this.imageryFootprint = group;
    this.add(group);
  }

  // ---------------------------------------------------------------------------
  // Surface tile overlays (local-frame tilesets positioned on the globe)
  // ---------------------------------------------------------------------------

  get hasSurfaceTiles(): boolean { return this.surfaceOverlays.length > 0; }

  /** Get all surface tile overlays (for CRR render pass). */
  getSurfaceOverlays(): SurfaceTileOverlay[] {
    return this.surfaceOverlays;
  }

  /**
   * Create a surface tile overlay for this body (e.g. Dingo Gap high-res terrain).
   * The overlay group is NOT added to this BodyMesh — the caller (UniverseRenderer)
   * adds it to a separate scene for camera-relative rendering.
   */
  addSurfaceTiles(config: SurfaceTileConfig): SurfaceTileOverlay {
    const rotation = this.body.rotation;
    if (!rotation?.bodyFixedFrame
        || rotation.bodyFixedFrame.toUpperCase() !== config.registration.bodyFixedFrame.toUpperCase()) {
      throw new Error(`Site mesh ${config.name}: requires matching explicit body-fixed rotation ${config.registration.bodyFixedFrame}`);
    }
    const overlay = new SurfaceTileOverlay(config);
    this.surfaceOverlays.push(overlay);
    if (this.graticule) {
      overlay.tiles.addEventListener('load-model', event => {
        const scene = (event as unknown as { scene?: THREE.Object3D }).scene;
        if (scene) this.graticule?.attachSurfaceOverlay(scene);
        this.graticule?.invalidateSurface();
      });
      overlay.tiles.addEventListener('dispose-model', () => this.graticule?.invalidateSurface());
    }
    overlay.group.visible = false;
    return overlay;
  }

  /**
   * Per-frame update for surface tile overlays. Sets the correct world-space
   * transform (body position + rotation + scale) for TilesRenderer LOD/frustum
   * computation, then streams tiles. The CRR render pass in UniverseRenderer
   * later overrides the position for camera-relative rendering.
   *
   * Note: overlay groups live in a separate tileScene (not parented to this
   * BodyMesh), so we must set position explicitly.
   */
  updateSurfaceTiles(camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, screenPixels: number,
    views: readonly (SurfaceTileView & { screenPx: number })[] = []): void {
    if (this.surfaceOverlays.length === 0) return;

    // Show surface tiles earlier than terrain — start loading tiles when the body
    // is at least 20 px on screen so they're ready by the time the user zooms in.
    const near = [{ camera, screenPx: screenPixels }, ...views].filter(view => view.screenPx >= 20);
    for (const overlay of this.surfaceOverlays) {
      const seeing = near.filter(view => overlay.visibleFrom(view.camera.position, this.position, this.mesh.quaternion, this.scaleFactor));
      if (seeing.length) {
        // One fixed body transform for streaming, CRR, eviction and recovery.
        overlay.group.position.copy(this.position);
        overlay.group.quaternion.copy(this.mesh.quaternion);
        overlay.group.scale.setScalar(this.scaleFactor);
        overlay.group.updateMatrixWorld(true);
      }
      overlay.update(seeing, renderer);
    }
    this.showSurfaceTilesFor(camera);
  }

  /** Each camera draws only the sites on its own side of the body. */
  private showSurfaceTilesFor(camera: THREE.Camera): void {
    for (const overlay of this.surfaceOverlays) overlay.group.visible = overlay.seenBy(camera);
  }

  /** Restore fixed world transforms after CRR, including for visual occlusion. */
  updateSurfaceTileTransforms(): void {
    for (const overlay of this.surfaceOverlays) {
      overlay.group.position.copy(this.position);
      overlay.group.quaternion.copy(this.mesh.quaternion);
      overlay.group.scale.setScalar(this.scaleFactor);
      overlay.group.updateMatrixWorld(true);
    }
  }

  /**
   * Cancels every globe map load this body started, eager or on demand. Aborted
   * when the body is disposed, so a catalog switch stops the old scene's
   * fetches and drops its decodes before they reach the GPU (#88).
   */
  private readonly globeLoads = new AbortController();
  /** Told of each globe map uploaded, refused, failed or released (#88 diagnostics). */
  onGlobeMapActivity: ((activity: ResourceActivity) => void) | null = null;
  /**
   * Sources refused for their size on this device. Skipped from then on, so a
   * revisit neither refetches them nor holds back the tier's other maps.
   */
  private readonly refusedGlobeMaps = new Set<string>();
  /** The render target a stitched DDS base map lives in; owned, so disposed with it. */
  private globeBaseTarget: THREE.WebGLRenderTarget | null = null;

  /**
   * On-demand globe maps (#88): the tier loaders, the policy deciding when each
   * runs, the per-tier work chain that keeps a load and a release of the same
   * tier in order, and the abort handle of each tier's load in flight. Null
   * when the maps were loaded eagerly.
   */
  private globeResidency: {
    policy: GlobeTextureResidency;
    loaders: Partial<Record<GlobeTextureTier, GlobeTierLoader>>;
    limiter: LoadLimiter;
    generation: Record<GlobeTextureTier, number>;
    work: Record<GlobeTextureTier, Promise<void>>;
    inFlight: Partial<Record<GlobeTextureTier, AbortController>>;
    untextured: { color: THREE.Color; emissive: THREE.Color | null };
  } | null = null;

  /**
   * Load this globe's maps only while something draws them at a size that
   * shows them, and free them when nothing does (#88).
   *
   * `loaders` load one tier each — `base` the colour map, `detail` the relief
   * maps — and must not register with the initial-asset tracker: a body far
   * away when the scene opens is not part of what the scene owes on opening.
   * Each is handed an abort signal that fires when its tier is released or the
   * body disposed, and must reject on failure (`loadGlobeTextures` with
   * `rethrow`) so the policy can retry. `limiter` is shared by every globe in
   * the scene, so a camera cut that brings several into view decodes one map
   * at a time.
   */
  deferGlobeTextures(
    loaders: Partial<Record<GlobeTextureTier, GlobeTierLoader>>,
    limiter: LoadLimiter,
    options?: GlobeTextureResidencyOptions,
  ): void {
    if (this.sunVisual) return;
    const tiers = (Object.keys(loaders) as GlobeTextureTier[]).filter(tier => loaders[tier]);
    if (tiers.length === 0) return;
    const material = this.mesh.material as THREE.MeshPhongMaterial | THREE.MeshStandardMaterial;
    this.globeResidency = {
      policy: new GlobeTextureResidency(tiers, options),
      loaders,
      limiter,
      generation: { base: 0, detail: 0 },
      work: { base: Promise.resolve(), detail: Promise.resolve() },
      inFlight: {},
      untextured: {
        color: material.color.clone(),
        emissive: 'emissive' in material ? material.emissive.clone() : null,
      },
    };
  }

  /** True when this globe's maps follow the view rather than loading at once. */
  get hasDeferredGlobeTextures(): boolean {
    return this.globeResidency !== null;
  }

  /** Which on-demand tiers are resident or on their way; empty when eager. */
  get residentGlobeTextureTiers(): GlobeTextureTier[] {
    const residency = this.globeResidency;
    if (!residency) return [];
    return (['base', 'detail'] as const).filter(tier => residency.policy.isResident(tier));
  }

  /**
   * Whether anything draws with this globe's own maps this frame: the sphere
   * itself, or the reference surface of runtime imagery, whose tiles sample
   * the sphere's base and relief maps wherever the imagery has no coverage
   * while the sphere is hidden behind them.
   */
  get globeMapsDrawn(): boolean {
    return this.mesh.visible || (this.runtimeGlobe && this.terrainVisible);
  }

  /**
   * Feed one frame's demand on this globe's on-demand maps: whether any view
   * that draws them can see the body, and its largest projected radius among
   * those views, in CSS pixels. Cheap when nothing changes.
   */
  updateGlobeTextureResidency(inView: boolean, projectedRadius: number, now = performance.now()): void {
    const residency = this.globeResidency;
    if (!residency) return;
    const { load, release } = residency.policy.update(inView, projectedRadius, now);
    for (const tier of release) {
      const generation = ++residency.generation[tier];
      // Stop a fetch still in flight; its decode, if it got that far, is
      // dropped before it reaches the material or the GPU.
      residency.inFlight[tier]?.abort();
      residency.work[tier] = residency.work[tier].then(() => {
        // A later load may already have been queued behind this release; it
        // owns the tier now, and will replace whatever this would free.
        if (residency.generation[tier] === generation) this.freeGlobeTier(tier);
      });
    }
    for (const tier of load) {
      const loader = residency.loaders[tier];
      if (!loader) continue;
      const generation = ++residency.generation[tier];
      residency.inFlight[tier]?.abort();
      const controller = new AbortController();
      residency.inFlight[tier] = controller;
      const signal = anySignal(controller.signal, this.globeLoads.signal);
      const wanted = () => !signal.aborted && this.globeResidency === residency && residency.generation[tier] === generation;
      residency.work[tier] = residency.work[tier]
        .then(() => residency.limiter.run(() => loader({ signal, stillWanted: wanted }), wanted))
        .then(() => {
          // Released (or the body disposed) while this was loading: whatever
          // it applied before noticing goes now rather than at the next frame.
          if (!wanted()) this.freeGlobeTier(tier);
          else residency.policy.succeeded(tier);
        }, (err: unknown) => {
          if (!wanted() || isAbort(err)) {
            this.freeGlobeTier(tier);
            return;
          }
          console.warn(`[Cosmolabe] Failed to load ${tier} maps for ${this.body.name}; will retry:`, err);
          residency.policy.failed(tier, performance.now());
        })
        .finally(() => {
          if (residency.inFlight[tier] === controller) delete residency.inFlight[tier];
        });
    }
  }

  /** Drop one tier's maps from the globe material and free their GPU copies. */
  private freeGlobeTier(tier: GlobeTextureTier): void {
    const material = this.mesh.material as THREE.MeshPhongMaterial | THREE.MeshStandardMaterial;
    if (tier === 'base') {
      const map = material.map;
      if (map) this.releaseGlobeTexture('baseMap', map);
      material.map = null;
      if ('emissiveMap' in material && material.emissiveMap === map) material.emissiveMap = null;
      const untextured = this.globeResidency?.untextured;
      if (untextured) {
        material.color.copy(untextured.color);
        if (untextured.emissive && 'emissive' in material) material.emissive.copy(untextured.emissive);
      }
    } else {
      for (const slot of ['normalMap', 'displacementMap', 'bumpMap'] as const) {
        const texture = material[slot];
        if (texture) this.releaseGlobeTexture(slot, texture);
        material[slot] = null;
      }
    }
    material.needsUpdate = true;
  }

  /** Report a globe texture released and free it: the one path for a texture leaving the GPU. */
  private releaseGlobeTexture(role: string, texture: THREE.Texture): void {
    this.reportGlobeMap('released', role, texture);
    this.disposeGlobeTexture(texture);
  }

  /** Free a globe texture, and the render target it lives in when it owns one. */
  private disposeGlobeTexture(texture: THREE.Texture | null | undefined): void {
    if (!texture) return;
    if (this.globeBaseTarget && this.globeBaseTarget.texture === texture) {
      this.globeBaseTarget.dispose();
      this.globeBaseTarget = null;
      return;
    }
    texture.dispose();
  }

  /** Report a globe map to `onGlobeMapActivity`, with its estimated GPU bytes. */
  private reportGlobeMap(phase: ResourceActivity['phase'], role: string, texture: THREE.Texture, url?: string): void {
    if (!this.onGlobeMapActivity) return;
    const { width, height, bytes } = estimateTextureBytes(texture);
    this.onGlobeMapActivity({ kind: 'globe-map', body: this.body.name, role, phase, url, width, height, bytes });
  }

  /**
   * Put a texture in a material slot, freeing the one it replaces: a retried
   * tier reloads into slots an earlier, partial attempt may have filled.
   */
  private setGlobeMap(material: THREE.MeshPhongMaterial | THREE.MeshStandardMaterial,
    slot: 'normalMap' | 'displacementMap' | 'bumpMap', texture: THREE.Texture): void {
    const previous = material[slot];
    if (previous && previous !== texture) this.releaseGlobeTexture(slot, previous);
    material[slot] = texture;
    material.needsUpdate = true;
  }

  /**
   * Load textures for Globe geometry (baseMap, normalMap, displacementMap).
   * Supports DDS (S3TC compressed) and standard image formats (PNG, JPG).
   *
   * If `renderer` is passed, each texture is eagerly uploaded to the GPU via
   * `renderer.initTexture(tex)` once its bytes are decoded. Without this, the
   * GL upload happens on first render that references the texture — causing
   * a noticeable main-thread freeze for large maps (e.g. a 16k normal map can
   * stall ~1s on first display of the body).
   *
   * Each map may name its size (`{ url, width, height }`, a catalog's declared
   * variant). With `maxTexels` set, a map's size is known — declared, or read
   * from the file's header — before it is decoded, and one over the limit is
   * refused (#88). Every map's load is cancelled by `signal` or by this body's
   * disposal, and checked again before it is applied or uploaded: a texture
   * that arrives for a body no longer wanting it is freed, not uploaded.
   *
   * Failures are logged and skipped, as they always were, unless `rethrow`:
   * then the maps that did load stay applied and the call rejects with a
   * `GlobeTextureLoadError` naming the others, so an on-demand tier can retry.
   */
  async loadGlobeTextures(
    baseMap?: GlobeMapSource,
    normalMap?: GlobeMapSource,
    displacementMap?: GlobeMapSource,
    displacementScale?: number,
    displacementBias?: number,
    bumpMap?: GlobeMapSource,
    bumpScale?: number,
    renderer?: THREE.WebGLRenderer,
    options: GlobeTextureLoadOptions = {},
  ): Promise<void> {
    if (this.sunVisual) return;
    const material = this.mesh.material as THREE.MeshPhongMaterial | THREE.MeshStandardMaterial;
    const signal = anySignal(this.globeLoads.signal, options.signal);
    const failures: unknown[] = [];
    const fail = (role: string, url: string, e: unknown) => {
      if (isAbort(e)) throw e;
      console.warn(`[Cosmolabe] Failed to load ${role} for ${this.body.name}:`, e);
      // A map too large for the device stays too large: remember it and skip
      // it from now on, and let the tier's other maps count as loaded.
      if (e instanceof GlobeMapTooLarge) this.refusedGlobeMaps.add(url);
      else failures.push(e instanceof Error ? e : new Error(`${role}: ${String(e)}`));
      this.onGlobeMapActivity?.({
        kind: 'globe-map', body: this.body.name, role, url,
        phase: e instanceof GlobeMapTooLarge ? 'refused' : 'failed',
        ...(e instanceof GlobeMapTooLarge && { width: e.width, height: e.height }),
        reason: e instanceof Error ? e.message : String(e),
      });
    };
    const live = () => {
      if (signal.aborted || this.disposed || options.stillWanted?.() === false) throw abortError();
    };
    const upload = (texture: THREE.Texture, role: string, url?: string) => {
      live();
      renderer?.initTexture(texture);
      this.reportGlobeMap('uploaded', role, texture, url);
    };
    // A source refused for its size on an earlier load is not fetched again.
    const usable = (source: GlobeMapSource | undefined) => {
      const url = globeMapUrl(source);
      return url && !this.refusedGlobeMaps.has(url) ? source : undefined;
    };
    baseMap = usable(baseMap);
    normalMap = usable(normalMap);
    displacementMap = usable(displacementMap);
    bumpMap = usable(bumpMap);
    const normalUrl = globeMapUrl(normalMap);
    const bumpUrl = globeMapUrl(bumpMap);

    try {
      const baseUrl = globeMapUrl(baseMap);
      if (baseMap && baseUrl) {
        try {
          const texture = await this.fetchGlobeMap('baseMap', baseMap, signal, options, live);
          const previous = material.map;
          this.applyBaseMap(material, texture, baseUrl);
          if (previous && previous !== texture) this.releaseGlobeTexture('baseMap', previous);
          upload(texture, 'baseMap', baseUrl);
        } catch (e) {
          fail('baseMap', baseUrl, e);
        }
      }

      if (normalMap && normalUrl) {
        try {
          const texture = await this.fetchGlobeMap('normalMap', normalMap, signal, options, live);
          this.setGlobeMap(material, 'normalMap', texture);
          upload(texture, 'normalMap', normalUrl);
          console.log(`[Cosmolabe] Loaded normalMap for ${this.body.name}: ${normalUrl}`);
        } catch (e) {
          fail('normalMap', normalUrl, e);
        }
      }

      const displacementUrl = globeMapUrl(displacementMap);
      if (displacementMap && displacementUrl) {
        try {
          const texture = await this.fetchGlobeMap('displacementMap', displacementMap, signal, options, live);
          texture.colorSpace = THREE.LinearSRGBColorSpace;
          this.setGlobeMap(material, 'displacementMap', texture);
          material.displacementScale = displacementScale ?? 10;
          material.displacementBias = displacementBias ?? 0;
          upload(texture, 'displacementMap', displacementUrl);
          console.log(`[Cosmolabe] Loaded displacementMap for ${this.body.name}: ${displacementUrl} (scale=${material.displacementScale}, bias=${material.displacementBias})`);

          // Auto-generate a normal map from displacement when no explicit normal or bump map
          // is provided. Bump maps use screen-space derivatives (dFdx/dFdy) which are zoom-
          // dependent — craters lose shadow detail when you zoom in. Normal maps store the
          // actual surface normal per texel, so shading is consistent at every zoom level.
          if (!bumpUrl && !normalUrl && 'normalMap' in material) {
            const normalTex = this.generateNormalMapFromHeight(texture, bumpScale ?? 3);
            if (normalTex) {
              this.setGlobeMap(material, 'normalMap', normalTex);
              material.normalScale = new THREE.Vector2(1, 1);
              upload(normalTex, 'normalMap:generated');
              console.log(`[Cosmolabe] Auto-generated normalMap from displacementMap for ${this.body.name}`);
            }
          }
        } catch (e) {
          fail('displacementMap', displacementUrl, e);
        }
      }

      if (bumpMap && bumpUrl) {
        try {
          const texture = await this.fetchGlobeMap('bumpMap', bumpMap, signal, options, live);
          texture.colorSpace = THREE.LinearSRGBColorSpace;
          // Generate a normal map from bump texture for zoom-independent shading
          const normalTex = this.generateNormalMapFromHeight(texture, bumpScale ?? 5);
          if (normalTex && 'normalMap' in material) {
            // The height image has served its purpose; only the normals are drawn.
            texture.dispose();
            this.setGlobeMap(material, 'normalMap', normalTex);
            material.normalScale = new THREE.Vector2(1, 1);
            upload(normalTex, 'normalMap:generated', bumpUrl);
            console.log(`[Cosmolabe] Generated normalMap from bumpMap for ${this.body.name}`);
          } else {
            // Fallback to bump map if normal generation fails
            this.setGlobeMap(material, 'bumpMap', texture);
            material.bumpScale = bumpScale ?? 1;
            upload(texture, 'bumpMap', bumpUrl);
          }
        } catch (e) {
          fail('bumpMap', bumpUrl, e);
        }
      }
    } catch (e) {
      // Cancelled: the body was disposed or the tier released. Not a failure.
      if (options.rethrow) throw e;
      return;
    }
    if (options.rethrow && failures.length > 0) throw new GlobeTextureLoadError(this.body.name, failures);
  }

  /**
   * Fetch, measure and decode one globe map, registering it with the
   * initial-asset tracker when asked. Under a texel limit the map's size is
   * known before its bytes are decoded — declared by the catalog, or read from
   * its header — and a map over the limit is refused there.
   */
  private async fetchGlobeMap(role: string, source: GlobeMapSource, signal: AbortSignal,
    options: GlobeTextureLoadOptions, live: () => void): Promise<THREE.Texture> {
    const url = globeMapUrl(source)!;
    const load = (async () => {
      // One download: under a limit, the file's own header is checked as it
      // arrives, and an oversized map is cancelled before the rest of it is
      // fetched or any of it decoded. A declared variant size is not trusted
      // for this; it only chose the source.
      const texture = await this.loadTexture(url, signal, options.maxTexels ?? Infinity);
      try {
        live();
      } catch (e) {
        texture.dispose();
        throw e;
      }
      return texture;
    })();
    if (options.track ?? true) this.assets?.track({ kind: 'texture', owner: this.body.name, role, url }, load);
    return load;
  }

  /**
   * Load a tiled texture (NameTemplate or MultiWMS level-0 tiles) and apply as baseMap.
   * Level 0 has 2 columns × 1 row; the two tiles are stitched into a single equirectangular map.
   * For image tiles (JPG/PNG): stitched on a 2D canvas.
   * For DDS tiles: rendered via Three.js to a RenderTarget.
   */
  async loadTiledBaseMap(tileUrls: [string, string], renderer: THREE.WebGLRenderer, options: GlobeTextureLoadOptions = {}): Promise<void> {
    const signal = anySignal(this.globeLoads.signal, options.signal);
    const load = this.fetchTiledBaseMap(tileUrls, renderer, signal, options);
    if (options.track ?? true) this.assets?.track(
      { kind: 'tiles', owner: this.body.name, role: 'baseMap', url: tileUrls[0] },
      load,
    );
    try {
      await load;
    } catch (e) {
      if (options.rethrow) {
        if (isAbort(e)) throw e;
        throw new GlobeTextureLoadError(this.body.name, [e]);
      }
      if (!isAbort(e)) console.warn(`[Cosmolabe] Failed to load tiled baseMap for ${this.body.name}:`, e);
    }
  }

  /** Stitch + apply the level-0 tiles. Rejects on failure so the caller can both
   *  warn and report the failure to the asset tracker. */
  private async fetchTiledBaseMap(tileUrls: [string, string], renderer: THREE.WebGLRenderer,
    signal: AbortSignal, options: GlobeTextureLoadOptions): Promise<void> {
    if (this.sunVisual) return;
    const material = this.mesh.material as THREE.MeshPhongMaterial | THREE.MeshStandardMaterial;
    const live = () => {
      if (signal.aborted || this.disposed || options.stillWanted?.() === false) throw abortError();
    };
    if (tileUrls.some(url => this.refusedGlobeMaps.has(url))) return;
    // Both tiles are read in one download each, their headers checked as they
    // arrive: a tile over the whole budget is cancelled there, and the size the
    // stitched map is actually allocated at is checked before anything is
    // decoded (#88).
    const maxTexels = options.maxTexels ?? Infinity;
    let tiles: { bytes: Uint8Array<ArrayBuffer>; size: ImageSize | null }[];
    let stitched: { width: number; height: number } | null;
    try {
      tiles = await Promise.all(tileUrls.map(async url => {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
        return readImageResponse(response, url, maxTexels);
      }));
      live();
      stitched = stitchedTileSize(tileUrls[0], tiles, maxTexels);
    } catch (e) {
      if (e instanceof GlobeMapRefused) {
        for (const url of tileUrls) this.refusedGlobeMaps.add(url);
        this.onGlobeMapActivity?.({
          kind: 'globe-map', body: this.body.name, role: 'baseMap', url: tileUrls[0], phase: 'refused', reason: e.message,
          ...(e instanceof GlobeMapTooLarge && { width: e.width, height: e.height }),
        });
      }
      throw e;
    }
    const isDDS = isDDSMagic(tiles[0].bytes.buffer);

    if (isDDS) {
    // DDS tiles: manual fetch + parse (DDSLoader.loadAsync can silently hang)
      const parseDDS = (bytes: Uint8Array<ArrayBuffer>) => {
        const loader = new DDSLoader();
        const texData = loader.parse(bytes.buffer, true);
        const tex = new THREE.CompressedTexture(
          texData.mipmaps, texData.width, texData.height,
          texData.format as THREE.CompressedPixelFormat,
        );
        tex.minFilter = texData.mipmaps.length === 1 ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        // North-up, so the stitched render target below is too.
        flipGlobeDDS(tex);
        tex.needsUpdate = true;
        return tex;
      };
      const [tex0, tex1] = tiles.map(t => parseDDS(t.bytes));
      // The target is allocated from what the parser read, so under a budget
      // that must be the size the headers were checked at.
      const w = tex0.image.width;
      const h = tex0.image.height;
      try {
        live();
        if (Number.isFinite(maxTexels) && (!stitched || w * 2 !== stitched.width || h !== stitched.height
          || tex1.image.width !== w || tex1.image.height !== h)) {
          throw new Error(`Parsed DDS tiles ${w}×${h} and ${tex1.image.width}×${tex1.image.height} do not match their headers: ${tileUrls[0]}`);
        }
      } catch (e) {
        tex0.dispose();
        tex1.dispose();
        throw e;
      }

      // Generate the chain from the complete stitched image, including across
      // the tile boundary. Input DDS mipmaps do not transfer to this target.
      const rt = new THREE.WebGLRenderTarget(w * 2, h, {
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
      });
      const cam = new THREE.OrthographicCamera(0, 2, 1, 0, -1, 1);
      const scene = new THREE.Scene();

      // Two quads: left tile [0,1] and right tile [1,2]
      for (let i = 0; i < 2; i++) {
        const mat = new THREE.MeshBasicMaterial({ map: i === 0 ? tex0 : tex1 });
        const plane = new THREE.PlaneGeometry(1, 1);
        const mesh = new THREE.Mesh(plane, mat);
        mesh.position.set(i + 0.5, 0.5, 0);
        scene.add(mesh);
      }

      const savedRT = renderer.getRenderTarget();
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.setRenderTarget(savedRT);

      // Clean up temp scene
      scene.traverse(c => {
        if (isMesh(c)) { c.geometry.dispose(); (c.material as THREE.Material).dispose(); }
      });
      tex0.dispose();
      tex1.dispose();

      rt.texture.colorSpace = THREE.SRGBColorSpace;
      const previous = material.map;
      this.applyBaseMap(material, rt.texture, `tiled[${tileUrls[0]},${tileUrls[1]}]`);
      // The stitched map lives in the target: freeing it frees the target.
      if (previous && previous !== rt.texture) this.releaseGlobeTexture('baseMap', previous);
      this.globeBaseTarget = rt;
      this.reportGlobeMap('uploaded', 'baseMap', rt.texture, tileUrls[0]);
    } else {
      // Image tiles (JPG/PNG): stitch on a canvas
      const [img0, img1] = await Promise.all(tiles.map(t => decodeImageElement(t.bytes)));
      live();

      const canvas = document.createElement('canvas');
      canvas.width = img0.width + img1.width;
      canvas.height = Math.max(img0.height, img1.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img0, 0, 0);
      ctx.drawImage(img1, img0.width, 0);

      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const previous = material.map;
      this.applyBaseMap(material, texture, `tiled[${tileUrls[0]},${tileUrls[1]}]`);
      if (previous && previous !== texture) this.releaseGlobeTexture('baseMap', previous);
      this.reportGlobeMap('uploaded', 'baseMap', texture, tileUrls[0]);
    }
  }

  private applyBaseMap(material: THREE.MeshPhongMaterial | THREE.MeshStandardMaterial, texture: THREE.Texture, label: string): void {
    texture.colorSpace = THREE.SRGBColorSpace;
    material.map = texture;
    material.color.setHex(0xffffff);
    if (this.body.classification === 'star' || this.body.geometryData?.emissive === true) {
      material.emissiveMap = texture;
      material.emissive.setHex(0xffffff);
    }
    material.needsUpdate = true;
    console.log(`[Cosmolabe] Loaded baseMap for ${this.body.name}: ${label}`);
  }

  /**
   * Fetch and decode one image texture. The fetch is cancelled by `signal`;
   * a decode cannot be, so the caller checks again before using the result.
   * Under a finite `maxTexels` the file's header is checked as it downloads,
   * and an oversized file is cancelled and refused before it is decoded.
   */
  private async loadTexture(url: string, signal?: AbortSignal, maxTexels = Infinity): Promise<THREE.Texture> {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const { bytes } = await readImageResponse(response, url, maxTexels);
    const ext = url.startsWith('blob:') ? '' : url.split(/[?#]/)[0].split('.').pop()?.toLowerCase();
    // Blob URLs have no extension — detect DDS from the magic bytes.
    if (ext === 'dds' || isDDSMagic(bytes.buffer)) return this.parseDDSBuffer(bytes.buffer);
    // Decoded from the bytes already fetched, by the same image loader three
    // uses for a URL, so orientation and colour handling are unchanged.
    const objectUrl = URL.createObjectURL(new Blob([bytes]));
    try {
      return await new THREE.TextureLoader().loadAsync(objectUrl);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  /** Parse a DDS globe map (base/normal/displacement/bump), oriented north-up. */
  private parseDDSBuffer(buffer: ArrayBuffer): THREE.CompressedTexture {
    const loader = new DDSLoader();
    // Retain authored minification levels: base-level-only DDS sampling aliases
    // detailed imagery into grain on distant bodies and narrow-FOV instruments.
    const texData = loader.parse(buffer, true);
    const texture = new THREE.CompressedTexture(
      texData.mipmaps,
      texData.width,
      texData.height,
      texData.format as THREE.CompressedPixelFormat,
    );
    texture.minFilter = texData.mipmaps.length === 1
      ? THREE.LinearFilter
      : THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    flipGlobeDDS(texture);
    texture.needsUpdate = true;
    return texture;
  }

  /**
   * Generate a tangent-space normal map from a height/displacement texture on a 2D canvas.
   * Unlike bump maps (which use screen-space derivatives and are zoom-dependent), normal maps
   * store the actual surface normal per texel — shading is consistent at every zoom level.
   *
   * @param heightTexture The grayscale height texture to derive normals from
   * @param strength Controls the steepness of normals (higher = more dramatic shadows)
   */
  private generateNormalMapFromHeight(heightTexture: THREE.Texture, strength: number): THREE.CanvasTexture | null {
    const img = heightTexture.image as HTMLImageElement | undefined;
    if (!img) return null;

    // Get image dimensions (works for HTMLImageElement and ImageBitmap)
    const w = img.naturalWidth ?? img.width;
    const h = img.naturalHeight ?? img.height;
    if (!w || !h) return null;

    // Read height data from source image
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = w;
    srcCanvas.height = h;
    const srcCtx = srcCanvas.getContext('2d')!;
    srcCtx.drawImage(img as CanvasImageSource, 0, 0);
    const srcData = srcCtx.getImageData(0, 0, w, h).data;

    // Output normal map
    const outCanvas = document.createElement('canvas');
    outCanvas.width = w;
    outCanvas.height = h;
    const outCtx = outCanvas.getContext('2d')!;
    const outImg = outCtx.createImageData(w, h);
    const out = outImg.data;

    // Sample height at (x, y) — wraps horizontally (equirectangular), clamps vertically
    const getH = (x: number, y: number) => {
      x = ((x % w) + w) % w;
      y = Math.max(0, Math.min(h - 1, y));
      return srcData[(y * w + x) * 4] / 255;
    };

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Sobel-like gradient from neighboring texels
        const hL = getH(x - 1, y);
        const hR = getH(x + 1, y);
        const hU = getH(x, y - 1);
        const hD = getH(x, y + 1);

        const dx = (hR - hL) * strength;
        const dy = (hD - hU) * strength;

        // Tangent-space normal
        const len = Math.sqrt(dx * dx + dy * dy + 1);
        const nx = -dx / len;
        const ny = -dy / len;
        const nz = 1 / len;

        // Encode [-1,1] → [0,255]
        const idx = (y * w + x) * 4;
        out[idx]     = (nx * 0.5 + 0.5) * 255;
        out[idx + 1] = (ny * 0.5 + 0.5) * 255;
        out[idx + 2] = (nz * 0.5 + 0.5) * 255;
        out[idx + 3] = 255;
      }
    }

    outCtx.putImageData(outImg, 0, 0);
    const normalTexture = new THREE.CanvasTexture(outCanvas);
    normalTexture.colorSpace = THREE.LinearSRGBColorSpace;
    console.log(`[Cosmolabe] Generated ${w}x${h} normal map for ${this.body.name} (strength=${strength})`);
    return normalTexture;
  }

  dispose(): void {
    this.disposed = true;
    this.dskRequest?.abort();
    this.dskBaseMap?.release();
    this.dskTiles?.dispose();
    this.dskSolarShadow?.dispose();
    this.dskQuery?.dispose();
    this.dskTileAssets?.dispose();
    this.dskPhysical = null;
    this.showImageryFootprint(null);
    for (const overlay of this.surfaceOverlays) overlay.dispose();
    this.surfaceOverlays.length = 0;
    this.terrainManager?.dispose();
    // Globe maps belong to this body alone; a material's dispose does not free
    // them, so a catalog switch would otherwise leave them to the context.
    // Stop this body's map fetches; a decode that finishes anyway is dropped
    // before it is applied or uploaded (see `loadGlobeTextures`).
    this.globeLoads.abort();
    for (const controller of Object.values(this.globeResidency?.inFlight ?? {})) controller?.abort();
    if (this.body.geometryType === 'Globe' && !this.sunVisual) {
      this.freeGlobeTier('base');
      this.freeGlobeTier('detail');
    }
    this.globeBaseTarget?.dispose();
    this.globeBaseTarget = null;
    this.globeResidency = null;
    for (const limb of this.limbs.values()) limb.dispose();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    if (this.axesHelper) {
      this.axesHelper.geometry.dispose();
      (this.axesHelper.material as THREE.Material).dispose();
    }
    this.graticule?.dispose();
    if (this.modelContainer) this.disposeModel(this.modelContainer);
    if (this.dskProxy) this.disposeModel(this.dskProxy);
  }

  private disposeModel(object: THREE.Object3D): void {
    object.traverse((child) => {
      if (!isMesh(child)) return;
      child.geometry.dispose();
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      for (const material of materials) {
        material.dispose();
      }
    });
  }
}

/** One entry of a `TimeSwitched` geometry, its window already in ET seconds. */
export interface TimeSwitchedEntry {
  startEt: number;
  endEt: number;
  geometry: Record<string, unknown>;
}

/**
 * Place a Mesh entry of a TimeSwitched geometry in the body frame: `size`
 * (diameter, km) scales its longest side, `meshRotation` ([w, x, y, z]) turns
 * it, `meshOffset` moves it, all on the entry's own object — the set is
 * installed as body-fixed km, so nothing is applied to it as a whole.
 */
function alignMeshEntry(object: THREE.Object3D, geo: Record<string, unknown>): THREE.Object3D {
  const box = new THREE.Box3().setFromObject(object);
  const extent = box.getSize(new THREE.Vector3());
  const maxExtent = Math.max(extent.x, extent.y, extent.z);
  const size = typeof geo.size === 'number' ? geo.size : 0;
  const scale = size > 0 && maxExtent > 0 ? size / maxExtent : 1;
  const holder = new THREE.Group();
  holder.add(object);
  holder.scale.setScalar(scale);
  const r = geo.meshRotation as number[] | undefined;
  if (r && r.length >= 4) holder.quaternion.set(r[1]!, r[2]!, r[3]!, r[0]!);
  const o = geo.meshOffset as number[] | undefined;
  if (o && o.length >= 3) object.position.set(o[0]!, o[1]!, o[2]!);
  return holder;
}
