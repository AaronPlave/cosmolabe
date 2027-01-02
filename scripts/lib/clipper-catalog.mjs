/**
 * What the Europa Clipper catalog takes from measured kernels (#410): the
 * streaming block, the spacecraft's window, arcs and overview, its solar arrays, the
 * activity records, the timed viewpoints and the opening view. Everything else
 * in the file is written by hand.
 */
import { union } from './clipper-attitude.mjs';
import { nextAfter } from './clipper-audit.mjs';
import { overviewPieces } from './clipper-overview.mjs';
import { streamingBlock } from './clipper-streaming.mjs';

const SPACECRAFT = 'Europa Clipper';
const MISSION = 'Europa Clipper';
/** The trail switches from heliocentric to Jupiter-relative here, six weeks before orbit insertion. */
export const JUPITER_ARRIVAL = '2030-03-01T00:00:00';
/** Position steps above this are listed on the timeline in their own right. */
export const NOTABLE_STEP_KM = 1000;
/** The timeline lane draws pointing across gaps shorter than this many seconds. Nothing else does. */
const LANE_BRIDGE = 600;

const TRAIL = { color: '#66ccff', fade: 0.5, visible: true };
const CRUISE_TRAIL = { ...TRAIL, duration: '1y' };
/**
 * A few orbits: long enough to read the path, short enough to see one encounter.
 * It needs finer sampling than the default to stay on the path at flybys as low as
 * 25 km. The renderer reads cacheToleranceKm as a fraction of the chord, not as
 * kilometers: that alone kept a 27,000 km chord 13 km off the path at G01, so the
 * limit in kilometers goes with it.
 */
export const TOUR_TRAIL = { ...TRAIL, duration: '45d', lead: '15d', cacheToleranceKm: 0.0005, cacheMaxDeviationKm: 5 };
/**
 * No pointing kernel describes the tour. NAIF's frame kernel defines this frame
 * for animation: the instrument side (+Y) faces Europa. Instruments are pointed
 * by SPICE and stay hidden, because this is not the spacecraft's attitude.
 */
const ILLUSTRATIVE = { type: 'Spice', bodyFrame: 'EUROPAM_CG_E_POLE_NADIR', inertialFrame: 'J2000' };
const overview = audit => ({
  label: 'Whole mission path, sampled from the kernels for display',
  frame: 'J2000',
  segments: overviewPieces(audit, NOTABLE_STEP_KM).map(({ file, tour }) => ({
    center: tour ? 'Jupiter' : 'Sun', trajectory: { type: 'InterpolatedStates', source: `data/europa-clipper-overview/${file}` },
    ...(tour ? { fadeNear: 2_000, showBeyond: 3_000_000 } : { fadeNear: 20_000 }),
  })),
  color: [0.4, 0.8, 1], opacity: 0.3,
});

const NASA = 'https://science.nasa.gov/mission/europa-clipper/';
const round = (x, digits) => Number(x.toFixed(digits));
const km = x => Math.round(x).toLocaleString('en-US');

/** Names and IDs: mission designations where the published tour has the encounter. */
export function nameEncounters(encounters) {
  const count = new Map();
  return encounters.map(e => {
    if (e.designation) return { ...e, listed: true, id: `clipper:${e.designation.toLowerCase()}`, name: `${e.body} flyby ${e.designation}` };
    if (e.body === 'Mars' || e.body === 'Earth') return { ...e, listed: true, id: `clipper:${e.body.toLowerCase()}-assist`, name: `${e.body} gravity assist` };
    const n = (count.get(e.body) ?? 0) + 1;
    count.set(e.body, n);
    return { ...e, listed: false, id: `clipper:${e.body.toLowerCase()}-approach-${n}`, name: `${e.body} distant approach ${n}` };
  });
}

/**
 * Where pointing comes from, as the exact windows in the attitude report (null
 * before one is built): the spacecraft's by kind, and the time both arrays have it.
 */
function pointing(audit, attitude) {
  const clip = list => list.map(([a, b]) => [Math.max(a, audit.start), Math.min(b, audit.end)]).filter(([a, b]) => b > a);
  const of = (kind, part) => clip(attitude?.coverage[kind][part].windows ?? []);
  const flown = of('flown', 'bus'), planned = of('planned', 'bus');
  const [plus, minus] = ['array +X', 'array -X'].map(part => [...of('flown', part), ...of('planned', part)]);
  const arrays = plus.flatMap(([a, b]) => minus.map(([c, d]) => [Math.max(a, c), Math.min(b, d)])).filter(([a, b]) => b > a);
  return { flown, planned, arrays, end: Math.max(-Infinity, ...flown.concat(planned).map(w => w[1])) };
}

/** What a lane entry drawn from `a` to `b` leaves out: gaps in the spacecraft's pointing and in the arrays'. */
function gapNote(windows, arrays, [a, b]) {
  const missing = list => {
    const inside = list.filter(w => w[1] > a && w[0] < b), covered = inside.reduce((n, w) => n + Math.min(b, w[1]) - Math.max(a, w[0]), 0);
    const seconds = b - a - covered;
    const minutes = Math.max(1, Math.round(seconds / 60));
    return seconds < 1 ? '' : seconds < 5400 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${round(seconds / 3600, 1)} hours`;
  };
  const bus = missing(windows), wings = missing(arrays);
  return (bus ? ` Short gaps, ${bus} in all, are not drawn here; in one, the spacecraft is a position marker.` : '')
    + (wings ? ` Array pointing is missing for ${wings} of it; the arrays then sit in their rest pose, which Body Info names.` : '');
}

/** The arcs around one source piece, split where the center or the attitude model changes. */
function arcsFor(source, arrival, illustrativeFrom) {
  const cuts = [arrival, illustrativeFrom].filter(t => t > source.start && t <= source.end).sort((a, b) => a - b);
  const starts = [source.start, ...new Set(cuts)];
  return starts.map((start, i) => {
    const tour = start >= arrival, illustrative = start >= illustrativeFrom;
    const step = i === 0 && source.stepKm >= NOTABLE_STEP_KM ? ` · starts ${km(source.stepKm)} km from ${source.stepFrom}` : '';
    return {
      description: `${source.label}${step}${illustrative ? ' · attitude is illustrative, facing Europa' : ''}`,
      center: tour ? 'Jupiter' : 'Sun', startTime: start, endTime: i + 1 < starts.length ? nextAfter(starts[i + 1], -1) : source.end,
      trajectory: { type: 'Spice', target: '-159', center: tour ? 'JUPITER' : 'SUN' },
      ...(illustrative ? { rotationModel: ILLUSTRATIVE } : {}),
      trajectoryPlot: tour ? TOUR_TRAIL : CRUISE_TRAIL,
    };
  });
}

/** Where the radar antennas sit on an array (km, array frame), read from the spacecraft model. */
const REASON_MOUNTS = [['VHF inner', 0.0034, -0.00206], ['VHF outer', 0.00598, -0.00206], ['HF', 0.00884, -0.0021]];

function solarArray(side, audit, illustrativeFrom) {
  const frame = `EUROPAM_SA${side}X`;
  const trajectory = { type: 'FixedPoint', position: [0, 0, 0.00176] };
  const arc = (startTime, endTime, rotationModel) => ({ startTime, endTime, trajectoryFrame: { type: 'BodyFixed', body: SPACECRAFT }, trajectory, rotationModel });
  return {
    name: `Europa Clipper ${side}X solar array`, class: 'spacecraft', attached: true,
    description: 'Turns with NAIF array pointing where it exists, and sits in the frame kernel’s zero position through gaps in it. In the Jupiter tour the array angle is illustrative.',
    trajectoryFrame: { type: 'BodyFixed', body: SPACECRAFT },
    arcs: [
      arc(audit.start, nextAfter(illustrativeFrom, -1), { type: 'Spice', bodyFrame: frame, inertialFrame: 'J2000', fallbackFrame: 'EUROPAM_SA_BASE' }),
      arc(illustrativeFrom, audit.end, { type: 'Spice', bodyFrame: 'COSMOLABE_CLIPPER_ARRAYS', inertialFrame: 'J2000' }),
    ],
    geometry: { type: 'Mesh', source: `models/clipper-array-${side === '+' ? 'plus' : 'minus'}-x.gltf`, requireAttitude: true },
    label: { visible: false },
    trajectoryPlot: { visible: false },
    items: REASON_MOUNTS.map(([antenna, x, y]) => ({
      name: `REASON ${antenna} ${side}X`, class: 'instrument',
      description: `Radar antenna on the ${side}X solar array, which it turns with. The marker is the place where it is mounted. NAIF publishes no beam, only shapes for testing frames, so none is drawn.`,
      visible: false,
      center: `Europa Clipper ${side}X solar array`,
      trajectoryFrame: { type: 'BodyFixed', body: `Europa Clipper ${side}X solar array` },
      trajectory: { type: 'FixedPoint', position: [side === '+' ? x : -x, y, 0.00002] },
      geometry: { type: 'Point' },
      trajectoryPlot: { visible: false }, label: { color: [0.7, 0.9, 0.5] },
    })),
  };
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
  const listed = body => encounters.filter(e => e.body === body && e.listed);
  const europa = listed('Europa');
  visit(europa[0], 'First Europa flyby', 8_000);
  if (europa.length) {
    visit(europa.reduce((a, b) => b.altitudeKm < a.altitudeKm ? b : a), 'Closest Europa flyby', 8_000);
    add('Tour overview', 'Jupiter', 9_000_000, 60, 0, europa[Math.floor(europa.length / 2)].et);
  }
  for (const body of ['Ganymede', 'Callisto']) visit(listed(body)[0], `First ${body} flyby`, 12_000);
  return { out: out.sort((a, b) => a.time.localeCompare(b.time)), at };
}

const record = (id, name, kind, start, end, extra) => ({
  version: 1, id: `clipper:${id}`, name, kind, vehicle: SPACECRAFT, mission: MISSION,
  temporality: start === end ? 'instant' : 'interval', timeSystem: typeof start === 'number' ? 'ET' : 'UTC', start, end, ...extra,
});

function activities({ audit, encounters, at, aim, attitude, tour, utc }) {
  const authored = limitations => ({ source: NASA, version: '2026-12', authority: 'authored', timing: 'estimated', limitations });
  const flown = s => s.status === 'reconstructed' || s.status === 'navigation';
  const phase = (id, name, start, end, extra) => record(id, name, start === end ? 'other' : 'phase', start, end, { group: 'Mission phases', ...extra });
  const orbit = audit.insertion;
  const first = utc(nextAfter(audit.start, 1), 0).slice(11, 16);
  const inside = (windows, et) => windows.some(([a, b]) => et >= a && et <= b);
  const aimAt = et => {
    const kind = inside(aim.flown, et) ? 'Pointing comes from flown data.' : inside(aim.planned, et) ? 'Pointing is planned, not flown.' : null;
    if (!kind) return 'No pointing is published for this time.';
    return inside(aim.arrays, et) ? kind : `${kind} The solar arrays have none here and sit in their rest pose.`;
  };
  const lane = windows => union(windows.map(([a, b]) => [a, b + LANE_BRIDGE])).map(([a, b]) => [a, b - LANE_BRIDGE]);
  return [
    phase('launch', `Launch (positions start at ${first} UTC)`, '2024-10-14T16:06:00Z', '2024-10-14T16:06:00Z', { body: 'Earth',
      provenance: authored(`Reported liftoff. NAIF’s first position is at ${first} UTC, after separation, so there is no spacecraft to show at this moment.`) }),
    phase('first-position', 'First published position', audit.start, audit.start, { body: 'Earth', showInSummary: false,
      provenance: { source: audit.sources[0].file, version: audit.sources[0].solution ?? 'reference', authority: 'estimated', timing: 'exact', limitations: 'The start of the first trajectory file. Not a mission event.' } }),
    phase('cruise', 'Interplanetary cruise', audit.start, orbit, { body: 'Sun', showInSummary: false,
      provenance: authored('From the first published position to the planned arrival date.') }),
    phase('insertion', 'Jupiter orbit insertion (planned)', orbit, orbit, { body: 'Jupiter',
      provenance: { ...authored('Planned arrival date, published to the day. Not the burn time.'), uncertaintySeconds: 86400 } }),
    phase('tour', 'Jupiter tour (planned)', orbit, audit.end, { body: 'Jupiter', showInSummary: false,
      provenance: authored('From the planned arrival date to the last position in the reference trajectory. The tour has not been flown.') }),
    ...encounters.filter(e => e.listed).map(e => record(e.id.replace('clipper:', ''), flown(e) ? e.name : `${e.name} (planned)`, 'flyby', round(e.et, 3), round(e.et, 3), {
      body: e.body, target: e.body, group: 'Encounters',
      provenance: {
        source: e.file, version: 'scripts/europa-clipper-kernels.json', authority: 'estimated', timing: 'estimated',
        limitations: `${flown(e) ? '' : 'Planned trajectory, not flown. '}Computed closest approach, without light time: ${round(e.altitudeKm, e.altitudeKm < 100 ? 1 : 0)} km above the reference spheroid ` +
          `at ${round(e.speedKms, 1)} km/s. The kernel gives no navigation uncertainty. ` +
          (e.designation ? `The published tour design has ${e.designation} ${offset(e.publishedOffsetSeconds)}. ` : '') + aimAt(e.et),
      },
      ...(at.has(e.id) ? { references: { viewpoint: at.get(e.id) } } : {}),
    })),
    ...(audit.finish ? [phase('impact', 'Ganymede impact and end of the design (planned)', audit.end, audit.end, { body: 'Ganymede', target: 'Ganymede',
      provenance: { source: tour.url, version: tour.table, authority: 'authored', timing: 'estimated',
        limitations: `Planned disposal, not flown. The kernel ends ${round(audit.finish.altitudeKm, 1)} km above Ganymede’s reference spheroid.` } })] : []),
    ...audit.sources.flatMap((s, i) => [
      ...(s.stepKm >= NOTABLE_STEP_KM ? [record(`step:${i + 1}`, `Trajectory source change: position steps ${km(s.stepKm)} km`, 'other', s.start, s.start, {
        // Provenance, not a mission milestone: kept on its track, out of the summary (#344 Jan 2).
        body: 'Sun', group: 'Trajectory source', showInSummary: false,
        provenance: { source: s.file, version: s.solution ?? 'reference', authority: 'estimated', timing: 'exact',
          limitations: `${s.stepFrom} ends here and the next file does not start from the same state. The spacecraft does not move; the two solutions differ.` } })] : []),
      record(`source:${i + 1}`, s.label.replace(/^NAIF /, ''), 'other', s.start, s.end, {
        body: 'Sun', group: 'Trajectory source', showInSummary: false,
        provenance: { source: s.file, version: s.solution ?? 'reference', authority: 'estimated', timing: 'exact',
          limitations: 'Which NAIF file supplies the position over this span.' } }),
    ]),
    ...[['flown', 'Flown pointing'], ['planned', 'Planned pointing']].flatMap(([kind, name]) => lane(aim[kind]).map(([a, b], i) => record(`pointing:${kind}:${i + 1}`, name, 'other', a, b, {
      body: 'Sun', group: 'Pointing source', showInSummary: false,
      provenance: { source: attitude.outputs[kind].name, version: attitude.listed, authority: 'estimated', timing: 'exact',
        limitations: `Spacecraft and solar array pointing, reduced from NAIF’s files to within ${attitude.limits.busDegrees}° for the spacecraft. That is the error of the reduction, not of the pointing.${gapNote(aim[kind], aim.arrays, [a, b])}` } }))),
    ...(aim.end < audit.end ? [record('pointing:none', 'No published pointing', 'other', Math.max(aim.end, audit.start), audit.end, {
      body: 'Sun', group: 'Pointing source', showInSummary: false,
      provenance: { source: 'https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/ck/', version: attitude?.listed ?? audit.listed, authority: 'estimated', timing: 'exact',
        limitations: 'In the Jupiter tour the model faces Europa as an illustration, and instrument views are off.' } })] : []),
  ];
}

function offset(seconds) {
  const s = Math.abs(seconds);
  if (s < 1) return 'within a second of this time';
  return `${s < 120 ? `${round(s, 1)} seconds` : `${round(s / 60, 1)} minutes`} ${seconds > 0 ? 'earlier' : 'later'}`;
}

/**
 * A new catalog object with the measured parts replaced.
 * @param built  `audit`, `attitude` (report or null), `tour`
 */
export function applyAudit(catalog, { audit, attitude = null, tour = null }, utc) {
  const arrival = audit.arrival;
  const encounters = nameEncounters(audit.encounters);
  const views = viewpoints(encounters, audit.start, arrival, utc);
  const aim = pointing(audit, attitude);
  const illustrativeFrom = Math.max(arrival, aim.end > arrival ? nextAfter(aim.end, 1) : arrival);
  const opening = encounters.find(e => e.body === 'Europa' && e.listed);
  // The manifest is the only list of kernels, so base catalogs (which furnish their own) are dropped.
  // Place-name catalogs carry no kernels and stay, where they were: `check` compares the text (#290).
  const { spiceKernels: _kernels, items: _items, activities: _activities, ...head } = catalog;
  const places = (head.require ?? []).filter(path => path.startsWith('places/'));
  if (places.length) head.require = places;
  else delete head.require;
  return {
    ...head,
    ...(opening ? { defaultTime: utc(opening.et), defaultViewpoint: views.at.get(opening.id) } : {}),
    kernelStreaming: streamingBlock(JUPITER_ARRIVAL),
    items: [
      ...views.out,
      ...catalog.items.filter(i => !(i.type === 'Viewpoint' && i.time)).map(i => i.name !== SPACECRAFT ? i : {
        ...i, startTime: audit.start, endTime: audit.end, arcs: audit.sources.flatMap(s => arcsFor(s, arrival, illustrativeFrom)),
        trajectoryOverview: overview(audit),
        items: [...i.items.filter(x => !x.attached), ...['+', '-'].map(side => solarArray(side, audit, illustrativeFrom))],
      }),
    ],
    activities: activities({ audit, encounters, at: views.at, aim, attitude, tour, utc }),
  };
}

/** The compact record of a measurement that goes in docs/validation. */
export function auditReport(audit, { kernels, selection, tour, ephemerides }, utc) {
  const encounters = nameEncounters(audit.encounters);
  const count = body => encounters.filter(e => e.body === body && e.designation).length;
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
    ephemerides: ephemerides.map(b => ({
      body: b.name, against: b.against, files: b.files, samples: b.samples, maxPositionKm: Number(b.positionKm.toPrecision(3)), maxVelocityKmPerSecond: Number(b.velocityKms.toPrecision(3)),
      worstFile: b.worst, sourceChanges: b.steps.count, maxStepKm: Number(b.steps.positionKm.toPrecision(3)),
    })),
    publishedTour: tour ? {
      source: tour.url, table: tour.table, matched: { Europa: count('Europa'), Ganymede: count('Ganymede'), Callisto: count('Callisto') }, missing: audit.unmatchedFlybys,
      primeMissionEuropaFlybys: tour.primeMissionEuropaFlybys,
      ...(audit.finish ? { impactOffsetSeconds: round(audit.finish.publishedOffsetSeconds, 3), altitudeAtEndKm: round(audit.finish.altitudeKm, 2) } : {}),
    } : null,
    encounters: encounters.map(e => ({
      name: e.name, at: utc(e.et, 1), altitudeKm: round(e.altitudeKm, 1), speedKms: round(e.speedKms, 2), status: e.status,
      ...(e.designation ? { publishedOffsetSeconds: round(e.publishedOffsetSeconds, 2) } : {}), ...(e.listed ? {} : { inCatalog: false }),
    })),
  };
}
