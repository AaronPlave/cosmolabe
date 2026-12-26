#!/usr/bin/env node
/**
 * Index a catalog's SPICE kernels offline: what each file is, what it covers,
 * and what it depends on -- before any viewer fetches a byte of it (#440).
 *
 * A coverage-indexed loader can only decide which binary kernels to fetch for
 * an epoch if coverage is known *without* furnishing them. The viewer today
 * measures SPK coverage after furnish (`measureCoverage` in loader.ts), which
 * is exactly too late. This script furnishes each kernel once, here, in Node,
 * with the same CSPICE build the viewer runs, and writes a compact versioned
 * manifest:
 *
 *   - canonical order: the catalog's furnish order after `require` resolution,
 *     which is kernel precedence and so part of the answer;
 *   - identity: served path, byte length, SHA-256 of the decoded bytes, and the
 *     transfer size of the file actually served (the `.gz` when there is one);
 *   - kind from the file's own ID word, not its extension;
 *   - SPK: every (body, center, frame) with merged ET coverage windows, so a
 *     consumer can tell which chains a file carries, not just which bodies;
 *   - CK: every structure id with INTERVAL-level ET coverage (gaps included),
 *     converted through the clock CSPICE itself resolves (ckmeta_c), the
 *     frames each structure is relative to, and the SCLK/LSK the conversion
 *     depended on, pinned by hash;
 *   - residency class: `baseline` (always resident: text kernels and long-span
 *     binaries) or `temporal` (bounded-coverage mission SPK/CK a loader may
 *     fetch for a window).
 *
 * It also measures what the eager loader pays per kernel in this runtime:
 * furnish time, staged bytes, and the WASM heap after each furnish.
 *
 * Usage:
 *   node scripts/build-kernel-manifest.mjs apps/viewer/test-catalogs/cassini-soi.json \
 *     [--out manifest.json] [--baseline name.bsp,...] [--measure]
 *
 * Needs the packages built (npm run build) and the catalog's kernels present
 * locally (scripts/fetch-*-kernels.sh). A kernel that is missing is reported
 * and recorded as `unindexed`, which a loader must treat as eager -- never as
 * "covers nothing".
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createSpiceBindings } from 'cspice-wasm';
import { loadCatalogFromUrl } from '@cosmolabe/core';

export const MANIFEST_SCHEMA = 'cosmolabe.kernel-manifest/1';

/** Binary kernels shorter than this fraction of the longest binary in the catalog are temporal. */
const TEMPORAL_SPAN_FRACTION = 0.5;

const TEXT_KINDS = new Map([
  ['KPL/LSK', 'LSK'], ['KPL/FK', 'FK'], ['KPL/SCLK', 'SCLK'], ['KPL/IK', 'IK'],
  ['KPL/PCK', 'PCK'], ['KPL/MK', 'MK'],
]);
const EXT_KINDS = new Map([
  ['bsp', 'SPK'], ['bc', 'CK'], ['bpc', 'BPCK'], ['bds', 'DSK'], ['tls', 'LSK'], ['tf', 'FK'],
  ['tsc', 'SCLK'], ['ti', 'IK'], ['tpc', 'PCK'], ['tm', 'MK'],
]);

/** Kernel kind from the file's ID word, falling back to its extension for legacy `NAIF/DAF`. */
export function kernelKind(bytes, name) {
  const head = Buffer.from(bytes.subarray(0, 8)).toString('latin1').trimEnd();
  if (head === 'DAF/SPK') return 'SPK';
  if (head === 'DAF/CK') return 'CK';
  if (head === 'DAF/PCK') return 'BPCK';
  if (head === 'DAS/DSK') return 'DSK';
  for (const [word, kind] of TEXT_KINDS) if (head.startsWith(word)) return kind;
  const ext = name.toLowerCase().replace(/\.gz$/, '').split('.').pop();
  return EXT_KINDS.get(ext) ?? 'unknown';
}

/** Sort and merge [start, end] windows that overlap or abut. */
export function mergeWindows(windows) {
  const sorted = windows.map((w) => [w[0], w[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else out.push(w);
  }
  return out;
}

/** Spacecraft clock ids a text kernel defines (SCLK01_COEFFICIENTS_<n> is the SCLK01 core). */
function definedClocks(text) {
  return [...text.matchAll(/SCLK01_COEFFICIENTS_(\d+)/g)].map((m) => -Number(m[1]));
}

/** CK_<id>_SCLK pool assignments a text kernel makes. */
function ckClockAssignments(text) {
  const out = new Map();
  for (const m of text.matchAll(/CK_(-?\d+)_SCLK\s*=\s*\(?\s*(-?\d+)/g)) out.set(Number(m[1]), Number(m[2]));
  return out;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Read a catalog kernel URL from disk: decoded bytes, plus the size of what is actually served. */
function readKernel(url) {
  const path = fileURLToPath(url);
  if (!existsSync(path)) return null;
  const served = readFileSync(path);
  const isGz = path.endsWith('.gz') && served[0] === 0x1f && served[1] === 0x8b;
  const bytes = isGz ? gunzipSync(served) : served;
  return { path, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), transferBytes: statSync(path).size };
}

function kernelName(url) {
  return decodeURIComponent(new URL(url).pathname.split('/').pop()).replace(/\.gz$/i, '');
}

/**
 * Build a manifest for one catalog entry file.
 *
 * Text kernels are furnished first, in catalog order, into one instance: CK
 * coverage in ET depends on the SCLK and LSK the catalog furnishes, so it is
 * measured against exactly those. Each binary kernel is then staged, indexed
 * and unloaded on its own, so one file's coverage can never be answered from a
 * namesake.
 */
export async function buildManifest(catalogPath, { root, ...options } = {}) {
  const entryUrl = pathToFileURL(resolve(catalogPath)).href;
  const graph = await loadCatalogFromUrl(entryUrl, async (url) => JSON.parse(readFileSync(fileURLToPath(url), 'utf8')));
  const base = root ?? resolve(fileURLToPath(entryUrl), '..');
  return indexKernels(graph.kernels.map((k) => k.url), { ...options, base, catalog: relative(base, fileURLToPath(entryUrl)).split('\\').join('/') });
}

/** The manifest of an explicit kernel list: file URLs in furnish order, written relative to `base`. */
/**
 * `ckRefs`: record each CK structure's segment reference frames (`ck[].refs`), which the viewer's
 * frame-dependency planning reads. Off only for a committed manifest built before they existed.
 */
export async function indexKernels(urls, { base, catalog, baseline = [], measure = false, ckRefs = true }) {
  const spice = await createSpiceBindings();
  const entries = [];
  const texts = new Map();

  for (const [order, url] of urls.entries()) {
    const name = kernelName(url);
    const served = relative(base, fileURLToPath(url)).split('\\').join('/');
    const read = readKernel(url);
    if (!read) {
      console.warn(`[manifest] missing ${served}: recorded unindexed (eager)`);
      entries.push({ order, name, url: served, kind: kernelKind(new Uint8Array(0), name), residency: 'unindexed' });
      continue;
    }
    let kind = kernelKind(read.bytes, name);
    if (/^NAIF\/DAF/.test(Buffer.from(read.bytes.subarray(0, 8)).toString('latin1'))) {
      // A legacy DAF's id word does not say SPK, CK or binary PCK, and its
      // extension is only a convention: take CSPICE's own identification.
      spice.furnsh(name, read.bytes);
      try {
        kind = { SPK: 'SPK', CK: 'CK', PCK: 'BPCK' }[spice.kernelType(name)] ?? 'unknown';
      } finally {
        spice.unload(name);
      }
    }
    const binary = kind === 'SPK' || kind === 'CK' || kind === 'BPCK' || kind === 'DSK';
    entries.push({
      order, name, url: served, kind,
      bytes: read.bytes.byteLength, transferBytes: read.transferBytes, sha256: sha256(read.bytes),
      // Binaries are read again when indexed: a mission archive need not fit in memory at once.
      ...(binary && !measure ? { _url: url } : { _bytes: read.bytes }),
    });
    if (TEXT_KINDS.has(`KPL/${kind}`) && kind !== 'MK') texts.set(name, Buffer.from(read.bytes).toString('latin1'));
  }

  // Text kernels in catalog order: what CK coverage conversion reads.
  const clockKernels = new Map(); // clock id -> kernel name
  const ckClock = new Map();
  for (const e of entries) {
    if (!texts.has(e.name)) continue;
    spice.furnsh(e.name, e._bytes);
    for (const id of definedClocks(texts.get(e.name))) clockKernels.set(id, e.name);
    for (const [ck, clk] of ckClockAssignments(texts.get(e.name))) ckClock.set(ck, clk);
  }
  const lsk = entries.find((e) => e.kind === 'LSK')?.name ?? null;
  const byName = new Map(entries.map((e) => [e.name, e]));

  for (const e of entries) {
    if (e._url) e._bytes = readKernel(e._url).bytes;
    if (!e._bytes) continue;
    if (e.kind === 'SPK') {
      spice.furnsh(e.name, e._bytes);
      const segs = spice.spkSegments(e.name);
      spice.unload(e.name);
      const chains = new Map();
      for (const s of segs) {
        const key = `${s.body}|${s.center}|${s.frame}`;
        if (!chains.has(key)) chains.set(key, { body: s.body, center: s.center, frame: s.frame, types: new Set(), windows: [] });
        const c = chains.get(key);
        c.types.add(s.type);
        c.windows.push([s.start, s.end]);
      }
      e.segments = segs.length;
      // A set of chains, not an order: descriptors of one chain are merged, so
      // which of two overlapping segments in this file wins is not recorded,
      // and the viewer's closure assumes either may (#361).
      e.spk = [...chains.values()]
        .map((c) => ({ body: c.body, center: c.center, frame: c.frame, types: [...c.types].sort((a, b) => a - b), windows: mergeWindows(c.windows) }))
        .sort((a, b) => a.body - b.body || a.center - b.center || a.frame - b.frame);
      e.coverage = mergeWindows(e.spk.flatMap((c) => c.windows));
    } else if (e.kind === 'CK') {
      spice.furnsh(e.name, e._bytes);
      try {
        const ids = spice.ckObjects(e.name);
        const segments = spice.ckSegments(e.name);
        const clocks = new Set();
        e.ck = ids.map((id) => {
          const clock = ckClock.get(id) ?? Math.trunc(id / 1000);
          clocks.add(clock);
          return {
            id, clock,
            // The frames this structure's orientation is relative to, from
            // CSPICE's own segment table: the next link a search's frame
            // closure follows (#361).
            ...(ckRefs && { refs: [...new Set(segments.filter((g) => g.inst === id).map((g) => g.reference))].sort((a, b) => a - b) }),
            windows: spice.ckCoverage(e.name, id, { level: 'INTERVAL', timeSystem: 'TDB' }),
          };
        });
        e.coverage = mergeWindows(e.ck.flatMap((c) => c.windows));
        // The ET coverage is only as valid as the clock it was converted through.
        e.convertedWith = [...new Set([lsk, ...[...clocks].map((c) => clockKernels.get(c) ?? null)])]
          .filter(Boolean)
          .map((n) => ({ name: n, sha256: byName.get(n).sha256 }));
        const unresolved = [...clocks].filter((c) => !clockKernels.has(c));
        if (unresolved.length) e.unresolvedClocks = unresolved;
      } catch (err) {
        // A CK whose clock the catalog cannot resolve has no honest ET coverage.
        e.coverageError = String(err.message ?? err);
      } finally {
        spice.unload(e.name);
      }
    }
    // A mission archive's binaries need not all fit in memory at once.
    if (!measure && (e.kind === 'SPK' || e.kind === 'CK' || e.kind === 'BPCK' || e.kind === 'DSK')) delete e._bytes;
  }

  // Residency classes.
  const span = (e) => (e.coverage?.length ? e.coverage[e.coverage.length - 1][1] - e.coverage[0][0] : 0);
  const longest = Math.max(0, ...entries.filter((e) => e.coverage).map(span));
  const forced = new Set(baseline);
  for (const e of entries) {
    if (e.residency) continue;
    const temporal = (e.kind === 'SPK' || e.kind === 'CK') && e.coverage?.length
      && !forced.has(e.name) && !e.coverageError && !e.unresolvedClocks
      && span(e) < TEMPORAL_SPAN_FRACTION * longest;
    e.residency = temporal ? 'temporal' : 'baseline';
  }

  if (measure) await measureEager(entries);

  for (const e of entries) {
    delete e._bytes;
    delete e._url;
  }
  return {
    schema: MANIFEST_SCHEMA,
    catalog,
    toolkit: spice.tkvrsn(),
    timeSystem: 'TDB seconds past J2000',
    kernels: entries,
  };
}

/** Furnish everything in catalog order into a fresh instance, timing each, as the eager loader does. */
async function measureEager(entries) {
  const spice = await createSpiceBindings();
  const heap = () => spice.mod?.HEAPU8?.byteLength ?? spice.mod?.wasmMemory?.buffer?.byteLength ?? null;
  for (const e of entries) {
    if (!e._bytes) continue;
    const t0 = performance.now();
    spice.furnsh(e.name, e._bytes);
    e.measured = { furnishMs: +(performance.now() - t0).toFixed(2), heapAfter: heap() };
  }
}

function summarize(manifest) {
  const rows = manifest.kernels.map((k) => ({
    order: k.order, name: k.name, kind: k.kind, residency: k.residency,
    MB: k.bytes ? +(k.bytes / 1e6).toFixed(2) : null,
    transferMB: k.transferBytes ? +(k.transferBytes / 1e6).toFixed(2) : null,
    from: k.coverage?.length ? new Date(Date.UTC(2000, 0, 1, 11, 58, 55.816) + k.coverage[0][0] * 1000).toISOString().slice(0, 16) : '',
    to: k.coverage?.length ? new Date(Date.UTC(2000, 0, 1, 11, 58, 55.816) + k.coverage.at(-1)[1] * 1000).toISOString().slice(0, 16) : '',
    gaps: k.coverage ? k.coverage.length - 1 : '',
    furnishMs: k.measured?.furnishMs ?? '',
  }));
  console.table(rows);
  const sum = (f) => manifest.kernels.reduce((s, k) => s + (f(k) ?? 0), 0);
  const b = (cls) => sum((k) => (k.residency === cls ? k.bytes : 0));
  console.log(`baseline ${(b('baseline') / 1e6).toFixed(1)} MB, temporal ${(b('temporal') / 1e6).toFixed(1)} MB, unindexed ${(b('unindexed') / 1e6).toFixed(1)} MB`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, baseline: { type: 'string' }, measure: { type: 'boolean', default: false } },
  });
  if (positionals.length !== 1) {
    console.error('usage: node scripts/build-kernel-manifest.mjs <catalog.json> [--out file] [--baseline a,b] [--measure]');
    process.exit(2);
  }
  const manifest = await buildManifest(positionals[0], {
    baseline: values.baseline ? values.baseline.split(',') : [],
    measure: values.measure,
    ...(values.out ? { root: dirname(resolve(values.out)) } : {}),
  });
  summarize(manifest);
  if (values.out) {
    writeFileSync(values.out, `${JSON.stringify(manifest)}\n`);
    console.log(`wrote ${values.out} (${(statSync(values.out).size / 1024).toFixed(1)} KiB)`);
  }
}
