import * as THREE from 'three';
import type { SolarShadowDebugMode, SolarShadowQuality } from './SolarShadowClipmap.js';

export interface IrregularShadowCaster {
  geometry: THREE.BufferGeometry;
  meshToBody: THREE.Matrix4;
  tileId?: number;
  errorMeters?: number;
}

// Each target uses four bytes of depth and four bytes of discrete caster
// metadata per texel. Combined limits are 10, 40 and 64 MiB.
const sizes: Record<SolarShadowQuality, readonly [number, number]> = {
  low: [1024, 512], medium: [2048, 1024], high: [2048, 2048],
};

function shadowMap(prefix: string, radius: number) {
  const depth = { value: null as THREE.DepthTexture | null };
  const metadata = { value: null as THREE.Texture | null };
  const view = { value: new THREE.Matrix4() };
  const texel = { value: 0 };
  const bias = { value: 0 };
  const enabled = { value: false };
  return {
    camera: new THREE.OrthographicCamera(-radius, radius, radius, -radius, radius, 3 * radius),
    scene: new THREE.Scene(), direction: new THREE.Vector3(),
    target: null as THREE.WebGLRenderTarget | null, casters: null as readonly IrregularShadowCaster[] | null,
    depth, metadata, view, texel, bias, enabled,
    uniforms: Object.fromEntries(Object.entries({ Depth: depth, Caster: metadata, View: view, Texel: texel, Bias: bias, Enabled: enabled })
      .map(([name, uniform]) => [prefix + name, uniform])),
  };
}
type ShadowMap = ReturnType<typeof shadowMap>;

class LocalShadowCoverage {
  readonly anchor = new THREE.Vector3();
  readonly right = new THREE.Vector3();
  readonly up = new THREE.Vector3();
  readonly sun = new THREE.Vector3();
  halfWidth = 0;
  size = 0;

  copy(other: LocalShadowCoverage): void {
    this.anchor.copy(other.anchor);
    this.right.copy(other.right);
    this.up.copy(other.up);
    this.sun.copy(other.sun);
    this.halfWidth = other.halfWidth;
    this.size = other.size;
  }

  drift(right: THREE.Vector3, up: THREE.Vector3, sun: THREE.Vector3, radius: number): number {
    // Both the receiver anchor and any caster are within the outer body envelope.
    return 2 * radius * Math.sqrt(Math.max(this.right.distanceToSquared(right),
      this.up.distanceToSquared(up), this.sun.distanceToSquared(sun)));
  }

  get guard(): number { return this.halfWidth * 0.25; }
}

/** Body-fixed directional visibility with a close light-space window and an interior fallback. */
export class IrregularSolarShadow {
  private readonly global: ShadowMap;
  private readonly local: ShadowMap;
  private readonly material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { casterMetadata: { value: new THREE.Vector4() } },
    vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform vec4 casterMetadata; void main() { gl_FragColor = casterMetadata; }',
  });
  private readonly lightUp = new THREE.Vector3(0, 1, 0);
  private readonly lightRight = new THREE.Vector3();
  private readonly anchor = new THREE.Vector3();
  private readonly projected = new THREE.Vector2();
  private readonly projectedAnchor = new THREE.Vector2();
  private readonly desiredCoverage = new LocalShadowCoverage();
  private readonly committedCoverage = new LocalShadowCoverage();
  private localSize = 0;
  private localHalfWidth = 0;
  private renderedHalfWidth = 0;
  private readonly uniforms = {
    irregularShadowSun: { value: new THREE.Vector3() },
    irregularShadowInterior: { value: 0 },
    irregularShadowDepthSpan: { value: 0 },
    irregularLocalDepthLimit: { value: 0 },
    irregularLocalStrength: { value: 0 },
    irregularLocalFreshness: { value: 0 },
    irregularShadowDebug: { value: 0 },
  };
  renders = 0;
  localRenders = 0;
  renderMs = 0;

  constructor(private readonly radiusMeters: number, private readonly interiorRadiusMeters = 0) {
    this.global = shadowMap('irregularShadow', radiusMeters);
    this.local = shadowMap('irregularLocal', radiusMeters);
    this.uniforms.irregularShadowDepthSpan.value = 2 * radiusMeters;
  }

  setDebug(mode: SolarShadowDebugMode): void { this.uniforms.irregularShadowDebug.value = mode; }

  get hasLocalWindow(): boolean { return this.localSize > 0; }

  get ready(): boolean { return this.global.enabled.value; }
  get stats() {
    return { globalRenders: this.renders, localRenders: this.localRenders, renderMs: this.renderMs,
      localWidthMeters: this.localHalfWidth * 2, localReady: this.local.enabled.value && this.uniforms.irregularLocalFreshness.value > 0,
      localTexelMeters: this.localHalfWidth * 2 / (this.localSize || 1),
      bytes: 8 * ((this.global.target?.width ?? 0) ** 2 + (this.local.target?.width ?? 0) ** 2) };
  }

  suspend(): void {
    this.global.enabled.value = false;
    this.releaseMap(this.local);
    this.localSize = 0;
  }

  setSun(sun: THREE.Vector3, natural: boolean): void {
    this.uniforms.irregularShadowSun.value.copy(sun);
    this.uniforms.irregularShadowInterior.value = natural && sun.lengthSq() ? this.interiorRadiusMeters : 0;
  }

  private orient(sun: THREE.Vector3): void {
    // Transport the last vertical axis as the Sun moves. This avoids a roll
    // discontinuity when it crosses a coordinate pole.
    this.lightUp.addScaledVector(sun, -this.lightUp.dot(sun));
    if (this.lightUp.lengthSq() < 1e-6) {
      this.lightUp.set(0, 0, 1).addScaledVector(sun, -sun.z);
      if (this.lightUp.lengthSq() < 1e-6) this.lightUp.set(0, 1, 0).addScaledVector(sun, -sun.y);
    }
    this.lightUp.normalize();
    this.lightRight.crossVectors(this.lightUp, sun).normalize();
  }

  prepareLocal(eyeMeters: THREE.Vector3, receiver: THREE.Vector3, sun: THREE.Vector3 | null, quality: 'off' | SolarShadowQuality,
    maxTextureSize: number, receiverRangeMeters: number): void {
    const eyeRadius = eyeMeters.length() / this.radiusMeters;
    this.uniforms.irregularLocalStrength.value = 1 - THREE.MathUtils.smoothstep(eyeRadius, 1.04, 1.22);
    if (!sun || quality === 'off' || !sun.lengthSq() || eyeRadius >= 1.22) {
      this.localSize = 0;
      this.localHalfWidth = 0;
      return;
    }
    this.orient(sun);
    const minimum = this.radiusMeters * 0.08;
    const ideal = Math.max(minimum, receiverRangeMeters);
    let halfWidth = this.localHalfWidth || minimum;
    // A 60-degree field of view needs about 0.58 m of half-width per
    // metre of range. Leave a guard band and keep both transition
    // thresholds apart so dollying around a boundary keeps one texel grid.
    while (halfWidth * 1.45 < ideal) halfWidth *= 2;
    while (halfWidth > minimum && ideal <= halfWidth * 0.68) halfWidth /= 2;
    const size = Math.min(sizes[quality][1], maxTextureSize);
    this.projected.set(receiver.dot(this.lightRight), receiver.dot(this.lightUp));
    this.projectedAnchor.set(this.anchor.dot(this.lightRight), this.anchor.dot(this.lightUp));
    if (halfWidth !== this.localHalfWidth || size !== this.localSize
      || this.projectedAnchor.distanceTo(this.projected) > halfWidth * 0.28) {
      this.anchor.copy(receiver);
    }
    this.localHalfWidth = halfWidth;
    this.localSize = size;
    const coverage = this.desiredCoverage;
    if (!coverage.anchor.equals(this.anchor) || coverage.halfWidth !== halfWidth || coverage.size !== size
      || coverage.drift(this.lightRight, this.lightUp, sun, this.radiusMeters) > coverage.guard * 0.5) {
      coverage.anchor.copy(this.anchor);
      coverage.right.copy(this.lightRight);
      coverage.up.copy(this.lightUp);
      coverage.sun.copy(sun);
      coverage.halfWidth = halfWidth;
      coverage.size = size;
    }
  }

  get localCasterErrorMeters(): number { return Math.max(0.011, this.localHalfWidth / this.localSize); }

  intersectsLocalWindow(box: readonly number[] | undefined, sphere: THREE.Sphere): boolean {
    if (!this.localSize) return false;
    // Includes the entire light-space column, including far upstream terrain
    // outside the view frustum and casters across a grazing limb.
    const { anchor, right, up, sun, halfWidth, size, guard } = this.desiredCoverage;
    const pad = guard + 0.02 + 4 * halfWidth / size;
    const reachesFloor = (center: number, extent: number) => center + extent + pad >= anchor.dot(sun) - halfWidth * 1.5;
    if (!box) return reachesFloor(sphere.center.dot(sun), sphere.radius)
      && Math.abs(sphere.center.dot(right) - anchor.dot(right)) <= halfWidth + sphere.radius + pad
      && Math.abs(sphere.center.dot(up) - anchor.dot(up)) <= halfWidth + sphere.radius + pad;
    const project = (axis: THREE.Vector3, test: (center: number, extent: number) => boolean) => {
      const d = box[0] * axis.x + box[1] * axis.y + box[2] * axis.z;
      const span = Math.abs(box[3] * axis.x + box[4] * axis.y + box[5] * axis.z)
        + Math.abs(box[6] * axis.x + box[7] * axis.y + box[8] * axis.z)
        + Math.abs(box[9] * axis.x + box[10] * axis.y + box[11] * axis.z);
      return test(d, span);
    };
    return project(sun, reachesFloor)
      && project(right, (center, extent) => Math.abs(center - anchor.dot(right)) <= halfWidth + extent + pad)
      && project(up, (center, extent) => Math.abs(center - anchor.dot(up)) <= halfWidth + extent + pad);
  }

  update(renderer: THREE.WebGLRenderer, sun: THREE.Vector3, casters: readonly IrregularShadowCaster[] | null,
    quality: 'off' | SolarShadowQuality, localCasters?: readonly IrregularShadowCaster[] | null): void {
    if (quality === 'off' || !sun.lengthSq() || renderer.getContext().isContextLost()) {
      this.release();
      return;
    }
    this.orient(sun);
    const globalSize = Math.min(sizes[quality][0], renderer.capabilities.maxTextureSize);
    if (casters?.length) {
      if (this.draw(this.global, renderer, sun, casters, globalSize, this.radiusMeters, 0, 0, false)) this.renders++;
    } else this.global.enabled.value = false;
    if (!this.localSize) {
      this.releaseMap(this.local);
      return;
    }
    const coverage = this.committedCoverage;
    if (localCasters?.length) coverage.copy(this.desiredCoverage);
    if (coverage.size > this.localSize) {
      this.releaseMap(this.local);
      return;
    }
    const castersForWindow = localCasters?.length ? localCasters : this.local.casters;
    if (!castersForWindow?.length) return;
    const drift = coverage.drift(this.lightRight, this.lightUp, sun, this.radiusMeters);
    // Keep the committed window moving with the Sun while the next cut
    // loads. Fade towards global only if light motion outruns its guard.
    this.uniforms.irregularLocalFreshness.value = 1 - THREE.MathUtils.smoothstep(drift, coverage.guard * 0.6, coverage.guard);
    if (drift <= coverage.guard) {
      const { anchor, halfWidth, size } = coverage;
      const texel = 2 * halfWidth / size;
      const x = Math.round(anchor.dot(this.lightRight) / texel) * texel;
      const y = Math.round(anchor.dot(this.lightUp) / texel) * texel;
      if (this.draw(this.local, renderer, sun, castersForWindow, size, halfWidth, x, y, halfWidth !== this.renderedHalfWidth)) {
        this.localRenders++;
        this.uniforms.irregularLocalDepthLimit.value = 0.5 - (anchor.dot(sun) - halfWidth * 1.5) / (2 * this.radiusMeters);
      }
      this.renderedHalfWidth = halfWidth;
    }
  }

  private draw(map: ShadowMap, renderer: THREE.WebGLRenderer, sun: THREE.Vector3,
    casters: readonly IrregularShadowCaster[], size: number, halfWidth: number, x: number, y: number, resized: boolean): boolean {
    let dirty = !map.enabled.value || resized;
    if (map.casters !== casters) {
      map.casters = casters;
      map.scene.clear();
      for (const { geometry, meshToBody, tileId = 0, errorMeters = 0 } of casters) {
        const mesh = new THREE.Mesh(geometry, this.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(meshToBody);
        // Two bytes each for caster error (centimetres) and tile identity.
        const errorCm = Math.min(65535, Math.ceil(errorMeters * 100));
        mesh.onBeforeRender = () => {
          this.material.uniforms.casterMetadata.value.set(errorCm & 255, errorCm >> 8, tileId & 255, tileId >> 8).divideScalar(255);
          this.material.uniformsNeedUpdate = true;
        };
        map.scene.add(mesh);
      }
      dirty = true;
    }
    if (map.target?.width !== size) {
      map.target?.dispose();
      const depthTexture = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
      map.target = new THREE.WebGLRenderTarget(size, size, {
        depthTexture, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      });
      map.depth.value = depthTexture;
      map.metadata.value = map.target.texture;
      map.texel.value = 1 / size;
      dirty = true;
    }
    const camera = map.camera;
    const left = x - halfWidth, bottom = y - halfWidth;
    if (!dirty && left === camera.left && bottom === camera.bottom
      && map.direction.distanceToSquared(sun) <= (halfWidth / (size * this.radiusMeters)) ** 2) return false;
    const begin = performance.now();
    map.direction.copy(sun);
    camera.position.copy(sun).multiplyScalar(2 * this.radiusMeters);
    camera.up.copy(this.lightUp);
    camera.lookAt(0, 0, 0);
    camera.left = left; camera.right = x + halfWidth;
    camera.bottom = bottom; camera.top = y + halfWidth;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    map.view.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    map.bias.value = Math.max(0.002, 1.5 * halfWidth / size) / (2 * this.radiusMeters);
    const previous = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
    const autoClear = renderer.autoClear;
    try {
      renderer.setRenderTarget(map.target);
      renderer.autoClear = false;
      renderer.clear(false, true, false);
      renderer.render(map.scene, camera);
      map.enabled.value = true;
    } finally {
      renderer.setRenderTarget(previous, face, mip);
      renderer.autoClear = autoClear;
      this.renderMs += performance.now() - begin;
    }
    return true;
  }

  inject(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
    meshToBody: THREE.Matrix4, receiverTile: number | null = 0): void {
    Object.assign(shader.uniforms, this.uniforms, this.global.uniforms, this.local.uniforms, { irregularShadowMeshToBody: { value: meshToBody },
      irregularShadowReceiver: { value: receiverTile ?? -1 } });
    shader.vertexShader = 'uniform mat4 irregularShadowMeshToBody;\nvarying vec3 vIrregularShadowPosition;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvIrregularShadowPosition = (irregularShadowMeshToBody * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = visibilityGlsl + shader.fragmentShader.replace('#include <lights_fragment_end>', `
#include <lights_fragment_end>
float irregularVisibility = 1.0;
#if NUM_DIR_LIGHTS > 0
irregularVisibility = irregularSolarVisibility();
reflectedLight.directDiffuse *= irregularVisibility;
reflectedLight.directSpecular *= irregularVisibility;
#endif
`).replace('#include <opaque_fragment>', `
if (irregularShadowDebug > 0.5 && irregularShadowDebug < 3.5) outgoingLight = vec3(irregularVisibility);
#include <opaque_fragment>
`);
  }

  private releaseMap(map: ShadowMap): void {
    map.enabled.value = false;
    map.scene.clear();
    map.casters = null;
    map.target?.dispose();
    map.target = null;
    map.depth.value = null;
    map.metadata.value = null;
  }

  invalidateLocalCasters(): void {
    this.local.casters = null;
    this.local.scene.clear();
    this.local.enabled.value = false;
  }

  release(): void {
    this.releaseMap(this.global);
    this.releaseMap(this.local);
    this.localSize = 0;
    this.localHalfWidth = 0;
  }

  dispose(): void {
    this.release();
    this.material.dispose();
  }
}

const visibilityGlsl = `
varying vec3 vIrregularShadowPosition;
uniform sampler2D irregularShadowDepth;
uniform sampler2D irregularShadowCaster;
uniform mat4 irregularShadowView;
uniform float irregularShadowTexel;
uniform float irregularShadowBias;
uniform bool irregularShadowEnabled;
uniform sampler2D irregularLocalDepth;
uniform sampler2D irregularLocalCaster;
uniform mat4 irregularLocalView;
uniform float irregularLocalTexel;
uniform float irregularLocalBias;
uniform bool irregularLocalEnabled;
uniform float irregularLocalDepthLimit;
uniform float irregularLocalStrength;
uniform float irregularLocalFreshness;
uniform float irregularShadowDebug;
uniform float irregularShadowReceiver;
uniform vec3 irregularShadowSun;
uniform float irregularShadowInterior;
uniform float irregularShadowDepthSpan;

float irregularCompare(sampler2D depthMap, sampler2D casterMap, ivec2 pixel, float receiverDepth) {
  float casterDepth = texelFetch(depthMap, pixel, 0).x;
  if (receiverDepth > casterDepth) {
    vec4 metadata = floor(texelFetch(casterMap, pixel, 0) * 255.0 + 0.5);
    float tileId = metadata.b + 256.0 * metadata.a;
    if (tileId != irregularShadowReceiver) {
      casterDepth += (metadata.r + 256.0 * metadata.g) * 0.01 / irregularShadowDepthSpan;
    }
  }
  return step(receiverDepth, casterDepth);
}

vec2 irregularReceiverSlope(vec3 p) {
  vec3 dx = dFdx(p), dy = dFdy(p);
  float det = dx.x * dy.y - dx.y * dy.x;
  return abs(det) > 1e-14
    ? clamp(vec2(dx.z * dy.y - dy.z * dx.y, dx.x * dy.z - dy.x * dx.z) / det, -3.0, 3.0)
    : vec2(0.0);
}

float irregularFilteredVisibility(sampler2D depthMap, sampler2D casterMap, vec3 p, vec2 slope, float texel, float bias, bool closeMap) {
  // Filter comparison results on a continuous grid. Each comparison uses
  // the same texel for depth, caster identity and geometric error.
  if (any(lessThan(p, vec3(0.0))) || any(greaterThanEqual(p, vec3(1.0)))) return 1.0;
  vec2 grid = p.xy / texel - 0.5;
  vec2 f = fract(grid);
  ivec2 base = ivec2(floor(grid));
  ivec2 last = textureSize(depthMap, 0) - 1;
  float visibility = 0.0;
  // A two-texel tent damps close-up shimmer as small rocks move across
  // the light-space grid. Whole-body shadows keep their narrower filter.
  int pad = closeMap ? 1 : 0;
  float radius = float(1 + pad);
  for (int y = -pad; y <= 1 + pad; y++) for (int x = -pad; x <= 1 + pad; x++) {
    ivec2 pixel = clamp(base + ivec2(x, y), ivec2(0), last);
    vec2 uv = (vec2(pixel) + 0.5) * texel;
    vec2 w = (1.0 - abs(vec2(x, y) - f) / radius) / radius;
    visibility += w.x * w.y * irregularCompare(depthMap, casterMap, pixel, p.z + dot(slope, uv - p.xy) - bias);
  }
  return visibility;
}

float irregularSolarVisibility() {
  vec4 position = vec4(vIrregularShadowPosition, 1.0);
  vec3 p = (irregularShadowView * position).xyz * 0.5 + 0.5;
  vec3 q = (irregularLocalView * position).xyz * 0.5 + 0.5;
  // Derivatives must run before per-fragment coverage and occlusion branches.
  vec2 globalSlope = irregularReceiverSlope(p);
  vec2 localSlope = irregularReceiverSlope(q);
  float towardSun = dot(vIrregularShadowPosition, irregularShadowSun);
  vec3 closest = vIrregularShadowPosition - towardSun * irregularShadowSun;
  if (towardSun < 0.0 && dot(closest, closest) < irregularShadowInterior * irregularShadowInterior) return 0.0;
  if (irregularShadowReceiver < 0.0) return 1.0;
  float edge = min(min(q.x, q.y), min(1.0 - q.x, 1.0 - q.y));
  float weight = irregularLocalEnabled
    ? irregularLocalStrength * irregularLocalFreshness * smoothstep(0.015, 0.1, edge)
      * smoothstep(0.0, 0.005, irregularLocalDepthLimit - q.z) : 0.0;
  float local = weight > 0.0
    ? irregularFilteredVisibility(irregularLocalDepth, irregularLocalCaster, q, localSlope, irregularLocalTexel, irregularLocalBias, true) : 1.0;
  if (weight >= 1.0) return local;
  float global = irregularShadowEnabled
    ? irregularFilteredVisibility(irregularShadowDepth, irregularShadowCaster, p, globalSlope, irregularShadowTexel, irregularShadowBias, false) : 1.0;
  return mix(global, local, weight);
}
`;
