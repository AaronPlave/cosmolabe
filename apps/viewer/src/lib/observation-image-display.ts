import type { ObservationProjectionStatus, ObservationSelection } from '@cosmolabe/three';
import { observationProjectionId } from '@cosmolabe/core';
import { observationProjectionControl as projections } from './observation-projection-control';
import { observationControl } from './observation-control.svelte';
import { getRenderer, vs } from './viewer-state.svelte';

export function imageProjectionId(selection: ObservationSelection | undefined) {
  return selection?.exposure?.recordId ? observationProjectionId(selection.name, selection.exposure.recordId) : undefined;
}

export function imageDisplayLabel(image: ObservationProjectionStatus | undefined, available: boolean): string {
  if (!image) return available ? 'Image available' : 'No surface image';
  if (image.visible && vs.observationImageMode === 'off') return 'Images off for scene';
  if (image.display === 'hidden') return 'Hidden';
  if (image.reason === 'image-failed') return 'Image failed';
  if (image.state === 'unavailable') return 'Image unavailable';
  if (image.opacity === 0) return 'Transparent';
  if (image.display === 'drawn') return 'Visible';
  if (image.display === 'outside-display-window') return 'Outside time window';
  if (image.state === 'loading') return 'Loading image';
  switch (image.display) {
    case 'outside-view': return 'Outside view';
    case 'no-target-body': return 'Target out of view';
    case 'draw-budget': return 'Draw limit reached';
    case 'placeholder-surface': return 'Waiting for surface';
    case 'missing-surface': return 'Surface unavailable';
    case 'frame-mismatch': return 'Surface frame mismatch';
    case 'unsupported-surface': return 'Surface unsupported';
    default: return 'Preparing surface image';
  }
}

export function imageDisplayAction(image?: ObservationProjectionStatus): string {
  if (image?.reason === 'image-failed' && image.display !== 'hidden' && image.display !== 'outside-display-window') return 'Retry image';
  return image?.visible && image.display !== 'hidden' && image.display !== 'outside-display-window'
    ? 'Hide image' : 'Show on surface';
}

export function toggleSurfaceImage(observation: string, recordId: string, id: string) {
  const renderer = getRenderer();
  if (!renderer) return;
  const layer = renderer.observationProjections;
  const previous = layer.status(id);
  const action = imageDisplayAction(previous ?? undefined);
  if (action === 'Hide image') {
    projections.setObservationProjection(id, { visible: false });
    return;
  }
  if (action === 'Show on surface') {
    projections.showObservationImage(observation, recordId);
    if (!previous || previous.display === 'outside-display-window') {
      projections.setObservationProjection(id, { timeDisplay: 'always' });
    }
  }
  if (vs.observationImageMode === 'off') observationControl.setObservationDisplayMode('image', 'auto');
  if (previous?.reason === 'image-failed') layer.residency.retryImage(id);
}
