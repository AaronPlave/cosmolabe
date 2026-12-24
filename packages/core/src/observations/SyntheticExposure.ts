/**
 * The pose of a synthetic exposure (issue #494): where a detector camera that
 * took no archived photo stood, resolved once at the exposure epoch.
 *
 * A pose is stated with what is known about it — a position and orientation in
 * some frame, a spacecraft state plus a camera mounting, or SPICE frames — and
 * resolves to one frozen placement relative to the target body. Axes, pixels
 * and quaternions are those of `ImageProjection`. A part that cannot be
 * resolved is `unavailable` with its reason; nothing is aimed, defaulted or
 * replaced by the present-day state.
 */
import type { Quaternion } from '../rotations/RotationModel.js';
import type { Vec3 } from '../spice-injection.js';
import type { FrameRegistry } from '../frames/FrameRegistry.js';
import { mat3Mul, mat3ToQuat, mat3Vec, quatToMat3 } from '../frames/mat3.js';
import { resolveSpiceAcquisitionPose, type AcquisitionCorrection, type PinholeCamera, type PoseUnavailableReason, type SpicePoseProvider } from './ImageProjection.js';

/** The camera's place on a spacecraft, both parts in the spacecraft body frame. */
export interface CameraMounting {
  /** Scalar-first, camera → spacecraft body. */
  readonly cameraToBody: Quaternion;
  /** Optical centre from the spacecraft's stated position, km. Absent: the same point. */
  readonly offsetKm?: Vec3;
}

export type SyntheticPose =
  | { readonly source: 'explicit'; readonly frame: string; readonly center: string; readonly positionKm: Vec3;
      /** Scalar-first, camera → `frame`. */
      readonly cameraToFrame: Quaternion }
  | { readonly source: 'spacecraft'; readonly frame: string; readonly center: string; readonly positionKm: Vec3;
      /** Scalar-first, spacecraft body → `frame`. */
      readonly bodyToFrame: Quaternion; readonly mounting: CameraMounting }
  | { readonly source: 'spice'; readonly observer: string; readonly instrumentFrame: string;
      readonly cameraToInstrument?: Quaternion; readonly abcorr?: AcquisitionCorrection };

/** A placement relative to the target, held for the whole exposure. */
export interface ResolvedExposurePose {
  readonly target: string;
  /** Exposure epoch, ET. */
  readonly et: number;
  /** Epoch the target frame is evaluated at; `et` for a geometric pose, less the light time otherwise. */
  readonly targetEpochEt: number;
  readonly correction: AcquisitionCorrection;
  /** `world`: ECLIPJ2000 axes centred on the target. `target`: its body-fixed frame, named by `frame`. */
  readonly axes: 'world' | 'target';
  readonly frame: string;
  readonly positionKm: Vec3;
  /** Scalar-first, camera → `frame`. */
  readonly cameraToTarget: Quaternion;
}

export type ExposurePoseResolution =
  | { readonly status: 'resolved'; readonly pose: ResolvedExposurePose }
  | { readonly status: 'unavailable'; readonly reason: PoseUnavailableReason; readonly message: string };

/** The part of `Universe` a synthetic pose reads. */
export interface ExposureScene {
  readonly frames: Pick<FrameRegistry, 'rotation' | 'bodyFixedFrameFor'>;
  getBody(name: string): { readonly rotation?: unknown } | undefined;
  isPresentAt(name: string, et: number): boolean;
  absolutePositionOf(name: string, et: number): readonly number[];
}

const WORLD = 'ECLIPJ2000';
const unavailable = (reason: PoseUnavailableReason, message: string): ExposurePoseResolution => ({ status: 'unavailable', reason, message });

/** Where a scene body is at the exposure, or why that is unknown. */
export function exposureBodyPosition(scene: ExposureScene, name: string, et: number): Vec3 | string {
  if (!scene.getBody(name)) return `The scene has no body named ${name}.`;
  if (!scene.isPresentAt(name, et)) return `${name} is not in the scene at the exposure.`;
  const p = scene.absolutePositionOf(name, et);
  return p.length === 3 && p.every(Number.isFinite) ? [p[0], p[1], p[2]] : `${name} has no position at the exposure.`;
}

/** Resolve a stated pose against the scene, once, at `et`. */
export function resolveSyntheticPose(
  pose: SyntheticPose, target: string, et: number, scene: ExposureScene, spice?: SpicePoseProvider | null,
): ExposurePoseResolution {
  const targetAt = exposureBodyPosition(scene, target, et);
  if (typeof targetAt === 'string') return unavailable('missing-geometry', targetAt);
  if (pose.source === 'spice') return resolveSpice(pose, target, et, scene, spice);

  const centerAt = exposureBodyPosition(scene, pose.center, et);
  if (typeof centerAt === 'string') return unavailable('missing-geometry', centerAt);
  const toWorld = scene.frames.rotation(pose.frame, WORLD, et);
  if (!toWorld) return unavailable('missing-frame', `Frame ${pose.frame} cannot be resolved at the exposure.`);
  let position = pose.positionKm;
  let cameraToFrame = quatToMat3(pose.source === 'explicit' ? pose.cameraToFrame : pose.bodyToFrame);
  if (pose.source === 'spacecraft') {
    const offset = pose.mounting.offsetKm && mat3Vec(cameraToFrame, pose.mounting.offsetKm);
    if (offset) position = [position[0] + offset[0], position[1] + offset[1], position[2] + offset[2]];
    cameraToFrame = mat3Mul(cameraToFrame, quatToMat3(pose.mounting.cameraToBody));
  }
  const p = mat3Vec(toWorld, position);
  return {
    status: 'resolved',
    pose: {
      target, et, targetEpochEt: et, correction: 'NONE', axes: 'world', frame: WORLD,
      positionKm: [p[0] + (centerAt[0] - targetAt[0]), p[1] + (centerAt[1] - targetAt[1]), p[2] + (centerAt[2] - targetAt[2])],
      cameraToTarget: mat3ToQuat(mat3Mul(toWorld, cameraToFrame)),
    },
  };
}

function resolveSpice(
  pose: Extract<SyntheticPose, { source: 'spice' }>, target: string, et: number, scene: ExposureScene, spice?: SpicePoseProvider | null,
): ExposurePoseResolution {
  if (!spice) return unavailable('missing-geometry', 'The scene loads no SPICE kernels to resolve this pose with.');
  const abcorr = pose.abcorr ?? 'LT+S'; // as a catalog's declared acquisition (docs/observation-image-projection.md)
  // A light-time pose sees the target as it was turned at an earlier epoch, so
  // it is held to the target's surface; the scene must know how that is turned.
  if (abcorr !== 'NONE' && !scene.getBody(target)?.rotation) {
    return unavailable('missing-frame', `${target} has no rotation in the scene, which a ${abcorr} pose is fixed to. Use abcorr NONE or a catalog that declares one.`);
  }
  const fixref = abcorr === 'NONE' ? 'J2000' : scene.frames.bodyFixedFrameFor(target);
  const resolved = resolveSpiceAcquisitionPose(spice, {
    observer: pose.observer, target: target.toUpperCase(), fixref, instrumentFrame: pose.instrumentFrame, et, abcorr,
    ...(pose.cameraToInstrument ? { cameraToInstrument: pose.cameraToInstrument } : {}),
  });
  if (resolved.status !== 'resolved') return resolved;
  const { positionKm, cameraToTarget, targetEpochEt, correction } = resolved.pose;
  if (abcorr !== 'NONE') {
    return { status: 'resolved', pose: { target, et, targetEpochEt, correction, axes: 'target', frame: fixref, positionKm, cameraToTarget } };
  }
  const toWorld = scene.frames.rotation('J2000', WORLD, et)!;
  return {
    status: 'resolved',
    pose: { target, et, targetEpochEt, correction, axes: 'world', frame: WORLD, positionKm: mat3Vec(toWorld, positionKm),
      cameraToTarget: mat3ToQuat(mat3Mul(toWorld, quatToMat3(cameraToTarget))) },
  };
}

/** A detector whose short side is under this fraction of its long side is a line sensor. */
export const LINE_SENSOR_ASPECT = 1 / 16;

export const isLineSensor = (a: number, b: number): boolean => Math.min(a, b) < LINE_SENSOR_ASPECT * Math.max(a, b);

/** The pinhole of an ideal camera covering `fovDeg` [horizontal, vertical], centred on the detector. */
export function pinholeFromFov(widthPx: number, heightPx: number, fovDeg: readonly [number, number], source: string): PinholeCamera {
  const focal = (size: number, deg: number) => size / 2 / Math.tan(deg * Math.PI / 360);
  return { kind: 'pinhole', widthPx, heightPx, focalLengthPx: [focal(widthPx, fovDeg[0]), focal(heightPx, fovDeg[1])],
    principalPointPx: [widthPx / 2, heightPx / 2], calibration: { source } };
}
