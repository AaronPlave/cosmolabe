/**
 * What a scene's SPICE instance is furnished with, and in what order.
 *
 * A scene load builds a *new* SPICE instance rather than editing the old one
 * into shape (#70). That is the whole design, and it is what keeps this file
 * small: there is no unloading, so there is nothing here about what CSPICE does
 * with a kernel furnished twice, or with an `unload` that fails, or with two
 * files staged under one name. The instance a scene runs on holds exactly the
 * kernels that scene should have, because it has never held anything else.
 *
 * What is left is order, which is the one thing a fresh instance does not give
 * for free. Furnish order *is* kernel precedence -- two SPKs covering the same
 * body, later wins -- and the workers hold their own CSPICE instances that have
 * to reproduce the main thread's order exactly, or the same search answers a
 * different question depending on which path ran it (#68). So the furnish list
 * is decided once, up front, and both sides are built from it.
 */

import { kernelNameFromUrl } from '@cosmolabe/frames';
import type { KernelWindow } from './geometry-kernels';
import type { CkStructure, TextKernelFrames } from './frame-dependencies';

/** A kernel a worker can be given: fetched by URL, or read from a dropped file. */
export type KernelSourceRef = { url: string } | { file: File };

/** One kernel furnished into the current instance. */
export interface FurnishedKernel {
  readonly source: KernelSourceRef;
  /** The name SPICE knows it by. */
  readonly name: string;
  /**
   * What it covers, measured when it was furnished, or null for a kernel with
   * no coverage to report.
   *
   * Carried here rather than looked up by name when a search needs it. The
   * lookup would ask SPICE about whatever is staged under that name in the
   * instance that exists *now*, which after a scene switch is a different
   * instance entirely -- and it needed a cache, and the cache needed
   * invalidating. This cannot go stale: coverage is a property of the bytes,
   * and the entry is discarded with the instance it describes.
   */
  readonly coverage: readonly KernelWindow[] | null;
  /**
   * The frame and clock definitions a text kernel makes, or null/absent for
   * any other kernel. Measured from its bytes when it was furnished, for the
   * same reason as {@link coverage}: what a search's frames depend on is a
   * property of the kernels, and is decided per search (`frame-dependencies.ts`).
   */
  readonly frames?: TextKernelFrames | null;
  /**
   * The structures a C-kernel orients, their base frames and coverage;
   * 'unreadable' for a CK whose structures could not be listed; null/absent
   * for any other kernel.
   */
  readonly attitude?: readonly CkStructure[] | 'unreadable' | null;
}

/**
 * The kernel types every SPICE worker is furnished with.
 *
 * Ephemeris, leapseconds and text PCK: what a trajectory cache needs, and what
 * a geometry-event search needs as long as the SPK chains it reads stay in
 * inertial frames — `gfdist` over an observer→target distance reads SPK and
 * LSK, and body shapes come from the text PCK. Attitude (`.bc`), frame (`.tf`),
 * clock (`.tsc`) and instrument (`.ti`) kernels are not in this base set: they
 * are the expensive ones, and most searches never read them.
 *
 * Some searches do. A segment expressed in a CK frame (Rosetta's bus origin,
 * #361) needs that frame's definition, clock and attitude even for a plain
 * distance. The geometry worker gets exactly those on top of this set, per
 * search, from `frame-dependencies.ts`; nothing else is added to it.
 */
const WORKER_KERNEL_EXTS = ['.bsp', '.tls', '.tpc'];

export function isWorkerKernel(name: string): boolean {
  const lower = name.toLowerCase().replace(/\.gz$/, '');
  return WORKER_KERNEL_EXTS.some((ext) => lower.endsWith(ext));
}

/**
 * The name SPICE knows a kernel by.
 *
 * It has to match what was handed to `furnish`, and it has to be what the
 * workers call the same kernel, or the two sets cannot be compared. So a URL
 * goes through the adapter's own `kernelNameFromUrl` rather than a second
 * basename rule here -- a signed URL whose query string one side kept and the
 * other dropped would be furnished under two names, and nothing would say so.
 * A dropped file is furnished under its own name, verbatim.
 */
export function kernelName(source: KernelSourceRef): string {
  return 'url' in source ? kernelNameFromUrl(source.url) : source.file.name;
}

/**
 * The order to furnish a scene in: the user's kernels, then the catalog's.
 *
 * Both halves matter. Kernels the user dropped in with no catalog are theirs
 * and outlive any one scene, so they go into every instance built after them;
 * putting them first lets the scene's own catalog override them where the two
 * describe the same thing, which is the right way round for a scene the user
 * asked to load.
 *
 * A name appearing twice is reduced to its last occurrence, in that
 * occurrence's place. Not an optimisation: the wasm build stages every kernel
 * at `/kernels/<name>`, so furnishing two different kernels under one name does
 * not give the instance two files -- it overwrites the bytes of one CSPICE
 * already has open, and what the instance answers afterwards stops being
 * describable. Keeping the last is what "later wins" means when only one can be
 * there, and it is why a catalog's kernel displaces a user's of the same name
 * rather than colliding with it.
 */
export function furnishOrder<T>(
  userKernels: readonly T[],
  catalogKernels: readonly T[],
  nameOf: (kernel: T) => string,
): T[] {
  const ordered = [...userKernels, ...catalogKernels];
  const seen = new Set<string>();
  const kept: T[] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const name = nameOf(ordered[i]);
    if (seen.has(name)) continue;
    seen.add(name);
    kept.push(ordered[i]);
  }
  return kept.reverse();
}

/**
 * What the workers are furnished with: the same list, same order, minus the
 * kernel types no worker reads.
 *
 * A filter over the one list rather than a list of its own, so the two cannot
 * disagree about order -- a subsequence cannot contradict the sequence it came
 * from.
 */
export function workerKernels(furnished: readonly FurnishedKernel[]): FurnishedKernel[] {
  return furnished.filter((k) => isWorkerKernel(k.name));
}
