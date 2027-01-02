import { lunarProductFrame } from '@cosmolabe/core';
import * as THREE from 'three';
import { clampOpacity, describeImageryLayers, layerStatus, type ImageryInterpolation, type ImageryLayerInfo } from './ImageryLayers.js';
import { drawsAuthoredColour } from './DisplayResponse.js';
import { declareSurfaceAsIs, imageryAsIsWeight, type LightingMode, type ImageryLightingMode } from './SurfaceIllumination.js';
import type { TerrainImageryConfig } from './TerrainManager.js';
import type { SurfaceAppearance } from './SurfaceAppearance.js';
import { fetchWithRetry } from './fetchWithRetry.js';
import type { WMTSCapabilitiesResult } from '3d-tiles-renderer/three/plugins';
import { InThreadExecutor, SourceTileCache, UndatableSourceError, VirtualCubeSource, VirtualSourceConfigError, WorkerExecutor, virtualImageryWorkerFactory, type SourceTileCacheStats, type VirtualSourceCoverage, type VirtualSourceStats, type VirtualTileExecutor, type VirtualTileResult } from './VirtualCubeImagery.js';
import { sourceLatitudeToGeocentric } from './surface/ProjectedImagery.js';
import { cubeTileId, cubeFaceBasis, type CubeFace } from './surface/CubeSphere.js';
import { selectImageryBlocks } from './surface/CubeImagerySelection.js';
import { CubeImageryPages, type ImageryPage } from './CubeImageryPages.js';
import { ImageryRefinement, imageryChildren, imageryParent, type ImageryCover } from './surface/ImageryRefinement.js';
import {
  CubeImageryAvailability, blockBoundingSphere, blockBoundingBox, blockRectInTile, boxBeyondHorizon, distanceToBlockBox, imageryTileRect, imageryTileUri,
  parseImageryAddress, tileProjectiveBasis, validateCubeImageryManifest, directionToTexel, texelGroundSizeKm,
  type CubeImageryManifest, type ImageryAddress, type Vec3,
} from './surface/CubeImagery.js';

/** Independent imagery trees and GPU pages, composited on authoritative terrain.
 * Neither imagery resolution nor texture arrival changes terrain geometry,
 * picking targets or CPU physical-surface queries. Conflicting shared material
 * bindings are isolated once per terrain mesh, never per imagery patch. */
export interface CubeImageryConfig {
  /** `imagery.json` written by `scripts/terrain/cube_imagery.py`. */
  url: string;
  /** Globe.imagery cube products, bottom to top. Shares geometry, draws and one texture budget. */
  layers?: TerrainImageryConfig[];
  /** Target projected size of one imagery texel, px. Default 1.5. */
  maxScreenTexelError?: number;
  /** Residency target including mipmaps: 160 MiB for one/two sources, 512 MiB
   * for larger stacks. Display references and a four-page transition reservation
   * are protected; allocated bytes and any overage are reported separately. */
  maxTextureBytes?: number;
  /** Concurrent tile requests. Default 8. */
  maxConcurrentRequests?: number;
  /** Maximum new staging texture uploads per update. */
  maxUploadsPerFrame?: number;
  /** Versioned native pages can be reused by the browser after GPU eviction. */
  immutableTiles?: boolean;
  /** Native products with no mandatory base, such as alternate DSK basemaps. */
  independentNativeSources?: boolean;
  /** Levels loaded up front and never evicted. Default 1 for one product (30 tiles, ~11 MB); 0 for a stack (six roots per source). */
  residentLevel?: number;
  /** Deprecated selection hint; imagery no longer splits terrain geometry. */
  maxBlocksPerTile?: number;
  /** A failed tile is not requested again for this long, ms, doubling per failure up to 16×. Default 30 000. */
  retryFailedMs?: number;
  /** Cap on the imagery level used (default: the manifest's). For fixed-level comparisons. */
  maxLevel?: number;
  /** Tile size and gutter of virtual cube tiles when the base is not a cube product
   * (otherwise the base product's). Default 256 and 4, the `cube_imagery.py`
   * defaults, so native cube products can stack over a virtual base; a native
   * product of another tile size or gutter is refused with the mismatch named. */
  virtualTileSize?: number;
  virtualGutter?: number;
  /** Decoded source-tile cache shared by all virtual sources, bytes. Default 96 MiB. */
  sourceCacheBytes?: number;
  /** Concurrent source-tile requests across virtual sources. Default 8. */
  maxConcurrentSourceRequests?: number;
  /** Upper bound on decoded source pixels one virtual cube tile may read. Default 9 × 512². */
  maxSourcePixels?: number;
  /** Resampling workers (when the host registered a worker factory). Default: half the cores, 1–3. */
  virtualWorkers?: number;
}

const defaultVirtualWorkers = () => Math.max(1, Math.min(3, Math.floor((globalThis.navigator?.hardwareConcurrency ?? 2) / 2)));

/** Diagnostics of one virtual (resampled) source. */
export interface VirtualSourceReport {
  id: string; date: string | null | undefined; coverage: VirtualSourceCoverage | null; stats: VirtualSourceStats;
  /** Resident tiles drawn partly from parent source tiles (refreshed on backoff and by `retryFailed`). */
  degradedResident: number;
  /** Tiles that cannot be produced within the read budget at any matrix (their ancestor is shown). */
  limitedTiles: number;
  /** Resident tiles produced from a coarser source matrix than their texel size asks for, to fit the read budget. */
  coarsenedResident: number;
  /** Setup failure (e.g. capabilities outage); retried by `retryFailed` or re-enabling the layer. */
  setupError: string | null;
}

export interface CubeImageryStats {
  version: string | null;
  ready: boolean;
  /** The mandatory base manifest failed to initialize. */
  manifestFailed: boolean;
  /** Resident textures (all levels) and how many are pinned coarse levels. */
  textures: number;
  pinnedTextures: number;
  /** Estimated GPU bytes of resident textures (RGBA8 + mipmaps) against the budget. */
  textureBytes: number;
  /** Decoded page pixels retained for GPU context restoration. */
  decodedPageBytes: number;
  maxTextureBytes: number;
  /** Requests started, bytes received, failures, aborted requests and evicted textures since creation/reset. */
  requests: number;
  bytes: number;
  /** Native page decoding wall time, from encoded blob to ImageBitmap. */
  nativeDecodeMs: number;
  failures: number;
  aborted: number;
  evicted: number;
  inFlight: number;
  /** Wanted tiles not yet requested (bounded by the wanted set of the last frame). */
  queued: number;
  failedTiles: number;
  /** A wanted tile could not start because the budget was full of textures in use. */
  budgetLimited: boolean;
  /** Last frame: geometry tiles drawn with imagery, of them split, and imagery blocks drawn. */
  tiles: number;
  splitTiles: number;
  blocks: number;
  /** Extra draws from splitting (blocks beyond one per tile) and the block geometry they hold. */
  extraDraws: number;
  blockGeometryBytes: number;
  /**
   * Blocks by displayed and wanted imagery level. Fallback blocks show a coarser
   * ancestor while theirs loads; failed blocks show one because theirs (or an
   * ancestor of it) failed and is waiting for its retry.
   */
  displayedLevels: Record<number, number>;
  wantedLevels: Record<number, number>;
  fallbackBlocks: number;
  failedBlocks: number;
  untexturedBlocks: number;
  /** Blocks without a resident mandatory-base ancestor; optional alpha cannot establish coverage. */
  baseUncoveredBlocks: number;
  maxDisplayedLevel: number;
  /** CPU ms of the last update (selection + block builds) and cumulative block-build ms. */
  updateMs: number;
  committedGroups: number;
  waitingGroups: number;
  gpuAllocatedBytes: number;
  /** Additional fixed reservation for a four-child transition, above the target. */
  transitionTextureBytes: number;
  /** Protected working-set bytes above a newly reduced residency target. */
  protectedOverBudgetBytes: number;
  uploadMs: number;
  gpuError: string | null;
  /** Errors observed before our allocation, excluded from allocation failure. */
  inheritedGlErrors: readonly number[];
  blockBuildMs: number;
  /** Shared source-tile cache of virtual sources; null when the stack has none. */
  sourceCache: SourceTileCacheStats | null;
  /** Virtual cube tiles produced, of them drawn partly from parent source tiles, and resampling cost. */
  virtualTiles: { produced: number; degraded: number; sourceLimited: number; planMs: number; resampleMs: number; maxTileMs: number };
}

export type CubeImageryDebug = 'none' | 'unlit' | 'level' | 'residency' | 'detail';
type TextureLoader = (url: string, signal: AbortSignal) => Promise<{ texture: THREE.Texture; bytes: number; downloadBytes: number; decodeMs?: number }>;

interface Source {
  index: number; baseUrl: string; manifest: CubeImageryManifest | null;
  availability: CubeImageryAvailability | null; refinement: ImageryRefinement | null;
  cover: ImageryCover[]; info: ImageryLayerInfo; setupFailed: boolean; setupError: string | null;
  setup: AbortController | null;
  /** Non-cube layer resampled into cube tiles (#136); null for a cube product. */
  config: TerrainImageryConfig; virtual: VirtualCubeSource | null;
  /** Acquisition day: undefined time-independent, null nothing to show. */
  date: string | null | undefined;
  /** Declared bounds as geocentric lon/lat (what the cube renderer compares with
   * geocentric directions); `info.bounds` keeps the declared values for the UI. */
  renderBounds: [number, number, number, number] | null;
  /** Linear-light tint multiplied into this source's pixels (`color`); white by default. */
  tint: THREE.Color;
}
type MatrixReadback = Pick<VirtualTileResult, 'matrix' | 'wantedMatrix' | 'displayedMatrices'>;
interface ProducedPage {
  texture: THREE.Texture;
  bytes: number;
  transparent: boolean;
  opaque: boolean;
  degraded: boolean;
  coarsened: boolean;
  matrices: MatrixReadback;
}
interface Entry {
  source: Source; id: string; address: ImageryAddress;
  state: 'loading' | 'ready' | 'failed'; texture: THREE.Texture | null; transparent: boolean; opaque: boolean; uploadBlocked: boolean;
  bytes: number; lastUsed: number; lastWanted: number; pinned: boolean;
  controller: AbortController | null; failedAt: number; failures: number;
  /** A virtual tile partly drawn from coarser parent source tiles. */
  degraded: boolean;
  /** Cannot be produced within the read budget at any matrix: deterministic, never retried. */
  limited: boolean;
  /** Produced from a coarser source matrix to fit the read budget: deterministic, shown as lower resolution, never refreshed. */
  coarsened: boolean;
  /** Degraded tiles are produced again on backoff; the displayed texture stays until a replacement commits. */
  refreshing: AbortController | null; refreshes: number; refreshedAt: number;
  matrices?: MatrixReadback;
  replacement: ProducedPage | null;
}
interface SourceUniforms {
  root: number; enabled: number; srgb: number;
  faceRoots?: Int32Array;
  fallback: Int32Array;
  opacity: number; nearest: number; bounded: number; bounds: THREE.Vector4; tint: THREE.Color;
  maxLevel: number;
  /** 1 when this source's pixels carry their own lighting and are shown as-is, `NIGHT_AS_IS` for emitted light added on the night side (#204). */
  asIs: number;
}
interface Uniforms {
  cubeLayers: { value: SourceUniforms[] };
  cubeActiveLayerCount: { value: number };
  cubeImageryToBody: { value: THREE.Matrix3 };
  cubeMeshToBody?: { value: THREE.Matrix4 };
  cubeGeometryAddress: { value: Int32Array };
  cubeImageryDebug: { value: number };
  cubeDetailPixelScale: { value: THREE.Vector2 };
  cubeDetailTarget: { value: number };
  cubePages: { value: THREE.DataArrayTexture | null };
  cubePageTable: { value: THREE.DataTexture | null };
  cubePagePixels: { value: THREE.Vector2 };
}
interface MeshRecord {
  mesh: THREE.Mesh; material: THREE.Material; uniforms: Uniforms;
  originalMaterial?: THREE.Material;
  baseCompile: THREE.Material['onBeforeCompile']; cacheKey: () => string;
  radiusRangeKm: [number, number];
  /** Conservative surface radius min/max, km, per cell of a RADIUS_GRID² grid over the tile's (s, t). */
  radiusGrid: { min: Float32Array; max: Float32Array };
}
/** Cells per side of a mesh's local radius grid. A cell spans several vertex spacings. */
const RADIUS_GRID = 16;

/**
 * Conservative local radius bounds of a terrain mesh over its tile's (s, t):
 * each surface vertex widens its own cell and its neighbours, so every triangle
 * touching a cell (vertex spacing ≤ cell size) lies within that cell's bounds.
 * `st` holds each vertex's tile coordinates, `radiusKm` its distance from the centre.
 */
export function buildRadiusGrid(st: ArrayLike<number>, radiusKm: ArrayLike<number>, count: number): { min: Float32Array; max: Float32Array } {
  const min = new Float32Array(RADIUS_GRID * RADIUS_GRID).fill(Infinity), max = new Float32Array(RADIUS_GRID * RADIUS_GRID).fill(-Infinity);
  for (let i = 0; i < count; i++) {
    const r = radiusKm[i], ci = Math.floor(st[2 * i] * RADIUS_GRID), cj = Math.floor(st[2 * i + 1] * RADIUS_GRID);
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const x = ci + di, y = cj + dj;
      if (x < 0 || y < 0 || x >= RADIUS_GRID || y >= RADIUS_GRID) continue;
      const k = y * RADIUS_GRID + x;
      if (r < min[k]) min[k] = r;
      if (r > max[k]) max[k] = r;
    }
  }
  return { min, max };
}

/** Radius bounds under a local rectangle `[s0, s1, t0, t1]`; null when a cell holds no vertex (no proof). */
export function radiusGridRange(grids: ReadonlyArray<{ min: Float32Array; max: Float32Array }>, rect: readonly [number, number, number, number]): [number, number] | null {
  const [s0, s1, t0, t1] = rect;
  const i0 = Math.max(0, Math.floor(s0 * RADIUS_GRID)), i1 = Math.min(RADIUS_GRID - 1, Math.ceil(s1 * RADIUS_GRID) - 1);
  const j0 = Math.max(0, Math.floor(t0 * RADIUS_GRID)), j1 = Math.min(RADIUS_GRID - 1, Math.ceil(t1 * RADIUS_GRID) - 1);
  let lo = Infinity, hi = -Infinity;
  for (const g of grids) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const k = j * RADIUS_GRID + i;
    if (!(g.min[k] <= g.max[k])) return null;
    lo = Math.min(lo, g.min[k]); hi = Math.max(hi, g.max[k]);
  }
  return lo <= hi ? [lo, hi] : null;
}
interface TileRecord { scene: THREE.Object3D; address: ImageryAddress; meshes: MeshRecord[] }

/** Compatibility for physical picking. All imagery now draws on original meshes. */
export function isDrawnCubeImagerySource(_object: THREE.Object3D): boolean { return false; }
const CACHE_KEY = '_cubeimg_pages_v5';
const DEBUG_CODE: Record<CubeImageryDebug, number> = { none: 0, unlit: 1, level: 2, residency: 3, detail: 4 };
const FACES: CubeFace[] = ['px','nx','py','ny','pz','nz'];
const _box = new THREE.Box3(), _sphere = new THREE.Sphere();
const _m = new THREE.Matrix4(), _inv = new THREE.Matrix4(), _v = new THREE.Vector3();
const containsAddress = (outer: ImageryAddress, inner: ImageryAddress) => outer.face === inner.face && outer.level <= inner.level &&
  outer.x === Math.floor(inner.x / 2 ** (inner.level - outer.level)) && outer.y === Math.floor(inner.y / 2 ** (inner.level - outer.level));

const VERTEX_PARS = 'attribute vec3 cubeImageryUvw;\nvarying vec3 vCubeImageryUvw;\n';
const FRAGMENT_PARS = `
varying vec3 vCubeImageryUvw;
uniform highp sampler2DArray cubePages;
uniform highp isampler2D cubePageTable;
uniform vec2 cubePagePixels;
uniform ivec3 cubeGeometryAddress;
uniform mat3 cubeImageryToBody;
uniform int cubeImageryDebug;
ivec4 cubePageRead(int index) { return texelFetch(cubePageTable, ivec2(index % 1024, index / 1024), 0); }
ivec4 cubePageFind(int root, ivec4 fallback, vec2 uv) {
  ivec4 page = fallback;
  int node = root;
  vec2 local = clamp(uv, vec2(0.0), vec2(0.99999994));
  for (int depth = 0; depth <= 30; depth++) {
    if (node < 0) break;
    ivec4 image = cubePageRead(node * 2 + 1);
    if (image.x != -1) page = image;
    ivec2 quadrant = ivec2(floor(local * 2.0));
    local = fract(local * 2.0);
    ivec4 children = cubePageRead(node * 2);
    node = children[quadrant.x + 2 * quadrant.y];
  }
  return page;
}
vec2 cubePageUv(ivec4 page, vec2 local) {
  int shift = page.y - cubeGeometryAddress.x;
  if (shift >= 0) {
    ivec2 offset = page.zw - (cubeGeometryAddress.yz << shift);
    return local * exp2(float(shift)) - vec2(offset);
  }
  ivec2 offset = cubeGeometryAddress.yz - (page.zw << (-shift));
  return (local + vec2(offset)) * exp2(float(shift));
}
vec3 cubeImagerySrgbToLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c)); }
vec3 cubeImageryLevelColor(float level) {
  return 0.5 + 0.5 * cos(6.2831853 * (level * 0.137 + vec3(0.0, 2.0, 4.0) / 3.0));
}
`;
/** Fragment samplers the cube imagery wrap adds to a tile program (#428): the page array and the page table. */
export const CUBE_IMAGERY_SAMPLERS = (FRAGMENT_PARS.match(/^uniform\s+(?:(?:high|medium|low)p\s+)?[iu]?sampler\w*\s/gm) ?? []).length;

// Generate the fragment chart from the same bases as the page producer. A
// triangle can cross a face edge: interpolate Cartesian position, not face UVs.
const RADIAL_CHART = `
vec2 radialCubeUv(vec3 position, int face) {
  ${FACES.map((face, i) => {
    const [n, u, v] = cubeFaceBasis(face).map(axis => `vec3(${axis.map(x => x.toFixed(1)).join(',')})`);
    return `if (face == ${i}) return 0.5 + 0.5 * vec2(dot(position, ${u}), dot(position, ${v})) / dot(position, ${n});`;
  }).join('\n')}
  return vec2(0.5);
}
int radialCubeFace(vec3 p) {
  vec3 a = abs(p);
  if (a.x >= max(a.y, a.z)) return p.x >= 0.0 ? 0 : 1;
  if (a.y >= a.z) return p.y >= 0.0 ? 2 : 3;
  return p.z >= 0.0 ? 4 : 5;
}
`;

function injectImagery(shader: THREE.WebGLProgramParametersWithUniforms, uniforms: Uniforms, wide: boolean): void {
  const radial = !!uniforms.cubeMeshToBody;
  Object.assign(shader.uniforms, uniforms);
  if (shader.vertexShader.includes(VERTEX_PARS)) return;
  declareSurfaceAsIs(shader);
  shader.vertexShader = (radial ? 'uniform mat4 cubeMeshToBody;\nvarying vec3 vCubeImageryUvw;\n' : VERTEX_PARS) +
    shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvCubeImageryUvw = ' +
      (radial ? '(cubeMeshToBody * vec4(position, 1.0)).xyz;' : 'cubeImageryUvw;'));
  // Three reuses a material's last uniform map when returning to a cached
  // program. Both compositor variants must populate the same set of bindings.
  for (let i = 0; i < STANDARD_COMPOSITOR_SLOTS; i++) {
    const layer = uniforms.cubeLayers.value[i];
    for (const key of Object.keys(layer) as (keyof SourceUniforms)[]) {
      shader.uniforms[`cubeLayer${i}_${key}`] = { get value() { return layer[key]; } };
    }
  }
  const pars = wide ? `
    struct CubeImagerySlot {
      int root; ivec4 fallback; float enabled; ${radial ? "int faceRoots[6];" : ""}
      float bounded; vec4 bounds; float srgb; float opacity; float nearest; float asIs; vec3 tint; float maxLevel;
    };
    uniform CubeImagerySlot cubeLayers[${ACTIVE_LAYER_LIMIT}];
    uniform int cubeActiveLayerCount;
  ` : Array.from({ length: STANDARD_COMPOSITOR_SLOTS }, (_, i) => `uniform int cubeLayer${i}_root; ${radial ? `uniform int cubeLayer${i}_faceRoots[6];` : ""} uniform ivec4 cubeLayer${i}_fallback; uniform float cubeLayer${i}_enabled;
    uniform float cubeLayer${i}_bounded; uniform vec4 cubeLayer${i}_bounds;
    uniform float cubeLayer${i}_srgb; uniform float cubeLayer${i}_opacity; uniform float cubeLayer${i}_nearest; uniform float cubeLayer${i}_asIs; uniform vec3 cubeLayer${i}_tint; uniform float cubeLayer${i}_maxLevel;`).join('\n');
  let fragment = FRAGMENT_PARS + (radial ? RADIAL_CHART : '') + pars + '\n' + shader.fragmentShader;
  fragment = 'uniform vec2 cubeDetailPixelScale;\nuniform float cubeDetailTarget;\n' + fragment;
  fragment = fragment.replace('void main() {', 'void main() {\n  vec4 cubeImageryTexel = vec4(0.0); float shownLevel = -1.0; float wantedLevel = -1.0; bool cubeResident = false;');
  const coordinates = (radial ? `
    vec3 direction = vCubeImageryUvw;
    int cubeFace = radialCubeFace(direction);
    vec2 tileUv = radialCubeUv(direction, cubeFace);
    // Differentiate position before selecting the face, so a seam does not
    // turn a subpixel footprint into a gradient across the whole atlas.
    vec2 faceDx = radialCubeUv(direction + dFdx(direction), cubeFace) - tileUv;
    vec2 faceDy = radialCubeUv(direction + dFdy(direction), cubeFace) - tileUv;` : `
    vec2 tileUv = vCubeImageryUvw.xy / vCubeImageryUvw.z;
    vec2 faceDx = dFdx(tileUv), faceDy = dFdy(tileUv);
    vec3 direction = cubeImageryToBody * vCubeImageryUvw;`) + `
    vec2 lonLat = degrees(vec2(atan(direction.y, direction.x), atan(direction.z, length(direction.xy))));`;
  const sample = `
      ivec4 page = cubePageFind(${radial ? "layer.faceRoots[cubeFace]" : "layer.root"}, layer.fallback, tileUv);
      cubeResident = cubeResident || page.x != -1;
      if (page.x >= 0) {
        vec2 st = cubePageUv(page, tileUv) * cubePagePixels.x + cubePagePixels.y;
        // Explicit gradients avoid undefined implicit derivatives at quadtree boundaries.
        vec2 dx = faceDx * exp2(float(page.y - cubeGeometryAddress.x)) * cubePagePixels.x;
        vec2 dy = faceDy * exp2(float(page.y - cubeGeometryAddress.x)) * cubePagePixels.x;
        vec4 sampleValue;
        if (layer.nearest > 0.5) {
          ivec2 size = textureSize(cubePages, 0).xy;
          ivec2 pixel = clamp(ivec2(floor(st * vec2(size))), ivec2(0), size - 1);
          sampleValue = texelFetch(cubePages, ivec3(pixel, page.x), 0);
        } else {
          sampleValue = textureGrad(cubePages, vec3(st, float(page.x)), dx, dy);
        }
        float alpha = sampleValue.a * layer.opacity;
        if (layer.bounded > 0.5) {
          vec4 b = layer.bounds;
          bool longitude = b.x <= b.z ? lonLat.x >= b.x && lonLat.x <= b.z : lonLat.x >= b.x || lonLat.x <= b.z;
          if (!longitude || lonLat.y < b.y || lonLat.y > b.w) alpha = 0.0;
        }
        vec3 color = (layer.srgb > 0.5 ? cubeImagerySrgbToLinear(sampleValue.rgb) : sampleValue.rgb) * layer.tint;
        // The imagery debug views show the source mosaic by coverage, lighting
        // aside, so a night source reads there like any other layer.
        float shownAlpha = alpha;
        if (layer.asIs > 1.5) {
          // Emitted light is added, in linear colour, and covers nothing beneath it.
          surfaceEmissionLayer(color * alpha);
          alpha = 0.0;
        } else {
          // Each source lights (or not) by its own provenance, weighted by its coverage.
          surfaceAsIsLayer(diffuseColor.rgb, color * alpha, layer.asIs, alpha);
          diffuseColor.rgb = mix(diffuseColor.rgb, color, alpha);
        }
        cubeImageryTexel.rgb = mix(cubeImageryTexel.rgb, sampleValue.rgb, shownAlpha);
        cubeImageryTexel.a = shownAlpha + cubeImageryTexel.a * (1.0 - shownAlpha);
        if (shownAlpha > 0.0) {
          shownLevel = float(page.y);
          if (cubeImageryDebug == 4) {
            vec2 sx = faceDx * cubeDetailPixelScale.x;
            vec2 sy = faceDy * cubeDetailPixelScale.y;
            // Smaller singular value: the least sampled screen direction.
            float det = abs(sx.x * sy.y - sx.y * sy.x);
            float trace = dot(sx, sx) + dot(sy, sy);
            float sigmaMax = sqrt(0.5 * (trace + sqrt(max(0.0, trace * trace - 4.0 * det * det))));
            float footprint = det / max(sigmaMax, 1e-14) * cubePagePixels.x * float(textureSize(cubePages, 0).x) * exp2(float(cubeGeometryAddress.x));
            wantedLevel = clamp(ceil(-log2(max(footprint * cubeDetailTarget, 1e-12))), 0.0, layer.maxLevel);
          }
        }
      }
  `;
  // Keep the small, statically indexed shader for ordinary stacks. A wider
  // stack uses a bounded loop to avoid compiling the sample body per slot.
  const samples = wide
    ? `for (int i = 0; i < min(cubeActiveLayerCount, ${ACTIVE_LAYER_LIMIT}); i++) {
         CubeImagerySlot layer = cubeLayers[i];
         if (layer.enabled > 0.5) { ${sample} }
       }`
    : Array.from({ length: STANDARD_COMPOSITOR_SLOTS }, (_, i) => `
    if (cubeLayer${i}_enabled > 0.5) {${sample.trimEnd().replace(/layer\.(\w+)/g, `cubeLayer${i}_$1`)}
    }`).join('\n');
  fragment = fragment.replace('#include <map_fragment>', '#include <map_fragment>\n' + coordinates + samples);
  fragment = fragment.replace('#include <dithering_fragment>', `#include <dithering_fragment>
    if (cubeImageryDebug == 1) gl_FragColor = vec4(cubeImageryTexel.rgb, 1.0);
    else if (cubeImageryDebug == 2) gl_FragColor = vec4(shownLevel >= 0.0 ? cubeImageryLevelColor(shownLevel) * (0.35 + 0.65 * dot(cubeImageryTexel.rgb, vec3(0.333))) : vec3(0.15), 1.0);
    else if (cubeImageryDebug == 3) {
      // Green: scientific imagery. Yellow: resident source NoData. Red: no page.
      gl_FragColor = cubeImageryTexel.a > 0.0 ? vec4(0.0, 1.0, 0.0, 1.0)
        : vec4(1.0, cubeResident ? 1.0 : 0.0, 0.0, 1.0);
    } else if (cubeImageryDebug == 4) {
      float residency = cubeResident ? 2.0 : 1.0;
      #ifdef CUBE_HAS_DSK_FALLBACK
        if (shownLevel < 0.0 && dskCoverage > 0.0) residency = 3.0;
      #endif
      gl_FragColor = vec4((shownLevel + 1.0) / 255.0, (wantedLevel + 1.0) / 255.0,
        residency / 255.0, 1.0);
    }`);
  shader.fragmentShader = fragment;
}

/** Exact alpha proof, never downsampled. Unknown/unreadable images remain real
 * pages. A fully transparent source tile can replace its parent without storing
 * millions of invisible texels or concealing lower-source imagery. */
function readPagePixels(texture: THREE.Texture): Uint8Array | Uint8ClampedArray | undefined {
  if (texture instanceof THREE.DataTexture && texture.format === THREE.RGBAFormat && texture.type === THREE.UnsignedByteType) {
    return texture.image.data as Uint8Array;
  }
  if (typeof OffscreenCanvas !== 'undefined' && typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) {
    try {
      const canvas = new OffscreenCanvas(texture.image.width, texture.image.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return undefined;
      context.drawImage(texture.image, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    } catch { return undefined; }
  }
}

function imageAlphaClass(data: Uint8Array | Uint8ClampedArray | undefined): 'transparent' | 'opaque' | 'mixed' | 'unknown' {
  if (!data?.length) return 'unknown';
  let zero = false, full = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) zero = true; else if (data[i] === 255) full = true; else return 'mixed';
    if (zero && full) return 'mixed';
  }
  return full ? 'opaque' : 'transparent';
}
/** Fetch + off-thread decode into a mipmapped, unconverted texture whose t = 0 is the file's bottom row. */
async function loadImageBitmapTexture(url: string, signal: AbortSignal, expectedSpan: number, immutable: boolean) {
  // Transient errors retry here; what still fails falls back to an ancestor and is retried later.
  const response = await fetchWithRetry(url, immutable ? { signal, cache: 'force-cache' } : { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const start = performance.now();
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const decodeMs = performance.now() - start;
  if (signal.aborted) { bitmap.close(); throw new DOMException('Aborted', 'AbortError'); }
  if (bitmap.width !== expectedSpan || bitmap.height !== expectedSpan) {
    bitmap.close(); throw new Error('Cube imagery dimensions do not match the declared tile and gutter');
  }
  const texture = new THREE.Texture(bitmap as unknown as HTMLImageElement);
  texture.flipY = false;
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return { texture, bytes: Math.round(bitmap.width * bitmap.height * 4 * 4 / 3), downloadBytes: blob.size, decodeMs };
}

/** A resampled virtual tile as an unconverted, mipmapped texture whose t = 0 is the bottom row. */
function virtualTexture(data: Uint8Array, span: number): THREE.Texture {
  const texture = new THREE.DataTexture(data, span, span, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.flipY = false;
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.unpackAlignment = 4;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Declared bounds as geocentric lon/lat. A non-cube source's bounds are in its
 * latitude convention: geodetic latitude maps to geocentric independently of
 * longitude on an ellipsoid of revolution (tan φc = (c²/a²) tan φd) and
 * monotonically, so converting the two latitude edges is exact. Cube products
 * are geocentric already.
 */
export function renderBounds(config: TerrainImageryConfig, bounds: readonly number[] | null, ellipsoidM: readonly [number, number] | null): [number, number, number, number] | null {
  if (!bounds) return null;
  const [w, south, e, north] = bounds;
  if ((config.type ?? 'xyz') === 'cube') return [w, south, e, north];
  const convention = config.latitudeConvention ?? 'geodetic';
  return [w, sourceLatitudeToGeocentric(south, convention, ellipsoidM), e, sourceLatitudeToGeocentric(north, convention, ellipsoidM)];
}

/** Body identities as products declare them ("Mars", "MARS"). */
const sameBody = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Geographic envelope of a conservative spherical cap, including seam and pole cases. */
export function cubeBlockBounds(address: ImageryAddress): [number, number, number, number] {
  const { centre, radius } = blockBoundingSphere(address, [1, 1]);
  const angular = Math.asin(Math.min(1, radius / Math.hypot(...centre)));
  const lat = Math.atan2(centre[2], Math.hypot(centre[0], centre[1]));
  const rad = Math.PI / 180;
  const south = (lat - angular) / rad, north = (lat + angular) / rad;
  if (Math.abs(lat) + angular >= Math.PI / 2) return [-180, south, 180, north];
  const lon = Math.atan2(centre[1], centre[0]) / rad;
  const span = Math.asin(Math.min(1, Math.sin(angular) / Math.cos(lat))) / rad;
  return [lon - span, south, lon + span, north];
}

export function overlapsCubeBlockBounds([left, bottom, right, top]: readonly number[], [west, south, east, north]: readonly number[]): boolean {
  if (top < south || bottom > north) return false;
  const end = east < west ? east + 360 : east;
  return (right >= west && left <= end)
    || (right + 360 >= west && left + 360 <= end)
    || (right - 360 >= west && left - 360 <= end);
}

/** Conservative spherical-cap test; exact source clipping happens per fragment. */
export function cubeBlockOverlapsBounds(address: ImageryAddress, bounds: readonly number[] | null): boolean {
  return !bounds || overlapsCubeBlockBounds(cubeBlockBounds(address), bounds);
}

/** A proof for request suppression, rather than the looser overlap cull. */
export function cubeBlockInsideBounds(address: ImageryAddress, bounds: readonly number[] | null): boolean {
  if (!bounds) return true;
  const { centre, radius } = blockBoundingSphere(address, [1, 1]);
  const angular = Math.asin(Math.min(1, radius / Math.hypot(...centre)));
  const rad = Math.PI / 180, lat = Math.atan2(centre[2], Math.hypot(centre[0], centre[1]));
  if (lat - angular < bounds[1] * rad || lat + angular > bounds[3] * rad) return false;
  if (Math.abs(lat) + angular >= Math.PI / 2) return false;
  const lon = Math.atan2(centre[1], centre[0]) / rad;
  const span = Math.asin(Math.min(1, Math.sin(angular) / Math.cos(lat))) / rad;
  const west = bounds[0], east = bounds[2] < west ? bounds[2] + 360 : bounds[2];
  return [-360, 0, 360].some(offset => lon - span + offset >= west && lon + span + offset <= east);
}

const STANDARD_COMPOSITOR_SLOTS = 4;
const ACTIVE_LAYER_LIMIT = 8;

function participates(source: Source): boolean {
  return !source.info.optional || (source.info.visible && source.info.opacity > 0);
}

export class CubeImageryLayer {
  lightingMode: LightingMode = 'natural';
  imageryLightingMode: ImageryLightingMode = 'original';
  surfaceAppearance: SurfaceAppearance | null = null;
  manifest: CubeImageryManifest | null = null;
  readonly ready: Promise<void>;
  private readonly entries = new Map<string, Entry>();
  private readonly tiles = new Map<object, TileRecord>();
  private readonly shared = { debug: { value: 0 }, srgb: { value: 1 } };
  readonly debugDetailPixelScale = new THREE.Vector2(1, 1);
  private readonly manifestAbort = new AbortController();
  private readonly options: Required<Omit<CubeImageryConfig, 'url' | 'maxLevel' | 'layers' | 'virtualTileSize' | 'virtualGutter' | 'sourceCacheBytes' | 'maxConcurrentSourceRequests' | 'maxSourcePixels' | 'virtualWorkers' | 'immutableTiles' | 'independentNativeSources'>> & { maxLevel: number | undefined };
  private readonly loadTexture: TextureLoader;
  private readonly sources: Source[];
  private readonly order: Source[];
  private retryManifests: () => void = () => {};
  private frame = 0;
  private pages: CubeImageryPages | null = null;
  // Integer samplers require an integer texture even before the manifest/pool
  // is ready. Three's null-texture fallback is floating-point and invalidates
  // a draw even when every imagery layer is disabled by its uniform.
  private readonly emptyPages = (() => {
    const array = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
    array.needsUpdate = true; return array;
  })();
  private readonly emptyPageTable = (() => {
    const table = new THREE.DataTexture(new Int32Array(4).fill(-1), 1, 1, THREE.RGBAIntegerFormat, THREE.IntType);
    table.needsUpdate = true; return table;
  })();
  private contextCanvas: HTMLCanvasElement | null = null;
  private readonly contextLost = () => { this.emptyPages.dispose(); this.emptyPageTable.dispose(); };
  private pageBudget = -1;
  private gpuError: string | null = null;
  private uploadsPaused = false;
  private readonly reserved = new Set<string>();
  private readonly cacheReferences = new Set<string>();
  private selectionKey = '';
  private readonly selectionCache = new Map<number, ImageryAddress[]>();
  private readonly detailBias = new Map<number, number>();
  private readonly visibilityCache = new Map<string, boolean>();
  private readonly errorCache = new Map<string, number>();
  private readonly materialBindings = new WeakMap<THREE.Material, Uniforms>();
  private readonly authoring = new WeakSet<THREE.Material>();
  private readonly materialHooks = new WeakMap<THREE.Material, { baseCompile: THREE.Material['onBeforeCompile']; cacheKey: () => string }>();
  private readonly coverageCache = new Map<string, boolean>();
  private coverageStyleKey = '';
  private readonly coverKeys = new Map<number, string>();
  private readonly horizonRadiusKm: () => number;
  private disposed = false;
  private activateSource: (source: Source) => void = () => {};
  private counters = { requests: 0, bytes: 0, nativeDecodeMs: 0, failures: 0, aborted: 0, evicted: 0, blockBuildMs: 0 };
  private last = {
    queued: 0, budgetLimited: false, tiles: 0, splitTiles: 0, blocks: 0, extraDraws: 0,
    displayedLevels: {} as Record<number, number>, wantedLevels: {} as Record<number, number>,
    fallbackBlocks: 0, failedBlocks: 0, untexturedBlocks: 0, baseUncoveredBlocks: 0, maxDisplayedLevel: -1, updateMs: 0,
    committedGroups: 0, waitingGroups: 0,
  };
  private executor: VirtualTileExecutor | null = null;
  private readonly loadSource: (source: Source) => Promise<void>;
  private readonly getExecutor: () => VirtualTileExecutor;
  readonly activeLayerLimit = ACTIVE_LAYER_LIMIT;
  // Cache and page-table keys use a stable source index. Shader uniforms
  // bind the active sources in stack order independently on each update.
  private nextSourceIndex = 0;
  private composedSources: Source[] = [];
  private wideCompositor = false;
  private readonly makeSource: (config: TerrainImageryConfig, info: ImageryLayerInfo, index: number) => Source;
  private readonly radialRangeKm?: readonly [number, number];
  private readonly independentNativeSources: boolean;
  private readonly radialMaterials = new Set<THREE.Material>();
  private radialUniforms: Uniforms | null = null;
  private refinementPaused = false;
  private radialDetailBounds?: (address: ImageryAddress) => readonly [number, number] | null;
  private radialPageBounds?: (address: ImageryAddress) => readonly [number, number] | null;

  /** A static shape estimate can improve imagery priority and projected error.
   * Frustum and horizon rejection still use the declared conservative envelope. */
  setRadialDetailBounds(rangeFor: (address: ImageryAddress) => readonly [number, number] | null): void {
    this.radialDetailBounds = rangeFor;
    this.selectionKey = '';
  }

  setRadialPageBounds(rangeFor: (address: ImageryAddress) => readonly [number, number] | null): void {
    this.radialPageBounds = rangeFor;
    this.selectionCache.clear();
    this.visibilityCache.clear();
  }

  constructor(config: CubeImageryConfig, deps: {
    /** Conservative radial interval for a closed shape in its registered frame.
     * Selection is independent of the shape's current triangle cut. */
    radialRangeKm?: readonly [number, number];
    frame?: string; fetchManifest?: (url: string, signal?: AbortSignal) => Promise<CubeImageryManifest>; loadTexture?: TextureLoader; radiusKm?: number; horizonRadiusKm?: () => number;
    /** Body radii `[a, c]` in metres, for geodetic non-cube sources. Body id of the terrain: the identity of
     * synthesized virtual manifests, so native cube products of the same body stack over a virtual base. */
    ellipsoidM?: readonly [number, number]; bodyId?: string;
    /** Shared source cache (tests inject fetch/decode); WMTS capabilities loader and callback per layer. */
    sourceCache?: SourceTileCache;
    fetchCapabilities?: (url: string, id: string) => WMTSCapabilitiesResult | Promise<WMTSCapabilitiesResult>;
    onCapabilities?: (layerId: string, capabilities: WMTSCapabilitiesResult) => void;
  } = {}) {
    this.radialRangeKm = deps.radialRangeKm;
    this.independentNativeSources = config.independentNativeSources ?? false;
    this.horizonRadiusKm = deps.horizonRadiusKm ?? (() => 0);
    this.options = {
      maxScreenTexelError: config.maxScreenTexelError ?? 1.5,
      maxTextureBytes: config.maxTextureBytes ?? ((config.layers?.length ?? 1) > 2 ? 512 : 160) * 2 ** 20,
      maxConcurrentRequests: config.maxConcurrentRequests ?? 8,
      maxUploadsPerFrame: config.maxUploadsPerFrame ?? Infinity,
      residentLevel: config.residentLevel ?? ((config.layers?.length ?? 1) > 1 ? 0 : 1),
      maxBlocksPerTile: config.maxBlocksPerTile ?? 64,
      retryFailedMs: config.retryFailedMs ?? 30_000,
      maxLevel: config.maxLevel,
    };
    const configs = config.layers ?? [{ type: 'cube' as const, url: config.url }];
    if (configs.length === 0) throw new Error('Cube imagery needs a base source');
    const makeSource = (cfg: TerrainImageryConfig, info: ImageryLayerInfo, index: number): Source => ({
      index,
      info: { ...info, interpolation: (cfg.interpolation ?? info.interpolation) === 'nearest' ? 'nearest' : 'smooth' },
      baseUrl: new URL(cfg.url, globalThis.location?.href ?? 'http://localhost/').href,
      manifest: null, availability: null, refinement: null, cover: [], setupFailed: false, setupError: null,
      config: cfg, virtual: null, date: undefined, setup: null,
      renderBounds: renderBounds(cfg, info.bounds, deps.ellipsoidM ?? null),
      tint: new THREE.Color(cfg.color ?? 0xffffff),
    });
    this.makeSource = makeSource;
    let activeLayers = 0;
    this.sources = describeImageryLayers(configs, deps.radiusKm ?? 1).map((info, index) => {
      if (this.independentNativeSources) {
        if (configs[index].type !== 'cube') throw new Error('Independent imagery sources must use native cube tiles');
        Object.assign(info, { role: 'overlay', optional: true, visible: configs[index].visible !== false });
      }
      const source = makeSource(configs[index], info, this.nextSourceIndex++);
      if (participates(source) && ++activeLayers > this.activeLayerLimit) {
        throw new Error(`Cube imagery supports ${this.activeLayerLimit} active layers including the base. Configure fewer visible layers before loading this catalog.`);
      }
      return source;
    });
    const isVirtual = (s: Source) => (s.config.type ?? 'xyz') !== 'cube';
    // Create the shared executor on demand, including when the first virtual
    // source is added to a native stack.
    const cacheOptions = { maxBytes: config.sourceCacheBytes, maxConcurrent: config.maxConcurrentSourceRequests, retryFailedMs: config.retryFailedMs };
    this.getExecutor = () => {
      const factory = deps.sourceCache ? null : virtualImageryWorkerFactory();
      return this.executor ??= factory
        ? new WorkerExecutor(Array.from({ length: config.virtualWorkers ?? defaultVirtualWorkers() }, () => factory()), cacheOptions)
        : new InThreadExecutor(deps.sourceCache ?? new SourceTileCache(cacheOptions));
    };
    this.order = [...this.sources];
    this.loadTexture = deps.loadTexture ?? ((url, signal) => loadImageBitmapTexture(url, signal, this.manifest!.tileSize + 2 * this.manifest!.gutter, config.immutableTiles === true));
    // Only the mandatory base waits out an outage. Optional sources settle after
    // four attempts and retry only through retryFailed(), avoiding background storms.
    const fetchManifest = async (url: string, signal: AbortSignal, required = false) => {
      if (deps.fetchManifest) return deps.fetchManifest(url, signal);
      const response = await fetchWithRetry(url, { signal }, { tries: required ? Infinity : 4 });
      if (!response.ok) throw new Error(`Cube imagery manifest ${url}: HTTP ${response.status}`);
      return response.json() as Promise<CubeImageryManifest>;
    };
    // A virtual source's manifest is synthesized: identity (source, template,
    // day), the stack's registration/tile size, and computed availability. It
    // never lists tiles; `availabilityFor` asks the source's inventory.
    const synthesize = async (source: Source, reference: CubeImageryManifest | null, signal: AbortSignal): Promise<CubeImageryManifest> => {
      const tileSize = reference?.tileSize ?? config.virtualTileSize ?? 256, gutter = reference?.gutter ?? config.virtualGutter ?? 4;
      // A failed setup (capabilities outage, say) is never reused: retry or re-enable makes a fresh source.
      if (source.virtual?.setupFailed) source.virtual = null;
      if (!source.virtual) {
        source.virtual = new VirtualCubeSource(source.config, {
          tileSize, gutter, ellipsoid: deps.ellipsoidM ?? null, radiusKm: deps.radiusKm ?? 1, executor: this.getExecutor(),
          maxLevel: config.maxLevel, maxSourcePixels: config.maxSourcePixels, interpolation: source.info.interpolation,
          fetchCapabilities: deps.fetchCapabilities && (async url => deps.fetchCapabilities!(url, source.info.id)), onCapabilities: caps => {
            if (!signal.aborted && !this.disposed) deps.onCapabilities?.(source.info.id, caps);
          },
        });
      }
      try {
        source.virtual.setDate(source.date);
        await source.virtual.ready;
        signal.throwIfAborted();
      } catch (error) {
        // A day the source cannot carry is not shown, and not reported as shown. Any
        // other failure (an outage) keeps the requested day for the retry.
        if (!signal.aborted && error instanceof UndatableSourceError) source.date = source.date ? null : source.date;
        throw error;
      }
      return this.virtualManifest(source, reference, tileSize, gutter, deps.frame, deps.bodyId);
    };
    // The mandatory base waits out an outage, a virtual one included: its setup
    // (capabilities) is retried with backoff unless the configuration cannot work.
    const synthesizeBase = async (): Promise<CubeImageryManifest> => {
      for (let attempt = 0; ; attempt++) {
        try { return await synthesize(this.sources[0], null, this.manifestAbort.signal); }
        catch (error) {
          if (this.disposed || error instanceof VirtualSourceConfigError) throw error;
          this.sources[0].setupFailed = true;
          await abortableDelay(Math.min(30_000, 1000 * 2 ** attempt), this.manifestAbort.signal);
        }
      }
    };
    const baseManifest = this.independentNativeSources ? null : isVirtual(this.sources[0])
      ? synthesizeBase()
      : fetchManifest(this.sources[0].baseUrl, this.manifestAbort.signal, true).then(validateCubeImageryManifest);
    const loadSource = async (source: Source): Promise<void> => {
      const setup = new AbortController();
      source.setup = setup;
      const { signal } = setup;
      try {
        const manifest = await (!baseManifest ? fetchManifest(source.baseUrl, signal).then(validateCubeImageryManifest)
          : source.index === 0 ? baseManifest
          : isVirtual(source) ? baseManifest.then(reference => {
              signal.throwIfAborted();
              return synthesize(source, reference, signal);
            })
            : fetchManifest(source.baseUrl, signal).then(validateCubeImageryManifest));
        const reference = baseManifest ? await baseManifest : this.manifest ?? manifest;
        signal.throwIfAborted();
        const effectiveCrs = (m: CubeImageryManifest) => {
          const slash = m.registration.crsId.lastIndexOf('/');
          const scheme = m.registration.crsId.slice(0, slash);
          const frame = lunarProductFrame(m.registration.crsId.slice(slash + 1).toUpperCase(), m.source.version);
          return { scheme, frame };
        };
        const { scheme, frame } = effectiveCrs(manifest);
        const referenceCrs = effectiveCrs(reference);
        if (deps.frame && frame !== deps.frame) throw new Error(`Cube imagery frame ${frame} does not match terrain frame ${deps.frame}`);
        if (this.independentNativeSources && deps.bodyId && !sameBody(deps.bodyId, manifest.bodyId)) {
          throw new Error(`Cube imagery body ${manifest.bodyId} does not match ${deps.bodyId}`);
        }
        if (this.disposed || !this.sources.includes(source)) return;
        const mismatch = [
          sameBody(reference.bodyId, manifest.bodyId) ? '' : `body ${manifest.bodyId || '(none)'} ≠ ${reference.bodyId || '(none)'}`,
          referenceCrs.scheme === scheme && referenceCrs.frame === frame ? '' : `registration ${scheme}/${frame} ≠ ${referenceCrs.scheme}/${referenceCrs.frame}`,
          reference.registration.pixelConvention === manifest.registration.pixelConvention ? '' : `pixel convention ${manifest.registration.pixelConvention} ≠ ${reference.registration.pixelConvention}`,
          reference.tileSize === manifest.tileSize && reference.gutter === manifest.gutter ? ''
            : `tile ${manifest.tileSize}+${manifest.gutter} ≠ ${reference.tileSize}+${reference.gutter}${this.sources[0].virtual ? ' (virtual base: set cubeSphere.imagery.virtualTileSize/virtualGutter)' : ''}`,
        ].filter(Boolean);
        if (mismatch.length) throw new Error(`Cube imagery sources must share body, registration, tile size and gutter: ${source.info.id} has ${mismatch.join('; ')}`);
        // Optional sources never establish readiness or replace the base reference.
        if (source.index === 0 || !this.manifest) this.manifest = manifest;
        source.manifest = manifest;
        source.availability = this.availabilityFor(manifest, source);
        source.refinement = this.refinementFor(source);
        this.selectionKey = '';
        source.setupFailed = false; source.setupError = null;
        if (source.virtual) {
          // Source zooms stay as configured; report what the source natively serves.
          source.info.metersPerPixel = source.virtual.coverage?.nativeMetersPerPixel ?? null;
        } else {
          source.info.maxLevel = manifest.maxLevel;
          source.info.minZoom = manifest.minLevel;
          source.info.metersPerPixel = deps.radiusKm ? 2 * deps.radiusKm * 1000 / (manifest.tileSize * 2 ** manifest.maxLevel) : null;
        }
        source.info.attribution ||= manifest.source.attribution ?? '';
      } catch (error) {
        if (signal.aborted && source.info.optional) return;
        source.setupFailed = true;
        source.setupError = String((error as Error)?.message ?? error);
        if (!source.info.optional) throw error;
      } finally {
        if (source.setup === setup) source.setup = null;
      }
    };
    this.loadSource = loadSource;
    this.retryManifests = () => {
      if (this.disposed || (!this.manifest && !this.independentNativeSources)) return;
      for (const source of this.sources) if (source.info.optional && participates(source) && source.setupFailed && !source.setup) {
        void loadSource(source);
      }
    };
    // Called only by explicit inactive-to-active control transitions. A previous
    // setup failure may retry here; frame updates and active opacity edits cannot.
    this.activateSource = source => {
      if (this.disposed || source.manifest || source.setup) return;
      void loadSource(source);
    };
    // A disabled observation must not contact its host or allocate texture pages.
    // Its manifest is requested only on first activation, through ordinary controls.
    this.ready = Promise.all(this.sources.filter(participates).map(loadSource)).then(() => {
      // Bootstrap the base before rendering starts. Once updates own the
      // schedule, a late manifest must not discard live sibling reservations.
      if (!this.disposed && !this.refinementPaused && this.frame === 0) this.schedule(this.coarseWanted().map(id => [id]), new Set());
    });
  }

  /** Source state uses the same Globe.imagery UI contract as geographic overlays. */
  get hasAcquiredImagery(): boolean {
    return this.sources.some(({ info }) => info.visible && info.opacity > 0 && info.illumination === 'baked');
  }

  get imageryLayers(): ImageryLayerInfo[] {
    return this.order.map(source => {
      const { info, setupFailed, setupError } = source;
      const failedTiles = [...this.entries.values()].filter(e => e.source === source && e.state === 'failed' && !e.limited).length;
      return { ...info, failedTiles, bounds: info.bounds ? [...info.bounds] : null, setupError: setupFailed ? setupError : null,
        status: layerStatus(info.requests, failedTiles, setupFailed), view: info.view ? { ...info.view } : null };
    });
  }

  async addLayer(config: TerrainImageryConfig, info: ImageryLayerInfo, date: string | null | undefined): Promise<void> {
    if (this.disposed) throw new Error('The scene changed');
    if (!this.manifest) throw new Error('Wait for the configured cube imagery base to finish loading');
    if (this.sources.some(s => s.info.id === info.id)) throw new Error('Duplicate imagery layer ID');
    const source = this.makeSource(config, { ...info }, this.nextSourceIndex++);
    if (participates(source) && !this.hasActiveSlot()) source.info.visible = false;
    source.date = date;
    this.sources.push(source);
    this.order.push(source);
    if (participates(source)) await this.loadSource(source);
    if (this.disposed || !this.sources.includes(source)) throw new Error('The imagery layer was removed during setup');
    if (source.setupFailed) throw new Error(source.setupError ?? 'Cube imagery setup failed');
  }

  removeLayer(id: string): boolean {
    const source = this.sources.find(s => s.info.id === id);
    if (!source?.info.runtime) return false;
    this.setLayerVisible(id, false);
    for (const [key, entry] of this.entries) if (entry.source === source) {
      this.releaseTexture(entry); this.entries.delete(key);
    }
    source.virtual?.dispose();
    this.sources.splice(this.sources.indexOf(source), 1);
    this.order.splice(this.order.indexOf(source), 1);
    this.coverageCache.clear();
    this.selectionCache.delete(source.index);
    this.coverKeys.delete(source.index);
    for (const key of this.reserved) if (key.startsWith(`${source.index}:`)) this.reserved.delete(key);
    return true;
  }

  private hasActiveSlot(): boolean {
    return this.sources.filter(participates).length < this.activeLayerLimit;
  }

  private clearSourceBinding(source: Source): void {
    const slot = this.composedSources.indexOf(source);
    if (slot !== -1) {
      for (const tile of this.tiles.values()) for (const mesh of tile.meshes) mesh.uniforms.cubeLayers.value[slot].enabled = 0;
      if (this.radialUniforms) this.radialUniforms.cubeLayers.value[slot].enabled = 0;
    }
    source.cover = [];
    this.coverageCache.clear();
    this.coverKeys.delete(source.index);
    for (const key of this.reserved) if (key.startsWith(`${source.index}:`)) this.reserved.delete(key);
  }

  private deactivateSource(source: Source): void {
    this.clearSourceBinding(source);
    if (source.setup && source.info.optional) {
      source.setup.abort();
      source.setup = null;
      source.virtual?.dispose();
      source.virtual = null;
    }
    source.info.view = null;
    if (source.manifest) source.refinement = this.refinementFor(source);
    for (const [key, entry] of this.entries) if (entry.source === source) {
      this.cacheReferences.delete(key);
      if (entry.state === 'ready' && this.pages?.has(key)) {
        // Keep uploaded pages in the shared LRU budget for a warm toggle.
        entry.refreshing?.abort(); entry.refreshing = null;
        entry.replacement?.texture.dispose(); entry.replacement = null;
      } else {
        entry.controller?.abort(); this.releaseTexture(entry); this.entries.delete(key);
      }
    }
    // Transparent entries use no array layer. Give hidden no-data entries a
    // separate bound so repeatedly switching products cannot build up history.
    const hiddenTransparent = [...this.entries.values()].filter(entry => entry.transparent && !participates(entry.source));
    const excess = hiddenTransparent.length - (this.pages?.capacity ?? 0);
    if (excess > 0) {
      hiddenTransparent.sort((a, b) => a.lastUsed - b.lastUsed);
      for (const entry of hiddenTransparent.slice(0, excess)) {
        this.releaseTexture(entry); this.entries.delete(entry.id); this.counters.evicted++;
      }
    }
  }

  setLayerVisible(id: string, visible: boolean): boolean {
    const source = this.sources.find(s => s.info.id === id);
    if (!source || !source.info.optional || source.info.visible === visible) return false;
    if (visible && source.info.opacity > 0 && !this.hasActiveSlot()) return false;
    source.info.visible = visible;
    if (visible && source.info.opacity > 0) this.activateSource(source);
    if (!visible) this.deactivateSource(source);
    return true;
  }

  setLayerOpacity(id: string, opacity: number): boolean {
    const source = this.sources.find(s => s.info.id === id);
    if (!source) return false;
    const next = clampOpacity(opacity);
    const wasActive = participates(source);
    if (!wasActive && source.info.visible && next > 0 && !this.hasActiveSlot()) return false;
    source.info.opacity = next;
    const active = participates(source);
    if (!wasActive && active) this.activateSource(source);
    if (wasActive && !active) this.deactivateSource(source);
    return true;
  }

  setLayerInterpolation(id: string, interpolation: ImageryInterpolation): boolean {
    const source = this.sources.find(s => s.info.id === id);
    if (!source || source.info.interpolation === interpolation || (interpolation !== 'smooth' && interpolation !== 'nearest')) return false;
    source.info.interpolation = interpolation;
    // Native cube pages are already registered: only the shader changes. For
    // a virtual layer, retire its reprojected pages and keep the shared source
    // cache and all other layers intact.
    if ((source.config.type ?? 'xyz') !== 'cube') {
      this.retireSourcePages(source);
      source.virtual?.setInterpolation(interpolation);
      if (source.manifest) {
        source.manifest = {
          ...source.manifest,
          source: { ...source.manifest.source, version: this.virtualVersion(source) },
          registration: { ...source.manifest.registration, resampling: this.virtualResampling(source) },
        };
        if (source.index === 0) this.manifest = source.manifest;
        source.refinement = this.refinementFor(source);
      }
    }
    return true;
  }

  private retireSourcePages(source: Source): void {
    for (const [key, entry] of this.entries) if (entry.source === source) {
      entry.controller?.abort();
      this.releaseTexture(entry);
      this.entries.delete(key);
      this.cacheReferences.delete(key);
    }
    this.clearSourceBinding(source);
    source.info.view = null;
    this.selectionCache.delete(source.index);
  }

  moveLayer(id: string, toIndex: number): boolean {
    const index = this.order.findIndex(s => s.info.id === id);
    if (index <= 0 || !Number.isInteger(toIndex) || toIndex < 1 || toIndex >= this.order.length || index === toIndex) return false;
    this.order.splice(toIndex, 0, this.order.splice(index, 1)[0]);
    return true;
  }

  /**
   * Show another acquisition day of a virtual source (`null`: none; nothing is
   * requested). The day's tiles replace the layer atomically: in-flight work is
   * aborted, resident textures of the old day are released, and request URLs
   * (hence cached source tiles) carry the day, so two days never mix in one
   * layer. While the new day loads, the layers beneath show through. Throws
   * when the source URL cannot carry a day.
   */
  setSourceDate(id: string, date: string | null | undefined): boolean {
    const source = this.sources.find(s => s.info.id === id);
    if (!source || (source.config.type ?? 'xyz') === 'cube' || source.date === date) return false;
    source.date = date;
    this.retireSourcePages(source);
    source.info.requests = 0; source.info.failedTiles = 0;
    if (source.virtual) {
      source.virtual.setDate(date);
      if (source.manifest) {
        source.manifest = { ...source.manifest, source: { ...source.manifest.source, version: this.virtualVersion(source) } };
        if (source.index === 0) this.manifest = source.manifest;
        source.refinement = this.refinementFor(source);
      }
    }
    return true;
  }

  /** Coverage and resampling diagnostics of the virtual sources. */
  get virtualSources(): VirtualSourceReport[] {
    return this.sources.filter(s => s.virtual).map(s => ({
      id: s.info.id, date: s.date, coverage: s.virtual!.coverage, stats: s.virtual!.stats,
      degradedResident: [...this.entries.values()].filter(e => e.source === s && e.state === 'ready' && e.degraded).length,
      limitedTiles: [...this.entries.values()].filter(e => e.source === s && e.limited).length,
      coarsenedResident: [...this.entries.values()].filter(e => e.source === s && e.state === 'ready' && e.coarsened).length,
      setupError: s.virtual?.setupError ? String((s.virtual.setupError as Error)?.message ?? s.virtual.setupError) : null,
    }));
  }

  /**
   * Change the texel target, level cap or texture budget live, without touching
   * geometry (used to compare imagery levels over one fixed tile set).
   */
  setOptions(options: Pick<CubeImageryConfig, 'maxScreenTexelError' | 'maxLevel' | 'maxTextureBytes'>): void {
    if (options.maxScreenTexelError != null) this.options.maxScreenTexelError = options.maxScreenTexelError;
    if (options.maxTextureBytes != null) this.options.maxTextureBytes = options.maxTextureBytes;
    if ('maxLevel' in options) {
      this.options.maxLevel = options.maxLevel;
      for (const s of this.sources) if (s.manifest) { s.availability = this.availabilityFor(s.manifest, s); s.refinement?.resetHysteresis(); }
    }
  }

  set debug(mode: CubeImageryDebug) { this.shared.debug.value = DEBUG_CODE[mode]; }
  get debug(): CubeImageryDebug { return (Object.keys(DEBUG_CODE) as CubeImageryDebug[]).find(k => DEBUG_CODE[k] === this.shared.debug.value) ?? 'none'; }

  /** Register a loaded cube geometry tile. `scene` holds meshes in tile-set (body-fixed metre) coordinates. */
  addTile(key: object, scene: THREE.Object3D, address: ImageryAddress): void {
    if (this.disposed || this.tiles.has(key)) return;
    const record: TileRecord = { scene, address, meshes: [] };
    const basis = tileProjectiveBasis(address);
    scene.updateMatrixWorld(true);
    const sceneParentInverse = scene.parent ? _inv.copy(scene.parent.matrixWorld).invert() : null;
    scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material) || !mesh.geometry?.getAttribute('position')) return;
      // Mesh → tile-set frame (body-fixed metres), independent of where the scene is attached now.
      _m.copy(mesh.matrixWorld);
      if (sceneParentInverse) _m.premultiply(sceneParentInverse);
      const position = mesh.geometry.getAttribute('position');
      const uvw = new Float32Array(position.count * 3);
      // Skirts (after the surface triangles, on vertices after the surface's) hang far
      // below the surface; texel distances use the surface's radius range only.
      const surfaceTriangles = mesh.geometry.userData?.surfaceTriangles, index = mesh.geometry.index;
      let surfaceVertices = position.count;
      if (typeof surfaceTriangles === 'number' && index) {
        surfaceVertices = 0;
        for (let i = 0; i < 3 * surfaceTriangles; i++) surfaceVertices = Math.max(surfaceVertices, index.getX(i) + 1);
      }
      let rMin = Infinity, rMax = -Infinity;
      for (let i = 0; i < position.count; i++) {
        _v.fromBufferAttribute(position, i).applyMatrix4(_m);
        const p: Vec3 = [_v.x, _v.y, _v.z];
        const r = Math.hypot(p[0], p[1], p[2]);
        if (i < surfaceVertices) { rMin = Math.min(rMin, r); rMax = Math.max(rMax, r); }
        uvw[3 * i] = p[0] * basis.a[0] + p[1] * basis.a[1] + p[2] * basis.a[2];
        uvw[3 * i + 1] = p[0] * basis.b[0] + p[1] * basis.b[1] + p[2] * basis.b[2];
        uvw[3 * i + 2] = p[0] * basis.n[0] + p[1] * basis.n[1] + p[2] * basis.n[2];
      }
      mesh.geometry.setAttribute('cubeImageryUvw', new THREE.BufferAttribute(uvw, 3));
      // Local radius bounds for imagery blocks finer than this tile: each surface vertex
      // widens its own cell and its neighbours, so every triangle touching a cell (vertex
      // spacing ≤ cell size) lies within that cell's bounds. Coarse tiles span kilometres
      // of relief; without this, a block far to the side of a nadir view looks near and in view.
      const st = new Float32Array(2 * surfaceVertices), radii = new Float32Array(surfaceVertices);
      for (let i = 0; i < surfaceVertices; i++) {
        _v.fromBufferAttribute(position, i).applyMatrix4(_m);
        radii[i] = _v.length() / 1000;
        st[2 * i] = uvw[3 * i] / uvw[3 * i + 2]; st[2 * i + 1] = uvw[3 * i + 1] / uvw[3 * i + 2];
      }
      const radiusGrid = buildRadiusGrid(st, radii, surfaceVertices);
      const originalMaterial = mesh.material;
      const uniforms = this.makeUniforms(address);
      const existing = this.materialBindings.get(originalMaterial);
      // Standard materials upload uniforms per material, not per mesh. A
      // loader may share one across distinct addresses: isolate only that
      // conflicting binding, retaining the same shader program and geometry.
      const conflicting = existing && (!existing.cubeImageryToBody.value.equals(uniforms.cubeImageryToBody.value) ||
        existing.cubeGeometryAddress.value.some((v, i) => v !== uniforms.cubeGeometryAddress.value[i]));
      const material = conflicting ? originalMaterial.clone() : originalMaterial;
      if (conflicting) {
        mesh.material = material;
        material.onBeforeRender = originalMaterial.onBeforeRender; // Not copied by `clone`.
      }
      const hooks = this.materialHooks.get(originalMaterial);
      const baseCompile = hooks?.baseCompile ?? material.onBeforeCompile;
      // Snapshot the default program key before wrapping its compile hook.
      const baseKey = material.customProgramCacheKey.bind(material);
      const defaultKey = material.customProgramCacheKey === THREE.Material.prototype.customProgramCacheKey;
      const snapshot = baseKey();
      const cacheKey = hooks?.cacheKey ?? (() => (defaultKey ? snapshot : baseKey()) + CACHE_KEY + (this.wideCompositor ? '_wide' : '_standard'));
      const bound = this.attachImagery(material, baseCompile, cacheKey, uniforms);
      this.materialHooks.set(material, { baseCompile, cacheKey });
      record.meshes.push({ mesh, material, uniforms: bound, baseCompile, cacheKey, radiusRangeKm: [rMin / 1000, rMax / 1000],
        radiusGrid, ...(conflicting ? { originalMaterial } : {}) });
    });
    this.tiles.set(key, record);
  }

  /** Attach virtual imagery to triangles expressed in the registered body frame.
   * The caller owns the material and its lifetime. Mesh coordinates may be
   * quantized or tile-local; meshToBody restores the registered coordinates. */
  bindRadialMaterial(material: THREE.Material, meshToBody: THREE.Matrix4): void {
    if (!this.radialUniforms) {
      this.radialUniforms = this.makeUniforms({ face: 'px', level: 0, x: 0, y: 0 });
      for (const layer of this.radialUniforms.cubeLayers.value) layer.faceRoots = new Int32Array(6).fill(-1);
    }
    const uniforms = { ...this.radialUniforms, cubeMeshToBody: { value: meshToBody.clone() } };
    const compile = material.onBeforeCompile;
    const key = material.customProgramCacheKey();
    this.radialMaterials.add(material);
    this.attachImagery(material, compile, () => key + CACHE_KEY + (this.wideCompositor ? '_radial_wide' : '_radial_standard'), uniforms);
  }

  /** Stop abandoned work while retaining the uploaded working set for a revisit. */
  pauseRefinement(): void {
    this.refinementPaused = true;
    this.reserved.clear();
    for (const [key, e] of this.entries) {
      e.refreshing?.abort();
      e.refreshing = null;
      if (e.state === 'loading') {
        e.controller?.abort();
        this.entries.delete(key);
        this.counters.aborted++;
      }
    }
  }

  removeRadialMaterial(material: THREE.Material): void {
    this.radialMaterials.delete(material);
    this.materialBindings.delete(material);
  }

  /** Imagery owns no derived terrain geometry. Kept for the terrain draw-range API. */
  invalidateBlocks(): void {}

  removeTile(key: object): void {
    const tile = this.tiles.get(key);
    for (const m of tile?.meshes ?? []) if (m.originalMaterial) {
      if (m.mesh.material === m.material) m.mesh.material = m.originalMaterial;
      this.materialBindings.delete(m.material); this.materialHooks.delete(m.material);
      m.material.dispose();
    }
    this.tiles.delete(key);
  }

  update(camera: THREE.Camera, tileSetMatrixWorld: THREE.Matrix4, pixelAngleRad: number, renderer: THREE.WebGLRenderer | null,
    useImagery = true, refinementScale = 1,
    additionalViews: readonly { camera: THREE.Camera; pixelAngleRad: number }[] = []): void {
    this.refinementPaused = false;
    if (renderer && this.contextCanvas !== renderer.domElement) {
      this.contextCanvas?.removeEventListener('webglcontextlost', this.contextLost);
      this.contextCanvas = renderer.domElement;
      this.contextCanvas?.addEventListener('webglcontextlost', this.contextLost);
    }
    if (this.disposed || !this.manifest || renderer?.getContext().isContextLost()) return;
    const start = performance.now(); this.frame++;
    const span = this.manifest.tileSize + 2 * this.manifest.gutter;
    const tileBytes = Math.round(span * span * 16 / 3);
    const targetCapacity = Math.max(this.coarseWanted().length + 4, Math.floor(this.options.maxTextureBytes / tileBytes) + 4);
    const retainEntry = (e: Entry) => (e.pinned && participates(e.source)) || this.cacheReferences.has(e.id);
    const oversized = !!(this.radialRangeKm && this.pages && this.pages.capacity > targetCapacity);
    const shrink = oversized && !this.gpuError && [...this.entries.values()]
      .filter(e => e.state !== 'failed' && !e.transparent && retainEntry(e)).length <= targetCapacity;
    // An active radial cover can briefly exceed a reduced budget. Select for
    // the new target immediately, then resize once the coherent cut fits.
    const budgetChanged = this.pageBudget !== this.options.maxTextureBytes;
    if ((!this.pages && !this.gpuError) || (budgetChanged && !oversized) || shrink) {
      const gl = renderer?.getContext() as WebGL2RenderingContext | undefined;
      const layerLimit = gl ? gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number : 2048;
      // Bounded transition headroom allows a sibling group to complete without
      // evicting its displayed parent. The residency target is not a display cap.
      for (const e of this.entries.values()) if (this.pages && !retainEntry(e) && (e.state === 'ready' || (shrink && e.state === 'loading'))) {
        if (e.state === 'loading') { e.controller?.abort(); this.counters.aborted++; }
        else this.counters.evicted++;
        this.releaseTexture(e); this.entries.delete(e.id);
      }
      const capacity = Math.min(layerLimit, Math.max(targetCapacity,
        // A live target reduction cannot destroy the committed cover. Retire
        // unreferenced history first; report the protected working set honestly.
        this.pages ? [...this.entries.values()].filter(e => e.state !== 'failed' && !e.transparent).length : 0));
      if (capacity !== this.pages?.capacity) {
        let candidateCapacity = capacity, allocationError = '';
        for (;;) {
          const replacement = new CubeImageryPages(span, candidateCapacity);
          let usable = !renderer || replacement.initialize(renderer);
          if (usable) for (const e of this.entries.values()) if (e.state === 'ready' && e.texture) {
            if (e.transparent) replacement.transparent(e.id);
            else if (!replacement.upload(e.id, e.texture, renderer)) { usable = false; break; }
          }
          if (usable) {
            const previous = this.pages; this.pages = replacement; previous?.dispose();
            this.gpuError = candidateCapacity < capacity ? `GPU capacity limited (${allocationError}); using a smaller coherent image pool` : null;
            break;
          }
          allocationError = replacement.lastError ?? 'cached page upload failed';
          replacement.dispose();
          const minimum = Math.min(layerLimit, this.coarseWanted().length + 4);
          if (this.pages || candidateCapacity <= minimum) {
            this.gpuError = 'Image GPU allocation/upload failed; retained the previous cover'; break;
          }
          // With no previous GPU cover, reduce allocation conservatively instead
          // of retrying the same oversized pool every rendered frame. Never
          // reduce or dispose an existing displayed pool on an allocation error.
          candidateCapacity = Math.max(minimum, Math.floor(candidateCapacity * 0.75));
        }
      } else {
        this.gpuError = null;
      }
      this.pageBudget = this.options.maxTextureBytes;
    }
    const pages = this.pages;
    if (!pages) {
      for (const e of this.entries.values()) { e.controller?.abort(); this.releaseTexture(e); }
      this.entries.clear();
      this.last = { ...this.last, baseUncoveredBlocks: 1, untexturedBlocks: 1, budgetLimited: true };
      return;
    }
    if (renderer && pages.contextGeneration(renderer)) {
      this.uploadsPaused = false; this.gpuError = null;
      for (const e of this.entries.values()) e.uploadBlocked = false;
    }
    // A refreshed degraded tile replaces its page within this update, before the
    // page table is published: no frame shows neither the old nor the new pixels.
    const replacements: Entry[] = [];
    if (!this.uploadsPaused) for (const e of this.entries.values()) if (e.replacement && e.state === 'ready'
      && participates(e.source) && replacements.length < this.options.maxUploadsPerFrame) {
      replacements.push(e);
      const r = e.replacement; e.replacement = null;
      pages.forget(e.id); e.texture?.dispose(); (e.texture?.image as ImageBitmap | null)?.close?.();
      e.texture = r.texture; e.bytes = r.bytes; e.transparent = r.transparent; e.opaque = r.opaque; e.degraded = r.degraded; e.coarsened = r.coarsened; e.matrices = r.matrices; e.uploadBlocked = false;
      this.coverageCache.clear();
    }
    // A decoded texture is not yet usable by the shader. Upload before the
    // replacement tree observes readiness, then publish one coherent page table.
    let uploads = 0;
    const pendingUploads = replacements.length ? new Set([...replacements, ...this.entries.values()]) : this.entries.values();
    for (const e of pendingUploads) if (!this.uploadsPaused && participates(e.source) && e.state === 'ready'
      && e.texture && !e.uploadBlocked && !pages.has(e.id)) {
      if (e.transparent) { pages.transparent(e.id); continue; }
      if (uploads >= this.options.maxUploadsPerFrame) break;
      uploads++;
      if (!pages.upload(e.id, e.texture, renderer)) {
        e.uploadBlocked = true; this.uploadsPaused = true;
        this.gpuError = `Image page upload failed (${pages.lastError}); retained usable ancestors. Retry explicitly or restore the GPU context.`;
      }
    }
    const toBody = _inv.copy(tileSetMatrixWorld).invert();
    // Only the side planes and the physical horizon determine image demand.
    const views = [{ camera, pixelAngleRad }, ...additionalViews].map(view => {
      view.camera.updateMatrixWorld();
      _v.setFromMatrixPosition(view.camera.matrixWorld).applyMatrix4(toBody);
      const cameraKm: Vec3 = [_v.x / 1000, _v.y / 1000, _v.z / 1000];
      const frustum = new THREE.Frustum().setFromProjectionMatrix(
        _m.multiplyMatrices(view.camera.projectionMatrix, view.camera.matrixWorldInverse).multiply(tileSetMatrixWorld),
      );
      frustum.planes[4].constant = Infinity;
      frustum.planes[5].constant = Infinity;
      return { cameraKm, frustum, pixelAngleRad: view.pixelAngleRad };
    });
    const { cameraKm } = views[0];
    const scale = tileSetMatrixWorld.getMaxScaleOnAxis(), innerRadiusKm = this.horizonRadiusKm();
    const drawn = [...this.tiles.values()].filter(t => t.scene.parent && t.scene.visible);
    const ranges = drawn.flatMap(t => t.meshes.map(m => m.radiusRangeKm));
    const radiusRangeKm: readonly [number, number] = this.radialRangeKm ?? (ranges.length ? [Math.min(...ranges.map(r => r[0])), Math.max(...ranges.map(r => r[1]))] : [0, 0]);
    const selectionError = this.options.maxScreenTexelError * refinementScale;
    const selectionKey = [useImagery, pixelAngleRad, this.options.maxLevel, selectionError, pages.capacity, targetCapacity,
      innerRadiusKm, ...views.flatMap(v => [v.pixelAngleRad, ...v.cameraKm,
        ...v.frustum.planes.flatMap(p => [p.normal.x, p.normal.y, p.normal.z, p.constant])]),
      ...drawn.flatMap(t => [cubeTileId(t.address), ...t.meshes.flatMap(m => m.radiusRangeKm)])].join(',');
    if (selectionKey !== this.selectionKey) {
      this.selectionKey = selectionKey; this.selectionCache.clear(); this.visibilityCache.clear(); this.errorCache.clear();
    }
    // Image ownership is independent of terrain. Its culling envelope must still
    // bound the actual local physical surface, not every mountain on the globe.
    const envelopes = new Map<string, [number, number]>();
    const geometryLeaves = new Set(drawn.map(tile => cubeTileId(tile.address)));
    for (const tile of drawn) for (const mesh of tile.meshes) {
      let a = tile.address;
      for (;;) {
        const id = cubeTileId(a), previous = envelopes.get(id), r = mesh.radiusRangeKm;
        envelopes.set(id, previous ? [Math.min(previous[0], r[0]), Math.max(previous[1], r[1])] : [...r]);
        if (!a.level) break; a = imageryParent(a);
      }
    }
    const leafTiles = new Map(drawn.map(tile => [cubeTileId(tile.address), tile] as const));
    // A block finer than its drawn geometry tile: the grid cells under its footprint.
    const gridRange = (tile: TileRecord, block: ImageryAddress) => radiusGridRange(tile.meshes.map(m => m.radiusGrid), blockRectInTile(tile.address, block));
    const localRanges = new Map<string, readonly [number, number]>();
    const rangeFor = (address: ImageryAddress): readonly [number, number] => {
      if (this.radialRangeKm) return this.radialPageBounds?.(address) ?? this.radialDetailBounds?.(address) ?? this.radialRangeKm;
      const key = cubeTileId(address), cached = localRanges.get(key); if (cached) return cached;
      let a = address, result: readonly [number, number] = radiusRangeKm;
      for (;;) {
        const id = cubeTileId(a), r = envelopes.get(id);
        if (r) {
          const leaf = a.level < address.level ? leafTiles.get(id) : undefined;
          result = (leaf && gridRange(leaf, address)) || r;
          break;
        }
        if (!a.level) break; a = imageryParent(a);
      }
      localRanges.set(key, result); return result;
    };
    const visible = (a: ImageryAddress): boolean => {
      const key = cubeTileId(a), cached = this.visibilityCache.get(key); if (cached !== undefined) return cached;
      const result = visibleUncached(a); this.visibilityCache.set(key, result); return result;
    };
    const footprint = (a: ImageryAddress): number => {
      const local = this.radialPageBounds?.(a);
      const range = local ?? this.radialRangeKm ?? rangeFor(a);
      const box = blockBoundingBox(a, range);
      _box.min.fromArray(box.min).multiplyScalar(1000);
      _box.max.fromArray(box.max).multiplyScalar(1000);
      const sphere = local ? null : blockBoundingSphere(a, range);
      let minimum = Infinity;
      for (const view of views) {
        if (sphere) {
          _sphere.center.fromArray(sphere.centre).multiplyScalar(1000);
          _sphere.radius = sphere.radius * 1000;
          if (!view.frustum.intersectsSphere(_sphere)) continue;
        }
        if (!view.frustum.intersectsBox(_box) || boxBeyondHorizon(box, view.cameraKm, innerRadiusKm)) continue;
        const distance = sphere
          ? Math.hypot(...view.cameraKm.map((v, i) => v - sphere.centre[i])) - sphere.radius
          : distanceToBlockBox(box, view.cameraKm);
        minimum = Math.min(minimum, Math.max(distance, 1e-6) * view.pixelAngleRad);
      }
      return minimum;
    };
    const visibleUncached = (a: ImageryAddress): boolean => {
      let ancestor = a, covered = envelopes.has(cubeTileId(a));
      while (!covered && ancestor.level > 0) { ancestor = imageryParent(ancestor); covered = geometryLeaves.has(cubeTileId(ancestor)); }
      return (covered || !!this.radialRangeKm) && Number.isFinite(footprint(a));
    };
    const protectedIds = new Set<string>(), groups: string[][] = this.coarseWanted().map(id => [id]);
    const gpuPages: ImageryPage[] = [], displayed: Record<number, number> = {}, wanted: Record<number, number> = {};
    let committedGroups = 0, waitingGroups = 0, baseUncoveredBlocks = 0, fallbackBlocks = 0, failedBlocks = 0;
    const sourceFrames: Array<{ source: Source; targets: ImageryAddress[] }> = [];
    const coverageStyleKey = this.order.map(s => `${s.index}/${s.info.visible}/${s.info.opacity}/${s.info.illumination}`).join(';');
    if (coverageStyleKey !== this.coverageStyleKey || this.coverageCache.size > 8192) {
      if (coverageStyleKey !== this.coverageStyleKey) this.selectionCache.clear();
      this.coverageStyleKey = coverageStyleKey; this.coverageCache.clear();
    }
    const activeSources = this.order.filter(source => participates(source) && source.manifest && source.date !== null);
    const budgetBias = new Set<number>();
    // Resolve upper committed cover first, so lower-source occlusion uses this
    // frame's actual alpha/readiness state, including newly revealed nodata.
    for (const source of [...this.order].reverse()) {
      const priorFailures = failedBlocks;
      let refiningTiles = 0, failedFallbacks = 0;
      source.info.view = source.info.visible ? { ...(source.info.runtime ? { drawn: false } : {}), inCoverage: false, zoomLevel: null, missingTiles: 0, degradedTiles: 0, cacheFull: false } : null;
      if (!source.info.visible || source.info.opacity <= 0 || !source.manifest || !source.refinement || source.date === null) { source.cover = []; continue; }
      const sourceVisible = (a: ImageryAddress) => visible(a) && cubeBlockOverlapsBounds(a, source.renderBounds);
      let targets = this.selectionCache.get(source.index);
      let detailBias = this.detailBias.get(source.index) ?? 1;
      if (!targets && useImagery && (drawn.length || this.radialRangeKm)) {
        const select = (bias: number) => FACES.flatMap(face => selectImageryBlocks({ geometry: { face, level: 0, x: 0, y: 0 }, radiusRangeKm,
          radiusRangeFor: rangeFor, radialPageBounds: this.radialPageBounds, cameraKm, pixelAngleRad,
          pixelFootprintAt: additionalViews.length ? footprint : undefined,
          maxScreenTexelError: selectionError * bias, tileSize: source.manifest!.tileSize,
          availability: source.availability!, maxBlocks: 4096, inView: (_c, _r, a) => sourceVisible(a) })
          .filter(l => l.inView).map(l => l.image));
        targets = select(detailBias);
        if (this.radialRangeKm) {
          // The target cut must fit with its ancestors and roots, which stay
          // resident for complete sibling swaps and fast zoom-out feedback.
          const budget = Math.min(pages.capacity, targetCapacity);
          const allowance = Math.max(0, Math.floor((budget - 4 - this.coarseWanted().length) / activeSources.length));
          const cost = (cut: ImageryAddress[]) => {
            const keys = new Set<string>();
            const splits = new Set<string>();
            for (let address of cut) while (address.level > 0) {
              address = imageryParent(address);
              const split = cubeTileId(address);
              if (splits.has(split)) break;
              splits.add(split);
              for (const child of imageryChildren(address)) {
                if (!sourceVisible(child)) continue;
                const page = source.refinement!.ancestor(child);
                if (page && page.level > 0) keys.add(cubeTileId(page));
              }
            }
            return keys.size;
          };
          while (cost(targets) > allowance && detailBias < 2 ** 24) targets = select(detailBias *= 2);
          while (detailBias > 1) {
            const finer = select(detailBias / 2);
            if (cost(finer) > Math.floor(allowance * 0.85)) break;
            targets = finer;
            detailBias /= 2;
          }
          this.detailBias.set(source.index, detailBias);
        }
      }
      targets ??= [];
      this.selectionCache.set(source.index, targets);
      if (detailBias > 1) budgetBias.add(source.index);
      const exposed = targets.filter(a => !this.coveredByUpperSource(a, source));
      const id = (a: ImageryAddress) => `${source.index}:${cubeTileId(a)}`;
      const usable = (a: ImageryAddress) => this.entries.get(id(a))?.state === 'ready' && pages.has(id(a));
      const retainSplit = (a: ImageryAddress) => {
        if (detailBias > 1) return false;
        if (a.level >= (this.options.maxLevel ?? source.manifest!.maxLevel)) return false;
        const key = cubeTileId(a); let error = this.errorCache.get(key);
        if (error === undefined) {
          const local = this.radialPageBounds?.(a), range = local ?? rangeFor(a);
          const rect = imageryTileRect(a);
          const u = Math.min(Math.max(0, rect.u0), rect.u0 + rect.size), v = Math.min(Math.max(0, rect.v0), rect.v0 + rect.size);
          const sphere = local ? null : blockBoundingSphere(a, range);
          const singleViewDistance = () => Math.max(sphere
            ? Math.hypot(...cameraKm.map((v, i) => v - sphere.centre[i])) - sphere.radius
            : distanceToBlockBox(blockBoundingBox(a, range), cameraKm), 1e-6);
          error = texelGroundSizeKm(a.level, u, v, range[1], source.manifest!.tileSize)
            / (additionalViews.length ? footprint(a) : singleViewDistance() * pixelAngleRad);
          this.errorCache.set(key, error);
        }
        // Separate refinement/coarsening thresholds, followed by a quiet-frame
        // delay. This stabilizes slow threshold crossings as well as reversals.
        return error > this.options.maxScreenTexelError * 0.7;
      };
      // Sibling admission must use the same proven opacity exclusions as
      // displayed coverage. Loading hidden siblings and then retiring them as
      // unused otherwise cycles shallow/deep frontiers under cache pressure.
      const sourceNeeded = (a: ImageryAddress) => sourceVisible(a) && !this.coveredByUpperSource(a, source);
      const frame = source.refinement.update(exposed, usable, this.frame, sourceNeeded,
        a => this.entries.get(id(a))?.state === 'failed', retainSplit);
      source.cover = frame.cover.filter(c => !this.coveredByUpperSource(c.patch, source));
      const coverKey = source.cover.map(c => `${cubeTileId(c.patch)}=${cubeTileId(c.image)}`).join(';');
      if (this.coverKeys.get(source.index) !== coverKey) { this.coverKeys.set(source.index, coverKey); this.coverageCache.clear(); }
      committedGroups += frame.committed; waitingGroups += frame.waiting;
      sourceFrames.push({ source, targets });
      // All sources establish a ready root before deeper refinement. Then groups
      // compete by depth/error, not by a source-wide resolution quota.
      for (const target of exposed) {
        wanted[target.level] = (wanted[target.level] ?? 0) + 1;
        const root = { ...target, level: 0, x: 0, y: 0 };
        if (source.refinement.ancestor(root) && !usable(root)) groups.push([id(root)]);
      }
      for (const group of frame.loading) groups.push(group.map(id));
      for (const page of frame.support) {
        const key = id(page);
        protectedIds.add(key);
        this.entries.get(key)!.lastUsed = this.frame;
      }
      // Base roots also service culled terrain in an instrument view. Optional
      // roots are retained by actual page references, never assumed opaque.
      const cover = [...source.cover];
      for (const face of FACES) {
        const root = { face, level: 0, x: 0, y: 0 };
        if (usable(root)) cover.unshift({ patch: root, image: root });
      }
      for (const c of cover) {
        const key = id(c.image); protectedIds.add(key);
        // Keep usable coarsening/fallback ancestors of the displayed cover.
        // Evicting every intermediate parent can strand a zoom-out behind its
        // own protected fine pages, or require coarse feedback to be fetched
        // again during a rapid reversal. Culled branches remain evictable.
        let ancestor = c.image;
        while (ancestor.level > 0) {
          ancestor = imageryParent(ancestor);
          const parentId = id(ancestor);
          if (this.entries.get(parentId)?.state === 'ready' && pages.has(parentId)) protectedIds.add(parentId);
        }
        const entry = this.entries.get(key)!; entry.lastUsed = this.frame;
        gpuPages.push({ ...c, source: source.index, slot: pages.slot(key) });
      }
      for (const c of source.cover) displayed[c.image.level] = (displayed[c.image.level] ?? 0) + 1;
      for (const target of targets) {
        const root = this.entries.get(`${source.index}:${target.face}/0/0/0`);
        const covering = source.cover.filter(c => containsAddress(c.patch, target) || containsAddress(target, c.patch));
        const complete = (a: ImageryAddress, candidates: ImageryCover[]): boolean => {
          if (!sourceVisible(a)) return true;
          if (candidates.some(c => containsAddress(c.patch, a))) return true;
          const descendants = candidates.filter(c => containsAddress(a, c.patch));
          if (!descendants.length) return false;
          return Array.from({ length: 4 }, (_, i) => ({ face: a.face, level: a.level + 1, x: a.x * 2 + (i & 1), y: a.y * 2 + (i >> 1) })).every(c => complete(c, descendants));
        };
        if ((source.index === 0 || this.independentNativeSources) && !(root?.state === 'ready' && pages.has(root.id)) && !complete(target, covering)) baseUncoveredBlocks++;
        const targetEntry = this.entries.get(id(target));
        if (!this.coveredByUpperSource(target, source) &&
          (covering.length ? covering.some(c => c.image.level < target.level) : !root || root.address.level < target.level)) {
          fallbackBlocks++;
          if (targetEntry?.state !== 'failed') refiningTiles++;
          else if (!targetEntry.limited && covering.length) failedFallbacks++;
        }
        if (targetEntry?.state === 'failed' && !targetEntry.limited) failedBlocks++;
      }
      if (source.info.view) {
        let degradedShown = 0;
        const finest = source.virtual?.finestMatrix;
        if (finest !== undefined) {
          let readBudgetTiles = 0, fallbackTiles = failedFallbacks;
          const requested = new Set<string>(), displayed = new Set<string>();
          const uniquePages = new Set(source.cover.map(c => id(c.image)));
          for (const key of uniquePages) {
            const e = this.entries.get(key);
            if (e?.degraded || e?.coarsened) degradedShown++;
            if (e?.degraded) fallbackTiles++;
            if (e?.coarsened) readBudgetTiles++;
            if (!e?.matrices || e.transparent || !useImagery) continue;
            requested.add(e.matrices.wantedMatrix);
            for (const matrix of e.matrices.displayedMatrices ?? [e.matrices.matrix]) displayed.add(matrix);
          }
          for (const target of targets) if (this.entries.get(id(target))?.limited) {
            degradedShown++;
            readBudgetTiles++;
          }
          source.info.view.sourceMatrices = {
            finest, requested: [...requested].sort(), displayed: [...displayed].sort(), readBudgetTiles, fallbackTiles,
          };
        }
        source.info.view.inCoverage = targets.length > 0;
        if (source.info.runtime) source.info.view.drawn = useImagery && source.cover.length > 0;
        source.info.view.zoomLevel = source.cover.length ? Math.max(...source.cover.map(c => c.image.level)) : null;
        source.info.view.degradedTiles = degradedShown + failedFallbacks;
        source.info.view.refiningTiles = refiningTiles;
        source.info.view.atSourceLimit = (!source.virtual || this.options.maxLevel === undefined)
          && source.info.view.zoomLevel === source.manifest.maxLevel
          && source.info.view.degradedTiles === 0 && refiningTiles === 0;
        source.info.view.missingTiles = failedBlocks - priorFailures;
      }
    }
    pages.publish(gpuPages);
    this.composedSources = this.order.filter(source => participates(source) && source.date !== null);
    const wide = this.composedSources.length > STANDARD_COMPOSITOR_SLOTS;
    const changedProgram = this.wideCompositor !== wide;
    this.wideCompositor = wide;
    for (const tile of this.tiles.values()) for (const { material, uniforms } of tile.meshes) {
      if (changedProgram) material.needsUpdate = true;
      this.bindPages(uniforms, pages, span, useImagery, tile.address);
    }
    if (changedProgram) for (const material of this.radialMaterials) material.needsUpdate = true;
    if (this.radialUniforms) this.bindPages(this.radialUniforms, pages, span, useImagery);

    // Establish coarse feedback first. Then prefer sibling groups that
    // cover a large part of the view, with a modest preference for its centre.
    // Clamp coarse bounds, which can contain the camera at low altitude.
    const scores = new Map<string, number>();
    const score = (id: string): number => {
      const tileId = id.slice(id.indexOf(':') + 1);
      const cached = scores.get(tileId);
      if (cached !== undefined) return cached;
      const address = parseImageryAddress(tileId);
      if (address.level === 0) return 2;
      const sphere = blockBoundingSphere(address, rangeFor(address));
      _v.set(...sphere.centre).multiplyScalar(1000).applyMatrix4(tileSetMatrixWorld).applyMatrix4(camera.matrixWorldInverse);
      const distance = Math.max(_v.length(), Number.EPSILON);
      const alignment = Math.max(0, -_v.z / distance);
      const size = Math.min(1, sphere.radius * 1000 * scale / distance);
      const value = size * size * (0.25 + 0.75 * alignment ** 8);
      scores.set(tileId, value);
      return value;
    };
    const prioritized = groups.map(ids => ({ ids, score: Math.max(...ids.map(score)) }));
    prioritized.sort((a, b) => b.score - a.score);
    const queued = this.schedule(prioritized.map(group => group.ids), protectedIds);
    for (const { source } of sourceFrames) if (source.info.view) {
      source.info.view.cacheFull = queued.blockedSources.has(source.index) || budgetBias.has(source.index);
      if (this.uploadsPaused && source.info.view.refiningTiles) source.info.view.gpuUnavailable = true;
    }
    const maxDisplayedLevel = Math.max(-1, ...Object.keys(displayed).map(Number));
    this.last = { queued: queued.count, budgetLimited: queued.blockedSources.size > 0 || budgetBias.size > 0, tiles: drawn.reduce((n, t) => n + t.meshes.length, 0), splitTiles: 0,
      blocks: gpuPages.length, extraDraws: 0, displayedLevels: displayed, wantedLevels: wanted,
      fallbackBlocks, failedBlocks, untexturedBlocks: baseUncoveredBlocks, baseUncoveredBlocks, maxDisplayedLevel,
      committedGroups, waitingGroups, updateMs: performance.now() - start };
  }

  private bindPages(uniforms: Uniforms, pages: CubeImageryPages, span: number, useImagery: boolean, address?: ImageryAddress): void {
    uniforms.cubePages.value = pages.array;
    // Keep the uniform object compiled into the material stable even when
    // resizing/replacing the GPU pool creates a different page table owner.
    uniforms.cubePageTable.value = pages.tableUniform.value;
    uniforms.cubePagePixels.value.set(this.manifest!.tileSize / span, this.manifest!.gutter / span);
    uniforms.cubeDetailTarget.value = this.options.maxScreenTexelError;
    uniforms.cubeActiveLayerCount.value = 0;
    for (let i = 0; i < this.composedSources.length; i++) {
      const s = this.composedSources[i], u = uniforms.cubeLayers.value[i];
      const binding = address ? pages.binding(s.index, address) : null;
      u.faceRoots?.set(FACES.map(face => pages.root(s.index, face)));
      const bound = binding ? binding.root >= 0 || binding.image[0] !== -1 : u.faceRoots!.some(root => root >= 0);
      u.enabled = useImagery && s.info.visible && s.info.opacity > 0 && bound ? 1 : 0;
      if (u.enabled) uniforms.cubeActiveLayerCount.value = i + 1;
      if (binding) { u.root = binding.root; u.fallback.set(binding.image); }
      u.srgb = s.manifest?.colorSpace === 'srgb' ? 1 : 0;
      u.opacity = s.info.opacity; u.nearest = s.info.interpolation === 'nearest' ? 1 : 0; u.bounded = s.renderBounds ? 1 : 0;
      if (s.renderBounds) u.bounds.fromArray(s.renderBounds);
      u.tint.copy(s.tint);
      u.maxLevel = s.availability?.maxLevel ?? 0;
      u.asIs = imageryAsIsWeight(s.info.illumination, this.lightingMode, this.imageryLightingMode);
    }
    // Entries beyond the loop bound have no live shader binding.
    for (let i = this.composedSources.length; i < uniforms.cubeLayers.value.length; i++) {
      uniforms.cubeLayers.value[i].enabled = 0;
    }
  }

  private displayedAt(source: Source, point: ImageryAddress): Entry | null {
    if (point.level < 30) {
      const scale = 2 ** (30 - point.level);
      point = { ...point, level: 30, x: point.x * scale + scale / 2, y: point.y * scale + scale / 2 };
    }
    let best: ImageryCover | undefined;
    for (const c of source.cover) {
      const shift = point.level - c.patch.level;
      if (shift >= 0 && c.patch.face === point.face && c.patch.x === Math.floor(point.x / 2 ** shift) && c.patch.y === Math.floor(point.y / 2 ** shift) && (!best || c.patch.level > best.patch.level)) best = c;
    }
    if (best) return this.entries.get(`${source.index}:${cubeTileId(best.image)}`) ?? null;
    return this.entries.get(`${source.index}:${point.face}/0/0/0`)?.state === 'ready' ? this.entries.get(`${source.index}:${point.face}/0/0/0`)! : null;
  }

  /** Suppress only provably hidden work: original decoded alpha must be 255
   * over the entire patch (including gutters), upper opacity exactly one, and
   * declared bounds must contain it. Partial/unknown alpha never proves cover.
   * Night (emitted-light) sources never cover: they add to the surface beneath
   * them at any alpha, so the lower imagery is still what is seen. */
  private coveredByUpperSource(address: ImageryAddress, source: Source): boolean {
    const cacheKey = `${source.index}:${cubeTileId(address)}`, cached = this.coverageCache.get(cacheKey);
    if (cached !== undefined) return cached;
    for (const upper of this.order.slice(this.order.indexOf(source) + 1)) {
      if (!upper.info.visible || upper.info.opacity !== 1 || upper.info.illumination === 'night' || !cubeBlockInsideBounds(address, upper.renderBounds)) continue;
      const complete = (a: ImageryAddress, candidates: ImageryCover[]): boolean => {
        const containing = candidates.find(c => containsAddress(c.patch, a));
        if (containing) return this.entries.get(`${upper.index}:${cubeTileId(containing.image)}`)?.opaque === true;
        const descendants = candidates.filter(c => containsAddress(a, c.patch));
        if (!descendants.length) return false;
        return Array.from({ length: 4 }, (_, i) => ({ face: a.face, level: a.level + 1, x: a.x * 2 + (i & 1), y: a.y * 2 + (i >> 1) })).every(c => complete(c, descendants));
      };
      if (complete(address, upper.cover)) { this.coverageCache.set(cacheKey, true); return true; }
    }
    this.coverageCache.set(cacheKey, false); return false;
  }

  /** Diagnostic read of the committed shader cover, not merely a ready cache tile. */
  sampleAt(direction: Vec3): Array<{ id: string; enabled: number; level: number; address: ImageryAddress | null; texture: THREE.Texture | null; opacity: number; coveredByOpaqueUpper: boolean }> {
    const point = directionToTexel(direction, 30, 1, 0).address;
    return this.order.map(source => {
      const e = this.displayedAt(source, point);
      return { id: source.info.id, enabled: source.info.visible && source.info.opacity > 0 && !!e && !!this.pages?.has(e.id) && cubeBlockOverlapsBounds(point, source.renderBounds) ? 1 : 0,
        level: e?.address.level ?? -1, address: e?.address ?? null, texture: e?.texture ?? null, opacity: source.info.opacity,
        coveredByOpaqueUpper: this.coveredByUpperSource(point, source) };
    });
  }

  /** Declared identity/registration of the loaded base product; never inferred from its URL. */
  get productMetadata() {
    return this.manifest ? {
      source: { ...this.manifest.source }, registration: { ...this.manifest.registration },
      minLevel: this.manifest.minLevel, maxLevel: this.manifest.maxLevel,
    } : null;
  }

  get stats(): CubeImageryStats {
    let textures = 0, pinnedTextures = 0, textureBytes = 0, decodedPageBytes = 0, inFlight = 0, failedTiles = 0;
    const pageBytes = this.pages?.pageBytes ?? 0;
    for (const e of this.entries.values()) {
      if (e.state === 'ready') {
        textures++; textureBytes += e.bytes;
        const image = e.texture?.image as { width?: number; height?: number } | null;
        if (!e.transparent && image?.width && image.height) decodedPageBytes += image.width * image.height * 4;
        if (e.pinned) pinnedTextures++;
      }
      else if (e.state === 'loading') inFlight++; else failedTiles++;
    }
    return { version: this.manifest?.source.version ?? null, ready: !!this.manifest, manifestFailed: this.sources[0]?.setupFailed ?? false, textures, pinnedTextures, textureBytes, decodedPageBytes, inFlight, failedTiles,
      maxTextureBytes: this.options.maxTextureBytes, ...this.counters, ...this.last, blockGeometryBytes: 0,
      transitionTextureBytes: this.pages ? pageBytes * 4 : 0,
      protectedOverBudgetBytes: this.pages ? Math.max(0, pageBytes * (this.pages.capacity - 4) - this.options.maxTextureBytes) : 0,
      gpuAllocatedBytes: this.pages ? pageBytes * this.pages.capacity + (this.pages.tableUniform.value.image.data?.byteLength ?? 0) : 0, uploadMs: this.pages?.uploadMs ?? 0, gpuError: this.gpuError, inheritedGlErrors: this.pages?.inheritedGlErrors ?? [],
      sourceCache: this.executor?.stats ?? null, virtualTiles: this.virtualTileStats() };
  }
  private virtualTileStats(): CubeImageryStats['virtualTiles'] {
    const total = { produced: 0, degraded: 0, sourceLimited: 0, planMs: 0, resampleMs: 0, maxTileMs: 0 };
    for (const s of this.sources) if (s.virtual) {
      const v = s.virtual.stats;
      total.produced += v.produced; total.degraded += v.degraded; total.sourceLimited += v.sourceLimited;
      total.planMs += v.planMs; total.resampleMs += v.resampleMs; total.maxTileMs = Math.max(total.maxTileMs, v.maxTileMs);
    }
    return total;
  }
  forEachResidentTexture(visit: (texture: THREE.Texture) => void): void {
    if (this.pages) { visit(this.pages.array); visit(this.pages.tableUniform.value); }
  }
  resetCounters(): void { this.counters = { requests: 0, bytes: 0, nativeDecodeMs: 0, failures: 0, aborted: 0, evicted: 0, blockBuildMs: 0 }; this.executor?.resetCounters(); }
  retryFailed(): void {
    for (const [id, e] of this.entries) if (e.state === 'failed' && !e.limited) this.entries.delete(id);
    // Degraded tiles were drawn from parent source tiles: produce them again now.
    // Their current pixels stay displayed until a replacement commits.
    for (const e of this.entries.values()) if (e.degraded) { e.refreshes = 0; e.refreshedAt = -Infinity; }
    for (const e of this.entries.values()) e.uploadBlocked = false;
    this.uploadsPaused = false;
    this.executor?.retryFailed();
    this.retryManifests();
    if (this.gpuError) { this.gpuError = null; this.pageBudget = -1; }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.manifestAbort.abort();
    for (const source of this.sources) {
      source.setup?.abort();
      source.virtual?.dispose();
    }
    this.contextCanvas?.removeEventListener('webglcontextlost', this.contextLost);
    for (const e of this.entries.values()) { e.controller?.abort(); this.releaseTexture(e); }
    this.entries.clear();
    for (const key of this.tiles.keys()) this.removeTile(key);
    this.radialMaterials.clear();
    this.pages?.dispose(); this.emptyPageTable.dispose(); this.emptyPages.dispose();
    this.executor?.dispose();
  }

  private coarseManifest: CubeImageryManifest | null = null;
  private coarseIds: string[] = [];
  private coarseWanted(): string[] {
    if (this.independentNativeSources) return this.sources.filter(source => participates(source) && source.manifest)
      .flatMap(source => FACES.filter(face => source.refinement?.ancestor({ face, level: 0, x: 0, y: 0 }))
        .map(face => `${source.index}:${face}/0/0/0`));
    const manifest = this.sources[0]?.manifest ?? null;
    // The native inventory and residentLevel do not change during navigation.
    // Scanning every native tile here (including once per request) dominated
    // the MoonFall trace despite returning the same small resident set.
    if (manifest !== this.coarseManifest) {
      this.coarseManifest = manifest;
      const base = this.sources[0];
      const inventory = base?.virtual ? this.coarseVirtualIds(base) : manifest?.tiles ?? [];
      this.coarseIds = manifest ? inventory.filter(id => Number(id.split('/')[1]) <= this.options.residentLevel)
        .map(id => `0:${id}`).sort((a, b) => Number(a.split('/')[1]) - Number(b.split('/')[1])) : [];
    }
    return participates(this.sources[0]) ? this.coarseIds : [];
  }
  /** Pinned coarse tiles of a virtual base: every available tile down to the resident level. */
  private coarseVirtualIds(source: Source): string[] {
    const ids: string[] = [], inventory = source.virtual?.inventory;
    if (!inventory) return ids;
    for (let level = 0; level <= Math.min(this.options.residentLevel, 2); level++) for (const face of FACES) {
      for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) {
        const id = cubeTileId({ face, level, x, y });
        if (inventory.available.has(id)) ids.push(id);
      }
    }
    return ids;
  }
  private virtualVersion(source: Source): string {
    // Identity of produced pixels: source configuration and acquisition day. Not a content hash:
    // the upstream can change its pixels under one URL, which a static product cannot.
    let hash = 2166136261;
    for (const c of source.virtual!.identity + (source.info.interpolation === 'nearest' ? '|nearest' : '')) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0;
    return `virtual-${hash.toString(16).padStart(8, '0')}${source.date ? `-${source.date}` : ''}`;
  }
  private virtualResampling(source: Source): string {
    return source.info.interpolation === 'nearest' ? 'virtual: nearest source sample' : 'virtual: premultiplied bilinear + box prefilter';
  }
  private virtualManifest(source: Source, reference: CubeImageryManifest | null, tileSize: number, gutter: number, frame?: string, bodyId?: string): CubeImageryManifest {
    const virtual = source.virtual!, range = virtual.range!;
    return {
      format: 'cosmolabe-cube-imagery-1',
      source: { id: source.info.id, kind: 'imagery', version: this.virtualVersion(source), attribution: source.info.attribution } as CubeImageryManifest['source'],
      bodyId: reference?.bodyId ?? bodyId ?? '',
      registration: reference ? { ...reference.registration, resampling: this.virtualResampling(source), footprint: source.config.bounds ? `bounds ${source.config.bounds.join(',')}` : 'source coverage', registrationErrorKm: null }
        : { crsId: `cosmolabe:cube-gnomonic-1/${frame ?? 'BODY_FIXED'}`, pixelConvention: 'corner', registrationErrorKm: null, resampling: this.virtualResampling(source), footprint: 'source coverage' },
      tileSize, gutter, encoding: 'png', colorSpace: 'srgb', minLevel: range.minLevel, maxLevel: range.maxLevel, uri: '', tiles: [],
    };
  }
  /** Choose the detail from this view alone from the next frame, not kept finer from an earlier one. Loaded tiles stay. For still pictures. */
  restartRefinement(): void {
    for (const source of this.sources) if (source.refinement && source.manifest) { source.refinement = this.refinementFor(source); source.cover = []; }
    this.coverKeys.clear(); this.coverageCache.clear(); this.selectionCache.clear(); this.detailBias.clear();
  }
  private refinementFor(source: Source): ImageryRefinement {
    const inventory = source.virtual?.inventory;
    return inventory ? new ImageryRefinement({ available: inventory.available, topology: inventory.topology }) : new ImageryRefinement(source.manifest!.tiles);
  }
  private availabilityFor(manifest: CubeImageryManifest, source?: Source): CubeImageryAvailability {
    const maxLevel = Math.max(manifest.minLevel, Math.min(manifest.maxLevel, this.options.maxLevel ?? Infinity));
    const virtual = source?.virtual?.inventory;
    if (virtual) return new CubeImageryAvailability(virtual.topology, manifest.minLevel, maxLevel);
    const inventory = manifest.tiles.filter(id => Number(id.split('/')[1]) <= maxLevel);
    return new CubeImageryAvailability(new ImageryRefinement(inventory).topology, manifest.minLevel, maxLevel);
  }
  private makeUniforms(address: ImageryAddress): Uniforms {
    const [n, u, v] = cubeFaceBasis(address.face), { u0, v0, size } = imageryTileRect(address);
    return {
      cubeImageryToBody: { value: new THREE.Matrix3().set(u[0] * size, v[0] * size, n[0] + u0*u[0] + v0*v[0], u[1] * size, v[1] * size, n[1] + u0*u[1] + v0*v[1], u[2] * size, v[2] * size, n[2] + u0*u[2] + v0*v[2]) },
      cubeGeometryAddress: { value: new Int32Array([address.level, address.x, address.y]) },
      cubeLayers: { value: Array.from({ length: ACTIVE_LAYER_LIMIT }, () => ({
        root: -1, fallback: new Int32Array([-1, 0, 0, 0]), enabled: 0, srgb: 1,
        opacity: 1, nearest: 0, bounded: 0, bounds: new THREE.Vector4(), asIs: 0, tint: new THREE.Color(1, 1, 1), maxLevel: 0,
      })) },
      cubeActiveLayerCount: { value: 0 },
      cubeImageryDebug: this.shared.debug, cubePages: { value: this.pages?.array ?? this.emptyPages }, cubePageTable: { value: this.pages?.tableUniform.value ?? this.emptyPageTable }, cubePagePixels: { value: new THREE.Vector2() },
      cubeDetailPixelScale: { value: this.debugDetailPixelScale }, cubeDetailTarget: { value: this.options.maxScreenTexelError },
    };
  }
  private attachImagery(material: THREE.Material, baseCompile: THREE.Material['onBeforeCompile'], cacheKey: () => string, uniforms: Uniforms): Uniforms {
    const previous = this.materialBindings.get(material);
    if (previous) {
      previous.cubeImageryToBody.value.copy(uniforms.cubeImageryToBody.value);
      previous.cubeGeometryAddress.value.set(uniforms.cubeGeometryAddress.value);
      return previous;
    }
    this.materialBindings.set(material, uniforms);
    if (!this.authoring.has(material)) {
      this.authoring.add(material);
      drawsAuthoredColour(material, () => this.materialBindings.get(material)?.cubeLayers.value.some(l => l.enabled > 0 && l.asIs === 1) ?? false);
    }
    material.onBeforeCompile = (shader, renderer) => { baseCompile.call(material, shader, renderer); injectImagery(shader, uniforms, this.wideCompositor); };
    material.customProgramCacheKey = cacheKey; material.needsUpdate = true;
    return uniforms;
  }
  private schedule(groups: string[][], protectedIds: Set<string>): { count: number; blockedSources: Set<number> } {
    groups = [...new Map(groups.map(g => [[...g].sort().join(';'), [...new Set(g)]])).values()];
    const wanted = new Set(groups.flat());
    const blockedSources = new Set<number>();
    const blockedIds = new Set<string>();
    this.cacheReferences.clear();
    for (const id of [...wanted, ...protectedIds]) this.cacheReferences.add(id);
    for (const id of this.reserved) if (!wanted.has(id) || this.entries.has(id)) this.reserved.delete(id);
    for (const e of this.entries.values()) {
      if (wanted.has(e.id)) e.lastWanted = this.frame;
      if (e.state === 'loading' && !e.pinned && !wanted.has(e.id) && this.frame - e.lastWanted > 30) {
        e.controller?.abort(); this.entries.delete(e.id); this.counters.aborted++;
      }
    }
    const estimate = this.manifest ? Math.round((this.manifest.tileSize + 2 * this.manifest.gutter) ** 2 * 16 / 3) : 0;
    let loading = [...this.entries.values()].filter(e => e.state === 'loading' || e.refreshing).length;
    const coarseIds = new Set(this.coarseWanted());
    const capacity = this.pages?.capacity ?? Math.max(coarseIds.size + 4, estimate ? Math.floor(this.options.maxTextureBytes / estimate) + 4 : 0);
    const pending = () => [...wanted].filter(id => !this.entries.has(id) && (!blockedIds.has(id) || this.reserved.has(id))).length;
    if (this.uploadsPaused) return { count: pending(), blockedSources };
    for (const group of groups) {
      const missing = group.filter(id => !this.entries.has(id) || (this.entries.get(id)?.state === 'failed' && this.retryDue(this.entries.get(id)!)));
      if (!missing.length) continue;
      // Reserve only groups that can start now. Groups that already started
      // retain their remaining reservations across frames.
      if (loading >= this.options.maxConcurrentRequests) break;
      // A failed sibling preserves its parent; don't repeatedly download the
      // remaining siblings of that failed replacement on every frame.
      if (group.some(id => this.entries.get(id)?.state === 'failed' && !this.retryDue(this.entries.get(id)!))) continue;
      const count = () => new Set([...this.entries.values()].filter(e => e.state !== 'failed' && !e.transparent).map(e => e.id).concat([...this.reserved])).size;
      const additional = missing.filter(id => !this.reserved.has(id)).length;
      const required = count() + additional - capacity;
      if (required > 0) {
        const candidates = [...this.entries.values()].filter(e => e.state !== 'failed' && !e.transparent
          && (!e.pinned || !participates(e.source)) && !protectedIds.has(e.id) && !wanted.has(e.id)).sort((a,b) => a.lastUsed-b.lastUsed);
        if (candidates.length < required) {
          for (const id of missing) {
            blockedIds.add(id);
            blockedSources.add(Number(id.slice(0, id.indexOf(':'))));
          }
          continue;
        }
        for (const e of candidates.slice(0, required)) {
          if (e.state === 'loading') {
            e.controller?.abort(); loading--; this.counters.aborted++;
          } else {
            if (e.refreshing) loading--;
            this.counters.evicted++;
          }
          this.releaseTexture(e); this.entries.delete(e.id);
        }
      }
      for (const id of missing) this.reserved.add(id);
      for (const id of missing) {
        if (loading >= this.options.maxConcurrentRequests) break;
        this.reserved.delete(id); this.request(id, coarseIds.has(id)); loading++;
      }
    }
    // Degraded tiles still in use refresh on the failure backoff, within the request limit.
    for (const e of this.entries.values()) {
      if (loading >= this.options.maxConcurrentRequests) break;
      if (participates(e.source) && e.state === 'ready' && e.degraded && !e.refreshing && !e.replacement && this.cacheReferences.has(e.id) && this.refreshDue(e)) { this.refresh(e); loading++; }
    }
    return { count: pending(), blockedSources };
  }
  private refreshDue(e: Entry): boolean { return e.refreshes < 4 && performance.now() - e.refreshedAt > this.options.retryFailedMs * 2 ** Math.min(e.refreshes, 5); }
  private refresh(e: Entry): void {
    const source = e.source;
    if (!source.virtual) return;
    const controller = new AbortController();
    e.refreshing = controller;
    source.virtual.produce(e.address, controller.signal).then(result => {
      if (this.disposed || this.entries.get(e.id) !== e || e.refreshing !== controller) return;
      const made = this.virtualReady(result);
      e.refreshes = made.degraded ? e.refreshes + 1 : 0; e.refreshedAt = performance.now();
      e.replacement?.texture.dispose();
      e.replacement = made;
    }).catch((error: unknown) => {
      if ((error as { name?: string })?.name === 'AbortError') return;
      e.refreshes++; e.refreshedAt = performance.now();
    }).finally(() => { if (e.refreshing === controller) e.refreshing = null; });
  }
  private preparePage(texture: THREE.Texture, bytes: number): Pick<ProducedPage, 'texture' | 'bytes' | 'transparent' | 'opaque'> {
    const alpha = imageAlphaClass(readPagePixels(texture));
    if (alpha === 'transparent') {
      texture.dispose(); (texture.image as ImageBitmap | null)?.close?.();
      return { texture: new THREE.DataTexture(new Uint8Array(4), 1, 1), bytes: 0, transparent: true, opaque: false };
    }
    return { texture, bytes, transparent: false, opaque: alpha === 'opaque' };
  }

  private virtualReady(result: VirtualTileResult): ProducedPage {
    return { ...this.preparePage(virtualTexture(result.data, result.span), Math.round(result.span ** 2 * 16 / 3)), degraded: result.degradedTiles > 0,
      coarsened: result.matrix !== result.wantedMatrix, matrices: this.matrixReadback(result) };
  }
  private matrixReadback({ matrix, wantedMatrix, displayedMatrices }: VirtualTileResult): MatrixReadback {
    return { matrix, wantedMatrix, displayedMatrices };
  }
  private retryDue(e: Entry): boolean { return e.failures < 4 && performance.now() - e.failedAt > this.options.retryFailedMs * 2 ** (Math.min(e.failures, 5) - 1); }
  private request(id: string, pinned: boolean): void {
    const [sourceId, tileId] = id.split(':'), source = this.sources.find(s => s.index === Number(sourceId));
    if (!source?.manifest) return;
    const address = parseImageryAddress(tileId), controller = new AbortController();
    const entry: Entry = { source, id, address, state: 'loading', texture: null, transparent: false, opaque: false, uploadBlocked: false, bytes: 0, lastUsed: 0, lastWanted: this.frame, pinned, controller, failedAt: 0, failures: this.entries.get(id)?.failures ?? 0,
      degraded: false, limited: false, coarsened: false, refreshing: null, refreshes: 0, refreshedAt: 0, replacement: null };
    this.entries.set(id, entry); this.counters.requests++; source.info.requests++;
    const load = source.virtual
      ? source.virtual.produce(address, controller.signal).then(result => {
        entry.degraded = result.degradedTiles > 0; entry.coarsened = result.matrix !== result.wantedMatrix;
        entry.matrices = this.matrixReadback(result);
        return { texture: virtualTexture(result.data, result.span), bytes: Math.round(result.span * result.span * 4 * 4 / 3), downloadBytes: 0, decodeMs: 0 };
      })
      : this.loadTexture(new URL(imageryTileUri(source.manifest.uri, address), source.baseUrl).href, controller.signal);
    load.then(({ texture, bytes, downloadBytes, decodeMs = 0 }) => {
      if (this.disposed || this.entries.get(id) !== entry) { texture.dispose(); (texture.image as ImageBitmap | null)?.close?.(); return; }
      const span = source.manifest!.tileSize + 2 * source.manifest!.gutter;
      if (bytes > Math.round(span * span * 4 * 4 / 3)) {
        texture.dispose(); (texture.image as ImageBitmap | null)?.close?.(); throw new Error('Cube imagery texture exceeds its manifest reservation');
      }
      const page = this.preparePage(texture, bytes);
      entry.texture = page.texture; entry.transparent = page.transparent; entry.opaque = page.opaque;
      entry.state = 'ready'; entry.bytes = page.bytes; entry.controller = null; entry.refreshedAt = performance.now();
      this.counters.bytes += downloadBytes;
      this.counters.nativeDecodeMs += decodeMs;
    }).catch((error: unknown) => {
      if (this.entries.get(id) !== entry) return;
      if ((error as { name?: string })?.name === 'AbortError') { this.entries.delete(id); return; }
      entry.state = 'failed'; entry.failedAt = performance.now(); entry.failures++; entry.controller = null;
      // Beyond the read budget at every matrix: deterministic, so never retried and
      // reported as lower resolution (the ancestor stays), not as a failure.
      if ((error as { code?: string })?.code === 'source-budget') { entry.limited = true; entry.failures = Infinity; return; }
      this.counters.failures++; source.info.failedTiles++;
    });
  }
  private releaseTexture(e: Entry): void {
    e.refreshing?.abort(); e.refreshing = null;
    e.replacement?.texture.dispose(); e.replacement = null;
    this.pages?.forget(e.id);
    e.texture?.dispose(); (e.texture?.image as ImageBitmap | null)?.close?.(); e.texture = null;
  }
}
