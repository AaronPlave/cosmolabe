/**
 * Europa Clipper pointing kernels (#410): choose NAIF's CKs by measured
 * coverage, reduce them to two small files, and check the result with CSPICE.
 *
 *   node scripts/build-europa-clipper-attitude.mjs select
 *   node scripts/build-europa-clipper-attitude.mjs build [--pin] [--cache DIR]
 *   node scripts/build-europa-clipper-attitude.mjs turns
 *   node scripts/build-europa-clipper-attitude.mjs comments FILE.bc [--cache DIR]
 *
 * Run `build-europa-clipper-mission.mjs select` first: it picks the clock and
 * frame kernels used here. `select` reads segment headers, interval lists and
 * record times by HTTP range, and none of the pointing itself.
 * `build` downloads a few gigabytes into the cache and refuses a file whose hash
 * is not the pinned one; `--pin` records the hashes of a new selection. The
 * reduced files are derived products, not NAIF's. `turns` reads them as they are
 * and reports when the arrays move most. See docs/europa-clipper.md.
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createSpiceBindings } from 'cspice-wasm';
import { NAIF_URL, PATHS } from './build-europa-clipper-mission.mjs';
import { angleBetween, ARRAYS, arrayTurns, BUS, CLOCK, comparePointing, FRAME_NAMES, parseAttitudeName, reduceFile, sameWindows, selectAttitude, STRUCTURES, TICKS, uncovered, union } from './lib/clipper-attitude.mjs';
import { listingRows } from './lib/clipper-navigation.mjs';
import { bufferReader, ckIntervals, dafComments, rangeReader, writeCk } from './lib/daf.mjs';

export const OUTPUTS = { flown: 'clipper-attitude-flown.bc', planned: 'clipper-attitude-planned.bc' };
const LIMITS = { busDegrees: 0.005, arraysDegrees: 0.05, radiansPerSecond: 2e-4 };
const DEG = Math.PI / 180;
/** Indented, with each window on one line. */
const json = value => `${JSON.stringify(value, null, 1).replace(/\[\s+(-?[\d.e+-]+),\s+(-?[\d.e+-]+)\s+\]/g, '[$1, $2]')}\n`;
/** How much of the clock some windows cover, and in how many pieces. */
const extent = windows => ({ intervals: windows.length, seconds: Number((windows.reduce((n, [a, b]) => n + b - a, 0) / TICKS).toFixed(3)) });
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const text = async url => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};

/** CSPICE with the catalog's leap seconds, clock and frames. `clock` replaces the pinned clock kernel. */
async function withFrames(clock) {
  const spice = await createSpiceBindings();
  spice.furnsh('naif0012.tls', readFileSync(resolve(PATHS.kernels, 'naif0012.tls')));
  spice.furnsh('pck00011.tpc', readFileSync(resolve(PATHS.kernels, 'pck00011.tpc')));
  for (const k of readJson(PATHS.selection).text) {
    if (clock && k.name.endsWith('.tsc')) spice.furnsh('clock.tsc', Buffer.from(clock));
    else spice.furnsh(k.name, readFileSync(resolve(PATHS.kernels, 'europa-clipper', k.name)));
  }
  return spice;
}

async function select() {
  const [rows, clocks] = await Promise.all(['ck', 'sclk'].map(async d => listingRows(await text(`${NAIF_URL}${d}/`))));
  const files = rows.map(r => ({ ...r, ...parseAttitudeName(r.name) })).filter(f => f.selectable);
  const windows = new Map();
  const queue = [...files];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let f; (f = queue.pop());) {
      const read = rangeReader(`${NAIF_URL}ck/${f.name}`);
      windows.set(f.name, new Map(await Promise.all(STRUCTURES[f.structure].map(async id => [id, await ckIntervals(read, id)]))));
    }
  }));
  const spice = await withFrames();
  const utc = tick => `${spice.et2utc(spice.sct2e(CLOCK, tick), 'ISOC', 0)}Z`;
  // A clock mix-up would move every record, so the measured days have to be the named ones.
  for (const f of files) for (const [a, b] of [...windows.get(f.name).values()].flat()) {
    const from = Date.parse(utc(a)), to = Date.parse(utc(b)), day = 86400e3;
    if (from < Date.parse(f.begin) - 3 * day || to > Date.parse(f.end) + 4 * day) console.warn(`${f.name}: covers ${utc(a)} to ${utc(b)}, outside the days it names`);
  }
  const held = new Map((existsSync(PATHS.attitude) ? readJson(PATHS.attitude).sources : []).map(k => [k.name, k.sha256]));
  const clockBefore = date => clocks.filter(c => c.name.endsWith('.tsc') && c.date <= date).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name)).at(-1)?.name ?? null;
  const dated = new Map(rows.map(r => [r.name, r.date]));
  const chosen = Object.keys(STRUCTURES).map(structure => ({ structure, ...selectAttitude(files.map(f => f.name), structure, (n, id) => windows.get(n).get(id)) }));
  const sources = chosen.flatMap(c => c.files.map(f => {
    const all = union([...windows.get(f.name).values()].flat());
    return {
      name: f.name, structure: c.structure, kind: f.kind, listed: dated.get(f.name), clock: clockBefore(dated.get(f.name)),
      start: utc(all[0][0]), end: utc(all.at(-1)[1]), sha256: held.get(f.name) ?? null,
    };
  }));
  // What every candidate together covers. `build` holds the reduced files to it.
  const coverage = Object.fromEntries(Object.keys(OUTPUTS).map(kind => [kind, Object.fromEntries(chosen.flatMap(c => [...c.coverage].map(([id, w]) => [id, extent(w[kind])])))]));
  writeFileSync(PATHS.attitude, json({ source: `${NAIF_URL}ck/`, listed: new Date().toISOString().slice(0, 10), limits: LIMITS, measured: files.length, coverage, sources }));
  console.log(sources.map(s => `${s.sha256 ? 'pinned  ' : 'unpinned'} ${s.kind.padEnd(7)} ${s.start} ${s.end} ${s.name}`).join('\n'));
}

async function cached(cache, url) {
  const path = resolve(cache, url.split('/').at(-1));
  if (!existsSync(path)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(`${path}.part`));
    renameSync(`${path}.part`, path);
  }
  return readFileSync(path);
}

/** Angles that follow from physics, not from the kernels being compared: cells to Sun, dish to Sun and Earth. */
function physicalCheck(spice, windows) {
  const angles = { cellsToSun: [], dishToSun: [], dishToEarth: [] };
  const unit = (target, et) => { const { x, y, z } = spice.spkpos(target, et, 'J2000', 'NONE', '-159').position; const r = Math.hypot(x, y, z); return [x / r, y / r, z / r]; };
  const add = (key, frame, axis, target, et) => {
    const m = spice.pxform('J2000', frame, et), u = unit(target, et);
    angles[key].push(Math.acos(Math.min(1, Math.max(-1, m[axis] * u[0] + m[axis + 1] * u[1] + m[axis + 2] * u[2]))) / DEG);
  };
  for (let et = windows[0][0] + 60; et < windows.at(-1)[1]; et += 6 * 3600) {
    if (!windows.some(([a, b]) => et >= a && et <= b)) continue;
    try {
      add('dishToSun', 'EUROPAM_HGA', 6, 'SUN', et);
      add('dishToEarth', 'EUROPAM_HGA', 6, 'EARTH', et);
      add('cellsToSun', 'EUROPAM_SA+X', 6, 'SUN', et);
    } catch { /* a gap in one of the structures */ }
  }
  return Object.fromEntries(Object.entries(angles).map(([k, list]) => {
    const s = list.sort((x, y) => x - y), at = q => s.length ? Number(s[Math.floor(q * (s.length - 1))].toFixed(2)) : null;
    return [k, { samples: s.length, medianDegrees: at(0.5), p95Degrees: at(0.95) }];
  }));
}

/**
 * How far the spacecraft turns, in degrees, during the difference between two
 * clock kernels: what the choice of clock kernel is worth in pointing.
 * Samples are counted, not stepped to: a file can add a window of a few ticks,
 * and a two-hundredth of that is too small to move a clock value of this size.
 */
export function clockTurn(compact, { id, ref, windows }, then, now) {
  const frame = FRAME_NAMES.get(ref), out = [];
  const total = windows.reduce((n, [a, b]) => n + b - a, 0), step = total / 200;
  for (const [a, b] of windows) for (let i = 0, t; (t = a + (i + 0.5) * step) < b; i++) {
    const other = t + (then.sct2e(CLOCK, t) - now.sct2e(CLOCK, t)) * TICKS;
    const [p, q] = [t, other].map(x => compact.ckgp(id, x, 0, frame));
    if (p.found && q.found) out.push(angleBetween(compact.m2q(p.cmat), compact.m2q(q.cmat)) / DEG);
  }
  return out;
}

async function build(pin, cache) {
  mkdirSync(cache, { recursive: true });
  const selection = readJson(PATHS.attitude);
  const bytesOf = async s => {
    const bytes = await cached(cache, `${NAIF_URL}ck/${s.name}`);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (s.sha256 && s.sha256 !== sha256) throw new Error(`${s.name}: sha256 ${sha256} is not the pinned ${s.sha256}. NAIF changed the file or the cached copy is damaged`);
    if (!s.sha256 && !pin) throw new Error(`${s.name} is not pinned: rerun with --pin after checking the selection`);
    s.sha256 = sha256;
    return bytes;
  };
  const { limits } = selection;
  const parts = { flown: [], planned: [] };
  const used = [];
  for (const [structure, ids] of Object.entries(STRUCTURES)) {
    const covered = new Map(ids.map(id => [id, []])), flownEnd = new Map();
    const angle = limits[`${structure}Degrees`] * DEG;
    for (const s of selection.sources.filter(x => x.structure === structure)) {
      const bytes = await bytesOf(s);
      for (const id of ids) {
        if (s.kind === 'planned' && !flownEnd.has(id)) {
          flownEnd.set(id, covered.get(id).at(-1)?.[1] ?? -Infinity);
          covered.set(id, [[-Infinity, flownEnd.get(id)]]);
        }
        const out = await reduceFile(bytes, id, covered.get(id), { angle, rate: limits.radiansPerSecond }, s.name.replace(/^clipper_|\.bc$/g, ''));
        if (!out.windows.length) continue;
        covered.set(id, union([...covered.get(id), ...out.windows]));
        parts[s.kind].push(...out.segments);
        used.push({ source: s, id, ref: out.segments[0].ref, ...out, segments: undefined });
        console.log(`${s.name} ${id}: ${out.records.toLocaleString()} of ${out.sourceRecords.toLocaleString()} records`);
      }
    }
  }
  if (pin) writeFileSync(PATHS.attitude, json(selection));

  const spice = await withFrames();
  spice.writeCk03('template.bc', BUS, 'J2000', 'TEMPLATE', Float64Array.of(1, 2), Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0), null, Float64Array.of(1));
  const template = Buffer.from(spice.readKernelBytes('template.bc'));
  spice.unload('template.bc');
  const compact = await withFrames();
  const outputs = {};
  for (const [kind, name] of Object.entries(OUTPUTS)) {
    if (!parts[kind].length) throw new Error(`no ${kind} pointing was selected`);
    const bytes = writeCk(template, parts[kind].sort((a, b) => a.ticks[0] - b.ticks[0]), `Cosmolabe reduced Clipper pointing, ${kind}`);
    writeFileSync(resolve(PATHS.kernels, 'europa-clipper', name), bytes);
    outputs[kind] = { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    for (const s of [spice, compact]) s.furnsh(name, bytes);
  }

  // Each source on its own against the two reduced files together.
  const worst = { bus: 0, arrays: 0 }, clocks = new Map();
  let probes = 0;
  for (const u of used) {
    const alone = await withFrames();
    alone.furnsh('source.bc', await bytesOf(u.source));
    const result = comparePointing(compact, alone, u.id, u.ref, u.windows, Math.max(4, Math.ceil(400 / u.windows.length)));
    worst[u.source.structure] = Math.max(worst[u.source.structure], result.worst / DEG);
    probes += result.probes;
    // The clock kernel NAIF had when the file appeared, against the one the catalog uses.
    if (u.source.clock) {
      if (!clocks.has(u.source.clock)) clocks.set(u.source.clock, await withFrames(await cached(cache, `${NAIF_URL}sclk/${u.source.clock}`)));
      const then = clocks.get(u.source.clock);
      u.clockTurn = clockTurn(compact, u, then, spice);
      u.clockShiftSeconds = Math.max(...[u.windows[0][0], u.windows.at(-1)[1]].map(t => Math.abs(then.sct2e(CLOCK, t) - spice.sct2e(CLOCK, t))));
    }
  }
  for (const [k, v] of Object.entries(worst)) if (v > limits[`${k}Degrees`] * 1.001) throw new Error(`${k} pointing is off by ${v} degrees`);

  // Boundaries: what CSPICE finds in the reduced files, against the source files and
  // against everything `select` measured. Pieces from two sources that touch are
  // stored one tick apart, and lose at most a tick at each end.
  const ticksOf = (kind, id) => union(used.filter(u => u.source.kind === kind && u.id === id).flatMap(u => u.windows));
  for (const [kind, name] of Object.entries(OUTPUTS)) for (const id of [BUS, ...ARRAYS]) {
    const expected = ticksOf(kind, id), all = selection.coverage[kind][id], got = extent(expected);
    const read = bufferReader(readFileSync(resolve(PATHS.kernels, 'europa-clipper', name)));
    const kept = union((await ckIntervals(read, id)).map(([a, b]) => [a, b + 2])).map(([a, b]) => [a, b - 2]);
    if (!sameWindows(kept, expected, 2)) throw new Error(`${name}: structure ${id} has ${kept.length} windows, its sources ${expected.length}, or a boundary moved`);
    if (got.intervals !== all.intervals || Math.abs(got.seconds - all.seconds) > 0.01) throw new Error(`${kind} pointing of ${id}: the chosen files cover ${JSON.stringify(got)}, all candidates ${JSON.stringify(all)}`);
    // And no pointing inside a gap, where the two files are loaded together.
    for (const [a, b] of uncovered(expected[0][0], expected.at(-1)[1], expected)) if (b - a > 4 && compact.ckgp(id, (a + b) / 2, 0, 'J2000').found) throw new Error(`structure ${id}: pointing inside a gap at tick ${(a + b) / 2}`);
  }

  const et = tick => spice.sct2e(CLOCK, tick);
  const summary = (kind, id) => {
    const windows = ticksOf(kind, id).map(([a, b]) => [et(a), et(b)]);
    return { hours: Number((windows.reduce((n, [a, b]) => n + b - a, 0) / 3600).toFixed(1)), intervals: windows.length, windows };
  };
  let physical = null;
  const { trajectories } = readJson(PATHS.selection);
  if (trajectories.every(k => existsSync(resolve(PATHS.kernels, 'europa-clipper', k.name)))) {
    spice.furnsh('de440s.bsp', readFileSync(resolve(PATHS.kernels, 'de440s.bsp')));
    for (const k of trajectories) spice.furnsh(k.name, readFileSync(resolve(PATHS.kernels, 'europa-clipper', k.name)));
    physical = { flown: physicalCheck(spice, summary('flown', BUS).windows), planned: physicalCheck(spice, summary('planned', BUS).windows) };
  }
  const turns = kind => {
    const s = used.filter(u => u.source.kind === kind && u.id === BUS).flatMap(u => u.clockTurn ?? []).sort((a, b) => a - b), at = q => s.length ? Number(s[Math.floor(q * (s.length - 1))].toFixed(4)) : null;
    return { samples: s.length, medianDegrees: at(0.5), p95Degrees: at(0.95), maxDegrees: at(1) };
  };
  const shift = kind => Math.max(0, ...used.filter(u => u.source.kind === kind).map(u => u.clockShiftSeconds ?? 0));
  mkdirSync(resolve(PATHS.attitudeReport, '..'), { recursive: true });
  writeFileSync(PATHS.attitudeReport, json({
    source: selection.source, listed: selection.listed, limits, outputs,
    records: { source: used.reduce((n, u) => n + u.sourceRecords, 0), kept: used.reduce((n, u) => n + u.records, 0) },
    comparison: { probes, busDegrees: Number(worst.bus.toFixed(6)), arraysDegrees: Number(worst.arrays.toFixed(6)) },
    clockShiftSeconds: { flown: Number(shift('flown').toFixed(4)), planned: Number(shift('planned').toFixed(4)) },
    spacecraftTurnInClockShift: { flown: turns('flown'), planned: turns('planned') },
    coverage: Object.fromEntries(Object.keys(OUTPUTS).map(kind => [kind, { bus: summary(kind, BUS), 'array +X': summary(kind, ARRAYS[0]), 'array -X': summary(kind, ARRAYS[1]) }])),
    physical,
  }));
  console.log(readFileSync(PATHS.attitudeReport, 'utf8').slice(0, 1500));
}

/** When each array moves most, flown and planned: the times to look at in the viewer. */
async function turns() {
  const { coverage } = readJson(PATHS.attitudeReport), out = {};
  for (const [kind, name] of Object.entries(OUTPUTS)) {
    const spice = await withFrames();
    spice.furnsh(name, readFileSync(resolve(PATHS.kernels, 'europa-clipper', name)));
    const utc = et => `${spice.et2utc(et, 'ISOC', 0)}Z`, round = v => Number(v.toFixed(2));
    out[kind] = Object.fromEntries(['+', '-'].map(side => {
      const r = arrayTurns(spice, side, coverage[kind][`array ${side}X`].windows);
      return [`array ${side}X`, {
        angleDegrees: [round(r.min), round(r.max)], axisOffDegrees: Number(r.tilt.toFixed(4)),
        largestTurns: r.turns.map(t => ({ start: utc(t.start), end: utc(t.end), fromDegrees: round(t.from), toDegrees: round(t.to) })),
      }];
    }));
  }
  const report = json({ zero: 'EUROPAM_SA_BASE', positive: 'right-handed about spacecraft +X', stepSeconds: 600, withinHours: 6, ...out });
  writeFileSync(PATHS.articulationReport, report);
  console.log(report);
}

async function main([command, ...args]) {
  const cache = args.includes('--cache') ? args[args.indexOf('--cache') + 1] : resolve('.cache/europa-clipper-ck');
  if (command === 'select') return select();
  if (command === 'build') return build(args.includes('--pin'), cache);
  if (command === 'turns') return turns();
  if (command === 'comments') {
    const local = resolve(cache, args[0]);
    const read = existsSync(local) ? bufferReader(readFileSync(local)) : rangeReader(`${NAIF_URL}ck/${args[0]}`);
    return console.log(await dafComments(read, 'CK'));
  }
  throw new Error('usage: build-europa-clipper-attitude.mjs select|build|turns|comments');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
