/**
 * Analysis for a streamed catalog (#440): Event Finder searches and profile
 * samples, from the full kernel manifest rather than the playback pool.
 *
 * The playback pool holds what the displayed epoch needs and nothing else, so
 * any analysis read from it would be partial and silently tied to the clock.
 * Here analysis gets its own, separately scoped working sets in a worker:
 *
 * - a working set for a window is every baseline kernel plus every temporal
 *   kernel whose coverage touches the window (padded a day, as for geometry
 *   searches), in canonical furnish order -- the same coverage argument the
 *   residency core makes about an epoch, made about a window. Attitude kernels
 *   are included only when asked for: every one, for an attitude-complete
 *   scope, or exactly those a search's frame closure needs (#361), decided
 *   from the manifest's segment and structure facts by the same code the eager
 *   loader uses (`frame-dependencies.ts`);
 * - a window whose working set exceeds the byte budget is split into chunks
 *   that each fit, searched one after another in the same worker, with a pad
 *   of overlap so an event near a seam is found inside some chunk, then
 *   clipped to its own chunk and merged across seams;
 * - results are plain numbers, kept by the caller independently of any pool.
 *
 * Bytes come from the same URLs playback fetches, so a kernel the browser has
 * already fetched is served from its HTTP cache; nothing here claims it was.
 */
import type { EtInterval, GeometryFinderProvider } from '@cosmolabe/core';
import type { GeometrySearch, GeometrySearchScope, KernelSource } from '@cosmolabe/three';
import { KERNEL_WINDOW_PAD_SECONDS, kernelSetKey, type KernelWindow } from './geometry-kernels';
import type { KernelManifest, ManifestKernel } from './kernel-residency';
import {
  frameClosure,
  type DependencyEnvironment,
  type DependencyKernel,
  type FrameClosure,
  type SearchDependencies,
  type TextKernelFrames,
  type Unknown,
} from './frame-dependencies';

const MB = 1024 * 1024;

export interface StreamedScope extends GeometrySearchScope {
  readonly window: KernelWindow;
  readonly attitude: boolean;
  /** What the search reads, when its frame closure decided the attitude kernels. */
  readonly deps?: SearchDependencies;
  readonly pool?: AlternatePool;
}

/** Every attitude kernel (true), none (false), or a search's frame closure. */
export type AttitudeSelection = boolean | SearchDependencies;

const TEXT_KINDS = new Set(['LSK', 'FK', 'SCLK', 'IK', 'PCK', 'MK']);

/**
 * What the manifest says about one kernel, for the frame closure. Facts the
 * manifest does not record stay 'unknown', and the closure treats those
 * conservatively: an older manifest with no segment frames cannot prove a
 * search position-only.
 */
export function manifestDependencyKernel(
  k: ManifestKernel,
  textFrames?: TextKernelFrames | Unknown,
): DependencyKernel {
  const coverage = k.coverage?.map(([start, end]) => ({ start, end })) ?? null;
  const kind: DependencyKernel['kind'] = k.kind === 'SPK' || k.kind === 'CK' || k.kind === 'BPCK'
    ? k.kind : TEXT_KINDS.has(k.kind) ? 'TEXT' : 'OTHER';
  if (kind === 'SPK') {
    return {
      name: k.name, kind, coverage,
      spk: k.spk ? k.spk.flatMap((c) => c.windows.map(([start, end]) => ({ body: c.body, center: c.center, frame: c.frame, start, end }))) : 'unknown',
    };
  }
  if (kind === 'CK') {
    const ck = k.ck
      ? k.ck.map((c) => ({ id: c.id, references: c.references ?? 'unknown' as const, coverage: c.windows.map(([start, end]) => ({ start, end })) }))
      : k.structures
        ? k.structures.map((id) => ({ id, references: 'unknown' as const, coverage }))
        : 'unknown' as const;
    return { name: k.name, kind, coverage, ck };
  }
  if (kind === 'TEXT') return { name: k.name, kind, coverage: null, frames: textFrames ?? 'unknown' };
  return { name: k.name, kind, coverage };
}

/**
 * Another solution's kernels over the scene's baseline: its own temporal
 * kernels instead of the scene's, and its own kernels of `replacesKinds` in
 * place of the scene's. Nothing of the scene's temporal set is loaded, so a
 * gap in the alternative fails instead of falling back to the scene's data.
 */
export interface AlternatePool {
  /** Identity of the source, e.g. its manifest URL. */
  readonly id: string;
  readonly replacesKinds: readonly string[];
  readonly kernels: readonly { name: string; url: string; bytes?: number; sha256?: string }[];
}

export interface StreamedAnalysisOptions {
  /** Decoded bytes of temporal kernels one working set may hold. */
  readonly budgetBytes?: number;
  readonly pad?: number;
}

/** The kernels and chunks analysis over a window needs. Pure: no worker, no network. */
export class StreamedAnalysisPlan {
  readonly budgetBytes: number;
  readonly pad: number;

  private env: DependencyEnvironment = { bodyId: () => null };
  private readonly textFrames = new Map<string, TextKernelFrames | Unknown>();
  private dependencyKernelsMemo: DependencyKernel[] | null = null;
  private readonly closures = new Map<string, FrameClosure>();

  constructor(
    readonly manifest: KernelManifest,
    private readonly manifestUrl: string,
    opts: StreamedAnalysisOptions = {},
  ) {
    this.budgetBytes = opts.budgetBytes ?? 400 * MB;
    this.pad = opts.pad ?? KERNEL_WINDOW_PAD_SECONDS;
  }

  /** How the closure names bodies and frames: the scene's main-thread instance. */
  setEnvironment(env: DependencyEnvironment): void {
    this.env = env;
    this.closures.clear();
  }

  /**
   * A text kernel's frame and clock assignments, read when it was furnished.
   * Text kernels are always resident in a streamed scene, so every one is
   * noted before a search; one that is not is treated as unknown.
   */
  noteTextKernel(name: string, frames: TextKernelFrames | Unknown): void {
    this.textFrames.set(name, frames);
    this.dependencyKernelsMemo = null;
    this.closures.clear();
  }

  private dependencyKernels(): DependencyKernel[] {
    this.dependencyKernelsMemo ??= this.manifest.kernels.map((k) => manifestDependencyKernel(k, this.textFrames.get(k.name)));
    return this.dependencyKernelsMemo;
  }

  /** The frame closure of a search over `window` reading `deps`, against the full manifest. */
  closure(window: KernelWindow, deps: SearchDependencies): FrameClosure {
    const key = `${window.start}|${window.end}|${deps.bodies.join(',')}|${(deps.frames ?? []).join(',')}`;
    let closure = this.closures.get(key);
    if (!closure) {
      closure = frameClosure(this.dependencyKernels(), deps, window, this.env, this.pad);
      if (this.closures.size > 256) this.closures.clear();
      this.closures.set(key, closure);
    }
    return closure;
  }

  /**
   * Every kernel analysis over `window` can reach, in canonical order:
   * baseline, temporal SPKs covering the window, and attitude kernels by
   * `attitude` -- all that cover the window, none, or a search's closure.
   */
  kernelsFor(window: KernelWindow, attitude: AttitudeSelection = false): ManifestKernel[] {
    const start = window.start - this.pad;
    const end = window.end + this.pad;
    const closure = typeof attitude === 'object' ? new Set(this.closure(window, attitude).kernels) : null;
    return this.manifest.kernels.filter((k, i) => {
      if (k.residency !== 'temporal') return true;
      if (closure?.has(i)) return true;
      if (k.kind === 'CK' && attitude !== true) return false;
      return (k.coverage ?? []).some(([s, e]) => e >= start && s <= end);
    });
  }

  temporalBytes(window: KernelWindow, attitude: AttitudeSelection = false): number {
    return this.kernelsFor(window, attitude).reduce((s, k) => s + (k.residency === 'temporal' ? k.bytes ?? 0 : 0), 0);
  }

  scope(window: KernelWindow, attitude: AttitudeSelection = false, pool?: AlternatePool): StreamedScope {
    const deps = typeof attitude === 'object' ? attitude : undefined;
    const flag = attitude === true;
    if (pool) {
      const names = [...this.poolBaseline(pool).map((k) => k.name), ...pool.kernels.map((k) => k.name)];
      return { key: `${pool.id}|${kernelSetKey(names)}`, window, attitude: flag, pool };
    }
    const names = this.kernelsFor(window, attitude).map((k) => k.name);
    return { key: kernelSetKey(names), window, attitude: flag, ...(deps ? { deps } : {}) };
  }

  private poolBaseline(pool: AlternatePool): ManifestKernel[] {
    return this.manifest.kernels.filter((k) => k.residency !== 'temporal' && !pool.replacesKinds.includes(k.kind));
  }

  /** Canonical worker sources, including the manifest's decoded identity checks. */
  sourcesFor(scope: StreamedScope): KernelSource[] {
    const scene = scope.pool ? this.poolBaseline(scope.pool) : this.kernelsFor(scope.window, scope.deps ?? scope.attitude);
    return [...scene.map(({ name, url, bytes, sha256 }) => ({
      name, url: new URL(url, this.manifestUrl).href, bytes, sha256,
    })), ...scope.pool?.kernels ?? []];
  }

  /**
   * Split `window` into consecutive chunks whose working sets each fit the
   * budget (greedy, by bisection on the chunk end). A chunk never shrinks below
   * `minSpan`, so a single huge kernel still yields a chunk -- over budget, and
   * said so by {@link temporalBytes}, rather than an endless split.
   *
   * `searchPad` is the extra span each chunk is searched over on either side;
   * the budget is planned for the padded window, and for the attitude kernels
   * `attitude` selects there, because that is the set each chunk's worker
   * will actually hold.
   */
  chunks(window: KernelWindow, attitude: AttitudeSelection = false, minSpan = 86_400, searchPad = 0): KernelWindow[] {
    if (window.start === window.end) return [window];
    const bytes = (start: number, end: number) =>
      this.temporalBytes({ start: start - searchPad, end: end + searchPad }, attitude);
    const out: KernelWindow[] = [];
    let start = window.start;
    while (start < window.end) {
      if (bytes(start, window.end) <= this.budgetBytes) {
        out.push({ start, end: window.end });
        break;
      }
      let lo = Math.min(window.end, start + minSpan);
      let hi = window.end;
      if (bytes(start, lo) <= this.budgetBytes) {
        for (let i = 0; i < 40 && hi - lo > 3600; i++) {
          const mid = (lo + hi) / 2;
          if (bytes(start, mid) <= this.budgetBytes) lo = mid;
          else hi = mid;
        }
      }
      out.push({ start, end: lo });
      start = lo;
    }
    return out;
  }

  /** The span the manifest's position kernels cover (first to last SPK coverage). */
  get span(): KernelWindow | null {
    let start = Infinity;
    let end = -Infinity;
    for (const k of this.manifest.kernels) {
      if (k.kind !== 'SPK' || k.residency !== 'temporal') continue;
      for (const [s, e] of k.coverage ?? []) {
        start = Math.min(start, s);
        end = Math.max(end, e);
      }
    }
    return Number.isFinite(start) ? { start, end } : null;
  }
}

/** Merge intervals that touch or overlap (inputs in any order). */
export function mergeIntervals(list: readonly EtInterval[], tolerance = 1e-6): EtInterval[] {
  const sorted = [...list].sort((a, b) => a.start - b.start);
  const out: EtInterval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end + tolerance) last.end = Math.max(last.end, iv.end);
    else out.push({ start: iv.start, end: iv.end });
  }
  return out;
}

/** Clip intervals to [start, end]; a zero-length interval (an instant) is kept if its time lies in [start, end). */
export function clipIntervals(list: readonly EtInterval[], start: number, end: number, last: boolean): EtInterval[] {
  const out: EtInterval[] = [];
  for (const iv of list) {
    if (iv.start === iv.end) {
      if (iv.start >= start && (iv.start < end || (last && iv.start <= end))) out.push(iv);
      continue;
    }
    const a = Math.max(iv.start, start);
    const b = Math.min(iv.end, end);
    if (b > a) out.push({ start: a, end: b });
  }
  return out;
}

/** Intersect a confinement window list with [start, end]. */
function confine(cnfine: readonly EtInterval[], start: number, end: number): EtInterval[] {
  return cnfine.map((w) => ({ start: Math.max(w.start, start), end: Math.min(w.end, end) })).filter((w) => w.end > w.start);
}

export class ChunkedSearchUnsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChunkedSearchUnsupported';
  }
}

/**
 * A provider that runs each GF call chunk by chunk over the confinement
 * window's span, each chunk in a worker furnished for that chunk alone.
 *
 * Relational conditions and local extrema are found per padded chunk, clipped
 * to the chunk and merged across seams: exactly the eager answer as long as
 * the pad exceeds the search step (an extremum within a step of a seam is
 * inside the padded chunk either way). A global extremum (ABSMIN/ABSMAX) is
 * only combined for distance with no adjustment, by comparing each chunk's
 * extremum's range; anything else that cannot be combined is refused, never
 * answered from one chunk.
 *
 * `deps` is what the search reads (#361). Each chunk's working set then holds
 * the attitude kernels its frame closure needs over that chunk's padded
 * window, the chunks are planned with those kernels counted, and lookups after
 * the search use the same scopes. Without it the working sets are
 * position-only.
 */
export function chunkedProvider(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  onProgress?: (fraction: number) => void,
  deps?: SearchDependencies | null,
): { provider: GeometryFinderProvider; cancel(): void; readonly cancelled: boolean; readonly chunks: number } {
  const selection: AttitudeSelection = deps ?? false;
  /** Chunks planned for one search pad: the budget covers each padded chunk. */
  const plannedFor = new Map<number, KernelWindow[]>();
  const chunksFor = (pad: number): KernelWindow[] => {
    let planned = plannedFor.get(pad);
    if (!planned) {
      planned = plan.chunks(window, selection, 86_400, pad);
      plannedFor.set(pad, planned);
    }
    return planned;
  };
  let chunks = chunksFor(plan.pad);
  /** Switch to the chunks planned for a search with this step, and return its pad. */
  const usePad = (step: number): number => {
    const pad = Math.max(plan.pad, 4 * step);
    const planned = chunksFor(pad);
    if (planned !== chunks) {
      chunks = planned;
      searched.clear();
    }
    return pad;
  };
  let cancelled = false;
  let active: GeometrySearch | null = null;
  /** The padded window each chunk was last searched over, so lookups reuse its worker. */
  const searched = new Map<number, KernelWindow>();

  async function perChunk<T>(
    cnfine: readonly EtInterval[],
    step: number,
    run: (p: GeometryFinderProvider, cn: EtInterval[], s: GeometrySearch) => Promise<T>,
  ): Promise<{ chunk: KernelWindow; result: T; last: boolean }[]> {
    const out: { chunk: KernelWindow; result: T; last: boolean }[] = [];
    const pad = usePad(step);
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const c = chunks[i];
      const padded = { start: c.start - pad, end: c.end + pad };
      searched.set(i, padded);
      const cn = confine(cnfine, padded.start, padded.end);
      if (cn.length === 0) continue;
      active = search(plan.scope(padded, selection));
      try {
        const result = await run(active.provider, cn, active);
        if (cancelled) throw new Error('Geometry search cancelled');
        out.push({ chunk: c, result, last: i === chunks.length - 1 });
      } finally {
        active.finish();
        active = null;
      }
      onProgress?.((i + 1) / chunks.length);
    }
    return out;
  }


  // Written out per call rather than generically: each GF routine has its own
  // argument list, and the chunking only touches `cnfine`.
  async function run(
    relate: string,
    step: number,
    adjust: number,
    cnfine: readonly EtInterval[],
    call: (p: GeometryFinderProvider, cn: EtInterval[]) => Promise<EtInterval[]> | EtInterval[],
    rangeOf?: (p: GeometryFinderProvider, et: number) => Promise<number> | number,
  ): Promise<EtInterval[]> {
    const rel = relate.trim().toUpperCase();
    const abs = rel === 'ABSMIN' || rel === 'ABSMAX';
    usePad(step);
    if (abs && chunks.length > 1 && (!rangeOf || adjust !== 0)) {
      throw new ChunkedSearchUnsupported(
        `A global ${rel} over this window needs ${chunks.length} separate kernel working sets, ` +
          'and this search cannot be combined across them. Narrow the window, or search for local extrema.',
      );
    }
    const parts = await perChunk(cnfine, step, async (p, cn) => {
      const intervals = await call(p, cn);
      if (cancelled) throw new Error('Geometry search cancelled');
      const values = abs && rangeOf ? await Promise.all(intervals.map((iv) => rangeOf(p, iv.start))) : [];
      return { intervals, values };
    });
    if (abs && chunks.length > 1) {
      let best: { iv: EtInterval; v: number } | null = null;
      for (const { result } of parts) {
        result.intervals.forEach((iv, i) => {
          const v = result.values[i];
          if (best === null || (rel === 'ABSMIN' ? v < best.v : v > best.v)) best = { iv, v };
        });
      }
      return best ? [(best as { iv: EtInterval }).iv] : [];
    }
    const clipped = parts.flatMap(({ chunk, result, last }) => clipIntervals(result.intervals, chunk.start, chunk.end, last));
    const instants = clipped.filter((iv) => iv.start === iv.end);
    const spans = mergeIntervals(clipped.filter((iv) => iv.end > iv.start));
    return [...spans, ...instants].sort((a, b) => a.start - b.start);
  }

  // One search handle at a time: a new handle supersedes (cancels) the last.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  const lookup = (et: number, ask: (p: GeometryFinderProvider) => Promise<number> | number) => serial(() => lookupNow(et, ask));

  async function lookupNow(et: number, ask: (p: GeometryFinderProvider) => Promise<number> | number): Promise<number> {
    if (cancelled) throw new Error('Geometry search cancelled');
    let i = chunks.findIndex((c) => et >= c.start && et <= c.end);
    if (i < 0) i = et < window.start ? 0 : chunks.length - 1;
    const c = chunks[i];
    const w = searched.get(i) ?? { start: c.start - plan.pad, end: c.end + plan.pad };
    const s = search(plan.scope(w, selection));
    active = s;
    try {
      const value = await ask(s.provider);
      if (cancelled) throw new Error('Geometry search cancelled');
      return value;
    } finally {
      active = null;
      s.finish();
    }
  }

  const unsupported = () => Promise.reject(
    new ChunkedSearchUnsupported('This streamed search requires frame dependencies outside the position kernel plan.'),
  );
  const inertial = (frame: string) => /^(J2000|ECLIPJ2000)$/i.test(frame);
  const provider: GeometryFinderProvider = {
    gfdist: (target, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfdist(target, abcorr, observer, relate, refval, adjust, step, cn),
        (p, et) => p.range!(target, abcorr, observer, et))),
    // These can depend on arbitrary target, body-fixed and instrument frames.
    // This pilot has no dependency closure for those yet.
    gfsep: (t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      s1.toUpperCase() === 'POINT' && s2.toUpperCase() === 'POINT'
        ? serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfsep(t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cn)))
        : unsupported(),
    gfoclt: unsupported,
    gfposc: (target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine) =>
      inertial(frame)
        ? serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfposc(target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cn)))
        : unsupported(),
    // Single instants: answered from the working set of the chunk that holds
    // them, as it was searched, so a lookup after a search reuses its worker.
    range: (target, abcorr, observer, et) => lookup(et, (p) => p.range!(target, abcorr, observer, et)),
    altitude: (target, abcorr, observer, et) => lookup(et, (p) => p.altitude!(target, abcorr, observer, et)),
  };

  return {
    provider,
    get chunks() {
      return chunks.length;
    },
    get cancelled() {
      return cancelled;
    },
    cancel() {
      cancelled = true;
      active?.cancel();
    },
  };
}
