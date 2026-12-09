import * as THREE from 'three';
import type { ImageProjection } from '@cosmolabe/core';
import { SURFACE_DRAPE_VERTEX, SURFACE_DRAPE_FADE } from '../geographic/SurfaceDrapeShader.js';
import { tileFade } from '../geographic/TileFade.js';
import {
  ProjectionResidency, type ProjectionImage, type ProjectionImageSource, type ProjectionState,
  type ProjectionUnavailableReason, type ResidencyEntry, type ResidencyOptions,
} from './ProjectionResidency.js';

/**
 * Acquisition-time image projection onto physical surfaces (#150).
 *
 * Technique: per-surface lookup through the *acquisition* camera, drawn as a
 * second pass over the exact triangles the body already drew (the proxy
 * pattern of `SouthPolarRasterLayer` and geographic vectors). For each
 * fragment the shader takes its body-fixed position, transforms it with the
 * frozen camera → target pose, projects it through the pinhole intrinsics, and
 * keeps it only when it is
 *
 *  1. in front of the camera and on the detector (frustum rejection),
 *  2. facing the camera (backside / limb rejection, from the drawn triangle),
 *  3. the nearest surface along its pixel ray (self-occlusion): a depth map
 *     rendered once *from the acquisition camera* over the same surface meshes,
 *     in body-fixed coordinates, so it does not change with the replay clock.
 *
 * The image is unlit: it already holds acquisition-time illumination. The
 * depth map is re-rendered only when the set of resident surface geometry
 * changes (terrain LOD, a DSK loading), at most a bounded number per frame.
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
  getDskMeshes(): THREE.Mesh[];
  getSurfaceOverlays(): readonly { readonly group: THREE.Object3D }[];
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
}

/** Why a projection did not draw this frame. */
export type ProjectionDisplay =
  | 'drawn' | 'hidden' | 'outside-display-window' | 'not-ready' | 'no-target-body'
  | 'frame-mismatch' | 'missing-surface' | 'outside-view' | 'draw-budget';

export type ProjectionSurfaceKind = 'globe' | 'terrain' | 'dsk' | 'mesh';

export interface ObservationProjectionStatus {
  readonly id: string;
  readonly target: string;
  readonly frame: string;
  readonly acquisitionEt: number;
  readonly provenance: ImageProjection['provenance'];
  readonly correction: ImageProjection['pose']['correction'];
  readonly poseSource: ImageProjection['pose']['source'];
  readonly state: ProjectionState;
  readonly reason?: ProjectionUnavailableReason;
  readonly message?: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly pinned: boolean;
  readonly display: ProjectionDisplay;
  readonly surface: ProjectionSurfaceKind | null;
  /** `resident-geometry`: occlusion uses the surface meshes resident when the map was drawn (a streamed terrain may lack off-screen occluders). */
  readonly occlusion: 'depth-map' | 'resident-geometry' | 'pending';
  readonly textureBytes: number;
  readonly depthBytes: number;
}

export interface ObservationProjectionMetrics {
  projections: number;
  residentImageBytes: number;
  depthBytes: number;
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
  /** Most depth maps re-rendered in one frame. Default 2. */
  maxDepthRendersPerFrame?: number;
  /** Frame equivalence; defaults to case-insensitive name equality. */
  sameFrame?: (a: string, b: string) => boolean;
}

interface Gpu {
  texture: THREE.Texture | null;
  generation: number;
  depth: THREE.WebGLRenderTarget | null;
  depthKey: string;
  nearFar: [number, number];
  drape: THREE.ShaderMaterial;
  depthMaterial: THREE.ShaderMaterial;
}

interface Item {
  entry: ResidencyEntry;
  opacity: number;
  display: { startEt?: number; endEt?: number };
  gpu: Gpu;
  lastDisplay: ProjectionDisplay;
  lastSurface: ProjectionSurfaceKind | null;
  occlusion: ObservationProjectionStatus['occlusion'];
}

interface Proxy {
  mesh: THREE.Mesh;
  depthMesh: THREE.Mesh;
  sourceGeometry: THREE.BufferGeometry;
  /** Body-fixed km from the mesh's local coordinates (the drawn transform, scale removed). */
  localToBody: THREE.Matrix4;
  /** Body-fixed bounding sphere, for frustum rejection and depth range. */
  sphere: THREE.Sphere;
  seen: boolean;
}

const DEPTH_VERTEX = /* glsl */`
  #include <common>
  uniform mat4 projLocalToCamera;
  uniform vec4 projIntrinsics;
  uniform vec2 projSize;
  uniform vec3 vectorDisplacement;
  uniform sampler2D vectorDisplacementMap;
  uniform mat3 vectorDisplacementTransform;
  varying float projDepthKm;
  void main() {
    #include <begin_vertex>
    if (vectorDisplacement.x > 0.5) {
      vec2 mapUv = (vectorDisplacementTransform * vec3(uv, 1.0)).xy;
      transformed += normalize(normal) * (texture2D(vectorDisplacementMap, mapUv).x * vectorDisplacement.y + vectorDisplacement.z);
    }
    vec4 q = projLocalToCamera * vec4(transformed, 1.0);
    projDepthKm = q.z;
    // Pinhole: NDC x = 2·sample/W − 1, y = 2·line/H − 1 (line 0 at texture v = 0).
    float s = projIntrinsics.x * q.x + projIntrinsics.z * q.z;
    float l = projIntrinsics.y * q.y + projIntrinsics.w * q.z;
    gl_Position = vec4(2.0 * s / projSize.x - q.z, 2.0 * l / projSize.y - q.z, 0.0, q.z);
  }
`;

const DEPTH_FRAGMENT = /* glsl */`
  #include <common>
  #include <packing>
  uniform vec2 projNearFar;
  varying float projDepthKm;
  void main() {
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
  uniform vec2 projNearFar;
  uniform float projTexelAngle;
  uniform float projOpacity;
  uniform float vectorFadeIn, vectorFadeOut;
  varying vec3 vectorOffset;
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
    vec2 pix = vec2(projIntrinsics.x * q.x / q.z + projIntrinsics.z, projIntrinsics.y * q.y / q.z + projIntrinsics.w);
    if (any(lessThan(pix, vec2(0.0))) || any(greaterThan(pix, projSize))) discard;
    float facing = dot(normalize(projBodyToCamera * n), -normalize(q));
    if (facing <= 0.0) discard;
    vec2 uv = pix / projSize;
    float stored = unpackRGBAToDepth(texture2D(projDepth, uv));
    float range = projNearFar.y - projNearFar.x;
    float mapped = projNearFar.x + stored * range;
    // One depth texel's extent along the slope, plus packing precision.
    float slope = min(sqrt(max(1.0 - facing * facing, 0.0)) / max(facing, 1e-3), 50.0);
    float bias = q.z * projTexelAngle * (1.0 + slope) + range * 4.0 / 16777216.0;
    if (q.z > mapped + bias) discard;
    vec4 color = texture2D(projImage, uv);
    float alpha = color.a * projOpacity;
    if (alpha <= 0.0) discard;
    #include <logdepthbuf_fragment>
    #ifdef USE_LOGARITHMIC_DEPTH_BUFFER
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
  projNearFar: { value: new THREE.Vector2(0, 1) },
  projTexelAngle: { value: 0 },
  projOpacity: { value: 1 },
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
  projNearFar: { value: new THREE.Vector2(0, 1) },
  vectorDisplacement: { value: new THREE.Vector3() },
  vectorDisplacementMap: { value: null as THREE.Texture | null },
  vectorDisplacementTransform: { value: new THREE.Matrix3() },
});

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
  // Tangent half-planes of the image rectangle; a sphere wholly outside any one is out of view.
  const planes: [number, number, number][] = [
    [fx, 0, cx], [-fx, 0, widthPx - cx], [0, fy, cy], [0, -fy, heightPx - cy],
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
  private readonly sameFrame: (a: string, b: string) => boolean;
  private et = 0;
  private drawCalls = 0;
  private depthRenders = 0;
  private depthRendersTotal = 0;
  private drawnThisFrame = new Set<string>();
  /** Called when a status changes outside a frame (a load finished, an eviction). */
  onStatusChange: (id: string) => void = () => {};

  constructor(private readonly scaleFactor: number, options: ObservationProjectionOptions = {}) {
    this.residency = new ProjectionResidency(options);
    this.residency.onChange = (id) => this.onStatusChange(id);
    this.maxDepthSize = options.maxDepthSize ?? 1024;
    this.maxDrawn = options.maxDrawnProjections ?? 8;
    this.maxDepthRenders = options.maxDepthRendersPerFrame ?? 2;
    this.sameFrame = options.sameFrame ?? ((a, b) => a.toUpperCase() === b.toUpperCase());
    if (!(this.maxDepthSize >= 16) || !(this.maxDrawn >= 1) || !(this.maxDepthRenders >= 1)) throw new Error('Invalid projection layer budgets');
  }

  // ── Public, instance-bound control ─────────────────────────────────────────

  add(spec: ProjectionSpec): ObservationProjectionStatus {
    const opacity = spec.opacity ?? 1;
    if (!(opacity >= 0 && opacity <= 1)) throw new Error('Projection opacity must be within [0, 1]');
    this.checkWindow(spec.display);
    const entry = this.residency.add(spec.projection, spec.image, { visible: spec.visible, pinned: spec.pinned });
    const gpu: Gpu = {
      texture: null, generation: -1, depth: null, depthKey: '', nearFar: [0, 1],
      drape: new THREE.ShaderMaterial({
        uniforms: drapeUniforms(), vertexShader: SURFACE_DRAPE_VERTEX, fragmentShader: DRAPE_FRAGMENT,
        transparent: true, depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, side: THREE.FrontSide,
      }),
      depthMaterial: new THREE.ShaderMaterial({
        uniforms: depthUniforms(), vertexShader: DEPTH_VERTEX, fragmentShader: DEPTH_FRAGMENT,
        side: THREE.DoubleSide, depthTest: true, depthWrite: true,
      }),
    };
    this.items.set(spec.projection.id, { entry, opacity, display: { ...spec.display }, gpu, lastDisplay: 'not-ready', lastSurface: null, occlusion: 'pending' });
    return this.status(spec.projection.id)!;
  }

  /** Remove: cancels an in-flight load, frees the texture and depth map. */
  remove(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    this.residency.remove(id);
    this.disposeGpu(item.gpu);
    this.items.delete(id);
    if (!this.items.size) this.dropAllProxies();
    return true;
  }

  /** Replace a projection (a corrected record): the old drape and its loads go; nothing is reused. */
  replace(spec: ProjectionSpec): ObservationProjectionStatus {
    this.remove(spec.projection.id);
    return this.add(spec);
  }

  setVisible(id: string, visible: boolean): void { this.require(id); this.residency.setVisible(id, visible); }
  setPinned(id: string, pinned: boolean): void { this.require(id); this.residency.setPinned(id, pinned); }
  setOpacity(id: string, opacity: number): void {
    if (!(opacity >= 0 && opacity <= 1)) throw new Error('Projection opacity must be within [0, 1]');
    this.require(id).opacity = opacity;
  }
  setDisplayWindow(id: string, display: { startEt?: number; endEt?: number } | null): void {
    this.checkWindow(display ?? undefined);
    this.require(id).display = { ...display };
  }

  /** The simulation clock: decides only whether each historical image is shown. */
  setTime(et: number): void { this.et = et; }

  ids(): string[] { return [...this.items.keys()]; }

  status(id: string): ObservationProjectionStatus | null {
    const item = this.items.get(id);
    if (!item) return null;
    const { entry, gpu } = item;
    const p = entry.projection;
    return {
      id, target: p.pose.target, frame: p.pose.frame, acquisitionEt: p.pose.acquisitionEt,
      provenance: p.provenance, correction: p.pose.correction, poseSource: p.pose.source,
      state: entry.state, ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.message ? { message: entry.message } : {}),
      visible: entry.visible, opacity: item.opacity, pinned: entry.pinned,
      display: !entry.visible ? 'hidden' : item.lastDisplay,
      surface: item.lastSurface, occlusion: item.occlusion,
      textureBytes: entry.bytes, depthBytes: gpu.depth ? gpu.depth.width * gpu.depth.height * 8 : 0,
    };
  }

  statuses(): ObservationProjectionStatus[] { return this.ids().map(id => this.status(id)!); }

  get metrics(): ObservationProjectionMetrics {
    let depthBytes = 0;
    for (const item of this.items.values()) if (item.gpu.depth) depthBytes += item.gpu.depth.width * item.gpu.depth.height * 8;
    return {
      projections: this.items.size, residentImageBytes: this.residency.residentBytes, depthBytes,
      drawCalls: this.drawCalls, depthRenders: this.depthRenders, depthRendersTotal: this.depthRendersTotal,
    };
  }

  // ── Frame ──────────────────────────────────────────────────────────────────

  begin(): void {
    this.drawCalls = 0;
    this.depthRenders = 0;
    this.drawnThisFrame.clear();
    for (const proxy of this.proxies.values()) proxy.seen = false;
  }

  /**
   * Draw with the same camera/depth state as the surface pass. `overlays`
   * draws over camera-relative surface tiles, whose scene origin is `origin`.
   */
  render(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bodies: Iterable<ProjectionSurfaceBody>, overlays = false, origin = new THREE.Vector3()): void {
    if (!this.items.size) return;
    const byName = new Map<string, ProjectionSurfaceBody>();
    for (const b of bodies) byName.set(b.body.name.toUpperCase(), b);
    const wanted = new Map<ProjectionSurfaceBody, Item[]>();
    for (const item of this.items.values()) {
      const { entry } = item;
      if (!overlays) {
        item.lastSurface = null;
        item.lastDisplay = this.precheck(item, byName);
      }
      if (item.lastDisplay !== 'not-ready' && item.lastDisplay !== 'drawn' && !(overlays && item.lastDisplay === 'outside-view')) continue;
      if (entry.state !== 'ready') continue;
      const bm = byName.get(entry.projection.pose.target.toUpperCase())!;
      const list = wanted.get(bm) ?? [];
      list.push(item);
      wanted.set(bm, list);
    }
    for (const [bm, list] of wanted) this.renderBody(renderer, camera, bm, list, overlays, origin);
  }

  end(): void {
    for (const [source, proxy] of this.proxies) if (!proxy.seen) this.dropProxy(source, proxy);
    for (const id of this.drawnThisFrame) this.residency.touch(id);
  }

  dispose(): void {
    for (const id of this.ids()) this.remove(id);
    this.residency.dispose();
    this.dropAllProxies();
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private precheck(item: Item, byName: Map<string, ProjectionSurfaceBody>): ProjectionDisplay {
    const { entry, display } = item;
    if (!entry.visible) return 'hidden';
    if ((display.startEt !== undefined && this.et < display.startEt) || (display.endEt !== undefined && this.et > display.endEt)) return 'outside-display-window';
    if (entry.state !== 'ready') return 'not-ready';
    const bm = byName.get(entry.projection.pose.target.toUpperCase());
    if (!bm || !bm.visible) return 'no-target-body';
    if (!this.sameFrame(entry.projection.pose.frame, bm.bodyFixedFrame)) return 'frame-mismatch';
    return 'not-ready'; // resolved to drawn / outside-view / missing-surface in renderBody
  }

  private surfaceRoots(bm: ProjectionSurfaceBody, overlays: boolean): { roots: THREE.Object3D[]; kind: ProjectionSurfaceKind | null } {
    if (overlays) return { roots: bm.body.geometryType === 'Globe' ? bm.getSurfaceOverlays().map(o => o.group) : [], kind: null };
    if (bm.body.geometryType === 'Globe') {
      const terrain = bm.terrainTileGroup;
      let tiles = false;
      terrain?.traverseVisible(o => { if ((o as THREE.Mesh).isMesh) tiles = true; });
      return { roots: [bm.mesh, terrain].filter((o): o is THREE.Object3D => !!o), kind: tiles ? 'terrain' : 'globe' };
    }
    const dsk = bm.getDskMeshes();
    if (dsk.length) return { roots: dsk, kind: 'dsk' };
    return { roots: bm.modelContainer ? [bm.modelContainer] : [], kind: bm.modelContainer ? 'mesh' : null };
  }

  private renderBody(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bm: ProjectionSurfaceBody, items: Item[], overlays: boolean, origin: THREE.Vector3): void {
    const rotation = bm.bodyToWorldQuaternion(new THREE.Quaternion());
    const bodyMatrix = new THREE.Matrix4().compose(bm.position.clone().sub(origin), rotation, new THREE.Vector3().setScalar(this.scaleFactor));
    const toBody = bodyMatrix.clone().invert();
    const anchor = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld).applyMatrix4(toBody);
    const { roots, kind } = this.surfaceRoots(bm, overlays);
    const draws: Proxy[] = [];
    for (const root of roots) {
      root.updateWorldMatrix(true, true);
      root.traverseVisible(object => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh || !(mesh.geometry instanceof THREE.BufferGeometry) || !mesh.geometry.getAttribute('position')) return;
        const proxy = this.proxyFor(mesh);
        proxy.seen = true;
        proxy.localToBody.multiplyMatrices(toBody, mesh.matrixWorld);
        if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
        proxy.sphere.copy(mesh.geometry.boundingSphere!).applyMatrix4(proxy.localToBody);
        proxy.mesh.matrix.copy(mesh.matrixWorld);
        proxy.mesh.matrixWorld.copy(mesh.matrixWorld);
        draws.push(proxy);
      });
    }
    if (!overlays) for (const item of items) item.lastSurface = kind;
    if (!draws.length) {
      if (!overlays) for (const item of items) item.lastDisplay = 'missing-surface';
      return;
    }
    // Depth maps come from the main pass's resident geometry (overlay tiles drape on the same surface).
    if (!overlays) for (const item of items) this.ensureDepth(renderer, item, draws, kind);

    const scissorTest = renderer.getScissorTest();
    renderer.setScissorTest(false);
    try {
      for (const item of items) {
        if (!overlays && this.drawnThisFrame.size >= this.maxDrawn) { item.lastDisplay = 'draw-budget'; continue; }
        const { gpu, entry } = item;
        const p = entry.projection;
        if (!gpu.depth || !gpu.texture) { item.lastDisplay = 'not-ready'; continue; }
        const { bodyToCamera, bodyToCamera4, position } = poseMatrices(p);
        const u = gpu.drape.uniforms;
        u.projImage.value = gpu.texture;
        u.projDepth.value = gpu.depth.texture;
        u.projBodyToCamera.value.copy(bodyToCamera);
        u.projAnchorInCamera.value.copy(anchor).sub(position).applyMatrix3(bodyToCamera);
        u.projIntrinsics.value.set(p.camera.focalLengthPx[0], p.camera.focalLengthPx[1], p.camera.principalPointPx[0], p.camera.principalPointPx[1]);
        u.projSize.value.set(p.camera.widthPx, p.camera.heightPx);
        u.projNearFar.value.set(...gpu.nearFar);
        u.projTexelAngle.value = (p.camera.widthPx / gpu.depth.width) / Math.min(...p.camera.focalLengthPx);
        u.projOpacity.value = item.opacity;
        u.vectorAnchor.value.copy(anchor);
        this.scene.clear();
        let count = 0;
        for (const proxy of draws) {
          if (!sphereInView(p, proxy.sphere, bodyToCamera4)) continue;
          proxy.mesh.material = gpu.drape;
          this.scene.add(proxy.mesh);
          count++;
        }
        if (!count) { if (!overlays) item.lastDisplay = 'outside-view'; continue; }
        if (item.opacity > 0) {
          renderer.render(this.scene, camera);
          this.drawCalls += count;
        }
        item.lastDisplay = 'drawn';
        this.drawnThisFrame.add(p.id);
      }
    } finally {
      this.scene.clear();
      renderer.setScissorTest(scissorTest);
    }
  }

  /** Upload the image and (re)render the occlusion map when the resident geometry changed. */
  private ensureDepth(renderer: THREE.WebGLRenderer, item: Item, draws: Proxy[], kind: ProjectionSurfaceKind | null): void {
    const { gpu, entry } = item;
    const p = entry.projection;
    if (gpu.generation !== entry.generation || !gpu.texture) {
      gpu.texture?.dispose();
      gpu.texture = entry.image ? this.makeTexture(entry.image) : null;
      gpu.generation = entry.generation;
    }
    const { bodyToCamera4 } = poseMatrices(p);
    const inView = draws.filter(d => sphereInView(p, d.sphere, bodyToCamera4));
    const round = (v: number) => Math.round(v * 1e6) / 1e6;
    const key = inView.map(d => `${d.sourceGeometry.uuid}:${d.localToBody.elements.map(round).join(',')}`).sort().join('|');
    if (key === gpu.depthKey && gpu.depth) return;
    if (this.depthRenders >= this.maxDepthRenders) {
      if (!gpu.depth) item.occlusion = 'pending';
      return;
    }
    const aspect = p.camera.heightPx / p.camera.widthPx;
    // Sized by the depth budget, not the image: a coarse image still needs fine occlusion
    // edges, and the comparison bias scales with one texel's angular size.
    const width = aspect > 1 ? Math.max(1, Math.round(this.maxDepthSize / aspect)) : this.maxDepthSize;
    const height = Math.max(1, Math.round(width * aspect));
    if (!gpu.depth || gpu.depth.width !== width || gpu.depth.height !== height) {
      gpu.depth?.dispose();
      gpu.depth = new THREE.WebGLRenderTarget(width, height, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
        type: THREE.UnsignedByteType, format: THREE.RGBAFormat, depthBuffer: true,
      });
      gpu.depth.texture.colorSpace = THREE.NoColorSpace;
    }
    // Depth range from the in-view geometry's body-fixed spheres, in camera Z.
    let near = Infinity, far = 0;
    for (const d of inView) {
      const z = d.sphere.center.clone().applyMatrix4(bodyToCamera4).z;
      near = Math.min(near, z - d.sphere.radius);
      far = Math.max(far, z + d.sphere.radius);
    }
    if (!(far > 0)) { near = 1; far = 2; }
    near = Math.max(near, far * 1e-6);
    gpu.nearFar = [near, far];
    const u = gpu.depthMaterial.uniforms;
    u.projIntrinsics.value.set(p.camera.focalLengthPx[0], p.camera.focalLengthPx[1], p.camera.principalPointPx[0], p.camera.principalPointPx[1]);
    u.projSize.value.set(p.camera.widthPx, p.camera.heightPx);
    u.projNearFar.value.set(near, far);
    this.depthScene.clear();
    for (const d of inView) {
      d.depthMesh.material = gpu.depthMaterial;
      d.depthMesh.userData.localToCamera = new THREE.Matrix4().multiplyMatrices(bodyToCamera4, d.localToBody);
      this.depthScene.add(d.depthMesh);
    }
    const target = renderer.getRenderTarget();
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    const autoClear = renderer.autoClear;
    const scissorTest = renderer.getScissorTest();
    try {
      renderer.setRenderTarget(gpu.depth);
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
    gpu.depthKey = key;
    this.depthRenders++;
    this.depthRendersTotal++;
    item.occlusion = kind === 'terrain' ? 'resident-geometry' : 'depth-map';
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

  private proxyFor(source: THREE.Mesh): Proxy {
    const cached = this.proxies.get(source);
    if (cached?.sourceGeometry === source.geometry) return cached;
    if (cached) this.dropProxy(source, cached);
    const ground = source.geometry.groups[0];
    let geometry = source.geometry;
    if (ground) {
      // First group is ground; later groups are skirts/caps, never imaged surface.
      geometry = new THREE.BufferGeometry();
      for (const [name, attribute] of Object.entries(source.geometry.attributes)) geometry.setAttribute(name, attribute);
      geometry.setIndex(source.geometry.index);
      geometry.setDrawRange(ground.start, ground.count);
    }
    const mesh = new THREE.Mesh(geometry);
    const depthMesh = new THREE.Mesh(geometry);
    for (const m of [mesh, depthMesh]) { m.matrixAutoUpdate = false; m.frustumCulled = false; }
    const proxy: Proxy = { mesh, depthMesh, sourceGeometry: source.geometry, localToBody: new THREE.Matrix4(), sphere: new THREE.Sphere(), seen: false };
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
      material.uniforms.projLocalToCamera.value.copy(depthMesh.userData.localToCamera as THREE.Matrix4);
      copyDisplacement(material.uniforms, source);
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

  private disposeGpu(gpu: Gpu): void {
    gpu.texture?.dispose();
    gpu.depth?.dispose();
    gpu.drape.dispose();
    gpu.depthMaterial.dispose();
    gpu.texture = null; gpu.depth = null;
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

const DEPTH_CAMERA = new THREE.Camera();
