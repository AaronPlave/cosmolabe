import { keyEventInScope } from './PointerInput.js';
import * as THREE from 'three';

export interface KeyboardControlsConfig {
  /** Translation speed multiplier relative to camera–target distance (default: 1.0) */
  translateSpeed?: number;
  /** Roll speed in radians/second (default: 1.0) */
  rollSpeed?: number;
  /** Speed multiplier when Shift is held (default: 5) */
  boostMultiplier?: number;
  /** Speed multiplier when Alt is held (default: 0.2) */
  slowMultiplier?: number;
  /** Whether keyboard controls are enabled (default: true) */
  enabled?: boolean;
}

/**
 * Key-to-action bindings using KeyboardEvent.code (layout-independent).
 *
 *   W / S  = translate forward / backward
 *   A / D  = translate left / right
 *   Z / C  = translate up / down
 *   Q / E  = roll left / right
 *
 * Pitch and yaw are handled by mouse orbit (TrackballControls left-drag).
 * Translation is also available via right-click drag (TrackballControls pan).
 */
export const CAMERA_KEY_BINDINGS = {
  forward: { code: 'KeyW', key: 'w', display: 'W', label: 'Move forward' },
  backward: { code: 'KeyS', key: 's', display: 'S', label: 'Move backward' },
  left: { code: 'KeyA', key: 'a', display: 'A', label: 'Move left' },
  right: { code: 'KeyD', key: 'd', display: 'D', label: 'Move right' },
  up: { code: 'KeyZ', key: 'z', display: 'Z', label: 'Crane up' },
  down: { code: 'KeyC', key: 'c', display: 'C', label: 'Crane down' },
  rollLeft: { code: 'KeyE', key: 'e', display: 'E', label: 'Roll left' },
  rollRight: { code: 'KeyQ', key: 'q', display: 'Q', label: 'Roll right' },
} as const;

const ACTIONS = {
  forward:   [CAMERA_KEY_BINDINGS.forward.code],
  backward:  [CAMERA_KEY_BINDINGS.backward.code],
  left:      [CAMERA_KEY_BINDINGS.left.code],
  right:     [CAMERA_KEY_BINDINGS.right.code],
  up:        [CAMERA_KEY_BINDINGS.up.code],
  down:      [CAMERA_KEY_BINDINGS.down.code],
  rollLeft:  [CAMERA_KEY_BINDINGS.rollLeft.code],
  rollRight: [CAMERA_KEY_BINDINGS.rollRight.code],
} as const;

/** All key codes we handle — used for preventDefault */
const ALL_CODES = new Set(
  (Object.values(ACTIONS) as readonly (readonly string[])[]).flat(),
);

export class KeyboardControls {
  enabled: boolean;

  /** Translation speed multiplier (1.0 = camera–target distance per second) */
  translateSpeed: number;
  /** Roll speed (rad/s) */
  rollSpeed: number;
  /** Boost multiplier when Shift is held */
  boostMultiplier: number;
  /** Slow multiplier when Alt is held */
  slowMultiplier: number;

  /** True during the frame if translation was applied */
  translatedThisFrame = false;

  /** Accepted manual navigation key, before the next animation frame. */
  onNavigationInput: (() => void) | null = null;

  /**
   * Altitude (in scene units) above the nearest Globe body, set by
   * `CameraController.adaptSpeeds()` each frame. When non-null, WASD
   * translation amount uses this rather than camera-to-orbit-target so close
   * to a surface, the heli-scale `transAmt` is sane (a 340 m altitude moves
   * meters per frame, not kilometers).
   *
   * Null when no Globe is nearby — falls back to dist-to-orbit-target.
   */
  altitudeRefSceneUnits: number | null = null;

  /**
   * Scene-unit length one second of full-speed translation covers: the orbit
   * distance, capped by the ground-aware altitude when near a surface. The one
   * policy for WASD and the held dolly/crane moves.
   */
  speedReference(orbitDistance: number): number {
    const altRef = this.altitudeRefSceneUnits;
    return altRef != null ? Math.min(orbitDistance, altRef) : orbitDistance;
  }

  private readonly _keys = new Set<string>();
  private readonly _onKeyDown: (e: KeyboardEvent) => void;
  private readonly _onKeyUp: (e: KeyboardEvent) => void;
  private readonly _onBlur: () => void;

  /** Slew (smooth rotation) state */
  private _slew: {
    target: THREE.Vector3;
    rate: number;
    onComplete?: () => void;
  } | null = null;

  constructor(config?: KeyboardControlsConfig, scope?: Element) {
    this.translateSpeed = config?.translateSpeed ?? 1.0;
    this.rollSpeed = config?.rollSpeed ?? 1.0;
    this.boostMultiplier = config?.boostMultiplier ?? 5;
    this.slowMultiplier = config?.slowMultiplier ?? 0.2;
    this.enabled = config?.enabled ?? true;

    this._onKeyDown = (e: KeyboardEvent) => {
      if (!this.enabled || !keyEventInScope(e, scope)) return;
      // OS/browser shortcuts are not camera commands (KeyC also means descend).
      if (e.metaKey || e.ctrlKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      // A code editor (the script console's CodeMirror) is a contenteditable
      // element, not a textarea: typing in it is not flying the camera.
      if (target?.isContentEditable) return;
      if (ALL_CODES.has(e.code)) {
        e.preventDefault();
        this.onNavigationInput?.();
      }
      this._keys.add(e.code);
    };

    this._onKeyUp = (e: KeyboardEvent) => {
      this._keys.delete(e.code);
    };

    this._onBlur = () => {
      this._keys.clear();
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
  }

  /** Whether any action key is currently pressed or a slew is active */
  get active(): boolean {
    if (!this.enabled) return false;
    if (this._slew) return true;
    for (const codes of Object.values(ACTIONS)) {
      for (const c of codes) {
        if (this._keys.has(c)) return true;
      }
    }
    return false;
  }

  /** The held movement keys as signed axes, for a policy that applies them itself (#224). Q / E turn. */
  axes(): { forward: number; right: number; up: number; turn: number; speed: number } {
    const on = (code: string) => (this.enabled && this._keys.has(code) ? 1 : 0);
    const b = CAMERA_KEY_BINDINGS;
    const speed = on('AltLeft') || on('AltRight') ? this.slowMultiplier
      : on('ShiftLeft') || on('ShiftRight') ? this.boostMultiplier : 1;
    return {
      forward: on(b.forward.code) - on(b.backward.code),
      right: on(b.right.code) - on(b.left.code),
      up: on(b.up.code) - on(b.down.code),
      turn: on(b.rollRight.code) - on(b.rollLeft.code),
      speed: speed * this.translateSpeed,
    };
  }

  /** Whether a movement or roll key is held — the person navigating, not a slew. */
  get navigating(): boolean {
    if (!this.enabled) return false;
    for (const code of ALL_CODES) {
      if (this._keys.has(code)) return true;
    }
    return false;
  }

  /**
   * Smoothly rotate the camera to face a world-space target position.
   * @param target World position to slew toward
   * @param rate Angular rate in radians/second (default: 0.5)
   * @param onComplete Called when slew reaches the target direction
   */
  slewTo(target: THREE.Vector3, rate = 0.5, onComplete?: () => void): void {
    this._slew = { target: target.clone(), rate, onComplete };
  }

  /** Cancel any active slew */
  cancelSlew(): void {
    this._slew = null;
  }

  /** Whether a slew is currently in progress */
  get slewing(): boolean {
    return this._slew !== null;
  }

  /**
   * Apply keyboard state to the camera. Call once per frame, AFTER controls.update().
   *
   * Roll modifies camera.up (persists across TrackballControls frames).
   * Translation moves both camera.position and orbitTarget together.
   * Slew rotates the camera toward a target by adjusting orbitTarget and camera.up.
   *
   * @returns true if any input was applied this frame
   */
  update(
    camera: THREE.PerspectiveCamera,
    orbitTarget: THREE.Vector3,
    dt: number,
  ): boolean {
    if (!this.enabled) return false;
    this.translatedThisFrame = false;
    let acted = false;

    // Speed modifier
    let speedMod = 1;
    if (this._keys.has('ShiftLeft') || this._keys.has('ShiftRight')) {
      speedMod = this.boostMultiplier;
    }
    if (this._keys.has('AltLeft') || this._keys.has('AltRight')) {
      speedMod = this.slowMultiplier;
    }

    // Camera local axes (read from current camera state, after controls.update())
    const forward = new THREE.Vector3();
    camera.getWorldDirection(forward);
    const right = new THREE.Vector3().crossVectors(forward, camera.up).normalize();
    const up = new THREE.Vector3().crossVectors(right, forward).normalize();

    // ── Roll (Q / E) ──
    // Modifies camera.up, which TrackballControls reads but does not reset.
    let roll = 0;
    if (this._pressed(ACTIONS.rollLeft))  roll += this.rollSpeed * dt * speedMod;
    if (this._pressed(ACTIONS.rollRight)) roll -= this.rollSpeed * dt * speedMod;

    if (roll !== 0) {
      const rollQ = new THREE.Quaternion().setFromAxisAngle(forward, roll);
      camera.up.applyQuaternion(rollQ).normalize();
      acted = true;
    }

    // ── Translation (WASD + Z/C) ──
    // Moves camera.position and orbitTarget together, preserving the relative
    // offset so TrackballControls orbit/zoom state is undisturbed.
    // Speed reference: the smaller of (distance to orbit-target) and (altitude
    // above nearest Globe surface). At orbital scale, dist-to-target dominates
    // (orbit-rate movement); near a body, altitude-above-surface dominates so
    // surface ops aren't kilometric per keypress. `altitudeRefSceneUnits` is
    // set by `CameraController.adaptSpeeds()` with the ground floor already
    // applied — see comment there for the floor logic.
    const speedRef = this.speedReference(camera.position.distanceTo(orbitTarget));
    const transAmt = speedRef * this.translateSpeed * dt * speedMod;
    const move = new THREE.Vector3();

    if (this._pressed(ACTIONS.forward))  move.addScaledVector(forward, transAmt);
    if (this._pressed(ACTIONS.backward)) move.addScaledVector(forward, -transAmt);
    if (this._pressed(ACTIONS.right))    move.addScaledVector(right, transAmt);
    if (this._pressed(ACTIONS.left))     move.addScaledVector(right, -transAmt);
    if (this._pressed(ACTIONS.up))       move.addScaledVector(up, transAmt);
    if (this._pressed(ACTIONS.down))     move.addScaledVector(up, -transAmt);

    if (move.lengthSq() > 0) {
      camera.position.add(move);
      orbitTarget.add(move);
      this.translatedThisFrame = true;
      acted = true;
    }

    // ── Slew (smooth rotation toward a target position) ──
    if (this._slew) {
      const targetDir = new THREE.Vector3()
        .copy(this._slew.target)
        .sub(camera.position)
        .normalize();
      const currentDir = new THREE.Vector3()
        .subVectors(orbitTarget, camera.position)
        .normalize();

      const angle = currentDir.angleTo(targetDir);
      const SLEW_THRESHOLD = 0.001; // ~0.06°

      if (angle < SLEW_THRESHOLD) {
        const d = camera.position.distanceTo(orbitTarget);
        orbitTarget.copy(camera.position).addScaledVector(targetDir, d);
        const cb = this._slew.onComplete;
        this._slew = null;
        cb?.();
      } else {
        const step = Math.min(this._slew.rate * dt, angle);
        const axis = new THREE.Vector3().crossVectors(currentDir, targetDir);
        if (axis.lengthSq() > 1e-10) {
          axis.normalize();
          const q = new THREE.Quaternion().setFromAxisAngle(axis, step);
          const d = camera.position.distanceTo(orbitTarget);
          const newDir = currentDir.applyQuaternion(q).normalize();
          orbitTarget.copy(camera.position).addScaledVector(newDir, d);
          camera.up.applyQuaternion(q).normalize();
        }
      }
      acted = true;
    }

    return acted;
  }

  dispose(): void {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    this._keys.clear();
    this._slew = null;
  }

  private _pressed(codes: readonly string[]): boolean {
    for (const c of codes) {
      if (this._keys.has(c)) return true;
    }
    return false;
  }
}
