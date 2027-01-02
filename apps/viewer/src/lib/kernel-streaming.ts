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
 *   caches from the kernels now loaded (once, at the epoch the commit moves
 *   the clock to), and it rebuilds a line again whenever the clock leaves the
 *   window that line was baked for -- trails are always sampled from CSPICE
 *   with this pool, never from anything precomputed;
 * - a plan is always made for the requested epoch before a commit applies it,
 *   and a drag across the timeline plans only where it rests;
 * - if a commit fails partway (a furnish CSPICE rejects after older files were
 *   unloaded, or an unload that forces a reset), the epoch on screen may no
 *   longer be served: the scene is hidden behind the status panel until it is
 *   again, and a pool that cannot even be cleared asks for a reload.
 *
 * CSPICE answers from the archive kernels. A streamed scene builds its
 * trails from the playback pool and uses separate scoped workers for analysis.
 * A far seek pauses until its positions arrive, and a large furnish can stall
 * the render thread.
 */
import type { HeritageSpice } from '@cosmolabe/frames';
import { fetchWithRetry } from '@cosmolabe/three';
import { FrameDependencies, manifestCkRefs, parseTextKernelData } from './frame-dependencies';
import { setKernelArchive, type KernelArchiveProvider } from '@cosmolabe/core';
import { residencyArchive } from './kernel-archive';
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
  readonly attitude?: {
    readonly frames: readonly string[];
    readonly framePrefixes: readonly string[];
    readonly bodies: readonly string[];
  };
  /** Where the archive originals of thinned CKs can be range-read for native-precision acquisition geometry. */
  readonly nativeArchive?: NativeArchiveRoute;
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
    pause(): void;
    setTime(et: number): void;
    setGate(gate: ((et: number) => boolean) | null): void;
    releaseHold(): boolean;
    onRequest(fn: (et: number) => void): () => void;
    onTimeChange(fn: (et: number) => void): () => void;
  };
  /** Kernels changed: re-read coverage (Universe.invalidateKernelPool). */
  kernelsChanged(changed?: readonly { start: number; end: number }[]): void;
  /**
   * Rebuild SPICE-backed trajectory caches from the pool as it is now, around
   * the displayed epoch: all of them (the SPK set changed) or only those whose
   * baked window the epoch is leaving. Returns how many were rebuilt.
   */
  trajectoriesChanged(all: boolean): number;
  /** Hide (or show again) everything the pool draws: the epoch on screen is not served. */
  setSceneHidden?(hidden: boolean): void;
  /** Only non-SPK kernels changed: frames (CK attitude) must be re-read. */
  framesChanged(): void;
  /** UTC for the badge. */
  formatEt(et: number): string;
}

import type { NativeArchiveRoute } from './native-attitude';

const TEXT_KINDS = new Set(['LSK', 'FK', 'IK', 'SCLK', 'PCK']);

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, y: 365.25 * 86_400 };

/** "10d", "1y", "6h" or a number of seconds. */
export function parseDuration(value: unknown): number {
  if (typeof value === 'number') return value;
  const m = typeof value === 'string' ? /^\s*([\d.]+)\s*([smhdy])\s*$/.exec(value) : null;
  if (!m) throw new Error(`kernelStreaming: cannot read duration ${JSON.stringify(value)}`);
  return Number(m[1]) * DURATION_UNITS[m[2]];
}

/** `nativeArchive: { archive, mirror }`: mirror resolves against the catalog; absent or malformed means none. */
function nativeArchive(value: unknown, catalogUrl: string): { nativeArchive?: NativeArchiveRoute } {
  const v = value as { archive?: unknown; mirror?: unknown } | undefined;
  if (typeof v?.archive !== 'string' || typeof v.mirror !== 'string') return {};
  return { nativeArchive: { archive: v.archive, mirror: new URL(v.mirror, catalogUrl).href } };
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
  const attitude = block.attitude as Record<string, unknown> | undefined;
  const names = (key: string): string[] => {
    const list = attitude?.[key] ?? [];
    if (!Array.isArray(list) || list.some((name) => typeof name !== 'string' || !name.trim())) {
      throw new Error(`kernelStreaming.attitude.${key} must be a list of nonempty strings`);
    }
    return list.map((name: string) => name.trim().toUpperCase());
  };
  return {
    ...(attitude === undefined ? {} : { attitude: {
      frames: names('frames'), framePrefixes: names('framePrefixes'), bodies: names('bodies'),
    } }),
    manifestUrl: new URL(block.manifest, catalogUrl).href,
    ...(nativeArchive(block.nativeArchive, catalogUrl)),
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

/**
 * Decoded kernels kept after they leave the pool, so that going back and forth
 * between two times does not download, unpack and verify them again. One jump
 * needs about 10 MB of Europa Clipper's.
 */
const RECENT_BYTES = 32 * MB;

/** How long the files that only extend the trail are waited for, to be furnished together (ms). */
const OPTIONAL_WAIT = 400;

/** What the timeline shows for a span of time: can it be shown at once? */
export type BufferState = 'ready' | 'loading' | 'absent' | 'failed';

export interface BufferRange {
  readonly start: number;
  readonly end: number;
  readonly state: BufferState;
}

const BUFFER_RANK: Record<BufferState, number> = { ready: 0, loading: 1, absent: 2, failed: 3 };

/**
 * What `coverage` leaves open in [start, end]. Gaps too narrow to see at this
 * scale are left out: the strip draws each at least a pixel wide, so hundreds
 * of short ones would read as one long gap.
 */
export function visibleGaps(coverage: readonly { readonly start: number; readonly end: number }[], start: number, end: number): [number, number][] {
  const gaps: [number, number][] = [];
  let at = start;
  for (const c of coverage) {
    if (c.end <= start) continue;
    if (c.start >= end) break;
    if (c.start > at) gaps.push([at, c.start]);
    at = Math.max(at, c.end);
  }
  if (at < end) gaps.push([at, end]);
  return gaps.filter(([s, e]) => e - s >= (end - start) / 2000);
}

/**
 * Partition [start, end] by readiness, given each kernel's state and the
 * epochs at which it is required (its coverage widened by the required pad,
 * and for SPKs by the trail span in force there). An epoch is ready only when
 * every kernel it requires is resident -- the readiness rule itself, inverted
 * per kernel -- and otherwise takes the worst state among what it is missing.
 */
export function bufferRanges(
  missing: readonly { readonly state: Exclude<BufferState, 'ready'>; readonly requiredOver: readonly (readonly [number, number])[] }[],
  start: number,
  end: number,
): BufferRange[] {
  const edges: { at: number; rank: number; delta: number }[] = [];
  for (const m of missing) {
    const rank = BUFFER_RANK[m.state];
    for (const [s, e] of m.requiredOver) {
      const a = Math.max(s, start);
      const b = Math.min(e, end);
      if (b <= a) continue;
      edges.push({ at: a, rank, delta: 1 }, { at: b, rank, delta: -1 });
    }
  }
  edges.sort((x, y) => x.at - y.at);
  const counts = [0, 0, 0, 0];
  const states: BufferState[] = ['ready', 'loading', 'absent', 'failed'];
  const out: BufferRange[] = [];
  let at = start;
  const current = () => states[counts[3] ? 3 : counts[2] ? 2 : counts[1] ? 1 : 0];
  let state = current();
  for (const e of edges) {
    if (e.at > at) {
      const last = out[out.length - 1];
      if (last && last.state === state && last.end === at) out[out.length - 1] = { ...last, end: e.at };
      else out.push({ start: at, end: e.at, state });
      at = e.at;
    }
    counts[e.rank] += e.delta;
    state = current();
  }
  if (end > at) {
    const last = out[out.length - 1];
    if (last && last.state === state && last.end === at) out[out.length - 1] = { ...last, end };
    else out.push({ start: at, end, state });
  }
  return out;
}

/** Decode one gzip member (a prepared kernel) with the platform's DecompressionStream. */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class KernelStreaming {
  readonly residency: KernelResidency;
  private readonly archive: KernelArchiveProvider;
  private scene: StreamingScene | null = null;
  private unsubscribe: (() => void)[] = [];
  private commitScheduled = false;
  private disposed = false;
  private lastPlan = { et: NaN, rate: NaN, at: 0 };
  private badge: HTMLElement | null = null;
  private progressListener: ((p: StreamingProgress) => void) | null = null;
  private readonly loadedBytes = new Map<string, number>();
  private replay: {
    et: number;
    structures?: ReadonlySet<number> | null;
    preserve: readonly string[];
    validate(): void;
    finish(error?: { cause: unknown }, replan?: boolean): void;
  } | undefined;

  private get desiredEt(): number {
    return this.replay?.et ?? this.scene?.timeController.requestedEt ?? this.primeEt;
  }
  private readonly lifetime = new AbortController();
  get signal(): AbortSignal { return this.lifetime.signal; }

  private readonly kindOf: Map<string, string>;
  /** Wall time spent in commits, for the console summary. */
  readonly stats = { commits: 0, worstCommitMs: 0, worstRebuildMs: 0, fetchedBytes: 0, transferredBytes: 0, fetches: 0, reused: 0, trailRebakes: 0, resets: 0, furnishes: 0, unloads: 0 };

  /** Bounded diagnostic history, in ms, for controlled browser measurements. */
  readonly timings = { commit: [] as number[], rebuild: [] as number[], furnish: [] as number[], unload: [] as number[], download: [] as number[], unpack: [] as number[] };

  /** Everything recorded so far, summed: `furnish` and `unload` are part of `commit`; `download` and `unpack` overlap one another. */
  readonly totalMs = { commit: 0, rebuild: 0, furnish: 0, unload: 0, download: 0, unpack: 0 };

  private record(kind: keyof KernelStreaming['timings'], ms: number): void {
    this.totalMs[kind] += ms;
    const history = this.timings[kind];
    if (history.length >= 512) history.shift();
    history.push(ms);
  }

  constructor(
    private readonly spice: HeritageSpice,
    readonly manifest: KernelManifest,
    readonly config: KernelStreamingConfig,
    private readonly onKernelBytes?: (name: string, bytes: Uint8Array) => void,
  ) {
    this.kindOf = new Map(manifest.kernels.map((k) => [k.name, k.kind]));
    this.hasCkRefs = manifest.kernels.some((k) => k.kind === 'CK' && k.ck?.some((c) => c.refs));
    this.residency = new KernelResidency(manifest, {
      fetchBytes: async (k, signal) => {
        const bytes = await this.fetchKernel(k, signal);
        signal.throwIfAborted();
        if (TEXT_KINDS.has(k.kind)) this.texts.set(k.name, new TextDecoder('latin1').decode(bytes));
        this.onKernelBytes?.(k.name, bytes);
        return bytes;
      },
      pool: {
        furnish: (name, bytes) => {
          const start = performance.now();
          spice.frames.furnish(name, bytes);
          this.record('furnish', performance.now() - start);
          this.stats.furnishes++;
        },
        unload: (name) => {
          const start = performance.now();
          spice.unload(name);
          this.record('unload', performance.now() - start);
          this.stats.unloads++;
        },
        // A kernel displaced behind an inserted one is re-furnished from its
        // staged copy, not fetched again.
        bytesOf: (name) => spice.frames.kernelBytes(name),
        clear: () => spice.frames.clearAll(),
      },
      policy: {
        ...DEFAULT_RESIDENCY_POLICY,
        temporalByteBudget: 384 * MB,
        spkSpan: (et) => this.spkSpan(et),
        ckStructures: () => this.replay?.structures === undefined ? this.activeStructures() : this.replay.structures,
      },
      concurrency: 4,
      onStaged: () => this.scheduleCommit(),
    });
    // Faults read the whole source, not only the pool: data on its way or that
    // failed to load is not reported as a gap (#43).
    this.archive = residencyArchive(manifest, (name) => this.residency.state(name), (id) => this.requestStructure(id));
    setKernelArchive(spice, this.archive);
  }

  // ── Attitude consumers (#457) ──
  // A CK is planned only while something asks for a frame it serves. Frames are
  // resolved to CK structures through the text kernels and the manifest's CK
  // reference frames (frame-dependencies.ts); a manifest that does not record
  // those, or a frame the resolver cannot follow, plans every CK as before.

  private readonly texts = new Map<string, string>();
  private deps: FrameDependencies | null = null;
  private readonly hasCkRefs: boolean;
  private readonly demand = new Map<number, number>();
  private demandAll = -Infinity;
  private demandTimer: ReturnType<typeof setTimeout> | undefined;
  private replanQueued = false;
  private readonly attitudeMemo = new Map<string, { revision: number; et: number }>();

  /** Wall-clock milliseconds a CK structure stays planned after its last query. */
  static readonly ATTITUDE_DEMAND_MS = 30_000;

  private frameDependencies(): FrameDependencies | null {
    if (this.deps) return this.deps;
    const text = this.manifest.kernels.filter((k) => TEXT_KINDS.has(k.kind));
    if (text.some((k) => !this.texts.has(k.name))) return null;
    const pool = new Map<string, (string | number)[]>();
    for (const k of text) parseTextKernelData(this.texts.get(k.name)!, pool);
    this.deps = new FrameDependencies(pool, manifestCkRefs(this.manifest.kernels));
    return this.deps;
  }

  /** CK structures planned now; null plans every CK. */
  activeStructures(): ReadonlySet<number> | null {
    if (!this.hasCkRefs) return null;
    const now = performance.now();
    if (now - this.demandAll < KernelStreaming.ATTITUDE_DEMAND_MS) return null;
    for (const [id, at] of this.demand) if (now - at >= KernelStreaming.ATTITUDE_DEMAND_MS) this.demand.delete(id);
    return new Set(this.demand.keys());
  }

  /**
   * A display evaluation needs CK structure `id` and found it not resident:
   * plan it, as a pxform through the guard would (#344 Dec 27). The renderer
   * asks every frame while it waits, which also keeps the demand alive.
   */
  requestStructure(id: number): void {
    if (!this.hasCkRefs || this.disposed) return;
    const now = performance.now();
    const added = !this.demand.has(id);
    this.demand.set(id, now);
    if (added) this.queueReplan();
    this.scheduleDemandExpiry(now);
  }

  /** CK structures `frames` depend on; null when every CK must be assumed. */
  structuresFor(frames: readonly string[]): ReadonlySet<number> | null {
    if (!this.hasCkRefs) return null;
    return this.frameDependencies()?.union(frames) ?? null;
  }

  /**
   * Whether attitude in `frames` can be answered at `et`, from the CKs those
   * frames need. Asking registers them as wanted, so the pool plans them.
   */
  attitudeReadiness(et: number, frames: readonly string[]): 'ready' | 'pending' | 'not-loaded' | 'failed' {
    // Loading only for an actual request; files nobody asked for are not loaded (#344).
    const word = (r: ReturnType<KernelResidency['readiness']>) => (r.status === 'pending' && !r.requested ? 'not-loaded' as const : r.status);
    if (!this.hasCkRefs) return word(this.residency.readiness(et));
    const structures = this.structuresFor(frames);
    const now = performance.now();
    let added = false;
    if (!structures) {
      added = now - this.demandAll >= KernelStreaming.ATTITUDE_DEMAND_MS;
      this.demandAll = now;
    } else {
      for (const id of structures) {
        if (!this.demand.has(id)) added = true;
        this.demand.set(id, now);
      }
    }
    if (added) this.queueReplan();
    this.scheduleDemandExpiry(now);
    const key = frames.join('|');
    const memo = this.attitudeMemo.get(key);
    if (memo && memo.revision === this.residency.revision && memo.et === et) return 'ready';
    const status = word(this.residency.readiness(et, structures ? { structures } : {}));
    // Failed or staged fetches can change readiness without a pool revision.
    if (status === 'ready') {
      if (this.attitudeMemo.size > 256) this.attitudeMemo.clear();
      this.attitudeMemo.set(key, { revision: this.residency.revision, et });
    }
    return status;
  }

  private scheduleDemandExpiry(now: number): void {
    if (this.demandTimer || this.disposed) return;
    const ttl = KernelStreaming.ATTITUDE_DEMAND_MS;
    const next = now - this.demandAll < ttl ? this.demandAll + ttl
      : Math.min(...[...this.demand.values()].map(at => at + ttl));
    if (!Number.isFinite(next)) return;
    this.demandTimer = setTimeout(() => {
      this.demandTimer = undefined;
      this.activeStructures();
      this.queueReplan();
      this.scheduleDemandExpiry(performance.now());
    }, Math.max(1, next - now));
  }

  private queueReplan(): void {
    if (this.replanQueued) return;
    this.replanQueued = true;
    queueMicrotask(() => {
      this.replanQueued = false;
      if (this.scene && !this.disposed) this.plan(this.desiredEt);
    });
  }

  private spkSpan(et: number): readonly [number, number] {
    const o = this.trailOverride;
    for (const w of this.config.trajectoryWindows) {
      if ((w.from === undefined || et >= w.from) && (w.until === undefined || et < w.until)) {
        return o ? [Math.max(w.before, o[0]), Math.max(w.after, o[1])] : [w.before, w.after];
      }
    }
    return o ?? [0, 0];
  }

  private trailOverride: readonly [number, number] | null = null;

  /** Longest span a runtime trail override may make resident around the clock, each way. */
  static readonly MAX_TRAIL_OVERRIDE = 400 * 86400;

  /**
   * A runtime trajectory override (the Selected Body panel): SPKs are kept
   * resident for `before` seconds behind the clock and `after` ahead, at least,
   * capped at {@link MAX_TRAIL_OVERRIDE}; null returns to the catalog windows.
   * Returns the span actually planned for.
   */
  setTrailOverride(span: readonly [number, number] | null): readonly [number, number] | null {
    const cap = KernelStreaming.MAX_TRAIL_OVERRIDE;
    this.trailOverride = span ? [Math.min(cap, Math.max(0, span[0])), Math.min(cap, Math.max(0, span[1]))] : null;
    if (this.scene) this.plan(this.desiredEt);
    return this.trailOverride;
  }

  /** A fresh, transferable copy of resident decoded bytes for the analysis worker. */
  readResidentKernel(name: string): ArrayBuffer | undefined {
    if (!this.residency.loaded.includes(name)) return;
    const bytes = this.spice.frames.kernelBytes(name);
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
      ? bytes.buffer : Uint8Array.from(bytes).buffer;
  }

  async prepareReplay(et: number, callerSignal: AbortSignal, validate: () => void, frames?: readonly string[]): Promise<void> {
    const signal = AbortSignal.any([callerSignal, this.signal]);
    const tc = this.scene?.timeController;
    signal.throwIfAborted();
    if (!tc) throw new Error('The live scene is unavailable.');
    this.replay?.finish({ cause: new DOMException('Replay superseded.', 'AbortError') }, false);
    tc.pause();
    const preserve = this.residency.requiredAt(tc.et);
    const structures = frames && this.structuresFor(frames);
    await new Promise<void>((resolve, reject) => {
      const cancel = () => finish({ cause: signal.reason });
      const finish = (error?: { cause: unknown }, replan = true) => {
        signal.removeEventListener('abort', cancel);
        this.replay = undefined;
        if (error) {
          if (replan && !this.disposed) this.plan(tc.requestedEt);
          reject(error.cause);
        } else {
          if (frames) this.attitudeReadiness(et, frames);
          tc.setTime(et);
          if (tc.requestedEt === et && !this.replay && !this.disposed) this.plan(et);
          resolve();
        }
      };
      if (this.planTimer) clearTimeout(this.planTimer);
      this.planTimer = null;
      this.replay = { et, structures, preserve, validate, finish };
      signal.addEventListener('abort', cancel, { once: true });
      this.residency.retryFailed();
      this.plan(et);
      this.renderBadge();
    });
  }

  private async fetchKernel(k: ManifestKernel, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    const recent = this.recent.get(k.name);
    if (recent) {
      this.remember(k.name, recent);
      this.stats.reused++;
      return recent;
    }
    const url = new URL(k.url, this.config.manifestUrl).href;
    const asked = performance.now();
    // Progress is reported in decoded bytes (what the badge and the budget
    // count), scaled from the bytes on the wire when the file is gzipped.
    const wireScale = k.transferBytes && k.bytes && url.endsWith('.gz') ? k.bytes / k.transferBytes : 1;
    let wire = new Uint8Array(0);
    const res = await fetchWithRetry(url, { signal }, {
      tries: 3,
      // A transport error can arrive after headers, while reading the body.
      fetchImpl: async (input, init) => {
        this.loadedBytes.delete(k.name);
        const response = await fetch(input, init);
        if (response.ok) wire = await this.readKernelWire(response, k.name, wireScale);
        else await response.body?.cancel().catch(() => {});
        return response;
      },
    });
    if (!res.ok) throw new Error(`${k.name}: HTTP ${res.status}`);
    const arrived = performance.now();
    this.record('download', arrived - asked);
    // A prepared kernel is gzipped on its own and served as raw bytes. If a
    // server or proxy already undid that (Content-Encoding), the magic number
    // is gone and the bytes are used as they are: never decoded twice.
    const gz = url.endsWith('.gz') && wire[0] === 0x1f && wire[1] === 0x8b;
    const bytes = gz ? await gunzip(wire) : wire;
    if (k.bytes && bytes.byteLength !== k.bytes) {
      throw new Error(`${k.name}: got ${bytes.byteLength} bytes, manifest says ${k.bytes}`);
    }
    if (k.sha256 && globalThis.crypto?.subtle) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
      const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
      if (hex !== k.sha256) throw new Error(`${k.name}: sha256 ${hex.slice(0, 12)}… does not match the manifest`);
    }
    this.record('unpack', performance.now() - arrived);
    this.stats.fetches++;
    this.stats.fetchedBytes += bytes.byteLength;
    this.stats.transferredBytes += wire.byteLength;
    if (k.residency === 'temporal') this.remember(k.name, bytes);
    return bytes;
  }

  /** Verified bytes of the kernels fetched last, oldest first. */
  private readonly recent = new Map<string, Uint8Array>();

  private remember(name: string, bytes: Uint8Array): void {
    this.recent.delete(name);
    this.recent.set(name, bytes);
    let total = 0;
    for (const b of this.recent.values()) total += b.byteLength;
    for (const [oldest, b] of this.recent) {
      if (total <= RECENT_BYTES) break;
      this.recent.delete(oldest);
      total -= b.byteLength;
    }
  }

  private async readKernelWire(res: Response, name: string, wireScale: number): Promise<Uint8Array<ArrayBuffer>> {
    if (res.body && this.progressListener) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.byteLength;
        this.loadedBytes.set(name, Math.round(got * wireScale));
        this.reportProgress();
      }
      const wire = new Uint8Array(got);
      let at = 0;
      for (const c of chunks) {
        wire.set(c, at);
        at += c.byteLength;
      }
      return wire;
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  private requiredAt(et: number): ManifestKernel[] {
    const r = this.residency.readiness(et, { positions: !this.scene });
    const names = r.status === 'pending' ? r.missing : r.status === 'failed' ? r.failed : [];
    return names.flatMap((n) => this.manifest.kernels.find((k) => k.name === n) ?? []);
  }

  private reportProgress(): void {
    if (!this.progressListener) return;
    const et = this.desiredEt;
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
        const r = this.residency.readiness(et, { positions: true });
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
    // Positions are enough to show an epoch; attitude follows (see readiness).
    const ready = this.residency.readiness(et, { positions: true }).status === 'ready';
    this.readyMemo = { revision: this.residency.revision, et, ready };
    return ready;
  }

  /** Drive the pool from a scene's clock. */
  attach(scene: StreamingScene): void {
    this.scene = scene;
    this.progressListener = () => this.renderBadge();
    const tc = scene.timeController;
    tc.setGate((et) => this.isReady(et));
    this.unsubscribe = [
      tc.onRequest((et) => this.onRequest(et)),
      tc.onTimeChange(() => this.onShown()),
    ];
    this.plan(tc.requestedEt);
  }

  /** The last request, to tell a drag across the timeline from a seek. */
  private lastRequest = { et: NaN, at: -Infinity, streak: 0 };
  private planTimer: ReturnType<typeof setTimeout> | null = null;

  private onRequest(et: number): void {
    const superseded = this.replay;
    superseded?.finish({ cause: new DOMException('Replay superseded by a time request.', 'AbortError') }, false);
    const now = performance.now();
    const tc = this.scene!.timeController;
    const rate = tc.playing ? tc.rate : 0;
    // A drag is a run of requests for different epochs in quick succession
    // while paused (playback asks every frame, and a held request is asked
    // again unchanged; neither is a drag).
    const last = this.lastRequest;
    const moved = et !== last.et;
    const streak = moved && now - last.at < 120 ? last.streak + 1 : moved ? 0 : last.streak;
    this.lastRequest = { et, at: now, streak };
    if (this.planTimer) {
      clearTimeout(this.planTimer);
      this.planTimer = null;
    }
    const stale = !this.residency.targetCovers(et);
    const due = Math.abs(et - this.lastPlan.et) > 600 || now - this.lastPlan.at > 250 || rate !== this.lastPlan.rate;
    if (stale && streak >= 2 && !tc.playing && !this.isReady(et)) {
      // A scrub in progress: don't start downloads for every position the
      // pointer passes through. Plan once it rests (or the next request comes).
      this.planTimer = setTimeout(() => {
        this.planTimer = null;
        if (this.scene) this.plan(this.desiredEt);
      }, 150);
    } else if (stale || due || superseded) {
      this.plan(et);
    }
    this.renderBadge();
  }

  private plan(et: number): void {
    // A broken pool plans nothing (and must not schedule commits that would
    // re-request the held time, which asks for a plan again).
    if (this.residency.broken) return;
    const tc = this.scene!.timeController;
    const rate = tc.playing ? tc.rate : 0;
    this.lastPlan = { et, rate, at: performance.now() };
    this.residency.update(et, rate);
    // Eviction-only and staged-only changes commit too, without waiting for a
    // network completion; commitNow decides whether it is safe.
    this.scheduleCommit();
  }

  /** The displayed epoch moved: rebake the trails whose baked window it is leaving. */
  private onShown(): void {
    if (!this.suppressRebake) this.refreshTrails(false);
    this.renderBadge();
  }

  /** Set while a commit releases a held seek: the commit rebakes once, at the new epoch. */
  private suppressRebake = false;

  private refreshTrails(all: boolean): void {
    if (!this.scene) return;
    const t0 = performance.now();
    const n = this.scene.trajectoriesChanged(all);
    if (n === 0) return;
    const ms = performance.now() - t0;
    this.record('rebuild', ms);
    this.stats.worstRebuildMs = Math.max(this.stats.worstRebuildMs, ms);
    this.stats.trailRebakes++;
    if (ms > 100) console.log(`[Cosmolabe] trail rebuild ${ms.toFixed(0)} ms (${n} line${n === 1 ? '' : 's'})`);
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
      const tc = this.scene.timeController;
      const spkChanged = this.commitNow();
      // A held seek moves now if the commit made it ready (stalled playback
      // retries on its own next frame). Trails are baked once, after it moved:
      // not at the old epoch and then again at the new one.
      this.suppressRebake = true;
      try {
        const replay = this.replay;
        if (replay) {
          const status = this.residency.readiness(replay.et).status;
          if (status === 'failed') {
            replay.finish({ cause: new Error('Live geometry failed to load. Retry replay.') });
          } else if (status === 'ready') {
            try {
              replay.validate();
              replay.finish();
            } catch (cause) {
              replay.finish({ cause });
            }
          }
        } else {
          tc.releaseHold();
        }
      } finally {
        this.suppressRebake = false;
      }
      if (spkChanged) this.refreshTrails(true);
      this.checkDisplayed();
      this.renderBadge();
    });
  }

  /** The epoch on screen lost its kernels (a failed commit or a reset). */
  private displayInvalid = false;

  /** Whether the epoch on screen is drawn from a pool that serves it. */
  get displayValid(): boolean {
    return !this.displayInvalid;
  }

  /**
   * After a pool change: if the epoch on screen is no longer served (a
   * furnish failed after older files were unloaded, or the pool was reset),
   * the scene is hidden behind the status panel rather than drawn from a pool
   * that cannot answer for it, and that epoch is asked for again.
   */
  private checkDisplayed(): void {
    if (!this.scene) return;
    const tc = this.scene.timeController;
    const ok = this.isReady(tc.et);
    if (ok === !this.displayInvalid) return;
    this.displayInvalid = !ok;
    this.scene.setSceneHidden?.(!ok);
    if (ok) {
      this.scene.kernelsChanged();
      this.refreshTrails(true);
    } else if (!tc.holding) {
      this.plan(tc.et);
    }
  }

  private optionalSince: number | null = null;
  private optionalTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The epoch is already shown and only files that extend the trail (or are
   * fetched ahead) are still arriving. Every commit re-reads coverage and bakes
   * the trail again, so take those files together: when the last one is here,
   * or after a moment. Pointing that has all arrived is never held back.
   */
  private awaitOptional(et: number): boolean {
    const { current } = this.residency;
    const arriving = !!this.scene && !this.replay && current.wanted.some((n) => this.residency.state(n) === 'pending');
    const attitude = arriving ? this.residency.readiness(et) : null;
    const pointingHere = attitude?.status === 'pending' && attitude.missing.every((n) => this.residency.state(n) === 'staged');
    const now = performance.now();
    if (arriving && !pointingHere) {
      this.optionalSince ??= now;
      const left = this.optionalSince + OPTIONAL_WAIT - now;
      if (left > 0) {
        this.optionalTimer ??= setTimeout(() => {
          this.optionalTimer = null;
          this.scheduleCommit();
        }, left);
        return true;
      }
    }
    this.clearOptionalWait();
    return false;
  }

  private clearOptionalWait(): void {
    this.optionalSince = null;
    if (this.optionalTimer) clearTimeout(this.optionalTimer);
    this.optionalTimer = null;
  }

  /** Commit if safe; returns whether the SPK set changed. */
  private commitNow(): boolean {
    // Commit only revisions that make the requested epoch ready (or keep it
    // ready), from a plan made for it. Until every kernel it requires is here,
    // the pool stays as it is: committing part of it would evict what the
    // epoch still on screen is drawn from, and furnish successors that a later
    // arrival would displace. A requested epoch that cannot load at all leaves
    // the pool alone too.
    const et = this.desiredEt;
    if (this.residency.broken) return false;
    if (!this.residency.targetCovers(et)) {
      // Re-plan for the request, without scheduling another commit: this one
      // goes ahead with it. Not during a drag, which plans where it rests:
      // until then nothing is committed.
      if (!this.scene || this.planTimer) return false;
      const tc = this.scene.timeController;
      const rate = tc.playing ? tc.rate : 0;
      this.lastPlan = { et, rate, at: performance.now() };
      this.residency.update(et, rate);
      if (!this.residency.targetCovers(et)) return false;
    }
    // Positions first: a commit that makes the epoch showable goes ahead while
    // its attitude kernels are still arriving; they are added as they land.
    const replay = this.replay;
    const r = this.residency.readiness(et, { positions: !replay });
    if (r.status === 'failed') return false;
    if (r.status === 'pending' && r.missing.some((n) => this.residency.state(n) !== 'staged')) return false;
    if (r.status === 'ready' && this.awaitOptional(et)) return false;
    const before = new Set(this.residency.loaded);
    const resets = this.residency.resets;
    const t0 = performance.now();
    // A partial CK set cannot serve configured attitude queries. Furnish the
    // overlapping epoch dependencies together instead of repeatedly rebuilding
    // the suffix as earlier CKs arrive, while letting position commits through.
    const attitude = this.residency.readiness(et);
    const deferCk = attitude.status === 'pending' &&
      attitude.missing.some((name) => this.kindOf.get(name) === 'CK' && this.residency.state(name) !== 'staged');
    // Keep the displayed epoch's required kernels through live validation.
    // The next plan drops this temporary protection once replay commits or fails.
    const preserve = replay?.preserve ?? [];
    if (!this.residency.commit(name => !deferCk || this.kindOf.get(name) !== 'CK', preserve)) return false;
    const ms = performance.now() - t0;
    this.record('commit', ms);
    this.stats.commits++;
    this.stats.resets += this.residency.resets - resets;
    this.stats.worstCommitMs = Math.max(this.stats.worstCommitMs, ms);
    const after = new Set(this.residency.loaded);
    const changed = [...before, ...after].filter((n) => before.has(n) !== after.has(n));
    if (ms > 50) console.log(`[Cosmolabe] kernel commit ${ms.toFixed(0)} ms (${changed.length} files changed)`);
    for (const n of changed) if (!after.has(n)) this.loadedBytes.delete(n);
    const spkChanged = changed.some((n) => this.kindOf.get(n) === 'SPK');
    // Coverage depends on SPKs: re-read it (which drops the trajectory caches);
    // attitude (and text) kernels only move frames.
    if (spkChanged) {
      const touched = this.manifest.kernels.filter((k) => changed.includes(k.name) && k.kind !== 'CK');
      const ranges = touched.every((k) => k.kind === 'SPK' && k.residency === 'temporal' && k.coverage?.length)
        ? touched.flatMap((k) => this.requiredOver(k).map(([start, end]) => ({ start, end }))) : undefined;
      this.scene?.kernelsChanged(ranges);
    }
    else this.scene?.framesChanged();
    return spkChanged;
  }

  /** Epoch spans over which a kernel is required (see {@link bufferRanges}). */
  private requiredOver(k: ManifestKernel): [number, number][] {
    const pad = DEFAULT_RESIDENCY_POLICY.padSeconds;
    return (k.coverage ?? []).map(([s, e]) => [s - pad, e + pad]);
  }

  /**
   * The timeline's buffer: which spans of [start, end] can be shown at once,
   * which are on their way, which are not loaded, which failed. Only what the
   * pool knows; nothing is claimed about the browser's HTTP cache.
   */
  buffer(start: number, end: number): BufferRange[] {
    const missing: Parameters<typeof bufferRanges>[0][number][] = [];
    for (const k of this.manifest.kernels) {
      if (k.kind === 'CK') continue;
      const st = this.residency.state(k.name);
      if (st === 'resident') continue;
      const state = st === 'failed' ? 'failed' : st === 'absent' ? 'absent' : 'loading';
      missing.push({ state, requiredOver: k.residency === 'temporal' ? this.requiredOver(k) : [[start, end]] });
    }
    if (this.residency.broken) return [{ start, end, state: 'failed' }];
    return bufferRanges(missing, start, end);
  }

  /**
   * Spans of [start, end] in which no C-kernel orients CK `structure`, loaded
   * or not. For that structure alone: another one's pointing (an array's, an
   * instrument's) says nothing about it. Empty where the manifest cannot tell.
   */
  attitudeGaps(structure: number | undefined, start: number, end: number): [number, number][] {
    if (structure === undefined) return [];
    const index = this.archive.ckIndex(structure);
    if (index ? !index.complete : !this.manifest.kernels.every((k) => k.kind !== 'CK' || k.ck || k.structures)) return [];
    return visibleGaps(index?.coverage ?? [], start, end);
  }

  private bufferListeners = new Set<() => void>();
  private bufferNotify: ReturnType<typeof setTimeout> | null = null;

  /** Told (at most every 200 ms) when the buffer may have changed. */
  onBufferChange(fn: () => void): () => void {
    this.bufferListeners.add(fn);
    return () => this.bufferListeners.delete(fn);
  }

  private bufferChanged(): void {
    if (this.bufferNotify || this.bufferListeners.size === 0) return;
    this.bufferNotify = setTimeout(() => {
      this.bufferNotify = null;
      for (const fn of this.bufferListeners) fn();
    }, 200);
  }

  /** Try failed kernels again and re-plan the requested epoch (the status panel's Retry). */
  retry(): void {
    this.residency.retryFailed();
    if (this.scene) this.plan(this.desiredEt);
  }

  private renderBadge(): void {
    this.bufferChanged();
    if (typeof document === 'undefined' || !this.scene) return;
    const tc = this.scene.timeController;
    const et = this.desiredEt;
    const r = this.residency.readiness(et);
    const blocking = this.displayInvalid || !!this.residency.broken;
    if (r.status === 'ready' && !tc.holding && !blocking) {
      this.badge?.remove();
      this.badge = null;
      return;
    }
    if (!this.badge) {
      this.badge = document.createElement('div');
      this.badge.setAttribute('role', 'status');
      this.badge.dataset.kernelStreaming = '';
      const button = document.createElement('button');
      button.type = 'button';
      button.style.cssText = 'margin-left:8px;font:inherit;padding:1px 8px;border-radius:4px;border:1px solid rgba(160,180,255,.5);background:#1b2540;color:inherit;cursor:pointer';
      this.badge.append(document.createTextNode(''), button);
      document.body.appendChild(this.badge);
    }
    this.badge.style.cssText =
      'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:1000;padding:6px 12px;' +
      'border-radius:6px;background:rgba(10,14,24,.85);color:#dfe7ff;font:12px/1.4 system-ui,sans-serif;' +
      'border:1px solid rgba(120,150,255,.35);max-width:70vw;text-align:center;' +
      (blocking || r.status === 'failed' ? 'pointer-events:auto' : 'pointer-events:none');
    const missing = this.requiredAt(et);
    const total = missing.reduce((s, k) => s + (k.bytes ?? 0), 0);
    const got = missing.reduce((s, k) => s + Math.min(this.loadedBytes.get(k.name) ?? 0, k.bytes ?? 0), 0);
    const shown = `Showing ${this.scene.formatEt(tc.et)}`;
    const wanted = this.scene.formatEt(et);
    let text: string;
    let action: { label: string; run: () => void } | null = null;
    if (this.residency.broken) {
      text = 'The SPICE kernel pool hit an error it could not recover from, so nothing it computes is shown.';
      action = { label: 'Reload', run: () => location.reload() };
    } else if (r.status === 'failed') {
      text = `${blocking ? 'Scene hidden' : shown}. Could not load ${missing.map((k) => k.name).join(', ')} for ${wanted}; that time is unavailable.`;
      action = { label: 'Retry', run: () => this.retry() };
    } else if (blocking) {
      text = `Scene hidden while SPICE kernels for ${wanted} are reloaded after an error: ` +
        `${missing.length} file${missing.length === 1 ? '' : 's'}, ${(got / MB).toFixed(0)} / ${(total / MB).toFixed(0)} MB`;
    } else if (!this.replay && !tc.holding && this.isReady(et)) {
      // Positions are shown; only attitude (CKs) is still on its way.
      text = `${shown} · attitude loading: ${missing.length} file${missing.length === 1 ? '' : 's'}, ` +
        `${(got / MB).toFixed(0)} / ${(total / MB).toFixed(0)} MB; until then the spacecraft is a marker`;
    } else {
      text = `${shown} · loading SPICE kernels for ${wanted}: ${missing.length} file${missing.length === 1 ? '' : 's'}, ` +
        `${(got / MB).toFixed(0)} / ${(total / MB).toFixed(0)} MB`;
    }
    // Held playback updates the badge every frame. Keep the button mounted so
    // a refresh between pointer down and up cannot swallow the click.
    const message = this.badge.firstChild!;
    if (message.nodeValue !== text) message.nodeValue = text;
    const button = this.badge.lastElementChild as HTMLButtonElement;
    const label = action?.label ?? '';
    if (button.textContent !== label) button.textContent = label;
    button.hidden = !action;
    button.onclick = action?.run ?? null;
  }

  /** One line for the console and tests. */
  summary(): string {
    const resident = this.residency.loaded.length;
    return (
      `${resident} kernels resident (${(this.residency.residentTemporalBytes / MB).toFixed(0)} MB windowed), ` +
      `${this.stats.fetches} fetched (${(this.stats.fetchedBytes / MB).toFixed(0)} MB decoded, ${(this.stats.transferredBytes / MB).toFixed(0)} MB transferred), ` +
      `${this.stats.commits} commits, slowest ${this.stats.worstCommitMs.toFixed(0)} ms + trail rebuild ${this.stats.worstRebuildMs.toFixed(0)} ms`
    );
  }

  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    clearTimeout(this.demandTimer);
    if (this.planTimer) clearTimeout(this.planTimer);
    this.planTimer = null;
    this.clearOptionalWait();
    this.recent.clear();
    if (this.bufferNotify) clearTimeout(this.bufferNotify);
    this.bufferListeners.clear();
    for (const u of this.unsubscribe) u();
    this.unsubscribe = [];
    this.scene?.timeController.setGate(null);
    this.scene = null;
    this.afterStage?.();
    this.badge?.remove();
    this.badge = null;
    this.residency.dispose();
    setKernelArchive(this.spice, null);
  }
}
