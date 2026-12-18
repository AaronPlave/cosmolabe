import type { Quaternion, RotationModel } from './RotationModel.js';
import { j2000ToEarthFixed } from '../frames/earthOrientation.js';
import { mat3ToQuat } from '../frames/mat3.js';

/**
 * Earth's body-fixed orientation for SPICE-free scenes, from the same
 * analytical precession, nutation and GMST the frame registry uses for its
 * SPICE-free ITRF (see `earthOrientation.ts`). The constant-rate IAU_EARTH
 * model leaves precession out, which by 2026 puts the prime meridian about
 * 0.4° away from where an Earth-fixed position says it is.
 *
 * Polar motion is neglected and UT1 is taken as UTC, so this realizes PEF
 * rather than ITRF, within about 0.4 km at the surface.
 *
 * It declares no `bodyFixedFrame`. Like the IAU fallback it replaces, it is
 * the drawn globe that `IAU_EARTH` and `BodyFixed` resolve through, so
 * imagery, geographic coordinates and body-fixed children stay on it. It
 * deliberately does not declare `PEF` or `ITRF`: the registry aliases both to
 * ITRF, which resolves through SPICE's ITRF93 when a binary Earth PCK is
 * loaded, and the globe would then claim a frame it does not realize. With a
 * PCK that orients `IAU_EARTH`, the loader uses SPICE instead and nothing here
 * applies.
 */
export class EarthOrientationRotation implements RotationModel {
  readonly sourceFrame = 'EquatorJ2000';

  rotationAt(et: number): Quaternion {
    return mat3ToQuat(j2000ToEarthFixed(et));
  }
}
