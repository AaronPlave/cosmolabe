import * as THREE from 'three';
import type { SolarShadowDebugMode, SolarShadowQuality } from './SolarShadowClipmap.js';

export interface IrregularShadowCaster {
  geometry: THREE.BufferGeometry;
  meshToBody: THREE.Matrix4;
  tileId?: number;
  coverageKey?: number;
  errorMeters?: number;
}

export interface IrregularShadowTime {
  et: number;
  sunAt(et: number, out: THREE.Vector3): boolean;
}

// Each target uses four bytes of depth and four bytes of discrete caster
// metadata per texel. Only the close window keeps three time samples.
const timeSlots = ['', 'Other', 'Third'] as const;

const sizes: Record<SolarShadowQuality, readonly [number, number]> = {
  low: [1024, 512], medium: [2048, 1024], high: [3072, 2048],
};

function shadowMap(prefix: string, radius: number) {
  const depth = { value: null as THREE.DepthTexture | null };
  const metadata = { value: null as THREE.Texture | null };
  const view = { value: new THREE.Matrix4() };
  const texel = { value: 0 };
  const bias = { value: 0 };
  const depthLimit = { value: 0 };
  const enabled = { value: false };
  return {
    camera: new THREE.OrthographicCamera(-radius, radius, radius, -radius, radius, 3 * radius),
    scene: new THREE.Scene(), direction: new THREE.Vector3(),
    target: null as THREE.WebGLRenderTarget | null, casters: null as readonly IrregularShadowCaster[] | null,
    depth, metadata, view, texel, bias, depthLimit, enabled,
    uniforms: Object.fromEntries(Object.entries({ Depth: depth, Caster: metadata, View: view, Texel: texel, Bias: bias, DepthLimit: depthLimit, Enabled: enabled })
      .map(([name, uniform]) => [prefix + name, uniform])),
  };
}
type ShadowMap = ReturnType<typeof shadowMap>;

function lightSample() {
  return { epoch: NaN, sun: new THREE.Vector3(), up: new THREE.Vector3(), right: new THREE.Vector3() };
}

class LocalShadowCoverage {
  readonly anchor = new THREE.Vector3();
  readonly right = new THREE.Vector3();
  readonly up = new THREE.Vector3();
  readonly sun = new THREE.Vector3();
  halfWidth = 0;
  size = 0;
  broadFilter = false;

  copy(other: LocalShadowCoverage): void {
    this.anchor.copy(other.anchor);
    this.right.copy(other.right);
    this.up.copy(other.up);
    this.sun.copy(other.sun);
    this.halfWidth = other.halfWidth;
    this.size = other.size;
    this.broadFilter = other.broadFilter;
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
  private readonly models: ShadowMap;
  private readonly localMaps: ShadowMap[];
  private get local() { return this.localMaps[0]; }
  private readonly lightSamples = timeSlots.map(lightSample);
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
  private readonly uniforms = {
    irregularShadowSun: { value: new THREE.Vector3() },
    irregularShadowInterior: { value: 0 },
    irregularShadowDepthSpan: { value: 0 },
    irregularLocalStrength: { value: 0 },
    irregularLocalFreshness: { value: 0 },
    irregularLocalInset: { value: 0 },
    irregularLocalDepthInset: { value: 0 },
    irregularLocalBroad: { value: false },
    irregularLocalDebug: { value: false },
    irregularShadowDebug: { value: 0 },
    irregularShadowTimeWeights: { value: new THREE.Vector3(1, 0, 0) },
  };
  renders = 0;
  localRenders = 0;
  renderMs = 0;

  constructor(private readonly radiusMeters: number, private readonly interiorRadiusMeters = 0, readonly globalOnly = false) {
    this.global = shadowMap('irregularShadow', radiusMeters);
    this.models = shadowMap('irregularModel', radiusMeters);
    this.models.camera.near = radiusMeters * 0.5;
    this.models.camera.far = radiusMeters * 3.5;
    this.localMaps = globalOnly ? [] : timeSlots.map(slot => shadowMap('irregularLocal' + slot, radiusMeters));
    this.uniforms.irregularShadowDepthSpan.value = 2 * radiusMeters;
  }

  setDebug(mode: SolarShadowDebugMode): void { this.uniforms.irregularShadowDebug.value = mode; }

  /** Red is normalized visibility on valid coverage. Green is its blend weight. */
  /** A diagnostic view is drawn as an as-is colour. */
  get showsDiagnostic(): boolean { return this.uniforms.irregularLocalDebug.value || this.uniforms.irregularShadowDebug.value > 0; }
  setLocalDebug(enabled: boolean): void { this.uniforms.irregularLocalDebug.value = enabled; }

  get hasLocalWindow(): boolean { return this.localSize > 0; }

  get ready(): boolean { return this.global.enabled.value; }
  get stats() {
    return { globalRenders: this.renders, localRenders: this.localRenders, renderMs: this.renderMs,
      localWidthMeters: this.localHalfWidth * 2, localReady: this.local?.enabled.value === true && this.uniforms.irregularLocalFreshness.value > 0,
      localTexelMeters: this.localHalfWidth * 2 / (this.localSize || 1),
      localStrength: this.uniforms.irregularLocalStrength.value,
      globalSize: this.global.target?.width ?? 0, localSize: this.localSize,
      modelSize: this.models.target?.width ?? 0, modelCasters: this.models.casters?.length ?? 0,
      bytes: 8 * [this.global, this.models, ...this.localMaps].reduce((sum, map) => sum + (map.target?.width ?? 0) ** 2, 0) };
  }

  suspend(): void {
    this.releaseMap(this.global);
    this.releaseMap(this.models);
    for (const map of this.localMaps) this.releaseMap(map);
    this.localSize = 0;
  }

  /** Independent of the terrain cut so moving meshes never invalidate terrain depth. */
  updateModels(renderer: THREE.WebGLRenderer, sun: THREE.Vector3, casters: readonly IrregularShadowCaster[]): void {
    const map = this.models;
    if (casters.length === 0 || !sun.lengthSq() || renderer.getContext().isContextLost()) {
      this.releaseMap(map);
      return;
    }
    const first = new THREE.Vector3().setFromMatrixPosition(casters[0].meshToBody);
    const size = Math.min(512, renderer.capabilities.maxTextureSize);
    const halfWidth = 16;
    const texel = 2 * halfWidth / size;
    const x = Math.round(first.dot(this.lightRight) / texel) * texel;
    const y = Math.round(first.dot(this.lightUp) / texel) * texel;
    const old = map.casters;
    const unchanged = old?.length === casters.length && casters.every((caster, i) =>
      caster.geometry === old[i].geometry && caster.meshToBody.equals(old[i].meshToBody));
    this.draw(map, renderer, sun, this.lightUp, unchanged ? old : casters, size, halfWidth, x, y, true);
    map.bias.value = 0.006 / (map.camera.far - map.camera.near);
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
    maxTextureSize: number, receiverRangeMeters: number, pixelAngle = Infinity): void {
    const eyeRadius = eyeMeters.length() / this.radiusMeters;
    this.uniforms.irregularLocalStrength.value = 0;
    if (this.globalOnly || !sun || quality === 'off' || !sun.lengthSq() || eyeRadius >= 1.22) {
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
    // Broad windows span more occluders. Reduce their detail before they
    // can consume the shared mesh cache during the transition to orbit.
    const windowLimit = halfWidth >= 8 * minimum ? 512 : halfWidth >= 4 * minimum ? 1024 : 2048;
    const size = Math.min(sizes[quality][1], windowLimit, maxTextureSize);
    const texel = 2 * halfWidth / size;
    const globalTexel = this.globalTexelMeters(quality, maxTextureSize);
    const localCasterError = this.casterErrorForWindow(halfWidth, size);
    // A broad window can improve the caster approximation even when its
    // texel spacing is close to the global map. Require a useful gain in
    // at least one, and favor a single representation over the overlap.
    const gain = Math.max(globalTexel / texel, 3 * globalTexel / localCasterError);
    const benefit = THREE.MathUtils.smoothstep(gain, 1.25, 2);
    const strength = benefit * (1 - THREE.MathUtils.smoothstep(eyeRadius, 1.13, 1.22));
    if (strength <= 0) {
      this.localSize = 0;
      this.localHalfWidth = halfWidth;
      return;
    }
    this.uniforms.irregularLocalStrength.value = strength;
    this.projected.set(receiver.dot(this.lightRight), receiver.dot(this.lightUp));
    this.projectedAnchor.set(this.anchor.dot(this.lightRight), this.anchor.dot(this.lightUp));
    if (halfWidth !== this.localHalfWidth || size !== this.localSize
      || this.projectedAnchor.distanceTo(this.projected) > halfWidth * 0.28) {
      this.anchor.copy(receiver);
    }
    this.localHalfWidth = halfWidth;
    this.localSize = size;
    const coverage = this.desiredCoverage;
    // Use a fixed filter for the committed window. Hysteresis keeps a
    // small dolly from alternating between the two kernels.
    const footprint = receiverRangeMeters * pixelAngle;
    coverage.broadFilter = halfWidth >= 4 * minimum && footprint < texel * (coverage.broadFilter ? 0.9 : 0.75);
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

  get broadLocalWindow(): boolean { return this.localHalfWidth >= this.radiusMeters * 0.32; }

  get localCasterErrorMeters(): number {
    return this.casterErrorForWindow(this.localHalfWidth, this.localSize);
  }

  private casterErrorForWindow(halfWidth: number, size: number): number {
    return Math.max(0.011, (halfWidth >= this.radiusMeters * 0.32 ? 2 : 1) * halfWidth / size);
  }

  globalTexelMeters(quality: SolarShadowQuality, maxTextureSize: number): number {
    return 2 * this.radiusMeters / Math.min(sizes[quality][0], maxTextureSize);
  }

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
    quality: 'off' | SolarShadowQuality, localCasters?: readonly IrregularShadowCaster[] | null, time?: IrregularShadowTime): void {
    if (quality === 'off' || !sun.lengthSq() || renderer.getContext().isContextLost()) {
      this.release();
      return;
    }
    this.orient(sun);
    const samples = this.localSize && time ? this.sampleLight(time, sun) : null;
    const count = samples ? samples.length : 1;
    const globalSize = Math.min(sizes[quality][0], renderer.capabilities.maxTextureSize);
    // An orbital shadow texel can cover several screen pixels. Updating
    // only after the Sun crosses one texel makes the whole map jump together.
    if (casters?.length) {
      if (this.draw(this.global, renderer, sun, this.lightUp, casters, globalSize, this.radiusMeters, 0, 0, true)) this.renders++;
    } else this.global.enabled.value = false;
    if (this.globalOnly) return;
    if (!samples) this.uniforms.irregularShadowTimeWeights.value.set(1, 0, 0);
    const coverage = this.committedCoverage;
    if (localCasters?.length) coverage.copy(this.desiredCoverage);
    // Keep the previous guarded window during a zoom-driven size change.
    // An explicit quality or hardware limit still retires oversized maps.
    if (!this.localSize || coverage.size > Math.min(sizes[quality][1], renderer.capabilities.maxTextureSize)) {
      for (const map of this.localMaps) this.releaseMap(map);
      return;
    }
    for (const map of this.localMaps.slice(count)) this.releaseMap(map);
    const castersForWindow = localCasters?.length ? localCasters : this.local.casters;
    if (!castersForWindow?.length) return;
    const drift = samples
      ? Math.max(...samples.map(sample => coverage.drift(sample.right, sample.up, sample.sun, this.radiusMeters)))
      : coverage.drift(this.lightRight, this.lightUp, sun, this.radiusMeters);
    // Keep the portion of the committed column proved by its old caster cut.
    // Excess drift removes coverage from the sides and the downstream floor first.
    const inset = Math.max(0, drift - coverage.guard);
    this.uniforms.irregularLocalInset.value = inset / (2 * coverage.halfWidth);
    this.uniforms.irregularLocalDepthInset.value = inset / (2 * this.radiusMeters);
    this.uniforms.irregularLocalBroad.value = coverage.broadFilter;
    this.uniforms.irregularLocalFreshness.value = 1 - THREE.MathUtils.smoothstep(inset, 0.8 * coverage.halfWidth, coverage.halfWidth);
    if (inset < coverage.halfWidth) {
      for (let i = 0; i < count; i++) {
        const sample = samples?.[i];
        this.drawLocal(this.localMaps[i], renderer, castersForWindow, sample?.sun ?? sun,
          sample?.up ?? this.lightUp, sample?.right ?? this.lightRight, !!sample);
      }
    }
  }

  private sampleLight(time: IrregularShadowTime, sun: THREE.Vector3) {
    // The three overlapping quadratic weights preserve constant and linear
    // signals. At a boundary only the zero-weight slot needs a new raster.
    const step = 4;
    const center = Math.floor(time.et / step + 0.5);
    const fraction = time.et / step - center;
    const weights = this.uniforms.irregularShadowTimeWeights.value;
    for (let offset = -1; offset <= 1; offset++) {
      const index = center + offset;
      const slot = THREE.MathUtils.euclideanModulo(index, timeSlots.length);
      const epoch = index * step;
      const sample = this.lightSamples[slot];
      if (sample.epoch !== epoch) {
        if (!time.sunAt(epoch, sample.sun)) {
          sample.epoch = NaN;
          return null;
        }
        sample.up.copy(this.lightUp).addScaledVector(sample.sun, -this.lightUp.dot(sample.sun)).normalize();
        sample.right.crossVectors(sample.up, sample.sun).normalize();
        sample.epoch = epoch;
      }
      if (sample.sun.distanceToSquared(sun) > 0.003 ** 2) return null;
      const weight = offset === 0 ? 0.75 - fraction ** 2 : 0.5 * (0.5 + offset * fraction) ** 2;
      weights.setComponent(slot, weight);
    }
    return this.lightSamples;
  }

  private drawLocal(map: ShadowMap, renderer: THREE.WebGLRenderer, casters: readonly IrregularShadowCaster[],
    sun: THREE.Vector3, up: THREE.Vector3, right: THREE.Vector3, exact: boolean): void {
    const { anchor, halfWidth, size } = this.committedCoverage;
    const texel = 2 * halfWidth / size;
    const x = Math.round(anchor.dot(right) / texel) * texel;
    const y = Math.round(anchor.dot(up) / texel) * texel;
    if (this.draw(map, renderer, sun, up, casters, size, halfWidth, x, y, exact)) this.localRenders++;
    map.depthLimit.value = 0.5 - (anchor.dot(map.direction) - halfWidth * 1.5) / (2 * this.radiusMeters);
  }

  private draw(map: ShadowMap, renderer: THREE.WebGLRenderer, sun: THREE.Vector3, up: THREE.Vector3,
    casters: readonly IrregularShadowCaster[], size: number, halfWidth: number, x: number, y: number, exact: boolean): boolean {
    let dirty = !map.enabled.value;
    if (map.casters !== casters) {
      map.casters = casters;
      map.scene.clear();
      for (const { geometry, meshToBody, coverageKey = 0, errorMeters = 0 } of casters) {
        const mesh = new THREE.Mesh(geometry, this.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(meshToBody);
        // Two bytes each for caster error (centimetres) and the coverage path.
        const errorCm = Math.min(65535, Math.ceil(errorMeters * 100));
        mesh.onBeforeRender = () => {
          this.material.uniforms.casterMetadata.value.set(errorCm & 255, errorCm >> 8, coverageKey & 255, coverageKey >> 8).divideScalar(255);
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
    const tolerance = exact ? 0 : (halfWidth / (size * this.radiusMeters)) ** 2;
    if (!dirty && left === camera.left && bottom === camera.bottom && x + halfWidth === camera.right
      && map.direction.distanceToSquared(sun) <= tolerance) return false;
    const begin = performance.now();
    map.direction.copy(sun);
    camera.position.copy(sun).multiplyScalar(2 * this.radiusMeters);
    camera.up.copy(up);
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
    meshToBody: THREE.Matrix4, receiverTile: number | null = 0, coverageKey = 0): void {
    Object.assign(shader.uniforms, this.uniforms,
      this.global.uniforms, this.models.uniforms, ...this.localMaps.map(map => map.uniforms),
      { irregularShadowMeshToBody: { value: meshToBody }, irregularShadowMappedReceiver: { value: receiverTile !== null },
        irregularShadowCoverageKey: { value: coverageKey } });
    shader.vertexShader = 'uniform mat4 irregularShadowMeshToBody;\nvarying vec3 vIrregularShadowPosition;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvIrregularShadowPosition = (irregularShadowMeshToBody * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = (this.globalOnly ? '#define IRREGULAR_GLOBAL_ONLY\n' : '') + visibilityGlsl + shader.fragmentShader.replace('#include <lights_fragment_end>', `
#include <lights_fragment_end>
float irregularVisibility = 1.0;
vec2 irregularLocalResult = vec2(0.0);
#if NUM_DIR_LIGHTS > 0
irregularVisibility = irregularSolarVisibility(irregularLocalResult,
  any(notEqual(reflectedLight.directDiffuse, vec3(0.0))) || any(notEqual(reflectedLight.directSpecular, vec3(0.0))));
reflectedLight.directDiffuse *= irregularVisibility;
reflectedLight.directSpecular *= irregularVisibility;
#endif
`).replace('#include <opaque_fragment>', `
if (irregularLocalDebug) outgoingLight = vec3(irregularLocalResult, 0.0);
else if (irregularShadowDebug > 0.5 && irregularShadowDebug < 3.5) outgoingLight = vec3(irregularVisibility);
#ifdef SURFACE_BAKED_DISPLAY
if (irregularLocalDebug || (irregularShadowDebug > 0.5 && irregularShadowDebug < 3.5)) surfaceShownAsIs = outgoingLight;
#endif
#include <opaque_fragment>
`);
  }

  private releaseMap(map: ShadowMap): void {
    map.enabled.value = false;
    if (!map.target) return;
    map.scene.clear();
    map.casters = null;
    map.target.dispose();
    map.target = null;
    map.depth.value = null;
    map.metadata.value = null;
  }

  invalidateLocalCasters(): void {
    for (const map of this.localMaps) {
      map.casters = null;
      map.scene.clear();
      map.enabled.value = false;
    }
  }

  release(): void {
    this.suspend();
    for (const sample of this.lightSamples) sample.epoch = NaN;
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
#ifdef IRREGULAR_GLOBAL_ONLY
#define irregularShadowCaster irregularShadowDepth
#else
uniform sampler2D irregularShadowCaster;
#endif
uniform mat4 irregularShadowView;
uniform float irregularShadowTexel;
uniform float irregularShadowBias;
uniform bool irregularShadowEnabled;
uniform sampler2D irregularModelDepth;
uniform mat4 irregularModelView;
uniform float irregularModelTexel;
uniform float irregularModelBias;
uniform bool irregularModelEnabled;
#ifndef IRREGULAR_GLOBAL_ONLY
${timeSlots.map(slot => `uniform sampler2D irregularLocal${slot}Depth;
uniform sampler2D irregularLocal${slot}Caster;
uniform mat4 irregularLocal${slot}View;
uniform float irregularLocal${slot}Texel;
uniform float irregularLocal${slot}Bias;
uniform bool irregularLocal${slot}Enabled;
uniform float irregularLocal${slot}DepthLimit;`).join('\n')}
uniform float irregularLocalStrength;
uniform float irregularLocalFreshness;
uniform float irregularLocalInset;
uniform float irregularLocalDepthInset;
uniform bool irregularLocalBroad;
uniform vec3 irregularShadowTimeWeights;
uniform highp uint irregularShadowCoverageKey;
#endif
uniform bool irregularLocalDebug;
uniform float irregularShadowDebug;
uniform bool irregularShadowMappedReceiver;
uniform vec3 irregularShadowSun;
uniform float irregularShadowInterior;
uniform float irregularShadowDepthSpan;

float irregularCompare(sampler2D depthMap, sampler2D casterMap, ivec2 pixel, float receiverDepth) {
  float casterDepth = texelFetch(depthMap, pixel, 0).x;
#ifndef IRREGULAR_GLOBAL_ONLY
  if (receiverDepth > casterDepth) {
    vec4 metadata = floor(texelFetch(casterMap, pixel, 0) * 255.0 + 0.5);
    uint casterKey = uint(metadata.b + 256.0 * metadata.a);
    uint receiverKey = irregularShadowCoverageKey;
    uint prefixEnd = max(casterKey & (0u - casterKey), receiverKey & (0u - receiverKey));
    bool overlappingLod = casterKey != 0u && receiverKey != 0u && casterKey != receiverKey
      && (casterKey ^ receiverKey) < 2u * prefixEnd;
    if (overlappingLod) {
      // Allow near-coincident approximations of the same surface. Across
      // the outer half of the error range, reduce confidence that this is
      // self-shadowing instead of treating the entire range as lit.
      float error = (metadata.r + 256.0 * metadata.g) * 0.01 / irregularShadowDepthSpan;
      if (error > 0.0) return 1.0 - smoothstep(0.5 * error, error, receiverDepth - casterDepth);
    }
  }
#endif
  return step(receiverDepth, casterDepth);
}

vec2 irregularReceiverSlope(vec3 dx, vec3 dy) {
  float det = dx.x * dy.y - dx.y * dy.x;
  return abs(det) > 1e-14
    ? clamp(vec2(dx.z * dy.y - dy.z * dx.y, dx.x * dy.z - dy.x * dx.z) / det, -3.0, 3.0)
    : vec2(0.0);
}

vec2 irregularTentIntegral(vec2 x) {
  vec2 tail = max(1.0 - abs(x), 0.0);
  vec2 area = 0.5 * tail * tail;
  return mix(area, 1.0 - area, step(0.0, x));
}

vec2 irregularProjectedFootprint(vec3 dx, vec3 dy, float texel) {
  return (abs(dx.xy) + abs(dy.xy)) / max(texel, 1e-10);
}

vec2 irregularGlobalFootprint(vec3 dx, vec3 dy, vec2 slope) {
  vec2 screenPixel = irregularProjectedFootprint(dx, dy, irregularShadowTexel);
  // On a grazing receiver, one texel spans a larger depth interval. Widen
  // the comparison footprint along that gradient to suppress undersampled
  // transitions without offsetting the depth test or widening flat surfaces.
  // Fade the added support out on finer global maps and where one shadow
  // texel already spans many display pixels.
  float undersampling = smoothstep(0.05, 0.15, irregularShadowTexel * irregularShadowDepthSpan)
    * smoothstep(0.04, 0.12, max(screenPixel.x, screenPixel.y));
  vec2 grazingPixel = 1.0 + 0.9 * undersampling * smoothstep(0.15, 1.5, abs(slope));
  return max(screenPixel, grazingPixel);
}

float irregularFilteredVisibility(sampler2D depthMap, sampler2D casterMap, vec3 p, vec2 slope, float texel, float bias, vec2 footprint) {
  // Filter comparison results on a continuous grid. Each comparison uses
  // the same texel for depth, caster identity and geometric error.
  if (any(lessThan(p, vec3(0.0))) || any(greaterThanEqual(p, vec3(1.0)))) return 1.0;
  vec2 grid = p.xy / texel - 0.5;
  ivec2 last = textureSize(depthMap, 0) - 1;
  // Integrating the tent over one texel gives the same quadratic kernel
  // as magnification. Beyond two texels, taper and renormalize within
  // the four-tap support so switching an outer tap cannot cause a jump.
  if (max(footprint.x, footprint.y) > 1.0) {
    vec2 width = clamp(footprint, 1.0, 4.0);
    vec2 halfWidth = 0.5 * width;
    ivec2 base = ivec2(floor(grid));
    vec2 offset = vec2(base) - grid;
    vec2 weights[4];
    vec2 supportFade = max(0.5 * (width - 2.0), 1e-6);
    vec2 sum = vec2(0.0);
    for (int i = 0; i < 4; i++) {
      vec2 d = offset + float(i - 1);
      vec2 mass = (irregularTentIntegral(d + halfWidth) - irregularTentIntegral(d - halfWidth)) / width;
      weights[i] = mass * clamp((2.0 - abs(d)) / supportFade, 0.0, 1.0);
      sum += weights[i];
    }
    float visibility = 0.0;
    for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
      float weight = weights[x].x * weights[y].y;
      if (weight <= 0.0) continue;
      ivec2 pixel = clamp(base + ivec2(x - 1, y - 1), ivec2(0), last);
      vec2 uv = (vec2(pixel) + 0.5) * texel;
      visibility += weight * irregularCompare(depthMap, casterMap, pixel, p.z + dot(slope, uv - p.xy) - bias);
    }
    return visibility / (sum.x * sum.y);
  }
  ivec2 base = ivec2(floor(grid + 0.5));
  vec2 f = grid - vec2(base);
  float visibility = 0.0;
  // The quadratic kernel blends nine comparisons with continuous slopes.
  vec2 left = 0.5 - f, right = 0.5 + f;
  vec2 weights[3] = vec2[3](0.5 * left * left, 0.75 - f * f, 0.5 * right * right);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 pixel = clamp(base + ivec2(x, y), ivec2(0), last);
    vec2 uv = (vec2(pixel) + 0.5) * texel;
    vec2 w = vec2(weights[x + 1].x, weights[y + 1].y);
    visibility += w.x * w.y * irregularCompare(depthMap, casterMap, pixel, p.z + dot(slope, uv - p.xy) - bias);
  }
  return visibility;
}

#ifndef IRREGULAR_GLOBAL_ONLY
// Temporal samples already integrate motion across three grids. The broad
// window's projected pixels are small compared to its texels. Use four
// comparisons instead of integrating a wide spatial kernel on every grid.
float irregularBroadLocalVisibility(sampler2D depthMap, sampler2D casterMap, vec3 p, vec2 slope, float texel, float bias) {
  vec2 grid = p.xy / texel - 0.5;
  ivec2 base = ivec2(floor(grid));
  vec2 phase = fract(grid);
  ivec2 last = textureSize(depthMap, 0) - 1;
  float visibility = 0.0;
  for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) {
    ivec2 pixel = clamp(base + ivec2(x, y), ivec2(0), last);
    vec2 uv = (vec2(pixel) + 0.5) * texel;
    vec2 w = mix(1.0 - phase, phase, vec2(x, y));
    visibility += w.x * w.y * irregularCompare(depthMap, casterMap, pixel, p.z + dot(slope, uv - p.xy) - bias);
  }
  return visibility;
}

vec2 irregularLocalSample(vec4 position, vec3 bodyDx, vec3 bodyDy, sampler2D depthMap, sampler2D casterMap, mat4 view,
    float texel, float bias, float depthLimit) {
  vec3 q = (view * position).xyz * 0.5 + 0.5;
  float edge = min(min(q.x, q.y), min(1.0 - q.x, 1.0 - q.y));
  float weight = irregularLocalStrength * irregularLocalFreshness * smoothstep(0.015, 0.1, edge - irregularLocalInset)
    * smoothstep(0.0, 0.005, depthLimit - q.z - irregularLocalDepthInset);
  if (weight <= 0.0) return vec2(0.0);
  vec3 dx = mat3(view) * bodyDx, dy = mat3(view) * bodyDy;
  vec2 slope = irregularReceiverSlope(dx, dy);
  float visibility = irregularLocalBroad
    ? irregularBroadLocalVisibility(depthMap, casterMap, q, slope, texel, bias)
    : irregularFilteredVisibility(depthMap, casterMap, q, slope, texel, bias, irregularProjectedFootprint(dx, dy, texel));
  return vec2(visibility * weight, weight);
}
#endif

float irregularModelVisibility() {
  if (!irregularModelEnabled) return 1.0;
  vec3 q = (irregularModelView * vec4(vIrregularShadowPosition, 1.0)).xyz * 0.5 + 0.5;
  if (any(lessThanEqual(q, vec3(0.0))) || any(greaterThanEqual(q, vec3(1.0)))) return 1.0;
  float lit = 0.0;
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      vec2 uv = q.xy + vec2(float(x), float(y)) * irregularModelTexel;
      lit += step(q.z - irregularModelBias, texture2D(irregularModelDepth, uv).r);
    }
  }
  return lit / 9.0;
}

float irregularSolarVisibility(out vec2 debugLocal, bool directLight) {
  debugLocal = vec2(0.0);
  bool hasMap = irregularShadowEnabled;
#ifndef IRREGULAR_GLOBAL_ONLY
  hasMap = hasMap || irregularLocalEnabled;
#endif
  bool mapped = hasMap && (irregularShadowMappedReceiver || irregularLocalDebug);
  // Orthographic light projections are affine. Compute the derivatives
  // once in uniform control flow, and only when a map can be sampled.
  vec3 bodyDx = vec3(0.0), bodyDy = vec3(0.0);
  if (mapped) {
    bodyDx = 0.5 * dFdx(vIrregularShadowPosition);
    bodyDy = 0.5 * dFdy(vIrregularShadowPosition);
  }
  if (!irregularLocalDebug) {
    if (!directLight && irregularShadowDebug <= 0.5) return 1.0;
    float towardSun = dot(vIrregularShadowPosition, irregularShadowSun);
    vec3 closest = vIrregularShadowPosition - towardSun * irregularShadowSun;
    if (towardSun < 0.0 && dot(closest, closest) < irregularShadowInterior * irregularShadowInterior) return 0.0;
  }
  float modelVisibility = irregularModelVisibility();
  if (!mapped) return modelVisibility;
  vec4 position = vec4(vIrregularShadowPosition, 1.0);
  vec2 local = vec2(0.0);
#ifndef IRREGULAR_GLOBAL_ONLY
${timeSlots.map((slot, i) => `  if (irregularShadowTimeWeights[${i}] > 0.0 && irregularLocalEnabled && irregularLocal${slot}Enabled)
    local += irregularShadowTimeWeights[${i}] * irregularLocalSample(position, bodyDx, bodyDy,
      irregularLocal${slot}Depth, irregularLocal${slot}Caster, irregularLocal${slot}View,
      irregularLocal${slot}Texel, irregularLocal${slot}Bias, irregularLocal${slot}DepthLimit);`).join('\n')}
  if (irregularLocalDebug) {
    debugLocal = vec2(local.y > 0.0 ? local.x / local.y : 0.0, local.y);
    return 1.0;
  }
  // Multiplying and summing the time weights can round unit coverage
  // below one. Avoid sampling the global map just to apply roundoff.
  if (local.y >= 0.99999) return min(modelVisibility, local.x / local.y);
#endif
  if (!irregularShadowEnabled) return min(modelVisibility, local.x + (1.0 - local.y));
  vec3 p = (irregularShadowView * position).xyz * 0.5 + 0.5;
  vec3 dx = mat3(irregularShadowView) * bodyDx, dy = mat3(irregularShadowView) * bodyDy;
  vec2 slope = irregularReceiverSlope(dx, dy);
  float global = irregularFilteredVisibility(irregularShadowDepth, irregularShadowCaster, p, slope,
    irregularShadowTexel, irregularShadowBias, irregularGlobalFootprint(dx, dy, slope));
  return min(modelVisibility, local.x + (1.0 - local.y) * global);
}
`;
