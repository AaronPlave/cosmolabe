import type { SpiceInstance, Vec3 } from '../spice-injection.js';
import { kernelsAround, type CoverageInterval, type KernelCandidate, type StateAvailability } from '../availability.js';
import { kernelArchiveOf, spkSourcesOf, type ArchiveIndex, type KernelArchiveProvider } from '../kernel-sources.js';
import type { CartesianState, Trajectory } from './Trajectory.js';

// Trajectories, including composite arcs, share the generation of their pool.
const coverageGenerations = new WeakMap<SpiceInstance, { current: number }>();

export function invalidateSpiceCoverage(spice: SpiceInstance): void {
  const generation = coverageGenerations.get(spice);
  if (generation) generation.current++;
  invalidateSpiceFrames(spice);
}

// Frame definitions and CK coverage can change without the SPK set changing
// (a CK- or FK-only commit in a streamed scene); they have their own counter.
const frameGenerations = new WeakMap<SpiceInstance, { current: number }>();

/**
 * Advance the frame generation alone: C-kernels or frame kernels changed, SPKs
 * did not. Rotations re-read CK structure and coverage; trajectories keep their
 * SPK coverage. `invalidateSpiceCoverage` advances it too.
 */
export function invalidateSpiceFrames(spice: SpiceInstance): void {
  const generation = frameGenerations.get(spice);
  if (generation) generation.current++;
}

/** The counter `invalidateSpiceFrames` advances: what CK structure and coverage caches hold against. */
export function spiceFrameGeneration(spice: SpiceInstance): { readonly current: number } {
  let generation = frameGenerations.get(spice);
  if (!generation) {
    generation = { current: 0 };
    frameGenerations.set(spice, generation);
  }
  return generation;
}

/**
 * The counter `invalidateSpiceCoverage` advances for this pool. Anything that
 * caches a coverage answer (SPK or CK) holds it against this, so a furnish or
 * unload reported to the universe refreshes every cached window together.
 */
export function spiceCoverageGeneration(spice: SpiceInstance): { readonly current: number } {
  let generation = coverageGenerations.get(spice);
  if (!generation) {
    generation = { current: 0 };
    coverageGenerations.set(spice, generation);
  }
  return generation;
}

export class SpiceTrajectory implements Trajectory {
  private errorLogged = false;
  private _coverageGeneration = -1;
  private readonly poolGeneration: { current: number };
  private _startTime: number | undefined;
  private _endTime: number | undefined;
  private _coverage: CoverageInterval[] = [];
  private _idcode: number | undefined;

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
  ) {
    this.poolGeneration = spiceCoverageGeneration(spice) as { current: number };
  }

  private queryCoverage(): void {
    const generation = this.poolGeneration.current;
    if (this._coverageGeneration === generation) return;
    this._coverageGeneration = generation;
    this._coverage = [];
    this._idcode = undefined;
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
      this._idcode = idcode;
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

  /**
   * SPK windows identify gaps in the target's segments. Inside those windows
   * (or when windows are unknown), only spkezr can verify the chain to the center.
   */
  stateWithAvailabilityAt(et: number): { state: CartesianState | null; availability: StateAvailability } {
    this.queryCoverage();
    const source = this.sourceAt(et);
    if (source?.fault) return { state: null, availability: source.fault };
    // A streamed source's coverage is what it can serve, not what is loaded now.
    const coverage = source?.coverage ?? this._coverage;
    if (coverage.length && !coverage.some(c => et >= c.start && et <= c.end)) {
      const reason = et < coverage[0].start ? 'before-coverage' : et > coverage[coverage.length - 1].end ? 'after-coverage' : 'gap';
      const message = reason === 'before-coverage' ? `Before ${this.target}'s SPK coverage.`
        : reason === 'after-coverage' ? `After ${this.target}'s SPK coverage.` : `In a gap in ${this.target}'s SPK coverage.`;
      return { state: null, availability: { available: false, coverage, reason, message, epoch: et, ...this.kernelsField(et) } };
    }
    const state = this.stateAt(et);
    const available = !isNaN(state.position[0]);
    const availability: StateAvailability = coverage.length === 0
      ? { available, epoch: et }
      : available
        ? { available, coverage, epoch: et }
        : { available, coverage, epoch: et, ...this.kernelsField(et), reason: 'error', message: `SPICE has no state for ${this.target} relative to ${this.center} at this epoch.` };
    return { state: available ? state : null, availability };
  }

  /**
   * Whether this body's states come from a streamed kernel source, which
   * loads only a window around the clock: then a long trail can be cut by
   * the stream's buffer. False for an eager pool or a body the source does
   * not index.
   */
  get streamed(): boolean {
    return this.archiveIndex() !== undefined;
  }

  private indexCache: { archive: KernelArchiveProvider; idcode: number; index: ArchiveIndex | undefined } | undefined;

  /** The source's offline index for this body, held per archive (static; residency is read live). */
  private archiveIndex(): ArchiveIndex | undefined {
    const archive = kernelArchiveOf(this.spice);
    if (!archive || this._idcode === undefined) return undefined;
    const cached = this.indexCache;
    if (cached && cached.archive === archive && cached.idcode === this._idcode) return cached.index;
    let index: ArchiveIndex | undefined;
    try { index = archive.spkIndex(this._idcode); } catch { index = undefined; }
    this.indexCache = { archive, idcode: this._idcode, index };
    return index;
  }

  /**
   * For a streamed source: its coverage (when its index is complete for this
   * body), and a fault told apart before SPICE is asked: covering kernels not
   * all loaded (pending, or failed to load), or, from a complete index only,
   * a gap in the source. Undefined for an eager pool or a body the source does
   * not index. With every covering kernel resident, or an uncovered epoch in a
   * partial index (another file may hold the body), SPICE's answer stands.
   */
  private sourceAt(et: number): { fault?: StateAvailability; coverage?: readonly CoverageInterval[] } | undefined {
    const index = this.archiveIndex();
    if (!index) return undefined;
    const coverage = index.complete ? index.coverage : undefined;
    const readiness = index.readinessAt(et);
    if (readiness === 'resident') return { coverage };
    if (readiness === 'uncovered') {
      if (!coverage) return {};
      const reason = et < coverage[0].start ? 'before-coverage' : et > coverage[coverage.length - 1].end ? 'after-coverage' : 'gap';
      const message = reason === 'before-coverage' ? `Before ${this.target}'s SPK coverage.`
        : reason === 'after-coverage' ? `After ${this.target}'s SPK coverage.` : `In a gap in ${this.target}'s SPK coverage.`;
      return { coverage, fault: { available: false, reason, message, coverage, epoch: et, kernels: index.candidatesAt(et) } };
    }
    const loading = readiness === 'pending';
    return { coverage, fault: {
      available: false, reason: loading ? 'pending' : 'load-failed', epoch: et, kernels: index.candidatesAt(et),
      ...(coverage ? { coverage } : {}),
      message: loading ? `${this.target}'s trajectory is loading.` : `${this.target}'s trajectory kernels failed to load.`,
    } };
  }

  /**
   * The loaded SP-kernels whose windows contain `et` for this target, by the
   * name each is furnished under, from the pool's shared index. Empty when
   * the engine cannot name kernels. Which segment SPICE evaluates among
   * several is not determined; this names the candidates only.
   */
  kernelsAt(et: number): string[] {
    return (this.kernelsField(et).kernels ?? []).filter(k => k.relation === 'covers-epoch').map(k => k.kernel);
  }

  /**
   * The SP-kernels around `et` for a fault (#43): diagnostic only, so it is
   * looked up lazily, from the pool's shared index, and only for unavailable
   * answers. Coverage never depends on it; a failed lookup names no kernel.
   */
  private kernelsField(et: number): { kernels?: readonly KernelCandidate[] } {
    if (this._idcode === undefined) return {};
    const sources = spkSourcesOf(this.spice, this.poolGeneration.current, this._idcode);
    const kernels = sources?.length ? kernelsAround(sources, et) : [];
    return kernels.length ? { kernels } : {};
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
