/**
 * Precompute the full-mission Cassini overview line for the streamed catalog
 * (apps/viewer/test-catalogs/cassini-mission.json, #440).
 *
 * The streamed scene only holds the SPKs near the clock, so its live trail is
 * local. The overview is the whole 1997-2017 path, sampled here once from
 * CSPICE with the manifest's own SPKs in its own order (the same residency
 * planner walks the mission forward, so no more than a window of kernels is
 * ever loaded), and written as Cosmographia .xyzv state files the catalog draws
 * as a render-only overview. The spacecraft's live state stays in CSPICE.
 *
 * Sampling is adaptive: each step is bisected until cubic Hermite
 * interpolation between its end states reproduces CSPICE at the midpoint to
 * within a tolerance (cruise in Sun-relative J2000, tour in Saturn-relative
 * J2000), so the line is faithful at flybys and periapses and sparse where the
 * path is smooth.
 *
 * Usage: node_modules/.bin/jiti scripts/build-cassini-overview.ts
 * Optional overrides: --manifest indexed.json --target NAIF_ID --frame J2000
 *                     --phases phases.json --out-dir output/
 * Archive files come from (and go to) the dev server's NAIF cache.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createSpiceBindings } from 'cspice-wasm';
import {
  DEFAULT_RESIDENCY_POLICY,
  parseKernelManifest,
  planResidency,
  reconcileOps,
} from '../apps/viewer/src/lib/kernel-residency';
import { hermiteState, type StateRecord } from '../packages/core/src/trajectories/InterpolatedStates';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = resolve(ROOT, 'apps/viewer/test-catalogs/cassini-mission.kernels.json');
const OUT_DIR = resolve(ROOT, 'apps/viewer/test-catalogs/data/cassini-overview');
const CACHE = resolve(ROOT, 'apps/viewer/.naif-cache');
const NAIF = 'https://naif.jpl.nasa.gov';

const DAY = 86_400;
const MIN_STEP = 60;

interface Phase { file: string; center: string; start: string; end: string; toleranceKm: number }
const PHASES: Phase[] = [
  { file: 'cruise.xyzv', center: 'SUN', start: '1997-10-15T09:30:00', end: '2004-06-01T00:00:00', toleranceKm: 200 },
  { file: 'tour.xyzv', center: 'SATURN', start: '2004-06-01T00:00:00', end: '2017-09-15T10:31:00', toleranceKm: 20 },
];

async function bytesOf(url: string, cache: boolean, manifestPath: string): Promise<Uint8Array> {
  if (!url.startsWith('../naif/')) {
    const bytes = readFileSync(resolve(dirname(manifestPath), url));
    return new Uint8Array(bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes);
  }
  const path = url.slice('../naif'.length);
  const local = resolve(CACHE, `.${path}`);
  if (existsSync(local)) return new Uint8Array(readFileSync(local));
  const res = await fetch(`${NAIF}${path}`);
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (cache) {
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, bytes);
  }
  process.stderr.write(`  fetched ${path.split('/').pop()} (${(bytes.length / 2 ** 20).toFixed(1)} MB)\n`);
  return bytes;
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string', default: MANIFEST },
    target: { type: 'string', default: 'CASSINI' },
    frame: { type: 'string', default: 'J2000' },
    phases: { type: 'string' },
    'out-dir': { type: 'string', default: OUT_DIR },
  } });
  const phases: Phase[] = values.phases ? JSON.parse(readFileSync(values.phases, 'utf8')) : PHASES;
  if (!Array.isArray(phases) || !phases.length || phases.some((p) =>
    typeof p.file !== 'string' || basename(p.file) !== p.file || !p.file.endsWith('.xyzv') ||
    !p.center || !p.start || !p.end || !(p.toleranceKm > 0))) throw new Error('Invalid overview phase list');
  const manifest = parseKernelManifest(JSON.parse(readFileSync(values.manifest, 'utf8')));
  const byName = new Map(manifest.kernels.map((k) => [k.name, k]));
  const orderOf = (n: string) => byName.get(n)!.order;
  // Positions need only the clock, frames and SPKs.
  const wantedKinds = new Set(['LSK', 'FK', 'PCK', 'SPK']);
  const s = await createSpiceBindings();
  let loaded: string[] = [];
  // Bytes of what is furnished, so a kernel displaced behind an earlier one is
  // furnished again from memory rather than downloaded again.
  const held = new Map<string, Uint8Array>();
  const policy = { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: 0 };

  async function ensure(et: number) {
    const required = planResidency(manifest, et, 0, new Set(), policy).required.filter((n) => wantedKinds.has(byName.get(n)!.kind));
    const ops = reconcileOps(loaded, required, orderOf);
    for (const n of ops.unload) s.unload(n);
    for (const n of ops.unload) if (!required.includes(n)) held.delete(n);
    const kept = loaded.filter((n) => !ops.unload.includes(n));
    for (const n of ops.furnish) {
      const k = byName.get(n)!;
      const bytes = held.get(n) ?? (await bytesOf(k.url, k.kind !== 'SPK', values.manifest));
      held.set(n, bytes);
      s.furnsh(n, bytes);
      kept.push(n);
    }
    loaded = kept.sort((a, b) => orderOf(a) - orderOf(b));
  }

  mkdirSync(values['out-dir'], { recursive: true });
  for (const phase of phases) {
    await ensure(0);
    const t0 = s.str2et(phase.start);
    const t1 = s.str2et(phase.end);
    if (t1 - t0 <= 2) throw new Error(`${phase.file}: overview requires an increasing time range`);
    const state = (et: number): StateRecord => {
      const { position: p, velocity: v } = s.spkezr(values.target, et, values.frame, 'NONE', phase.center);
      return { et, julianDate: 2451545 + et / DAY, position: [p.x, p.y, p.z], velocity: [v.x, v.y, v.z] } as unknown as StateRecord;
    };
    const records: StateRecord[] = [];
    // Inside the coverage edges: SPK descriptor bounds are inclusive but a
    // few files end a hair before the next begins.
    let a = t0 + 1;
    await ensure(a);
    let sa = state(a);
    records.push(sa);
    let bisections = 0;
    while (a < t1 - 1) {
      let b = Math.min(a + DAY, t1 - 1);
      await ensure(a); // a window around a covers a..a+1d
      let sb = state(b);
      for (;;) {
        const m = (a + b) / 2;
        const exact = state(m).position as unknown as number[];
        const est = hermiteState(sa, sb, m).position as unknown as number[];
        const err = Math.hypot(exact[0] - est[0], exact[1] - est[1], exact[2] - est[2]);
        if (err <= phase.toleranceKm || b - a <= MIN_STEP) break;
        b = m;
        sb = state(b);
        bisections++;
      }
      records.push(sb);
      a = b;
      sa = sb;
      if (records.length % 5000 === 0) process.stderr.write(`  ${phase.file}: ${records.length} samples, at ${s.et2utc(a, 'ISOC', 0)}\n`);
    }
    const header = [
      `# Overview geometry for ${values.target} relative to ${phase.center}, from CSPICE in manifest order.`,
      `# ${values.frame}, no aberration correction; Hermite midpoint tolerance ${phase.toleranceKm} km with a minimum time step.`,
      '# Display only: the spacecraft\'s live state is always computed by CSPICE.',
      '# JD(TDB) x y z (km) vx vy vz (km/s)',
    ];
    const lines = records.map((r) => {
      const p = r.position as unknown as number[];
      const v = r.velocity as unknown as number[];
      return `${(2451545 + r.et / DAY).toFixed(9)} ${p.map((x) => x.toFixed(3)).join(' ')} ${v.map((x) => x.toFixed(6)).join(' ')}`;
    });
    writeFileSync(resolve(values['out-dir'], phase.file), header.concat(lines).join('\n') + '\n');
    process.stderr.write(`${phase.file}: ${records.length} samples (${bisections} bisections)\n`);
  }
}

await main();
