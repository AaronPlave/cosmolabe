/**
 * Pictures taken one after another in one browser, reusing the loaded scene
 * where that cannot change the picture (docs/capture.md). The one-shot command
 * is a session of one picture.
 */
import { browserMemory, openBrowser } from './browser.mjs';
import { asFailure, CaptureError } from './failure.mjs';
import { checkOutput, outputPaths } from './output.mjs';
import { headCommit, Scene, sceneChoice, viewerBuild } from './scene.mjs';
import { startTurn } from './turn.mjs';

/** Pictures and browser memory a scene is reloaded after. */
export const LIMITS = { pictures: 200, memoryBytes: 4e9 };

/** How long a scene may take to come to rest after a picture before it is given up. */
const REST_MS = 20_000;
const TOO_MUCH_MEMORY = 'the browser holds too much memory';

/** The work, unless the browser closes first: it may then leave a question unanswered for ever. `limitMs` bounds it as well. */
async function whileOpen(browser, work, limitMs) {
  let giveUp, timer;
  const lost = new Promise((_, fail) => { giveUp = () => fail(new Error('the browser does not answer')); });
  if (limitMs) timer = setTimeout(giveUp, limitMs);
  browser.once('disconnected', giveUp);
  if (!browser.isConnected()) giveUp();
  try { return await Promise.race([lost, work()]); } finally {
    clearTimeout(timer);
    browser.off('disconnected', giveUp);
  }
}

/** Shared searches, profiles and measurements leave results behind in the viewer. */
const carriesAnalysis = request => request.mode === 'scene' && ['events', 'profiles', 'measurements'].some(k => request.view[k] !== undefined);

export class CaptureSession {
  sequence = 0;
  scene = null;
  /** The browser's memory after the last picture, in bytes. */
  memoryBytes = null;
  #launching = null;
  #turn = null;
  /** While the loaded scene is made ready: a browser that dies then costs a reload, not the picture. */
  #reusing = false;
  #saidBuild = false;
  /** What is still being done after the last picture; the next one waits for it. */
  #afterwards = null;

  /** @param {{ mode?: 'batch' | 'service', limits?: typeof LIMITS }} [options] `mode` goes into each picture's JSON; without one, nothing is kept or recorded. */
  constructor({ mode, limits = LIMITS } = {}) {
    this.mode = mode;
    this.limits = limits;
  }

  /**
   * @param {object} request a validated request
   * @param {{ out: string, overwrite: boolean, fresh?: boolean, base?: string, signal: AbortSignal, log: (text: string) => void, onPage?: Function }} options
   *   `signal` aborts with a `CaptureError` as its reason; `base` is where a relative catalog path starts.
   */
  async take(request, { out, overwrite, fresh = false, base = process.cwd(), signal, log, onPage }) {
    const turn = this.#turn = startTurn(request.timeoutS, signal);
    const sequence = ++this.sequence;
    // A request refused before the scene is touched says nothing about the scene.
    let touched = false;
    try {
      const paths = outputPaths(out);
      checkOutput(paths, overwrite);
      const choice = sceneChoice(request, base);
      const build = viewerBuild();
      if (!this.#saidBuild && build.commit !== headCommit()) log('the built viewer is from another commit; run npm run build:capture to refresh it');
      this.#saidBuild = true;
      touched = true;
      const reused = await this.#reuse(request, choice, build, fresh, turn, log);
      if (!reused) {
        await this.#load(request, choice, build, turn, log);
        this.scene.begin();
      }
      const { scene } = this;
      const session = this.mode && { mode: this.mode, sequence, scene: reused ? 'reused' : 'loaded', sceneLoadedAt: scene.loadedAt };
      const result = await scene.take(request, { paths, overwrite, loadMs: reused ? 0 : scene.loadMs, session, onPage });
      if (this.mode) this.#afterwards = this.#afterPicture(request);
      return result;
    } catch (err) {
      const cause = turn.signal.aborted ? turn.signal.reason : err;
      if (!touched || !this.scene) throw asFailure(cause);
      const failure = await this.scene.explain(cause);
      await this.#drop();
      throw failure;
    } finally {
      this.#turn = null;
      turn.end();
    }
  }

  /** Whether the loaded scene was made ready for this request. */
  async #reuse(request, choice, build, fresh, turn, log) {
    const { scene } = this;
    if (!scene) return false;
    await turn.until(this.#afterwards);
    scene.attach(turn, log);
    let reason = await this.#reloadReason(choice, build, fresh);
    if (!reason) {
      this.#reusing = true;
      try {
        const kept = await whileOpen(scene.browser, () => scene.reset(request));
        if (!kept.length) return true;
        reason = `it kept something of the last picture (${kept.join(', ')})`;
      } catch (err) {
        turn.signal.throwIfAborted();
        reason = `it could not be put back: ${err.message}`;
      } finally { this.#reusing = false; }
    }
    log(`loading the scene again: ${reason}`);
    if (reason === TOO_MUCH_MEMORY) await this.close();
    else await this.#drop();
    turn.signal.throwIfAborted();
    return false;
  }

  async #reloadReason(choice, build, fresh) {
    const { scene } = this;
    if (choice.catalog !== scene.choice.catalog) return 'another catalog';
    if (choice.chrome !== scene.choice.chrome) return 'with or without panels';
    if (fresh) return 'asked for';
    if (scene.spent) return scene.spent;
    if (scene.pictures >= this.limits.pictures) return `${scene.pictures} pictures`;
    if (this.memoryBytes > this.limits.memoryBytes) return TOO_MUCH_MEMORY;
    if (JSON.stringify(build) !== JSON.stringify(scene.build)) return 'the viewer was built again';
    if (await scene.catalogChanged()) return 'its catalog has changed';
    return scene.begin() ? null : 'it could not be told whether this picture uses what the last ones read';
  }

  async #load(request, choice, build, turn, log) {
    this.scene = new Scene(choice, build);
    this.scene.attach(turn, log);
    await this.scene.load(() => {
      if (!this.#launching) log('starting the browser');
      return this.#browser();
    }, request);
  }

  #browser() {
    if (this.#launching) return this.#launching;
    const launching = this.#launching = openBrowser().then(browser => {
      browser.on('disconnected', () => {
        if (this.#launching !== launching) return;
        this.#launching = null;
        if (this.scene) this.scene.spent = 'the browser closed';
        if (!this.#reusing) this.#turn?.fail(new CaptureError('draw-failed', 'The browser closed unexpectedly.'));
      });
      return browser;
    });
    launching.catch(() => { if (this.#launching === launching) this.#launching = null; });
    return launching;
  }

  /** The picture is written; nothing here may lose it. */
  async #afterPicture(request) {
    const { scene } = this;
    if (carriesAnalysis(request)) scene.spent = 'the last request carried searches, profiles or measurements';
    try {
      this.memoryBytes = await whileOpen(scene.browser, async () => { await scene.rest(); return browserMemory(scene.browser); }, REST_MS);
    } catch { scene.spent ??= 'it stopped answering'; }
  }

  async #drop() {
    const { scene } = this;
    this.scene = null;
    // A page that does not close is stuck in its drawing, which only ends with the browser.
    if (scene && !await scene.close()) await this.close();
  }

  /** Close the scene and the browser. The next picture starts new ones. */
  async close() {
    const { scene } = this;
    const launching = this.#launching;
    this.scene = null;
    this.#launching = null;
    this.memoryBytes = null;
    await launching?.then(b => b.close()).catch(() => {});
    await scene?.close();
  }
}
