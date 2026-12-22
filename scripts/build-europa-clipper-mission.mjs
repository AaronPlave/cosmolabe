/**
 * Europa Clipper full-mission catalog (#410): pick the kernels, pin them, measure
 * them with CSPICE and write what depends on the measurement into
 * test-catalogs/europa-clipper.json.
 *
 *   node scripts/build-europa-clipper-mission.mjs select
 *   bash scripts/fetch-europa-clipper-kernels.sh
 *   node scripts/build-europa-clipper-mission.mjs build [--pin]
 *   node scripts/build-europa-clipper-mission.mjs check
 *
 * `select` reads NAIF's directories and the coverage recorded inside every
 * candidate trajectory, and rewrites the selection, the clock, frame and
 * instrument kernels and the fetch script's file list. `build` refuses a kernel
 * whose hash is not the pinned one; `--pin` records the hashes of new files only.
 * `check` rebuilds in memory and fails if a committed output is stale. Pointing
 * has its own script, build-europa-clipper-attitude.mjs. See docs/europa-clipper.md.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSpiceBindings } from 'cspice-wasm';
import { auditMission, CLIPPER, compareEphemerides, ephemerisSteps } from './lib/clipper-audit.mjs';
import { applyAudit, auditReport, JUPITER_ARRIVAL, NOTABLE_STEP_KM } from './lib/clipper-catalog.mjs';
import { listingNames, listingRows, parseTrajectoryName, selectTextKernels, selectTrajectories, TEXT_DIRECTORIES, trajectoryCandidates } from './lib/clipper-navigation.mjs';
import { missionOverview } from './lib/clipper-overview.mjs';
import { bufferReader, rangeReader, spkCoverage } from './lib/daf.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = path => resolve(ROOT, path);
export const NAIF_URL = 'https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/';
export const PATHS = {
  selection: at('scripts/europa-clipper-kernels.json'),
  attitude: at('scripts/europa-clipper-attitude.json'),
  tour: at('scripts/europa-clipper-tour.json'),
  fetch: at('scripts/fetch-europa-clipper-kernels.sh'),
  catalog: at('apps/viewer/test-catalogs/europa-clipper.json'),
  overview: at('apps/viewer/test-catalogs/data/europa-clipper-overview'),
  kernels: at('apps/viewer/test-catalogs/kernels'),
  report: at('docs/validation/europa-clipper/navigation.json'),
  attitudeReport: at('docs/validation/europa-clipper/attitude.json'),
  articulationReport: at('docs/validation/europa-clipper/articulation.json'),
};
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const readJsonIf = path => existsSync(path) ? readJson(path) : null;
const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');
const local = name => resolve(PATHS.kernels, 'europa-clipper', name);

/** Rewrite the fetch script's file list between its markers. Files keep NAIF's names, so a new release is never mistaken for an old one. */
export function fetchScriptWith(text, trajectories) {
  const lines = trajectories.map(({ name, sha256 }) => `  "${name}|spk/${name}|${sha256 ?? ''}"`).join('\n');
  const out = text.replace(/(# BEGIN selected trajectories[^\n]*\n)[\s\S]*?(\n\s*# END selected trajectories)/, (_, a, b) => a + lines + b);
  if (!out.includes(lines)) throw new Error('fetch script has no selected-trajectories block');
  return out;
}

const get = async url => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

async function select() {
  const held = readJsonIf(PATHS.selection);
  const listings = Object.fromEntries(await Promise.all(TEXT_DIRECTORIES.map(async d => [d, listingRows((await get(`${NAIF_URL}${d}/`)).toString('utf8')).map(r => r.name)])));
  const text = [];
  for (const k of selectTextKernels(listings)) {
    const bytes = await get(`${NAIF_URL}${k.directory}/${k.name}`);
    if (!/^KPL\/(FK|IK|SCLK)/.test(bytes.toString('latin1', 0, 8))) throw new Error(`${k.name} is not a text kernel`);
    writeFileSync(local(k.name), bytes);
    text.push({ ...k, sha256: sha256Of(bytes) });
  }
  for (const k of held?.text ?? []) if (!text.some(t => t.name === k.name)) rmSync(local(k.name), { force: true });

  const names = listingNames((await get(`${NAIF_URL}spk/`)).toString('utf8'));
  const queue = trajectoryCandidates(names).map(k => k.name);
  const coverage = new Map();
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let name; (name = queue.pop());) coverage.set(name, await spkCoverage(rangeReader(`${NAIF_URL}spk/${name}`), CLIPPER));
  }));
  const pins = new Map((held?.trajectories ?? []).map(k => [k.name, k]));
  const trajectories = selectTrajectories(names, n => coverage.get(n)).map(({ name }) => ({ name, bytes: pins.get(name)?.bytes ?? null, sha256: pins.get(name)?.sha256 ?? null }));
  writeFileSync(PATHS.selection, json({
    source: `${NAIF_URL}spk/`, listed: new Date().toISOString().slice(0, 10), text, trajectories,
    candidates: trajectoryCandidates(names).map(({ name }) => ({ name, coverage: coverage.get(name) })),
  }));
  writeFileSync(PATHS.fetch, fetchScriptWith(readFileSync(PATHS.fetch, 'utf8'), trajectories));
  console.log([...text.map(k => `text     ${k.name}`), ...trajectories.map(k => `${k.sha256 ? 'pinned  ' : 'unpinned'} ${k.name}`)].join('\n'));
}

/** Check kernel bytes against a pin. A pin is only ever added, never replaced. */
export function pinned(k, bytes, pin) {
  const sha256 = sha256Of(bytes);
  if (k.sha256 && k.sha256 !== sha256) throw new Error(`${k.name}: sha256 ${sha256} is not the pinned ${k.sha256}. Delete the file and fetch it again; if it still differs, NAIF replaced it under the same name`);
  if (!k.sha256 && !pin) throw new Error(`${k.name} is not pinned: rerun with --pin after checking the selection`);
  return sha256;
}

/** Selected kernels with their bytes, checked against (or added to) the pins. */
export async function readSelection(pin = false) {
  const selection = readJson(PATHS.selection);
  for (const k of selection.text) pinned(k, readFileSync(local(k.name)));
  const kernels = [];
  for (const k of selection.trajectories) {
    if (!existsSync(local(k.name))) throw new Error(`${k.name} is missing: run scripts/fetch-europa-clipper-kernels.sh`);
    const bytes = readFileSync(local(k.name));
    const sha256 = pinned(k, bytes, pin);
    // The file has to hold what `select` measured, whatever its name says.
    const want = selection.candidates?.find(c => c.name === k.name)?.coverage;
    if (want && JSON.stringify(await spkCoverage(bufferReader(bytes), CLIPPER)) !== JSON.stringify(want)) throw new Error(`${k.name} does not cover what was measured when it was selected`);
    kernels.push({ ...parseTrajectoryName(k.name), local: k.name, size: bytes.length, sha256, bytes });
  }
  if (pin) {
    selection.trajectories = kernels.map(k => ({ name: k.name, bytes: k.size, sha256: k.sha256 }));
    writeFileSync(PATHS.selection, json(selection));
    writeFileSync(PATHS.fetch, fetchScriptWith(readFileSync(PATHS.fetch, 'utf8'), selection.trajectories));
  }
  return { selection, kernels };
}

const BASE = ['naif0012.tls', 'pck00011.tpc', 'de440s.bsp'];
const base = name => readFileSync(resolve(PATHS.kernels, name));

/** CSPICE with the base kernels, then the trajectories, in the catalog's order. */
export async function furnishMission(kernels) {
  const spice = await createSpiceBindings();
  for (const name of BASE) spice.furnsh(name, base(name));
  for (const k of kernels) spice.furnsh(k.local, k.bytes);
  return spice;
}

/** Everything the committed outputs depend on. */
export async function measure({ selection, kernels }) {
  const spice = await furnishMission(kernels);
  const tour = readJson(PATHS.tour), attitude = readJsonIf(PATHS.attitudeReport);
  const audit = auditMission(spice, new Map(kernels.map(k => [k.local, k])), { arrival: JUPITER_ARRIVAL, tour });
  const ephemerides = await compareEphemerides(createSpiceBindings, { lsk: { name: BASE[0], bytes: base(BASE[0]) }, planets: { name: BASE[2], bytes: base(BASE[2]) } }, kernels);
  const steps = ephemerisSteps(spice, ephemerides);
  const utc = (et, digits = 0) => `${spice.et2utc(et, 'ISOC', digits)}Z`;
  const catalog = applyAudit(readJson(PATHS.catalog), { audit, attitude, tour }, utc);
  const report = auditReport(audit, { kernels, selection, tour, ephemerides: ephemerides.map(b => ({ ...b, steps: steps.get(b.id) })) }, utc);
  return { spice, audit, catalog, report, overview: missionOverview(spice, CLIPPER, audit, NOTABLE_STEP_KM) };
}

async function main([command, ...args]) {
  if (command === 'select') return select();
  if (command !== 'build' && command !== 'check') throw new Error('usage: build-europa-clipper-mission.mjs select|build|check');
  const { audit, catalog, report, overview } = await measure(await readSelection(command === 'build' && args.includes('--pin')));
  const outputs = [[PATHS.catalog, json(catalog)], [PATHS.report, json(report)], ...Object.entries(overview).map(([name, text]) => [resolve(PATHS.overview, name), text])];
  for (const [path, want] of outputs) {
    if (command === 'build') { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, want); }
    else if (readFileSync(path, 'utf8') !== want) throw new Error(`${path} is stale: run the build`);
  }
  const listed = body => audit.encounters.filter(e => e.body === body && e.designation).length;
  console.log(`${audit.days.toFixed(1)} days in ${audit.sources.length} pieces; published flybys matched: ${listed('Europa')} Europa, ${listed('Ganymede')} Ganymede, ${listed('Callisto')} Callisto; ` +
    `missing: ${audit.unmatchedFlybys.join(', ') || 'none'}; largest step ${Math.max(0, ...audit.handoffs.map(h => h.positionKm ?? 0)).toFixed(1)} km; ${audit.handoffs.filter(h => h.gapSeconds).length} gaps; ` +
    `overview ${Object.entries(overview).map(([n, t]) => `${n} ${Math.round(t.length / 1024)} KB`).join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
