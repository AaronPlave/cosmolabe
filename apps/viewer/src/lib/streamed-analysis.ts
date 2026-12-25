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
 *   are included only when asked for: every one, those of given structures
 *   (#471), or exactly those a search's frame closure needs (#361), decided
 *   from the manifest's segment and structure facts by the same code the eager
 *   loader uses (`search-frame-closure.ts`);
 * - a window whose working set exceeds the byte budget is split into chunks
 *   that each fit, searched one after another in the same worker, with a pad
 *   of overlap so an event near a seam is found inside some chunk, then
 *   clipped to its own chunk and merged across seams. The budget is a limit,
 *   not a goal: a working set that cannot be made to fit, however short its
 *   chunk, or whose size is unknown, is refused with {@link AnalysisBudgetError}
 *   before anything is fetched or furnished, for searches, lookups and
 *   profiles alike;
 * - results are plain numbers, kept by the caller independently of any pool.
 *
 * Bytes come from the same URLs playback fetches, so a kernel the browser has
 * already fetched is served from its HTTP cache; nothing here claims it was.
 */
import { windowOutsideCoverage, type CoverageAssessment, type EtInterval, type EventGeometryDependencies, type GeometryFinderProvider } from '@cosmolabe/core';
import type { GeometrySearch, GeometrySearchScope, KernelSource } from '@cosmolabe/three';
import { KERNEL_WINDOW_PAD_SECONDS, kernelSetKey, type KernelWindow } from './geometry-kernels';
import type { KernelManifest, ManifestKernel } from './kernel-residency';
import { ckKernelWanted } from './frame-dependencies';
import {
  frameClosure,
  type DependencyEnvironment,
  type DependencyKernel,
  type FrameClosure,
  type SearchDependencies,
  type TextKernelFrames,
  type Unknown,
} from './search-frame-closure';

const MB = 1024 * 1024;

/**
 * Which attitude (CK) kernels a working set includes: none, all, or only
 * those covering these structures (e.g. the CK a site's body-fixed frame is
 * defined through, #471), so one frame's dependency does not bring in a whole
 * mission's attitude history.
 */
export type AttitudeScope = boolean | { readonly structures: readonly number[] };
const attitudeKey = (attitude: AttitudeScope) => typeof attitude === 'boolean' ? '' : `|ck:${[...attitude.structures].sort((a, b) => a - b).join(',')}`;

/** An attitude scope, or a search's dependencies, whose frame closure decides the attitude kernels (#361). */
export type AttitudeSelection = AttitudeScope | SearchDependencies;
const isDependencies = (a: AttitudeSelection): a is SearchDependencies => typeof a === 'object' && 'bodies' in a;

export interface StreamedScope extends GeometrySearchScope {
  readonly window: KernelWindow;
  readonly attitude: AttitudeScope;
  /** What the search reads, when its frame closure decided the attitude kernels. */
  readonly deps?: SearchDependencies;
  readonly pool?: AlternatePool;
}

const TEXT_KINDS = new Set(['LSK', 'FK', 'SCLK', 'IK', 'PCK', 'MK']);
/** Manifest kinds that hold neither positions, attitude nor frame definitions. */
const INERT_KINDS = new Set(['DSK', 'EK']);

/**
 * What the manifest says about one kernel, for the frame closure. Facts the
 * manifest does not record stay 'unknown', and the closure treats those
 * conservatively: an older manifest with no segment frames cannot prove a
 * search position-only, and a kind it does not know could be anything.
 *
 * The manifest's `spk` chains are a set: grouped by (body, center, frame) with
 * merged windows, they keep no descriptor order, so no segment in a file is
 * taken to override another in the same file (`spkOrdered` stays false).
 */
export function manifestDependencyKernel(
  k: ManifestKernel,
  noted?: KernelNote,
): DependencyKernel {
  const coverage = k.coverage?.map(([start, end]) => ({ start, end })) ?? null;
  const listed: DependencyKernel['kind'] = k.kind === 'SPK' || k.kind === 'CK' || k.kind === 'BPCK'
    ? k.kind : TEXT_KINDS.has(k.kind) ? 'TEXT' : INERT_KINDS.has(k.kind) ? 'OTHER' : 'UNKNOWN';
  // The bytes, once seen, say what a file is better than its listed kind does
  // (a binary PCK filed with the text PCKs, say).
  // A binary file the id word cannot place (legacy NAIF/DAF) stays unknown.
  const kind = !noted || noted.kind === listed || listed === 'SPK' || listed === 'CK' ? listed
    : noted.kind === 'UNKNOWN' ? (listed === 'TEXT' ? 'UNKNOWN' : listed)
      : noted.kind;
  const textFrames = noted ? (noted.frames ?? []) : undefined;
  if (kind === 'SPK') {
    // A chain without its center or frame (some manifests record bodies'
    // chains without frames) says nothing about frames: unknown.
    const complete = k.spk?.every((c) => Number.isInteger(c.center) && Number.isInteger(c.frame) && Array.isArray(c.windows));
    return {
      name: k.name, kind, coverage,
      spk: k.spk && complete
        ? k.spk.flatMap((c) => c.windows!.map(([start, end]) => ({ body: c.body, center: c.center!, frame: c.frame!, start, end })))
        : 'unknown',
      spkOrdered: false,
    };
  }
  if (kind === 'CK') {
    const ck = k.ck
      ? k.ck.map((c) => ({
        id: c.id,
        references: c.refs ?? c.references ?? 'unknown' as const,
        coverage: c.windows ? c.windows.map(([start, end]) => ({ start, end })) : coverage,
      }))
      : k.structures
        ? k.structures.map((id) => ({ id, references: 'unknown' as const, coverage }))
        : 'unknown' as const;
    return { name: k.name, kind, coverage, ck };
  }
  if (kind === 'TEXT') return { name: k.name, kind, coverage: null, frames: textFrames ?? 'unknown' };
  return { name: k.name, kind, coverage };
}

/** What the loader saw in a resident kernel's bytes: its kind by id word, and its frame and clock assignments if it is text. */
export interface KernelNote {
  readonly kind: DependencyKernel['kind'];
  /** Null: no data section (or not text). */
  readonly frames: TextKernelFrames | Unknown | null;
}

const mb = (bytes: number) => `${Math.ceil(bytes / MB)} MB`;

/** A decoded size analysis can trust: a whole, non-negative number of bytes. The worker checks it against the bytes it loads. */
export const trustedBytes = (k: { bytes?: unknown }): number | null =>
  Number.isSafeInteger(k.bytes) && (k.bytes as number) >= 0 ? (k.bytes as number) : null;

/**
 * A working set that does not fit the analysis budget however it is split, or
 * whose size cannot be known because the manifest records no valid decoded
 * size for some of its kernels: raised before any of them is fetched or
 * furnished.
 */
export class AnalysisBudgetError extends Error {
  constructor(
    /** The (padded) window whose working set is too large or of unknown size. */
    readonly window: KernelWindow,
    readonly neededBytes: number,
    readonly budgetBytes: number,
    /** Its largest temporal kernels, largest first. */
    readonly largest: readonly { name: string; bytes: number }[],
    /** Temporal kernels it needs whose decoded size the manifest does not give validly. */
    readonly unsized: readonly string[] = [],
  ) {
    const top = largest.slice(0, 3).map((k) => `${k.name} (${mb(k.bytes)})`).join(', ');
    super(unsized.length
      ? `This needs ${unsized.length} kernel${unsized.length > 1 ? 's' : ''} whose size the scene's manifest doesn't record ` +
        `(${unsized.slice(0, 3).join(', ')}${unsized.length > 3 ? ', ...' : ''}), so it can't be checked against the ` +
        `${mb(budgetBytes)} analysis budget and isn't loaded. Rebuilding the manifest with the kernel indexer records the sizes.`
      : `This needs ${mb(neededBytes)} of kernels loaded at once, more than the ${mb(budgetBytes)} analysis budget, ` +
        `even for the shortest stretch it can be split into${top ? `; the largest are ${top}` : ''}. ` +
        'Choose a shorter window or bodies that need less kernel data.');
    this.name = 'AnalysisBudgetError';
  }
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
  /** Fetched by URL, or held in memory (a repacked native subset). */
  readonly kernels: readonly ({ name: string; url: string; bytes?: number; sha256?: string } | { name: string; data: ArrayBuffer; bytes?: number })[];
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
  private readonly notes = new Map<string, KernelNote>();
  private dependencyKernelsMemo: DependencyKernel[] | null = null;
  private readonly closures = new Map<string, FrameClosure>();

  constructor(
    readonly manifest: KernelManifest,
    readonly manifestUrl: string,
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
   * What a resident kernel's bytes showed when it was furnished: its kind and,
   * for text, its frame and clock assignments. Text kernels are always
   * resident in a streamed scene, so every one is noted before a search; one
   * that is not is treated as unknown.
   */
  noteKernel(name: string, note: KernelNote): void {
    this.notes.set(name, note);
    this.dependencyKernelsMemo = null;
    this.closures.clear();
  }

  private dependencyKernels(): DependencyKernel[] {
    this.dependencyKernelsMemo ??= this.manifest.kernels.map((k) => manifestDependencyKernel(k, this.notes.get(k.name)));
    return this.dependencyKernelsMemo;
  }

  /** The frame closure of a search over `window` reading `deps`, against the full manifest. */
  closure(window: KernelWindow, deps: SearchDependencies): FrameClosure {
    const key = `${window.start}|${window.end}|${deps.bodies.join(',')}|${(deps.frames ?? []).join(',')}|${deps.lightTime ?? 0}|${(deps.unresolved ?? []).join(';')}`;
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
   * `attitude` -- all that cover the window, none, those of given structures,
   * or a search's frame closure.
   */
  kernelsFor(window: KernelWindow, attitude: AttitudeSelection = false): ManifestKernel[] {
    // Corrected states are read up to a light time away from the search epochs.
    const reach = this.pad + (isDependencies(attitude) ? Math.max(0, attitude.lightTime ?? 0) : 0);
    const start = window.start - reach;
    const end = window.end + reach;
    const closure = isDependencies(attitude) ? new Set(this.closure(window, attitude).kernels) : null;
    return this.manifest.kernels.filter((k, i) => {
      if (k.residency !== 'temporal') return true;
      if (closure?.has(i)) return true;
      if (k.kind === 'CK' && isDependencies(attitude)) return false;
      if (k.kind === 'CK' && !isDependencies(attitude)) {
        if (!attitude || (attitude !== true && attitude.structures.length === 0)) return false;
        // Per-structure windows (`ck`) say exactly which structures a CK holds; `structures` lists them.
        // A CK that says neither could hold any of them.
        if (attitude !== true && !ckKernelWanted(k, new Set(attitude.structures))) return false;
        if (attitude !== true && k.structures && !k.structures.some((id) => attitude.structures.includes(id))) return false;
      }
      return (k.coverage ?? []).some(([s, e]) => e >= start && s <= end);
    });
  }

  /**
   * Decoded bytes of the temporal kernels analysis over `window` holds.
   * Infinite when any of them has no trustworthy recorded size: an unknown
   * size is never counted as zero.
   */
  temporalBytes(window: KernelWindow, attitude: AttitudeSelection = false): number {
    return this.kernelsFor(window, attitude).reduce((s, k) =>
      s + (k.residency === 'temporal' ? trustedBytes(k) ?? Infinity : 0), 0);
  }

  /**
   * {@link scope}, refused with {@link AnalysisBudgetError} when its temporal
   * kernels exceed the budget: the check every analysis scope passes before a
   * worker is asked to load it.
   */
  boundedScope(window: KernelWindow, attitude: AttitudeSelection = false): StreamedScope {
    this.checkBudget(window, attitude);
    return this.scope(window, attitude);
  }

  private checkBudget(window: KernelWindow, attitude: AttitudeSelection): void {
    const temporal = this.kernelsFor(window, attitude).filter((k) => k.residency === 'temporal');
    const unsized = temporal.filter((k) => trustedBytes(k) === null).map((k) => k.name);
    const sized = temporal.map((k) => ({ name: k.name, bytes: trustedBytes(k) ?? 0 }));
    const needed = sized.reduce((sum, k) => sum + k.bytes, 0);
    if (!unsized.length && needed <= this.budgetBytes) return;
    throw new AnalysisBudgetError(window, needed, this.budgetBytes, sized.sort((a, b) => b.bytes - a.bytes), unsized);
  }

  scope(window: KernelWindow, attitude: AttitudeSelection = false, pool?: AlternatePool): StreamedScope {
    const deps = isDependencies(attitude) ? attitude : undefined;
    const scopeAttitude: AttitudeScope = isDependencies(attitude) ? false : attitude;
    if (pool) {
      const names = [...this.poolBaseline(pool).map((k) => k.name), ...pool.kernels.map((k) => k.name)];
      return { key: `${pool.id}|${kernelSetKey(names)}`, window, attitude: scopeAttitude, pool };
    }
    const key = kernelSetKey(this.kernelsFor(window, attitude).map((k) => k.name)) + attitudeKey(scopeAttitude);
    return { key, window, attitude: scopeAttitude, ...(deps ? { deps } : {}) };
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
   * budget (greedy, by bisection on the chunk end), down to chunks of
   * `minSpan`. A chunk that still does not fit is not returned: the split is
   * refused with {@link AnalysisBudgetError}, before anything is loaded. With
   * `strict` false (readers that refuse chunk by chunk, such as profiles) it
   * is returned at its shortest instead, and its reader's
   * {@link boundedScope} refuses that chunk alone while the rest is read.
   *
   * `searchPad` is the extra span each chunk is searched over on either side;
   * the budget is planned for the padded window, and for the attitude kernels
   * `attitude` selects there, because that is the set each chunk's worker
   * will actually hold.
   */
  chunks(window: KernelWindow, attitude: AttitudeSelection = false, minSpan = 3_600, searchPad = 0, strict = true): KernelWindow[] {
    const paddedOf = (start: number, end: number) => ({ start: start - searchPad, end: end + searchPad });
    if (window.start === window.end) {
      if (strict) this.checkBudget(paddedOf(window.start, window.end), attitude);
      return [window];
    }
    const bytes = (start: number, end: number) => this.temporalBytes(paddedOf(start, end), attitude);
    const out: KernelWindow[] = [];
    let start = window.start;
    while (start < window.end) {
      if (bytes(start, window.end) <= this.budgetBytes) {
        out.push({ start, end: window.end });
        break;
      }
      let lo = Math.min(window.end, start + minSpan);
      let hi = window.end;
      if (bytes(start, lo) > this.budgetBytes) {
        if (strict) this.checkBudget(paddedOf(start, lo), attitude);
        // Not strict: the shortest chunk here stays over budget, for its
        // reader to refuse alone (boundedScope) while the rest is read.
        out.push({ start, end: lo });
        start = lo;
        continue;
      }
      for (let i = 0; i < 40 && hi - lo > Math.min(minSpan, 3_600); i++) {
        const mid = (lo + hi) / 2;
        if (bytes(start, mid) <= this.budgetBytes) lo = mid;
        else hi = mid;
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

/** A chunk's own working set cannot evaluate the search over part of the chunk. */
export class StreamedCoverageGap extends Error {
  constructor(message: string, readonly outside: readonly EtInterval[]) {
    super(message);
    this.name = 'StreamedCoverageGap';
  }
}

export interface ChunkedCoverageCheck {
  /**
   * The search's geometry in SPICE names, read when the first chunk is
   * searched (the query is resolved after the provider is made). Null skips
   * the check.
   */
  readonly dependencies: () => EventGeometryDependencies | null | undefined;
  /** How a refusal names an epoch. */
  readonly formatEt?: (et: number) => string;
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
 * combined for distance and point-shape separation with no adjustment, by
 * comparing each chunk's extremum's measured range or angle; anything else
 * that cannot be combined is refused, never answered from one chunk.
 *
 * With `coverage`, each chunk first asks its own worker where its working set
 * can evaluate the search's geometry (the same assessment the eager path makes
 * on the playback pool), and refuses the search when any of the chunk's
 * confinement falls outside it. A gap GF could step over (shorter than the
 * search step) is refused rather than sampled across.
 *
 * `deps` is what the search reads (#361). Each chunk's working set then holds
 * the attitude kernels its frame closure needs over that chunk's padded
 * window, the chunks are planned with those kernels counted, and lookups after
 * the search use the same scopes. Without it the working sets are
 * position-only. Chunks are planned when the search first asks, and a working
 * set that cannot fit the budget is refused then, before anything is loaded.
 */
export function chunkedProvider(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  onProgress?: (fraction: number) => void,
  coverage?: ChunkedCoverageCheck,
  deps?: SearchDependencies | null,
): { provider: GeometryFinderProvider; cancel(): void; readonly cancelled: boolean; readonly chunks: number } {
  const selection: AttitudeSelection = deps ?? false;
  /** Chunks planned for one search pad: the budget covers each padded chunk. */
  const plannedFor = new Map<number, KernelWindow[]>();
  const chunksFor = (pad: number): KernelWindow[] => {
    let planned = plannedFor.get(pad);
    if (!planned) {
      planned = plan.chunks(window, selection, undefined, pad);
      plannedFor.set(pad, planned);
    }
    return planned;
  };
  let current: KernelWindow[] | null = null;
  const chunkList = (): KernelWindow[] => (current ??= chunksFor(plan.pad));
  /** Switch to the chunks planned for a search with this step, and return its pad. */
  const usePad = (step: number): number => {
    const pad = Math.max(plan.pad, 4 * step);
    const planned = chunksFor(pad);
    if (planned !== current) {
      current = planned;
      searched.clear();
    }
    return pad;
  };
  let cancelled = false;
  let active: GeometrySearch | null = null;
  /** The padded window each chunk was last searched over, so lookups reuse its worker. */
  const searched = new Map<number, KernelWindow>();
  /** Coverage per working set: a scope's key names its kernels, so equal keys assess the same. */
  const assessed = new Map<string, CoverageAssessment>();

  async function requireCoverage(scope: StreamedScope, s: GeometrySearch, cn: readonly EtInterval[]): Promise<void> {
    const dependencies = coverage?.dependencies();
    if (!dependencies) return;
    let assessment = assessed.get(scope.key);
    if (!assessment) {
      assessment = await s.coverage(dependencies);
      assessed.set(scope.key, assessment);
    }
    // Nothing could be listed: SPICE's own error from the search says more.
    if (assessment.status === 'unknown') return;
    const outside = cn.flatMap((w) => windowOutsideCoverage(w, assessment.windows));
    if (outside.length === 0) return;
    const format = coverage?.formatEt ?? ((et: number) => `ET ${et.toFixed(3)}`);
    const spans = outside.slice(0, 3).map((w) => `${format(w.start)} to ${format(w.end)}`).join(', ');
    const more = outside.length > 3 ? ` and ${outside.length - 3} more` : '';
    const why = assessment.problems[0] ? ` ${assessment.problems[0]}` : '';
    throw new StreamedCoverageGap(
      `The mission's kernels cannot evaluate this search from ${spans}${more}.${why} Choose a window inside the covered range.`,
      outside,
    );
  }

  async function perChunk<T>(
    cnfine: readonly EtInterval[],
    step: number,
    run: (p: GeometryFinderProvider, cn: EtInterval[], s: GeometrySearch) => Promise<T>,
  ): Promise<{ chunk: KernelWindow; result: T; last: boolean }[]> {
    const out: { chunk: KernelWindow; result: T; last: boolean }[] = [];
    const pad = usePad(step);
    const chunks = chunkList();
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const c = chunks[i];
      const padded = { start: c.start - pad, end: c.end + pad };
      searched.set(i, padded);
      const cn = confine(cnfine, padded.start, padded.end);
      if (cn.length === 0) continue;
      const scope = plan.boundedScope(padded, selection);
      active = search(scope);
      try {
        await requireCoverage(scope, active, cn);
        if (cancelled) throw new Error('Geometry search cancelled');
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
    const chunks = chunkList();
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
    const chunks = chunkList();
    let i = chunks.findIndex((c) => et >= c.start && et <= c.end);
    if (i < 0) i = et < window.start ? 0 : chunks.length - 1;
    const c = chunks[i];
    const w = searched.get(i) ?? { start: c.start - plan.pad, end: c.end + plan.pad };
    const s = search(plan.boundedScope(w, selection));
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
        ? serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfsep(t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cn),
          // A global extremum is combined across working sets by the angle
          // GFSEP itself compares: point directions from the observer.
          (p, et) => p.angle!({ quantity: 'separation', target: t1, secondary: t2, observer, abcorr }, et)))
        : unsupported(),
    // Phase is read from body positions only, like distance, so it chunks the
    // same way; a global extremum is combined by the phase each candidate has.
    gfpa: (target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfpa!(target, illuminator, abcorr, observer, relate, refval, adjust, step, cn),
        (p, et) => p.angle!({ quantity: 'phase', target, illuminator, observer, abcorr }, et))),
    gfoclt: unsupported,
    gfposc: (target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine) =>
      inertial(frame)
        ? serial(() => run(relate, step, adjust, cnfine, (p, cn) => p.gfposc(target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cn)))
        : unsupported(),
    // Single instants: answered from the working set of the chunk that holds
    // them, as it was searched, so a lookup after a search reuses its worker.
    range: (target, abcorr, observer, et) => lookup(et, (p) => p.range!(target, abcorr, observer, et)),
    altitude: (target, abcorr, observer, et) => lookup(et, (p) => p.altitude!(target, abcorr, observer, et)),
    angle: (measurement, et) => lookup(et, (p) => p.angle!(measurement, et)),
  };

  return {
    provider,
    get chunks() {
      return chunkList().length;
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
