/**
 * Catalog & kernel loading logic.
 *
 * Catalog-driven: a catalog file (URL or dropped JSON) declares its `require`
 * dependencies and `spiceKernels`. The resolver walks the require graph,
 * furnishes all referenced kernels (with `.tm` meta-kernels expanded), and
 * initializes the scene. There is no per-mission code path.
 */
import { configureMeasurementInput, resetMeasurementsForScene } from './spatial-measurements.svelte';
import {
  Universe,
  loadCatalogFromUrl,
  etFromCalendarString,
  type CatalogFetcher,
  type ResolvedCatalogGraph,
  type UniverseOptions,
} from '@cosmolabe/core';
// The runtime SPICE instance is @cosmolabe/frames' heritage adapter over
// cspice-wasm, and HeritageSpice — the adapter's own type — is what the
// exported getSpice() accessor returns. The app genuinely programs against the
// wide heritage surface (spkFileCoverage, totalLoaded, vnorm), so it names the
// implementation's type rather than core's injection interface, which is
// deliberately only what core itself calls.
// The ?url import hands Vite's emitted wasm asset to the engine's locateFile —
// only the bundler knows where that asset lands.
import { createHeritageSpice, kernelNameFromUrl, type HeritageSpice } from '@cosmolabe/frames';
import cspiceWasmUrl from 'cspice-wasm/wasm/cspice.wasm?url';
import { UniverseRenderer, TrajectoryCacheWorker, ScreenshotPlugin, VideoRecordPlugin, OrbitalInfoPlugin, captureFrameDataUrl } from '@cosmolabe/three';
import { streamedAcquisitionGeometry } from './streamed-acquisition';
import { setSceneAcquisitionGeometry, type SceneAcquisitionGeometry } from './observation-geometry';
import { GeometrySearchWorker, setVirtualImageryWorkerFactory, type GeometrySearchScope, type KernelSource } from '@cosmolabe/three';
import { execute, parse, type ExecutionReport, type ViewerControl } from '@cosmolabe/control';
import SpiceCacheRelayWorker from '../workers/spice-cache-relay.ts?worker';
import VirtualImageryRelayWorker from '../workers/virtual-imagery-relay.ts?worker';

// Virtual cube imagery (#136) resamples XYZ/WMTS sources off the render thread.
setVirtualImageryWorkerFactory(() => new VirtualImageryRelayWorker());
import { parseMetaKernel } from './metakernel';
import { kernelSetKey, type KernelWindow } from './geometry-kernels';
import type { FrameClosure, SearchDependencies } from './search-frame-closure';
import { eagerSearchKernels, kernelKindOf, measureKernelFacts, searchDependenciesOf, spiceEnvironment } from './search-kernels';
import { textKernelFrames } from './search-frame-closure';
import {
  furnishOrder,
  kernelName,
  workerKernels,
  type FurnishedKernel,
  type KernelSourceRef,
} from './kernel-set';
import {
  bindRenderer,
  displayNote,
  unbindRenderer,
  selectAndFlyTo,
  selectBody,
  syncBodies,
  setSceneLoaded,
  setKernelCount,
  setKernelBuffer,
  setKernelRequestedEt,
  kernelBufferChanged,
  streamedProfilesChanged,
  setLoadingState,
  beginLoad,
  setPhaseProgress,
  endLoad,
  formatBytes,
} from './viewer-state.svelte';
import { createViewerControl } from './viewer-control';
import { configureObservationProviders } from './observation-archives/builtins';
import { showDeclaredObservationImages } from './observation-projection-control';
import { absolutizeCatalogAssets, catalogsUseDsk } from './catalog-assets';
import { textKernelFrameNames } from './geometry-frames';
import { stopHero, resizeHero } from './hero';
import { prepareGeographicCatalogs, type PreparedGeographicCatalog } from './geographic-loading';
import { categorizeFiles, resolveCatalogOrder, rememberLocalFilePath } from './local-files';
import { workspace } from './workspace.svelte';
import type { MissionPluginRegistration, SolarExposurePolicy } from '@cosmolabe/three';
import { installScenePlugins } from './mission-plugins';
import { gateStreamedViewpoints, guardStreamedAttitude, pointedCraft, pointingStructure, viewpointReadiness } from './streamed-attitude';
import { KernelStreaming, TRAIL_CACHE_MARGIN, fetchManifest, readStreamingConfig } from './kernel-streaming';
import { StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { StreamedProfileSampler } from './streamed-profiles';
import { etToIso } from './camera-view-io';
import {
  SETTLE_FRAMES, beginStartupRecord, markStartupSettled, markStartupStage, noteGlobeMap, noteRenderContext,
  reportPreviousStartup, startupDiagnosticsEnabled, watchContextLoss,
} from './startup-diagnostics';
import { DEVICE_BUDGET_OPTION, deviceBudget } from './device-budget-option';

/**
 * What an embedding host adds to every scene (`embed.ts`): asset locations
 * when the viewer is not served from its own page, and the mission-state
 * factories and binding. Empty for the standalone app.
 */
export interface SceneHooks {
  /** Share the scene kernel source with archive geometry. Eager scenes need no hook. */
  acquisitionGeometry?: (renderer: UniverseRenderer) => SceneAcquisitionGeometry | undefined;
  cspiceWasmUrl?: string;
  starsUrl?: string;
  rendererPlugins?: readonly MissionPluginRegistration[];
  universeOptions?: Pick<UniverseOptions, 'trajectoryFactories' | 'rotationFactories'>;
  /** Called with each scene's universe once its catalogs are loaded, and with null when it goes. */
  bindUniverse?(universe: Universe | null): void;
}
let hooks: SceneHooks = {};
let initialAssetTimeoutMs: number | undefined;
/** How long a scene waits for its models and textures before it is shown without them; the renderer's default unless set. */
export function setInitialAssetTimeout(ms: number | undefined): void {
  initialAssetTimeoutMs = ms;
}
export function setSceneHooks(next: SceneHooks): void {
  hooks = next;
}

/** A file the last catalog load needed and went on without. The viewer only warns; a capture must know. */
export interface LoadProblem { kind: 'kernel' | 'trajectory'; url: string; message: string }
let loadReport: { entry: string | null; catalogs: string[]; problems: LoadProblem[] } = { entry: null, catalogs: [], problems: [] };
/** The catalog the last URL load asked for (`entry`), all it read, requirements first, and what it could not load for them. */
export function getLoadReport(): { readonly entry: string | null; readonly catalogs: readonly string[]; readonly problems: readonly LoadProblem[] } {
  return loadReport;
}
const noteLoadProblem = (kind: LoadProblem['kind'], url: string, err: unknown) => {
  loadReport.problems.push({ kind, url, message: err instanceof Error ? err.message : String(err) });
};

let geographicImport: AbortController | null = null;
function beginGeographicImport(): AbortController {
  geographicImport?.abort();
  geographicImport = new AbortController();
  return geographicImport;
}

// ── State ──
let spice: HeritageSpice | null = null;
const missionFrameNames = new Set<string>();
export function getMissionFrameNames(): string[] { return [...missionFrameNames]; }
function rememberKernelFrames(buffer: ArrayBuffer): void {
  // Binary SPK/CK kernels can be hundreds of MB; never decode them as text.
  if (new TextDecoder().decode(buffer.slice(0, 4)) !== 'KPL/') return;
  for (const name of textKernelFrameNames(buffer)) missionFrameNames.add(name);
}
let universe: Universe | null = null;
let renderer: UniverseRenderer | null = null;
let cacheWorker: TrajectoryCacheWorker | null = null;

// Opt-in (`?diagnostics=startup`): say how far the load before a reload got.
reportPreviousStartup();
/** The scene's kernel streaming, when its catalog opts in (#440). */
let streaming: KernelStreaming | null = null;
/** Why the epoch the clock was asked for cannot be drawn in a streamed scene: kernels that failed, or are still on their way. */
export function streamedEpochStatus(): { failed: string[]; pending: string[] } | null {
  if (!streaming || !renderer) return null;
  const r = streaming.residency.readiness(renderer.timeController.requestedEt);
  return { failed: r.status === 'failed' ? [...r.failed] : [], pending: r.status === 'pending' ? [...r.missing] : renderer.timeController.holding ? ['kernel commit'] : [] };
}
/** A streamed scene's analysis plan: working sets from the full manifest, not the playback pool. */
let streamPlan: StreamedAnalysisPlan | null = null;
/** The shared worker for profiles and acquisition geometry. Event Finder owns its search worker. */
let analysisWorker: GeometrySearchWorker | null = null;

/** A streamed scene's profile sampler; its samples outlive the playback pool. */
let profileSampler: StreamedProfileSampler | null = null;

export function getStreamedProfileSampler(): StreamedProfileSampler | null {
  return profileSampler;
}

/**
 * Draw `past` seconds of one object's trajectory behind the clock and
 * `future` ahead (null: the catalog's). In a streamed catalog the trail can
 * only be drawn where SPKs are resident, so the planner is told to keep the
 * longest overridden span resident too, up to its cap.
 */
export function setTrajectoryDurations(
  name: string,
  durations: { past: number; future: number } | null,
): void {
  const r = renderer;
  if (!r || !r.getBodyMesh(name)) return;
  r.setTrajectoryDurations(name, durations);
  streaming?.setTrailOverride(r.trajectoryOverrideSpan());
}

/** The most a streamed catalog will make resident for a trail override, each way; null when nothing is streamed. */
export function trajectoryStreamingLimit(): number | null {
  return streaming ? KernelStreaming.MAX_TRAIL_OVERRIDE : null;
}

export function getStreamedAnalysis(): { plan: StreamedAnalysisPlan; search: GeometrySearchWorker; profiles: GeometrySearchWorker } | null {
  return streamPlan && geometryWorker && analysisWorker ? { plan: streamPlan, search: geometryWorker, profiles: analysisWorker } : null;
}
/** Resolve acquisition-time SPICE frames from an attitude-complete query scope.
 * Uses the shared short-job analysis worker and leaves playback where it is. */
export async function acquireStreamedStateTransform(from: string, to: string, et: number, signal?: AbortSignal): Promise<number[]> {
  const worker = analysisWorker;
  const plan = streamPlan;
  const lifetime = streaming?.signal;
  if (!worker || !plan || !lifetime || !Number.isFinite(et)) throw new Error('An active streamed scene and a finite acquisition epoch are required');
  const scope = plan.scope({ start: et, end: et }, true);
  return worker.runScoped(scope, signal ? AbortSignal.any([lifetime, signal]) : lifetime,
    handle => handle.stateTransform(from, to, et));
}
/**
 * Whether the cache worker holds every kernel the main thread does. A worker
 * not started yet will read the whole list when it starts, so it counts.
 */
let cacheWorkerSynchronized = Promise.resolve(false);
let cacheWorkerMissingDroppedKernels = false;
let pendingUserKernelDrop = Promise.resolve();
/**
 * How long the geometry worker may sit idle before it is released.
 *
 * It costs 235 MB on the Cassini catalog -- a CSPICE instance's fixed 160 MB
 * heap plus the kernels its last search needed -- and the event finder is used
 * in bursts. Holding that between bursts is the worse trade: coming back to it
 * costs about a second (the wasm instantiates in tens of milliseconds, and the
 * narrowed kernel set furnishes at roughly 7-20 ms per megabyte after its
 * fetch, which the browser's HTTP cache serves), against searches that
 * themselves take seconds.
 *
 * A minute rather than something tighter because every call pushes the release
 * back, so this is the gap after which someone has plainly stopped searching --
 * not a budget for one search. Editing a query and re-running never pays it.
 */
const GEOMETRY_WORKER_IDLE_MS = 60_000;

/**
 * Searches run here, not on the cache worker.
 *
 * Two reasons, both about the fact that CSPICE is synchronous and a worker has
 * one thread. A search sharing the cache worker blocks every trajectory build
 * queued behind it for as long as it runs; and cancelling a running search means
 * terminating its worker -- the only thing that stops synchronous wasm -- which
 * is survivable only if that worker holds nothing else. Built on the first
 * search, not here.
 */
let geometryWorker: GeometrySearchWorker | null = null;

/**
 * What the live SPICE instance holds, in furnish order.
 *
 * Emptied and rebuilt with the instance on every scene load, never edited: a
 * scene gets a new instance holding exactly its own kernels (#70). The workers'
 * list is a filter over this one, so the two cannot disagree about order (#68).
 */
let furnished: FurnishedKernel[] = [];

/**
 * Kernels the user dropped in with no catalog of their own.
 *
 * These outlive a scene. Someone who drags a CK or a newer SPK onto the viewer
 * has said it belongs to their session, not to whatever catalog happens to be
 * loaded, so every instance built afterwards is furnished with them -- ahead of
 * the scene's own kernels, which can then override them by name. A kernel
 * dropped *with* a catalog is that scene's and is not kept here; see
 * `handleFileList`. Clearing these means reloading the page.
 *
 * Held as sources, not bytes: a dropped file is re-read on each scene load, so
 * one the user has since moved or deleted drops out with a warning.
 */
const userKernelSources: KernelSourceRef[] = [];

/**
 * What a kernel covers, asked the moment it is furnished.
 *
 * Asked then and kept on its entry, rather than looked up by name when a search
 * needs it. The lookup would need a cache, the cache would need invalidating
 * against a SPICE instance that is replaced wholesale every scene load, and it
 * would answer about whatever is staged under that name in the instance that
 * exists now. Measuring once, into a value discarded with the instance it
 * describes, has none of those questions.
 *
 * It is also cheaper than it looks: this walks an SPK's segment summaries,
 * against a furnish that has just read the whole file. And it cannot go stale,
 * because a kernel's coverage is a property of its bytes.
 *
 * Null means "no coverage to test": a leapseconds or text PCK kernel, or an SPK
 * SPICE would not answer for. Both must be kept, so both are reported the same
 * way -- a file we cannot judge is never one we drop.
 */
function measureCoverage(s: HeritageSpice, name: string, measuredSpk = false): readonly KernelWindow[] | null {
  if (!measuredSpk && !/\.(bsp|spk)$/i.test(name)) return null;
  try {
    return s.spkFileCoverage(name);
  } catch {
    // Unreadable coverage is not absent coverage; keeping the kernel is the
    // safe reading, which null already means.
    return null;
  }
}

/**
 * Everything measured about a kernel when it is furnished: its coverage, and
 * what it is and what a search's frames could need from it (#361). Kept on
 * its entry, like coverage, so deciding a search's kernels never asks the
 * instance about a name. Never throws past a furnished kernel: a fact that
 * cannot be read is kept as unknown.
 */
function measureKernel(s: HeritageSpice, source: KernelSourceRef, name: string, bytes: ArrayBuffer): FurnishedKernel {
  const facts = measureKernelFacts(s, name, bytes);
  // An SPK is measured as one whatever its name says (#361).
  return { source, name, coverage: measureCoverage(s, name, facts.kind === 'SPK'), ...facts };
}

/**
 * The scope a viewer search carries: its key, the window that produced it,
 * and the kernels it was decided to need, by name.
 */
interface ViewerGeometryScope extends GeometrySearchScope {
  readonly window: KernelWindow;
  readonly names: readonly string[];
}

function scopeNames(scope?: GeometrySearchScope): ReadonlySet<string> | null {
  return scope && 'names' in scope ? new Set((scope as ViewerGeometryScope).names) : null;
}

/** A search's worker scope, and what its frame dependencies came to. */
export interface SearchScopePlan {
  readonly scope: GeometrySearchScope | undefined;
  /** Null when the search gave no dependencies, or for a streamed scene (its plan decides per chunk). */
  readonly closure: FrameClosure | null;
}

/**
 * The worker scope for a search over `window` reading `deps` (#361): the
 * position kernels that reach the window plus the frame, clock and attitude
 * kernels its chains depend on. Without `deps` the scope is position-only.
 * A streamed scene answers from its manifest plan instead.
 */
export function searchScopeForWindow(window: KernelWindow, deps: SearchDependencies | null = null): SearchScopePlan {
  const s = getSpice();
  if (!s) return { scope: undefined, closure: null };
  if (streamPlan) return { scope: streamPlan.scope(window, deps ?? false), closure: null };
  const plan = eagerSearchKernels(furnished, s, window, deps);
  const scope: ViewerGeometryScope = { key: kernelSetKey(plan.names), window, names: plan.names };
  return { scope, closure: plan.closure };
}

/** {@link searchScopeForWindow}'s scope alone. */
export function geometryScopeForWindow(window: KernelWindow, deps: SearchDependencies | null = null): GeometrySearchScope | undefined {
  return searchScopeForWindow(window, deps).scope;
}

/**
 * The worker kernel list as bytes-or-URLs, read fresh each call.
 *
 * Called once per worker start rather than once per session, because the
 * geometry worker is rebuilt after a cancellation that had to terminate it, or
 * when a search needs a different set, and has to come back furnished for
 * whatever it is being started for.
 *
 * With a scope, the list is narrowed to the kernels that search can reach --
 * the geometry worker holds its own copy of every one, so the catalog's whole
 * set is a second copy of the catalog. Without one (the trajectory-cache
 * worker, which serves the whole timeline) it is everything.
 */
async function currentWorkerKernels(scope?: GeometrySearchScope): Promise<KernelSource[]> {
  const names = scopeNames(scope);
  const entries = names ? furnished.filter((k) => names.has(k.name)) : workerKernels(furnished);
  return Promise.all(
    entries.map(async ({ source }) =>
      'url' in source
        ? source.url
        : { name: source.file.name, data: await source.file.arrayBuffer() },
    ),
  );
}

/** Visual-regression test mode — set via `?test=1`. Strips GPU-variant noise
 *  (antialias / bloom / starfield) and installs the `window.__cosmolabe`
 *  deterministic-capture hook. Never true in normal use. */
const TEST_MODE =
  typeof location !== 'undefined' && new URLSearchParams(location.search).has('test');

// ── Fetch with progress + gzip decompression ──

const profileLoad = typeof location !== 'undefined' && new URLSearchParams(location.search).has('profileLoad');
function recordLoadDuration(stage: string, start: number): void {
  if (profileLoad) performance.measure(`Scene load: ${stage}`, { start, end: performance.now() });
  markStartupStage(stage);
}

async function fetchWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const isGz = url.endsWith('.gz');
  const downloadStart = performance.now();

  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onprogress = (e) => onProgress?.(e.loaded, e.lengthComputable ? e.total : 0);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response as ArrayBuffer);
      else reject(new Error(`Fetch failed: ${url} (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error(`Network error: ${url}`));
    xhr.send();
  });

  recordLoadDuration('kernel download', downloadStart);
  if (!isGz) return buffer;

  // Check gzip magic bytes — if the server already decompressed, skip
  const header = new Uint8Array(buffer, 0, 2);
  if (header[0] !== 0x1f || header[1] !== 0x8b) return buffer;

  const decompressStart = performance.now();
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(new Uint8Array(buffer));
  writer.close();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const result = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  recordLoadDuration('kernel gzip decode', decompressStart);
  return result.buffer;
}

// ── Kernel pipeline ──

async function ensureSpice(signal?: AbortSignal): Promise<HeritageSpice> {
  if (!spice) {
    setLoadingState({ label: 'Loading kernels', detail: 'Initializing SPICE', count: '', figures: '' });
    const wasmUrl = hooks.cspiceWasmUrl ?? cspiceWasmUrl;
    const created = await createHeritageSpice({ locateFile: () => wasmUrl });
    // A load abandoned meanwhile must not install its instance into whatever
    // session or scene came after it.
    signal?.throwIfAborted();
    spice ??= created;
  }
  return spice;
}

/** Weight given to a kernel the catalog did not size. Only ever used to spread
 *  the loading bar across the kernel phase — never shown as a byte count. */
const NOMINAL_KERNEL_BYTES = 250_000;

/** A kernel to furnish: where its bytes come from, and what the bar should say. */
interface PlannedKernel {
  readonly source: KernelSourceRef;
  /** Declared size, for the progress bar. Only catalogs know it. */
  readonly size?: number;
  readonly label?: string;
}

/**
 * The URL a kernel is fetched under, and the source it is remembered as.
 *
 * Absolute, because a catalog's own `spiceKernels` are resolved against the
 * catalog URL while a meta-kernel's are resolved against the `.tm` -- and
 * because the workers fetch these themselves, with no page to resolve a
 * relative path against.
 */
function absoluteKernelUrl(url: string): string {
  return new URL(url, location.href).href;
}

/** Resolve a meta-kernel (.tm) into a list of absolute kernel URLs. */
async function expandMetaKernel(metaUrl: string): Promise<string[]> {
  const resp = await fetch(metaUrl);
  if (!resp.ok) throw new Error(`Failed to fetch meta-kernel: ${metaUrl} (${resp.status})`);
  const text = await resp.text();
  const mk = parseMetaKernel(text);
  return mk.kernels.map(k => new URL(k, metaUrl).href);
}

/** A catalog graph's kernels as a flat list, with `.tm` meta-kernels expanded. */
async function plannedFromGraph(graph: ResolvedCatalogGraph): Promise<PlannedKernel[]> {
  const flat: PlannedKernel[] = [];
  for (const k of graph.kernels) {
    if (k.url.toLowerCase().endsWith('.tm')) {
      try {
        const expanded = await expandMetaKernel(k.url);
        for (const exp of expanded) flat.push({ source: { url: absoluteKernelUrl(exp) } });
      } catch (err) {
        console.warn(`[Cosmolabe] Failed to expand meta-kernel ${k.url}:`, err);
        noteLoadProblem('kernel', k.url, err);
      }
    } else {
      flat.push({ source: { url: absoluteKernelUrl(k.url) }, size: k.size, label: k.label });
    }
  }
  return flat;
}

/**
 * Build the SPICE instance a scene runs on, furnished with exactly its kernels.
 *
 * This is #70's whole answer. The previous instance is dropped rather than
 * edited: no unloading, so nothing depends on what CSPICE does with a kernel
 * furnished twice or an `unload` that fails or two files staged under one name.
 * A scene's geometry is resolved against that scene's kernels because the
 * instance it runs on has never held anything else, and the memory the last
 * scene's kernels occupied goes with the instance.
 *
 * The old scene is torn down first, in full -- see `teardownScene`. Two CSPICE
 * heaps at once is 320 MB before a kernel is read, which is the memory this
 * issue is about, and it is the difference between a catalog switch working on
 * a phone and not.
 *
 * Callers fetch everything the new scene needs *before* calling this: a catalog
 * or data file that failed to fetch is not a scene load, and must leave the
 * scene on screen intact.
 *
 * The cost is that switching demos back and forth re-furnishes each time rather
 * than finding everything already loaded. The browser's HTTP cache covers the
 * fetch but not the CSPICE load, so this is a real second or two on a large
 * catalog -- paid for answers that belong to the scene on screen.
 */
async function buildSceneSpice(catalogKernels: readonly PlannedKernel[], signal?: AbortSignal): Promise<void> {
  teardownScene();
  const s = await ensureSpice(signal);

  const plan = furnishOrder(
    userKernelSources.map((source): PlannedKernel => ({ source })),
    catalogKernels,
    (k) => kernelName(k.source),
  );

  // Declared order, not smallest-first: furnish order is kernel precedence, so
  // the order a catalog names its kernels in is an answer it gets to give.
  const sizeOf = (k: PlannedKernel) => k.size ?? NOMINAL_KERNEL_BYTES;
  const totalBytes = plan.reduce((sum, k) => sum + sizeOf(k), 0) || 1;
  const sizedTotal = plan.reduce((sum, k) => sum + (k.size ?? 0), 0);
  let doneBytes = 0;
  let sizedLoaded = 0;

  for (let i = 0; i < plan.length; i++) {
    signal?.throwIfAborted();
    const k = plan[i];
    const name = kernelName(k.source);
    // One stable stage label; the file, its position and the measured bytes
    // share one detail format so per-file and per-chunk updates never swap units.
    // Real transferred bytes of the sized set — the nominal weights above
    // spread the bar but are never shown as if they were measured.
    const figuresFor = (loaded: number) =>
      sizedTotal > 0 ? `${formatBytes(sizedLoaded + loaded)} / ${formatBytes(sizedTotal)}` : '';
    setPhaseProgress('kernels', doneBytes / totalBytes, {
      label: 'Loading kernels',
      detail: k.label ?? name,
      count: `${i + 1} / ${plan.length}`,
      figures: figuresFor(0),
    });
    try {
      const bytes = await furnishPlanned(s, k, signal, (loaded) => {
        if (signal?.aborted) return;
        setPhaseProgress('kernels', (doneBytes + loaded) / totalBytes, { figures: figuresFor(loaded) });
      });
      signal?.throwIfAborted();
      furnished.push(measureKernel(s, k.source, name, bytes));
    } catch (err) {
      signal?.throwIfAborted();
      console.warn(`[Cosmolabe] Failed to load ${name}:`, err);
      noteLoadProblem('kernel', 'url' in k.source ? k.source.url : name, err);
      dropUserKernel(k.source);
    }
    doneBytes += sizeOf(k);
    sizedLoaded += k.size ?? 0;
  }

  setPhaseProgress('kernels', 1, { label: 'Building scene', detail: '', count: '', figures: '' });
  setKernelCount(s.totalLoaded());
}

/**
 * The streamed alternative to {@link buildSceneSpice}: an empty instance, then
 * exactly the kernels the catalog's first epoch needs, from its manifest.
 */
async function buildStreamedSceneSpice(
  json: Record<string, unknown>,
  config: NonNullable<ReturnType<typeof readStreamingConfig>>,
  signal: AbortSignal,
): Promise<void> {
  const manifest = await fetchManifest(config.manifestUrl, signal);
  await buildSceneSpice([], signal);
  signal.throwIfAborted();
  const s = spice!;
  const et = typeof json.defaultTime === 'string' ? etFromCalendarString(json.defaultTime) : 0;
  const plan = new StreamedAnalysisPlan(manifest, config.manifestUrl);
  // Text kernels are baseline, so every one passes through here before a
  // search: their frame and clock definitions are what the analysis plan's
  // frame closure reads (#361), with the kind its id word shows.
  plan.setEnvironment(spiceEnvironment(s));
  const stream = new KernelStreaming(s, manifest, config, (name, bytes) => {
    rememberKernelFrames(bytes.buffer as ArrayBuffer);
    plan.noteKernel(name, { kind: kernelKindOf(bytes), frames: textKernelFrames(bytes) });
  });
  streaming = stream;
  guardStreamedAttitude(s, config.attitude, (at, frames) => stream.attitudeReadiness(at, frames));
  streamPlan = plan;
  await stream.prime(et, ({ loadedBytes, totalBytes, pending }) => {
    if (signal.aborted) return;
    setPhaseProgress('kernels', totalBytes > 0 ? loadedBytes / totalBytes : 0, {
      label: 'Streaming kernels for the first view',
      detail: pending.length ? pending.slice(0, 2).join(', ') + (pending.length > 2 ? ` +${pending.length - 2}` : '') : '',
      count: `${pending.length} left`,
      figures: `${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)}`,
    });
  }, signal);
  signal.throwIfAborted();
  setKernelCount(s.totalLoaded());
  console.log(`[Cosmolabe] Streamed first view: ${stream.summary()}`);
}

/** Hand a streamed scene's clock to its kernel streaming. */
function attachStreaming(): void {
  const r = renderer;
  const u = universe;
  if (!streaming || !r || !u) return;
  const stream = streaming;
  const syncTrailCoverage = () => {
    r.streamedPositionWindows = stream.buffer(-Infinity, Infinity).filter((range) => range.state === 'ready');
  };
  syncTrailCoverage();
  r.refreshTrajectoryCaches(true);
  streaming.attach({
    timeController: r.timeController,
    kernelsChanged: (changed) => {
      r.invalidateStreamedArcSamples(changed);
      u.invalidateKernelPool();
      syncTrailCoverage();
      if (spice) setKernelCount(spice.totalLoaded());
    },
    trajectoriesChanged: (all) => r.refreshTrajectoryCaches(all),
    // The epoch on screen lost its kernels after a failed commit: draw nothing
    // from the pool rather than whatever it can still answer.
    setSceneHidden: (hidden) => {
      r.renderer.domElement.style.visibility = hidden ? 'hidden' : '';
    },
    // CK structure and coverage are re-read; SPK coverage and trails are not.
    framesChanged: () => u.invalidateFrameKernels(),
    formatEt: (et) => etToIso(et + 0.5).replace('T', ' ').replace(/\.\d+Z$/, ' UTC'),
  });
  // A viewpoint that leans on attitude (an instrument-boresight view) cannot
  // resolve until its frames' kernels are in: the gate waits for them,
  // without letting ordinary playback abandon the view (streamed-attitude.ts).
  const tc = r.timeController;
  const apply = r.applyNamedViewpoint.bind(r);
  r.applyNamedViewpoint = gateStreamedViewpoints({
    clock: tc,
    attitude: stream.config.attitude,
    lookup: (name) => r.cameraController.getViewpoint(name),
    readiness: (epoch, frames) => viewpointReadiness(stream, epoch, frames),
    positionsReady: (epoch) => stream.isReady(epoch),
    onBufferChange: (listener) => stream.onBufferChange(listener),
    apply,
    active: () => streaming === stream,
  });
  // The timeline's buffer strip reads the pool; it re-reads when told.
  const craft = pointedCraft(u.getAllBodies(), stream.config.attitude);
  setKernelBuffer({
    buffer: (a, b) => stream.buffer(a, b),
    // The craft's own pointing: the frame its body is drawn in, not its arrays'.
    attitudeGaps: (a, b) => stream.attitudeGaps(pointingStructure(craft), a, b),
    pointingOf: craft?.name,
    ready: (et) => stream.isReady(et),
  });
  const syncRequestedTime = () => {
    if (streaming === stream) setKernelRequestedEt(tc.holding ? tc.requestedEt : null);
  };
  tc.onRequest(syncRequestedTime);
  tc.onTimeChange(syncRequestedTime);
  syncRequestedTime();
  stream.onBufferChange(() => {
    if (streaming === stream) kernelBufferChanged();
  });
  if (u.defaultViewpoint) r.applyNamedViewpoint(u.defaultViewpoint, { animate: true });
  if (!workspace.embedded) (window as unknown as { kernelStreaming: KernelStreaming }).kernelStreaming = streaming;
}

/**
 * Let go of the scene that is up: its workers, its renderer, its universe, and
 * the SPICE instance all three were reading.
 *
 * In one place and in this order, because the point is that none of it outlives
 * the moment. A CSPICE instance is a ~160 MB heap before it holds a kernel, so
 * a switch that builds the new one while the old renderer still references the
 * old one pays for both at once -- exactly the peak #70 set out to remove.
 *
 * `unbindRenderer` matters for the same reason: viewer-state holds the renderer
 * and universe for the UI, and a binding left in place is a reference the
 * collector honours.
 */
function teardownScene(): void {
  resetMeasurementsForScene();
  // The debug handle would otherwise keep the old SPICE instance (and its
  // WASM heap) alive past the switch.
  const debug = window as unknown as { kernelStreaming?: KernelStreaming };
  if (streaming && debug.kernelStreaming === streaming) delete debug.kernelStreaming;
  if (streaming) {
    renderer?.renderer.domElement.style.removeProperty('visibility');
    setKernelBuffer(null);
  }
  streaming?.dispose();
  streaming = null;
  streamPlan = null;
  profileSampler?.dispose();
  profileSampler = null;
  analysisWorker?.dispose();
  analysisWorker = null;
  cacheWorker?.dispose();
  cacheWorker = null;
  cacheWorkerSynchronized = Promise.resolve(false);
  cacheWorkerMissingDroppedKernels = false;
  geometryWorker?.dispose();
  geometryWorker = null;

  unbindRenderer();
  hooks.bindUniverse?.(null);
  renderer?.dispose();
  renderer = null;
  universe?.dispose();
  universe = null;

  spice = null;
  missionFrameNames.clear();
  furnished = [];
}

/** Furnish one planned kernel, reading its bytes from wherever they come from. */
async function furnishPlanned(
  s: HeritageSpice,
  k: PlannedKernel,
  signal: AbortSignal | undefined,
  onProgress: (loaded: number) => void,
): Promise<ArrayBuffer> {
  const { source } = k;
  if ('file' in source) {
    const buffer = await source.file.arrayBuffer();
    await s.furnish({ type: 'buffer', data: buffer, filename: source.file.name });
    signal?.throwIfAborted();
    rememberKernelFrames(buffer);
    return buffer;
  }
  // Fetched here rather than inside `furnish` to undo `.gz` transport
  // compression, and to report byte progress for the files big enough to be
  // declared.
  const buffer = await fetchWithProgress(source.url, k.size ? onProgress : undefined);
  const furnishStart = performance.now();
  await s.furnish({ type: 'buffer', data: buffer, filename: kernelNameFromUrl(source.url) });
  recordLoadDuration('kernel furnish', furnishStart);
  signal?.throwIfAborted();
  rememberKernelFrames(buffer);
  return buffer;
}

/**
 * Forget a user kernel that could not be furnished.
 *
 * A dropped file whose handle has gone stale -- the user moved or deleted it --
 * cannot come back, and keeping it would mean the same warning on every scene
 * load for the rest of the session.
 */
function dropUserKernel(source: KernelSourceRef): void {
  const at = userKernelSources.indexOf(source);
  if (at >= 0) userKernelSources.splice(at, 1);
}

// ── File handling ──

async function collectFilesFromEntry(entry: FileSystemEntry): Promise<File[]> {
  if (entry.isFile) {
    return new Promise((resolve) => {
      (entry as FileSystemFileEntry).file(f => {
        rememberLocalFilePath(f, entry.fullPath);
        resolve([f]);
      }, () => resolve([]));
    });
  }
  if (entry.isDirectory) {
    const dirReader = (entry as FileSystemDirectoryEntry).createReader();
    const entries: FileSystemEntry[] = [];
    await new Promise<void>((resolve) => {
      const readBatch = () => {
        dirReader.readEntries((batch) => {
          if (batch.length === 0) { resolve(); return; }
          entries.push(...batch);
          readBatch();
        }, () => resolve());
      };
      readBatch();
    });
    const nested = await Promise.all(entries.map(e => collectFilesFromEntry(e)));
    return nested.flat();
  }
  return [];
}

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  if (dataTransfer.items) {
    const entries: FileSystemEntry[] = [];
    for (const item of dataTransfer.items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry) entries.push(entry);
    }
    if (entries.length > 0) {
      const nested = await Promise.all(entries.map(e => collectFilesFromEntry(e)));
      return nested.flat();
    }
  }
  return Array.from(dataTransfer.files);
}

// ── Scene initialization ──

/**
 * Bring up the workers for the kernels now furnished.
 *
 * Skipped in TEST_MODE: with no worker, long-duration spacecraft trajectory
 * caches build SYNCHRONOUSLY during scene init (UniverseRenderer.buildCacheSync)
 * instead of popping in async a second later — so a capture is deterministic and
 * includes every trail (e.g. Cassini's), with no timing/settle race.
 */
function startSceneWorkers(): void {
  cacheWorker?.dispose();
  cacheWorker = null;
  cacheWorkerSynchronized = Promise.resolve(false);
  cacheWorkerMissingDroppedKernels = false;
  geometryWorker?.dispose();
  geometryWorker = null;
  profileSampler?.dispose();
  profileSampler = null;
  analysisWorker?.dispose();
  analysisWorker = null;
  // A streamed scene's kernels come and go with the clock, so its trails are
  // built on the main thread from the playback pool. Analysis is not: event
  // searches and profile samples each get a worker furnished from the full
  // manifest for the window they ask about (streamed-analysis.ts).
  if (streaming && streamPlan) {
    const plan = streamPlan;
    const stream = streaming;
    const kernels = (scope?: GeometrySearchScope) =>
      scope && 'window' in scope ? plan.sourcesFor(scope as StreamedScope) : plan.sourcesFor(plan.scope({ start: 0, end: 0 }));
    if (!TEST_MODE) geometryWorker = new GeometrySearchWorker({
      createWorker: () => new SpiceCacheRelayWorker(),
      wasmUrl: hooks.cspiceWasmUrl,
      kernels,
      idleTimeoutMs: GEOMETRY_WORKER_IDLE_MS,
    });
    analysisWorker = new GeometrySearchWorker({
      createWorker: () => new SpiceCacheRelayWorker(),
      wasmUrl: hooks.cspiceWasmUrl,
      kernels,
      readResident: name => stream.readResidentKernel(name),
      idleTimeoutMs: GEOMETRY_WORKER_IDLE_MS,
    });
    if (!TEST_MODE) {
      profileSampler = new StreamedProfileSampler(plan, analysisWorker, (target, observer) => {
        const live = getSpice();
        return live ? searchDependenciesOf({ vectors: [{ target, observer }] }, live) : null;
      });
      profileSampler.onChange = streamedProfilesChanged;
    }
    return;
  }
  if (TEST_MODE || workerKernels(furnished).length === 0) return;

  try {
    // Demand-driven (#88): no worker, and no second CSPICE heap, until a
    // trajectory actually asks for a cache. On a constrained device it is
    // also released once idle and rebuilt by the next build.
    // Tagged with this scene's record: a worker that outlives its scene (a
    // furnish finishing after a switch) cannot write into the next record.
    const recordId = startupRecordId;
    cacheWorker = new TrajectoryCacheWorker({
      createWorker: () => new SpiceCacheRelayWorker(),
      wasmUrl: hooks.cspiceWasmUrl,
      kernels: () => currentWorkerKernels(),
      idleTimeoutMs: deviceBudget.trajectoryWorkerIdleMs,
      onActivity: ({ phase, kernels, reason }) => markStartupStage(
        `trajectory worker ${phase}${kernels !== undefined ? ` (${kernels} kernels)` : ''}${reason ? `: ${reason}` : ''}`, {}, recordId),
    });
    cacheWorkerSynchronized = Promise.resolve(true);
    // Lazy: nothing is spawned until a search actually runs, and the same
    // kernel list is replayed whenever the geometry worker is rebuilt after a
    // cancellation that had to terminate it.
    geometryWorker = new GeometrySearchWorker({
      createWorker: () => new SpiceCacheRelayWorker(),
      wasmUrl: hooks.cspiceWasmUrl,
      kernels: currentWorkerKernels,
      idleTimeoutMs: GEOMETRY_WORKER_IDLE_MS,
    });
  } catch (err) {
    console.warn('[Cosmolabe] Failed to create cache worker:', err);
    cacheWorker = null;
    geometryWorker = null;
  }
}

/** Context-loss watch is per canvas, which outlives scenes. */
const diagnosedCanvases = new WeakSet<HTMLCanvasElement>();
/** The opt-in startup record of the load in progress; stale scenes write nothing into it. */
let startupRecordId = 0;
/** Whether the scene about to be built already has a record (a catalog URL load begins one early). */
let sceneRecordBegun = false;

/** Begin the opt-in startup record for the next scene. */
function beginSceneRecord(catalog: string): void {
  startupRecordId = beginStartupRecord(catalog, {
    tier: deviceBudget.tier,
    devicePixelRatio: typeof window === 'undefined' ? 1 : window.devicePixelRatio,
    userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
  });
  sceneRecordBegun = true;
}

/**
 * Feed the opt-in startup record (#88): the ratio, drawing buffer and WebGL
 * context the renderer got, each globe map it uploads or frees, how its
 * initial assets progress, and whether it then settled: assets ready, no
 * on-demand map loading, and `SETTLE_FRAMES` frames actually drawn (WebGL draw
 * calls, not animation callbacks) since. Everything is tagged with this load's
 * record, so a scene torn down mid-load cannot mark the next one settled.
 */
function trackStartupSettling(r: UniverseRenderer, canvas: HTMLCanvasElement, id: number): void {
  const gl = r.renderer.getContext();
  noteRenderContext({
    renderPixelRatio: r.renderer.getPixelRatio(),
    drawingBuffer: [canvas.width, canvas.height],
    context: { ...(gl.getContextAttributes() ?? {}), maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) },
  }, id);
  markStartupStage('scene started', {}, id);
  if (!diagnosedCanvases.has(canvas)) {
    diagnosedCanvases.add(canvas);
    watchContextLoss(canvas);
  }
  r.events.on('resource:activity', activity => noteGlobeMap(activity, id));
  let quarter = 0;
  r.events.on('assets:progress', ({ total, settled }) => {
    const reached = total > 0 ? Math.floor((4 * settled) / total) : 0;
    if (reached > quarter && reached < 4) {
      quarter = reached;
      markStartupStage(`initial assets ${settled}/${total}`, {}, id);
    }
  });
  void r.waitForInitialAssets().then(() => {
    markStartupStage('assets ready', {}, id);
    let quietSince: number | null = null;
    const tick = () => {
      if (renderer !== r) return;
      const frame = r.renderer.info.render.frame;
      if (r.pendingGlobeMapLoads > 0) quietSince = null;
      else quietSince ??= frame;
      if (quietSince !== null && frame - quietSince >= SETTLE_FRAMES) markStartupSettled(id);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function initScene(
  canvas: HTMLCanvasElement,
  catalogs: Record<string, unknown>[],
  dataFiles?: Map<string, string>,
  binaryFiles?: Map<string, ArrayBuffer>,
  modelFiles?: Map<string, string>,
  geographicCatalogs?: readonly PreparedGeographicCatalog[],
) {
  // Every scene gets its own record; a local-file load has not begun one.
  if (!sceneRecordBegun) beginSceneRecord('Local files');
  sceneRecordBegun = false;
  // Nothing to clean up here: the scene that was up was torn down before its
  // SPICE instance was replaced (`teardownScene`), which is the only way in.
  // The home screen's backdrop shares this canvas; a scene takes it over.
  stopHero();
  const findInMap = <T>(map: Map<string, T>, source: string): T | undefined => {
    if (map.has(source)) return map.get(source);
    const basename = source.split('/').pop()!;
    for (const [key, value] of map) {
      if (key.endsWith(basename)) return value;
    }
    return undefined;
  };

  const resolveFile = dataFiles?.size ? (source: string) => findInMap(dataFiles, source) : undefined;
  const resolveFileBinary = binaryFiles?.size ? (source: string) => findInMap(binaryFiles, source) : undefined;

  universe = new Universe(
    spice ?? undefined,
    (resolveFile || resolveFileBinary || hooks.universeOptions) ? { resolveFile, resolveFileBinary, ...hooks.universeOptions } : undefined,
  );

  // Inject Cesium Ion token from VITE_CESIUM_ION_TOKEN into any `terrain` block
  // of type "cesium-ion" before the Universe parses the catalog. Keeps the
  // catalog files shareable (no token in source) — operator just sets the env
  // var in apps/viewer/.env.local once.
  const ionToken = import.meta.env.VITE_CESIUM_ION_TOKEN as string | undefined;
  for (const [index, json] of catalogs.entries()) {
    injectCesiumIonToken(json, ionToken);
    const geographic = geographicCatalogs?.[index];
    universe.loadCatalog(json as any, geographic ? { source: geographic.source, geographicLayers: geographic.loads } : undefined);
  }

  // Set initial time from catalog defaultTime. SPICE str2et needs the LSK kernel —
  // if it isn't loaded (e.g. TLE-only demos) the call throws; fall back to Date math
  // so a missing kernel doesn't silently leave the universe at J2000.
  for (const json of catalogs) {
    const dt = (json as Record<string, unknown>).defaultTime;
    if (typeof dt === 'string') {
      let et: number | undefined;
      if (spice) {
        try { et = spice.str2et(dt); } catch { /* fall through */ }
      }
      if (et === undefined) {
        // Not `new Date(dt)`: it reads an offset-less date-time as LOCAL time,
        // which made a naive `defaultTime` land the scene at a different epoch
        // for every viewer's timezone. Every catalog shipped here writes an
        // explicit "Z", so this path is only reached by author-supplied
        // catalogs — which is exactly why it should not depend on the browser.
        const fallback = etFromCalendarString(dt);
        if (!Number.isNaN(fallback)) et = fallback;
      }
      if (et !== undefined) universe.setTime(et);
      else console.warn(`[Cosmolabe] Failed to parse defaultTime "${dt}"`);
      break;
    }
  }

  hooks.bindUniverse?.(universe);
  startSceneWorkers();

  // Visual-regression test mode (`?test=1`): strip GPU-variant noise so
  // screenshots are stable across machines — no antialias, no bloom, no
  // starfield, DPR pinned to 1 (applied below). Never affects normal use.
  const rendererStart = performance.now();
  renderer = new UniverseRenderer(canvas, universe, {
    scaleFactor: 1e-6,
    showTrajectories: true,
    showLabels: true,
    showStars: !TEST_MODE,
    starFieldOptions: { catalogUrl: hooks.starsUrl ?? `${import.meta.env.BASE_URL}stars.bin` },
    trajectoryOptions: { trailDuration: 86400 * 30 },
    minBodyPixels: 0,
    antialias: !TEST_MODE,
    deviceBudget: DEVICE_BUDGET_OPTION,
    initialAssetTimeoutMs,
    cacheWorker: cacheWorker ?? undefined,
    // A streamed scene rebuilds trails whenever kernels change: bake only
    // around the clock so a rebuild stays short (#440).
    trajectoryCacheMargin: streaming ? TRAIL_CACHE_MARGIN : undefined,
    modelResolver: modelFiles?.size
      ? (source: string) => findInMap(modelFiles, source)
      // URL-loaded catalogs arrive with absolute asset URLs; anything still
      // relative (a catalog built in code) resolves against the page.
      : (source: string) => new URL(source, location.href).href,
    bloom: { enabled: !TEST_MODE },
    // ?solarExposure=fixed gives surfaces, sky, Sun and stars one 1 AU exposure,
    // so bodies dim with their distance from the Sun; =normalized exposes every
    // view the same. The default exposes for the light at the camera.
    // See docs/exposure-policy.md.
    // ?enhancedStars=1 draws stars brighter than they are.
    enhancedStars: new URLSearchParams(location.search).get('enhancedStars') === '1',
    solarExposure: ({ fixed: { mode: 'fixed-reference' }, normalized: { mode: 'normalized' } } as Record<string, SolarExposurePolicy>)[
      new URLSearchParams(location.search).get('solarExposure') ?? ''],
  });
  const acquisitionGeometry = hooks.acquisitionGeometry?.(renderer) ?? (streaming && streamPlan && analysisWorker
    ? streamedAcquisitionGeometry(renderer, streaming, streamPlan, analysisWorker)
    : undefined);
  if (acquisitionGeometry) setSceneAcquisitionGeometry(renderer, acquisitionGeometry);

  recordLoadDuration('renderer initialization', rendererStart);
  // DPR is pinned to 1 for capture via the browser context (Playwright
  // deviceScaleFactor: 1) — the renderer already follows window.devicePixelRatio.

  // Entry catalogs load after their requirements, so the last declaration
  // owns the initial setting; reusable data catalogs need not opt users in.
  let defaultNames: unknown;
  for (const json of catalogs) {
    if (Array.isArray(json.defaultGeographicNames)) defaultNames = json.defaultGeographicNames;
  }
  if (Array.isArray(defaultNames)) {
    for (const body of defaultNames) if (typeof body === 'string' && renderer.getBodyMesh(body)) renderer.placeNames.setBodyVisible(body, true);
  }

  renderer.camera.position.set(0, 300, 500);
  renderer.camera.lookAt(0, 0, 0);

  // Register stock plugins
  renderer.use(new ScreenshotPlugin());
  renderer.use(new VideoRecordPlugin());
  renderer.use(new OrbitalInfoPlugin());
  // Trusted built-in mission plugins, then the host's, that apply to this scene (see mission-plugins.ts).
  installScenePlugins(renderer, universe, hooks.rendererPlugins);

  // Double-click a body → select it and fly there: the
  // same "go to this body" the body browser and the palette mean, through the
  // navigation verbs every surface shares (docs/navigation.md).
  const r = renderer;
  r.events.on('scene:click', () => selectBody(null));
  r.events.on('body:click', ({ bodyName, observation }) => selectBody(bodyName, observation));
  r.events.on('body:dblclick', ({ bodyName, observation }) => {
    if (observation) selectBody(bodyName, observation);
    else selectAndFlyTo(bodyName);
  });

  // Bind reactive state
  configureMeasurementInput(renderer);
  if (!workspace.embedded) configureObservationProviders(renderer, catalogs.at(-1)?.observationArchives);
  bindRenderer(renderer, universe);
  const caption = catalogs.at(-1)?.displayNote;
  displayNote(typeof caption === 'string' ? caption : '');
  syncBodies(universe);
  setKernelCount(spice?.totalLoaded() ?? 0);

  // Catalog viewpoints. Each is re-resolved whenever it is applied, at its
  // own `time` or at the current time, through core's `resolveViewpoint`.
  renderer.addCatalogViewpoints();
  renderer.cameraController.saveViewpoint('Default');
  // Declared observation images marked `show` (#150).
  showDeclaredObservationImages();

  // Apply default viewpoint. Also seeks the clock if that viewpoint declares a
  // `time`, which is why `catalogEt` below is read after this and not before.
  if (universe.defaultViewpoint && !streaming) {
    renderer.applyNamedViewpoint(universe.defaultViewpoint, { animate: true });
  }

  // The scene graph is complete. Its models, textures and spacecraft trajectory
  // caches are not — the renderer is still fetching and computing them, and
  // `bindRenderer` above has the UI waiting on `assets:ready` before it calls the
  // scene loaded to the user (issue #19).
  setSceneLoaded(true);
  // The epoch the catalog asked for, before the clock is allowed to run.
  const catalogEt = universe.time;
  renderer.start();
  if (startupDiagnosticsEnabled()) trackStartupSettling(renderer, canvas, startupRecordId);

  if (TEST_MODE) {
    // `start()` plays at real-time rate, so without this the captured epoch is
    // whatever the wall clock reached while the page settled — and the goldens
    // were never deterministic. At Saturn orbit insertion Cassini covers
    // 29.8 km/s, so the harness's 6 s settle window drifted the scene ~180 km;
    // raising the window to 20 s made the diff worse rather than better, which
    // is how this was found. Freeze at the catalog's epoch and restore it,
    // since a few frames have already advanced it.
    renderer.timeController.pause();
    // setTime notifies through to universe.setTime, so this is the one call.
    renderer.timeController.setTime(catalogEt);
  }

  // Expose for console-based tuning during development — on our own page
  // only: an embedding host's window is not ours to write globals into.
  if (!workspace.embedded) (window as unknown as { renderer: UniverseRenderer }).renderer = renderer;

  if (import.meta.env.DEV && new URLSearchParams(location.search).has('geographic-comparison')) {
    const sceneUniverse = universe;
    void import('./geographic-overlay-comparison.js').then(({attachGeographicComparison}) => {
      if (r === renderer && sceneUniverse) return attachGeographicComparison(r, sceneUniverse);
    }).catch(error => console.error('Geographic comparison setup failed', error));
  }

  // The script host, beside it. `cosmo` is a *binding* of the ViewerControl
  // contract, not the contract itself — an embedded app or a test holds an
  // instance from `createViewerControl()` directly, and nothing in the port
  // reaches for this global. Exposed unconditionally because driving the viewer
  // from the browser console is the point; only `runScript` below is gated.
  if (!workspace.embedded) (window as unknown as { cosmo: ViewerControl }).cosmo = getCosmo();

  // Visual-regression capture hook (`?test=1` only). Lets the offscreen driver
  // (scripts/visual-regression.mjs) seek to a fixed epoch, apply a named
  // catalog viewpoint, render exactly one synchronous frame, and read the
  // canvas back as a PNG data URL — the same render-then-toDataURL flow
  // ScreenshotPlugin uses (safe without preserveDrawingBuffer).
  if (TEST_MODE) {
    const r = renderer;
    const u = universe;
    const hook = {
      ready: true,
      getExposureMetadata: () => r.getSolarExposureMetadata(),
      /** Flips true once the catalog's initial models, textures and trajectory
       *  caches have loaded or failed. The harness waits on this instead of
       *  sleeping a fixed settle window and hoping the textures made it
       *  (issue #19). In test mode the cache worker is skipped entirely (see
       *  above), so here that set is models and textures. */
      assetsReady: false,
      /** Populated alongside `assetsReady` — lets the harness report assets the
       *  scene is missing instead of silently photographing a thinner scene. */
      assetSummary: null as unknown,
      /** Promise form of the same signal, for a driver that would rather await. */
      whenAssetsReady: () => r.waitForInitialAssets(),
      viewpoints: () => u.viewpoints.map((v) => v.name),
      /** Seek to a UTC ISO epoch (no-op if SPICE/LSK unavailable). Routed
       *  through the TimeController rather than `universe.setTime` so its
       *  `_et` does not go stale and fight the next tick. */
      seek: (iso: string) => {
        if (!spice) return false;
        try { r.timeController.setTime(spice.str2et(iso)); return true; } catch { return false; }
      },
      /** Apply a named viewpoint, render one frame, return a PNG data URL.
       *  A viewpoint that declares a `time` seeks the clock to it first, so a
       *  golden captured at "Huygens Landing (2005-01-14)" is that landing and
       *  not whatever epoch the previous capture in the scene left behind. */
      capture: (viewpointName?: string) => {
        // Throw rather than photograph whatever the camera happened to be
        // looking at. A viewpoint name that no longer resolves — renamed in the
        // catalog, or mistyped in the harness — used to yield a confident
        // picture of the wrong thing, and the harness would baseline it.
        if (viewpointName && !r.applyNamedViewpoint(viewpointName)) {
          throw new Error(
            `[Cosmolabe] No viewpoint named ${JSON.stringify(viewpointName)}. ` +
              `This catalog defines: ${u.viewpoints.map((v) => JSON.stringify(v.name)).join(', ')}`,
          );
        }
        return captureFrameDataUrl(r.getContext());
      },
      /**
       * Run a script against the viewer, throwing on the first failing line.
       *
       * Throws for the same reason `capture` throws on an unresolved viewpoint:
       * a scene half-set-up still renders, still looks plausible, and would be
       * baselined. `forbidWait` is what a deterministic capture passes — a
       * golden that depends on a wall-clock settle is a coin flip.
       */
      runScript: async (source: string, opts?: { forbidWait?: boolean }) => {
        const program = parse(source, opts?.forbidWait ? { forbid: ['wait'] } : undefined);
        const report: ExecutionReport = await execute(program, getCosmo());
        return { ran: report.ran };
      },
    };
    (window as unknown as { __cosmolabe: unknown }).__cosmolabe = hook;
    void r.waitForInitialAssets().then((summary) => {
      hook.assetSummary = summary;
      hook.assetsReady = true;
    });
  }
}

// ── Public API for components ──

/**
 * Load a catalog by demo name: `name` is resolved as `./<name>.json` against
 * the page. This is the `?catalog=<name>` deep link, and it stays independent
 * of catalog-source discovery — a deployment with no sources can still load
 * any catalog it serves this way.
 */
export async function loadDemo(canvas: HTMLCanvasElement, name: string, displayName = name) {
  await loadCatalogUrl(canvas, demoCatalogUrl(name), displayName);
}

/** The URL `?catalog=<name>` resolves to. */
export function demoCatalogUrl(name: string): string {
  return new URL(`./${name}.json`, location.href).href;
}

/** Load a catalog by URL. The catalog drives kernel furnishing via `require` + `spiceKernels`. */
export async function loadCatalogUrl(canvas: HTMLCanvasElement, entryUrl: string, name: string, fetcher?: CatalogFetcher) {
  const geographicController = beginGeographicImport();
  // One bar for the whole load. It opens here and closes on `assets:ready`
  // (viewer-state), so the kernel download and the models/textures/trajectories
  // that follow it are one continuous run rather than two 0→100 passes. The
  // catalog graph is what knows the kernel byte total, so the bar sits at zero
  // for the moment it takes to fetch and then gets its phase weights.
  beginLoad('Fetching catalog', { catalog: name });
  beginSceneRecord(name);
  const recordId = startupRecordId;

  loadReport = { entry: null, catalogs: [], problems: [] };
  try {
    const graph = await loadCatalogFromUrl(entryUrl, fetcher);
    loadReport.catalogs = graph.catalogs.map(c => c.url);
    loadReport.entry = loadReport.catalogs.at(-1) ?? null;
    geographicController.signal.throwIfAborted();
    beginLoad('Preparing mission data', {
      kernelBytes: graph.kernels.reduce((sum, k) => sum + (k.size ?? 0), 0),
    });

    // Every fetch the new scene needs happens before the old one is touched:
    // the meta-kernel expansion and the trajectory data files are both network,
    // and a network failure should leave the scene on screen intact rather than
    // tear it down for a scene that then cannot be built.
    const catalogKernels = await plannedFromGraph(graph);
    geographicController.signal.throwIfAborted();
    const dataFiles = await fetchCatalogDataFiles(graph);
    geographicController.signal.throwIfAborted();
    const geographicCatalogs = await prepareGeographicCatalogs(graph.catalogs, geographicController.signal);
    geographicController.signal.throwIfAborted();

    // A catalog replaces the scene, so the scene that is up goes either way.
    // Only the SPICE half is conditional: a catalog with no kernels, no kernels
    // carried over from a drop, and no instance already standing needs no SPICE
    // at all — CatalogLoader falls through to Keplerian/analytical trajectories.
    // A DSK surface is the exception: it is read by SPICE even with no kernels.
    const entry = graph.catalogs.at(-1);
    const streamingConfig = entry
      ? readStreamingConfig(entry.json as Record<string, unknown>, entry.url, etFromCalendarString)
      : null;
    if (streamingConfig) {
      await buildStreamedSceneSpice(entry!.json as Record<string, unknown>, streamingConfig, geographicController.signal);
    } else if (catalogKernels.length > 0 || userKernelSources.length > 0 || spice || catalogsUseDsk(graph.catalogs.map((c) => c.json))) {
      await buildSceneSpice(catalogKernels, geographicController.signal);
      geographicController.signal.throwIfAborted();
    } else {
      teardownScene();
    }

    // Each catalog's asset paths are relative to that catalog, not to this
    // page; the renderer only sees JSON, so pin them down while the URL is in
    // hand (catalog-assets.ts).
    for (const { url, json } of graph.catalogs) absolutizeCatalogAssets(json, url);
    initScene(canvas, graph.catalogs.map(c => c.json as Record<string, unknown>), dataFiles, undefined, undefined, geographicCatalogs);
    attachStreaming();
  } catch (err) {
    // Its record stays as the report of where it died; the next scene starts its own.
    markStartupStage(`load failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 160)}`, {}, recordId);
    if (startupRecordId === recordId) sceneRecordBegun = false;
    // A load that dies mid-way (missing catalog, a kernel the scene can't do
    // without) must not leave the bar sitting at whatever fraction it reached.
    // Close it and let the error surface. The home screen comes back, which
    // is the honest end state for a scene that never built.
    if (geographicImport === geographicController) endLoad();
    // A session disposed mid-load: `disposeSession` already released what it
    // had built, and every step above stops at its next await without
    // touching the module's scene state — which may be a later session's by
    // now. Nothing to clean up here; say why it stopped.
    if (geographicController.signal.reason === SESSION_DISPOSED) throw SESSION_DISPOSED;
    throw err;
  }
}

const SESSION_DISPOSED = new Error('The viewer was disposed');
/** True for the rejection of a load whose session was disposed under it. */
export const isSessionDisposed = (err: unknown): boolean => err === SESSION_DISPOSED;

/**
 * Release everything the viewer session holds — scene, workers, SPICE, the
 * user's dropped kernels — and stop any load in flight from building another
 * scene. An embedding host's dispose; the standalone page never calls it.
 */
export function disposeSession(): void {
  geographicImport?.abort(SESSION_DISPOSED);
  geographicImport = null;
  // The canvas goes with the session, so its WebGL context is released now
  // rather than whenever the collector gets to it. (A scene switch keeps it:
  // the next scene draws on the same canvas.)
  renderer?.renderer.forceContextLoss();
  teardownScene();
  userKernelSources.length = 0;
  endLoad();
}

/**
 * Pre-fetch text data files referenced by trajectory specs (`.xyzv` for
 * InterpolatedStates, `.oem` for OEM). Drag-drop already populates a dataFiles
 * map; URL-loaded demos otherwise have no way to resolve relative `source:`
 * paths — CatalogLoader's resolveFile is synchronous, so anything it might be
 * asked for has to be in hand before the catalog is parsed.
 */
async function fetchCatalogDataFiles(graph: ResolvedCatalogGraph): Promise<Map<string, string> | undefined> {
  const refs: { absUrl: string; sourcePath: string }[] = [];
  for (const { url: catalogUrl, json } of graph.catalogs) {
    collectDataRefs(json as Record<string, unknown>, catalogUrl, refs);
  }
  if (refs.length === 0) return undefined;

  const files = new Map<string, string>();
  await Promise.all(refs.map(async ({ absUrl, sourcePath }) => {
    const res = await fetch(absUrl);
    if (!res.ok) {
      console.warn(`[Cosmolabe] Failed to fetch trajectory data ${absUrl}: ${res.status}`);
      noteLoadProblem('trajectory', absUrl, `HTTP ${res.status}`);
      return;
    }
    files.set(sourcePath, await res.text());
  }));
  return files;
}

/**
 * Walk a catalog tree and inject `cesiumIonToken` into any `terrain` block
 * whose `type` is `"cesium-ion"`. Token comes from VITE_CESIUM_ION_TOKEN.
 * If a terrain config already has its own token, leave it alone. If neither
 * is set, leave the field unset and let TerrainManager throw a clear error
 * later — that's better than silently swallowing here.
 */
function injectCesiumIonToken(node: unknown, token: string | undefined): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) injectCesiumIonToken(child, token);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.type === 'cesium-ion' && obj.cesiumIonToken == null && token) {
    obj.cesiumIonToken = token;
  }
  for (const value of Object.values(obj)) injectCesiumIonToken(value, token);
}

/** Trajectory types whose `source` is a TEXT file resolved through
 *  CatalogLoader's `resolveFile`. Kept explicit rather than matching any node
 *  with a `source` key: catalogs use `source` for other things too, and
 *  speculatively fetching those would mean spurious 404s on every load.
 *  Binary-source types (ChebyshevPoly) go through resolveFileBinary and are
 *  not pre-fetched for URL-loaded catalogs. */
const TEXT_SOURCE_TRAJECTORY_TYPES = new Set(['InterpolatedStates', 'OEM']);

function collectDataRefs(
  node: unknown,
  baseUrl: string,
  out: { absUrl: string; sourcePath: string }[],
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) collectDataRefs(child, baseUrl, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.type === 'string' && TEXT_SOURCE_TRAJECTORY_TYPES.has(obj.type) && typeof obj.source === 'string') {
    out.push({ absUrl: new URL(obj.source, baseUrl).href, sourcePath: obj.source });
  }
  for (const value of Object.values(obj)) collectDataRefs(value, baseUrl, out);
}

/** Keep worker appends ordered with the live pool even when drops overlap. */
function furnishUserKernels(files: File[], signal: AbortSignal): Promise<void> {
  const load = pendingUserKernelDrop.then(() => applyUserKernels(files, signal));
  pendingUserKernelDrop = load.catch(() => {});
  return load;
}

/**
 * Furnish kernels the user dropped onto the scene that is already up.
 *
 * Into the live instance, because there is no new scene to build -- and into
 * the workers with it. A kernel the main thread has and the cache worker does
 * not is the drift #68 closed: the same search would answer differently
 * depending on which path ran it. The cache worker is appended to rather than
 * rebuilt, since it is holding this scene's trajectory caches; the geometry
 * worker is lazy and holds nothing, so it is simply replaced and picks up the
 * new list on its next search.
 *
 * A name the instance already holds is skipped rather than furnished over: the
 * wasm build stages every kernel at `/kernels/<name>`, so furnishing a second
 * kernel under a name in use overwrites the bytes of a file CSPICE still has
 * open, and what the instance answers afterwards stops being describable. It is
 * still remembered, so the next scene load -- which builds its plan with the
 * last of a repeated name -- puts it in, unless that scene claims the name too.
 */
async function applyUserKernels(files: File[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const s = await ensureSpice(signal);
  const scene = universe;
  const sceneRenderer = renderer;
  const current = () => spice === s && universe === scene && renderer === sceneRenderer;
  const added: FurnishedKernel[] = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    setPhaseProgress('kernels', (i + 1) / files.length, {
      label: 'Loading kernels',
      detail: file.name,
      count: `${i + 1} / ${files.length}`,
      figures: '',
    });
    const source: KernelSourceRef = { file };
    if (furnished.some((k) => k.name === file.name)) {
      console.warn(`[Cosmolabe] ${file.name} is already furnished; keeping the one the scene loaded`);
      userKernelSources.push(source);
      continue;
    }
    let entry: FurnishedKernel;
    try {
      const buffer = await file.arrayBuffer();
      if (!current()) return;
      await s.furnish({ type: 'buffer', data: buffer, filename: file.name });
      if (!current()) return;
      rememberKernelFrames(buffer);
      entry = measureKernel(s, source, file.name, buffer);
    } catch (err) {
      console.warn(`[Cosmolabe] Failed to furnish ${file.name}:`, err);
      continue;
    }
    furnished.push(entry);
    added.push(entry);
    userKernelSources.push(source);
    scene?.invalidateKernelPool();
    setKernelCount(s.totalLoaded());
  }

  if (added.length === 0 || !current()) return;
  const workerReady = await syncWorkersWithDroppedKernels(added);
  if (current()) sceneRenderer?.rebuildTrajectoryCaches(workerReady);
}

/**
 * Give the running workers the kernels just dropped in, in the order the main
 * thread furnished them.
 *
 * Nothing to do when no worker is up: the next scene load builds them from the
 * whole list. The append is awaited so a caller that goes on to build a
 * trajectory is not racing a half-furnished worker.
 */
async function syncWorkersWithDroppedKernels(added: readonly FurnishedKernel[]): Promise<boolean> {
  const forWorkers = workerKernels(added);
  const worker = cacheWorker;
  // FK/CK files are excluded from worker pools and may alter the frame a
  // trajectory uses. Continue baking on the main thread after such a drop.
  if (forWorkers.length !== added.length) cacheWorkerMissingDroppedKernels = true;
  if (forWorkers.length === 0) return false;

  // Rebuilt rather than appended to: it holds nothing between searches, and its
  // next one re-reads `currentWorkerKernels`, which now includes these.
  geometryWorker?.dispose();
  geometryWorker = null;
  if (!TEST_MODE && cacheWorker) {
    geometryWorker = new GeometrySearchWorker({
      createWorker: () => new SpiceCacheRelayWorker(),
      wasmUrl: hooks.cspiceWasmUrl,
      kernels: currentWorkerKernels,
      idleTimeoutMs: GEOMETRY_WORKER_IDLE_MS,
    });
  }

  if (!worker) return false;
  // Called now, synchronously after the main thread furnished these: whether
  // a worker is running is decided here, so a worker that starts later reads
  // them with its complete list and is never given them twice. The worker
  // keeps successive drops in call order itself.
  cacheWorkerSynchronized = worker.appendKernels(() => Promise.all(
    forWorkers.map(async ({ source }) =>
      'url' in source
        ? source.url
        : { name: source.file.name, data: await source.file.arrayBuffer() },
    ),
  )).catch((err: unknown) => {
    console.warn('[Cosmolabe] Cache worker did not take the dropped kernels:', err);
    return false;
  });
  return await cacheWorkerSynchronized && !cacheWorkerMissingDroppedKernels;
}

/** Handle dropped files */
export async function handleDrop(canvas: HTMLCanvasElement, dataTransfer: DataTransfer) {
  const files = await collectDroppedFiles(dataTransfer);
  await handleFileList(canvas, files);
}

/**
 * Handle file input selection.
 *
 * Whose the dropped kernels are is decided here, and it is decided by whether
 * the same drop brought a catalog.
 *
 * A drop carrying a catalog is a scene load like any other: the scene that is
 * up is torn down, and this drop's kernels go into the SPICE instance the new
 * scene is built with. They belong to that scene and go with it, so they are
 * not remembered once the next scene replaces it.
 *
 * A drop with no catalog is the user adding kernels: onto an empty viewer, or
 * onto a scene already up (a CK for an attitude the catalog omitted, a newer
 * SPK). Those are furnished into the instance that is running, remembered in
 * `userKernelSources`, and furnished again into every instance built after --
 * ahead of the scene's own kernels, which can override them by name. A file
 * someone dragged in by hand disappearing on a catalog switch they made for
 * other reasons is not what they asked for. Clearing them means reloading the
 * page.
 */
export async function handleFileList(canvas: HTMLCanvasElement, files: File[]) {
  const geographicController = beginGeographicImport();
  // Dropped kernels are already on disk — no download to weigh — so the whole
  // bar belongs to the asset phase that follows.
  beginLoad('Processing files', { catalog: 'Local files' });
  try {
    const { jsonFiles, kernelFiles, dataFiles, binaryFiles, modelFiles } = await categorizeFiles(files, geographicController.signal);
    geographicController.signal.throwIfAborted();

    if (jsonFiles.size === 0 && kernelFiles.length === 0) {
      endLoad();
      if (dataFiles.size > 0) throw new Error('Open GeoJSON together with a catalog declaring geographicLayers, body and coordinate conventions (see docs/geographic-layers.md)');
      return;
    }

    // Resolved before anything is furnished, because it is what says whether this
    // drop is a scene load, and the two cases furnish into different instances.
    const graph = jsonFiles.size > 0 ? resolveCatalogOrder(jsonFiles) : [];
    const catalogs = graph.map(entry => entry.json as Record<string, unknown>);
    // Dependencies come first, so the last catalog is the one the drop is of.
    const top = catalogs.at(-1);
    if (top) setLoadingState({ catalog: typeof top.name === 'string' && top.name ? top.name : 'Local catalog' });
    const geographicCatalogs = await prepareGeographicCatalogs(graph, geographicController.signal, dataFiles);
    geographicController.signal.throwIfAborted();

    if (catalogs.length > 0) {
      // A drop carrying a catalog is a scene load like any other: the scene that
      // is up is torn down, and this drop's kernels go into the fresh instance
      // the new scene gets. They are that scene's, not the user's, so they are
      // not remembered past it.
      const droppedKernels = kernelFiles.map((file) => ({ source: { file } }));
      if (droppedKernels.length > 0 || userKernelSources.length > 0 || spice || catalogsUseDsk(catalogs)) {
        await buildSceneSpice(droppedKernels);
        geographicController.signal.throwIfAborted();
      } else {
        teardownScene();
      }
    } else if (kernelFiles.length > 0) {
      // A drop with no catalog is the user adding kernels: onto an empty viewer,
      // or onto a scene already up (a CK for an attitude the catalog omitted, a
      // newer SPK). Those are remembered and re-furnished into every instance
      // built afterwards, because a file someone dragged in by hand disappearing
      // on a catalog switch they made for other reasons is not what they asked
      // for. Clearing them means reloading the page.
      await furnishUserKernels(kernelFiles, geographicController.signal);
      geographicController.signal.throwIfAborted();
    }

    // Only `initScene` opens the asset phase that closes the bar, so a drop that
    // furnishes kernels and nothing else has to close it here.
    if (catalogs.length === 0) {
      endLoad();
      return;
    }

    initScene(canvas, catalogs, dataFiles, binaryFiles, modelFiles, geographicCatalogs);
  } catch (err) {
    if (geographicImport === geographicController) endLoad();
    throw err;
  }
}

/**
 * The script host, built once.
 *
 * One instance is enough and a new one per scene would be wrong: every method
 * reads the current renderer when it is called, so this survives a catalog
 * load — which a host that had captured a renderer would not.
 */
let cosmo: ViewerControl | null = null;

export function getCosmo(): ViewerControl {
  cosmo ??= createViewerControl({ getSpice });
  return cosmo;
}

/** Get the current renderer instance */
export function getCurrentRenderer(): UniverseRenderer | null {
  return renderer;
}

/** The scene's universe, or null before a catalog has loaded. */
export function getUniverse(): Universe | null {
  return universe;
}

/** Get the current SPICE instance */
export function getSpice(): HeritageSpice | null {
  return spice;
}

/**
 * The trajectory-cache worker backing the scene, when there is one.
 *
 * It starts its SPICE instance only when a cache is built (#88), so having one
 * does not mean a second heap is resident: see `TrajectoryCacheWorker.started`.
 * Null in TEST_MODE and for a catalog with no kernels; trails then sample on
 * the main thread.
 */
export function getCacheWorker(): TrajectoryCacheWorker | null {
  return cacheWorker;
}

/**
 * The worker geometry-event searches run on, when there is one.
 *
 * Separate from the cache worker so a long search never delays a trajectory
 * build, and so cancelling one can take its worker down without taking the
 * scene's caches with it. Null in TEST_MODE and for a catalog with no kernels;
 * callers fall back to the main thread.
 */
export function getGeometryWorker(): GeometrySearchWorker | null {
  return geometryWorker;
}

/** Resize the renderer, or the home screen's backdrop when no scene is up */
export function resize(w: number, h: number) {
  renderer?.resize(w, h);
  resizeHero(w, h);
}
