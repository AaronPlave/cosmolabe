import * as THREE from 'three';
import type { ImageryLayerInfo } from './ImageryLayers.js';

export class DskBaseMap {
  readonly opacity = { value: 1 };
  private visible = true;
  private configuredOpacity = 1;
  private status: ImageryLayerInfo['status'] = 'idle';
  private requests = 0;
  texture: THREE.Texture | null = null;

  constructor(readonly url: string, readonly attribution: string) {}

  get info(): ImageryLayerInfo {
    return {
      id: 'dsk-basemap', name: 'Normal albedo', attribution: this.attribution,
      role: 'overlay', optional: true, visible: this.visible, opacity: this.configuredOpacity,
      latitudeConvention: 'planetocentric', bounds: null, minZoom: 0, maxLevel: 0,
      metersPerPixel: null, resolutionMeters: null, status: this.status, requests: this.requests,
      failedTiles: this.status === 'failed' ? 1 : 0, description: null, illumination: 'reflectance',
      source: { type: 'registered raster', endpoint: null, layer: null, tileMatrixSet: null }, view: null,
    };
  }

  setVisible(visible: boolean): boolean {
    if (this.visible === visible) return false;
    this.visible = visible;
    this.opacity.value = visible ? this.configuredOpacity : 0;
    return true;
  }

  setOpacity(opacity: number): boolean {
    if (!Number.isFinite(opacity)) return false;
    opacity = THREE.MathUtils.clamp(opacity, 0, 1);
    if (opacity === this.configuredOpacity) return false;
    this.configuredOpacity = opacity;
    this.opacity.value = this.visible ? opacity : 0;
    return true;
  }

  async load(signal: AbortSignal): Promise<THREE.Texture> {
    this.requests++;
    try {
      const response = await fetch(this.url, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      signal.throwIfAborted();
      const objectUrl = URL.createObjectURL(blob);
      let texture: THREE.Texture;
      try {
        texture = await new THREE.TextureLoader().loadAsync(objectUrl);
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      if (signal.aborted) {
        texture.dispose();
        signal.throwIfAborted();
      }
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = THREE.RepeatWrapping;
      // Source rows start at the north pole and run south.
      texture.flipY = false;
      texture.needsUpdate = true;
      this.status = 'ok';
      return this.texture = texture;
    } catch (error) {
      if (!signal.aborted) this.status = 'failed';
      throw error;
    }
  }

  release(): void {
    this.texture?.dispose();
    this.texture = null;
    this.status = 'idle';
  }
}

/** Sample an east-positive, planetocentric map on the existing DSK triangles. */
export function injectDskBaseMap(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  enabled: { value: number },
  fallback?: { meshToBody: THREE.Matrix4; texture: { value: THREE.Texture | null } },
): void {
  shader.uniforms.dskBaseMapEnabled = enabled;
  const varying = 'varying vec3 vDskBodyPosition;\n';
  if (fallback) {
    shader.uniforms.dskFallbackMap = fallback.texture;
    shader.uniforms.dskMeshToBody = { value: fallback.meshToBody };
  }
  shader.vertexShader = varying + (fallback ? 'uniform mat4 dskMeshToBody;\n' : '') +
    shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvDskBodyPosition = ' +
      (fallback ? '(dskMeshToBody * vec4(position, 1.0)).xyz;' : 'position;'));
  shader.fragmentShader = varying + 'uniform float dskBaseMapEnabled;\n' +
    (fallback ? '#define CUBE_HAS_DSK_FALLBACK\nuniform sampler2D dskFallbackMap;\n' : '') + shader.fragmentShader.replace('#include <map_fragment>', `
    vec3 dskP = vDskBodyPosition;
    // GLSL's two-argument atan has undefined results for x = 0 on some GPUs.
    float dskX = abs(dskP.x) < 1e-12 ? 1e-12 : dskP.x;
    vec2 dskUv = vec2(atan(dskP.y, dskX) / (2.0 * PI),
      0.5 - atan(dskP.z, max(length(dskP.xy), 1e-12)) / PI);
    // Remove the one-turn discontinuity from mip gradients at the antimeridian.
    vec2 dskDx = dFdx(dskUv);
    vec2 dskDy = dFdy(dskUv);
    dskDx.x -= round(dskDx.x);
    dskDy.x -= round(dskDy.x);
    vec4 dskSample = textureGrad(${fallback ? 'dskFallbackMap' : 'map'}, dskUv, dskDx, dskDy);
    float dskCoverage = dskSample.a * dskBaseMapEnabled;
    diffuseColor.rgb = mix(diffuseColor.rgb, dskSample.rgb, dskCoverage);
    ${fallback ? '#include <map_fragment>' : ''}
  `);
}
