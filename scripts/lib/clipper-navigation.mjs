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

/**
 * The smallest set of files that gives every epoch its best available solution,
 * in load order. Coverage here is only what the names claim; the build measures
 * the files themselves and fails if they disagree in a way that matters.
 */
export function selectTrajectories(names) {
  const parsed = names.map(parseTrajectoryName).filter(k => k && !k.alternative);
  const reference = parsed.filter(k => k.kind === 'reference')
    .sort((a, b) => Date.parse(b.end) - Date.parse(a.end) || b.name.localeCompare(a.name))[0];
  if (!reference) throw new Error('no reference trajectory in the listing');
  const solutions = new Map();
  // One delivery per solution. NAIF has re-posted a solution under a corrected
  // date range, so the shorter claim wins: it never promises missing coverage.
  for (const k of parsed.filter(x => x.kind !== 'reference')) {
    const key = `${k.solution}|${k.product}|${k.begin}`;
    const held = solutions.get(key);
    if (!held || k.version > held.version || (k.version === held.version && k.end < held.end)) solutions.set(key, k);
  }
  const ordered = [reference, ...solutions.values()].sort(byPrecedence);
  const used = new Set(effectiveWindows(ordered.map(k => ({ start: Date.parse(k.begin), end: Date.parse(k.end) }))).map(w => w.source));
  return ordered.filter((_, i) => used.has(i));
}

/** File names in an Apache directory listing. */
export function listingNames(html) {
  return [...new Set([...html.matchAll(/href="([^"/?]+\.bsp)"/g)].map(m => decodeURIComponent(m[1])))].sort();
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
