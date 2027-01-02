/**
 * One memory and render-resolution policy for the device the renderer runs on
 * (#88).
 *
 * A phone browser is not a small desktop. iOS Safari kills the tab's process
 * well before WebGL reports anything, and the kill looks like the page
 * reloading itself. What it is killed for is the sum of everything the scene
 * holds at once: the drawing buffer at the native device pixel ratio (3 on an
 * iPhone), MSAA and full-resolution half-float bloom targets beside it, every
 * globe map the catalog names whether or not the body is on screen, terrain and
 * imagery caches sized for a desktop, and a second CSPICE heap for trajectory
 * caches nobody asked for.
 *
 * This module decides how much of each the device gets. It does not measure
 * memory: no browser reports a tab's real footprint, and iOS reports none of
 * it. It classifies the device from what the browser does report, then caps
 * the resources that scale with the device rather than with the scene. The
 * `standard` tier is every limit off, so a desktop keeps exactly the quality it
 * had.
 */

/** How much the device can be trusted to hold. */
export type DeviceTier = 'standard' | 'constrained';

/** What a device is allowed to spend. Every field is a ceiling, not a target. */
export interface DeviceBudget {
  readonly tier: DeviceTier;
  /**
   * Largest pixel ratio the drawing buffer is rendered at. The canvas keeps its
   * CSS size and the compositor scales the buffer up; at 2 on a 3× phone the
   * buffer is 44% of the native one, and text drawn as HTML stays sharp.
   */
  readonly maxPixelRatio: number;
  /**
   * Largest drawing buffer, in pixels, after the ratio cap. Stops a tablet's
   * large CSS viewport from buying back everything the ratio cap saved.
   */
  readonly maxDrawingBufferPixels: number;
  /** Whether the canvas may have hardware MSAA, which smooths annotation lines. False forces it off. */
  readonly antialias: boolean;
  /** Most samples per pixel in the scene's light buffer, which smooth bodies and models. 0 for none. */
  readonly sceneBufferSamples: number;
  /**
   * Ceiling on the light buffer, its depth and every copy of either, in bytes.
   * Samples are given up first, then resolution (see `SceneBuffer.fit`).
   */
  readonly sceneBufferBytes: number;
  /**
   * What photographs, drapes and rings may add to that ceiling while one is in
   * view: their own target. A third of it, so having one never costs samples or
   * pixels the scene had without it.
   */
  readonly sceneBufferAuthoredBytes: number;
  /** Bloom composer resolution as a fraction of the drawing buffer. */
  readonly bloomResolutionScale: number;
  /**
   * Globe maps (base, normal, displacement, bump) load only once their body is
   * large enough on screen to show them, and are released when it no longer
   * is. Off keeps the eager load every texture gets on a desktop.
   */
  readonly globeTexturesOnDemand: boolean;
  /** How many globe textures may be fetching and decoding at once. */
  readonly maxConcurrentGlobeTextureLoads: number;
  /**
   * Largest globe map, in texels, the device decodes. Larger maps are replaced
   * by a catalog's declared lower-resolution variant, or refused, before they
   * are fetched in full or decoded: never shrunk in the browser.
   */
  readonly maxGlobeTextureTexels: number;
  /** Ceiling on a terrain tile cache, whatever the catalog asks for. */
  readonly terrainCacheBytes: number;
  /** Ceiling on a cube imagery layer's page texture budget, whatever the catalog asks for. */
  readonly imageryTextureBytes: number;
  /** Ceiling on concurrent terrain tile downloads and parses (TilesRenderer queues). */
  readonly terrainDownloadJobs: number;
  readonly terrainParseJobs: number;
  /** Ceiling on cube imagery staging uploads per frame, and on its concurrent requests. */
  readonly imageryUploadsPerFrame: number;
  readonly imageryConcurrentRequests: number;
  /** Ceiling on the decoded source-tile cache of resampled (virtual) imagery. */
  readonly imagerySourceCacheBytes: number;
  /** Ceiling on retained fine CPU grid tiles (readouts, clamping, ray intersection). */
  readonly cpuGridDetailTiles: number;
  /** Ceilings on a DSK's visual tile cache and its imagery's page and source budgets. */
  readonly dskTileCacheBytes: number;
  readonly dskImageryTextureBytes: number;
  readonly dskImagerySourceCacheBytes: number;
  /**
   * How long the trajectory-cache worker may sit idle before its CSPICE
   * instance is released. Zero keeps it for the scene's lifetime.
   */
  readonly trajectoryWorkerIdleMs: number;
}

const MiB = 2 ** 20;

/** Every limit off, as before #88, except on the light buffer, which only a display above 4K reaches. */
export const STANDARD_DEVICE_BUDGET: DeviceBudget = Object.freeze({
  tier: 'standard',
  maxPixelRatio: Infinity,
  maxDrawingBufferPixels: Infinity,
  antialias: true,
  sceneBufferSamples: 4,
  // 4K at 4 samples is 475 MiB; 5K gets 2 samples.
  sceneBufferBytes: 512 * MiB,
  // 4K at 4 samples: 158 MiB more, 633 in all.
  sceneBufferAuthoredBytes: 171 * MiB,
  bloomResolutionScale: 1,
  globeTexturesOnDemand: false,
  maxConcurrentGlobeTextureLoads: Infinity,
  maxGlobeTextureTexels: Infinity,
  terrainCacheBytes: Infinity,
  imageryTextureBytes: Infinity,
  terrainDownloadJobs: Infinity,
  terrainParseJobs: Infinity,
  imageryUploadsPerFrame: Infinity,
  imageryConcurrentRequests: Infinity,
  imagerySourceCacheBytes: Infinity,
  cpuGridDetailTiles: Infinity,
  dskTileCacheBytes: Infinity,
  dskImageryTextureBytes: Infinity,
  dskImagerySourceCacheBytes: Infinity,
  trajectoryWorkerIdleMs: 0,
});

/**
 * A phone or a low-memory device.
 *
 * The figures are a first budget, not a measurement: each is sized so that no
 * single resource can claim the few hundred megabytes an iPhone 12 mini's tab
 * is believed to have. A ratio of 2 at the iPhone 12 mini's 375 × 812 CSS
 * viewport is a 1.2-megapixel buffer, against 2.7 at its native 3.
 */
export const CONSTRAINED_DEVICE_BUDGET: DeviceBudget = Object.freeze({
  tier: 'constrained',
  maxPixelRatio: 2,
  maxDrawingBufferPixels: 2_500_000,
  antialias: false,
  sceneBufferSamples: 0,
  // The largest drawing buffer above with every copy: 25 bytes a pixel.
  sceneBufferBytes: 60 * MiB,
  // 8 bytes a pixel with its copy: 79 MiB in all.
  sceneBufferAuthoredBytes: 20 * MiB,
  bloomResolutionScale: 0.5,
  globeTexturesOnDemand: true,
  maxConcurrentGlobeTextureLoads: 1,
  // 16 Mtexel: a 5120 × 2560 Earth fits (~67 MiB with mips); a 16K map does not.
  maxGlobeTextureTexels: 16 * MiB,
  terrainCacheBytes: 128 * MiB,
  imageryTextureBytes: 96 * MiB,
  // Transient work: a third of the desktop's terrain queues, and imagery
  // uploads spread over frames rather than all in one (#88).
  terrainDownloadJobs: 4,
  terrainParseJobs: 2,
  imageryUploadsPerFrame: 2,
  imageryConcurrentRequests: 4,
  imagerySourceCacheBytes: 32 * MiB,
  cpuGridDetailTiles: 512,
  dskTileCacheBytes: 64 * MiB,
  dskImageryTextureBytes: 48 * MiB,
  dskImagerySourceCacheBytes: 24 * MiB,
  trajectoryWorkerIdleMs: 30_000,
});

/** What a browser says about the device it runs on. All of it is optional. */
export interface DeviceSignals {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  /** `navigator.deviceMemory`, in GiB, where the browser reports it (not Safari). */
  deviceMemory?: number;
}

/**
 * Classify a device from what its browser reports.
 *
 * Constrained when it is an iPhone, iPod or iPad — including an iPad that asks
 * for desktop sites, which reports itself as a touch-capable Mac — or when the
 * browser reports 4 GiB of memory or less. iOS gets no benefit of the doubt:
 * every browser there is WebKit, under the same per-tab limit, and none of them
 * report memory.
 */
export function detectDeviceTier(signals: DeviceSignals): DeviceTier {
  const ua = signals.userAgent ?? '';
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return 'constrained';
  const touchMac = /\bMacintosh\b/.test(ua) || signals.platform === 'MacIntel';
  if (touchMac && (signals.maxTouchPoints ?? 0) > 1) return 'constrained';
  const memory = signals.deviceMemory;
  if (typeof memory === 'number' && Number.isFinite(memory) && memory > 0 && memory <= 4) return 'constrained';
  return 'standard';
}

/** The signals of the browser this runs in, or none outside a browser. */
export function browserDeviceSignals(): DeviceSignals {
  if (typeof navigator === 'undefined') return {};
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    userAgent: nav.userAgent,
    platform: nav.platform,
    maxTouchPoints: nav.maxTouchPoints,
    deviceMemory: nav.deviceMemory,
  };
}

/** How a host picks the budget: detect it, name a tier, or adjust one. */
export type DeviceBudgetOption = 'auto' | DeviceTier | (Partial<Omit<DeviceBudget, 'tier'>> & { tier?: DeviceTier | 'auto' });

/**
 * The budget a renderer should run under.
 *
 * `auto` (the default) detects the tier. An object starts from its `tier` — or
 * from the detected one — and overrides individual limits, so a host can, say,
 * keep the constrained policy but allow a ratio of 3.
 */
export function resolveDeviceBudget(option: DeviceBudgetOption | undefined, signals: DeviceSignals = browserDeviceSignals()): DeviceBudget {
  const base = (tier: DeviceTier | 'auto' | undefined): DeviceBudget => {
    const resolved = tier === undefined || tier === 'auto' ? detectDeviceTier(signals) : tier;
    return resolved === 'constrained' ? CONSTRAINED_DEVICE_BUDGET : STANDARD_DEVICE_BUDGET;
  };
  if (option === undefined || typeof option === 'string') return base(option);
  const { tier, ...limits } = option;
  const defined = Object.fromEntries(Object.entries(limits).filter(([, value]) => value !== undefined));
  return Object.freeze({ ...base(tier), ...defined });
}

/**
 * The pixel ratio to render at: the device's own, capped by the budget's ratio
 * and by its drawing-buffer area for a canvas of this CSS size.
 *
 * Never below 1 unless the device's own ratio is, so a capped phone renders at
 * least one buffer pixel per CSS pixel. Returns 1 for a ratio the browser did
 * not report sensibly.
 */
export function budgetedPixelRatio(deviceRatio: number, cssWidth: number, cssHeight: number, budget: DeviceBudget): number {
  const native = Number.isFinite(deviceRatio) && deviceRatio > 0 ? deviceRatio : 1;
  let ratio = Math.min(native, budget.maxPixelRatio);
  const area = cssWidth * cssHeight;
  if (Number.isFinite(budget.maxDrawingBufferPixels) && area > 0 && area * ratio * ratio > budget.maxDrawingBufferPixels) {
    ratio = Math.sqrt(budget.maxDrawingBufferPixels / area);
  }
  return Math.max(Math.min(native, 1), ratio);
}

/**
 * A byte budget a catalog or caller asked for, held to the device's ceiling.
 * A catalog's ceiling is a desktop's; it never overrides the device's (#88).
 */
export function budgetedBytes(requested: number | undefined, fallback: number, ceiling: number): number {
  const wanted = typeof requested === 'number' && Number.isFinite(requested) && requested > 0 ? requested : fallback;
  return Math.min(wanted, ceiling);
}

/** The parts of a globe surface config a device budget limits. */
export interface BudgetedSurfaceConfig {
  maxCacheBytes?: number;
  maxDownloadJobs?: number;
  maxParseJobs?: number;
  cubeSphere?: {
    maxDetailTiles?: number;
    imagery?: {
      maxTextureBytes?: number;
      maxUploadsPerFrame?: number;
      maxConcurrentRequests?: number;
      sourceCacheBytes?: number;
    };
  };
}

/**
 * Hold a globe surface's caches and transient work to the device budget, in
 * place (#88).
 *
 * A catalog's terrain cache and cube-imagery page budget are sized for a
 * desktop: Ingenuity's imagery asks for 960 MiB, beside a 512 MiB default tile
 * cache, 12 concurrent tile downloads, 6 parses and unlimited imagery uploads
 * per frame. None of it overrides a finite device ceiling. Detail is shed by
 * the caches' own eviction and the queues' own pacing — refinement slows and
 * coarsens rather than stopping. A desktop's ceilings are infinite, and its
 * config is left exactly as the catalog wrote it.
 */
export function applySurfaceBudget<T extends BudgetedSurfaceConfig>(config: T, budget: DeviceBudget): T {
  const cap = (requested: number | undefined, fallback: number, ceiling: number): number | undefined =>
    Number.isFinite(ceiling) ? budgetedBytes(requested, fallback, ceiling) : requested;
  // Fallbacks are the components' own defaults (TerrainManager, CubeImageryLayer,
  // CubeSphereGrids); any finite ceiling here is below them.
  config.maxCacheBytes = cap(config.maxCacheBytes, 512 * MiB, budget.terrainCacheBytes);
  config.maxDownloadJobs = cap(config.maxDownloadJobs, 12, budget.terrainDownloadJobs);
  config.maxParseJobs = cap(config.maxParseJobs, 6, budget.terrainParseJobs);
  for (const key of ['maxCacheBytes', 'maxDownloadJobs', 'maxParseJobs'] as const) {
    if (config[key] === undefined) delete config[key];
  }
  if (config.cubeSphere) {
    const grids = cap(config.cubeSphere.maxDetailTiles, 2048, budget.cpuGridDetailTiles);
    if (grids !== undefined) config.cubeSphere.maxDetailTiles = grids;
    const imagery = { ...config.cubeSphere.imagery };
    const limits = {
      maxTextureBytes: cap(imagery.maxTextureBytes, Infinity, budget.imageryTextureBytes),
      maxUploadsPerFrame: cap(imagery.maxUploadsPerFrame, Infinity, budget.imageryUploadsPerFrame),
      maxConcurrentRequests: cap(imagery.maxConcurrentRequests, 8, budget.imageryConcurrentRequests),
      sourceCacheBytes: cap(imagery.sourceCacheBytes, 96 * MiB, budget.imagerySourceCacheBytes),
    };
    let changed = false;
    for (const [key, value] of Object.entries(limits)) {
      if (value !== undefined && value !== imagery[key as keyof typeof imagery]) {
        (imagery as Record<string, number>)[key] = value;
        changed = true;
      }
    }
    if (changed) config.cubeSphere.imagery = imagery;
  }
  return config;
}

/** The resource limits of a DSK's visual tiles under a device budget. */
export interface DskTileResources {
  tileCacheBytes: number;
  imageryTextureBytes: number;
  imagerySourceCacheBytes: number;
  downloadJobs: number;
  parseJobs: number;
  uploadsPerFrame: number;
}

/** DSK visual tiles' desktop limits (DskVisualTiles), held to the device budget. */
export function dskTileResources(budget: DeviceBudget): DskTileResources {
  return {
    tileCacheBytes: Math.min(128 * MiB, budget.dskTileCacheBytes),
    imageryTextureBytes: Math.min(96 * MiB, budget.dskImageryTextureBytes),
    imagerySourceCacheBytes: Math.min(48 * MiB, budget.dskImagerySourceCacheBytes),
    downloadJobs: Math.min(4, budget.terrainDownloadJobs),
    parseJobs: Math.min(2, budget.terrainParseJobs),
    uploadsPerFrame: Math.min(2, budget.imageryUploadsPerFrame),
  };
}
