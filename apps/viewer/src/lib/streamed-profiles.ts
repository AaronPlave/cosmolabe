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
 */
import type { GeometrySearchWorker } from '@cosmolabe/three';
import type { StreamedAnalysisPlan } from './streamed-analysis';
import type { ProfileBodies, ProfileQuantityId, ProfileSeries } from './profile-sampling';
import { plotBounds } from './profile-sampling';

type Vec6 = Float64Array;

/** Samples of one target-relative-to-observer state series, by epoch. */
class Store {
  readonly states = new Map<number, Vec6 | null>();
}

interface Job {
  readonly owner: string;
  readonly key: string;
  readonly target: string;
  readonly observer: string;
  readonly ets: number[];
  readonly view: number;
}

const REFINE_POINTS = 24;
const REFINE_DEPTH = 2;
const BATCH = 512;

export interface StreamedSeries extends ProfileSeries {
  /** Per instant: still being computed. Null values that are not pending are unavailable. */
  pending: boolean[];
  /** Fraction of the view's grid computed. */
  progress: number;
  /** The grid spacing, seconds: what a reader should know about how fine the trace is. */
  step: number;
}

export class StreamedProfileSampler {
  private readonly stores = new Map<string, Store>();
  private queue: Job[] = [];
  private running = false;
  /** Each requester's current view; a job for an older view is dropped. */
  private readonly views = new Map<string, number>();
  private viewSeq = 0;
  private disposed = false;
  private readonly refined = new Set<string>();
  /** Bumped whenever samples land. */
  revision = 0;
  onChange: (() => void) | null = null;

  constructor(
    private readonly plan: StreamedAnalysisPlan,
    private readonly worker: GeometrySearchWorker,
  ) {}

  private store(key: string): Store {
    let s = this.stores.get(key);
    if (!s) this.stores.set(key, (s = new Store()));
    return s;
  }

  /** The grid step for a window drawn `px` wide: a power of two seconds, about one sample per pixel. */
  static gridStep(span: number, px: number): number {
    return 2 ** Math.ceil(Math.log2(Math.max(1, span / Math.max(2, px))));
  }

  /**
   * The series for a quantity over `window`, from what is computed so far, and
   * the work to compute the rest queued (replacing the previous view's).
   */
  series(owner: string, quantity: ProfileQuantityId, bodies: { observer: string; target: string; illuminator?: string }, window: { start: number; end: number }, px: number): StreamedSeries {
    const step = StreamedProfileSampler.gridStep(window.end - window.start, px);
    const first = Math.ceil(window.start / step) * step;
    const grid: number[] = [];
    for (let t = first; t <= window.end; t += step) grid.push(t);
    const rel = this.store(`${bodies.target}|${bodies.observer}`);
    const sunKey = `${bodies.illuminator || 'SUN'}|${bodies.target}`;
    const sun = quantity === 'phase-angle' ? this.store(sunKey) : null;

    // Refinement points already computed inside the window join the grid.
    const extra: number[] = [];
    for (const t of rel.states.keys()) if (t >= window.start && t <= window.end && !Number.isInteger(t / step)) extra.push(t);
    const ets = [...grid, ...extra].sort((a, b) => a - b);

    const values: (number | null)[] = [];
    const pending: boolean[] = [];
    let done = 0;
    for (const t of ets) {
      const r = rel.states.get(t);
      const s = sun ? sun.states.get(t) : null;
      const waiting = r === undefined || (sun !== null && s === undefined);
      pending.push(waiting);
      values.push(waiting || !r || (sun && !s) ? null : valueOf(quantity, r, s ?? null));
    }
    for (const t of grid) if (rel.states.has(t) && (!sun || sun.states.has(t))) done++;

    // Queue: missing grid samples for this view, nearest the middle first is
    // not worth it -- in time order, in batches per working-set chunk.
    const view = ++this.viewSeq;
    this.views.set(owner, view);
    this.queue = this.queue.filter((j) => j.owner !== owner);
    const enq = (key: string, target: string, observer: string, ets: number[]) => this.enqueue(owner, view, key, target, observer, ets);
    const missingRel = grid.filter((t) => !rel.states.has(t));
    enq(`${bodies.target}|${bodies.observer}`, bodies.target, bodies.observer, missingRel);
    if (sun) enq(sunKey, bodies.illuminator || 'SUN', bodies.target, grid.filter((t) => !sun.states.has(t)));
    if (missingRel.length === 0) this.queueRefinement(enq, bodies, rel, grid);
    this.pump();

    return {
      ets,
      values,
      pending,
      progress: grid.length ? done / grid.length : 1,
      step,
      ...plotBounds(values, quantity === 'range-rate'),
    };
  }

  /** Forget a requester (its row went away): its queued work is dropped. */
  release(owner: string): void {
    this.views.delete(owner);
    this.queue = this.queue.filter((j) => j.owner !== owner);
  }

  private enqueue(owner: string, view: number, key: string, target: string, observer: string, ets: number[]): void {
    if (ets.length === 0) return;
    // One job per working-set chunk and batch, so a job's worker scope fits.
    const span = { start: ets[0], end: ets[ets.length - 1] };
    for (const c of this.plan.chunks(span)) {
      const inChunk = ets.filter((t) => t >= c.start && t <= c.end);
      for (let i = 0; i < inChunk.length; i += BATCH) {
        this.queue.push({ owner, key, target, observer, ets: inChunk.slice(i, i + BATCH), view });
      }
    }
  }

  /** Brackets around local extrema of distance among the samples, refined on a sub-grid. */
  private queueRefinement(
    enq: (key: string, target: string, observer: string, ets: number[]) => void,
    bodies: { observer: string; target: string },
    rel: Store,
    grid: number[],
  ): void {
    const key = `${bodies.target}|${bodies.observer}`;
    const sorted = [...rel.states.keys()].filter((t) => t >= grid[0] && t <= grid[grid.length - 1]).sort((a, b) => a - b);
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
      if (!((b <= a && b <= c) || (b >= a && b >= c))) continue;
      const lo = sorted[i - 1];
      const hi = sorted[i + 1];
      const bracketKey = `${key}|${lo}|${hi}`;
      if (this.refined.has(bracketKey)) continue;
      // Depth is implied by the bracket width relative to the grid: stop
      // after REFINE_DEPTH levels below the coarsest step in view.
      const gridStep = grid.length > 1 ? grid[1] - grid[0] : hi - lo;
      if (hi - lo < (2 * gridStep) / (REFINE_POINTS / 2) ** REFINE_DEPTH) continue;
      this.refined.add(bracketKey);
      for (let k = 1; k < REFINE_POINTS; k++) want.push(lo + ((hi - lo) * k) / REFINE_POINTS);
    }
    if (want.length) enq(key, bodies.target, bodies.observer, want.filter((t) => !rel.states.has(t)));
  }

  private async pump(): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (!this.disposed && this.queue.length) {
        const job = this.queue.shift()!;
        if (this.views.get(job.owner) !== job.view) continue;
        const scope = this.plan.scope({ start: job.ets[0], end: job.ets[job.ets.length - 1] });
        const s = this.worker.search({ scope });
        let states: Float64Array;
        try {
          states = await s.states(job.target, job.observer, job.ets);
        } catch (err) {
          if (this.disposed) return;
          console.warn('[Cosmolabe] profile samples failed:', err);
          // Leave them pending rather than calling them gaps.
          continue;
        } finally {
          s.finish();
        }
        const store = this.store(job.key);
        job.ets.forEach((t, i) => {
          const v = states.subarray(i * 6, i * 6 + 6);
          store.states.set(t, Number.isFinite(v[0]) ? Float64Array.from(v) : null);
        });
        this.revision++;
        this.onChange?.();
      }
    } finally {
      this.running = false;
    }
  }

  dispose(): void {
    this.disposed = true;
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
  }
}

/** Whether a profile's bodies can be sampled from SPICE alone (an analytic or host-fed body cannot). */
export function spiceSampleable(names: readonly string[], spiceName: (name: string) => string | null): boolean {
  return names.every((n) => spiceName(n) !== null);
}

export type { ProfileBodies };
