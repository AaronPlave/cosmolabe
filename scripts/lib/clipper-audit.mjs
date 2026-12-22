/**
 * Measure a furnished Europa Clipper kernel set with CSPICE (#410): which file
 * supplies the spacecraft at each epoch, how far the state jumps between files,
 * and every close approach. Nothing here trusts a file name.
 */
import { cutoffOf, describeSource, effectiveWindows } from './clipper-navigation.mjs';

export const CLIPPER = -159;
/** Planned orbit insertion, published to the day. */
const JUPITER_ORBIT = '2030-04-11T00:00:00';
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
export function handoffs(spice, pieces, body = CLIPPER, observer = 10) {
  return pieces.slice(1).map((next, i) => {
    const prev = pieces[i];
    if (next.start > prev.end) return { from: prev.file, to: next.file, et: prev.end, gapSeconds: next.start - prev.end };
    const h = 1e-3;
    const a = stateOf(spice, body, prev.end - h, observer), b = stateOf(spice, body, next.start + h, observer);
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
 * Bodies whose approaches are measured. `within` is the largest center distance
 * searched, wide enough for every published flyby. Mars uses its system barycenter, which DE440s carries:
 * Phobos and Deimos move it less than a metre from the planet's center.
 */
export const ENCOUNTER_BODIES = [
  { name: 'Mars', id: 4, surface: 499, within: 50_000 },
  { name: 'Earth', id: 399, surface: 399, within: 100_000 },
  { name: 'Io', id: 501, surface: 501, within: 50_000 },
  { name: 'Europa', id: 502, surface: 502, within: 50_000 },
  { name: 'Ganymede', id: 503, surface: 503, within: 50_000 },
  { name: 'Callisto', id: 504, surface: 504, within: 50_000 },
];

/** ET of a TDB calendar string: ET is TDB seconds past J2000, with no leap seconds. */
export const etOfTdb = tdb => (Date.parse(`${tdb}Z`) - Date.UTC(2000, 0, 1, 12)) / 1000;

const TOUR_BODIES = { E: 'Europa', G: 'Ganymede', C: 'Callisto' };

/**
 * Give each computed approach the designation of the published flyby it matches,
 * and list the published flybys nothing matches. The published tour is an earlier
 * version of the same design, so a match allows `tolerance` seconds.
 */
export function matchTour(encounters, tour, tolerance = 1800) {
  const out = encounters.map(e => ({ ...e }));
  const missing = [];
  for (const [id, tdb] of Object.entries(tour.encounters)) {
    const et = etOfTdb(tdb);
    const near = out.filter(e => e.body === TOUR_BODIES[id[0]] && Math.abs(e.et - et) <= tolerance);
    if (near.length !== 1 || near[0].designation) { missing.push(id); continue; }
    near[0].designation = id;
    near[0].publishedOffsetSeconds = near[0].et - et;
  }
  return { encounters: out, missing };
}

/**
 * The planets and moons each trajectory file carries, against an independent
 * source: DE440s for the planets and the Moon, the reference trajectory for the
 * Jupiter system. Each file is loaded on its own, so this compares the files and
 * not the order they are stacked in.
 */
export async function compareEphemerides(createSpice, base, kernels, samplesPerFile = 9) {
  const [alone, planets, jupiter] = await Promise.all([createSpice(), createSpice(), createSpice()]);
  for (const s of [alone, planets, jupiter]) s.furnsh(base.lsk.name, base.lsk.bytes);
  planets.furnsh(base.planets.name, base.planets.bytes);
  const reference = kernels.find(k => k.kind === 'reference');
  jupiter.furnsh(reference.local, reference.bytes);
  const bodies = [
    { name: 'Earth', id: 399, center: 10, truth: planets, against: base.planets.name },
    { name: 'Moon', id: 301, center: 399, truth: planets, against: base.planets.name },
    { name: 'Mars', id: 4, center: 10, truth: planets, against: base.planets.name },
    { name: 'Jupiter barycenter', id: 5, center: 10, truth: planets, against: base.planets.name },
    ...[['Jupiter', 599], ['Io', 501], ['Europa', 502], ['Ganymede', 503], ['Callisto', 504]]
      .map(([name, id]) => ({ name, id, center: 5, truth: jupiter, against: reference.local })),
  ].map(b => ({ ...b, files: 0, samples: 0, positionKm: 0, velocityKms: 0, worst: null }));
  for (const k of kernels) {
    alone.furnsh(k.local, k.bytes);
    for (const b of bodies) {
      if (b.truth === jupiter && k === reference) continue;
      const windows = alone.spkCoverage(k.local, b.id);
      if (!windows.length) continue;
      const covered = b.truth.spkCoverage(b.against, b.id);
      let used = 0;
      for (const [start, end] of windows) for (let i = 0; i < samplesPerFile; i++) {
        const et = start + (end - start) * (0.001 + 0.998 * i / (samplesPerFile - 1));
        if (!covered.some(w => et > w[0] && et < w[1])) continue;
        const a = stateOf(alone, b.id, et, b.center), t = stateOf(b.truth, b.id, et, b.center);
        const position = norm(a[0] - t[0], a[1] - t[1], a[2] - t[2]), velocity = norm(a[3] - t[3], a[4] - t[4], a[5] - t[5]);
        if (position >= b.positionKm) { b.positionKm = position; b.worst = k.local; }
        b.velocityKms = Math.max(b.velocityKms, velocity);
        used++;
      }
      if (used) { b.files++; b.samples += used; }
    }
    alone.unload(k.local);
  }
  return bodies.map(({ truth: _truth, ...b }) => b);
}

/** Largest step of each planet and moon where the furnished stack changes the file that supplies it. */
export function ephemerisSteps(spice, bodies) {
  return new Map(bodies.map(b => {
    const steps = handoffs(spice, trajectoryPieces(spice, b.id), b.id, b.center).filter(h => !h.gapSeconds);
    return [b.id, { count: steps.length, positionKm: Math.max(0, ...steps.map(h => h.positionKm)) }];
  }));
}

/**
 * @param spice  bindings with the leap seconds, PCK, planetary and Clipper kernels furnished in catalog order
 * @param tour  published flyby list to name the approaches from
 * @param arrival  UTC where the catalog switches from heliocentric to Jupiter-relative arcs
 * @param kernels  the selected trajectories (name, kind, dataCutoff…), keyed by furnished file name
 */
export function auditMission(spice, kernels, { bodies = ENCOUNTER_BODIES, body = CLIPPER, arrival, tour } = {}) {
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
    const from = i ? kernels.get(before.file) : null;
    // How far the position moves on entering this file: a change of solution, not motion.
    let step = i ? { stepKm: steps[i - 1].positionKm ?? null, stepFrom: from.solution ?? 'the reference trajectory' } : {};
    const push = (a, b, predicted) => {
      sources.push({ file: p.file, solution: kernel.solution ?? null, start: a, end: b, ...describeSource(kernel, predicted), ...step });
      step = {};
    };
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
  const matched = tour ? matchTour(encounters, tour) : { encounters, missing: [] };
  const end = pieces.at(-1).end, impact = tour && etOfTdb(tour.impact.tdb);
  // The published design ends at an impact. Keep it only if the kernel ends there too.
  const finish = impact && Math.abs(end - impact) < 60
    ? { publishedOffsetSeconds: end - impact, ...approachGeometry(spice, bodies.find(b => b.name === tour.impact.body), nextAfter(end, -1), body) } : null;
  return {
    arrival: spice.str2et(arrival), insertion: spice.str2et(JUPITER_ORBIT), finish,
    start: pieces[0].start, end, days: (end - pieces[0].start) / DAY, pieces, handoffs: steps, sources,
    encounters: matched.encounters, unmatchedFlybys: matched.missing,
  };
}
