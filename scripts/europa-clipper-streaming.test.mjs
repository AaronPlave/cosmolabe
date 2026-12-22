/**
 * Streaming Europa Clipper's kernels (#410): cutting a trajectory by time loses
 * nothing, and what the viewer loads at an epoch answers exactly like the full
 * stack. The first part runs on made-up kernels with the same traps as the real
 * ones; the second needs the NAIF files and runs in CI.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings } from 'cspice-wasm';
import { parseKernelManifest } from '../apps/viewer/src/lib/kernel-residency.ts';
import { residencyArchive } from '../apps/viewer/src/lib/kernel-archive.ts';
import { KernelStreaming } from '../apps/viewer/src/lib/kernel-streaming.ts';
import { StreamedAnalysisPlan } from '../apps/viewer/src/lib/streamed-analysis.ts';
import { compareWithEager, manifestText, QUERIES, readStack, STREAMING } from './build-europa-clipper-streaming.mjs';
import { PATHS } from './build-europa-clipper-mission.mjs';
import { ARRAYS, BUS, CLOCK } from './lib/clipper-attitude.mjs';
import { buildStreaming, eagerStack, MANIFEST_FILE } from './lib/clipper-streaming.mjs';
import { splitSpk } from './lib/spk-split.mjs';
import { readDaf, writeDafSubset } from './prepare-streamed-kernels.mjs';
import { answer, compareAt, compareTrails, hardEpochs, streamedPool } from './lib/streamed-oracle.mjs';

const CATALOGS = dirname(PATHS.catalog), DAY = 86400;
const REFERENCE = 'ref_trj_300101_310101_TEST_scpse.bsp', NAVIGATION = ['trj_300201-300401-dco3002010000-cruise-predict-OD199-v1.bsp', 'trj_300301-300601-dco3003010000-cruise-predict-OD200-v1.bsp'];

/** One kernel from several one-segment ones, which is all that the CSPICE writers here make. */
function joinKernels(name, files) {
  const parts = files.map(readDaf), segments = [];
  let words = 0;
  for (const { buf, ni, segments: own } of parts) {
    segments.push(...own.map(s => ({ ...s, ic: s.ic.map((v, i) => i < ni - 2 ? v : v + words) })));
    words += buf.length / 8;
  }
  return writeDafSubset({ ...parts[0], buf: Buffer.concat(parts.map(p => p.buf)) }, segments, name);
}

describe('streamed Europa Clipper kernels, on made-up data', () => {
  const text = JSON.parse(readFileSync(PATHS.selection, 'utf8')).text;
  const root = mkdtempSync(join(tmpdir(), 'clipper-stream-'));
  let spice, stack, manifest, eager, span, start;
  const read = k => readFileSync(join(root, k.url));

  beforeAll(async () => {
    spice = await createSpiceBindings();
    const write = (url, bytes) => { mkdirSync(dirname(join(root, url)), { recursive: true }); writeFileSync(join(root, url), bytes); };
    const outputs = { planned: { name: 'clipper-attitude-planned.bc' }, flown: { name: 'clipper-attitude-flown.bc' } };
    stack = eagerStack({ text, trajectories: [REFERENCE, ...NAVIGATION].map(name => ({ name })), attitude: { outputs } });
    for (const k of stack.filter(k => !/(scpse|OD\d+-v1)\.bsp$|\.bc$/.test(k.url))) {
      mkdirSync(dirname(join(root, k.url)), { recursive: true });
      copyFileSync(resolve(CATALOGS, k.url), join(root, k.url));
      if (!k.url.endsWith('.bsp')) spice.furnsh(k.name, read(k));
    }
    start = spice.str2et('2030-01-01');
    span = [start, start + 365 * DAY];
    // One file, several bodies on chained centers, uneven steps, and an offset that shows which file answered.
    const series = (file, segments) => joinKernels(file, segments.map(({ body, center, from, to, step, offset = 0, period, radius }) => {
        const ets = [from];
        while (ets.at(-1) < to) ets.push(Math.min(to, ets.at(-1) + step * (1 + 0.5 * Math.sin(ets.length))));
        const w = 2 * Math.PI / period, states = Float64Array.from(ets.flatMap(et => {
          const a = w * (et - start);
          return [radius * Math.cos(a), radius * Math.sin(a), offset, -radius * w * Math.sin(a), radius * w * Math.cos(a), 0];
        }));
        spice.writeSpkType13('one.bsp', body, center, 'J2000', `${body}`, 7, Float64Array.from(ets), states);
        return Buffer.from(spice.readKernelBytes('one.bsp'));
      }));
    const jovian = (from, to) => [
      { body: 5, center: 10, from, to, step: 4 * DAY, period: 4333 * DAY, radius: 7.8e8 },
      { body: 599, center: 5, from, to, step: DAY, period: 7 * DAY, radius: 200 },
      { body: 502, center: 5, from, to, step: 3 * 3600, period: 3.55 * DAY, radius: 671_000 },
    ];
    const craft = (from, to, offset) => ({ body: -159, center: 5, from, to, step: 1800, offset, period: 21 * DAY, radius: 1.2e6 });
    write(stack.find(k => k.name === REFERENCE).url, series(REFERENCE, [...jovian(...span), craft(...span, 0)]));
    // The later of two overlapping solutions has to win, and each has a gap-free end inside the reference.
    NAVIGATION.forEach((name, i) => {
      const from = start + (31 + 28 * i) * DAY, to = from + (59 + 33 * i) * DAY;
      write(stack.find(k => k.name === name).url, series(name, [craft(from, to, 500 * (i + 1))]));
    });
    // Pointing with a long gap, short gaps, and one array missing where the other is there.
    const windows = { flown: [[0, 20], [20.001, 40], [45, 60]], planned: [[60, 100]] };
    for (const kind of ['planned', 'flown']) {
      const { name } = outputs[kind], parts = [];
      for (const inst of [BUS, ...ARRAYS]) for (const [a, b] of inst === ARRAYS[1] ? windows[kind].slice(0, 2) : windows[kind]) {
        const ticks = Float64Array.from({ length: 30 }, (_, i) => spice.sce2c(CLOCK, start + (a + (b - a) * i / 29) * DAY));
        const q = Float64Array.from([...ticks].flatMap((_, i) => { const h = 0.05 * i + inst / 1e6; return [Math.cos(h), 0, 0, Math.sin(h)]; }));
        spice.writeCk03('one.bc', inst, inst === BUS ? 'J2000' : 'EUROPAM_SA_BASE', `${kind} ${a}`, ticks, q, null, ticks.slice(0, 1));
        parts.push(Buffer.from(spice.readKernelBytes('one.bc')));
      }
      write(stack.find(k => k.name === name).url, joinKernels(name, parts));
    }
    manifest = await buildStreaming(stack, { root, pieces: join(root, 'kernels/europa-clipper/streamed'), catalog: 'europa-clipper.json', span, pieceBytes: 200_000 });
    eager = await createSpiceBindings();
    for (const k of stack) eager.furnsh(k.name, read(k));
  }, 120_000);

  it('cuts the reference into pieces that meet, and answers from them to the last bit', async () => {
    const bytes = read(stack.find(k => k.name === REFERENCE));
    const pieces = await splitSpk(bytes, { name: REFERENCE, maxBytes: 200_000, standing: [599] });
    expect(pieces[0]).toMatchObject({ name: REFERENCE.replace('.bsp', '.p00.bsp'), standing: true, start: span[0], end: span[1] });
    const parts = pieces.slice(1);
    expect(parts.length).toBeGreaterThan(4);
    parts.forEach((p, i) => { expect(p.bytes.length).toBeLessThanOrEqual(200_000); if (i) expect(p.start).toBe(parts[i - 1].end); });
    expect([parts[0].start, parts.at(-1).end]).toEqual(span);
    const whole = await createSpiceBindings();
    whole.furnsh('whole.bsp', bytes);
    for (const p of parts) {
      const one = await createSpiceBindings();
      one.furnsh(p.name, p.bytes);
      for (const u of [0, 1e-9, 0.31, 0.5, 0.77, 1 - 1e-9, 1]) for (const [body, center] of [['-159', '5'], ['502', '5'], ['5', '10']]) {
        const et = p.start + (p.end - p.start) * u;
        expect(one.spkezr(body, et, 'J2000', 'NONE', center), `${p.name} ${body} at ${u}`).toEqual(whole.spkezr(body, et, 'J2000', 'NONE', center));
      }
    }
  });

  it('writes a manifest the viewer accepts, with the long files always loaded', () => {
    parseKernelManifest(JSON.parse(manifestText(manifest)));
    expect(JSON.parse(manifestText(manifest))).toEqual(JSON.parse(JSON.stringify(manifest)));
    const kind = Object.fromEntries(manifest.kernels.map(k => [k.name, k.residency]));
    for (const name of ['naif0012.tls', 'de440s.p01.bsp', REFERENCE.replace('.bsp', '.p00.bsp'), 'clipper-attitude-flown.bc']) expect(kind[name], name).toBe('baseline');
    for (const name of [REFERENCE.replace('.bsp', '.p01.bsp'), ...NAVIGATION]) expect(kind[name], name).toBe('temporal');
    // Every binary says where it came from, and every kernel is identified.
    expect(manifest.kernels.filter(k => !k.sha256)).toEqual([]);
    expect(manifest.kernels.find(k => k.name === 'de440s.p01.bsp')).toMatchObject({ sourceUrl: expect.stringMatching(/^https:\/\/naif/), cutFrom: { name: 'de440s.bsp' } });
    expect(manifest.kernels.find(k => k.name === 'de440s.p01.bsp').bytes).toBeLessThan(5e6);
  });

  it('answers like the full stack forward, backward and after long jumps', async () => {
    const pool = await streamedPool(manifest, read);
    const epochs = hardEpochs(manifest, span, { spread: 60 });
    const jumps = epochs.map((_, i) => epochs[Math.floor(epochs.length * ((i * 0.6180339887498949) % 1))]);
    for (const list of [epochs, [...epochs].reverse(), jumps]) {
      const result = compareAt(eager, pool, list, QUERIES);
      expect(result.differences).toEqual([]);
      // Both kinds of answer are in the sample: values, and pointing that does not exist.
      expect(result.refusals).toBeGreaterThan(20);
      expect(result.answers - result.refusals).toBeGreaterThan(result.refusals);
    }
    expect(pool.loaded.length).toBeLessThan(manifest.kernels.length);
  }, 120_000);

  it('holds the whole trail at every clock position', async () => {
    const pool = await streamedPool(manifest, read);
    const epochs = Array.from({ length: 12 }, (_, i) => span[0] + (span[1] - span[0]) * i / 11);
    expect(compareTrails(eager, pool, epochs, () => [45 * DAY, 15 * DAY], span, [QUERIES[0], QUERIES[3]]).differences).toEqual([]);
  }, 60_000);

  it('would notice a wrong order or a missing piece', async () => {
    const epochs = hardEpochs(manifest, span, { spread: 60 });
    const [a, b] = NAVIGATION.map(n => manifest.kernels.findIndex(k => k.name === n));
    const swapped = [...manifest.kernels];
    [swapped[a], swapped[b]] = [swapped[b], swapped[a]];
    const lacking = manifest.kernels.filter(k => k.name !== REFERENCE.replace('.bsp', '.p03.bsp'));
    for (const kernels of [swapped, lacking]) {
      const broken = { ...manifest, kernels: kernels.map((k, order) => ({ ...k, order })) };
      expect(compareAt(eager, await streamedPool(broken, read), epochs, QUERIES).wrong).toBeGreaterThan(0);
    }
  }, 60_000);

  it('gives a search in a worker the same kernels as the full stack for its window', async () => {
    const plan = new StreamedAnalysisPlan(manifest, 'https://example.org/manifest.json');
    const window = { start: start + 85 * DAY, end: start + 95 * DAY };
    const worker = await createSpiceBindings();
    for (const k of plan.kernelsFor(window, true)) worker.furnsh(k.name, read(k));
    for (let i = 0; i <= 20; i++) for (const [name, query] of QUERIES) {
      const et = window.start + (window.end - window.start) * i / 20;
      expect(answer(() => query(worker, et)), name).toBe(answer(() => query(eager, et)));
    }
  });

  it('reports a gap for each array on its own, not hidden by the other', () => {
    const archive = residencyArchive(manifest, () => 'resident');
    const at = (id, day) => archive.ckIndex(id).readinessAt(start + day * DAY);
    expect([at(ARRAYS[0], 50), at(ARRAYS[1], 50), at(BUS, 50), at(BUS, 42)]).toEqual(['resident', 'uncovered', 'resident', 'uncovered']);
  });

  it('packages into a product that says where each piece came from', () => {
    const indexed = join(root, MANIFEST_FILE), product = join(root, 'product');
    writeFileSync(indexed, manifestText(manifest));
    const run = spawnSync(process.execPath, ['scripts/prepare-streamed-kernels.mjs', '--manifest', indexed, '--publication-dir', product, '--level', '1'], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const coverage = parseKernelManifest(JSON.parse(readFileSync(join(product, 'coverage.json'), 'utf8')));
    expect(coverage.kernels.map(k => [k.name, k.residency, k.sha256])).toEqual(manifest.kernels.map(k => [k.name, k.residency, k.sha256]));
    const flown = coverage.kernels.find(k => k.name === 'clipper-attitude-flown.bc');
    // The fetch script reads the reduced pointing from here.
    expect(flown.url).toBe('objects/clipper-attitude-flown.bc.gz');
    expect(flown.ck).toEqual(manifest.kernels.find(k => k.name === flown.name).ck);
    expect(gunzipSync(readFileSync(join(product, flown.url))).equals(read(manifest.kernels.find(k => k.name === flown.name)))).toBe(true);
    expect(coverage.kernels.find(k => k.name === 'de440s.p01.bsp').cutFrom.name).toBe('de440s.bsp');
  }, 60_000);

  it('marks on the timeline only pointing gaps wide enough to see', () => {
    const archive = residencyArchive(manifest, () => 'absent');
    const gaps = (id, a, b) => KernelStreaming.prototype.attitudeGaps.call({ manifest, archive }, id, start + a * DAY, start + b * DAY).map(g => g.map(et => Math.round((et - start) / DAY * 1000) / 1000));
    expect(gaps(BUS, 0, 60)).toEqual([[40, 45]]);
    expect(gaps(BUS, 19.99, 20.01)).toEqual([[20, 20.001]]);
    // One array's missing stretch is its own, not the spacecraft's.
    expect(gaps(ARRAYS[1], 0, 60)).toEqual([[40, 60]]);
  });
});

const available = existsSync(STREAMING.manifest) && JSON.parse(readFileSync(PATHS.selection, 'utf8')).trajectories.every(k => existsSync(resolve(PATHS.kernels, 'europa-clipper', k.name)));

describe.skipIf(!available && !process.env.CI)('streamed Europa Clipper kernels, on the NAIF files', () => {
  it('has a current manifest that answers exactly like the full stack', async () => {
    const { stack, span } = await readStack();
    const manifest = await buildStreaming(stack, { root: CATALOGS, pieces: STREAMING.pieces, catalog: 'europa-clipper.json', span });
    expect(readFileSync(resolve(CATALOGS, MANIFEST_FILE), 'utf8') === manifestText(manifest), 'run build-europa-clipper-streaming.mjs build').toBe(true);
    const result = await compareWithEager(stack, manifest, span, JSON.parse(readFileSync(PATHS.catalog, 'utf8')));
    for (const [name, r] of Object.entries(result)) {
      expect(r.differences, name).toEqual([]);
      expect(r.answers, name).toBeGreaterThan(1000);
    }
  }, 600_000);
});
