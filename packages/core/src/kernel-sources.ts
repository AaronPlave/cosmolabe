import type { KernelCoverage } from './availability.js';

/**
 * Which loaded kernels carry data for a NAIF object, and over what windows:
 * what a structured fault needs to name the kernel that would have supplied a
 * missing state (#43).
 *
 * A narrow contract owned by its consumer, in the shape the injection header
 * (`spice-injection.ts`) asks for: it is not added to `SpiceInstance`.
 * `@cosmolabe/frames`' heritage adapter satisfies it structurally, pinned by
 * `spice-injection-conformance.test.ts`; an engine without it still evaluates
 * state, and its faults simply carry no kernel names.
 *
 * Every answer is SPICE's own: the files CSPICE lists as loaded, the
 * structures `ckobj` and the SPK segment table report in them, and the
 * windows `ckcov`/`spkcov` compute. Nothing here infers a file from a name.
 */
export interface KernelSourceProvider {
  /** Loaded C-kernels carrying CK structure `idcode`, in load order, each with its coverage. */
  ckSources(idcode: number): readonly KernelCoverage[];
  /** Loaded SP-kernels carrying segments for body `idcode`, in load order, each with its coverage. */
  spkSources(idcode: number): readonly KernelCoverage[];
}

/** The engine's {@link KernelSourceProvider}, when it has one. */
export function kernelSourcesOf(engine: unknown): KernelSourceProvider | undefined {
  const e = engine as Partial<KernelSourceProvider> | null | undefined;
  return e && typeof e.ckSources === 'function' && typeof e.spkSources === 'function'
    ? e as KernelSourceProvider
    : undefined;
}
