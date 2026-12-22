/**
 * An opt-in record of how far a scene load got, kept across the reload a
 * phone's browser does when it kills the page for memory (#88).
 *
 * iOS Safari does not tell the page it was killed: the tab reloads and the
 * catalog picker comes back, with nothing in the console of the new page. This
 * writes each stage to localStorage as it happens, so the page after the
 * reload can say which stage the last one reached, on which device budget,
 * with which WebGL context and drawing buffer, and what large resources it
 * held. The home screen offers it as a copyable report, so a failure can be
 * reported from the phone itself without remote Web Inspector.
 *
 * Off unless `?diagnostics=startup` is in the URL; the opt-in is remembered in
 * the same storage so the page the browser reloads, which may have lost the
 * query, keeps recording. `?diagnostics=off` clears both. Bounded: one record,
 * at most `MAX_STAGES` startup stages and `MAX_STAGES` later ones, overwritten
 * by each load.
 *
 * Startup and later pressure are kept apart. A load is `settled` once its
 * initial assets are ready, no on-demand map is loading, and the renderer has
 * drawn `SETTLE_FRAMES` frames since — counted from WebGL draws, not from
 * animation callbacks. Anything after that (a map loaded as the camera moves,
 * a worker started by a seek, a lost context) goes to `later`, so a kill during
 * navigation is not read as a startup failure.
 */

const KEY = 'cosmolabe:startup-diagnostics';
const OPT_IN_KEY = 'cosmolabe:startup-diagnostics:on';
const MAX_STAGES = 40;
export const SETTLE_FRAMES = 30;

export interface StartupStage {
  stage: string;
  /** Milliseconds since this page's navigation started. */
  at: number;
  /** An estimate of the bytes this stage allocates or frees, where known. */
  bytes?: number;
  /** Chrome's JS heap figure where the browser reports one; never on iOS. */
  jsHeapBytes?: number;
}

export interface StartupDevice {
  tier: string;
  devicePixelRatio: number;
  userAgent: string;
  renderPixelRatio?: number;
  /** The drawing buffer, in pixels, once the renderer exists. */
  drawingBuffer?: [number, number];
  /** What the WebGL context actually got, which a shared canvas can fix early. */
  context?: Record<string, unknown>;
}

export interface StartupRecord {
  /** Distinguishes loads, so a stale scene's callbacks cannot write into a new one. */
  id: number;
  catalog: string;
  startedAt: string;
  device: StartupDevice;
  stages: StartupStage[];
  /** After settling: resources loaded or released as the scene is used. */
  later: StartupStage[];
  settled: boolean;
  contextLost: boolean;
  /** Estimated GPU bytes of globe maps currently resident, by the record's own tally. */
  residentMapBytes: number;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readOptIn(): boolean {
  const store = storage();
  if (typeof location === 'undefined' || !store) return false;
  const requested = new URLSearchParams(location.search).get('diagnostics');
  try {
    if (requested === 'startup') store.setItem(OPT_IN_KEY, '1');
    if (requested === 'off') {
      store.removeItem(OPT_IN_KEY);
      store.removeItem(KEY);
    }
    return store.getItem(OPT_IN_KEY) === '1';
  } catch {
    return false;
  }
}

const enabled = readOptIn();
let current: StartupRecord | null = null;
let nextId = Date.now();

function save(): void {
  if (!current) return;
  try {
    storage()?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Quota or private mode: a lost breadcrumb is not worth failing a load for.
  }
}

/**
 * A stored record made whole: one written by an older version of this module
 * lacks fields added since, and an opt-in diagnostic must never break the home
 * screen. Anything not shaped like a record at all is dropped.
 */
export function normalizeStartupRecord(raw: unknown): StartupRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<StartupRecord> & Record<string, unknown>;
  const stages = (list: unknown): StartupStage[] => Array.isArray(list)
    ? list.filter((s): s is StartupStage => !!s && typeof s === 'object' && typeof (s as StartupStage).stage === 'string')
      .map(s => ({ ...s, at: typeof s.at === 'number' && Number.isFinite(s.at) ? s.at : 0 }))
    : [];
  const device = (r.device && typeof r.device === 'object' ? r.device : {}) as Partial<StartupDevice>;
  return {
    id: typeof r.id === 'number' ? r.id : 0,
    catalog: typeof r.catalog === 'string' ? r.catalog : 'an unknown catalog',
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
    device: {
      tier: typeof device.tier === 'string' ? device.tier : 'unknown',
      devicePixelRatio: typeof device.devicePixelRatio === 'number' ? device.devicePixelRatio : 0,
      userAgent: typeof device.userAgent === 'string' ? device.userAgent : '',
      ...(typeof device.renderPixelRatio === 'number' && { renderPixelRatio: device.renderPixelRatio }),
      ...(Array.isArray(device.drawingBuffer) && device.drawingBuffer.length === 2 && { drawingBuffer: device.drawingBuffer }),
      ...(device.context && typeof device.context === 'object' && { context: device.context }),
    },
    stages: stages(r.stages),
    later: stages(r.later),
    settled: r.settled === true,
    contextLost: r.contextLost === true,
    residentMapBytes: typeof r.residentMapBytes === 'number' && Number.isFinite(r.residentMapBytes) ? r.residentMapBytes : 0,
  };
}

/** The record the previous page left, read before this page writes its own. */
const previous: StartupRecord | null = (() => {
  if (!enabled) return null;
  try {
    const raw = storage()?.getItem(KEY);
    return raw ? normalizeStartupRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
})();

/** The record the previous page left, if diagnostics are on. */
export function previousStartupRecord(): StartupRecord | null {
  return previous;
}

/** The record of the load in progress, or null. */
export function currentStartupRecord(): StartupRecord | null {
  return current;
}

/**
 * Report the previous page's record once, at startup: to the console, and as
 * `window.__cosmolabeStartupDiagnostics` for Web Inspector.
 */
export function reportPreviousStartup(): void {
  if (!previous || typeof window === 'undefined') return;
  (window as unknown as { __cosmolabeStartupDiagnostics?: StartupRecord }).__cosmolabeStartupDiagnostics = previous;
  if (previous.settled) {
    console.info(`[Cosmolabe] ${summarizeStartup(previous)}`, previous);
  } else {
    console.warn(`[Cosmolabe] ${summarizeStartup(previous)}`, previous);
  }
}

/** One sentence on where a record's load stopped. */
export function summarizeStartup(record: StartupRecord): string {
  const last = record.stages.at(-1)?.stage ?? 'nothing';
  if (record.settled) {
    const after = record.later.at(-1)?.stage;
    return `The last load of ${record.catalog} settled${after ? `; the last thing it did afterwards was "${after}"` : ''}.`;
  }
  return `The last load of ${record.catalog} ended after "${last}" without settling`
    + `${record.contextLost ? ', after WebGL lost its context' : ''}.`;
}

/** A plain-text report of a record, for pasting into an issue. */
export function startupReportText(record: StartupRecord): string {
  const mib = (bytes?: number) => bytes === undefined ? '' : ` (${(bytes / 2 ** 20).toFixed(1)} MiB)`;
  const lines = (stages: readonly StartupStage[]) => stages.map(s => `  ${(s.at / 1000).toFixed(2)} s  ${s.stage}${mib(s.bytes)}`);
  const d = record.device;
  return [
    summarizeStartup(record),
    `Catalog: ${record.catalog}, started ${record.startedAt}`,
    `Device: ${d.tier} budget, devicePixelRatio ${d.devicePixelRatio}, rendered at ${d.renderPixelRatio ?? '?'}`
      + `${d.drawingBuffer ? `, buffer ${d.drawingBuffer[0]}×${d.drawingBuffer[1]}` : ''}`,
    `Context: ${d.context ? JSON.stringify(d.context) : 'not recorded'}`,
    `User agent: ${d.userAgent}`,
    `Globe maps resident at the end:${mib(record.residentMapBytes) || ' 0 MiB'}`,
    'Startup:',
    ...lines(record.stages),
    ...(record.later.length ? ['After settling:', ...lines(record.later)] : []),
  ].join('\n');
}

/** Start a record for a new catalog load, replacing the last one; returns its id. */
export function beginStartupRecord(catalog: string, device: StartupDevice): number {
  const id = ++nextId;
  if (!enabled) return id;
  current = {
    id, catalog, startedAt: new Date().toISOString(), device, stages: [], later: [],
    settled: false, contextLost: false, residentMapBytes: 0,
  };
  markStartupStage('load started');
  return id;
}

/**
 * Note a stage, written through at once so a kill right after it keeps it.
 * With `id`, ignored unless that load is still the current one.
 */
export function markStartupStage(stage: string, detail: { bytes?: number } = {}, id?: number): void {
  if (!enabled || !current || (id !== undefined && id !== current.id)) return;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
  const list = current.settled ? current.later : current.stages;
  list.push({
    stage,
    at: Math.round(performance.now()),
    ...(detail.bytes !== undefined && { bytes: detail.bytes }),
    ...(typeof memory?.usedJSHeapSize === 'number' && { jsHeapBytes: memory.usedJSHeapSize }),
  });
  if (list.length > MAX_STAGES) list.splice(1, list.length - MAX_STAGES);
  save();
}

/** Record a globe map coming or going, and keep the resident tally. */
export function noteGlobeMap(activity: { body: string; role: string; phase: string; width?: number; height?: number; bytes?: number; reason?: string }, id?: number): void {
  if (!enabled || !current || (id !== undefined && id !== current.id)) return;
  if (activity.phase === 'uploaded') current.residentMapBytes += activity.bytes ?? 0;
  if (activity.phase === 'released') current.residentMapBytes = Math.max(0, current.residentMapBytes - (activity.bytes ?? 0));
  const size = activity.width && activity.height ? ` ${activity.width}×${activity.height}` : '';
  markStartupStage(`${activity.body} ${activity.role}${size} ${activity.phase}${activity.reason ? `: ${activity.reason}` : ''}`,
    { bytes: activity.bytes }, id);
}

/** Record the renderer's pixel ratio, drawing buffer and WebGL context attributes. */
export function noteRenderContext(details: { renderPixelRatio: number; drawingBuffer: [number, number]; context?: Record<string, unknown> }, id?: number): void {
  if (!enabled || !current || (id !== undefined && id !== current.id)) return;
  current.device.renderPixelRatio = details.renderPixelRatio;
  current.device.drawingBuffer = details.drawingBuffer;
  if (details.context) current.device.context = details.context;
  save();
}

/** Watch a canvas for a lost WebGL context, the one signal a GPU kill gives. */
export function watchContextLoss(canvas: HTMLCanvasElement): void {
  if (!enabled) return;
  canvas.addEventListener('webglcontextlost', () => {
    if (!current) return;
    current.contextLost = true;
    markStartupStage('webgl context lost');
  });
}

/** The scene's assets arrived and it has drawn since: the load got through. */
export function markStartupSettled(id?: number): void {
  if (!enabled || !current || (id !== undefined && id !== current.id) || current.settled) return;
  markStartupStage('settled', {}, id);
  current.settled = true;
  save();
}

/** Whether recording is on for this page. */
export function startupDiagnosticsEnabled(): boolean {
  return enabled;
}
