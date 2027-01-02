import * as THREE from 'three';
import { stellarIrradiance } from './SolarRadiometry.js';
import { decodeStarCatalog, type DecodedStarCatalog } from './StarCatalog.js';

export interface StarFieldOptions {
  /** URL of the HYG STR2/legacy STAR catalog. Omit to show no stars, not random directions. */
  catalogUrl?: string;
  /**
   * Legacy size control. Now sets a single normalized optical PSF width for
   * all stars, rather than linking magnitude to an invented visible disc.
   * Defaults to 3.5 (sigma 0.875 CSS pixels).
   */
  maxSize?: number;
  /** Faintest apparent magnitude to decode (default: catalog limit). */
  magLimit?: number;
  /**
   * Magnitude-zero linear-light signal in CSS-pixel units of enhanced stars
   * (`display-boost`). Default 0.6: chosen so stars are legible, far brighter
   * than their physical flux next to a sunlit surface. It does not depend on
   * FOV or exposure. Unused under `physical-flux`.
   */
  linearFluxScale?: number;
}

/**
 * Most light one star adds to a pixel, exposure included: a quarter of the largest half float (65,504), so that four
 * such stars fit in one pixel. It is 16,000 times display white, so nothing that could be told apart is cut.
 */
export const STAR_LIGHT_LIMIT = 16376;

export type StarCatalogStatus =
  | { state: 'unconfigured' }
  | { state: 'loading'; url: string }
  | { state: 'ready'; url: string; count: number; format: 'STR2' | 'STAR' }
  | { state: 'error'; url: string; message: string };

/**
 * HYG stars at infinity, with relative apparent-magnitude flux and a
 * normalized Gaussian point-spread function (PSF) rather than visible disks.
 *
 * m1 vs m2 in a common bandpass: F1/F2 = 10^(-0.4*(m1-m2)).
 * STR2 B-V-derived RGB is only approximate chromaticity, not calibrated
 * detector/spectral flux.
 *
 * Two star policies (#212):
 * - `physical-flux` (default): V magnitudes against the Sun's -26.74 give a
 *   scene-linear irradiance; dividing by the solid angle of the pixel it lands on
 *   gives radiance in the unit surfaces and sky use, times the view's exposure. Its
 *   integral over solid angle is the star's irradiance at any DPR and FOV.
 * - `display-boost`, "enhanced stars", an option, and what is drawn where no exposure is
 *   worked out (`UniverseRenderer.starsArePhysical`): the CSS-pixel integral of a star's
 *   signal is relativeFlux * linearFluxScale, whatever the exposure, DPR and FOV.
 *
 * Light is true up to `STAR_LIGHT_LIMIT` per pixel, which shows as white; beyond it the peak is cut, hue kept.
 *
 * The air in front dims and reddens both, once: the atmosphere shell, drawn after the
 * stars, multiplies what is behind it by its transmittance in each direction and channel
 * (#219). Nothing else fades them. By day physical stars vanish because the sky is bright.
 *
 * No Milky Way, twinkle, speculative stars, or Sun/bloom routing.
 */
export class StarField extends THREE.Object3D {
  private points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private fluxScale: number;
  private physicalExposure: number | null = 1;
  private boostShare = 1;
  private readonly psfSigmaCss: number;
  private readonly magLimit: number | undefined;
  private requestId = 0;
  private disposed = false;
  private status: StarCatalogStatus = { state: 'unconfigured' };

  constructor(options: StarFieldOptions = {}) {
    super();
    this.renderOrder = -1000;
    this.frustumCulled = false;
    this.fluxScale = StarField.safeFluxScale(options.linearFluxScale ?? 0.6);
    this.magLimit = options.magLimit;
    const nominalSize = Number.isFinite(options.maxSize)
      ? options.maxSize! : 3.5;
    this.psfSigmaCss = Math.max(0.7, Math.min(2.5, nominalSize / 4));

    if (options.catalogUrl) void this.loadCatalog(options.catalogUrl, options);
  }

  private static safeFluxScale(value: number): number {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error('StarField linear flux scale must be finite and nonnegative');
    }
    return value;
  }

  /** Metadata for diagnostics/UI; no random placeholder stars on failure. */
  getCatalogStatus(): StarCatalogStatus {
    return { ...this.status };
  }

  /**
   * The exposure multiplier of the view about to be drawn, for physical flux;
   * `null` draws enhanced stars, the same at any exposure. `boostShare` is how much of
   * those is left, 0 to 1, where a daytime sky should hide them.
   */
  setPhysicalExposure(multiplier: number | null, boostShare = 1): void {
    this.physicalExposure = multiplier;
    this.boostShare = boostShare;
  }

  /** Magnitude-zero signal of enhanced stars, in CSS-pixel units. */
  setLinearFluxScale(value: number): void {
    this.fluxScale = StarField.safeFluxScale(value);
    if (this.points) this.points.material.uniforms.uLinearFluxScale.value = value;
  }

  /**
   * Load or reload a catalog. Old geometry is cleared at once so an invalid
   * request never masquerades as a trusted sky. Async responses are guarded
   * against disposal and out-of-order catalog reloads.
   * An omitted magnitude limit reuses the constructor's limit; a per-load
   * override applies only to that request.
   */
  async loadCatalog(url: string, options: StarFieldOptions = {}): Promise<void> {
    if (this.disposed) return;
    const request = ++this.requestId;
    this.clearPoints();
    this.status = { state: 'loading', url };
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const decoded = decodeStarCatalog(await response.arrayBuffer(), options.magLimit ?? this.magLimit);
      if (this.disposed || request !== this.requestId) return;
      this.buildPoints(decoded);
      this.status = { state: 'ready', url, count: decoded.count, format: decoded.format };
      console.info(`[Cosmolabe] StarField: ${decoded.count} HYG stars (${decoded.format})`);
    } catch (err) {
      if (this.disposed || request !== this.requestId) return;
      const message = err instanceof Error ? err.message : String(err);
      this.status = { state: 'error', url, message };
      console.warn(`[Cosmolabe] Star catalog unavailable (${url}): ${message}. No stars rendered.`);
    }
  }

  private buildPoints(data: DecodedStarCatalog): void {
    if (data.count === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
    geometry.setAttribute('aMagnitude', new THREE.BufferAttribute(data.magnitudes, 1));

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uSigmaCss: { value: this.psfSigmaCss },
        uPixelRatio: { value: 1 },
        uLinearFluxScale: { value: this.fluxScale },
        uBoostShare: { value: 1 },
        uPhysicalSignal: { value: 0 },
        uPhysicalStars: { value: false },
      },
      vertexShader: /* glsl */ `
        attribute float aMagnitude;
        uniform float uSigmaCss;
        uniform float uPixelRatio;
        uniform float uLinearFluxScale;
        uniform float uBoostShare;
        uniform float uPhysicalSignal; // exposed radiance of V = 0 over one axial pixel
        uniform bool uPhysicalStars;
        varying vec3 vColor;
        varying float vSignal;
        varying float vSigmaPx;
        varying float vDiameterPx;
        void main() {
          // Approximate V-band flux, represented in CSS pixel integral units.
          // Divide packed chromaticity by its luminance so colors do not
          // change the relative luminance-flux relationship.
          float y = max(dot(color, vec3(0.2126, 0.7152, 0.0722)), 0.05);
          vColor = color / y;
          vec3 direction = mat3(modelViewMatrix) * normalize(position);
          // A rectilinear pixel at angle t off the axis subtends cos^3(t) of an axial one.
          float cosine = max(-direction.z, 1e-3);
          float scale = uPhysicalStars ? uPhysicalSignal / (cosine * cosine * cosine)
            : uBoostShare * uLinearFluxScale * uPixelRatio * uPixelRatio;
          vSignal = scale * pow(10.0, -0.4 * aMagnitude);
          vSigmaPx = uSigmaCss * uPixelRatio;
          // A 4-sigma footprint + guard pixels avoids clipping PSF energy.
          // The hardware point size is *support*, not apparent star diameter.
          vDiameterPx = ceil(8.0 * vSigmaPx + 2.0);
          gl_PointSize = vDiameterPx;

          // Strip camera translation: directions are at infinity. Depth test
          // against the real scene so limb/terrain/body silhouettes occlude.
          vec4 clip = projectionMatrix * vec4(direction, 1.0);
          if (clip.w <= 0.0) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            gl_PointSize = 0.0;
          } else {
            clip.z = clip.w;
            gl_Position = clip;
          }
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        varying float vSignal;
        varying float vSigmaPx;
        varying float vDiameterPx;
        void main() {
          vec2 deltaPx = (gl_PointCoord - vec2(0.5)) * vDiameterPx;
          float r2 = dot(deltaPx, deltaPx);
          // Gaussian normalized to integral 1 over *physical* pixels.
          // Sampled in a broad footprint for stable subpixel motion; vSignal
          // carries the DPR or solid-angle factor that conserves integrated flux.
          float kernel = exp(-0.5 * r2 / (vSigmaPx * vSigmaPx))
                       / (6.28318530718 * vSigmaPx * vSigmaPx);
          // Scene light, exposure included: the shell behind which it is seen dims and reddens it.
          vec3 light = vColor * (vSignal * kernel);
          // A narrow view puts more light into a pixel than a half float holds.
          light *= min(1.0, ${STAR_LIGHT_LIMIT.toFixed(1)} / max(max(light.r, light.g), max(light.b, 1.0)));
          gl_FragColor = vec4(light, 1.0);
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      vertexColors: true,
      blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -1000;
    // Once per draw, not once per star. Supports live DPR changes as well as
    // alternate viewers rendering through the same material.
    points.onBeforeRender = (renderer, _scene, camera) => {
      material.uniforms.uPixelRatio.value = Math.max(1, renderer.getPixelRatio());
      const exposure = this.physicalExposure;
      material.uniforms.uBoostShare.value = this.boostShare;
      material.uniforms.uPhysicalStars.value = exposure !== null;
      if (exposure !== null) {
        const viewport = renderer.getCurrentViewport(_viewport);
        material.uniforms.uPhysicalSignal.value =
          exposure * stellarIrradiance(0) / axialPixelSolidAngle(camera, viewport.z, viewport.w);
      }
    };
    this.points = points;
    this.add(points);
  }

  private clearPoints(): void {
    if (!this.points) return;
    this.points.geometry.dispose();
    this.points.material.dispose();
    this.remove(this.points);
    this.points = null;
  }

  dispose(): void {
    this.disposed = true;
    ++this.requestId;
    this.clearPoints();
  }
}

const _viewport = new THREE.Vector4();

/** Solid angle, in steradians, of the pixel on the optical axis of a perspective camera drawing width × height pixels. */
export function axialPixelSolidAngle(camera: THREE.Camera, width: number, height: number): number {
  const p = camera.projectionMatrix.elements;
  return (2 / (Math.abs(p[0]) * width)) * (2 / (Math.abs(p[5]) * height));
}
