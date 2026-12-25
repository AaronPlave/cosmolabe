#!/usr/bin/env node
/**
 * Prepare an ordered coverage manifest for static hosting. Whole type-3 CK
 * segments can be packed into independently furnishable DAFs without changing
 * their data words, interpolation support or order. Other kernels stay intact.
 *
 * node scripts/prepare-streamed-kernels.mjs --manifest indexed.json --publication-dir staged
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

const RECORD = 1024;
const WORDS = 128;
/**
 * Version of the facts a cached piece carries (coverage, `ck` structures and
 * their `refs`). A cache entry written under another version is
 * prepared again: its files may be reusable, but its metadata is not (#361).
 */
export const PIECE_FACTS_VERSION = 3;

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

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
function atomicWrite(path, data) {
  const temporary = resolve(dirname(path), `.${basename(path)}.partial-${process.pid}`);
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}

async function fetchToCache(url, file) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      mkdirSync(dirname(file), { recursive: true });
      atomicWrite(file, bytes);
      return;
    } catch (err) {
      if (attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

export async function prepare(defaults = {}) {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string', default: defaults.manifest },
      'publication-dir': { type: 'string' },
      fetch: { type: 'boolean' },
      'split-over-mb': { type: 'string', default: defaults.splitOverMb ?? 'Infinity' },
      'chunk-mb': { type: 'string', default: '16' },
      level: { type: 'string', default: '6' },
      only: { type: 'string' },
    },
  });
  const publication = values['publication-dir'];
  if (!values.manifest || (!publication && !defaults.directory)) {
    throw new Error('Usage: --manifest <coverage manifest> --publication-dir <output directory>');
  }
  if (publication && values.only) throw new Error('A publication must include every kernel');
  const input = resolve(values.manifest);
  const directory = resolve(publication ?? defaults.directory);
  const outputManifest = publication ? resolve(directory, 'coverage.json') : resolve(defaults.outputManifest);
  const urlPrefix = publication ? 'objects/' : defaults.urlPrefix;
  const archive = defaults.archive;
  const archivePath = (k) => archive && k.url.startsWith(archive.prefix) ? k.url.slice(archive.prefix.length) : null;
  const localPathOf = (k) => {
    const rel = archivePath(k);
    return rel ? resolve(archive.cache, rel) : fileURLToPath(new URL(k.url, pathToFileURL(input)));
  };
  const sourceUrlOf = (k) => k.sourceUrl ?? (archivePath(k) ? new URL(archivePath(k), archive.base).href : undefined);
  const load = async (k) => {
    const local = localPathOf(k);
    if (!existsSync(local) && values.fetch && archivePath(k)) await fetchToCache(sourceUrlOf(k), local);
    if (!existsSync(local)) return null;
    const served = readFileSync(local);
    const bytes = served[0] === 0x1f && served[1] === 0x8b ? gunzipSync(served) : served;
    if (bytes.length !== k.bytes || (k.sha256 ? sha256(bytes) !== k.sha256 : publication && !archivePath(k))) {
      throw new Error(`${k.name}: source does not match the indexed decoded identity`);
    }
    return bytes;
  };
  const splitOver = Number(values['split-over-mb']) * 1e6;
  const chunkBytes = Number(values['chunk-mb']) * 1e6;
  const level = Number(values.level);
  const manifestBytes = readFileSync(input);
  const original = JSON.parse(manifestBytes);
  if (original.schema !== 'cosmolabe.kernel-manifest/1' || !original.kernels?.length ||
      original.kernels.some((k, order) => k.order !== order) ||
      new Set(original.kernels.map((k) => k.name)).size !== original.kernels.length) {
    throw new Error('Expected a nonempty manifest with unique names in canonical order');
  }
  const indexFile = resolve(directory, publication ? '.index.json' : 'index.json');
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : {};
  const settings = `split>${splitOver} chunk<=${chunkBytes} gzip-${level}`;
  const publicationKey = publication ? sha256(manifestBytes) : undefined;
  if (index.settings !== settings || index.publicationKey !== publicationKey) {
    for (const key of Object.keys(index)) delete index[key];
    index.settings = settings;
    index.publicationKey = publicationKey;
  }
  index.files ??= {};
  const devCache = publication && defaults.directory ? resolve(defaults.directory) : null;
  const devIndexFile = devCache && resolve(devCache, 'index.json');
  const devIndex = devIndexFile && existsSync(devIndexFile)
    ? JSON.parse(readFileSync(devIndexFile, 'utf8')) : null;

  // CSPICE for SCLK -> ET of chunk descriptors, as the manifest builder does.
  const { createSpiceBindings } = await import('cspice-wasm');
  const spice = await createSpiceBindings();
  if (Number.isFinite(splitOver)) {
    for (const k of original.kernels) {
      if (k.kind !== 'FK' && k.kind !== 'LSK' && k.kind !== 'SCLK') continue;
      const bytes = await load(k);
      if (!bytes) throw new Error(`Missing clock/frame dependency ${k.name}`);
      spice.furnsh(k.name, bytes);
    }
  }
  const merge = (windows) => {
    const sorted = windows.map((w) => [w[0], w[1]]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const w of sorted) {
      const last = out.at(-1);
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else out.push(w);
    }
    return publication ? out : out.map(([s, t]) => [Math.round(s * 1000) / 1000, Math.round(t * 1000) / 1000]);
  };

  const only = values.only ? new Set(values.only.split(',')) : null;
  const out = [];
  let prepared = 0;
  let fallback = 0;
  for (const k of original.kernels) {
    const local = localPathOf(k);
    if (!publication && (!archivePath(k) || (!existsSync(local) && !values.fetch) || (only && !only.has(k.name)))) {
      out.push({ ...k, source: 'original' });
      fallback++;
      continue;
    }
    if (k.residency === 'unindexed') throw new Error(`Unindexed kernel: ${k.name}`);
    if (basename(k.name) !== k.name || !/^[a-zA-Z0-9._+-]+$/.test(k.name)) throw new Error(`Invalid kernel name ${k.name}`);
    const dir = publication ? 'objects' : archivePath(k)?.split('/').at(-2) ?? 'other';
    const cached = index.files[k.name];
    let pieces = cached?.pieces;
    if (pieces?.some((p) => !existsSync(resolve(directory, dir, `${p.name}.gz`))) ||
        cached?.factsVersion !== PIECE_FACTS_VERSION ||
        (publication && (!cached?.sourceHash || (k.sha256 && cached.sourceHash !== k.sha256)))) pieces = undefined;
    if (!pieces) {
      const bytes = await load(k);
      if (!bytes) throw new Error(`Missing ${k.name} at ${local}`);
      const sourceHash = sha256(bytes);
      const candidate = k.kind === 'CK' && k.residency === 'temporal' && k.bytes > splitOver;
      const daf = candidate ? readDaf(bytes) : null;
      const split = daf?.segments.every((segment) => segment.ic[2] === 3);
      const parts = [];
      if (split) {
        const groups = groupSegments(daf, chunkBytes);
        groups.forEach((segs, i) => {
          const name = chunkName(k.name, i);
          const chunk = writeDafSubset(daf, segs, name);
          spice.furnsh(name, chunk);
          try {
            const ck = [...new Set(segs.map((g) => g.ic[0]))].map((id) => ({
              id,
              // Base frames of the structure's segments: what a search's frame
              // closure follows next (#361).
              refs: [...new Set(segs.filter((g) => g.ic[0] === id).map((g) => g.ic[1]))].sort((a, b) => a - b),
              windows: spice.ckCoverage(name, id, { level: 'INTERVAL', timeSystem: 'TDB' }),
            }));
            parts.push({ name, bytes: chunk, coverage: merge(ck.flatMap((c) => c.windows)), ck, segments: segs.length });
          } finally {
            spice.unload(name);
          }
        });
      } else {
        parts.push({ name: k.name, bytes, coverage: k.coverage });
      }
      pieces = parts.map((p) => {
        const hash = sha256(p.bytes);
        const old = devIndex?.files?.[k.name]?.pieces?.find((piece) => piece.name === p.name && piece.sha256 === hash);
        const existing = old && resolve(devCache, archivePath(k)?.split('/').at(-2) ?? 'other', `${p.name}.gz`);
        let gz;
        if (existing && existsSync(existing)) {
          const candidate = readFileSync(existing);
          try { if (sha256(gunzipSync(candidate, { maxOutputLength: p.bytes.length })) === hash) gz = candidate; }
          catch { /* An incomplete local gzip is regenerated. */ }
        }
        gz ??= gzipSync(p.bytes, { level });
        const file = resolve(directory, dir, `${p.name}.gz`);
        mkdirSync(dirname(file), { recursive: true });
        atomicWrite(file, gz);
        return {
          name: p.name,
          url: publication ? `${urlPrefix}${p.name}.gz` : `${urlPrefix}${dir}/${p.name}.gz`,
          bytes: p.bytes.length,
          transferBytes: gz.length,
          sha256: hash,
          ...(p.coverage ? { coverage: p.coverage } : {}),
          ...(p.segments ? { segments: p.segments, ck: p.ck } : {}),
        };
      });
      index.files[k.name] = { pieces, sourceHash, factsVersion: PIECE_FACTS_VERSION };
      atomicWrite(indexFile, JSON.stringify(index));
      const tb = pieces.reduce((s, p) => s + p.transferBytes, 0);
      process.stderr.write(
        `  ${k.name}: ${(k.bytes / 1e6).toFixed(1)} MB -> ${pieces.length} file${pieces.length > 1 ? 's' : ''}, ${(tb / 1e6).toFixed(1)} MB gz\n`,
      );
    }
    prepared++;
    for (const p of pieces) {
      const { order: _o, url: _u, transferBytes: _t, sha256: _s, coverage: _c, ck: _ck, structures: _st, ...rest } = k;
      // A chunk's facts are its own, measured from its segments; a whole file's
      // are the input manifest's, as it is now -- never the cache's copy.
      const coverage = p.segments ? p.coverage : k.coverage;
      const facts = p.segments
        ? { preparedFrom: k.name, segments: p.segments, ck: p.ck, structures: p.ck.map((c) => c.id) }
        : { ...(k.ck ? { ck: k.ck } : {}), ...(k.structures ? { structures: k.structures } : {}) };
      out.push({
        ...rest,
        name: p.name,
        url: p.url,
        bytes: p.bytes,
        transferBytes: p.transferBytes,
        sha256: p.sha256,
        ...(coverage ? { coverage } : {}),
        source: 'prepared',
        ...facts,
        ...(publication ? { originalSha256: index.files[k.name].sourceHash, originalBytes: k.bytes, sourceUrl: sourceUrlOf(k) } : {}),
      });
    }
  }
  const kernels = out.map(({ order: _was, ...k }, order) => ({ order, ...k }));
  const manifest = {
    ...original,
    kernels,
    prepared: {
      from: basename(input),
      settings,
      note: publication ? 'Complete static product. CK chunks copy whole segments in source order.' :
        'Prepared gzip objects and explicit original-archive fallbacks for local development.',
    },
  };
  atomicWrite(outputManifest, JSON.stringify(manifest) + '\n');
  const sum = (f, key) => kernels.filter(f).reduce((s, k) => s + (k[key] ?? 0), 0);
  const isPrep = (k) => k.source === 'prepared';
  process.stderr.write(
    `wrote ${outputManifest}: ${kernels.length} entries from ${original.kernels.length} kernels; ` +
      `${prepared} prepared (${(sum(isPrep, 'bytes') / 1e6).toFixed(0)} MB decoded, ${(sum(isPrep, 'transferBytes') / 1e6).toFixed(0)} MB gz), ` +
      `${fallback} still original\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepare().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
