/** Compile-time pin: frames satisfies core’s consumer-owned injection interface. */
import { describe, it, expect } from 'vitest';
import { createHeritageSpice } from '@cosmolabe/frames';
import type { SpiceInstance } from '../spice-injection.js';
import { kernelSourcesOf, type KernelSourceProvider } from '../kernel-sources.js';

// The runtime path: @cosmolabe/frames' cspice-wasm adapter.
type HeritageAdapter = Awaited<ReturnType<typeof createHeritageSpice>>;
const _adapterSatisfiesCore = (a: HeritageAdapter): SpiceInstance => a;
// The consumer-owned contract #43's structured faults use to name kernels.
const _adapterSatisfiesKernelSources = (a: HeritageAdapter): KernelSourceProvider => a;

describe('spice-injection conformance', () => {
  it('is a compile-time pin; the supported adapter satisfies what core calls', () => {
    // The assertions above are the test — they are checked by
    // `npm run typecheck:tests`, which typechecks this file. Reaching this
    // line at runtime means the module compiled, so the conversion held.
    expect(typeof _adapterSatisfiesCore).toBe('function');
    expect(typeof _adapterSatisfiesKernelSources).toBe('function');
  });

  it('finds the kernel-source contract on the runtime adapter', async () => {
    expect(kernelSourcesOf(await createHeritageSpice())).toBeDefined();
    expect(kernelSourcesOf({ pxform: () => [] })).toBeUndefined();
  });
});
