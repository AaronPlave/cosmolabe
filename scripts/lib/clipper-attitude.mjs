/**
 * Europa Clipper pointing for the full-mission catalog (#410): which NAIF CKs
 * describe the spacecraft and its solar arrays, and a much smaller CK that
 * reproduces them within a stated angle. No network or file access here.
 *
 * NAIF's names give the structure (`sc` bus, `sa` solar arrays), the product, a
 * UTC day range and a version. `rq` files describe days that have been flown.
 * `pb` and `pa` files are written ahead of time, `pb` closer to execution. `pc`
 * and `pd` files are for single activities and are not used.
 *
 * Planned pointing is used only after flown pointing ends. It never fills a gap
 * in flown pointing, so a gap stays visible as a gap.
 */
import { dafSummaries, bufferReader } from './daf.mjs';

export const BUS = -159000;
export const ARRAYS = [-159011, -159012];
/** The CK structures each kind of file orients. The two arrays can have different gaps. */
export const STRUCTURES = { bus: [BUS], arrays: ARRAYS };
export const CLOCK = -159;
/** Encoded clock ticks per second. */
export const TICKS = 65536;
/** Reference frames the pointing files use, by frame ID. */
export const FRAME_NAMES = new Map([[1, 'J2000'], [17, 'ECLIPJ2000'], [-159010, 'EUROPAM_SA_BASE']]);

const RANK = { background: 0, pa: 1, pb: 2, rq: 3 };

export function parseAttitudeName(name) {
  const m = /^clipper_(sc|sa)_(rq|pa|pb|pc|pd)_(\d{6})_(\d{6})((?:_[A-Za-z0-9]+)*)\.bc$/.exec(name);
  if (!m) return null;
  const day = s => `20${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4, 6)}`;
  // `_v02`, or a delivery time `_v20261020_174945`, which sorts after any short number.
  const v = /_v(\d+)(?:_(\d{6}))?(?=_|$)/.exec(m[5]);
  const layer = /_bg_/.test(m[5]) ? 'background' : m[2];
  return {
    name, structure: m[1] === 'sc' ? 'bus' : 'arrays', product: m[2], layer,
    kind: m[2] === 'rq' ? 'flown' : 'planned',
    begin: day(m[3]), end: day(m[4]), version: v ? Number(v[1] + (v[2] ?? '')) : 0,
    selectable: layer in RANK,
  };
}

/** Lowest precedence first. A background plan is replaced by the one that reaches further. */
export function attitudeOrder(a, b) {
  return RANK[a.layer] - RANK[b.layer]
    || (a.layer === 'background' ? a.end.localeCompare(b.end) : 0)
    || (a.kind === 'flown' ? a.version - b.version || a.begin.localeCompare(b.begin) : a.begin.localeCompare(b.begin) || a.version - b.version)
    || a.name.localeCompare(b.name);
}

/** Sorted, disjoint windows. */
export function union(windows) {
  const out = [];
  for (const [a, b] of [...windows].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of [start, end] outside `covered`, which is sorted and disjoint. */
export function uncovered(start, end, covered) {
  let lo = 0, hi = covered.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (covered[mid][1] <= start) lo = mid + 1; else hi = mid; }
  const out = [];
  let at = start;
  for (let i = lo; i < covered.length && covered[i][0] < end; i++) {
    if (covered[i][0] > at) out.push([at, covered[i][0]]);
    at = Math.max(at, covered[i][1]);
  }
  if (at < end) out.push([at, end]);
  return out;
}

/**
 * The files that supply pointing somewhere, highest precedence first, for one kind
 * of file. `windowsOf(name, id)` gives the windows, in clock ticks, in which a file
 * has pointing for one CK structure: interpolation intervals, not segment bounds.
 * A file is left out only if it adds nothing for any of its structures, so the
 * chosen files cover exactly what all of them do. `coverage` is that, by structure.
 */
export function selectAttitude(names, structure, windowsOf) {
  const files = names.map(parseAttitudeName).filter(f => f?.selectable && f.structure === structure).sort(attitudeOrder).reverse();
  const coverage = new Map(STRUCTURES[structure].map(id => [id, { flown: [], planned: [], flownEnd: -Infinity }]));
  const chosen = files.filter(f => {
    let adds = false;
    for (const [id, c] of coverage) {
      // Flown files all come first, so the plan starts where flown pointing ends and fills none of its gaps.
      if (f.kind === 'flown') c.flownEnd = Math.max(c.flownEnd, windowsOf(f.name, id).at(-1)?.[1] ?? -Infinity);
      const held = f.kind === 'flown' ? c.flown : [[-Infinity, c.flownEnd], ...c.planned];
      const added = windowsOf(f.name, id).flatMap(([a, b]) => uncovered(a, b, held));
      if (!added.length) continue;
      adds = true;
      c[f.kind] = union([...c[f.kind], ...added]);
    }
    return adds;
  });
  return { files: chosen, coverage };
}

/** Whether two lists of windows have the same boundaries, within `tolerance`. */
export function sameWindows(a, b, tolerance) {
  return a.length === b.length && a.every((w, i) => Math.abs(w[0] - b[i][0]) <= tolerance && Math.abs(w[1] - b[i][1]) <= tolerance);
}

/** The type 3 segments of one structure, in file order. */
export async function readPointing(bytes, inst) {
  const { segments, little } = await dafSummaries(bufferReader(bytes), 'CK');
  return segments.filter(s => s.ints[0] === inst).map(s => {
    const [, ref, type, av, begin, end] = s.ints;
    if (type !== 3) throw new Error(`structure ${inst} uses CK type ${type}; only type 3 is supported`);
    const copy = Buffer.from(bytes.subarray((begin - 1) * 8, end * 8));
    if (!little) copy.swap64();
    const d = new Float64Array(copy.buffer, copy.byteOffset, end - begin + 1);
    const n = d.at(-1), intervals = d.at(-2), width = av ? 7 : 4;
    const ticks = d.subarray(n * width, n * width + n);
    const at = n * width + n + Math.floor((n - 1) / 100);
    const starts = d.subarray(at, at + intervals);
    if (!(n >= 1) || at + intervals > d.length || starts[0] !== ticks[0]) throw new Error(`malformed type 3 segment for ${inst}`);
    const index = [];
    for (let i = 0, k = 0; k < intervals; k++) { while (ticks[i] < starts[k]) i++; index.push(i); }
    return { ref, n, width, bounds: [s.start, s.end], records: d.subarray(0, n * width), ticks, intervals: index.map((a, k) => [a, (index[k + 1] ?? n) - 1]) };
  });
}

const clamp = x => Math.min(1, Math.max(-1, x));
/** Rotation angle between two unit quaternions, accurate for tiny angles. */
export function angleBetween(a, b) {
  const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  return 4 * Math.asin(clamp(Math.hypot(a[0] - s * b[0], a[1] - s * b[1], a[2] - s * b[2], a[3] - s * b[3]) / 2));
}

/** What CSPICE returns between two type 3 records: constant-axis rotation, and linear rates. */
function between(seg, i, j, tick, out) {
  const { records: r, width: w, ticks } = seg;
  const t = (tick - ticks[i]) / (ticks[j] - ticks[i]), a = i * w, b = j * w;
  const dot = r[a] * r[b] + r[a + 1] * r[b + 1] + r[a + 2] * r[b + 2] + r[a + 3] * r[b + 3];
  const s = dot < 0 ? -1 : 1, angle = Math.acos(clamp(Math.abs(dot))), sin = Math.sin(angle);
  const p = sin < 1e-9 ? 1 - t : Math.sin((1 - t) * angle) / sin, q = (sin < 1e-9 ? t : Math.sin(t * angle) / sin) * s;
  for (let k = 0; k < 4; k++) out[k] = p * r[a + k] + q * r[b + k];
  const norm = Math.hypot(out[0], out[1], out[2], out[3]);
  for (let k = 0; k < 4; k++) out[k] /= norm;
  for (let k = 4; k < w; k++) out[k] = (1 - t) * r[a + k] + t * r[b + k];
  return out;
}

/**
 * Records to keep in [first, last] so that interpolating between them stays
 * within `angle` radians (and `rate` rad/s) at every source record and halfway
 * between each pair of records.
 */
export function thin(seg, first, last, angle, rate) {
  const keep = [first];
  const fit = new Float64Array(7), actual = new Float64Array(7);
  const { records, width, ticks } = seg;
  const fits = (a, b) => {
    for (let k = a; k < b; k++) {
      if (k > a) {
        between(seg, a, b, ticks[k], fit);
        const at = k * width;
        for (let i = 0; i < width; i++) actual[i] = records[at + i];
        if (angleBetween(fit, actual) > angle) return false;
        if (width === 7 && Math.hypot(fit[4] - actual[4], fit[5] - actual[5], fit[6] - actual[6]) > rate) return false;
      }
      const middle = (ticks[k] + ticks[k + 1]) / 2;
      between(seg, a, b, middle, fit);
      between(seg, k, k + 1, middle, actual);
      if (angleBetween(fit, actual) > angle) return false;
    }
    return true;
  };
  for (let a = first; a < last;) {
    // Gallop, then bisect for the longest span that fits. Two neighbors always do.
    let good = a + 1, bad = last + 1;
    for (let step = 2; good < last; step *= 2) {
      const next = Math.min(a + step, last);
      if (!fits(a, next)) { bad = next; break; }
      good = next;
    }
    while (bad - good > 1) { const mid = (good + bad) >> 1; if (fits(a, mid)) good = mid; else bad = mid; }
    keep.push(good);
    a = good;
  }
  return keep;
}

/**
 * Reduce one file's pointing for `inst` to what `covered` lacks. Returns compact
 * segments (one per reference frame and rate flag) and the windows they add.
 */
export async function reduceFile(bytes, inst, covered, { angle, rate }, id) {
  const groups = new Map();
  const added = [];
  let held = covered, source = 0;
  // Within a file the last segment wins.
  for (const seg of (await readPointing(bytes, inst)).reverse()) {
    source += seg.n;
    const own = [];
    for (const [i0, i1] of seg.intervals) {
      if (i1 === i0) continue;
      for (const [start, end] of uncovered(Math.max(seg.ticks[i0], seg.bounds[0]), Math.min(seg.ticks[i1], seg.bounds[1]), held)) {
        let a = i0, b = i1;
        for (let lo = i0, hi = i1; lo <= hi;) { const m = (lo + hi) >> 1; if (seg.ticks[m] <= start) { a = m; lo = m + 1; } else hi = m - 1; }
        for (let lo = i0, hi = i1; lo <= hi;) { const m = (lo + hi) >> 1; if (seg.ticks[m] >= end) { b = m; hi = m - 1; } else lo = m + 1; }
        // Fit on whole records, then cut the ends to the window.
        const kept = thin(seg, a, b, angle, rate);
        const edge = (tick, i, j) => between(seg, i, j, tick, new Float64Array(seg.width));
        const row = k => seg.records.slice(k * seg.width, (k + 1) * seg.width);
        const inner = kept.filter(k => seg.ticks[k] > start && seg.ticks[k] < end);
        const lead = kept.findLast(k => seg.ticks[k] <= start), tail = kept.find(k => seg.ticks[k] >= end);
        const next = kept[kept.indexOf(lead) + 1], prev = kept[kept.indexOf(tail) - 1];
        own.push({
          ticks: [start, ...inner.map(k => seg.ticks[k]), end],
          rows: [seg.ticks[lead] === start ? row(lead) : edge(start, lead, next), ...inner.map(row), seg.ticks[tail] === end ? row(tail) : edge(end, prev, tail)],
        });
        added.push([start, end]);
      }
    }
    const key = `${seg.ref}|${seg.width}`;
    if (own.length) groups.set(key, [...(groups.get(key) ?? []), ...own]);
    held = union([...held, ...own.map(p => [p.ticks[0], p.ticks.at(-1)])]);
  }
  const segments = [...groups].map(([key, pieces]) => {
    const [ref, width] = key.split('|').map(Number);
    const ticks = [], rows = [], starts = [];
    for (const p of pieces.sort((a, b) => a.ticks[0] - b.ticks[0])) {
      // Pieces that touch keep separate records one clock tick apart.
      if (ticks.length && p.ticks[0] <= ticks.at(-1)) p.ticks[0] = ticks.at(-1) + 1;
      if (p.ticks[1] <= p.ticks[0]) continue;
      starts.push(p.ticks[0]);
      for (const t of p.ticks) ticks.push(t);
      for (const r of p.rows) rows.push(r);
    }
    const quats = new Float64Array(4 * rows.length), avs = width === 7 ? new Float64Array(3 * rows.length) : null;
    rows.forEach((r, i) => { quats.set(r.subarray(0, 4), 4 * i); avs?.set(r.subarray(4, 7), 3 * i); });
    return { inst, ref, id, ticks, starts, quats, avs };
  });
  return { segments, windows: union(added), sourceRecords: source, records: segments.reduce((n, s) => n + s.ticks.length, 0) };
}

/** Deterministic numbers in [0, 1), so a check can be repeated exactly. */
function* sequence(seed) {
  for (let s = seed >>> 0; ;) { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; yield ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
}

/**
 * Compare a compact CK with one of its sources, both read by CSPICE. `compact`
 * and `source` are separate instances with the same text kernels. Returns the
 * largest angle in radians and how many of the probes had pointing.
 */
export function comparePointing(compact, source, inst, ref, windows, probesPerWindow = 24, seed = 410) {
  const frame = FRAME_NAMES.get(ref);
  if (!frame) throw new Error(`reference frame ${ref} is not expected in a Clipper CK`);
  const random = sequence(seed);
  let worst = 0, probes = 0;
  for (const [start, end] of windows) {
    const ticks = [start + 1, end - 1];
    for (let i = 0; i < probesPerWindow; i++) ticks.push(start + (end - start) * random.next().value);
    for (const tick of ticks) {
      if (tick <= start || tick >= end) continue;
      const a = source.ckgp(inst, tick, 0, frame), b = compact.ckgp(inst, tick, 0, frame);
      if (a.found !== b.found) throw new Error(`structure ${inst}: at tick ${tick} the source ${a.found ? 'has' : 'lacks'} pointing and the compact file ${b.found ? 'has' : 'lacks'} it`);
      if (!a.found) continue;
      worst = Math.max(worst, angleBetween(source.m2q(a.cmat), source.m2q(b.cmat)));
      probes++;
    }
  }
  return { worst, probes };
}

/** The array's angle about its axis from the frame kernel's zero position, and how far that axis is off it, in degrees. */
export function arrayAngle(spice, side, et) {
  // Rows are the array's axes in the base frame.
  const m = spice.pxform('EUROPAM_SA_BASE', `EUROPAM_SA${side}X`, et);
  return { angle: Math.atan2(m[5], m[4]) * 180 / Math.PI, tilt: Math.acos(Math.min(1, m[0])) * 180 / Math.PI };
}

/**
 * How an array moves inside `windows` (ET): the range of its angle, how far its
 * axis strays, and the largest turns completed within `span` seconds without a gap.
 */
export function arrayTurns(spice, side, windows, { step = 600, span = 6 * 3600, count = 3 } = {}) {
  let min = Infinity, max = -Infinity, tilt = 0;
  const turns = [];
  for (const [a, b] of windows) {
    const n = Math.max(1, Math.ceil((b - a) / step)), angles = [], back = Math.max(1, Math.round(span / ((b - a) / n)));
    for (let i = 0; i <= n; i++) {
      // Just inside: a window's ends are rounded to a clock tick.
      const et = Math.min(b - 1e-3, Math.max(a + 1e-3, a + (b - a) * i / n)), now = arrayAngle(spice, side, et), last = angles.at(-1);
      // Continuous over the half turn, so a turn is what the array went through.
      const angle = last ? last.angle + ((now.angle - last.angle) % 360 + 540) % 360 - 180 : now.angle;
      angles.push({ et, angle });
      min = Math.min(min, now.angle); max = Math.max(max, now.angle); tilt = Math.max(tilt, now.tilt);
      const from = angles[Math.max(0, i - back)];
      turns.push({ start: from.et, end: et, from: from.angle, to: angle });
    }
  }
  const best = [];
  for (const t of turns.sort((x, y) => Math.abs(y.to - y.from) - Math.abs(x.to - x.from))) {
    if (best.length === count) break;
    if (best.every(o => t.end <= o.start - span || t.start >= o.end + span)) best.push(t);
  }
  return { min, max, tilt, turns: best };
}
