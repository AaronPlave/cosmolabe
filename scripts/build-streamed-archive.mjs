#!/usr/bin/env node
/**
 * Archive inventory + processed sources -> indexed coverage manifest ->
 * static publication directory (#457). Generic over missions.
 *
 *   node scripts/build-streamed-archive.mjs \
 *     --inventory <dir>/inventory.json --sources <dir> --catalog lro-mission.json \
 *     --publication-dir apps/viewer/.naif-publication/lro-mission \
 *     [--split-over-mb 8 --chunk-mb 4] [--allow-partial]
 *
 * <dir> is what scripts/build-archive-kernels.py wrote: native/, derived/ and
 * ledger.jsonl. The kernels are indexed in the inventory's canonical order by
 * scripts/build-kernel-manifest.mjs (coverage from CSPICE, CK reference frames
 * from the segment descriptors), annotated with their provenance and
 * precision, and packaged by scripts/prepare-streamed-kernels.mjs (gzip, and
 * whole type 3 segments re-packed into CK chunks over the split size).
 *
 * Each published kernel says what it is:
 *   precision "native"  -- the archive file itself (`sourceUrl`);
 *   precision "thinned" -- a lossy derivative within `derivedFrom.toleranceArcsec`;
 *   precision "merged"  -- exact (type 2 records merged), equal to the native answer.
 * `derivedFrom` keeps the archive URL, size and hash, and names a segment index
 * (`objects/<archive name>.segments.json`, with its sha256) listing each source
 * segment's descriptor, ET span, byte range and sha256, so a higher-precision
 * consumer can fetch just the native segments it needs
 * (apps/viewer/src/lib/native-attitude.ts). The index is a separate object so
 * the coverage manifest stays small: it is read only for native requests.
 * A family's `quality` ("reconstructed" or "predicted") is copied to its CKs.
 *
 * --allow-partial skips binaries the sources do not have yet (development
 * only: the manifest says `partial: true` and must not be published).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSpiceBindings } from 'cspice-wasm';
import { buildManifest } from './build-kernel-manifest.mjs';
import { ledgerMismatch } from './lib/archive-ledger.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

function readLedger(dir) {
  const records = new Map();
  const path = join(dir, 'ledger.jsonl');
  if (!existsSync(path)) return records;
  for (const line of readFileSync(path, 'utf8').split('\n')) if (line.trim()) {
    const rec = JSON.parse(line);
    records.set(rec.name, rec);
  }
  return records;
}

async function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: 'string' }, sources: { type: 'string' }, catalog: { type: 'string' },
      'publication-dir': { type: 'string' }, 'split-over-mb': { type: 'string', default: '8' },
      'chunk-mb': { type: 'string', default: '4' }, 'allow-partial': { type: 'boolean' },
      'index-only': { type: 'boolean' },
    },
  });
  for (const k of ['inventory', 'sources', 'catalog', 'publication-dir']) if (!values[k]) throw new Error(`--${k} is required`);
  const inventory = JSON.parse(readFileSync(values.inventory, 'utf8'));
  const sources = resolve(values.sources);
  const families = new Map(inventory.families.map((f) => [f.id, f]));
  const ledger = readLedger(sources);
  const publication = resolve(values['publication-dir']);
  const staging = join(sources, 'staging');
  rmSync(join(staging, 'objects'), { recursive: true, force: true });
  mkdirSync(join(staging, 'objects'), { recursive: true });
  const sidecars = join(staging, 'objects');

  // ET spans of source segments come from the archive's own LSK and SCLKs.
  const spice = await createSpiceBindings();
  for (const f of inventory.files) {
    const rec = ledger.get(f.name);
    if (rec?.publish === 'native' && ['LSK', 'SCLK'].includes(f.kind)) spice.furnsh(f.name, readFileSync(join(sources, 'native', rec.output.name)));
  }
  const segmentsOf = (rec) => rec.segments.map((s) => {
    const clock = Math.trunc(s.inst / 1000);
    return { id: s.inst, ref: s.ref, type: s.type, av: s.av, ticks: s.bounds, name: s.name,
      coverage: [spice.sct2e(clock, s.bounds[0]), spice.sct2e(clock, s.bounds[1])], byteRange: s.byteRange, sha256: s.sha256 };
  });
  /** Writes the archive file's segment index; returns its reference. */
  const segmentIndex = (f, rec) => {
    const name = `${f.name}.segments.json`;
    const bytes = Buffer.from(`${JSON.stringify({ schema: 'cosmolabe.native-segments/1', name: f.name, url: f.url,
      bytes: rec.bytes, sha256: rec.sha256, segments: segmentsOf(rec) })}\n`);
    writeFileSync(join(sidecars, name), bytes);
    return { segmentIndex: { url: `objects/${name}`, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
  };
  // A record must still describe its inventory entry: publishing the current
  // URL beside an older source's hash, size or tolerance would be a false provenance.
  const stale = inventory.files.flatMap((f) => {
    const rec = ledger.get(f.name);
    const reason = rec && ledgerMismatch(rec, f, f.family ? families.get(f.family) : undefined);
    return reason && rec.valid !== false ? [`${f.name}: ${reason}`] : [];
  });
  if (stale.length) {
    throw new Error(`${stale.length} ledger records do not match the inventory; rerun scripts/build-archive-kernels.py (first: ${stale.slice(0, 3).join('; ')})`);
  }
  const kernels = [];
  const provenance = new Map();
  const expected = new Map();
  const missing = [];
  for (const f of inventory.files) {
    const rec = ledger.get(f.name);
    const folder = rec?.publish === 'native' ? 'native' : 'derived';
    const file = rec && join(sources, folder, rec.output.name);
    if (!rec || !existsSync(file) || (rec.valid === false)) {
      missing.push(f.name);
      continue;
    }
    symlinkSync(file, join(staging, 'objects', rec.output.name));
    kernels.push(`objects/${rec.output.name}`);
    expected.set(rec.output.name, rec.output);
    const family = f.family ? families.get(f.family) : undefined;
    provenance.set(rec.output.name, rec.publish === 'native'
      ? { precision: 'native', sourceUrl: f.url, ...(f.family ? { family: f.family } : {}), ...(family?.quality && f.kind === 'CK' ? { quality: family.quality } : {}) }
      : {
        precision: rec.publish, family: f.family, ...(family?.quality ? { quality: family.quality } : {}),
        derivedFrom: {
          name: f.name, url: f.url, bytes: rec.bytes, sha256: rec.sha256, toleranceArcsec: rec.toleranceArcsec,
          description: family?.description, ...segmentIndex(f, rec),
        },
      });
  }
  const binaryMissing = missing.filter((n) => /\.(bc|bsp|bpc|bds)$/.test(n));
  if (missing.length && (!values['allow-partial'] || missing.length !== binaryMissing.length)) {
    throw new Error(`${missing.length} inventory files are not processed yet (first: ${missing.slice(0, 3).join(', ')})`);
  }
  const eager = join(staging, 'eager.json');
  writeFileSync(eager, JSON.stringify({ name: values.catalog, spiceKernels: kernels, items: [] }));
  const manifest = await buildManifest(eager, { root: staging });
  manifest.catalog = values.catalog;
  manifest.source = `${inventory.archive} (pinned meta-kernels: ${Object.values(inventory.metaKernels).map((m) => m.name).join(', ')})`;
  if (missing.length) manifest.partial = { missing: missing.length, note: 'Development manifest: not every inventory file is processed.' };
  for (const k of manifest.kernels) {
    if (k.residency === 'unindexed') throw new Error(`could not index ${k.name}`);
    const output = expected.get(k.name);
    if (output?.sha256 !== k.sha256 || output?.bytes !== k.bytes) {
      throw new Error(`${k.name} no longer matches the validated ledger output`);
    }
    if (k.kind === 'CK' && (!k.coverage?.length || k.coverageError || k.unresolvedClocks?.length)) {
      throw new Error(`could not index CK coverage for ${k.name}: ${k.coverageError ?? 'missing coverage or clock'}`);
    }
    Object.assign(k, provenance.get(k.name));
  }
  const indexed = join(staging, 'indexed.json');
  writeFileSync(indexed, `${JSON.stringify(manifest)}\n`);
  process.stderr.write(`indexed ${manifest.kernels.length} kernels (${missing.length} not yet processed)\n`);
  if (values['index-only']) return;
  if (missing.length && existsSync(join(publication, 'coverage.json'))) {
    process.stderr.write('partial manifest: writing a development publication directory\n');
  }
  execFileSync(process.execPath, [join(ROOT, 'scripts/prepare-streamed-kernels.mjs'), '--manifest', indexed,
    '--publication-dir', publication, '--split-over-mb', values['split-over-mb'], '--chunk-mb', values['chunk-mb']],
  { stdio: 'inherit', cwd: ROOT });
  const indexes = [...new Set(manifest.kernels.flatMap((k) => k.derivedFrom?.segmentIndex ? [k.derivedFrom.segmentIndex.url] : []))];
  for (const url of indexes) copyFileSync(join(sidecars, url.slice('objects/'.length)), join(publication, url));
  process.stderr.write(`${indexes.length} native segment indexes\n`);
}

await main();
