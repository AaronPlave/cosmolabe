/**
 * The Europa Clipper catalog's kernels as a streamed set (#410): the full stack
 * in furnish order, which parts are cut by time, and what the catalog declares.
 * The viewer's own residency planner decides what is loaded when.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { indexKernels } from '../build-kernel-manifest.mjs';
import { parseTrajectoryName } from './clipper-navigation.mjs';
import { splitSpk } from './spk-split.mjs';

const YEAR = 365.25 * 86_400;
const GENERIC = 'https://naif.jpl.nasa.gov/pub/naif/generic_kernels/';
const MISSION = 'https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/';
export const MANIFEST_FILE = 'europa-clipper.kernels.json';
/** Largest cut of the reference trajectory. A view needs one or two, so this bounds what a seek downloads. */
const PIECE_BYTES = 4_000_000;
/** The planets are kept for one orbit of Jupiter before the mission, for the orbit lines, and a year after it. */
const PLANETS_BEFORE = 13 * YEAR, PLANETS_AFTER = YEAR;
/** Jupiter's own center: a small series that its orbit line needs for the whole mission. */
const JUPITER = 599;

/**
 * Every kernel of the mission in furnish order, lowest precedence first, as paths
 * under the catalog folder. Loading all of it is the reference that the streamed
 * set is checked against.
 */
export function eagerStack({ text, trajectories, attitude }) {
  const mission = 'kernels/europa-clipper/';
  return [
    { url: 'kernels/naif0012.tls', sourceUrl: `${GENERIC}lsk/naif0012.tls` },
    { url: 'kernels/pck00011.tpc', sourceUrl: `${GENERIC}pck/pck00011.tpc` },
    { url: 'kernels/de440s.bsp', sourceUrl: `${GENERIC}spk/planets/de440s.bsp`, clip: true },
    ...text.map(k => ({ url: mission + k.name, sourceUrl: `${MISSION}${k.directory}/${k.name}` })),
    { url: `${mission}gm_de440.tpc`, sourceUrl: `${GENERIC}pck/gm_de440.tpc` },
    { url: 'models/clipper-illustrative-frames.tf' },
    ...trajectories.map(k => ({ url: mission + k.name, sourceUrl: `${MISSION}spk/${k.name}`, split: parseTrajectoryName(k.name).kind === 'reference' })),
    // Flown pointing last, so it wins at the instant where the plan takes over.
    ...(attitude ? ['planned', 'flown'].map(kind => ({ url: mission + attitude.outputs[kind].name, baseline: true })) : []),
  ].map(k => ({ name: basename(k.url), ...k }));
}

/** What the catalog declares. `arrival` is the UTC instant where the trail changes from the Sun to Jupiter. */
export const streamingBlock = arrival => ({
  manifest: MANIFEST_FILE,
  attitude: { framePrefixes: ['EUROPAM_', 'COSMOLABE_CLIPPER'], bodies: ['Europa Clipper', 'Europa Clipper +X solar array', 'Europa Clipper -X solar array'] },
  trajectoryWindows: [{ until: `${arrival}Z`, before: '1y', after: '1d' }, { before: '45d', after: '15d' }],
});

/**
 * Cut and index the stack. Pieces are written to `pieces`, which is emptied first.
 * `root` is the catalog folder that the manifest's paths are relative to.
 */
export async function buildStreaming(stack, { root, pieces, catalog, span: [start, end], pieceBytes = PIECE_BYTES }) {
  rmSync(pieces, { recursive: true, force: true });
  mkdirSync(pieces, { recursive: true });
  const urls = [], baseline = [], origin = new Map();
  for (const k of stack) {
    const path = resolve(root, k.url);
    if (!k.clip && !k.split) {
      urls.push(pathToFileURL(path).href);
      if (k.baseline) baseline.push(k.name);
      origin.set(k.name, k.sourceUrl ? { sourceUrl: k.sourceUrl } : {});
      continue;
    }
    const cuts = await splitSpk(readFileSync(path), k.clip
      ? { name: k.name, maxBytes: Infinity, start: start - PLANETS_BEFORE, end: end + PLANETS_AFTER }
      : { name: k.name, maxBytes: pieceBytes, standing: [JUPITER] });
    for (const cut of cuts) {
      writeFileSync(resolve(pieces, cut.name), cut.bytes);
      urls.push(pathToFileURL(resolve(pieces, cut.name)).href);
      if (k.clip || cut.standing) baseline.push(cut.name);
      origin.set(cut.name, { sourceUrl: k.sourceUrl, cutFrom: { name: k.name, method: 'CSPICE spksub_c', start: cut.start, end: cut.end } });
    }
  }
  // The committed Clipper manifest predates per-structure segment frames (#486); rebuilding it with them needs the NAIF files.
  const manifest = await indexKernels(urls, { base: root, catalog, baseline, ckRefs: false });
  const missing = manifest.kernels.filter(k => k.residency === 'unindexed').map(k => k.name);
  if (missing.length) throw new Error(`cannot index ${missing.join(', ')}`);
  return { ...manifest, kernels: manifest.kernels.map(k => ({ ...k, ...origin.get(k.name) })) };
}
