/**
 * Opt-in kernel streaming for a scene (#440 prototype).
 *
 * A catalog that declares `kernelStreaming: { manifest }` is not furnished
 * eagerly. Its manifest (built offline, see
 * scripts/build-cassini-mission-manifest.mjs) lists every kernel in canonical
 * furnish order with its coverage; {@link KernelResidency} keeps the scene's
 * own CSPICE instance holding the kernels the clock needs, in that order, and
 * this module drives it from the clock:
 *
 * - every time change re-plans (throttled) and starts the fetches it needs;
 * - fetched bytes are furnished at the next microtask, as one ordered commit;
 * - the clock is gated: an epoch whose required kernels are not all loaded is
 *   never shown. The scene stays at the last ready epoch (playback stalls in
 *   place) while a badge names both the time on screen and the time loading;
 *   the clock moves on by itself once the commit that makes it ready lands.
 *   The latest request always wins; a pause during the wait stays a pause;
 * - after a commit the scene re-reads SPK coverage and rebuilds trajectory
 *   caches from the kernels now loaded, and it rebuilds them again whenever
 *   the clock leaves the window they were baked for -- trails are always
 *   sampled from CSPICE with this pool, never from anything precomputed.
 *
 * Everything CSPICE answers is from the original archive kernels. What a
 * prototype gives up: the event-search and trajectory workers are not started
 * for a streamed scene (they would each need their own streamed pool), a far
 * seek pauses until its kernels arrive, and a big furnish can stutter a frame.
 */
import type { HeritageSpice } from '@cosmolabe/frames';
import {
  DEFAULT_RESIDENCY_POLICY,
  KernelResidency,
  parseKernelManifest,
  type KernelManifest,
  type ManifestKernel,
} from './kernel-residency';

/** Where trails are drawn, so their SPKs are held: `before`/`after` seconds around the epoch, per epoch range. */
export interface TrajectoryKernelWindow {
  readonly from?: number;
  readonly until?: number;
  readonly before: number;
  readonly after: number;
}

export interface KernelStreamingConfig {
  readonly manifestUrl: string;
  readonly trajectoryWindows: readonly TrajectoryKernelWindow[];
}

/** Trail caches are baked this far either side of the epoch (UniverseRenderer's trajectoryCacheMargin). */
export const TRAIL_CACHE_MARGIN = 5 * 86_400;

export interface StreamingProgress {
  readonly loadedBytes: number;
  readonly totalBytes: number;
  readonly pending: readonly string[];
}

/** Hooks into the scene, filled in once it exists. */
export interface StreamingScene {
  readonly timeController: {
    readonly et: number;
    readonly requestedEt: number;
    readonly holding: boolean;
    readonly rate: number;
    readonly playing: boolean;
    setGate(gate: ((et: number) => boolean) | null): void;
    releaseHold(): boolean;
    onRequest(fn: (et: number) => void): () => void;
    onTimeChange(fn: (et: number) => void): () => void;
  };
  /** Kernels changed: re-read coverage (Universe.invalidateKernelPool). */
  kernelsChanged(): void;
  /** Rebuild trajectory caches from the pool as it is now, around the displayed epoch. */
  trajectoriesChanged(): void;
  /** Only non-SPK kernels changed: frames (CK attitude) must be re-read. */
  framesChanged(): void;
  /** UTC for the badge. */
  formatEt(et: number): string;
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, y: 365.25 * 86_400 };

/** "10d", "1y", "6h" or a number of seconds. */
export function parseDuration(value: unknown): number {
  if (typeof value === 'number') return value;
  const m = typeof value === 'string' ? /^\s*([\d.]+)\s*([smhdy])\s*$/.exec(value) : null;
  if (!m) throw new Error(`kernelStreaming: cannot read duration ${JSON.stringify(value)}`);
  return Number(m[1]) * DURATION_UNITS[m[2]];
}

/** Read a catalog's `kernelStreaming` block; null when the catalog does not stream. */
export function readStreamingConfig(
  json: Record<string, unknown>,
  catalogUrl: string,
  str2et: (s: string) => number,
): KernelStreamingConfig | null {
  const block = json.kernelStreaming as Record<string, unknown> | undefined;
  if (!block || typeof block.manifest !== 'string') return null;
  const windows = Array.isArray(block.trajectoryWindows) ? block.trajectoryWindows : [];
  return {
    manifestUrl: new URL(block.manifest, catalogUrl).href,
    trajectoryWindows: windows.map((w: Record<string, unknown>) => ({
      from: typeof w.from === 'string' ? str2et(w.from) : undefined,
      until: typeof w.until === 'string' ? str2et(w.until) : undefined,
      before: parseDuration(w.before ?? 0),
      after: parseDuration(w.after ?? 0),
    })),
  };
}

export async function fetchManifest(url: string, signal?: AbortSignal): Promise<KernelManifest> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`kernel manifest ${url}: ${res.status}`);
  return parseKernelManifest(await res.json());
}

const MB = 1024 * 1024;

export class KernelStreaming {
  readonly residency: KernelResidency;
  private scene: StreamingScene | null = null;
  private unsubscribe: (() => void)[] = [];
  private commitScheduled = false;
  /** Displayed epoch the trail caches were last baked around. */
  private trailsBakedAt = NaN;
  private disposed = false;
  private lastPlan = { et: NaN, rate: NaN, at: 0 };
  private badge: HTMLElement | null = null;
  private progressListener: ((p: StreamingProgress) => void) | null = null;
  private readonly loadedBytes = new Map<string, number>();
  private readonly kindOf: Map<string, string>;
  /** Wall time spent in commits, for the console summary. */
  readonly stats = { commits: 0, worstCommitMs: 0, worstRebuildMs: 0, fetchedBytes: 0, fetches: 0, trailRebakes: 0, resets: 0 };

  constructor(
    private readonly spice: HeritageSpice,
    readonly manifest: KernelManifest,
    private readonly config: KernelStreamingConfig,
    private readonly onKernelBytes?: (name: string, bytes: Uint8Array) => void,
  ) {
    this.kindOf = new Map(manifest.kernels.map((k) => [k.name, k.kind]));
    this.residency = new KernelResidency(manifest, {
      fetchBytes: (k, signal) => this.fetchKernel(k, signal),
      pool: {
        furnish: (name, bytes) => spice.frames.furnish(name, bytes),
        unload: (name) => spice.unload(name),
        // A kernel displaced behind an inserted one is re-furnished from its
        // staged copy, not fetched again.
        bytesOf: (name) => spice.frames.kernelBytes(name),
      },
      policy: {
        ...DEFAULT_RESIDENCY_POLICY,
        temporalByteBudget: 384 * MB,
        spkSpan: (et) => this.spkSpan(et),
      },
      concurrency: 4,
      onStaged: () => this.scheduleCommit(),
    });
  }

  private spkSpan(et: number): readonly [number, number] {
    for (const w of this.config.trajectoryWindows) {
      if ((w.from === undefined || et >= w.from) && (w.until === undefined || et < w.until)) return [w.before, w.after];
    }
    return [0, 0];
  }

  private async fetchKernel(k: ManifestKernel, signal: AbortSignal): Promise<Uint8Array> {
    const url = new URL(k.url, this.config.manifestUrl).href;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${k.name}: HTTP ${res.status}`);
    let bytes: Uint8Array;
    if (res.body && this.progressListener) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.byteLength;
        this.loadedBytes.set(k.name, got);
        this.reportProgress();
      }
      bytes = new Uint8Array(got);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.byteLength;
      }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
    }
    if (k.bytes && bytes.byteLength !== k.bytes) {
      throw new Error(`${k.name}: got ${bytes.byteLength} bytes, manifest says ${k.bytes}`);
    }
    this.stats.fetches++;
    this.stats.fetchedBytes += bytes.byteLength;
    this.onKernelBytes?.(k.name, bytes);
    return bytes;
  }

  private requiredAt(et: number): ManifestKernel[] {
    const r = this.residency.readiness(et);
    const names = r.status === 'pending' ? r.missing : r.status === 'failed' ? r.failed : [];
    return names.map((n) => this.manifest.kernels.find((k) => k.name === n)!);
  }

  private reportProgress(): void {
    if (!this.progressListener) return;
    const et = this.scene?.timeController.requestedEt ?? this.primeEt;
    const pending = this.requiredAt(et);
    const totalBytes = pending.reduce((s, k) => s + (k.bytes ?? 0), 0);
    const loadedBytes = pending.reduce((s, k) => s + Math.min(this.loadedBytes.get(k.name) ?? 0, k.bytes ?? 0), 0);
    this.progressListener({ loadedBytes, totalBytes, pending: pending.map((k) => k.name) });
  }

  private primeEt = 0;

  /**
   * Furnish what `et` needs before the scene is built: the catalog loader
   * probes SPICE at the scene's epoch, so the first view must be ready first.
   */
  async prime(et: number, onProgress: (p: StreamingProgress) => void, signal?: AbortSignal): Promise<void> {
    this.primeEt = et;
    this.progressListener = onProgress;
    try {
      this.residency.update(et, 0);
      for (;;) {
        signal?.throwIfAborted();
        if (this.disposed) throw new Error('Kernel streaming was disposed during the first load');
        this.commitNow();
        const r = this.residency.readiness(et);
        if (r.status === 'ready') return;
        if (r.status === 'failed') throw new Error(`Could not load kernels for the first view: ${r.failed.join(', ')}`);
        // Wake on the next staged (or failed) fetch, on abort, or on dispose:
        // a cancelled first load must settle, not wait forever.
        await new Promise<void>((resolve) => {
          const done = () => {
            signal?.removeEventListener('abort', done);
            if (this.afterStage === done) this.afterStage = null;
            resolve();
          };
          this.afterStage = done;
          signal?.addEventListener('abort', done, { once: true });
        });
      }
    } finally {
      this.progressListener = null;
    }
  }

  private afterStage: (() => void) | null = null;

  /** Readiness, memoised per pool revision and epoch: the gate asks every frame. */
  private readyMemo = { revision: -1, et: NaN, ready: false };
  isReady(et: number): boolean {
    const m = this.readyMemo;
    if (m.revision === this.residency.revision && m.et === et) return m.ready;
    const ready = this.residency.readiness(et).status === 'ready';
    this.readyMemo = { revision: this.residency.revision, et, ready };
    return ready;
  }

  /** Drive the pool from a scene's clock. */
  attach(scene: StreamingScene): void {
    this.scene = scene;
    this.progressListener = () => this.renderBadge();
    const tc = scene.timeController;
    tc.setGate((et) => this.isReady(et));
    this.trailsBakedAt = tc.et;
    this.unsubscribe = [
      tc.onRequest((et) => this.onRequest(et)),
      tc.onTimeChange((et) => this.onShown(et)),
    ];
    this.onRequest(tc.requestedEt);
  }

  private onRequest(et: number): void {
    const now = performance.now();
    // Re-plan when the clock moved more than a few minutes of scene time or a
    // quarter second of wall time passed; planning is a scan of ~1200 entries.
    // A request the pool cannot serve yet is planned at once if anything it
    // needs has not even been asked for (a small seek just past the window).
    const moved = Math.abs(et - this.lastPlan.et);
    const tc = this.scene!.timeController;
    const rate = tc.playing ? tc.rate : 0;
    let plan = moved > 600 || now - this.lastPlan.at > 250 || rate !== this.lastPlan.rate;
    if (!plan && !this.isReady(et)) {
      const r = this.residency.readiness(et);
      plan = r.status === 'pending' && r.missing.some((n) => this.residency.state(n) === 'absent');
    }
    if (plan) {
      this.lastPlan = { et, rate, at: now };
      this.residency.update(et, rate);
    }
    this.renderBadge();
  }

  /** The displayed epoch moved: rebake trails before it leaves the window they cover. */
  private onShown(et: number): void {
    if (Math.abs(et - this.trailsBakedAt) > TRAIL_CACHE_MARGIN / 2) this.rebakeTrails();
    this.renderBadge();
  }

  private rebakeTrails(): void {
    if (!this.scene) return;
    const t0 = performance.now();
    this.trailsBakedAt = this.scene.timeController.et;
    this.scene.trajectoriesChanged();
    const ms = performance.now() - t0;
    this.stats.worstRebuildMs = Math.max(this.stats.worstRebuildMs, ms);
    this.stats.trailRebakes++;
    if (ms > 100) console.log(`[Cosmolabe] trail rebuild ${ms.toFixed(0)} ms`);
  }

  private scheduleCommit(): void {
    this.afterStage?.();
    if (this.commitScheduled || !this.scene) return;
    this.commitScheduled = true;
    // Outside the render callback: a fetch resolution is its own task, so the
    // pool never changes in the middle of a frame's queries.
    queueMicrotask(() => {
      this.commitScheduled = false;
      if (!this.scene) return;
      this.commitNow();
      // A held seek moves now if the commit made it ready (stalled playback
      // retries on its own next frame).
      this.scene?.timeController.releaseHold();
      this.renderBadge();
    });
  }

  private commitNow(): void {
    // Commit only revisions that make the requested epoch ready (or keep it
    // ready). Until every kernel it requires is here, the pool stays as it is:
    // committing part of it would evict what the epoch still on screen is
    // drawn from, and furnish successors that a later arrival would displace.
    // A requested epoch that cannot load at all leaves the pool alone too.
    const et = this.scene?.timeController.requestedEt ?? this.primeEt;
    const r = this.residency.readiness(et);
    if (r.status === 'failed') return;
    if (r.status === 'pending' && r.missing.some((n) => this.residency.state(n) !== 'staged')) return;
    const before = new Set(this.residency.loaded);
    const t0 = performance.now();
    if (!this.residency.commit()) return;
    const ms = performance.now() - t0;
    this.stats.commits++;
    this.stats.worstCommitMs = Math.max(this.stats.worstCommitMs, ms);
    const after = new Set(this.residency.loaded);
    const changed = [...before, ...after].filter((n) => before.has(n) !== after.has(n));
    if (ms > 50) console.log(`[Cosmolabe] kernel commit ${ms.toFixed(0)} ms (${changed.length} files changed)`);
    for (const n of changed) if (!after.has(n)) this.loadedBytes.delete(n);
    const spkChanged = changed.some((n) => this.kindOf.get(n) === 'SPK');
    if (spkChanged) {
      // Coverage and trails depend on SPKs: re-read coverage, which drops the
      // trajectory caches, and bake them again from the pool as it now is.
      this.scene?.kernelsChanged();
      this.rebakeTrails();
    } else {
      // Attitude (and text) kernels only move frames; trails are untouched.
      this.scene?.framesChanged();
    }
  }

  private renderBadge(): void {
    if (typeof document === 'undefined' || !this.scene) return;
    const tc = this.scene.timeController;
    const et = tc.requestedEt;
    const r = this.residency.readiness(et);
    if (r.status === 'ready' && !tc.holding) {
      this.badge?.remove();
      this.badge = null;
      return;
    }
    if (!this.badge) {
      this.badge = document.createElement('div');
      this.badge.setAttribute('role', 'status');
      this.badge.style.cssText =
        'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:1000;padding:6px 12px;' +
        'border-radius:6px;background:rgba(10,14,24,.85);color:#dfe7ff;font:12px/1.4 system-ui,sans-serif;' +
        'border:1px solid rgba(120,150,255,.35);pointer-events:none;max-width:70vw;text-align:center';
      document.body.appendChild(this.badge);
    }
    const missing = this.requiredAt(et);
    const total = missing.reduce((s, k) => s + (k.bytes ?? 0), 0);
    const got = missing.reduce((s, k) => s + Math.min(this.loadedBytes.get(k.name) ?? 0, k.bytes ?? 0), 0);
    const shown = `Showing ${this.scene.formatEt(tc.et)}`;
    const wanted = this.scene.formatEt(et);
    this.badge.textContent =
      r.status === 'failed'
        ? `${shown}. Could not load ${missing.map((k) => k.name).join(', ')} for ${wanted}; that time is unavailable`
        : `${shown} · loading SPICE kernels for ${wanted}: ${missing.length} file${missing.length === 1 ? '' : 's'}, ` +
          `${(got / MB).toFixed(0)} / ${(total / MB).toFixed(0)} MB`;
  }

  /** One line for the console and tests. */
  summary(): string {
    const resident = this.residency.loaded.length;
    return (
      `${resident} kernels resident (${(this.residency.residentTemporalBytes / MB).toFixed(0)} MB windowed), ` +
      `${this.stats.fetches} fetched (${(this.stats.fetchedBytes / MB).toFixed(0)} MB), ` +
      `${this.stats.commits} commits, slowest ${this.stats.worstCommitMs.toFixed(0)} ms + trail rebuild ${this.stats.worstRebuildMs.toFixed(0)} ms`
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const u of this.unsubscribe) u();
    this.unsubscribe = [];
    this.scene?.timeController.setGate(null);
    this.scene = null;
    this.afterStage?.();
    this.badge?.remove();
    this.badge = null;
    this.residency.dispose();
  }
}
