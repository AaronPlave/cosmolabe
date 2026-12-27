import type { CoverageInterval, KernelCandidate, KernelCoverage } from './availability.js';

/**
 * Which loaded kernels carry data for a NAIF object, and over what windows:
 * what a structured fault needs to name the kernels around a missing state
 * (#43).
 *
 * A narrow contract owned by its consumer, in the shape the injection header
 * (`spice-injection.ts`) asks for: it is not added to `SpiceInstance`.
 * `@cosmolabe/frames`' heritage adapter satisfies it structurally, pinned by
 * `spice-injection-conformance.test.ts`; an engine without it still evaluates
 * state, and its faults simply carry no kernel names.
 *
 * Every answer is SPICE's own: the files CSPICE lists as loaded, the
 * structures `ckobj` and the SPK segment table report in them, and the
 * windows `ckcov` computes. Nothing here infers a file from a name.
 */
export interface KernelSourceProvider {
  /** Loaded C-kernels carrying CK structure `idcode`, in load order, each with its coverage. */
  ckSources(idcode: number): readonly KernelCoverage[];
  /**
   * Every body in the loaded SP-kernels, from one pass over the segment table:
   * body id to the files carrying segments for it, in load order, each with
   * its merged windows. One index serves every trajectory, so a pool change
   * costs one scan however many bodies ask; use {@link spkSourcesOf}.
   */
  spkSourceIndex(): ReadonlyMap<number, readonly KernelCoverage[]>;
}

/** The engine's {@link KernelSourceProvider}, when it has one. */
export function kernelSourcesOf(engine: unknown): KernelSourceProvider | undefined {
  const e = engine as Partial<KernelSourceProvider> | null | undefined;
  return e && typeof e.ckSources === 'function' && typeof e.spkSourceIndex === 'function'
    ? e as KernelSourceProvider
    : undefined;
}

const spkIndexes = new WeakMap<object, { generation: number; index: ReadonlyMap<number, readonly KernelCoverage[]> | null }>();

/**
 * The SP-kernels carrying body `idcode`, from an index shared by every caller
 * on this engine and rebuilt only when `generation` (the pool's coverage
 * generation) moves. Undefined when the engine cannot name files or the
 * lookup fails: attribution is best effort and never affects coverage.
 */
export function spkSourcesOf(engine: object, generation: number, idcode: number): readonly KernelCoverage[] | undefined {
  let cached = spkIndexes.get(engine);
  if (!cached || cached.generation !== generation) {
    let index: ReadonlyMap<number, readonly KernelCoverage[]> | null = null;
    try { index = kernelSourcesOf(engine)?.spkSourceIndex() ?? null; } catch { index = null; }
    cached = { generation, index };
    spkIndexes.set(engine, cached);
  }
  return cached.index?.get(idcode);
}

/**
 * Where a kernel the source can serve stands in the loaded pool: furnished
 * (`resident`), asked for and on its way (`pending`), not asked for yet
 * (`absent`), or fetched or furnished without success (`failed`).
 */
export type KernelResidencyState = 'resident' | 'pending' | 'absent' | 'failed';

/**
 * Where the indexed kernels that cover one epoch stand, as a whole: none cover
 * it, all are resident, some are on their way (`pending`: an actual request),
 * some are not asked for and none is on its way (`absent`), or some failed
 * and none is on its way or unasked.
 */
export type ArchiveReadiness = 'uncovered' | 'resident' | 'pending' | 'absent' | 'failed';

/**
 * What a streamed source's offline index says about one object (a CK
 * structure or an SPK body), built once and queried per evaluation.
 */
export interface ArchiveIndex {
  /** Union of what the indexed kernels cover for this object, ascending. */
  readonly coverage: readonly CoverageInterval[];
  /**
   * True only when the index provably holds every kernel the source could
   * supply this object from: no kernel of the kind lacks object metadata, and
   * every kernel carrying the object has known coverage. Only a complete index
   * proves a gap in the source; a partial one names candidates and leaves the
   * answer to SPICE.
   */
  readonly complete: boolean;
  /** Where the kernels covering `et` stand. Cheap and allocation-free: called on the rendering path. */
  readinessAt(et: number): ArchiveReadiness;
  /**
   * What the kernels actually asked for and on their way cover (residency
   * `pending`), for the timeline's Loading spans. Optional: a source that
   * can't say reports no requests, so nothing reads as loading.
   */
  requestedCoverage?(): readonly CoverageInterval[];
  /**
   * Every indexed kernel's window start and end, ascending: where readiness
   * can change. Between two neighbours the set of covering kernels is fixed,
   * so one readiness read describes the whole stretch. Optional: without it,
   * spans can only split where the union, holdings or requests do.
   */
  boundaries?(): readonly number[];
  /** For a fault only: the kernels around `et`, with relation and residency. */
  candidatesAt(et: number): readonly KernelCandidate[];
  /**
   * Ask the source to load this object's kernels for `et`: what the scene
   * draws there needs them. A source that loads on demand (streamed CK
   * structures) plans them; one that loads everything ignores it. Cheap and
   * repeated: called each time an evaluation for display finds the data not
   * resident, so a part that is hidden until its data arrives still asks for
   * it (#344 Dec 27: an articulated part whose kernels nobody else asked for
   * stayed hidden, because the fault came before the call that asks).
   */
  request?(et: number): void;
}

/**
 * The full set of kernels a streamed scene can serve, not only those loaded
 * now (#43 over #440's residency): what tells data that is still on its way,
 * or failed to arrive, apart from a gap in the source itself.
 *
 * Coverage comes from the source's offline index, known before a byte is
 * fetched; residency from whatever loads the pool. Asking never fetches
 * anything. An eager scene has no archive: what is loaded is all there is,
 * and faults read the pool alone.
 */
export interface KernelArchiveProvider {
  /** The index for CK structure `idcode`, or undefined when the source indexes no kernel for it. */
  ckIndex(idcode: number): ArchiveIndex | undefined;
  /** The index for SPK body `idcode`, or undefined when the source indexes no kernel for it. */
  spkIndex(idcode: number): ArchiveIndex | undefined;
}

const archives = new WeakMap<object, KernelArchiveProvider>();

/** Attach (or, with null, detach) the archive behind an engine's pool. */
export function setKernelArchive(engine: object, archive: KernelArchiveProvider | null): void {
  if (archive) archives.set(engine, archive);
  else archives.delete(engine);
}

/** The archive behind an engine's pool, when it streams one. */
export function kernelArchiveOf(engine: object): KernelArchiveProvider | undefined {
  return archives.get(engine);
}
