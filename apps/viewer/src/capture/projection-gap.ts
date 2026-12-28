/**
 * Whether a projected observation image is missing from the picture (issue
 * #494). Being loaded is not enough: the layer draws a decoded image only once
 * its occlusion map is current, and at most a few per frame.
 */
import type { ObservationProjectionStatus } from '@cosmolabe/three';

type Status = Pick<ObservationProjectionStatus, 'state' | 'message' | 'display' | 'opacity'>;

/**
 * Null when nothing the view asks for is missing; else what is, and whether waiting can still help.
 * `surfaceLoading`: something the image is drawn on may still arrive.
 */
export function projectionGap(image: Status, surfaceLoading: boolean): { message: string; failed: boolean } | null {
  // Not asked for: whether its file loaded does not matter.
  if (image.display === 'hidden' || image.display === 'outside-display-window' || image.opacity === 0) return null;
  if (image.state === 'unavailable') return { message: image.message ?? 'The projected image is unavailable.', failed: true };
  if (image.state !== 'ready') return { message: 'The projected image is still loading.', failed: false };
  switch (image.display) {
    // `outside-view`: the image shows none of the body's surface. Its body is absent: nothing to draw it on.
    case 'drawn': case 'outside-view': case 'no-target-body': return null;
    case 'not-ready': case 'occlusion-pending': return { message: 'The projected image is loaded but not drawn yet.', failed: false };
    case 'missing-surface': case 'placeholder-surface': return { message: 'The surface the projected image belongs on is not there.', failed: !surfaceLoading };
    case 'draw-budget': return { message: 'More projected images are in view than the viewer draws at once.', failed: true };
    case 'frame-mismatch': return { message: 'The projected image is in another frame than its body.', failed: true };
    case 'unsupported-surface': return { message: 'The projected image covers more site meshes than can be drawn with it.', failed: true };
  }
}
