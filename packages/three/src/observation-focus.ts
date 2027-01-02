import { projectTargetPoint, type ImageProjection } from '@cosmolabe/core';

/** The detector centre, corners and edge midpoints, as continuous pixels. */
export function detectorFocusPixels({ camera: { widthPx: w, heightPx: h } }: ImageProjection): [number, number][] {
  return [[w / 2, h / 2], [0, 0], [w / 2, 0], [w, 0], [w, h / 2], [w, h], [w / 2, h], [0, h], [0, h / 2]];
}

/**
 * Pixels on a body that can sit whole between the detector's centre and edges: its apparent centre,
 * then points around it near the limb. Each is held to the detector. Empty when the body is behind.
 */
export function bodyFocusPixels(projection: ImageProjection, radiusKm: number): [number, number][] {
  const center = projectTargetPoint(projection, [0, 0, 0]);
  if (!center) return [];
  const { widthPx: w, heightPx: h, focalLengthPx: [fx, fy] } = projection.camera;
  const reach = 0.9 * radiusKm / center.depthKm;
  return [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1]].map(([x, y]): [number, number] => [
    Math.min(w, Math.max(0, center.sample + x! * reach * fx)),
    Math.min(h, Math.max(0, center.line + y! * reach * fy)),
  ]);
}
