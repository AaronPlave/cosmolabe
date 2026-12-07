import * as THREE from 'three';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { Tile } from '3d-tiles-renderer';
import { TilesRenderer } from '3d-tiles-renderer/three';
import { GLTFExtensionsPlugin, ImageOverlayPlugin, XYZTilesOverlay } from '3d-tiles-renderer/three/plugins';
import type { ImageryLayerInfo } from './ImageryLayers.js';
import { isMesh } from './internal/three-typeguards.js';
import { installPlanetocentricOverlayProjection } from './PlanetocentricOverlay.js';
import {
  createSurfaceAsIsUniforms, injectAsIsDisplayIntoShader, injectOverlayAsIsIntoShader,
  LIGHTING_MODES, type ImageryIllumination, type ImageryLightingMode, type LightingMode,
} from './SurfaceIllumination.js';

export interface DskTileImagery {
  id: string;
  name: string;
  url: string;
  attribution: string;
  maxLevel: number;
  resolutionMeters: number;
  illumination: ImageryIllumination;
}
export interface DskVisualTilesConfig {
  url: string;
  frame: string;
  sourceVersion: string;
  interiorRadiusMeters?: number;
  imagery: DskTileImagery[];
}

const IMAGERY_PATCH_SIZE = 256;
const GEOMETRY_ERROR_PIXELS = 2.5;
const DOWNLOAD_CACHE_BYTES = 40 * 1024 ** 2;
const DOWNLOAD_CACHE_ENTRIES = 1600;
type TileViewError = { inView: boolean; error: number };
type TileWithBounds = Tile & { engineData: { boundingVolume: { getSphere(target: THREE.Sphere): void } } };

class IrregularImageryOverlay extends XYZTilesOverlay {
  asIs = 0;
  constructor(url: string, maxLevel: number, readonly longitudePhase: number,
    private readonly fetchAsset: (url: string, options: RequestInit) => Promise<Response>) {
    super({ url, levels: maxLevel + 1, tileDimension: 256, projection: 'EPSG:4326' });
  }

  fetch(url: string, options: RequestInit = {}): Promise<Response> {
    return this.fetchAsset(this.preprocessURL?.(url) ?? url, options);
  }

  setRegionVisible(range: number[] | null, visible: boolean): void {
    // The complementary longitude phase is intentionally absent on this tile.
    if (range) (XYZTilesOverlay.prototype as unknown as {
      setRegionVisible(range: number[], visible: boolean): void;
    }).setRegionVisible.call(this, range, visible);
  }
}

/** Visual replacement of an irregular shape in the authoritative DSK's frame. */
export class DskVisualTiles {
  readonly tiles: TilesRenderer;
  private readonly abort = new AbortController();
  private readonly asIs = createSurfaceAsIsUniforms();
  private readonly camera = new THREE.PerspectiveCamera();
  private readonly cameraDirection = new THREE.Vector3();
  private readonly bodyFromView = { value: new THREE.Matrix4() };
  private readonly bounds = new THREE.Box3();
  private readonly tileSphere = new THREE.Sphere();
  private readonly viewport = new THREE.Vector2();
  private readonly eye = new THREE.Vector3();
  private readonly previousEye = new THREE.Vector3();
  private readonly previousDirection = new THREE.Vector3();
  private readonly viewDirection = new THREE.Vector3();
  private readonly horizonAxis = new THREE.Vector3();
  private readonly eyeToTile = new THREE.Vector3();
  private rootShown = false;
  private lastJumpTime = -Infinity;
  private readonly downloads = new Map<string, Blob>();
  private downloadBytes = 0;
  private readonly mapLayers: Map<string, { overlays: IrregularImageryOverlay[]; requests: number; failures: number }>;

  constructor(readonly config: DskVisualTilesConfig, renderer: THREE.WebGLRenderer) {
    const tiles = this.tiles = new TilesRenderer(config.url);
    tiles.fetchOptions = { signal: this.abort.signal, cache: 'force-cache' };
    tiles.group.scale.setScalar(0.001); // Cartesian source metres in the DSK's km frame.
    tiles.ellipsoid.radius.setScalar(250); // Spherical normal guides imagery subdivisions only.
    tiles.errorTarget = GEOMETRY_ERROR_PIXELS;
    tiles.loadSiblings = false;
    tiles.maxTilesProcessed = 96;
    tiles.downloadQueue.maxJobs = 4;
    tiles.parseQueue.maxJobs = 2;
    tiles.lruCache.maxSize = 208;
    tiles.lruCache.minSize = 184;
    tiles.lruCache.maxBytesSize = 128 * 1024 ** 2;
    tiles.lruCache.minBytesSize = 112 * 1024 ** 2;
    tiles.registerPlugin({
      name: 'dsk-mesh-fetch',
      fetchData: (url: string, options: RequestInit) => new URL(url).pathname.endsWith('.glb')
        ? this.fetchAsset(url, options)
        : null,
    });
    tiles.registerPlugin(new GLTFExtensionsPlugin({ meshoptDecoder: MeshoptDecoder }));
    const traversal = tiles as TilesRenderer & {
      calculateTileViewError(tile: TileWithBounds, target: TileViewError): void;
    };
    const defaultViewError = traversal.calculateTileViewError.bind(traversal);
    traversal.calculateTileViewError = (tile, target) => {
      defaultViewError(tile, target);
      if (!target.inView) return;
      tile.engineData.boundingVolume.getSphere(this.tileSphere);
      if (this.isBeyondHorizon(this.tileSphere)) {
        target.inView = false;
        return;
      }
      if (tile.internal.virtualChildCount) {
        // Virtual children keep the same shape. Refine when a composed texel
        // would cover more than 1.6 screen pixels, even on a flat patch.
        const texelMeters = 2 * this.tileSphere.radius / IMAGERY_PATCH_SIZE;
        const pixelsPerMetre = this.viewport.y * this.camera.projectionMatrix.elements[5]
          / (2 * this.eye.distanceTo(this.tileSphere.center));
        target.error = Math.max(target.error, GEOMETRY_ERROR_PIXELS * texelMeters * pixelsPerMetre / 1.6);
      }
    };
    this.mapLayers = new Map(config.imagery.map(layer => {
      const state = { overlays: [] as IrregularImageryOverlay[], requests: 0, failures: 0 };
      const countRequest = () => { state.requests++; };
      const fetchImagery = (url: string, options: RequestInit) => this.fetchAsset(url, options, countRequest);
      state.overlays = [0, 0.5].map(phase => new IrregularImageryOverlay(layer.url, layer.maxLevel, phase, fetchImagery));
      for (const overlay of state.overlays) {
        overlay.preprocessURL = url => {
          // A half-turn changes only the column address, so both sampling
          // phases use the same versioned geographic source objects.
          if (overlay.longitudePhase === 0) return url;
          return url.replace(/(\/(\d+)\/)(\d+)(\/\d+\.[^/]+)$/, (_, prefix, level, x, suffix) => {
            const half = 2 ** Number(level);
            return `${prefix}${(Number(x) + half) % (2 * half)}${suffix}`;
          });
        };
      }
      return [layer.id, state];
    }));
    const overlays = [...this.mapLayers.values()].flatMap(layer => layer.overlays);
    const imagery = new ImageOverlayPlugin({ renderer, overlays, resolution: IMAGERY_PATCH_SIZE, enableTileSplitting: true });
    installPlanetocentricOverlayProjection(imagery, overlay => (overlay as IrregularImageryOverlay).longitudePhase * 2 * Math.PI,
      (scene, offset, bodyFromWorld) => {
        this.bounds.setFromObject(scene).getCenter(this.cameraDirection);
        if (scene.parent) this.cameraDirection.applyMatrix4(bodyFromWorld);
        // Put the texture seam behind the centre of each Cartesian patch.
        return (this.cameraDirection.x < 0) === (offset !== 0);
      });
    tiles.registerPlugin(imagery);

    tiles.addEventListener('load-model', ({ scene }) => {
      scene.traverse(mesh => {
        if (!isMesh(mesh) || !(mesh.material instanceof THREE.MeshStandardMaterial)) return;
        const material = mesh.material;
        material.color.set(0x777777);
        material.roughness = 1;
        material.metalness = 0;
        const compile = material.onBeforeCompile.bind(material);
        material.onBeforeCompile = (shader, renderer) => {
          compile(shader, renderer);
          this.projectImagery(shader, mesh.geometry, overlays);
          injectAsIsDisplayIntoShader(shader, this.asIs);
          injectOverlayAsIsIntoShader(shader);
        };
        material.customProgramCacheKey = () => 'dsk-irregular-imagery-v1';
        material.needsUpdate = true;
      });
    });
    tiles.addEventListener('load-error', event => {
      const { overlay, error } = event as typeof event & { overlay?: IrregularImageryOverlay };
      if (!overlay || error.name === 'AbortError') return;
      for (const layer of this.mapLayers.values()) {
        if (layer.overlays.includes(overlay)) layer.failures++;
      }
    });
  }

  // Keep encoded products separately from the rendered tile cache. Revisiting
  // an evicted patch can rebuild it without sending the same asset through fetch.
  private readonly fetchAsset = async (url: string, options: RequestInit, onRequest?: () => void): Promise<Response> => {
    options.signal?.throwIfAborted();
    this.abort.signal.throwIfAborted();
    const cached = this.downloads.get(url);
    if (cached) {
      this.downloads.delete(url);
      this.downloads.set(url, cached);
      return new Response(cached);
    }
    onRequest?.();
    const response = await fetch(url, { cache: 'force-cache', ...options });
    if (response.status !== 200 || response.headers.get('cache-control')?.includes('no-store')) return response;
    const blob = await response.blob();
    if (blob.size <= DOWNLOAD_CACHE_BYTES && !options.signal?.aborted && !this.abort.signal.aborted && !this.downloads.has(url)) {
      this.downloads.set(url, blob);
      this.downloadBytes += blob.size;
      while (this.downloadBytes > DOWNLOAD_CACHE_BYTES || this.downloads.size > DOWNLOAD_CACHE_ENTRIES) {
        const oldest = this.downloads.entries().next().value!;
        this.downloads.delete(oldest[0]);
        this.downloadBytes -= oldest[1].size;
      }
    }
    return new Response(blob);
  };

  private isBeyondHorizon(sphere: THREE.Sphere): boolean {
    const radius = this.config.interiorRadiusMeters;
    const eyeDistance = this.eye.length();
    if (!radius || eyeDistance <= radius) return false;
    const sin = radius / eyeDistance;
    const axial = this.eyeToTile.subVectors(sphere.center, this.eye).dot(this.horizonAxis);
    // The whole tile must be beyond the tangent plane and within the cone of
    // the verified interior sphere. This keeps partially occluded tiles intact.
    if (axial - sphere.radius <= eyeDistance * (1 - sin * sin)) return false;
    const radial = Math.sqrt(Math.max(0, this.eyeToTile.lengthSq() - axial * axial));
    return axial * sin - radial * Math.sqrt(1 - sin * sin) > sphere.radius;
  }

  private projectImagery(shader: {
    vertexShader: string; fragmentShader: string; uniforms: Record<string, { value: unknown }>;
  }, geometry: THREE.BufferGeometry, overlays: IrregularImageryOverlay[]): void {
    const varying = 'varying vec3 vIrregularBodyPosition;\n';
    const layerDefines = Array.from({ length: 10 }, (_, i) =>
      `#ifndef LAYER_${i}_EXISTS\n#define LAYER_${i}_EXISTS 0\n#endif\n`).join('');
    shader.uniforms.irregularBodyFromView = this.bodyFromView;
    shader.uniforms.irregularImageryBounds = {
      value: overlays.map((_, i) => {
        const attribute = geometry.getAttribute(`layer_uv_${i}`);
        return attribute instanceof THREE.BufferAttribute
          ? new THREE.Vector4().fromBufferAttribute(attribute, 0) : new THREE.Vector4();
      }),
    };
    shader.vertexShader = varying + 'uniform mat4 irregularBodyFromView;\n'
      + shader.vertexShader.replace(/(?:attribute vec3 layer_uv_|varying vec3 v_layer_uv_).*?;/g, '')
        .replace('v_layer_uv_UNROLLED_LOOP_INDEX = layer_uv_UNROLLED_LOOP_INDEX;', '')
        .replace('#include <project_vertex>', `#include <project_vertex>
          vIrregularBodyPosition = (irregularBodyFromView * mvPosition).xyz;`);
    shader.fragmentShader = varying + layerDefines
      + `uniform vec4 irregularImageryBounds[${Math.max(overlays.length, 1)}];\n` + shader.fragmentShader
      .replace('varying vec3 v_layer_uv_UNROLLED_LOOP_INDEX;', '')
      .replace(/(struct LayerInfo\s*\{[^}]*?float opacity;)/, '$1 float longitudePhase;')
      .replace(/(#if UNROLLED_LOOP_INDEX < LAYER_COUNT)(\s*layerUV =)/, '$1 && LAYER_UNROLLED_LOOP_INDEX_EXISTS$2')
      .replace('layerUV = v_layer_uv_UNROLLED_LOOP_INDEX;', `
      {
        vec4 bounds = irregularImageryBounds[UNROLLED_LOOP_INDEX];
        vec3 p = vIrregularBodyPosition;
        float x = abs(p.x) < 1e-12 ? 1e-12 : p.x;
        vec2 uv = vec2(0.5 + atan(p.y, x) / (2.0 * PI) - layerInfo[i].longitudePhase,
          0.5 + atan(p.z, max(length(p.xy), 1e-12)) / PI);
        uv.x -= round(uv.x - 0.5 * (bounds.x + bounds.z));
        vec2 span = bounds.zw - bounds.xy;
        layerUV = vec3((uv - bounds.xy) / max(span, vec2(1e-7)), 0.5);
      }
      `);
    // The overlay plugin skips uncovered slots. Initialise them before Three
    // uploads the contiguous array of structs used by the material.
    const info = shader.uniforms.layerInfo?.value as Array<IrregularImageryOverlay | undefined> | undefined;
    if (info) overlays.forEach((overlay, i) => { info[i] ??= overlay; });
  }

  update(camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, bodyRadius: number): boolean {
    const distance = this.tiles.group.getWorldPosition(this.cameraDirection).distanceTo(camera.position);
    this.asIs.centerView.value.copy(this.cameraDirection).applyMatrix4(camera.matrixWorldInverse);
    this.bodyFromView.value.copy(this.tiles.group.matrixWorld).invert().multiply(camera.matrixWorld);
    this.eye.setFromMatrixPosition(this.bodyFromView.value);
    this.horizonAxis.copy(this.eye).normalize().negate();
    this.camera.copy(camera, false);
    this.camera.near = Math.max(1e-13, (distance - bodyRadius) * 0.01);
    this.camera.far = Math.max(distance + 2 * bodyRadius, this.camera.near * 2);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.tiles.setCamera(this.camera);
    renderer.getSize(this.viewport);
    this.tiles.setResolution(this.camera, this.viewport.x, this.viewport.y);
    this.viewDirection.set(0, 0, -1).transformDirection(this.bodyFromView.value);
    const jumped = this.eye.distanceToSquared(this.previousEye) > this.eye.lengthSq() * 0.15 ** 2
      || this.viewDirection.dot(this.previousDirection) < 0.96;
    this.previousEye.copy(this.eye);
    this.previousDirection.copy(this.viewDirection);
    const now = performance.now();
    if (jumped) this.lastJumpTime = now;
    const { root, lruCache } = this.tiles;
    // A continuous pan keeps its detail. Request a coarse cover first when
    // a camera jump can land outside the previously covered surface.
    this.tiles.loadAncestors = !this.rootShown || now - this.lastJumpTime < 120;
    this.tiles.update();
    if (root) {
      this.rootShown ||= this.tiles.visibleTiles.has(root);
      if (this.rootShown) lruCache.markUsed(root);
    }
    return this.tiles.visibleTiles.size > 0;
  }

  setLighting(mode: LightingMode, imagery: ImageryLightingMode): void {
    this.asIs.nightFloor.value = LIGHTING_MODES[mode].bakedNightFloor;
    for (const layer of this.config.imagery) {
      for (const overlay of this.mapLayers.get(layer.id)!.overlays) {
        overlay.asIs = mode === 'flood' || (layer.illumination === 'baked' && imagery === 'original') ? 1 : 0;
      }
    }
  }

  setLayer(id: string, opacity: number): void {
    const layer = this.mapLayers.get(id);
    if (layer) for (const overlay of layer.overlays) overlay.opacity = opacity;
  }

  info(id: string): Pick<ImageryLayerInfo, 'status' | 'requests' | 'failedTiles'> {
    const layer = this.mapLayers.get(id);
    return { status: layer?.failures ? 'partial' : layer?.requests ? 'ok' : 'idle',
      requests: layer?.requests ?? 0, failedTiles: layer?.failures ?? 0 };
  }

  dispose(): void {
    this.abort.abort();
    this.downloads.clear();
    this.downloadBytes = 0;
    this.tiles.group.removeFromParent();
    this.tiles.dispose();
  }
}
