import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { surfaceScreenPixels } from '../surfaceViews.js';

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
  it('measures the pixels a body subtends in a view', () => {
    const near = view(10 * R, 45, 800);
    expect(surfaceScreenPixels(near, body, R)).toBeCloseTo(R * 800 / (2 * Math.tan(Math.PI / 8) * 10 * R), 6);
  });
});
