#!/usr/bin/env node
// Repeated captures against one-shot runs (#494 A10 and A11, docs/capture.md).
// Every request is drawn twice, both times by a command as a host would run
// it: `capture.mjs scene` alone, and `capture.mjs send` to a service that keeps
// its scene. Both are timed from the command's start to its exit, by step, and
// the memory of their browsers is sampled the same way. The two pictures are
// compared. Nothing may be missing from them, or the run says so.
// Not part of CI. Needs `npm run build:capture` and Linux for the memory; the
// Cassini scenes need the git-lfs files they draw.
//   node scripts/benchmark-capture.mjs [--only simple,cassini,cassini-jumps,moon] [--later 3] [--soak 210] [--out file.json]
// --soak draws that many small pictures from one scene, then switches catalogs 21 times.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { browserMemory, processBytes } from './lib/capture/browser.mjs';
import { validateRequest } from './lib/capture/request.mjs';
import { CaptureSession } from './lib/capture/session.mjs';
import { difference, executable, pixels, processesOf } from './lib/capture/testing.mjs';

const { values: flags } = parseArgs({ options: { only: { type: 'string', default: 'simple,cassini,cassini-jumps,moon' }, later: { type: 'string', default: '3' }, soak: { type: 'string' }, out: { type: 'string' } } });
const C = 'apps/viewer/test-catalogs';
const day = (start, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString();
const scene = (catalog, utc, viewpoint, widthPx = 1600, heightPx = 900) => validateRequest({ version: 1, mode: 'scene', catalog: `${C}/${catalog}.json`, time: { utc }, view: { viewpoint }, image: { widthPx, heightPx }, timeoutS: 600 });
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

/** A command whose browser is found by a mark in its environment. `heard` gets each line of its stderr with its time. */
function start(args, mark, heard) {
  const child = spawn(process.execPath, ['scripts/capture.mjs', ...args], { env: { ...process.env, COSMOLABE_CAPTURE_TEST: mark } });
  let rest = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8').on('data', text => {
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    for (const line of lines) heard(line, performance.now());
  });
  child.closed = new Promise(done => child.on('close', done));
  return child;
}
/** Sample the memory of a mark's browser until the returned function is called. */
function watchMemory(mark) {
  let peak = 0, running = true;
  const sample = async () => { peak = Math.max(peak, await processBytes(processesOf(mark).filter(pid => /chrom|headless/i.test(executable(pid))))); };
  const watching = (async () => { while (running) { await sample(); await new Promise(done => setTimeout(done, 200)); } })();
  return async () => { running = false; await watching; return megabytes(peak); };
}

/**
 * One command, from its start to its exit. `mark` is that of the process with the browser: its own, or the service's.
 * `lines` receives what that process says meanwhile.
 */
async function measure(args, request, out, mark, ownMark, lines) {
  const peak = watchMemory(mark);
  const started = performance.now();
  const child = start([...args, '--request', '-', '--out', out], ownMark, (line, at) => lines.push([line, at]));
  let stdout = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stdin.end(JSON.stringify(request));
  const code = await child.closed;
  const endToEnd = performance.now() - started;
  const peakBrowserMB = await peak();
  if (code) throw new Error(`${args[0]}: exit ${code}\n${stdout}`);
  const { status, missing = [], timingsMs, session, browser } = JSON.parse(stdout);
  const at = text => lines.find(([line]) => line.includes(text))?.[1];
  const between = (from, to) => (at(from) === undefined ? 0 : at(to) - at(from));
  const steps = {
    // Launching it and opening its page.
    browserStart: between('starting the browser', 'loading the catalog'),
    load: timingsMs.load,
    putBack: between('putting the scene back', 'placing the clock'),
    place: between('placing the clock', 'drawing') - timingsMs.settle,
    settle: timingsMs.settle, draw: timingsMs.draw,
  };
  steps.other = endToEnd - Object.values(steps).reduce((a, b) => a + b, 0);
  return { status, missing, scene: session?.scene ?? 'one-shot', endToEndS: seconds(endToEnd), stepsS: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, seconds(v)])), peakBrowserMB, browser };
}

/** Follow the browser's memory while a session works. */
function watchSession(session) {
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
async function take(session, request) {
  const started = performance.now();
  const result = await session.take(request, { out: join(dir, 'picture.png'), overwrite: true, signal, log: () => {} });
  return { ms: performance.now() - started, result };
}

const report = { node: process.version, cpu: `${cpus().length} × ${cpus()[0].model}`, memoryGB: Math.round(totalmem() / 1e9), scenes: {} };
/** The table's figures of some measured pictures: medians, and the highest memory. */
const summary = list => ({
  endToEndS: median(list.map(m => m.endToEndS)),
  stepsS: Object.fromEntries(Object.keys(list[0].stepsS).map(k => [k, median(list.map(m => m.stepsS[k]))])),
  peakBrowserMB: Math.max(...list.map(m => m.peakBrowserMB)),
  status: list.every(m => m.status === 'complete') ? 'complete' : `DEGRADED: ${list.filter(m => m.status !== 'complete').length} of ${list.length}`,
});
try {
  for (const name of flags.only.split(',').filter(Boolean)) {
    const mark = randomUUID(), service = `bench-${mark.slice(0, 8)}`;
    let lines = [];
    const serving = start(['serve', '--name', service, '--out-dir', dir], mark, (line, at) => lines.push([line, at]));
    await new Promise(done => { serving.stdout.once('data', done); void serving.closed.then(done); });
    const pairs = [];
    try {
      for (let i = 0; i <= Number(flags.later); i++) {
        const request = SCENES[name](i);
        const files = ['alone', 'kept'].map(how => join(dir, `${name}-${how}-${i}.png`));
        const own = randomUUID();
        // While one is measured the other's browser is not there, or is at rest.
        const alone = await measure(['scene'], request, files[0], own, own, []);
        lines.length = 0;
        const kept = await measure(['send', '--name', service], request, files[1], mark, randomUUID(), lines);
        const { max, changed } = difference(...await Promise.all(files.map(f => pixels(readFileSync(f)))));
        pairs.push({ time: request.time.utc, alone, kept, pixelsOver2: changed, largestDifference: max });
        process.stderr.write(`${name} ${i}: one-shot ${alone.endToEndS} s ${alone.peakBrowserMB} MB ${alone.status}, ${kept.scene} ${kept.endToEndS} s ${kept.peakBrowserMB} MB ${kept.status}, ${changed * 100} % of pixels differ\n`);
      }
    } finally { serving.kill('SIGTERM'); await serving.closed; }
    const [first, ...later] = pairs;
    if (later.some(p => p.kept.scene !== 'reused')) throw new Error(`${name}: a scene was loaded again`);
    report.graphics = first.alone.browser.graphics.renderer;
    report.browser = first.alone.browser.version;
    for (const { alone, kept } of pairs) { delete alone.browser; delete kept.browser; }
    report.scenes[name] = {
      first: { oneShot: summary([first.alone]), service: summary([first.kept]) },
      later: { requests: later.length, oneShot: summary(later.map(p => p.alone)), service: summary(later.map(p => p.kept)),
        timesFaster: Number(median(later.map(p => p.alone.endToEndS / p.kept.endToEndS)).toFixed(1)) },
      pairs,
    };
    process.stderr.write(`${name}: ${JSON.stringify({ first: report.scenes[name].first, later: report.scenes[name].later })}\n`);
  }
  if (flags.soak) {
    const session = new CaptureSession({ mode: 'service' });
    const peak = watchSession(session);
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
