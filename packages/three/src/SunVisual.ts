import * as THREE from 'three';
import type { AtmosphereMesh } from './AtmosphereMesh.js';
import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms } from './AtmosphereProfiles.js';
import { normalizeAtmosphere } from './AtmosphereModel.js';
import { DISPLAY_RESPONSE_GLSL, SOLAR_DISK_PEAK, SOLAR_DISK_RESPONSE_GLSL } from './DisplayResponse.js';
import { SOLAR_CENTER_RADIANCE, SOLAR_RADIUS_KM, SOLAR_REFERENCE_DISTANCE_KM, solarRadianceToScene, type ResolvedSolarExposure } from './SolarRadiometry.js';

/** Dedicated disk layer, drawn after atmosphere shells to apply extinction once. */
export const SOLAR_LAYER = 4;
export const SOLAR_OPTICAL_FOOTPRINT = 8;

/** Least diameter in pixels of a Sun drawn without its optical core. */
export const SOLAR_LEAST_DOT = 3;

/** A radiance source, independent of the scene's lighting and generic bloom. */
export class SunVisual {
  readonly material: THREE.ShaderMaterial;
  readonly uniforms;
  diameterPixels = 0;
  minorDiameterPixels = 0;
  readonly radialDirection = new THREE.Vector2(1, 0);
  readonly silhouetteOffsetPixels = new THREE.Vector2();
  private atmosphere: AtmosphereMesh | null = null;
  private exposure: Pick<ResolvedSolarExposure, 'policy' | 'multiplier'> = { policy: 'normalized', multiplier: 1 };
  private physicalRadiusKm = SOLAR_RADIUS_KM;
  private readonly inverse = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly direction = new THREE.Vector3();

  constructor() {
    // Unused until an atmosphere is assigned, but keeps every shader uniform defined.
    const vacuum = normalizeAtmosphere({ rayleighCoeff: [0, 0, 0], mieCoeff: 0,
      absorptionCoeff: [0, 0, 0], mieScaleHeight: 1, miePhaseAsymmetry: 0 });
    this.uniforms = {
      // Relative-solar-centre radiance to exposed scene-linear light, per channel.
      uSolarExposure: { value: new THREE.Vector3(...solarRadianceToScene()) },
      ...makeAtmosphereProfileUniforms(vacuum, 1, 1, 2, null),
      sourcePass: { value: false },
      enlarge: { value: 1 },
      occluderCount: { value: 0 },
      worldToOccluder: { value: Array.from({ length: 8 }, () => new THREE.Matrix4()) },
      occluderRadius: { value: new Float32Array(8) },
      sourceProjection: { value: new THREE.Matrix3() },
      resolvedWeight: { value: 1 },
      granulationWeight: { value: 0 },
      hasAtmosphere: { value: false },
      worldToAtmosphere: { value: new THREE.Matrix4() },
    };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: /* glsl */ `
        uniform bool sourcePass;
        uniform float enlarge;
        uniform mat3 sourceProjection;
        varying vec3 vWorldPosition;
        varying vec3 vViewPosition;
        varying vec3 vViewNormal;
        varying vec3 vSurfaceNormal;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main() {
          vec4 world = modelMatrix * vec4(position * enlarge, 1.0);
          vec4 view = viewMatrix * world;
          vWorldPosition = world.xyz;
          vViewPosition = view.xyz;
          vViewNormal = normalize(normalMatrix * normal);
          vSurfaceNormal = normalize(position);
          gl_Position = projectionMatrix * view;
          if (sourcePass) gl_Position.xy = (sourceProjection * gl_Position.xyw).xy;
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: /* glsl */ `
        uniform bool sourcePass;
        uniform float resolvedWeight;
        uniform float granulationWeight;
        uniform int occluderCount;
        uniform mat4 worldToOccluder[8];
        uniform float occluderRadius[8];
        uniform bool hasAtmosphere;
        uniform mat4 worldToAtmosphere;
        varying vec3 vWorldPosition;
        varying vec3 vViewPosition;
        varying vec3 vViewNormal;
        varying vec3 vSurfaceNormal;
        #include <logdepthbuf_pars_fragment>
        ${ATMOSPHERE_PROFILES_GLSL}
        uniform vec3 uSolarExposure;
        ${DISPLAY_RESPONSE_GLSL}
        ${SOLAR_DISK_RESPONSE_GLSL}
        float cellHash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
        float cells(vec3 p) {
          vec3 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(cellHash(i), cellHash(i + vec3(1,0,0)), f.x),
            mix(cellHash(i + vec3(0,1,0)), cellHash(i + vec3(1,1,0)), f.x), f.y),
            mix(mix(cellHash(i + vec3(0,0,1)), cellHash(i + vec3(1,0,1)), f.x),
            mix(cellHash(i + vec3(0,1,1)), cellHash(i + vec3(1,1,1)), f.x), f.y), f.z);
        }
        void main() {
          #include <logdepthbuf_fragment>
          float mu = clamp(dot(normalize(vViewNormal), normalize(-vViewPosition)), 0.0, 1.0);
          // Broadband linear limb darkening: 40% of center radiance at the limb.
          float limb = 0.4 + 0.6 * mu;
          vec3 radiance = vec3(${SOLAR_CENTER_RADIANCE.join(', ')}) * limb;
          if (hasAtmosphere) {
            vec3 eye = (worldToAtmosphere * vec4(cameraPosition, 1.0)).xyz;
            vec3 point = (worldToAtmosphere * vec4(vWorldPosition, 1.0)).xyz;
            radiance *= atmRayTransmittance(eye, normalize(point - eye));
          }
          if (sourcePass) {
            // Test the original photosphere ray against nearby globes even
            // when the core raster uses a different projection.
            for (int i = 0; i < 8; i++) {
              if (i >= occluderCount) break;
              vec3 eye = (worldToOccluder[i] * vec4(cameraPosition, 1.0)).xyz;
              vec3 end = (worldToOccluder[i] * vec4(vWorldPosition, 1.0)).xyz;
              float distance = length(end - eye);
              vec3 direction = (end - eye) / distance;
              float b = dot(eye, direction);
              float disc = b * b - dot(eye, eye) + occluderRadius[i] * occluderRadius[i];
              if (disc > 0.0 && -b + sqrt(disc) > 0.0 &&
                  max(0.0, -b - sqrt(disc)) < distance) radiance = vec3(0.0);
            }
          }
          if (sourcePass) {
            // Keep the limb weight so the optical core can use the same display
            // response as the disk without changing the linear HDR source.
            gl_FragColor = vec4(radiance, limb);
          } else {
            // Visualization mapping preserves the linear limb profile instead of
            // compressing HDR photospheric structure into display saturation.
            // The exposure is the scene's; the curve is the photosphere's own,
            // so a reddened low Sun keeps its colour.
            vec3 display = cosmolabeSolarDiskResponse(radiance / limb * uSolarExposure) * limb;
            if (granulationWeight > 0.0) {
              vec3 p = normalize(vSurfaceNormal) * 420.0;
              float filterWeight = 1.0 - smoothstep(0.7, 1.5, length(fwidth(p)));
              display *= 1.0 + granulationWeight * filterWeight * (2.0 * cells(p) - 1.0);
            }
            // Air shines in front of the Sun too: its light shows as far as the disk is not full, toward the limb.
            // Covered instead, the limb would be darker than the sky around it. In space the disk covers all.
            float cover = resolvedWeight * (hasAtmosphere ? min(1.0, max(display.r, max(display.g, display.b)) / ${SOLAR_DISK_PEAK}) : 1.0);
            // While the disk fades in, the unresolved core that fades out is added on the canvas in
            // sRGB values. Weight the disk in the same space, then store the light that shows as that.
            display = sRGBTransferEOTF(vec4(sRGBTransferOETF(vec4(display, 1.0)).rgb * resolvedWeight, 1.0)).rgb;
            gl_FragColor = vec4(cosmolabeDisplayInverse(display), cover);
          }
        }
      `,
      toneMapped: false,
      transparent: true,
      premultipliedAlpha: true,
    });
  }

  update(camera: THREE.PerspectiveCamera, center: THREE.Vector3, radius: number, height: number,
    physicalRadiusKm = SOLAR_RADIUS_KM,
    exposure: Pick<ResolvedSolarExposure, 'policy' | 'multiplier'> = { policy: 'normalized', multiplier: 1 }): void {
    this.exposure = exposure;
    this.physicalRadiusKm = physicalRadiusKm;
    this.updateExposure(SOLAR_REFERENCE_DISTANCE_KM);
    const focalPixels = height * camera.projectionMatrix.elements[5] / 2;
    const view = this.eye.copy(center).applyMatrix4(camera.matrixWorldInverse);
    const depth = -view.z;
    const tangentDepthSquared = (depth - radius) * (depth + radius);
    this.silhouetteOffsetPixels.set(0, 0);
    this.radialDirection.set(1, 0);
    if (depth > radius && radius > 0) {
      // The perspective silhouette is an ellipse. Its major axis points
      // away from the optical axis and its center is shifted in that direction.
      const radialDistance = Math.hypot(view.x, view.y);
      if (radialDistance > 0) this.radialDirection.set(view.x / radialDistance, view.y / radialDistance);
      this.minorDiameterPixels = 2 * focalPixels * radius / Math.sqrt(tangentDepthSquared);
      this.diameterPixels = this.minorDiameterPixels * Math.hypot(1, radialDistance / Math.sqrt(tangentDepthSquared));
      const offset = focalPixels * (radius / depth) * (radius / tangentDepthSquared);
      this.silhouetteOffsetPixels.set(view.x, view.y).multiplyScalar(offset);
    } else {
      // The silhouette is unbounded when the sphere intersects the eye plane.
      this.diameterPixels = this.minorDiameterPixels = radius > 0 ? height * 2 : 0;
    }
    this.uniforms.enlarge.value = 1;
    this.uniforms.resolvedWeight.value = resolvedSolarWeight(this.minorDiameterPixels);
    this.uniforms.granulationWeight.value = 0.03 * THREE.MathUtils.smoothstep(this.minorDiameterPixels, 512, 1400);
  }

  /**
   * Seen through a body's atmosphere, the disk is exposed like that body's sky.
   * Everywhere else, and always in `fixed-reference`, the reference is 1 AU.
   * The camera's own distance never enters.
   */
  private updateExposure(bodyDistanceKm: number): void {
    const distance = this.exposure.policy === 'fixed-reference' ? SOLAR_REFERENCE_DISTANCE_KM : bodyDistanceKm;
    this.uniforms.uSolarExposure.value
      .set(...solarRadianceToScene(distance, this.physicalRadiusKm)).multiplyScalar(this.exposure.multiplier);
  }

  /**
   * Without the optical core, draw the disk at any size, and never so small that
   * it falls between pixels: a distant Sun stays a dot, larger than it is. Call
   * after `update`.
   */
  drawWithoutOptics(): void {
    this.uniforms.resolvedWeight.value = 1;
    this.uniforms.enlarge.value = Math.max(1, SOLAR_LEAST_DOT / Math.max(this.minorDiameterPixels, 1e-6));
  }

  /** Call after `update`, which resets the exposure to its 1 AU reference. */
  selectAtmosphere(camera: THREE.Camera, center: THREE.Vector3, atmospheres: Iterable<AtmosphereMesh>): void {
    let nearest: AtmosphereMesh | null = null;
    let nearestDistance = Infinity;
    for (const atm of atmospheres) {
      if (!atm.visible) continue;
      this.inverse.copy(atm.matrixWorld).invert();
      this.eye.copy(camera.position).applyMatrix4(this.inverse);
      this.direction.copy(center).applyMatrix4(this.inverse).sub(this.eye);
      const distance = this.direction.length();
      if (distance === 0) continue;
      this.direction.divideScalar(distance);
      const b = this.eye.dot(this.direction);
      const disc = b * b - this.eye.lengthSq() + 1;
      if (disc <= 0) continue;
      const entry = Math.max(0, -b - Math.sqrt(disc));
      const exit = -b + Math.sqrt(disc);
      // Fraction of the camera→source segment is comparable across shell scales.
      if (exit > 0 && entry < distance && entry / distance < nearestDistance) {
        nearest = atm;
        nearestDistance = entry / distance;
      }
    }
    this.setAtmosphere(nearest);
    if (nearest) {
      this.inverse.copy(nearest.matrixWorld).invert();
      this.updateExposure(this.eye.copy(center).applyMatrix4(this.inverse).length() * nearest.shellRadius);
    }
  }

  setAtmosphere(atmosphere: AtmosphereMesh | null): void {
    this.uniforms.hasAtmosphere.value = atmosphere !== null;
    if (!atmosphere) {
      this.atmosphere = null;
      return;
    }
    if (this.atmosphere !== atmosphere ||
        this.uniforms.uAtmTransmittanceLUT.value !== atmosphere.transmittanceLUT) {
      const values = makeAtmosphereProfileUniforms(atmosphere.model, atmosphere.shellRadius,
        atmosphere.planetRadius / atmosphere.shellRadius, 1, atmosphere.transmittanceLUT);
      for (const key of Object.keys(values) as Array<keyof typeof values>) {
        Object.assign(this.uniforms[key], values[key]);
      }
    }
    this.atmosphere = atmosphere;
    this.uniforms.worldToAtmosphere.value.copy(atmosphere.matrixWorld).invert();
  }
}

/** Use the point spread until the limb can be sampled reliably by the display. */
export function resolvedSolarWeight(diameterPixels: number): number {
  return THREE.MathUtils.smoothstep(diameterPixels, 3, SOLAR_OPTICAL_FOOTPRINT);
}
