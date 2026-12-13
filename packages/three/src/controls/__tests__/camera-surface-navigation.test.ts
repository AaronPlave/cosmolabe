/**
 * Surface navigation (#190) on a real `CameraController`: jumping and flying
 * to a pose on a body's surface, the surface pivot that follows the body as
 * it turns, and a flight that must not cut through the globe.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraController, SURFACE_PIVOT_CLEARANCE_KM } from '../CameraController.js';
import { CameraModeName } from '../CameraModes.js';
import type { BodyMesh } from '../../BodyMesh.js';
import type { SurfacePoint } from '../../SceneHit.js';
import { frameSurfacePoint } from '../../SurfaceNavigation.js';

function fakeElement(width = 800, height = 600) {
  const noop = { addEventListener() {}, removeEventListener() {} };
  return {
    addEventListener() {},
    removeEventListener() {},
    style: {},
    ownerDocument: { ...noop, defaultView: noop, documentElement: { clientLeft: 0, clientTop: 0 } },
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0 }),
    setPointerCapture() {},
    releasePointerCapture() {},
  } as unknown as HTMLElement;
}

const R = 3390;

function fakeGlobe(name: string, position: THREE.Vector3): BodyMesh {
  return {
    position,
    displayRadius: R,
    scaleFactor: 1,
    hasTerrain: false,
    mesh: { quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
    body: { name, rotation: undefined, rotationAt: () => undefined },
    getDskMeshes: () => [],
  } as unknown as BodyMesh;
}

beforeAll(() => {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
});
afterEach(() => vi.restoreAllMocks());

function setup() {
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const camera = new THREE.PerspectiveCamera(60, 4 / 3, 1e-6, 1e12);
  const cc = new CameraController(camera, fakeElement());
  const mars = fakeGlobe('Mars', new THREE.Vector3());
  cc.setModeContext(null, 0, 1, new Map([['Mars', mars]]));
  cc.focus(mars);
  camera.position.set(0, 0, 4 * R);
  cc.controls.target.set(0, 0, 0);
  camera.up.set(0, 1, 0);
  camera.lookAt(cc.controls.target);
  const frame = (seconds: number) => {
    now += seconds * 1000;
    cc.applyPendingOriginSwitch();
    cc.update();
  };
  return { camera, cc, mars, frame };
}

/** On the +X side of the globe (mesh frame), 100 km up, looking down at it. */
const overheadX = (): { position: THREE.Vector3; target: THREE.Vector3; up: THREE.Vector3 } => ({
  position: new THREE.Vector3(R + 100, 0, 0),
  target: new THREE.Vector3(R, 0, 0),
  up: new THREE.Vector3(0, 1, 0),
});

const close = (a: THREE.Vector3, b: THREE.Vector3, tol = 1e-6) => expect(a.distanceTo(b)).toBeLessThan(tol * Math.max(1, b.length()));

describe('jumpToSurface', () => {
  it('holds a DSK surface pivot in the rendered model frame as the body turns', () => {
    const { camera, cc, mars, frame } = setup();
    const attitude = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.8);
    const dsk = fakeGlobe('Irregular body', new THREE.Vector3());
    Object.assign(dsk.body, { geometryType: 'Dsk' });
    dsk.bodyToWorldQuaternion = out => out.copy(attitude);
    const pose = {
      position: new THREE.Vector3(0, R + 100, 0),
      target: new THREE.Vector3(0, R, 0),
      up: new THREE.Vector3(1, 0, 0),
    };
    cc.focus(mars);
    cc.flyToSurface(dsk, pose, { duration: 1 });
    frame(1);
    frame(0.016);
    close(cc.controls.target, new THREE.Vector3(0, 0, R));
    close(camera.position, new THREE.Vector3(0, 0, R + 100));
    attitude.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.7);
    frame(0.016);
    close(cc.controls.target, new THREE.Vector3(0, 0, R).applyQuaternion(attitude));
    close(camera.position, new THREE.Vector3(0, 0, R + 100).applyQuaternion(attitude));
  });

  it('cuts to the pose, tracks the body and pivots on the surface point', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, overheadX());
    expect(cc.trackedBody).toBe(mars);
    close(camera.position, new THREE.Vector3(R + 100, 0, 0));
    close(cc.controls.target, new THREE.Vector3(R, 0, 0));
    frame(0.016);
    // Not snapped back to the body's centre.
    close(cc.controls.target, new THREE.Vector3(R, 0, 0));
    expect(cc.surfacePivot?.body).toBe(mars);
  });

  it('keeps the geographic point under the camera as the body turns', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, overheadX());
    frame(0.016);
    mars.mesh.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7);
    frame(0.016);
    const ground = new THREE.Vector3(R, 0, 0).applyQuaternion(mars.mesh.quaternion);
    close(cc.controls.target, ground);
    close(camera.position, new THREE.Vector3(R + 100, 0, 0).applyQuaternion(mars.mesh.quaternion), 1e-4);
  });

  it('lets zoom approach the point instead of stopping at the body radius', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, overheadX());
    frame(0.016);
    expect(cc.controls.minDistance).toBeLessThan(1);
    expect(camera.position.length()).toBeGreaterThan(R);
  });

  it('ends with any other navigation', () => {
    const { cc, mars, frame } = setup();
    cc.jumpToSurface(mars, overheadX());
    cc.frame(mars);
    frame(0.016);
    expect(cc.surfacePivot).toBeNull();
    expect(cc.controls.target.length()).toBeLessThan(1e-9);
  });
});

describe('near the ground of a globe without terrain', () => {
  const groundPose = (heightKm: number) => ({
    position: new THREE.Vector3(R + heightKm, 0, 0.014),
    target: new THREE.Vector3(R, 0, 0),
    up: new THREE.Vector3(1, 0, 0),
  });

  it('keeps a 2 m eye height instead of pushing it out to a fraction of the radius', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, groundPose(0.002));
    for (let i = 0; i < 10; i++) frame(0.016);
    expect(camera.position.length() - R).toBeGreaterThan(0.0019);
    expect(camera.position.length() - R).toBeLessThan(0.0025);
  });

  it('floors a dive toward the ground at the 2 m clearance', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, groundPose(0.010));
    frame(0.016);
    // Something drives the camera under the surface (an orbit about the pivot, say).
    camera.position.set(R - 0.5, 0, 0.01);
    frame(0.016);
    expect(camera.position.length() - R).toBeCloseTo(SURFACE_PIVOT_CLEARANCE_KM, 6);
    // The pivot stays on the ground.
    close(cc.controls.target, new THREE.Vector3(R, 0, 0));
  });
});

describe('retargetSurface', () => {
  it('moves the pivot and the camera together once terrain arrives', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, overheadX());
    frame(0.016);
    const before = camera.position.clone();
    expect(cc.retargetSurface(mars, new THREE.Vector3(-2.6, 0, 0))).toBe(true);
    frame(0.016);
    close(cc.controls.target, new THREE.Vector3(R - 2.6, 0, 0));
    close(camera.position, before.clone().add(new THREE.Vector3(-2.6, 0, 0)), 1e-6);
  });

  it('retargets a flight still on its way', () => {
    const { camera, cc, mars, frame } = setup();
    cc.flyToSurface(mars, overheadX());
    frame(0.1);
    expect(cc.retargetSurface(mars, new THREE.Vector3(5, 0, 0))).toBe(true);
    for (let i = 0; i < 200 && cc.flight; i++) frame(0.05);
    frame(0.016);
    close(camera.position, new THREE.Vector3(R + 105, 0, 0), 1e-6);
    close(cc.controls.target, new THREE.Vector3(R + 5, 0, 0));
  });

  it('does nothing without surface navigation on that body', () => {
    const { cc, mars } = setup();
    expect(cc.retargetSurface(mars, new THREE.Vector3(1, 0, 0))).toBe(false);
  });
});

describe('flyToSurface', () => {
  it('arcs round the globe to the far side without entering it, then pivots', () => {
    const { camera, cc, mars, frame } = setup();
    // Start just above the -X side; the destination is on +X, opposite.
    camera.position.set(-(R + 50), 0, 0);
    cc.controls.target.set(-R, 0, 0);
    cc.flyToSurface(mars, overheadX());
    let lowest = Infinity;
    for (let i = 0; i < 200 && cc.flight; i++) {
      frame(0.02);
      lowest = Math.min(lowest, camera.position.length());
    }
    expect(cc.flight).toBeNull();
    expect(lowest).toBeGreaterThan(R);
    frame(0.016);
    close(camera.position, new THREE.Vector3(R + 100, 0, 0), 1e-6);
    close(cc.controls.target, new THREE.Vector3(R, 0, 0));
    expect(cc.trackedBody).toBe(mars);
  });

  it('reports the body as the destination while it flies', () => {
    const { cc, mars, frame } = setup();
    cc.flyToSurface(mars, overheadX());
    frame(0.1);
    expect(cc.flight?.destination).toBe(mars);
  });

  it('stopped mid-way, leaves the camera where it is facing the target', () => {
    const { camera, cc, mars, frame } = setup();
    cc.flyToSurface(mars, overheadX(), { duration: 2 });
    frame(0.5);
    const at = camera.position.clone();
    expect(cc.stopFlight()).toBe(true);
    frame(0.016);
    close(camera.position, at, 1e-3);
    close(cc.controls.target, new THREE.Vector3(R, 0, 0));
    expect(cc.surfacePivot?.body).toBe(mars);
  });

  it('a line path stays on the segment', () => {
    const { camera, cc, mars, frame } = setup();
    const pose = { position: new THREE.Vector3(0, 0, R + 10), target: new THREE.Vector3(0, 0, R), up: new THREE.Vector3(0, 1, 0) };
    cc.flyToSurface(mars, pose, { path: 'line' });
    for (let i = 0; i < 100 && cc.flight; i++) {
      frame(0.05);
      expect(Math.abs(camera.position.x) + Math.abs(camera.position.y)).toBeLessThan(1e-6);
    }
    expect(camera.position.z).toBeCloseTo(R + 10, 6);
  });
});

describe('releaseSurface', () => {
  const pose = () => ({ position: new THREE.Vector3(R + 100, 30, 0), target: new THREE.Vector3(R, 0, 0), up: new THREE.Vector3(0, 1, 0) });
  const forward = (camera: THREE.PerspectiveCamera) => camera.getWorldDirection(new THREE.Vector3());

  it('after landing: keeps the camera location and tracks the body centre, with no pivot', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, pose());
    frame(0.016);
    const at = camera.position.clone();
    expect(cc.releaseSurface()).toBe(true);
    for (let i = 0; i < 5; i++) frame(0.016);
    expect(cc.surfaceNavigating).toBe(false);
    expect(cc.surfacePivot).toBeNull();
    expect(cc.trackedBody).toBe(mars);
    close(camera.position, at, 1e-9);
    close(cc.controls.target, mars.position, 1e-9);
    expect(forward(camera).dot(mars.position.clone().sub(camera.position).normalize())).toBeCloseTo(1, 9);
    // Released: the body turns under the camera rather than carrying it.
    mars.mesh.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.5);
    frame(0.016);
    close(camera.position, at, 1e-9);
    // Nothing left for terrain to retarget, and a second release is a no-op.
    expect(cc.retargetSurface(mars, new THREE.Vector3(1, 0, 0))).toBe(false);
    expect(cc.releaseSurface()).toBe(false);
  });

  it('holds the orbit point at the body centre as the body moves', () => {
    // The floating origin keeps a tracked body at the origin; the orbit
    // point must follow that body, without the released coordinate offset.
    const { cc, mars, frame } = setup();
    cc.jumpToSurface(mars, pose());
    frame(0.016);
    cc.releaseSurface();
    frame(0.016);
    const offset = cc.controls.target.clone().sub(mars.position);
    close(offset, new THREE.Vector3());
    mars.position.set(50, -20, 10);
    frame(0.016);
    close(cc.controls.target.clone().sub(mars.position), offset, 1e-9);
  });

  it('keeps a 2 m eye height instead of pushing it up once released', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, { position: new THREE.Vector3(R + 0.002, 0, 0.014), target: new THREE.Vector3(R, 0, 0), up: new THREE.Vector3(1, 0, 0) });
    frame(0.016);
    cc.releaseSurface();
    for (let i = 0; i < 5; i++) frame(0.016);
    expect(camera.position.length() - R).toBeLessThan(0.0025);
  });

  it('during a flight: stops where it is and resumes body-centred tracking without a pivot', () => {
    const { camera, cc, mars, frame } = setup();
    cc.flyToSurface(mars, pose(), { duration: 2 });
    frame(0.5);
    const at = camera.position.clone();
    expect(cc.releaseSurface()).toBe(true);
    expect(cc.flight).toBeNull();
    for (let i = 0; i < 5; i++) frame(0.016);
    close(camera.position, at, 1e-9);
    close(cc.controls.target, mars.position, 1e-9);
    expect(forward(camera).dot(mars.position.clone().sub(camera.position).normalize())).toBeCloseTo(1, 9);
    expect(cc.trackedBody).toBe(mars);
    expect(cc.surfaceNavigating).toBe(false);
  });

  it('clears a completed flight before its deferred origin switch', () => {
    const { camera, cc, mars, frame } = setup();
    cc.flyToSurface(mars, pose(), { duration: 1 });
    frame(1);
    const at = camera.position.clone();
    expect(cc.releaseSurface()).toBe(true);
    frame(0.016);
    expect(cc.trackedBody).toBe(mars);
    expect(cc.surfaceNavigating).toBe(false);
    close(cc.controls.target, mars.position, 1e-9);
    close(camera.position, at, 1e-9);
  });

  it('returns a body-fixed orbit to the body centre too', () => {
    const { camera, cc, mars, frame } = setup();
    cc.setMode(CameraModeName.BODY_FIXED, { bodyName: 'Mars' });
    cc.jumpToSurface(mars, pose());
    frame(0.016);
    const at = camera.position.clone();
    expect(cc.releaseSurface()).toBe(true);
    frame(0.016);
    expect(cc.trackedBody).toBe(mars);
    expect(cc.surfaceNavigating).toBe(false);
    close(cc.controls.target, mars.position, 1e-9);
    close(camera.position, at, 1e-9);
  });

  it('ends with the next navigation', () => {
    const { cc, mars, frame } = setup();
    cc.jumpToSurface(mars, pose());
    frame(0.016);
    cc.releaseSurface();
    cc.frame(mars);
    frame(0.016);
    expect(cc.controls.target.length()).toBeLessThan(1e-9);
  });
});

describe('framing a picked point repeatedly', () => {
  const pick = { bodyName: 'Mars', bodyFixedPositionKm: [R, 0, 0], source: 'ellipsoid' } as unknown as SurfacePoint;

  it('Frame here twice does not move the camera again', () => {
    const { camera, cc, mars, frame } = setup();
    camera.position.set(2 * R, 0, 2 * R);
    camera.lookAt(0, 0, 0);
    const poses: THREE.Vector3[] = [];
    for (let i = 0; i < 3; i++) {
      cc.jumpToSurface(mars, frameSurfacePoint(mars, camera, pick, 1, 34)!);
      frame(0.016);
      poses.push(camera.position.clone());
    }
    expect(poses[0].distanceTo(new THREE.Vector3(R, 0, 0))).toBeCloseTo(34, 6);
    close(poses[1], poses[0], 1e-9);
    close(poses[2], poses[0], 1e-9);
  });

  it('Fly to here lands at the same framing, not a further zoom', () => {
    const { camera, cc, mars, frame } = setup();
    camera.position.set(2 * R, 0, 2 * R);
    camera.lookAt(0, 0, 0);
    const landed: THREE.Vector3[] = [];
    for (let i = 0; i < 2; i++) {
      cc.flyToSurface(mars, frameSurfacePoint(mars, camera, pick, 1, 34)!, { path: 'line' });
      for (let k = 0; k < 200 && cc.flight; k++) frame(0.05);
      frame(0.016);
      landed.push(camera.position.clone());
    }
    expect(landed[0].distanceTo(new THREE.Vector3(R, 0, 0))).toBeCloseTo(34, 6);
    close(landed[1], landed[0], 1e-9);
  });
});

describe('control speeds near the ground', () => {
  const globe = (mars: BodyMesh) => {
    (mars.body as unknown as { geometryType: string }).geometryType = 'Globe';
    return mars;
  };
  /** The surface preset's shape: 2 m up, looking at a point ~14 m ahead. */
  const surfacePose = () => ({ position: new THREE.Vector3(R + 0.002, 0, 0.0142), target: new THREE.Vector3(R, 0, 0), up: new THREE.Vector3(1, 0, 0) });

  it.each([
    { name: 'Enceladus', radii: [256.6, 251.4, 248.3], sf: 1 },
    { name: 'Saturn', radii: [60268, 60268, 54364], sf: 1e-6 },
  ])('keeps local orbit and zoom responsive near $name poles', ({ radii, sf }) => {
    const { camera, cc, mars, frame } = setup();
    globe(mars);
    Object.assign(mars, { displayRadius: radii[0], scaleFactor: sf });
    mars.mesh.scale.set(sf, sf * radii[2] / radii[0], sf * radii[1] / radii[0]);
    mars.mesh.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.7);
    cc.setModeContext(null, 0, sf, new Map([['Mars', mars]]));
    const base = { rotate: cc.controls.rotateSpeed, zoom: cc.controls.zoomSpeed };
    const height = radii[0] * 0.001;
    cc.jumpToSurface(mars, {
      position: new THREE.Vector3(0, (radii[2] + height) * sf, 0),
      target: new THREE.Vector3(0, radii[2] * sf, 0),
      up: new THREE.Vector3(0, 0, 1),
    });
    frame(0.016);
    cc.adaptSpeeds([mars], sf);
    expect(cc.controls.rotateSpeed).toBeCloseTo(base.rotate, 9);
    expect(cc.controls.zoomSpeed).toBeCloseTo(base.zoom, 9);
    expect(cc.keyboard.altitudeRefSceneUnits).toBeCloseTo(height * sf, 9);
    // Retain the protection against large sweeps when orbiting the centre.
    cc.releaseSurface();
    frame(0.016);
    cc.adaptSpeeds([mars], sf);
    expect(cc.controls.rotateSpeed / base.rotate).toBeCloseTo(Math.sqrt(height / radii[2] / 10), 6);
    expect(camera.position.distanceTo(mars.position) / sf).toBeCloseTo(radii[2] + height, 6);
  });

  it('stay usable in a surface view, and slow for body-centred orbit after clearing', () => {
    const { cc, mars, frame } = setup();
    globe(mars);
    const base = { rotate: cc.controls.rotateSpeed, zoom: cc.controls.zoomSpeed };
    cc.jumpToSurface(mars, surfacePose());
    frame(0.016);
    cc.adaptSpeeds([mars], 1);
    const pivoting = cc.controls.rotateSpeed / base.rotate;
    // Orbiting a point 14 m away from 2 m up: a tenth of base, not the 1% floor.
    expect(pivoting).toBeGreaterThan(0.1);
    expect(pivoting).toBeLessThan(0.2);
    expect(cc.controls.zoomSpeed / base.zoom).toBeCloseTo(pivoting, 9);
    cc.releaseSurface();
    frame(0.016);
    cc.adaptSpeeds([mars], 1);
    // The body centre is now the pivot: the longer orbit lever arm needs
    // the 1% floor, while clearance still determines walking speed.
    expect(cc.controls.rotateSpeed / base.rotate).toBeCloseTo(0.01, 9);
    expect(cc.controls.zoomSpeed / base.zoom).toBeCloseTo(0.01, 9);
    // WASD walks at about the distance to the point per second, not the 340 m floor.
    expect(cc.keyboard.altitudeRefSceneUnits).toBeCloseTo(R * 1e-4, 9);
  });

  it('are base speed overhead of a surface pivot, and slow about the centre from the same height', () => {
    const { camera, cc, mars, frame } = setup();
    globe(mars);
    const base = cc.controls.rotateSpeed;
    cc.jumpToSurface(mars, { position: new THREE.Vector3(R + 100, 0, 0), target: new THREE.Vector3(R, 0, 0), up: new THREE.Vector3(0, 1, 0) });
    frame(0.016);
    cc.adaptSpeeds([mars], 1);
    expect(cc.controls.rotateSpeed).toBeCloseTo(base, 9);
    // The same eye orbiting the centre would sweep tens of km per pixel: slowed,
    // exactly as before about a centre (sqrt(h / 10R)).
    cc.focus(mars);
    camera.position.set(R + 100, 0, 0);
    cc.controls.target.set(0, 0, 0);
    cc.adaptSpeeds([mars], 1);
    expect(cc.controls.rotateSpeed / base).toBeCloseTo(Math.sqrt(100 / R / 10), 6);
  });

  it('measure height above terrain in a basin below the datum, not above the reference radius', () => {
    const { cc, mars, frame } = setup();
    globe(mars);
    // Its terrain clamp is the renderer's, so the controller leaves the eye in the basin.
    (mars as unknown as { hasTerrain: boolean }).hasTerrain = true;
    const base = cc.controls.rotateSpeed;
    // 100 m above a basin floor 4 km below the datum, looking down at it.
    cc.jumpToSurface(mars, { position: new THREE.Vector3(R - 3.9, 0, 0), target: new THREE.Vector3(R - 4, 0, 0), up: new THREE.Vector3(0, 1, 0) });
    frame(0.016);
    cc.adaptSpeeds([mars], 1);
    expect(cc.controls.rotateSpeed / base).toBeCloseTo(0.01, 9); // no ground known: "below the surface"
    cc.adaptSpeeds([mars], 1, () => R - 4);
    expect(cc.controls.rotateSpeed).toBeCloseTo(base, 9);
    expect(cc.keyboard.altitudeRefSceneUnits).toBeCloseTo(Math.max(0.1, R * 1e-4), 6);
  });
});

describe('repeated surface flights', () => {
  const surfacePose = (z = 0.0142) => ({ position: new THREE.Vector3(R + 0.002, 0, z), target: new THREE.Vector3(R, 0, 0), up: new THREE.Vector3(1, 0, 0) });

  it('a second Fly to the pose the camera holds does not move it', () => {
    const { camera, cc, mars, frame } = setup();
    cc.flyToSurface(mars, surfacePose());
    for (let i = 0; i < 300 && cc.flight; i++) frame(0.05);
    frame(0.016);
    const at = camera.position.clone();
    expect(cc.flyToSurface(mars, surfacePose())).toEqual({ kind: 'arrived' });
    expect(cc.flight).toBeNull();
    let highest = 0;
    for (let i = 0; i < 40; i++) {
      frame(0.05);
      highest = Math.max(highest, camera.position.length() - R);
    }
    close(camera.position, at, 1e-9);
    expect(highest).toBeLessThan(0.0021);
    expect(cc.surfacePivot?.body).toBe(mars);
  });

  it('repeated while flying, keeps the flight it has instead of restarting it', () => {
    const { cc, mars, frame } = setup();
    const first = cc.flyToSurface(mars, surfacePose());
    expect(first.kind).toBe('flight');
    frame(0.4);
    const anim = (cc as unknown as { _anim: unknown })._anim;
    expect(cc.flyToSurface(mars, surfacePose())).toEqual({ kind: 'continuing' });
    expect((cc as unknown as { _anim: unknown })._anim).toBe(anim);
  });

  it('a hop to a nearby pose stays low instead of arcing a planetary height', () => {
    const { camera, cc, mars, frame } = setup();
    cc.jumpToSurface(mars, surfacePose());
    frame(0.016);
    // 1 km along the ground, same eye height.
    const there = { position: new THREE.Vector3(R + 0.002, 0, 1.0142), target: new THREE.Vector3(R, 0, 1), up: new THREE.Vector3(1, 0, 0) };
    const plan = cc.flyToSurface(mars, there);
    expect(plan.kind).toBe('flight');
    if (plan.kind === 'flight') expect(plan.rise).toBeLessThanOrEqual(0.5 * plan.chord + 1e-12);
    let highest = 0;
    for (let i = 0; i < 300 && cc.flight; i++) {
      frame(0.02);
      highest = Math.max(highest, camera.position.length() - R);
    }
    // Before: a cruise at 1.02 R, ~68 km up. Now at most half the hop.
    expect(highest).toBeLessThan(0.51);
    close(camera.position, there.position.clone().normalize().multiplyScalar(camera.position.length()), 1e-3);
  });

  it('still arcs round the body for the far side', () => {
    const { camera, cc, mars } = setup();
    camera.position.set(R + 50, 0, 0);
    cc.controls.target.set(R, 0, 0);
    const plan = cc.flyToSurface(mars, { position: new THREE.Vector3(-(R + 100), 0, 0), target: new THREE.Vector3(-R, 0, 0), up: new THREE.Vector3(0, 1, 0) });
    expect(plan.kind === 'flight' && plan.rise).toBeGreaterThan(0.3 * R);
  });
});
