/**
 * The full-mission path of the Europa Clipper catalog (#410), as the .xyzv state
 * files `trajectoryOverview` draws. Display only: the live position is always
 * SPICE. Same method as build-cassini-overview.ts: each step is halved until cubic
 * Hermite interpolation reproduces CSPICE at its midpoint.
 */
import { nextAfter } from './clipper-audit.mjs';

const DAY = 86400;
const MIN_STEP = 60;

/** Position at `et` from the cubic Hermite curve through two states. */
export function hermitePosition(a, b, et) {
  const h = b.et - a.et, t = (et - a.et) / h, u = 1 - t;
  return [0, 1, 2].map(k => (1 + 2 * t) * u * u * a.state[k] + t * u * u * h * a.state[k + 3]
    + t * t * (3 - 2 * t) * b.state[k] - t * t * u * h * b.state[k + 3]);
}

/** Adaptive samples of `body` about `center` over [start, end], within `toleranceKm` at every step's midpoint. */
export function sampleOverview(spice, body, center, start, end, toleranceKm, maxStep) {
  const at = et => {
    const { position: p, velocity: v } = spice.spkezr(String(body), et, 'J2000', 'NONE', String(center));
    return { et, state: [p.x, p.y, p.z, v.x, v.y, v.z] };
  };
  const records = [at(start)];
  while (records.at(-1).et < end) {
    const a = records.at(-1);
    let b = at(Math.min(a.et + maxStep, end));
    while (b.et - a.et > MIN_STEP) {
      const middle = at((a.et + b.et) / 2);
      const p = hermitePosition(a, b, middle.et);
      if (Math.hypot(...p.map((x, k) => x - middle.state[k])) <= toleranceKm) break;
      b = middle;
    }
    records.push(b);
  }
  return records;
}

export function xyzv(records, center, toleranceKm) {
  return [
    `# Europa Clipper relative to ${center}, J2000, no aberration correction, from the pinned kernels.`,
    `# Display only. Hermite midpoint tolerance ${toleranceKm} km.`,
    '# JD(TDB) x y z (km) vx vy vz (km/s)',
    ...records.map(({ et, state }) => `${(2451545 + et / DAY).toFixed(9)} ${state.slice(0, 3).map(x => x.toFixed(1)).join(' ')} ${state.slice(3).map(x => x.toFixed(5)).join(' ')}`),
  ].join('\n') + '\n';
}

/**
 * The path in pieces, about the Sun in cruise and about Jupiter in the tour. A new
 * piece starts where the catalog changes center, and where one trajectory solution
 * ends more than `stepKm` from the start of the next: nothing is drawn between them.
 */
export function overviewPieces(audit, stepKm) {
  const steps = audit.sources.filter(s => s.stepKm >= stepKm).map(s => s.start);
  const cuts = [...new Set([audit.start, ...steps, audit.arrival])].sort((a, b) => a - b);
  const count = { cruise: 0, tour: 0 };
  return cuts.map((start, i) => {
    const next = cuts[i + 1], tour = start >= audit.arrival, part = tour ? 'tour' : 'cruise';
    count[part]++;
    return {
      file: `${part}${count[part] > 1 ? `-${count[part]}` : ''}.xyzv`, tour, start,
      // Up to a step, the last state of the solution that ends there; at the change of center, the same state twice.
      end: next === undefined ? audit.end : steps.includes(next) ? nextAfter(next, -1) : next,
    };
  });
}

export function missionOverview(spice, body, audit, stepKm) {
  return Object.fromEntries(overviewPieces(audit, stepKm).map(({ file, tour, start, end }) => [file, tour
    ? xyzv(sampleOverview(spice, body, 599, start, end, 50, DAY), 'Jupiter', 50)
    : xyzv(sampleOverview(spice, body, 10, start, end, 500, 5 * DAY), 'the Sun', 500)]));
}
