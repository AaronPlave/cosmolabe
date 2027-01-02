/**
 * The camera modes as the picker, the Camera panel, the keys and the palette
 * all offer them (#224): one list, one rule for what can be chosen now, one
 * way to choose. The modes themselves are the controller's.
 */
import { CameraModeName } from '@cosmolabe/three';
import { shortcutFor } from './keymap';
import { getRenderer, setCameraMode, vs, type CameraModeChoice } from './viewer-state.svelte';

export interface CameraModeOption {
  id: CameraModeChoice;
  label: string;
  help: string;
  /** Key binding id, for the modes with a key of their own. */
  key?: string;
}

/** Everyday navigation, in the order of its keys. */
export const COMMON_MODES: readonly CameraModeOption[] = [
  { id: 'auto', label: 'Auto', help: 'Orbits from afar. Near the ground, drag moves over it and the horizon stays level.', key: 'cam:auto' },
  { id: CameraModeName.FREE_ORBIT, label: 'Orbit', help: 'Always orbits what is tracked, near the ground too.', key: 'cam:orbit' },
  { id: CameraModeName.SURFACE_EXPLORER, label: 'Surface explorer', help: 'Goes down to the surface in view, at walking height.', key: 'cam:surface-explorer' },
  { id: CameraModeName.SURFACE, label: 'Surface flight', help: 'Flies low over the surface in view.', key: 'cam:surface-flight' },
];

/** Frames that hold the camera to a spacecraft, a body or a sensor. */
export const FRAME_LOCKED_MODES: readonly CameraModeOption[] = [
  { id: CameraModeName.SC_FIXED, label: 'Locked to spacecraft', help: 'Rides in the spacecraft’s own axes, so the view turns with it.' },
  { id: CameraModeName.BODY_FIXED, label: 'Body fixed', help: 'Rotates with the body, so surface features stay put on screen.' },
  { id: CameraModeName.LVLH, label: 'LVLH', help: 'Local vertical / horizontal frame along the orbit. The frame places the camera.' },
  { id: CameraModeName.CHASE, label: 'Chase', help: 'Follows the tracked object from behind. The frame places the camera.' },
  { id: CameraModeName.INSTRUMENT, label: 'Instrument', help: 'Looks along a sensor’s boresight; the sensor sets the field of view.' },
];

export const CAMERA_MODES: readonly CameraModeOption[] = [...COMMON_MODES, ...FRAME_LOCKED_MODES];

/** The mode in effect, as the person chose it. */
export function activeMode(): CameraModeOption {
  const id: CameraModeChoice = vs.cameraMode === CameraModeName.FREE_ORBIT && vs.cameraAuto ? 'auto' : vs.cameraMode;
  return CAMERA_MODES.find(m => m.id === id)!;
}

/** Why a mode cannot be chosen now, or null. Shown, never silently substituted. */
export function modeUnavailable(id: CameraModeChoice): string | null {
  if (id === 'auto' || id === CameraModeName.FREE_ORBIT) return null;
  const r = getRenderer();
  if (id === CameraModeName.INSTRUMENT) return (r?.getSensorNames().length ?? 0) > 0 ? null : 'no sensors in this scene';
  // The controller applies a mode to its subject: the tracked body, else the one it last orbited.
  const subject = r?.cameraController.modeSubject?.body;
  if (!subject) return 'needs an object to apply to';
  const spacecraft = subject.classification === 'spacecraft';
  if (id === CameraModeName.SURFACE || id === CameraModeName.SURFACE_EXPLORER) {
    const ground = spacecraft ? r!.getBodyMesh(subject.parentName ?? '')?.body : subject;
    if (!ground?.radii) return `${ground?.name ?? subject.name} has no surface to go to`;
  }
  return null;
}

/** Choose a mode; on failure, why not. */
export function chooseCameraMode(id: CameraModeChoice): string | null {
  const label = CAMERA_MODES.find(m => m.id === id)!.label;
  const reason = modeUnavailable(id);
  if (reason) return `Can’t switch to ${label}: ${reason}.`;
  return setCameraMode(id) ? null : `Switching to ${label} isn’t available right now.`;
}

export const modeShortcut = (mode: CameraModeOption): string | undefined => (mode.key ? shortcutFor(mode.key) : undefined);
