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
 *   are included only when asked for (position-only analysis never reads them);
 * - a window whose working set exceeds the byte budget is split into chunks
 *   that each fit, searched one after another in the same worker, with a pad
 *   of overlap so an event near a seam is found inside some chunk, then
 *   clipped to its own chunk and merged across seams;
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


const MB = 1024 * 1024;

/**
 * Which attitude (CK) kernels a working set includes: none, all, or only
 * those covering these structures (e.g. the CK a site's body-fixed frame is
 * defined through, #471), so one frame's dependency does not bring in a whole
 * mission's attitude history.
 */
export type AttitudeScope = boolean | { readonly structures: readonly number[] };
const attitudeKey = (attitude: AttitudeScope) => typeof attitude === 'boolean' ? '' : `|ck:${[...attitude.structures].sort((a, b) => a - b).join(',')}`;

export interface StreamedScope extends GeometrySearchScope {
  readonly window: KernelWindow;
  readonly attitude: AttitudeScope;
  readonly pool?: AlternatePool;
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

  constructor(
    readonly manifest: KernelManifest,
    readonly manifestUrl: string,
    opts: StreamedAnalysisOptions = {},
  ) {
    this.budgetBytes = opts.budgetBytes ?? 400 * MB;
    this.pad = opts.pad ?? KERNEL_WINDOW_PAD_SECONDS;
  }

  /** Every kernel analysis over `window` can reach, in canonical order. */
  kernelsFor(window: KernelWindow, attitude: AttitudeScope = false): ManifestKernel[] {
    const start = window.start - this.pad;
    const end = window.end + this.pad;
    return this.manifest.kernels.filter((k) => {
      if (k.residency !== 'temporal') return true;
      if (k.kind === 'CK') {
        if (!attitude || (attitude !== true && attitude.structures.length === 0)) return false;
        // Per-structure windows (`ck`) say exactly which structures a CK holds; `structures` lists them.
        // A CK that says neither could hold any of them.
        if (attitude !== true && !ckKernelWanted(k, new Set(attitude.structures))) return false;
        if (attitude !== true && k.structures && !k.structures.some((id) => attitude.structures.includes(id))) return false;
      }
      return (k.coverage ?? []).some(([s, e]) => e >= start && s <= end);
    });
  }

  temporalBytes(window: KernelWindow, attitude: AttitudeScope = false): number {
    return this.kernelsFor(window, attitude).reduce((s, k) => s + (k.residency === 'temporal' ? k.bytes ?? 0 : 0), 0);
  }

  scope(window: KernelWindow, attitude: AttitudeScope = false, pool?: AlternatePool): StreamedScope {
    if (pool) {
      const names = [...this.poolBaseline(pool).map((k) => k.name), ...pool.kernels.map((k) => k.name)];
      return { key: `${pool.id}|${kernelSetKey(names)}`, window, attitude, pool };
    }
    return { key: kernelSetKey(this.kernelsFor(window, attitude).map((k) => k.name)) + attitudeKey(attitude), window, attitude };
  }

  private poolBaseline(pool: AlternatePool): ManifestKernel[] {
    return this.manifest.kernels.filter((k) => k.residency !== 'temporal' && !pool.replacesKinds.includes(k.kind));
  }

  /** Canonical worker sources, including the manifest's decoded identity checks. */
  sourcesFor(scope: StreamedScope): KernelSource[] {
    const scene = scope.pool ? this.poolBaseline(scope.pool) : this.kernelsFor(scope.window, scope.attitude);
    return [...scene.map(({ name, url, bytes, sha256 }) => ({
      name, url: new URL(url, this.manifestUrl).href, bytes, sha256,
    })), ...scope.pool?.kernels ?? []];
  }

  /**
   * Split `window` into consecutive chunks whose working sets each fit the
   * budget (greedy, by bisection on the chunk end). A chunk never shrinks below
   * `minSpan`, so a single huge kernel still yields a chunk -- over budget, and
   * said so by {@link temporalBytes}, rather than an endless split.
   */
  chunks(window: KernelWindow, attitude: AttitudeScope = false, minSpan = 86_400): KernelWindow[] {
    if (window.start === window.end) return [window];
    const out: KernelWindow[] = [];
    let start = window.start;
    while (start < window.end) {
      if (this.temporalBytes({ start, end: window.end }, attitude) <= this.budgetBytes) {
        out.push({ start, end: window.end });
        break;
      }
      let lo = Math.min(window.end, start + minSpan);
      let hi = window.end;
      if (this.temporalBytes({ start, end: lo }, attitude) <= this.budgetBytes) {
        for (let i = 0; i < 40 && hi - lo > 3600; i++) {
          const mid = (lo + hi) / 2;
          if (this.temporalBytes({ start, end: mid }, attitude) <= this.budgetBytes) lo = mid;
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
 */
export function chunkedProvider(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  onProgress?: (fraction: number) => void,
  coverage?: ChunkedCoverageCheck,
): { provider: GeometryFinderProvider; cancel(): void; readonly cancelled: boolean; chunks: number } {
  const chunks = plan.chunks(window);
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
    const pad = Math.max(plan.pad, 4 * step);
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const c = chunks[i];
      const padded = { start: c.start - pad, end: c.end + pad };
      searched.set(i, padded);
      const cn = confine(cnfine, padded.start, padded.end);
      if (cn.length === 0) continue;
      const scope = plan.scope(padded);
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
    const s = search(plan.scope(w));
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
    chunks: chunks.length,
    get cancelled() {
      return cancelled;
    },
    cancel() {
      cancelled = true;
      active?.cancel();
    },
  };
}
