/**
 * Acquisition-time image projection (#150): the descriptor, its pixel ↔ ray
 * arithmetic, and the two pose resolvers.
 *
 * The real acquisition is a Cassini ISS NAC frame of Titan at SOI with
 * reconstructed CK. Its camera is the IK's own calibration — 2003.44 mm focal
 * length, 12 µm pixels, CCD centre 512.5 — and its detector orientation the
 * IK's documented "samples and lines increase with decreasing X and Y", i.e.
 * a 180° turn about the boresight. Registration error is measured per pixel
 * against CSPICE `sincpt` through the same instrument-frame direction, so the
 * rigid-transform approximation of `LT+S` is a number here, not a claim.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHeritageSpice } from '@cosmolabe/frames';
import { furnishKernels } from './_harness/kernels.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';
import {
  createImageProjection, controlPointResiduals, lookAtCameraToTarget, pixelRayInTarget, pixelToCameraDirection,
  projectTargetPoint, resolveMissionStateAcquisitionPose, resolveSpiceAcquisitionPose, ImageProjectionError, resolveObservationImageProjection,
  quatMultiply, imageProjectionForObservation, observationRecordWindow, type ImageProjectionInput, type PinholeCamera, type AcquisitionPose,
  type Observation, type ObservationAcquisitionGeometry, observationFromCosmographia, catalogTimeParser,
} from '../observations/index.js';
import { quatToMat3, mat3Vec } from '../frames/mat3.js';

const CAMERA: PinholeCamera = {
  kind: 'pinhole', widthPx: 640, heightPx: 480, focalLengthPx: [800, 820], principalPointPx: [321.5, 238.25],
  calibration: { source: 'synthetic fixture' },
};

function sphereHit(radius: number) {
  return (o: Vec3, d: Vec3): Vec3 | null => {
    const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2];
    const c = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - radius * radius;
    const disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    return t < 0 ? null : [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
  };
}

function ellipsoidHit(radii: Vec3) {
  return (o: Vec3, d: Vec3): Vec3 | null => {
    const os = o.map((v, i) => v / radii[i]!) as Vec3, ds = d.map((v, i) => v / radii[i]!) as Vec3;
    const a = ds[0] ** 2 + ds[1] ** 2 + ds[2] ** 2, b = 2 * (os[0] * ds[0] + os[1] * ds[1] + os[2] * ds[2]);
    const c = os[0] ** 2 + os[1] ** 2 + os[2] ** 2 - 1;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return null;
    const t = (-b - Math.sqrt(disc)) / (2 * a);
    return t < 0 ? null : [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
  };
}

function syntheticPose(overrides: Partial<AcquisitionPose> = {}): AcquisitionPose {
  const positionKm: Vec3 = [5000, 1000, 2000];
  return {
    target: 'MARS', frame: 'IAU_MARS', acquisitionEt: 1e8, targetEpochEt: 1e8, positionKm,
    cameraToTarget: lookAtCameraToTarget(positionKm, [3000, 500, 1000], [0, 0, 1]),
    correction: 'NONE', source: 'explicit', ...overrides,
  };
}

const input = (overrides: Partial<ImageProjectionInput> = {}): ImageProjectionInput =>
  ({ id: 'synthetic-1', camera: CAMERA, pose: syntheticPose(), provenance: 'simulated', ...overrides });

describe('ImageProjection descriptor', () => {
  it('freezes a validated copy: later mutation of the source cannot move the drape', () => {
    const source = input();
    const p = createImageProjection(source);
    (source.pose.positionKm as number[])[0] = 0;
    expect(p.pose.positionKm[0]).toBe(5000);
    expect(Object.isFrozen(p.pose)).toBe(true);
    expect(Object.isFrozen(p.pose.positionKm)).toBe(true);
    expect(() => { (p.pose.positionKm as number[])[0] = 1; }).toThrow();
  });

  it('refuses missing calibration and invalid geometry with distinct reasons', () => {
    const bad = (o: Partial<ImageProjectionInput>) => {
      try { createImageProjection(input(o)); } catch (e) { return (e as ImageProjectionError).reason; }
      return 'accepted';
    };
    expect(bad({ camera: { ...CAMERA, focalLengthPx: [0, 800] } })).toBe('invalid-calibration');
    expect(bad({ camera: { ...CAMERA, widthPx: 0.5 } })).toBe('invalid-calibration');
    expect(bad({ camera: { ...CAMERA, radialK1: -1 } })).toBe('invalid-calibration');
    expect(bad({ camera: { ...CAMERA, radialK1: 20 } })).toBe('invalid-calibration');
    expect(bad({ camera: { ...CAMERA, kind: 'cahvore' } as unknown as PinholeCamera })).toBe('invalid-calibration');
    expect(bad({ camera: undefined as unknown as PinholeCamera })).toBe('invalid-calibration');
    expect(bad({ pose: syntheticPose({ cameraToTarget: [1, 1, 0, 0] }) })).toBe('invalid-geometry');
    expect(bad({ pose: syntheticPose({ targetEpochEt: 1e8 - 1 }) })).toBe('invalid-geometry'); // NONE must be single-epoch
    expect(bad({ pose: syntheticPose({ targetEpochEt: 1e8 - 1, correction: 'LT' }) })).toBe('accepted');
    expect(bad({ pose: syntheticPose({ positionKm: [NaN, 0, 0] }) })).toBe('invalid-geometry');
    expect(bad({ provenance: 'guessed' as 'observed' })).toBe('invalid-geometry');
  });

  it.each([undefined, 0.3])('pixel → ray → point → pixel round-trips (radialK1 %s)', radialK1 => {
    const p = createImageProjection(input({ camera: { ...CAMERA, radialK1 } }));
    const d = pixelToCameraDirection(p.camera, 321.5, 238.25);
    expect(d).toEqual([0, 0, 1]);
    for (const [s, l] of [[0.5, 0.5], [639.5, 0.5], [100, 400], [600.25, 479.5]]) {
      const ray = pixelRayInTarget(p, s!, l!);
      const point: Vec3 = [ray.originKm[0] + 1234 * ray.direction[0], ray.originKm[1] + 1234 * ray.direction[1], ray.originKm[2] + 1234 * ray.direction[2]];
      const back = projectTargetPoint(p, point)!;
      expect(back.sample).toBeCloseTo(s!, 9);
      expect(back.line).toBeCloseTo(l!, 9);
      expect(back.onDetector).toBe(true);
    }
    const behind = pixelRayInTarget(p, 320, 240);
    expect(projectTargetPoint(p, [behind.originKm[0] - behind.direction[0], behind.originKm[1] - behind.direction[1], behind.originKm[2] - behind.direction[2]])).toBeNull();
  });

  it('lookAt: the principal point sees the aim point and image-up is the requested up', () => {
    const p = createImageProjection(input());
    const aim = projectTargetPoint(p, [3000, 500, 1000])!;
    expect(aim.sample).toBeCloseTo(321.5, 9);
    expect(aim.line).toBeCloseTo(238.25, 9);
    // A point displaced toward +Z (up) appears above the centre: smaller line.
    expect(projectTargetPoint(p, [3000, 500, 1010])!.line).toBeLessThan(aim.line);
  });

  it('control points: zero error for exact geometry, and a pose error shows up in km and pixels', () => {
    const radius = 3396.19;
    const p = createImageProjection(input({ pose: syntheticPose({ positionKm: [9000, 0, 0], cameraToTarget: lookAtCameraToTarget([9000, 0, 0], [0, 0, 0], [0, 0, 1]) }) }));
    const hit = sphereHit(radius);
    const points = [[320, 240], [200, 100], [500, 400]].map(([s, l], i) => {
      const r = pixelRayInTarget(p, s!, l!);
      return { id: `cp${i}`, sample: s!, line: l!, expectedKm: hit(r.originKm, r.direction)! };
    });
    for (const r of controlPointResiduals(p, points, hit)) {
      expect(r.errorKm!).toBeLessThan(1e-9);
      expect(r.reprojectionErrorPx!).toBeLessThan(1e-9);
    }
    // 1 mrad of pointing error at 5600 km range is ~5.6 km on the ground.
    const tilt: [number, number, number, number] = [Math.cos(0.0005), Math.sin(0.0005), 0, 0];
    const wrong = createImageProjection(input({ pose: { ...p.pose, cameraToTarget: quatMultiply(p.pose.cameraToTarget, tilt) } }));
    const errors = controlPointResiduals(wrong, points, hit);
    expect(errors[0]!.errorKm!).toBeGreaterThan(4);
    expect(errors[0]!.reprojectionErrorPx!).toBeCloseTo(0.001 * 820, 0);
  });
});

describe('mission-state acquisition pose', () => {
  it('composes the observer attitude with the camera mounting, at the acquisition epoch only', () => {
    // Observer frame rotated 90° about +Z from the target frame (frame → body quaternion).
    const half = Math.SQRT1_2;
    const calls: number[] = [];
    const universe = {
      stateIn: (_b: string, et: number) => {
        calls.push(et);
        return { position: [100, 0, 0] as Vec3, attitude: [half, 0, 0, half] as [number, number, number, number], availability: { position: { available: true }, attitude: { available: true } } };
      },
    };
    const r = resolveMissionStateAcquisitionPose(universe, { observer: 'DRONE', target: 'MARS', frame: 'IAU_MARS', et: 42, cameraToObserver: [1, 0, 0, 0] });
    expect(r.status).toBe('resolved');
    if (r.status !== 'resolved') return;
    expect(calls).toEqual([42]);
    expect(r.pose).toMatchObject({ acquisitionEt: 42, targetEpochEt: 42, correction: 'NONE', source: 'mission-state', positionKm: [100, 0, 0] });
    // Body +X is target −Y... check by rotating the camera boresight (+Z stays +Z) and +X.
    const m = quatToMat3(r.pose.cameraToTarget);
    const x = mat3Vec(m, [1, 0, 0]);
    // frame → body is +90° about Z, so body → frame is −90°: body +X is frame −Y.
    expect(x[0]).toBeCloseTo(0, 12); expect(x[1]).toBeCloseTo(-1, 12);
  });

  it('reports missing attitude or position instead of substituting present-day state', () => {
    const missing = (position: Vec3 | null, attitude: [number, number, number, number] | null) => resolveMissionStateAcquisitionPose({
      stateIn: () => ({ position, attitude, availability: { position: { available: !!position, message: 'no telemetry' }, attitude: { available: !!attitude, message: 'no attitude' } } }),
    }, { observer: 'X', target: 'MARS', frame: 'IAU_MARS', et: 0, cameraToObserver: [1, 0, 0, 0] });
    expect(missing(null, [1, 0, 0, 0])).toMatchObject({ status: 'unavailable', reason: 'missing-geometry', message: 'no telemetry' });
    expect(missing([1, 2, 3], null)).toMatchObject({ status: 'unavailable', reason: 'missing-attitude', message: 'no attitude' });
  });
});

describe('SPICE acquisition pose (Cassini ISS NAC, Titan, SOI, reconstructed CK)', () => {
  let spice: SpiceInstance & {
    sincpt(method: string, target: string, et: number, fixref: string, abcorr: string, obs: string, dref: string, dvec: Vec3): { point: Vec3; found: boolean };
  };
  let et: number;
  let radii: Vec3;
  // The IK's calibration: f = 2003.44 mm / 0.012 mm per pixel; CCD centre 512.5 in 1-based
  // pixel numbers, i.e. 512.0 in continuous coordinates whose first pixel spans [0, 1].
  const NAC: PinholeCamera = {
    kind: 'pinhole', widthPx: 1024, heightPx: 1024, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
    calibration: { source: 'cas_iss_v10.ti INS-82360_FOCAL_LENGTH, _PIXEL_SIZE, _CCD_CENTER (no distortion model)' },
  };
  // "Samples and lines increase with decreasing X and Y": 180° about the boresight.
  const DETECTOR_TO_NAC: [number, number, number, number] = [0, 0, 0, 1];

  beforeAll(async () => {
    spice = (await createHeritageSpice()) as unknown as typeof spice;
    await furnishKernels(spice, [
      'naif0012.tls', 'pck00010.tpc', 'cassini/040909R_SCPSE_04183_04185_subset.bsp', 'cassini/cas_v43.tf',
      'cassini/cas00172.tsc', 'cassini/cas_iss_v10.ti', 'cassini/04183_04185ra.bc',
    ]);
    et = spice.str2et('2004-07-02T01:58:32.775Z'); // co-iss-n1467426187: boresight on Titan
    radii = spice.bodvcd(spice.bodn2c('TITAN')!, 'RADII') as Vec3;
  });

  const resolve = (abcorr: 'NONE' | 'LT' | 'LT+S') => {
    const r = resolveSpiceAcquisitionPose(spice, { observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'CASSINI_ISS_NAC', et, abcorr, cameraToInstrument: DETECTOR_TO_NAC });
    if (r.status !== 'resolved') throw new Error(r.message);
    return createImageProjection({ id: `nac-${abcorr}`, camera: NAC, pose: r.pose, provenance: 'observed', productId: 'N1467426187' });
  };

  /** Per-pixel sincpt through the same instrument-frame direction, vs the frozen rigid pose. */
  function registration(abcorr: 'NONE' | 'LT' | 'LT+S') {
    const p = resolve(abcorr);
    const hit = ellipsoidHit(radii);
    let max = 0, maxPx = 0, checked = 0;
    for (let s = 32; s < 1024; s += 160) for (let l = 32; l < 1024; l += 160) {
      const camera = pixelToCameraDirection(NAC, s, l);
      const instrument = mat3Vec(quatToMat3(DETECTOR_TO_NAC), camera);
      const truth = spice.sincpt('ELLIPSOID', 'TITAN', et, 'IAU_TITAN', abcorr, 'CASSINI', 'CASSINI_ISS_NAC', instrument);
      const ray = pixelRayInTarget(p, s, l);
      const ours = hit(ray.originKm, ray.direction);
      expect(!!ours).toBe(truth.found);
      if (!ours || !truth.found) continue;
      max = Math.max(max, Math.hypot(ours[0] - truth.point[0], ours[1] - truth.point[1], ours[2] - truth.point[2]));
      const back = projectTargetPoint(p, truth.point)!;
      maxPx = Math.max(maxPx, Math.hypot(back.sample - s, back.line - l));
      checked++;
    }
    return { max, maxPx, checked, p };
  }

  it('geometric registration reproduces sincpt to well under a metre at every sampled pixel', () => {
    const { max, checked } = registration('NONE');
    expect(checked).toBeGreaterThan(20);
    expect(max).toBeLessThan(1e-4);
  });

  it('LT and LT+S are one rigid transform: sub-pixel against per-ray sincpt, and the wrong convention is not', () => {
    const lt = registration('LT'), lts = registration('LT+S');
    expect(lts.checked).toBeGreaterThan(20);
    expect(lts.p.pose.targetEpochEt).toBeLessThan(lts.p.pose.acquisitionEt);
    // Measured 0.044 px (LT) and 0.050 px (LT+S) at ~6 µrad/pixel. Ground
    // distance is reported, not bounded tightly: at grazing pixels near the
    // limb a sub-pixel angular error spreads over hundreds of metres.
    console.info(`Cassini NAC Titan rigid registration vs sincpt: LT ${lt.maxPx.toFixed(3)} px, LT+S ${lts.maxPx.toFixed(3)} px (${(lts.max * 1000).toFixed(0)} m max on the ground)`);
    expect(lt.maxPx).toBeLessThan(0.1);
    expect(lts.maxPx).toBeLessThan(0.1);
    // Mutation guard: a geometric pose registered against LT+S truth is many pixels out.
    const wrong = registration('NONE').p;
    const truth = spice.sincpt('ELLIPSOID', 'TITAN', et, 'IAU_TITAN', 'LT+S', 'CASSINI', 'CASSINI_ISS_NAC', [0, 0, 1]);
    const back = projectTargetPoint(wrong, truth.point)!;
    expect(Math.hypot(back.sample - 512, back.line - 512)).toBeGreaterThan(20 * lts.maxPx);
  });

  it('detector orientation matters: an identity mounting mirrors the image through the boresight', () => {
    const r = resolveSpiceAcquisitionPose(spice, { observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'CASSINI_ISS_NAC', et, abcorr: 'NONE' });
    if (r.status !== 'resolved') throw new Error(r.message);
    const identity = createImageProjection({ id: 'x', camera: NAC, pose: r.pose, provenance: 'observed' });
    const correct = resolve('NONE');
    const hit = ellipsoidHit(radii);
    const a = pixelRayInTarget(identity, 100, 100), b = pixelRayInTarget(correct, 924, 924);
    const pa = hit(a.originKm, a.direction)!, pb = hit(b.originKm, b.direction)!;
    expect(Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2])).toBeLessThan(1e-6);
  });

  it('missing kernels are an explicit unavailable state, never a fabricated pose', () => {
    const late = resolveSpiceAcquisitionPose(spice, { observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'CASSINI_ISS_NAC', et: et + 86400 * 365, abcorr: 'NONE' });
    expect(late.status).toBe('unavailable');
    const noFrame = resolveSpiceAcquisitionPose(spice, { observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'NO_SUCH_FRAME', et, abcorr: 'NONE' });
    expect(noFrame).toMatchObject({ status: 'unavailable', reason: 'missing-attitude' });
    expect(resolveSpiceAcquisitionPose(spice, { observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'CASSINI_ISS_NAC', et, abcorr: 'CN+S' as 'LT' }))
      .toMatchObject({ status: 'unavailable', reason: 'unsupported-correction' });
  });
});

describe('projection of an observation (#28) record', () => {
  const observation: Observation = {
    name: 'ISS NAC → Titan', target: 'Titan', coverage: { kind: 'sensor', sensor: 'ISS NAC' }, sensor: 'ISS NAC',
    groups: [
      { startEt: 100, endEt: 146, obsRate: 0, recordId: 'co-iss-n1', exposureEt: 123 },
      { startEt: 500, endEt: 510, obsRate: 0, recordId: 'planned-1' },
    ],
  };
  const pose = (et: number, target = 'TITAN'): AcquisitionPose => ({
    target, frame: 'IAU_TITAN', acquisitionEt: et, targetEpochEt: et, positionKm: [3000, 0, 0],
    cameraToTarget: lookAtCameraToTarget([3000, 0, 0], [0, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit',
  });

  it('takes identity, target, epoch and provenance from the record', () => {
    const p = imageProjectionForObservation({ observation, recordId: 'co-iss-n1', camera: CAMERA, pose: pose(123), productId: 'N1_2' });
    expect(p).toMatchObject({ id: 'ISS NAC → Titan#co-iss-n1', observation: 'ISS NAC → Titan', recordId: 'co-iss-n1', productId: 'N1_2', provenance: 'observed' });
    // Each image follows its own exposure's window, not the observation's span (gap included).
    expect(observationRecordWindow(observation, 'co-iss-n1')).toEqual({ startEt: 100, endEt: 146 });
    expect(observationRecordWindow(observation, 'planned-1')).toEqual({ startEt: 500, endEt: 510 });
    expect(() => observationRecordWindow(observation, 'nope')).toThrow(/no exposure/);
  });

  it('refuses a pose that describes a different acquisition than its record', () => {
    expect(() => imageProjectionForObservation({ observation, recordId: 'nope', camera: CAMERA, pose: pose(123) })).toThrow(/no exposure/);
    expect(() => imageProjectionForObservation({ observation, recordId: 'co-iss-n1', camera: CAMERA, pose: pose(200) })).toThrow(/shutter epoch/);
    // Inside the group's window but not its recorded shutter time: still a different acquisition.
    expect(() => imageProjectionForObservation({ observation, recordId: 'co-iss-n1', camera: CAMERA, pose: pose(130) })).toThrow(/shutter epoch/);
    expect(imageProjectionForObservation({ observation, recordId: 'co-iss-n1', camera: CAMERA, pose: pose(123.0005) }).pose.acquisitionEt).toBe(123.0005);
    // Without a recorded shutter time the window still applies.
    expect(() => imageProjectionForObservation({ observation, recordId: 'planned-1', camera: CAMERA, pose: pose(520), provenance: 'planned' })).toThrow(/outside exposure/);
    expect(() => imageProjectionForObservation({ observation, recordId: 'co-iss-n1', camera: CAMERA, pose: pose(123, 'ENCELADUS') })).toThrow(/target/);
    // Not a recorded exposure: provenance must be stated, never assumed observed.
    expect(() => imageProjectionForObservation({ observation, recordId: 'planned-1', camera: CAMERA, pose: pose(505) })).toThrow(/provenance/);
    expect(imageProjectionForObservation({ observation, recordId: 'planned-1', camera: CAMERA, pose: pose(505), provenance: 'planned' }).provenance).toBe('planned');
  });
});

describe('record-associated projection from declared or supplied acquisition geometry', () => {
  const camera = { widthPx: 512, heightPx: 512, focalLengthPx: [700, 700] as [number, number], principalPointPx: [256, 256] as [number, number], calibrationSource: 'synthetic' };
  const explicit = { source: 'explicit' as const, positionKm: [400, 0, 0] as const, cameraToTarget: [0.5, -0.5, -0.5, 0.5] as const };
  const observation: Observation = {
    name: 'Sim → Phoebe', target: 'Phoebe', coverage: { kind: 'disk', subObsLatLon: [0, 0], distanceKm: 400 },
    groups: [
      { startEt: 0, endEt: 120, obsRate: 0, recordId: 'sim-1', image: { url: 'a.png', productId: 'sim-1-img', camera, acquisition: explicit, provenance: 'simulated' } },
      { startEt: 200, endEt: 260, obsRate: 0, recordId: 'drone-1', exposureEt: 230,
        image: { url: 'b.png', camera, acquisition: { source: 'mission-state', observer: 'DRONE', cameraToObserver: [1, 0, 0, 0] } } },
      { startEt: 300, endEt: 310, obsRate: 0, recordId: 'nac-1', exposureEt: 305,
        image: { url: 'c.png', camera, acquisition: { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC' } } },
      { startEt: 400, endEt: 410, obsRate: 0, recordId: 'bare' },
    ],
  };

  it('resolves an explicit pose from the record alone, at the record epoch, with no SPICE', () => {
    const p = resolveObservationImageProjection({ observation, recordId: 'sim-1', frame: 'IAU_PHOEBE' }, {});
    expect(p).toMatchObject({ id: 'Sim → Phoebe#sim-1', productId: 'sim-1-img', provenance: 'simulated', camera: { focalLengthPx: [700, 700] } });
    expect(p.pose).toMatchObject({ target: 'Phoebe', frame: 'IAU_PHOEBE', acquisitionEt: 60, source: 'explicit', correction: 'NONE', positionKm: [400, 0, 0] });
    // Boresight (+Z) looks back at the body centre.
    const z = mat3Vec(quatToMat3(p.pose.cameraToTarget), [0, 0, 1]);
    expect(z[0]).toBeCloseTo(-1, 12);
  });

  it('resolves a MissionState acquisition at the recorded shutter epoch, observed by default', () => {
    const calls: { body: string; et: number; frame?: string }[] = [];
    const universe = { stateIn: (body: string, et: number, o: { frame?: string }) => {
      calls.push({ body, et, frame: o.frame });
      return { position: [0, 0, 500] as Vec3, attitude: [1, 0, 0, 0] as [number, number, number, number], availability: { position: { available: true }, attitude: { available: true } } };
    } };
    const p = resolveObservationImageProjection({ observation, recordId: 'drone-1', frame: 'IAU_PHOEBE' }, { universe });
    expect(calls).toEqual([{ body: 'DRONE', et: 230, frame: 'IAU_PHOEBE' }]);
    expect(p).toMatchObject({ provenance: 'observed', pose: { source: 'mission-state', acquisitionEt: 230, positionKm: [0, 0, 500] } });
    // Unavailable state is an error, never a substituted pose.
    const none = { stateIn: () => ({ position: null, attitude: null, availability: { position: { available: false, message: 'no telemetry' } } }) };
    expect(() => resolveObservationImageProjection({ observation, recordId: 'drone-1', frame: 'IAU_PHOEBE' }, { universe: none })).toThrow(/no telemetry/);
  });

  it('refuses a SPICE acquisition without an engine instead of fabricating one', () => {
    expect(() => resolveObservationImageProjection({ observation, recordId: 'nac-1', frame: 'IAU_PHOEBE' }, { universe: null })).toThrow(/no SPICE engine/);
  });

  it('takes supplied geometry for an exposure that declares none, and still needs its provenance', () => {
    const req = { observation, recordId: 'bare', frame: 'IAU_PHOEBE', camera: CAMERA, acquisition: explicit };
    expect(() => resolveObservationImageProjection({ observation, recordId: 'bare', frame: 'IAU_PHOEBE' }, {})).toThrow(/declares no image product/);
    expect(() => resolveObservationImageProjection(req, {})).toThrow(/provenance/);
    expect(resolveObservationImageProjection({ ...req, provenance: 'planned' }, {})).toMatchObject({ provenance: 'planned', pose: { acquisitionEt: 405 } });
  });
});

describe('explicit poses keep their declared frame, convention and epochs', () => {
  // The generated Bennu PolyCam records (scripts/generate-bennu-polycam-fixtures.mjs): LT+S poses from SPICE,
  // declared as explicit body-fixed poses with their frame, target epoch and derivation.
  const catalog = JSON.parse(readFileSync(new URL('../../../../apps/viewer/test-catalogs/bennu-observations.json', import.meta.url), 'utf8'));
  const item = catalog.items.find((i: { name: string }) => i.name === 'OCAMS PolyCam → Bennu');
  const observation = observationFromCosmographia(item.name, item.center, item.geometry, catalogTimeParser());
  const group = observation.groups[1];
  const declared = group.image!.acquisition as Extract<ObservationAcquisitionGeometry, { source: 'explicit' }>;
  const resolve = (acquisition: ObservationAcquisitionGeometry, frame = 'IAU_BENNU') =>
    resolveObservationImageProjection({ observation, recordId: group.recordId!, frame, acquisition }, {});

  it('round-trips the generated LT+S pose with its target epoch and derivation', () => {
    const p = resolveObservationImageProjection({ observation, recordId: group.recordId!, frame: 'IAU_BENNU' }, {});
    expect(p.pose).toMatchObject({ frame: 'IAU_BENNU', correction: 'LT+S', source: 'explicit', acquisitionEt: group.exposureEt, positionKm: declared.positionKm });
    expect(p.pose.derivation).toMatch(/LT\+S.*ORX_OCAMS_POLYCAM aperture/);
    // Target epoch = shutter − light time of the 3.7 km range (~12.4 µs), not the shutter epoch.
    expect((p.pose.acquisitionEt - p.pose.targetEpochEt) * 1e6).toBeCloseTo(Math.hypot(...declared.positionKm) / 299792.458 * 1e6, 0); // ET doubles near 6e8 s resolve ~0.1 µs
    expect(p.pose.targetEpochEt).toBe(declared.targetEpochEt);
  });

  it('refuses a pose declared in another frame instead of reinterpreting it', () => {
    expect(() => resolve(declared, 'IAU_EARTH')).toThrow(/is in IAU_BENNU.*not transformed/);
    expect(resolve(declared, 'iau_bennu').pose.frame).toBe('iau_bennu');
  });

  it('refuses a target epoch that does not match the convention', () => {
    const { targetEpochEt: _omit, ...noEpoch } = declared;
    expect(() => resolve(noEpoch)).toThrow(/needs its targetEpoch/);
    expect(() => resolve({ ...declared, targetEpochEt: group.exposureEt! })).toThrow(/light time/);
    expect(() => resolve({ ...declared, targetEpochEt: declared.targetEpochEt! - 1 })).toThrow(/light time/);
    expect(() => resolve({ ...declared, correction: 'NONE' })).toThrow(/geometric \(NONE\) pose declares target epoch/);
    // Undeclared convention: geometric, target epoch = shutter epoch.
    const { correction: _c, targetEpochEt: _t, derivation: _d, ...bare } = declared;
    expect(resolve(bare).pose).toMatchObject({ correction: 'NONE', targetEpochEt: group.exposureEt });
  });

  it('parses and validates the declaration', () => {
    const geometry = (acquisition: Record<string, unknown>) => ({ ...item.geometry, groups: [{ ...item.geometry.groups[0], image: { ...item.geometry.groups[0].image, acquisition } }] });
    const a = item.geometry.groups[0].image.acquisition;
    expect(() => observationFromCosmographia('x', 'Bennu', geometry({ ...a, correction: 'CN' }), catalogTimeParser())).toThrow(/correction must be NONE, LT or LT\+S/);
    expect(() => observationFromCosmographia('x', 'Bennu', geometry({ ...a, targetEpoch: 'soon' }), catalogTimeParser())).toThrow(/targetEpoch "soon" is not a readable time/);
    expect(() => observationFromCosmographia('x', 'Bennu', geometry({ ...a, frame: '' }), catalogTimeParser())).toThrow(/frame must name/);
  });
});
