import * as THREE from 'three';
import type { SolarShadowDebugMode, SolarShadowQuality } from './SolarShadowClipmap.js';

export interface IrregularShadowCaster {
  geometry: THREE.BufferGeometry;
  meshToBody: THREE.Matrix4;
  tileId?: number;
  errorMeters?: number;
}

const sizes: Record<SolarShadowQuality, number> = { low: 1024, medium: 2048, high: 4096 };

/** Body-fixed directional visibility with a proven interior sphere as fallback. */
export class IrregularSolarShadow {
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.OrthographicCamera;
  private readonly material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { casterMetadata: { value: new THREE.Vector4() } },
    vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform vec4 casterMetadata; void main() { gl_FragColor = casterMetadata; }',
  });
  private readonly direction = new THREE.Vector3();
  private casters: readonly IrregularShadowCaster[] | null = null;
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly uniforms = {
    irregularShadowDepth: { value: null as THREE.DepthTexture | null },
    irregularShadowCaster: { value: null as THREE.Texture | null },
    irregularShadowView: { value: new THREE.Matrix4() },
    irregularShadowTexel: { value: 0 },
    irregularShadowBias: { value: 0 },
    irregularShadowEnabled: { value: false },
    irregularShadowSun: { value: new THREE.Vector3() },
    irregularShadowInterior: { value: 0 },
    irregularShadowDepthSpan: { value: 0 },
    irregularShadowDebug: { value: 0 },
  };
  renders = 0;
  renderMs = 0;

  constructor(private readonly radiusMeters: number, private readonly interiorRadiusMeters = 0) {
    const r = radiusMeters;
    this.camera = new THREE.OrthographicCamera(-r, r, r, -r, r, 3 * r);
    this.uniforms.irregularShadowDepthSpan.value = 2 * r;
  }

  setDebug(mode: SolarShadowDebugMode): void { this.uniforms.irregularShadowDebug.value = mode; }

  get ready(): boolean { return this.uniforms.irregularShadowEnabled.value; }

  suspend(): void { this.uniforms.irregularShadowEnabled.value = false; }

  setSun(sun: THREE.Vector3, natural: boolean): void {
    this.uniforms.irregularShadowSun.value.copy(sun);
    this.uniforms.irregularShadowInterior.value = natural && sun.lengthSq() ? this.interiorRadiusMeters : 0;
  }

  update(renderer: THREE.WebGLRenderer, sun: THREE.Vector3, casters: readonly IrregularShadowCaster[] | null, quality: 'off' | SolarShadowQuality): void {
    if (quality === 'off' || !casters?.length || !sun.lengthSq() || renderer.getContext().isContextLost()) {
      this.suspend();
      return;
    }
    const size = Math.min(sizes[quality], renderer.capabilities.maxTextureSize);
    let dirty = !this.ready;
    if (this.casters !== casters) {
      this.casters = casters;
      this.scene.clear();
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
        this.scene.add(mesh);
      }
      dirty = true;
    }
    if (this.target?.width !== size) {
      this.target?.dispose();
      const depthTexture = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
      this.target = new THREE.WebGLRenderTarget(size, size, { depthTexture, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      this.uniforms.irregularShadowDepth.value = depthTexture;
      this.uniforms.irregularShadowCaster.value = this.target.texture;
      this.uniforms.irregularShadowTexel.value = 1 / size;
      // Tolerance in normalized depth, on a map spanning the same length in XY and Z.
      this.uniforms.irregularShadowBias.value = 0.75 / size;
      dirty = true;
    }
    // Reuse the map while the maximum movement of a receiver is below half a texel.
    if (!dirty && this.direction.distanceToSquared(sun) <= (1 / size) ** 2) return;
    const begin = performance.now();
    this.direction.copy(sun);
    this.camera.position.copy(sun).multiplyScalar(2 * this.radiusMeters);
    // Transport the previous map's vertical axis to avoid a roll discontinuity
    // if the Sun passes near a pole.
    this.camera.up.addScaledVector(sun, -this.camera.up.dot(sun));
    if (this.camera.up.lengthSq() < 1e-6) {
      this.camera.up.set(0, 0, 1).addScaledVector(sun, -sun.z);
      if (this.camera.up.lengthSq() < 1e-6) this.camera.up.set(0, 1, 0).addScaledVector(sun, -sun.y);
    }
    this.camera.up.normalize();
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    this.uniforms.irregularShadowView.value.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    const previous = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
    const autoClear = renderer.autoClear;
    try {
      renderer.setRenderTarget(this.target);
      renderer.autoClear = false;
      renderer.clear(false, true, false);
      renderer.render(this.scene, this.camera);
      this.uniforms.irregularShadowEnabled.value = true;
      this.renders++;
    } finally {
      renderer.setRenderTarget(previous, face, mip);
      renderer.autoClear = autoClear;
      this.renderMs += performance.now() - begin;
    }
  }

  inject(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
    meshToBody: THREE.Matrix4, receiverTile: number | null = 0): void {
    Object.assign(shader.uniforms, this.uniforms, { irregularShadowMeshToBody: { value: meshToBody },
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

  release(): void {
    this.suspend();
    this.scene.clear();
    this.casters = null;
    this.target?.dispose();
    this.target = null;
    this.uniforms.irregularShadowDepth.value = null;
    this.uniforms.irregularShadowCaster.value = null;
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
uniform float irregularShadowDebug;
uniform float irregularShadowReceiver;
uniform vec3 irregularShadowSun;
uniform float irregularShadowInterior;
uniform float irregularShadowDepthSpan;
float irregularSolarVisibility() {
  // Only block rays that enter a known solid part of the body. Slopes and
  // elevated peaks near the limb still receive direct light with detail off.
  float towardSun = dot(vIrregularShadowPosition, irregularShadowSun);
  vec3 closest = vIrregularShadowPosition - towardSun * irregularShadowSun;
  if (towardSun < 0.0 && dot(closest, closest) < irregularShadowInterior * irregularShadowInterior) return 0.0;
  if (!irregularShadowEnabled || irregularShadowReceiver < 0.0) return 1.0;
  vec3 p = (irregularShadowView * vec4(vIrregularShadowPosition, 1.0)).xyz * 0.5 + 0.5;
  // Compare neighboring depth samples against the receiver's local plane. A
  // bounded slope avoids unstable offsets on triangles edge-on to the Sun.
  vec3 dx = dFdx(p), dy = dFdy(p);
  float det = dx.x * dy.y - dx.y * dy.x;
  vec2 slope = abs(det) > 1e-14
    ? clamp(vec2(dx.z * dy.y - dy.z * dx.y, dx.x * dy.z - dy.x * dx.z) / det, -3.0, 3.0)
    : vec2(0.0);
  if (any(lessThan(p, vec3(0.0))) || any(greaterThanEqual(p, vec3(1.0)))) return 1.0;
  vec2 centre = (floor(p.xy / irregularShadowTexel) + 0.5) * irregularShadowTexel;
  float visible = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 uv = centre + vec2(float(x), float(y)) * irregularShadowTexel;
    float receiverDepth = p.z + dot(slope, uv - p.xy) - irregularShadowBias;
    float casterDepth = texture2D(irregularShadowDepth, uv).x;
    if (receiverDepth > casterDepth) {
      vec4 metadata = floor(texture2D(irregularShadowCaster, uv) * 255.0 + 0.5);
      float tileId = metadata.b + 256.0 * metadata.a;
      // A different LOD can protrude over a depression in the receiver. Use
      // its own simplification error for this ambiguous depth comparison.
      if (tileId != irregularShadowReceiver) {
        casterDepth += (metadata.r + 256.0 * metadata.g) * 0.01 / irregularShadowDepthSpan;
      }
    }
    visible += step(receiverDepth, casterDepth);
  }
  return visible / 9.0;
}
`;
