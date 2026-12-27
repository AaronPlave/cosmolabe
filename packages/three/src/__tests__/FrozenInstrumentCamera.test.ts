/** A detector camera frozen at one exposure (#494): where it is put, and what may not move it. */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { CatalogJson, PinholeCamera } from '@cosmolabe/core';
import { HostDataAdapter, MissionStateManager, Universe, mat3Vec, quatToMat3 } from '@cosmolabe/core';
import { UniverseRenderer, type FrozenInstrumentCamera } from '../UniverseRenderer.js';
import type { InstrumentView } from '../InstrumentView.js';
import type { SensorFrustum } from '../SensorFrustum.js';
import { sensorCameraPose } from '../SensorCameraPose.js';
import { parseSensorMounting } from '../SensorFrustum.js';

const SCALE = 1e-6;
const camera: PinholeCamera = { kind: 'pinhole', widthPx: 100, heightPx: 100, focalLengthPx: [100, 100], principalPointPx: [50, 50], calibration: { source: 'test' } };

function harness(attitude: THREE.Quaternion | null, canvas = new THREE.Vector2(100, 100)) {
  const target = { present: true, attitudeAvailable: attitude !== null, position: new THREE.Vector3(1, 2, 3), bodyToWorldQuaternion: (q: THREE.Quaternion) => q.copy(attitude!) };
  const view = {
    camera: new THREE.PerspectiveCamera(), pointing: 'none', unavailable: null as string | null,
    measure: () => true, setAcquisitionCamera: vi.fn(), setSensor: vi.fn(),
    markUnavailable(message: string) { this.pointing = 'unavailable'; this.unavailable = message; },
    updateAcquisition(position: THREE.Vector3, rotation: THREE.Quaternion) { this.pointing = 'acquisition'; this.camera.position.copy(position); this.camera.quaternion.copy(rotation); },
  };
  const clock = { et: 0, pause: vi.fn(), setTime(et: number) { this.et = et; } };
  const renderer = Object.assign(Object.create(UniverseRenderer.prototype), {
    bodyMeshes: new Map([['Moon', target]]), scaleFactor: SCALE, timeController: clock, camera: new THREE.PerspectiveCamera(),
    instrumentView: view, sensorFrustums: new Map(), renderer: { domElement: {}, getSize: (v: THREE.Vector2) => v.copy(canvas) }, instrumentComparison: null, frozenCamera: null,
  }) as UniverseRenderer;
  const prepare = (et: number) => (renderer as unknown as { prepareInstrumentFeed(et: number): InstrumentView | null }).prepareInstrumentFeed(et);
  return { renderer, view, clock, target, prepare };
}
const frozen = (edit: Partial<FrozenInstrumentCamera> = {}): FrozenInstrumentCamera =>
  ({ camera, et: 100, target: 'Moon', axes: 'world', positionKm: [1000, 0, 0], cameraToTarget: [1, 0, 0, 0], ...edit });

describe('setFrozenInstrumentCamera', () => {
  it('pauses at the exposure and stands in world axes without a target attitude or a scene sensor', () => {
    const { renderer, view, clock, prepare } = harness(null);
    renderer.setFrozenInstrumentCamera(frozen());
    expect(clock.pause).toHaveBeenCalled();
    expect(clock.et).toBe(100);
    expect(view.setAcquisitionCamera).toHaveBeenCalledWith(camera);
    prepare(100);
    expect(view.pointing).toBe('acquisition');
    expect(view.camera.position.distanceTo(new THREE.Vector3(1.001, 2, 3))).toBeLessThan(1e-12);
  });

  it('turns with the target’s attitude in target axes, and is refused without one', () => {
    const quarter = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const { renderer, view, target, prepare } = harness(quarter);
    renderer.setFrozenInstrumentCamera(frozen({ axes: 'target' }));
    prepare(100);
    expect(view.camera.position.distanceTo(new THREE.Vector3(1, 2.001, 3))).toBeLessThan(1e-12);
    target.attitudeAvailable = false;
    prepare(100);
    expect(view.pointing).toBe('unavailable');
  });

  it('is not moved by a later clock or by edits to the request, and is not drawn at another epoch', () => {
    const { renderer, view, prepare } = harness(null);
    const request = { ...frozen(), positionKm: [1000, 0, 0] as [number, number, number] };
    renderer.setFrozenInstrumentCamera(request);
    request.positionKm[0] = 5;
    prepare(101);
    expect(view.unavailable).toMatch(/left the exposure/);
    prepare(100);
    expect(view.camera.position.x).toBeCloseTo(1.001, 12);
  });

  it('gives the main camera back when it ends', () => {
    const { renderer } = harness(null);
    renderer.camera.position.set(7, 8, 9);
    renderer.setFrozenInstrumentCamera(frozen());
    renderer.camera.position.set(0, 0, 0);
    renderer.setInstrumentView(null);
    expect(renderer.camera.position.toArray()).toEqual([7, 8, 9]);
    expect(() => renderer.setFrozenInstrumentCamera(frozen({ target: 'Nibiru' }))).toThrow(/Nibiru/);
  });

  it('gives the main camera back with the canvas’s shape, which may have changed meanwhile', () => {
    const canvas = new THREE.Vector2(200, 200), { renderer } = harness(null, canvas);
    renderer.camera.aspect = 1;
    renderer.setFrozenInstrumentCamera(frozen());
    canvas.set(300, 200);
    renderer.setInstrumentView(null);
    expect(renderer.camera.aspect).toBe(1.5);
    expect(renderer.camera.projectionMatrix.elements[5] / renderer.camera.projectionMatrix.elements[0]).toBeCloseTo(1.5, 12);
  });
});

describe('sensorCameraPose', () => {
  const manager = new MissionStateManager();
  const universe = new Universe(undefined, { trajectoryFactories: manager.trajectoryFactories, rotationFactories: manager.rotationFactories });
  universe.loadCatalog({ name: 'sensors', items: [
    { name: 'Moon', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
    { name: 'Craft', center: 'Moon', trajectory: { type: 'FixedPoint', position: [5000, 0, 0] }, rotationModel: { type: 'MissionState', source: 'craft' } },
    { name: 'Mounted', center: 'Craft', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Sensor', target: 'Moon' } },
    { name: 'Aimed', center: 'Moon', trajectory: { type: 'FixedPoint', position: [5000, 0, 0] }, geometry: { type: 'Sensor', target: 'Moon' } },
  ] } as unknown as CatalogJson);
  manager.bind(universe);
  manager.addSource({
    id: 'craft',
    attitude: { timeScale: 'TDB', quaternionOrder: 'scalar-first', referenceFrame: 'ECLIPJ2000', bodyFrame: 'CRAFT', direction: 'reference-to-body', maxSampleSpacing: 300 },
    subscribe: sink => {
      const adapter = new HostDataAdapter('test');
      sink.push('attitude', adapter.supply({ window: { start: 0, end: 300 }, samples: [0, 300].map(t => ({ t, quaternion: [1, 0, 0, 0] })) }, { id: 'a', kind: 'attitude', classification: 'reconstructed' }));
      return () => {};
    },
  });
  const sensor = (name: string, fovDeg: [number, number] = [10, 10], mounting?: unknown) => {
    const parsed = parseSensorMounting(mounting);
    return { body: universe.getBody(name)!, fovDeg, mounting: parsed.matrix, mountingError: parsed.error, spiceInertialFrame: 'ECLIPJ2000' } as unknown as SensorFrustum;
  };
  const mounting = { boresight: [-1, 0, 0], up: [0, 0, 1] };

  it('looks along the boresight with the sensor’s up at the top of the picture', () => {
    const { resolution, pointing } = sensorCameraPose(universe, sensor('Mounted', undefined, mounting), 'Moon', 150);
    expect(pointing).toBe('attitude');
    if (resolution.status !== 'resolved') throw new Error(resolution.message);
    expect(resolution.pose).toMatchObject({ axes: 'world', positionKm: [5000, 0, 0], correction: 'NONE' });
    const m = quatToMat3(resolution.pose.cameraToTarget);
    const axis = (v: [number, number, number]) => mat3Vec(m, v).map(x => Math.round(x * 1e9) / 1e9 + 0);
    expect(axis([0, 0, 1])).toEqual([-1, 0, 0]);
    expect(axis([0, 1, 0])).toEqual([0, 0, -1]);
    expect(axis([1, 0, 0])).toEqual([0, 1, 0]);
  });

  it('refuses a sensor that could only be aimed, one without attitude at the epoch, and a line sensor', () => {
    const refusal = (...args: Parameters<typeof sensor>) => (et = 150) => sensorCameraPose(universe, sensor(...args), 'Moon', et).resolution;
    expect(refusal('Aimed')()).toMatchObject({ status: 'unavailable', reason: 'missing-attitude', message: expect.stringMatching(/only be aimed at its target/) });
    expect(refusal('Mounted', undefined, mounting)(900)).toMatchObject({ status: 'unavailable', reason: 'missing-attitude' });
    expect(refusal('Mounted', [10, 0.01], mounting)()).toMatchObject({ status: 'unavailable', message: expect.stringMatching(/line sensor/) });
  });
});
