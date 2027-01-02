/**
 * Which of a catalog's kernels the SPICE instance should hold for an epoch, and
 * how to get it there without ever changing an answer (#440).
 *
 * The eager loader (`buildSceneSpice`) furnishes every kernel a catalog names.
 * For a multi-year mission that is hundreds of megabytes of SPK and CK held for
 * a scene that, at any moment, can only be reading one or two of them. This
 * module decides a bounded working set from an offline coverage manifest
 * (`scripts/build-kernel-manifest.mjs`) -- coverage known *before* a byte is
 * fetched -- and keeps the instance's furnish order correct while that set
 * changes.
 *
 * The correctness argument is the whole design, so here it is in full.
 *
 * 1. Precedence among loaded kernels is furnish order: SPICE searches the
 *    last-loaded file first. The eager instance holds the catalog's canonical
 *    order (`furnishOrder`, then the manifest's `order`).
 * 2. A kernel whose coverage misses an epoch (padded for light time and
 *    coverage precision) cannot contribute a segment at that epoch. So an
 *    instance holding *every* kernel that covers the padded epoch, in the same
 *    relative order as the eager instance, answers every query there exactly as
 *    the eager instance does. That is the `geometry-kernels.ts` argument made
 *    about time instead of a search window.
 * 3. `unload_c` removes a file without disturbing the relative order of the
 *    rest, but `furnsh_c` always appends at highest priority. So inserting a
 *    kernel that sorts *before* something already loaded means unloading
 *    everything loaded after it and furnishing the suffix again, in order.
 *    {@link reconcileOps} computes exactly that, and the invariant it keeps is
 *    "the loaded list is a subsequence of canonical order" -- after any
 *    sequence of seeks, reversals, evictions and fetch completions in any order.
 * 4. The epoch is reported {@link EpochReadiness ready} only when every kernel
 *    its padded window needs is loaded. Until then a caller must hold or show
 *    "loading": a query that runs early might succeed against a lower-priority
 *    predict while the reconstruction is downloading, which is a plausible,
 *    wrong answer. Not-resident, pending, failed and true source gaps are
 *    different states and stay different.
 *
 * Text kernels, long-span binaries and anything the manifest could not index
 * are `baseline`: always resident, never reordered. Only bounded-coverage SPK
 * and CK are `temporal`. Nothing here selects by body: SPK states chain through
 * intermediate centers and frames through CKs, and coverage overlap is the
 * test that cannot drop a link of either.
 *
 * Everything that touches the network or CSPICE is injected, so the policy and
 * the ordering are testable against real kernels in Node.
 */

// Type-only, so Node's type stripping can run this file directly for the
// offline measurement script (scripts/measure-kernel-residency.mjs).
import type { KernelWindow } from './geometry-kernels';

/**
 * Whether a manifest CK kernel can answer for any of `structures` (null: all
 * are wanted). Defined here, not in frame-dependencies.ts, so this module keeps
 * no value imports (re-exported there).
 */
export function ckKernelWanted(k: { kind: string; ck?: readonly { id: number }[] }, structures: ReadonlySet<number> | null): boolean {
  if (k.kind !== 'CK' || !structures || !k.ck?.length) return true;
  return k.ck.some((c) => structures.has(c.id));
}

/** The geometry-search pad (`KERNEL_WINDOW_PAD_SECONDS`), restated so this module has no value imports. */
const REQUIRED_PAD_SECONDS = 86_400;

export const KERNEL_MANIFEST_SCHEMA = 'cosmolabe.kernel-manifest/1';

export type ResidencyClass = 'baseline' | 'temporal' | 'unindexed';

/** One kernel as the offline manifest describes it. */
export interface ManifestKernel {
  /** Position in the catalog's furnish order: precedence. */
  readonly order: number;
  /** The name SPICE knows it by (the basename, `.gz` dropped). */
  readonly name: string;
  /** Served path, relative to the catalog the manifest was built from. */
  readonly url: string;
  readonly kind: string;
  readonly residency: ResidencyClass;
  /** Decoded size: what a furnished copy costs. */
  readonly bytes?: number;
  /** Bytes on the wire (the `.gz` where one is served). */
  readonly transferBytes?: number;
  readonly sha256?: string;
  /** Merged ET coverage over every body/structure in the file. */
  readonly coverage?: readonly (readonly [number, number])[];
  /**
   * SPK: (body, center, frame) chains the file carries, with their merged ET
   * windows. A set, not an order. What a search's frame closure walks (#361);
   * a chain without its center, frame or windows, or a manifest without
   * chains, cannot prove a search position-only.
   */
  readonly spk?: readonly ManifestSpkChain[];
  /**
   * CK structures the file carries, with their segments' reference frame codes
   * (`refs`; `references` in manifests from this branch's first builds) and
   * their own interpolation-interval coverage when recorded.
   */
  readonly ck?: readonly ManifestCkStructure[];
  /** CK structures the file carries (`ckobj`), where the manifest records them. */
  readonly structures?: readonly number[];
  /** SPK bodies the file has segments for (`spkobj`), where the manifest records them. */
  readonly bodies?: readonly number[];
}

export interface ManifestSpkChain {
  readonly body: number;
  readonly center?: number;
  readonly frame?: number;
  readonly types?: readonly number[];
  readonly windows?: readonly (readonly [number, number])[];
}

export interface ManifestCkStructure {
  readonly id: number;
  /** Spacecraft clock the coverage was converted through. */
  readonly clock?: number;
  readonly windows?: readonly (readonly [number, number])[];
  /** Base frames of its segments. */
  readonly refs?: readonly number[];
  /** The same, under the name this branch's first builds wrote. */
  readonly references?: readonly number[];
}

export interface KernelManifest {
  readonly schema: typeof KERNEL_MANIFEST_SCHEMA;
  readonly catalog: string;
  readonly kernels: readonly ManifestKernel[];
}

/**
 * Validate a manifest before trusting it to decide what not to load.
 *
 * Every check here is one whose failure would make the loader drop a kernel it
 * needed: an order that is not a permutation, a temporal kernel with no
 * coverage, windows out of order. A manifest that fails is not repaired; the
 * caller falls back to eager.
 */
export function parseKernelManifest(json: unknown): KernelManifest {
  const m = json as Partial<KernelManifest> | null;
  if (!m || m.schema !== KERNEL_MANIFEST_SCHEMA) {
    throw new Error(`kernel manifest: expected schema ${KERNEL_MANIFEST_SCHEMA}, got ${String(m?.schema)}`);
  }
  if (!Array.isArray(m.kernels)) throw new Error('kernel manifest: kernels must be an array');
  const names = new Set<string>();
  m.kernels.forEach((k, i) => {
    if (k.order !== i) throw new Error(`kernel manifest: kernel ${i} has order ${k.order}; orders must be 0..n-1 in list order`);
    if (names.has(k.name)) throw new Error(`kernel manifest: duplicate kernel name ${k.name}`);
    names.add(k.name);
    if (!['baseline', 'temporal', 'unindexed'].includes(k.residency)) {
      throw new Error(`kernel manifest: ${k.name} has unknown residency ${String(k.residency)}`);
    }
    if (k.residency === 'temporal') {
      if (!k.coverage?.length) throw new Error(`kernel manifest: temporal kernel ${k.name} has no coverage`);
      checkWindows(k.name, 'coverage', k.coverage);
    }
    checkDependencyFacts(k);
  });
  return m as KernelManifest;
}

function checkWindows(name: string, field: string, windows: unknown): void {
  if (!Array.isArray(windows)) throw new Error(`kernel manifest: ${name} ${field} must be an array of windows`);
  let prev = -Infinity;
  for (const w of windows) {
    const [s, e] = Array.isArray(w) ? w : [NaN, NaN];
    if (!(Number.isFinite(s) && Number.isFinite(e) && s <= e && s >= prev)) {
      throw new Error(`kernel manifest: ${name} ${field} windows must be finite, ordered and non-overlapping`);
    }
    prev = e;
  }
}

const isId = (v: unknown): v is number => Number.isInteger(v);
const isIdList = (v: unknown): boolean => Array.isArray(v) && v.every(isId);

/**
 * The frame-closure facts (#361), when present, must be well formed: a
 * malformed fact would decide which attitude kernels a search loads. Absence
 * is allowed and means "unknown" to the closure, never "nothing needed".
 */
function checkDependencyFacts(k: ManifestKernel): void {
  if (k.spk !== undefined) {
    if (!Array.isArray(k.spk)) throw new Error(`kernel manifest: ${k.name} spk must be an array`);
    for (const c of k.spk) {
      // Center, frame and windows are optional; a chain without them is
      // unknown to the closure, never "nothing needed".
      if (!isId(c?.body) || (c.center !== undefined && !isId(c.center)) || (c.frame !== undefined && !isId(c.frame))) {
        throw new Error(`kernel manifest: ${k.name} spk chains need integer body, center and frame`);
      }
      if (c.windows !== undefined) checkWindows(k.name, `spk ${c.body}`, c.windows);
    }
  }
  if (k.ck !== undefined) {
    if (!Array.isArray(k.ck)) throw new Error(`kernel manifest: ${k.name} ck must be an array`);
    for (const c of k.ck) {
      if (!isId(c?.id)) throw new Error(`kernel manifest: ${k.name} ck structures need an integer id`);
      for (const [field, refs] of [['refs', c.refs], ['references', c.references]] as const) {
        if (refs !== undefined && !isIdList(refs)) throw new Error(`kernel manifest: ${k.name} ck ${c.id} ${field} must be frame ids`);
      }
      if (c.windows !== undefined) checkWindows(k.name, `ck ${c.id}`, c.windows);
    }
  }
  if (k.structures !== undefined && !isIdList(k.structures)) throw new Error(`kernel manifest: ${k.name} structures must be ids`);
  if (k.bodies !== undefined && !isIdList(k.bodies)) throw new Error(`kernel manifest: ${k.name} bodies must be ids`);
}

/** How the working set is sized. All spans are TDB seconds; budgets decoded bytes. */
export interface ResidencyPolicy {
  /**
   * Padding on each side of the epoch inside which a covering kernel is
   * *required*: light time to the farthest target a scene draws, GF root
   * bracketing and coverage precision. A day, as for geometry searches.
   */
  readonly padSeconds: number;
  /** How far ahead to prefetch, in wall-clock seconds of playback at the current rate. */
  readonly prefetchWallSeconds: number;
  /** Minimum prefetch span either side when paused or slow, in scene seconds. */
  readonly minPrefetchSeconds: number;
  /** Already-resident kernels within this multiple of the look-ahead, either side, are kept (hysteresis). */
  readonly retainFactor: number;
  /** Ceiling on decoded bytes of temporal kernels held; required kernels may exceed it. */
  readonly temporalByteBudget: number;
  /**
   * Extra optional span, before and after the epoch, for SPKs:
   * the trajectory trail and lead the scene draws at that epoch. Attitude is
   * only ever asked at the epoch itself, so CKs keep the plain windows.
   */
  readonly spkSpan?: (epoch: number) => readonly [before: number, after: number];
  /**
   * CK structures the scene's active consumers need; null (or absent) plans
   * every CK. A CK whose recorded structures are all outside the set is left
   * out of the working set entirely (see ckKernelWanted).
   */
  readonly ckStructures?: () => ReadonlySet<number> | null;
}

export const DEFAULT_RESIDENCY_POLICY: ResidencyPolicy = {
  padSeconds: REQUIRED_PAD_SECONDS,
  prefetchWallSeconds: 30,
  minPrefetchSeconds: 2 * 86_400,
  retainFactor: 2,
  temporalByteBudget: 96 * 1024 * 1024,
};

/** The two windows around an epoch: what must be loaded, and what should be on its way. */
export function residencyWindows(
  epoch: number,
  rate: number,
  policy: ResidencyPolicy = DEFAULT_RESIDENCY_POLICY,
): { required: KernelWindow; prefetch: KernelWindow; retain: KernelWindow } {
  const pad = policy.padSeconds;
  const ahead = Math.max(policy.minPrefetchSeconds, Math.abs(rate) * policy.prefetchWallSeconds);
  // Paused: no direction is likelier than the other. Playing: the side behind
  // the clock is only ever revisited by a deliberate seek.
  const before = rate < 0 ? ahead : rate > 0 ? policy.minPrefetchSeconds / 4 : policy.minPrefetchSeconds;
  const after = rate > 0 ? ahead : rate < 0 ? policy.minPrefetchSeconds / 4 : policy.minPrefetchSeconds;
  // Retention is symmetric on purpose: what it guards against is a reversal,
  // and a kernel just left behind is exactly what a reversal needs first.
  const keep = pad + policy.retainFactor * ahead;
  return {
    required: { start: epoch - pad, end: epoch + pad },
    prefetch: { start: epoch - pad - before, end: epoch + pad + after },
    retain: { start: epoch - keep, end: epoch + keep },
  };
}

function overlaps(k: ManifestKernel, w: KernelWindow): boolean {
  return (k.coverage ?? []).some(([s, e]) => e >= w.start && s <= w.end);
}

type Windows = ReturnType<typeof residencyWindows>;

/** The windows widened by the SPK span, for SPK kernels. */
function widen(w: Windows, span: readonly [number, number] | undefined): Windows {
  if (!span) return w;
  const [before, after] = span;
  const grow = (x: KernelWindow): KernelWindow => ({ start: x.start - before, end: x.end + after });
  return { required: grow(w.required), prefetch: grow(w.prefetch), retain: grow(w.retain) };
}

/** Scene seconds from `epoch` to the nearest point of a kernel's coverage (0 inside). */
function distance(k: ManifestKernel, epoch: number): number {
  let best = Infinity;
  for (const [s, e] of k.coverage ?? []) {
    best = Math.min(best, epoch < s ? s - epoch : epoch > e ? epoch - e : 0);
  }
  return best;
}

/** A working set: names in canonical order. `required` is a subset of `wanted`. */
export interface ResidencyTarget {
  readonly required: readonly string[];
  readonly wanted: readonly string[];
}

/**
 * The kernels an instance should hold at `epoch` while playing at `rate`
 * (scene seconds per wall second; negative is reverse, zero paused).
 *
 * Required: every baseline and unindexed kernel, and every temporal kernel
 * whose coverage touches the padded epoch. Required is never trimmed to fit
 * the budget -- the budget is a target for what is *optional*. Then, nearest
 * first: temporal kernels in the prefetch window, then already-resident ones
 * inside the wider retain window, while the temporal budget allows.
 */
export function planResidency(
  manifest: KernelManifest,
  epoch: number,
  rate: number,
  resident: ReadonlySet<string> = new Set(),
  policy: ResidencyPolicy = DEFAULT_RESIDENCY_POLICY,
): ResidencyTarget {
  const plain = residencyWindows(epoch, rate, policy);
  const spk = widen(plain, policy.spkSpan?.(epoch));
  const windowsOf = (k: ManifestKernel) => (k.kind === 'SPK' ? spk : plain);
  const structures = policy.ckStructures?.() ?? null;
  const kernels = structures ? manifest.kernels.filter((k) => ckKernelWanted(k, structures)) : manifest.kernels;
  const required = new Set<string>();
  let temporalBytes = 0;
  for (const k of kernels) {
    if (k.residency !== 'temporal' || overlaps(k, plain.required)) {
      required.add(k.name);
      if (k.residency === 'temporal') temporalBytes += k.bytes ?? 0;
    }
  }
  const wanted = new Set(required);
  const byDistance = (a: ManifestKernel, b: ManifestKernel) => distance(a, epoch) - distance(b, epoch) || a.order - b.order;
  const optional = (pick: (w: Windows) => KernelWindow, onlyResident: boolean) =>
    kernels
      .filter((k) => k.residency === 'temporal' && !wanted.has(k.name) && overlaps(k, pick(windowsOf(k))) && (!onlyResident || resident.has(k.name)))
      .sort(byDistance);
  for (const k of [...optional((w) => w.required, false), ...optional((w) => w.prefetch, false), ...optional((w) => w.retain, true)]) {
    if (wanted.has(k.name)) continue;
    const size = k.bytes ?? 0;
    if (temporalBytes + size > policy.temporalByteBudget) continue;
    wanted.add(k.name);
    temporalBytes += size;
  }
  const canonical = (set: Set<string>) => manifest.kernels.filter((k) => set.has(k.name)).map((k) => k.name);
  return { required: canonical(required), wanted: canonical(wanted) };
}

/**
 * The unloads and furnishes that take `loaded` to `target` while keeping
 * furnish order canonical.
 *
 * Both lists are in canonical order on entry (the invariant this maintains).
 * Kernels absent from the target are unloaded wherever they sit -- `unload_c`
 * does not reorder the rest. A new kernel is appended if it sorts after
 * everything still loaded; otherwise everything loaded after its position is
 * unloaded and furnished again behind it. Unloads are listed last-loaded first.
 *
 * Order only matters among kernels that can answer the same question. Give
 * `groupOf` to keep it within each group: SPICE searches SPKs, CKs and the
 * text pool apart, so a new SPK need not displace the CKs furnished after it.
 */
export function reconcileOps(
  loaded: readonly string[],
  target: readonly string[],
  orderOf: (name: string) => number,
  groupOf?: (name: string) => string,
): { unload: string[]; furnish: string[] } {
  if (groupOf) {
    const groups = new Set([...loaded, ...target].map(groupOf));
    const parts = [...groups].map((g) => {
      const own = (names: readonly string[]) => names.filter((n) => groupOf(n) === g);
      return reconcileOps(own(loaded), own(target), orderOf);
    });
    return {
      unload: parts.flatMap((p) => p.unload).sort((a, b) => orderOf(b) - orderOf(a)),
      furnish: parts.flatMap((p) => p.furnish).sort((a, b) => orderOf(a) - orderOf(b)),
    };
  }
  const want = new Set(target);
  const have = new Set(loaded);
  const kept = loaded.filter((n) => want.has(n));
  const dropped = loaded.filter((n) => !want.has(n));
  const added = target.filter((n) => !have.has(n));
  if (added.length === 0) return { unload: dropped.reverse(), furnish: [] };
  const firstNew = Math.min(...added.map(orderOf));
  const displaced = kept.filter((n) => orderOf(n) > firstNew);
  const unload = [...dropped, ...displaced].sort((a, b) => orderOf(b) - orderOf(a));
  const furnish = target.filter((n) => orderOf(n) >= firstNew);
  return { unload, furnish };
}

export type KernelState = 'absent' | 'pending' | 'staged' | 'resident' | 'failed';

/**
 * Whether the instance can answer at an epoch.
 *
 * `ready` means every kernel the padded epoch needs is loaded in canonical
 * order, so any failure a query reports now is the source's own gap and not
 * the loader's. `pending` lists what is still on its way; `failed` what could
 * not be fetched or furnished -- the caller must not present either as a gap.
 */
export type EpochReadiness =
  | { readonly status: 'ready' }
  /** `requested`: some missing kernel is queued, in flight or staged (actually
   *  loading); false when nothing it needs has been asked for yet. */
  | { readonly status: 'pending'; readonly missing: readonly string[]; readonly requested: boolean }
  | { readonly status: 'failed'; readonly failed: readonly string[] };

/** What the residency controller drives. Both calls are synchronous, as CSPICE's are. */
export interface KernelPool {
  furnish(name: string, bytes: Uint8Array): void;
  unload(name: string): void;
  /**
   * The bytes of a kernel the pool holds now, if it can give them back
   * (cspice-wasm's `readKernelBytes`). Used only to re-furnish a resident
   * kernel displaced behind an inserted one, so a reorder never goes back to
   * the network. Without it, displaced kernels are fetched again.
   */
  bytesOf?(name: string): Uint8Array;
  /**
   * Unload everything (kclear) and forget the staged files. A reset uses it to
   * reach a pool known to be empty; without it, a reset unloads one by one and
   * a further failure leaves the pool {@link KernelResidency.broken broken}.
   */
  clear?(): void;
}

export interface KernelResidencyOptions {
  /** Fetch a kernel's decoded bytes. Called again for a resident kernel that must be re-furnished. */
  fetchBytes(kernel: ManifestKernel, signal: AbortSignal): Promise<Uint8Array>;
  pool: KernelPool;
  policy?: ResidencyPolicy;
  /** Concurrent fetches. */
  concurrency?: number;
  /** Told whenever staged bytes arrive, so the host can schedule a commit at its next safe boundary. */
  onStaged?: () => void;
}

/**
 * The mutable pool, driven by a host that says where the clock is.
 *
 * Fetching is asynchronous and completes in any order; furnishing is not, and
 * happens only in {@link commit}, which the host calls at a safe boundary (a
 * frame's start, not mid-query). A commit applies a whole revision or nothing:
 * if any furnish it needs lacks bytes -- including a resident kernel that has to
 * be re-furnished behind a newly inserted one -- it requests them and leaves the
 * instance exactly as it was. Nothing is ever furnished in arrival order.
 */
export class KernelResidency {
  readonly manifest: KernelManifest;
  private readonly opts: KernelResidencyOptions;
  private readonly policy: ResidencyPolicy;
  private readonly byName: Map<string, ManifestKernel>;
  private loadedList: string[] = [];
  private rev = 0;
  private readonly staged = new Map<string, Uint8Array>();
  private readonly inflight = new Map<string, AbortController>();
  private readonly failed = new Map<string, unknown>();
  private queue: string[] = [];
  private target: ResidencyTarget = { required: [], wanted: [] };
  private disposed = false;

  constructor(manifest: KernelManifest, opts: KernelResidencyOptions) {
    this.manifest = manifest;
    this.opts = opts;
    this.policy = opts.policy ?? DEFAULT_RESIDENCY_POLICY;
    this.byName = new Map(manifest.kernels.map((k) => [k.name, k]));
  }

  private orderOf = (name: string): number => this.byName.get(name)!.order;

  /** Kernels whose furnish order decides which one answers: see {@link reconcileOps}. */
  private groupOf = (name: string): string => {
    const { kind } = this.byName.get(name)!;
    return kind === 'SPK' || kind === 'CK' || kind === 'DSK' ? kind : 'pool';
  };

  /** Bumped whenever the loaded list changes, so callers can memoise against it. */
  get revision(): number {
    return this.rev;
  }

  /** Times a commit hit an unexpected pool error and the pool was reset. */
  resets = 0;

  /** What the instance holds, in canonical order. It was furnished in that order within each kind. */
  get loaded(): readonly string[] {
    return this.loadedList;
  }

  /** Decoded bytes of temporal kernels currently furnished. */
  get residentTemporalBytes(): number {
    return this.loadedList.reduce((s, n) => {
      const k = this.byName.get(n)!;
      return s + (k.residency === 'temporal' ? k.bytes ?? 0 : 0);
    }, 0);
  }

  get current(): ResidencyTarget {
    return this.target;
  }

  state(name: string): KernelState {
    if (this.failed.has(name)) return 'failed';
    if (this.loadedList.includes(name)) return 'resident';
    if (this.staged.has(name)) return 'staged';
    if (this.inflight.has(name) || this.queue.includes(name)) return 'pending';
    return 'absent';
  }

  /**
   * Point the pool at a new clock position. Cheap enough for every frame: it
   * re-plans, cancels fetches nothing wants any more, and queues what is new.
   */
  update(epoch: number, rate: number): ResidencyTarget {
    if (this.disposed || this.brokenBy) return this.target;
    this.target = planResidency(this.manifest, epoch, rate, new Set(this.loadedList), this.policy);
    const wanted = new Set(this.target.wanted);
    for (const [name, ctl] of this.inflight) {
      if (!wanted.has(name)) {
        ctl.abort();
        this.inflight.delete(name);
      }
    }
    for (const name of [...this.staged.keys()]) if (!wanted.has(name)) this.staged.delete(name);
    const required = new Set(this.target.required);
    // Required first, then the rest, each in canonical order.
    this.queue = [
      ...this.target.wanted.filter((n) => required.has(n) && this.byName.get(n)?.kind !== 'CK'),
      ...this.target.wanted.filter((n) => required.has(n) && this.byName.get(n)?.kind === 'CK'),
      ...this.target.wanted.filter((n) => !required.has(n)),
    ].filter((n) => !this.loadedList.includes(n) && !this.staged.has(n) && !this.inflight.has(n) && !this.failed.has(n));
    this.pump();
    return this.target;
  }

  /** Forget failures, so a later update tries those kernels again (e.g. back online). */
  retryFailed(): void {
    this.failed.clear();
  }

  private request(names: Iterable<string>): void {
    // Positions before attitude: an epoch can be shown once its SPKs are here
    // (see readiness's `positions`), so CKs queue behind everything else.
    for (const n of names) {
      if (!this.staged.has(n) && !this.inflight.has(n) && !this.failed.has(n) && !this.queue.includes(n)) this.queue.push(n);
    }
    const ck = (n: string) => (this.byName.get(n)?.kind === 'CK' ? 1 : 0);
    this.queue.sort((a, b) => ck(a) - ck(b));
    this.pump();
  }

  private pump(): void {
    const limit = this.opts.concurrency ?? 3;
    while (!this.disposed && this.inflight.size < limit && this.queue.length > 0) {
      const name = this.queue.shift()!;
      const ctl = new AbortController();
      this.inflight.set(name, ctl);
      this.opts.fetchBytes(this.byName.get(name)!, ctl.signal).then(
        (bytes) => {
          if (this.inflight.get(name) !== ctl) return; // cancelled or superseded
          this.inflight.delete(name);
          this.staged.set(name, bytes);
          this.opts.onStaged?.();
          this.pump();
        },
        (err) => {
          if (this.inflight.get(name) !== ctl) return;
          this.inflight.delete(name);
          if (!ctl.signal.aborted) this.failed.set(name, err);
          this.opts.onStaged?.();
          this.pump();
        },
      );
    }
  }

  /**
   * Apply the best revision the staged bytes allow. Synchronous; returns
   * whether the loaded list changed.
   *
   * The revision is the current target minus wanted-but-optional kernels whose
   * bytes are not here yet, and minus required ones likewise -- loaded required
   * kernels stay loaded, so an epoch that was ready stays ready. If even that
   * revision needs bytes it does not have (a resident kernel displaced by an
   * insertion), those are requested and unrelated kernels may still be evicted.
   * A caller validating a pending seek can preserve already resident kernels
   * from the displayed epoch until it accepts or discards the seek.
   */
  commit(acceptStaged: (name: string) => boolean = () => true, preserveResident: readonly string[] = []): boolean {
    if (this.disposed || this.brokenBy) return false;
    const loaded = new Set(this.loadedList);
    const wanted = this.target.wanted.filter(n => loaded.has(n) || (this.staged.has(n) && acceptStaged(n)));
    const next = preserveResident.length
      ? [...new Set([...wanted, ...preserveResident.filter(n => loaded.has(n))])].sort((a, b) => this.orderOf(a) - this.orderOf(b))
      : wanted;
    const ops = reconcileOps(this.loadedList, next, this.orderOf, this.groupOf);
    // Displaced resident kernels: take their bytes back from the pool before
    // anything is unloaded, rather than fetching them again.
    if (this.opts.pool.bytesOf) {
      for (const n of ops.furnish) {
        if (this.staged.has(n) || !loaded.has(n)) continue;
        try {
          this.staged.set(n, this.opts.pool.bytesOf(n));
        } catch {
          // Not available after all: it is fetched like any missing kernel.
        }
      }
    }
    const missing = ops.furnish.filter((n) => !this.staged.has(n));
    if (missing.length > 0) {
      // A displaced resident kernel. Evicting what nothing wants is still safe.
      const wanted = new Set(next);
      const evict = this.loadedList.filter((n) => !wanted.has(n));
      this.request(missing);
      return this.applyUnloads(evict);
    }
    if (ops.unload.length === 0 && ops.furnish.length === 0) return false;
    this.rev++;
    const unloaded = new Set(ops.unload);
    try {
      for (const n of ops.unload) this.opts.pool.unload(n);
    } catch (err) {
      // An unload that throws leaves CSPICE in a state we no longer know.
      this.reset(err);
      return true;
    }
    const kept = this.loadedList.filter((n) => !unloaded.has(n));
    for (const n of ops.furnish) {
      try {
        this.opts.pool.furnish(n, this.staged.get(n)!);
        kept.push(n);
      } catch (err) {
        // A kernel CSPICE rejects is failed, not absent. What is already
        // furnished behind it stays in canonical order because we stop here
        // and the next commit re-plans around the failure.
        this.failed.set(n, err);
        this.staged.delete(n);
        break;
      }
      this.staged.delete(n);
    }
    this.loadedList = kept.sort((a, b) => this.orderOf(a) - this.orderOf(b));
    return true;
  }

  /**
   * Start the pool over from a pool known to be empty (the pool's `clear`,
   * kclear), and let the next commits furnish the target again from scratch.
   * Never presents a half-mutated pool as ready, since readiness is computed
   * from the (now empty) loaded list. If the pool cannot be cleared, the
   * residency is {@link broken} for good: every epoch reads as failed.
   */
  private reset(cause: unknown): void {
    console.warn('[Cosmolabe] kernel pool reset after an unexpected SPICE error:', cause);
    this.resets++;
    this.rev++;
    this.loadedList = [];
    this.queue = [];
    try {
      if (this.opts.pool.clear) this.opts.pool.clear();
      else throw cause;
    } catch (err) {
      // No way back to a pool we know is empty: refuse to answer at all.
      this.brokenBy = err;
      console.error('[Cosmolabe] kernel pool could not be cleared; reload required:', err);
      return;
    }
    // Same target: staged bytes are furnished again at the next commit, the
    // rest is fetched again.
    this.request(this.target.wanted);
  }

  private brokenBy: unknown = null;

  /** Set when a reset could not establish an empty pool: nothing it answers can be trusted. */
  get broken(): unknown {
    return this.brokenBy;
  }

  private applyUnloads(names: string[]): boolean {
    if (names.length === 0) return false;
    this.rev++;
    try {
      for (const n of [...names].sort((a, b) => this.orderOf(b) - this.orderOf(a))) this.opts.pool.unload(n);
    } catch (err) {
      this.reset(err);
      return true;
    }
    const gone = new Set(names);
    this.loadedList = this.loadedList.filter((n) => !gone.has(n));
    return true;
  }

  /** Every kernel queries at `epoch` need, in canonical order. */
  requiredAt(epoch: number): readonly string[] {
    return planResidency(this.manifest, epoch, 0, new Set(), { ...this.policy, temporalByteBudget: 0 }).required;
  }

  /** Whether the current target holds everything `epoch` needs (a plan made for it, or one that covers it). */
  targetCovers(epoch: number): boolean {
    const wanted = new Set(this.target.wanted);
    return this.requiredAt(epoch).every((n) => wanted.has(n));
  }

  /** Whether queries at `epoch` are answered from the full required set. */
  /**
   * Whether `epoch` can be shown: every kernel it requires is resident. With
   * `positions`, attitude kernels (CKs) are left out: positions (and the
   * trails, frames and text kernels they need) can be shown while pointing is
   * still on its way, and the scene shows attitude as unavailable until then.
   * With `structures`, only the CKs carrying those structures count (one
   * consumer's attitude, whether or not the scene plans others).
   */
  readiness(epoch: number, opts: { positions?: boolean; structures?: ReadonlySet<number> | null } = {}): EpochReadiness {
    if (this.brokenBy) return { status: 'failed', failed: ['(kernel pool)'] };
    const all = opts.structures
      ? planResidency(this.manifest, epoch, 0, new Set(), { ...this.policy, temporalByteBudget: 0, ckStructures: () => opts.structures! }).required
      : this.requiredAt(epoch);
    const need = opts.positions ? all.filter((n) => this.byName.get(n)?.kind !== 'CK') : all;
    const failed = need.filter((n) => this.failed.has(n));
    if (failed.length) return { status: 'failed', failed };
    const missing = need.filter((n) => !this.loadedList.includes(n));
    if (!missing.length) return { status: 'ready' };
    const requested = missing.some((n) => { const st = this.state(n); return st === 'pending' || st === 'staged'; });
    return { status: 'pending', missing, requested };
  }

  /** Temporal kernels whose coverage contains `epoch`: none means a true source gap there. */
  coveringAt(epoch: number): string[] {
    return this.manifest.kernels
      .filter((k) => k.residency === 'temporal' && (k.coverage ?? []).some(([s, e]) => epoch >= s && epoch <= e))
      .map((k) => k.name);
  }

  dispose(): void {
    this.disposed = true;
    for (const ctl of this.inflight.values()) ctl.abort();
    this.inflight.clear();
    this.staged.clear();
    this.queue = [];
  }
}
