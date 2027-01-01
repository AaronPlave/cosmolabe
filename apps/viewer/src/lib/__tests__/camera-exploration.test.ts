/**
 * Auto exploration through the viewer's own verbs (#224): the real
 * `CameraController` under `viewer-state`, on a smooth globe. What the HUD, the
 * picker, the context menu and the keys call, and what they then show.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraController, CameraModeName, type BodyMesh, type UniverseRenderer } from '@cosmolabe/three';
import type { Universe } from '@cosmolabe/core';
import {
  bindRenderer, levelHorizon, releaseSurfaceTarget, returnToOrbit, setCameraMode, surfaceBodyName, trackBody, unbindRenderer, visitSurfacePoint, vs,
} from '../viewer-state.svelte';
import { cameraFrameLabel } from '../camera-summary';
import { probePoint } from './surface-point-fixture';

class Target {
  private readonly map = new Map<string, Set<(e: unknown) => void>>();
  addEventListener(t: string, f: (e: unknown) => void) { this.map.set(t, (this.map.get(t) ?? new Set()).add(f)); }
  removeEventListener(t: string, f: (e: unknown) => void) { this.map.get(t)?.delete(f); }
  fire(t: string, e: unknown) { for (const f of [...(this.map.get(t) ?? [])]) f(e); }
}

const R = 1737, W = 1000, H = 700;

function scene() {
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const win = Object.assign(new Target(), { pageXOffset: 0, pageYOffset: 0 });
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const doc = Object.assign(new Target(), { defaultView: win, documentElement: { clientLeft: 0, clientTop: 0 } });
  const canvas = Object.assign(new Target(), {
    style: {}, ownerDocument: doc, clientWidth: W, clientHeight: H, setPointerCapture() {}, releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
  });
  const camera = new THREE.PerspectiveCamera(50, W / H, 1e-6, 1e9);
  const cc = new CameraController(camera, canvas as unknown as HTMLElement);
  const body = (name: string, more: object) => ({
    position: new THREE.Vector3(), scaleFactor: 1, hasTerrain: false, hasDskNavigationSurface: false, sampleTerrainElevation: () => null, getDskMeshes: () => [],
    mesh: { quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
    bodyToWorldQuaternion: (q: THREE.Quaternion) => q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2),
    ...more, body: { name, existsFrom: undefined, ...(more as { body: object }).body },
  }) as unknown as BodyMesh;
  const moon = body('Moon', { displayRadius: R, body: { classification: 'moon', geometryType: 'Globe', radii: [R, R, R], mu: 4902.8 } });
  const lander = body('Lander', { displayRadius: 0.002, body: { classification: 'spacecraft', parentName: 'Moon', geometryType: 'Mesh', geometryData: { surfaceLock: 'terrain' } } });
  const site = new THREE.Vector3(0.6, 0.2, 0.77).normalize().multiplyScalar(R + 0.002);
  const bodies = new Map([moon, lander].map(b => [b.body.name, b]));
  const place = () => {
    const origin = cc.originBody === lander ? site : new THREE.Vector3();
    moon.position.copy(origin).negate();
    lander.position.copy(site).sub(origin);
  };
  const pick = (nx: number, ny: number) => {
    const t = Math.tan(camera.fov * Math.PI / 360);
    const d = new THREE.Vector3(nx * t * camera.aspect, ny * t, -1).applyQuaternion(camera.quaternion).normalize();
    const o = camera.position.clone().sub(moon.position), b = o.dot(d), l = o.length(), disc = b * b - (l - R) * (l + R);
    if (disc < 0 || b > 0) return null;
    const p = o.addScaledVector(d, -b - Math.sqrt(disc));
    return { bodyName: 'Moon', latDeg: 0, lonDeg: 0, altKm: null, bodyFixedHitKm: [p.x, -p.z, p.y] as const };
  };
  const frame = (n = 1) => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 60;
      cc.applyPendingOriginSwitch();
      place();
      cc.syncPendingModeFromCamera();
      cc.setModeContext(null, 0, 1, bodies, pick);
      cc.update();
    }
  };
  const ev = (x: number, y: number, o: object = {}) => ({
    clientX: x, clientY: y, pageX: x, pageY: y, pointerId: 1, pointerType: 'mouse', button: 0, shiftKey: false, ctrlKey: false, metaKey: false,
    deltaMode: 0, deltaX: 0, preventDefault() {}, stopPropagation() {}, ...o,
  });
  const drag = (dx: number, dy: number, o: object = {}) => {
    canvas.fire('pointerdown', ev(500, 350, o));
    for (let i = 1; i <= 20; i++) { const e = ev(500 + dx * i / 20, 350 + dy * i / 20, o); win.fire('pointermove', e); doc.fire('pointermove', e); frame(); }
    const e = ev(500 + dx, 350 + dy, o); win.fire('pointerup', e); doc.fire('pointerup', e); frame(3);
  };
  const real: Record<string, unknown> = {
    cameraController: cc, camera, scaleFactor: 1, hasObservations: false, renderer: { domElement: canvas },
    events: { on: () => () => {} }, placeNames: { selectedRef: null, bodies: [] },
    timeController: { et: 0, rate: 1, playing: false, onTimeChange: () => () => {} },
    getBodyMesh: (name: string) => bodies.get(name), getBodyNames: () => [...bodies.keys()], getSensorNames: () => [], getPlugins: () => [],
    getObservationIntervals: () => [], refreshBodyPose: () => true,
  };
  // Every display setter binding calls: none of them is this test's business.
  const renderer = new Proxy(real, { get: (t, k) => (k in t ? t[k as string] : () => undefined) }) as unknown as UniverseRenderer;
  bindRenderer(renderer, {
    viewpoints: [], geographicLayers: { layers: [], loads: [] }, events: { on: () => () => {} }, getTimelineExtent: () => undefined, getAllBodies: () => [],
  } as unknown as Universe);
  cc.setModeContext(null, 0, 1, bodies, pick);
  /** Look at `name` from `offset`, and let the viewer notice. */
  const view = (name: string, offset: THREE.Vector3) => {
    cc.track(bodies.get(name)!);
    place();
    camera.position.copy(bodies.get(name)!.position).add(offset);
    camera.up.set(0, 1, 0);
    camera.lookAt(bodies.get(name)!.position);
    frame(2);
    trackBody(name);
  };
  const height = () => camera.position.distanceTo(moon.position) - R;
  return { cc, camera, moon, lander, site, frame, drag, view, height };
}

let s: ReturnType<typeof scene>;
beforeEach(() => { vi.restoreAllMocks(); s = scene(); });
afterEach(() => { unbindRenderer(); vs.cameraAuto = true; vi.unstubAllGlobals(); });

const point = () => {
  const lat = 12 * Math.PI / 180, lon = 34 * Math.PI / 180;
  const at = [R * Math.cos(lat) * Math.cos(lon), R * Math.cos(lat) * Math.sin(lon), R * Math.sin(lat)] as const;
  const p = probePoint('Moon', at);
  return { ...p, hit: { ...p.hit, datum: { ...p.hit.datum!, referenceShape: { kind: 'ellipsoid' as const, radiiKm: [R, R, R] as [number, number, number] } } } };
};

describe('going to a picked place', () => {
  it('explores it: low beside it, facing the way the camera faced, with it as the target', () => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    expect(visitSurfacePoint(point(), 'explore', { animate: false })).toBe(true);
    s.frame(3);
    expect(vs.surfaceTarget?.bodyName).toBe('Moon');
    expect(s.height()).toBeGreaterThan(0.1);
    expect(s.height()).toBeLessThan(2);
    expect(s.cc.exploration.upcoming).toBe('spot');
    // A drag orbits the place, and the horizon is level.
    const spot = s.cc.surfacePivot!.local, range = s.camera.position.distanceTo(spot);
    s.drag(200, 0);
    expect(s.camera.position.distanceTo(spot)).toBeCloseTo(range, 6);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(s.camera.quaternion);
    expect(Math.abs(right.dot(s.camera.position.clone().normalize()))).toBeLessThan(0.01);
    expect(vs.surfaceTarget).not.toBeNull();
  });

  it('comes no further out than it was, and stands at eye height to view from there', () => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    visitSurfacePoint(point(), 'view', { animate: false });
    s.frame(3);
    expect(s.height()).toBeCloseTo(0.002, 3);
    const before = s.camera.position.distanceTo(s.cc.surfacePivot!.local);
    visitSurfacePoint(point(), 'explore', { animate: false });
    s.frame(3);
    expect(s.camera.position.distanceTo(s.cc.surfacePivot!.local)).toBeLessThan(before + 1e-6);
  });

  it('lets go of the place near the ground without moving the view', () => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    visitSurfacePoint(point(), 'explore', { animate: false });
    s.frame(3);
    s.drag(80, 20);
    const p = s.camera.position.clone(), q = s.camera.quaternion.clone();
    expect(releaseSurfaceTarget()).toBe(true);
    s.frame(5);
    expect(s.camera.position.distanceTo(p)).toBeLessThan(1e-9);
    expect(s.camera.quaternion.angleTo(q)).toBeLessThan(1e-6);
    expect(vs.surfaceTarget).toBeNull();
    expect(vs.exploring).toBe('ground');
    expect(cameraFrameLabel()).toBe('Auto · over the ground');
  });

  it('in plain Orbit, turns to the centre when it lets go, as before', () => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    setCameraMode(CameraModeName.FREE_ORBIT);
    visitSurfacePoint(point(), 'explore', { animate: false });
    s.frame(3);
    const p = s.camera.position.clone();
    releaseSurfaceTarget();
    s.frame(3);
    expect(s.camera.position.distanceTo(p)).toBeLessThan(1e-9);
    expect(s.cc.controls.target.length()).toBeLessThan(1e-9);
    expect(cameraFrameLabel()).toBe('Orbit');
  });
});

describe('returning to orbit', () => {
  it.each(['explore', 'view'] as const)('goes straight up from where the camera is after "%s", and keeps what was ahead at the top', (how) => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    expect(surfaceBodyName()).toBeNull();
    visitSurfacePoint(point(), how, { animate: false });
    s.frame(3);
    s.drag(150, 0);
    expect(surfaceBodyName()).toBe('Moon');
    const over = s.camera.position.clone().normalize();
    const ahead = s.camera.getWorldDirection(new THREE.Vector3()).projectOnPlane(over).normalize();
    expect(returnToOrbit()).toBe(true);
    s.frame(120);
    expect(s.cc.flight).toBeNull();
    expect(s.height()).toBeGreaterThan(R);
    expect(s.camera.position.clone().normalize().angleTo(over)).toBeLessThan(0.01);
    expect(new THREE.Vector3(0, 1, 0).applyQuaternion(s.camera.quaternion).dot(ahead)).toBeGreaterThan(0.99);
    expect(s.cc.exploration.upcoming).toBe('orbit');
    expect(surfaceBodyName()).toBeNull();
    expect(returnToOrbit()).toBe(false);
  });

  it('works from Surface explorer and a landed vehicle, and Auto is on afterwards', () => {
    s.view('Lander', new THREE.Vector3(0.02, 0.01, 0.02));
    s.drag(60, 0);
    setCameraMode(CameraModeName.SURFACE_EXPLORER);
    s.frame(3);
    expect(surfaceBodyName()).toBe('Moon');
    returnToOrbit();
    s.frame(120);
    expect(vs.cameraAuto).toBe(true);
    expect(s.cc.mode).toBe(CameraModeName.FREE_ORBIT);
    expect(s.cc.trackedBody).toBe(s.moon);
  });
});

describe('choosing a mode', () => {
  it('moves nothing between Auto and Orbit near the ground', () => {
    s.view('Lander', new THREE.Vector3(0.02, 0.012, 0.02));
    s.drag(90, 10);
    expect(cameraFrameLabel()).toBe('Auto · around it, level');
    for (const mode of [CameraModeName.FREE_ORBIT, 'auto'] as const) {
      const p = s.camera.position.clone(), q = s.camera.quaternion.clone();
      setCameraMode(mode);
      s.frame(5);
      expect(s.camera.position.distanceTo(p)).toBeLessThan(1e-9);
      expect(s.camera.quaternion.angleTo(q)).toBeLessThan(1e-6);
      expect(s.cc.trackedBody).toBe(s.lander);
    }
  });

  it('offers the way back to a vehicle the person moved away from', () => {
    s.view('Lander', new THREE.Vector3(0.02, 0.012, 0.02));
    s.drag(40, 0, { button: 1 });
    expect(s.cc.exploration.leftVehicle).toBe(s.lander);
    trackBody('Lander');
    expect(vs.leftVehicleName).toBeNull();
    expect(vs.trackedBodyName).toBe('Lander');
  });

  it('levels the horizon where the person holds the orientation, and nowhere else', () => {
    s.view('Moon', new THREE.Vector3(3000, 1500, 2500));
    expect(levelHorizon()).toBe(true);
    setCameraMode(CameraModeName.SURFACE_EXPLORER);
    s.frame(2);
    expect(levelHorizon()).toBe(false);
  });
});
