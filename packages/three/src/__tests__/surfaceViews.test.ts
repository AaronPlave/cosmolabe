import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { shadowOwner, surfaceScreenPixels } from '../surfaceViews.js';

const R = 1.7374; // scene units
const body = new THREE.Vector3();
const view = (distance: number, fov: number, height: number) => {
  const camera = new THREE.PerspectiveCamera(fov, 1, 1e-6, 1e3);
  camera.position.set(distance, 0, 0);
  camera.lookAt(body);
  camera.updateMatrixWorld();
  return { camera, height };
};

describe('surface views', () => {
  it('gives the body shadow to an instrument whose footprint is finer than a distant main view', () => {
    const main = view(30 * R, 45, 800);
    const nac = view(R + 0.05, 2.85, 512);
    expect(shadowOwner([main, nac], body, R, undefined)).toBe(nac);
    // A main camera brought close enough to be finer takes it back.
    const close = view(R + 0.001, 45, 800);
    expect(shadowOwner([close, nac], body, R, nac.camera)).toBe(close);
  });

  it('keeps the incumbent within 15% so near-equal views do not trade the shadow every frame', () => {
    const a = view(R + 0.1, 10, 1000);
    const b = view(R + 0.1, 10, 1100); // about 9% finer
    expect(shadowOwner([a, b], body, R, a.camera)).toBe(a);
    expect(shadowOwner([a, b], body, R, undefined)).toBe(b);
  });

  it('measures the pixels a body subtends in a view', () => {
    const near = view(10 * R, 45, 800);
    expect(surfaceScreenPixels(near, body, R)).toBeCloseTo(R * 800 / (2 * Math.tan(Math.PI / 8) * 10 * R), 6);
  });
});
