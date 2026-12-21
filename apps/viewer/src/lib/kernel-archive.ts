import type { ArchiveKernel, KernelArchiveProvider, KernelResidencyState } from '@cosmolabe/core';
import type { KernelManifest, KernelState } from './kernel-residency';

/**
 * The full source behind a streamed pool, as core's `KernelArchiveProvider`
 * (#43): each indexed kernel's coverage from the offline manifest, by the CK
 * structures and SPK bodies the manifest records for it, with where the
 * residency controller has it now. Nothing here fetches.
 *
 * Generic over any `kernelStreaming` catalog: a kernel the manifest indexes
 * without `structures` or `bodies` is simply not offered for any object, so
 * core falls back to the loaded pool for it.
 *
 * The manifest's coverage is per file, merged over everything in it, so it
 * can only over-state one object's windows. That errs safely: an epoch no
 * file covers is a true source gap; one a file covers but has not loaded is
 * reported pending until it is, and then SPICE decides.
 */
export function residencyArchive(
  manifest: KernelManifest,
  state: (name: string) => KernelState,
): KernelArchiveProvider {
  type Entry = { name: string; coverage: { start: number; end: number }[] };
  const byStructure = new Map<number, Entry[]>();
  const byBody = new Map<number, Entry[]>();
  for (const k of manifest.kernels) {
    if (k.residency !== 'temporal' || !k.coverage?.length) continue;
    const entry = { name: k.name, coverage: k.coverage.map(([start, end]) => ({ start, end })) };
    const add = (map: Map<number, Entry[]>, ids: readonly number[] | undefined) => {
      for (const id of ids ?? []) {
        const list = map.get(id) ?? [];
        list.push(entry);
        map.set(id, list);
      }
    };
    if (k.kind === 'CK') add(byStructure, k.structures);
    if (k.kind === 'SPK') add(byBody, k.bodies);
  }
  const residency = (name: string): KernelResidencyState => {
    const s = state(name);
    return s === 'staged' ? 'pending' : s;
  };
  const answer = (list: readonly Entry[] | undefined): ArchiveKernel[] =>
    (list ?? []).map(({ name, coverage }) => ({ kernel: name, coverage, residency: residency(name) }));
  return {
    ckArchive: (idcode) => answer(byStructure.get(idcode)),
    spkArchive: (idcode) => answer(byBody.get(idcode)),
  };
}
