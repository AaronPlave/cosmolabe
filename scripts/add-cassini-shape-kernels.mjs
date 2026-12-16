#!/usr/bin/env node
/**
 * Add the Enceladus and Rhea shape kernels to the full-mission Cassini kernel
 * manifests (#456), so instrument footprints and limb tests can use
 * `DSK/UNPRIORITIZED` on the shapes the scene draws.
 *
 * - cas_enceladus_ssd_spc_0128icq_v2.bds is the DSK every annual Cassini
 *   meta-kernel loads (IAU_ENCELADUS as oriented by enceladus_ssd_250728_v2.tpc,
 *   which the manifests already carry).
 * - rhea_weirich2025_spc_128_v1.bds is written from the Weirich and Gaskell
 *   (2025) plates by build-saturn-moon-surfaces.py (IAU_RHEA).
 *
 * Both are baseline (no time coverage) and go straight after the frame kernels,
 * ahead of every temporal kernel, so a window change never refurnishes them.
 * The objects are the gzip files kernels/saturn-moon-shapes publishes, so the
 * archive and the shape kernels serve identical bytes.
 *
 * Run after build-cassini-mission-manifest.mjs and the preparer (see
 * docs/data-hosting.md). Idempotent.
 *
 * Usage: node scripts/add-cassini-shape-kernels.mjs [--publication-dir apps/viewer/.naif-publication/cassini-mission]
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const CATALOGS = join(ROOT, 'apps/viewer/test-catalogs');
const SHAPES = join(CATALOGS, 'kernels/saturn-moon-shapes');
const AFTER = 'cas_v44.tf';
const KERNELS = [
  {
    name: 'cas_enceladus_ssd_spc_0128icq_v2.bds',
    sourceUrl: 'https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/dsk/cas_enceladus_ssd_spc_0128icq_v2.bds',
    devUrl: '../naif/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/dsk/cas_enceladus_ssd_spc_0128icq_v2.bds',
    bodies: [602],
  },
  {
    name: 'rhea_weirich2025_spc_128_v1.bds',
    sourceUrl: 'https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data/rhea_128_p.tab',
    devUrl: 'kernels/saturn-moon-shapes/rhea_weirich2025_spc_128_v1.bds.gz',
    bodies: [605],
    note: 'Written from the source plates, unchanged, by scripts/build-saturn-moon-surfaces.py.',
  },
];

const { values } = parseArgs({ options: { 'publication-dir': { type: 'string', default: 'apps/viewer/.naif-publication/cassini-mission' } } });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Insert (or replace) the shape kernels after AFTER and renumber `order`. */
function withShapes(manifest, entryOf) {
  const kept = manifest.kernels.filter((k) => !KERNELS.some((s) => s.name === k.name));
  const at = kept.findIndex((k) => k.name === AFTER);
  if (at < 0) throw new Error(`${AFTER} is not in the manifest`);
  const kernels = [...kept.slice(0, at + 1), ...KERNELS.map(entryOf), ...kept.slice(at + 1)];
  return { ...manifest, kernels: kernels.map((k, order) => ({ ...k, order })) };
}

const files = KERNELS.map((k) => {
  const gz = readFileSync(join(SHAPES, `${k.name}.gz`));
  const decoded = gunzipSync(gz);
  return { ...k, gzPath: join(SHAPES, `${k.name}.gz`), bytes: decoded.length, sha256: sha(decoded), transferBytes: gz.length };
});
const common = (f) => ({ name: f.name, kind: 'DSK', bytes: f.bytes, residency: 'baseline', bodies: f.bodies, ...(f.note ? { note: f.note } : {}) });

const update = (path, entryOf) => {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify(withShapes(manifest, (k) => entryOf(files.find((f) => f.name === k.name))))}\n`);
  console.log(`${path}: ${KERNELS.map((k) => k.name).join(', ')} after ${AFTER}`);
};

// Development: the original through the NAIF proxy (or our hosted gzip), and the prepared copy.
update(join(CATALOGS, 'cassini-mission.kernels.json'), (f) => ({
  ...common(f), url: f.devUrl, transferBytes: f.devUrl.endsWith('.gz') ? f.transferBytes : f.bytes, sha256: f.sha256,
}));
const prepared = join(ROOT, 'apps/viewer/.naif-prepared/dsk');
mkdirSync(prepared, { recursive: true });
for (const f of files) copyFileSync(f.gzPath, join(prepared, `${f.name}.gz`));
update(join(CATALOGS, 'cassini-mission.prepared.kernels.json'), (f) => ({
  ...common(f), url: `../naif-prepared/dsk/${f.name}.gz`, transferBytes: f.transferBytes, sha256: f.sha256, source: 'prepared',
}));

// The static product the publisher uploads.
const publication = resolve(ROOT, values['publication-dir']);
if (existsSync(join(publication, 'coverage.json'))) {
  for (const f of files) copyFileSync(f.gzPath, join(publication, 'objects', `${f.name}.gz`));
  update(join(publication, 'coverage.json'), (f) => ({
    ...common(f), url: `objects/${f.name}.gz`, transferBytes: f.transferBytes, sha256: f.sha256, source: 'prepared',
    ...(f.name.startsWith('cas_') ? { originalSha256: f.sha256, originalBytes: f.bytes } : {}), sourceUrl: f.sourceUrl,
  }));
} else console.log(`${publication}: no coverage.json, publication not updated`);
