#!/usr/bin/env node
// Repeated captures against one-shot runs (#494 A10 and A11, docs/capture.md):
// time of a one-shot run, of a session's first picture and of the later ones,
// with the browser's peak memory. Not part of CI. Needs `npm run build:capture`.
//   node scripts/benchmark-capture.mjs [--only simple,cassini,cassini-jumps,moon] [--later 4] [--one-shot 3] [--soak 210] [--out file.json]
// --soak draws that many small pictures from one scene, then switches catalogs 20 times.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { browserMemory } from './lib/capture/browser.mjs';
import { validateRequest } from './lib/capture/request.mjs';
import { CaptureSession } from './lib/capture/session.mjs';

const { values: flags } = parseArgs({ options: { only: { type: 'string', default: 'simple,cassini,cassini-jumps,moon' }, later: { type: 'string', default: '4' }, 'one-shot': { type: 'string', default: '3' }, soak: { type: 'string' }, out: { type: 'string' } } });
const C = 'apps/viewer/test-catalogs';
const day = (start, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString();
const scene = (catalog, utc, viewpoint, widthPx = 1600, heightPx = 900) => validateRequest({ version: 1, mode: 'scene', catalog: `${C}/${catalog}.json`, time: { utc }, view: { viewpoint }, image: { widthPx, heightPx }, allowMissing: ['assets'], timeoutS: 600 });
/** Each picture has its own time, so none repeats the last. */
const SCENES = {
  simple: i => scene('earth-moon', day('2024-07-04T00:00:00Z', i), 'Lunar Orbit'),
  cassini: i => scene('cassini-mission', new Date(Date.parse('2004-10-26T15:00:00Z') + i * 600_000).toISOString(), 'Titan T-A flyby (2004-10-26)'),
  'cassini-jumps': i => scene('cassini-mission', ['2004-10-26T15:30:00Z', '2009-09-20T06:00:00Z', '2005-03-09T11:00:00Z', '2007-09-10T14:00:00Z', '2006-07-22T00:00:00Z'][i % 5], 'Titan T-A flyby (2004-10-26)'),
  moon: i => scene('fixtures/capture/moon-imagery', day('2026-03-20T12:00:00Z', i / 4), 'Sunlit side'),
};
const dir = mkdtempSync(join(tmpdir(), 'capture-benchmark-'));
const signal = new AbortController().signal;
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const seconds = ms => Number((ms / 1000).toFixed(2));
const megabytes = bytes => Math.round(bytes / 1e6);

/** Follow the browser's memory while a session works. */
function watchMemory(session) {
  let peak = 0, running = true;
  const watching = (async () => {
    while (running) {
      const browser = session.scene?.browser;
      if (browser) peak = Math.max(peak, await browserMemory(browser) ?? 0);
      await new Promise(done => setTimeout(done, 250));
    }
  })();
  return async () => { running = false; await watching; return megabytes(peak); };
}
/** The whole command, from its start to its exit. */
const oneShot = request => new Promise((done, fail) => {
  const started = performance.now();
  const child = spawn(process.execPath, ['scripts/capture.mjs', 'scene', '--request', '-', '--overwrite', '--out', join(dir, 'one.png')], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdout.resume();
  child.stdin.end(JSON.stringify(request));
  child.on('close', code => (code ? fail(new Error(`one-shot run: exit ${code}`)) : done(performance.now() - started)));
});
async function take(session, request) {
  const started = performance.now();
  const result = await session.take(request, { out: join(dir, 'picture.png'), overwrite: true, signal, log: () => {} });
  return { ms: performance.now() - started, result };
}

const report = { node: process.version, cpu: `${cpus().length} × ${cpus()[0].model}`, memoryGB: Math.round(totalmem() / 1e9), scenes: {} };
try {
  for (const name of flags.only.split(',').filter(Boolean)) {
    const request = SCENES[name];
    const alone = [];
    for (let i = 0; i < Number(flags['one-shot']); i++) alone.push(await oneShot(request(i)));
    const session = new CaptureSession({ mode: 'batch' });
    const peak = watchMemory(session);
    const taken = [];
    try {
      for (let i = 0; i <= Number(flags.later); i++) taken.push(await take(session, request(i)));
    } finally { report.peak = await peak(); await session.close(); }
    const [first, ...later] = taken;
    if (later.some(t => t.result.session.scene !== 'reused')) throw new Error(`${name}: a scene was loaded again`);
    report.graphics = first.result.browser.graphics.renderer;
    report.browser = first.result.browser.version;
    report.scenes[name] = { oneShotS: alone.map(seconds), firstS: seconds(first.ms), laterS: later.map(t => seconds(t.ms)), peakBrowserMB: report.peak,
      timesFaster: Number((median(alone) / median(later.map(t => t.ms))).toFixed(1)) };
    delete report.peak;
    process.stderr.write(`${name}: ${JSON.stringify(report.scenes[name])}\n`);
  }
  if (flags.soak) {
    const session = new CaptureSession({ mode: 'service' });
    const peak = watchMemory(session);
    const memory = [], loads = [], switches = [];
    const small = i => scene('fixtures/capture/spheres', day('2026-03-20T12:00:00Z', i / 24), i % 2 ? 'Front' : 'Side', 320, 240);
    try {
      for (let i = 0; i < Number(flags.soak); i++) {
        const { result } = await take(session, small(i));
        if (result.session.scene === 'loaded') loads.push(i);
        if (i % 20 === 0 || i === Number(flags.soak) - 1) memory.push(megabytes(await browserMemory(session.scene.browser)));
      }
      const others = [i => scene('earth-moon', day('2024-07-04T00:00:00Z', i), 'Lunar Orbit', 320, 240), i => scene('fixtures/capture/moon-terrain', day('2026-03-20T12:00:00Z', i / 4), 'Sunlit side', 320, 240), small];
      for (let i = 0; i < 21; i++) {
        await take(session, others[i % 3](i));
        if (i % 3 === 2) switches.push(megabytes(await browserMemory(session.scene.browser)));
      }
    } finally { report.soak = { pictures: Number(flags.soak), loadedAt: loads, memoryMB: memory, switches: 21, afterEachThreeSwitchesMB: switches, peakBrowserMB: await peak() }; await session.close(); }
    process.stderr.write(`soak: ${JSON.stringify(report.soak)}\n`);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (flags.out) writeFileSync(flags.out, `${JSON.stringify(report, null, 2)}\n`);
