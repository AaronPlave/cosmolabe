#!/usr/bin/env node
/**
 * What one catalog costs in a real browser: load time cold and warm, transfer by
 * kind, JavaScript heap, WebAssembly memory on the page and in its workers, trail
 * building, seek cost, and what is released after switching to another example.
 *
 *   npm run build
 *   BUNDLE_TEST_CATALOGS=1 \
 *   VITE_CATALOG_SOURCES='[{"id":"examples","name":"Examples","indexUrl":"test-catalogs/index.json"}]' \
 *     npm run build -w apps/viewer
 *   npm run preview -w apps/viewer &                      # or any served viewer
 *   node scripts/measure-catalog-load.mjs test-catalogs/europa-clipper \
 *     [--url http://localhost:4173] [--mobile] [--switch-to 'Solar System'] \
 *     [--search 'Europa Clipper,Europa'] [--json out.json]
 *
 * `--mobile` is a phone-sized window with the processor slowed four times. It
 * shares the desktop's memory, so it says nothing about a phone's memory limit.
 * With streamed kernels, a scene or a seek counts as done when every kernel it needs
 * is loaded. The seeks run twice over the same times, so the second pass shows what
 * is still in the browser's cache. Then it steps through nearby times, goes back and
 * forth between two far ones, drags across the whole mission, and plays over it fast.
 * Each part says where the time went: downloading, unpacking and checking, swapping
 * files in CSPICE (`commit`), and drawing trails anew (`rebuild`). The rest of a seek
 * is drawing: the two frames it waits for. WebAssembly memory never shrinks, so
 * its size after the seeks is its peak. `--search` runs a closest-approach search over
 * a month around the clock, which starts the analysis worker, and measures that too.
 * No pass or fail: compare runs from the same machine and browser.
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  url: { type: 'string', default: process.env.CL_VIEWER_URL ?? 'http://localhost:4173' }, mobile: { type: 'boolean', default: false },
  'switch-to': { type: 'string' }, json: { type: 'string' }, search: { type: 'string' }, seeks: { type: 'string', default: '40' },
} });
if (positionals.length !== 1) { console.error('usage: measure-catalog-load.mjs <catalog path without .json> [options]'); process.exit(2); }

/**
 * Remember every WebAssembly memory made in this realm, so its size can be read later.
 * Weakly: a strong reference would keep a released scene's memory alive and count it.
 */
const watchMemory = () => {
  if (globalThis.__wasmMemories) return;
  const seen = globalThis.__wasmMemories = new Set(), known = new WeakSet();
  const remember = m => { if (!known.has(m)) { known.add(m); seen.add(new WeakRef(m)); } };
  const note = result => {
    const instance = result?.instance ?? result;
    for (const value of Object.values(instance?.exports ?? {})) if (value instanceof WebAssembly.Memory) remember(value);
    return result;
  };
  for (const name of ['instantiate', 'instantiateStreaming']) {
    const original = WebAssembly[name];
    if (original) WebAssembly[name] = (...args) => original.apply(WebAssembly, args).then(note);
  }
  const Memory = WebAssembly.Memory;
  WebAssembly.Memory = new Proxy(Memory, { construct(target, args) { const m = new target(...args); remember(m); return m; } });
};
const readMemory = () => [...(globalThis.__wasmMemories ?? [])].reduce((sum, ref) => sum + (ref.deref()?.buffer.byteLength ?? 0), 0);
const MB = bytes => Number((bytes / 1e6).toFixed(1));
const kindOf = url => /\.(bsp|bc|tls|tpc|tf|ti|tsc|bpc|bds)(\.gz)?(\?|$)/i.test(url) ? 'kernels' : /\.(glb|gltf|cmod|obj|3ds|bin)(\?|$)/i.test(url) ? 'models'
  : /\.(jpg|jpeg|png|dds|webp|ktx2)(\?|$)/i.test(url) ? 'textures' : /\.(js|css|wasm|html)(\?|$)/i.test(url) ? 'application' : 'other';

const browser = await chromium.launch({ ...viewerBrowserOptions(), headless: process.env.HEADED !== '1', args: [...(viewerBrowserOptions().args ?? []), '--enable-precise-memory-info'] });
const context = await browser.newContext(values.mobile ? { viewport: { width: 375, height: 629 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } });
const errors = [];

async function load(label, page, catalog) {
  const transfer = {}, sizes = [], trails = [];
  const finished = request => sizes.push(request.sizes().then(s => { const k = kindOf(request.url()); transfer[k] = (transfer[k] ?? 0) + s.responseBodySize; }).catch(() => {}));
  const log = message => { const m = /Arc cache built for (.+): (\d+) pts in (\d+)ms/.exec(message.text()); if (m) trails.push({ arc: m[1], points: Number(m[2]), ms: Number(m[3]) }); };
  context.on('requestfinished', finished);
  page.on('console', log);
  const start = performance.now();
  await page.goto(`${values.url}/?catalog=${catalog}`, { waitUntil: 'domcontentloaded', timeout: 300_000 });
  await page.waitForFunction(() => window.renderer, null, { timeout: 600_000 });
  const sceneMs = performance.now() - start;
  await page.evaluate(() => window.renderer.waitForInitialAssets());
  await page.waitForFunction(() => !window.kernelStreaming || window.kernelStreaming.residency.readiness(window.renderer.timeController.requestedEt).status === 'ready' && !window.renderer.timeController.holding, null, { timeout: 600_000 });
  const readyMs = performance.now() - start;
  await page.waitForTimeout(3000);
  await Promise.all(sizes);
  context.off('requestfinished', finished);
  page.off('console', log);
  return {
    label, sceneSeconds: Number((sceneMs / 1000).toFixed(1)), readySeconds: Number((readyMs / 1000).toFixed(1)),
    transferMB: Object.fromEntries(Object.entries(transfer).map(([k, v]) => [k, MB(v)])),
    trails: { arcs: trails.length, points: trails.reduce((n, t) => n + t.points, 0), totalMs: trails.reduce((n, t) => n + t.ms, 0), slowest: trails.sort((a, b) => b.ms - a.ms)[0] ?? null },
    memory: await memory(page),
  };
}

async function memory(page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  await cdp.detach();
  const workers = await Promise.all(page.workers().map(w => w.evaluate(readMemory).catch(() => null)));
  return { pageHeapMB: MB(usedSize), pageWasmMB: MB(await page.evaluate(readMemory)), workers: workers.length, workerWasmMB: workers.map(v => v === null ? null : MB(v)) };
}

async function newPage() {
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  // A worker is patched as soon as it exists; CSPICE starts in it after its first message.
  page.on('worker', w => { w.evaluate(watchMemory).catch(() => {}); });
  await page.addInitScript(watchMemory);
  if (values.mobile) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 });
  return page;
}

const catalog = positionals[0];
let page = await newPage();
const runs = [await load('cold', page, catalog)];

const seeks = await page.evaluate(async count => {
  const r = window.renderer, streaming = window.kernelStreaming, clock = r.timeController, body = r.universe.getBody('Europa Clipper') ?? r.universe.getAllBodies().find(b => b.existsFrom !== undefined);
  const [from, to] = [body?.existsFrom ?? clock.et - 86400 * 365, body?.existsUntil ?? clock.et + 86400 * 365];
  const frame = () => new Promise(done => requestAnimationFrame(done));
  clock.pause();
  const round = v => Number(v.toFixed(1));
  const settled = async () => { while (streaming && streaming.residency.current.wanted.some(n => ['pending', 'staged'].includes(streaming.residency.state(n)))) await frame(); };
  /** What the streaming did while `run` ran, per seek. */
  const costs = async (n, run) => {
    const ms = { ...streaming?.totalMs }, was = { ...streaming?.stats }, result = await run();
    if (!streaming) return result;
    const per = Object.fromEntries(Object.entries(streaming.totalMs ?? {}).map(([k, v]) => [`${k}Ms`, round((v - ms[k]) / n)]));
    const { stats } = streaming;
    return { ...result, perSeek: { ...per, files: round((stats.fetches - was.fetches) / n), fromMemory: round((stats.reused - was.reused) / n), commits: round((stats.commits - was.commits) / n), trailRebuilds: round((stats.trailRebakes - was.trailRebakes) / n) } };
  };
  const pass = times => costs(times.length, async () => {
    const ms = [], trail = [];
    for (const et of times) {
      const start = performance.now();
      clock.setTime(et);
      while (streaming && (clock.holding || streaming.residency.readiness(et).status === 'pending')) await frame();
      // Two frames: the first runs the update, the second starts after it was presented.
      await frame();
      await frame();
      ms.push(performance.now() - start);
      // The rest of the trail may still be on its way.
      await settled();
      trail.push(performance.now() - start);
    }
    const summary = list => { list.sort((a, b) => a - b); const at = q => round(list[Math.floor(q * (list.length - 1))]); return { medianMs: at(0.5), p95Ms: at(0.95), worstMs: at(1) }; };
    return { ...summary(ms), wholeTrail: summary(trail) };
  });
  const spread = Array.from({ length: count }, (_, i) => from + (to - from) * ((i * 0.6180339887) % 1));
  const out = { count, first: await pass(spread), again: await pass(spread) };
  const middle = from + (to - from) * 0.75;
  out.nearby = await pass(Array.from({ length: count }, (_, i) => middle + i * 3600));
  out.backAndForth = await pass(Array.from({ length: count }, (_, i) => i % 2 ? middle : from + (to - from) * 0.1));
  await settled();
  // A drag asks for a new time every frame; only where it rests should be loaded.
  out.drag = await costs(1, async () => {
    const steps = 90, gaps = [];
    let last = performance.now();
    for (let i = 0; i <= steps; i++) { clock.setTime(from + (to - from) * (0.05 + 0.6 * i / steps)); await frame(); gaps.push(performance.now() - last); last = performance.now(); }
    const et = clock.requestedEt;
    while (streaming && (clock.holding || streaming.residency.readiness(et).status === 'pending')) await frame();
    await frame();
    gaps.sort((a, b) => a - b);
    return { steps, medianFrameMs: round(gaps[gaps.length >> 1]), worstFrameMs: round(gaps.at(-1)), afterRestMs: round(performance.now() - last) };
  });
  await settled();
  out.playback = await costs(1, async () => {
    const start = performance.now(), begin = clock.et, gaps = [];
    let last = start;
    clock.setRate(5 * 86400);
    clock.play();
    while (last - start < 8000) { await frame(); const now = performance.now(); gaps.push(now - last); last = now; }
    clock.pause();
    clock.setRate(1);
    gaps.sort((a, b) => a - b);
    return { days: round((clock.et - begin) / 86400), medianFrameMs: round(gaps[gaps.length >> 1]), p95FrameMs: round(gaps[Math.floor(0.95 * (gaps.length - 1))]), worstFrameMs: round(gaps.at(-1)) };
  });
  return out;
}, Number(values.seeks));
runs[0].memoryAfterSeeks = await memory(page);
let search = null;
if (values.search) {
  const [observer, target] = values.search.split(',');
  search = await page.evaluate(async bodies => {
    const { et } = window.renderer.timeController, start = performance.now();
    window.cosmo.upsertEventQuery({ id: 'measure', label: 'measure', enabled: true, visible: false, query: { id: 'measure', kind: 'closest-approach', bodies, window: { start: et - 15 * 86400, end: et + 15 * 86400 }, step: 3600, abcorr: 'NONE' } });
    const { status } = await window.cosmo.runEventQuery('measure', { timeoutMs: 120_000 });
    return { status, found: window.cosmo.getEventResultPage('measure').total, seconds: Number(((performance.now() - start) / 1000).toFixed(1)) };
  }, { observer, target });
  search.memory = await memory(page);
}
await page.close();

page = await newPage();
runs.push(await load('warm', page, catalog));
let afterSwitch = null;
if (values['switch-to']) {
  // The same page, through the app's own menu, so the old scene has to be released.
  const before = await memory(page), old = await page.evaluateHandle(() => window.renderer);
  await page.getByRole('button', { name: 'Open catalog', exact: true }).click();
  await page.locator('.catalog-list .row').filter({ hasText: values['switch-to'] }).first().click();
  await page.waitForFunction(previous => window.renderer && window.renderer !== previous, old, { timeout: 300_000 });
  await old.dispose();
  await page.evaluate(() => window.renderer.waitForInitialAssets());
  await page.waitForTimeout(3000);
  afterSwitch = { to: values['switch-to'], before, after: await memory(page) };
}

const result = { catalog, mobile: values.mobile, browser: `Chromium ${browser.version()}`, processor: os.cpus()[0]?.model ?? null, server: values.url, date: new Date().toISOString().slice(0, 10), runs, seeks, search, afterSwitch, errors };
await browser.close();
const text = `${JSON.stringify(result, null, 2)}\n`;
if (values.json) writeFileSync(values.json, text);
console.log(text);
