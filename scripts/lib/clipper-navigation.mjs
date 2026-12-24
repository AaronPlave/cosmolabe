/**
 * Which Europa Clipper navigation SPKs the full-mission catalog loads, and what
 * each one is (#410). Pure functions: no network, file system or SPICE.
 *
 * NAIF publishes three kinds of trajectory for this mission:
 *
 * - `ref_trj_…`: the design trajectory from launch to the end of the tour;
 * - `trj_<begin>-<end>-dco<cutoff>-…-OD<n>`: a navigation solution. Tracking data
 *   constrain it up to its data cutoff (DCO); after that it is a prediction;
 * - the same with `reconstruct` in the name: a solution delivered after the fact.
 *
 * SPICE uses the last-furnished file that covers an epoch, so load order is the
 * precedence: reference, then navigation solutions by data cutoff, then
 * reconstructions by data cutoff.
 */

/** `YYMMDD` or `YYMMDDhhmm` in a NAIF file name, as an ISO UTC string. */
function stamp(s) {
  const [, y, mo, d, h = '00', mi = '00'] = /^(\d\d)(\d\d)(\d\d)(?:(\d\d)(\d\d))?$/.exec(s);
  return `20${y}-${mo}-${d}T${h}:${mi}:00Z`;
}

/**
 * Trial and what-if deliveries that never describe the flown or planned path:
 * trajectories without an upcoming burn, preliminary and collision-avoidance
 * alternatives, and tests. Solutions named FINAL supersede PRELIM ones.
 */
const ALTERNATIVE = /noburn|PRELIM|COLA|TEST-|CANCEL/i;

/** What a file name in NAIF's EUROPACLIPPER spk directory says; null for anything else. */
export function parseTrajectoryName(name) {
  const ref = /^ref_trj_(\d{6})_(\d{6})_.+\.bsp$/.exec(name);
  if (ref) return { name, kind: 'reference', begin: stamp(ref[1]), end: stamp(ref[2]) };
  const nav = /^trj_(\d{6})-(\d{6})-dco(\d{10})-(.+)-OD(\d{3})-v(\d+)(-noburn)?\.bsp$/.exec(name);
  if (!nav) return null;
  return {
    name,
    kind: /reconstruct/i.test(nav[4]) ? 'reconstructed' : 'navigation',
    begin: stamp(nav[1]),
    end: stamp(nav[2]),
    dataCutoff: stamp(nav[3]),
    product: nav[4],
    solution: `OD${nav[5]}`,
    version: Number(nav[6]),
    alternative: ALTERNATIVE.test(nav[4]) || !!nav[7],
  };
}

const RANK = { reference: 0, navigation: 1, reconstructed: 2 };

/** Load order, lowest precedence first. */
export function byPrecedence(a, b) {
  return RANK[a.kind] - RANK[b.kind]
    || (a.dataCutoff ?? '').localeCompare(b.dataCutoff ?? '')
    || (a.version ?? 0) - (b.version ?? 0)
    || a.name.localeCompare(b.name);
}

/**
 * The part of the time line each window supplies when later windows win.
 * `windows` is in load order; the result is in time order, with adjacent pieces
 * of one window joined and epochs nothing covers left out.
 */
export function effectiveWindows(windows) {
  const edges = [...new Set(windows.flatMap(w => [w.start, w.end]))].sort((a, b) => a - b);
  const out = [];
  for (let i = 1; i < edges.length; i++) {
    const [start, end] = [edges[i - 1], edges[i]];
    let source = -1;
    for (let k = windows.length - 1; k >= 0 && source < 0; k--) if (windows[k].start <= start && windows[k].end >= end) source = k;
    if (source < 0) continue;
    const last = out.at(-1);
    if (last && last.source === source && last.end === start) last.end = end;
    else out.push({ source, start, end });
  }
  return out;
}

/** Every file that could describe the flown or planned path, lowest precedence first. */
export function trajectoryCandidates(names) {
  return names.map(parseTrajectoryName).filter(k => k && !k.alternative).sort(byPrecedence);
}

/** The window a name claims, to the day, for when the file itself has not been measured. */
const claimedWindow = k => [[Date.parse(k.begin), Date.parse(k.end)]];

/**
 * The smallest set of files that gives every epoch its best available solution,
 * in load order.
 *
 * `coverageOf(name)` returns the spacecraft's measured windows in that file. The
 * build always passes it: names are rounded to the day and have been wrong, and
 * a hole in the nominal winner has to be filled by the next best solution, not
 * silently by the reference. Without it the claimed windows stand in.
 */
export function selectTrajectories(names, coverageOf) {
  const windowsOf = k => {
    if (!coverageOf) return claimedWindow(k);
    const windows = coverageOf(k.name);
    if (!windows) throw new Error(`${k.name}: coverage was not measured`);
    return windows;
  };
  const candidates = trajectoryCandidates(names).filter(k => windowsOf(k).length);
  const last = k => Math.max(...windowsOf(k).map(w => w[1]));
  const reference = candidates.filter(k => k.kind === 'reference').sort((a, b) => last(b) - last(a) || b.name.localeCompare(a.name))[0];
  if (!reference) throw new Error('no reference trajectory in the listing');
  // One delivery per solution. NAIF has posted one solution under two date
  // ranges; when the files cover the same time, keep the more modest name.
  const solutions = new Map();
  for (const k of candidates.filter(x => x.kind !== 'reference')) {
    const key = `${k.solution}|${k.product}|${k.begin}`;
    const held = solutions.get(key);
    const gain = held && (k.version - held.version || (coverageOf ? last(k) - last(held) : 0) || Date.parse(held.end) - Date.parse(k.end));
    if (!held || gain > 0) solutions.set(key, k);
  }
  const ordered = [reference, ...solutions.values()].sort(byPrecedence);
  const windows = ordered.flatMap((k, i) => windowsOf(k).map(([start, end]) => ({ start, end, file: i })));
  const used = new Set(effectiveWindows(windows).map(w => windows[w.source].file));
  return ordered.filter((_, i) => used.has(i));
}

/** File names in an Apache directory listing. */
export function listingNames(html) {
  return [...new Set([...html.matchAll(/href="([^"/?]+\.bsp)"/g)].map(m => decodeURIComponent(m[1])))].sort();
}

/** File names with NAIF's posting date (`YYYY-MM-DD HH:MM`) in an Apache directory listing. */
export function listingRows(html) {
  return [...html.matchAll(/href="([^"/?]+\.[a-z]+)"[^\n]*?(\d{4}-\d\d-\d\d \d\d:\d\d)/g)].map(m => ({ name: decodeURIComponent(m[1]), date: m[2] }));
}

/** The clock, frame and instrument kernels the catalog loads, by NAIF directory. The highest number is the current one. */
const TEXT_KERNELS = [
  ['fk', /^clipper_v(\d+)\.tf$/], ['fk', /^clipper_dyn_v(\d+)\.tf$/], ['sclk', /^europaclipper_(\d+)\.tsc$/],
  ['ik', /^clipper_eis_v(\d+)\.ti$/], ['ik', /^clipper_ethemis_v(\d+)\.ti$/], ['ik', /^clipper_mise_v(\d+)\.ti$/], ['ik', /^clipper_uvs_v(\d+)\.ti$/],
];
export const TEXT_DIRECTORIES = [...new Set(TEXT_KERNELS.map(([d]) => d))];

/** @param listings  names per directory, as `{ fk: [...], sclk: [...], ik: [...] }` */
export function selectTextKernels(listings) {
  return TEXT_KERNELS.map(([directory, pattern]) => {
    const number = name => Number(pattern.exec(name)?.[1] ?? NaN);
    const name = listings[directory].filter(n => pattern.test(n)).sort((a, b) => number(b) - number(a))[0];
    if (!name) throw new Error(`no ${pattern} in NAIF's ${directory} listing`);
    return { name, directory };
  });
}

/** The epoch where a navigation solution stops being a fit and becomes a prediction; null for the others. */
export function cutoffOf(kernel) {
  return kernel.kind === 'navigation' ? Date.parse(kernel.dataCutoff) : null;
}

/** Status and Body Info line for the part of a file on one side of its data cutoff. */
export function describeSource(kernel, predicted) {
  if (kernel.kind === 'reference') return { status: 'planned', label: 'NAIF reference trajectory · planned, not flown' };
  const day = kernel.dataCutoff.slice(0, 10);
  if (kernel.kind === 'reconstructed') return { status: 'reconstructed', label: `NAIF ${kernel.solution} · reconstructed from tracking data to ${day}` };
  return predicted
    ? { status: 'predicted', label: `NAIF ${kernel.solution} · predicted from tracking data to ${day}` }
    : { status: 'navigation', label: `NAIF ${kernel.solution} · navigation solution, tracking data to ${day}` };
}
