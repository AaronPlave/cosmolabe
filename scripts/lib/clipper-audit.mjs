/**
 * Measure a furnished Europa Clipper kernel set with CSPICE (#410): which file
 * supplies the spacecraft at each epoch, how far the state jumps between files,
 * and every close approach. Nothing here trusts a file name.
 */
import { cutoffOf, describeSource, effectiveWindows } from './clipper-navigation.mjs';

export const CLIPPER = -159;
const DAY = 86400;
/** No two objects in this mission separate faster than this (km/s), Earth and a retrograde-relative cruise included. */
const MAX_CLOSING_SPEED = 80;

const f64 = new Float64Array(1);
const i64 = new BigInt64Array(f64.buffer);
/** The adjacent representable epoch, so an arc ends on the last instant its own file answers. */
export function nextAfter(x, direction) {
  f64[0] = x;
  i64[0] += BigInt(x > 0 ? direction : -direction);
  return f64[0];
}

/** Effective trajectory pieces for `body`, in time order, joined per file. */
export function trajectoryPieces(spice, body = CLIPPER) {
  const segments = spice.loadedSpkSegments().filter(s => s.body === body);
  const files = [...new Set(segments.map(s => s.file))];
  const out = [];
  for (const w of effectiveWindows(segments)) {
    const s = segments[w.source];
    const last = out.at(-1);
    if (last?.file === s.file && last.end === w.start) { last.end = w.end; last.centers.add(s.center); }
    else out.push({ file: s.file, start: w.start, end: w.end, centers: new Set([s.center]), rank: files.indexOf(s.file) });
  }
  return out.map(p => ({ ...p, centers: [...p.centers].sort((a, b) => a - b) }));
}

const norm = (x, y, z) => Math.hypot(x, y, z);
const stateOf = (spice, target, et, observer) => {
  const { position: p, velocity: v } = spice.spkezr(String(target), et, 'J2000', 'NONE', String(observer));
  return [p.x, p.y, p.z, v.x, v.y, v.z];
};

/** Position and velocity steps where one file hands over to another, and any gap between them. */
export function handoffs(spice, pieces, body = CLIPPER) {
  return pieces.slice(1).map((next, i) => {
    const prev = pieces[i];
    if (next.start > prev.end) return { from: prev.file, to: next.file, et: prev.end, gapSeconds: next.start - prev.end };
    const h = 1e-3;
    const a = stateOf(spice, body, prev.end - h, 10), b = stateOf(spice, body, next.start + h, 10);
    const d = [0, 1, 2].map(k => b[k] - a[k] - (a[k + 3] + b[k + 3]) * h);
    return {
      from: prev.file, to: next.file, et: next.start,
      positionKm: norm(...d), velocityKms: norm(b[3] - a[3], b[4] - a[4], b[5] - a[5]),
    };
  });
}

/**
 * Every local minimum of distance to `target` closer than `within` km. Steps are
 * bounded by the closing speed, so no approach inside the threshold is stepped
 * over; a minimum at the edge of coverage is not an encounter.
 */
export function closeApproaches(spice, target, start, end, within, body = CLIPPER) {
  const range = et => {
    const p = spice.spkpos(String(target), et, 'J2000', 'NONE', String(body)).position;
    return norm(p.x, p.y, p.z);
  };
  const found = [];
  const fine = 60;
  let t0 = start, r0 = range(t0), falling = false;
  while (t0 < end) {
    const t1 = Math.min(end, t0 + Math.max(fine, (r0 - within) / MAX_CLOSING_SPEED));
    const r1 = range(t1);
    if (falling && r1 >= r0) {
      let a = Math.max(start, t0 - fine), b = t1;
      const g = (Math.sqrt(5) - 1) / 2;
      while (b - a > 0.01) {
        const c = b - g * (b - a), d = a + g * (b - a);
        if (range(c) < range(d)) b = d; else a = c;
      }
      const et = (a + b) / 2;
      if (range(et) <= within) found.push({ et, rangeKm: range(et) });
    }
    falling = r1 < r0;
    t0 = t1; r0 = r1;
  }
  return found;
}

/** Altitude over the target's PCK spheroid (equatorial radii averaged), and speed relative to it. */
export function approachGeometry(spice, target, et, body = CLIPPER) {
  const [x, y, z, ...v] = stateOf(spice, body, et, target.id);
  const m = spice.pxform('J2000', `IAU_${target.name.toUpperCase()}`, et);
  const [a, b, c] = spice.bodvcd(target.surface, 'RADII');
  const re = (a + b) / 2;
  const row = i => m[3 * i] * x + m[3 * i + 1] * y + m[3 * i + 2] * z;
  const { alt } = spice.recgeo({ x: row(0), y: row(1), z: row(2) }, re, (re - c) / re);
  return { altitudeKm: alt, speedKms: norm(...v) };
}

/**
 * Bodies whose encounters the catalog lists. `within` is the largest center
 * distance that counts. Mars uses its system barycenter, which DE440s carries:
 * Phobos and Deimos move it less than a metre from the planet's center.
 */
export const ENCOUNTER_BODIES = [
  { name: 'Mars', id: 4, surface: 499, within: 50_000 },
  { name: 'Earth', id: 399, surface: 399, within: 100_000 },
  { name: 'Io', id: 501, surface: 501, within: 20_000 },
  { name: 'Europa', id: 502, surface: 502, within: 10_000 },
  { name: 'Ganymede', id: 503, surface: 503, within: 10_000 },
  { name: 'Callisto', id: 504, surface: 504, within: 10_000 },
];

/**
 * @param spice  bindings with the leap seconds, PCK, planetary and Clipper kernels furnished in catalog order
 * @param arrival  UTC where the catalog switches from heliocentric to Jupiter-relative arcs
 * @param kernels  the selected trajectories (name, kind, dataCutoff…), keyed by furnished file name
 */
export function auditMission(spice, kernels, { bodies = ENCOUNTER_BODIES, body = CLIPPER, arrival } = {}) {
  const pieces = trajectoryPieces(spice, body);
  if (!pieces.length) throw new Error(`no loaded SPK covers ${body}`);
  const steps = handoffs(spice, pieces, body);

  const sources = [];
  for (const [i, p] of pieces.entries()) {
    const kernel = kernels.get(p.file);
    if (!kernel) throw new Error(`${p.file} supplies the spacecraft but is not in the selection`);
    // SPICE keeps the higher-precedence file on a shared edge, so the other side gives it up.
    const before = pieces[i - 1], after = pieces[i + 1];
    const start = before && before.end === p.start && before.rank > p.rank ? nextAfter(p.start, 1) : p.start;
    const end = after && after.start === p.end && after.rank > p.rank ? nextAfter(p.end, -1) : p.end;
    const cutoffMs = cutoffOf(kernel);
    const cutoff = cutoffMs === null ? null : spice.str2et(new Date(cutoffMs).toISOString().slice(0, 19));
    const push = (a, b, predicted) => sources.push({ file: p.file, solution: kernel.solution ?? null, start: a, end: b, ...describeSource(kernel, predicted) });
    if (cutoff !== null && cutoff > start && cutoff < end) { push(start, cutoff, false); push(nextAfter(cutoff, 1), end, true); }
    else push(start, end, cutoff !== null && start >= cutoff);
  }

  const encounters = [];
  for (const target of bodies) {
    // Only where both the spacecraft and the target have ephemeris.
    const covered = trajectoryPieces(spice, target.id);
    for (const p of pieces) for (const c of covered) {
      const a = Math.max(p.start, c.start) + 0.01, b = Math.min(p.end, c.end) - 0.01;
      if (b - a < 120) continue;
      for (const hit of closeApproaches(spice, target.id, a, b, target.within, body)) {
        const source = sources.find(s => hit.et >= s.start && hit.et <= s.end);
        encounters.push({ body: target.name, ...hit, ...approachGeometry(spice, target, hit.et, body), file: source.file, status: source.status });
      }
    }
  }
  encounters.sort((a, b) => a.et - b.et);
  return {
    arrival: spice.str2et(arrival),
    start: pieces[0].start, end: pieces.at(-1).end, days: (pieces.at(-1).end - pieces[0].start) / DAY, pieces, handoffs: steps, sources, encounters,
  };
}
