/**
 * Europa Clipper's kernels as a streamed set (#410): cut the two long files by
 * time, index everything, and prove that the viewer's working sets answer
 * exactly what the full stack answers.
 *
 *   node scripts/build-europa-clipper-streaming.mjs build
 *   node scripts/build-europa-clipper-streaming.mjs check
 *   node scripts/build-europa-clipper-streaming.mjs eager FILE
 *
 * Run it after build-europa-clipper-attitude.mjs and build-europa-clipper-mission.mjs.
 * `build` writes the pieces, which are not committed, and the committed manifest.
 * `check` does the same in memory, fails if the committed manifest is stale, and
 * compares positions, frames, pointing gaps, encounters and trails with the full
 * stack. `eager` writes a catalog that loads the full stack at once, to compare
 * against in a browser; it is a test tool and is not in the menu. Publishing is
 * in docs/europa-clipper.md.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSpiceBindings } from 'cspice-wasm';
import { PATHS, readSelection } from './build-europa-clipper-mission.mjs';
import { CLIPPER } from './lib/clipper-audit.mjs';
import { buildStreaming, eagerStack, MANIFEST_FILE } from './lib/clipper-streaming.mjs';
import { compareAt, compareTrails, hardEpochs, streamedPool } from './lib/streamed-oracle.mjs';

const ROOT = dirname(PATHS.catalog);
export const STREAMING = { manifest: resolve(ROOT, MANIFEST_FILE), pieces: resolve(PATHS.kernels, 'europa-clipper/streamed') };
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
/** One kernel to a line: small enough to read, and a changed kernel is one changed line. */
export const manifestText = ({ kernels, ...head }) => `${JSON.stringify(head, null, 2).slice(0, -2)},\n  "kernels": [\n${kernels.map(k => `    ${JSON.stringify(k)}`).join(',\n')}\n  ]\n}\n`;

/** The full stack, with every file present and matching its pin. */
export async function readStack() {
  const { selection } = await readSelection();
  const attitude = existsSync(PATHS.attitudeReport) ? readJson(PATHS.attitudeReport) : null;
  for (const { name, sha256 } of Object.values(attitude?.outputs ?? {})) {
    const path = resolve(PATHS.kernels, 'europa-clipper', name);
    if (!existsSync(path)) throw new Error(`${name} is missing: run scripts/fetch-europa-clipper-kernels.sh, or build it`);
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha256) throw new Error(`${name} is not the file that docs/validation/europa-clipper/attitude.json describes`);
  }
  const chosen = new Set(selection.trajectories.map(k => k.name));
  const covered = selection.candidates.filter(k => chosen.has(k.name)).flatMap(k => k.coverage);
  return { stack: eagerStack({ text: selection.text, trajectories: selection.trajectories, attitude }), span: [Math.min(...covered.map(w => w[0])), Math.max(...covered.map(w => w[1]))] };
}

const position = (target, observer) => (spice, et) => spice.spkezr(String(target), et, 'J2000', 'NONE', String(observer));
const frame = (from, to) => (spice, et) => [...spice.pxform(from, to, et)];
/** What the scene asks: the spacecraft and every body near it, all pointing frames, and the frames that depend on positions. */
export const QUERIES = [
  ...[10, 399, 4, 599, 502].map(observer => [`spacecraft from ${observer}`, position(CLIPPER, observer)]),
  ...[199, 299, 399, 301, 4, 599, 501, 502, 503, 504, 6, 7, 8].map(id => [`body ${id}`, position(id, 10)]),
  ['light time to Earth', (spice, et) => spice.spkpos(String(CLIPPER), et, 'J2000', 'LT+S', '399').position],
  ...['EUROPAM_SPACECRAFT', 'EUROPAM_SA+X', 'EUROPAM_SA-X', 'EUROPAM_SA_BASE', 'EUROPAM_EIS_NAC', 'EUROPAM_EIS_WAC', 'EUROPAM_ETHEMIS', 'EUROPAM_CG_E_POLE_NADIR', 'COSMOLABE_CLIPPER_ARRAYS', 'IAU_EUROPA', 'IAU_JUPITER'].map(name => [name, frame(name, 'J2000')]),
  ['EIS NAC over Europa', frame('EUROPAM_EIS_NAC', 'IAU_EUROPA')],
];

/** The full stack against the viewer's working sets. `catalog` gives the encounters and the trail lengths. */
export async function compareWithEager(stack, manifest, span, catalog) {
  const eager = await createSpiceBindings();
  for (const k of stack) eager.furnsh(k.name, readFileSync(resolve(ROOT, k.url)));
  const pool = await streamedPool(manifest, k => readFileSync(resolve(ROOT, k.url)));
  const flybys = (catalog.activities ?? []).filter(a => a.kind === 'flyby').map(a => a.start);
  const near = flybys.flatMap(et => [-3600, -60, 0, 60, 3600].map(d => et + d)).filter(et => et >= span[0] && et <= span[1]);
  const forward = [...hardEpochs(manifest, span), ...near].sort((a, b) => a - b);
  // Backward and far apart as well: what is loaded depends on where the clock was.
  const jumps = Array.from({ length: 200 }, (_, i) => forward[Math.floor(forward.length * ((i * 0.6180339887498949) % 1))]);
  const seconds = s => Number(/^(\d+)/.exec(s)[1]) * (s.endsWith('y') ? 365.25 : 1) * 86400;
  const windows = catalog.kernelStreaming.trajectoryWindows.map(w => ({ until: w.until ? eager.str2et(w.until.replace('Z', '')) : Infinity, span: [seconds(w.before), seconds(w.after)] }));
  const trailAt = et => windows.find(w => et < w.until).span;
  const spread = Array.from({ length: 40 }, (_, i) => span[0] + (span[1] - span[0]) * (i + 0.5) / 40);
  return {
    forward: compareAt(eager, pool, forward, QUERIES),
    reverse: compareAt(eager, pool, forward.filter((_, i) => i % 5 === 0).reverse(), QUERIES),
    jumps: compareAt(eager, pool, jumps, QUERIES),
    trails: compareTrails(eager, pool, [...flybys, ...spread], trailAt, span, [QUERIES[0], QUERIES[3]]),
  };
}

const MB = n => `${(n / 1e6).toFixed(1)} MB`;

async function main([command, file]) {
  if (!['build', 'check', 'eager'].includes(command) || (command === 'eager') !== !!file) throw new Error('usage: build-europa-clipper-streaming.mjs build|check|eager FILE');
  const { stack, span } = await readStack();
  const catalog = readJson(PATHS.catalog);
  if (command === 'eager') {
    const { kernelStreaming: _, ...scene } = catalog;
    // Local text and base kernels are served from the catalog folder, so the file has to be there.
    if (dirname(resolve(file)) !== ROOT) throw new Error(`write it to ${ROOT}, where the kernel paths resolve`);
    writeFileSync(resolve(file), `${JSON.stringify({ ...scene, name: `${scene.name} (all kernels at once)`, spiceKernels: stack.map(k => k.url) }, null, 2)}\n`);
    return;
  }
  const manifest = await buildStreaming(stack, { root: ROOT, pieces: STREAMING.pieces, catalog: 'europa-clipper.json', span });
  const text = manifestText(manifest);
  if (command === 'build') writeFileSync(STREAMING.manifest, text);
  else if (!existsSync(STREAMING.manifest) || readFileSync(STREAMING.manifest, 'utf8') !== text) throw new Error(`${STREAMING.manifest} is stale: run the build`);
  const size = kind => MB(manifest.kernels.filter(k => k.residency === kind).reduce((n, k) => n + k.bytes, 0));
  console.log(`${manifest.kernels.length} kernels: ${size('baseline')} always loaded, ${size('temporal')} by time`);
  const result = await compareWithEager(stack, manifest, span, catalog);
  for (const [name, r] of Object.entries(result)) console.log(`${name}: ${r.epochs} epochs, ${r.answers} answers (${r.refusals} refusals), ${r.wrong} different`);
  if (Object.values(result).some(r => r.wrong)) throw new Error(`the streamed kernels differ from the full stack:\n${JSON.stringify(result, null, 1)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
