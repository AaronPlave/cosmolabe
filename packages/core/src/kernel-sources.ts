import type { KernelCoverage } from './availability.js';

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
