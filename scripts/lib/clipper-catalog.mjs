/**
 * What the Europa Clipper catalog takes from the kernel measurement (#410): the
 * trajectory kernels, the spacecraft's window and arcs, the activity records and
 * the timed viewpoints. Everything else in the file is written by hand.
 */
import { nextAfter } from './clipper-audit.mjs';

const SPACECRAFT = 'Europa Clipper';
const MISSION = 'Europa Clipper';
/** The trail switches from heliocentric to Jupiter-relative here, six weeks before orbit insertion. */
export const JUPITER_ARRIVAL = '2030-03-01T00:00:00';

const TRAIL = { color: '#66ccff', fade: 0.5, duration: '1y', visible: true };
/** No attitude kernel describes the tour. The mesh faces Europa so the instrument cones have something to show. */
const ILLUSTRATIVE = { type: 'Nadir', target: '-159', center: '502' };

const NASA = 'https://science.nasa.gov/mission/europa-clipper/';
const round = (x, digits) => Number(x.toFixed(digits));
const phase = (id, name, start, end, extra) => ({
  version: 1, id: `clipper:${id}`, name, kind: start === end ? 'other' : 'phase', vehicle: SPACECRAFT, mission: MISSION,
  temporality: start === end ? 'instant' : 'interval', timeSystem: 'UTC', start, end, ...extra,
});

/** The arcs around one source piece, split where the center changes. */
function arcsFor(source, arrival) {
  const arc = (start, end, tour) => ({
    description: `${source.label}${tour ? ' · attitude is illustrative, facing Europa' : ''}`,
    center: tour ? 'Jupiter' : 'Sun', startTime: start, endTime: end,
    trajectory: { type: 'Spice', target: '-159', center: tour ? 'JUPITER' : 'SUN' },
    ...(tour ? { rotationModel: ILLUSTRATIVE } : {}),
    trajectoryPlot: TRAIL,
  });
  if (source.end < arrival) return [arc(source.start, source.end, false)];
  if (source.start >= arrival) return [arc(source.start, source.end, true)];
  return [arc(source.start, nextAfter(arrival, -1), false), arc(arrival, source.end, true)];
}

/** Encounters numbered per body, in time order. */
export function nameEncounters(encounters) {
  const count = new Map();
  return encounters.map(e => {
    const n = (count.get(e.body) ?? 0) + 1;
    count.set(e.body, n);
    const assist = e.body === 'Mars' || e.body === 'Earth';
    return { ...e, id: `clipper:${e.body.toLowerCase()}-${n}`, name: assist ? `${e.body} gravity assist` : `${e.body} flyby ${n}` };
  });
}

function viewpoints(encounters, start, arrival, utc) {
  const out = [];
  const add = (name, center, distance, latitude, longitude, et) => {
    const time = utc(et);
    out.push({ name: `${name} (${time.slice(0, 10)})`, type: 'Viewpoint', center, distance, latitude, longitude, time });
    return out.at(-1).name;
  };
  const at = new Map();
  const visit = (e, name, distance) => { if (e && !at.has(e.id)) at.set(e.id, add(name, e.body, distance, 15, 30, e.et)); };
  add('Leaving Earth', 'Earth', 1_500_000, 30, 0, start + 86400);
  for (const body of ['Mars', 'Earth']) visit(encounters.find(e => e.body === body), `${body} gravity assist`, 40_000);
  add('Cruise to Jupiter', 'Sun', 1_800_000_000, 60, 0, arrival - 600 * 86400);
  add('Jupiter arrival', 'Jupiter', 4_000_000, 25, -30, arrival + 41 * 86400);
  const europa = encounters.filter(e => e.body === 'Europa');
  visit(europa[0], 'First Europa flyby', 8_000);
  if (europa.length) visit(europa.reduce((a, b) => b.altitudeKm < a.altitudeKm ? b : a), 'Closest Europa flyby', 8_000);
  for (const body of ['Ganymede', 'Callisto']) visit(encounters.find(e => e.body === body), `First ${body} flyby`, 12_000);
  return { out: out.sort((a, b) => a.time.localeCompare(b.time)), at };
}

function activities(audit, encounters, at, utc) {
  const authored = limitations => ({ source: NASA, version: '2026-12', authority: 'authored', timing: 'estimated', limitations });
  const start = utc(nextAfter(audit.start, 1), 3), end = utc(nextAfter(audit.end, -1), 0);
  const jupiter = '2030-04-11T00:00:00Z';
  return [
    phase('launch', 'Launch', '2024-10-14T16:06:00Z', '2024-10-14T16:06:00Z', { body: 'Earth', group: 'Mission phases',
      provenance: authored('Reported liftoff. The first position in the trajectory kernels is later, after separation.') }),
    phase('cruise', 'Interplanetary cruise', start, jupiter, { body: 'Sun', group: 'Mission phases', showInSummary: false,
      provenance: authored('From the first kernel state to the planned arrival date.') }),
    phase('insertion', 'Jupiter orbit insertion (planned)', jupiter, jupiter, { body: 'Jupiter', group: 'Mission phases',
      provenance: { ...authored('Planned arrival date, published to the day. Not the burn time.'), uncertaintySeconds: 86400 } }),
    phase('tour', 'Jupiter tour (planned)', jupiter, end, { body: 'Jupiter', group: 'Mission phases', showInSummary: false,
      provenance: authored('From the planned arrival date to the end of the reference trajectory. The tour has not been flown.') }),
    ...encounters.map(e => {
      const flown = e.status === 'reconstructed' || e.status === 'navigation';
      return {
        version: 1, id: e.id, name: flown ? e.name : `${e.name} (planned)`, kind: 'flyby', vehicle: SPACECRAFT, body: e.body, target: e.body,
        mission: MISSION, group: 'Encounters', temporality: 'instant', timeSystem: 'ET', start: round(e.et, 3), end: round(e.et, 3),
        provenance: {
          source: e.file, version: 'scripts/europa-clipper-kernels.json', authority: flown ? 'observed' : 'estimated', timing: flown ? 'exact' : 'estimated',
          limitations: `Closest approach computed from this kernel, without light time: ${round(e.altitudeKm, e.altitudeKm < 100 ? 1 : 0)} km above the reference spheroid ` +
            `at ${round(e.speedKms, 1)} km/s. ${flown ? '' : 'Planned trajectory, not flown. '}Flybys are counted from the trajectory; the numbers are not mission designations.`,
          ...(flown ? { uncertaintySeconds: 1 } : {}),
        },
        ...(at.has(e.id) ? { references: { viewpoint: at.get(e.id) } } : {}),
      };
    }),
    ...audit.sources.map((s, i) => ({
      version: 1, id: `clipper:source:${i + 1}`, name: s.label.replace(/^NAIF /, ''), kind: 'other', vehicle: SPACECRAFT, body: 'Sun', mission: MISSION,
      group: 'Trajectory source', showInSummary: false, temporality: 'interval', timeSystem: 'ET', start: s.start, end: s.end,
      provenance: {
        source: s.file, version: s.solution ?? 'reference', authority: s.status === 'reconstructed' || s.status === 'navigation' ? 'observed' : 'estimated', timing: 'exact',
        limitations: 'Which NAIF file supplies the position over this span. It does not describe attitude or observations.',
      },
    })),
  ];
}

/** A new catalog object with the measured parts replaced. `kernels` are the furnished trajectories in load order. */
export function applyAudit(catalog, audit, kernels, utc) {
  const arrival = audit.arrival;
  const encounters = nameEncounters(audit.encounters);
  const views = viewpoints(encounters, audit.start, arrival, utc);
  const label = k => k.kind === 'reference' ? 'Reference trajectory and Jupiter system' : `Trajectory ${k.solution} (${k.kind})`;
  const isTrajectory = k => typeof k === 'object' && /\/(ref_)?trj_[^/]*\.bsp$/.test(k.url);
  return {
    ...catalog,
    spiceKernels: [
      ...catalog.spiceKernels.filter(k => !isTrajectory(k)),
      ...kernels.map(k => ({ url: `kernels/europa-clipper/${k.local}`, label: label(k), size: k.size })),
    ],
    activities: activities(audit, encounters, views.at, utc),
    items: [
      ...views.out,
      ...catalog.items.filter(i => !(i.type === 'Viewpoint' && i.time)).map(i => i.name !== SPACECRAFT ? i : {
        ...i, startTime: audit.start, endTime: audit.end, arcs: audit.sources.flatMap(s => arcsFor(s, arrival)),
      }),
    ],
  };
}

/** The compact record of a measurement that goes in docs/validation. */
export function auditReport(audit, kernels, selection, utc) {
  return {
    source: selection.source,
    listed: selection.listed,
    coverage: { start: utc(audit.start, 3), end: utc(audit.end, 3), days: round(audit.days, 2) },
    kernels: kernels.map(k => ({ name: k.name, kind: k.kind, bytes: k.size })),
    pieces: audit.pieces.map(p => ({ file: p.file, start: utc(p.start, 3), end: utc(p.end, 3), centers: p.centers })),
    handoffs: audit.handoffs.map(h => ({
      at: utc(h.et, 3), from: h.from, to: h.to,
      ...(h.gapSeconds ? { gapSeconds: round(h.gapSeconds, 3) } : { positionKm: round(h.positionKm, 3), velocityMetersPerSecond: round(h.velocityKms * 1000, 4) }),
    })),
    encounters: nameEncounters(audit.encounters).map(e => ({
      name: e.name, at: utc(e.et, 1), altitudeKm: round(e.altitudeKm, 1), speedKms: round(e.speedKms, 2), status: e.status,
    })),
  };
}
