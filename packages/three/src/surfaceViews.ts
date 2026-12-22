import type * as THREE from 'three';

/** A view that draws a body's surface: its camera and rendered image height in device pixels. */
export interface SurfaceView {
  readonly camera: THREE.PerspectiveCamera;
  readonly height: number;
}

/** Surface distance one device pixel spans at the sub-camera point, in scene units. */
export function surfaceFootprint(view: SurfaceView, bodyCenter: THREE.Vector3, bodyRadius: number): number {
  return Math.max(1e-15, view.camera.position.distanceTo(bodyCenter) - bodyRadius) * 2
    / (Math.max(1, view.height) * view.camera.projectionMatrix.elements[5]);
}

/** Pixels a body of `bodyRadius` subtends in `view`. */
export function surfaceScreenPixels(view: SurfaceView, bodyCenter: THREE.Vector3, bodyRadius: number): number {
  return bodyRadius * view.height * view.camera.projectionMatrix.elements[5] / (2 * Math.max(1e-15, bodyCenter.distanceTo(view.camera.position)));
}

/**
 * The view whose finest surface footprint should own a body's one bounded
 * shadow working set: the finest, unless the incumbent is within 15% of it
 * (so near-equal views do not trade it back and forth every frame).
 */
export function shadowOwner<V extends SurfaceView>(views: readonly V[], bodyCenter: THREE.Vector3, bodyRadius: number,
  incumbent: THREE.Camera | undefined): V {
  const ranked = views.map(view => ({ view, footprint: surfaceFootprint(view, bodyCenter, bodyRadius) }))
    .sort((a, b) => a.footprint - b.footprint);
  const kept = ranked.find(({ view }) => view.camera === incumbent);
  return kept && kept.footprint < 1.15 * ranked[0]!.footprint ? kept.view : ranked[0]!.view;
}
