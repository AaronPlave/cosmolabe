/**
 * Original vs prepared Cassini kernels (#440, PR #447), measured in Node.
 *
 * 1. Compression: gzip -6/-9, Brotli (q9) and zstd (level 3/19, when this
 *    Node has it) over a representative sample of archive files: cruise
 *    reconstructed CKs, tour reconstructed CKs and SPKs. Ratio = decoded /
 *    encoded bytes; time is single-threaded compression wall time.
 * 2. Working sets: at a handful of epochs, the kernels the streaming planner
 *    requires (planResidency, rate 0, no prefetch) from each manifest, then a
 *    fresh CSPICE instance furnishing them: transfer bytes, decoded bytes,
 *    gunzip time, furnish time per file (worst and total), and process memory
 *    while furnishing (peak and post-GC RSS growth of a fresh child process
 *    per case, so instances do not share a heap). Only epochs whose
 *    required files are all on disk for both manifests are measured.
 *
 * Usage: node_modules/.bin/jiti scripts/measure-prepared-kernels.ts [--json out.json] [--skip-compression]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as zlib from 'node:zlib';
import { createSpiceBindings } from 'cspice-wasm';
import { DEFAULT_RESIDENCY_POLICY, planResidency, type KernelManifest, type ManifestKernel } from '../apps/viewer/src/lib/kernel-residency';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_CATALOGS = resolve(ROOT, 'apps/viewer/test-catalogs');
const original = JSON.parse(readFileSync(resolve(TEST_CATALOGS, 'cassini-mission.kernels.json'), 'utf8')) as KernelManifest;
const prepared = JSON.parse(readFileSync(resolve(TEST_CATALOGS, 'cassini-mission.prepared.kernels.json'), 'utf8')) as KernelManifest;

function localPath(url: string): string {
  if (url.startsWith('../naif-prepared/')) return resolve(ROOT, 'apps/viewer/.naif-prepared', url.slice('../naif-prepared/'.length));
  if (url.startsWith('../naif/')) return resolve(ROOT, 'apps/viewer/.naif-cache', url.slice('../naif/'.length));
  return resolve(TEST_CATALOGS, url);
}

const SAMPLE = [
  // cruise reconstructed CKs
  '97288_98002rc.bc', '99182_99274rc.bc', '01001_01091rc.bc',
  // tour reconstructed CKs
  '04179_04183ra.bc', '05192_05197ra.bc', '06057_06062ra.bc', '07102_07107ra.bc', '08072_08077ra.bc', '13193_13198ra.bc',
  // SPKs: cruise, tour reconstructions, satellite ephemeris
  'co_1997319_99311_i_cru_v1.bsp', 'co_1999312_01066_o_cru_v1.bsp', '200128RU_SCPSE_05004_05057.bsp',
  '200128RU_SCPSE_07007_07022.bsp', '200128RU_SCPSE_12126_12151.bsp', 'sat359_97288_04003.bsp',
];

function timed<T>(fn: () => T): [T, number] {
  const t0 = performance.now();
  const v = fn();
  return [v, performance.now() - t0];
}

function compression() {
  const codecs: [string, (b: Buffer) => Buffer][] = [
    ['gzip-6', (b) => zlib.gzipSync(b, { level: 6 })],
    ['gzip-9', (b) => zlib.gzipSync(b, { level: 9 })],
    ['brotli-9', (b) => zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length } })],
  ];
  const z = zlib as unknown as { zstdCompressSync?: (b: Buffer, o?: unknown) => Buffer; constants: Record<string, number> };
  if (z.zstdCompressSync) {
    codecs.push(['zstd-3', (b) => z.zstdCompressSync!(b, { params: { [z.constants.ZSTD_c_compressionLevel]: 3 } })]);
    codecs.push(['zstd-19', (b) => z.zstdCompressSync!(b, { params: { [z.constants.ZSTD_c_compressionLevel]: 19 } })]);
  }
  const groups: Record<string, { files: number; bytes: number; out: Record<string, { bytes: number; ms: number }> }> = {};
  const rows: unknown[] = [];
  for (const name of SAMPLE) {
    const k = original.kernels.find((x) => x.name === name);
    if (!k || !existsSync(localPath(k.url))) {
      process.stderr.write(`  ${name}: not on disk, skipped\n`);
      continue;
    }
    const bytes = readFileSync(localPath(k.url));
    const group = k.kind === 'SPK' ? 'SPK' : /rc\.bc$/.test(name) ? 'cruise CK (rc)' : 'tour CK (ra)';
    const g = (groups[group] ??= { files: 0, bytes: 0, out: {} });
    g.files++;
    g.bytes += bytes.length;
    const row: Record<string, unknown> = { name, group, bytes: bytes.length };
    for (const [codec, fn] of codecs) {
      const [out, ms] = timed(() => fn(bytes));
      const o = (g.out[codec] ??= { bytes: 0, ms: 0 });
      o.bytes += out.length;
      o.ms += ms;
      row[codec] = { bytes: out.length, ratio: +(bytes.length / out.length).toFixed(3), ms: Math.round(ms) };
    }
    // Decode cost of the format the prepared assets use.
    const gz = zlib.gzipSync(bytes, { level: 9 });
    row.gunzipMs = Math.round(timed(() => zlib.gunzipSync(gz))[1]);
    rows.push(row);
    process.stderr.write(`  ${name} ${(bytes.length / 1e6).toFixed(1)} MB done\n`);
  }
  const summary = Object.fromEntries(
    Object.entries(groups).map(([group, g]) => [
      group,
      {
        files: g.files,
        MB: +(g.bytes / 1e6).toFixed(1),
        ...Object.fromEntries(
          Object.entries(g.out).map(([codec, o]) => [codec, { ratio: +(g.bytes / o.bytes).toFixed(2), MBps: +(g.bytes / 1e6 / (o.ms / 1000)).toFixed(0) }]),
        ),
      },
    ]),
  );
  return { rows, summary };
}

const EPOCHS = [
  '1997-11-20T12:00:00', // early cruise
  '1999-08-18T03:10:00', // Earth flyby
  '2000-03-01T00:00:00', // cruise
  '2000-12-30T10:05:00', // Jupiter closest approach
  '2003-11-15T00:00:00', // approach (03236_04002ra, 227 MB original)
  '2005-07-14T19:55:00', // Enceladus E2 (tour; no split files)
  '2007-09-10T14:16:00', // Iapetus
];

/**
 * One epoch from one manifest, in this process: meant to run in a fresh child
 * so RSS deltas are not muddied by earlier instances.
 */
async function measureCase(utc: string, label: 'original' | 'prepared') {
  const m = label === 'original' ? original : prepared;
  const text = original.kernels.filter((k) => ['LSK', 'SCLK', 'FK', 'PCK'].includes(k.kind));
  const s = await createSpiceBindings();
  for (const k of text) s.furnsh(k.name, new Uint8Array(readFileSync(localPath(k.url))));
  const et = s.str2et(utc);
  const need = planResidency(m, et, 0, new Set(), { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: 0 }).required;
  const temporal = need.map((n) => m.kernels.find((k) => k.name === n)!).filter((k) => k.residency === 'temporal');
  const missing = temporal.filter((k) => !existsSync(localPath(k.url)));
  if (missing.length) return { skipped: `${missing.length} required files not on disk` };
  (globalThis as { gc?: () => void }).gc?.();
  const before = process.memoryUsage();
  let gunzipMs = 0;
  let furnishMs = 0;
  let worstFurnishMs = 0;
  let transfer = 0;
  let decoded = 0;
  let peakRss = before.rss;
  for (const k of temporal as ManifestKernel[]) {
    const raw = readFileSync(localPath(k.url));
    transfer += raw.length;
    const [bytes, gms] = k.url.endsWith('.gz') ? timed(() => zlib.gunzipSync(raw)) : [raw, 0];
    gunzipMs += gms;
    decoded += bytes.length;
    const [, fms] = timed(() => s.furnsh(k.name, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
    furnishMs += fms;
    worstFurnishMs = Math.max(worstFurnishMs, fms);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  let attitude = 'ok';
  try {
    s.pxform('CASSINI_SC_COORD', 'J2000', et);
  } catch {
    attitude = 'unavailable';
  }
  (globalThis as { gc?: () => void }).gc?.();
  const after = process.memoryUsage();
  peakRss = Math.max(peakRss, after.rss);
  return {
    files: temporal.length,
    names: temporal.map((k) => k.name),
    transferMB: +(transfer / 1e6).toFixed(1),
    decodedMB: +(decoded / 1e6).toFixed(1),
    gunzipMs: Math.round(gunzipMs),
    furnishMs: Math.round(furnishMs),
    worstFurnishMs: Math.round(worstFurnishMs),
    rssPeakDeltaMB: Math.round((peakRss - before.rss) / 1e6),
    rssAfterGcDeltaMB: Math.round((after.rss - before.rss) / 1e6),
    attitude,
  };
}

function workingSets() {
  const out: unknown[] = [];
  const self = fileURLToPath(import.meta.url);
  const jiti = resolve(ROOT, 'node_modules/jiti/lib/jiti-cli.mjs');
  for (const utc of EPOCHS) {
    const row: Record<string, unknown> = { utc };
    for (const label of ['original', 'prepared'] as const) {
      const json = execFileSync(process.execPath, ['--expose-gc', jiti, self, '--case', `${utc},${label}`], { encoding: 'utf8', maxBuffer: 1 << 24 });
      row[label] = JSON.parse(json.trim().split('\n').at(-1)!);
    }
    out.push(row);
    process.stderr.write(`  ${utc}: ${JSON.stringify(row)}\n`);
  }
  return out;
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: 'string' }, 'skip-compression': { type: 'boolean' }, case: { type: 'string' } } });
  if (values.case) {
    const [utc, label] = values.case.split(',');
    console.log(JSON.stringify(await measureCase(utc, label as 'original' | 'prepared')));
    return;
  }
  const result: Record<string, unknown> = { node: process.version };
  if (!values['skip-compression']) {
    result.compression = compression();
    console.log(JSON.stringify((result.compression as { summary: unknown }).summary, null, 1));
  }
  result.workingSets = workingSets();
  const totals = (m: KernelManifest, f: (k: ManifestKernel) => boolean) => ({
    files: m.kernels.filter(f).length,
    decodedMB: +(m.kernels.filter(f).reduce((s, k) => s + (k.bytes ?? 0), 0) / 1e6).toFixed(0),
    transferMB: +(m.kernels.filter(f).reduce((s, k) => s + (k.transferBytes ?? k.bytes ?? 0), 0) / 1e6).toFixed(0),
  });
  const isPrepared = (k: ManifestKernel) => (k as unknown as { source?: string }).source === 'prepared';
  result.manifests = {
    original: totals(original, () => true),
    prepared: totals(prepared, () => true),
    preparedEntriesOnly: totals(prepared, isPrepared),
    largestTemporal: {
      original: Math.max(...original.kernels.filter((k) => k.residency === 'temporal').map((k) => k.bytes ?? 0)),
      preparedPreparedOnly: Math.max(...prepared.kernels.filter((k) => k.residency === 'temporal' && isPrepared(k)).map((k) => k.bytes ?? 0)),
    },
  };
  console.log(JSON.stringify(result.manifests, null, 1));
  if (values.json) writeFileSync(values.json, JSON.stringify(result, null, 1) + '\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
