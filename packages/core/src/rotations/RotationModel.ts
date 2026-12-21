import type { StateAvailability } from '../availability.js';
import type { CoverageInventory } from '../coverage-inventory.js';

export type Quaternion = [number, number, number, number]; // [w, x, y, z]

/** Named inertial frames cosmolabe recognises for `RotationModel.sourceFrame`.
 *
 *  - `EclipticJ2000` / `ECLIPJ2000` — cosmolabe's internal canonical inertial
 *    frame. Universe-wide barycentric positions live here.
 *  - `EquatorJ2000` / `J2000` / `EME2000` / `ICRF` — Earth Mean Equator at
 *    J2000 epoch (the IAU pole-RA/Dec convention frame). UniformRotation,
 *    FixedRotation, FixedEulerRotation default to this since their inputs
 *    are conventionally J2000-equatorial.
 *  - Any SPICE frame name (`IAU_MOON`, `BGM1_LANDER`, ...) — declared by
 *    SpiceRotation / NadirRotation users.
 *
 *  Any `FrameRegistry` name is valid here (`TEME` for a TLE-driven nadir
 *  rotation, a catalog-declared frame, …). `BodyMesh.updatePosition` reads
 *  this field and composes the frame-registry rotation into ECLIPJ2000 when
 *  the rotation's source differs. The string is preserved verbatim for
 *  non-canonical frames so SPICE-aware consumers can chain further. */
export type InertialFrameName = string;

/** A model that maps ET (seconds past J2000 TDB) to a body's orientation
 *  quaternion `[w, x, y, z]`, expressed as the rotation FROM the model's
 *  declared `sourceFrame` TO the body's body-fixed frame.
 *
 *  `sourceFrame` is required so callers (`BodyMesh.updatePosition`, app-side
 *  body-fixed math) can compose frames correctly without guessing. */
export interface RotationModel {
  rotationAt(et: number): Quaternion;
  readonly sourceFrame: InertialFrameName;
  /** Exact destination frame when known; never an alias for a different realization. */
  readonly bodyFixedFrame?: string;
  /**
   * Coverage-aware models say whether — and why not — `rotationAt(et)` has
   * data. Where this reports unavailable, `rotationAt` throws
   * `StateUnavailableError`; it never returns a held or identity attitude.
   */
  availabilityAt?(et: number): StateAvailability;
  /** Where this model has attitude, as metadata, with nothing evaluated (#344). */
  coverageInventory?(): CoverageInventory;
}

/** Cosmolabe's internal canonical inertial frame — what `Universe.absolutePositionOf`
 *  returns positions in. Rotation models whose output is in this frame
 *  compose with absolutePosition without any further frame conversion. */
export const DEFAULT_INERTIAL_FRAME: InertialFrameName = "EclipticJ2000";
