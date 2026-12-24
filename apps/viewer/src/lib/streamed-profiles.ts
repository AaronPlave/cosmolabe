/**
 * Profiles for a streamed catalog (#440): exact CSPICE samples computed in the
 * analysis worker from manifest-scoped working sets, never from the playback
 * pool, and kept as plain numbers once computed.
 *
 * - Samples sit on a power-of-two time grid chosen for about one per pixel, so
 *   zooming in and panning reuse what is already computed (a coarse grid's
 *   instants are on every finer one).
 * - A sample is pending (not computed yet), a value, or unavailable (SPICE had
 *   no state with every covering kernel furnished): three states, never
 *   conflated.
 * - Around every local extremum of distance among the grid samples the sampler
 *   refines, twice, on a 24-point sub-grid of the bracket, so a short flyby on a
 *   year-wide view is drawn at its depth, not stepped over. That is a display
 *   aid, not a guarantee: a feature narrower than the grid that produces no
 *   extremum among the samples is missed. Event Finder is what certifies an
 *   extremum.
 * - Work is ordered: what the current view needs, then refinement; a new view
 *   drops queued work for the old one (computed samples stay).
 * - A site elevation profile (#471) samples the target's state relative to the
 *   site's body and, for a SPICE-driven site frame, that frame's orientation,
 *   in the same working sets; the value is the Point Probe geometry composed
 *   from them (`StreamedSiteProfile`).
 */
import type { GeometrySearchWorker } from '@cosmolabe/three';
import { AnalysisBudgetError, type AttitudeScope, type AttitudeSelection, type StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { mergeDependencies, type SearchDependencies } from './search-frame-closure';
import type { ProfileBodies, ProfileQuantityId, ProfileSeries } from './profile-sampling';
import { plotBounds } from './profile-sampling';

type Vec6 = Float64Array;

/** Samples of one target-relative-to-observer state series, by epoch. */
class Store {
  readonly failed = new Set<number>();
  blocked = false;

  hasFailed(et: number): boolean {
    return this.failed.has(et) || (this.blocked && !this.states.has(et));
  }
  readonly states = new Map<number, Vec6 | null>();
  readonly gaps = new Set<number>();
  private readonly days = new Map<number, Set<number>>();

  set(et: number, state: Vec6 | null): void {
    this.states.set(et, state);
    const day = Math.floor(et / 86_400);
    const epochs = this.days.get(day);
    if (epochs) epochs.add(et);
    else this.days.set(day, new Set([et]));
    if (state) this.gaps.delete(et);
    else this.gaps.add(et);
    this.failed.delete(et);
  }

  delete(et: number): void {
    this.states.delete(et);
    this.gaps.delete(et);
    const day = Math.floor(et / 86_400);
    const epochs = this.days.get(day)!;
    epochs.delete(et);
    if (epochs.size === 0) this.days.delete(day);
  }

  *epochsIn(start: number, end: number): Iterable<number> {
    const first = Math.floor(start / 86_400);
    const last = Math.floor(end / 86_400);
    for (const [day, epochs] of this.days) {
      if (day < first || day > last) continue;
      for (const et of epochs) if (et >= start && et <= end) yield et;
    }
  }
}

interface Job {
  readonly owner: string;
  readonly key: string;
  readonly target: string;
  readonly observer: string;
  readonly ets: number[];
  readonly view: number;
  readonly scope: StreamedScope;
  /** Read J2000 → this frame rotations instead of states. */
  readonly rotationFrame?: string;
}

/**
 * A site-relative quantity sampled in the worker (#471): which frame's
 * orientation it needs besides the target's state relative to the site body,
 * and how a value is composed from the two.
 */
export interface StreamedSiteProfile {
  /** The SPICE frame whose J2000 rotation each value needs, or null when the site's orientation needs no kernels. */
  readonly rotationFrame: string | null;
  /** The attitude (CK) kernels that frame is defined through, if any. */
  readonly attitude?: AttitudeScope | Promise<AttitudeScope | { unsupported: string }>;
  /** The value at `et` from the target's J2000 state relative to the site body and that rotation (null when not needed). */
  value(et: number, state: Float64Array, rotation: Float64Array | null): number | null;
}

const REFINE_POINTS = 24;
const REFINE_DEPTH = 2;
const BATCH = 512;
const MAX_PAIR_SAMPLES = 100_000;
const MAX_FAILED_SAMPLES = 4_096;
const MAX_CACHED_SAMPLES = 200_000;
const MAX_CACHED_PAIRS = 16;

export interface StreamedSeries extends ProfileSeries {
  /** Per instant: still being computed. Null values that are not pending are unavailable. */
  pending: boolean[];
  /** A load actually failed for some sample in view: worth a retry. */
  failed: boolean;
  /**
   * Why part of the view cannot be sampled at all, which no retry changes:
   * re-evaluated for every view, so a narrower window that fits is sampled.
   */
  unavailable?: string;
  /** What `unavailable` is: a working set over the analysis budget, or a site frame whose attitude cannot be furnished. */
  unavailableKind?: 'budget' | 'frame';
  /** Fraction of the view's grid computed. */
  progress: number;
  /** The grid spacing, seconds: what a reader should know about how fine the trace is. */
  step: number;
}

/**
 * Why a chunk's working set cannot be furnished within the budget (a single
 * kernel larger than it), or undefined. Shared by every streamed reader.
 */
export function overBudget(plan: StreamedAnalysisPlan, chunk: { start: number; end: number }, attitude: AttitudeSelection = false): string | undefined {
  const bytes = plan.temporalBytes(chunk, attitude);
  if (bytes <= plan.budgetBytes) return undefined;
  // Unknown sizes count as unbounded: refused, never taken for zero bytes.
  if (!Number.isFinite(bytes)) return 'The mission kernels for this stretch include kernels of unknown size, so it cannot be sampled here within the analysis budget.';
  const mb = (b: number) => `${Math.round(b / 2 ** 20)} MB`;
  return `The mission kernels for this stretch need ${mb(bytes)} at once, more than the ${mb(plan.budgetBytes)} analysis budget, so it cannot be sampled here.`;
}

export class StreamedProfileSampler {
  private readonly stores = new Map<string, Store>();
  private queue: Job[] = [];
  /** Resolved attitude scopes of site frames, by the promise that resolves them. */
  private readonly attitudes = new WeakMap<object, AttitudeScope | { unsupported: string }>();
  private running = false;
  private active: { job: Job; cancel: AbortController } | null = null;
  /** Each requester's current view; a job for an older view is dropped. */
  private readonly views = new Map<string, number>();
  private readonly visible = new Map<string, readonly string[]>();
  private viewSeq = 0;
  private disposed = false;

  /** Bumped whenever samples land. */
  revision = 0;
  onChange: (() => void) | null = null;

  /**
   * `depsFor` names what a target-from-observer state reads (#361), so each
   * chunk's working set carries the attitude kernels that state's chains
   * need. Without it the working sets are position-only.
   */
  constructor(
    private readonly plan: StreamedAnalysisPlan,
    private readonly worker: GeometrySearchWorker,
    private readonly depsFor: (target: string, observer: string) => SearchDependencies | null = () => null,
  ) {}

  private store(key: string): Store {
    let s = this.stores.get(key);
    if (s) this.stores.delete(key);
    else s = new Store();
    this.stores.set(key, s);
    return s;
  }

  private trim(): void {
    let samples = 0;
    for (const store of this.stores.values()) samples += store.states.size + store.failed.size;
    const visible = new Set([...this.visible.values()].flat());
    for (const [key, store] of this.stores) {
      if (samples <= MAX_CACHED_SAMPLES && this.stores.size <= MAX_CACHED_PAIRS) break;
      if (visible.has(key)) continue;
      samples -= store.states.size + store.failed.size;
      this.stores.delete(key);
    }
  }

  /** The grid step for a window drawn `px` wide: a power of two seconds, about one sample per pixel. */
  static gridStep(span: number, px: number): number {
    return 2 ** Math.ceil(Math.log2(Math.max(1, span / Math.max(2, px))));
  }

  /**
   * The series for a quantity over `window`, from what is computed so far, and
   * the work to compute the rest queued (replacing the previous view's).
   */
  series(owner: string, quantity: ProfileQuantityId, bodies: { observer: string; target: string; illuminator?: string }, window: { start: number; end: number }, px: number, site?: StreamedSiteProfile): StreamedSeries {
    const step = StreamedProfileSampler.gridStep(window.end - window.start, px);
    const grid: number[] = [];
    grid.push(window.start);
    for (let t = Math.floor(window.start / step) * step + step; t < window.end; t += step) grid.push(t);
    if (window.end > window.start) grid.push(window.end);
    const relKey = `${bodies.target}|${bodies.observer}`;
    const rel = this.store(relKey);
    const sunKey = quantity === 'phase-angle' ? `${bodies.illuminator || 'SUN'}|${bodies.target}` : site?.rotationFrame ? `rotation|J2000|${site.rotationFrame}` : null;
    // The second series a value needs: the illuminator's state, or the site frame's orientation.
    const sun = sunKey ? this.store(sunKey) : null;
    if (quantity === 'site-elevation' && !site) return { ets: [], values: [], pending: [], failed: false, progress: 1, step: 1, ...plotBounds([], false) };
    const valueAt = (t: number, r: Vec6, s: Vec6 | null) => site ? site.value(t, r, s) : valueOf(quantity, r, s);

    this.visible.set(owner, sun ? [relKey, sunKey!] : [relKey]);
    this.trim();

    // Preserve extrema from finer views without drawing every historical sample.
    // Preserve a break on both sides of each bin's known missing samples.
    // Interior points in that bracket are omitted at this scale, so a line
    // cannot cross another known gap within the same bin.
    const gaps = new Map<number, { first: number; last: number }>();
    for (const store of sun ? [rel, sun] : [rel]) {
      for (const t of store.gaps) {
        if (t <= window.start || t >= window.end) continue;
        const bin = Math.floor(t / step);
        const gap = gaps.get(bin);
        if (gap) {
          gap.first = Math.min(gap.first, t);
          gap.last = Math.max(gap.last, t);
        } else gaps.set(bin, { first: t, last: t });
      }
    }
    const gridSet = new Set(grid);
    const bins = new Map<number, { min: number; max: number; lo: number; hi: number }>();
    for (const t of rel.epochsIn(window.start, window.end)) {
      const state = rel.states.get(t);
      if (!state || t <= window.start || t >= window.end || gridSet.has(t)) continue;
      const illumination = sun?.states.get(t);
      if (sun && !illumination) continue;
      const value = valueAt(t, state, illumination ?? null);
      if (value === null) continue;
      const bin = Math.floor(t / step);
      const gap = gaps.get(bin);
      if (gap && t >= gap.first && t <= gap.last) continue;
      const pair = bins.get(bin);
      if (!pair) bins.set(bin, { min: value, max: value, lo: t, hi: t });
      else {
        if (value < pair.min) { pair.min = value; pair.lo = t; }
        if (value > pair.max) { pair.max = value; pair.hi = t; }
      }
    }
    const ets = [...new Set([
      ...grid,
      ...[...bins.values()].flatMap(({ lo, hi }) => [lo, hi]),
      ...[...gaps.values()].flatMap(({ first, last }) => [first, last]),
    ])].sort((a, b) => a - b);

    const values: (number | null)[] = [];
    const pending: boolean[] = [];
    let done = 0;
    let failed = false;
    for (const t of ets) {
      const r = rel.states.get(t);
      const s = sun ? sun.states.get(t) : null;
      const error = rel.hasFailed(t) || !!sun?.hasFailed(t);
      failed ||= error;
      const knownGap = r === null || (sun !== null && s === null);
      const waiting = !error && !knownGap && (r === undefined || (sun !== null && s === undefined));
      pending.push(waiting);
      values.push(waiting || !r || (sun && !s) ? null : valueAt(t, r, s ?? null));
    }
    for (const t of grid) if (rel.states.has(t) && (!sun || sun.states.has(t))) done++;

    // Queue: missing grid samples for this view, nearest the middle first is
    // not worth it -- in time order, in batches per working-set chunk.
    const view = ++this.viewSeq;
    this.views.set(owner, view);
    this.queue = this.queue.filter((j) => j.owner !== owner);
    const active = this.active;
    if (active?.job.owner === owner &&
        (active.job.ets.at(-1)! < window.start || active.job.ets[0] > window.end)) active.cancel.abort();
    // The site frame's attitude kernels are known before its rotations are
    // partitioned, so each rotation working set is budgeted as furnished.
    let attitude: AttitudeScope | null = false;
    let unavailable: string | undefined;
    let unavailableKind: 'budget' | 'frame' | undefined;
    // Epochs refused for this view only (over budget, or no attitude): not
    // failures, so they poison no store and are re-evaluated next view.
    const refused = new Set<number>();
    const pendingAttitude = site?.rotationFrame ? site.attitude : undefined;
    if (pendingAttitude instanceof Promise) {
      const known = this.attitudes.get(pendingAttitude);
      if (known === undefined) {
        attitude = null;
        void pendingAttitude.then((a) => a, (e) => ({ unsupported: e instanceof Error ? e.message : String(e) })).then((a) => {
          this.attitudes.set(pendingAttitude, a);
          this.revision++;
          this.onChange?.();
        });
      } else if (typeof known === 'object' && 'unsupported' in known) { attitude = null; unavailable = known.unsupported; unavailableKind = 'frame'; }
      else attitude = known;
    } else if (pendingAttitude) attitude = pendingAttitude;
    const enq = (key: string, target: string, observer: string, ets: number[], rotationFrame?: string, scoped: AttitudeScope = false) => {
      const over = this.enqueue(owner, view, key, target, observer, ets, window, this.selection(target, observer, scoped, rotationFrame), rotationFrame, refused);
      if (over && !unavailable) { unavailable = over; unavailableKind = 'budget'; }
    };
    const missingRel = grid.filter((t) => !rel.states.has(t) && !rel.hasFailed(t));
    enq(relKey, bodies.target, bodies.observer, missingRel);
    if (sun && attitude !== null) enq(sunKey!, bodies.illuminator || 'SUN', bodies.target, grid.filter((t) => !sun.states.has(t) && !sun.hasFailed(t)), site?.rotationFrame ?? undefined, attitude);
    if (unavailableKind === 'frame' && sun) for (const t of [...grid, ...ets]) if (!sun.states.has(t)) refused.add(t);
    if (quantity === 'range' && missingRel.length === 0 && !failed) this.queueRefinement(enq, bodies, rel, grid, step);
    this.pump();
    // A refused epoch is settled for this view: absent, not still computing.
    for (let i = 0; i < ets.length; i++) if (refused.has(ets[i])) pending[i] = false;
    const sampleable = grid.filter((t) => !refused.has(t)).length;

    return {
      ets,
      values,
      pending,
      failed,
      ...(unavailable ? { unavailable, unavailableKind } : {}),
      progress: sampleable ? Math.min(1, done / sampleable) : 1,
      step,
      ...plotBounds(values, quantity === 'range-rate'),
    };
  }

  /** Forget a requester (its row went away): its queued work is dropped. */
  release(owner: string): void {
    this.views.delete(owner);
    this.visible.delete(owner);
    this.trim();
    if (this.active?.job.owner === owner) this.active.cancel.abort();
    this.queue = this.queue.filter((j) => j.owner !== owner);
  }

  retry(): void {
    for (const store of this.stores.values()) {
      store.failed.clear();
      store.blocked = false;
    }
    this.revision++;
    this.onChange?.();
  }

  /**
   * The attitude kernels a vector's working sets hold: those its own frame
   * closure needs (#361) together with the site frame's, or, with no
   * dependencies known, the site frame's alone (position-only otherwise).
   */
  private selection(target: string, observer: string, scoped: AttitudeScope, rotationFrame?: string): AttitudeSelection {
    const deps = this.depsFor(target, observer);
    if (!deps || scoped === true) return scoped || deps || false;
    if (!scoped) return deps;
    // The site frame's rotation joins the closure as a frame the search reads.
    return rotationFrame ? mergeDependencies([deps, { bodies: [], frames: [rotationFrame] }]) || scoped : scoped;
  }

  /**
   * Queue `ets` by working-set chunk, each with exactly the scope it is
   * budgeted for. A chunk whose own working set exceeds the budget (one kernel
   * larger than it) is not furnished: its epochs go in `refused` for this view
   * only, never into a store's failures, and the reason is returned.
   */
  private enqueue(owner: string, view: number, key: string, target: string, observer: string, ets: number[], window: { start: number; end: number }, selection: AttitudeSelection = false, rotationFrame?: string, refused?: Set<number>): string | undefined {
    if (ets.length === 0) return undefined;
    // A stretch no split brings under budget stays one chunk, refused below
    // alone; the rest of the view is still sampled.
    const chunks = this.plan.chunks(window, selection, undefined, 0, false);
    let over: string | undefined;
    for (const [index, chunk] of chunks.entries()) {
      const inChunk = ets.filter((t) => t >= chunk.start &&
        (index === chunks.length - 1 ? t <= chunk.end : t < chunk.end));
      if (!inChunk.length) continue;
      let scope: StreamedScope;
      try {
        // Exactly the working set the chunk was planned for: one that cannot
        // fit (unknown sizes, or one kernel larger than the budget) is refused.
        scope = this.plan.boundedScope(chunk, selection);
      } catch (err) {
        if (!(err instanceof AnalysisBudgetError)) throw err;
        for (const t of inChunk) refused?.add(t);
        over ??= err.message;
        continue;
      }
      for (let i = 0; i < inChunk.length; i += BATCH) {
        this.queue.push({ owner, key, target, observer, ets: inChunk.slice(i, i + BATCH), view, scope, ...(rotationFrame ? { rotationFrame } : {}) });
      }
    }
    return over;
  }

  /** Brackets around local extrema of distance among the samples, refined on a sub-grid. */
  private queueRefinement(
    enq: (key: string, target: string, observer: string, ets: number[]) => void,
    bodies: { observer: string; target: string },
    rel: Store,
    grid: number[],
    step: number,
  ): void {
    const key = `${bodies.target}|${bodies.observer}`;
    const sorted = [...rel.epochsIn(grid[0], grid[grid.length - 1])].sort((a, b) => a - b);
    const d = sorted.map((t) => {
      const s = rel.states.get(t);
      return s ? Math.hypot(s[0], s[1], s[2]) : NaN;
    });
    const want: number[] = [];
    for (let i = 1; i + 1 < sorted.length; i++) {
      const a = d[i - 1];
      const b = d[i];
      const c = d[i + 1];
      if (!(Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c))) continue;
      if (!((b < a && b <= c) || (b <= a && b < c) || (b > a && b >= c) || (b >= a && b > c))) continue;
      const lo = sorted[i - 1];
      const hi = sorted[i + 1];
      // Depth is implied by the bracket width relative to the grid: stop
      // after REFINE_DEPTH levels below the coarsest step in view.
      if (hi - lo < (2 * step) / (REFINE_POINTS / 2) ** REFINE_DEPTH) continue;
      for (let k = 1; k < REFINE_POINTS; k++) want.push(lo + ((hi - lo) * k) / REFINE_POINTS);
    }
    if (want.length) enq(key, bodies.target, bodies.observer, [...new Set(want)].filter((t) => !rel.states.has(t) && !rel.hasFailed(t)));
  }

  private async pump(): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (!this.disposed && this.queue.length) {
        const job = this.queue.shift()!;
        if (this.views.get(job.owner) !== job.view || this.stores.get(job.key)?.blocked) continue;
        const cancel = new AbortController();
        this.active = { job, cancel };
        let states: Float64Array;
        const width = job.rotationFrame ? 9 : 6;
        try {
          states = await this.worker.runScoped(job.scope, cancel.signal, s => job.rotationFrame
            ? s.rotations('J2000', job.rotationFrame, job.ets)
            : s.states(job.target, job.observer, job.ets));
        } catch (err) {
          if (this.disposed) return;
          if (cancel.signal.aborted || !this.views.has(job.owner)) continue;
          console.warn('[Cosmolabe] profile samples failed:', err);
          const store = this.store(job.key);
          for (const t of job.ets) store.failed.add(t);
          if (store.failed.size >= MAX_FAILED_SAMPLES) {
            store.blocked = true;
            store.failed.clear();
          }
          this.trim();
          this.revision++;
          this.onChange?.();
          continue;
        } finally {
          this.active = null;
        }
        if (this.disposed || cancel.signal.aborted || !this.views.has(job.owner)) continue;
        const store = this.store(job.key);
        job.ets.forEach((t, i) => {
          const v = states.subarray(i * width, i * width + width);
          store.set(t, Number.isFinite(v[0]) ? Float64Array.from(v) : null);
        });
        while (store.states.size > MAX_PAIR_SAMPLES) {
          store.delete(store.states.keys().next().value!);
        }
        this.trim();
        this.revision++;
        this.onChange?.();
      }
    } finally {
      this.running = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.active?.cancel.abort();
    this.queue = [];
    this.stores.clear();
  }
}

function valueOf(quantity: ProfileQuantityId, r: Vec6, sunWrtTarget: Vec6 | null): number | null {
  const dist = Math.hypot(r[0], r[1], r[2]);
  switch (quantity) {
    case 'range':
      return dist;
    case 'relative-speed':
      return Math.hypot(r[3], r[4], r[5]);
    case 'range-rate':
      return dist > 0 ? (r[0] * r[3] + r[1] * r[4] + r[2] * r[5]) / dist : null;
    case 'phase-angle': {
      if (!sunWrtTarget) return null;
      // Angle at the target between the illuminator and the observer.
      const s = sunWrtTarget;
      const ms = Math.hypot(s[0], s[1], s[2]);
      if (!(ms > 0) || !(dist > 0)) return null;
      const cos = (s[0] * -r[0] + s[1] * -r[1] + s[2] * -r[2]) / (ms * dist);
      return Math.acos(Math.max(-1, Math.min(1, cos))) * (180 / Math.PI);
    }
    case 'site-elevation':
      // Composed by the profile's StreamedSiteProfile, never from the pair alone.
      return null;
  }
}

/** Whether a profile's bodies can be sampled from SPICE alone (an analytic or host-fed body cannot). */
export function spiceSampleable(names: readonly string[], spiceName: (name: string) => string | null): boolean {
  return names.every((n) => spiceName(n) !== null);
}

export type { ProfileBodies };
