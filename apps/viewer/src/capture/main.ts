/**
 * The page behind `scripts/capture.mjs` (issue #494, docs/capture.md). It
 * mounts the ordinary embedded workspace and offers calls, which the command
 * makes in order: `load` loads the scene; `place` sets the clock and the
 * camera; `settle` waits until everything the view needs has been drawn;
 * `draw` takes the picture (a detector camera) or reports the frame the
 * browser is about to show (a scene). A page that takes several pictures of
 * one scene calls `rest` after each and `reset` before the next. None of them
 * throws: a refusal says which exit code it is and what was missing.
 */
import {
  etFromDate, etToDate, isLineSensor, pinholeCameraProblems, resolveSyntheticPose, type AcquisitionCorrection,
  type PinholeCamera, type ResolvedExposurePose, type SyntheticPose,
} from '@cosmolabe/core';
import { ViewStateError, type ScriptCamera } from '@cosmolabe/control';
import { sensorCameraPose, type UniverseRenderer } from '@cosmolabe/three';
import type { CosmolabeViewer } from '../embed-api';
import { mountCosmolabe } from '../embed';
import { getLoadReport, getSpice, setInitialAssetTimeout, streamedEpochStatus } from '../lib/loader';
import { restoreView } from '../lib/view-link';
import { resolveEpoch } from '../lib/viewer-control';
import type { ViewerViewState } from '../lib/view-state-url';
import { etToUtcString, getRenderer, setTime } from '../lib/viewer-state.svelte';
import { differences, restoreScene, sceneState, type SceneState } from './scene-state';
import { drawnSources } from './drawn-sources';
import { bodyInView, sceneBodies, viewGaps, type GapKind, type ViewGap } from './view-readiness';

type Time = { utc: string } | { et: number };
type Pose = SyntheticPose | { source: 'sensor'; sensor: string };
/** Which scene: two pictures can share one when these are the same. */
export interface SceneChoice { catalogUrl: string; chrome: boolean; timeoutMs: number }
interface Common { timeoutMs: number }
export interface ScenePlan extends Common {
  mode: 'scene'; time: Time;
  view: { viewpoint: string } | ViewerViewState;
}
export interface InstrumentPlan extends Common {
  mode: 'instrument'; time: Time; target: string; camera: PinholeCamera; pose: Pose;
}
export type CapturePlan = ScenePlan | InstrumentPlan;

export type FailureCode = 'invalid-request' | 'unavailable' | 'timed-out' | 'draw-failed';
type Missing = Pick<ViewGap, 'name' | 'message'> & { kind: GapKind | 'catalog' | 'body' | 'viewpoint' | 'pose' | 'epoch' };
class CaptureFailure extends Error {
  constructor(readonly code: FailureCode, message: string, readonly missing: Missing[] = []) { super(message); }
}
type Outcome<T> = ({ ok: true } & T) | { ok: false; code: FailureCode; message: string; missing: Missing[] };

const progress = (text: string) => (globalThis as { captureProgress?: (text: string) => void }).captureProgress?.(text);
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const plain = ({ kind, name, message }: ViewGap): Missing => ({ kind, name, message });

async function attempt<T>(run: () => Promise<T> | T): Promise<Outcome<T>> {
  try {
    return { ok: true, ...await run() };
  } catch (err) {
    if (err instanceof CaptureFailure) return { ok: false, code: err.code, message: err.message, missing: err.missing };
    return { ok: false, code: 'draw-failed', message: err instanceof Error ? err.message : String(err), missing: [] };
  }
}

let viewer: CosmolabeViewer;
let plan: CapturePlan;
let et = NaN;
let surface: HTMLCanvasElement | null = null;
let accepted: ViewGap[] = [];
let loaded: SceneState;

function scene(): UniverseRenderer {
  const r = getRenderer();
  if (!r) throw new CaptureFailure('draw-failed', 'The scene is gone.');
  return r;
}

/** Kernels and trajectories decide where things are, so a scene that went on without one is refused. */
function refuseLoadProblems(): void {
  const { problems } = getLoadReport();
  if (!problems.length) return;
  throw new CaptureFailure('unavailable', `${problems.length === 1 ? 'A file' : `${problems.length} files`} the catalog places bodies with did not load.`,
    problems.map(p => ({ kind: 'kernels', name: p.url, message: p.message })));
}

/** Pause the clock at the requested epoch, waiting for a streamed scene's kernels there. */
async function seek(time: Time, deadline: number): Promise<void> {
  const asked = resolveEpoch('utc' in time ? { kind: 'calendar', text: time.utc } : { kind: 'et', et: time.et }, getSpice());
  if (asked === null) throw new CaptureFailure('invalid-request', `The time ${JSON.stringify(time)} cannot be read.`);
  et = asked;
  for (;;) {
    holdClock();
    const { timeController: tc } = scene();
    if (tc.requestedEt !== et) throw new CaptureFailure('unavailable', 'The scene cannot show the requested time.', [{ kind: 'epoch', name: String(et), message: `The clock stops at ET ${tc.requestedEt}.` }]);
    const status = streamedEpochStatus();
    if (status?.failed.length) {
      throw new CaptureFailure('unavailable', 'Kernels for the requested time could not be loaded.',
        status.failed.map(name => ({ kind: 'kernels', name, message: 'The kernel could not be loaded.' })));
    }
    if (!status?.pending.length && atEpoch()) break;
    if (performance.now() > deadline) {
      throw new CaptureFailure('timed-out', 'Kernels for the requested time were still loading.',
        (status?.pending ?? []).map(name => ({ kind: 'kernels', name, message: 'The kernel is still loading.' })));
    }
    await sleep(50);
  }
  scene().renderFrame();
}

function requireBody(name: string, kind: 'body' | 'pose' = 'body'): void {
  const u = scene().getContext().universe;
  if (!u.getBody(name) || !scene().getBodyMesh(name)) throw new CaptureFailure('unavailable', `The scene has no body named ${name}.`, [{ kind, name, message: 'Not in the catalog.' }]);
  const { position } = u.stateAvailability(name, et);
  if (!u.isPresentAt(name, et) || !position.available) {
    throw new CaptureFailure('unavailable', `${name} has no position at the requested time.`, [{ kind, name, message: position.message ?? 'Not in the scene at this time.' }]);
  }
}

async function prepareScene(p: ScenePlan): Promise<Record<string, unknown>> {
  const { control } = viewer;
  if ('viewpoint' in p.view) {
    const { viewpoint } = p.view;
    const known = control.listViewpoints();
    if (!known.includes(viewpoint)) {
      throw new CaptureFailure('unavailable', `The catalog has no viewpoint named ${JSON.stringify(viewpoint)}. It has: ${known.join(', ') || 'none'}.`,
        [{ kind: 'viewpoint', name: viewpoint, message: 'Not in the catalog.' }]);
    }
    if (!control.viewpoint(viewpoint)) {
      throw new CaptureFailure('unavailable', `The viewpoint ${JSON.stringify(viewpoint)} cannot be placed at the requested time.`,
        [{ kind: 'viewpoint', name: viewpoint, message: 'A body it refers to has no position then.' }]);
    }
    // A viewpoint with its own time moves the clock there. The request's time wins, as in a view link.
    await seek({ et }, performance.now() + p.timeoutMs);
  } else {
    try {
      await restoreView({ ...p.view, time: { kind: 'fixed', source: 'ET', et }, playback: { ...p.view.playback, playing: false } });
    } catch (err) {
      if (!(err instanceof ViewStateError)) throw err;
      throw new CaptureFailure('unavailable', err.message, [{ kind: 'viewpoint', name: 'view state', message: err.message }]);
    }
    control.setPlaying(false);
  }
  const r = scene();
  r.cameraController.cancelAnimation();
  for (const name of new Set([r.cameraController.originBody, r.cameraController.trackedBody, r.cameraController.lookAtBody].flatMap(b => b?.body.name ?? []))) {
    requireBody(name);
  }
  return {};
}

function prepareInstrument(p: InstrumentPlan): Record<string, unknown> {
  const r = scene();
  const { universe } = r.getContext();
  const problems = pinholeCameraProblems(p.camera);
  if (problems.length) throw new CaptureFailure('invalid-request', problems.join('; '));
  if (isLineSensor(p.camera.widthPx, p.camera.heightPx)) throw new CaptureFailure('invalid-request', 'Line sensors are not drawn.');
  requireBody(p.target);
  let pose: ResolvedExposurePose;
  let pointing: string;
  if (p.pose.source === 'sensor') {
    const sf = r.getSensorFrustum(p.pose.sensor);
    if (!sf) {
      throw new CaptureFailure('unavailable', `The catalog has no sensor named ${JSON.stringify(p.pose.sensor)}. It has: ${r.getSensorNames().join(', ') || 'none'}.`,
        [{ kind: 'pose', name: p.pose.sensor, message: 'Not in the catalog.' }]);
    }
    const found = sensorCameraPose(universe, sf, p.target, et);
    if (found.resolution.status !== 'resolved') throw new CaptureFailure('unavailable', found.resolution.message, [{ kind: 'pose', name: p.pose.sensor, message: found.resolution.reason }]);
    pose = found.resolution.pose;
    pointing = found.pointing === 'spice' ? 'SPICE attitude of the instrument frame' : 'supplied spacecraft attitude and the catalog mounting';
  } else {
    const found = resolveSyntheticPose(p.pose, p.target, et, universe, universe.spiceInstance);
    if (found.status !== 'resolved') throw new CaptureFailure('unavailable', found.message, [{ kind: 'pose', name: p.pose.source, message: found.reason }]);
    pose = found.pose;
    pointing = { explicit: 'stated in the request', spacecraft: 'stated spacecraft attitude and camera mounting', spice: 'SPICE attitude of the instrument frame' }[p.pose.source];
  }
  // Coordinates are 32-bit on the GPU, so the scene is centred where the camera looks.
  r.cameraController.setOriginBody(r.getBodyMesh(p.target)!);
  surface = document.createElement('canvas');
  surface.id = 'exposure';
  surface.style.width = `${p.camera.widthPx}px`;
  surface.style.height = `${p.camera.heightPx}px`;
  document.body.append(surface);
  r.setInstrumentViewSurface(surface);
  r.setFrozenInstrumentCamera({ camera: p.camera, et, target: p.target, axes: pose.axes, positionKm: pose.positionKm, cameraToTarget: pose.cameraToTarget });
  r.renderFrame();
  const info = r.getInstrumentViewInfo();
  if (info?.pointing !== 'acquisition' || info.renderError) {
    throw new CaptureFailure('unavailable', info?.pointingUnavailable ?? info?.renderError ?? 'The detector camera could not be placed.', [{ kind: 'pose', name: p.target, message: 'The camera was not placed.' }]);
  }
  const correction: AcquisitionCorrection = pose.correction;
  return { pose: { source: p.pose.source, pointing, target: p.target, frame: pose.frame, center: p.target,
    positionKm: pose.positionKm, cameraToFrame: pose.cameraToTarget, correction, targetEpochEt: pose.targetEpochEt } };
}

async function load({ catalogUrl, chrome, timeoutMs }: SceneChoice) {
  const started = performance.now();
  setInitialAssetTimeout(timeoutMs);
  const container = document.getElementById('viewer')!;
  progress('loading the catalog');
  viewer = await mountCosmolabe(container, chrome ? {} : { ui: {
    timeline: false, toolRail: false, analysisPanels: false, observationBrowser: false, catalogBrowser: false, homeScreen: false, shortcuts: false,
  } });
  if (!chrome) {
    // The tracking label and notices are not optional features of the workspace.
    const style = document.createElement('style');
    style.textContent = '[data-scene-occluder], .load-notice { display: none !important; }';
    container.shadowRoot!.append(style);
  }
  try {
    await viewer.loadCatalog(catalogUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CaptureFailure('unavailable', `The catalog could not be loaded: ${message}`, [{ kind: 'catalog', name: catalogUrl, message }]);
  }
  viewer.control.setPlaying(false);
  scene().setInstantFades(true);
  refuseLoadProblems();
  await document.fonts.ready;
  loaded = sceneState();
  return { loadMs: performance.now() - started, entry: getLoadReport().entry, catalogs: [...getLoadReport().catalogs] };
}

async function place(next: CapturePlan) {
  plan = next;
  // Only the frame `draw` makes is looked at.
  scene().setMainViewUnseen(true);
  progress('placing the clock and the camera');
  await seek(plan.time, performance.now() + plan.timeoutMs);
  // Trails are sampled around the epoch they were built at, which must be this one and not the clock's last.
  scene().resampleTrajectories();
  const placed = plan.mode === 'scene' ? await prepareScene(plan) : prepareInstrument(plan);
  scene().restartDetail();
  scene().restartTerrainShadows();
  return { et, utc: utcOf(et), ...placed };
}

/** SPICE's own conversion where a scene has it: the viewer's readout ignores the ±2 ms between TDB and TT. */
const utcOf = (t: number) => {
  const spice = getSpice();
  if (spice) try { return `${spice.et2utc(t, 'ISOC', 3)}Z`; } catch { /* no leap seconds loaded */ }
  // `Date` has no leap second: inside one, the conversion is already a second into the next day.
  const date = etToDate(t);
  if (Math.abs(etFromDate(date) - t - 1) < 1e-3) return new Date(date.getTime() - 1000).toISOString().replace(':59.', ':60.');
  return `${etToUtcString(t, true).replace(' UTC', '').replace(' ', 'T')}Z`;
};

/** Hold the clock where the request put it, whatever has moved it since. */
function holdClock(): void {
  const tc = scene().timeController;
  if (tc.playing) tc.pause();
  if (tc.requestedEt !== et) setTime(et);
}

/** Shown and asked for alike: while a streamed scene loads kernels it still shows the previous epoch. */
function atEpoch(): boolean {
  const tc = scene().timeController;
  return tc.et === et && tc.requestedEt === et;
}

/** The longest cross-fade between tiles, highlights and grid lines, with a margin: the last tile to arrive must have replaced the coarser one. */
const FADES_MS = 350;
/** How long place names may take after everything else. */
const NAMES_MS = 5000;

/**
 * Wait for the frames that are queued, and say how long that took. A machine
 * that draws slowly otherwise queues frames faster than it draws them, and
 * both the picture and every step of a download wait behind them.
 */
function finishDrawing(): number {
  const gl = scene().renderer.getContext();
  const started = performance.now();
  // Reading a pixel waits for the drawing; `finish` alone may not.
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  return performance.now() - started;
}
/** A pause between slow frames in which several downloads can arrive and be decoded. */
const LOAD_MS = 150;
async function letLoad() {
  scene().stop();
  await sleep(LOAD_MS);
  scene().start({ play: false });
}

/**
 * Wait until nothing in view is still loading. Gaps of an `allow`ed kind are
 * accepted once they have failed for good, or at the deadline.
 */
async function settle(allow: GapKind[], budgetMs: number) {
  const started = performance.now();
  const deadline = started + budgetMs;
  const since = new Map<string, number>();
  let quietFrames = 0, quietSince = 0, completeSince = 0, restarted = false, said = '';
  for (;;) {
    holdClock();
    await frame();
    const drawMs = finishDrawing();
    const now = performance.now();
    const gaps = viewGaps(scene(), plan.mode);
    for (const g of [...since.keys()]) if (!gaps.some(x => `${x.kind}:${x.name}` === g)) since.delete(g);
    const lasting = gaps.filter(g => {
      const key = `${g.kind}:${g.name}`;
      if (g.settledAfterMs === null) { since.delete(key); return false; }
      if (!since.has(key)) since.set(key, now);
      return now - since.get(key)! >= g.settledAfterMs;
    });
    const refused = lasting.filter(g => !allow.includes(g.kind));
    if (refused.length) throw new CaptureFailure('unavailable', `Something the view needs is missing: ${refused[0].message}`, refused.map(plain));
    const waiting = gaps.filter(g => !lasting.includes(g));
    if (!waiting.length) {
      // Names answered for an earlier picture, or on ground still loading, are asked again.
      if (!completeSince) { completeSince = now; scene().placeNames.restart(); }
      // Shadows are built on the finished ground, for this view alone: they would otherwise keep where an earlier view put them.
      if (!restarted) { restarted = true; scene().restartTerrainShadows(); quietFrames = 0; continue; }
      if (!scene().terrainShadowsSettled(plan.mode === 'instrument') && now < deadline) { quietFrames = 0; continue; }
      // Place names are put on the finished ground, a few milliseconds of queries per frame.
      if (plan.mode === 'scene' && !scene().placeNames.settled && now - completeSince < NAMES_MS) { quietFrames = 0; continue; }
      if (!quietFrames++) quietSince = now;
      if (quietFrames >= 2 && now - quietSince >= FADES_MS) { accepted = lasting; break; }
      continue;
    }
    quietFrames = completeSince = 0;
    if (now >= deadline) {
      const blocking = waiting.filter(g => !allow.includes(g.kind));
      if (blocking.length) throw new CaptureFailure('timed-out', `The view was not complete in time: ${blocking[0].message}`, blocking.map(plain));
      accepted = gaps;
      break;
    }
    const text = `waiting for ${[...new Set(waiting.map(g => `${g.kind} (${g.name})`))].slice(0, 4).join(', ')}`;
    if (text !== said) progress(said = text);
    if (drawMs > 50) await letLoad();
  }
  return { settleMs: performance.now() - started, missing: accepted.map(plain) };
}

/** What is still missing now, for a command that has run out of time. */
const status = () => ({ missing: getRenderer() && plan ? viewGaps(scene(), plan.mode).map(plain) : [] });

function graphics() {
  const gl = scene().renderer.getContext();
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return { renderer: String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    vendor: String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR)), version: String(gl.getParameter(gl.VERSION)) };
}

function limitations(): string[] {
  const r = scene();
  const { universe } = r.getContext();
  const out: string[] = [];
  const lost = sceneBodies(r).map(b => b.body.name).filter(n => universe.isPresentAt(n, et) && !universe.stateAvailability(n, et).position.available);
  if (lost.length) out.push(`Not drawn, no position at this time: ${lost.join(', ')}.`);
  const coarse = sceneBodies(r).filter(b => b.hasTerrain && b.surfaceTransitionState === 'streamed' && bodyInView(r, b) && b.terrainViewCoverage?.sourceLimited).map(b => b.body.name);
  if (coarse.length) out.push(`The view is closer than the finest surface data of ${coarse.join(', ')}.`);
  if (plan.mode === 'scene' && !r.placeNames.settled) out.push('Place names took too long to place: some may be missing.');
  if (plan.mode === 'instrument') {
    const shadows = sceneBodies(r).filter(b => bodyInView(r, b)).flatMap(b => r.terrainShadowViews(b.body.name)
      .filter(v => v.view === 'instrument' && (v.state === 'partial' || v.state === 'source-limited')).map(() => b.body.name));
    if (shadows.length) out.push(`Terrain shadows on ${shadows.join(', ')} are incomplete or too coarse here.`);
  }
  return out;
}

async function draw() {
  const r = scene();
  const started = performance.now();
  holdClock();
  r.setMainViewUnseen(false);
  r.renderFrame();
  if (!atEpoch()) throw new CaptureFailure('draw-failed', 'The clock is not at the requested time.');
  if (r.renderer.getContext().isContextLost()) throw new CaptureFailure('draw-failed', 'The graphics context was lost.');
  const lapsed = viewGaps(r, plan.mode).filter(g => !accepted.some(a => a.kind === g.kind && a.name === g.name));
  if (lapsed.length) throw new CaptureFailure('draw-failed', `The view changed while it was drawn: ${lapsed[0].message}`, lapsed.map(plain));
  let png: string | null = null;
  let camera: Record<string, unknown> | null = null;
  if (plan.mode === 'instrument') {
    const { widthPx, heightPx } = plan.camera;
    const info = r.getInstrumentViewInfo();
    if (!info?.fresh || info.pointing !== 'acquisition') throw new CaptureFailure('draw-failed', info?.pointingUnavailable ?? info?.renderError ?? 'The exposure was not drawn.');
    const buffer = r.renderer.domElement;
    if (buffer.width !== widthPx || buffer.height !== heightPx || surface!.width !== widthPx || surface!.height !== heightPx) {
      throw new CaptureFailure('draw-failed', `The browser drew ${buffer.width} × ${buffer.height}, not the ${widthPx} × ${heightPx} detector.`);
    }
    png = surface!.toDataURL('image/png').split(',')[1];
  } else {
    const c: ScriptCamera = viewer.control.getCamera();
    camera = { frame: 'ECLIPJ2000', origin: viewer.control.getCameraReference(), positionKm: c.position, targetKm: c.target, up: c.up, fovDeg: c.fov,
      tracked: viewer.control.getTracked() };
  }
  return { et: r.timeController.et, utc: utcOf(r.timeController.et), drawMs: performance.now() - started, png, camera,
    exposure: r.getSolarExposureMetadata(plan.mode === 'instrument' ? 'instrument' : 'main'), graphics: graphics(), limitations: limitations(),
    sources: drawnSources(r, plan.mode) };
}

interface PictureSize { widthPx: number; heightPx: number }

/** Stop drawing until the next picture: an idle page would otherwise keep a processor busy. */
function rest() {
  scene().stop();
  return {};
}

/**
 * Put back everything a request can change, as it was when the scene had
 * loaded. `differs` names what could not be put back: such a scene must not be
 * used again.
 */
async function reset(size: PictureSize, timeoutMs: number) {
  const r = scene();
  const deadline = performance.now() + timeoutMs;
  if (surface) {
    r.setFrozenInstrumentCamera(null);
    r.setInstrumentViewSurface(null);
    surface.remove();
    surface = null;
  }
  accepted = [];
  r.start({ play: false });
  // The window has just been resized, and the viewer follows it a frame or two later.
  const { domElement } = r.renderer;
  while (domElement.width !== size.widthPx || domElement.height !== size.heightPx) {
    if (performance.now() > deadline) throw new CaptureFailure('timed-out', 'The viewer did not take the size of the picture.');
    await frame();
  }
  // A streamed scene would load the kernels of the loaded epoch only for the
  // request to leave it again: every request states its time, and `place`
  // samples the trails there.
  const streamed = streamedEpochStatus() !== null;
  if (!streamed) await seek({ et: loaded.et }, deadline);
  restoreScene(loaded);
  // Before the next frame, which keeps the camera out of terrain that had not arrived when the scene was read.
  const now = sceneState();
  r.renderFrame();
  return { differs: differences(loaded, streamed ? { ...now, et: loaded.et } : now) };
}

const api = {
  load: (choice: SceneChoice) => attempt(() => load(choice)),
  place: (next: CapturePlan) => attempt(() => place(next)),
  settle: (allow: GapKind[], budgetMs: number) => attempt(() => settle(allow, budgetMs)),
  draw: () => attempt(draw),
  rest: () => attempt(rest),
  reset: (size: PictureSize, timeoutMs: number) => attempt(() => reset(size, timeoutMs)),
  status,
  /** The mounted workspace, for tests that move the clock behind the capture's back. */
  viewer: () => viewer,
};
export type CaptureApi = typeof api;
(globalThis as unknown as { cosmolabeCapture: CaptureApi }).cosmolabeCapture = api;

