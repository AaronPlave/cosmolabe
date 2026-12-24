#!/usr/bin/env node
// A real two-CK LRO subset through the ordinary publisher and a static viewer.
// Usage: node scripts/test-streamed-lro.mjs <scratch-dir> [chromium-executable]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { createSpiceBindings } from 'cspice-wasm';
import { ROOT } from './data-hosting/lib/datasets.mjs';

if (!process.argv[2]) throw new Error('Provide a scratch directory for the downloaded and built fixture');
const scratch = resolve(process.argv[2]);
const dist = join(ROOT, 'apps/viewer/dist');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/lro-streaming.json', import.meta.url)));
const expected = {
  'lrolc_2024366_2025032_v01.bc': '5bd3bac4f98ba354161ca3d96b59d1e6f1fba29dbbbfc6bb573f738a0f7162d5',
  'lrolc_2025031_2025060_v01.bc': 'a28454671b4fd96aad603baf69bd5c6a49568823aa49eba8ebd66a30948e8988',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
const run = (script, ...args) => execFileSync(process.execPath, [join(ROOT, 'scripts', script), ...args], { cwd: ROOT, stdio: 'inherit' });
const mkdir = (dir) => { mkdirSync(dir, { recursive: true }); return dir; };
mkdir(scratch);
for (const [name, hash] of Object.entries(expected)) {
  const file = join(scratch, name);
  if (!existsSync(file)) execFileSync('curl', ['-fLsS', '--retry', '2', `https://naif.jpl.nasa.gov/pub/naif/LRO/kernels/ck/${name}`, '-o', file]);
  assert.equal(sha(readFileSync(file)), hash, name);
}
const kernels = join(scratch, 'kernels');
if (!existsSync(kernels)) symlinkSync(join(ROOT, 'apps/viewer/test-catalogs/kernels'), kernels);
const eager = join(scratch, 'eager.json');
const index = join(scratch, 'indexed.json');
const product = join(scratch, 'product');
json(eager, fixture);
run('build-kernel-manifest.mjs', eager, '--baseline', 'lrorg_2024350_2025074_v01.bsp', '--out', index);
const indexed = JSON.parse(readFileSync(index));
for (const k of indexed.kernels) {
  if (expected[k.name]) k.sourceUrl = `https://naif.jpl.nasa.gov/pub/naif/LRO/kernels/ck/${k.name}`;
}
json(index, indexed);
run('prepare-streamed-kernels.mjs', '--manifest', index, '--publication-dir', product);

const eagerSpice = await createSpiceBindings();
for (const k of indexed.kernels) {
  const bytes = readFileSync(join(scratch, k.url));
  eagerSpice.furnsh(k.name, k.url.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}
const epochs = ['2025-01-15T00:00:00Z', '2025-02-01T01:00:00Z', '2025-02-17T00:00:00Z'].map((time) => eagerSpice.str2et(time));
const references = epochs.map((et) => {
  const { position, velocity } = eagerSpice.spkezr('-85', et, 'J2000', 'NONE', '301');
  return { state: [...Object.values(position), ...Object.values(velocity)],
    rotation: [...eagerSpice.pxform('LRO_LROCNACL', 'LRO_SC_BUS', et)] };
});

const build = `fixture-${sha(readFileSync(join(product, 'coverage.json'))).slice(0, 12)}`;
const registry = join(scratch, 'registry.json');
const dataset = 'streamed-kernels/lro-fixture';
json(registry, { version: 1, datasets: { [dataset]: {
  kind: 'streamed-kernels', name: 'lro-fixture', localDir: product,
  catalogPrefix: 'streamed-kernels/lro-fixture/', build: null, catalogs: ['lro.json'],
} } });
const site = mkdir(join(scratch, 'site'));
const catalogs = mkdir(join(site, 'test-catalogs'));
const bucket = mkdir(join(scratch, 'bucket'));
const { spiceKernels: _kernels, ...scene } = fixture;
json(join(catalogs, 'lro.json'), { ...scene, kernelStreaming: {
  manifest: 'unpublished-coverage.json',
  attitude: { framePrefixes: ['LRO_'], bodies: ['LRO'] },
  trajectoryWindows: [{ before: '4h', after: '1h' }],
} });
for (const path of ['index.html', 'assets', 'wasm', 'fonts', 'textures', 'stars.bin', 'favicon.ico', 'favicon-32.png', 'favicon-64.png', 'favicon-16.png', 'apple-touch-icon.png']) {
  if (existsSync(join(dist, path)) && !existsSync(join(site, path))) symlinkSync(join(dist, path), join(site, path));
}
assert.ok(existsSync(join(site, 'index.html')), 'Build the viewer before running this fixture');

const media = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json' };
const logs = [];
async function serve(root, datasetServer = false) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = join(root, path === '/' ? 'index.html' : path);
    const info = statSync(file, { throwIfNoEntry: false });
    if (datasetServer) logs.push({ method: req.method, path, found: !!info });
    const headers = { 'Access-Control-Allow-Origin': '*', 'Timing-Allow-Origin': '*' };
    if (!info?.isFile()) { res.writeHead(404, headers).end(); return; }
    const etag = `"${info.size}-${Math.floor(info.mtimeMs)}"`;
    const cache = datasetServer ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ...headers, ETag: etag, 'Cache-Control': cache }).end(); return; }
    const extension = file.slice(file.lastIndexOf('.'));
    res.writeHead(200, { ...headers, ETag: etag, 'Cache-Control': cache,
      'Content-Type': media[extension] ?? 'application/octet-stream', 'Content-Length': info.size });
    if (req.method === 'HEAD') res.end();
    else createReadStream(file).pipe(res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const data = await serve(bucket, true);
const app = await serve(site);
let browser;
let release;
try {
  // The publisher performs real HTTP verification while both static origins
  // are served by this process, so start it asynchronously.
  const { spawn } = await import('node:child_process');
  const publish = spawn(process.execPath, [join(ROOT, 'scripts/publish-data.mjs'), dataset, '--registry', registry,
    '--build', build, '--local-dir', bucket, '--verify-url', data.url,
    '--origin', app.url], { stdio: 'inherit' });
  assert.equal(await new Promise((done) => publish.on('exit', done)), 0, 'Publish and verify fixture');
  run('build-hosted-catalogs.mjs', '--registry', registry, '--dist', site, '--base-url', data.url);
  const before = logs.length;
  browser = await chromium.launch({ executablePath: process.argv[3], args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 900, height: 650 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(error.message));
  page.on('console', (message) => { if (message.type() === 'warning' || message.type() === 'error') console.error(message.text()); });
  page.on('response', (response) => {
    if (response.url().endsWith('lro.json') || response.url().endsWith('coverage.json')) console.log(response.status(), response.url());
  });
  const waitAttitude = (et) => page.waitForFunction((target) =>
    window.kernelStreaming?.attitudeReadiness(target, ['LRO_LROCNACL', 'LRO_SC_BUS']) === 'ready', et, { timeout: 40_000 });
  const read = (et) => page.evaluate((target) => {
    const { universe } = window.renderer;
    const spice = universe.spiceInstance;
    const matrix = spice.sxform('LRO_LROCNACL', 'LRO_SC_BUS', target);
    return { state: [...spice.spkezr('-85', target, 'J2000', 'NONE', '301').state],
      rotation: [0, 1, 2, 6, 7, 8, 12, 13, 14].map((i) => matrix[i]) };
  }, et);
  const close = (actual, ref) => {
    for (const field of ['state', 'rotation']) {
      assert.equal(actual[field].length, ref[field].length);
      actual[field].forEach((value, i) => assert.ok(Math.abs(value - ref[field][i]) < 1e-9, `${field}[${i}]`));
    }
  };
  const url = `${app.url}/?catalog=test-catalogs/lro`;
  const start = performance.now();
  await page.goto(url, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.kernelStreaming && window.renderer, null, { timeout: 80_000, polling: 200 }).catch(async (err) => {
    console.error(await page.locator('body').innerText({ timeout: 3000 }).catch(() => 'Viewer did not render'));
    throw err;
  });
  await page.evaluate(() => { window.cosmo.setPlaying(false); window.renderer.stop(); });
  await waitAttitude(epochs[0]);
  close(await read(epochs[0]), references[0]);
  const coldMs = performance.now() - start;
  assert.ok(!logs.slice(before).some(({ path }) => path.includes('2025031_2025060')), 'Later CK was not fetched at startup');

  const hold = new Promise((resolve) => { release = resolve; });
  await page.route('**/*2025031_2025060*.gz', async (route) => { await hold; await route.continue(); });
  const seek = performance.now();
  await page.evaluate((et) => window.renderer.timeController.setTime(et), epochs[1]);
  await page.waitForFunction((et) => window.renderer.timeController.et === et, epochs[1]);
  const during = await page.evaluate((et) => {
    const r = window.renderer;
    const s = window.kernelStreaming;
    const spice = r.universe.spiceInstance;
    const reject = (fn) => { try { fn(); return false; } catch (err) { return err.availability?.reason === 'pending'; } };
    return {
      state: [...spice.spkezr('-85', et, 'J2000', 'NONE', '301').state],
      blocksPositionTransform: reject(() => spice.pxform('LRO_LROCNACL', 'LRO_SC_BUS', et)),
      blocksStateTransform: reject(() => spice.sxform('LRO_SC_BUS', 'LRO_LROCNACL', et)),
      earlierCkResident: s.residency.state('lrolc_2024366_2025032_v01.bc') === 'resident',
      positionReady: s.isReady(et),
    };
  }, epochs[1]);
  const positionMs = performance.now() - seek;
  assert.ok(during.blocksPositionTransform && during.blocksStateTransform && during.earlierCkResident && during.positionReady);
  close({ state: during.state, rotation: references[1].rotation }, references[1]);
  release();
  await waitAttitude(epochs[1]);
  close(await read(epochs[1]), references[1]);
  await page.evaluate((et) => window.renderer.timeController.setTime(et), epochs[2]);
  await page.waitForFunction((et) => window.renderer.timeController.et === et, epochs[2]);
  await waitAttitude(epochs[2]);
  close(await read(epochs[2]), references[2]);
  const readyMs = performance.now() - seek;

  const search = await page.evaluate(async (et) => {
    const r = window.renderer;
    const cosmo = window.cosmo;
    cosmo.upsertEventQuery({ id: 'lro-minima', label: 'LRO minima', enabled: true, visible: true,
      query: { id: 'lro-minima', kind: 'closest-approach', bodies: { observer: 'LRO', target: 'Moon' },
        window: { start: et, end: et + 4 * 3600 }, step: 60, abcorr: 'NONE' } });
    const receipt = await cosmo.runEventQuery('lro-minima', { timeoutMs: 45_000 });
    r.renderFrame();
    const results = cosmo.getEventResultPage('lro-minima');
    return { status: receipt.status, error: receipt.error, count: results.total, minima: results.items.map(({ event }) => event.et),
      trail: r.trajectoryDurations('LRO'), drawn: r.trajectoryDrawnExtents('LRO') };
  }, epochs[2]);
  const expectedMinima = eagerSpice.gfdist('301', 'NONE', '-85', 'LOCMIN', 0, 60, epochs[2], epochs[2] + 4 * 3600);
  assert.equal(search.status, 'complete', search.error ?? undefined);
  assert.ok(search.count > 0 && search.count === expectedMinima.length);
  const maxEventDeltaSec = Math.max(...search.minima.map((et, i) => Math.abs(et - expectedMinima[i][0])));
  assert.ok(maxEventDeltaSec < 1e-5);
  assert.ok(search.trail?.past > 0 && search.drawn?.past > 0);
  const outside = await page.evaluate(() => {
    const u = window.renderer.universe;
    return u.stateAvailability('LRO', u.spiceInstance.str2et('2025-03-16T00:00:00Z')).position;
  });
  assert.equal(outside.available, false);
  await page.screenshot({ path: join(scratch, 'lro-streamed.png') });

  await page.unroute('**/*2025031_2025060*.gz');
  await page.reload({ waitUntil: 'commit' });
  const warm = performance.now();
  await waitAttitude(epochs[0]);
  const warmMs = performance.now() - warm;
  // Playwright routing disables the HTTP cache for requests in that context.
  // This is a warm-process reload timing; the browser cache hit rate is separate.
  const failurePage = await browser.newPage();
  const withheld = [];
  await failurePage.route('**/*2025031_2025060*.gz', route => {
    withheld.push(route.request().url());
    return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
  });
  await failurePage.goto(url, { waitUntil: 'commit' });
  await failurePage.waitForFunction(() => window.kernelStreaming && window.renderer, null, { timeout: 80_000 });
  await failurePage.evaluate((et) => { window.cosmo.setPlaying(false); window.renderer.timeController.setTime(et); }, epochs[2]);
  await failurePage.waitForFunction((et) => {
    const stream = window.kernelStreaming;
    return stream.isReady(et) && stream.attitudeReadiness(et, ['LRO_LROCNACL', 'LRO_SC_BUS']) === 'failed';
  }, epochs[2]).catch(async error => {
    console.error({ withheld, state: await failurePage.evaluate(et => {
      const s = window.kernelStreaming;
      const frames = ['LRO_LROCNACL', 'LRO_SC_BUS'];
      return { ready: s.isReady(et), pointing: s.attitudeReadiness(et, frames), plan: s.residency.current,
        laterCk: s.residency.state('lrolc_2025031_2025060_v01.bc'), et: window.renderer.timeController.et };
    }, epochs[2]) });
    throw error;
  });
  assert.ok(!logs.slice(before).some(({ path }) => /^\/naif(?:-prepared)?\//.test(path)));
  console.log(JSON.stringify({ coldMs, positionMs, readyMs, warmMs, search, maxEventDeltaSec, missingAttitude: 'failed with position ready',
    eagerComparison: 'three epochs within 1e-9' }, null, 2));
} finally {
  release?.();
  await browser?.close();
  app.server.close();
  data.server.close();
}
