/**
 * Closest-approach times for the Cassini mission activities in
 * test-catalogs/cassini-mission.json (#448), from the reconstructed SPKs the
 * streamed catalog plays: for each nominal flyby, the SPKs the residency
 * planner requires around it are loaded (from the local NAIF caches, else the
 * dev server), and the Cassini-target distance is minimized (60 s scan, then
 * golden-section to 0.01 s). Prints UTC and range, to paste into the catalog.
 *
 *   node_modules/.bin/jiti scripts/cassini-flyby-times.mts [--manifest indexed.json] [--server http://localhost:5199]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { createSpiceBindings } from 'cspice-wasm';
import { DEFAULT_RESIDENCY_POLICY, parseKernelManifest, planResidency, reconcileOps } from '../apps/viewer/src/lib/kernel-residency.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOGS = resolve(ROOT, 'apps/viewer/test-catalogs');
const { values } = parseArgs({ options: {
  server: { type: 'string', default: 'http://localhost:5199' },
  manifest: { type: 'string', default: resolve(CATALOGS, 'cassini-mission.prepared.kernels.json') },
} });
const manifest = parseKernelManifest(JSON.parse(readFileSync(values.manifest, 'utf8')));
const byName = new Map(manifest.kernels.map(k => [k.name, k]));
const geometryKinds = new Set(['LSK', 'SPK']);

export const FLYBYS: [id: string, target: string, nominalUtc: string][] = [
  ['venus-1', 'VENUS', '1998-04-26T13:44'],
  ['venus-2', 'VENUS', '1999-06-24T20:30'],
  ['earth', 'EARTH', '1999-08-18T03:28'],
  ['jupiter', 'JUPITER', '2000-12-30T10:05'],
  ['phoebe', 'PHOEBE', '2004-06-11T19:33'],
  ['titan-ta', 'TITAN', '2004-10-26T15:30'],
  ['enceladus-e2', 'ENCELADUS', '2005-07-14T19:55'],
  ['hyperion', 'HYPERION', '2005-09-26T02:24'],
  ['iapetus', 'IAPETUS', '2007-09-10T14:16'],
  ['enceladus-e21', 'ENCELADUS', '2015-10-28T15:22'],
  ['titan-t126', 'TITAN', '2017-04-22T06:08'],
];

async function bytesOf(url: string): Promise<Uint8Array> {
  const local = url.startsWith('../naif-prepared/') ? resolve(ROOT, 'apps/viewer/.naif-prepared', url.slice('../naif-prepared/'.length))
    : url.startsWith('../naif/') ? resolve(ROOT, 'apps/viewer/.naif-cache', url.slice('../naif/'.length)) : resolve(dirname(values.manifest), url);
  let b: Uint8Array;
  if (existsSync(local)) b = readFileSync(local);
  else {
    const res = await fetch(new URL(url, `${values.server}/test-catalogs/`));
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    b = new Uint8Array(await res.arrayBuffer());
  }
  return url.endsWith('.gz') && b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b;
}

const spice = await createSpiceBindings();
let loaded: string[] = [];
async function ensure(names: string[]) {
  const ops = reconcileOps(loaded, names, name => byName.get(name)!.order);
  for (const name of ops.unload) spice.unload(name);
  for (const name of ops.furnish) spice.furnsh(name, await bytesOf(byName.get(name)!.url));
  loaded = names;
}
await ensure(manifest.kernels.filter(k => k.kind === 'LSK').map(k => k.name));
for (const [id, target, utc] of FLYBYS) {
  const nominal = spice.str2et(utc);
  const plan = planResidency(manifest, nominal, 0, new Set(), { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: 0 });
  await ensure(plan.required.filter(name => geometryKinds.has(byName.get(name)!.kind)));
  const range = (et: number) => {
    const p = spice.spkpos(target, et, 'J2000', 'NONE', 'CASSINI').position;
    return Math.hypot(p.x, p.y, p.z);
  };
  let best = nominal;
  for (let t = nominal - 6 * 3600; t <= nominal + 6 * 3600; t += 60) if (range(t) < range(best)) best = t;
  let a = best - 60, b = best + 60;
  const g = (Math.sqrt(5) - 1) / 2;
  while (b - a > 0.01) {
    const c = b - g * (b - a), d = a + g * (b - a);
    if (range(c) < range(d)) b = d; else a = c;
  }
  const t = (a + b) / 2;
  console.log(`${id.padEnd(14)} ${spice.et2utc(t, 'ISOC', 0)}Z  ${range(t).toFixed(0).padStart(9)} km  (nominal ${utc}, ${((t - nominal) / 60).toFixed(1)} min)`);
}
