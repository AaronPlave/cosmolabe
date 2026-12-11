#!/usr/bin/env node
/**
 * Prepared kernel assets for the full-mission Cassini catalog (#440, PR #447):
 * smaller, independently furnishable CKs and independently gzipped files, with
 * a manifest that points at them.
 *
 * Two transformations, both of which leave every byte CSPICE reads unchanged:
 *
 * 1. Split big CKs at segment boundaries. The cruise reconstructed CKs
 *    (`*rc.bc`, 46-131 MB, plus the 227 MB `03236_04002ra.bc` once fetched)
 *    are each a run of type 3 segments of at most ~6.4 MB. A chunk is a new
 *    DAF holding a consecutive run of whole segments, copied word for word
 *    (descriptor doubles, integer descriptors except the data addresses,
 *    segment name and every data word). Nothing is resampled, so there is no
 *    interpolation boundary to get wrong: a type 3 segment never interpolates
 *    outside itself. Precedence is kept because chunk files are furnished in
 *    the original segment order -- SPICE searches later files first and, inside
 *    a file, later segments first, so "segment j of chunk i" vs "segment k of
 *    chunk i+1" keeps the same priority as in the original file. NAIF's
 *    CKSLICER is *not* used: it subsets records by time, which is what makes a
 *    boundary approximate. scripts/check-prepared-ck-chunks.ts checks the
 *    result against the original, structurally and with CSPICE queries.
 *
 * 2. Gzip every prepared file on its own (never one archive), so any kernel or
 *    chunk can be fetched and decoded independently. The manifest keeps
 *    `bytes` (decoded, what a furnished copy costs and what the fetch path
 *    validates) and `transferBytes` (the .gz on the wire), plus the sha256 of
 *    the decoded bytes.
 *
 * Kernels not in the local NAIF cache are left pointing at the original
 * archive URL (the dev server's /naif/ proxy) unless --fetch is given: the
 * prepared manifest is a mixed, explicit fallback, never a silent one. The
 * original manifest (cassini-mission.kernels.json) is not touched.
 *
 * Output:
 *   apps/viewer/.naif-prepared/<dir>/<name>.gz            (gitignored)
 *   apps/viewer/.naif-prepared/index.json                 (cache of sizes/hashes)
 *   apps/viewer/test-catalogs/cassini-mission.prepared.kernels.json
 *
 * The dev server must serve apps/viewer/.naif-prepared at /naif-prepared/ as
 * raw .gz bytes with no Content-Encoding header (the fetch path gunzips).
 *
 * Usage:
 *   node scripts/prepare-cassini-mission-kernels.mjs [--fetch] [--split-over-mb 24] [--chunk-mb 16] [--level 6]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const NAIF = 'https://naif.jpl.nasa.gov';
const SERVED_PREFIX = '../naif/';
const CACHE = resolve(ROOT, 'apps/viewer/.naif-cache');
const PREPARED = resolve(ROOT, 'apps/viewer/.naif-prepared');
const PREPARED_URL = '../naif-prepared/';
const ORIGINAL_MANIFEST = resolve(ROOT, 'apps/viewer/test-catalogs/cassini-mission.kernels.json');
const OUT_MANIFEST = resolve(ROOT, 'apps/viewer/test-catalogs/cassini-mission.prepared.kernels.json');
const ARCHIVE_DATA = 'pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data';

const RECORD = 1024;
const WORDS = 128;

// ── DAF reading and segment-granular splitting ──

/** File record and every segment (summary, name, data address range) of a DAF. */
export function readDaf(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idword = buf.toString('latin1', 0, 8);
  const fmt = buf.toString('latin1', 88, 96);
  const little = fmt === 'LTL-IEEE';
  if (!little && fmt !== 'BIG-IEEE') throw new Error(`unexpected DAF format ${JSON.stringify(fmt)}`);
  const i32 = (off) => (little ? buf.readInt32LE(off) : buf.readInt32BE(off));
  const f64 = (off) => (little ? buf.readDoubleLE(off) : buf.readDoubleBE(off));
  const nd = i32(8);
  const ni = i32(12);
  const fward = i32(76);
  const ss = nd + Math.ceil(ni / 2);
  const nc = 8 * ss;
  const segments = [];
  let rec = fward;
  let guard = 0;
  while (rec > 0) {
    if (++guard > 100_000) throw new Error('summary chain does not end');
    const base = (rec - 1) * RECORD;
    const next = Math.round(f64(base));
    const nsum = Math.round(f64(base + 16));
    for (let i = 0; i < nsum; i++) {
      const at = base + 24 + i * ss * 8;
      const dc = [];
      for (let d = 0; d < nd; d++) dc.push(f64(at + d * 8));
      const ic = [];
      for (let k = 0; k < ni; k++) ic.push(i32(at + nd * 8 + k * 4));
      const name = buf.subarray(base + RECORD + i * nc, base + RECORD + (i + 1) * nc);
      // Summary bytes as stored, so the copy is exact apart from the two addresses.
      const raw = buf.subarray(at, at + ss * 8);
      segments.push({ dc, ic, name: Buffer.from(name), raw: Buffer.from(raw) });
    }
    rec = next;
  }
  return { buf, idword, little, nd, ni, ss, nc, segments };
}

/**
 * A new DAF holding `segments` of `daf`, in the given order, each copied word
 * for word. Layout: file record, one summary record, one name record, data.
 * No comment area (provenance lives in the manifest's `preparedFrom`).
 */
export function writeDafSubset(daf, segments, internalName) {
  const { buf, little, nd, ni, ss, nc } = daf;
  const perRecord = Math.floor((WORDS - 3) / ss);
  if (segments.length > perRecord) throw new Error(`chunk of ${segments.length} segments needs more than one summary record`);
  const dataWords = segments.reduce((s, g) => s + (g.ic[ni - 1] - g.ic[ni - 2] + 1), 0);
  const firstData = 3 * WORDS + 1;
  const free = firstData + dataWords;
  const records = 3 + Math.ceil(dataWords / WORDS);
  const out = Buffer.alloc(records * RECORD);
  // File record: copied (keeps ID word, ND/NI, format, FTP string), then
  // forward/backward summary pointers and first free address set for this file.
  buf.copy(out, 0, 0, RECORD);
  const w32 = (off, v) => (little ? out.writeInt32LE(v, off) : out.writeInt32BE(v, off));
  const wf64 = (off, v) => (little ? out.writeDoubleLE(v, off) : out.writeDoubleBE(v, off));
  out.fill(' ', 16, 76, 'latin1');
  out.write(internalName.slice(0, 60), 16, 'latin1');
  w32(76, 2);
  w32(80, 2);
  w32(84, free);
  // Summary record (2): next 0, prev 0, count.
  const sumBase = RECORD;
  wf64(sumBase, 0);
  wf64(sumBase + 8, 0);
  wf64(sumBase + 16, segments.length);
  // Name record (3) follows; unused name slots are blank, as SPICE writes them.
  const nameBase = 2 * RECORD;
  out.fill(' ', nameBase, nameBase + RECORD, 'latin1');
  let addr = firstData;
  segments.forEach((g, i) => {
    const begin = g.ic[ni - 2];
    const end = g.ic[ni - 1];
    const n = end - begin + 1;
    const at = sumBase + 24 + i * ss * 8;
    g.raw.copy(out, at);
    // The two integer descriptors that are addresses, rewritten.
    w32(at + nd * 8 + (ni - 2) * 4, addr);
    w32(at + nd * 8 + (ni - 1) * 4, addr + n - 1);
    g.name.copy(out, nameBase + i * nc);
    buf.copy(out, (addr - 1) * 8, (begin - 1) * 8, end * 8);
    addr += n;
  });
  return out;
}

/** Consecutive runs of whole segments, each at most `maxBytes` of data (a lone bigger segment stays alone). */
export function groupSegments(daf, maxBytes) {
  const groups = [];
  let cur = [];
  let size = 0;
  const perRecord = Math.floor((WORDS - 3) / daf.ss);
  for (const g of daf.segments) {
    const bytes = (g.ic[daf.ni - 1] - g.ic[daf.ni - 2] + 1) * 8;
    if (cur.length && (size + bytes > maxBytes || cur.length >= perRecord)) {
      groups.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(g);
    size += bytes;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** `00001_00092rc.bc` -> `00001_00092rc.p01.bc`. */
export function chunkName(name, i) {
  const dot = name.lastIndexOf('.');
  return `${name.slice(0, dot)}.p${String(i + 1).padStart(2, '0')}${name.slice(dot)}`;
}

// ── Helpers ──

function localPathOf(k) {
  if (k.url.startsWith(SERVED_PREFIX)) return resolve(CACHE, k.url.slice(SERVED_PREFIX.length));
  return resolve(ROOT, 'apps/viewer/test-catalogs', k.url);
}

async function fetchToCache(k) {
  const rel = k.url.slice(SERVED_PREFIX.length);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${NAIF}/${rel}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const file = resolve(CACHE, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      process.stderr.write(`  fetched ${k.name} (${(bytes.length / 1e6).toFixed(1)} MB)\n`);
      return;
    } catch (err) {
      if (attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function dirOf(k) {
  const m = new RegExp(`${ARCHIVE_DATA}/([a-z]+)/`).exec(k.url);
  return m ? m[1] : 'other';
}

async function main() {
  const { values } = parseArgs({
    options: {
      fetch: { type: 'boolean' },
      'split-over-mb': { type: 'string', default: '24' },
      'chunk-mb': { type: 'string', default: '16' },
      level: { type: 'string', default: '6' },
      only: { type: 'string' },
    },
  });
  const splitOver = Number(values['split-over-mb']) * 1e6;
  const chunkBytes = Number(values['chunk-mb']) * 1e6;
  const level = Number(values.level);
  const original = JSON.parse(readFileSync(ORIGINAL_MANIFEST, 'utf8'));
  const indexFile = resolve(PREPARED, 'index.json');
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : {};
  const settings = `split>${splitOver} chunk<=${chunkBytes} gzip-${level}`;
  if (index.settings !== settings) {
    for (const key of Object.keys(index)) delete index[key];
    index.settings = settings;
  }
  index.files ??= {};

  // CSPICE for SCLK -> ET of chunk descriptors, as the manifest builder does.
  const { createSpiceBindings } = await import('cspice-wasm');
  const spice = await createSpiceBindings();
  for (const name of ['naif0012.tls', 'cas00172.tsc']) {
    const k = original.kernels.find((x) => x.name === name);
    spice.furnsh(name, new Uint8Array(readFileSync(localPathOf(k))));
  }
  const ckWindow = (g) => {
    const sc = Math.trunc(g.ic[0] / 1000);
    return [spice.sct2e(sc, g.dc[0]), spice.sct2e(sc, g.dc[1])];
  };
  const merge = (windows) => {
    const sorted = windows.map((w) => [w[0], w[1]]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const w of sorted) {
      const last = out.at(-1);
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else out.push(w);
    }
    return out.map(([s, t]) => [Math.round(s * 1000) / 1000, Math.round(t * 1000) / 1000]);
  };

  const only = values.only ? new Set(values.only.split(',')) : null;
  const out = [];
  let prepared = 0;
  let fallback = 0;
  for (const k of original.kernels) {
    const local = localPathOf(k);
    if (!existsSync(local) && values.fetch && k.url.startsWith(SERVED_PREFIX) && (!only || only.has(k.name))) await fetchToCache(k);
    if (!k.url.startsWith(SERVED_PREFIX) || !existsSync(local) || (only && !only.has(k.name))) {
      // Not an archive file (de440s, served with the catalog), or not
      // available locally: the original URL, explicitly.
      out.push({ ...k, source: 'original' });
      fallback++;
      continue;
    }
    const dir = dirOf(k);
    const split = k.kind === 'CK' && k.residency === 'temporal' && k.bytes > splitOver;
    const cached = index.files[k.name];
    let pieces = cached?.pieces;
    if (!pieces) {
      const bytes = readFileSync(local);
      if (bytes.length !== k.bytes) throw new Error(`${k.name}: ${bytes.length} bytes on disk, manifest says ${k.bytes}`);
      const parts = [];
      if (split) {
        const daf = readDaf(bytes);
        const groups = groupSegments(daf, chunkBytes);
        groups.forEach((segs, i) => {
          const name = chunkName(k.name, i);
          parts.push({ name, bytes: writeDafSubset(daf, segs, name), coverage: merge(segs.map(ckWindow)), segments: segs.length });
        });
      } else {
        parts.push({ name: k.name, bytes, coverage: k.coverage });
      }
      pieces = parts.map((p) => {
        const gz = gzipSync(p.bytes, { level });
        const file = resolve(PREPARED, dir, `${p.name}.gz`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, gz);
        return {
          name: p.name,
          url: `${PREPARED_URL}${dir}/${p.name}.gz`,
          bytes: p.bytes.length,
          transferBytes: gz.length,
          sha256: sha256(p.bytes),
          ...(p.coverage ? { coverage: p.coverage } : {}),
          ...(p.segments ? { segments: p.segments } : {}),
        };
      });
      index.files[k.name] = { pieces };
      writeFileSync(indexFile, JSON.stringify(index));
      const tb = pieces.reduce((s, p) => s + p.transferBytes, 0);
      process.stderr.write(
        `  ${k.name}: ${(k.bytes / 1e6).toFixed(1)} MB -> ${pieces.length} file${pieces.length > 1 ? 's' : ''}, ${(tb / 1e6).toFixed(1)} MB gz\n`,
      );
    }
    prepared++;
    for (const p of pieces) {
      const { order: _o, url: _u, transferBytes: _t, sha256: _s, coverage: _c, ...rest } = k;
      out.push({
        ...rest,
        name: p.name,
        url: p.url,
        bytes: p.bytes,
        transferBytes: p.transferBytes,
        sha256: p.sha256,
        ...(p.coverage ? { coverage: p.coverage } : {}),
        source: 'prepared',
        ...(pieces.length > 1 ? { preparedFrom: k.name, segments: p.segments } : {}),
      });
    }
  }
  const kernels = out.map(({ order: _was, ...k }, order) => ({ order, ...k }));
  const manifest = {
    ...original,
    kernels,
    prepared: {
      from: 'cassini-mission.kernels.json',
      settings,
      note:
        'source "prepared": served gzipped from apps/viewer/.naif-prepared (scripts/prepare-cassini-mission-kernels.mjs); ' +
        'source "original": not prepared locally, served from the archive through /naif/. CK chunks (preparedFrom) are whole ' +
        'segments of the original copied word for word, in the original segment order.',
    },
  };
  writeFileSync(OUT_MANIFEST, JSON.stringify(manifest) + '\n');
  const sum = (f, key) => kernels.filter(f).reduce((s, k) => s + (k[key] ?? 0), 0);
  const isPrep = (k) => k.source === 'prepared';
  process.stderr.write(
    `wrote ${OUT_MANIFEST}: ${kernels.length} entries from ${original.kernels.length} kernels; ` +
      `${prepared} prepared (${(sum(isPrep, 'bytes') / 1e6).toFixed(0)} MB decoded, ${(sum(isPrep, 'transferBytes') / 1e6).toFixed(0)} MB gz), ` +
      `${fallback} still original\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
