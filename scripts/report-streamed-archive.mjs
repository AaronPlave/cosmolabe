#!/usr/bin/env node
// Usage: node scripts/report-streamed-archive.mjs INVENTORY LEDGER PUBLICATION_DIR
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const [inventoryPath, ledgerPath, publication] = process.argv.slice(2);
assert.ok(publication, 'Supply the inventory, ledger, and prepared publication directory');
const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));
const records = new Map((await readFile(ledgerPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => {
  const record = JSON.parse(line);
  return [record.name, record];
}));
const manifestBytes = await readFile(join(publication, 'coverage.json'));
const manifest = JSON.parse(manifestBytes);
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
const stats = values => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  return { min: at(0), p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
};

const families = Object.fromEntries([...inventory.families.map(f => f.id), 'support'].map(family => {
  const sources = inventory.files.filter(f => (f.family ?? 'support') === family);
  const completed = sources.map(f => records.get(f.name)).filter(r => r && r.valid !== false);
  const published = manifest.kernels.filter(k => (k.family ?? 'support') === family);
  const indexes = new Map(published.filter(k => k.derivedFrom?.segmentIndex)
    .map(k => [k.derivedFrom.segmentIndex.url, k.derivedFrom.segmentIndex.bytes]));
  const reductions = completed.filter(r => r.cspice);
  const retained = record => sum(record.segments, s => s.kept) / sum(record.segments, s => s.records);
  return [family, {
    sourceFiles: sources.length,
    sourceBytes: sum(sources, f => f.bytes),
    completedFiles: completed.length,
    completedSourceBytes: sum(completed, f => f.bytes),
    reducedOutputBytes: sum(completed, f => f.output.bytes),
    publishedObjects: published.length,
    publishedBytes: sum(published, k => k.transferBytes),
    segmentIndexBytes: sum([...indexes.values()], bytes => bytes),
    publishedChunkBytes: stats(published.filter(k => k.preparedFrom).map(k => k.transferBytes)),
    retainedKnotFractionPerFile: stats(reductions.map(retained)),
    cspiceMaxArcsecPerFile: stats(reductions.flatMap(r => r.cspice.arcsec ? [r.cspice.arcsec.max] : [])),
    leastCompressed: reductions.map(r => ({
      name: r.name, retained: retained(r), sourceBytes: r.bytes, outputBytes: r.output.bytes,
    })).sort((a, b) => b.retained - a.retained).slice(0, 3),
  }];
}));

console.log(JSON.stringify({
  coverage: { bytes: manifestBytes.length, gzipBytes: gzipSync(manifestBytes).length, partial: manifest.partial ?? false },
  settings: manifest.prepared?.settings,
  invalidFiles: [...records.values()].filter(r => r.valid === false).map(r => r.name),
  families,
}, null, 2));
