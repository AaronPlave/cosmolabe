/**
 * Europa Clipper full-mission catalog (#410): pick the navigation kernels, pin
 * them, measure them with CSPICE and write what depends on the measurement into
 * test-catalogs/europa-clipper.json.
 *
 *   node scripts/build-europa-clipper-mission.mjs select [--listing file.txt]
 *   bash scripts/fetch-europa-clipper-kernels.sh
 *   node scripts/build-europa-clipper-mission.mjs build [--pin]
 *   node scripts/build-europa-clipper-mission.mjs check
 *
 * `select` reads NAIF's directory and rewrites the pinned selection and the
 * fetch script's file list. `build` refuses a kernel whose hash is not the
 * pinned one; `--pin` records the hashes of a new selection. `check` rebuilds in
 * memory and fails if the committed catalog or report is stale. See
 * docs/europa-clipper.md.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSpiceBindings } from 'cspice-wasm';
import { auditMission } from './lib/clipper-audit.mjs';
import { applyAudit, auditReport, JUPITER_ARRIVAL } from './lib/clipper-catalog.mjs';
import { listingNames, parseTrajectoryName, selectTrajectories } from './lib/clipper-navigation.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = path => resolve(ROOT, path);
export const SPK_URL = 'https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/spk/';
export const PATHS = {
  selection: at('scripts/europa-clipper-kernels.json'),
  fetch: at('scripts/fetch-europa-clipper-kernels.sh'),
  catalog: at('apps/viewer/test-catalogs/europa-clipper.json'),
  kernels: at('apps/viewer/test-catalogs/kernels'),
  report: at('docs/validation/europa-clipper/navigation.json'),
};
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

/** The reference keeps the short name the catalog and the hosted build already use. */
export const localName = name => name.startsWith('ref_trj_') ? 'ref_trj_scpse.bsp' : name;

/** Rewrite the fetch script's file list between its markers. */
export function fetchScriptWith(text, names) {
  const lines = names.map(n => `  "${localName(n)}|spk/${n}"`).join('\n');
  const out = text.replace(/(# BEGIN selected trajectories[^\n]*\n)[\s\S]*?(\n\s*# END selected trajectories)/, (_, a, b) => a + lines + b);
  if (!out.includes(lines)) throw new Error('fetch script has no selected-trajectories block');
  return out;
}

async function select(listingFile) {
  let names, retrieved;
  if (listingFile) {
    names = readFileSync(listingFile, 'utf8').split(/\s+/).filter(Boolean);
    retrieved = null;
  } else {
    const res = await fetch(SPK_URL);
    if (!res.ok) throw new Error(`${SPK_URL}: HTTP ${res.status}`);
    names = listingNames(await res.text());
    retrieved = new Date().toISOString().slice(0, 10);
  }
  const held = new Map((existsSync(PATHS.selection) ? readJson(PATHS.selection).trajectories : []).map(k => [k.name, k]));
  const trajectories = selectTrajectories(names).map(({ name }) => ({ name, bytes: held.get(name)?.bytes ?? null, sha256: held.get(name)?.sha256 ?? null }));
  writeFileSync(PATHS.selection, json({ source: SPK_URL, listed: retrieved ?? readJson(PATHS.selection).listed, trajectories }));
  writeFileSync(PATHS.fetch, fetchScriptWith(readFileSync(PATHS.fetch, 'utf8'), trajectories.map(k => k.name)));
  console.log(trajectories.map(k => `${k.sha256 ? 'pinned  ' : 'unpinned'} ${k.name}`).join('\n'));
}

/** Selected kernels with their bytes, checked against (or added to) the pins. */
export function readSelection(pin = false) {
  const selection = readJson(PATHS.selection);
  const kernels = selection.trajectories.map(k => {
    const path = resolve(PATHS.kernels, 'europa-clipper', localName(k.name));
    if (!existsSync(path)) throw new Error(`${localName(k.name)} is missing: run scripts/fetch-europa-clipper-kernels.sh`);
    const bytes = readFileSync(path);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (k.sha256 && k.sha256 !== sha256) throw new Error(`${k.name}: sha256 ${sha256} is not the pinned ${k.sha256}`);
    if (!k.sha256 && !pin) throw new Error(`${k.name} is not pinned: rerun with --pin after checking the selection`);
    return { ...parseTrajectoryName(k.name), local: localName(k.name), size: bytes.length, sha256, bytes };
  });
  if (pin) writeFileSync(PATHS.selection, json({ ...selection, trajectories: kernels.map(k => ({ name: k.name, bytes: k.size, sha256: k.sha256 })) }));
  return { selection, kernels };
}

/** CSPICE with the base kernels, then the trajectories, in the catalog's order. */
export async function furnishMission(kernels) {
  const spice = await createSpiceBindings();
  for (const name of ['naif0012.tls', 'pck00011.tpc', 'de440s.bsp']) spice.furnsh(name, readFileSync(resolve(PATHS.kernels, name)));
  for (const k of kernels) spice.furnsh(k.local, k.bytes);
  return spice;
}

async function measure(pin) {
  const { selection, kernels } = readSelection(pin);
  const spice = await furnishMission(kernels);
  const audit = auditMission(spice, new Map(kernels.map(k => [k.local, k])), { arrival: JUPITER_ARRIVAL });
  const utc = (et, digits = 0) => `${spice.et2utc(et, 'ISOC', digits)}Z`;
  return {
    catalog: json(applyAudit(readJson(PATHS.catalog), audit, kernels, utc)),
    report: json(auditReport(audit, kernels, selection, utc)),
    audit,
  };
}

async function main([command, ...args]) {
  if (command === 'select') return select(args[0] === '--listing' ? args[1] : undefined);
  if (command !== 'build' && command !== 'check') throw new Error('usage: build-europa-clipper-mission.mjs select|build|check');
  const { catalog, report, audit } = await measure(command === 'build' && args.includes('--pin'));
  if (command === 'build') {
    writeFileSync(PATHS.catalog, catalog);
    mkdirSync(dirname(PATHS.report), { recursive: true });
    writeFileSync(PATHS.report, report);
  } else {
    for (const [path, want] of [[PATHS.catalog, catalog], [PATHS.report, report]]) {
      if (readFileSync(path, 'utf8') !== want) throw new Error(`${path} is stale: run the build`);
    }
  }
  const europa = audit.encounters.filter(e => e.body === 'Europa').length;
  console.log(`${audit.days.toFixed(1)} days in ${audit.sources.length} pieces, ${audit.encounters.length} close approaches (${europa} at Europa), ` +
    `largest handoff ${Math.max(0, ...audit.handoffs.map(h => h.positionKm ?? 0)).toFixed(1)} km, ${audit.handoffs.filter(h => h.gapSeconds).length} gaps`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
