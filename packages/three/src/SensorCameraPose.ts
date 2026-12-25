import {
  exposureBodyPosition, isLineSensor, mat3ToQuat,
  type ExposurePoseResolution, type RotationMatrix, type Universe,
} from '@cosmolabe/core';
import { FOV_MAX_BOUNDS, instrumentFovProviderOf } from './InstrumentFovProvider.js';
import { boresightAxes } from './InstrumentView.js';
import { sensorPointing, type SensorFrustum } from './SensorFrustum.js';

const refuse = (reason: 'missing-geometry' | 'missing-attitude', message: string): ExposurePoseResolution => ({ status: 'unavailable', reason, message });

/**
 * A scene sensor's own detector camera at one epoch, relative to `target` in
 * world axes, and where its pointing came from. The image is oriented as the
 * Instrument View's: looking along the boresight with the instrument's +Y up.
 * A sensor with no measured or supplied attitude, which the live view would
 * aim at its target, is refused (issue #494), as is a line sensor.
 */
export function sensorCameraPose(universe: Universe, sf: SensorFrustum, target: string, et: number):
  { resolution: ExposurePoseResolution; pointing: 'spice' | 'attitude' | null } {
  const name = sf.body.name;
  const fail = (reason: 'missing-geometry' | 'missing-attitude', message: string) => ({ resolution: refuse(reason, message), pointing: null });
  const targetAt = exposureBodyPosition(universe, target, et);
  if (typeof targetAt === 'string') return fail('missing-geometry', targetAt);
  const sensorAt = exposureBodyPosition(universe, name, et);
  if (typeof sensorAt === 'string') return fail('missing-geometry', sensorAt);
  const spice = universe.spiceInstance;
  const pointing = sensorPointing(universe, sf, et, spice);
  if (pointing.unavailable) return fail('missing-attitude', pointing.unavailable);
  if (pointing.from === 'target' || !pointing.rotation) {
    return fail('missing-attitude', `${name} has no measured or supplied attitude at the exposure; it could only be aimed at its target.`);
  }
  // +Z unless the instrument kernel says otherwise, as the Instrument View draws it.
  let boresight: readonly number[] = [0, 0, 1];
  if (pointing.from === 'spice' && sf.spiceId !== undefined) {
    try { boresight = instrumentFovProviderOf(spice)?.getfov(sf.spiceId, FOV_MAX_BOUNDS).boresight ?? boresight; } catch { /* no instrument kernel */ }
  }
  const extent = sf.fovDeg;
  if (isLineSensor(extent[0], extent[1])) return fail('missing-geometry', `${name} is a line sensor (${extent.map(d => d.toPrecision(3)).join('° × ')}°); only framing cameras are drawn.`);
  const { up: u, boresight: b } = boresightAxes(boresight);
  const right = [b[1] * u[2] - b[2] * u[1], b[2] * u[0] - b[0] * u[2], b[0] * u[1] - b[1] * u[0]];
  const down = u.map(v => -v);
  // Columns are the detector's right, down and forward axes in world coordinates.
  const r = pointing.rotation;
  const m = [0, 1, 2].flatMap(i => [right, down, b].map(v => r[3 * i] * v[0] + r[3 * i + 1] * v[1] + r[3 * i + 2] * v[2]));
  return {
    pointing: pointing.from,
    resolution: { status: 'resolved', pose: {
      target, et, targetEpochEt: et, correction: 'NONE', axes: 'world', frame: 'ECLIPJ2000',
      positionKm: [sensorAt[0] - targetAt[0], sensorAt[1] - targetAt[1], sensorAt[2] - targetAt[2]],
      cameraToTarget: mat3ToQuat(m as unknown as RotationMatrix),
    } },
  };
}
