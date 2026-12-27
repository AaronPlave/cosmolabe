#!/usr/bin/env node
// Browser checks of repeated captures (#494 A7 to A10, docs/capture.md): that a
// picture from a reused scene is the one the one-shot command makes, that
// failures stay with their own request, and that the limits hold. Needs what
// scripts/test-capture.mjs needs, and data.aaronplave.com for streamed Cassini.
// Run with `npm run test:capture`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { etFromCalendarString } from '@cosmolabe/core';
import { callService } from './lib/capture/client.mjs';
import { validateRequest } from './lib/capture/request.mjs';
import { capture } from './lib/capture/run.mjs';
import { CaptureSession } from './lib/capture/session.mjs';
import { difference, executable, gone, pixels, processesOf, run } from './lib/capture/testing.mjs';

const OUT = resolve(process.env.CAPTURE_TEST_DIR ?? 'apps/viewer/test-screenshots/capture', 'session');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const CATALOGS = 'apps/viewer/test-catalogs';
const FIXTURES = `${CATALOGS}/fixtures/capture`;
const EPOCH = '2026-03-20T12:00:00.000Z', LATER = '2026-03-21T18:00:00.000Z';
/** Docs/capture.md: how closely a request repeats, whatever was drawn before it. */
const REPEAT = 1e-4;

// ── Requests ────────────────────────────────────────────────────────────────

const scene = (catalog, utc, view, widthPx, heightPx, more = {}) =>
  ({ version: 1, mode: 'scene', catalog, time: { utc }, view: typeof view === 'string' ? { viewpoint: view } : view, image: { widthPx, heightPx, chrome: false }, timeoutS: 240, ...more });
const SPHERES = `${FIXTURES}/spheres.json`, MOON = `${FIXTURES}/moon-imagery.json`;
// Small, since they are compared exactly: a larger picture costs time on a slow machine and shows nothing more.
const front = scene(SPHERES, EPOCH, 'Front', 320, 240);
const panels = { image: { widthPx: 640, heightPx: 480, chrome: true } };
const exposure = {
  version: 1, mode: 'instrument', catalog: SPHERES, exposure: { utc: LATER }, target: 'Anchor',
  camera: { widthPx: 256, heightPx: 256, focalLengthPx: [500, 500], principalPointPx: [128, 128], source: 'ideal pinhole' },
  pose: { source: 'explicit', frame: 'J2000', center: 'Anchor', positionKm: [10000, 0, 0], cameraToFrame: [0.5, -0.5, -0.5, 0.5] }, timeoutS: 240,
};
/** A view that changes everything a view state carries. */
const changed = (utc, more = {}) => ({
  version: 1, catalog: { catalog: 'spheres' }, time: { kind: 'fixed', source: 'ET', et: etFromCalendarString(utc) },
  view: { kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Red', camera: { position: [3000, -5000, 2500], target: [0, 0, 0], up: [0, 0, 1], fov: 35 } },
  navigation: { selected: 'Green', tracked: 'Red', lookAt: null, mode: 'free-orbit' }, playback: { playing: false, rate: 1000 },
  display: { trajectories: false, labels: true, grid: true, axes: true, sensors: false, sensorLabels: false }, ...more,
});
const measured = changed(EPOCH, { measurements: { version: 1, items: [
  { id: 'd', kind: 'distance', source: { kind: 'entity', bodyName: 'Red' }, target: { kind: 'entity', bodyName: 'Green' }, vertex: null, visible: true, color: '#abcdef' }] } });

// ── Comparing with the one-shot command ─────────────────────────────────────

/** Printed at once, so that a slow run shows where its time went even when it is stopped. */
function timed(how, { request, timingsMs, browser }) {
  const { widthPx, heightPx } = request.image ?? request.camera;
  console.log(`${how} ${request.catalog.split('/').at(-1)} ${request.mode} ${widthPx}x${heightPx}: ${JSON.stringify(timingsMs)} ${browser.version}`);
}
const oneShots = new Map();
/** The request's own one-shot picture, made once however often it is asked for. */
function oneShot(request) {
  const key = JSON.stringify(request);
  if (!oneShots.has(key)) {
    const out = join(OUT, `one-shot-${oneShots.size}.png`);
    oneShots.set(key, capture(validateRequest(request), { out, overwrite: false, signal: new AbortController().signal, log: () => {} }).then(result => { timed('one-shot', result); return result; }));
  }
  return oneShots.get(key);
}
/** The JSON without what two captures of one request may differ in: times, the picture's bytes and name, `session`, and data read earlier. */
function comparable({ index: _index, timingsMs: _times, session: _session, data: _data, sidecar: _sidecar, image: { widthPx, heightPx }, ...rest }) {
  return { ...rest, image: { widthPx, heightPx } };
}
async function sameAsOneShot(result, request, what, tolerance = REPEAT) {
  const alone = await oneShot(request);
  assert.deepEqual(comparable(result), comparable(alone), what);
  for (const entry of alone.data) assert.ok(result.data.some(d => JSON.stringify(d) === JSON.stringify(entry)), `${what}: ${JSON.stringify(entry)} is not recorded`);
  const { max, changed: share } = difference(await pixels(readFileSync(result.image.path)), await pixels(readFileSync(alone.image.path)));
  assert.ok(share <= tolerance, `${what} is not its one-shot picture: ${(share * 100).toFixed(4)} % of pixels differ, by up to ${max}`);
  return share;
}

/** Draw `steps` as one batch and compare each with its one-shot picture and with what should have happened to the scene. */
async function sequence(t, name, steps, tolerance) {
  const captures = steps.map(({ request, fresh }, i) => ({ out: join(OUT, `${name}-${i}.png`), request, ...(fresh ? { fresh } : {}) }));
  const batch = run(['batch', '--requests', '-'], { input: JSON.stringify({ version: 1, captures }) });
  await Promise.all([batch, (async () => { for (const { request } of steps) await oneShot(request); })()]);
  const { code, stdout, stderr, clean } = await batch;
  assert.equal(code, 0, `${stdout}\n${stderr}`);
  assert.ok(clean, 'the batch left processes running');
  const lines = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.pop(), { summary: { captures: steps.length, written: steps.length, failed: 0, skipped: 0 } });
  let loadedAt;
  for (const [i, { request, expect }] of steps.entries()) {
    const line = lines[i], what = `${name} ${i}`;
    assert.deepEqual([line.index, line.session.sequence, line.session.mode, line.session.scene], [i, i + 1, 'batch', expect], `${what}\n${stderr}`);
    if (expect === 'reused') assert.equal(line.session.sceneLoadedAt, loadedAt);
    loadedAt = line.session.sceneLoadedAt;
    const { index: _index, sidecar, ...printed } = line;
    delete printed.image.path;
    assert.deepEqual(JSON.parse(readFileSync(sidecar, 'utf8')), printed);
    line.image.path = captures[i].out;
    timed(expect, line);
    const share = await sameAsOneShot(line, request, what, tolerance);
    t.diagnostic(`${what} (${expect}): ${(share * 100).toFixed(4)} % of pixels over 2, ${line.timingsMs.total} ms, one-shot ${(await oneShot(request)).timingsMs.total} ms`);
  }
  return lines;
}

// ── A service in a process of its own ───────────────────────────────────────

const services = new Set();
class Service {
  constructor(args = []) {
    this.name = `test-${randomUUID().slice(0, 8)}`;
    this.mark = randomUUID();
    this.child = spawn(process.execPath, ['scripts/capture.mjs', 'serve', '--name', this.name, '--out-dir', OUT, ...args], { env: { ...process.env, COSMOLABE_CAPTURE_TEST: this.mark } });
    this.stderr = '';
    this.child.stderr.on('data', d => { this.stderr += d; });
    this.exited = new Promise(done => this.child.on('close', (code, signal) => { services.delete(this); done(signal ?? code); }));
    this.ready = new Promise((done, fail) => {
      let text = '';
      this.child.stdout.on('data', d => { text += d; if (text.endsWith('\n')) done(JSON.parse(text)); });
      void this.exited.then(() => fail(new Error(`the service ended: ${this.stderr}`)));
    });
    services.add(this);
  }
  /** The `send` command, as a host runs it. */
  send(out, request, options) { return run(['send', '--name', this.name, '--request', '-', '--out', join(OUT, `${out}.png`)], { ...options, input: JSON.stringify(request) }); }
  post(out, request, signal) { return callService(this.name, 'POST', '/captures', { signal, body: { out: `${out}.png`, request, cwd: process.cwd() } }); }
  status() { return callService(this.name, 'GET', '/status'); }
  async until(done, what) {
    for (let i = 0; i < 400; i++) {
      const status = await this.status();
      if (done(status)) return status;
      await sleep(50);
    }
    throw new Error(`never happened: ${what}\n${this.stderr}`);
  }
  browserPids() { return processesOf(this.mark).filter(pid => pid !== this.child.pid && /chrom|headless/i.test(executable(pid))); }
}
const filesOf = name => readdirSync(OUT).filter(f => f.startsWith(`${name}.`));

// One check at a time: each comparison already draws a batch and its one-shot pictures beside each other.
describe('repeated captures', { timeout: 900_000 }, () => {
  const never = createServer(() => {});
  let dir, hung;
  before(async () => {
    await new Promise(done => never.listen(0, '127.0.0.1', done));
    dir = mkdtempSync(join(tmpdir(), 'capture-session-'));
    const edited = JSON.parse(readFileSync(SPHERES, 'utf8'));
    edited.items.find(i => i.name === 'Red').geometry.baseMap = `http://127.0.0.1:${never.address().port}/red.png`;
    writeFileSync(join(dir, 'hung.json'), JSON.stringify(edited));
    hung = { ...front, catalog: join(dir, 'hung.json') };
  });
  after(async () => {
    for (const service of services) service.child.kill('SIGKILL');
    never.closeAllConnections();
    await new Promise(done => never.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  describe('nothing carries over to the next picture', () => {
    it('of a small scene: time, pose, selection, layers, size, mode, panels and catalog', t => sequence(t, 'small', [
      { request: front, expect: 'loaded' },
      { request: scene(SPHERES, LATER, changed(LATER), 300, 260), expect: 'reused' },
      { request: front, expect: 'reused' },
      { request: exposure, expect: 'reused' },
      { request: front, expect: 'reused' },
      { request: { ...front, ...panels }, expect: 'loaded' },
      { request: scene(SPHERES, LATER, changed(LATER), 0, 0, { image: { widthPx: 800, heightPx: 600, chrome: true } }), expect: 'reused' },
      { request: { ...front, ...panels }, expect: 'reused' },
      { request: scene(`${CATALOGS}/earth-moon.json`, '2024-07-04T00:00:00Z', 'Lunar Orbit', 320, 240), expect: 'loaded' },
      { request: scene(`${CATALOGS}/earth-moon.json`, '2024-08-10T00:00:00Z', 'Lunar Orbit', 400, 220), expect: 'reused' },
      { request: scene(`${CATALOGS}/earth-moon.json`, '2024-07-04T00:00:00Z', 'Lunar Orbit', 320, 240), expect: 'reused' },
      { request: front, expect: 'loaded' },
      { request: front, fresh: true, expect: 'loaded' },
      { request: scene(SPHERES, EPOCH, measured, 320, 240), expect: 'reused' },
      { request: front, expect: 'loaded' },
    ]));
    it('of streamed terrain with imagery and shadows: near and far, a grid, a detector', t => {
      const low = scene(MOON, EPOCH, 'Low over the south', 240, 180);
      const far = scene(MOON, '2026-03-24T12:00:00.000Z', 'Sunlit side', 240, 240);
      const grid = scene(MOON, LATER, {
        version: 1, catalog: { catalog: 'moon-imagery' }, time: { kind: 'fixed', source: 'ET', et: etFromCalendarString(LATER) },
        view: { kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Moon', camera: { position: [-2000, 1500, -2500], target: [0, 0, 0], up: [0, 0, 1], fov: 45 } },
        navigation: { selected: 'Moon', tracked: null, lookAt: null, mode: 'free-orbit' }, playback: { playing: false, rate: 1 },
        display: { trajectories: false, labels: true, grid: true, axes: true, sensors: false, sensorLabels: false },
      }, 240, 180);
      const below = { ...exposure, catalog: MOON, target: 'Moon', camera: { ...exposure.camera, widthPx: 192, heightPx: 192, focalLengthPx: [560, 560], principalPointPx: [96, 96] },
        pose: { source: 'explicit', frame: 'J2000', center: 'Moon', positionKm: [0, 0, -3000], cameraToFrame: [1, 0, 0, 0] } };
      return sequence(t, 'terrain', [low, far, grid, below, low, below, far].map((request, i) => ({ request, expect: i ? 'reused' : 'loaded' })));
    });
    it('of the streamed Cassini mission, across years of kernels', t => {
      const cassini = (utc, viewpoint) => scene(`${CATALOGS}/cassini-mission.json`, utc, viewpoint, 320, 200, { allowMissing: ['assets'] });
      const titan = cassini('2004-10-26T15:30:00Z', 'Titan T-A flyby (2004-10-26)');
      // Ten minutes later the kernels are the same, and a trail sampled for the last picture would nearly fit.
      const soon = cassini('2004-10-26T15:40:00Z', 'Titan T-A flyby (2004-10-26)');
      const equinox = cassini('2009-09-20T06:00:00Z', 'Saturn equinox (2009-08-11)');
      return sequence(t, 'cassini', [titan, soon, equinox, titan].map((request, i) => ({ request, expect: i ? 'reused' : 'loaded' })));
    });
    it('after the catalog file has changed on disk', async () => {
      const path = join(dir, 'changing.json');
      const text = readFileSync(SPHERES, 'utf8');
      writeFileSync(path, text);
      const session = new CaptureSession({ mode: 'service' });
      const take = i => session.take(validateRequest({ ...front, catalog: path }), { out: join(OUT, `changing-${i}.png`), overwrite: false, signal: new AbortController().signal, log: () => {} });
      try {
        const first = await take(0);
        assert.equal((await take(1)).session.scene, 'reused');
        const edited = JSON.parse(text);
        edited.items.find(i => i.name === 'Red').geometry.radius *= 3;
        writeFileSync(path, JSON.stringify(edited));
        const last = await take(2);
        assert.equal(last.session.scene, 'loaded');
        assert.notEqual(last.catalog.sha256, first.catalog.sha256);
        assert.notEqual(last.image.sha256, first.image.sha256);
      } finally { await session.close(); }
    });
    it('beyond the limits of a scene, by pictures and by memory', async () => {
      const scenesOf = async (limits, count) => {
        const session = new CaptureSession({ mode: 'service', limits });
        const seen = [], browsers = new Set();
        try {
          for (let i = 0; i < count; i++) {
            const { session: s } = await session.take(validateRequest(front), { out: join(OUT, 'limits.png'), overwrite: true, signal: new AbortController().signal, log: () => {} });
            seen.push(s.scene);
            browsers.add(session.scene.browser);
          }
        } finally { await session.close(); }
        return [seen, browsers.size];
      };
      assert.deepEqual(await scenesOf({ pictures: 2, memoryBytes: Infinity }, 4), [['loaded', 'reused', 'loaded', 'reused'], 1]);
      // The browser itself starts again, since closing a page need not give its memory back.
      assert.deepEqual(await scenesOf({ pictures: 100, memoryBytes: 1 }, 2), [['loaded', 'loaded'], 2]);
    });
  });

  describe('a batch', () => {
    it('with one bad request draws nothing, and names each bad one', async () => {
      const captures = [{ out: join(OUT, 'bad-0.png'), request: front }, { out: join(OUT, 'bad-1.png'), request: { ...front, surprise: 1 } }, { out: join(OUT, 'bad-0.png'), request: front }];
      const r = await run(['batch', '--requests', '-'], { input: JSON.stringify({ version: 1, captures }) });
      assert.equal(r.code, 2);
      assert.deepEqual(r.json.error.missing.map(m => m.name), ['captures[1]', 'captures[2]']);
      assert.doesNotMatch(r.stderr, /browser/);
      assert.deepEqual(filesOf('bad-0'), []);
    });
    it('goes on after a failure, or stops there when told to', async () => {
      const captures = name => [front, { ...front, view: { viewpoint: 'Behind' } }, front].map((request, i) => ({ out: join(OUT, `${name}-${i}.png`), request }));
      const lines = r => r.stdout.trim().split('\n').map(line => JSON.parse(line));
      const on = await run(['batch', '--requests', '-'], { input: JSON.stringify({ version: 1, captures: captures('on') }) });
      assert.equal(on.code, 6, on.stderr);
      const [first, failed, last, end] = lines(on);
      assert.deepEqual([failed.index, failed.error.code, last.index, last.session.scene], [1, 'unavailable', 2, 'loaded']);
      assert.deepEqual(end.summary, { captures: 3, written: 2, failed: 1, skipped: 0 });
      assert.equal(first.image.sha256, last.image.sha256);
      const stopped = await run(['batch', '--requests', '-', '--stop-on-failure'], { input: JSON.stringify({ version: 1, captures: captures('stopped') }) });
      assert.equal(stopped.code, 6);
      assert.deepEqual(lines(stopped).at(-1).summary, { captures: 3, written: 1, failed: 1, skipped: 1 });
      assert.deepEqual([...filesOf('stopped-1'), ...filesOf('stopped-2')], []);
      assert.ok(on.clean && stopped.clean);
    });
  });

  describe('the service', () => {
    it('gives what the one-shot command gives, and keeps failures to their own request', async t => {
      const service = new Service();
      const { socket } = await service.ready;
      let n = 0;
      /** The picture after each kind of trouble must be the same one, from a scene loaded again. */
      const good = async expect => {
        const r = await service.send(`good-${n}`, front);
        assert.equal(r.code, 0, r.stdout + service.stderr);
        assert.deepEqual([r.json.session.mode, r.json.session.scene], ['service', expect]);
        await sameAsOneShot(r.json, front, `good-${n++}`);
      };
      await good('loaded');
      await good('reused');

      const bad = await service.send('trouble', { ...front, surprise: 1 });
      assert.deepEqual([bad.code, bad.json.error.code], [2, 'invalid-request']);
      const kept = await service.send('good-0', front);
      assert.deepEqual([kept.code, kept.json.error.code], [2, 'invalid-request'], 'an existing picture was replaced');
      const outside = await run(['send', '--name', service.name, '--request', '-', '--out', join(dir, 'outside.png')], { input: JSON.stringify(front) });
      assert.deepEqual([outside.code, outside.json.error.code], [2, 'invalid-request']);
      await good('reused');
      const missing = await service.send('trouble', { ...front, view: { viewpoint: 'Behind' } });
      assert.deepEqual([missing.code, missing.json.error.code], [3, 'unavailable']);
      await good('loaded');
      const late = await service.send('trouble', { ...hung, timeoutS: 5 });
      assert.deepEqual([late.code, late.json.error.code], [4, 'timed-out']);
      await good('loaded');

      const pid = service.child.pid;
      const sending = spawn(process.execPath, ['scripts/capture.mjs', 'send', '--name', service.name, '--request', '-', '--out', join(OUT, 'trouble.png')], { stdio: ['pipe', 'pipe', 'inherit'] });
      sending.stdin.end(JSON.stringify(hung));
      let said = '';
      sending.stdout.on('data', d => { said += d; });
      const left = new Promise(done => sending.on('close', done));
      await service.until(s => s.drawing && s.scene === null, 'the hung picture is being drawn');
      sending.kill('SIGINT');
      assert.equal(await left, 130);
      assert.equal(JSON.parse(said).error.code, 'interrupted');
      await service.until(s => !s.drawing, 'the picture is given up');
      await good('loaded');

      if (process.platform === 'linux') {
        // Once while it draws, and once while nothing is asked of it.
        const doomed = service.send('trouble', hung);
        await service.until(s => s.drawing && service.browserPids().length > 0 && s.scene === null, 'the hung picture is being drawn');
        await sleep(1000);
        for (const p of service.browserPids()) try { process.kill(p, 'SIGKILL'); } catch { /* gone with its parent */ }
        const died = await doomed;
        assert.deepEqual([died.code, died.json.error.code], [5, 'draw-failed']);
        await good('loaded');
        for (const p of service.browserPids()) try { process.kill(p, 'SIGKILL'); } catch { /* gone with its parent */ }
        await sleep(200);
        await good('loaded');
      }
      assert.deepEqual(filesOf('trouble'), []);
      assert.equal((await service.status()).pid, pid);
      const stop = await run(['stop', '--name', service.name]);
      assert.deepEqual([stop.code, stop.json.status, await service.exited], [0, 'stopped', 0]);
      assert.ok(await gone(service.mark), 'the service left processes running');
      assert.equal(existsSync(socket), false);
      const nobody = await service.send('nobody', front);
      assert.deepEqual([nobody.code, nobody.json.error.code], [7, 'not-running']);
      assert.equal((await run(['status', '--name', service.name])).code, 7);
      t.diagnostic(`${n} good pictures`);
    });
    it('survives a browser that dies just after a picture, while its memory is read', async () => {
      const session = new CaptureSession({ mode: 'service' });
      let pid;
      const onPage = async () => {
        const cdp = await session.scene.browser.newBrowserCDPSession();
        pid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
        await cdp.detach();
      };
      const request = validateRequest({ ...front, timeoutS: 60 });
      try {
        for (const delay of [5, 10, 15, 20, 25, 40]) {
          const { session: made } = await session.take(request, { out: join(OUT, 'after.png'), overwrite: true, signal: new AbortController().signal, log: () => {}, onPage });
          assert.equal(made.scene, 'loaded', `${delay} ms`);
          await sleep(delay);
          process.kill(pid, 'SIGKILL');
          await sleep(300);
        }
      } finally { await session.close(); }
    });
    it('draws in turn, refuses when 32 wait, and forgets who leaves', async () => {
      const service = new Service();
      await service.ready;
      const first = new AbortController(), rest = new AbortController();
      const settled = promise => promise.then(value => value, error => error);
      const drawing = settled(service.post('queue-first', hung, first.signal));
      await service.until(s => s.drawing, 'the first is drawn');
      const waiting = Array.from({ length: 32 }, (_, i) => settled(service.post(`queue-${i}`, front, i < 30 ? rest.signal : undefined)));
      await service.until(s => s.waiting === 32, '32 wait');
      const full = await service.send('queue-full', front);
      assert.deepEqual([full.code, full.json.error.code], [7, 'queue-full']);
      rest.abort(new Error('left'));
      await service.until(s => s.waiting === 2, 'those who left are forgotten');
      first.abort(new Error('left'));
      assert.equal((await drawing).message, 'left');
      const results = await Promise.all(waiting);
      assert.deepEqual(results.slice(30).map(r => r.session?.scene), ['loaded', 'reused'], JSON.stringify(results.slice(30)));
      assert.ok(results[30].session.sequence < results[31].session.sequence);
      assert.deepEqual(readdirSync(OUT).filter(f => f.startsWith('queue-')).sort(), ['queue-30.json', 'queue-30.png', 'queue-31.json', 'queue-31.png']);
      // A signal stops the picture being drawn and those waiting, and leaves nothing.
      const last = [service.post('ended-0', hung), service.post('ended-1', front)].map(settled);
      await service.until(s => s.drawing && s.waiting === 1, 'one is drawn and one waits');
      service.child.kill('SIGTERM');
      assert.deepEqual((await Promise.all(last)).map(e => e.code), ['interrupted', 'interrupted']);
      assert.equal(await service.exited, 130);
      assert.ok(await gone(service.mark), 'the service left processes running');
      assert.deepEqual([...filesOf('ended-0'), ...filesOf('ended-1')], []);
    });
    it('ends when it is idle, and takes over the socket of one that was killed', async () => {
      const idle = new Service(['--idle-timeout', '1']);
      const { socket } = await idle.ready;
      assert.equal(await idle.exited, 0);
      const killed = new Service();
      const { socket: stale } = await killed.ready;
      assert.notEqual(socket, stale);
      const second = await run(['serve', '--name', killed.name]);
      assert.deepEqual([second.code, second.json.error.code], [2, 'invalid-request']);
      assert.equal((await killed.status()).status, 'running');
      killed.child.kill('SIGKILL');
      await killed.exited;
      assert.ok(existsSync(stale));
      assert.equal((await run(['status', '--name', killed.name])).code, 7);
      const heir = spawn(process.execPath, ['scripts/capture.mjs', 'serve', '--name', killed.name], { stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise(done => heir.stdout.once('data', done));
      const ended = new Promise(done => heir.on('close', done));
      assert.equal((await callService(killed.name, 'POST', '/stop')).status, 'stopped');
      assert.equal(await ended, 0);
    });
  });
});
