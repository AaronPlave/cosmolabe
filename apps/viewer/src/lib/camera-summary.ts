import { CameraModeName } from '@cosmolabe/three';
import { vs } from './viewer-state.svelte';

/** The camera's behavior in words, for the view-context HUD and the Camera panel alike. */
export function cameraFrameLabel(): string {
  if (vs.cameraMode === CameraModeName.FREE_ORBIT) {
    if (!vs.cameraAuto) return vs.surfaceTarget ? 'Orbit a point' : 'Orbit';
    switch (vs.exploring) {
      case 'ground': return 'Auto · over the ground';
      case 'spot': return 'Auto · around the target';
      case 'object': return 'Auto · around it, level';
      default: return 'Auto';
    }
  }
  const mode = vs.cameraMode.replaceAll('-', ' ');
  return vs.trackedBodyName ? `${vs.trackedBodyName} ${mode}` : mode;
}
