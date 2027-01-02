/**
 * Auto exploration (#224) on a real `CameraController`, driven through its own
 * pointer, wheel and key listeners: what each context does, and what never
 * changes it. The world is a smooth oblate globe with hills, so the ground, the
 * picks and the "up" all have closed forms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraController, surfaceAttitude } from '../CameraController.js';
import type { BodyMesh } from '../../BodyMesh.js';

type Listener = (e: unknown) => void;
class Target {
  private readonly map = new Map<string, Set<Listener>>();
  addEventListener(t: string, f: Listener) { this.map.set(t, (this.map.get(t) ?? new Set()).add(f)); }
  removeEventListener(t: string, f: Listener) { this.map.get(t)?.delete(f); }
  fire(t: string, e: unknown) { for (const f of [...(this.map.get(t) ?? [])]) f(e); }
}

const W = 1000, H = 700;
/** Equatorial and polar radius, relief amplitude and its mean offset from the ellipsoid, km. */
interface World { a: number; c: number; relief: number; offset: number; type: string; mu?: number }
const MARS: World = { a: 3396, c: 3376, relief: 1.5, offset: -2, type: 'Globe', mu: 42828 };
/** The size of a small asteroid, lumpy, as a shape model. */
const ASTEROID: World = { a: 0.28, c: 0.25, relief: 0.012, offset: 0, type: 'Dsk', mu: 4.9e-9 };
let A = MARS.a, C = MARS.c, relief = MARS.relief, offsetKm = MARS.offset;
/** Ground radius along a mesh-frame (Y up) unit direction, km. */
const groundR = (u: THREE.Vector3) =>
  1 / Math.sqrt((u.x * u.x + u.z * u.z) / (A * A) + (u.y * u.y) / (C * C)) + relief * Math.sin(u.x * (A > 1 ? 90 : 9)) * Math.cos(u.z * (A > 1 ? 70 : 7)) + offsetKm;

function setup(auto = true, world = MARS) {
  ({ a: A, c: C, relief, offset: offsetKm } = world);
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const win = Object.assign(new Target(), { pageXOffset: 0, pageYOffset: 0 });
  vi.stubGlobal('window', win);
  const doc = Object.assign(new Target(), { defaultView: win, documentElement: { clientLeft: 0, clientTop: 0 } });
  const el = Object.assign(new Target(), {
    style: {}, ownerDocument: doc, clientWidth: W, clientHeight: H, setPointerCapture() {}, releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
  });
  const camera = new THREE.PerspectiveCamera(50, W / H, 1e-6, 1e9);
  const cc = new CameraController(camera, el as unknown as HTMLElement);
  const globe: BodyMesh = {
    position: new THREE.Vector3(), displayRadius: A, scaleFactor: 1, hasTerrain: world.type === 'Globe',
    mesh: { quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, C / A, 1) },
    bodyToWorldQuaternion: (q: THREE.Quaternion) => q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2).premultiply(globe.mesh.quaternion),
    body: { name: 'Mars', classification: 'planet', geometryType: world.type, radii: [A, A, C], mu: world.mu },
    getDskMeshes: () => [],
  } as unknown as BodyMesh;
  const craft = (name: string, geometryData: object, velocity: number) => ({
    position: new THREE.Vector3(), displayRadius: 0.001, scaleFactor: 1, hasTerrain: false,
    mesh: { quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
    body: { name, classification: 'spacecraft', parentName: 'Mars', geometryType: 'Mesh', geometryData, stateAt: (et: number) => ({ position: [velocity * et, 0, 0], velocity: [0, 0, 0] }) },
    getDskMeshes: () => [],
  }) as unknown as BodyMesh;
  const lander = craft('Lander', { surfaceLock: 'terrain' }, 0), drone = craft('Drone', {}, 0.24), orbiter = craft('Orbiter', {}, 3.4);
  const bodies = new Map([globe, lander, drone, orbiter].map((b) => [b.body.name, b]));
  // Where each stands in the globe's frame: height above the ground, km.
  const stand = new THREE.Vector3(0.75, 0.3, 0.6).normalize();
  const heights = new Map<BodyMesh, number>([[lander, 0.001], [drone, 0.012], [orbiter, 12]]);
  let spin = 0;
  const place = () => {
    globe.mesh.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), spin);
    const abs = new Map<BodyMesh, THREE.Vector3>([[globe, new THREE.Vector3()]]);
    for (const [b, h] of heights) abs.set(b, stand.clone().multiplyScalar(groundR(stand) + h).applyQuaternion(globe.mesh.quaternion));
    const origin = cc.originBody ? abs.get(cc.originBody)! : new THREE.Vector3();
    for (const [b, p] of abs) b.position.copy(p).sub(origin);
  };
  const local = (v: THREE.Vector3) => v.clone().applyQuaternion(globe.mesh.quaternion.clone().invert());
  const eye = () => local(camera.position.clone().sub(globe.position));
  const height = () => { const p = eye(); return p.length() - groundR(p.clone().normalize()); };
  const ray = (x: number, y: number) => {
    const t = Math.tan(camera.fov * Math.PI / 360);
    return local(new THREE.Vector3((x / W * 2 - 1) * t * camera.aspect, (1 - y / H * 2) * t, -1).applyQuaternion(camera.quaternion)).normalize();
  };
  const pick = (x: number, y: number): THREE.Vector3 | null => {
    const o = eye(), d = ray(x, y);
    let s = Math.max(0, -o.dot(d) - Math.sqrt(Math.max(0, o.dot(d) ** 2 - o.lengthSq() + (A + 2 * relief) ** 2)));
    for (let i = 0; i < 4000; i++) {
      const p = o.clone().addScaledVector(d, s), gap = p.length() - groundR(p.clone().normalize());
      if (gap < A * 3e-11) return p;
      if (p.length() > A + 2.5 * relief && p.dot(d) > 0) return null;
      s += Math.max(gap * (A > 1 ? 0.6 : 0.4), A * 3e-11);
    }
    return null;
  };
  cc.groundRadiusAt = (bm, offset) => (bm === globe ? groundR(offset.clone().applyQuaternion(surfaceAttitude(bm).clone().invert()).normalize()) : null);
  const frame = (n = 1) => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 60;
      cc.applyPendingOriginSwitch();
      place();
      cc.syncPendingModeFromCamera();
      cc.adaptSpeeds(bodies.values(), 1, (bm) => (bm === globe ? groundR(eye().normalize()) : null));
      cc.setModeContext(null, 0, 1, bodies, (nx, ny) => {
        const p = pick((nx + 1) * W / 2, (1 - ny) * H / 2);
        return p && { bodyName: 'Mars', latDeg: 0, lonDeg: 0, altKm: null, bodyFixedHitKm: [p.x, -p.z, p.y] };
      });
      cc.update();
    }
  };
  const ev = (x: number, y: number, o: object = {}) => ({
    clientX: x, clientY: y, pageX: x, pageY: y, pointerId: 1, pointerType: 'mouse', button: 0, shiftKey: false, ctrlKey: false, metaKey: false,
    deltaMode: 0, deltaX: 0, preventDefault() {}, stopPropagation() {}, ...o,
  });
  const drag = (x0: number, y0: number, x1: number, y1: number, o: object = {}, n = 30) => {
    el.fire('pointerdown', ev(x0, y0, o));
    for (let i = 1; i <= n; i++) {
      const e = ev(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n, o);
      win.fire('pointermove', e); doc.fire('pointermove', e); frame();
    }
    const e = ev(x1, y1, o);
    win.fire('pointerup', e); doc.fire('pointerup', e); frame(5);
  };
  const wheel = (notches: number, x = W / 2, y = H / 2, each?: () => void) => {
    for (let i = 0; i < Math.abs(notches); i++) { el.fire('wheel', ev(x, y, { deltaY: 100 * Math.sign(notches) })); for (let k = 0; k < 4; k++) { frame(); each?.(); } }
    for (let k = 0; k < 30; k++) { frame(); each?.(); }
  };
  /** Fingers moving from one arrangement to another; `round` swings them about their middle. */
  const touch = (from: [number, number][], to: [number, number][], round = false, n = 30) => {
    const at = (k: number) => from.map(([x, y], i): [number, number] => {
      if (!round) return [x + (to[i][0] - x) * k, y + (to[i][1] - y) * k];
      const cx = (from[0][0] + from[1][0]) / 2, cy = (from[0][1] + from[1][1]) / 2, a = k * Math.PI / 2;
      return [cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a), cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a)];
    });
    const fire = (t: string, on: Target[], pts: [number, number][]) => pts.forEach(([x, y], i) => { const e = ev(x, y, { pointerType: 'touch', pointerId: i + 1 }); for (const o of on) o.fire(t, e); });
    fire('pointerdown', [el], from);
    for (let i = 1; i <= n; i++) { fire('pointermove', [win, doc], at(i / n)); frame(); }
    fire('pointerup', [win, doc], at(1));
    frame(30);
  };
  const key = (code: string, n: number) => { win.fire('keydown', { code, target: null, preventDefault() {} }); frame(n); win.fire('keyup', { code }); frame(2); };
  const project = (p: THREE.Vector3): [number, number] => {
    const v = p.clone().applyQuaternion(globe.mesh.quaternion).add(globe.position).sub(camera.position).applyQuaternion(camera.quaternion.clone().invert());
    const t = Math.tan(camera.fov * Math.PI / 360);
    return [(v.x / -v.z / (t * camera.aspect) + 1) * W / 2, (1 - v.y / -v.z / t) * H / 2];
  };
  const view = (name: string, from: THREE.Vector3) => {
    const bm = bodies.get(name)!;
    place(); cc.track(bm); place();
    camera.position.copy(bm.position).add(from);
    camera.up.set(0, 1, 0);
    camera.lookAt(bm.position);
    cc.setAutoExploration(auto);
    frame(2);
  };
  /** Pitch and roll against the ellipsoid's horizon, degrees. */
  const attitude = () => {
    const p = eye(), up = new THREE.Vector3(p.x / A ** 2, p.y / C ** 2, p.z / A ** 2).normalize();
    const f = ray(W / 2, H / 2), r = local(new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion));
    return { pitch: Math.asin(f.dot(up)) * 180 / Math.PI, roll: Math.asin(r.dot(up)) * 180 / Math.PI };
  };
  const pose = () => ({ p: eye(), q: globe.mesh.quaternion.clone().invert().multiply(camera.quaternion) });
  return { cc, touch, climb: (name: string, h: number) => { heights.set(bodies.get(name)!, h); }, camera, globe, bodies, stand, frame, drag, wheel, key, view, pick, project, height, attitude, pose, turnTo: (a: number) => { spin = a; } };
}

/** The gesture that tilts the view near the ground. */
const TILT = { button: 2 };
const GLOBE_VIEW = new THREE.Vector3(6500, 2600, 5600);
const DEG = 180 / Math.PI;

beforeEach(() => { vi.restoreAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

/** A pose of the camera on the globe, in its mesh frame: `back` km south of `spot`, `up` km over it. */
function poseAt(spot: THREE.Vector3, back: number, up: number) {
  const n = spot.clone().normalize(), south = new THREE.Vector3(0, -1, 0).addScaledVector(n, n.y).normalize();
  return { target: spot.clone(), position: spot.clone().addScaledVector(south, back).addScaledVector(n, up), up: n };
}

describe('Auto exploration over the ground', () => {
  it('goes from the whole globe to the ground on what the pointer is on, and back', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    expect(s.cc.exploration.context).toBe('orbit');
    const [x, y] = [620, 260];
    const spot = s.pick(x, y)!;
    let last = s.pose(), turn = 0, low = Infinity;
    const watch = () => {
      const now = s.pose();
      turn = Math.max(turn, now.q.angleTo(last.q) * DEG);
      low = Math.min(low, s.height());
      last = now;
    };
    s.wheel(-45, x, y, watch);
    expect(s.cc.exploration.context).toBe('ground');
    expect(s.height()).toBeLessThan(10);
    // Still under the pointer, to a pixel, through the change of context.
    const [px, py] = s.project(spot);
    expect(Math.hypot(px - x, py - y)).toBeLessThan(1);

    s.drag(500, 350, 540, 90, TILT);
    expect(s.attitude().pitch).toBeGreaterThan(-25);
    expect(Math.abs(s.attitude().roll)).toBeLessThan(2);
    last = s.pose();
    const from = last.p.clone().normalize();

    s.wheel(75, 500, 350, watch);
    expect(s.cc.exploration.context).toBe('orbit');
    expect(s.cc.trackedBody).toBe(s.globe);
    // Facing the centre, over where it came up from.
    const off = s.camera.getWorldDirection(new THREE.Vector3()).angleTo(s.globe.position.clone().sub(s.camera.position));
    expect(off * DEG).toBeLessThan(0.2);
    expect(s.pose().p.angleTo(from) * DEG).toBeLessThan(5);
    // No jump on the way (15 notches a second), and never under the ground.
    expect(turn).toBeLessThan(4);
    expect(low).toBeGreaterThan(0.0019);
  });

  it('holds the ground under the pointer while it is dragged, and looks around from the sky', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-40);
    s.drag(500, 350, 500, 150, TILT);
    const point = s.pick(450, 560)!;
    s.drag(450, 560, 640, 610);
    const [px, py] = s.project(point);
    expect(Math.hypot(px - 640, py - 610)).toBeLessThan(3);
    expect(Math.abs(s.attitude().roll)).toBeLessThan(2);
    // From the sky there is nothing to hold: the camera stays and turns.
    s.drag(500, 350, 500, 100, { shiftKey: true });
    expect(s.pick(500, 20)).toBeNull();
    const before = s.pose();
    s.drag(500, 20, 620, 40);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
    expect(s.pose().q.angleTo(before.q)).toBeGreaterThan(0.1);
  });

  it('crosses the horizon without a jump as a drag moves onto the sky', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-52);
    s.drag(500, 350, 500, 90, TILT);
    let last = s.pose(), most = 0, h = s.height();
    for (let y = 640; y > 10; y -= 10) {
      s.drag(500, 640, 500, y, {}, 12);
      const now = s.pose();
      most = Math.max(most, now.p.distanceTo(last.p));
      last = now;
      h = Math.max(h, s.height());
    }
    expect(most).toBeLessThan(60 * h);
  });

  it('is not moved or switched by time, only carried with the ground', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-50);
    s.drag(500, 350, 500, 120, TILT);
    const before = s.pose();
    for (const a of [0.3, 2.9, -1.2, 0.01]) { s.turnTo(a); s.frame(3); }
    const after = s.pose();
    expect(s.cc.exploration.context).toBe('ground');
    expect(after.p.distanceTo(before.p)).toBeLessThan(1e-6);
    expect(after.q.angleTo(before.q)).toBeLessThan(1e-6);
  });

  it('takes a click for a click: only a drag takes hold of the ground', () => {
    const auto = setup();
    auto.view('Mars', auto.stand.clone().multiplyScalar(A + 300));
    const at = auto.camera.position.clone();
    auto.drag(500, 350, 501, 351, {}, 1);
    auto.turnTo(0.2); auto.frame(20);
    // The globe turns under free orbit's camera, which stays where it was.
    expect(auto.camera.position.distanceTo(at)).toBeLessThan(1e-9);
    expect(auto.cc.exploration.context).toBe('orbit');
    expect(auto.cc.exploration.upcoming).toBe('ground');
    expect(auto.cc.controls.enabled).toBe(true);
    auto.drag(500, 350, 560, 350);
    expect(auto.cc.exploration.context).toBe('ground');
  });

  it('keeps the ground where it was while its terrain is streamed out', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-60);
    const before = s.pose();
    const known = s.cc.groundRadiusAt;
    s.cc.groundRadiusAt = () => null;
    s.frame(5);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
    s.cc.groundRadiusAt = known;
    s.frame(5);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
  });

  it('goes down before any terrain is decoded, below the datum too, and stays put when it arrives', () => {
    const s = setup();
    const known = s.cc.groundRadiusAt;
    s.cc.groundRadiusAt = () => null;
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-58);
    s.drag(500, 350, 520, 250, TILT);
    expect(s.cc.exploration.context).toBe('ground');
    expect(s.height()).toBeGreaterThan(0);
    const before = s.pose();
    s.cc.groundRadiusAt = known;
    s.frame(5);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
    expect(s.pose().q.angleTo(before.q)).toBeLessThan(1e-6);
  });

  it('explores a small irregular body the same way, clear of its surface', () => {
    const s = setup(true, ASTEROID);
    s.view('Mars', new THREE.Vector3(0.8, 0.3, 0.7));
    const spot = s.pick(560, 300)!;
    let last = s.pose(), turn = 0, low = Infinity;
    const watch = () => { const now = s.pose(); turn = Math.max(turn, now.q.angleTo(last.q) * DEG); low = Math.min(low, s.height()); last = now; };
    s.wheel(-22, 560, 300, watch);
    expect(s.cc.exploration.context).toBe('ground');
    const [px, py] = s.project(spot);
    expect(Math.hypot(px - 560, py - 300)).toBeLessThan(1.5);
    s.drag(500, 350, 500, 200, TILT);
    expect(Math.abs(s.attitude().roll)).toBeLessThan(3);
    last = s.pose();
    for (let i = 0; i < 40; i++) { s.key('KeyW', 3); watch(); }
    s.wheel(30, 500, 350, watch);
    expect(s.cc.exploration.context).toBe('orbit');
    expect(low).toBeGreaterThan(0.0019);
    expect(turn).toBeLessThan(8);
  });

  it('crosses the pole without a spin or a stall', () => {
    const s = setup();
    s.view('Mars', new THREE.Vector3(4, 9000, 0));
    s.wheel(-45);
    s.drag(500, 350, 500, 60, TILT);
    let last = s.pose(), turn = 0, stall = Infinity;
    for (let i = 0; i < 300; i++) {
      s.key('KeyW', 1);
      const now = s.pose();
      turn = Math.max(turn, now.q.angleTo(last.q) * DEG);
      stall = Math.min(stall, now.p.distanceTo(last.p));
      last = now;
    }
    expect(turn).toBeLessThan(0.5);
    expect(stall).toBeGreaterThan(0);
  });

  it('lets the plain drag be chosen, for a pointer with one button', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-45);
    const moved = (drag: 'move' | 'orbit' | 'look') => {
      s.cc.exploration.drag = drag;
      const before = s.pose(), spot = s.pick(500, 350)!;
      s.drag(500, 350, 500, 300);
      const after = s.pose();
      return { eye: after.p.distanceTo(before.p), turn: after.q.angleTo(before.q), range: Math.abs(after.p.distanceTo(spot) - before.p.distanceTo(spot)) / before.p.distanceTo(spot) };
    };
    expect(moved('move')).toMatchObject({ turn: expect.closeTo(0, 2) });
    const orbit = moved('orbit');
    expect(orbit.turn).toBeGreaterThan(0.1);
    expect(orbit.range).toBeLessThan(1e-3);
    expect(moved('look')).toMatchObject({ eye: expect.closeTo(0, 6) });
  });

  it('hands the camera to an explicit mode or command, and takes the pose it leaves', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-45);
    expect(s.cc.exploration.context).toBe('ground');
    s.cc.frame(s.globe, { scaleFactor: 1 });
    expect(s.cc.exploration.context).toBe('orbit');
    expect(s.cc.controls.enabled).toBe(true);
    s.frame(3);
    expect(s.cc.exploration.context).toBe('orbit');
  });

  it('is turned off and on without moving the view', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-45);
    s.drag(500, 350, 560, 120, TILT);
    for (const on of [false, true]) {
      const before = s.pose();
      s.cc.setAutoExploration(on);
      s.frame(20);
      expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-3);
      expect(s.pose().q.angleTo(before.q)).toBeLessThan(1e-4);
    }
  });

  it('levels the horizon on request, and puts north up looking straight down', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.camera.up.set(1, 0.2, 0.4).normalize();
    s.frame(2);
    expect(s.cc.levelHorizon()).toBe(true);
    const at = s.pose().p;
    s.frame(120);
    const north = new THREE.Vector3(0, 1, 0).applyQuaternion(s.camera.quaternion.clone().invert());
    expect(Math.abs(north.x)).toBeLessThan(1e-3);
    expect(north.y).toBeGreaterThan(0);
    expect(s.pose().p.distanceTo(at)).toBeLessThan(1e-3);
  });
});

describe('Auto exploration about a chosen spot', () => {
  const arrive = () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    const spot = s.stand.clone().multiplyScalar(groundR(s.stand));
    s.cc.jumpToSurface(s.globe, poseAt(spot, 20, 15));
    s.frame(3);
    return { s, spot };
  };

  it('orbits it with the horizon level, at the range it has', () => {
    const { s, spot } = arrive();
    expect(s.cc.exploration.upcoming).toBe('spot');
    const range = s.pose().p.distanceTo(spot), level = s.attitude().pitch;
    s.drag(500, 350, 800, 350, {}, 60);
    expect(s.cc.exploration.context).toBe('spot');
    expect(s.pose().p.distanceTo(spot)).toBeCloseTo(range, 5);
    expect(Math.abs(s.attitude().roll)).toBeLessThan(0.5);
    // Across turns about the spot's own up: the elevation stays.
    expect(s.attitude().pitch).toBeCloseTo(level, 0);
    const [px, py] = s.project(spot);
    expect(Math.hypot(px - W / 2, py - H / 2)).toBeLessThan(0.5);
    s.drag(500, 350, 500, 420);
    expect(s.attitude().pitch).toBeLessThan(level - 10);
    s.wheel(-5, 200, 600);
    expect(s.pose().p.distanceTo(spot)).toBeLessThan(range * 0.5);
    expect(s.cc.surfacePivot?.body).toBe(s.globe);
  });

  it('looks around without letting go of it, and lets go without a jump', () => {
    const { s, spot } = arrive();
    for (const how of [{ button: 2 }, { ctrlKey: true }, { shiftKey: true }]) {
      const before = s.pose();
      s.drag(500, 350, 600, 380, how);
      expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
      expect(s.pose().q.angleTo(before.q)).toBeGreaterThan(0.1);
      expect(s.cc.exploration.context).toBe('spot');
    }
    const range = s.pose().p.distanceTo(spot);
    s.drag(500, 350, 600, 350);
    expect(s.pose().p.distanceTo(spot)).toBeCloseTo(range, 5);
    const before = s.pose();
    expect(s.cc.releaseSurface()).toBe(true);
    s.frame(5);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(1e-6);
    expect(s.pose().q.angleTo(before.q)).toBeLessThan(1e-6);
    expect(s.cc.surfaceNavigating).toBe(false);
    expect(s.cc.exploration.context).toBe('ground');
  });

  it.each([['a movement key', (s: ReturnType<typeof setup>) => s.key('KeyW', 2)], ['a middle drag', (s: ReturnType<typeof setup>) => s.drag(500, 350, 540, 350, { button: 1 })]])('goes on over the ground after %s', (_, go) => {
    const { s } = arrive();
    go(s);
    expect(s.cc.surfaceNavigating).toBe(false);
    expect(s.cc.exploration.context).toBe('ground');
    expect(s.cc.trackedBody).toBe(s.globe);
  });

  it('follows it when the terrain under it is refined', () => {
    const { s } = arrive();
    s.drag(500, 350, 560, 350);
    const before = s.pose();
    const delta = s.stand.clone().multiplyScalar(0.4);
    expect(s.cc.retargetSurface(s.globe, delta)).toBe(true);
    s.frame(3);
    expect(s.pose().p.distanceTo(before.p.clone().add(delta))).toBeLessThan(1e-6);
    expect(s.pose().q.angleTo(before.q)).toBeLessThan(1e-6);
  });

  it('works at the pole', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    const pole = new THREE.Vector3(0, 1, 0), spot = pole.clone().multiplyScalar(groundR(pole));
    const pose = { target: spot.clone(), position: spot.clone().add(new THREE.Vector3(8, 6, 0)), up: pole.clone() };
    s.cc.jumpToSurface(s.globe, pose);
    s.frame(3);
    let last = s.pose(), turn = 0;
    for (let i = 0; i < 12; i++) {
      s.drag(300, 350, 480, 350);
      const now = s.pose();
      turn = Math.max(turn, now.q.angleTo(last.q) * DEG);
      last = now;
      expect(Math.abs(s.attitude().roll)).toBeLessThan(0.5);
      expect(s.pose().p.distanceTo(spot)).toBeCloseTo(10, 4);
    }
    expect(turn).toBeLessThan(60);
  });
});

describe('Auto exploration about a vehicle', () => {
  it.each([['Lander', MARS], ['Drone', MARS], ['Drone', { ...MARS, mu: undefined }]])('keeps following a %s low over the ground, with the horizon level', (name, world) => {
    const s = setup(true, world);
    const up = s.stand, side = new THREE.Vector3(0, 1, 0).cross(up).normalize();
    s.view(name, side.multiplyScalar(0.02).addScaledVector(up, 0.012));
    expect(s.cc.exploration.upcoming).toBe('object');
    const bm = s.bodies.get(name)!;
    // Free orbit's up is not the ground's: the view starts well off level, and
    // comes round over a drag or two rather than at once.
    expect(Math.abs(s.attitude().roll)).toBeGreaterThan(20);
    s.drag(500, 350, 760, 330, {}, 60);
    s.drag(500, 350, 560, 340, {}, 40);
    expect(s.cc.exploration.context).toBe('object');
    const range = s.camera.position.distanceTo(bm.position);
    expect(s.cc.trackedBody).toBe(bm);
    expect(range).toBeCloseTo(Math.hypot(0.02, 0.012), 6);
    expect(Math.abs(s.attitude().roll)).toBeLessThan(5);
    // Looking around does not let go of it either.
    s.drag(500, 350, 620, 320, { button: 2 });
    expect(s.cc.trackedBody).toBe(bm);
    // Moving over the ground does, without a jump.
    const before = s.pose();
    s.key('KeyW', 1);
    expect(s.cc.trackedBody).toBe(s.globe);
    expect(s.cc.exploration.context).toBe('ground');
    expect(s.cc.exploration.leftVehicle).toBe(bm);
    expect(s.pose().p.distanceTo(before.p)).toBeLessThan(0.002);
    expect(s.pose().q.angleTo(before.q)).toBeLessThan(0.02);
  });

  it('is let go of by moving over the ground, not by a click that could have', () => {
    const s = setup();
    const up = s.stand, side = new THREE.Vector3(0, 1, 0).cross(up).normalize();
    s.view('Drone', side.multiplyScalar(0.02).addScaledVector(up, 0.012));
    s.drag(500, 350, 560, 350);
    const bm = s.bodies.get('Drone')!, at = s.camera.position.clone();
    s.drag(500, 350, 501, 350, { button: 1 }, 1);
    s.cc.exploration.drag = 'move';
    s.drag(500, 350, 501, 350, {}, 1);
    expect(s.cc.trackedBody).toBe(bm);
    expect(s.camera.position.distanceTo(at)).toBeLessThan(1e-9);
    s.drag(500, 400, 540, 400);
    expect(s.cc.trackedBody).toBe(s.globe);
  });

  it('keeps following as it flies, and decides again only on the next gesture', () => {
    const s = setup();
    const up = s.stand.clone(), side = new THREE.Vector3(0, 1, 0).cross(up).normalize();
    s.view('Drone', side.clone().multiplyScalar(0.02).addScaledVector(up, 0.012));
    s.drag(500, 350, 760, 330, {}, 60);
    s.drag(500, 350, 560, 340, {}, 40);
    const bm = s.bodies.get('Drone')!, roll = s.attitude().roll;
    const range = s.camera.position.distanceTo(bm.position);
    for (let i = 1; i <= 40; i++) { s.stand.copy(up).addScaledVector(side, i * 2e-4).normalize(); s.turnTo(i * 0.01); s.frame(); }
    expect(s.cc.trackedBody).toBe(bm);
    expect(s.camera.position.distanceTo(bm.position)).toBeCloseTo(range, 6);
    expect(s.attitude().roll).toBeCloseTo(roll, 1);
    s.climb('Drone', 400);
    s.frame(10);
    expect(s.cc.exploration.context).toBe('object');
    s.drag(500, 350, 560, 350);
    s.frame(2);
    expect(s.cc.exploration.context).toBe('orbit');
    expect(s.cc.trackedBody).toBe(bm);
  });

  it.each([['', MARS], [', where the catalog gives no gravity', { ...MARS, mu: undefined }]])('leaves a low orbiter alone: the same pose as free orbit, to the bit%s', (_, world) => {
    const run = (auto: boolean) => {
      const s = setup(auto, world);
      s.view('Orbiter', new THREE.Vector3(0.03, 0.02, 0.02));
      s.wheel(-4); s.drag(500, 350, 640, 300); s.wheel(9); s.drag(500, 300, 380, 260, { button: 2 }); s.key('KeyD', 10);
      return s;
    };
    const auto = run(true), plain = run(false);
    expect(auto.cc.exploration.context).toBe('orbit');
    expect(auto.camera.position.toArray()).toEqual(plain.camera.position.toArray());
    expect(auto.camera.quaternion.toArray()).toEqual(plain.camera.quaternion.toArray());
  });
});

describe('Auto exploration by touch', () => {
  it('pulls the ground with one finger; two tilt, turn and zoom about what they are on', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-45);
    const point = s.pick(450, 450)!;
    s.touch([[450, 450]], [[560, 480]]);
    const [px, py] = s.project(point);
    expect(Math.hypot(px - 560, py - 480)).toBeLessThan(3);

    const pitch = s.attitude().pitch;
    s.touch([[450, 350], [550, 350]], [[450, 230], [550, 230]]);
    expect(s.attitude().pitch).toBeGreaterThan(pitch + 20);
    expect(s.cc.exploration.context).toBe('ground');

    const low = s.height(), about = s.pick(500, 400)!;
    s.touch([[450, 400], [550, 400]], [[350, 400], [650, 400]]);
    expect(s.height()).toBeLessThan(low * 0.6);
    const [ax, ay] = s.project(about);
    expect(Math.hypot(ax - 500, ay - 400)).toBeLessThan(6);
  });

  it('turns the ground with the fingers', () => {
    const s = setup();
    s.view('Mars', GLOBE_VIEW);
    s.wheel(-45);
    const a = s.pick(600, 350)!;
    // A quarter turn clockwise on screen: from beside the centre to under it.
    s.touch([[400, 350], [600, 350]], [[500, 250], [500, 450]], true);
    const [x, y] = s.project(a);
    expect(x).toBeLessThan(540);
    expect(y).toBeGreaterThan(420);
  });

  it('keeps following a vehicle through a pinch and a two-finger drag', () => {
    const s = setup();
    const up = s.stand, side = new THREE.Vector3(0, 1, 0).cross(up).normalize();
    s.view('Drone', side.multiplyScalar(0.02).addScaledVector(up, 0.012));
    const bm = s.bodies.get('Drone')!, range = s.camera.position.distanceTo(bm.position);
    s.touch([[450, 350], [550, 350]], [[400, 350], [600, 350]]);
    expect(s.camera.position.distanceTo(bm.position)).toBeLessThan(range * 0.7);
    s.touch([[450, 350], [550, 350]], [[500, 380], [600, 380]]);
    expect(s.cc.trackedBody).toBe(bm);
    expect(s.cc.exploration.context).toBe('object');
  });
});
