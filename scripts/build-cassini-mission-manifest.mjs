#!/usr/bin/env node
/**
 * Build the v1 prototype kernel manifest for the full-mission Cassini catalog
 * (#440). For the archive-faithful SPK workflow, use build-cassini-archive-spks.py.
 *
 * The inventory and its order are NAIF's, not ours: the union of the Cassini
 * PDS archive's per-year meta-kernels (cosp_1000/extras/mk/cas_YYYY_vNN.tm,
 * latest version of each year, 1997-2017). First appearance alone does not
 * keep every year's precedence: a year-long pa_gapfill CK first listed by the
 * previous year's meta-kernel would land above the reconstructed ra CKs its
 * own year loads after it. So the order is a merge that honours every year's
 * relative order wherever it matters -- two SPKs, or two CKs, whose coverage
 * overlaps within that year -- and otherwise keeps first appearance (see
 * precedenceOrder; scripts/check-cassini-mission-precedence.ts verifies it).
 *
 * Coverage comes from the files themselves without downloading them: an SPK or
 * CK is a DAF, whose segment descriptors sit in a chain of 1 KiB summary
 * records. This reads the file record and that chain with HTTP Range requests
 * (a few KiB per file instead of ~10 GB), takes SPK bounds in ET directly and
 * converts CK bounds from encoded SCLK through CSPICE (sct2e) with the
 * archive's own LSK and SCLK. Descriptor bounds are a superset of interpolation
 * intervals, so selection by them can over-fetch but never miss a file.
 *
 * What is left out, deliberately, for a prototype:
 *   - 180927AP_RE_90165_18018.bsp (177 MB planets) and sat427.bsp (242 MB
 *     Saturn satellites, 1900-2100) would be always-resident; de440s (already
 *     in the repo) stands in for planets and the per-window SCPSE files and
 *     sat359 carry the satellites.
 *   - py_as_flown CKs (4.4 GB of predicted attitude) and instrument
 *     articulation CKs (CAPS, LEMMS, CDA, SKR). Only spacecraft-bus
 *     reconstructions remain (ra, rb, rc, ra_hf, pd, pa_gapfill).
 *   - the DSK, which scripts/add-cassini-shape-kernels.mjs adds (with Rhea's)
 *     after the preparer.
 *
 * Usage: node scripts/build-cassini-mission-manifest.mjs [--out path]
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSpiceBindings } from 'cspice-wasm';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const ARCHIVE = 'https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000';
/** Where the catalog fetches archive files: the dev server's NAIF proxy (vite.config.ts). */
const SERVED_PREFIX = '../naif/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/';
const SCHEMA = 'cosmolabe.kernel-manifest/1';
const YEARS = Array.from({ length: 21 }, (_, i) => 1997 + i);

const EXCLUDED = new Set(['spk/180927AP_RE_90165_18018.bsp', 'spk/sat427.bsp']);
const BUS_CK = /^ck\/\d{5}_\d{5}(ra|rb|rc|ra_hf|pd|pa_gapfill)(_v\d+)?\.bc$/;
/** Binaries spanning less than this fraction of the longest are fetched per window. */
const TEMPORAL_SPAN_FRACTION = 0.5;

async function fetchRetry(url, init = {}, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok || res.status === 206) return res;
      if (res.status === 404) throw Object.assign(new Error(`404 ${url}`), { fatal: true });
      throw new Error(`${res.status} ${url}`);
    } catch (err) {
      if (err.fatal || i >= tries - 1) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
}

async function text(url) {
  return (await fetchRetry(url)).text();
}

async function range(url, start, length) {
  const res = await fetchRetry(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  if (res.status !== 206) throw new Error(`no range support for ${url}`);
  const total = Number(res.headers.get('content-range')?.split('/')[1]);
  return { bytes: new Uint8Array(await res.arrayBuffer()), total };
}

/** The ordered inventory: union of the latest per-year meta-kernels. */
async function inventory() {
  const listing = await text(`${ARCHIVE}/extras/mk/`);
  const all = [...new Set(listing.match(/cas_\d{4}_v\d+\.tm/g))];
  const seen = new Set();
  const order = [];
  const years = new Map();
  for (const year of YEARS) {
    const versions = all.filter((n) => n.startsWith(`cas_${year}_`)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const mk = versions.at(-1);
    if (!mk) throw new Error(`no meta-kernel for ${year}`);
    const body = (await text(`${ARCHIVE}/extras/mk/${mk}`)).split('\\begindata')[1];
    years.set(year, [...body.matchAll(/'\$KERNELS\/([^']+)'/g)].map((m) => m[1]));
    for (const [, path] of body.matchAll(/'\$KERNELS\/([^']+)'/g)) {
      if (!seen.has(path)) {
        seen.add(path);
        order.push({ path, firstYear: year, metaKernel: mk });
      }
    }
  }
  return { order, years };
}

/** Approximate ET of 1 January of a year: only used to bound overlap tests. */
const yearEt = (y) => (Date.UTC(y, 0, 1) - Date.UTC(2000, 0, 1, 12)) / 1000 + 64.184;

/**
 * Reorder `entries` (each { name, kind, coverage? }) so every year's
 * meta-kernel precedence holds wherever it can change an answer: for two SPKs
 * (or two CKs) a year lists in some order whose coverage overlaps inside that
 * year, the later-listed one must be furnished later. Everything else keeps
 * its current position (Kahn's algorithm, ties broken by current index).
 * Throws on contradictory years.
 */
export function precedenceOrder(entries, years) {
  const index = new Map(entries.map((e, i) => [e.name, i]));
  const after = entries.map(() => new Set());
  const indegree = entries.map(() => 0);
  const overlaps = (a, b, lo, hi) =>
    (a.coverage ?? [[-Infinity, Infinity]]).some(([s1, e1]) =>
      (b.coverage ?? [[-Infinity, Infinity]]).some(([s2, e2]) => Math.max(s1, s2, lo) < Math.min(e1, e2, hi)));
  for (const [year, paths] of years) {
    const listed = paths.map((p) => index.get(p.split('/').pop())).filter((i) => i !== undefined);
    const lo = yearEt(year);
    const hi = yearEt(year + 1);
    for (let x = 0; x < listed.length; x++) {
      for (let y = x + 1; y < listed.length; y++) {
        const [a, b] = [entries[listed[x]], entries[listed[y]]];
        if (a.kind !== b.kind || !['SPK', 'CK'].includes(a.kind) || !overlaps(a, b, lo, hi)) continue;
        if (!after[listed[x]].has(listed[y])) {
          after[listed[x]].add(listed[y]);
          indegree[listed[y]]++;
        }
      }
    }
  }
  const out = [];
  const ready = entries.map((_, i) => i).filter((i) => indegree[i] === 0);
  while (ready.length) {
    ready.sort((a, b) => a - b);
    const i = ready.shift();
    out.push(entries[i]);
    for (const j of after[i]) if (--indegree[j] === 0) ready.push(j);
  }
  if (out.length !== entries.length) throw new Error('meta-kernels disagree on precedence: no order satisfies every year');
  return out;
}

function keep(path) {
  if (EXCLUDED.has(path)) return false;
  const dir = path.split('/')[0];
  if (dir === 'ck') return BUS_CK.test(path);
  return ['lsk', 'pck', 'fk', 'ik', 'sclk', 'spk'].includes(dir);
}

/** Segment descriptors of a DAF, read through Range requests. */
async function dafSummaries(url) {
  const { bytes: fr, total } = await range(url, 0, 1024);
  const idword = new TextDecoder('latin1').decode(fr.subarray(0, 8)).trim();
  const fmt = new TextDecoder('latin1').decode(fr.subarray(88, 96));
  const little = fmt === 'LTL-IEEE';
  if (!little && fmt !== 'BIG-IEEE') throw new Error(`${url}: unexpected DAF format ${JSON.stringify(fmt)}`);
  const fv = new DataView(fr.buffer, fr.byteOffset);
  const nd = fv.getInt32(8, little);
  const ni = fv.getInt32(12, little);
  let next = fv.getInt32(76, little);
  const ss = nd + Math.ceil(ni / 2);
  const out = [];
  let guard = 0;
  while (next > 0) {
    if (++guard > 100_000) throw new Error(`${url}: summary chain does not end`);
    const { bytes } = await range(url, (next - 1) * 1024, 1024);
    const v = new DataView(bytes.buffer, bytes.byteOffset);
    next = Math.round(v.getFloat64(0, little));
    const nsum = Math.round(v.getFloat64(16, little));
    for (let i = 0; i < nsum; i++) {
      const base = 24 + i * ss * 8;
      const dc = [];
      for (let d = 0; d < nd; d++) dc.push(v.getFloat64(base + d * 8, little));
      const ic = [];
      for (let k = 0; k < ni; k++) ic.push(v.getInt32(base + nd * 8 + k * 4, little));
      out.push({ dc, ic });
    }
  }
  return { idword, total, summaries: out };
}

function merge(windows) {
  const sorted = windows.map((w) => [w[0], w[1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const w of sorted) {
    const last = out.at(-1);
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else out.push(w);
  }
  return out;
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
      if (++done % 50 === 0) process.stderr.write(`  ${done}/${items.length}\n`);
    }
  }));
  return results;
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, reorder: { type: 'boolean' } } });
  const out = values.out ?? resolve(ROOT, 'apps/viewer/test-catalogs/cassini-mission.kernels.json');

  const { order, years } = await inventory();
  if (values.reorder) {
    // Re-derive only the order of an existing manifest (coverage unchanged).
    const existing = JSON.parse(readFileSync(out, 'utf8'));
    const kernels = precedenceOrder(existing.kernels, years).map((k, order) => ({ ...k, order }));
    const moved = kernels.filter((k, i) => k.name !== existing.kernels[i].name).length;
    writeFileSync(out, JSON.stringify({ ...existing, kernels }) + '\n');
    process.stderr.write(`reordered ${out}: ${moved} of ${kernels.length} kernels changed position\n`);
    return;
  }
  const kept = order.filter((k) => keep(k.path));
  process.stderr.write(`inventory: ${order.length} files in the meta-kernels, ${kept.length} kept\n`);

  // CSPICE for SCLK -> ET, with the archive's own clock and leapseconds.
  const spice = await createSpiceBindings();
  const lsk = kept.find((k) => k.path.startsWith('lsk/'));
  const sclk = kept.find((k) => k.path.startsWith('sclk/'));
  for (const k of [lsk, sclk]) {
    const bytes = new Uint8Array(await (await fetchRetry(`${ARCHIVE}/data/${k.path}`)).arrayBuffer());
    spice.furnsh(k.path.split('/')[1], bytes);
  }

  const entries = await pool(kept, 12, async (k) => {
    const name = k.path.split('/')[1];
    const url = `${ARCHIVE}/data/${k.path}`;
    const dir = k.path.split('/')[0];
    if (dir !== 'spk' && dir !== 'ck') {
      const res = await fetchRetry(url, { method: 'HEAD' });
      const bytes = Number(res.headers.get('content-length'));
      // A binary PCK can sit with the text PCKs; it orients body-fixed frames.
      const kind = dir === 'pck' && /\.bpc$/i.test(name) ? 'BPCK' : dir.toUpperCase();
      return { name, url: SERVED_PREFIX + k.path, kind, bytes, firstYear: k.firstYear };
    }
    const { idword, total, summaries } = await dafSummaries(url);
    if (dir === 'spk') {
      if (idword !== 'DAF/SPK' && idword !== 'NAIF/DAF') throw new Error(`${name}: id word ${idword}`);
      const bodies = [...new Set(summaries.map((s) => s.ic[0]))].sort((a, b) => a - b);
      // Every (body, center, frame) chain with its windows: what a search's
      // frame closure walks (#361). Same descriptors, no extra reads. A set:
      // merged windows keep no descriptor order, and the closure assumes none.
      const chains = new Map();
      for (const s of summaries) {
        const key = `${s.ic[0]}|${s.ic[1]}|${s.ic[2]}`;
        if (!chains.has(key)) chains.set(key, { body: s.ic[0], center: s.ic[1], frame: s.ic[2], windows: [] });
        chains.get(key).windows.push([s.dc[0], s.dc[1]]);
      }
      const spk = [...chains.values()].map((c) => ({ ...c, windows: merge(c.windows) }));
      return {
        name, url: SERVED_PREFIX + k.path, kind: 'SPK', bytes: total, firstYear: k.firstYear,
        coverage: merge(summaries.map((s) => [s.dc[0], s.dc[1]])), bodies, spk,
      };
    }
    if (idword !== 'DAF/CK' && idword !== 'NAIF/DAF') throw new Error(`${name}: id word ${idword}`);
    const windows = summaries.map((s) => {
      const sc = Math.trunc(s.ic[0] / 1000);
      return [spice.sct2e(sc, s.dc[0]), spice.sct2e(sc, s.dc[1])];
    });
    const structures = [...new Set(summaries.map((s) => s.ic[0]))].sort((a, b) => a - b);
    // Per structure: its descriptor windows and the frames it is relative to (#361).
    const ck = structures.map((id) => ({
      id,
      windows: merge(summaries.flatMap((s, i) => (s.ic[0] === id ? [windows[i]] : []))),
      references: [...new Set(summaries.filter((s) => s.ic[0] === id).map((s) => s.ic[1]))].sort((a, b) => a - b),
    }));
    return { name, url: SERVED_PREFIX + k.path, kind: 'CK', bytes: total, firstYear: k.firstYear, coverage: merge(windows), structures, ck };
  });

  entries.splice(0, entries.length, ...precedenceOrder(entries, years));

  // de440s stands in for the excluded generic planetary SPK, at its place:
  // lowest precedence, before anything mission-specific.
  const de = resolve(ROOT, 'apps/viewer/test-catalogs/kernels/de440s.bsp');
  const deBytes = readFileSync(de);
  if (deBytes.subarray(0, 7).toString('latin1') !== 'DAF/SPK') throw new Error('de440s.bsp is not a DAF (git lfs pull?)');
  const firstSpk = entries.findIndex((e) => e.kind === 'SPK');
  // Its chains too: an SPK without them makes every search's closure select
  // every attitude kernel, since nothing proves its segments inertial (#361).
  spice.furnsh('de440s.bsp', new Uint8Array(deBytes.buffer, deBytes.byteOffset, deBytes.byteLength));
  const deChains = new Map();
  for (const s of spice.spkSegments('de440s.bsp')) {
    const key = `${s.body}|${s.center}|${s.frame}`;
    if (!deChains.has(key)) deChains.set(key, { body: s.body, center: s.center, frame: s.frame, windows: [] });
    deChains.get(key).windows.push([s.start, s.end]);
  }
  spice.unload('de440s.bsp');
  entries.splice(firstSpk, 0, {
    name: 'de440s.bsp', url: 'kernels/de440s.bsp', kind: 'SPK', bytes: deBytes.length, firstYear: 1997,
    sha256: createHash('sha256').update(deBytes).digest('hex'),
    coverage: [[-4.734072e9, 4.735368e9]], note: 'stands in for 180927AP_RE_90165_18018.bsp',
    spk: [...deChains.values()].map((c) => ({ ...c, windows: merge(c.windows) })),
  });

  const spans = entries.filter((e) => e.coverage).map((e) => e.coverage.at(-1)[1] - e.coverage[0][0]);
  const longest = Math.max(...spans);
  const kernels = entries.map((e, order) => {
    const span = e.coverage ? e.coverage.at(-1)[1] - e.coverage[0][0] : Infinity;
    const residency = !e.coverage ? 'baseline' : span < TEMPORAL_SPAN_FRACTION * longest ? 'temporal' : 'baseline';
    const { firstYear: _firstYear, ...rest } = e;
    return { order, ...rest, residency, transferBytes: e.bytes, coverage: e.coverage?.map(([s, t]) => [Math.round(s * 1000) / 1000, Math.round(t * 1000) / 1000]) };
  });

  const sum = (f) => kernels.filter(f).reduce((s, k) => s + k.bytes, 0);
  const manifest = {
    schema: SCHEMA,
    catalog: 'cassini-mission.json',
    source: `${ARCHIVE}/extras/mk/ (latest cas_YYYY meta-kernel per year, 1997-2017)`,
    kernels,
  };
  writeFileSync(out, JSON.stringify(manifest) + '\n');
  const mb = (b) => (b / 1e6).toFixed(0);
  process.stderr.write(
    `wrote ${out}: ${kernels.length} kernels; baseline ${mb(sum((k) => k.residency === 'baseline'))} MB, ` +
      `temporal SPK ${mb(sum((k) => k.residency === 'temporal' && k.kind === 'SPK'))} MB, ` +
      `temporal CK ${mb(sum((k) => k.residency === 'temporal' && k.kind === 'CK'))} MB\n`,
  );
  for (const k of kernels.filter((k) => k.residency === 'baseline')) process.stderr.write(`  baseline ${k.kind} ${k.name} ${mb(k.bytes)} MB\n`);
}

await main();
