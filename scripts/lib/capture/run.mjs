/** One capture, from a checked request to a picture and its JSON (docs/capture.md). */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from '../viewer-browser.mjs';
import { CaptureError } from './failure.mjs';
import { checkOutput, outputPaths, pngSize, sha256, writeOutput } from './output.mjs';
import { isUrl, pinholeOf, ROOT } from './request.mjs';
import { startCaptureServer } from './server.mjs';

const PAGE_DIR = join(ROOT, 'apps/viewer/dist-capture');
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

/** Addresses without user names, query strings or fragments: those can hold signed links and tokens. */
export function stripAddresses(value, server) {
  if (typeof value === 'string') {
    const local = server ? value.replaceAll(`${server.origin}/${server.token}/files/`, '').replaceAll(`${server.origin}/${server.token}/`, '') : value;
    return local
      .replace(/\b([a-z][a-z\d+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s?#"'<>]*)(?:[?#][^\s"'<>]*)?/gi, '$1$2')
      .replace(/([\w%~)\]-]\.\w{1,8})\?[^\s"'<>]*/g, '$1');
  }
  if (Array.isArray(value)) return value.map(v => stripAddresses(v, server));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripAddresses(v, server)]));
  return value;
}

function viewerBuild() {
  try { return JSON.parse(readFileSync(join(PAGE_DIR, 'build.json'), 'utf8')); } catch {
    throw new CaptureError('draw-failed', 'The capture page is not built. Run: npm run build:capture');
  }
}
function headCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** What the browser read from other hosts: every address, and the SHA-256 of each JSON, for the record of what was drawn. */
function watchRemote(page, server) {
  const hashes = new Map(), failed = new Map(), read = new Set();
  const reading = new Set();
  page.on('response', response => {
    const url = response.url();
    if (url.startsWith(server.origin) || !/^https?:/.test(url)) return;
    if (response.status() >= 400) return void failed.set(url, `The server answered ${response.status()}.`);
    if (response.status() >= 300) return;
    let first = response.request();
    while (first.redirectedFrom()) first = first.redirectedFrom();
    read.add(first.url());
    if (response.request().resourceType() === 'fetch' && /json/.test(`${response.headers()['content-type']} ${url}`)) {
      const job = response.body().then(body => hashes.set(first.url(), sha256(body)), () => {}).finally(() => reading.delete(job));
      reading.add(job);
    }
  });
  page.on('requestfailed', request => {
    const reason = request.failure()?.errorText;
    if (reason !== 'net::ERR_ABORTED' && !request.url().startsWith(server.origin)) failed.set(request.url(), reason ?? 'The request failed.');
  });
  return { failed, read, hashOf: async url => { await Promise.all(reading); return hashes.get(url) ?? null; } };
}

/**
 * @param {object} request a validated request
 * @param {{ out: string, overwrite: boolean, signal: AbortSignal, log: (text: string) => void, onPage?: (page: import('playwright').Page) => unknown }} options
 *   `signal` aborts with a `CaptureError` as its reason; `onPage` lets a test act between the last asset and the picture.
 */
export async function capture(request, { out, overwrite, signal, log: write, onPage }) {
  const started = performance.now();
  const paths = outputPaths(out);
  checkOutput(paths, overwrite);
  const remote = isUrl(request.catalog);
  const catalogPath = remote ? undefined : resolve(request.catalog);
  if (!remote && !(existsSync(catalogPath) && statSync(catalogPath).isFile())) {
    throw new CaptureError('unavailable', `There is no catalog at ${request.catalog}.`, [{ kind: 'catalog', name: request.catalog, message: 'No such file.' }]);
  }
  let server, launching, page, watch;
  const log = text => write(stripAddresses(text, server));
  const build = viewerBuild();
  if (build.commit !== headCommit()) log('the built viewer is from another commit; run npm run build:capture to refresh it');

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new CaptureError('timed-out', `Nothing was finished within ${request.timeoutS} s.`)), request.timeoutS * 1000);
  const interrupted = () => stop.abort(signal.reason);
  signal.addEventListener('abort', interrupted, { once: true });
  if (signal.aborted) interrupted();
  /** The work, or whatever ends it first. */
  const until = work => {
    let onAbort;
    const ended = new Promise((_, fail) => {
      onAbort = () => fail(stop.signal.reason);
      if (stop.signal.aborted) onAbort();
      else stop.signal.addEventListener('abort', onAbort);
    });
    return Promise.race([work, ended]).finally(() => stop.signal.removeEventListener('abort', onAbort));
  };
  const remainingMs = () => request.timeoutS * 1000 - (performance.now() - started);

  try {
    server = await startCaptureServer({ pageDir: PAGE_DIR, catalogPath });
    log('starting the browser');
    // This process answers signals itself, so that it closes the browser before it exits.
    launching = chromium.launch({ ...viewerBrowserOptions(), handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    const browser = await until(launching);
    browser.on('disconnected', () => stop.abort(new CaptureError('draw-failed', 'The browser closed unexpectedly.')));
    const isScene = request.mode === 'scene';
    const { widthPx, heightPx } = isScene ? request.image : request.camera;
    const context = await until(browser.newContext({ viewport: { width: widthPx, height: heightPx }, deviceScaleFactor: 1, colorScheme: 'dark', serviceWorkers: 'block' }));
    page = await until(context.newPage());
    page.on('crash', () => stop.abort(new CaptureError('draw-failed', 'The browser page crashed.')));
    page.on('pageerror', err => log(`page error: ${err.message}`));
    page.on('console', message => {
      if (['warning', 'error'].includes(message.type()) && !message.text().startsWith('[.WebGL')) log(`page: ${message.text().split('\n')[0]}`);
    });
    watch = watchRemote(page, server);
    await until(page.exposeFunction('captureProgress', text => log(text)));
    await until(page.goto(server.pageUrl, { waitUntil: 'load', timeout: 0 }));

    const call = async (name, ...args) => {
      const result = await until(page.evaluate(([method, values]) => globalThis.cosmolabeCapture[method](...values), [name, args]));
      if (!result.ok) throw new CaptureError(result.code, result.message, result.missing);
      return result;
    };
    const catalogUrl = remote ? request.catalog : server.catalogUrl;
    // The page gives up a little earlier than this process, so that it can still say what was missing.
    const budgetMs = () => Math.max(0, remainingMs() - 1500);
    const plan = isScene
      ? { mode: 'scene', time: request.time, chrome: request.image.chrome, view: request.view }
      : { mode: 'instrument', time: request.exposure, target: request.target, camera: pinholeOf(request.camera), pose: request.pose };
    const placed = await call('prepare', { ...plan, catalogUrl, timeoutMs: budgetMs() });
    const settled = await call('settle', request.allowMissing, budgetMs());
    await until(onPage?.(page));
    log('drawing');
    const drawing = performance.now();
    const drawn = await call('draw');
    const png = drawn.png ? Buffer.from(drawn.png, 'base64') : await until(page.screenshot({ type: 'png', timeout: 0 }));
    const drawMs = performance.now() - drawing;
    const size = pngSize(png);
    if (size.widthPx !== widthPx || size.heightPx !== heightPx) {
      throw new CaptureError('draw-failed', `The picture is ${size.widthPx} × ${size.heightPx}, not ${widthPx} × ${heightPx}.`);
    }

    const describe = async url => {
      const path = server.pathOf(url);
      if (path) return { path, ...server.hashes.get(path) ?? { sha256: null, effectiveSha256: null } };
      // Only this command's own server rewrites catalogs.
      const hash = await until(watch.hashOf(url));
      return { path: url, sha256: hash, effectiveSha256: hash };
    };
    const catalogs = await Promise.all(placed.catalogs.map(describe));
    const entry = catalogs[placed.catalogs.indexOf(placed.entry)];
    if (!entry) throw new CaptureError('draw-failed', 'The viewer did not say which catalog it loaded.');
    const requestedTime = isScene ? request.time : request.exposure;
    const sidecar = stripAddresses({
      version: 1,
      status: settled.missing.length ? 'degraded' : 'complete',
      ...(settled.missing.length ? { missing: settled.missing } : {}),
      kind: isScene ? 'scene' : 'synthetic-instrument',
      ...(request.ids ? { ids: request.ids } : {}),
      image: { file: paths.image.split(/[\\/]/).at(-1), ...size, sha256: sha256(png) },
      epoch: { requested: requestedTime, actual: { et: drawn.et, utc: drawn.utc } },
      ...(isScene ? { camera: drawn.camera } : { pose: { ...placed.pose, axes: '+X image right, +Y image down, +Z out of the lens; scalar-first quaternions' }, camera: plan.camera }),
      catalog: { ...entry, files: catalogs },
      data: server.dataSources(placed.catalogs, watch.read),
      viewer: build,
      display: { exposure: drawn.exposure },
      browser: { name: 'chromium', version: browser.version(), graphics: drawn.graphics },
      timingsMs: { load: Math.round(placed.loadMs), settle: Math.round(settled.settleMs), draw: Math.round(drawMs), total: Math.round(performance.now() - started) },
      limitations: [...(isScene ? SCENE : [...SYNTHETIC, CORRECTIONS[placed.pose.correction]]), ...drawn.limitations, ...ANY],
      request,
    }, server);
    stop.signal.throwIfAborted();
    // Finished pictures are kept, so nothing may interrupt between the two files.
    clearTimeout(timer);
    await writeOutput(paths, png, sidecar, { overwrite, signal: stop.signal });
    return { ...sidecar, image: { ...sidecar.image, path: paths.image }, sidecar: paths.sidecar };
  } catch (err) {
    throw await explain(stop.signal.aborted ? stop.signal.reason : err, { page, server, watch });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', interrupted);
    await launching?.then(b => b.close()).catch(() => {});
    await server?.close();
  }
}

/** The failure as a `CaptureError`, with what the page still waited for and the files that were not served. */
async function explain(err, { page, server, watch }) {
  const failure = err instanceof CaptureError ? err : new CaptureError('draw-failed', (err?.message ?? String(err)).split('\n')[0]);
  if (failure.code === 'timed-out' && !failure.missing.length && page) {
    const status = page.evaluate(() => globalThis.cosmolabeCapture.status()).catch(() => null);
    failure.missing = (await Promise.race([status, new Promise(done => setTimeout(done, 1000))]))?.missing ?? [];
  }
  // Files that were not served explain a missing asset, not a misspelt viewpoint.
  if (failure.code === 'unavailable' && failure.missing.some(m => !['viewpoint', 'body', 'pose'].includes(m.kind)) || failure.code === 'timed-out') {
    const files = [...server?.missing ?? [], ...watch?.failed ?? []].slice(0, 20);
    failure.missing = [...failure.missing, ...files.map(([name, message]) => ({ kind: 'file', name, message }))];
  }
  failure.message = stripAddresses(failure.message, server);
  failure.missing = stripAddresses(failure.missing, server);
  return failure;
}
