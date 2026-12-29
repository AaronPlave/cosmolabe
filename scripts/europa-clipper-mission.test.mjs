import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings } from 'cspice-wasm';
import { parseMissionActivities } from '../packages/core/src/MissionActivity.ts';
import { TrajectoryCache } from '../packages/three/src/TrajectoryCache.ts';
import { sensorPointing } from '../packages/three/src/SensorFrustum.ts';
import { fetchScriptWith, PATHS, pinned } from './build-europa-clipper-mission.mjs';
import { catalogUniverse, trailError, worstPositionError } from './lib/clipper-universe.mjs';
import { ARRAYS, BUS, CLOCK } from './lib/clipper-attitude.mjs';
import { eagerStack } from './lib/clipper-streaming.mjs';
import { auditMission, compareEphemerides, etOfTdb, matchTour, nextAfter } from './lib/clipper-audit.mjs';
import { applyAudit, auditReport, JUPITER_ARRIVAL, TOUR_TRAIL } from './lib/clipper-catalog.mjs';
import { cutoffOf, describeSource, effectiveWindows, listingNames, listingRows, parseTrajectoryName, selectTextKernels, selectTrajectories, trajectoryCandidates } from './lib/clipper-navigation.mjs';
import { hermitePosition, missionOverview, overviewPieces, sampleOverview } from './lib/clipper-overview.mjs';
import { bufferReader, spkCoverage } from './lib/daf.mjs';

// File names in https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/spk/ as of 2026-11-23.
const listing = readFileSync(new URL('./fixtures/europa-clipper-spk-listing.txt', import.meta.url), 'utf8').trim().split('\n');

describe('Europa Clipper trajectory selection', () => {
  it('reads what a navigation file name states', () => {
    expect(parseTrajectoryName('trj_261001-261112-dco2611191008-cruise018-reconstruct-OD098-v1.bsp')).toMatchObject({
      kind: 'reconstructed', solution: 'OD098', begin: '2026-10-01T00:00:00Z', end: '2026-11-12T00:00:00Z',
      dataCutoff: '2026-11-19T10:08:00Z', alternative: false,
    });
    expect(parseTrajectoryName('trj_260401-261230-dco2607291439-EGATRG2-FINAL-OD089-v1-noburn.bsp').alternative).toBe(true);
    expect(parseTrajectoryName('trj_260808-261230-dco2610050829-EGACOLA180-FINAL-OD093-v1.bsp').alternative).toBe(true);
    expect(parseTrajectoryName('clipper_struct_v03.bsp')).toBeNull();
  });

  it('covers the mission with one reference, continuous reconstructions and the newest predictions', () => {
    const chosen = selectTrajectories(listing);
    expect(chosen[0].name).toBe('ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp');
    const rebuilt = chosen.filter(k => k.kind === 'reconstructed');
    // Load order puts every reconstruction above every prediction.
    expect(chosen.slice(-rebuilt.length)).toEqual(rebuilt);
    for (let i = 1; i < rebuilt.length; i++) expect(rebuilt[i].begin <= rebuilt[i - 1].end, rebuilt[i].name).toBe(true);
    expect(rebuilt[0].begin).toBe('2025-03-18T00:00:00Z');
    expect(rebuilt.at(-1).end).toBe('2026-11-12T00:00:00Z');

    const windows = effectiveWindows(chosen.map(k => ({ start: Date.parse(k.begin), end: Date.parse(k.end) })));
    const at = utc => chosen[windows.find(w => w.start <= Date.parse(utc) && Date.parse(utc) < w.end).source].solution ?? 'reference';
    expect(at('2024-10-15T00:00:00Z')).toBe('OD001');
    expect(at('2025-03-01T18:00:00Z')).toBe('OD055'); // Mars: fitted after the flyby
    expect(at('2026-06-01T00:00:00Z')).toBe('OD087');
    expect(at('2026-12-03T00:00:00Z')).toBe('OD097'); // Earth: the last targeting solution
    expect(at('2027-02-01T00:00:00Z')).toBe('OD095');
    expect(at('2031-03-06T00:00:00Z')).toBe('reference');
    for (let i = 1; i < windows.length; i++) expect(windows[i].start).toBe(windows[i - 1].end);
    // Nothing is loaded that no epoch uses.
    expect(new Set(windows.map(w => w.source)).size).toBe(chosen.length);
    expect(chosen.length).toBeLessThan(28);
  });

  it('does not depend on the order of the listing', () => {
    expect(selectTrajectories([...listing].reverse())).toEqual(selectTrajectories(listing));
  });

  it('takes the shorter claim when one solution was posted under two date ranges', () => {
    const od097 = selectTrajectories(listing).filter(k => k.solution === 'OD097');
    expect(od097.map(k => k.end)).toEqual(['2026-12-31T00:00:00Z']);
  });

  it('separates the fitted part of a navigation solution from its prediction', () => {
    const k = parseTrajectoryName('trj_260808-270306-dco2611042330-cruise020-predict-OD095-v1.bsp');
    expect(new Date(cutoffOf(k)).toISOString()).toBe('2026-11-04T23:30:00.000Z');
    expect(describeSource(k, false)).toMatchObject({ status: 'navigation' });
    expect(describeSource(k, true).label).toBe('NAIF OD095 · predicted from tracking data to 2026-11-04');
    expect(cutoffOf(parseTrajectoryName(listing.find(n => n.startsWith('ref_trj'))))).toBeNull();
  });

  it('leaves gaps uncovered', () => {
    expect(effectiveWindows([{ start: 0, end: 10 }, { start: 4, end: 6 }, { start: 12, end: 14 }])).toEqual([
      { source: 0, start: 0, end: 4 }, { source: 1, start: 4, end: 6 }, { source: 0, start: 6, end: 10 }, { source: 2, start: 12, end: 14 },
    ]);
  });

  it('fills a hole in the best solution with the next best one, not with the reference', () => {
    const ref = 'ref_trj_241014_340903_TEST_scpse.bsp';
    const older = 'trj_260101-260601-dco2512200000-cruise-predict-OD201-v1.bsp', newer = 'trj_260101-260601-dco2602010000-cruise-predict-OD202-v1.bsp';
    const names = [ref, older, newer];
    // By its name the newer file covers the same days, so names alone drop the older one.
    expect(selectTrajectories(names).map(k => k.solution)).toEqual([undefined, 'OD202']);
    const coverage = { [ref]: [[0, 1000]], [older]: [[100, 500]], [newer]: [[100, 300], [320, 499.5]] };
    expect(selectTrajectories(names, n => coverage[n]).map(k => k.solution)).toEqual([undefined, 'OD201', 'OD202']);
    expect(selectTrajectories(names, n => n === older ? [[100, 300]] : coverage[n]).map(k => k.solution)).toEqual([undefined, 'OD202']);
    expect(() => selectTrajectories(names, n => n === older ? undefined : coverage[n])).toThrow(/OD201.*not measured/);
  });

  it('takes the reference trajectory that reaches furthest', () => {
    const names = ['ref_trj_241014_340903_A_scpse.bsp', 'ref_trj_270101_350101_B_scpse.bsp'];
    const coverage = { [names[0]]: [[0, 900]], [names[1]]: [[100, 1000]] };
    expect(selectTrajectories(names, n => coverage[n]).map(k => k.name)).toEqual([names[1]]);
  });

  it('considers every candidate and never a trial delivery', () => {
    const candidates = trajectoryCandidates(listing);
    expect(candidates.length).toBeGreaterThan(selectTrajectories(listing).length);
    expect(candidates.some(k => k.alternative)).toBe(false);
  });

  it('takes the newest clock, frame and instrument kernels', () => {
    const rows = listingRows('<a href="europaclipper_00396.tsc">x</a>  2026-12-03 21:05   35K\n<a href="europaclipper_00023.tsc">x</a> 2024-12-10 18:35 5.0K\n');
    expect(rows).toEqual([{ name: 'europaclipper_00396.tsc', date: '2026-12-03 21:05' }, { name: 'europaclipper_00023.tsc', date: '2024-12-10 18:35' }]);
    expect(selectTextKernels({
      fk: ['clipper_v16.tf', 'clipper_v17.tf', 'clipper_dyn_v06.tf', 'clipper_stations_v01.tf'], sclk: rows.map(r => r.name),
      ik: ['clipper_eis_v06.ti', 'clipper_eis_v07.ti', 'clipper_ethemis_v07.ti', 'clipper_mise_v05.ti', 'clipper_uvs_v09.ti'],
    }).map(k => `${k.directory}/${k.name}`)).toEqual(['fk/clipper_v17.tf', 'fk/clipper_dyn_v06.tf', 'sclk/europaclipper_00396.tsc', 'ik/clipper_eis_v07.ti', 'ik/clipper_ethemis_v07.ti', 'ik/clipper_mise_v05.ti', 'ik/clipper_uvs_v09.ti']);
  });

  it('reads file names from an Apache listing', () => {
    expect(listingNames('<a href="?C=N">x</a><a href="a_v1.bsp">a</a><a href="a_v1.bsp.lbl">l</a><a href="zz/">z</a>')).toEqual(['a_v1.bsp']);
  });
});

describe('Europa Clipper kernel refresh', () => {
  const kernel = text => Buffer.concat([Buffer.from('DAF/SPK '), Buffer.from(text)]);
  const sha = async bytes => (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');

  it('never replaces a pin, with or without --pin', async () => {
    const old = kernel('old'), sha256 = await sha(old);
    expect(pinned({ name: 'a.bsp', sha256 }, old, true)).toBe(sha256);
    expect(pinned({ name: 'a.bsp', sha256: null }, old, true)).toBe(sha256);
    expect(() => pinned({ name: 'a.bsp', sha256: null }, old, false)).toThrow(/not pinned/);
    for (const pin of [false, true]) expect(() => pinned({ name: 'a.bsp', sha256 }, kernel('new'), pin)).toThrow(/is not the pinned/);
  });

  // The real script, with a curl that serves files from a folder. Like curl -w, it prints a status when asked.
  const fakeCurl = `#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; -w) status=1; shift;; http*) url="$1";; esac; shift; done
echo "$url" >> "$UPSTREAM/requests"
if [ -f "$UPSTREAM/$(basename "$url")" ]; then cp "$UPSTREAM/$(basename "$url")" "$out"; code=200; else code=404; fi
if [ -n "\${status:-}" ]; then printf %s "$code"; else [ "$code" = 200 ]; fi
`;
  const fetchTree = outputs => {
    const root = mkdtempSync(join(tmpdir(), 'clipper-')), bin = join(root, 'bin'), upstream = join(root, 'upstream');
    const file = (path, value) => { mkdirSync(resolve(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), JSON.stringify(value)); };
    for (const d of [bin, upstream, join(root, 'scripts')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, 'curl'), fakeCurl, { mode: 0o755 });
    file('scripts/data-hosting/datasets.json', { datasets: { 'streamed-kernels/europa-clipper': { build: 'B1' } } });
    file('docs/validation/europa-clipper/attitude.json', { outputs });
    const script = readFileSync(PATHS.fetch, 'utf8'), path = join(root, 'scripts/fetch.sh');
    const run = list => { writeFileSync(path, fetchScriptWith(script, list)); return spawnSync('bash', [path], { env: { ...process.env, DATA_BASE_URL: 'https://data.example.org/', PATH: `${bin}:${process.env.PATH}`, UPSTREAM: upstream }, encoding: 'utf8' }); };
    return { upstream, dest: join(root, 'apps/viewer/test-catalogs/kernels/europa-clipper'), run };
  };

  it('fetches a renamed reference trajectory instead of reusing the old file, and rejects wrong bytes', async () => {
    const { upstream, dest, run } = fetchTree({});
    const old = 'ref_trj_241014_340903_V7_scpse.bsp', renamed = 'ref_trj_241014_350101_V8_scpse.bsp';
    writeFileSync(join(upstream, old), kernel('V7'));
    writeFileSync(join(upstream, renamed), kernel('V8'));
    expect(run([{ name: old, sha256: await sha(kernel('V7')) }]).status).toBe(0);
    expect(run([{ name: renamed, sha256: null }]).status).toBe(0);
    expect(readFileSync(join(dest, renamed), 'latin1')).toBe('DAF/SPK V8');
    // A cached file that is not the pinned one stops the run.
    const stale = run([{ name: renamed, sha256: await sha(kernel('V9')) }]);
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toMatch(/does not match its pinned SHA-256/);
    // So does a download that is not a kernel, and nothing is left behind.
    writeFileSync(join(upstream, 'trj_x.bsp'), '<html>moved</html>');
    expect(run([{ name: 'trj_x.bsp', sha256: null }]).status).not.toBe(0);
    expect(spawnSync('ls', [dest], { encoding: 'utf8' }).stdout).not.toContain('trj_x');
  });

  it('gets the reduced pointing from the pinned hosted build, and checks it', async () => {
    const ck = Buffer.from('DAF/CK  pointing'), name = 'clipper-attitude-flown.bc', spk = { name: 'ref_trj_a.bsp', sha256: null };
    const { upstream, dest, run } = fetchTree({ flown: { name, sha256: await sha(ck) } });
    const listed = () => spawnSync('ls', [dest], { encoding: 'utf8' }).stdout.trim().split('\n');
    writeFileSync(join(upstream, spk.name), kernel('V7'));
    // Not published yet: the positions still arrive, and the message says what is missing.
    const early = run([spk]);
    expect(early.status).toBe(0);
    expect(early.stderr).toContain(`[missing] ${name} is not in the pinned hosted build: https://data.example.org/streamed-kernels/europa-clipper/B1/objects/${name}.gz`);
    expect(listed()).toEqual([spk.name]);
    // Another build's file, or an error page, is refused and not kept.
    for (const wrong of [gzipSync('DAF/CK  other'), '<html>']) {
      writeFileSync(join(upstream, `${name}.gz`), wrong);
      expect(run([spk]).status).not.toBe(0);
      expect(listed()).toEqual([spk.name]);
    }
    writeFileSync(join(upstream, `${name}.gz`), gzipSync(ck));
    expect(run([spk]).status).toBe(0);
    expect(readFileSync(join(dest, name)).equals(ck)).toBe(true);
    expect(run([spk]).stdout).toContain(`[skip] ${name}`);
  });
});

describe('Europa Clipper published tour', () => {
  const tour = JSON.parse(readFileSync(PATHS.tour, 'utf8'));
  const ids = Object.keys(tour.encounters);

  it('holds the flybys of the published table, in time order', () => {
    const of = letter => ids.filter(id => id[0] === letter);
    expect([of('E').length, of('G').length, of('C').length]).toEqual([53, 8, 9]);
    expect(tour.primeMissionEuropaFlybys).toBe(49);
    expect(of('E')).toEqual(Array.from({ length: 53 }, (_, i) => `E${String(i + 1).padStart(2, '0')}`));
    const times = ids.map(id => etOfTdb(tour.encounters[id]));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(etOfTdb('2000-01-01T12:00:00.000')).toBe(0);
  });

  it('names an approach only when exactly one is near the published time', () => {
    const e01 = etOfTdb(tour.encounters.E01), only = { encounters: { E01: tour.encounters.E01, E02: tour.encounters.E02 } };
    const { encounters, missing } = matchTour([{ body: 'Europa', et: e01 + 0.4 }, { body: 'Ganymede', et: e01 }, { body: 'Europa', et: e01 + 90_000 }], only);
    expect(encounters.map(e => e.designation)).toEqual(['E01', undefined, undefined]);
    expect(encounters[0].publishedOffsetSeconds).toBeCloseTo(0.4, 6);
    expect(missing).toEqual(['E02']);
    expect(matchTour([{ body: 'Europa', et: e01 - 5 }, { body: 'Europa', et: e01 + 5 }], only).missing).toEqual(['E01', 'E02']);
  });
});

/**
 * A made-up mission with known answers: a straight pass by a fixed Europa in a
 * reference file, and a navigation solution that overrides part of it 3 km away.
 */
describe('Europa Clipper kernel measurement', () => {
  const kernelsDir = new URL('../apps/viewer/test-catalogs/kernels/', import.meta.url);
  const PASS = '2031-03-06T12:00:00', IMPACT = 1700, SPEED = 4, OFFSET = 3, FAR = 2000;
  const text = JSON.parse(readFileSync(PATHS.selection, 'utf8')).text;
  let audit, catalog, kernels, utc, spice, jupiter, europa, attitude, tour, pointing, ephemerides;

  beforeAll(async () => {
    const writer = await createSpiceBindings();
    spice = await createSpiceBindings();
    for (const name of ['naif0012.tls', 'pck00011.tpc', ...text.map(k => `europa-clipper/${k.name}`)]) for (const s of [writer, spice]) s.furnsh(name.split('/').at(-1), readFileSync(new URL(name, kernelsDir)));
    const t = s => spice.str2et(s);
    const pass = t(PASS);
    const line = (body, center, name, from, to, position, velocity) => {
      const et = Float64Array.from({ length: 9 }, (_, i) => from + (to - from) * i / 8);
      const states = new Float64Array(54);
      et.forEach((e, i) => states.set([...position.map((p, k) => p + velocity[k] * (e - pass)), ...velocity], i * 6));
      writer.writeSpkType13(name, body, center, 'J2000', 'SYNTHETIC', 3, et, states);
      return writer.readKernelBytes(name);
    };
    const all = [t('2029-01-01'), t('2032-01-01')];
    // Jupiter and Europa held still, then the spacecraft passing Europa.
    jupiter = line(599, 10, 'jupiter.bsp', ...all, [7.8e8, 0, 0], [0, 0, 0]);
    europa = line(502, 599, 'europa.bsp', ...all, [671_000, 0, 0], [0, 0, 0]);
    spice.furnsh('jupiter.bsp', jupiter);
    spice.furnsh('europa.bsp', europa);
    const track = z => [[0, 0, z], [0, SPEED, 0]];
    const files = [
      ['ref_trj_290101_320101_TEST_scpse.bsp', all, IMPACT],
      ['trj_300601-300901-dco3005010000-cruise-predict-OD199-v1.bsp', [t('2030-06-01'), t('2030-09-01')], IMPACT + FAR],
      ['trj_310101-310601-dco3102010000-cruise-predict-OD200-v1.bsp', [t('2031-01-01'), t('2031-06-01')], IMPACT + OFFSET],
    ];
    kernels = files.map(([name, span, z]) => ({ ...parseTrajectoryName(name), local: name, bytes: Buffer.from(line(-159, 502, name, ...span, ...track(z))) }));
    for (const k of kernels) { k.size = k.bytes.length; spice.furnsh(k.local, k.bytes); }
    tour = { url: 'https://example.org/tour', table: 'Table 1', primeMissionEuropaFlybys: 1, impact: { body: 'Ganymede', tdb: '2034-09-03T00:00:00.000' },
      encounters: { E01: new Date(Date.UTC(2000, 0, 1, 12) + (pass - 20) * 1000).toISOString().slice(0, 23) } };
    audit = auditMission(spice, new Map(kernels.map(k => [k.local, k])), { arrival: JUPITER_ARRIVAL, tour, bodies: [{ name: 'Europa', id: 502, surface: 502, within: 10_000 }] });
    utc = (et, digits = 0) => `${spice.et2utc(et, 'ISOC', digits)}Z`;

    // Pointing: flown and then planned, both structures, ending two months into the Jupiter arcs.
    const span = { flown: [t('2029-01-01'), t('2029-07-01')], planned: [t('2029-07-01'), t('2030-05-01')] };
    pointing = [];
    const outputs = {};
    for (const kind of ['planned', 'flown']) for (const [i, inst] of [BUS, ...ARRAYS].entries()) {
      const name = `${kind}${inst}.bc`, half = kind === 'flown' ? 0.4 : 0.7;
      const ticks = Float64Array.from(span[kind], et => writer.sce2c(CLOCK, et));
      const q = i ? [1, 0, 0, 0] : [Math.cos(half), 0, 0, Math.sin(half)];
      writer.writeCk03(name, inst, i ? 'EUROPAM_SA_BASE' : 'J2000', 'SYNTHETIC', ticks, Float64Array.from([...q, ...q]), null, ticks.slice(0, 1));
      pointing.push([name, Buffer.from(writer.readKernelBytes(name))]);
      outputs[kind] = { name: `clipper-attitude-${kind}.bc`, bytes: 1000 };
    }
    attitude = { listed: '2026-12-22', limits: { busDegrees: 0.005 }, outputs, coverage: Object.fromEntries(Object.entries(span).map(([k, w]) => [k, Object.fromEntries(['bus', 'array +X', 'array -X'].map(part => [part, { windows: [w] }]))])) };

    catalog = applyAudit(JSON.parse(readFileSync(PATHS.catalog, 'utf8')), { audit, attitude, tour }, utc);
    ephemerides = [{ name: 'Europa', against: kernels[0].name, files: 2, samples: 9, positionKm: 1e-6, velocityKms: 1e-9, worst: kernels[1].name, steps: { count: 0, positionKm: 0 } }];
  });

  const universe = () => catalogUniverse(catalog, [['jupiter.bsp', jupiter], ['europa.bsp', europa], ...kernels.map(k => [k.local, k.bytes]), ...pointing]);

  it('finds which file SPICE uses, split at the data cutoff', () => {
    expect(audit.sources.map(s => [s.solution, s.status])).toEqual([
      [null, 'planned'], ['OD199', 'predicted'], [null, 'planned'], ['OD200', 'navigation'], ['OD200', 'predicted'], [null, 'planned']]);
    // Touching pieces never share an epoch, and none is lost between them.
    for (let i = 1; i < audit.sources.length; i++) expect(audit.sources[i].start).toBe(nextAfter(audit.sources[i - 1].end, 1));
    const height = { OD199: IMPACT + FAR, OD200: IMPACT + OFFSET, null: IMPACT };
    for (const s of audit.sources) for (const et of [s.start, s.end]) expect(spice.spkpos('-159', et, 'J2000', 'NONE', '502').position.z).toBeCloseTo(height[s.solution], 6);
  });

  it('reads the same coverage from the file header as CSPICE does', async () => {
    for (const k of kernels) expect(await spkCoverage(bufferReader(k.bytes), -159)).toEqual(spice.spkCoverage(k.local, -159));
  });

  it('measures the step at each handoff', () => {
    expect(audit.handoffs.map(h => Math.round(h.positionKm))).toEqual([FAR, FAR, OFFSET, OFFSET]);
    for (const h of audit.handoffs) expect(h.velocityKms).toBeLessThan(1e-9);
    expect(audit.sources.map(s => Math.round(s.stepKm ?? 0))).toEqual([0, FAR, FAR, OFFSET, 0, OFFSET]);
  });

  it('finds the one close approach, with its altitude over Europa and its published name', () => {
    expect(audit.encounters).toHaveLength(1);
    const [e] = audit.encounters;
    expect(Math.abs(e.et - spice.str2et(PASS))).toBeLessThan(0.05);
    expect(e.rangeKm).toBeCloseTo(IMPACT + OFFSET, 3);
    expect(e.altitudeKm).toBeGreaterThan(IMPACT + OFFSET - 1563);
    expect(e.altitudeKm).toBeLessThan(IMPACT + OFFSET - 1559);
    expect(e.speedKms).toBeCloseTo(SPEED, 6);
    expect(e).toMatchObject({ status: 'predicted', designation: 'E01' });
    expect(e.publishedOffsetSeconds).toBeCloseTo(20, 1);
    expect(audit.finish).toBeNull();
  });

  it('writes arcs, activities and viewpoints that agree with the measurement', () => {
    const craft = catalog.items.find(i => i.name === 'Europa Clipper');
    expect([craft.startTime, craft.endTime]).toEqual([audit.start, audit.end]);
    expect(craft.arcs[0].center).toBe('Sun');
    expect(craft.arcs.slice(1).every(a => a.center === 'Jupiter')).toBe(true);
    expect(craft.arcs[1].startTime).toBe(spice.str2et(JUPITER_ARRIVAL));
    for (let i = 1; i < craft.arcs.length; i++) expect(craft.arcs[i].startTime).toBe(nextAfter(craft.arcs[i - 1].endTime, 1));
    const end = attitude.coverage.planned.bus.windows[0][1];
    for (const arc of craft.arcs) {
      expect(!!arc.rotationModel).toBe(arc.startTime > end);
      expect(/attitude is illustrative/.test(arc.description)).toBe(arc.startTime > end);
    }
    expect(craft.arcs.filter(a => /starts 2,000 km from/.test(a.description))).toHaveLength(2);

    const records = parseMissionActivities(catalog.activities, s => spice.str2et(s.replace('Z', '')));
    const flyby = records.find(a => a.kind === 'flyby');
    expect(flyby).toMatchObject({ id: 'clipper:e01', name: 'Europa flyby E01 (planned)' });
    expect(flyby.provenance).toMatchObject({ authority: 'estimated', timing: 'estimated' });
    expect(flyby.provenance.uncertaintySeconds).toBeUndefined();
    expect(flyby.provenance.limitations).toMatch(/has E01 20 seconds earlier.*No pointing is published/);
    const view = catalog.items.find(i => i.name === flyby.references.viewpoint);
    expect(view.time).toBe('2031-03-06T12:00:00Z');
    // The scene opens at the flyby, not hours before it.
    expect([catalog.defaultTime, catalog.defaultViewpoint]).toEqual([view.time, view.name]);
    expect(records.filter(a => a.name.startsWith('Trajectory source change')).map(a => a.name)).toEqual(Array(2).fill('Trajectory source change: position steps 2,000 km'));
    expect(records.filter(a => a.group === 'Pointing source').map(a => a.name)).toEqual(['Flown pointing', 'Planned pointing', 'No published pointing']);
    // Nothing on the timeline reaches past the kernels except the launch itself.
    for (const a of catalog.activities.filter(a => a.timeSystem === 'ET')) { expect(a.start).toBeGreaterThanOrEqual(audit.start); expect(a.end).toBeLessThanOrEqual(audit.end); }
    expect(catalog.activities.find(a => a.id === 'clipper:tour').end).toBe(audit.end);
    expect(records.find(a => a.id === 'clipper:launch').name).toMatch(/^Launch \(positions start at \d\d:\d\d UTC\)$/);
  });

  it('loads kernels by time, and lists no other way to load them', () => {
    expect(catalog.kernelStreaming).toMatchObject({ manifest: 'europa-clipper.kernels.json', attitude: { framePrefixes: ['EUROPAM_', 'COSMOLABE_CLIPPER'] } });
    expect(catalog.spiceKernels).toBeUndefined();
    for (const path of catalog.require) expect(path).toMatch(/^places\//);
    // Attitude is only waited for on bodies the scene has, and the trail windows cover the trails.
    const names = catalog.items.flatMap(i => [i.name, ...(i.items ?? []).map(x => x.name)]);
    for (const name of catalog.kernelStreaming.attitude.bodies) expect(names).toContain(name);
    const [cruise, moons] = catalog.kernelStreaming.trajectoryWindows;
    expect([cruise.until, cruise.before, moons.before, moons.after]).toEqual([`${JUPITER_ARRIVAL}Z`, '1y', TOUR_TRAIL.duration, TOUR_TRAIL.lead]);
  });

  it('keeps the precedence of the full stack in its furnish order', () => {
    const names = eagerStack({ text, trajectories: kernels, attitude }).map(k => k.name);
    expect(names.slice(0, 3)).toEqual(['naif0012.tls', 'pck00011.tpc', 'de440s.bsp']);
    expect(names.slice(3, 3 + text.length)).toEqual(text.map(k => k.name));
    expect(names.slice(-5)).toEqual([...kernels.map(k => k.name), 'clipper-attitude-planned.bc', 'clipper-attitude-flown.bc']);
    expect(new Set(names).size).toBe(names.length);
  });

  it('places the spacecraft where CSPICE does across sources and centers', async () => {
    const epochs = audit.sources.flatMap(s => [s.start, (s.start + s.end) / 2, s.end]);
    const arrival = spice.str2et(JUPITER_ARRIVAL);
    expect(worstPositionError(await universe(), spice, 'Europa', 502, [...epochs, nextAfter(arrival, -1), arrival])).toBeLessThan(1e-3);
  });

  it('turns the spacecraft and its arrays with real pointing, and points the instrument side at Europa without it', async () => {
    const scene = await universe();
    const matrix = (name, et) => {
      const [w, x, y, z] = scene.getBody(name).rotation.rotationAt(et);
      return [[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]];
    };
    const same = (a, b) => a.flat().forEach((v, i) => expect(v).toBeCloseTo(b.flat()[i], 9));
    const full = await createSpiceBindings();
    for (const [n, b] of [...['naif0012.tls', ...text.map(k => `europa-clipper/${k.name}`)].map(n => [n.split('/').at(-1), readFileSync(new URL(n, kernelsDir))]), ...pointing]) full.furnsh(n, b);
    for (const when of ['2029-03-01', '2029-12-01', '2030-04-01']) {
      const et = spice.str2et(when);
      for (const [name, frame] of [['Europa Clipper', 'EUROPAM_SPACECRAFT'], ['Europa Clipper +X solar array', 'EUROPAM_SA+X'], ['Europa Clipper -X solar array', 'EUROPAM_SA-X']]) {
        const m = full.pxform('J2000', frame, et);
        same(matrix(name, et), [m.slice(0, 3), m.slice(3, 6), m.slice(6, 9)]);
      }
    }
    const et = spice.str2et(PASS), { x, y, z } = spice.spkpos('502', et, 'J2000', 'NONE', '-159').position, r = Math.hypot(x, y, z);
    const bus = matrix('Europa Clipper', et), array = matrix('Europa Clipper +X solar array', et);
    same([bus[1]], [[x / r, y / r, z / r]]);
    // The antenna edge (-Y) of the arrays faces Europa as well.
    same([array[1]], [bus[1].map(v => -v)]);
  });

  it('says so where an array has no pointing and sits in its rest pose', async () => {
    // Everything but the pointing of the -X array.
    const scene = await catalogUniverse(catalog, [['jupiter.bsp', jupiter], ['europa.bsp', europa], ...kernels.map(k => [k.local, k.bytes]), ...pointing.filter(([name]) => !name.includes(String(ARRAYS[1])))]);
    const attitudeOf = (name, when) => scene.stateAvailability(name, spice.str2et(when)).attitude;
    expect(attitudeOf('Europa Clipper +X solar array', '2029-03-01')).toMatchObject({ available: true });
    expect(attitudeOf('Europa Clipper +X solar array', '2029-03-01').fallbackFrame).toBeUndefined();
    expect(attitudeOf('Europa Clipper -X solar array', '2029-03-01')).toMatchObject({ available: true, fallbackFrame: 'EUROPAM_SA_BASE' });
  });

  /** Every instrument the catalog lists, arrays' antennas included. */
  const instruments = JSON.parse(readFileSync(PATHS.catalog, 'utf8')).items.find(i => i.name === 'Europa Clipper').items
    .flatMap(i => i.class === 'instrument' ? [i] : i.items ?? []);
  const cones = instruments.filter(i => i.geometry.type === 'Sensor');

  it('points an instrument only where SPICE can', async () => {
    const scene = await universe();
    const working = (when) => cones.filter(({ name, geometry: g }) => {
      const spiceFovFrame = g.spiceFrame ?? scene.spiceInstance.getfov(g.spiceId, 100).frame;
      const p = sensorPointing(scene, { body: scene.getBody(name), mounting: undefined, mountingError: undefined, spiceFovFrame, spiceInertialFrame: 'J2000' }, spice.str2et(when), scene.spiceInstance);
      expect(p.from).toBe('spice');
      return !p.unavailable;
    }).map(i => i.name);
    // NAC and MISE have moving parts with no published angles, so they never point. The rest do, flown and planned.
    const fixed = cones.map(i => i.name).filter(n => !['EIS NAC', 'MISE'].includes(n));
    expect(fixed).toHaveLength(9);
    for (const when of ['2029-03-01', '2029-12-01', '2030-04-01']) expect(working(when), when).toEqual(fixed);
    for (const when of ['2030-06-01', PASS]) expect(working(when), when).toEqual([]);
  });

  it('lists all nine instruments, each looking the way NAIF mounts it', async () => {
    const families = ['EIS', 'E-THEMIS', 'MISE', 'UVS', 'SUDA', 'PIMS', 'MASPEX', 'ECM', 'REASON'];
    expect([...new Set(instruments.map(i => i.name.split(' ')[0]))].sort()).toEqual([...families].sort());
    for (const i of instruments) expect(i.description, i.name).toMatch(/\.$/);
    // A mount traces a line around the spacecraft as it turns. Two dozen of them hide it.
    for (const i of instruments) expect(i.trajectoryPlot, i.name).toEqual({ visible: false });
    const scene = await universe(), s = scene.spiceInstance;
    // Boresights in the spacecraft frame: +Y faces Europa at a flyby and +Z leads.
    const look = (name) => {
      const g = cones.find(i => i.name === name).geometry;
      const fov = g.spiceId && s.getfov(g.spiceId, 100);
      const m = s.pxform(g.spiceFrame ?? fov.frame, 'EUROPAM_SPACECRAFT', spice.str2et('2029-03-01')), b = fov ? fov.boresight : [0, 0, 1];
      return [0, 3, 6].map(r => m[r] * b[0] + m[r + 1] * b[1] + m[r + 2] * b[2]);
    };
    const tilt = 40 * Math.PI / 180;
    for (const [name, want] of [['EIS WAC', [0, 1, 0]], ['E-THEMIS', [0, 1, 0]], ['UVS airglow port', [0, 1, 0]], ['UVS solar port', [0, Math.cos(tilt), Math.sin(tilt)]],
      ['SUDA', [0, 0, 1]], ['PIMS ram cup', [0, 0, 1]], ['PIMS anti-ram cup', [0, 0, -1]], ['PIMS nadir cup', [0, 1, 0]], ['PIMS anti-nadir cup', [0, -1, 0]]]) {
      const got = look(name);
      expect(Math.acos(got.reduce((t, v, i) => t + v * want[i], 0)) * 180 / Math.PI, name).toBeLessThan(1);
    }
  });

  it('has Europa-UVS as its instrument kernel draws it', async () => {
    const s = (await universe()).spiceInstance;
    const across = (id, axis) => {
      const a = s.getfov(id, 100).bounds.map(b => Math.atan2(b[axis], b[0]) * 180 / Math.PI);
      return Math.max(...a) - Math.min(...a);
    };
    expect(s.getfov(-159300, 100)).toMatchObject({ shape: 'POLYGON', frame: 'EUROPAM_UVS_AP' });
    expect(s.getfov(-159301, 100)).toMatchObject({ shape: 'POLYGON', frame: 'EUROPAM_UVS_SP' });
    expect([across(-159300, 2), across(-159300, 1)].map(v => +v.toFixed(1))).toEqual([7.5, 0.2]);
    expect([across(-159301, 2), across(-159301, 1)].map(v => +v.toFixed(1))).toEqual([1.3, 0.2]);
  });

  it('carries the radar antennas round with their array', async () => {
    const scene = await universe(), s = scene.spiceInstance;
    const turn = (m, v) => [0, 3, 6].map(r => m[r] * v[0] + m[r + 1] * v[1] + m[r + 2] * v[2]);
    const inBus = (name, et) => {
      const a = scene.absolutePositionOf(name, et), b = scene.absolutePositionOf('Europa Clipper', et);
      return turn(s.pxform('ECLIPJ2000', 'EUROPAM_SPACECRAFT', et), a.map((v, i) => (v - b[i]) * 1000));
    };
    const antennas = instruments.filter(i => i.name.startsWith('REASON'));
    expect(antennas).toHaveLength(6);
    for (const { name, trajectory } of antennas) for (const when of ['2029-03-01', '2029-12-01', '2030-04-01']) {
      const et = spice.str2et(when), got = inBus(name, et);
      const mount = turn(s.pxform(`EUROPAM_SA${name.slice(-2)}`, 'EUROPAM_SPACECRAFT', et), trajectory.position.map(v => v * 1000));
      [mount[0], mount[1], mount[2] + 1.76].forEach((v, i) => expect(got[i], `${name} ${when}`).toBeCloseTo(v, 2));
    }
  });

  it('draws trails that keep the shape of a close approach', () => {
    // A tight hyperbola in a decade-long window, sampled as the viewer samples a trail.
    const pass = spice.str2et(PASS), GM = 3202.7;
    const rp = 1586, v = 4.4, e = 1 + rp * v * v / GM, a = rp / (e - 1), n = Math.sqrt(GM / a ** 3);
    const at = et => {
      const M = n * (et - pass);
      let H = Math.asinh(M / e);
      for (let i = 0; i < 50; i++) H -= (e * Math.sinh(H) - H - M) / (e * Math.cosh(H) - 1);
      return [a * (e - Math.cosh(H)), a * Math.sqrt(e * e - 1) * Math.sinh(H), 0];
    };
    const cache = TrajectoryCache.build(at, pass - 45 * 86400, pass + 15 * 86400, { maxPoints: 100_000 });
    const worst = trailError(cache, at, pass - 3 * 3600, pass + 3 * 3600);
    expect(worst).toBeGreaterThan(0);
    expect(worst).toBeLessThan(10);
  });

  it('samples the tour trail finely enough to stay on every flyby', () => {
    // Resonant 21-day orbits about Jupiter with a moon's pull (1.25e-3 km/s²) at each perijove.
    const GM = 1.26686534e8, P = 21.31 * 86400, a = Math.cbrt(GM * (P / (2 * Math.PI)) ** 2), rp = 660_000, e = 1 - rp / a;
    const at = t => {
      const s = t - P * Math.round(t / P), M = 2 * Math.PI * s / P;
      let E = M + e * Math.sin(M);
      for (let i = 0; i < 20; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
      return [a * (Math.cos(E) - e), a * Math.sqrt(1 - e * e) * Math.sin(E), 800 / Math.sqrt(1 + (s / 800) ** 2)];
    };
    // Baked around the clock, as the viewer does for streamed kernels: the trail, its lead and a margin.
    const worst = settings => Math.max(...[1, 20, 40, 70].map(k => trailError(TrajectoryCache.build(at, k * P - 51 * 86400, k * P + 21 * 86400, { maxPoints: 100_000, ...settings }), at, k * P - 1800, k * P + 1800, 20)));
    const chosen = worst({ deviationThreshold: TOUR_TRAIL.cacheToleranceKm, maxDeviationKm: TOUR_TRAIL.cacheMaxDeviationKm });
    expect(chosen).toBeLessThan(5);
    expect(chosen).toBeLessThan(worst({})); // the default sampling
  });

  it('samples the overview within its tolerance', () => {
    const records = sampleOverview(spice, -159, 502, audit.start, audit.end, 50, 5 * 86400);
    expect([records[0].et, records.at(-1).et]).toEqual([audit.start, audit.end]);
    for (let i = 1; i < records.length; i++) {
      const [a, b] = [records[i - 1], records[i]], et = (a.et + b.et) / 2, p = spice.spkpos('-159', et, 'J2000', 'NONE', '502').position;
      if (b.et - a.et > 120) expect(Math.hypot(...hermitePosition(a, b, et).map((x, k) => x - [p.x, p.y, p.z][k]))).toBeLessThan(50);
    }
  });

  it('draws no overview across a step between solutions', () => {
    const steps = audit.sources.filter(s => s.stepKm >= 1000).map(s => s.start);
    expect(steps).toHaveLength(2);
    const pieces = overviewPieces(audit, 1000);
    expect(pieces.map(p => p.file)).toEqual(['cruise.xyzv', 'tour.xyzv', 'tour-2.xyzv', 'tour-3.xyzv']);
    // Every step is a boundary, and each piece ends on the last instant of its own solution.
    expect(pieces.filter(p => steps.includes(p.start)).map(p => pieces[pieces.indexOf(p) - 1].end)).toEqual(steps.map(s => nextAfter(s, -1)));
    const files = missionOverview(spice, '-159', audit, 1000);
    const height = text => text.trim().split('\n').filter(l => !l.startsWith('#')).map(l => Number(l.split(' ')[3]));
    // The made-up solutions differ only in height, so a joined line would show heights in between.
    expect(pieces.map(p => [...new Set(height(files[p.file]))])).toEqual([[IMPACT], [IMPACT], [IMPACT + FAR], [IMPACT, IMPACT + OFFSET]]);
    // A larger limit joins them, so the split comes from the limit and not from the sampler.
    expect(overviewPieces(audit, 1e9).map(p => p.file)).toEqual(['cruise.xyzv', 'tour.xyzv']);
    const drawn = catalog.items.find(i => i.name === 'Europa Clipper').trajectoryOverview.segments;
    expect(drawn.map(s => [s.center, s.trajectory.source.split('/').at(-1)])).toEqual(pieces.map(p => [p.tour ? 'Jupiter' : 'Sun', p.file]));
  });

  it('states pointing at an event from the exact windows, not from what the lane draws', () => {
    const [{ et }] = audit.encounters, day = 86400;
    const at = (bus, minus = bus) => {
      const planned = { bus: { windows: bus }, 'array +X': { windows: bus }, 'array -X': { windows: minus } };
      const { activities } = applyAudit(catalog, { audit, attitude: { ...attitude, coverage: { ...attitude.coverage, planned } }, tour }, utc);
      const lanes = activities.filter(a => a.name === 'Planned pointing');
      return { flyby: activities.find(a => a.kind === 'flyby').provenance.limitations, lanes: lanes.length, lane: lanes[0].provenance.limitations };
    };
    const whole = at([[et - day, et + day]]);
    expect(whole).toMatchObject({ lanes: 1, flyby: expect.stringMatching(/Pointing is planned, not flown\.$/) });
    expect(whole.lane).not.toMatch(/gap|missing/);
    // Six minutes without pointing around the flyby: one lane entry, and no claim of pointing at the flyby.
    const gap = [[et - day, et - 180], [et + 180, et + day]];
    expect(at(gap)).toMatchObject({ lanes: 1, flyby: expect.stringMatching(/No pointing is published for this time\.$/), lane: expect.stringMatching(/Short gaps, 6 minutes in all.*Array pointing is missing for 6 minutes/) });
    // One array without pointing is not hidden by the other.
    expect(at([[et - day, et + day]], gap)).toMatchObject({ lanes: 1, flyby: expect.stringMatching(/planned, not flown\. The solar arrays have none here/), lane: expect.not.stringMatching(/Short gaps/) });
  });

  it('is stable when it is applied to its own output', () => {
    const built = { audit, attitude, tour };
    expect(applyAudit(catalog, built, utc)).toEqual(catalog);
    const report = auditReport(audit, { kernels, selection: { source: 'test', listed: null }, tour, ephemerides }, utc);
    expect(report.encounters[0]).toMatchObject({ name: 'Europa flyby E01', status: 'predicted', publishedOffsetSeconds: 20 });
    expect(report.publishedTour).toMatchObject({ matched: { Europa: 1, Ganymede: 0, Callisto: 0 }, missing: [] });
  });

  it('keeps the place names and their position in the file, and drops base catalogs (#290)', () => {
    const committed = JSON.parse(readFileSync(PATHS.catalog, 'utf8'));
    expect(committed.require).toEqual(['europa', 'ganymede', 'callisto', 'io'].map(b => `places/${b}.json`));
    const built = { audit, attitude, tour };
    const rebuilt = applyAudit(committed, built, utc);
    expect(rebuilt.require).toEqual(committed.require);
    expect(rebuilt.defaultGeographicNames).toEqual(['Europa']);
    // The build writes, and `check` compares, the text: key order counts.
    expect(Object.keys(rebuilt)).toEqual(Object.keys(committed));
    expect(applyAudit({ ...committed, require: ['base/naif.json', ...committed.require] }, built, utc).require).toEqual(committed.require);
    expect(applyAudit({ ...committed, require: ['base/naif.json'] }, built, utc)).not.toHaveProperty('require');
  });

  it('says nothing about pointing when there is none', () => {
    const bare = applyAudit(catalog, { audit, tour }, utc);
    expect(bare.activities.filter(a => a.group === 'Pointing source').map(a => a.name)).toEqual(['No published pointing']);
  });

  it('measures ephemeris disagreement between files on their own, not in the stack', async () => {
    const lsk = { name: 'naif0012.tls', bytes: readFileSync(new URL('naif0012.tls', kernelsDir)) };
    const w = await createSpiceBindings();
    w.furnsh(lsk.name, lsk.bytes);
    // The Earth 5 km apart in two files that never overlap anything else.
    const earth = (name, x) => { w.writeSpkType13(name, 399, 10, 'J2000', 'SYNTHETIC', 3, Float64Array.of(0, 1e5, 2e5, 3e5), new Float64Array(24).map((_, i) => i % 6 ? 0 : x)); return Buffer.from(w.readKernelBytes(name)); };
    const planets = { name: 'planets.bsp', bytes: earth('planets.bsp', 1.5e8) };
    const files = [{ kind: 'reference', local: 'ref.bsp', bytes: earth('ref.bsp', 1.5e8) }, { kind: 'navigation', local: 'nav.bsp', bytes: earth('nav.bsp', 1.5e8 + 5) }];
    const e = (await compareEphemerides(createSpiceBindings, { lsk, planets }, files)).find(b => b.name === 'Earth');
    expect(e).toMatchObject({ files: 2, worst: 'nav.bsp' });
    expect(e.positionKm).toBeCloseTo(5, 6);
  });
});
