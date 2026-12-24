// A coverage manifest is viewer input; manifest.json is the publisher's receipt.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { validateKernelHeader } from './kernels.mjs';

export const COVERAGE_FILE = 'coverage.json';
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Distinct `derivedFrom.segmentIndex` references of a coverage manifest. */
export function segmentIndexes(manifest) {
  const refs = new Map();
  for (const k of manifest.kernels) {
    const ref = k.derivedFrom?.segmentIndex;
    if (!ref) continue;
    if (!/^objects\/[\w.+-]+\.segments\.json$/.test(ref.url)) throw new Error(`Invalid segment index path for ${k.name}`);
    refs.set(ref.url, ref);
  }
  return [...refs.values()];
}

export async function streamedKernelsManifest({ dataset, build, entries, inventorySha256, srcDir, gitCommit }) {
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const coverageFile = files.get(COVERAGE_FILE);
  if (!coverageFile) throw new Error('Missing coverage.json');
  files.delete(COVERAGE_FILE);
  const manifest = JSON.parse(readFileSync(join(srcDir, COVERAGE_FILE), 'utf8'));
  if (manifest.schema !== 'cosmolabe.kernel-manifest/1' || !manifest.kernels?.length) {
    throw new Error('Expected a nonempty coverage manifest');
  }
  if (manifest.partial) throw new Error('coverage.json is a partial development manifest (scripts/build-streamed-archive.mjs --allow-partial)');
  const names = new Set();
  const kernels = [];
  for (const [order, k] of manifest.kernels.entries()) {
    if (k.order !== order || names.has(k.name) || !/^[\w.+-]+$/.test(k.name) ||
        !['baseline', 'temporal'].includes(k.residency) ||
        k.url !== `objects/${k.name}${k.url?.endsWith('.gz') ? '.gz' : ''}`) {
      throw new Error(`Invalid order, name, path or residency for ${k.name}`);
    }
    names.add(k.name);
    let previous = -Infinity;
    if ((k.residency === 'temporal' && !k.coverage?.length) ||
        (k.coverage ?? []).some(([start, end]) => {
          const invalid = !Number.isFinite(start) || !Number.isFinite(end) || start > end || start < previous;
          previous = end;
          return invalid;
        })) throw new Error(`Invalid coverage for ${k.name}`);
    const entry = files.get(k.url);
    if (!entry || entry.size !== k.transferBytes || entry.gzip !== k.url.endsWith('.gz')) {
      throw new Error(`Missing object or encoded size/format mismatch for ${k.name}`);
    }
    const path = join(srcDir, entry.path);
    await validateKernelHeader(path);
    const encoded = readFileSync(path);
    const decoded = entry.gzip ? gunzipSync(encoded, { maxOutputLength: k.bytes }) : encoded;
    if (decoded.length !== k.bytes || digest(decoded) !== k.sha256 || digest(encoded) !== entry.sha256) {
      throw new Error(`Object identity mismatch for ${k.name}`);
    }
    kernels.push(entry);
    files.delete(k.url);
  }
  // Segment indexes of thinned CKs (scripts/build-streamed-archive.mjs), read only for native-precision requests.
  for (const ref of segmentIndexes(manifest)) {
    const entry = files.get(ref.url);
    if (!entry || entry.gzip || entry.size !== ref.bytes || entry.sha256 !== ref.sha256) {
      throw new Error(`Missing segment index or identity mismatch for ${ref.url}`);
    }
    kernels.push(entry);
    files.delete(ref.url);
  }
  if (files.size) throw new Error(`Files outside the coverage manifest: ${[...files.keys()].join(', ')}`);
  return {
    kind: 'streamed-kernels', name: dataset.name, build, gitCommit,
    coverage: coverageFile, files: kernels,
    inventory: { path: 'inventory.jsonl.gz', sha256: inventorySha256 },
  };
}
