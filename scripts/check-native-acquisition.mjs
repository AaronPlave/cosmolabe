#!/usr/bin/env node
/**
 * One acquisition, three attitude sources, against eager CSPICE (#457).
 *
 *   node scripts/check-native-acquisition.mjs --manifest <staging>/indexed.json \
 *     --start 2009-10-20T00:06:45.108 --stop 2009-10-20T00:07:07.295 \
 *     --instrument-frame LRO_LROCNACL --structure -85000 [--cache <dir>] [--samples 400]
 *
 * For the exposure [start, stop] this resolves the camera's orientation in
 * MOON_ME_DE421 and the spacecraft position, with
 *   A. the archive's whole original bus CK, furnished eagerly (the reference);
 *   B. the published thinned derivative;
 *   C. the native subset the viewer builds (apps/viewer/src/lib/native-attitude.ts):
 *      Range-read segments, sha256-checked against the publication, repacked;
 * and reports the per-epoch differences of B and C from A. The manifest is one
 * scripts/build-streamed-archive.mjs indexed (objects relative to it).
 */
import { createHash } from 'node:crypto';
import { resolveObjectURL } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createSpiceBindings } from 'cspice-wasm';
import { fetchRetry } from './lib/pds-archive.mjs';
import { nativeAttitude } from '../apps/viewer/src/lib/native-attitude.ts';

const { values } = parseArgs({ options: {
  manifest: { type: 'string' }, start: { type: 'string' }, stop: { type: 'string' },
  'instrument-frame': { type: 'string' }, structure: { type: 'string', default: '-85000' },
  observer: { type: 'string', default: 'LRO' }, target: { type: 'string', default: 'MOON' }, frame: { type: 'string', default: 'MOON_ME_DE421' },
  cache: { type: 'string', default: 'work/issue-457/native-cache' }, samples: { type: 'string', default: '400' }, out: { type: 'string' },
} });
for (const k of ['manifest', 'start', 'stop', 'instrument-frame']) if (!values[k]) throw new Error(`--${k} is required`);
const manifestPath = resolve(values.manifest);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const objectPath = (k) => resolve(dirname(manifestPath), k.url);
const structure = Number(values.structure);

const clock = await createSpiceBindings();
for (const k of manifest.kernels) if (k.kind === 'LSK') clock.furnsh(k.name, readFileSync(objectPath(k)));
const start = clock.str2et(values.start);
const stop = clock.str2et(values.stop);

// Which CK structures the instrument frame needs is the viewer's job (frame-dependencies.ts); here: the bus and the instrument's own CK.
const covers = (k) => (k.coverage ?? []).some(([s, e]) => e >= start && s <= stop);
const temporal = manifest.kernels.filter((k) => k.residency === 'temporal' && covers(k));
const thinned = temporal.filter((k) => k.kind === 'CK' && k.precision === 'thinned' && k.ck?.some((c) => c.id === structure));
if (thinned.length !== 1) throw new Error(`expected one thinned CK for ${structure} over the exposure, found ${thinned.map((k) => k.name)}`);
const derivative = thinned[0];
const consumer = new Set([structure, ...temporal.filter((k) => k.kind === 'CK' && k.precision === 'native').flatMap((k) => k.ck.map((c) => c.id))]);

// C: the viewer's own native path, straight from NAIF (Node needs no CORS route).
const t0 = performance.now();
let requests = 0;
let transferred = 0;
const fetchRange = async (url, a, b, signal) => {
  requests++;
  const response = await fetchRetry(url, { headers: { Range: `bytes=${a}-${b}` }, signal });
  if (response.status !== 206) throw new Error(`Range request returned HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  transferred += bytes.byteLength;
  return { bytes, total: Number(response.headers.get('content-range')?.split('/')[1]) };
};
const archive = 'https://naif.jpl.nasa.gov/pub/naif/';
// The staging manifest's segment indexes are local files.
const networkFetch = globalThis.fetch;
globalThis.fetch = (input, init) => String(input).startsWith('file:')
  ? Promise.resolve(new Response(readFileSync(new URL(String(input))))) : networkFetch(input, init);
const native = await nativeAttitude({
  manifest, manifestUrl: pathToFileURL(manifestPath).href, start, end: stop, structures: new Set([structure]), consumer,
  route: { archive, mirror: archive }, base: archive, fetchRange, signal: AbortSignal.timeout(300_000),
});
const nativeMs = performance.now() - t0;
const subsetEntry = native.pool.kernels.find((k) => k.url.startsWith('blob:'));
const subset = new Uint8Array(await resolveObjectURL(subsetEntry.url).arrayBuffer());

// A: the whole original, downloaded once and checked against the publication's record.
mkdirSync(values.cache, { recursive: true });
const from = derivative.derivedFrom;
const originalPath = join(values.cache, from.name);
if (!existsSync(originalPath)) {
  const response = await fetchRetry(from.url);
  writeFileSync(originalPath, new Uint8Array(await response.arrayBuffer()));
}
const original = readFileSync(originalPath);
if (createHash('sha256').update(original).digest('hex') !== from.sha256) throw new Error(`${from.name}: cached original does not match the recorded sha256`);

async function solver(attitude) {
  const spice = await createSpiceBindings();
  for (const k of manifest.kernels) if (k.residency !== 'temporal') spice.furnsh(k.name, readFileSync(objectPath(k)));
  for (const k of temporal) if (k !== derivative && (k.kind === 'SPK' || k.ck?.some((c) => consumer.has(c.id)))) spice.furnsh(k.name, readFileSync(objectPath(k)));
  spice.furnsh(attitude.name, attitude.bytes);
  return (et) => ({
    m: spice.pxform(values['instrument-frame'], values.frame, et),
    p: (({ x, y, z }) => [x, y, z])(spice.spkpos(values.observer, et, values.frame, "LT+S", values.target).position),
  });
}
// gzip-prepared derivative objects are not expected here: the staging manifest points at the source files.
const sources = {
  original: await solver({ name: from.name, bytes: original }),
  thinned: await solver({ name: derivative.name, bytes: readFileSync(objectPath(derivative)) }),
  native: await solver({ name: subsetEntry.name, bytes: subset }),
};

const n = Number(values.samples);
const epochs = Array.from({ length: n }, (_, i) => start + (stop - start) * i / (n - 1));
// ‖A − B‖_F = 2√2 sin(θ/2): well conditioned near zero, unlike acos of the trace.
const arcsec = (a, b) => 2 * Math.asin(Math.min(1, Math.hypot(...a.map((v, i) => v - b[i])) / (2 * Math.SQRT2))) * 648000 / Math.PI;
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { max: s.at(-1), p99: q(0.99), p95: q(0.95), median: q(0.5) };
};
const ref = epochs.map(sources.original);
const compare = (name) => {
  const got = epochs.map(sources[name]);
  return {
    orientationArcsec: stats(got.map((g, i) => arcsec(g.m, ref[i].m))),
    bitIdenticalEpochs: got.filter((g, i) => g.m.every((v, k) => v === ref[i].m[k])).length,
    positionM: stats(got.map((g, i) => Math.hypot(...g.p.map((v, k) => v - ref[i].p[k])) * 1000)),
  };
};
const report = {
  exposure: { start: values.start, stop: values.stop, seconds: stop - start, samples: n, instrumentFrame: values['instrument-frame'], frame: values.frame },
  cameraSweepArcsec: arcsec(ref[0].m, ref.at(-1).m),
  derivative: { name: derivative.name, toleranceArcsec: from.toleranceArcsec, bytes: derivative.bytes },
  original: { name: from.name, url: from.url, bytes: from.bytes, sha256: from.sha256 },
  nativeRetrieval: { sources: native.sources, poolId: native.pool.id, rangeRequests: requests, transferBytes: transferred, subsetBytes: subset.byteLength, ms: Math.round(nativeMs) },
  thinnedVsOriginal: compare('thinned'),
  nativeSubsetVsOriginal: compare('native'),
};
const text = JSON.stringify(report, null, 2);
if (values.out) writeFileSync(values.out, `${text}\n`);
process.stdout.write(`${text}\n`);
