import * as THREE from 'three';
import type { BodyMesh } from '../BodyMesh.js';
import type { CameraSurfacePickResult } from './CameraModes.js';
import { flightEntryCapKm } from './surfaceEntry.js';

/**
 * Auto exploration (#224): free orbit that adapts to what is being explored.
 *
 * A policy inside free orbit, not another camera mode. Each gesture takes hold
 * of the thing the person is exploring, and which thing that is, the context,
 * comes from the anchor, the ground under the camera and what the tracked
 * object is doing:
 *
 * - `orbit`: everything free orbit does, untouched. Globes seen from afar,
 *   orbiting and deep-space spacecraft, and anything ambiguous.
 * - `ground`: the camera is low over the body it is anchored on. A drag pulls
 *   the ground along.
 * - `spot`: the same, about one chosen point on the surface (a place flown to,
 *   a picked point). A drag orbits it, the wheel changes the range to it.
 * - `object`: a tracked vehicle that is itself landed, or slow and low over a
 *   body, with the camera low too. A drag orbits the vehicle, which stays
 *   tracked; the local horizon and the ground's clearance apply.
 *
 * The context is only ever re-decided by the person's own navigation, between
 * gestures. Time, playback, scrubbing, scripted moves, terrain refinement and
 * streaming cannot change it. Every hand-off keeps the pose.
 *
 * In all three low contexts the wheel and a pinch zoom, the horizon levels
 * itself as the ground nears, zooming out eases the view back over the centre
 * of what free orbit will take over, and the camera never goes below the
 * ground.
 */
export type ExplorationContext = 'orbit' | 'ground' | 'spot' | 'object';

/**
 * What a plain drag (or one finger) does near the ground. `auto` follows the
 * context; the others are for a pointer with one button and no modifier keys.
 */
export type ExplorationDrag = 'auto' | 'move' | 'orbit' | 'look';

/** What the policy needs from the controller that owns it. */
export interface ExplorationHost {
  readonly camera: THREE.PerspectiveCamera;
  readonly element: HTMLElement;
  /** The tracked body, or the body the camera is still anchored on. */
  readonly subject: BodyMesh | null;
  readonly tracked: BodyMesh | null;
  /** Free orbit has the camera: no other mode and no flight. */
  readonly free: boolean;
  /** An aim lock (look-at) keeps free orbit's behaviour. */
  readonly aimLocked: boolean;
  readonly scaleFactor: number;
  readonly et: number;
  body(name: string): BodyMesh | undefined;
  pick(ndcX: number, ndcY: number): CameraSurfacePickResult | null;
  /** Ground radius at a scene-frame offset from the body's centre, km; null when unknown. */
  groundRadiusKm(bm: BodyMesh, offset: THREE.Vector3): number | null;
  attitude(bm: BodyMesh): THREE.Quaternion;
  /**
   * Anchor on `bm` with its surface point `target` as the pivot, without
   * moving the camera in space. False when that waits for the next frame,
   * because the scene origin has to move onto `bm` first.
   */
  anchorGround(bm: BodyMesh, target: THREE.Vector3): boolean;
  /** Hand back to free orbit about `bm`'s centre. */
  anchorCentre(bm: BodyMesh): void;
  /** The surface point navigation chose to orbit, in its body's mesh frame. */
  readonly spot: { body: BodyMesh; local: THREE.Vector3 } | null;
  /** Let go of `spot`, keeping the view. */
  releaseSpot(): void;
  setTarget(target: THREE.Vector3): void;
  /** Speed of an object relative to its parent's centre, km/s; null when unknown now. */
  speedKmS(bm: BodyMesh): number | null;
  /** How fast a body turns, rad/s; 0 when it does not or is unknown now. */
  spinRate(bm: BodyMesh): number;
  /** Whether the trackball zooms, while it goes on orbiting. */
  setTrackballZoom(on: boolean): void;
  /**
   * Enable or disable the trackball, dropping its inertia. The unfinished zoom
   * is handed over both ways, as the distance still to travel (scene units).
   */
  handTrackball(enabled: boolean, travel: number): number;
}

/** Below this height (in body radii) the ground context starts; it ends above `EXIT`. */
export const GROUND_ENTER = 0.25;
export const GROUND_EXIT = 0.3;
/** Below this height the view may tilt freely; between here and `GROUND_EXIT` the limit closes to straight down. */
const FREE_TILT = 0.04;
/** Zooming out, the view starts coming back over the body's centre at this height and from this tilt. */
const EASE_FROM = 3e-4;
/** The same about a chosen spot, which is held on screen while the view comes round. */
const EASE_FROM_SPOT = 0.01;
const EASE_FROM_TILT = 100 * Math.PI / 180;
/** Radians per unit of zoom (natural log of range). */
const EASE_MAX_RATE = 0.8;
/** Eye height kept above the ground, km. */
const CLEARANCE_KM = 0.002;
/** Zoom per 100 wheel units, natural log of range: about what free orbit does at the hand-off. */
const WHEEL_ZOOM = 0.2;
const TURN_RAD_PER_PX = 0.005;
const LOOK_RAD_PER_PX = 0.003;
const ZOOM_SMOOTHING_S = 0.07;
/** A steep roll comes level at this pace at most, not in one notch. */
const LEVEL_RAD_PER_S = 1.5;
/** Pointer travel (CSS px) before a press near the ground becomes navigation. */
const PRESS_SLOP_PX = 4;
/** Centroid travel and twist a pinch ignores, so that closing two fingers does not also swing the view. */
const PINCH_SLOP_PX = 12;
const PINCH_SLOP_RAD = 0.12;

const V = () => new THREE.Vector3();
const smooth = (x: number, lo: number, hi: number) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

/** Gravitational parameter of a sphere of water ice per cubed km of radius, km³/s². */
const ICE_MU_PER_KM3 = 2.6e-7;

type Drag = 'slide' | 'look' | 'swing';
type Press = 'left' | 'middle' | 'right' | 'one-finger' | 'two-finger';
type Modifiers = { shift: boolean; ctrl: boolean };

export class AdaptiveExploration {
  private _enabled = false;
  private held: 'orbit' | 'ground' | 'object' = 'orbit';
  /** What a plain drag does near the ground. */
  drag: ExplorationDrag = 'auto';

  /** The body whose ground the context is about (`ground`: the anchor; `object`: the vehicle's parent). */
  private ground: BodyMesh | null = null;
  private object: BodyMesh | null = null;
  private readonly lastAttitude = new THREE.Quaternion();
  private readonly lastUp = V();

  /** Anchoring on the ground waits for the next frame's origin switch. */
  private landing = false;
  private reconsider = false;
  private pointers = 0;
  private gesture: Drag | null = null;
  private dragPx: [number, number][] = [];
  private px = 0;
  private py = 0;
  /** Drag anchor and wheel anchor, in the ground body's mesh frame (scene units). */
  private dragPoint: THREE.Vector3 | null = null;
  private zoomPoint: THREE.Vector3 | null = null;
  private zoomPx: [number, number] | null = null;
  private zoomOverSky = false;
  private orbitRange = 0;
  /** A pinch over a globe seen from afar, taken over from the trackball. */
  private pinching = false;
  private pinchLeft = 0;
  /** A press that takes hold of something once it becomes a drag. `zoom`: what free orbit had left to zoom, if it had the camera. */
  private armed: { kind: Press; mods: Modifiers; x: number; y: number; travel: number; zoom: number | null } | null = null;
  /** What a two-finger gesture has moved and twisted without effect yet; null once it has an effect. */
  private slack: { px: number; twist: number } | null = null;
  private twistLeft = 0;
  /** Ground last sampled under this body, over its reference ellipsoid, km. */
  private sampled: { body: BodyMesh; aboveKm: number } | null = null;
  private _left: BodyMesh | null = null;
  private dt = 0;
  private zoomLeft = 0;

  constructor(private readonly host: ExplorationHost) {}

  get enabled(): boolean { return this._enabled; }

  /** What is being explored now, as the last navigation left it. */
  get context(): ExplorationContext {
    return this.held === 'ground' && this.spot ? 'spot' : this.held;
  }

  /** What the next drag or zoom would take hold of: `context`, or what it would become. */
  get upcoming(): ExplorationContext {
    if (!this._enabled || !this.host.free) return 'orbit';
    const next = this.classify();
    if (next.context !== 'ground') return next.context;
    return this.host.spot?.body === next.body ? 'spot' : 'ground';
  }

  /** The body whose ground the context is about. */
  get groundBody(): BodyMesh | null { return this.held === 'orbit' ? null : this.ground; }

  /** The vehicle the person moved away from to explore the ground around it. */
  get leftVehicle(): BodyMesh | null { return this.held === 'ground' ? this._left : null; }

  /** Turn Auto on or off. Neither moves the camera. */
  setEnabled(on: boolean): void {
    if (on === this._enabled) return;
    if (!on) this.release();
    this._enabled = on;
  }

  /** Give the camera back to free orbit where it is. The caller has moved it, or is about to. */
  release(): void {
    this.endPinch();
    this.disarm();
    this.reconsider = false;
    if (this.held === 'orbit') return;
    this.held = 'orbit';
    this.landing = false;
    this.ground = this.object = this._left = null;
    this.endDrag();
    this.zoomLeft = 0;
    this.zoomPoint = null;
    this.host.handTrackball(true, 0);
  }

  /**
   * Let go of the chosen spot and go on exploring the ground around it, with
   * the view as it is. False when no spot is held.
   */
  releaseSpot(): boolean {
    if (this.upcoming !== 'spot') return false;
    this.host.releaseSpot();
    return true;
  }

  // ── Input. Each returns whether exploration takes the event. ──

  wheel(deltaY: number, clientX: number, clientY: number): boolean {
    if (!this._enabled || !this.host.free) return false;
    this.reconsider = true;
    if (this.held === 'orbit') {
      this.aimZoom(deltaY, clientX, clientY);
      return false;
    }
    // One notch is ±100 or ±120; a trackpad sends many small ones. A single
    // huge delta (a page-mode wheel) counts as three notches at most.
    this.addZoom(Math.max(-300, Math.min(300, deltaY)) / 100 * WHEEL_ZOOM, clientX, clientY);
    return true;
  }

  /** `twist`: how far the two fingers turned about each other, radians, clockwise on screen. */
  pinch(scale: number, dx: number, dy: number, x: number, y: number, twist = 0): boolean {
    if (!this._enabled || !this.host.free) return false;
    this.reconsider = true;
    if (this.armed) this.takeHold();
    if (this.held === 'orbit') {
      if (!this.pinching || !(scale > 0)) return false;
      this.pinchLeft -= Math.log(scale);
      this.zoomPx = [x, y];
      return true;
    }
    if (scale > 0) this.addZoom(-Math.log(scale), x, y);
    if (this.slack) {
      this.slack.px += Math.hypot(dx, dy);
      this.slack.twist += twist;
      if (this.slack.px < PINCH_SLOP_PX && Math.abs(this.slack.twist) < PINCH_SLOP_RAD) return true;
      this.slack = null;
    }
    this.twistLeft += twist;
    this.moveDrag(dx, dy, x, y);
    return true;
  }

  /**
   * Over a globe, free orbit zooms toward its centre, and a feature pointed at
   * slides away. Hold it: remember what is under the pointer, for `afterOrbit`.
   */
  private aimZoom(deltaY: number, x: number, y: number): void {
    const globe = this.host.tracked;
    if (deltaY >= 0 || !globe || !hasGround(globe) || this.host.aimLocked || this.offCentre(globe) > 1e-4) {
      this.zoomPoint = null;
      return;
    }
    if (this.zoomPoint && this.zoomPx && Math.hypot(x - this.zoomPx[0], y - this.zoomPx[1]) <= 6) return;
    this.zoomPx = [x, y];
    this.zoomPoint = this.pickAt(x, y);
    this.orbitRange = this.host.camera.position.distanceTo(globe.position);
  }

  /**
   * After free orbit has zoomed in on a globe: turn the camera about the
   * centre, which it goes on facing, until the feature the zoom was aimed at
   * is under the pointer again. Only for as much as it zoomed, so a globe
   * turning under a waiting camera is left to turn.
   */
  afterOrbit(): void {
    const globe = this.host.tracked;
    if (this.held !== 'orbit') return;
    if (this.pinching && globe) {
      const cam = this.host.camera;
      const h = this.height(globe, cam.position);
      const next = Math.max(h * Math.exp(this.pinchLeft), CLEARANCE_KM * this.host.scaleFactor);
      this.pinchLeft = 0;
      cam.position.addScaledVector(V().subVectors(cam.position, globe.position).normalize(), next - h);
    }
    if (!this.zoomPoint || !this.zoomPx) return;
    if (!globe || !hasGround(globe) || (this.pointers > 0 && !this.pinching) || this.offCentre(globe) > 1e-4) { this.zoomPoint = null; return; }
    const range = this.host.camera.position.distanceTo(globe.position);
    const closing = this.pinching || range < this.orbitRange * (1 - 1e-7);
    this.orbitRange = range;
    if (!closing) return;
    this.reconsider = true;
    const now = this.pickSphere(this.zoomPx, this.zoomPoint.length());
    if (!now) return;
    const from = this.toScene(now).sub(globe.position).normalize();
    const to = this.toScene(this.zoomPoint).sub(globe.position).normalize();
    const cam = this.host.camera;
    const q = new THREE.Quaternion().setFromUnitVectors(from, to);
    this.rotateCamera(q, globe.position);
    cam.up.applyQuaternion(q).normalize();
  }

  private addZoom(amount: number, x: number, y: number): void {
    if (!this.zoomPx || this.zoomOverSky || Math.hypot(x - this.zoomPx[0], y - this.zoomPx[1]) > 6) this.zoomPoint = null;
    this.zoomPx = [x, y];
    this.zoomLeft += amount;
  }

  pressStart(kind: Press, mods: Modifiers, x: number, y: number): boolean {
    if (!this._enabled || !this.host.free) return false;
    this.pointers = 1;
    this.zoomPoint = null;
    this.endPinch();
    this.disarm();
    if (this.held !== 'orbit' || this.classify().context !== 'orbit') {
      // Near the ground: the gesture is not free orbit's. Nothing is taken
      // hold of, or let go of, until the press turns out not to be a click.
      this.endDrag();
      this.armed = { kind, mods, x, y, travel: 0, zoom: this.held === 'orbit' ? this.host.handTrackball(false, 0) : null };
      return true;
    }
    // The trackball scales a pinch by the distance to the globe's centre, so
    // one pinch from orbit reaches the ground. Over a globe, scale the
    // height instead, and keep what the fingers are on under them.
    const globe = this.host.tracked;
    if (kind === 'two-finger' && globe && hasGround(globe) && !this.host.aimLocked && this.offCentre(globe) <= 1e-4) {
      this.pinching = true;
      this.host.setTrackballZoom(false);
      this.zoomPx = [x, y];
      this.zoomPoint = this.pickAt(x, y);
    }
    return false;
  }

  /** Enter the context an armed press was made in, and start its drag there. */
  private takeHold(): void {
    const a = this.armed;
    if (!a) return;
    this.armed = null;
    this.decide();
    if (this.held === 'orbit') { if (a.zoom !== null) this.host.handTrackball(true, a.zoom); return; }
    this.hold(a.kind, a.mods, a.x, a.y);
  }

  /** The press ended as a click, or something else took the camera: free orbit goes on. */
  private disarm(): void {
    if (!this.armed) return;
    if (this.armed.zoom !== null) this.host.handTrackball(true, this.armed.zoom);
    this.armed = null;
  }

  /** What a press takes hold of, and how. */
  private hold(kind: Press, mods: Modifiers, x: number, y: number): void {
    this.endDrag();
    this.pointers = 1;
    this.px = x;
    this.py = y;
    this.slack = kind === 'two-finger' ? { px: 0, twist: 0 } : null;
    this.gesture = this.gestureFor(kind, mods);
    // Going somewhere else over the ground lets go of what was being inspected.
    if (this.gesture === 'slide') this.leaveAnchor();
    this.dragPoint = null;
    if (this.gesture === 'slide' || (this.gesture === 'swing' && this.context === 'ground')) {
      this.dragPoint = this.pickAt(x, y);
      // The sky has nothing to hold.
      if (!this.dragPoint) this.gesture = 'look';
    }
  }

  private gestureFor(kind: Press, mods: Modifiers): Drag {
    if (kind === 'middle') return 'slide';
    // Two fingers orbit whatever is under them, a vehicle and a spot included.
    if (kind === 'two-finger') return 'swing';
    if (mods.shift) return 'look';
    const inspecting = this.context !== 'ground';
    if (kind === 'right' || mods.ctrl) return inspecting ? 'look' : 'swing';
    switch (this.drag) {
      case 'move': return 'slide';
      case 'orbit': return 'swing';
      case 'look': return 'look';
      default: return inspecting ? 'swing' : 'slide';
    }
  }

  moveDrag(dx: number, dy: number, x: number, y: number): void {
    if (this.armed) {
      this.armed.travel += Math.abs(dx) + Math.abs(dy);
      if (this.armed.travel <= PRESS_SLOP_PX) return;
      const { x: x0, y: y0 } = this.armed;
      this.takeHold();
      dx = x - x0;
      dy = y - y0;
    }
    if (!this.gesture) return;
    this.dragPx.push([dx, dy]);
    this.px = x;
    this.py = y;
  }

  private endPinch(): void {
    if (!this.pinching) return;
    this.pinching = false;
    this.pinchLeft = 0;
    this.host.setTrackballZoom(true);
  }

  pressEnd(): void {
    this.pointers = 0;
    this.endPinch();
    this.disarm();
    if (this.gesture) this.reconsider = true;
    this.endDrag();
  }

  private endDrag(): void {
    this.gesture = null;
    this.dragPoint = null;
    this.dragPx.length = 0;
    this.slack = null;
    this.twistLeft = 0;
  }

  // ── Frame ──

  /**
   * One frame. True when exploration owns the camera: it has carried it with
   * its anchor and applied the input. False leaves the frame to free orbit.
   */
  step(dt: number, keys: { forward: number; right: number; up: number; turn: number; speed: number }): boolean {
    if (!this._enabled) return false;
    this.dt = dt;
    const moving = keys.forward !== 0 || keys.right !== 0 || keys.up !== 0 || keys.turn !== 0;
    if (moving) this.reconsider = true;
    // Someone else re-anchored the camera (a cut, a Track, a script).
    const expected = this.held === 'ground' ? this.ground : this.object;
    if (this.landing && this.host.tracked === expected) this.landing = false;
    if (this.held !== 'orbit' && (this.host.tracked !== expected || this.host.aimLocked)) {
      const again = this.reconsider;
      this.release();
      this.reconsider = again;
    }
    if (this.reconsider && this.pointers === 0) {
      this.reconsider = false;
      this.decide();
    }
    if (this.held === 'orbit') return false;
    if (this.landing) return true;

    this.carry();
    if (moving) {
      if (keys.forward || keys.right || keys.up) this.leaveAnchor();
      if (this.landing) return true;
      this.travel(keys, dt);
    }
    this.applyZoom(dt);
    this.applyDrag();
    this.keepClear();
    this.syncTarget();
    return true;
  }

  // ── Which context ──

  /** Height over `bm`'s ground, scene units, at a scene position. */
  private height(bm: BodyMesh, p: THREE.Vector3): number {
    return p.distanceTo(bm.position) - this.groundRadius(bm, p);
  }

  /**
   * The ground's radius there, scene units. Where its terrain is not decoded
   * right now (still loading, or streamed out again), the relief last sampled
   * on this body stands in, so that a gap does not move the ground.
   */
  private groundRadius(bm: BodyMesh, p: THREE.Vector3): number {
    const offset = V().subVectors(p, bm.position);
    const km = this.host.groundRadiusKm(bm, offset);
    const reference = ellipsoidRadius(bm, offset, this.host.attitude(bm));
    if (km !== null && km > 0) {
      this.sampled = { body: bm, aboveKm: km - reference };
      return km * this.host.scaleFactor;
    }
    return (reference + (this.sampled?.body === bm ? this.sampled.aboveKm : 0)) * this.host.scaleFactor;
  }

  /**
   * Whether there is a height to keep clear of. Terrain can lie kilometres
   * below its datum, so before any of it is decoded the datum is no floor; the
   * renderer's own terrain clamp still is.
   */
  private groundKnown(bm: BodyMesh): boolean {
    return !bm.hasTerrain || this.sampled?.body === bm;
  }

  /** What the camera is exploring where it stands. Changes nothing. */
  private classify(): { context: 'orbit' } | { context: 'ground'; body: BodyMesh } | { context: 'object'; object: BodyMesh; parent: BodyMesh } {
    const { camera, subject, tracked } = this.host;
    const orbit = { context: 'orbit' } as const;
    if (!subject || this.host.aimLocked) return orbit;
    const inRadii = (bm: BodyMesh) => this.height(bm, camera.position) / (bm.displayRadius * this.host.scaleFactor);
    if (hasGround(subject)) {
      const h = inRadii(subject);
      if (this.held === 'ground' && this.ground === subject) {
        const back = h > GROUND_EXIT && this.offCentre(subject) < 0.002 && this.zoomLeft >= 0;
        return back ? orbit : { context: 'ground', body: subject };
      }
      // Deep inside the body is a camera nobody has placed yet, not a low one.
      return h < GROUND_ENTER && h > -0.05 ? { context: 'ground', body: subject } : orbit;
    }
    const parent = subject.body.parentName ? this.host.body(subject.body.parentName) : undefined;
    if (!parent || !hasGround(parent) || !this.lowAndSlow(subject, parent)) return orbit;
    const h = inRadii(parent);
    if (this.held === 'object' && this.object === subject) {
      // After looking around, wait until the view is back on the vehicle.
      return h > GROUND_EXIT && this.offCentre(subject) < 0.002 ? orbit : { context: 'object', object: subject, parent };
    }
    if (h > GROUND_ENTER) return orbit;
    // Let go of, it is part of the scenery; the ground around it is not.
    return tracked === subject ? { context: 'object', object: subject, parent } : { context: 'ground', body: parent };
  }

  private decide(): void {
    const next = this.classify();
    if (next.context === 'orbit') { this.leave(); return; }
    if (next.context === 'ground') {
      if (this.held !== 'ground' || this.ground !== next.body) this.enterGround(next.body);
      return;
    }
    if (this.held === 'object' && this.object === next.object) return;
    const travel = this.host.handTrackball(false, 0);
    this.held = 'object';
    this.object = next.object;
    this.ground = next.parent;
    this._left = null;
    this.zoomLeft = asZoom(travel, this.host.camera.position.distanceTo(next.object.position));
    this.noteAttitude();
  }

  /**
   * Whether the tracked object belongs to the ground beneath it: fixed to the
   * surface, or low and well below orbital speed (over ground that may itself
   * be turning). An orbiter at its lowest is neither, however near the camera
   * is to it. A catalog seldom gives a body's gravity; then it is taken to be
   * no denser than ice, whose slower orbits leave the doubtful cases to plain
   * free orbit, as a vehicle with no position here and now is.
   */
  private lowAndSlow(object: BodyMesh, parent: BodyMesh): boolean {
    if (object.body.geometryData?.surfaceLock) return true;
    const sf = this.host.scaleFactor;
    const radius = parent.displayRadius;
    const clearanceKm = this.height(parent, object.position) / sf;
    if (clearanceKm > Math.min(flightEntryCapKm(radius), 0.2 * radius)) return false;
    const mu = parent.body.mu ?? ICE_MU_PER_KM3 * radius ** 3;
    const speed = this.host.speedKmS(object);
    if (speed === null) return false;
    const rKm = object.position.distanceTo(parent.position) / sf;
    return speed < 0.5 * Math.sqrt(mu / rKm) + this.host.spinRate(parent) * rKm;
  }

  /** The chosen spot, while it is on the ground being explored. */
  private get spot(): THREE.Vector3 | null {
    const s = this.host.spot;
    return s && s.body === this.ground && !this.object ? s.local : null;
  }

  private enterGround(bm: BodyMesh): void {
    const travel = this.host.handTrackball(false, 0);
    this.held = 'ground';
    this.ground = bm;
    this.object = null;
    this._left = null;
    const spot = this.spot;
    const hit = spot ? null : this.pickLocal(0, 0);
    const target = spot ? this.toScene(spot) : hit ? this.toScene(hit) : this.aheadPoint();
    const about = this.zoomPoint && !spot ? this.toScene(this.zoomPoint) : target;
    this.zoomLeft = asZoom(travel, this.host.camera.position.distanceTo(about));
    this.landing = !this.host.anchorGround(bm, target);
    this.noteAttitude();
  }

  /** From a vehicle or a chosen spot to the ground around it: the same view, now anchored on the body. */
  private leaveAnchor(): void {
    const bm = this.ground;
    if (this.spot) this.host.releaseSpot();
    if (!bm || !this.object) return;
    this.held = 'ground';
    this._left = this.object;
    this.object = null;
    this.zoomPoint = null;
    const hit = this.pickLocal(0, 0);
    this.landing = !this.host.anchorGround(bm, hit ? this.toScene(hit) : this.aheadPoint());
    this.noteAttitude();
  }

  private leave(): void {
    if (this.held === 'orbit') return;
    const was = this.held;
    const ground = this.ground;
    const travel = this.zoomLeft === 0 ? 0 : this.zoomLeft * this.host.camera.position.distanceTo(this.zoomAnchor(this.zoomLeft > 0).anchor);
    this.held = 'orbit';
    this.ground = this.object = this._left = null;
    this.endDrag();
    if (was === 'ground' && ground) this.host.anchorCentre(ground);
    this.host.handTrackball(true, travel);
    this.zoomLeft = 0;
    this.zoomPoint = null;
  }

  // ── Carrying the camera with its anchor ──

  private noteAttitude(): void {
    if (!this.ground) return;
    this.lastAttitude.copy(this.host.attitude(this.ground));
    if (this.object) this.lastUp.copy(this.upAt(this.object.position));
  }

  /**
   * Hold the view relative to the ground (or the vehicle's local horizon) as
   * time runs. The vehicle's own translation arrives with the scene origin,
   * which sits on it; only the turn of its horizon is applied here.
   */
  private carry(): void {
    const bm = this.ground!;
    const q = this.host.attitude(bm);
    const dq = this.lastAttitude.clone().invert().premultiply(q);
    if (this.object) {
      const centre = this.object.position;
      this.rotateCamera(dq, centre);
      const carried = this.lastUp.clone().applyQuaternion(dq);
      const up = this.upAt(centre);
      this.rotateCamera(new THREE.Quaternion().setFromUnitVectors(carried, up), centre);
      this.lastUp.copy(up);
    } else {
      this.rotateCamera(dq, bm.position);
    }
    this.lastAttitude.copy(q);
  }

  private rotateCamera(q: THREE.Quaternion, about: THREE.Vector3): void {
    const cam = this.host.camera;
    cam.position.sub(about).applyQuaternion(q).add(about);
    cam.quaternion.premultiply(q).normalize();
  }

  // ── Zoom ──

  private applyZoom(dt: number): void {
    if (this.zoomLeft === 0) return;
    let step = this.zoomLeft * (1 - Math.exp(-dt / ZOOM_SMOOTHING_S));
    if (Math.abs(this.zoomLeft) < 1e-3) step = this.zoomLeft;
    this.zoomLeft -= step;
    if (Math.abs(this.zoomLeft) < 1e-9) this.zoomLeft = 0;
    const cam = this.host.camera;
    const { anchor, hold: held } = this.zoomAnchor(step > 0);
    let hold = held;
    const offset = V().subVectors(cam.position, anchor);
    const minRange = CLEARANCE_KM * this.host.scaleFactor;
    const range = offset.length();
    const next = Math.max(range * Math.exp(step), Math.min(range, minRange));
    offset.divideScalar(range);
    if (step > 0 && !this.object) {
      // Nearing the hand-off, go straight out from the body's centre, which is
      // where free orbit will take over.
      const bm = this.ground!;
      const h = Math.max(1e-9, this.height(bm, cam.position) / (bm.displayRadius * this.host.scaleFactor));
      const leaving = smooth(Math.log(h), Math.log(GROUND_ENTER / 3), Math.log(GROUND_ENTER));
      offset.lerp(V().subVectors(cam.position, bm.position).normalize(), leaving).normalize();
      hold *= 1 - leaving;
    }
    cam.position.addScaledVector(offset, next - range);
    this.keepClear();
    if (step > 0) this.easeOverCentre(step, anchor, hold);
    this.level(Math.abs(step) * 6, V().subVectors(anchor, cam.position).normalize());
    // Still zooming: look at the context again next frame.
    this.reconsider = true;
  }

  /**
   * The point a zoom works about, and how far (0..1) it is held on screen.
   *
   * Out from a view along the ground, backing away from a point near the
   * horizon would carry the camera off sideways for hundreds of km. There the
   * camera rises from where it is instead, blending into holding the point as
   * the pointer comes down from the horizon.
   */
  private zoomAnchor(out: boolean): { anchor: THREE.Vector3; hold: number } {
    if (this.object) return { anchor: this.object.position.clone(), hold: 1 };
    if (this.spot) return { anchor: this.toScene(this.spot), hold: 1 };
    const cam = this.host.camera;
    const bm = this.ground!;
    if (!this.zoomPoint || this.zoomOverSky) {
      this.zoomPoint = this.zoomPx ? this.pickAt(...this.zoomPx) : this.pickLocal(0, 0);
      this.zoomOverSky = !this.zoomPoint;
      if (!this.zoomPoint) {
        // Nothing to close on: go along the pointer's ray by a few times the height.
        const reach = Math.max(4 * this.height(bm, cam.position), 0.02 * this.host.scaleFactor);
        this.zoomPoint = this.toLocal(this.rayAt(...(this.zoomPx ?? this.centrePx())).multiplyScalar(reach).add(cam.position));
      }
    }
    const point = this.toScene(this.zoomPoint);
    if (!out) return { anchor: point, hold: 1 };
    const up = this.upAt(cam.position);
    const to = V().subVectors(point, cam.position);
    const down = Math.asin(THREE.MathUtils.clamp(-to.dot(up) / Math.max(to.length(), 1e-30), -1, 1)) * 180 / Math.PI;
    const hold = this.zoomOverSky ? 0 : smooth(down, 8, 35);
    if (hold === 1) return { anchor: point, hold };
    const below = cam.position.clone().addScaledVector(up, -Math.max(this.height(bm, cam.position), CLEARANCE_KM * this.host.scaleFactor));
    return { anchor: below.lerp(point, hold), hold };
  }

  /** How far from straight down the view may point at this height, radians. */
  private tiltLimit(): number {
    const bm = this.ground!;
    const h = Math.max(1e-9, this.height(bm, this.host.camera.position) / (bm.displayRadius * this.host.scaleFactor));
    return Math.PI * (1 - smooth(Math.log(h), Math.log(FREE_TILT), Math.log(GROUND_ENTER)));
  }

  /** Angle between the view and the body's centre. */
  private offCentre(bm: BodyMesh): number {
    const cam = this.host.camera;
    return cam.getWorldDirection(V()).angleTo(V().subVectors(bm.position, cam.position));
  }

  /**
   * Going back up, bring the view over the body's centre so free orbit can
   * take it without a turn: swing about the zoom anchor, which stays where it
   * is on screen, and settle what is left in place.
   */
  private easeOverCentre(step: number, anchor: THREE.Vector3, hold: number): void {
    const bm = this.object ?? this.ground!;
    if (this.object) {
      // Keep the vehicle; only an earlier look-around is eased back onto it.
      const h = this.height(this.ground!, this.host.camera.position) / (this.ground!.displayRadius * this.host.scaleFactor);
      const off = this.offCentre(bm);
      this.turnToward(bm.position, off * (1 - Math.exp(-6 * step * smooth(Math.log(h), Math.log(FREE_TILT), Math.log(GROUND_ENTER)))));
      return;
    }
    const h = Math.max(1e-9, this.height(bm, this.host.camera.position) / (bm.displayRadius * this.host.scaleFactor));
    const allowed = EASE_FROM_TILT * (1 - smooth(Math.log(h), Math.log(this.spot ? EASE_FROM_SPOT : EASE_FROM), Math.log(GROUND_ENTER)));
    const over = this.offCentre(bm) - allowed;
    if (over <= 0) return;
    // Bounded per unit of zoom, so a view of the sky comes round over a few
    // notches and not in one.
    const correct = Math.min(over * (1 - Math.exp(-8 * step)), step * EASE_MAX_RATE);
    const cam = this.host.camera;
    const axis = V().crossVectors(cam.getWorldDirection(V()), V().subVectors(bm.position, cam.position));
    if (axis.lengthSq() === 0) return;
    // Over the anchor, which stays put on screen while the camera rises above it.
    // Where the anchor is not held (a glance at the horizon), turn in place.
    this.rotateCamera(new THREE.Quaternion().setFromAxisAngle(axis.normalize(), correct * hold), anchor);
    this.turnToward(bm.position, Math.min(this.offCentre(bm), correct * (1 - hold)));
  }

  private turnToward(point: THREE.Vector3, angle: number): void {
    const cam = this.host.camera;
    const axis = V().crossVectors(cam.getWorldDirection(V()), V().subVectors(point, cam.position));
    if (!(angle > 0) || axis.lengthSq() === 0) return;
    cam.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(axis.normalize(), angle)).normalize();
  }

  // ── Drags ──

  private applyDrag(): void {
    if (!this.gesture) return;
    let dx = 0, dy = 0;
    for (const [x, y] of this.dragPx) { dx += x; dy += y; }
    this.dragPx.length = 0;
    const twist = this.twistLeft;
    this.twistLeft = 0;
    if (dx === 0 && dy === 0 && twist === 0) return;
    if (this.pointers > 0 && this.zoomLeft === 0) this.zoomPoint = null;
    if (this.gesture === 'look') this.look(dx, dy);
    else if (this.gesture === 'slide') this.slide(dx, dy);
    else {
      const about = this.object ? this.object.position : this.toScene(this.spot ?? this.dragPoint!);
      this.swing(about, dx, dy);
      if (twist !== 0) this.rotateCamera(new THREE.Quaternion().setFromAxisAngle(this.upAt(about), twist), about);
    }
    this.level(Math.hypot(dx, dy) * 0.01 + Math.abs(twist), this.host.camera.getWorldDirection(V()));
  }

  /** Turn the view about the camera, yaw about the local up. */
  private look(dx: number, dy: number): void {
    const cam = this.host.camera;
    const up = this.upAt(cam.position);
    const forward = cam.getWorldDirection(V());
    const pitch = Math.asin(THREE.MathUtils.clamp(forward.dot(up), -1, 1));
    const limit = 88 * Math.PI / 180;
    const next = THREE.MathUtils.clamp(pitch - dy * LOOK_RAD_PER_PX, Math.min(pitch, -limit), Math.max(pitch, limit));
    const right = V().set(1, 0, 0).applyQuaternion(cam.quaternion);
    cam.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(right, next - pitch));
    cam.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(up, -dx * LOOK_RAD_PER_PX)).normalize();
  }

  /**
   * Hold the ground under the pointer: turn the camera about the body's
   * centre until the point that was under the pointer is under it again.
   * Near the horizon, where one pixel spans kilometres, the reach is bounded.
   */
  private slide(dx: number, dy: number): void {
    const bm = this.ground!;
    const cam = this.host.camera;
    if (!this.dragPoint) return;
    const radius = this.dragPoint.length();
    const range = cam.position.distanceTo(this.toScene(this.dragPoint));
    const perPx = 2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) / Math.max(1, this.host.element.clientHeight);
    const a = this.pickSphere([this.px - dx, this.py - dy], radius);
    const b = this.pickSphere([this.px, this.py], radius);
    let from: THREE.Vector3, to: THREE.Vector3;
    const reach = 6 * Math.hypot(dx, dy) * perPx * range;
    if (a && b && a.distanceTo(b) <= reach) {
      from = this.toScene(b).sub(bm.position);
      to = this.toScene(a).sub(bm.position);
    } else {
      // Grazing: move at the rate of the point first held, forward and across.
      const up = this.upAt(cam.position);
      const right = V().set(1, 0, 0).applyQuaternion(cam.quaternion);
      const ahead = V().crossVectors(up, right).normalize();
      const steep = Math.max(0.17, Math.abs(cam.getWorldDirection(V()).dot(up)));
      const held = Math.min(range, 40 * Math.max(this.height(bm, cam.position), CLEARANCE_KM * this.host.scaleFactor));
      const move = right.multiplyScalar(-dx * perPx * held).addScaledVector(ahead, dy * perPx * held / steep);
      from = V().subVectors(cam.position, bm.position);
      to = from.clone().add(move);
    }
    if (from.lengthSq() === 0 || to.lengthSq() === 0) return;
    this.rotateCamera(new THREE.Quaternion().setFromUnitVectors(from.normalize(), to.normalize()), bm.position);
  }

  /** Swing about a point: across turns about its local up, down climbs over it. */
  private swing(point: THREE.Vector3, dx: number, dy: number): void {
    const cam = this.host.camera;
    const up = this.upAt(point);
    this.rotateCamera(new THREE.Quaternion().setFromAxisAngle(up, -dx * TURN_RAD_PER_PX), point);
    const offset = V().subVectors(cam.position, point);
    // The screen's own right, made horizontal: looking almost straight down,
    // the heading of the view is no guide to which way is up on the screen.
    const right = V().set(1, 0, 0).applyQuaternion(cam.quaternion);
    right.addScaledVector(up, -right.dot(up)).normalize();
    const elevation = Math.asin(THREE.MathUtils.clamp(offset.dot(up) / offset.length(), -1, 1));
    const lowest = this.object ? -80 : 1;
    let climb = dy * TURN_RAD_PER_PX;
    climb = THREE.MathUtils.clamp(climb, Math.min(0, lowest * Math.PI / 180 - elevation), Math.max(0, 89.9 * Math.PI / 180 - elevation));
    if (climb < 0 && !this.object) {
      // Not further from straight down than this height allows.
      climb = -Math.min(-climb, Math.max(0, this.tiltLimit() - this.offCentre(this.ground!)));
    }
    if (climb === 0) return;
    const before = cam.position.clone(), q0 = cam.quaternion.clone();
    // Positive climbs: the camera goes over the point, the view tips down.
    let t = 1;
    for (let i = 0; i < 6; i++) {
      this.rotateCamera(new THREE.Quaternion().setFromAxisAngle(right, -climb * t), point);
      if (climb > 0 || this.height(this.ground!, cam.position) >= CLEARANCE_KM * this.host.scaleFactor) return;
      cam.position.copy(before);
      cam.quaternion.copy(q0);
      t *= 0.5;
    }
  }

  // ── Keyboard ──

  /** Move level with the ground, at a pace that follows the height over it. */
  private travel(keys: { forward: number; right: number; up: number; turn: number; speed: number }, dt: number): void {
    const cam = this.host.camera;
    const bm = this.ground!;
    if (keys.turn !== 0) {
      const about = this.object ? this.object.position : cam.position;
      this.rotateCamera(new THREE.Quaternion().setFromAxisAngle(this.upAt(about), keys.turn * dt), about);
    }
    if (this.object) return;
    this.zoomPoint = null;
    const up = this.upAt(cam.position);
    const h = Math.max(this.height(bm, cam.position), CLEARANCE_KM * this.host.scaleFactor);
    const step = Math.max(1.2 * h, 0.003 * this.host.scaleFactor) * keys.speed * dt;
    const right = V().set(1, 0, 0).applyQuaternion(cam.quaternion);
    right.addScaledVector(up, -right.dot(up)).normalize();
    const ahead = V().crossVectors(up, right).normalize();
    const move = ahead.multiplyScalar(keys.forward).addScaledVector(right, keys.right);
    if (move.lengthSq() > 0) {
      const from = V().subVectors(cam.position, bm.position);
      const to = from.clone().addScaledVector(move.normalize(), step);
      this.rotateCamera(new THREE.Quaternion().setFromUnitVectors(from.normalize(), to.normalize()), bm.position);
    }
    if (keys.up !== 0) cam.position.addScaledVector(up, keys.up * step);
    this.level(2 * dt, cam.getWorldDirection(V()));
  }

  // ── Ground, horizon, target ──

  /** Never below the ground: lifted straight up, the view kept. */
  private keepClear(): void {
    const bm = this.ground!;
    const cam = this.host.camera;
    const short = CLEARANCE_KM * this.host.scaleFactor - this.height(bm, cam.position);
    if (short <= 0 || !this.groundKnown(bm)) return;
    const offset = V().subVectors(cam.position, bm.position);
    cam.position.addScaledVector(offset.normalize(), short);
  }

  /**
   * Bring the horizon level, a share `amount` of the way: only ever while the
   * person is moving the camera, more the lower it is, and not at all looking
   * straight down, where there is no horizon to level.
   */
  private level(amount: number, axis: THREE.Vector3): void {
    const bm = this.ground!;
    const cam = this.host.camera;
    const h = Math.max(1e-9, this.height(bm, cam.position) / (bm.displayRadius * this.host.scaleFactor));
    const low = 1 - smooth(Math.log(h), Math.log(FREE_TILT), Math.log(GROUND_ENTER));
    const forward = cam.getWorldDirection(V());
    const { roll, horizontal } = rollOff(cam, this.upAt(this.object ? this.object.position : cam.position));
    const weight = low * smooth(horizontal, 0.1, 0.5);
    if (weight === 0 || Math.abs(roll) < 1e-7) return;
    // About the pointer's ray, so what is under the pointer stays there.
    const about = axis.dot(forward) > 0.5 ? axis : forward;
    const most = LEVEL_RAD_PER_S * this.dt;
    const turn = THREE.MathUtils.clamp(roll * (1 - Math.exp(-amount * weight)), -most, most);
    cam.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(about, turn)).normalize();
  }

  /** The body's "up" at a scene position: the reference ellipsoid's normal. */
  private upAt(p: THREE.Vector3): THREE.Vector3 { return surfaceUp(this.ground!, this.host.attitude(this.ground!), p); }

  private syncTarget(): void {
    const cam = this.host.camera;
    cam.up.set(0, 1, 0).applyQuaternion(cam.quaternion).normalize();
    if (this.object) {
      const p = this.object.position;
      if (this.offCentre(this.object) < 1e-6) this.host.setTarget(p);
      else this.host.setTarget(cam.getWorldDirection(V()).multiplyScalar(cam.position.distanceTo(p)).add(cam.position));
      return;
    }
    const spot = this.spot;
    if (spot) {
      const p = this.toScene(spot);
      const reach = cam.position.distanceTo(p);
      const facing = cam.getWorldDirection(V());
      const off = facing.angleTo(V().subVectors(p, cam.position));
      this.host.setTarget(off < 1e-6 ? p : facing.multiplyScalar(reach).add(cam.position));
      return;
    }
    const radius = this.groundRadius(this.ground!, cam.position);
    const hit = this.pickSphere(this.centrePx(), radius);
    this.host.setTarget(hit ? this.toScene(hit) : this.aheadPoint());
  }

  private aheadPoint(): THREE.Vector3 {
    const cam = this.host.camera;
    const reach = Math.max(4 * this.height(this.ground!, cam.position), 0.01 * this.host.scaleFactor);
    return cam.getWorldDirection(V()).multiplyScalar(reach).add(cam.position);
  }

  // ── Picking and frames ──

  /** The body whose surface is picked: the context's, or the globe free orbit is about. */
  private get surface(): BodyMesh { return this.ground ?? this.host.subject!; }

  private toScene(local: THREE.Vector3): THREE.Vector3 {
    return local.clone().applyQuaternion(this.host.attitude(this.surface)).add(this.surface.position);
  }

  private toLocal(p: THREE.Vector3): THREE.Vector3 {
    return p.clone().sub(this.surface.position).applyQuaternion(this.host.attitude(this.surface).clone().invert());
  }

  private centrePx(): [number, number] {
    const r = this.host.element.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }

  private ndc(x: number, y: number): [number, number] {
    const r = this.host.element.getBoundingClientRect();
    return [((x - r.left) / r.width) * 2 - 1, 1 - ((y - r.top) / r.height) * 2];
  }

  private rayAt(x: number, y: number): THREE.Vector3 {
    const cam = this.host.camera;
    const [nx, ny] = this.ndc(x, y);
    const t = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2);
    return V().set(nx * t * cam.aspect, ny * t, -1).applyQuaternion(cam.quaternion).normalize();
  }

  private pickAt(x: number, y: number): THREE.Vector3 | null { return this.pickLocal(...this.ndc(x, y)); }

  private pickLocal(nx: number, ny: number): THREE.Vector3 | null {
    const bm = this.surface;
    this.host.camera.updateMatrixWorld();
    const hit = this.host.pick(nx, ny);
    if (!hit || hit.bodyName !== bm.body.name) return null;
    const [x, y, z] = hit.bodyFixedHitKm;
    return V().set(x, z, -y).multiplyScalar(this.host.scaleFactor);
  }

  /** Where a pixel's ray meets a sphere of `radius` about the ground body, in its mesh frame. */
  private pickSphere([x, y]: [number, number], radius: number): THREE.Vector3 | null {
    const cam = this.host.camera;
    const dir = this.rayAt(x, y);
    const o = V().subVectors(cam.position, this.surface.position);
    const b = o.dot(dir);
    // (|o| − r)(|o| + r) keeps metres of height at planetary radii.
    const d = o.length();
    const disc = b * b - (d - radius) * (d + radius);
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    if (!(t > 0)) return null;
    return this.toLocal(dir.multiplyScalar(t).add(cam.position));
  }
}

/** Distance still to travel as a zoom (natural log of range), kept to a few notches. */
function asZoom(travel: number, range: number): number {
  return range > 0 ? Math.max(-0.5, Math.min(0.5, travel / range)) : 0;
}

/** The normal of `bm`'s reference ellipsoid (its geodetic "up") at a scene position. */
export function surfaceUp(bm: BodyMesh, attitude: THREE.Quaternion, p: THREE.Vector3): THREE.Vector3 {
  const u = V().subVectors(p, bm.position).applyQuaternion(attitude.clone().invert());
  const radii = bm.body.radii;
  // Mesh frame is Y-up: the polar radius is along y.
  if (radii && radii[0] > 0 && radii[2] > 0) u.set(u.x / radii[0] ** 2, u.y / radii[2] ** 2, u.z / (radii[1] || radii[0]) ** 2);
  return u.applyQuaternion(attitude).normalize();
}

/**
 * The turn about the line of sight that would make the view level against
 * `up`, and how much of the line of sight is horizontal: near 0 there is no
 * horizon to level, and the turn means nothing.
 */
export function rollOff(camera: THREE.Camera, up: THREE.Vector3): { roll: number; horizontal: number } {
  const forward = camera.getWorldDirection(V());
  const levelRight = V().crossVectors(forward, up);
  const horizontal = levelRight.length();
  if (horizontal === 0) return { roll: 0, horizontal };
  levelRight.divideScalar(horizontal);
  const right = V().set(1, 0, 0).applyQuaternion(camera.quaternion);
  return { roll: Math.atan2(V().crossVectors(right, levelRight).dot(forward), right.dot(levelRight)), horizontal };
}

export function hasGround(bm: BodyMesh): boolean {
  const type = bm.body.geometryType;
  return (type === 'Globe' || type === 'Ellipsoid' || type === 'Dsk') && !!bm.body.radii && bm.body.radii[0] > 0;
}

/** The reference ellipsoid's radius toward a scene-frame offset, km. */
function ellipsoidRadius(bm: BodyMesh, offset: THREE.Vector3, attitude: THREE.Quaternion): number {
  const [a, b, c] = bm.body.radii ?? [bm.displayRadius, bm.displayRadius, bm.displayRadius];
  const u = offset.clone().applyQuaternion(attitude.clone().invert()).normalize();
  const k = (u.x / a) ** 2 + (u.y / c) ** 2 + (u.z / b) ** 2;
  return k > 0 ? 1 / Math.sqrt(k) : a;
}
