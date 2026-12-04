import { Box3, Frustum, Matrix4, Quaternion, Vector3, type Camera } from 'three';
import type { ImageryBounds, PlanetaryWmtsRegistration } from '@cosmolabe/control';
import type { BodyMesh } from '../BodyMesh.js';
import { cubeBlockBounds, overlapsCubeBlockBounds } from '../CubeImageryLayer.js';
import { blockBoundingBox, boxBeyondHorizon, type ImageryAddress, type Vec3 } from './CubeImagery.js';
import type { CubeFace } from './CubeSphere.js';

const faces: CubeFace[] = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];

export interface ImageryViewSnapshot {
  eye: Vector3;
  sidePlanes: number[];
  overlaps(bounds: ImageryBounds, latitude?: PlanetaryWmtsRegistration['latitudeConvention']): boolean;
}

/** Capture the main camera's approximate footprint on the body's reference surface. */
export function imageryInView(body: BodyMesh, camera: Camera, previous?: ImageryViewSnapshot | null): ImageryViewSnapshot | null {
  const radii = body.body.radii;
  if (!body.visible || !radii?.every(radius => Number.isFinite(radius) && radius > 0)) return null;
  const innerRadius = Math.min(...radii), outerRadius = Math.max(...radii);
  camera.updateWorldMatrix(true, false);
  const centre = body.getWorldPosition(new Vector3());
  const localToWorld = new Matrix4().compose(centre, body.bodyToWorldQuaternion(new Quaternion()),
    new Vector3().setScalar(body.scaleFactor));
  const localEye = camera.getWorldPosition(new Vector3()).applyMatrix4(localToWorld.clone().invert());
  const eye: Vec3 = [localEye.x, localEye.y, localEye.z];
  const frustum = new Frustum().setFromProjectionMatrix(new Matrix4()
    .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(localToWorld));
  // Match imagery streaming's side-plane and horizon selection as its near/far
  // depth slab changes during zoom. The side planes also reject behind-camera regions.
  frustum.planes[4].constant = frustum.planes[5].constant = Infinity;
  const reach = Math.max(outerRadius / 4096, localEye.length() - outerRadius);
  const depth = Math.min(12, Math.max(5, Math.ceil(Math.log2(outerRadius / reach)) + 5));
  const sidePlanes = frustum.planes.slice(0, 4).flatMap(plane => plane.normal.toArray());
  // Ignore motion much smaller than the current surface footprint. The
  // comparison stays in body-fixed axes even while simulation time runs.
  if (previous && previous.eye.distanceTo(localEye) < reach * 0.01
    && sidePlanes.every((value, index) => Math.abs(value - previous.sidePlanes[index]) < 0.002)) return previous;
  const radiiRange = [innerRadius, outerRadius] as const;
  const box = new Box3();
  interface Block {
    address: ImageryAddress;
    bounds: ImageryBounds;
    visible?: boolean;
    children?: Block[];
  }
  const block = (address: ImageryAddress): Block => ({ address, bounds: cubeBlockBounds(address) });
  const roots = faces.map(face => block({ face, level: 0, x: 0, y: 0 }));
  // All products share geographic and visibility calculations for this pose.
  // Still refine each candidate to the same depth, so an offscreen product
  // cannot match a coarse block that merely contains some visible ground.
  const intersects = (node: Block, bounds: ImageryBounds | null): boolean => {
    if (node.visible === false || (bounds && !overlapsCubeBlockBounds(node.bounds, bounds))) return false;
    const { face, level, x, y } = node.address;
    if (node.visible === undefined) {
      const corners = blockBoundingBox(node.address, radiiRange);
      box.min.fromArray(corners.min);
      box.max.fromArray(corners.max);
      node.visible = frustum.intersectsBox(box) && !boxBeyondHorizon(corners, eye, innerRadius);
      if (!node.visible) return false;
    }
    if (level === depth) return true;
    node.children ??= Array.from({ length: 4 }, (_, i) => block({ face, level: level + 1, x: x * 2 + (i & 1), y: y * 2 + (i >> 1) }));
    return node.children.some(child => intersects(child, bounds));
  };
  const matches = (bounds: ImageryBounds | null) => roots.some(root => intersects(root, bounds));
  if (!matches(null)) return null;
  // Geographic catalogs do not always distinguish geodetic and radial latitude.
  // Use the maximum ellipsoid latitude difference to keep borderline matches.
  const ratio = (innerRadius / outerRadius) ** 2;
  const pad = Math.asin((1 - ratio) / (1 + ratio)) * (180 / Math.PI);
  return { eye: localEye, sidePlanes, overlaps([w, s, e, n], latitude) {
    const latitudePad = latitude === 'planetocentric' ? 0 : pad;
    return matches([w, Math.max(-90, s - latitudePad), e, Math.min(90, n + latitudePad)]);
  } };
}
