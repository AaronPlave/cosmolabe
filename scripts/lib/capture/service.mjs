/** `capture.mjs serve`: takes requests over a private Unix socket and draws them one at a time (docs/capture.md). */
import { existsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripAddresses } from './addresses.mjs';
import { asFailure, CaptureError, EXIT_CODES, failureResult, invalid } from './failure.mjs';
import { outputPaths } from './output.mjs';
import { checkOut, record, validateRequest } from './request.mjs';
import { viewerBuild } from './scene.mjs';
import { CaptureSession, LIMITS } from './session.mjs';
import { listenPrivately, socketPlace } from './socket.mjs';

export const MAX_WAITING = 32;
const MAX_BODY_BYTES = 4_000_000;
/** How long a client may take to read its answer before it counts as gone. */
const ANSWER_MS = 10_000;
const HTTP_STATUS = { 'invalid-request': 400, unavailable: 422, 'timed-out': 504, 'draw-failed': 500, 'queue-full': 503, interrupted: 503 };

/** The real path of a picture inside `directory`, following links in the folders that exist. */
export function insideDirectory(directory, out) {
  let path = resolve(directory, out);
  const rest = [];
  // The picture itself may be a link: it is replaced, not followed.
  for (rest.unshift(basename(path)), path = dirname(path); !existsSync(path); path = dirname(path)) rest.unshift(basename(path));
  const real = join(realpathSync(path), ...rest);
  const inside = relative(directory, real);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw invalid(`The service writes pictures only inside ${directory}.`);
  return real;
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw invalid(`The body is larger than ${MAX_BODY_BYTES} bytes.`);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (err) { throw invalid(`The body is not valid JSON: ${err.message}`); }
}

/**
 * Run until it is stopped, interrupted or idle for `idleTimeoutS`.
 * @param {{ name: string, outDir: string, idleTimeoutS: number, signal: AbortSignal, log: (text: string) => void, ready: (info: object) => void, limits?: typeof LIMITS, maxWaiting?: number }} options
 * @returns {Promise<string>} why it ended
 */
export async function serve({ name, outDir, idleTimeoutS, signal, log, ready, limits = LIMITS, maxWaiting = MAX_WAITING }) {
  const place = socketPlace(name);
  let directory;
  try { directory = realpathSync(outDir); } catch { throw invalid(`There is no folder ${outDir}.`); }
  viewerBuild();
  const session = new CaptureSession({ mode: 'service', limits });
  const startedAt = new Date().toISOString();
  const waiting = [];
  const counts = { written: 0, failed: 0 };
  let drawing = null, idleTimer = null, ending = null, end;
  const ended = new Promise(done => { end = why => { ending ??= why; done(); }; });

  /** One picture, from its turn to the last byte of its answer. */
  async function draw(job) {
    let result;
    try {
      result = await session.take(job.request, { ...job.options, signal: job.cancel.signal, log: text => log(`${basename(job.options.out)}: ${text}`) });
    } catch (err) {
      counts.failed++;
      return void await job.answer(asFailure(err));
    }
    if (await job.answer(null, result)) counts.written++;
    else {
      // Nobody was told of these files.
      await Promise.all(Object.values(outputPaths(job.options.out)).map(path => rm(path, { force: true })));
      counts.failed++;
      log(`${basename(job.options.out)}: removed, the client is gone`);
    }
  }
  async function drawAll() {
    if (drawing) return;
    clearTimeout(idleTimer);
    while (waiting.length && !ending) {
      drawing = waiting.shift();
      drawing.done = draw(drawing).catch(err => log(`error: ${asFailure(err).message}`));
      await drawing.done;
    }
    drawing = null;
    if (!ending) idleTimer = setTimeout(end, idleTimeoutS * 1000, 'it had no work');
  }

  function capture(body, response) {
    const { out, request, overwrite = false, fresh = false, cwd = process.cwd() } = record(body, 'The body', ['out', 'request', 'overwrite', 'fresh', 'cwd']);
    for (const [k, v] of Object.entries({ overwrite, fresh })) if (typeof v !== 'boolean') throw invalid(`${k} must be true or false.`);
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw invalid('cwd must be an absolute path.');
    checkOut(out, 'out');
    const checked = validateRequest(request);
    const path = insideDirectory(directory, out);
    if (ending) throw new CaptureError('interrupted', 'The service is stopping.');
    if (waiting.length >= maxWaiting) throw new CaptureError('queue-full', `${maxWaiting} pictures are already waiting.`);
    const cancel = new AbortController();
    const job = {
      request: checked, cancel, options: { out: path, overwrite, fresh, base: cwd },
      answer: (failure, result) => (failure ? answer(response, HTTP_STATUS[failure.code], failureResult(failure)) : answer(response, 200, result)),
    };
    response.on('close', () => {
      if (response.writableFinished) return;
      cancel.abort(new CaptureError('interrupted', 'The client closed the connection.'));
      const at = waiting.indexOf(job);
      if (at >= 0) waiting.splice(at, 1);
    });
    waiting.push(job);
    void drawAll();
  }

  const status = () => ({
    status: 'running', name, pid: process.pid, startedAt, outDir: directory, drawing: !!drawing, waiting: waiting.length, pictures: { ...counts },
    scene: session.scene?.loadedAt ? { catalog: session.scene.choice.catalog, chrome: session.scene.choice.chrome, loadedAt: session.scene.loadedAt, pictures: session.scene.pictures } : null,
    browserMemoryBytes: session.memoryBytes, limits: { waiting: maxWaiting, picturesPerScene: limits.pictures, browserMemoryBytes: limits.memoryBytes, idleTimeoutS },
  });

  /** Write an answer. True once all of it was handed over. */
  const answer = (response, code, value) => new Promise(done => {
    if (response.destroyed) return done(false);
    const timer = setTimeout(() => response.destroy(), ANSWER_MS);
    response.once('close', () => { clearTimeout(timer); done(response.writableFinished); });
    response.once('finish', () => { clearTimeout(timer); done(true); });
    response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    response.end(`${JSON.stringify(stripAddresses(value), null, 2)}\n`);
  });

  const stops = [];
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://service');
    const route = `${request.method} ${pathname}`;
    response.on('error', () => {});
    if (route === 'GET /status') return void answer(response, 200, status());
    if (route === 'POST /stop') {
      stops.push(response);
      return end('it was told to stop');
    }
    if (route !== 'POST /captures') return void answer(response, 404, failureResult(invalid('The service has POST /captures, GET /status and POST /stop.')));
    readBody(request).then(body => capture(body, response)).catch(err => {
      const failure = asFailure(err);
      return answer(response, HTTP_STATUS[failure.code], failureResult(failure));
    });
  });
  const interrupted = () => end(signal.reason.message);
  try {
    await listenPrivately(server, place);
    signal.addEventListener('abort', interrupted, { once: true });
    if (signal.aborted) interrupted();
    idleTimer = setTimeout(end, idleTimeoutS * 1000, 'it had no work');
    if (!ending) ready({ status: 'ready', name, socket: place.path, outDir: directory, pid: process.pid });
    await ended;
    log(`stopping: ${ending}`);
    clearTimeout(idleTimer);
    const stopped = new CaptureError('interrupted', 'The service was stopped.');
    const answered = waiting.splice(0).map(job => job.answer(stopped));
    drawing?.cancel.abort(stopped);
    await Promise.all([drawing?.done, ...answered]);
  } finally {
    signal.removeEventListener('abort', interrupted);
    await session.close();
    await Promise.all(stops.map(response => answer(response, 200, { status: 'stopped', name, reason: ending })));
    if (server.listening) await new Promise(done => { server.close(done); server.closeAllConnections(); });
  }
  return ending;
}

export const exitCodeOf = signal => (signal.aborted ? EXIT_CODES.interrupted : 0);
