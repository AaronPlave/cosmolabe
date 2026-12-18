/**
 * Chunked Event Finder search (#440, PR #447) against an eager reference, on
 * the real Cassini kernels.
 *
 * The viewer searches a streamed catalog chunk by chunk (streamed-analysis.ts:
 * each chunk gets its own working set of kernels, padded, results clipped and
 * merged at the seams). This runs the same `chunkedProvider` in Node, with a
 * fresh CSPICE instance per chunk standing in for the analysis worker, and
 * compares its closest approaches with one eager search over every kernel the
 * window needs. The byte budget is chosen so a seam falls within a day of a
 * flyby, and one window holds a brief, deep flyby (Enceladus E2, 168 km).
 *
 *   node_modules/.bin/jiti scripts/check-chunked-events.mts [--server http://localhost:5199]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { createHeritageSpice, type HeritageSpice } from '../packages/frames/src/index.ts';
import type { KernelManifest, ManifestKernel } from '../apps/viewer/src/lib/kernel-residency.ts';
import { StreamedAnalysisPlan, chunkedProvider, type StreamedScope } from '../apps/viewer/src/lib/streamed-analysis.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOGS = resolve(ROOT, 'apps/viewer/test-catalogs');
const { values } = parseArgs({ options: { server: { type: 'string', default: 'http://localhost:5199' } } });
const manifest = JSON.parse(readFileSync(resolve(CATALOGS, 'cassini-mission.prepared.kernels.json'), 'utf8')) as KernelManifest;
const MANIFEST_URL = `${values.server}/test-catalogs/cassini-mission.prepared.kernels.json`;

const cache = new Map<string, Uint8Array>();
async function bytesOf(k: ManifestKernel): Promise<Uint8Array> {
  const hit = cache.get(k.name);
  if (hit) return hit;
  const url = k.url;
  const local = url.startsWith('../naif-prepared/') ? resolve(ROOT, 'apps/viewer/.naif-prepared', url.slice(17))
    : url.startsWith('../naif/') ? resolve(ROOT, 'apps/viewer/.naif-cache', url.slice(8)) : resolve(CATALOGS, url);
  let b: Uint8Array;
  if (existsSync(local)) b = readFileSync(local);
  else {
    const res = await fetch(new URL(url, MANIFEST_URL));
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    b = new Uint8Array(await res.arrayBuffer());
  }
  if (url.endsWith('.gz') && b[0] === 0x1f && b[1] === 0x8b) b = gunzipSync(b);
  if (k.residency === 'temporal' && k.kind === 'SPK') cache.set(k.name, b);
  return b;
}

async function instance(kernels: readonly ManifestKernel[]): Promise<HeritageSpice> {
  const s = await createHeritageSpice();
  for (const k of kernels) {
    if (k.kind === 'CK') continue; // positions only, as the plan's non-attitude scope
    const b = await bytesOf(k);
    await s.furnish({ type: 'buffer', data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, filename: k.name });
  }
  return s;
}

const DAY = 86400;
let failures = 0;
async function compare(label: string, target: string, startUtc: string, endUtc: string, step: number, budgetMB: number) {
  const plan = new StreamedAnalysisPlan(manifest, MANIFEST_URL, { budgetBytes: budgetMB * 1024 * 1024 });
  const probe = await createHeritageSpice();
  for (const k of manifest.kernels) if (k.name.endsWith('.tls')) await probe.furnish({ type: 'buffer', data: Uint8Array.from(await bytesOf(k)).buffer, filename: k.name });
  const window = { start: probe.str2et(startUtc), end: probe.str2et(endUtc) };
  const utc = (et: number) => probe.et2utc(et, 'ISOC', 1);

  const eager = await instance(plan.kernelsFor(window));
  const ref = (await eager.gfdist(target, 'NONE', 'CASSINI', 'LOCMIN', 0, 0, step, [window])).map((i) => [i.start, i.end]);

  const chunks = plan.chunks(window);
  let made = 0;
  const { provider } = chunkedProvider(plan, (scope: StreamedScope) => {
    made++;
    let s: HeritageSpice | null = null;
    const ready = instance(plan.kernelsFor(scope.window));
    const call = <T,>(f: (s: HeritageSpice) => T) => ready.then((x) => f((s = x)));
    return {
      provider: {
        gfdist: (...a: Parameters<HeritageSpice['gfdist']>) => call((x) => x.gfdist(...a)),
        gfsep: (...a: Parameters<HeritageSpice['gfsep']>) => call((x) => x.gfsep(...a)),
        gfoclt: (...a: Parameters<HeritageSpice['gfoclt']>) => call((x) => x.gfoclt(...a)),
        gfposc: (...a: Parameters<HeritageSpice['gfposc']>) => call((x) => x.gfposc(...a)),
      },
      states: async () => new Float64Array(),
      cancel() {},
      finish() { void s; },
    } as never;
  }, window);
  const got = (await provider.gfdist(target, 'NONE', 'CASSINI', 'LOCMIN', 0, 0, step, [window])).map((i) => [i.start, i.end]);

  const seams = chunks.slice(1).map((c) => c.start);
  const nearSeam = ref.map(([t]) => Math.min(...seams.map((s) => Math.abs(s - t)), Infinity));
  const worst = Math.max(0, ...ref.map(([t], i) => (got[i] ? Math.abs(got[i][0] - t) : Infinity)));
  const ok = got.length === ref.length && worst < 1e-3;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${chunks.length} chunks (${made} working sets), eager ${ref.length} minima, chunked ${got.length}, worst |dt| ${worst.toExponential(1)} s`);
  const range = (t: number) => {
    const p = eager.spkpos(target, t, 'J2000', 'NONE', 'CASSINI').position;
    return Math.hypot(p[0], p[1], p[2]);
  };
  // Titan: every flyby. Enceladus: the minima of an orbit are many; show the close ones.
  ref.forEach(([t], i) => {
    const r = range(t);
    if (target === 'ENCELADUS' && r > 20000) return;
    console.log(`   ${utc(t)}  ${r.toFixed(0).padStart(8)} km  nearest seam ${(nearSeam[i] / DAY).toFixed(2)} d${got[i] ? '' : '  MISSING in chunked'}`);
  });
  for (const extra of got.slice(ref.length)) console.log(`   extra in chunked: ${utc(extra[0])}`);
}

// Titan flybys over half a year of the tour: budgets small enough to split the
// window, one of them placing a seam near a flyby.
for (const mb of [6, 60, 400]) await compare(`Titan, 2005-01..2005-07, ${mb} MB/chunk`, 'TITAN', '2005-01-01T00:00', '2005-07-01T00:00', 3600, mb);
// A brief deep flyby inside a long window.
await compare('Enceladus E2 inside 2005-06..2005-09, 6 MB/chunk', 'ENCELADUS', '2005-06-01T00:00', '2005-09-01T00:00', 600, 6);
process.exit(failures ? 1 : 0);
