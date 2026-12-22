import type * as THREE from 'three';

/** A view that draws a body's surface: its camera and rendered image height in device pixels. */
export interface SurfaceView {
  readonly camera: THREE.PerspectiveCamera;
  readonly height: number;
}

/** Pixels a body of `bodyRadius` subtends in `view`. */
export function surfaceScreenPixels(view: SurfaceView, bodyCenter: THREE.Vector3, bodyRadius: number): number {
  return bodyRadius * view.height * view.camera.projectionMatrix.elements[5] / (2 * Math.max(1e-15, bodyCenter.distanceTo(view.camera.position)));
}
