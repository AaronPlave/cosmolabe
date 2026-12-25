/**
 * The kernels an eager scene's geometry worker is furnished with for one search.
 *
 * The position kernels that can reach the window (`geometry-kernels.ts`), plus
 * the frame, clock and attitude kernels the search's SPK chains depend on
 * (`search-frame-closure.ts`, #361), in furnish order. Streamed scenes make the
 * same decision from their manifest (`streamed-analysis.ts`).
 *
 * The loader calls this with the live main-thread instance; tests call it with
 * a real one, which is the point of keeping it out of `loader.ts`.
 */
import type { HeritageSpice } from '@cosmolabe/frames';
import { KERNEL_WINDOW_PAD_SECONDS, kernelsForWindow, type KernelWindow } from './geometry-kernels';
import {
  frameClosure,
  textKernelFrames,
  type CkStructure,
  type DependencyEnvironment,
  type DependencyKernel,
  type FrameClosure,
  type SearchDependencies,
  type SpkChainFact,
  type TextKernelFrames,
  type Unknown,
} from './search-frame-closure';
import { isWorkerKernel, type FurnishedKernel } from './kernel-set';

/** The facts about a kernel that never change with the rest of the pool, measured once when it is furnished. */
export interface KernelFacts {
  readonly kind: DependencyKernel['kind'];
  /** Frame and clock assignments, for a text kernel. */
  readonly frames?: TextKernelFrames | Unknown;
  /**
   * Structures and their base frames, for a C-kernel. Coverage is not kept:
   * in TDB it depends on the clock pool, which a later kernel can change, so
   * it is measured when a search asks, against the pool as it is then.
   */
  readonly ck?: readonly CkStructure[] | Unknown;
  /** A text kernel's kind by its `KPL/` id word (LSK, PCK, FK, IK, SCLK, MK), or null when it has none. */
  readonly textKind?: string | null;
}

/** What {@link measureKernelFacts} asks of the instance the kernel was furnished into. */
export type FactsSource = Pick<HeritageSpice, 'ckobj' | 'ckSegments'> & Partial<Pick<HeritageSpice, 'kernelType'>>;

/**
 * Kernel kind from its id word: what decides how it can matter to a frame
 * chain. UNKNOWN for a binary kernel the id word does not settle -- a legacy
 * `NAIF/DAF` file is an SPK, a CK or a binary PCK, and only CSPICE's own
 * identification ({@link kindFromSpice}) says which.
 */
export function kernelKindOf(bytes: Uint8Array): DependencyKernel['kind'] {
  const head = new TextDecoder().decode(bytes.subarray(0, 8)).trimEnd();
  if (head === 'DAF/SPK') return 'SPK';
  if (head === 'DAF/CK') return 'CK';
  if (head === 'DAF/PCK') return 'BPCK';
  if (/^DAS\/(DSK|EK)/.test(head) || head === 'DAF/EK') return 'OTHER';
  if (/^(DAF\/|DAS\/|NAIF)/.test(head)) return 'UNKNOWN';
  return 'TEXT';
}

/**
 * A text kernel's kind from its `KPL/<kind>` id word. Older text kernels often
 * have none: one whose every assignment defines frames, clocks or instruments
 * reads as FK (or SCLK, when it only defines clocks); anything else is null,
 * unknown.
 */
export function textKindOf(bytes: Uint8Array): string | null {
  const text = new TextDecoder().decode(bytes);
  const head = /^KPL\/([A-Z]+)/.exec(text);
  if (head) return head[1]!;
  const names = [...text.matchAll(/^\s*([A-Za-z][\w\-+]*?)\s*\+?=/gm)].map((m) => m[1]!.toUpperCase());
  if (names.length === 0) return null;
  if (names.every((n) => /^SCLK/.test(n))) return 'SCLK';
  return names.every((n) => /^(FRAME_|TKFRAME_|CK_|SCLK|INS-?\d)/.test(n)) ? 'FK' : null;
}

/** A kind from the type CSPICE recorded when it furnished the file (kdata_c). */
export function kindFromSpice(type: string | null | undefined): DependencyKernel['kind'] {
  switch (type?.trim().toUpperCase()) {
    case 'SPK': return 'SPK';
    case 'CK': return 'CK';
    case 'PCK': return 'BPCK';
    case 'TEXT': return 'TEXT';
    case 'DSK': case 'EK': return 'OTHER';
    default: return 'UNKNOWN';
  }
}

/**
 * The immutable facts of a furnished kernel. Never throws: a fact that cannot
 * be read is recorded as 'unknown', and the kernel itself stays furnished.
 */
export function measureKernelFacts(s: FactsSource, name: string, bytes: ArrayBuffer | Uint8Array): KernelFacts {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let kind = kernelKindOf(view);
  if (kind === 'UNKNOWN') {
    try { kind = kindFromSpice(s.kernelType?.(name)); } catch { /* stays unknown */ }
  }
  if (kind === 'TEXT') return { kind, frames: textKernelFrames(view) ?? [], textKind: textKindOf(view) };
  if (kind !== 'CK') return { kind };
  try {
    const segments = s.ckSegments(name);
    const ck = s.ckobj(name).map((id) => ({
      id,
      references: [...new Set(segments.filter((g) => g.inst === id).map((g) => g.reference))],
      coverage: null,
    }));
    return { kind, ck };
  } catch {
    return { kind, ck: 'unknown' };
  }
}

/** Kind for an entry made without facts (older call sites, tests): from its name. */
function kindOf(k: FurnishedKernel): DependencyKernel['kind'] {
  if (k.kind) return k.kind;
  const lower = k.name.toLowerCase().replace(/\.gz$/, '');
  if (/\.(bsp|spk)$/.test(lower)) return 'SPK';
  if (/\.(bc|ck)$/.test(lower)) return 'CK';
  if (lower.endsWith('.bpc')) return 'BPCK';
  if (/\.(bds|dsk|bes)$/.test(lower)) return 'OTHER';
  return 'TEXT';
}

/**
 * Whether a kernel belongs to every search's base set: position kernels,
 * leapseconds and text PCKs, by what the kernel is. A measured SPK is one
 * whatever its name; so is a kernel of unknown type (it may be one); a text
 * kernel is unless its id word says it is a frame, instrument, clock or meta
 * kernel, which the frame closure adds when a search needs it. An entry made
 * without measured facts is judged by its name, as the trajectory cache is
 * (`workerKernels`).
 */
function isSearchBase(k: FurnishedKernel): boolean {
  if (isWorkerKernel(k.name)) return true;
  if (!k.kind) return false;
  if (k.kind === 'SPK' || k.kind === 'UNKNOWN') return true;
  if (k.kind === 'TEXT') return !['FK', 'IK', 'SCLK', 'MK'].includes(k.textKind ?? '');
  return false;
}

/** The instance a plan is made against: the main thread's, with everything furnished. */
export type PlanSpice = Pick<HeritageSpice, 'spkSegments' | 'bodn2c' | 'namfrm' | 'frmnam' | 'ckFileCoverage' | 'totalLoaded'>;

/**
 * CK coverage per (kernel, structure), measured against the pool as it is
 * when a search asks and reused until the pool changes. Keyed by instance and
 * loaded-kernel count: a scene gets a new instance, and a dropped kernel --
 * which can redefine a clock -- changes the count.
 */
const ckCoverageCache = new WeakMap<object, { loaded: number; values: Map<string, readonly KernelWindow[] | null> }>();

function ckCoverageOf(s: PlanSpice, name: string, structure: number): readonly KernelWindow[] | null {
  const loaded = s.totalLoaded();
  let cache = ckCoverageCache.get(s);
  if (!cache || cache.loaded !== loaded) {
    cache = { loaded, values: new Map() };
    ckCoverageCache.set(s, cache);
  }
  const key = `${name}\n${structure}`;
  if (!cache.values.has(key)) {
    let value: readonly KernelWindow[] | null;
    try {
      // Interpolation intervals, not segment bounds: a gap inside a segment is a gap.
      value = s.ckFileCoverage(name, structure, { level: 'INTERVAL' }).map(({ start, end }) => ({ start, end }));
    } catch {
      // No clock to convert through (yet): coverage unknown, so the kernel is kept.
      value = null;
    }
    cache.values.set(key, value);
  }
  return cache.values.get(key)!;
}

/** NAIF id for a SPICE body name or an id written as a number. */
export function spiceBodyId(s: Pick<HeritageSpice, 'bodn2c'>, name: string): number | null {
  const trimmed = name.trim();
  if (/^[+-]?\d+$/.test(trimmed)) return Number(trimmed);
  try {
    return s.bodn2c(trimmed);
  } catch {
    return null;
  }
}

/** The environment the closure names things through: the given instance. */
export function spiceEnvironment(s: Pick<HeritageSpice, 'bodn2c' | 'namfrm' | 'frmnam'>): DependencyEnvironment {
  return {
    bodyId: (name) => spiceBodyId(s, name),
    frameId: (name) => {
      try { return s.namfrm(name); } catch { return null; }
    },
    frameKnown: (id) => {
      try { return s.frmnam(id) !== null; } catch { return false; }
    },
  };
}

/** Light time assumed when it cannot be measured: about 40 AU, past Pluto at its farthest from the Sun. */
export const LIGHT_TIME_FALLBACK_SECONDS = 20_000;

/**
 * A search's dependencies in NAIF ids, from the geometry an event kind
 * declares (`eventGeometry`), with bodies already named as the search's
 * provider will name them: every observer and target it reads states of
 * (a name `s` cannot resolve is recorded as unresolved, never dropped),
 * the frames it reads directly, and -- when a vector is aberration-corrected
 * and `window` is given -- the longest light time between its bodies, so the
 * closure covers the epochs a corrected state is read at.
 *
 * The light time is measured on `s` at the window's ends and middle, with a
 * margin. Where `s` cannot place the bodies (a streamed scene's playback pool
 * holds only what the displayed epoch needs), {@link LIGHT_TIME_FALLBACK_SECONDS}
 * is assumed -- beyond any planet, and
 * added to a pad that is already a day.
 */
export function searchDependenciesOf(
  geometry: {
    vectors: readonly { target: string; observer: string; abcorr?: string; readAt?: { target: string; observer: string; abcorr?: string } }[];
    frames?: readonly string[];
  },
  s: Pick<HeritageSpice, 'bodn2c'> & Partial<Pick<HeritageSpice, 'spkpos'>>,
  window?: KernelWindow,
): SearchDependencies {
  const bodies = new Set<number>();
  const unresolved: string[] = [];
  /** The longest light time one vector's correction reaches across over the window, or 0 uncorrected. */
  const lightTimeOf = (v: { target: string; observer: string; abcorr?: string }): number => {
    const corrected = v.abcorr !== undefined && v.abcorr.trim().toUpperCase() !== 'NONE';
    if (!corrected || !window) return 0;
    let lt = 0;
    for (const et of [window.start, (window.start + window.end) / 2, window.end]) {
      try {
        lt = Math.max(lt, 1.1 * s.spkpos!(v.target, et, 'J2000', 'NONE', v.observer).lightTime + 60);
      } catch {
        lt = Math.max(lt, LIGHT_TIME_FALLBACK_SECONDS);
      }
    }
    return lt;
  };
  let lightTime = 0;
  for (const v of geometry.vectors) {
    // A vector read at another's corrected epoch (phase angle's illuminator)
    // reads that vector's bodies too, up to both light times away.
    const reads = v.readAt ? [v, v.readAt] : [v];
    for (const r of reads) {
      for (const name of [r.target, r.observer]) {
        const id = spiceBodyId(s, name);
        if (id !== null) bodies.add(id);
        else if (!unresolved.includes(name)) unresolved.push(name);
      }
    }
    lightTime = Math.max(lightTime, reads.reduce((sum, r) => sum + lightTimeOf(r), 0));
  }
  return {
    bodies: [...bodies],
    frames: geometry.frames ?? [],
    ...(lightTime > 0 ? { lightTime } : {}),
    // A name the instance cannot place is not "nothing to read": it selects everything.
    ...(unresolved.length ? { unresolved: unresolved.map((name) => `no NAIF id for "${name}"`) } : {}),
  };
}

export interface SearchKernelPlan {
  /** Kernels for the worker, by name, in furnish order. */
  readonly names: readonly string[];
  /** The frame closure, or null when the search's dependencies were not given. */
  readonly closure: FrameClosure | null;
}

/**
 * The kernels for a search over `window` reading `deps`: position kernels
 * that reach the window, plus the frame closure, in furnish order. Without
 * `deps` the set is position-only, as for a caller that cannot say what it
 * reads.
 */
export function eagerSearchKernels(
  furnished: readonly FurnishedKernel[],
  s: PlanSpice,
  window: KernelWindow,
  deps: SearchDependencies | null,
): SearchKernelPlan {
  // Corrected states are read up to a light time away from the search epochs.
  const pad = KERNEL_WINDOW_PAD_SECONDS + Math.max(0, deps?.lightTime ?? 0);
  const reachable = kernelsForWindow(furnished.filter(isSearchBase), (e) => e.coverage, window, pad);
  if (!deps) return { names: reachable.map((k) => k.name), closure: null };

  const segmentsByFile = new Map<string, SpkChainFact[]>();
  let segmentsKnown = true;
  try {
    for (const seg of s.spkSegments()) {
      const list = segmentsByFile.get(seg.file) ?? [];
      list.push({ body: seg.body, center: seg.center, frame: seg.frame, start: seg.start, end: seg.end });
      segmentsByFile.set(seg.file, list);
    }
  } catch {
    segmentsKnown = false;
  }
  const kernels: DependencyKernel[] = furnished.map((k) => {
    const kind = kindOf(k);
    return {
      name: k.name,
      kind,
      coverage: k.coverage,
      spk: kind === 'SPK' ? (segmentsKnown ? segmentsByFile.get(k.name) ?? 'unknown' : 'unknown') : undefined,
      // One fact per descriptor, in each file's DAF order (kdata_c, then the summaries).
      spkOrdered: kind === 'SPK',
      ck: kind === 'CK' ? k.ck ?? 'unknown' : undefined,
      frames: kind === 'TEXT' ? k.frames ?? 'unknown' : undefined,
    };
  });
  const env: DependencyEnvironment = {
    ...spiceEnvironment(s),
    ckCoverage: (index, structure) => ckCoverageOf(s, furnished[index]!.name, structure),
  };
  const closure = frameClosure(kernels, deps, window, env);
  const keep = new Set<FurnishedKernel>(reachable);
  for (const i of closure.kernels) keep.add(furnished[i]!);
  return { names: furnished.filter((k) => keep.has(k)).map((k) => k.name), closure };
}
