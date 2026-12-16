import * as THREE from 'three';
import type { ImageryInterpolation, ImageryLayerInfo } from './ImageryLayers.js';

export interface DskBaseMapDetails {
  /** Layer name; "Normal albedo" when absent. */
  name?: string;
  description: string;
  resolutionMeters: number;
  attribution: string;
}

export class DskBaseMap {
  readonly opacity = { value: 1 };
  readonly nearest = { value: false };
  interpolationSupported = false;
  private visible = true;
  private configuredOpacity = 1;
  private status: ImageryLayerInfo['status'] = 'idle';
  private requests = 0;
  texture: THREE.Texture | null = null;

  constructor(readonly url: string, readonly attribution: string, private readonly details?: DskBaseMapDetails) {}

  get info(): ImageryLayerInfo {
    return {
      id: 'dsk-basemap', name: this.details?.name ?? 'Normal albedo', attribution: this.attribution,
      role: 'overlay', optional: true, visible: this.visible, opacity: this.configuredOpacity,
      latitudeConvention: 'planetocentric', bounds: null, minZoom: 0, maxLevel: 0,
      metersPerPixel: null, resolutionMeters: this.details?.resolutionMeters ?? null, status: this.status, requests: this.requests,
      failedTiles: this.status === 'failed' ? 1 : 0, description: this.details?.description ?? null, illumination: 'reflectance',
      ...(this.interpolationSupported ? { interpolation: this.nearest.value ? 'nearest' : 'smooth' } as const : {}),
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

  setInterpolation(interpolation: ImageryInterpolation): boolean {
    if (!this.interpolationSupported || (interpolation !== 'smooth' && interpolation !== 'nearest')) return false;
    const nearest = interpolation === 'nearest';
    if (this.nearest.value === nearest) return false;
    this.nearest.value = nearest;
    return true;
  }

  async load(signal: AbortSignal): Promise<THREE.Texture> {
    this.requests++;
    try {
      const response = await fetch(this.url, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      signal.throwIfAborted();
      let texture: THREE.Texture;
      if (typeof createImageBitmap === 'function') {
        // Decode off the main thread; an <img> decodes during the GL upload.
        const bitmap = await createImageBitmap(blob, { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        texture = new THREE.Texture(bitmap);
        texture.addEventListener('dispose', () => bitmap.close());
      } else {
        const objectUrl = URL.createObjectURL(blob);
        try {
          texture = await new THREE.TextureLoader().loadAsync(objectUrl);
        } finally {
          URL.revokeObjectURL(objectUrl);
        }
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
  nearest: { value: boolean },
  fallback?: { meshToBody: THREE.Matrix4; texture: { value: THREE.Texture | null } },
): void {
  shader.uniforms.dskBaseMapEnabled = enabled;
  shader.uniforms.dskBaseMapNearest = nearest;
  const varying = 'varying vec3 vDskBodyPosition;\n';
  if (fallback) {
    shader.uniforms.dskFallbackMap = fallback.texture;
    shader.uniforms.dskMeshToBody = { value: fallback.meshToBody };
  }
  shader.vertexShader = varying + (fallback ? 'uniform mat4 dskMeshToBody;\n' : '') +
    shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvDskBodyPosition = ' +
      (fallback ? '(dskMeshToBody * vec4(position, 1.0)).xyz;' : 'position;'));
  const map = fallback ? 'dskFallbackMap' : 'map';
  shader.fragmentShader = varying + 'uniform float dskBaseMapEnabled;\nuniform bool dskBaseMapNearest;\n' +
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
    vec4 dskSample;
    if (dskBaseMapNearest) {
      vec2 size = vec2(textureSize(${map}, 0));
      ivec2 pixel = ivec2(clamp(floor(vec2(fract(dskUv.x), dskUv.y) * size), vec2(0.0), size - 1.0));
      dskSample = texelFetch(${map}, pixel, 0);
    } else {
      dskSample = textureGrad(${map}, dskUv, dskDx, dskDy);
    }
    float dskCoverage = dskSample.a * dskBaseMapEnabled;
    diffuseColor.rgb = mix(diffuseColor.rgb, dskSample.rgb, dskCoverage);
    ${fallback ? '#include <map_fragment>' : ''}
  `);
}
