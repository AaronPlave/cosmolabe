import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings } from 'cspice-wasm';
import { parseMissionActivities } from '../packages/core/src/MissionActivity.ts';
import { catalogUniverse, worstPositionError } from './lib/clipper-universe.mjs';
import { auditMission, nextAfter } from './lib/clipper-audit.mjs';
import { applyAudit, auditReport, JUPITER_ARRIVAL } from './lib/clipper-catalog.mjs';
import { cutoffOf, describeSource, effectiveWindows, listingNames, parseTrajectoryName, selectTrajectories } from './lib/clipper-navigation.mjs';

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

  it('reads file names from an Apache listing', () => {
    expect(listingNames('<a href="?C=N">x</a><a href="a_v1.bsp">a</a><a href="a_v1.bsp.lbl">l</a><a href="zz/">z</a>')).toEqual(['a_v1.bsp']);
  });
});

/**
 * A made-up mission with known answers: a straight pass by a fixed Europa in a
 * reference file, and a navigation solution that overrides part of it 3 km away.
 */
describe('Europa Clipper kernel measurement', () => {
  const kernelsDir = new URL('../apps/viewer/test-catalogs/kernels/', import.meta.url);
  const PASS = '2031-03-06T12:00:00', IMPACT = 1700, SPEED = 4, OFFSET = 3;
  let audit, catalog, kernels, utc, spice, jupiter, europa;

  beforeAll(async () => {
    const writer = await createSpiceBindings();
    spice = await createSpiceBindings();
    for (const name of ['naif0012.tls', 'pck00011.tpc']) for (const s of [writer, spice]) s.furnsh(name, readFileSync(new URL(name, kernelsDir)));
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
    kernels = [
      { ...parseTrajectoryName('ref_trj_290101_320101_TEST_scpse.bsp'), local: 'ref_trj_scpse.bsp', bytes: line(-159, 502, 'ref_trj_scpse.bsp', ...all, ...track(IMPACT)) },
      { ...parseTrajectoryName('trj_310101-310601-dco3102010000-cruise-predict-OD200-v1.bsp'), local: 'trj_310101-310601-dco3102010000-cruise-predict-OD200-v1.bsp' },
    ];
    kernels[1].bytes = line(-159, 502, kernels[1].local, t('2031-01-01'), t('2031-06-01'), ...track(IMPACT + OFFSET));
    for (const k of kernels) { k.size = k.bytes.length; spice.furnsh(k.local, k.bytes); }
    audit = auditMission(spice, new Map(kernels.map(k => [k.local, k])), { arrival: JUPITER_ARRIVAL, bodies: [{ name: 'Europa', id: 502, surface: 502, within: 10_000 }] });
    utc = (et, digits = 0) => `${spice.et2utc(et, 'ISOC', digits)}Z`;
    catalog = applyAudit(JSON.parse(readFileSync(new URL('../apps/viewer/test-catalogs/europa-clipper.json', import.meta.url), 'utf8')), audit, kernels, utc);
  });

  it('finds which file SPICE uses, split at the data cutoff', () => {
    expect(audit.sources.map(s => [s.solution, s.status])).toEqual([[null, 'planned'], ['OD200', 'navigation'], ['OD200', 'predicted'], [null, 'planned']]);
    // Touching pieces never share an epoch, and none is lost between them.
    for (let i = 1; i < audit.sources.length; i++) expect(audit.sources[i].start).toBe(nextAfter(audit.sources[i - 1].end, 1));
    for (const s of audit.sources) for (const et of [s.start, s.end]) {
      const z = spice.spkpos('-159', et, 'J2000', 'NONE', '502').position.z;
      expect(z).toBeCloseTo(s.solution ? IMPACT + OFFSET : IMPACT, 6);
    }
  });

  it('measures the step at each handoff', () => {
    expect(audit.handoffs).toHaveLength(2);
    for (const h of audit.handoffs) {
      expect(h.positionKm).toBeCloseTo(OFFSET, 3);
      expect(h.velocityKms).toBeLessThan(1e-9);
    }
  });

  it('finds the one close approach, with its altitude over Europa', () => {
    expect(audit.encounters).toHaveLength(1);
    const [e] = audit.encounters;
    expect(Math.abs(e.et - spice.str2et(PASS))).toBeLessThan(0.05);
    expect(e.rangeKm).toBeCloseTo(IMPACT + OFFSET, 3);
    expect(e.altitudeKm).toBeGreaterThan(IMPACT + OFFSET - 1563);
    expect(e.altitudeKm).toBeLessThan(IMPACT + OFFSET - 1559);
    expect(e.speedKms).toBeCloseTo(SPEED, 6);
    expect(e.status).toBe('predicted');
  });

  it('writes arcs, activities and viewpoints that agree with the measurement', () => {
    const craft = catalog.items.find(i => i.name === 'Europa Clipper');
    expect([craft.startTime, craft.endTime]).toEqual([audit.start, audit.end]);
    expect(craft.arcs.map(a => a.center)).toEqual(['Sun', 'Jupiter', 'Jupiter', 'Jupiter', 'Jupiter']);
    expect(craft.arcs[1].startTime).toBe(spice.str2et(JUPITER_ARRIVAL));
    for (const arc of craft.arcs) expect(!!arc.rotationModel).toBe(arc.center === 'Jupiter');
    for (const arc of craft.arcs.filter(a => a.rotationModel)) expect(arc.description).toMatch(/attitude is illustrative/);

    const records = parseMissionActivities(catalog.activities, s => spice.str2et(s.replace('Z', '')));
    const flyby = records.find(a => a.kind === 'flyby');
    expect(flyby.name).toBe('Europa flyby 1 (planned)');
    expect(flyby.provenance.authority).toBe('estimated');
    expect(catalog.items.find(i => i.name === flyby.references.viewpoint).time).toBe('2031-03-06T12:00:00Z');
    expect(catalog.spiceKernels.slice(-2).map(k => k.url)).toEqual(kernels.map(k => `kernels/europa-clipper/${k.local}`));
  });

  it('places the spacecraft where CSPICE does, and shows no attitude it does not have', async () => {
    const universe = await catalogUniverse(catalog, [['jupiter.bsp', jupiter], ['europa.bsp', europa], ...kernels.map(k => [k.local, k.bytes])]);
    const epochs = audit.sources.flatMap(s => [s.start, (s.start + s.end) / 2, s.end]);
    expect(worstPositionError(universe, spice, 'Europa', 502, epochs)).toBeLessThan(1e-3);
    const craft = universe.getBody('Europa Clipper');
    expect(() => craft.rotation.rotationAt(spice.str2et('2029-06-01'))).toThrow(/transform|attitude|NOFRAMECONNECT/i);
    expect(craft.rotation.rotationAt(spice.str2et(PASS)).every(Number.isFinite)).toBe(true);
  });

  it('is stable when it is applied to its own output', () => {
    expect(applyAudit(catalog, audit, kernels, utc)).toEqual(catalog);
    const report = auditReport(audit, kernels, { source: 'test', listed: null }, utc);
    expect(report.encounters[0]).toMatchObject({ name: 'Europa flyby 1', status: 'predicted' });
    expect(report.handoffs.every(h => Math.abs(h.positionKm - OFFSET) < 0.002)).toBe(true);
  });
});
