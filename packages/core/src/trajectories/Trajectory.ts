import type { Vec3 } from '../spice-injection.js';
import type { StateAvailability } from '../availability.js';
import type { CoverageInventory } from '../coverage-inventory.js';

export interface CartesianState {
  position: Vec3;
  velocity: Vec3;
}

export interface Trajectory {
  /** Interpolation-segment boundaries for numerical analysis. Times only;
   * evaluating between them still goes through authoritative stateAt. */
  samplingBreakpoints?(start: number, end: number): readonly number[];
  stateAt(et: number): CartesianState;
  /** Optional intentional endpoint pose holding, for rendering only. */
  displayStateAt?(et: number): CartesianState;
  readonly startTime?: number;
  readonly endTime?: number;
  /**
   * Orbital period in seconds, if periodic. MUST be set for periodic
   * trajectories — the renderer's trajectory cache uses it to bound its
   * sampling range to one orbit. Caching multi-period closed loops causes
   * Visvalingam simplification to drop entire orbital regions, leaving
   * trails that look stubby or empty in some time windows.
   */
  readonly period?: number;
  /**
   * The frame `stateAt` positions and velocities are expressed in, by name
   * (`TEME`, `J2000`, `ECLIPJ2000`, `IAU_MARS`, `BODY_FIXED`, …), when the
   * trajectory knows it intrinsically — SGP4 output is TEME whatever a catalog
   * says. Resolved through `FrameRegistry`. Undefined when the frame is a
   * property of the data rather than the class (Keplerian elements, `.xyzv`
   * samples); the catalog's `trajectoryFrame` supplies it then.
   */
  readonly frame?: string;
  /**
   * Coverage-aware models say whether — and why not — `stateAt(et)` has data.
   * Where this reports unavailable, `stateAt` returns NaN vectors.
   */
  availabilityAt?(et: number): StateAvailability;
  /**
   * Return the scientific state alongside its availability when determining
   * availability already requires evaluating the state. Unavailable states are null.
   */
  stateWithAvailabilityAt?(et: number): { state: CartesianState | null; availability: StateAvailability };
  /**
   * Where this model has data, as metadata: declared or held intervals, with
   * no state evaluated (#344). For timelines; not a scientific read.
   */
  coverageInventory?(): CoverageInventory;
}
