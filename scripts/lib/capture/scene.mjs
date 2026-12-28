/** A scene loaded in a page of its own, and the pictures taken of it (docs/capture.md). */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripAddresses } from './addresses.mjs';
import { asFailure, CaptureError } from './failure.mjs';
import { pngSize, sha256, writeOutput } from './output.mjs';
import { Provenance } from './provenance.mjs';
import { isUrl, pinholeOf, ROOT } from './request.mjs';
import { startCaptureServer } from './server.mjs';

const PAGE_DIR = join(ROOT, 'apps/viewer/dist-capture');
/** How long closing a page may take before the browser is given up with it. */
const CLOSE_MS = 5000;
const SYNTHETIC = [
  'Synthetic and geometric: a drawing of the scene, not a photograph.',
  'No radiometry: brightness is a display value, not a calibrated one.',
  'No noise, detector electronics, optics blur or smear.',
  'Drawn with the Instrument View: the Sun’s disc and glare are missing (#194).',
];
const SCENE = ['Drawn for display: brightness is not calibrated.'];
const ANY = ['Other graphics hardware will not match pixel for pixel.'];
const CORRECTIONS = {
  NONE: 'Geometric positions at the exposure; no light time or aberration.',
  LT: 'Light time from the target only. Other bodies are drawn where they were at the exposure.',
  'LT+S': 'Light time and stellar aberration of the target only, as one rigid placement. Other bodies are drawn where they were at the exposure.',
};

export function viewerBuild() {
  try { return JSON.parse(readFileSync(join(PAGE_DIR, 'build.json'), 'utf8')); } catch {
    throw new CaptureError('draw-failed', 'The capture page is not built. Run: npm run build:capture');
  }
}
export function headCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

const pictureSize = request => { const { widthPx, heightPx } = request.mode === 'scene' ? request.image : request.camera; return { widthPx, heightPx }; };

/**
 * What decides which scene a request is drawn in: its catalog, as an address or a real path, and the panels.
 * @param {string} base directory a relative catalog path starts from
 */
export function sceneChoice(request, base) {
  const chrome = request.mode === 'scene' && request.image.chrome;
  if (isUrl(request.catalog)) return { catalog: request.catalog, remote: true, chrome };
  const path = resolve(base, request.catalog);
  if (!(existsSync(path) && statSync(path).isFile())) {
    throw new CaptureError('unavailable', `There is no catalog at ${request.catalog}.`, [{ kind: 'catalog', name: request.catalog, message: 'No such file.' }]);
  }
  return { catalog: realpathSync(path), remote: false, chrome };
}

/** What the browser asked other hosts for: every address, with whether it was read, and the SHA-256 of each JSON, for the record of what was drawn. */
function watchRemote(page, server) {
  const hashes = new Map(), failed = new Map(), read = new Map();
  const reading = new Set();
  /** The address asked for, whatever it was redirected to. */
  const firstOf = request => { while (request.redirectedFrom()) request = request.redirectedFrom(); return request.url(); };
  const elsewhere = url => /^https?:/.test(url) && !url.startsWith(server.origin);
  const lost = request => { if (!read.get(firstOf(request))) read.delete(firstOf(request)); };
  page.on('request', request => { if (elsewhere(request.url()) && !read.has(firstOf(request))) read.set(firstOf(request), false); });
  page.on('response', response => {
    const url = response.url();
    if (!elsewhere(url)) return;
    if (response.status() >= 400) {
      lost(response.request());
      return void failed.set(url, `The server answered ${response.status()}.`);
    }
    if (response.status() >= 300) return;
    const first = firstOf(response.request());
    read.set(first, true);
    if (response.request().resourceType() === 'fetch' && /json/.test(`${response.headers()['content-type']} ${url}`)) {
      const job = response.body().then(body => hashes.set(first, sha256(body)), () => {}).finally(() => reading.delete(job));
      reading.add(job);
    }
  });
  page.on('requestfailed', request => {
    lost(request);
    const reason = request.failure()?.errorText;
    if (reason !== 'net::ERR_ABORTED' && !request.url().startsWith(server.origin)) failed.set(request.url(), reason ?? 'The request failed.');
  });
  return { failed, read, hashOf: async url => { await Promise.all(reading); return hashes.get(url) ?? null; } };
}

/** One loaded catalog. Its server, records and browser cache are its own, so the next scene inherits nothing. */
export class Scene {
  pictures = 0;
  loadMs = 0;
  /** Set once the scene must not be used again, with the reason. */
  spent = null;
  #server;
  #page;
  #watch;
  #placedCatalogs;
  #failedAtLoad = 0;
  #provenance;
  /** What the page can say of whether a picture used it, as of the last one. */
  #told = [];
  /** The context being opened, or open: an interrupted start must not leave it behind. */
  #opening;
  #log = () => {};
  #turn;

  /** @param {ReturnType<typeof sceneChoice>} choice @param {object} build the capture page's own build record */
  constructor(choice, build) {
    this.choice = choice;
    this.build = build;
  }

  /** Follow one turn: where progress goes, and whom to tell when the page dies. */
  attach(turn, write) {
    this.#turn = turn;
    this.#log = text => write(stripAddresses(text, this.#server));
  }

  async load(browser, request) {
    const turn = this.#turn;
    const { catalog, remote, chrome } = this.choice;
    this.#server = await startCaptureServer({ pageDir: PAGE_DIR, catalogPath: remote ? undefined : catalog });
    const { widthPx, heightPx } = pictureSize(request);
    this.browser = await turn.until(browser());
    this.#opening = this.browser.newContext({ viewport: { width: widthPx, height: heightPx }, deviceScaleFactor: 1, colorScheme: 'dark', serviceWorkers: 'block' });
    const context = await turn.until(this.#opening);
    const page = this.#page = await turn.until(context.newPage());
    page.on('crash', () => {
      this.spent = 'its page crashed';
      this.#turn?.fail(new CaptureError('draw-failed', 'The browser page crashed.'));
    });
    page.on('pageerror', err => this.#log(`page error: ${err.message}`));
    page.on('console', message => {
      if (['warning', 'error'].includes(message.type()) && !message.text().startsWith('[.WebGL')) this.#log(`page: ${message.text().split('\n')[0]}`);
    });
    this.#watch = watchRemote(page, this.#server);
    await turn.until(page.exposeFunction('captureProgress', text => this.#log(text)));
    await turn.until(page.goto(this.#server.pageUrl, { waitUntil: 'load', timeout: 0 }));
    const { loadMs, entry, catalogs } = await this.#call('load', { catalogUrl: remote ? catalog : this.#server.catalogUrl, chrome, timeoutMs: turn.pageBudgetMs() });
    this.loadMs = loadMs;
    this.loadedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    this.#placedCatalogs = { entry, catalogs };
    this.#failedAtLoad = this.#watch.failed.size;
    const named = new Set(catalogs.map(url => this.#server.placeOf(url)));
    this.#provenance = new Provenance(() => this.#server.sources(this.#watch.read), place => named.has(place));
  }

  async #call(name, ...args) {
    const result = await this.#turn.until(this.#page.evaluate(([method, values]) => globalThis.cosmolabeCapture[method](...values), [name, args]));
    if (!result.ok) throw new CaptureError(result.code, result.message, result.missing);
    return result;
  }

  /** Whether a catalog file on this machine is no longer what this scene was loaded from. */
  catalogChanged() {
    return this.#server.changedSince(this.#placedCatalogs.catalogs);
  }

  /** Start a picture. False when it could not be told which of the files read for earlier ones it was made from. */
  begin() { return this.#provenance.begin(this.#told); }

  /** Put the scene back to how it was after loading. Returns the names of what could not be. */
  async reset(request) {
    this.#log('putting the scene back');
    const size = pictureSize(request);
    await this.#turn.until(this.#page.setViewportSize({ width: size.widthPx, height: size.heightPx }));
    return (await this.#call('reset', size, this.#turn.pageBudgetMs())).differs;
  }

  /**
   * Draw one request and write its files.
   * @param {{ paths: { image: string, sidecar: string }, overwrite: boolean, loadMs: number, session?: object, onPage?: (page: import('playwright').Page) => unknown }} options
   *   `onPage` lets a test act between the last asset and the picture.
   */
  async take(request, { paths, overwrite, loadMs, session, onPage }) {
    const turn = this.#turn, server = this.#server;
    const isScene = request.mode === 'scene';
    const plan = isScene
      ? { mode: 'scene', time: request.time, view: request.view }
      : { mode: 'instrument', time: request.exposure, target: request.target, camera: pinholeOf(request.camera), pose: request.pose };
    this.pictures++;
    const placed = await this.#call('place', { ...plan, timeoutMs: turn.pageBudgetMs() });
    const settled = await this.#call('settle', request.allowMissing, turn.pageBudgetMs());
    await turn.until(onPage?.(this.#page));
    this.#log('drawing');
    const drawing = performance.now();
    const drawn = await this.#call('draw');
    this.#told = drawn.sources.map(s => ({ ...s, address: server.placeOf(s.address) }));
    const png = drawn.png ? Buffer.from(drawn.png, 'base64') : await turn.until(this.#page.screenshot({ type: 'png', timeout: 0 }));
    const drawMs = performance.now() - drawing;
    const { widthPx, heightPx } = pictureSize(request);
    const size = pngSize(png);
    if (size.widthPx !== widthPx || size.heightPx !== heightPx) {
      throw new CaptureError('draw-failed', `The picture is ${size.widthPx} × ${size.heightPx}, not ${widthPx} × ${heightPx}.`);
    }

    const describe = async url => {
      const path = server.pathOf(url);
      if (path) return { path, ...server.hashes.get(path) ?? { sha256: null, effectiveSha256: null } };
      // Only this command's own server rewrites catalogs.
      const hash = await turn.until(this.#watch.hashOf(url));
      return { path: url, sha256: hash, effectiveSha256: hash };
    };
    const { entry: entryUrl, catalogs: urls } = this.#placedCatalogs;
    const catalogs = await Promise.all(urls.map(describe));
    const entry = catalogs[urls.indexOf(entryUrl)];
    if (!entry) throw new CaptureError('draw-failed', 'The viewer did not say which catalog it loaded.');
    const { data, earlierData } = this.#provenance.end(this.#told);
    const sidecar = stripAddresses({
      version: 1,
      status: settled.missing.length ? 'degraded' : 'complete',
      ...(settled.missing.length ? { missing: settled.missing } : {}),
      kind: isScene ? 'scene' : 'synthetic-instrument',
      ...(request.ids ? { ids: request.ids } : {}),
      image: { file: paths.image.split(/[\\/]/).at(-1), ...size, sha256: sha256(png) },
      epoch: { requested: isScene ? request.time : request.exposure, actual: { et: drawn.et, utc: drawn.utc } },
      ...(isScene ? { camera: drawn.camera } : { pose: { ...placed.pose, axes: '+X image right, +Y image down, +Z out of the lens; scalar-first quaternions' }, camera: plan.camera }),
      catalog: { ...entry, files: catalogs },
      data,
      viewer: this.build,
      display: { exposure: drawn.exposure },
      browser: { name: 'chromium', version: this.browser.version(), graphics: drawn.graphics },
      timingsMs: { load: Math.round(loadMs), settle: Math.round(settled.settleMs), draw: Math.round(drawMs), total: Math.round(turn.elapsedMs()) },
      limitations: [...(isScene ? SCENE : [...SYNTHETIC, CORRECTIONS[placed.pose.correction]]), ...drawn.limitations, ...ANY],
      request,
      ...(session ? { session: { ...session, earlierData } } : {}),
    }, server);
    turn.signal.throwIfAborted();
    // Finished pictures are kept, so nothing may interrupt between the two files.
    turn.stopTimer();
    await writeOutput(paths, png, sidecar, { overwrite, signal: turn.signal });
    // What another host failed to send stays missing in this page, though it might come if asked again.
    // A file that is not on this machine is as missing for a new page.
    if (this.#watch.failed.size > this.#failedAtLoad) this.spent = 'a file failed to load';
    return { ...sidecar, image: { ...sidecar.image, path: paths.image }, sidecar: paths.sidecar };
  }

  /** Stop drawing until the next picture. */
  rest() { return this.#call('rest'); }

  /** The failure as a `CaptureError`, with what the page still waited for and the files that were not served. */
  async explain(err) {
    const failure = asFailure(err);
    if (failure.code === 'timed-out' && !failure.missing.length && this.#page) {
      const status = this.#page.evaluate(() => globalThis.cosmolabeCapture.status()).catch(() => null);
      failure.missing = (await Promise.race([status, new Promise(done => setTimeout(done, 1000))]))?.missing ?? [];
    }
    // Files that were not served explain a missing asset, not a misspelt viewpoint.
    if (failure.code === 'unavailable' && failure.missing.some(m => !['viewpoint', 'body', 'pose'].includes(m.kind)) || failure.code === 'timed-out') {
      const files = [...this.#server?.missing ?? [], ...this.#watch?.failed ?? []].slice(0, 20);
      failure.missing = [...failure.missing, ...files.map(([name, message]) => ({ kind: 'file', name, message }))];
    }
    failure.message = stripAddresses(failure.message, this.#server);
    failure.missing = stripAddresses(failure.missing, this.#server);
    return failure;
  }

  /**
   * Close the page and everything it held, also when it is still being opened.
   * False when that did not end: the browser must then be closed with it.
   */
  async close() {
    const closing = this.#opening?.then(context => context.close().then(() => true, () => false), () => true) ?? true;
    let timer;
    const closed = await Promise.race([closing, new Promise(done => { timer = setTimeout(done, CLOSE_MS, false); })]);
    clearTimeout(timer);
    await this.#server?.close();
    return closed;
  }
}
