import type { DskTileResources } from './DeviceBudget.js';
import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { Tile } from '3d-tiles-renderer';
import { TilesRenderer } from '3d-tiles-renderer/three';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/three/plugins';
import { CubeImageryLayer } from './CubeImageryLayer.js';
import { DskBaseMap, injectDskBaseMap } from './DskBaseMap.js';
import { buildIndirectBvh } from './IndirectBvh.js';
import type { ImageryInterpolation } from './ImageryLayers.js';
import type { IrregularPhysicalProduct } from './surface/IrregularSurfaceQuery.js';
import type { IrregularTileAssets } from './surface/IrregularTileAssets.js';
import { imageryTileRect, type ImageryAddress } from './surface/CubeImagery.js';
import { cubeFaceToDirection, cubeTileId } from './surface/CubeSphere.js';
import { isMesh } from './internal/three-typeguards.js';
import type { SolarShadowQuality } from './SolarShadowClipmap.js';
import type { IrregularShadowCaster, IrregularSolarShadow } from './IrregularSolarShadow.js';
import { drawsAuthoredColour } from './DisplayResponse.js';
import { injectSolarIlluminance } from './EclipseShadow.js';
import {
  createSurfaceAsIsUniforms, injectAirlessPhotometry, injectAsIsDisplayIntoShader, LIGHTING_MODES,
  type AirlessPhotometry, type ImageryIllumination, type ImageryLightingMode, type LightingMode,
} from './SurfaceIllumination.js';

export interface DskTileImagery {
  id: string;
  basemap?: boolean;
  /** Cube-addressed product manifest, or the registered 2:1 geographic XYZ grid. */
  type?: 'cube' | 'xyz';
  name: string;
  url: string;
  attribution: string;
  maxLevel: number;
  resolutionMeters: number;
  illumination: ImageryIllumination;
  /** Finer detail of the body's static `baseMap`, shown and toggled as one product with it. */
  refinesBaseMap?: boolean;
}
export interface DskVisualTilesConfig {
  url: string;
  frame: string;
  sourceVersion: string;
  interiorRadiusMeters?: number;
  outerRadiusMeters?: number;
  defaultBasemap?: string;
  solarShadows?: boolean;
  physicalProduct?: IrregularPhysicalProduct;
  photometry?: AirlessPhotometry;
  imagery: DskTileImagery[];
  /** Cache, queue and upload limits; the desktop defaults when absent (#88). */
  resources?: Partial<DskTileResources>;
}

export interface DskView {
  camera: THREE.PerspectiveCamera;
  /** Height of the rendered optical image in device pixels. */
  height: number;
  target?: THREE.Vector3;
}

type TileViewError = { inView: boolean; error: number; distanceFromCamera: number };
type TileWithBounds = Tile & { engineData: { boundingVolume: { getSphere(target: THREE.Sphere): void } } };

/** Visual replacement of an irregular shape in the authoritative DSK's frame. */
export class DskVisualTiles {
  readonly tiles: TilesRenderer;
  readonly imagery: CubeImageryLayer | null;
  private readonly abort = new AbortController();
  private readonly asIs = createSurfaceAsIsUniforms();
  /** Sunlight on the body relative to 1 AU, as drawn. Tiles take no eclipse injection, so they carry their own. */
  readonly solarIlluminance = { value: 1 };
  private readonly photometryActive = { value: false };
  private localShadows = true;
  private readonly cameras = [new THREE.PerspectiveCamera(), new THREE.PerspectiveCamera()];
  private readonly secondEye = new THREE.Vector3();
  private hasSecondView = false;
  private shadowCamera: THREE.PerspectiveCamera | null = null;
  private readonly center = new THREE.Vector3();
  private readonly bodyFromView = new THREE.Matrix4();
  private readonly worldToBody = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly shadowReceiver = new THREE.Vector3();
  private readonly shadowViewRay = new THREE.Ray();
  private readonly shadowMeshRay = new THREE.Ray();
  private readonly previousEye = new THREE.Vector3();
  private readonly rotationMatrix = new THREE.Matrix4();
  private readonly rotation = new THREE.Quaternion();
  private readonly previousRotation = new THREE.Quaternion();
  private movingUntil = 0;
  private readonly horizonAxis = new THREE.Vector3();
  private readonly eyeToTile = new THREE.Vector3();
  private readonly tileSphere = new THREE.Sphere();
  private readonly viewError: TileViewError = { inView: false, error: 0, distanceFromCamera: 0 };
  private readonly models = new Map<Tile, THREE.Object3D>();
  private readonly standbys = new Map<Tile, THREE.Object3D>();
  private readonly boundMaterials = new WeakSet<THREE.Material>();
  private readonly ownedMaterials = new WeakSet<THREE.Material>();
  private readonly fallback = new THREE.Group();
  private readonly tileMeshes = new WeakMap<THREE.BufferGeometry, THREE.Mesh>();
  private readonly committed: Tile[] = [];
  private readonly navigationMeshes = new WeakMap<THREE.Mesh, {
    bodyToMesh: THREE.Matrix4; meshToBody: THREE.Matrix4; bounds: THREE.Box3; tree?: MeshBVH | Promise<MeshBVH>;
  }>();
  private readonly fallbackMap = { value: null as THREE.Texture | null };
  private readonly fallbackOpacity = { value: 0 };
  private readonly measureTile: (tile: Tile, result: TileViewError) => void;
  private readonly tileCasters = new Map<Tile, IrregularShadowCaster[]>();
  private readonly casterIds = new WeakMap<Tile, number>();
  private readonly shadowKeys = new WeakMap<Tile, number>();
  private nextCasterId = 1;
  private shadowDirection: THREE.Vector3 | null = null;
  private globalCasterError = Infinity;
  private globalReceiverError = 0;
  private readonly shadowCut = { tiles: [] as Tile[], casters: null as readonly IrregularShadowCaster[] | null };
  private readonly localShadowCut = { tiles: [] as Tile[], casters: null as readonly IrregularShadowCaster[] | null };
  get shadowCasters() { return this.shadowCut.casters; }
  get localShadowCasters() { return this.localShadowCut.casters; }
  private active = false;
  private programRequested = false;
  private programReady = false;
  lastActiveAt = 0;

  constructor(readonly config: DskVisualTilesConfig, outerRadiusKm: number, bodyId: string,
    layerState: (id: string) => DskBaseMap | undefined, private readonly baseMap: DskBaseMap | null,
    private readonly solarShadow: IrregularSolarShadow | null, independentBasemaps: boolean, assets?: IrregularTileAssets) {
    const tiles = this.tiles = new TilesRenderer(config.url);
    tiles.fetchOptions = { signal: this.abort.signal, cache: 'force-cache' };
    tiles.group.scale.setScalar(0.001); // Cartesian source metres in the DSK's km frame.
    tiles.group.add(this.fallback);
    tiles.errorTarget = 2.5;
    // The packed product has a renderable, closed root. Establish it before
    // streaming children, then keep ancestors available for incomplete cuts.
    tiles.maxDepth = 1;
    tiles.loadAncestors = true;
    tiles.loadSiblings = false;
    tiles.maxTilesProcessed = 96;
    const resources = config.resources ?? {};
    tiles.downloadQueue.maxJobs = resources.downloadJobs ?? 4;
    tiles.parseQueue.maxJobs = resources.parseJobs ?? 2;
    // Geometry no longer carries its own texture. The byte limit remains
    // authoritative while allowing the small meshes from a complete orbit.
    tiles.lruCache.maxSize = 512;
    tiles.lruCache.minSize = 480;
    const tileCacheBytes = resources.tileCacheBytes ?? 128 * 1024 ** 2;
    tiles.lruCache.maxBytesSize = tileCacheBytes;
    tiles.lruCache.minBytesSize = tileCacheBytes * 0.875;
    // Decode streamed buffers in the decoder's own workers, not the frame.
    if (typeof Worker !== 'undefined') MeshoptDecoder.useWorkers(2);
    tiles.registerPlugin(new GLTFExtensionsPlugin({ meshoptDecoder: MeshoptDecoder }));
    if (assets) tiles.registerPlugin({
      fetchData: async (url: string, options: RequestInit) => {
        const absolute = new URL(url, globalThis.location.href).href;
        const bytes = await assets.read(absolute, options.signal ?? this.abort.signal);
        return new URL(absolute).pathname.endsWith('.json') ? JSON.parse(new TextDecoder().decode(bytes)) : bytes;
      },
    });
    const traversal = tiles as TilesRenderer & {
      calculateTileViewError(tile: Tile, result: TileViewError): void;
    };
    const screenError = traversal.calculateTileViewError.bind(tiles);
    this.measureTile = (tile, result) => {
      screenError(tile, result);
      (tile as TileWithBounds).engineData.boundingVolume.getSphere(this.tileSphere);
      if (result.inView && this.isBeyondHorizon(this.tileSphere, this.eye) &&
          (!this.hasSecondView || this.isBeyondHorizon(this.tileSphere, this.secondEye))) {
        result.inView = false;
        result.error = 0;
      }
    };
    traversal.calculateTileViewError = (tile, target) => {
      this.measureTile(tile, target);
      const inWindow = this.solarShadow?.intersectsLocalWindow(tile.boundingVolume.box, this.tileSphere) === true;
      if (this.wantsGlobalCasterDetail(tile)
        || (inWindow && tile.geometricError > this.solarShadow!.localCasterErrorMeters)) {
        target.error = target.inView ? Math.max(target.error, tiles.errorTarget + 1) : tiles.errorTarget + 1;
        target.inView = true;
      } else if (inWindow && !target.inView) {
        target.inView = true;
        target.error = 0;
      }
    };

    const layers = config.imagery.map(layer => ({
      ...layer,
      type: layer.type ?? 'xyz',
      url: new URL(layer.url, globalThis.location?.href ?? 'http://localhost/').href
        .replaceAll('%7B', '{').replaceAll('%7D', '}'),
      levels: layer.maxLevel + 1,
      latitudeConvention: 'planetocentric' as const,
      opacity: layerState(layer.id)?.opacity.value ?? 1,
      interpolation: layerState(layer.id)?.info.interpolation,
    }));
    const innerRadiusKm = (config.interiorRadiusMeters ?? 0) / 1000;
    const imageryRadiusKm = config.outerRadiusMeters === undefined ? outerRadiusKm : config.outerRadiusMeters / 1000;
    this.imagery = layers.length ? new CubeImageryLayer({
      url: layers[0].url, layers, maxLevel: Math.max(...layers.map(layer => layer.levels)),
      residentLevel: 0, maxTextureBytes: config.resources?.imageryTextureBytes ?? 96 * 2 ** 20,
      sourceCacheBytes: config.resources?.imagerySourceCacheBytes ?? 48 * 2 ** 20, maxConcurrentRequests: 4, maxConcurrentSourceRequests: 6,
      maxUploadsPerFrame: config.resources?.uploadsPerFrame ?? 2, immutableTiles: true,
      independentNativeSources: independentBasemaps,
    }, {
      frame: config.frame, bodyId, radiusKm: outerRadiusKm,
      radialRangeKm: [innerRadiusKm, imageryRadiusKm], horizonRadiusKm: () => innerRadiusKm,
    }) : null;
    void this.imagery?.ready.catch(error => {
      if (!this.abort.signal.aborted) console.warn('[Cosmolabe] Irregular surface imagery failed', error);
    });
    tiles.addEventListener('load-tileset', ({ tileset }) => {
      if (tileset !== tiles.rootTileset) return;
      const metadata = (tileset as { extras?: { radialPageBounds?: { version: number; limitsCm?: Record<string, number[][]> } } })
        .extras?.radialPageBounds;
      const limits = metadata?.version === 1 ? metadata.limitsCm : undefined;
      if (!limits) return;
      this.imagery?.setRadialPageBounds(({ face, level, x, y }) => {
        const pyramid = limits[face];
        if (!Array.isArray(pyramid) || pyramid.length === 0) return null;
        const useLevel = Math.min(level, pyramid.length - 1);
        const divisor = 2 ** (level - useLevel);
        const i = 2 * (Math.floor(y / divisor) * 2 ** useLevel + Math.floor(x / divisor));
        const lo = pyramid[useLevel]?.[i], hi = pyramid[useLevel]?.[i + 1];
        return Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi >= lo ? [lo / 100000, hi / 100000] : null;
      });
    });

    tiles.addEventListener('load-model', ({ scene, tile }) => {
      // GLTF nodes are in tileset metres. Capture their registered Cartesian
      // transform once, before the tiles renderer inserts the world transform.
      scene.updateMatrixWorld(true);
      const casters: IrregularShadowCaster[] = [];
      const tileId = this.casterIds.get(tile) ?? this.nextCasterId++;
      this.casterIds.set(tile, tileId);
      const coverageKey = solarShadow ? this.shadowCoverageKey(tile) : 0;
      let renderable = false;
      scene.traverse(mesh => {
        if (!isMesh(mesh) || (mesh.geometry.getAttribute('position')?.count ?? 0) < 3) return;
        if (tile === tiles.root && tile.children?.length && mesh.geometry.index) {
          // The simplified whole-body mesh keeps vertex normals from the full
          // source. At distance those tiny slopes alias across the coarse faces.
          mesh.geometry.deleteAttribute('normal');
          mesh.geometry.computeVertexNormals();
        }
        renderable = true;
        const meshToBody = mesh.matrixWorld.clone();
        if (solarShadow) casters.push({ geometry: mesh.geometry, meshToBody, tileId, coverageKey, errorMeters: tile.geometricError });
        mesh.geometry.computeBoundingBox();
        this.tileMeshes.set(mesh.geometry, mesh);
        this.navigationMeshes.set(mesh, {
          bodyToMesh: meshToBody.clone().invert(), meshToBody, bounds: mesh.geometry.boundingBox!,
        });
        if (!(mesh.material instanceof THREE.MeshStandardMaterial)) return;
        let material = mesh.material;
        if (this.boundMaterials.has(material)) {
          // A shared GLTF material can be used by differently transformed nodes.
          material = material.clone();
          mesh.material = material;
          this.ownedMaterials.add(material);
        }
        this.boundMaterials.add(material);
        material.color.set(0x777777);
        material.roughness = 1;
        material.metalness = 0;
        material.onBeforeCompile = shader => {
          this.applyDisplay(shader);
          if (this.baseMap) injectDskBaseMap(shader, this.fallbackOpacity, this.baseMap.nearest, { meshToBody, texture: this.fallbackMap });
          this.solarShadow?.inject(shader, meshToBody, tileId, coverageKey);
        };
        material.customProgramCacheKey = () => `dsk_visual_v2/${!!this.baseMap}/${!!this.solarShadow}/${!!this.config.photometry}`;
        drawsAuthoredColour(material, () => this.solarShadow?.showsDiagnostic ?? false);
        this.imagery?.bindRadialMaterial(material, meshToBody);
      });
      if (!renderable) return;
      this.models.set(tile, scene);
      if (casters.length) this.tileCasters.set(tile, casters);
      if (tile === tiles.root) {
        tiles.maxDepth = Infinity;
        this.installImageryDetailBounds(scene, tile.geometricError);
      }
    });
    tiles.addEventListener('dispose-model', ({ scene, tile }) => {
      scene.traverse(mesh => {
        if (!isMesh(mesh) || Array.isArray(mesh.material)) return;
        this.imagery?.removeRadialMaterial(mesh.material);
        if (this.ownedMaterials.has(mesh.material)) mesh.material.dispose();
      });
      this.models.delete(tile);
      this.tileCasters.delete(tile);
      for (const cut of [this.shadowCut, this.localShadowCut]) {
        if (!cut.tiles.includes(tile)) continue;
        if (cut === this.localShadowCut) this.solarShadow?.invalidateLocalCasters();
        cut.tiles = [];
        cut.casters = null;
      }
      this.standbys.get(tile)?.removeFromParent();
      this.standbys.delete(tile);
    });
  }

  private installImageryDetailBounds(root: THREE.Object3D, rootErrorMeters: number): void {
    const meshes: THREE.Mesh[] = [];
    root.traverse(object => { if (isMesh(object)) meshes.push(object); });
    const mesh = meshes[0];
    const triangles = mesh?.geometry.index?.count ?? mesh?.geometry.getAttribute('position')?.count ?? 0;
    // The estimate is optional. Keep the selection envelope for large fixed
    // roots, multi-mesh roots, or angular directions the coarse mesh misses.
    if (!this.imagery || meshes.length !== 1 || triangles > 150_000) return;
    // The registered transform, read now: the tiles renderer adds its own later.
    const meshToBody = mesh.matrixWorld.clone();
    const built = buildIndirectBvh(mesh.geometry);
    if (built instanceof Promise) {
      void built.then(tree => { if (!this.abort.signal.aborted) this.setImageryDetailBounds(tree, meshToBody, rootErrorMeters); });
    } else this.setImageryDetailBounds(built, meshToBody, rootErrorMeters);
  }

  private setImageryDetailBounds(tree: MeshBVH, meshToBody: THREE.Matrix4, rootErrorMeters: number): void {
    if (!this.imagery) return;
    const bodyToMesh = meshToBody.clone().invert();
    const ray = new THREE.Ray(new THREE.Vector3().setFromMatrixPosition(bodyToMesh));
    const hitPoint = new THREE.Vector3();
    const ranges = new Map<string, readonly [number, number]>();
    const errorKm = rootErrorMeters / 1000;
    this.imagery.setRadialDetailBounds((address: ImageryAddress) => {
      const id = cubeTileId(address);
      const cached = ranges.get(id);
      if (cached) return cached;
      const { u0, v0, size } = imageryTileRect(address);
      let inner = Infinity, outer = 0;
      for (const [u, v] of [[0, 0], [0, 1], [1, 0], [1, 1], [0.5, 0.5]]) {
        ray.direction.set(...cubeFaceToDirection(address.face, u0 + u * size, v0 + v * size)).transformDirection(bodyToMesh);
        const hit = tree.raycastFirst(ray, THREE.DoubleSide);
        if (!hit) return null;
        const radius = hitPoint.copy(hit.point).applyMatrix4(meshToBody).length() / 1000;
        inner = Math.min(inner, radius);
        outer = Math.max(outer, radius);
      }
      const range = [Math.max(0, inner - errorKm), outer + errorKm] as const;
      if (ranges.size >= 8192) ranges.clear();
      ranges.set(id, range);
      return range;
    });
  }

  private isBeyondHorizon(sphere: THREE.Sphere, eye: THREE.Vector3): boolean {
    const radius = this.config.interiorRadiusMeters;
    const eyeDistance = eye.length();
    if (!radius || eyeDistance <= radius) return false;
    const sin = radius / eyeDistance;
    this.horizonAxis.copy(eye).multiplyScalar(-1 / eyeDistance);
    const axial = this.eyeToTile.subVectors(sphere.center, eye).dot(this.horizonAxis);
    // Only cull a volume wholly beyond the tangent plane and inside the
    // verified inner sphere's occlusion cone.
    if (axial - sphere.radius <= eyeDistance * (1 - sin * sin)) return false;
    const radial = Math.sqrt(Math.max(0, this.eyeToTile.lengthSq() - axial * axial));
    return axial * sin - radial * Math.sqrt(1 - sin * sin) > sphere.radius;
  }

  private shadowCoverageKey(tile: Tile): number {
    const known = this.shadowKeys.get(tile);
    if (known !== undefined) return known;
    const parent = tile.parent;
    let key = 0x8000;
    if (parent?.children) {
      // High bits describe the path; the lowest set bit marks its end.
      // A common prefix identifies overlapping ancestor/descendant coverage.
      const parentKey = this.shadowCoverageKey(parent);
      const end = parentKey & -parentKey;
      const childEnd = end >> Math.max(1, Math.ceil(Math.log2(parent.children.length)));
      const child = parent.children.indexOf(tile);
      // Zero records unavailable coverage if a hierarchy exceeds 15 path
      // bits. The depth test can still use that caster without LOD allowance.
      key = childEnd && child >= 0 ? parentKey - end + (2 * child + 1) * childEnd : 0;
    }
    this.shadowKeys.set(tile, key);
    return key;
  }

  private wantsGlobalCasterDetail(tile: Tile): boolean {
    // Keep a complete body envelope so rotation cannot change the caster
    // cut at a terminator and upstream blockers can be outside the view.
    return tile.geometricError > this.globalCasterError;
  }

  private commitShadowCut(local: boolean): void {
    const previous = local ? this.localShadowCut : this.shadowCut;
    const cut: Tile[] = [];
    const root = this.tiles.root;
    let complete = true;
    if (this.shadowDirection && root && this.tileCasters.has(root)) {
      const visit = (tile: Tile) => {
        const children = local ? tile.children?.filter(child => {
          // The packed boxes describe all source triangles before simplification.
          // A sibling outside the padded light window cannot contribute.
          return !child.boundingVolume.box || this.solarShadow!.intersectsLocalWindow(child.boundingVolume.box, this.tileSphere);
        }) : tile.children;
        const refine = !!children?.length &&
          (local ? tile.geometricError > this.solarShadow!.localCasterErrorMeters : this.wantsGlobalCasterDetail(tile));
        if (refine && children.every(child => this.tileCasters.has(child))) {
          for (const child of children) visit(child);
        } else {
          complete &&= !refine;
          cut.push(tile);
        }
      };
      // A missing local window must not draw a full-body duplicate.
      if (!local || this.solarShadow?.hasLocalWindow) visit(root);
      for (const tile of cut) this.tiles.lruCache.markUsed(tile);
    }
    // A broad transition window can start with the coherent parent cut.
    // A tighter window waits for the detailed cut or keeps its last one.
    if (local && !complete && (previous.tiles.length || !this.solarShadow?.broadLocalWindow)) {
      for (const tile of previous.tiles) this.tiles.lruCache.markUsed(tile);
      previous.casters = null;
      return;
    }
    if (cut.length === previous.tiles.length && cut.every((tile, index) => tile === previous.tiles[index]) && previous.casters) return;
    previous.tiles = cut;
    previous.casters = cut.length ? cut.flatMap(tile => this.tileCasters.get(tile)!) : null;
  }

  /** Use the in-view surface pivot or the center ray against the stable root. */
  private placeShadowReceiver(cameraTarget?: THREE.Vector3): number {
    const radius = this.config.outerRadiusMeters;
    const root = this.tiles.root;
    this.shadowReceiver.copy(this.eye);
    if (!radius || !root || this.eye.length() > radius * 1.22) return 0;
    const ray = this.shadowViewRay;
    ray.origin.copy(this.eye);
    ray.direction.set(0, 0, -1).transformDirection(this.bodyFromView);
    if (cameraTarget) {
      this.shadowReceiver.copy(cameraTarget).applyMatrix4(this.worldToBody);
      const r = this.shadowReceiver.length();
      const distance = this.eye.distanceTo(this.shadowReceiver);
      if (r > (this.config.interiorRadiusMeters ?? radius * 0.7) && r < radius && distance < radius * 0.5
        && this.eyeToTile.subVectors(this.shadowReceiver, this.eye).dot(ray.direction) >= 0.95 * distance) return distance;
    }
    let distance = Infinity;
    this.models.get(root)?.traverse(mesh => {
      if (!isMesh(mesh)) return;
      const nav = this.navigationMeshes.get(mesh);
      if (!nav) return;
      this.shadowMeshRay.copy(ray).applyMatrix4(nav.bodyToMesh);
      if (!this.shadowMeshRay.intersectsBox(nav.bounds)) return;
      const hit = this.navigationTree(mesh, nav)?.raycastFirst(this.shadowMeshRay, THREE.DoubleSide);
      if (hit) distance = Math.min(distance, hit.point.applyMatrix4(nav.meshToBody).distanceTo(this.eye));
    });
    if (!Number.isFinite(distance) || distance > radius * 0.5) {
      this.shadowReceiver.copy(this.eye);
      return Math.max(0, this.eye.length() - radius * 0.85);
    }
    ray.at(distance, this.shadowReceiver);
    return distance;
  }

  /** Search tree of a drawn tile, or undefined while a worker builds it. It is
   * shared with navigation, and by the standby copies of a tile. */
  surfaceTree(geometry: THREE.BufferGeometry): MeshBVH | undefined {
    const source = this.tileMeshes.get(geometry), nav = source && this.navigationMeshes.get(source);
    return nav ? this.navigationTree(source, nav) : undefined;
  }

  /** A tile's tree, or none while a worker builds it (the caller then uses other tiles or the physical shape). */
  private navigationTree(mesh: THREE.Mesh, nav: { tree?: MeshBVH | Promise<MeshBVH> }): MeshBVH | undefined {
    if (!nav.tree) {
      nav.tree = buildIndirectBvh(mesh.geometry);
      if (nav.tree instanceof Promise) void nav.tree.then(tree => { nav.tree = tree; });
    }
    return nav.tree instanceof Promise ? undefined : nav.tree;
  }

  navigationRadiusKm(rayKm: THREE.Ray): number | null {
    if (!this.tiles.group.visible) return null;
    const ray = rayKm.clone();
    ray.origin.multiplyScalar(1000);
    const localRay = new THREE.Ray();
    let farthest = 0;
    const test = (tile: Tile) => this.models.get(tile)?.traverse(mesh => {
      if (!isMesh(mesh)) return;
      const nav = this.navigationMeshes.get(mesh);
      if (!nav) return;
      localRay.copy(ray).applyMatrix4(nav.bodyToMesh);
      if (!localRay.intersectsBox(nav.bounds)) return;
      const hit = this.navigationTree(mesh, nav)?.raycastFirst(localRay, THREE.DoubleSide);
      if (hit) farthest = Math.max(farthest, hit.point.applyMatrix4(nav.meshToBody).dot(ray.direction) * -0.001);
    });
    for (const tile of this.committed) test(tile);
    if (!farthest && this.tiles.root) test(this.tiles.root);
    return farthest || null;
  }

  private collectCover(tile: Tile): boolean {
    this.measureTile(tile, this.viewError);
    const refine = this.viewError.error > this.tiles.errorTarget;
    const start = this.committed.length;
    if (refine && tile.children?.length && tile.children.every(child => {
      // Shadow demand only supplies geometry. The camera's original
      // screen error and visibility decide what enters the visual cut.
      if (!(child as Partial<TileWithBounds>).engineData?.boundingVolume) return false;
      this.measureTile(child, this.viewError);
      return !this.viewError.inView || this.collectCover(child);
    }) && this.committed.length > start) return true;
    this.committed.length = start;
    if (!this.models.has(tile)) return false;
    this.committed.push(tile);
    return true;
  }

  private commitCover(): boolean {
    const { root, visibleTiles, lruCache } = this.tiles;
    this.committed.length = 0;
    if (root && this.models.has(root)) {
      lruCache.markUsed(root);
      this.collectCover(root);
    }
    // Commit either a parent or its complete visible child cover. Loaded
    // ancestors selected as fallback share the original GLB geometry and
    // materials. Keep them outside upstream's independent visibility changes.
    const shown = new Set(this.committed);
    for (const [tile, standby] of this.standbys) {
      if (!shown.has(tile) || visibleTiles.has(tile)) standby.removeFromParent();
    }
    for (const tile of visibleTiles) {
      const model = this.models.get(tile);
      if (model) model.visible = shown.has(tile);
    }
    for (const tile of this.committed) {
      lruCache.markUsed(tile);
      if (visibleTiles.has(tile)) continue;
      let standby = this.standbys.get(tile);
      if (!standby) {
        standby = this.models.get(tile)!.clone(true);
        standby.visible = true;
        this.standbys.set(tile, standby);
      }
      if (standby.parent !== this.fallback) {
        this.fallback.add(standby);
        standby.updateWorldMatrix(true, true);
      }
    }
    return this.committed.length > 0;
  }

  update(views: readonly DskView[], renderer: THREE.WebGLRenderer, bodyRadius: number, shadowDirection: THREE.Vector3 | null,
    shadowQuality: 'off' | SolarShadowQuality): boolean {
    const now = performance.now();
    const elapsed = now - this.lastActiveAt;
    const continuous = this.active && elapsed > 0 && elapsed < 150;
    this.active = true;
    this.lastActiveAt = now;
    const center = this.tiles.group.getWorldPosition(this.center);
    const footprintAt = ({ camera, height }: DskView) =>
      Math.max(1e-15, center.distanceTo(camera.position) - bodyRadius) * 2 / (height * camera.projectionMatrix.elements[5]);
    // One bounded shadow working set. Use the view with the finest surface
    // footprint for the local window; every view still gets the global shadow.
    const ordered = [...views].sort((a, b) => footprintAt(a) - footprintAt(b));
    const incumbent = ordered.findIndex(view => view.camera === this.shadowCamera);
    if (incumbent > 0 && footprintAt(ordered[incumbent]) < 1.15 * footprintAt(ordered[0])) {
      ordered.unshift(...ordered.splice(incumbent, 1));
    }
    const { camera, height, target } = ordered[0];
    this.shadowCamera = camera;
    this.shadowDirection = shadowDirection;
    this.tiles.loadSiblings = shadowDirection !== null;
    this.worldToBody.copy(this.tiles.group.matrixWorld).invert();
    this.bodyFromView.multiplyMatrices(this.worldToBody, camera.matrixWorld);
    this.eye.setFromMatrixPosition(this.bodyFromView);
    const pixelAngle = 2 / (height * camera.projectionMatrix.elements[5]);
    const localSun = this.localShadows ? shadowDirection : null;
    this.solarShadow?.prepareLocal(this.eye, this.shadowReceiver, localSun, shadowQuality, renderer.capabilities.maxTextureSize,
      localSun ? this.placeShadowReceiver(target) : 0, pixelAngle);
    this.rotation.setFromRotationMatrix(this.rotationMatrix.extractRotation(this.bodyFromView));
    // During fast navigation, spend raster work first on broader coverage.
    // Cached fine pages remain usable and the ordinary target resumes at rest.
    if (continuous && (this.eye.distanceTo(this.previousEye) > Math.max(1, this.eye.length()) * elapsed * 0.00045
      || this.previousRotation.angleTo(this.rotation) > elapsed * 0.00045)) this.movingUntil = now + 180;
    this.previousEye.copy(this.eye);
    this.previousRotation.copy(this.rotation);
    this.hasSecondView = ordered.length > 1;
    if (this.hasSecondView) this.secondEye.copy(ordered[1].camera.position).applyMatrix4(this.worldToBody);
    const imageryViews = ordered.map((view, index) => {
      const traversal = this.cameras[index];
      const distance = center.distanceTo(view.camera.position);
      traversal.copy(view.camera, false);
      traversal.near = Math.max(1e-15, (distance - bodyRadius) * 0.01);
      traversal.far = Math.max(distance + 2 * bodyRadius, traversal.near * 2);
      traversal.updateProjectionMatrix();
      traversal.updateMatrixWorld();
      this.tiles.setCamera(traversal);
      this.tiles.setResolution(traversal, view.height * traversal.aspect, view.height);
      return { camera: traversal, pixelAngleRad: 2 / (view.height * traversal.projectionMatrix.elements[5]) };
    });
    if (!this.hasSecondView) this.tiles.deleteCamera(this.cameras[1]);
    if (shadowDirection && this.solarShadow && shadowQuality !== 'off' && Number.isFinite(pixelAngle)) {
      // Limit the whole-body cut by both the shadow map texel and the
      // projected receiver footprint. Local casters have their own finer cut.
      const minimum = 3 * this.solarShadow.globalTexelMeters('high', Infinity);
      const footprint = this.eye.length() * pixelAngle;
      let receiverError = this.globalReceiverError || minimum;
      // Hysteresis keeps a coherent global cut on small zoom reversals.
      while (receiverError * 1.5 < footprint) receiverError *= 2;
      while (receiverError > minimum && footprint < receiverError * 0.6) receiverError /= 2;
      this.globalReceiverError = receiverError;
      this.globalCasterError = Math.max(receiverError, 3 * this.solarShadow.globalTexelMeters(shadowQuality, renderer.capabilities.maxTextureSize));
    } else {
      this.globalCasterError = Infinity;
      this.globalReceiverError = 0;
    }
    for (const tile of [...this.committed, ...this.shadowCut.tiles, ...this.localShadowCut.tiles]) if (tile !== this.tiles.root) this.tiles.lruCache.markUnused(tile);
    this.tiles.update();
    const rootModel = this.tiles.root && this.models.get(this.tiles.root);
    if (rootModel && !this.programRequested) {
      // Compile the tiles' shared program without stalling a frame
      // (KHR_parallel_shader_compile); the coarse shape stays drawn meanwhile.
      this.programRequested = true;
      let scene: THREE.Object3D = this.tiles.group;
      while (scene.parent) scene = scene.parent;
      const ready = () => { this.programReady = true; };
      renderer.compileAsync(rootModel, camera, scene instanceof THREE.Scene ? scene : null).then(ready, ready);
    }
    const covered = this.programReady && this.commitCover();
    this.commitShadowCut(false);
    this.commitShadowCut(true);
    this.imagery?.update(this.cameras[0], this.tiles.group.matrixWorld, pixelAngle, renderer, true, now < this.movingUntil ? 5 / 3 : 1, imageryViews.slice(1));
    // Keep the static map under the streamed layers. They composite over it
    // per fragment by their actual page coverage and opacity, so it shows
    // wherever they are hidden, loading, failed or missing.
    this.fallbackMap.value = this.baseMap?.texture ?? null;
    this.fallbackOpacity.value = this.fallbackMap.value ? this.baseMap!.opacity.value : 0;
    return covered;
  }

  bindCoarseMaterial(material: THREE.Material): void {
    this.imagery?.bindRadialMaterial(material, new THREE.Matrix4().makeScale(1000, 1000, 1000));
  }

  unbindCoarseMaterial(material: THREE.Material): void {
    this.imagery?.removeRadialMaterial(material);
  }

  applyDisplay(shader: Parameters<typeof injectAirlessPhotometry>[0]): void {
    injectAsIsDisplayIntoShader(shader, this.asIs);
    injectSolarIlluminance(shader, this.solarIlluminance);
    if (this.config.photometry) injectAirlessPhotometry(shader, this.config.photometry, this.photometryActive);
  }

  updateDisplayCenter(center: THREE.Vector3, camera: THREE.Camera): void {
    this.asIs.centerView.value.copy(center).applyMatrix4(camera.matrixWorldInverse);
  }

  suspend(): void {
    if (!this.active) return;
    this.active = false;
    this.tiles.group.visible = false;
    this.imagery?.pauseRefinement();
  }

  get committedTiles(): number { return this.committed.length; }
  get suspendedAt(): number | null { return this.active ? null : this.lastActiveAt; }

  setLighting(mode: LightingMode, imagery: ImageryLightingMode, bakedSource: boolean): void {
    this.asIs.nightFloor.value = LIGHTING_MODES[mode].bakedNightFloor;
    this.photometryActive.value = mode === 'natural' && !bakedSource;
    // Acquisition-lit photography uses the baked day-side image. Its
    // uncovered relief keeps the ordinary global shadow approximation.
    this.localShadows = !bakedSource || imagery === 'simulated';
    if (this.imagery) {
      this.imagery.lightingMode = mode;
      this.imagery.imageryLightingMode = imagery;
    }
  }

  setLayer(id: string, opacity: number): void {
    this.imagery?.setLayerOpacity(id, opacity);
  }

  info(id: string) {
    return this.imagery?.imageryLayers.find(layer => layer.id === id);
  }

  setLayerInterpolation(id: string, interpolation: ImageryInterpolation): void {
    this.imagery?.setLayerInterpolation(id, interpolation);
  }

  dispose(): void {
    this.abort.abort();
    this.tiles.group.removeFromParent();
    this.tiles.dispose();
    this.fallback.clear();
    this.imagery?.dispose();
  }
}
