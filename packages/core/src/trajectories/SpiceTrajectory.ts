import type { DataProvenance } from '../plugins/PluginData.js';
import { usableSpans, type CoverageInventory } from '../coverage-inventory.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';
import type { CoverageInterval, StateAvailability } from '../availability.js';
import type { CartesianState, Trajectory } from './Trajectory.js';

// Trajectories, including composite arcs, share the generation of their pool.
const coverageGenerations = new WeakMap<SpiceInstance, { current: number }>();

export function invalidateSpiceCoverage(spice: SpiceInstance): void {
  const generation = coverageGenerations.get(spice);
  if (generation) generation.current++;
}

export class SpiceTrajectory implements Trajectory {
  private errorLogged = false;
  private _coverageGeneration = -1;
  private readonly poolGeneration: { current: number };
  private _startTime: number | undefined;
  private _endTime: number | undefined;
  private _coverage: CoverageInterval[] = [];

  /** True if SPICE calls have failed for this trajectory */
  get failed(): boolean { return this.errorLogged; }

  /** SPICE target name or NAIF ID string (e.g. 'CASSINI', '-82') */
  get spiceTarget(): string { return this.target; }
  /** SPICE center body name (e.g. 'SATURN', 'SUN') */
  get spiceCenter(): string { return this.center; }
  /** SPICE reference frame (e.g. 'ECLIPJ2000', 'J2000') */
  get spiceFrame(): string { return this.spiceFrameName; }
  /** The frame states are returned in: the SPICE frame they are queried in. */
  get frame(): string { return this.spiceFrameName; }

  /** The target's SPK coverage in the pool as it is now, ascending (spkcov). */
  get coverage(): readonly CoverageInterval[] {
    this.queryCoverage();
    return this._coverage;
  }

  get startTime(): number | undefined {
    this.queryCoverage();
    return this._startTime;
  }

  get endTime(): number | undefined {
    this.queryCoverage();
    return this._endTime;
  }

  constructor(
    private readonly spice: SpiceInstance,
    private readonly target: string,
    private readonly center: string,
    private readonly spiceFrameName: string,
    /** The catalog's declared product classification, if it states one. */
    private readonly classification?: DataProvenance['classification'],
  ) {
    this.poolGeneration = coverageGenerations.get(spice) ?? { current: 0 };
    coverageGenerations.set(spice, this.poolGeneration);
  }

  private queryCoverage(): void {
    const generation = this.poolGeneration.current;
    if (this._coverageGeneration === generation) return;
    this._coverageGeneration = generation;
    this._coverage = [];
    this._startTime = undefined;
    this._endTime = undefined;
    try {
      // Resolve target to NAIF ID — target may already be numeric string
      let idcode = Number(this.target);
      if (!Number.isInteger(idcode)) {
        const resolved = this.spice.bodn2c(this.target);
        if (resolved == null) return;
        idcode = resolved;
      }
      const windows = this.spice.spkcov(idcode);
      if (windows.length === 0) return;
      this._coverage = [...windows].sort((a, b) => a.start - b.start);
      // Union all coverage windows to get the overall bounds
      let min = Infinity;
      let max = -Infinity;
      for (const w of windows) {
        if (w.start < min) min = w.start;
        if (w.end > max) max = w.end;
      }
      this._startTime = min;
      this._endTime = max;
    } catch {
      // Coverage query failed — leave times undefined
    }
  }

  availabilityAt(et: number): StateAvailability {
    return this.stateWithAvailabilityAt(et).availability;
  }

  /** The SPK windows the pool holds for the target (spkcov, cached per pool change); no state evaluated. */
  coverageInventory(): CoverageInventory {
    this.queryCoverage();
    const revision = `spk:${this._coverageGeneration}`;
    return this._coverage.length
      ? { basis: 'declared', revision, spans: usableSpans(this._coverage, { sourceId: `spice:${this.target}`, ...(this.classification ? { classification: this.classification } : {}) }) }
      : { basis: 'undetermined', revision, spans: [] };
  }

  /**
   * SPK windows identify gaps in the target's segments. Inside those windows
   * (or when windows are unknown), only spkezr can verify the chain to the center.
   */
  stateWithAvailabilityAt(et: number): { state: CartesianState | null; availability: StateAvailability } {
    this.queryCoverage();
    const coverage = this._coverage;
    if (coverage.length && !coverage.some(c => et >= c.start && et <= c.end)) {
      const reason = et < coverage[0].start ? 'before-coverage' : et > coverage[coverage.length - 1].end ? 'after-coverage' : 'gap';
      return { state: null, availability: { available: false, coverage, reason } };
    }
    const state = this.stateAt(et);
    const available = !isNaN(state.position[0]);
    const availability: StateAvailability = coverage.length === 0
      ? { available }
      : available
        ? { available, coverage }
        : { available, coverage, reason: 'error', message: `SPICE has no state for ${this.target} relative to ${this.center} at this epoch.` };
    return { state: available ? state : null, availability };
  }

  stateAt(et: number): CartesianState {
    try {
      const result = this.spice.spkezr(this.target, et, this.spiceFrameName, 'NONE', this.center);
      return {
        position: [result.state[0], result.state[1], result.state[2]] as Vec3,
        velocity: [result.state[3], result.state[4], result.state[5]] as Vec3,
      };
    } catch (e) {
      if (!this.errorLogged) {
        console.warn(`SPICE trajectory failed for ${this.target}: ${e instanceof Error ? e.message : e}`);
        this.errorLogged = true;
      }
      return { position: [NaN, NaN, NaN], velocity: [NaN, NaN, NaN] };
    }
  }
}
