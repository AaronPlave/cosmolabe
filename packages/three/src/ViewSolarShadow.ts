import * as THREE from 'three';
import type { SolarShadowClipmap, SolarShadowDebugMode, SolarShadowFrame, SolarShadowQuality, SolarShadowStatus, SolarShadowUniforms } from './SolarShadowClipmap.js';

/**
 * One view's terrain solar shadow: its clipmap and optional orbital tier, placed
 * and expressed for that view's camera alone. A clipmap's lookup matrices are in
 * its camera's view space and its levels are centred on what that camera sees,
 * so two views never share one: each would read the other's ground.
 */
export class ViewSolarShadow {
  private drawing: SolarShadowClipmap;
  private allowed = true;

  constructor(readonly near: SolarShadowClipmap, readonly orbital: SolarShadowClipmap | null) {
    this.drawing = near;
  }

  /** The tier this view draws at its current altitude. */
  get uniforms(): SolarShadowUniforms { return this.drawing.uniforms; }
  get status(): SolarShadowStatus { return this.drawing.status; }

  /** `views` drawing this body share one CPU build budget. */
  update(frame: SolarShadowFrame, bodyRadiusKm: number, renderer: THREE.WebGLRenderer | null, views = 1): void {
    const { near, orbital } = this;
    if (orbital) {
      const altitude = frame.camera.position.distanceTo(frame.bodyPosition) / frame.scaleFactor - bodyRadiusKm;
      const nearLimit = near.maxAltitudeKm;
      const blendKm = Math.max(1e-6, Math.min(24, Math.abs(nearLimit) / 2, (orbital.maxAltitudeKm - nearLimit) / 2));
      this.drawing = altitude > nearLimit ? orbital : near;
      this.setActive(this.allowed);
      // Fade through the stable reference horizon where the two resolutions exchange ownership.
      this.drawing.uniforms.strength.value = THREE.MathUtils.clamp(
        Math.min(Math.abs(altitude - nearLimit), orbital.maxAltitudeKm - altitude) / blendKm, 0, 1);
    }
    this.drawing.update(frame, undefined, views);
    if (renderer) this.drawing.renderHorizons(renderer);
  }

  setActive(active: boolean): void {
    this.allowed = active;
    this.near.setActive(active && this.drawing === this.near);
    this.orbital?.setActive(active && this.drawing === this.orbital);
  }
  setQuality(quality: SolarShadowQuality): void {
    this.near.setQuality(quality);
    this.orbital?.setQuality(quality);
  }
  setDebug(mode: SolarShadowDebugMode): void {
    this.near.setDebug(mode);
    this.orbital?.setDebug(mode);
  }
  dispose(): void {
    this.near.dispose();
    this.orbital?.dispose();
  }
}

/** The uniform objects a surface's programs are compiled with; `bindSolarShadow` points them at the view being drawn. */
export function createSolarShadowBinding(from: SolarShadowUniforms): SolarShadowUniforms {
  return Object.fromEntries(Object.entries(from)
    .map(([name, u]) => [name, typeof u === 'boolean' ? u : { value: u.value }])) as unknown as SolarShadowUniforms;
}

export function bindSolarShadow(binding: SolarShadowUniforms, from: SolarShadowUniforms): void {
  for (const key of Object.keys(from) as (keyof SolarShadowUniforms)[]) {
    const source = from[key], dest = binding[key];
    if (typeof source !== 'boolean' && typeof dest !== 'boolean') (dest as { value: unknown }).value = source.value;
  }
}
