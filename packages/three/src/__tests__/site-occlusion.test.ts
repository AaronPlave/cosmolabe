/**
 * Saved-site marker occlusion (#471 review): the allowance for the site's own
 * surface scales with the body, so the near side of a small body hides a
 * far-side site, and a ridge on a large body hides one behind it.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { siteSelfToleranceKm, surfaceHitHides } from '../site-occlusion.js';

/** Nearest hit of the camera → point ray on a sphere at the origin. */
function sphereHit(camera: THREE.Vector3, point: THREE.Vector3, radius: number) {
  const dir = point.clone().sub(camera).normalize();
  const ray = new THREE.Ray(camera, dir);
  const hit = ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), radius), new THREE.Vector3());
  return hit ? { distance: hit.distanceTo(camera), worldPoint: hit } : null;
}
const hides = (camera: THREE.Vector3, point: THREE.Vector3, radius: number, tol: number) =>
  surfaceHitHides(sphereHit(camera, point, radius), point.distanceTo(camera), point, tol);

describe('site occlusion', () => {
  it('scales the own-surface allowance with the body', () => {
    expect(siteSelfToleranceKm([0.25, 0.25, 0.25])).toBe(0.01);
    expect(siteSelfToleranceKm([2.5, 2, 1.7])).toBeCloseTo(0.034, 6);
    expect(siteSelfToleranceKm([1737.4, 1737.4, 1737.4])).toBe(15);
    expect(siteSelfToleranceKm(undefined)).toBe(0.01);
  });

  it('hides a far-side site on Bennu and shows a near-side one', () => {
    const r = 0.245, tol = siteSelfToleranceKm([r, r, r]);
    const camera = new THREE.Vector3(0, 0, 5);
    expect(hides(camera, new THREE.Vector3(0, 0, -r), r, tol)).toBe(true);
    expect(hides(camera, new THREE.Vector3(0, 0, r), r, tol)).toBe(false);
    // The old fixed 15 km allowance would have drawn the far-side site.
    expect(hides(camera, new THREE.Vector3(0, 0, -r), r, 15)).toBe(false);
  });

  it('a site under terrain is its own surface; a ridge 40 km in front hides it', () => {
    const tol = siteSelfToleranceKm([1737.4, 1737.4, 1737.4]);
    const site = new THREE.Vector3(0, 0, 1737.4);
    // Terrain 2 km above the reference-shape site.
    expect(surfaceHitHides({ distance: 60.6, worldPoint: new THREE.Vector3(0, 0, 1739.4) }, 62.6, site, tol)).toBe(false);
    // A ridge 40 km from the site along a grazing line of sight.
    expect(surfaceHitHides({ distance: 20, worldPoint: new THREE.Vector3(40, 0, 1740) }, 70, site, tol)).toBe(true);
  });
});
