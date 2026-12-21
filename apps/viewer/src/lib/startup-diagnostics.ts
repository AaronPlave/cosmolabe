/**
 * An opt-in record of how far a scene load got, kept across the reload a
 * phone's browser does when it kills the page for memory (#88).
 *
 * iOS Safari does not tell the page it was killed: the tab reloads and the
 * catalog picker comes back, with nothing in the console of the new page. This
 * writes each load stage to localStorage as it happens, so the page after the
 * reload can say which stage the last one reached, on which device budget, at
 * what pixel ratio, and whether WebGL lost its context first.
 *
 * Off unless `?diagnostics=startup` is in the URL; the opt-in is remembered in
 * the same storage so the page the browser reloads, which may have lost the
 * query, keeps recording. `?diagnostics=off` clears both. Bounded: one record,
 * at most `MAX_STAGES` stages, overwritten by each load.
 */

const KEY = 'cosmolabe:startup-diagnostics';
const OPT_IN_KEY = 'cosmolabe:startup-diagnostics:on';
const MAX_STAGES = 40;

export interface StartupStage {
  stage: string;
  /** Milliseconds since this page's navigation started. */
  at: number;
  /** Chrome's JS heap figure where the browser reports one; never on iOS. */
  jsHeapBytes?: number;
}

export interface StartupRecord {
  catalog: string;
  startedAt: string;
  device: { tier: string; devicePixelRatio: number; renderPixelRatio?: number; userAgent: string };
  stages: StartupStage[];
  /** True once the scene drew frames after its assets were ready. */
  settled: boolean;
  contextLost: boolean;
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

function save(): void {
  if (!current) return;
  try {
    storage()?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Quota or private mode: a lost breadcrumb is not worth failing a load for.
  }
}

/** The record the previous page left, if diagnostics are on. */
export function previousStartupRecord(): StartupRecord | null {
  if (!enabled) return null;
  try {
    const raw = storage()?.getItem(KEY);
    return raw ? JSON.parse(raw) as StartupRecord : null;
  } catch {
    return null;
  }
}

/**
 * Report the previous page's record once, at startup: to the console, and as
 * `window.__cosmolabeStartupDiagnostics` for Web Inspector.
 */
export function reportPreviousStartup(): void {
  const previous = previousStartupRecord();
  if (!previous || typeof window === 'undefined') return;
  (window as unknown as { __cosmolabeStartupDiagnostics?: StartupRecord }).__cosmolabeStartupDiagnostics = previous;
  const last = previous.stages.at(-1)?.stage ?? 'nothing';
  if (previous.settled) {
    console.info(`[Cosmolabe] Previous load of ${previous.catalog} settled.`, previous);
  } else {
    console.warn(`[Cosmolabe] Previous load of ${previous.catalog} ended after "${last}" without settling`
      + `${previous.contextLost ? ', after WebGL lost its context' : ''}.`, previous);
  }
}

/** Start a record for a new catalog load, replacing the last one. */
export function beginStartupRecord(catalog: string, device: StartupRecord['device']): void {
  if (!enabled) return;
  current = { catalog, startedAt: new Date().toISOString(), device, stages: [], settled: false, contextLost: false };
  markStartupStage('load started');
}

/** Note a stage, written through at once so a kill right after it keeps it. */
export function markStartupStage(stage: string): void {
  if (!enabled || !current) return;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
  current.stages.push({
    stage,
    at: Math.round(performance.now()),
    ...(typeof memory?.usedJSHeapSize === 'number' && { jsHeapBytes: memory.usedJSHeapSize }),
  });
  if (current.stages.length > MAX_STAGES) current.stages.splice(1, current.stages.length - MAX_STAGES);
  save();
}

/** Record the pixel ratio the renderer settled on. */
export function noteRenderPixelRatio(ratio: number): void {
  if (!enabled || !current) return;
  current.device.renderPixelRatio = ratio;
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

/** The scene drew frames after its assets: the load got through. */
export function markStartupSettled(): void {
  if (!enabled || !current) return;
  current.settled = true;
  markStartupStage('settled');
}

/** Whether recording is on for this page. */
export function startupDiagnosticsEnabled(): boolean {
  return enabled;
}
