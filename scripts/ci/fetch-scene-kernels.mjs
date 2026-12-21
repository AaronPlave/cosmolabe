#!/usr/bin/env node
/**
 * Materialize the SPICE kernels a set of viewer test catalogs furnish, for CI.
 *
 * Mission kernels are not in Git (see docs/data-hosting.md): a developer gets
 * them from a fetch script or from the pinned hosted build through the dev
 * server's fallback. `vite preview`, which the visual harness photographs, has
 * no such fallback, so a missing kernel used to come back as the SPA's
 * index.html and the scene silently drew without it.
 *
 * For each catalog named on the command line (test-catalogs/<name>.json), this
 * walks its `require` graph, collects every `spiceKernels` entry, and for each
 * one that is not on disk downloads it from the dataset's pinned, immutable
 * build (scripts/data-hosting/datasets.json), checking size and SHA-256 against
 * that build's own inventory. Files already present are left alone. Anything
 * it cannot account for is an error: no partial set.
 *
 * Usage: node scripts/ci/fetch-scene-kernels.mjs [--dry-run] cassini-soi [more catalogs…]
 *        --dry-run lists what would be fetched, and from where, without network.
 * Env:   DATA_BASE_URL (default https://data.aaronplave.com)
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { joinUrl, loadDatasets, remotePrefix } from '../data-hosting/lib/datasets.mjs';
import { matchDataset, resolveLocalPath } from '../data-hosting/lib/hosted-catalogs.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CATALOGS = join(REPO, 'apps/viewer/test-catalogs');
const BASE_URL = process.env.DATA_BASE_URL || 'https://data.aaronplave.com';

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const names = args.filter((a) => a !== '--dry-run');
if (!names.length) {
  console.error('usage: node scripts/ci/fetch-scene-kernels.mjs <catalog> [catalog…]');
  process.exit(2);
}

/** Kernel paths (relative to test-catalogs/) furnished by a catalog and everything it requires. */
function kernelPaths(catalogRel, seen = new Set(), out = new Set()) {
  if (seen.has(catalogRel)) return out;
  seen.add(catalogRel);
  const json = JSON.parse(readFileSync(join(CATALOGS, catalogRel), 'utf8'));
  for (const req of json.require ?? []) {
    const rel = resolveLocalPath(typeof req === 'string' ? req : req?.url, catalogRel);
    if (!rel) throw new Error(`${catalogRel}: cannot resolve require ${JSON.stringify(req)}`);
    kernelPaths(rel, seen, out);
  }
  const visit = (node) => {
    for (const ref of node.spiceKernels ?? []) {
      const value = typeof ref === 'string' ? ref : ref?.url;
      // Absolute URLs are already hosted; the viewer fetches them itself.
      if (typeof value === 'string' && /^[a-z]+:/i.test(value)) continue;
      const rel = resolveLocalPath(value, catalogRel);
      if (!rel) throw new Error(`${catalogRel}: cannot resolve kernel ${JSON.stringify(ref)}`);
      out.add(rel);
    }
    for (const item of node.items ?? []) visit(item);
  };
  visit(json);
  return out;
}

async function get(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= 2) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

const inventories = new Map();
async function inventory(ds) {
  const prefix = remotePrefix(ds);
  if (!inventories.has(prefix)) {
    const text = gunzipSync(await get(joinUrl(BASE_URL, `${prefix}inventory.jsonl.gz`))).toString('utf8');
    const entries = new Map();
    for (const line of text.split('\n')) if (line.trim()) {
      const e = JSON.parse(line);
      entries.set(e.path, e);
    }
    inventories.set(prefix, entries);
  }
  return inventories.get(prefix);
}

const { datasets } = loadDatasets();
const wanted = new Set();
for (const name of names) for (const rel of kernelPaths(`${name}.json`)) wanted.add(rel);

const problems = [];
let fetched = 0;
for (const rel of [...wanted].sort()) {
  const dest = join(CATALOGS, ...rel.split('/'));
  if (existsSync(dest)) {
    // An LFS pointer is on disk but is not the kernel.
    if (readFileSync(dest).subarray(0, 40).toString('latin1').startsWith('version https://git-lfs')) {
      problems.push(`${rel}: is a Git LFS pointer; smudge it (ci-setup lfs-assets) instead`);
    }
    continue;
  }
  const match = matchDataset(rel, datasets);
  if (!match || !match.rest || !match.ds.build || match.ds.localOnly) {
    problems.push(`${rel}: missing, and no pinned hosted dataset provides it`);
    continue;
  }
  if (DRY_RUN) {
    console.log(`[fetch-scene-kernels] would fetch ${rel} ← ${match.id}@${match.ds.build}`);
    continue;
  }
  const entry = (await inventory(match.ds)).get(match.rest);
  if (!entry) {
    problems.push(`${rel}: not in ${match.id} build ${match.ds.build}`);
    continue;
  }
  const url = joinUrl(BASE_URL, remotePrefix(match.ds) + match.rest.split('/').map(encodeURIComponent).join('/'));
  const bytes = await get(url);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== entry.size || sha256 !== entry.sha256) {
    problems.push(`${rel}: ${url} returned ${bytes.length} B sha256 ${sha256.slice(0, 12)}, inventory says ${entry.size} B ${entry.sha256.slice(0, 12)}`);
    continue;
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(`${dest}.part`, bytes);
  renameSync(`${dest}.part`, dest);
  fetched++;
  console.log(`[fetch-scene-kernels] ${rel} ← ${match.id}@${match.ds.build} (${(bytes.length / 1e6).toFixed(1)} MB)`);
}

console.log(`[fetch-scene-kernels] ${wanted.size} kernel(s) for ${names.join(', ')}: ${fetched} fetched${DRY_RUN ? ' (dry run)' : ''}`);
if (problems.length) {
  console.error('[fetch-scene-kernels] FAILED:\n' + problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
