/**
 * Acquisition-time image projection (issue #150): the descriptor that registers
 * one historical camera image to a target's body-fixed surface, and the pure
 * pixel ↔ ray arithmetic every consumer (CPU control-point checks, the GPU
 * projector) shares. No Three.js, no I/O, no SPICE dependency.
 *
 * Two clocks, never mixed:
 *
 *  - **Acquisition epoch** (`pose.acquisitionEt`, and the target-frame epoch
 *    `pose.targetEpochEt`) governs *where* the image lands. It is frozen when
 *    the projection is created and never re-evaluated as playback advances.
 *  - **Simulation clock** governs only *whether* the historical image is shown
 *    (a renderer's display window), never its placement.
 *
 * Camera model: a short-exposure framing camera, optionally with radial
 * distortion. An IK `getfov` frustum is not a calibration; a camera
 * built from one must say so in `calibration.source`.
 *
 * Axes and pixels:
 *
 *  - Camera frame: +Z the boresight (out of the lens), +X toward increasing
 *    sample (image right), +Y toward increasing line (image down).
 *  - Continuous pixel coordinates `(sample, line)`: `(0, 0)` is the outer
 *    corner of the top-left pixel and pixel centres are at `+0.5`.
 *    For a pinhole, `sample = cx + fx · x/z`, `line = cy + fy · y/z`.
 *  - Pose: `positionKm` is the optical centre in the target's body-fixed frame
 *    (km) at `targetEpochEt`; `cameraToTarget` is the scalar-first unit
 *    quaternion taking camera-frame vector coordinates to target-frame
 *    coordinates (v_target = q ⊗ v_camera ⊗ q*).
 *
 * Correction convention: `NONE` is purely geometric (both epochs equal).
 * `LT`/`LT+S` place the whole image with **one rigid transform** evaluated for
 * the target centre (target epoch = acquisition − one-way light time, apparent
 * direction for `+S`). That is not an exact per-pixel corrected solution; the
 * difference is bounded by the change of light time across the target and is
 * measured against per-ray `sincpt`, never assumed.
 */
import type { AberrationCorrection, RotationMatrix, Vec3 } from '../spice-injection.js';
import type { Quaternion } from '../rotations/RotationModel.js';
import { mat3Mul, mat3ToQuat, mat3Transpose, mat3Vec, quatToMat3 } from '../frames/mat3.js';
import { ObservationError, type Observation, type ObservationAcquisitionGeometry, type ObservationGroup, type ObservationImageCamera } from './Observation.js';

/** A calibrated short-exposure camera with a pinhole or radial optical model. */
export interface PinholeCamera {
  readonly kind: 'pinhole';
  readonly widthPx: number;
  readonly heightPx: number;
  /** Focal length in pixels along sample and line. */
  readonly focalLengthPx: readonly [number, number];
  /** Principal point, continuous pixel coordinates. */
  readonly principalPointPx: readonly [number, number];
  /** Distorted → ideal scale is 1 + k1 r², with r in normalized focal coordinates. */
  readonly radialK1?: number;
  /** Where the intrinsics come from (a calibration report, an IK with its caveats, a synthetic fixture). */
  readonly calibration?: { readonly source: string; readonly note?: string };
}

/** How a pose was obtained. A resolved target-fixed pose needs no kernels. */
export type AcquisitionPoseSource = 'spice' | 'mission-state' | 'explicit';
/** The registration convention used for the frozen rigid transform. */
export type AcquisitionCorrection = 'NONE' | 'LT' | 'LT+S';
/** What the image is. Planned or simulated captures are never presented as observed. */
export type AcquisitionProvenance = 'observed' | 'planned' | 'simulated';

/** Frozen acquisition geometry in the target's body-fixed frame. Times are ET (TDB seconds past J2000). */
export interface AcquisitionPose {
  /** Observed body, as the Universe names it. */
  readonly target: string;
  /** Target body-fixed frame (`IAU_MARS`, `67P/C-G_CK`). */
  readonly frame: string;
  /** Observer (shutter) epoch. */
  readonly acquisitionEt: number;
  /** Epoch at which the target frame is evaluated; equals `acquisitionEt` for `NONE`. */
  readonly targetEpochEt: number;
  /** Camera optical centre in `frame`, km. */
  readonly positionKm: Vec3;
  /** Scalar-first unit quaternion, camera frame → target frame. */
  readonly cameraToTarget: Quaternion;
  readonly correction: AcquisitionCorrection;
  readonly source: AcquisitionPoseSource;
  /** How an `explicit` pose was derived (e.g. the SPICE products and convention), as declared. */
  readonly derivation?: string;
}

export interface ImageProjectionInput {
  /** Stable id, unique within whatever holds the projections. */
  readonly id: string;
  readonly camera: PinholeCamera;
  readonly pose: AcquisitionPose;
  readonly provenance: AcquisitionProvenance;
  /** Optional link back to an observation (#28) record and product. */
  readonly observation?: string;
  readonly recordId?: string;
  readonly productId?: string;
}

/** A validated, frozen projection. Immutable: a corrected record is a new projection. */
export interface ImageProjection extends ImageProjectionInput {
  /** Row-major camera → target rotation, derived from `pose.cameraToTarget`. */
  readonly cameraToTargetMatrix: RotationMatrix;
}

export class ImageProjectionError extends Error {
  constructor(message: string, readonly reason: 'invalid-calibration' | 'invalid-geometry') {
    super(message);
    this.name = 'ImageProjectionError';
  }
}

/** The largest image dimension accepted, in pixels: one WebGL texture. */
export const MAX_PROJECTION_IMAGE_PX = 16384;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) freezeDeep(v);
    Object.freeze(value);
  }
  return value;
}

/** Problems with a camera, empty when it is usable. */
export function pinholeCameraProblems(camera: PinholeCamera | undefined | null): string[] {
  if (!camera) return ['no camera model'];
  const problems: string[] = [];
  if (camera.kind !== 'pinhole') problems.push(`camera kind ${JSON.stringify((camera as { kind?: unknown }).kind)} is not supported`);
  for (const k of ['widthPx', 'heightPx'] as const) {
    const v = camera[k];
    if (!Number.isInteger(v) || v < 1 || v > MAX_PROJECTION_IMAGE_PX) problems.push(`${k} must be a whole number from 1 to ${MAX_PROJECTION_IMAGE_PX}`);
  }
  const f = camera.focalLengthPx;
  if (!Array.isArray(f) || f.length !== 2 || !f.every(v => finite(v) && v > 0)) problems.push('focalLengthPx must be two positive finite numbers');
  const c = camera.principalPointPx;
  if (!Array.isArray(c) || c.length !== 2 || !c.every(finite)) problems.push('principalPointPx must be two finite numbers');
  if (camera.radialK1 !== undefined && (!finite(camera.radialK1) || camera.radialK1 < 0 ||
    (!problems.length && Math.max(...rectilinearPaddingPx(camera).map((p, i) =>
      p / (i === 0 ? camera.widthPx : camera.heightPx))) > 0.1))) {
    problems.push('radialK1 must be finite, nonnegative and within the supported detector expansion (10%)');
  }
  return problems;
}

/** Problems with a pose, empty when it is usable. */
export function acquisitionPoseProblems(pose: AcquisitionPose | undefined | null): string[] {
  if (!pose) return ['no acquisition pose'];
  const problems: string[] = [];
  if (typeof pose.target !== 'string' || !pose.target) problems.push('pose.target must name the observed body');
  if (typeof pose.frame !== 'string' || !pose.frame) problems.push('pose.frame must name the target body-fixed frame');
  if (!finite(pose.acquisitionEt)) problems.push('pose.acquisitionEt must be a finite ET');
  if (!finite(pose.targetEpochEt)) problems.push('pose.targetEpochEt must be a finite ET');
  if (!['NONE', 'LT', 'LT+S'].includes(pose.correction)) problems.push('pose.correction must be NONE, LT or LT+S');
  else if (pose.correction === 'NONE' && finite(pose.acquisitionEt) && pose.targetEpochEt !== pose.acquisitionEt) {
    problems.push('a geometric (NONE) pose evaluates the target frame at the acquisition epoch');
  }
  if (!['spice', 'mission-state', 'explicit'].includes(pose.source)) problems.push('pose.source must be spice, mission-state or explicit');
  if (!Array.isArray(pose.positionKm) || pose.positionKm.length !== 3 || !pose.positionKm.every(finite)) problems.push('pose.positionKm must be three finite km');
  const q = pose.cameraToTarget;
  if (!Array.isArray(q) || q.length !== 4 || !q.every(finite)) problems.push('pose.cameraToTarget must be a scalar-first quaternion [w, x, y, z]');
  else if (Math.abs(Math.hypot(...q) - 1) > 1e-6) problems.push('pose.cameraToTarget must be a unit quaternion (|q| = 1 within 1e-6)');
  return problems;
}

/**
 * Validate and freeze a projection. Throws `ImageProjectionError` with
 * `reason` `invalid-calibration` or `invalid-geometry`; a caller that wants a
 * status instead of an exception checks the two `…Problems` functions.
 */
export function createImageProjection(input: ImageProjectionInput): ImageProjection {
  if (typeof input?.id !== 'string' || !input.id) throw new ImageProjectionError('projection id must be a non-empty string', 'invalid-geometry');
  const cameraProblems = pinholeCameraProblems(input.camera);
  if (cameraProblems.length) throw new ImageProjectionError(`projection "${input.id}": ${cameraProblems.join('; ')}`, 'invalid-calibration');
  const poseProblems = acquisitionPoseProblems(input.pose);
  if (poseProblems.length) throw new ImageProjectionError(`projection "${input.id}": ${poseProblems.join('; ')}`, 'invalid-geometry');
  if (!['observed', 'planned', 'simulated'].includes(input.provenance)) {
    throw new ImageProjectionError(`projection "${input.id}": provenance must be observed, planned or simulated`, 'invalid-geometry');
  }
  const q = input.pose.cameraToTarget;
  const n = Math.hypot(...q);
  const unit: Quaternion = [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
  const copy = structuredClone({ ...input, pose: { ...input.pose, cameraToTarget: unit } }) as ImageProjectionInput;
  return freezeDeep({ ...copy, cameraToTargetMatrix: quatToMat3(unit) });
}

/** Camera-frame direction (not normalised, z = 1) through a continuous pixel coordinate. */
export function pixelToCameraDirection(camera: PinholeCamera, sample: number, line: number): Vec3 {
  const x = (sample - camera.principalPointPx[0]) / camera.focalLengthPx[0];
  const y = (line - camera.principalPointPx[1]) / camera.focalLengthPx[1];
  const scale = camera.radialK1 ? 1 + camera.radialK1 * (x * x + y * y) : 1;
  return [x * scale, y * scale, 1];
}

/** Continuous pixel coordinate of a camera-frame direction; null when it points behind the camera. */
export function cameraDirectionToPixel(camera: PinholeCamera, d: Vec3): [number, number] | null {
  if (!(d[2] > 0)) return null;
  const x = d[0] / d[2], y = d[1] / d[2];
  let scale = 1;
  if (camera.radialK1) {
    const a = camera.radialK1 * (x * x + y * y);
    if (!Number.isFinite(a)) return null;
    // Solve scale + a·scale³ = 1 on its unique positive branch.
    scale = Math.min(1, Math.cbrt(1 / a));
    for (let i = 0; i < 5; i++) {
      const aScaleSq = a * scale * scale;
      scale -= (scale * (1 + aScaleSq) - 1) / (1 + 3 * aScaleSq);
    }
  }
  return [
    camera.principalPointPx[0] + camera.focalLengthPx[0] * x * scale,
    camera.principalPointPx[1] + camera.focalLengthPx[1] * y * scale,
  ];
}

/** Per-axis padding to fit the curved detector boundary in a rectilinear frustum. */
export function rectilinearPaddingPx(camera: PinholeCamera): [number, number] {
  if (!camera.radialK1) return [0, 0];
  const [cx, cy] = camera.principalPointPx;
  const [fx, fy] = camera.focalLengthPx;
  const x = Math.max(Math.abs(cx), Math.abs(camera.widthPx - cx));
  const y = Math.max(Math.abs(cy), Math.abs(camera.heightPx - cy));
  const expansion = camera.radialK1 * ((x / fx) ** 2 + (y / fy) ** 2);
  return [x * expansion, y * expansion];
}

/** Whether a continuous pixel coordinate lies on the detector. */
export function pixelOnDetector(camera: PinholeCamera, sample: number, line: number): boolean {
  return sample >= 0 && line >= 0 && sample <= camera.widthPx && line <= camera.heightPx;
}

/** Body-fixed ray (unit direction) through a pixel, from the frozen optical centre. */
export function pixelRayInTarget(projection: ImageProjection, sample: number, line: number): { originKm: Vec3; direction: Vec3 } {
  const d = mat3Vec(projection.cameraToTargetMatrix, pixelToCameraDirection(projection.camera, sample, line));
  const len = Math.hypot(...d);
  return { originKm: [...projection.pose.positionKm] as Vec3, direction: [d[0] / len, d[1] / len, d[2] / len] };
}

/**
 * A target body-fixed point → continuous pixel coordinate and its depth along
 * the boresight (km). Null when the point is behind the camera. Says nothing
 * about occlusion: that is a surface query (CPU) or a depth map (GPU).
 */
export function projectTargetPoint(projection: ImageProjection, pointKm: Vec3): { sample: number; line: number; depthKm: number; onDetector: boolean } | null {
  const p = projection.pose.positionKm;
  const c = mat3Vec(mat3Transpose(projection.cameraToTargetMatrix), [pointKm[0] - p[0], pointKm[1] - p[1], pointKm[2] - p[2]]);
  const pixel = cameraDirectionToPixel(projection.camera, c);
  if (!pixel) return null;
  return { sample: pixel[0], line: pixel[1], depthKm: c[2], onDetector: pixelOnDetector(projection.camera, pixel[0], pixel[1]) };
}

/** Scalar-first quaternion product a ⊗ b (apply b, then a). */
export function quatMultiply(a: Quaternion, b: Quaternion): Quaternion {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

export const quatConjugate = (q: Quaternion): Quaternion => [q[0], -q[1], -q[2], -q[3]];

/**
 * Camera → target quaternion for a camera at `positionKm` aimed at
 * `lookAtKm`, with image-up (−line) as close as possible to `upKm`. A
 * convenience for synthetic and host-supplied poses; real acquisitions come
 * from a resolver or a mission's own pointing record.
 */
export function lookAtCameraToTarget(positionKm: Vec3, lookAtKm: Vec3, upKm: Vec3): Quaternion {
  const z = unit3([lookAtKm[0] - positionKm[0], lookAtKm[1] - positionKm[1], lookAtKm[2] - positionKm[2]]);
  // Image +Y is down: the line axis is opposite the requested up, projected off the boresight.
  const upDot = upKm[0] * z[0] + upKm[1] * z[1] + upKm[2] * z[2];
  const y = unit3([-(upKm[0] - upDot * z[0]), -(upKm[1] - upDot * z[1]), -(upKm[2] - upDot * z[2])]);
  const x: Vec3 = [y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0]];
  // Columns are the camera axes expressed in the target frame.
  return mat3ToQuat([x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]]);
}

function unit3(v: Vec3): Vec3 {
  const n = Math.hypot(...v);
  if (!(n > 0) || !Number.isFinite(n)) throw new ImageProjectionError('degenerate camera direction', 'invalid-geometry');
  return [v[0] / n, v[1] / n, v[2] / n];
}

// ── Pose resolution ──────────────────────────────────────────────────────────

export type PoseUnavailableReason = 'missing-geometry' | 'missing-attitude' | 'missing-frame' | 'unsupported-correction';
export type PoseResolution =
  | { readonly status: 'resolved'; readonly pose: AcquisitionPose }
  | { readonly status: 'unavailable'; readonly reason: PoseUnavailableReason; readonly message: string };

/** The CSPICE a SPICE-backed acquisition needs: no FOV, no surface routine. */
export interface SpicePoseProvider {
  spkpos(target: string, et: number, frame: string, abcorr: AberrationCorrection, observer: string): { position: Vec3; lightTime: number };
  pxform(from: string, to: string, et: number): RotationMatrix;
}

export interface SpicePoseRequest {
  /** Observer (spacecraft) as SPICE names it. */
  observer: string;
  /** Target as SPICE names it (and as `pose.target` will). */
  target: string;
  /** Target body-fixed frame. */
  fixref: string;
  /** Instrument (or spacecraft) frame the camera is mounted in. */
  instrumentFrame: string;
  /** Shutter epoch, ET. */
  et: number;
  /** Registration convention, explicit at every call site. */
  abcorr: AcquisitionCorrection;
  /** Camera → instrument frame (detector axes vs the IK frame). Identity when they coincide. */
  cameraToInstrument?: Quaternion;
}

/**
 * Freeze a SPICE-backed acquisition into a target-fixed pose. Evaluated once,
 * at the acquisition epoch, never per vertex or per frame.
 *
 *   observer→target = spkpos(target, et, J2000, LT or NONE, observer)
 *   targetEpoch     = et − lt                         (et for NONE)
 *   position        = pxform(J2000, fixref, targetEpoch) · −observer→target
 *   camera→target   = pxform(J2000, fixref, targetEpoch) · A · pxform(instrument, J2000, et) · mounting
 *
 * which is `pxfrm2`'s mixed-epoch rotation. `A` is identity except for
 * `LT+S`, where it is the one rotation taking the target centre's apparent
 * (`LT+S`) direction to its light-time (`LT`) direction: per-ray aberration
 * and light-time differences across the scene are not modelled, and are
 * measured against `sincpt` in the tests. Missing kernels surface as an
 * explicit `unavailable` result with SPICE's own message.
 */
export function resolveSpiceAcquisitionPose(spice: SpicePoseProvider, req: SpicePoseRequest): PoseResolution {
  if (!['NONE', 'LT', 'LT+S'].includes(req.abcorr)) {
    return { status: 'unavailable', reason: 'unsupported-correction', message: `Correction ${req.abcorr} is not a supported registration convention (NONE, LT, LT+S).` };
  }
  let toTarget: { position: Vec3; lightTime: number };
  try {
    toTarget = spice.spkpos(req.target, req.et, 'J2000', req.abcorr, req.observer);
  } catch (err) {
    return { status: 'unavailable', reason: 'missing-geometry', message: `Observer/target ephemeris unavailable: ${errorMessage(err)}` };
  }
  const targetEpochEt = req.abcorr === 'NONE' ? req.et : req.et - toTarget.lightTime;
  let inertialToFixed: RotationMatrix;
  try {
    inertialToFixed = spice.pxform('J2000', req.fixref, targetEpochEt);
  } catch (err) {
    return { status: 'unavailable', reason: 'missing-frame', message: `Target frame ${req.fixref} unavailable: ${errorMessage(err)}` };
  }
  let instrumentToInertial: RotationMatrix;
  try {
    instrumentToInertial = spice.pxform(req.instrumentFrame, 'J2000', req.et);
  } catch (err) {
    return { status: 'unavailable', reason: 'missing-attitude', message: `Instrument pointing (${req.instrumentFrame}) unavailable: ${errorMessage(err)}` };
  }
  const mounting = req.cameraToInstrument ? quatToMat3(req.cameraToInstrument) : null;
  let cameraToInertial = instrumentToInertial;
  let observerToTarget = toTarget.position;
  if (req.abcorr === 'LT+S') {
    // Pixel rays are apparent directions. Place the camera at the light-time
    // (true) position and turn every ray by the one stellar-aberration rotation
    // that takes the target centre's apparent direction to its true direction.
    let lt: Vec3;
    try {
      lt = spice.spkpos(req.target, req.et, 'J2000', 'LT', req.observer).position;
    } catch (err) {
      return { status: 'unavailable', reason: 'missing-geometry', message: `Observer/target ephemeris unavailable: ${errorMessage(err)}` };
    }
    cameraToInertial = mat3Mul(rotationBetween(toTarget.position, lt), instrumentToInertial);
    observerToTarget = lt;
  }
  let cameraToTarget = mat3Mul(inertialToFixed, cameraToInertial);
  if (mounting) cameraToTarget = mat3Mul(cameraToTarget, mounting);
  const p = mat3Vec(inertialToFixed, observerToTarget);
  const positionKm: Vec3 = [-p[0], -p[1], -p[2]];
  if (![...positionKm, ...cameraToTarget].every(Number.isFinite)) {
    return { status: 'unavailable', reason: 'missing-geometry', message: 'SPICE returned non-finite acquisition geometry.' };
  }
  return {
    status: 'resolved',
    pose: {
      target: req.target, frame: req.fixref, acquisitionEt: req.et, targetEpochEt, positionKm,
      cameraToTarget: mat3ToQuat(cameraToTarget), correction: req.abcorr, source: 'spice',
    },
  };
}

/** The part of `Universe` the mission-state resolver reads. */
export interface UniverseStateSource {
  stateIn(bodyName: string, et: number, opts: { frame?: string; center?: string }): {
    position: Vec3 | null;
    attitude: Quaternion | null;
    availability: { position: { available: boolean; message?: string }; attitude?: { available: boolean; message?: string } };
  };
}

export interface MissionStatePoseRequest {
  /** The observing entity (spacecraft, rover, drone) as the Universe names it. */
  observer: string;
  target: string;
  /** Target body-fixed frame. */
  frame: string;
  et: number;
  /** Camera → observer-body frame (the instrument mounting). */
  cameraToObserver: Quaternion;
}

/**
 * Freeze an acquisition from the Universe's own state resolution — SPICE or
 * external MissionState (#305) alike — so a telemetry-driven or simulated
 * observer needs no second transform engine. Geometric (`NONE`) only: the
 * Universe has no light-time model. Unavailable position or attitude is
 * reported, never replaced by the present-day pose.
 */
export function resolveMissionStateAcquisitionPose(universe: UniverseStateSource, req: MissionStatePoseRequest): PoseResolution {
  let state: ReturnType<UniverseStateSource['stateIn']>;
  try {
    state = universe.stateIn(req.observer, req.et, { frame: req.frame, center: req.target });
  } catch (err) {
    return { status: 'unavailable', reason: 'missing-geometry', message: errorMessage(err) };
  }
  if (!state.position) {
    return { status: 'unavailable', reason: 'missing-geometry', message: state.availability.position.message ?? `${req.observer}'s position relative to ${req.target} is unavailable at the acquisition epoch.` };
  }
  if (!state.attitude) {
    return { status: 'unavailable', reason: 'missing-attitude', message: state.availability.attitude?.message ?? `${req.observer} has no attitude at the acquisition epoch.` };
  }
  // stateIn's attitude takes frame vectors to body vectors; invert for body → frame.
  const cameraToTarget = quatMultiply(quatConjugate(state.attitude), req.cameraToObserver);
  return {
    status: 'resolved',
    pose: {
      target: req.target, frame: req.frame, acquisitionEt: req.et, targetEpochEt: req.et,
      positionKm: [...state.position] as Vec3, cameraToTarget, correction: 'NONE', source: 'mission-state',
    },
  };
}

/** The smallest rotation taking direction `from` to direction `to` (Rodrigues). */
function rotationBetween(from: Vec3, to: Vec3): RotationMatrix {
  const a = unit3(from), b = unit3(to);
  const v: Vec3 = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k = 1 / (1 + c);
  return [
    1 - k * (v[1] * v[1] + v[2] * v[2]), k * v[0] * v[1] - v[2], k * v[0] * v[2] + v[1],
    k * v[0] * v[1] + v[2], 1 - k * (v[0] * v[0] + v[2] * v[2]), k * v[1] * v[2] - v[0],
    k * v[0] * v[2] - v[1], k * v[1] * v[2] + v[0], 1 - k * (v[0] * v[0] + v[1] * v[1]),
  ];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Registration checks ──────────────────────────────────────────────────────

export interface ControlPoint {
  readonly id: string;
  readonly sample: number;
  readonly line: number;
  /** Independently known body-fixed position, km. */
  readonly expectedKm: Vec3;
}

export interface ControlPointResidual {
  readonly id: string;
  /** Surface intercept of the pixel ray, km; null when the ray misses. */
  readonly interceptKm: Vec3 | null;
  /** Distance from the intercept to the expected point, km; null on a miss. */
  readonly errorKm: number | null;
  /** Reprojection of the expected point, pixels; null when behind the camera. */
  readonly reprojectionErrorPx: number | null;
}

/**
 * Registration error at control points: each pixel ray is cast through the
 * caller's surface (ellipsoid, DSK, resident terrain — any nearest-hit
 * intersector) and compared with the independently known point, and each
 * known point is reprojected into the image. This is the scientific check;
 * GPU appearance is tested separately.
 */
export function controlPointResiduals(
  projection: ImageProjection,
  points: readonly ControlPoint[],
  intersect: (originKm: Vec3, direction: Vec3) => Vec3 | null,
): ControlPointResidual[] {
  return points.map((cp) => {
    const ray = pixelRayInTarget(projection, cp.sample, cp.line);
    const interceptKm = intersect(ray.originKm, ray.direction);
    const errorKm = interceptKm ? Math.hypot(interceptKm[0] - cp.expectedKm[0], interceptKm[1] - cp.expectedKm[1], interceptKm[2] - cp.expectedKm[2]) : null;
    const back = projectTargetPoint(projection, cp.expectedKm);
    const reprojectionErrorPx = back ? Math.hypot(back.sample - cp.sample, back.line - cp.line) : null;
    return { id: cp.id, interceptKm, errorKm, reprojectionErrorPx };
  });
}

// ── Association with observation (#28) records ───────────────────────────────

/**
 * The record a projected image belongs to. The observation (#28) stays the one
 * source of truth for acquisition identity, target, exposure time and
 * provenance; a projection adds only what the record cannot hold — the
 * calibrated camera and the frozen pose — and a product reference.
 */
export interface ObservationImageRequest {
  readonly observation: Observation;
  /** The record's exposure: `ObservationGroup.recordId`. */
  readonly recordId: string;
  readonly camera: PinholeCamera;
  readonly pose: AcquisitionPose;
  /** The image product (an archive product ID); identity of the pixels, not of the acquisition. */
  readonly productId?: string;
  /** Defaults to `observed` for a recorded exposure (a group with `exposureEt`); required otherwise. */
  readonly provenance?: AcquisitionProvenance;
}

/** The exposure group of an observation record, or an `ObservationError`. */
export function observationExposure(observation: Observation, recordId: string): ObservationGroup {
  const group = observation.groups.find(g => g.recordId === recordId);
  if (!group) throw new ObservationError(`Observation "${observation.name}" has no exposure ${JSON.stringify(recordId)}`);
  return group;
}

/** The framing camera an observation's declared image product describes. */
export function observationImageCamera(c: ObservationImageCamera): PinholeCamera {
  return { kind: 'pinhole', widthPx: c.widthPx, heightPx: c.heightPx, focalLengthPx: [c.focalLengthPx[0], c.focalLengthPx[1]],
    principalPointPx: [c.principalPointPx[0], c.principalPointPx[1]],
    ...(c.radialK1 === undefined ? {} : { radialK1: c.radialK1 }), calibration: { source: c.calibrationSource } };
}

/** How far (s) a pose epoch may differ from the record's shutter epoch or window. */
export const OBSERVATION_EPOCH_TOLERANCE_S = 1e-3;

/** Stable projection id for a record's exposure: `<observation>#<recordId>`. */
export const observationProjectionId = (observation: string, recordId: string) => `${observation}#${recordId}`;

/**
 * Build the projection of one exposure of an observation record. Identity,
 * target and epoch come from the record; the pose must agree with them (same
 * target, acquisition at the recorded shutter epoch when there is one, else
 * inside the exposure group's window, within 1 ms), so a
 * projection cannot silently describe a different acquisition than its record.
 */
export function imageProjectionForObservation(request: ObservationImageRequest): ImageProjection {
  const { observation, recordId, camera, pose } = request;
  const group = observationExposure(observation, recordId);
  if (pose.target.toUpperCase() !== observation.target.toUpperCase()) {
    throw new ImageProjectionError(`Pose target ${pose.target} is not the record's target ${observation.target}`, 'invalid-geometry');
  }
  const slack = OBSERVATION_EPOCH_TOLERANCE_S;
  if (group.exposureEt !== undefined) {
    // A recorded shutter time is the acquisition: the pose must be that epoch, not merely inside the group.
    if (Math.abs(pose.acquisitionEt - group.exposureEt) > slack) {
      throw new ImageProjectionError(`Pose epoch ${pose.acquisitionEt} is not exposure ${recordId}'s recorded shutter epoch ${group.exposureEt} (±${slack} s)`, 'invalid-geometry');
    }
  } else if (pose.acquisitionEt < group.startEt - slack || pose.acquisitionEt > group.endEt + slack) {
    throw new ImageProjectionError(`Pose epoch ${pose.acquisitionEt} is outside exposure ${recordId} [${group.startEt}, ${group.endEt}]`, 'invalid-geometry');
  }
  const provenance = request.provenance ?? (group.exposureEt !== undefined ? 'observed' : undefined);
  if (!provenance) throw new ImageProjectionError(`Exposure ${recordId} is not a recorded exposure; give its provenance`, 'invalid-geometry');
  return createImageProjection({
    id: observationProjectionId(observation.name, recordId), camera, pose, provenance,
    observation: observation.name, recordId, ...(request.productId ? { productId: request.productId } : {}),
  });
}

/**
 * A record-associated projection request: the exposure, plus whatever its data does not declare.
 * Each of `camera`, `acquisition`, `productId` and `provenance` defaults to the exposure's declared
 * image product (`ObservationGroup.image`).
 */
export interface ObservationAcquisitionRequest {
  readonly observation: Observation;
  readonly recordId: string;
  readonly camera?: PinholeCamera;
  readonly acquisition?: ObservationAcquisitionGeometry;
  readonly productId?: string;
  readonly provenance?: AcquisitionProvenance;
  /** The target's body-fixed frame name (the pose's frame). */
  readonly frame: string;
}

/** Where the pose of each acquisition source comes from. SPICE is needed only for a `spice` acquisition. */
export interface ObservationAcquisitionSources {
  readonly spice?: SpicePoseProvider | null;
  readonly universe?: UniverseStateSource | null;
}

/**
 * Resolve a record-associated projection from one of three acquisition sources, all at the record's
 * shutter epoch: SPICE (observer + instrument frame, aberration-corrected), MissionState (an observer
 * entity's own state and attitude composed with the camera mounting, geometric), or an explicit pose in
 * the target's body-fixed frame. Nothing is fabricated: a SPICE acquisition without an engine, or an
 * unavailable state, is an error, and a non-recorded exposure needs its provenance stated or declared.
 */
export function resolveObservationImageProjection(request: ObservationAcquisitionRequest, sources: ObservationAcquisitionSources): ImageProjection {
  const { observation, recordId, frame } = request;
  const group = observationExposure(observation, recordId);
  const declared = group.image;
  const camera = request.camera ?? (declared ? observationImageCamera(declared.camera) : undefined);
  const acquisition = request.acquisition ?? declared?.acquisition;
  if (!camera || !acquisition) {
    throw new ImageProjectionError(`Exposure ${recordId} of "${observation.name}" declares no image product; give its camera and acquisition`, 'invalid-calibration');
  }
  const et = observationShutterEt(group);
  let resolved: PoseResolution;
  if (acquisition.source === 'spice') {
    if (!sources.spice) throw new ImageProjectionError('This acquisition is resolved through SPICE, and no SPICE engine is loaded', 'invalid-geometry');
    resolved = resolveSpiceAcquisitionPose(sources.spice, {
      observer: acquisition.observer, target: observation.target.toUpperCase(), fixref: frame, instrumentFrame: acquisition.instrumentFrame,
      et, abcorr: acquisition.abcorr ?? 'LT+S', cameraToInstrument: acquisition.cameraToInstrument && [...acquisition.cameraToInstrument] as Quaternion,
    });
  } else if (acquisition.source === 'mission-state') {
    if (!sources.universe) throw new ImageProjectionError('This acquisition is resolved from mission state, and no state source is given', 'invalid-geometry');
    resolved = resolveMissionStateAcquisitionPose(sources.universe, {
      observer: acquisition.observer, target: observation.target, frame, et, cameraToObserver: [...acquisition.cameraToObserver] as Quaternion,
    });
  } else {
    resolved = { status: 'resolved', pose: explicitAcquisitionPose(acquisition, observation.target, frame, et, recordId) };
  }
  if (resolved.status !== 'resolved') throw new ImageProjectionError(`${resolved.reason}: ${resolved.message}`, 'invalid-geometry');
  const productId = request.productId ?? declared?.productId;
  return imageProjectionForObservation({
    observation, recordId, camera, pose: { ...resolved.pose, target: observation.target },
    ...(productId ? { productId } : {}), provenance: request.provenance ?? declared?.provenance,
  });
}

/** Speed of light, km/s. */
const C_KM_S = 299792.458;

/**
 * A declared explicit pose, with its declared frame, convention and epochs kept and checked:
 * the frame must be the target's drawn body-fixed frame (no transform is applied), a geometric pose's
 * target epoch is the shutter epoch, and an `LT`/`LT+S` pose's target epoch must be the shutter minus
 * the one-way light time of its own range.
 */
function explicitAcquisitionPose(acquisition: Extract<ObservationAcquisitionGeometry, { source: 'explicit' }>,
  target: string, frame: string, et: number, recordId: string): AcquisitionPose {
  if (acquisition.frame !== undefined && acquisition.frame.toUpperCase() !== frame.toUpperCase()) {
    throw new ImageProjectionError(`Exposure ${recordId}'s explicit pose is in ${acquisition.frame}; ${target} is drawn in ${frame}, and poses are not transformed between frames`, 'invalid-geometry');
  }
  const correction = acquisition.correction ?? 'NONE';
  const declared = acquisition.targetEpochEt;
  let targetEpochEt = et;
  if (correction === 'NONE') {
    if (declared !== undefined && Math.abs(declared - et) > 1e-6) {
      throw new ImageProjectionError(`Exposure ${recordId}'s geometric (NONE) pose declares target epoch ${declared}, not its shutter epoch ${et}`, 'invalid-geometry');
    }
  } else {
    if (declared === undefined) throw new ImageProjectionError(`Exposure ${recordId}'s ${correction} pose needs its targetEpoch (shutter − light time)`, 'invalid-geometry');
    const lightTime = Math.hypot(...acquisition.positionKm) / C_KM_S;
    const tolerance = Math.max(2e-6, 1e-3 * lightTime);
    if (Math.abs(et - declared - lightTime) > tolerance) {
      throw new ImageProjectionError(`Exposure ${recordId}'s ${correction} target epoch ${declared} is not its shutter epoch ${et} minus the pose's light time ${lightTime.toExponential(3)} s`, 'invalid-geometry');
    }
    targetEpochEt = declared;
  }
  return {
    target, frame, acquisitionEt: et, targetEpochEt,
    positionKm: [...acquisition.positionKm] as Vec3, cameraToTarget: [...acquisition.cameraToTarget] as Quaternion,
    correction, source: 'explicit', ...(acquisition.derivation ? { derivation: acquisition.derivation } : {}),
  };
}

/** The record's shutter epoch: `exposureEt`, else the group's midpoint. */
export function observationShutterEt(group: ObservationGroup): number {
  return group.exposureEt ?? (group.startEt + group.endEt) / 2;
}

/**
 * The exposure record's own window (its group's start and end, inclusive): the default display window
 * of its image, not the whole observation's. A zero-duration record is the instant itself — shown when
 * the clock is at its epoch, as when seeking to it; `timeDisplay: 'always'` keeps it otherwise.
 */
export function observationRecordWindow(observation: Observation, recordId: string): { startEt: number; endEt: number } {
  const { startEt, endEt } = observationExposure(observation, recordId);
  return { startEt, endEt };
}
