/**
 * The full-mission path of the Europa Clipper catalog (#410), as the .xyzv state
 * files `trajectoryOverview` draws. Display only: the live position is always
 * SPICE. Same method as build-cassini-overview.ts: each step is halved until cubic
 * Hermite interpolation reproduces CSPICE at its midpoint.
 */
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

/** Cruise about the Sun and tour about Jupiter, meeting where the catalog changes center. */
export function missionOverview(spice, body, audit) {
  return {
    'cruise.xyzv': xyzv(sampleOverview(spice, body, 10, audit.start, audit.arrival, 500, 5 * DAY), 'the Sun', 500),
    'tour.xyzv': xyzv(sampleOverview(spice, body, 599, audit.arrival, audit.end, 50, DAY), 'Jupiter', 50),
  };
}
