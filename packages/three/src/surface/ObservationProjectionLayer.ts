import * as THREE from 'three';
import { rectilinearPaddingPx, type ImageProjection } from '@cosmolabe/core';
import { SURFACE_DRAPE_VERTEX, SURFACE_DRAPE_FADE } from '../geographic/SurfaceDrapeShader.js';
import { tileFade } from '../geographic/TileFade.js';
import {
  ProjectionResidency, projectionImageBytes, type ProjectionImage, type ProjectionImageSource, type ProjectionState,
  type ProjectionUnavailableReason, type ResidencyEntry, type ResidencyOptions,
} from './ProjectionResidency.js';

/**
 * Acquisition-time image projection onto physical surfaces (#150).
 *
 * Technique: per-surface lookup through the *acquisition* camera, drawn as a
 * second pass over the exact triangles the body already drew (the proxy
 * pattern of `SouthPolarRasterLayer` and geographic vectors). For each
 * fragment the shader takes its body-fixed position, transforms it with the
 * frozen camera → target pose, projects it through the calibrated intrinsics, and
 * keeps it only when it is
 *
 *  1. in front of the camera and on the detector (frustum rejection),
 *  2. facing the camera (backside / limb rejection, from the drawn triangle),
 *  3. the nearest surface along its pixel ray (self-occlusion): a depth map
 *     rendered once *from the acquisition camera* over the same surface meshes,
 *     in body-fixed coordinates, so it does not change with the replay clock.
 *
 * The image is unlit: it already holds acquisition-time illumination.
 *
 * One acquisition surface per projection: its depth map covers the base
 * surface (globe, terrain tiles, DSK or model) *outside* every site overlay's
 * coverage box, plus the site overlays' own tiles (camera-relative,
 * display-only high-resolution meshes, placed body-fixed here independently of
 * the overlay pass's origin). The main pass drapes the base surface and the
 * overlay pass drapes the site tiles, both against that same map, so a site
 * ridge hides base terrain beyond it and the coarse globe never hides a crater
 * floor below it. Camera-relative passes are a precision detail, not different
 * physical surfaces.
 *
 * The map is current only while its key — every occluder's geometry revision
 * (see `revisionKey`) and body-fixed placement, and the site boxes — matches
 * this frame's surface. A projection whose map is not current is not drawn
 * (`occlusion-pending`): a stale map could paint occluded ground or hide
 * visible ground. Out-of-date maps are re-rendered at most
 * `maxDepthRendersPerFrame` per frame across all bodies, least recently
 * refreshed first, so every projection makes progress under continuous LOD
 * changes; a surface that reverts to the mapped one needs no refresh.
 *
 * GPU memory: a projection holds an image texture and its depth map only while it
 * is being drawn; both are freed when it is not (hidden, outside its window or
 * view, evicted). GPU memory is therefore bounded by `maxDrawnProjections`;
 * decoded CPU images by the residency budget.
 *
 * What this is not: a scientific intersection. Control-point and footprint
 * checks use `controlPointResiduals` with a `PhysicalSurface`; the GPU depth
 * map is a display approximation whose resolution, bias and resident-geometry
 * coverage are reported, not certified.
 */

/** What the layer reads from a `BodyMesh`; structural, so tests can supply plain objects. */
export interface ProjectionSurfaceBody {
  readonly body: { readonly name: string; readonly geometryType?: string };
  readonly visible: boolean;
  readonly position: THREE.Vector3;
  bodyToWorldQuaternion(out: THREE.Quaternion): THREE.Quaternion;
  readonly bodyFixedFrame: string;
  readonly mesh: THREE.Object3D;
  readonly terrainTileGroup: THREE.Object3D | null;
  readonly modelContainer: THREE.Object3D | null;
  /**
   * Selected visual DSK geometry (streamed tiles, their committed fallback, or the visual proxy),
   * or the authoritative plates when nothing finer is resident. Proxy meshes carry `userData.dskProxy`.
   */
  getDskDepthMeshes(): THREE.Mesh[];
  getSurfaceOverlays(): readonly ProjectionSiteOverlay[];
}

/** What the layer reads from a `SurfaceTileOverlay`. */
export interface ProjectionSiteOverlay {
  /** Camera-relative root drawn in the overlay pass. */
  readonly group: THREE.Object3D;
  /** Site-local root: its local frame is the coverage box's (metres). */
  readonly tiles: { readonly group: THREE.Object3D };
  readonly coverage: { readonly min: readonly number[]; readonly max: readonly number[] };
}

export interface ProjectionSpec {
  readonly projection: ImageProjection;
  readonly image: ProjectionImageSource;
  readonly visible?: boolean;
  /** 0–1. Default 1. */
  readonly opacity?: number;
  /** Exempt from eviction while hidden. */
  readonly pinned?: boolean;
  /**
   * Simulation-clock window (ET) in which the historical image is shown.
   * Omitted bounds are open. Placement never depends on it.
   */
  readonly display?: { readonly startEt?: number; readonly endEt?: number };
  /**
   * Shown on the host's initiative rather than the user's, for an exposure with this recorded
   * shutter interval. Its display window then holds in every display mode, `all` included, and at
   * most `maxTransientDrawn` such projections load or draw at one clock time: those whose shutter
   * is open, then those nearest to it. Both are decided from the clock each frame.
   */
  readonly transient?: { readonly startEt: number; readonly endEt: number };
}

/** Why a projection did not draw this frame. */
export type ProjectionDisplay =
  | 'drawn' | 'hidden' | 'outside-display-window' | 'not-ready' | 'no-target-body'
  | 'frame-mismatch' | 'missing-surface' | 'outside-view' | 'draw-budget'
  /**
   * Not drawn: the only resident surface is a coarse visual placeholder (e.g. a deferred DSK's
   * simplified proxy), not geometry an acquisition can be registered against. Draws once a streamed
   * cut or the DSK itself is resident.
   */
  | 'placeholder-surface'
  /** In view, but its occlusion map is out of date and waits for the per-frame render budget. */
  | 'occlusion-pending'
  /**
   * Not drawn: its acquisition view holds more site overlays than one occlusion map composites
   * (`MAX_SITES`). Drawing the base surface alone could paint ground a site hides.
   */
  | 'unsupported-surface';

/** `dsk-proxy`: only a deferred DSK's visual placeholder is resident; nothing is drawn on it. */
export type ProjectionSurfaceKind = 'globe' | 'terrain' | 'dsk' | 'dsk-proxy' | 'mesh';

export interface ObservationProjectionStatus {
  readonly id: string;
  readonly target: string;
  readonly frame: string;
  readonly acquisitionEt: number;
  /** Epoch the target frame is evaluated at: the shutter epoch for `NONE`, less the light time otherwise. */
  readonly targetEpochEt: number;
  readonly provenance: ImageProjection['provenance'];
  readonly correction: ImageProjection['pose']['correction'];
  readonly poseSource: ImageProjection['pose']['source'];
  /** How an explicit pose was derived, as its record declares. */
  readonly derivation?: string;
  readonly state: ProjectionState;
  readonly reason?: ProjectionUnavailableReason;
  readonly message?: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly pinned: boolean;
  /** See `ProjectionSpec.transient`. */
  readonly transient: boolean;
  readonly display: ProjectionDisplay;
  /** Simulation-clock window it is shown in; no bounds = shown at any time. */
  readonly displayWindow: { readonly startEt?: number; readonly endEt?: number };
  readonly surface: ProjectionSurfaceKind | null;
  /**
   * `resident-geometry`: occlusion uses the streamed surface meshes (terrain tiles, site overlays or
   * a DSK's streamed visual cut) resident when the map was drawn (off-screen occluders may be coarse or absent).
   * `unsupported`: more site overlays in the acquisition view than the
   * composite map handles; nothing is drawn (`display: unsupported-surface`).
   */
  readonly occlusion: 'depth-map' | 'resident-geometry' | 'pending' | 'unsupported';
  /** Decoded image held by residency (CPU). */
  readonly imageBytes: number;
  /** GPU image texture, with mips; 0 when not being drawn. */
  readonly textureBytes: number;
  /** GPU depth maps (colour + depth attachments); 0 when not being drawn. */
  readonly depthBytes: number;
}

export interface ObservationProjectionMetrics {
  projections: number;
  /** Decoded images (CPU), bounded by `maxResidentBytes`. */
  residentImageBytes: number;
  /** GPU image textures and depth maps, bounded by `maxDrawnProjections`. */
  textureBytes: number;
  depthBytes: number;
  gpuTextures: number;
  depthTargets: number;
  /** Proxy draws this frame across passes. */
  drawCalls: number;
  /** Depth-map renders this frame. */
  depthRenders: number;
  /** Depth-map renders since creation. */
  depthRendersTotal: number;
}

export interface ObservationProjectionOptions extends ResidencyOptions {
  /** Longest side of a depth map, texels. Default 1024. */
  maxDepthSize?: number;
  /** Most projections drawn in one frame. Default 8. */
  maxDrawnProjections?: number;
  /** Most transient projections (`ProjectionSpec.transient`) loaded for display or drawn at once. Default 3. */
  maxTransientDrawn?: number;
  /** Most depth maps re-rendered in one frame. Default 4. */
  maxDepthRendersPerFrame?: number;
  /**
   * Least cosine of the emission angle (drawn surface normal vs. the direction to the acquisition
   * camera) a receiver needs to be drawn; one image pixel covers 1/cosine times its nadir footprint
   * along the slope. Grazing receivers are left to the surface beneath. Default 0.25 (≈ 75.5°, 4×).
   */
  minAcquisitionFacing?: number;
  /** Frame equivalence; defaults to case-insensitive name equality. */
  sameFrame?: (a: string, b: string) => boolean;
}

interface DepthMap {
  target: THREE.WebGLRenderTarget;
  /** Revision of the acquisition surface it was rendered from; current only while it matches. */
  key: string;
  nearFar: [number, number];
}

interface Gpu {
  texture: THREE.Texture | null;
  generation: number;
  /** One composite acquisition-surface map, shared by the main and site-overlay passes. */
  depth: DepthMap | null;
  /** Frame of the last depth render, for least-recently-refreshed-first scheduling. */
  depthFrame: number;
  drape: THREE.ShaderMaterial;
  /** The drape for the model pass: standard depth, sharing `drape`'s uniforms. Created on first use. */
  drapeModel: THREE.ShaderMaterial | null;
  depthMaterial: THREE.ShaderMaterial;
}

interface Item {
  entry: ResidencyEntry;
  /** Enabled by the host; residency `active` also requires the display window. */
  visible: boolean;
  opacity: number;
  display: { startEt?: number; endEt?: number };
  transient: { startEt: number; endEt: number } | null;
  gpu: Gpu;
  /** Passed this frame's precheck: may draw in either pass. */
  eligible: boolean;
  /** Art-model triangles to drape in this frame's model pass, with the viewer anchor. */
  modelDraws: { draws: Proxy[]; anchor: THREE.Vector3 } | null;
  lastDisplay: ProjectionDisplay;
  lastSurface: ProjectionSurfaceKind | null;
  occlusion: ObservationProjectionStatus['occlusion'];
  /** Its map matched this frame's acquisition surface (set in the main pass, read by the overlay pass). */
  mapCurrent: boolean;
}

interface Proxy {
  mesh: THREE.Mesh;
  depthMesh: THREE.Mesh;
  source: THREE.Mesh;
  sourceGeometry: THREE.BufferGeometry;
  /** Body-fixed km from the mesh's local coordinates (the drawn transform, scale removed). */
  localToBody: THREE.Matrix4;
  /** Body-fixed bounding sphere, for frustum rejection and depth range. */
  sphere: THREE.Sphere;
  seen: boolean;
  /** Terrain tile: only the first geometry group (ground) is surface. */
  groundOnly: boolean;
  /** Position-attribute version the bounds were computed at. */
  boundsVersion: number;
  /**
   * Art model (layer 1 only): the renderer draws it in its separate model pass, after a depth clear and
   * with standard (not logarithmic) depth, so its drape must be drawn there too (`renderModels`).
   */
  modelPass: boolean;
}

/** An occluder in a depth render; `clip` drops its fragments inside site coverage boxes. */
interface Occluder { proxy: Proxy; clip: boolean }
interface Site { bodyToSite: THREE.Matrix4; min: THREE.Vector3; max: THREE.Vector3 }
interface SiteOccluders { site: Site; sphere: THREE.Sphere; draws: Proxy[] }
interface Plan {
  item: Item;
  /** Viewer position in body-fixed km. */
  anchor: THREE.Vector3;
  /** Base-surface meshes to drape in the main pass (art models are deferred to `renderModels`). */
  inView: Proxy[];
  occluders: Occluder[];
  sites: Site[];
  key: string;
  occlusion: ObservationProjectionStatus['occlusion'];
}

/** Site overlays per body the overlay-pass occlusion can composite. */
const MAX_SITES = 4;

const DEPTH_VERTEX = /* glsl */`
  #include <common>
  uniform mat4 projLocalToCamera;
  uniform vec4 projIntrinsics;
  uniform vec2 projSize;
  uniform vec2 projPadding;
  uniform vec3 vectorDisplacement;
  uniform sampler2D vectorDisplacementMap;
  uniform mat3 vectorDisplacementTransform;
  uniform mat4 projLocalToSite[${MAX_SITES}];
  varying float projDepthKm;
  varying vec3 projSitePos[${MAX_SITES}];
  void main() {
    #include <begin_vertex>
    if (vectorDisplacement.x > 0.5) {
      vec2 mapUv = (vectorDisplacementTransform * vec3(uv, 1.0)).xy;
      transformed += normalize(normal) * (texture2D(vectorDisplacementMap, mapUv).x * vectorDisplacement.y + vectorDisplacement.z);
    }
    vec4 q = projLocalToCamera * vec4(transformed, 1.0);
    projDepthKm = q.z;
    for (int i = 0; i < ${MAX_SITES}; i++) projSitePos[i] = (projLocalToSite[i] * vec4(transformed, 1.0)).xyz;
    // A rectilinear depth map preserves straight triangles and perspective-correct depth.
    vec2 s = projIntrinsics.xy * q.xy + (projIntrinsics.zw + projPadding) * q.z;
    gl_Position = vec4(2.0 * s / (projSize + 2.0 * projPadding) - q.z, 0.0, q.z);
  }
`;

const DEPTH_FRAGMENT = /* glsl */`
  #include <common>
  #include <packing>
  uniform vec2 projNearFar;
  uniform int projSiteCount;
  uniform vec3 projSiteMin[${MAX_SITES}];
  uniform vec3 projSiteMax[${MAX_SITES}];
  varying float projDepthKm;
  varying vec3 projSitePos[${MAX_SITES}];
  void main() {
    // Globe ground inside a site's coverage is not the displayed surface there.
    for (int i = 0; i < ${MAX_SITES}; i++) {
      if (i >= projSiteCount) break;
      if (all(greaterThanEqual(projSitePos[i], projSiteMin[i])) && all(lessThanEqual(projSitePos[i], projSiteMax[i]))) discard;
    }
    // Linear, perspective-correct depth in both the depth test and the stored value.
    float d = clamp((projDepthKm - projNearFar.x) / (projNearFar.y - projNearFar.x), 0.0, 0.999999);
    gl_FragDepth = d;
    gl_FragColor = packDepthToRGBA(d);
  }
`;

const DRAPE_FRAGMENT = /* glsl */`
  #include <common>
  #include <packing>
  #include <logdepthbuf_pars_fragment>
  uniform sampler2D projImage;
  uniform sampler2D projDepth;
  uniform mat3 projBodyToCamera;
  uniform vec3 projAnchorInCamera;
  uniform vec4 projIntrinsics;
  uniform vec2 projSize;
  uniform vec2 projPadding;
  uniform float projRadialK1;
  uniform vec2 projNearFar;
  uniform float projTexelAngle;
  uniform float projMinFacing;
  uniform float projOpacity;
  uniform vec4 projOutline;
  uniform float vectorFadeIn, vectorFadeOut;
  varying vec3 vectorOffset;
  varying vec3 vectorNormal;
  ${SURFACE_DRAPE_FADE}
  void main() {
    vec3 offset = vectorOffset;
    // The drawn triangle's normal, oriented toward the viewer (the anchor is the viewer).
    vec3 n = cross(dFdx(offset), dFdy(offset));
    if (vectorFadedOut()) discard;
    if (dot(n, -offset) < 0.0) n = -n;
    // Camera-frame position: rotation of a small offset plus a CPU double-precision term.
    vec3 q = projBodyToCamera * offset + projAnchorInCamera;
    if (q.z <= 0.0) discard;
    vec2 ideal = q.xy / q.z;
    vec2 idealPixel = projIntrinsics.xy * ideal + projIntrinsics.zw;
    vec2 depthUv = (idealPixel + projPadding) / (projSize + 2.0 * projPadding);
    vec2 pix = idealPixel;
    if (projRadialK1 > 0.0) {
      if (any(lessThan(depthUv, vec2(0.0))) || any(greaterThan(depthUv, vec2(1.0)))) discard;
      float a = projRadialK1 * dot(ideal, ideal);
      float scale = 1.0;
      // Same monotone radial inverse as cameraDirectionToPixel, inside the padded frustum.
      for (int i = 0; i < 5; i++) {
        float aScaleSq = a * scale * scale;
        scale -= (scale * (1.0 + aScaleSq) - 1.0) / (1.0 + 3.0 * aScaleSq);
      }
      pix = projIntrinsics.xy * ideal * scale + projIntrinsics.zw;
    }
    if (any(lessThan(pix, vec2(0.0))) || any(greaterThan(pix, projSize))) discard;
    vec3 toCamera = -normalize(q);
    float facing = dot(normalize(projBodyToCamera * n), toCamera);
    if (facing <= 0.0) discard;
    // Too grazing from the acquisition camera to be sampled: the surface beneath shows, faded in over
    // a short band. Judged on the mesh's interpolated normal where it has one, so the boundary follows
    // the surface's shape rather than breaking up triangle by triangle.
    vec3 smoothN = dot(vectorNormal, vectorNormal) > 1e-12 ? normalize(vectorNormal) : normalize(n);
    if (dot(smoothN, n) < 0.0) smoothN = -smoothN;
    float sampled = 1.0;
    if (projMinFacing > 0.0) {
      float gateFacing = dot(projBodyToCamera * smoothN, toCamera);
      if (gateFacing <= projMinFacing) discard;
      sampled = smoothstep(projMinFacing, projMinFacing + 0.1, gateFacing);
    }
    vec2 uv = pix / projSize;
    float stored = unpackRGBAToDepth(texture2D(projDepth, depthUv));
    float range = projNearFar.y - projNearFar.x;
    float mapped = projNearFar.x + stored * range;
    // One depth texel's extent along the slope, plus packing precision.
    float slope = min(sqrt(max(1.0 - facing * facing, 0.0)) / max(facing, 1e-3), 50.0);
    float bias = q.z * projTexelAngle * (1.0 + slope) + range * 4.0 / 16777216.0;
    if (q.z > mapped + bias) discard;
    vec4 color = texture2D(projImage, uv);
    float alpha = color.a * projOpacity * sampled;
    // Outline pass (highlight): only the detector's edge, about two screen pixels wide, where the
    // image is drawn; drawn after every image, so the composed images are unchanged.
    if (projOutline.a > 0.0) {
      vec2 edge = min(pix, projSize - pix) / max(fwidth(pix), vec2(1e-6));
      if (min(edge.x, edge.y) >= 2.0) discard;
      color.rgb = projOutline.rgb; alpha = projOutline.a;
    }
    if (alpha <= 0.0) discard;
    #include <logdepthbuf_fragment>
    #if defined(USE_LOGARITHMIC_DEPTH_BUFFER) && !defined(PROJ_MODEL_PASS)
      gl_FragDepth = max(0.0, gl_FragDepth - 1.0 / 16777216.0);
    #endif
    gl_FragColor = vec4(color.rgb, alpha);
    #include <colorspace_fragment>
  }
`;

const drapeUniforms = () => ({
  projImage: { value: null as THREE.Texture | null },
  projDepth: { value: null as THREE.Texture | null },
  projBodyToCamera: { value: new THREE.Matrix3() },
  projAnchorInCamera: { value: new THREE.Vector3() },
  projIntrinsics: { value: new THREE.Vector4() },
  projSize: { value: new THREE.Vector2() },
  projPadding: { value: new THREE.Vector2() },
  projRadialK1: { value: 0 },
  projNearFar: { value: new THREE.Vector2(0, 1) },
  projTexelAngle: { value: 0 },
  projMinFacing: { value: 0 },
  projOpacity: { value: 1 },
  projOutline: { value: new THREE.Vector4(0, 0, 0, 0) },
  vectorAnchor: { value: new THREE.Vector3() },
  vectorLocalToAnchor: { value: new THREE.Matrix4() },
  vectorDisplacement: { value: new THREE.Vector3() },
  vectorDisplacementMap: { value: null as THREE.Texture | null },
  vectorDisplacementTransform: { value: new THREE.Matrix3() },
  vectorFadeIn: { value: 1 },
  vectorFadeOut: { value: 0 },
});

const depthUniforms = () => ({
  projLocalToCamera: { value: new THREE.Matrix4() },
  projIntrinsics: { value: new THREE.Vector4() },
  projSize: { value: new THREE.Vector2() },
  projPadding: { value: new THREE.Vector2() },
  projNearFar: { value: new THREE.Vector2(0, 1) },
  vectorDisplacement: { value: new THREE.Vector3() },
  vectorDisplacementMap: { value: null as THREE.Texture | null },
  vectorDisplacementTransform: { value: new THREE.Matrix3() },
  projLocalToSite: { value: Array.from({ length: MAX_SITES }, () => new THREE.Matrix4()) },
  projSiteCount: { value: 0 },
  projSiteMin: { value: Array.from({ length: MAX_SITES }, () => new THREE.Vector3()) },
  projSiteMax: { value: Array.from({ length: MAX_SITES }, () => new THREE.Vector3()) },
});

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function sourceMaterial(mesh: THREE.Mesh): THREE.MeshStandardMaterial {
  return (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
}

function copyDisplacement(uniforms: Record<string, THREE.IUniform>, source: THREE.Mesh): void {
  const material = sourceMaterial(source);
  const map = material.displacementMap;
  uniforms.vectorDisplacement.value.set(map ? 1 : 0, material.displacementScale ?? 0, material.displacementBias ?? 0);
  uniforms.vectorDisplacementMap.value = map ?? null;
  if (map) {
    if (map.matrixAutoUpdate) map.updateMatrix();
    uniforms.vectorDisplacementTransform.value.copy(map.matrix);
  }
}

/** Version of an attribute's data; interleaved attributes carry it on their buffer. */
function attributeVersion(attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined): number {
  if (!attribute) return -1;
  return 'isInterleavedBufferAttribute' in attribute && attribute.isInterleavedBufferAttribute
    ? (attribute as THREE.InterleavedBufferAttribute).data.version : (attribute as THREE.BufferAttribute).version;
}

function isDrawable(mesh: THREE.Mesh): boolean {
  if (!mesh.isMesh || !(mesh.geometry instanceof THREE.BufferGeometry) || !mesh.geometry.getAttribute('position')) return false;
  // A surface whose material is hidden is not the displayed surface (e.g. the coarse DSK under streamed tiles).
  const material = mesh.material;
  return Array.isArray(material) ? material.some(m => m.visible) : material.visible;
}

/** Everything in a source mesh's material that moves its displaced surface, including the map's UV transform. */
function displacementKey(source: THREE.Mesh): string {
  const material = sourceMaterial(source);
  const map = material.displacementMap;
  if (!map) return '-';
  if (map.matrixAutoUpdate) map.updateMatrix();
  return `${map.uuid}@${map.version}*${material.displacementScale}+${material.displacementBias}[${map.matrix.elements.map(round6).join(',')}]`;
}

/**
 * Geometry revision contract: a surface changes through a new geometry or material (identity), or an
 * in-place edit that bumps an attribute/index version (`needsUpdate`, which three.js needs to upload it
 * anyway), a ground-group change, or a displacement map, its version, UV transform, scale or bias.
 */
function revisionKey(proxy: Proxy): string {
  const g = proxy.source.geometry;
  const v = (name: string) => attributeVersion(g.getAttribute(name));
  const ground = proxy.groundOnly ? g.groups[0] : undefined;
  return `${g.uuid}.${v('position')}.${v('normal')}.${v('uv')}.${g.index?.version ?? -1}` +
    `${ground ? `[${ground.start}+${ground.count}]` : ''}:${displacementKey(proxy.source)}`;
}


/** Frozen-pose matrices, double precision on the CPU. */
function poseMatrices(projection: ImageProjection): { bodyToCamera: THREE.Matrix3; bodyToCamera4: THREE.Matrix4; position: THREE.Vector3 } {
  const m = projection.cameraToTargetMatrix; // row-major camera → body
  // Transpose (body → camera), as THREE's column-major `set` takes row-major arguments.
  const bodyToCamera = new THREE.Matrix3().set(m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]);
  const [x, y, z] = projection.pose.positionKm;
  const position = new THREE.Vector3(x, y, z);
  const t = position.clone().applyMatrix3(bodyToCamera).negate();
  const bodyToCamera4 = new THREE.Matrix4().set(
    m[0], m[3], m[6], t.x,
    m[1], m[4], m[7], t.y,
    m[2], m[5], m[8], t.z,
    0, 0, 0, 1,
  );
  return { bodyToCamera, bodyToCamera4, position };
}

/** Whether a body-fixed sphere can reach the detector at all. */
function sphereInView(projection: ImageProjection, sphere: THREE.Sphere, bodyToCamera4: THREE.Matrix4): boolean {
  const c = sphere.center.clone().applyMatrix4(bodyToCamera4);
  const r = sphere.radius;
  if (c.z + r <= 0) return false;
  if (c.length() <= r) return true;
  const { focalLengthPx: [fx, fy], principalPointPx: [cx, cy], widthPx, heightPx } = projection.camera;
  const [padX, padY] = rectilinearPaddingPx(projection.camera);
  // Tangent half-planes of the image rectangle; a sphere wholly outside any one is out of view.
  const planes: [number, number, number][] = [
    [fx, 0, cx + padX], [-fx, 0, widthPx - cx + padX], [0, fy, cy + padY], [0, -fy, heightPx - cy + padY],
  ];
  for (const [a, b, d] of planes) {
    const n = new THREE.Vector3(a, b, d);
    const len = n.length();
    if (n.dot(c) / len < -r) return false;
  }
  return true;
}

export class ObservationProjectionLayer {
  readonly residency: ProjectionResidency;
  private readonly items = new Map<string, Item>();
  private readonly proxies = new Map<THREE.Mesh, Proxy>();
  private readonly scene = new THREE.Scene();
  private readonly depthScene = new THREE.Scene();
  private readonly maxDepthSize: number;
  private readonly maxDrawn: number;
  private readonly maxDepthRenders: number;
  private readonly maxTransient: number;
  /** Transient projections that may show at this clock time. */
  private admitted = new Set<string>();
  private readonly sameFrame: (a: string, b: string) => boolean;
  /** See `ObservationProjectionOptions.minAcquisitionFacing`; 0 draws every front-facing receiver. */
  minAcquisitionFacing: number;
  /** A projection whose detector edge is outlined where it is drawn (a selection cue), or null. */
  highlighted: string | null = null;
  /** The observation footprints' selection highlight colour. */
  readonly highlightColor = new THREE.Color(0xffe8a6);
  private et = 0;
  private displayMode: 'off' | 'auto' | 'all' = 'auto';
  private frame = 0;
  private drawCalls = 0;
  private depthRenders = 0;
  private depthRendersTotal = 0;
  /** Projections given a draw slot this frame (they keep their GPU resources). */
  private readonly usedThisFrame = new Set<string>();
  private readonly drawnThisFrame = new Set<string>();
  /** Main-pass surface per body, reused as the overlay pass's out-of-site occluders. */
  private readonly mainDraws = new Map<ProjectionSurfaceBody, Proxy[]>();
  /** Called when a status changes outside a frame (a load finished, an eviction). */
  onStatusChange: (id: string) => void = () => {};

  constructor(private readonly scaleFactor: number, options: ObservationProjectionOptions = {}) {
    this.residency = new ProjectionResidency(options);
    this.residency.onChange = (id) => {
      const item = this.items.get(id);
      // Evicted, failed or reloading: the GPU copy goes with the decoded image.
      if (item && item.entry.state !== 'ready') this.freeGpu(item);
      this.onStatusChange(id);
    };
    this.maxDepthSize = options.maxDepthSize ?? 1024;
    this.maxDrawn = options.maxDrawnProjections ?? 8;
    this.maxDepthRenders = options.maxDepthRendersPerFrame ?? 4;
    this.maxTransient = options.maxTransientDrawn ?? 3;
    this.sameFrame = options.sameFrame ?? ((a, b) => a.toUpperCase() === b.toUpperCase());
    this.minAcquisitionFacing = options.minAcquisitionFacing ?? 0.25;
    if (!(this.maxDepthSize >= 16) || !(this.maxDrawn >= 1) || !(this.maxDepthRenders >= 1)) throw new Error('Invalid projection layer budgets');
  }

  // ── Public, instance-bound control ─────────────────────────────────────────

  add(spec: ProjectionSpec): ObservationProjectionStatus {
    const opacity = spec.opacity ?? 1;
    if (!(opacity >= 0 && opacity <= 1)) throw new Error('Projection opacity must be within [0, 1]');
    this.checkWindow(spec.display);
    const visible = spec.visible ?? true;
    const display = { ...spec.display };
    const transient = spec.transient ? { ...spec.transient } : null;
    // A transient one waits for admission below.
    const active = !transient && visible && this.displayMode !== 'off' && this.inWindow({ display, transient });
    const entry = this.residency.add(spec.projection, spec.image, { active, pinned: spec.pinned });
    const gpu: Gpu = {
      texture: null, generation: -1, depth: null, depthFrame: -1,
      drape: new THREE.ShaderMaterial({
        uniforms: drapeUniforms(), vertexShader: SURFACE_DRAPE_VERTEX, fragmentShader: DRAPE_FRAGMENT,
        transparent: true, depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, side: THREE.FrontSide,
      }),
      drapeModel: null,
      depthMaterial: new THREE.ShaderMaterial({
        uniforms: depthUniforms(), vertexShader: DEPTH_VERTEX, fragmentShader: DEPTH_FRAGMENT,
        side: THREE.DoubleSide, depthTest: true, depthWrite: true,
      }),
    };
    this.items.set(spec.projection.id, {
      entry, visible, opacity, display, transient, gpu, eligible: false, modelDraws: null, lastDisplay: 'not-ready', lastSurface: null, occlusion: 'pending',
      mapCurrent: false,
    });
    if (transient) this.sync();
    return this.status(spec.projection.id)!;
  }

  /** Remove: cancels an in-flight load, frees the texture and depth maps. */
  remove(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    this.items.delete(id);
    this.residency.remove(id);
    this.freeGpu(item);
    item.gpu.drape.dispose();
    item.gpu.drapeModel?.dispose();
    item.gpu.depthMaterial.dispose();
    if (!this.items.size) this.dropAllProxies();
    if (item.transient) this.sync();
    return true;
  }

  /** Replace a projection (a corrected record): the old drape and its loads go; nothing is reused. */
  replace(spec: ProjectionSpec): ObservationProjectionStatus {
    this.remove(spec.projection.id);
    return this.add(spec);
  }

  setVisible(id: string, visible: boolean): void {
    this.require(id).visible = visible;
    this.sync();
  }
  setPinned(id: string, pinned: boolean): void { this.require(id); this.residency.setPinned(id, pinned); }
  setOpacity(id: string, opacity: number): void {
    if (!(opacity >= 0 && opacity <= 1)) throw new Error('Projection opacity must be within [0, 1]');
    this.require(id).opacity = opacity;
  }
  setDisplayWindow(id: string, display: { startEt?: number; endEt?: number } | null): void {
    this.checkWindow(display ?? undefined);
    this.require(id).display = { ...display };
    this.sync();
  }
  /** Make a projection transient, or (null) the user's: an ordinary, persistent one. */
  setTransient(id: string, shutter: { startEt: number; endEt: number } | null): void {
    this.require(id).transient = shutter ? { ...shutter } : null;
    this.sync();
  }

  /** The simulation clock: decides only whether each historical image is shown (and so loaded). */
  setDisplayMode(mode: 'off' | 'auto' | 'all'): void {
    this.displayMode = mode;
    this.sync();
  }

  setTime(et: number): void {
    this.et = et;
    this.sync();
  }

  ids(): string[] { return [...this.items.keys()]; }

  status(id: string): ObservationProjectionStatus | null {
    const item = this.items.get(id);
    if (!item) return null;
    const { entry, gpu } = item;
    const p = entry.projection;
    return {
      id, target: p.pose.target, frame: p.pose.frame, acquisitionEt: p.pose.acquisitionEt, targetEpochEt: p.pose.targetEpochEt,
      provenance: p.provenance, correction: p.pose.correction, poseSource: p.pose.source,
      ...(p.pose.derivation ? { derivation: p.pose.derivation } : {}),
      state: entry.state, ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.message ? { message: entry.message } : {}),
      visible: item.visible, opacity: item.opacity, pinned: entry.pinned, transient: !!item.transient,
      display: this.gate(id, item) ?? item.lastDisplay,
      displayWindow: { ...item.display },
      surface: item.lastSurface, occlusion: item.occlusion,
      imageBytes: entry.bytes, textureBytes: textureBytes(gpu), depthBytes: depthBytes(gpu),
    };
  }

  /** Where a projection's image is loaded from; null when the host supplied the image itself. */
  imageUrl(id: string): string | null {
    const image = this.items.get(id)?.entry.source;
    return image?.kind === 'url' ? image.url : null;
  }

  statuses(): ObservationProjectionStatus[] { return this.ids().map(id => this.status(id)!); }

  get metrics(): ObservationProjectionMetrics {
    let tex = 0, depth = 0, gpuTextures = 0, depthTargets = 0;
    for (const { gpu } of this.items.values()) {
      tex += textureBytes(gpu); depth += depthBytes(gpu);
      if (gpu.texture) gpuTextures++;
      depthTargets += gpu.depth ? 1 : 0;
    }
    return {
      projections: this.items.size, residentImageBytes: this.residency.residentBytes, textureBytes: tex, depthBytes: depth,
      gpuTextures, depthTargets, drawCalls: this.drawCalls, depthRenders: this.depthRenders, depthRendersTotal: this.depthRendersTotal,
    };
  }

  // ── Frame ──────────────────────────────────────────────────────────────────

  begin(): void {
    this.frame++;
    this.drawCalls = 0;
    this.depthRenders = 0;
    this.usedThisFrame.clear();
    this.drawnThisFrame.clear();
    this.mainDraws.clear();
    for (const proxy of this.proxies.values()) proxy.seen = false;
  }

  /**
   * Draw with the same camera/depth state as the surface pass. `overlays`
   * draws over camera-relative site tiles, whose scene origin is `origin`.
   */
  render(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bodies: Iterable<ProjectionSurfaceBody>, overlays = false, origin = new THREE.Vector3()): void {
    this.renderSurfaces(renderer, camera, bodies, overlays, origin, false);
  }

  renderInstrument(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bodies: Iterable<ProjectionSurfaceBody>): void {
    this.renderSurfaces(renderer, camera, bodies, false, new THREE.Vector3(), true);
  }

  /** The instrument's drape on mission-site tiles, in the tile pass (after `renderInstrument`), inside its viewport. */
  renderInstrumentOverlay(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bodies: Iterable<ProjectionSurfaceBody>, origin: THREE.Vector3): void {
    this.renderSurfaces(renderer, camera, bodies, true, origin, true);
  }

  private renderSurfaces(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bodies: Iterable<ProjectionSurfaceBody>,
    overlays: boolean, origin: THREE.Vector3, instrument: boolean): void {
    if (!this.items.size) return;
    const byName = new Map<string, ProjectionSurfaceBody>();
    for (const b of bodies) byName.set(b.body.name.toUpperCase(), b);
    const wanted = new Map<ProjectionSurfaceBody, Item[]>();
    for (const item of this.items.values()) {
      if (!overlays) {
        item.lastSurface = null;
        item.mapCurrent = false;
        item.modelDraws = null;
        if (item.occlusion === 'unsupported') item.occlusion = 'pending'; // re-decided this frame
        const blocked = this.precheck(item, byName);
        item.eligible = !blocked;
        item.lastDisplay = blocked ?? 'not-ready';
      }
      if (!item.eligible) continue;
      const bm = byName.get(item.entry.projection.pose.target.toUpperCase())!;
      const list = wanted.get(bm) ?? [];
      list.push(item);
      wanted.set(bm, list);
    }
    if (overlays) this.renderOverlay(renderer, camera, wanted, origin, instrument);
    else this.renderMain(renderer, camera, wanted, instrument);
  }

  /**
   * Model pass: drape art models (imported shape models on layer 1) that the renderer draws after a
   * depth clear with standard depth and its own near/far. Call with that pass's camera, after the
   * models are drawn. Uses the map the main pass made current this frame.
   */
  renderModels(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    let outline: (() => void) | null = null;
    for (const item of this.items.values()) {
      const pending = item.modelDraws;
      item.modelDraws = null;
      if (!pending || !item.mapCurrent || !this.usedThisFrame.has(item.entry.projection.id)) continue;
      if (this.drawDrape(renderer, camera, item, pending.draws, pending.anchor, THREE.FrontSide, true)) {
        item.lastDisplay = 'drawn';
        this.drawnThisFrame.add(item.entry.projection.id);
        if (item.entry.projection.id === this.highlighted) outline = () => this.drawDrape(renderer, camera, item, pending.draws, pending.anchor, THREE.FrontSide, true, true);
      }
    }
    outline?.();
  }

  end(): void {
    for (const item of this.items.values()) {
      // Art models planned but no model pass ran (the renderer drew no models this frame).
      if (item.modelDraws && item.lastDisplay === 'not-ready') item.lastDisplay = 'outside-view';
      item.modelDraws = null;
    }
    for (const [source, proxy] of this.proxies) if (!proxy.seen) this.dropProxy(source, proxy);
    for (const id of this.drawnThisFrame) this.residency.touch(id);
    // Not drawing it: free its GPU copy (re-uploaded when it draws again).
    for (const [id, item] of this.items) if (!this.usedThisFrame.has(id)) this.freeGpu(item);
  }

  dispose(): void {
    for (const id of this.ids()) this.remove(id);
    this.residency.dispose();
    this.dropAllProxies();
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private inWindow({ display, transient }: Pick<Item, 'display' | 'transient'>): boolean {
    return (this.displayMode === 'all' && !transient) ||
      !((display.startEt !== undefined && this.et < display.startEt) || (display.endEt !== undefined && this.et > display.endEt));
  }

  /** Why the clock, the user or the transient limit keeps an item off screen, whatever its pixels or surface; else null. */
  private gate(id: string, item: Item): ProjectionDisplay | null {
    if (!item.visible || this.displayMode === 'off') return 'hidden';
    if (!this.inWindow(item)) return 'outside-display-window';
    return item.transient && !this.admitted.has(id) ? 'draw-budget' : null;
  }

  /** Re-decide which projections are wanted on screen, transient ones within their limit. */
  private sync(): void {
    const away = ({ startEt, endEt }: { startEt: number; endEt: number }) => Math.max(0, startEt - this.et, this.et - endEt);
    this.admitted = new Set([...this.items].filter(([, item]) => item.transient && item.visible && this.displayMode !== 'off' && this.inWindow(item) &&
      // A failed image draws nothing, so it holds no place. One refused for memory still waits for it.
      (item.entry.state !== 'unavailable' || item.entry.reason === 'budget'))
      .sort(([a, x], [b, y]) => away(x.transient!) - away(y.transient!) || y.transient!.startEt - x.transient!.startEt || (a < b ? -1 : 1))
      .slice(0, this.maxTransient).map(([id]) => id));
    // Those leaving first, so their memory can serve those arriving.
    for (const [id, item] of this.items) if (this.gate(id, item)) this.residency.setActive(id, false);
    for (const [id, item] of this.items) if (!this.gate(id, item)) this.residency.setActive(id, true);
  }

  /** Why an item cannot draw this frame, or null when it may. */
  private precheck(item: Item, byName: Map<string, ProjectionSurfaceBody>): ProjectionDisplay | null {
    const { entry } = item;
    const gate = this.gate(entry.projection.id, item);
    if (gate) return gate;
    if (entry.state !== 'ready') return 'not-ready';
    const bm = byName.get(entry.projection.pose.target.toUpperCase());
    if (!bm || !bm.visible) return 'no-target-body';
    if (!this.sameFrame(entry.projection.pose.frame, bm.bodyFixedFrame)) return 'frame-mismatch';
    return null;
  }

  /** Roots to drape in a pass. `groundOnly`: terrain tiles whose later geometry groups are skirts/caps. */
  private surfaceRoots(bm: ProjectionSurfaceBody): { roots: { object: THREE.Object3D; groundOnly: boolean }[]; kind: ProjectionSurfaceKind | null } {
    if (bm.body.geometryType === 'Globe') {
      const terrain = bm.terrainTileGroup;
      let tiles = false;
      terrain?.traverseVisible(o => { if ((o as THREE.Mesh).isMesh) tiles = true; });
      const roots = [{ object: bm.mesh, groundOnly: false }];
      if (terrain) roots.push({ object: terrain, groundOnly: true });
      return { roots, kind: tiles ? 'terrain' : 'globe' };
    }
    // The same selected visual cut the renderer draws and shadows; physical queries stay on getDskMeshes.
    const dsk = bm.getDskDepthMeshes();
    if (dsk.some(mesh => mesh.userData.dskProxy)) return { roots: [], kind: 'dsk-proxy' };
    if (dsk.length) return { roots: dsk.map(object => ({ object, groundOnly: false })), kind: 'dsk' };
    return { roots: bm.modelContainer ? [{ object: bm.modelContainer, groundOnly: false }] : [], kind: bm.modelContainer ? 'mesh' : null };
  }

  /** Collect a root's drawable meshes as proxies, body-fixed via `toBody` (drawn transform). */
  private collect(roots: { object: THREE.Object3D; groundOnly: boolean }[], toBody: THREE.Matrix4): Proxy[] {
    const draws: Proxy[] = [];
    for (const { object: root, groundOnly } of roots) {
      root.updateWorldMatrix(true, true);
      root.traverseVisible(object => {
        const mesh = object as THREE.Mesh;
        if (!isDrawable(mesh)) return;
        const proxy = this.proxyFor(mesh, groundOnly);
        // Art models live on layer 1 only (BodyMesh); DSKs and every other surface share layer 0.
        proxy.modelPass = !mesh.layers.isEnabled(0) && mesh.layers.isEnabled(1);
        proxy.localToBody.multiplyMatrices(toBody, mesh.matrixWorld);
        this.placeProxy(proxy);
        proxy.mesh.matrix.copy(mesh.matrixWorld);
        proxy.mesh.matrixWorld.copy(mesh.matrixWorld);
        draws.push(proxy);
      });
    }
    return draws;
  }

  /** Refresh a proxy's revision-dependent state after its `localToBody` is set. */
  private placeProxy(proxy: Proxy): void {
    proxy.seen = true;
    const geometry = proxy.source.geometry;
    const version = attributeVersion(geometry.getAttribute('position'));
    // In-place edits bump the attribute version (three.js's own upload contract): re-derive bounds.
    if (!geometry.boundingSphere || proxy.boundsVersion !== version) {
      geometry.computeBoundingSphere();
      proxy.boundsVersion = version;
    }
    if (proxy.groundOnly) {
      const ground = geometry.groups[0];
      proxy.mesh.geometry.setDrawRange(ground?.start ?? 0, ground?.count ?? Infinity);
    }
    proxy.sphere.copy(geometry.boundingSphere!).applyMatrix4(proxy.localToBody);
  }

  /**
   * Site overlays as body-fixed occluders, independent of the overlay pass's camera-relative origin:
   * site → body is the body's mesh rotation (relative to body-fixed axes) times the site placement,
   * and each tile mesh is placed relative to the site root.
   */
  private siteOccluders(bm: ProjectionSurfaceBody, rotation: THREE.Quaternion): SiteOccluders[] {
    if (bm.body.geometryType !== 'Globe') return [];
    const meshToBody = new THREE.Matrix4().makeRotationFromQuaternion(rotation.clone().invert().multiply(bm.mesh.quaternion));
    const out: SiteOccluders[] = [];
    for (const overlay of bm.getSurfaceOverlays()) {
      if (!overlay.group.visible) continue;
      const root = overlay.tiles.group;
      root.updateWorldMatrix(true, true);
      const siteToBody = new THREE.Matrix4().multiplyMatrices(meshToBody, root.matrix);
      const worldToSite = root.matrixWorld.clone().invert();
      const draws: Proxy[] = [];
      root.traverseVisible(object => {
        const mesh = object as THREE.Mesh;
        if (!isDrawable(mesh)) return;
        const proxy = this.proxyFor(mesh, false);
        proxy.localToBody.multiplyMatrices(siteToBody, new THREE.Matrix4().multiplyMatrices(worldToSite, mesh.matrixWorld));
        this.placeProxy(proxy);
        draws.push(proxy);
      });
      const min = new THREE.Vector3().fromArray(overlay.coverage.min as number[]);
      const max = new THREE.Vector3().fromArray(overlay.coverage.max as number[]);
      out.push({
        site: { bodyToSite: siteToBody.clone().invert(), min, max },
        // Box3 keeps its arguments by reference: clone, or applyMatrix4 rewrites the site box in body km.
        sphere: new THREE.Box3(min.clone(), max.clone()).applyMatrix4(siteToBody).getBoundingSphere(new THREE.Sphere()),
        draws,
      });
    }
    return out;
  }

  /** Main pass: what each item would draw and the composite occlusion map it needs. */
  private planBody(bm: ProjectionSurfaceBody, camera: THREE.Camera, items: Item[]): Plan[] {
    const rotation = bm.bodyToWorldQuaternion(new THREE.Quaternion());
    const bodyMatrix = new THREE.Matrix4().compose(bm.position, rotation, new THREE.Vector3().setScalar(this.scaleFactor));
    const toBody = bodyMatrix.clone().invert();
    const anchor = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld).applyMatrix4(toBody);
    const { roots, kind } = this.surfaceRoots(bm);
    const draws = this.collect(roots, toBody);
    for (const item of items) item.lastSurface = kind;
    if (kind === 'dsk-proxy') { for (const item of items) item.lastDisplay = 'placeholder-surface'; return []; }
    if (!draws.length) { for (const item of items) item.lastDisplay = 'missing-surface'; return []; }
    const allSites = this.siteOccluders(bm, rotation);

    const plans: Plan[] = [];
    for (const item of items) {
      const p = item.entry.projection;
      const { bodyToCamera4 } = poseMatrices(p);
      const inView = draws.filter(d => sphereInView(p, d.sphere, bodyToCamera4));
      const sitesInView = allSites.filter(s => sphereInView(p, s.sphere, bodyToCamera4));
      if (!inView.length && !sitesInView.length) { item.lastDisplay = 'outside-view'; continue; }
      // Beyond MAX_SITES no map holds the true acquisition surface: suppress rather than draw a drape
      // whose occlusion is knowingly incomplete.
      if (sitesInView.length > MAX_SITES) { item.lastDisplay = 'unsupported-surface'; item.occlusion = 'unsupported'; continue; }
      if (!this.usedThisFrame.has(p.id)) {
        if (this.usedThisFrame.size >= this.maxDrawn) { item.lastDisplay = 'draw-budget'; continue; }
        this.usedThisFrame.add(p.id);
      }
      // One acquisition surface for both passes: the base surface outside site coverage, plus the sites.
      const sites = sitesInView;
      const occluders: Occluder[] = inView.map(proxy => ({ proxy, clip: sites.length > 0 }));
      for (const s of sites) for (const proxy of s.draws) if (sphereInView(p, proxy.sphere, bodyToCamera4)) occluders.push({ proxy, clip: false });
      const siteKey = sites.map(({ site: s }) => `${s.bodyToSite.elements.map(round6).join(',')}[${s.min.toArray()}][${s.max.toArray()}]`).join('/');
      const key = occluders.map(({ proxy, clip }) => `${clip ? 'c' : ''}${revisionKey(proxy)}:${proxy.localToBody.elements.map(round6).join(',')}`)
        .sort().join('|') + '#' + siteKey;
      plans.push({
        item, anchor, inView, occluders, sites: sites.map(s => s.site), key,
        // Streamed DSK tiles (not the authoritative plates) are a camera-dependent cut, like terrain.
        occlusion: kind === 'terrain' || sites.length || (kind === 'dsk' && occluders.some(o => !o.proxy.source.userData.dskSurface))
          ? 'resident-geometry' : 'depth-map',
      });
    }
    return plans;
  }

  /** Drape one projection over `draws` with the current camera. */
  private drawDrape(renderer: THREE.WebGLRenderer, camera: THREE.Camera, item: Item, draws: Proxy[], anchor: THREE.Vector3,
    side: THREE.Side, modelPass = false, outline = false, instrument = false): boolean {
    const { gpu, entry } = item;
    const depth = gpu.depth!;
    this.ensureTexture(item);
    if (!gpu.texture) return false;
    const p = entry.projection;
    const { bodyToCamera, position } = poseMatrices(p);
    gpu.drape.side = side;
    const u = gpu.drape.uniforms;
    u.projImage.value = gpu.texture;
    u.projDepth.value = depth.target.texture;
    u.projBodyToCamera.value.copy(bodyToCamera);
    u.projAnchorInCamera.value.copy(anchor).sub(position).applyMatrix3(bodyToCamera);
    u.projIntrinsics.value.set(p.camera.focalLengthPx[0], p.camera.focalLengthPx[1], p.camera.principalPointPx[0], p.camera.principalPointPx[1]);
    u.projSize.value.set(p.camera.widthPx, p.camera.heightPx);
    u.projNearFar.value.set(...depth.nearFar);
    const padding = rectilinearPaddingPx(p.camera);
    u.projPadding.value.set(...padding);
    u.projRadialK1.value = p.camera.radialK1 ?? 0;
    u.projTexelAngle.value = Math.max(
      (p.camera.widthPx + 2 * padding[0]) / depth.target.width / p.camera.focalLengthPx[0],
      (p.camera.heightPx + 2 * padding[1]) / depth.target.height / p.camera.focalLengthPx[1],
    );
    u.projMinFacing.value = this.minAcquisitionFacing;
    const c = this.highlightColor;
    u.projOutline.value.set(c.r, c.g, c.b, outline ? 1 : 0);
    u.projOpacity.value = item.opacity;
    u.vectorAnchor.value.copy(anchor);
    if (item.opacity <= 0 || !draws.length) return true;
    const scissorTest = renderer.getScissorTest();
    if (!instrument) renderer.setScissorTest(false);
    try {
      this.scene.clear();
      const material = modelPass ? this.modelDrape(gpu) : gpu.drape;
      material.side = side;
      for (const proxy of draws) {
        proxy.mesh.material = material;
        this.scene.add(proxy.mesh);
      }
      renderer.render(this.scene, camera);
      this.drawCalls += draws.length;
    } finally {
      this.scene.clear();
      renderer.setScissorTest(scissorTest);
    }
    return true;
  }

  /** Main pass: plan every body, refresh stale maps globally least-recently-refreshed first, draw. */
  private renderMain(renderer: THREE.WebGLRenderer, camera: THREE.Camera, wanted: Map<ProjectionSurfaceBody, Item[]>, instrument: boolean): void {
    const plans: Plan[] = [];
    for (const [bm, list] of wanted) plans.push(...this.planBody(bm, camera, list));
    // A map is current exactly when its key matches the geometry now: no separate stale flag, so a
    // geometry change that reverts to the mapped surface needs no refresh.
    const stale = plans.filter(({ item, key }) => item.gpu.depth?.key !== key)
      .sort((a, b) => a.item.gpu.depthFrame - b.item.gpu.depthFrame || (a.item.entry.projection.id < b.item.entry.projection.id ? -1 : 1));
    for (const plan of stale) {
      if (this.depthRenders >= this.maxDepthRenders) break;
      this.renderDepth(renderer, plan);
    }
    let outline: (() => void) | null = null;
    for (const plan of plans) {
      const { item } = plan;
      item.mapCurrent = item.gpu.depth?.key === plan.key;
      if (!item.mapCurrent) {
        item.lastDisplay = 'occlusion-pending';
        item.occlusion = 'pending';
        continue;
      }
      item.occlusion = plan.occlusion;
      const models = plan.inView.filter(d => d.modelPass);
      const surface = models.length ? plan.inView.filter(d => !d.modelPass) : plan.inView;
      if (models.length && !instrument) item.modelDraws = { draws: models, anchor: plan.anchor };
      if (!this.drawDrape(renderer, camera, item, surface, plan.anchor, THREE.FrontSide, false, false, instrument)) {
        item.lastDisplay = 'not-ready';
        continue;
      }
      // Only art models in view: drawn (or not) in the model pass.
      if (!surface.length) continue;
      item.lastDisplay = 'drawn';
      this.drawnThisFrame.add(item.entry.projection.id);
      if (item.entry.projection.id === this.highlighted) outline = () =>
        this.drawDrape(renderer, camera, item, surface, plan.anchor, THREE.FrontSide, false, true, instrument);
    }
    // The highlight's outline goes over the composed images; order and admission ignore the highlight.
    outline?.();
  }

  /** Overlay pass: drape site tiles (camera-relative, scene origin `origin`) against the same maps. */
  private renderOverlay(renderer: THREE.WebGLRenderer, camera: THREE.Camera, wanted: Map<ProjectionSurfaceBody, Item[]>, origin: THREE.Vector3,
    instrument = false): void {
    for (const [bm, items] of wanted) {
      if (bm.body.geometryType !== 'Globe') continue;
      const ready = items.filter(i => i.mapCurrent && this.usedThisFrame.has(i.entry.projection.id));
      if (!ready.length) continue;
      const rotation = bm.bodyToWorldQuaternion(new THREE.Quaternion());
      const bodyMatrix = new THREE.Matrix4().compose(bm.position.clone().sub(origin), rotation, new THREE.Vector3().setScalar(this.scaleFactor));
      const toBody = bodyMatrix.clone().invert();
      const anchor = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld).applyMatrix4(toBody);
      const draws = this.collect(bm.getSurfaceOverlays().filter(o => o.group.visible).map(o => ({ object: o.group, groundOnly: false })), toBody);
      if (!draws.length) continue;
      let outline: (() => void) | null = null;
      for (const item of ready) {
        const p = item.entry.projection;
        const { bodyToCamera4 } = poseMatrices(p);
        // Site tiles are double-sided display meshes of either winding; the shader orients normals itself.
        const mine = draws.filter(d => sphereInView(p, d.sphere, bodyToCamera4));
        this.drawDrape(renderer, camera, item, mine, anchor, THREE.DoubleSide, false, false, instrument);
        if (p.id === this.highlighted) outline = () => this.drawDrape(renderer, camera, item, mine, anchor, THREE.DoubleSide, false, true, instrument);
      }
      outline?.();
    }
  }

  /** The drape with the model pass's depth convention: no logarithmic depth, offset toward the viewer. */
  private modelDrape(gpu: Gpu): THREE.ShaderMaterial {
    if (gpu.drapeModel) return gpu.drapeModel;
    const strip = (src: string) => src.replace('#include <logdepthbuf_pars_vertex>', '').replace('#include <logdepthbuf_vertex>', '')
      .replace('#include <logdepthbuf_pars_fragment>', '').replace('#include <logdepthbuf_fragment>', '');
    const material = new THREE.ShaderMaterial({
      uniforms: gpu.drape.uniforms, vertexShader: strip(SURFACE_DRAPE_VERTEX), fragmentShader: strip(DRAPE_FRAGMENT),
      defines: { PROJ_MODEL_PASS: '' },
      transparent: true, depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, side: THREE.FrontSide,
      // Same triangles as the model, through a different program: pull the drape onto the drawn surface.
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
    });
    material.customProgramCacheKey = () => 'observation-projection-model-pass';
    gpu.drapeModel = material;
    return material;
  }

  private ensureTexture(item: Item): void {
    const { gpu, entry } = item;
    if (gpu.generation === entry.generation && gpu.texture) return;
    gpu.texture?.dispose();
    gpu.texture = entry.image ? this.makeTexture(entry.image) : null;
    gpu.generation = entry.generation;
  }

  /** Render a projection's composite occlusion map from the acquisition camera over the plan's occluders. */
  private renderDepth(renderer: THREE.WebGLRenderer, plan: Plan): void {
    const { item, occluders, sites, key } = plan;
    const { gpu, entry } = item;
    const p = entry.projection;
    const { bodyToCamera4 } = poseMatrices(p);
    const aspect = p.camera.heightPx / p.camera.widthPx;
    // Sized by the depth budget, not the image: a coarse image still needs fine occlusion
    // edges, and the comparison bias scales with one texel's angular size.
    const width = aspect > 1 ? Math.max(1, Math.round(this.maxDepthSize / aspect)) : this.maxDepthSize;
    const height = Math.max(1, Math.round(width * aspect));
    let depth = gpu.depth;
    if (!depth || depth.target.width !== width || depth.target.height !== height) {
      depth?.target.dispose();
      const target = new THREE.WebGLRenderTarget(width, height, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
        type: THREE.UnsignedByteType, format: THREE.RGBAFormat, depthBuffer: true,
      });
      target.texture.colorSpace = THREE.NoColorSpace;
      depth = gpu.depth = { target, key: '', nearFar: [0, 1] };
    }
    // Depth range from the occluders' body-fixed spheres, in camera Z.
    let near = Infinity, far = 0;
    for (const { proxy: d } of occluders) {
      const z = d.sphere.center.clone().applyMatrix4(bodyToCamera4).z;
      near = Math.min(near, z - d.sphere.radius);
      far = Math.max(far, z + d.sphere.radius);
    }
    if (!(far > 0)) { near = 1; far = 2; }
    near = Math.max(near, far * 1e-6);
    depth.nearFar = [near, far];
    const u = gpu.depthMaterial.uniforms;
    u.projIntrinsics.value.set(p.camera.focalLengthPx[0], p.camera.focalLengthPx[1], p.camera.principalPointPx[0], p.camera.principalPointPx[1]);
    u.projSize.value.set(p.camera.widthPx, p.camera.heightPx);
    u.projNearFar.value.set(near, far);
    u.projPadding.value.set(...rectilinearPaddingPx(p.camera));
    sites.forEach((site, i) => { u.projSiteMin.value[i].copy(site.min); u.projSiteMax.value[i].copy(site.max); });
    this.depthScene.clear();
    for (const { proxy: d, clip } of occluders) {
      d.depthMesh.material = gpu.depthMaterial;
      d.depthMesh.userData.localToCamera = new THREE.Matrix4().multiplyMatrices(bodyToCamera4, d.localToBody);
      // Site-local positions in double precision on the CPU; the GPU only tests the box.
      d.depthMesh.userData.localToSite = clip ? sites.map(site => new THREE.Matrix4().multiplyMatrices(site.bodyToSite, d.localToBody)) : [];
      this.depthScene.add(d.depthMesh);
    }
    const target = renderer.getRenderTarget();
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    const autoClear = renderer.autoClear;
    const scissorTest = renderer.getScissorTest();
    try {
      renderer.setRenderTarget(depth.target);
      renderer.setScissorTest(false);
      renderer.setClearColor(0xffffff, 1);
      renderer.clear(true, true, false);
      renderer.autoClear = false;
      // Any camera: the vertex shader ignores the projection and view matrices.
      renderer.render(this.depthScene, DEPTH_CAMERA);
    } finally {
      this.depthScene.clear();
      renderer.setRenderTarget(target);
      renderer.setClearColor(clearColor, clearAlpha);
      renderer.autoClear = autoClear;
      renderer.setScissorTest(scissorTest);
    }
    depth.key = key;
    gpu.depthFrame = this.frame;
    this.depthRenders++;
    this.depthRendersTotal++;
  }

  private makeTexture(image: ProjectionImage): THREE.Texture {
    const raw = image.source;
    const texture = raw instanceof Uint8Array || raw instanceof Uint8ClampedArray
      ? new THREE.DataTexture(raw, image.width, image.height, THREE.RGBAFormat, THREE.UnsignedByteType)
      : new THREE.Texture(raw as TexImageSource);
    // Rows in detector order: line 0 at texture v = 0, matching the shader's uv = pixel / size.
    texture.flipY = false;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    return texture;
  }

  private proxyFor(source: THREE.Mesh, groundOnly: boolean): Proxy {
    const cached = this.proxies.get(source);
    if (cached?.sourceGeometry === source.geometry && cached.groundOnly === (groundOnly && !!source.geometry.groups[0])) return cached;
    if (cached) this.dropProxy(source, cached);
    const ground = groundOnly ? source.geometry.groups[0] : undefined;
    let geometry = source.geometry;
    if (ground) {
      // Terrain tiles only: the first group is ground; later groups are skirts/caps, never imaged surface.
      // Any other mesh draws every face: one material, so three.js ignores its groups.
      geometry = new THREE.BufferGeometry();
      for (const [name, attribute] of Object.entries(source.geometry.attributes)) geometry.setAttribute(name, attribute);
      geometry.setIndex(source.geometry.index);
    }
    const mesh = new THREE.Mesh(geometry);
    const depthMesh = new THREE.Mesh(geometry);
    // Drawn with whichever camera the pass uses, including the model pass's layer-1 camera.
    for (const m of [mesh, depthMesh]) { m.matrixAutoUpdate = false; m.frustumCulled = false; m.layers.enableAll(); }
    const proxy: Proxy = { mesh, depthMesh, source, sourceGeometry: source.geometry, localToBody: new THREE.Matrix4(), sphere: new THREE.Sphere(), seen: false,
      groundOnly: !!ground, boundsVersion: -1, modelPass: false };
    mesh.onBeforeRender = () => {
      const material = mesh.material as THREE.ShaderMaterial;
      const u = material.uniforms;
      const anchor = u.vectorAnchor.value as THREE.Vector3;
      const toAnchor = u.vectorLocalToAnchor.value.copy(proxy.localToBody);
      toAnchor.elements[12] -= anchor.x; toAnchor.elements[13] -= anchor.y; toAnchor.elements[14] -= anchor.z;
      copyDisplacement(u, source);
      const fade = tileFade(source.material);
      u.vectorFadeIn.value = fade && fade !== 'unreadable' ? fade.fadeIn : 1;
      u.vectorFadeOut.value = fade && fade !== 'unreadable' ? fade.fadeOut : 0;
      material.uniformsNeedUpdate = true;
    };
    depthMesh.onBeforeRender = () => {
      const material = depthMesh.material as THREE.ShaderMaterial;
      const u = material.uniforms;
      u.projLocalToCamera.value.copy(depthMesh.userData.localToCamera as THREE.Matrix4);
      const toSite = depthMesh.userData.localToSite as THREE.Matrix4[];
      u.projSiteCount.value = toSite.length;
      toSite.forEach((m, i) => u.projLocalToSite.value[i].copy(m));
      copyDisplacement(u, source);
      material.uniformsNeedUpdate = true;
    };
    this.proxies.set(source, proxy);
    return proxy;
  }

  private dropProxy(source: THREE.Mesh, proxy: Proxy): void {
    proxy.mesh.removeFromParent();
    proxy.depthMesh.removeFromParent();
    const geometry = proxy.mesh.geometry;
    if (geometry !== proxy.sourceGeometry) {
      // The source owns the shared attributes' GPU buffers.
      geometry.setIndex(null);
      for (const name of Object.keys(geometry.attributes)) geometry.deleteAttribute(name);
      geometry.dispose();
    }
    this.proxies.delete(source);
  }

  private dropAllProxies(): void {
    for (const [source, proxy] of this.proxies) this.dropProxy(source, proxy);
  }

  /** Release GPU copies (texture, depth maps); materials stay until removal. */
  private freeGpu(item: Item): void {
    const { gpu } = item;
    gpu.texture?.dispose();
    gpu.texture = null;
    gpu.generation = -1;
    gpu.depth?.target.dispose();
    gpu.depth = null;
    // Keep a reason that is not about the map ('unsupported'): it says why nothing is drawn.
    if (item.occlusion !== 'unsupported') item.occlusion = 'pending';
    item.mapCurrent = false;
  }

  private checkWindow(display: { startEt?: number; endEt?: number } | undefined): void {
    if (!display) return;
    const { startEt, endEt } = display;
    if ((startEt !== undefined && !Number.isFinite(startEt)) || (endEt !== undefined && !Number.isFinite(endEt)) ||
      (startEt !== undefined && endEt !== undefined && endEt < startEt)) throw new Error('Projection display window must be finite and ordered ET');
  }

  private require(id: string): Item {
    const item = this.items.get(id);
    if (!item) throw new Error(`No projection "${id}"`);
    return item;
  }
}

function textureBytes(gpu: Gpu): number {
  const img = gpu.texture?.image as { width?: number; height?: number } | undefined;
  return img?.width && img.height ? projectionImageBytes(img.width, img.height) : 0;
}

function depthBytes(gpu: Gpu): number {
  let n = 0;
  if (gpu.depth) n += gpu.depth.target.width * gpu.depth.target.height * 8;
  return n;
}

const DEPTH_CAMERA = new THREE.Camera();
