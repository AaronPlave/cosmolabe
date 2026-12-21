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
 * worker is also released once no build has run for that long, and rebuilt by
 * the next one, so a phone does not hold the heap for a scene whose caches
 * were built at open and are never rebuilt.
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
   * The kernels to furnish, in furnish order. Read when the worker starts, so
   * a worker started after a kernel was dropped onto the scene gets it with
   * the rest, and one rebuilt after a release gets the current list.
   */
  kernels: () => KernelSource[] | Promise<KernelSource[]>;
  /**
   * How long the worker may sit with no build in flight before it is
   * released, in milliseconds. Zero or absent keeps it for the scene.
   */
  idleTimeoutMs?: number;
  /** Builds the client around a worker; a seam for tests. */
  createClient?: (worker: Worker, wasmUrl?: string) => SpiceCacheWorker;
}

export class TrajectoryCacheWorker {
  private worker: SpiceCacheWorker | null = null;
  /** The furnish of the live worker; builds wait on it. */
  private furnished: Promise<void> | null = null;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private startCount = 0;

  constructor(private readonly options: TrajectoryCacheWorkerOptions) {}

  /** True while a worker (and its CSPICE heap) exists. */
  get started(): boolean {
    return this.worker !== null;
  }

  /** How many workers this has started, releases included. */
  get starts(): number {
    return this.startCount;
  }

  /** Build a trajectory cache, starting the worker first if there is none. */
  async buildCache(request: CacheBuildRequest): Promise<TrajectoryCache> {
    if (this.disposed) throw new Error('TrajectoryCacheWorker disposed');
    this.clearIdleRelease();
    this.inFlight++;
    try {
      const worker = this.start();
      await this.furnished;
      return await worker.buildCache(request);
    } finally {
      this.inFlight--;
      this.scheduleIdleRelease();
    }
  }

  /**
   * Furnish kernels that joined the scene after it opened, in the order the
   * main thread furnished them. A worker not yet started needs nothing: it
   * reads the whole list when it does start, and `kernels` has to include
   * these by then.
   */
  async appendKernels(sources: KernelSource[]): Promise<void> {
    const worker = this.worker;
    if (!worker || sources.length === 0) return;
    // After the start's own list, which may still be reading files: furnish
    // order is kernel precedence, so an append must never overtake it.
    const appended = (this.furnished ?? Promise.resolve())
      .catch(() => {})
      .then(() => worker.loadKernels(sources));
    this.furnished = appended;
    appended.catch(() => {});
    await appended;
  }

  /**
   * Wait for the live worker's kernels; resolves at once when there is no
   * worker. Rejects with the furnish error, so a caller can tell a worker that
   * will answer with empty caches from one that will answer correctly.
   */
  async ready(): Promise<void> {
    await this.furnished;
  }

  /** Release the worker now; the next build starts a new one. */
  release(): void {
    this.clearIdleRelease();
    this.worker?.dispose();
    this.worker = null;
    this.furnished = null;
  }

  dispose(): void {
    this.disposed = true;
    this.release();
  }

  private start(): SpiceCacheWorker {
    if (this.worker) return this.worker;
    const createClient = this.options.createClient ?? ((worker, wasmUrl) => new SpiceCacheWorker(worker, wasmUrl));
    const worker = createClient(this.options.createWorker(), this.options.wasmUrl);
    this.worker = worker;
    this.startCount++;
    // The list is asked for now, synchronously, so a kernel dropped after this
    // point is one `appendKernels` adds rather than one this list already has.
    let sources: KernelSource[] | Promise<KernelSource[]>;
    try {
      sources = this.options.kernels();
    } catch (err) {
      sources = Promise.reject(err);
    }
    const furnished = Promise.resolve(sources).then(list => worker.loadKernels(list));
    this.furnished = furnished;
    // A failed furnish is the build's to report; never an unhandled rejection.
    furnished.catch(() => {});
    return worker;
  }

  private clearIdleRelease(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * Armed only when no build is in flight, and cleared by every build on
   * entry, so a live timer means the worker is idle and releasing it can
   * never terminate a build mid-call.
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
