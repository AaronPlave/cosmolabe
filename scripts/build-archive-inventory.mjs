#!/usr/bin/env node
/**
 * Ordered source inventory of a NAIF PDS SPICE archive, from its pinned
 * per-year meta-kernels (#457). Generic: the mission is a config file.
 *
 * The order is NAIF's: the union of the pinned meta-kernels, merged so every
 * year's relative order of SPKs and of CKs holds (precedenceOrder). Each file
 * is matched to a family from the config, which says how it is published:
 * native (byte for byte) or thinned to an angular bound (CK type 3 only).
 * Nothing large is downloaded: sizes come from HEAD requests.
 *
 *   node scripts/build-archive-inventory.mjs --config scripts/lro-mission-sources.json \
 *     --out work/lro/inventory.json [--repin]
 *
 * --repin replaces the pinned meta-kernels with the latest version of each
 * year in the archive listing and rewrites their hashes in the config.
 *
 * Config:
 *   archive        archive root URL (…/xxsp_1000)
 *   metaKernels    { "<year>": { name, sha256 } } in extras/mk/
 *   metaKernelPattern  regex with the year as group 1 (for --repin)
 *   families       [{ id, match (regex on data-relative path), publish: "native" | "thinned",
 *                    thinArcsec?, rateRadS?, description }]
 *   exclude        regexes of data-relative paths left out (with a reason in the config)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fetchRetry, fetchText, metaKernelUnion, pool, precedenceOrder } from './lib/pds-archive.mjs';

export const INVENTORY_SCHEMA = 'cosmolabe.archive-inventory/1';

const KIND_BY_DIR = { spk: 'SPK', ck: 'CK', fk: 'FK', ik: 'IK', sclk: 'SCLK', pck: 'PCK', lsk: 'LSK', dsk: 'DSK' };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function kindOf(path) {
  const [dir, file] = path.split('/');
  if (dir === 'pck' && file.endsWith('.bpc')) return 'BPCK';
  return KIND_BY_DIR[dir] ?? 'unknown';
}

export function familyOf(config, path) {
  return config.families.find((f) => new RegExp(f.match).test(path)) ?? null;
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, out: { type: 'string' }, repin: { type: 'boolean' } } });
  if (!values.config || !values.out) throw new Error('usage: --config <json> --out <inventory.json> [--repin]');
  const configPath = resolve(values.config);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const mkUrl = (name) => `${config.archive}/extras/mk/${name}`;

  if (values.repin) {
    const listing = await fetchText(`${config.archive}/extras/mk/`);
    const pattern = new RegExp(config.metaKernelPattern, 'g');
    const latest = new Map();
    for (const m of new Set(listing.match(pattern))) {
      const year = new RegExp(config.metaKernelPattern).exec(m)[1];
      const cur = latest.get(year);
      if (!cur || cur.localeCompare(m, 'en', { numeric: true }) < 0) latest.set(year, m);
    }
    config.metaKernels = {};
    for (const [year, name] of [...latest].sort()) {
      config.metaKernels[year] = { name, sha256: sha256(await fetchText(mkUrl(name))) };
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    process.stderr.write(`repinned ${latest.size} meta-kernels in ${values.config}\n`);
  }

  const metaKernels = [];
  for (const [year, pin] of Object.entries(config.metaKernels).sort()) {
    const text = await fetchText(mkUrl(pin.name));
    if (sha256(text) !== pin.sha256) throw new Error(`${pin.name} changed upstream: rerun with --repin to accept it`);
    metaKernels.push([Number(year), text, pin.name]);
  }
  const { order, lists } = metaKernelUnion(metaKernels);
  const excluded = (config.exclude ?? []).map((e) => new RegExp(e.match));
  const kept = order.filter((k) => !excluded.some((re) => re.test(k.path)));
  const unmatched = kept.filter((k) => ['SPK', 'CK'].includes(kindOf(k.path)) && !familyOf(config, k.path));
  if (unmatched.length) throw new Error(`binary kernels with no family: ${unmatched.slice(0, 5).map((k) => k.path).join(', ')}`);

  const files = await pool(kept, 12, async (k) => {
    const url = `${config.archive}/data/${k.path}`;
    const res = await fetchRetry(url, { method: 'HEAD' });
    const family = familyOf(config, k.path);
    return {
      name: k.path.split('/').pop(), path: k.path, url, kind: kindOf(k.path),
      bytes: Number(res.headers.get('content-length')),
      ...(family ? { family: family.id } : {}),
      firstYear: k.firstKey, metaKernel: k.metaKernel,
    };
  }, 'HEAD ');
  const names = new Set();
  for (const f of files) {
    if (names.has(f.name)) throw new Error(`two archive paths share the name ${f.name}`);
    names.add(f.name);
  }
  const ordered = precedenceOrder(files, lists).map((f, order) => ({ order, ...f }));
  const inventory = {
    schema: INVENTORY_SCHEMA,
    archive: config.archive,
    metaKernels: Object.fromEntries(Object.entries(config.metaKernels).map(([y, p]) => [y, { ...p, url: mkUrl(p.name) }])),
    families: config.families,
    exclude: config.exclude ?? [],
    files: ordered,
  };
  mkdirSync(dirname(resolve(values.out)), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(inventory, null, 1)}\n`);
  const byFamily = new Map();
  for (const f of ordered) {
    const key = f.family ?? f.kind;
    const e = byFamily.get(key) ?? { n: 0, bytes: 0 };
    e.n++;
    e.bytes += f.bytes;
    byFamily.set(key, e);
  }
  for (const [key, e] of byFamily) process.stderr.write(`  ${key}: ${e.n} files, ${(e.bytes / 1e9).toFixed(2)} GB\n`);
  process.stderr.write(`wrote ${values.out}: ${ordered.length} files (${order.length - kept.length} excluded)\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
