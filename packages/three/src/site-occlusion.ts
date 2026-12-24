/**
 * Occlusion of a surface marker by rendered surface (Point Probe pin, saved
 * Event Finder site, #471 review), as plain geometry so it can be tested
 * without a renderer.
 */
import type * as THREE from 'three';

/**
 * How far from a saved site a rendered surface hit still counts as the site's
 * own surface, km: 2% of the body's smallest radius, at least 10 m and at
 * most 15 km. The site may sit on the reference shape under or above terrain,
 * so its own surface needs some allowance; on a small body (Bennu, Ryugu,
 * 67P) the allowance must stay far below the body's size, or the near side
 * could never hide a far-side site.
 */
export function siteSelfToleranceKm(radiiKm: readonly number[] | undefined | null): number {
  const radii = (radiiKm ?? []).filter(r => Number.isFinite(r) && r > 0);
  if (!radii.length) return 0.01;
  return Math.min(15, Math.max(0.01, 0.02 * Math.min(...radii)));
}

/**
 * Whether the nearest surface hit along the camera → point ray hides the
 * point: it lies in front of the point and is not within `tolerance` of it
 * (the point's own surface). All lengths in the same units.
 */
export function surfaceHitHides(
  nearest: { distance: number; worldPoint: THREE.Vector3 } | null | undefined,
  pointDistance: number, point: THREE.Vector3, tolerance: number,
): boolean {
  return !!nearest && nearest.distance < pointDistance && nearest.worldPoint.distanceTo(point) > tolerance;
}
