/**
 * Do the prepared CK chunks (scripts/prepare-cassini-mission-kernels.mjs)
 * answer exactly like the original CK they were cut from?
 *
 * For every original that the prepared manifest splits and whose original and
 * chunks are both on disk:
 *
 * 1. Structural: the chunks, read in order, hold the original's segments in
 *    the original order, each with identical descriptor doubles, identical
 *    integer descriptors apart from the two data addresses, identical name and
 *    identical data words. Decoded sha256 matches the manifest.
 * 2. CSPICE: one instance with LSK, SCLK, FKs and the original; another with
 *    the same text kernels and the chunks in manifest order. Bus attitude
 *    (pxform CASSINI_SC_COORD -> J2000) and ckgp for -82000 at tolerances 0 and
 *    ~1 s, compared bit for bit (or failing identically) at: random interior
 *    epochs, every segment boundary and every chunk boundary at 0, +-1 ms,
 *    +-1 s, +-60 s, the midpoint of any gap between segments, and outside the
 *    file's coverage.
 *
 * 3. Planner: at epochs inside split files and at their seams with other
 *    CKs, the working set the streaming planner requires from each manifest
 *    (original vs prepared) answers spacecraft state, bus attitude and NAC
 *    attitude identically, at the epoch and +-30 min / +-12 h.
 *
 * Usage: [DE440S=path/to/de440s.bsp] node_modules/.bin/jiti scripts/check-prepared-ck-chunks.ts [--samples 200] [--corrupt]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { createSpiceBindings, type SpiceBindings } from 'cspice-wasm';
// @ts-expect-error -- plain .mjs helpers
import { readDaf } from './prepare-cassini-mission-kernels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_CATALOGS = resolve(ROOT, 'apps/viewer/test-catalogs');
const PREPARED_MANIFEST = resolve(TEST_CATALOGS, 'cassini-mission.prepared.kernels.json');
const ORIGINAL_MANIFEST = resolve(TEST_CATALOGS, 'cassini-mission.kernels.json');

interface Entry {
  name: string;
  url: string;
  kind: string;
  bytes: number;
  sha256?: string;
  coverage?: [number, number][];
  preparedFrom?: string;
  residency: string;
}

let preparedPath = PREPARED_MANIFEST;

function localPath(url: string): string {
  if (url.startsWith('../naif-prepared/')) return resolve(ROOT, 'apps/viewer/.naif-prepared', url.slice('../naif-prepared/'.length));
  if (url.startsWith('../naif/')) return resolve(ROOT, 'apps/viewer/.naif-cache', url.slice('../naif/'.length));
  return resolve(url.startsWith('objects/') ? dirname(preparedPath) : TEST_CATALOGS, url);
}

function load(url: string): Uint8Array {
  const raw = readFileSync(localPath(url));
  return new Uint8Array(url.endsWith('.gz') ? gunzipSync(raw) : raw);
}

type Answer = string;

function ask(s: SpiceBindings, et: number): Answer {
  const parts: string[] = [];
  try {
    parts.push(s.pxform('CASSINI_SC_COORD', 'J2000', et).join(','));
  } catch (err) {
    parts.push(`ERR ${(err as Error).message.split('\n')[0]}`);
  }
  for (const tol of [0, 256]) {
    try {
      const ticks = s.sce2c(-82, et);
      const r = s.ckgp(-82000, ticks, tol, 'J2000');
      parts.push(r.found ? `${r.cmat.join(',')}@${r.clkout}` : 'not found');
    } catch (err) {
      parts.push(`ERR ${(err as Error).message.split('\n')[0]}`);
    }
  }
  return parts.join(' | ');
}

async function main() {
  const { values } = parseArgs({ options: { samples: { type: 'string', default: '200' }, corrupt: { type: 'boolean' }, manifest: { type: 'string' } } });
  preparedPath = values.manifest ? resolve(values.manifest) : PREPARED_MANIFEST;
  const samples = Number(values.samples);
  const prepared = JSON.parse(readFileSync(preparedPath, 'utf8')).kernels as Entry[];
  const original = JSON.parse(readFileSync(ORIGINAL_MANIFEST, 'utf8')).kernels as Entry[];
  const text = original.filter((k) => ['LSK', 'SCLK', 'FK'].includes(k.kind));
  const groups = new Map<string, Entry[]>();
  for (const k of prepared) if (k.preparedFrom) groups.set(k.preparedFrom, [...(groups.get(k.preparedFrom) ?? []), k]);

  let totalQueries = 0;
  let totalMismatches = 0;
  for (const [from, chunks] of groups) {
    const orig = original.find((k) => k.name === from)!;
    if (!existsSync(localPath(orig.url)) || chunks.some((c) => !existsSync(localPath(c.url)))) {
      console.log(`${from}: skipped (original or chunks not on disk)`);
      continue;
    }
    const origBytes = load(orig.url);
    const chunkBytes = chunks.map((c) => load(c.url));

    // 1. Structural.
    chunks.forEach((c, i) => {
      if (chunkBytes[i].length !== c.bytes) throw new Error(`${c.name}: ${chunkBytes[i].length} bytes, manifest ${c.bytes}`);
      if (c.sha256 && createHash('sha256').update(chunkBytes[i]).digest('hex') !== c.sha256) throw new Error(`${c.name}: sha256 mismatch`);
    });
    const od = readDaf(origBytes);
    const cs = chunkBytes.map((b) => readDaf(b));
    const segs = cs.flatMap((d: ReturnType<typeof readDaf>) => d.segments.map((g: { raw: Buffer }) => ({ g, d })));
    if (segs.length !== od.segments.length) throw new Error(`${from}: ${segs.length} chunk segments vs ${od.segments.length}`);
    const addrOff = od.nd * 8 + (od.ni - 2) * 4;
    od.segments.forEach((o: { raw: Buffer; name: Buffer; ic: number[] }, i: number) => {
      const { g, d } = segs[i] as { g: { raw: Buffer; name: Buffer; ic: number[] }; d: { buf: Buffer; ni: number } };
      const strip = (raw: Buffer) => Buffer.concat([raw.subarray(0, addrOff), raw.subarray(addrOff + 8)]);
      if (!strip(o.raw).equals(strip(g.raw))) throw new Error(`${from} segment ${i}: descriptor differs`);
      if (!o.name.equals(g.name)) throw new Error(`${from} segment ${i}: name differs`);
      const ni = od.ni;
      const a = od.buf.subarray((o.ic[ni - 2] - 1) * 8, o.ic[ni - 1] * 8);
      const b = d.buf.subarray((g.ic[ni - 2] - 1) * 8, g.ic[ni - 1] * 8);
      if (!a.equals(b)) throw new Error(`${from} segment ${i}: data differs`);
    });

    // 2. CSPICE.
    const A = await createSpiceBindings();
    const B = await createSpiceBindings();
    for (const k of text) {
      const bytes = load(k.url);
      A.furnsh(k.name, bytes);
      B.furnsh(k.name, bytes);
    }
    A.furnsh(orig.name, origBytes);
    if (values.corrupt) {
      // Negative control: perturb every 1000th data word of the first chunk's
      // first segment in the copy CSPICE gets; the comparison must notice.
      const d = readDaf(chunkBytes[0]);
      const g = d.segments[0];
      const bad = new Uint8Array(chunkBytes[0]);
      const dv = new DataView(bad.buffer);
      for (let w = g.ic[d.ni - 2]; w < g.ic[d.ni - 2] + 40_000; w += 1000) dv.setFloat64((w - 1) * 8, dv.getFloat64((w - 1) * 8, true) * 1.000001, true);
      chunkBytes[0] = bad;
    }
    chunks.forEach((c, i) => B.furnsh(c.name, chunkBytes[i]));

    const sc = -82;
    const segWindows: [number, number][] = od.segments.map((g: { dc: number[] }) => [A.sct2e(sc, g.dc[0]), A.sct2e(sc, g.dc[1])]);
    const chunkEdges = chunks.flatMap((c) => (c.coverage ?? []).flat());
    const edges = [...segWindows.flat(), ...chunkEdges];
    const epochs: { et: number; why: string }[] = [];
    for (const e of edges) for (const d of [0, -1e-3, 1e-3, -1, 1, -60, 60]) epochs.push({ et: e + d, why: 'boundary' });
    const lo = Math.min(...segWindows.map((w) => w[0]));
    const hi = Math.max(...segWindows.map((w) => w[1]));
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < samples; i++) epochs.push({ et: lo + rand() * (hi - lo), why: 'interior' });
    // Gaps between consecutive segments (in time), and outside the file.
    const sorted = [...segWindows].sort((x, y) => x[0] - y[0]);
    let gaps = 0;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i][0] > sorted[i - 1][1]) {
        epochs.push({ et: (sorted[i][0] + sorted[i - 1][1]) / 2, why: 'gap' });
        gaps++;
      }
    }
    epochs.push({ et: lo - 3600, why: 'outside' }, { et: hi + 3600, why: 'outside' });

    let mismatches = 0;
    let found = 0;
    let gapHeld = 0;
    let interiorUnavailable = 0;
    for (const { et, why } of epochs) {
      const a = ask(A, et);
      const b = ask(B, et);
      totalQueries++;
      if (!a.startsWith('ERR')) found++;
      if (why === 'gap' && a.startsWith('ERR') && b.startsWith('ERR')) gapHeld++;
      if (why === 'interior' && a.startsWith('ERR') && b.startsWith('ERR')) interiorUnavailable++;
      if (a !== b) {
        mismatches++;
        if (mismatches <= 3) console.log(`  MISMATCH ${from} ${why} et=${et}\n    orig   ${a.slice(0, 160)}\n    chunks ${b.slice(0, 160)}`);
      }
    }
    totalMismatches += mismatches;
    console.log(
      `${from}: ${od.segments.length} segments -> ${chunks.length} chunks, structure identical; ` +
        `${epochs.length} epochs (${edges.length} edges x7, ${samples} interior, ${gaps} gaps, 2 outside): ` +
        `${mismatches} mismatches, ${found} with attitude, ${interiorUnavailable} interior epochs in interpolation gaps (unavailable in both), ` +
        `${gapHeld}/${gaps} segment gaps unavailable in both`,
    );
  }
  console.log(`total: ${totalQueries} epochs compared, ${totalMismatches} mismatches`);

  // 3. Whole manifests through the streaming planner: at epochs inside split
  // files and at their seams with other CKs, the working set each manifest
  // requires must answer identically (spacecraft state, bus and NAC attitude).
  const { parseKernelManifest, planResidency, DEFAULT_RESIDENCY_POLICY } = await import('../apps/viewer/src/lib/kernel-residency');
  const om = parseKernelManifest(JSON.parse(readFileSync(ORIGINAL_MANIFEST, 'utf8')));
  const pm = parseKernelManifest(JSON.parse(readFileSync(preparedPath, 'utf8')));
  const lskEntry = original.find((k) => k.kind === 'LSK')!;
  const clock = await createSpiceBindings();
  clock.furnsh(lskEntry.name, load(lskEntry.url));
  const planEpochs = [
    '1997-11-20T12:00:00', '1998-01-02T00:56:56', '1999-08-18T03:10:00', '2000-01-01T00:00:00',
    '2000-12-30T10:05:00', '2001-01-01T02:39:40', '2003-10-01T00:00:00', '2003-11-15T00:00:00',
    '2004-01-01T12:00:00', '2004-01-05T12:00:00',
  ];
  let planMismatch = 0;
  let planCompared = 0;
  for (const utc of planEpochs) {
    const et = clock.str2et(utc);
    const sets = [om, pm].map((m) =>
      planResidency(m, et, 0, new Set(), { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: 0 }).required.map((n) => m.kernels.find((k) => k.name === n)! as unknown as Entry),
    );
    if (sets.some((set) => set.some((k) => !existsSync(localPath(k.url)) && k.name !== 'de440s.bsp'))) {
      console.log(`  plan ${utc}: skipped (required files not on disk)`);
      continue;
    }
    const answers: string[][] = [];
    for (const set of sets) {
      const s = await createSpiceBindings();
      for (const k of set) {
        if (k.name === 'de440s.bsp' && process.env.DE440S) {
          s.furnsh(k.name, new Uint8Array(readFileSync(process.env.DE440S)));
          continue;
        }
        if (k.name === 'de440s.bsp' && load(k.url).length < 1000) continue; // LFS pointer: same omission on both sides
        s.furnsh(k.name, load(k.url));
      }
      const q = (fn: () => unknown) => {
        try {
          return JSON.stringify(fn());
        } catch (err) {
          return `ERR ${(err as Error).message.split('\n')[0]}`;
        }
      };
      const out: string[] = [];
      for (const d of [0, -1800, 1800, -43200, 43200]) {
        out.push(
          q(() => s.spkezr('CASSINI', et + d, 'J2000', 'NONE', 'SUN')),
          q(() => s.pxform('CASSINI_SC_COORD', 'J2000', et + d)),
          q(() => s.pxform('CASSINI_ISS_NAC', 'J2000', et + d)),
        );
      }
      answers.push(out);
    }
    const diff = answers[0].filter((a, i) => a !== answers[1][i]).length;
    const failed = answers[0].filter((a) => a.startsWith('ERR')).length;
    planCompared += answers[0].length;
    planMismatch += diff;
    console.log(`  plan ${utc}: original ${sets[0].length} files / prepared ${sets[1].length} files required; ${diff} of ${answers[0].length} answers differ (${failed} are errors in both)`);
  }
  console.log(`planner: ${planCompared} answers compared, ${planMismatch} differ`);
  if (planMismatch) process.exit(1);
  if (totalMismatches) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
