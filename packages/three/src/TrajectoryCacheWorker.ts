/**
 * The trajectory-cache worker, started only when a cache is asked for (#88).
 *
 * A `SpiceCacheWorker` is a second CSPICE instance: a 160 MiB initial heap plus
 * a copy of every SPK, LSK and text PCK the scene furnished. The viewer used to
 * start one for every catalog with kernels, at scene open, whether or not any
 * body in it had a trail long enough to want a cache. On a phone that is the
 * difference between a scene that opens and one that reloads.
 *
 * This holds the recipe instead — where the worker script is, and how to list
 * the kernels — and builds the worker on the first `buildCache`. A scene whose
 * trails all sample on the fly never pays for it. With `idleTimeoutMs` the
 * worker is also released once nothing has used it for that long, and rebuilt
 * by the next build.
 *
 * Correctness over reuse. A worker whose kernel pool may be incomplete — its
 * first furnish failed, or an append did — would answer with plausible but
 * wrong trajectories, so it is discarded, never patched. The next build starts
 * a fresh one from the complete, canonical list (`kernels`), which is in the
 * main thread's furnish order and so preserves precedence. Work in flight —
 * a start, a furnish, an append or a build — holds the worker: the idle timer
 * is disarmed while any of it runs and re-armed only once all of it settles.
 */

import type { CacheBuildRequest, KernelSource } from './SpiceCacheWorker.js';
import { SpiceCacheWorker } from './SpiceCacheWorker.js';
import type { TrajectoryCache } from './TrajectoryCache.js';

export interface TrajectoryCacheWorkerOptions {
  /** Makes a fresh worker; called on the first build and again after a release. */
  createWorker: () => Worker;
  /** Absolute WASM URL from the host when it serves the worker's assets. */
  wasmUrl?: string;
  /**
   * The complete kernel list to furnish, in furnish order. Read synchronously
   * when a worker starts, so it must already include every kernel the main
   * thread has furnished by then (a dropped one included).
   */
  kernels: () => KernelSource[] | Promise<KernelSource[]>;
  /**
   * How long the worker may sit with nothing in flight before it is released,
   * in milliseconds. Zero or absent keeps it for the scene.
   */
  idleTimeoutMs?: number;
  /**
   * Consecutive failed starts after which builds stop starting workers and
   * reject at once, until `appendKernels` signals that the kernel set has
   * changed. Default 2. Each rejected build falls back to the main thread.
   */
  maxFailedStarts?: number;
  /** Told when a worker starts, finishes or fails its furnish, or is released (diagnostics). */
  onActivity?: (activity: TrajectoryWorkerActivity) => void;
  /** Builds the client around a worker; a seam for tests. */
  createClient?: (worker: Worker, wasmUrl?: string) => SpiceCacheWorker;
}

/** What `onActivity` reports. */
export interface TrajectoryWorkerActivity {
  phase: 'started' | 'furnished' | 'furnish-failed' | 'released';
  /** Kernels furnished at start; set on `furnished`. */
  kernels?: number;
  reason?: string;
}

export class TrajectoryCacheWorker {
  private worker: SpiceCacheWorker | null = null;
  /** The live worker's whole furnish so far, appends included. */
  private furnished: Promise<void> | null = null;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private startCount = 0;
  private failedStarts = 0;
  private lastFailure: unknown = null;

  constructor(private readonly options: TrajectoryCacheWorkerOptions) {}

  /** True while a worker (and its CSPICE heap) exists. */
  get started(): boolean {
    return this.worker !== null;
  }

  /** How many workers this has started, releases and rebuilds included. */
  get starts(): number {
    return this.startCount;
  }

  /** Build a trajectory cache, starting the worker first if there is none. */
  async buildCache(request: CacheBuildRequest): Promise<TrajectoryCache> {
    return this.hold(async () => {
      if (!this.worker && this.failedStarts >= (this.options.maxFailedStarts ?? 2)) {
        throw new Error(`Trajectory-cache worker could not be furnished: ${messageOf(this.lastFailure)}`);
      }
      const worker = this.start();
      const furnished = this.furnished!;
      try {
        await furnished;
      } catch (err) {
        this.discard(worker, err);
        throw err;
      }
      return worker.buildCache(request);
    });
  }

  /**
   * Furnish kernels that joined the scene after it opened, in the order the
   * main thread furnished them. `sources` may be a function, read only if a
   * worker is running, so the caller need not read a dropped file's bytes
   * for a worker that does not exist. Resolves true when the worker now holds every
   * kernel the main thread does: either it took these, or there is no worker
   * and the next one will read the complete list. When the worker cannot take
   * them it is discarded, which also leaves no worker behind, so true again.
   *
   * A failed furnish anywhere in the worker's history discards it rather than
   * appending past the gap: a pool with a hole in it answers with trajectories
   * that look right and are not.
   */
  async appendKernels(sources: KernelSource[] | (() => Promise<KernelSource[]>)): Promise<boolean> {
    if (this.disposed) return false;
    // The kernel set changed: a start that failed before may succeed now.
    this.failedStarts = 0;
    // Decided now, synchronously: a worker started after this call read the
    // complete list, these included, and must not be given them twice.
    const worker = this.worker;
    if (!worker) return true;
    // Chained synchronously too, so two appends land in call order even when
    // the second's bytes are read first; a gap before this one (a failed
    // start or append) rejects it without furnishing past the gap.
    const previous = this.furnished ?? Promise.resolve();
    const appended = previous.then(async () => {
      const list = typeof sources === 'function' ? await sources() : sources;
      if (this.worker === worker && list.length > 0) await worker.loadKernels(list);
    });
    this.furnished = appended;
    appended.catch(() => {});
    return this.hold(async () => {
      try {
        await appended;
      } catch (err) {
        this.discard(worker, err);
      }
      return !this.disposed;
    });
  }

  /**
   * Wait for the live worker's kernels; resolves at once when there is no
   * worker. Rejects with the furnish error.
   */
  async ready(): Promise<void> {
    await this.furnished;
  }

  /** Release the worker now; the next build starts a new one. */
  release(): void {
    this.clearIdleRelease();
    if (this.worker) this.options.onActivity?.({ phase: 'released' });
    this.worker?.dispose();
    this.worker = null;
    this.furnished = null;
  }

  dispose(): void {
    this.disposed = true;
    this.release();
  }

  /** Run `job` holding the worker: no idle release can fire until it settles. */
  private async hold<T>(job: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error('TrajectoryCacheWorker disposed');
    this.clearIdleRelease();
    this.inFlight++;
    try {
      return await job();
    } finally {
      this.inFlight--;
      this.scheduleIdleRelease();
    }
  }

  private start(): SpiceCacheWorker {
    if (this.worker) return this.worker;
    const createClient = this.options.createClient ?? ((worker, wasmUrl) => new SpiceCacheWorker(worker, wasmUrl));
    const worker = createClient(this.options.createWorker(), this.options.wasmUrl);
    this.worker = worker;
    this.startCount++;
    this.options.onActivity?.({ phase: 'started' });
    // Read now, synchronously: a kernel the main thread furnishes after this
    // point is one `appendKernels` adds after this list, never before it.
    let sources: KernelSource[] | Promise<KernelSource[]>;
    try {
      sources = this.options.kernels();
    } catch (err) {
      sources = Promise.reject(err);
    }
    let count = 0;
    const furnished = Promise.resolve(sources).then(list => { count = list.length; return worker.loadKernels(list); });
    furnished.then(() => {
      if (this.worker === worker) this.failedStarts = 0;
      this.options.onActivity?.({ phase: 'furnished', kernels: count });
    }, (err: unknown) => this.options.onActivity?.({ phase: 'furnish-failed', reason: messageOf(err) }));
    this.furnished = furnished;
    return worker;
  }

  /** Drop a worker whose pool may be incomplete; the next build starts afresh. */
  private discard(worker: SpiceCacheWorker, err: unknown): void {
    if (this.worker !== worker) return;
    this.failedStarts++;
    this.lastFailure = err;
    this.release();
  }

  private clearIdleRelease(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * Armed only when nothing is in flight, and cleared by every job on entry,
   * so a live timer means the worker is idle and releasing it can never cut
   * a start, a furnish, an append or a build short.
   */
  private scheduleIdleRelease(): void {
    const timeout = this.options.idleTimeoutMs ?? 0;
    this.clearIdleRelease();
    if (timeout <= 0 || this.disposed || !this.worker || this.inFlight > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0) this.release();
    }, timeout);
    this.idleTimer?.unref?.();
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
