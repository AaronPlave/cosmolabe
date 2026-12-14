// Compare the prepared products using the same viewer build.
// Usage: node scripts/check-cassini-archive-runtime.mjs reference.json V1_SOURCE CANDIDATE_SOURCE
// Each source is a prepared directory or an HTTPS coverage manifest URL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const [referencePath, v1Source, candidateSource] = process.argv.slice(2);
assert.ok(candidateSource, 'Supply the native reference JSON and both prepared product sources.');
const samples = JSON.parse(await readFile(referencePath, 'utf8'));
const viewer = resolve('apps/viewer');
const temporary = await mkdtemp(join(tmpdir(), 'cassini-runtime-'));
const output = join(temporary, 'viewer');
const catalog = JSON.parse(await readFile(join(viewer, 'test-catalogs/cassini-mission.json'), 'utf8'));
const sum = (values) => values.reduce((total, value) => total + value, 0);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.gz': 'application/gzip' };
const sources = { v1: v1Source, candidate: candidateSource };
const hosted = source => source.startsWith('https://');
// The public data host allows this localhost origin for browser development.
const port = Object.values(sources).some(hosted) ? 5173 : 0;
const products = Object.fromEntries(Object.entries(sources).filter(([, source]) => !hosted(source))
  .map(([revision, source]) => [revision, resolve(source)]));
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const revision = /^\/test-catalogs\/(v1|candidate)\.json$/.exec(path)?.[1];
    if (revision) {
      response.setHeader('Content-Type', 'application/json');
      const manifest = hosted(sources[revision]) ? sources[revision] : '/' + revision + '/coverage.json';
      response.end(JSON.stringify({ ...catalog, kernelStreaming: { ...catalog.kernelStreaming, manifest } }));
      return;
    }
    const folder = Object.keys(products).find(key => path.startsWith('/' + key + '/'));
    const file = folder ? join(products[folder], path.slice(folder.length + 2))
      : join(path.startsWith('/test-catalogs/') ? viewer : output, path === '/' ? 'index.html' : path);
    const info = await stat(file);
    if (!info.isFile()) throw Error('Expected a file');
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size, 'Cache-Control': folder ? 'public, max-age=31536000, immutable' : 'no-cache' });
    const input = createReadStream(file);
    response.on('close', () => input.destroy());
    input.on('error', () => response.destroy());
    input.pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});

function compareState(actual, expected, label) {
  if (typeof expected === 'string') {
    assert.equal(actual, expected, label);
    return;
  }
  assert.ok(Array.isArray(actual) && actual.length === 6 && actual.every(Number.isFinite), label);
  const errors = actual.map((value, index) => value - expected[index]);
  assert.ok(Math.hypot(...errors.slice(0, 3)) <= 1e-8, label + ' position');
  assert.ok(Math.hypot(...errors.slice(3)) <= 1e-11, label + ' velocity');
}

async function run(revision) {
  const context = await chromium.launchPersistentContext(join(temporary, 'profile-' + revision), viewerBrowserOptions());
  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const { gpu } = await browserCdp.send('SystemInfo.getInfo');
    console.log(revision, gpu.auxAttributes?.glRenderer ?? gpu.devices[0]?.deviceString);
    const rss = async () => {
      const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
      const pids = processInfo.filter(process => process.type === 'renderer').map(process => process.id);
      assert.ok(pids.length > 0, 'Chromium renderer process IDs');
      const result = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' });
      return sum(result.trim().split(/\s+/).map(Number)) * 1024;
    };
    const page = context.pages()[0];
    await page.setViewportSize({ width: 1280, height: 850 });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const requests = new Map();
    const kernelBase = hosted(sources[revision]) ? new URL('.', sources[revision]).href
      : 'http://127.0.0.1:' + server.address().port + '/' + revision + '/';
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url.startsWith(kernelBase) && request.url.endsWith('.gz')) {
        requests.set(requestId, { cached: false, bytes: 0, complete: false });
      }
    });
    cdp.on('Network.requestServedFromCache', ({ requestId }) => {
      const request = requests.get(requestId);
      if (request) request.cached = true;
    });
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      const request = requests.get(requestId);
      if (request && response.fromDiskCache) request.cached = true;
    });
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      const request = requests.get(requestId);
      if (request) Object.assign(request, { bytes: encodedDataLength, complete: true });
    });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const source = 'http://127.0.0.1:' + server.address().port + '/?catalog=test-catalogs/' + revision;
    const boot = async (load, phase) => {
      requests.clear();
      const start = performance.now();
      await load();
      await page.waitForFunction(() => window.cosmo?.getScene()?.ready && window.kernelStreaming,
        null, { timeout: 180_000 });
      await page.evaluate(() => window.cosmo.setPlaying(false));
      const kernels = [...requests.values()].filter(request => request.complete);
      const net = { bytes: sum(kernels.map(request => request.bytes)),
        cached: kernels.filter(request => request.cached).length, requests: kernels.length };
      console.log(revision, phase, { ms: Math.round(performance.now() - start), ...net, rendererRss: await rss() });
      return net;
    };
    const cold = await boot(() => page.goto(source, { waitUntil: 'commit' }), 'cold');
    await page.goto('about:blank');
    const warm = await boot(() => page.goto(source, { waitUntil: 'commit' }), 'warm');
    assert.ok(cold.bytes > 0 && warm.cached > 0);
    await page.evaluate(() => {
      const stream = window.kernelStreaming;
      const render = window.renderer.renderFrame.bind(window.renderer);
      window.cassiniTiming = { frames: [], fetched: [] };
      window.renderer.renderFrame = (...args) => {
        const start = performance.now();
        try { return render(...args); }
        finally { window.cassiniTiming.frames.push(performance.now() - start); }
      };
      const fetchKernel = stream.fetchKernel.bind(stream);
      stream.fetchKernel = async (kernel, signal) => {
        const start = performance.now();
        const bytes = await fetchKernel(kernel, signal);
        const end = performance.now();
        const url = new URL(kernel.url, stream.config.manifestUrl).href;
        const resource = performance.getEntriesByName(url).at(-1);
        window.cassiniTiming.fetched.push({ start, end, responseEnd: resource?.responseEnd });
        return bytes;
      };
    });
    const seek = async (sample, measure = false) => {
      const start = await page.evaluate(et => {
        const start = performance.now();
        const offsets = Object.fromEntries(Object.entries(window.kernelStreaming.timings).map(([key, values]) => [key, values.length]));
        window.cassiniTiming.frames.length = 0;
        window.renderer.timeController.setTime(et);
        return { start, offsets };
      }, sample.et);
      await page.waitForFunction(et => window.renderer.getBodyPoseContext().et === et &&
        window.kernelStreaming.residency.readiness(et, { positions: true }).status === 'ready',
        sample.et, { timeout: 180_000 });
      if (measure) {
        const record = await page.evaluate(({ start, offsets }) => {
          const fetched = window.cassiniTiming.fetched.filter(entry => entry.start >= start);
          const total = values => values.reduce((a, b) => a + b, 0);
          const lastResponse = Math.max(start, ...fetched.map(entry => entry.responseEnd ?? entry.start));
          const lastReady = Math.max(start, ...fetched.map(entry => entry.end));
          return { elapsedMs: performance.now() - start, fetchesCompleted: fetched.length,
            lastResponseMs: lastResponse - start, lastReadyMs: lastReady - start,
            ...Object.fromEntries(Object.entries(window.kernelStreaming.timings).map(([key, values]) => [key + 'Ms', total(values.slice(offsets[key]))])),
            renderMs: total(window.cassiniTiming.frames) };
        }, start);
        console.log(revision, sample.label, { ...record, rendererRss: await rss() });
      }
    };
    const playback = ({ et, target }) => page.evaluate(({ et, target }) => {
      const spice = window.renderer.universe.spiceInstance;
      const answer = correction => {
        try { return Array.from(spice.spkezr(target, et, 'J2000', correction, '-82').state); }
        catch (error) { return error.shortMessage ?? error.message; }
      };
      return { geometric: answer('NONE'), apparent: answer('CN+S') };
    }, { et, target });

    const verify = revision === 'candidate';
    const worker = async (sample) => {
      const actual = await page.evaluate(async ({ et, target }) => {
        const analysis = window.cassiniStreamedAnalysis();
        const playhead = window.cosmo.getTime();
        const handle = analysis.search.search({ scope: analysis.plan.scope({ start: et, end: et }) });
        try {
          const values = Array.from(await handle.states(target, '-82', [et]));
          const geometric = values.every(Number.isNaN) ? 'SPICE(SPKINSUFFDATA)' : values;
          const range = typeof geometric === 'string' ? null : await handle.provider.range(target, 'CN+S', '-82', et);
          return { geometric, range, playhead, after: window.cosmo.getTime() };
        } finally {
          handle.finish();
        }
      }, sample);
      assert.equal(actual.playhead, actual.after, 'Worker changed the playback epoch');
      if (verify) {
        compareState(actual.geometric, sample.geometric, sample.label + ' worker geometric');
        if (Array.isArray(sample.apparent)) {
          assert.ok(Math.abs(actual.range - Math.hypot(...sample.apparent.slice(0, 3))) <= 1e-8, sample.label + ' worker apparent range');
        }
      }
    };

    const iapetusEt = await page.evaluate(() => window.renderer.universe.spiceInstance.str2et('2007-09-10T14:16:00'));
    await seek({ et: iapetusEt, label: 'Iapetus seek' }, true);
    const before = await rss();
    await worker(samples.find(sample => sample.target === '608'));
    console.log(revision, { rendererRssBeforeWorker: before, rendererRssWithWorker: await rss() });
    const finaleEt = await page.evaluate(() => window.renderer.universe.spiceInstance.str2et('2017-09-15T10:15:00'));
    await seek({ et: finaleEt, label: 'Final plunge seek' }, true);
    if (verify) {
      const forward = samples.toSorted((a, b) => a.et - b.et);
      const sequence = [...forward, ...forward.toReversed()];
      for (const sample of sequence) {
        await seek(sample);
        const actual = await playback(sample);
        compareState(actual.geometric, sample.geometric, sample.label + ' playback geometric');
        compareState(actual.apparent, sample.apparent, sample.label + ' playback apparent');
      }
      await seek({ et: finaleEt });
      for (const sample of sequence) await worker(sample);
      console.log(revision, `${samples.length} native samples agree on forward and reverse playback and worker scopes`);
    }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  await build({ root: viewer, mode: 'production', base: '/', logLevel: 'warn', build: { outDir: output },
    plugins: [{ name: 'cassini-archive-runtime-check', transform(code, id) {
      if (id === join(viewer, 'src/lib/loader.ts')) {
        return code + '\nObject.assign(globalThis, { cassiniStreamedAnalysis: getStreamedAnalysis });\n';
      }
    } }] });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await run('v1');
  await run('candidate');
} finally {
  server.close();
  await rm(temporary, { recursive: true, force: true });
}
