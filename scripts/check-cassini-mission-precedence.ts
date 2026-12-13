/**
 * Check precedence within the reduced v1 prototype inventory (#440).
 * Use check-cassini-archive-spks.py to compare positions with the original
 * annual SPK inventory in native CSPICE.
 *
 * The manifest's order is the union of the archive's cas_YYYY_vNN.tm
 * meta-kernels at first appearance. That is only right if it keeps every
 * year's own precedence, and if the kernels the streaming planner leaves out
 * at an epoch could not have changed an answer there. Two checks:
 *
 * 1. Static, every year: the year's files (after the prototype's deliberate
 *    exclusions) must appear in the manifest in the same relative order; and
 *    the always-resident files the year does *not* load are listed, since they
 *    can override the year's own text kernels (a newer FK, PCK or IK).
 *
 * 2. Live, a handful of epochs: CSPICE loaded from the year's meta-kernel order
 *    (same exclusions, de440s at the planets' place, temporal files limited to
 *    those whose descriptors touch the padded epoch) against CSPICE loaded with
 *    exactly what the streaming planner requires there. Spacecraft state,
 *    Saturn state, bus attitude and the ISS NAC boresight frame must agree
 *    bit for bit, or fail the same way. Where both fail, the epoch is also
 *    tried with the archive's predicted (py_as_flown) CKs that the prototype
 *    leaves out, to tell a gap in reconstructed attitude from unloaded data.
 *
 * Archive files are read from the dev server's NAIF cache
 * (apps/viewer/.naif-cache) and fetched into it when missing.
 *
 * Usage: node_modules/.bin/jiti scripts/check-cassini-mission-precedence.ts [--epochs a,b,...]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSpiceBindings, type SpiceBindings } from 'cspice-wasm';
import {
  DEFAULT_RESIDENCY_POLICY,
  parseKernelManifest,
  planResidency,
  type ManifestKernel,
} from '../apps/viewer/src/lib/kernel-residency';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NAIF = 'https://naif.jpl.nasa.gov';
const ARCHIVE_PATH = '/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000';
const CACHE = resolve(ROOT, 'apps/viewer/.naif-cache');
const MANIFEST = resolve(ROOT, 'apps/viewer/test-catalogs/cassini-mission.kernels.json');
const EXCLUDED = new Set(['spk/180927AP_RE_90165_18018.bsp', 'spk/sat427.bsp']);
const BUS_CK = /^ck\/\d{5}_\d{5}(ra|rb|rc|ra_hf|pd|pa_gapfill)(_v\d+)?\.bc$/;
const PREDICTED_CK = /^ck\/\d{5}_\d{5}py_as_flown(_v\d+)?\.bc$/;

const DEFAULT_EPOCHS = [
  '1999-08-18T03:10:00', // Earth flyby (cruise)
  '2000-12-30T10:05:00', // Jupiter closest approach
  '2004-01-05T12:00:00', // year boundary: ra, rc and pd CKs overlap
  '2004-07-01T02:48:00', // Saturn orbit insertion
  '2005-01-10T12:00:00', // year boundary: ra CKs under the year's pa_gapfill
  '2014-02-10T12:00:00', // ra CKs under 2014's pa_gapfill
  '2005-07-14T19:55:00', // Enceladus E2
  '2007-09-10T14:16:00', // Iapetus, NAC boresight viewpoint
  '2015-10-28T15:22:00', // Enceladus E21 plume dive
  '2017-09-15T10:15:00', // final plunge
];

async function archiveFile(path: string): Promise<Uint8Array> {
  const local = resolve(CACHE, `.${ARCHIVE_PATH}/data/${path}`);
  if (existsSync(local)) return new Uint8Array(readFileSync(local));
  const res = await fetch(`${NAIF}${ARCHIVE_PATH}/data/${path}`);
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  mkdirSync(dirname(local), { recursive: true });
  writeFileSync(local, bytes);
  process.stderr.write(`  fetched ${path} (${(bytes.length / 2 ** 20).toFixed(1)} MB)\n`);
  return bytes;
}

async function text(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

/** Latest meta-kernel per year, as its ordered list of archive paths. */
async function yearMetaKernels(): Promise<Map<number, { mk: string; paths: string[] }>> {
  const listing = await text(`${NAIF}${ARCHIVE_PATH}/extras/mk/`);
  const all = [...new Set(listing.match(/cas_\d{4}_v\d+\.tm/g))];
  const out = new Map<number, { mk: string; paths: string[] }>();
  for (let year = 1997; year <= 2017; year++) {
    const mk = all.filter((n) => n.startsWith(`cas_${year}_`)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)!;
    const body = (await text(`${NAIF}${ARCHIVE_PATH}/extras/mk/${mk}`)).split('\\begindata')[1];
    out.set(year, { mk, paths: [...body.matchAll(/'\$KERNELS\/([^']+)'/g)].map((m) => m[1]) });
  }
  return out;
}

const keep = (path: string) => {
  if (EXCLUDED.has(path)) return false;
  const dir = path.split('/')[0];
  if (dir === 'ck') return BUS_CK.test(path);
  return ['lsk', 'pck', 'fk', 'ik', 'sclk', 'spk'].includes(dir);
};
const base = (path: string) => path.split('/').pop()!;

type Answer = string;
function answers(s: SpiceBindings, et: number): Record<string, Answer> {
  const q = (f: () => unknown): Answer => {
    try {
      return JSON.stringify(f());
    } catch (err) {
      return `ERROR ${String((err as Error).message).split('\n')[0].slice(0, 90)}`;
    }
  };
  return {
    'CASSINI wrt SUN': q(() => s.spkezr('CASSINI', et, 'J2000', 'NONE', 'SUN')),
    'CASSINI wrt SATURN': q(() => s.spkezr('CASSINI', et, 'J2000', 'NONE', 'SATURN')),
    'SATURN wrt SUN': q(() => s.spkezr('SATURN', et, 'J2000', 'NONE', 'SUN')),
    'CASSINI_SC_COORD -> J2000': q(() => s.pxform('CASSINI_SC_COORD', 'J2000', et)),
    'CASSINI_ISS_NAC -> J2000': q(() => s.pxform('CASSINI_ISS_NAC', 'J2000', et)),
  };
}

async function load(names: { name: string; path?: string; local?: string }[]): Promise<SpiceBindings> {
  const s = await createSpiceBindings();
  for (const k of names) {
    const bytes = k.local ? new Uint8Array(readFileSync(k.local)) : await archiveFile(k.path!);
    s.furnsh(k.name, bytes);
  }
  return s;
}

async function main() {
  const { values } = parseArgs({ options: { epochs: { type: 'string' } } });
  const manifest = parseKernelManifest(JSON.parse(readFileSync(MANIFEST, 'utf8')));
  const byName = new Map(manifest.kernels.map((k) => [k.name, k]));
  const pathOf = (k: ManifestKernel) => k.url.split('/cosp_1000/data/')[1];
  const deLocal = resolve(ROOT, 'apps/viewer/test-catalogs/kernels/de440s.bsp');
  const years = await yearMetaKernels();
  let problems = 0;

  const clock = await load(
    manifest.kernels.filter((k) => k.kind === 'LSK').map((k) => ({ name: k.name, path: pathOf(k) })),
  );

  // ── 1. static order and extra always-resident files, every year ──
  console.log('Static check against each year\'s meta-kernel');
  for (const [year, { mk, paths }] of years) {
    const kept = paths.filter(keep).map(base);
    const missing = kept.filter((n) => !byName.has(n));
    // Precedence is per kernel type, and only matters where two files cover
    // the same time: a pair the manifest loads the other way round is a real
    // conflict only if both are SPKs (or both CKs) overlapping within the year.
    const yearStart = clock.str2et(`${year}-01-01T00:00:00`);
    const yearEnd = clock.str2et(`${year + 1}-01-01T00:00:00`);
    const listed = kept.filter((n) => byName.has(n)).map((n) => byName.get(n)!);
    let inversions = 0;
    const conflicts: string[] = [];
    for (let i = 0; i < listed.length; i++) {
      for (let j = i + 1; j < listed.length; j++) {
        const [x, y] = [listed[i], listed[j]];
        if (x.order < y.order || x.kind !== y.kind || !['SPK', 'CK'].includes(x.kind)) continue;
        inversions++;
        const overlap = (x.coverage ?? [[-Infinity, Infinity]]).some(([s1, e1]) =>
          (y.coverage ?? [[-Infinity, Infinity]]).some(([s2, e2]) =>
            Math.max(s1, s2, yearStart) < Math.min(e1, e2, yearEnd)),
        );
        if (overlap) conflicts.push(`${y.name} after ${x.name}`);
      }
    }
    const inYear = new Set(paths.map(base));
    const extra = manifest.kernels
      .filter((k) => k.residency === 'baseline' && k.name !== 'de440s.bsp' && !inYear.has(k.name))
      .map((k) => k.name);
    if (missing.length || conflicts.length) problems++;
    console.log(
      `  ${year} ${mk}: ${kept.length} files, ` +
        (conflicts.length
          ? `PRECEDENCE CONFLICT (year loads ${conflicts.join('; ')})`
          : `order preserved${inversions ? ` (${inversions} same-type pair(s) reversed, none overlapping in ${year})` : ''}`) +
        (missing.length ? `, ${missing.length} not in manifest: ${missing.slice(0, 4).join(', ')}` : '') +
        (extra.length ? `; always resident but not in this year: ${extra.join(', ')}` : ''),
    );
  }

  // ── 2. live comparisons ──
  const epochs = values.epochs ? values.epochs.split(',') : DEFAULT_EPOCHS;
  const pad = DEFAULT_RESIDENCY_POLICY.padSeconds;
  for (const utc of epochs) {
    const et = clock.str2et(utc);
    const year = Number(utc.slice(0, 4));
    const { mk, paths } = years.get(year)!;
    const touches = (k: ManifestKernel) =>
      k.residency !== 'temporal' || (k.coverage ?? []).some(([s, e]) => s <= et + pad && e >= et - pad);

    // Reference: the year's own order, de440s where the excluded planets file was.
    const ref: { name: string; path?: string; local?: string }[] = [];
    for (const p of paths) {
      if (p === 'spk/180927AP_RE_90165_18018.bsp') ref.push({ name: 'de440s.bsp', local: deLocal });
      if (!keep(p)) continue;
      const k = byName.get(base(p));
      if (k && touches(k)) ref.push({ name: k.name, path: p });
    }
    // Streamed: what the planner requires at the epoch, in manifest order.
    const plan = planResidency(manifest, et, 0, new Set(), { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: 0 });
    const streamed = plan.required.map((n) => {
      const k = byName.get(n)!;
      return k.name === 'de440s.bsp' ? { name: k.name, local: deLocal } : { name: k.name, path: pathOf(k) };
    });

    process.stderr.write(`${utc}: reference ${ref.length} files (${mk}), streamed ${streamed.length}\n`);
    const a = await load(ref);
    const b = await load(streamed);
    const ra = answers(a, et);
    const rb = answers(b, et);
    console.log(`\n${utc} (${mk}; reference ${ref.length} files, streamed plan ${streamed.length})`);
    const refOnly = ref.map((k) => k.name).filter((n) => !plan.required.includes(n));
    const planOnly = plan.required.filter((n) => !ref.some((k) => k.name === n));
    if (refOnly.length) console.log(`  in the year's list but not the plan: ${refOnly.join(', ')}`);
    if (planOnly.length) console.log(`  in the plan but not the year's list: ${planOnly.join(', ')}`);
    for (const key of Object.keys(ra)) {
      const same = ra[key] === rb[key];
      if (!same) problems++;
      const shown = ra[key].startsWith('ERROR') ? ra[key] : 'answered';
      console.log(`  ${same ? 'same' : 'DIFFERENT'}  ${key}: ${shown}${same ? '' : ` | streamed: ${rb[key].slice(0, 100)}`}`);
    }
    // Attitude both fail: is it a gap in reconstructed attitude, or data left out?
    if (ra['CASSINI_SC_COORD -> J2000'].startsWith('ERROR')) {
      const predicted = paths.filter((p) => PREDICTED_CK.test(p));
      const sclk = manifest.kernels.filter((k) => k.kind === 'SCLK' || k.kind === 'LSK' || k.kind === 'FK');
      const covering: string[] = [];
      for (const p of predicted) {
        const s = await load([...sclk.map((k) => ({ name: k.name, path: pathOf(k) })), { name: base(p), path: p }]);
        try {
          s.pxform('CASSINI_SC_COORD', 'J2000', et);
          covering.push(base(p));
        } catch {
          // not this one
        }
      }
      console.log(
        covering.length
          ? `  attitude gap in the reconstructions; predicted attitude (left out of the prototype) covers it: ${covering.join(', ')}`
          : '  attitude gap in the reconstructions and in the predicted CKs: no attitude exists here',
      );
    }
  }
  console.log(problems ? `\n${problems} problem(s)` : '\nNo precedence or coverage discrepancies.');
  process.exitCode = problems ? 1 : 0;
}

await main();
