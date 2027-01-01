import { describe, expect, it } from 'vitest';
import { Body, FixedPointTrajectory, UniformRotation, Universe, geodeticToBodyFixed, type MissionActivity } from '@cosmolabe/core';
import { formatKmSet, inspectorMotionFacts, type CameraHeightFact,
  buildInspector, classifyContext, formatHeading, formatKmPrecise, formatSpeedReadout, formatVerticalSpeed, inspectorSubtitle, referenceBodyFor,
  referenceDatum, surfaceKinematics, surfaceState, windowMotion,
  type Conic, type InspectorFacts, type Readout,
} from './body-inspector';

const MOON = { name: 'Moon', classification: 'moon', meanRadiusKm: 1737.4, equatorialRadiusKm: 1737.4, datumLabel: '1,737.4 km reference sphere' };
const sphere = referenceDatum(undefined, [1737.4, 1737.4, 1737.4])!;
const conic = (over: Partial<Conic> = {}): Conic => ({ a: 869.2, ecc: 0.9985, inc: 90, periapsisKm: 1.3, apoapsisKm: 1737, periodS: 2298, frame: 'J2000', et: 0, ...over });

function facts(over: Partial<InspectorFacts> = {}): InspectorFacts {
  return {
    name: 'Polaris-B', classification: 'spacecraft', reference: MOON, surfaceAsset: 'flyer', positionAvailable: true,
    surface: { latDeg: -89.4, lonDeg: 30, heightKm: -0.3, datumLabel: '1,737.4 km reference sphere', groundSpeedKmS: 0.0123, verticalSpeedKmS: -0.0011, headingDeg: 135, velocitySource: 'state' },
    surfaceState: 'flight',
    clearance: { surface: 'terrain', valueKm: 0.2345, status: 'current' },
    relative: { rangeKm: 1737.1, speedKmS: 0.0668, velocitySource: 'state' },
    conic: conic(),
    camera: { rangeKm: 17.7, height: { valueKm: 3.2, surface: 'terrain', status: 'current' } },
    utc: () => '2028-12-15 10:04:00 UTC',
    ...over,
  };
}
const ids = (rows: readonly Readout[]) => rows.map(r => r.id);
const value = (rows: readonly Readout[], id: string) => rows.find(r => r.id === id)?.value;
const activity = (over: Partial<MissionActivity>): MissionActivity => ({
  version: 1, id: over.name ?? 'a', name: 'Hop', kind: 'hop', vehicle: 'Polaris-A', body: 'Moon', temporality: 'interval', start: 100, end: 200,
  provenance: { source: 'test', version: '1', authority: 'authored', limitations: '', timing: 'exact' }, ...over,
});
const bounded = (a: MissionActivity): MissionActivity => ({ ...a, provenance: { ...a.provenance, timing: 'bounded' } });

describe('classifyContext', () => {
  it('reads catalog semantics before motion', () => {
    expect(classifyContext(facts())).toBe('surface');
    expect(classifyContext(facts({ classification: 'moon', surfaceAsset: null }))).toBe('natural');
    expect(classifyContext(facts({ surfaceAsset: null, reference: { name: 'Sun', classification: 'star' } }))).toBe('deep-space');
    expect(classifyContext(facts({ surfaceAsset: null, conic: conic({ ecc: 0.01, periapsisKm: 1850 }) }))).toBe('orbit');
    expect(classifyContext(facts({ surfaceAsset: null, conic: conic({ ecc: 1.4, periapsisKm: 1850 }) }))).toBe('flyby');
    // A conic through the surface (a descent, TAG, an impact) is neither orbit nor flyby.
    expect(classifyContext(facts({ surfaceAsset: null }))).toBe('general');
    expect(classifyContext(facts({ surfaceAsset: null, conic: conic({ ecc: 1.2, periapsisKm: 10 }) }))).toBe('general');
  });

  it('keeps the last context inside the hysteresis bands and while state is missing', () => {
    const near = (ecc: number) => facts({ surfaceAsset: null, conic: conic({ ecc, periapsisKm: 5000 }) });
    expect(classifyContext(near(1.004), 'orbit')).toBe('orbit');
    expect(classifyContext(near(0.996), 'flyby')).toBe('flyby');
    expect(classifyContext(near(1.02), 'orbit')).toBe('flyby');
    const grazing = facts({ surfaceAsset: null, conic: conic({ ecc: 0.1, periapsisKm: 1737.4 * 0.995 }) });
    expect(classifyContext(grazing, 'orbit')).toBe('orbit');
    expect(classifyContext(grazing)).toBe('general');
    expect(classifyContext(facts({ surfaceAsset: null, positionAvailable: false, conic: null }), 'orbit')).toBe('orbit');
  });
});

describe('windowMotion and surfaceState', () => {
  const at = (x: number) => ({ xKm: 1737.4 + x, yKm: 0, zKm: 0 });
  it('sees motion across the window, including a slow rover, independent of terrain', () => {
    expect(windowMotion([at(0), at(0.002), at(0.004)])).toBe('moving');
    // Curiosity drives at a few centimetres per second: 20 cm over ten seconds is motion.
    expect(windowMotion([at(0), at(0.0001), at(0.0002)])).toBe('moving');
    expect(windowMotion([at(0), at(0), at(0)])).toBe('still');
    expect(windowMotion([at(0), null, at(0)])).toBe('unknown');
  });

  it('asserts flight, driving and landed only from activities, and says so', () => {
    const hop = activity({ name: 'Rim hop' });
    const landing = activity({ name: 'Touchdown', kind: 'landing', temporality: 'instant', start: 200, end: 200 });
    expect(surfaceState([hop, landing], 150, 'still', 'flyer')).toMatchObject({ state: 'flight', basis: 'activity' });
    // Parked after the landing, whatever the terrain or camera says.
    const parked = surfaceState([hop, landing], 5000, 'still', 'flyer');
    expect(parked).toMatchObject({ state: 'landed', basis: 'activity' });
    expect(parked.evidence).toContain('Touchdown');
    // A later flight that has started means it is no longer parked from the earlier one.
    expect(surfaceState([hop, landing, activity({ name: 'Second hop', start: 6000, end: 7000 })], 6500, 'still', 'flyer').state).toBe('flight');
    // No evidence: stationary, never a guessed landed or hovering.
    expect(surfaceState([], 5000, 'still', 'flyer')).toMatchObject({ state: 'stationary', basis: 'motion' });
    expect(surfaceState([], 5000, 'unknown', 'flyer')).toMatchObject({ state: 'unknown', basis: 'none' });
  });

  it('does not take a flight that merely ended, or failed, as a landing', () => {
    const hop = activity({ name: 'Rim hop' });
    // Finished and still is not a landing on its own.
    const ended = surfaceState([hop], 5000, 'still', 'flyer');
    expect(ended).toMatchObject({ state: 'stationary', basis: 'motion' });
    expect(ended.evidence).toContain('no landing is recorded');
    // A flight recorded as completed is a stated landing.
    expect(surfaceState([{ ...hop, outcome: { status: 'completed' } }], 5000, 'still', 'flyer')).toMatchObject({ state: 'landed', basis: 'activity' });
    // A failed flight states nothing, during it or after it; a failed landing is no landing.
    const failedHop = { ...hop, outcome: { status: 'failed' as const } };
    expect(surfaceState([failedHop], 150, 'still', 'flyer')).toMatchObject({ state: 'stationary' });
    expect(surfaceState([failedHop], 150, 'moving', 'flyer')).toMatchObject({ state: 'flight', basis: 'inferred' });
    expect(surfaceState([failedHop], 5000, 'still', 'flyer').evidence).toContain('recorded as failed');
    const failedLanding = activity({ name: 'Touchdown', kind: 'landing', temporality: 'instant', start: 200, end: 200, outcome: { status: 'failed' } });
    expect(surfaceState([hop, failedLanding], 5000, 'still', 'flyer').state).toBe('stationary');
    // A bounded landing time does not state when it landed.
    expect(surfaceState([hop, bounded(activity({ name: 'Touchdown', kind: 'landing', temporality: 'instant', start: 200, end: 200 }))], 5000, 'still', 'flyer').state).toBe('stationary');
    // Disabled activities say nothing.
    expect(surfaceState([{ ...hop, enabled: false }], 150, 'still', 'flyer').state).toBe('stationary');
  });

  it('asserts nothing without a position, even inside a timed activity', () => {
    const hop = activity({ name: 'Rim hop' });
    const r = surfaceState([hop], 150, 'unknown', 'flyer', false);
    expect(r).toMatchObject({ state: 'unknown', basis: 'none' });
    expect(r.evidence).toContain('Rim hop');
  });

  it('lets bounded activity windows name the kind of motion, not assert it', () => {
    const drive = bounded(activity({ name: 'Sol 536 drive', kind: 'drive', vehicle: 'Curiosity', start: 0, end: 1000 }));
    expect(surfaceState([drive], 500, 'moving', 'ground')).toMatchObject({ state: 'driving', basis: 'inferred' });
    expect(surfaceState([drive], 500, 'still', 'ground')).toMatchObject({ state: 'stationary' });
    expect(surfaceState([], 500, 'moving', 'ground')).toMatchObject({ state: 'driving', basis: 'inferred' });
    expect(surfaceState([], 500, 'moving', 'unknown')).toMatchObject({ state: 'moving', basis: 'motion' });
  });
});

describe('referenceDatum', () => {
  it('prefers a supported terrain datum and never invents one for a triaxial body', () => {
    expect(referenceDatum(sphere.datum, undefined)?.label).toBe('1,737.4 km reference sphere');
    expect(referenceDatum(undefined, [3396.2, 3396.2, 3376.2])).toMatchObject({ label: 'reference ellipsoid', equatorialRadiusKm: 3396.2 });
    const triaxial = referenceDatum(undefined, [10, 8, 6])!;
    expect(triaxial).toMatchObject({ label: '8.0 km mean-radius sphere', equatorialRadiusKm: null });
    expect(referenceDatum(undefined, undefined)).toBeNull();
    // An areoid datum is not reinterpreted as a geodetic one.
    expect(referenceDatum({ ...sphere.datum, verticalDatum: 'areoid' }, [3396.2, 3396.2, 3376.2])?.label).toBe('reference ellipsoid');
  });
});

describe('surfaceKinematics', () => {
  const mars = referenceDatum(undefined, [3396.2, 3396.2, 3376.2])!;
  const point = (latDeg: number, lonDeg: number, heightKm: number) => {
    const p = geodeticToBodyFixed({ latDeg, lonDeg, heightKm }, mars.datum);
    return [p.xKm, p.yKm, p.zKm];
  };
  it('splits body-fixed velocity into ground speed, vertical speed and direction of travel', () => {
    const p0 = point(18.4, 77.4, 0.01), north = point(18.4001, 77.4, 0.01), up = point(18.4, 77.4, 0.011);
    const v = [0, 1, 2].map(i => (north[i] - p0[i]) + (up[i] - p0[i]));
    const k = surfaceKinematics(p0, v, mars)!;
    expect(k.latDeg).toBeCloseTo(18.4, 6);
    expect(k.heightKm).toBeCloseTo(0.01, 6);
    expect(Math.min(k.headingDeg!, 360 - k.headingDeg!)).toBeCloseTo(0, 2);
    expect(k.verticalSpeedKmS!).toBeCloseTo(0.001, 5);
    const east = point(18.4, 77.4001, 0.01);
    expect(surfaceKinematics(p0, [0, 1, 2].map(i => east[i] - p0[i]), mars)!.headingDeg!).toBeCloseTo(90, 2);
  });

  it('gives no heading without horizontal motion, and no motion without a velocity', () => {
    const p0 = point(-30, 10, 0), up = point(-30, 10, 0.0014);
    const climbing = surfaceKinematics(p0, [0, 1, 2].map(i => up[i] - p0[i]), mars)!;
    expect(climbing.headingDeg).toBeNull();
    expect(climbing.verticalSpeedKmS!).toBeCloseTo(0.0014, 6);
    const still = surfaceKinematics(p0, null, mars)!;
    expect([still.groundSpeedKmS, still.verticalSpeedKmS, still.headingDeg, still.velocitySource]).toEqual([null, null, null, null]);
  });
});

describe('inspectorSubtitle', () => {
  it('says the relationship in a natural phrase', () => {
    const s = (context: Parameters<typeof inspectorSubtitle>[0], over: Partial<InspectorFacts> = {}) => inspectorSubtitle(context, facts(over));
    expect(s('natural', { classification: 'planet', reference: { name: 'Sun' } })).toBe('Planet');
    expect(s('natural', { classification: 'moon', reference: { name: 'Saturn' } })).toBe('Moon of Saturn');
    expect(s('orbit', { reference: MOON })).toBe('Spacecraft in lunar orbit');
    expect(s('orbit', { reference: { name: 'Mars' } })).toBe('Spacecraft in Mars orbit');
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'flight' })).toBe('Flying over Mars');
    expect(s('surface', { surfaceState: 'landed' })).toBe('Landed on the Moon');
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'stationary', parked: true })).toBe('Parked on Mars');
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'stationary' })).toBe('Stationary near Mars');
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'driving' })).toBe('Driving on Mars');
    // Unknown operational state never claims the surface.
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'unknown' })).toBe('Spacecraft near Mars');
    expect(s('surface', { reference: { name: 'Mars' }, surfaceState: 'stationary' })).toBe('Stationary near Mars');
    expect(s('general', { reference: { name: 'Bennu' } })).toBe('Spacecraft near Bennu');
    expect(s('deep-space')).toBe('Spacecraft in solar orbit');
  });
});

describe('buildInspector', () => {
  it('leads a low surface flight with terrain clearance and ground speed, elements advanced and without a period', () => {
    const m = buildInspector(facts());
    expect(m.subtitle).toBe('Flying over the Moon');
    expect(ids(m.primary)).toEqual(['clearance', 'ground-speed']);
    // The Finder's formatter: 234.5 m, not 234 m.
    expect(value(m.primary, 'clearance')).toBe('234.5 m');
    expect(ids(m.motion)).toEqual(['lat-lon', 'height', 'vertical-speed', 'heading']);
    // The height reference is stated once for the panel, not under each height.
    expect(m.motion.find(r => r.id === 'height')?.qualifier).toBeUndefined();
    expect(m.heightReference).toBe("Heights above the Moon's 1,737.4 km reference sphere");
    // Nor under the camera's height above that same figure.
    const noted = buildInspector(facts({ camera: { rangeKm: 10, height: { valueKm: 5, surface: 'reference', status: 'current' } } }));
    expect(noted.view.find(r => r.id === 'camera-height')?.qualifier).toBeUndefined();
    const sampled = buildInspector(facts({ camera: { rangeKm: 10, height: { valueKm: 5, surface: 'terrain', status: 'current' } } }));
    expect(sampled.view.find(r => r.id === 'camera-height')?.qualifier).toBe('above terrain');
    // The camera's height names its body, and keeps its own note when that is
    // not the body the shared line speaks of.
    const named = buildInspector(facts({ camera: { rangeKm: 10, height: { valueKm: 5, surface: 'reference', status: 'current', bodyName: 'Moon' } } }));
    expect(named.view.find(r => r.id === 'camera-height')).toMatchObject({ label: 'Camera height above the Moon', qualifier: undefined });
    const elsewhere = buildInspector(facts({ camera: { rangeKm: 10, height: { valueKm: 5, surface: 'reference', status: 'current', bodyName: 'Earth' } } }));
    // A height above some other body, or the spacecraft's own geometry, is not shown.
    expect(elsewhere.view.find(r => r.id === 'camera-height')).toBeUndefined();
    const own = buildInspector(facts({ name: 'Moon', classification: 'moon', reference: { name: 'Earth' }, surfaceAsset: null,
      camera: { rangeKm: 10, height: { valueKm: 5, surface: 'reference', status: 'current', bodyName: 'Moon' } } }));
    expect(own.view.find(r => r.id === 'camera-height')).toMatchObject({ label: 'Camera height', qualifier: 'above reference figure' });
    expect(value(m.motion, 'vertical-speed')).toBe('−1.1 m/s');
    expect(value(m.motion, 'heading')).toBe('135° SE');
    // A surface flight gets no orbital elements: its distance from the center
    // is a reference detail, and the elements section is not shown.
    expect(m.elements).toEqual([]);
    expect(m.elementsSummary).toBeNull();
    expect(ids(m.reference)).toEqual(['center-distance']);
    // The height note sits with the height row it qualifies.
    expect(m.heightReferenceAt).toBe('motion');
  });

  it('shows clearance quality honestly: held, pending, uncovered, none', () => {
    const clearance = (c: InspectorFacts['clearance']) => buildInspector(facts({ clearance: c })).primary[0];
    // A reading just taken nearby is ordinary sampling: a plain value with its ±.
    expect(clearance({ surface: 'terrain', valueKm: 0.2, status: 'held', ageMs: 300, uncertaintyKm: 0.01 })).toMatchObject({ status: 'ok', qualifier: '±10.0 m' });
    // A lasting delay is marked, steadily, with the age in the help rather than a ticking label.
    const late = clearance({ surface: 'terrain', valueKm: 0.2, status: 'held', ageMs: 5000, uncertaintyKm: 0.01 });
    expect(late).toMatchObject({ status: 'approximate', value: '200.0 m', qualifier: '±10.0 m · delayed' });
    expect(late.help).toMatch(/read 5\.0 s ago/);
    expect(clearance({ surface: 'terrain', valueKm: 0.2, status: 'held', ageMs: 8000, uncertaintyKm: 0.01 }).qualifier).toBe(late.qualifier);
    // Held through a long terrain refinement: the same delayed presentation.
    expect(clearance({ surface: 'terrain', valueKm: 0.2, status: 'held', ageMs: 4000, refining: true, uncertaintyKm: 0.01 }))
      .toMatchObject({ status: 'approximate', value: '200.0 m', qualifier: '±10.0 m · delayed' });
    expect(clearance({ surface: 'terrain', valueKm: null, status: 'pending' })).toMatchObject({ status: 'pending', value: null });
    expect(clearance({ surface: 'terrain', valueKm: null, status: 'uncovered' })).toMatchObject({ value: null, qualifier: 'No surface data here' });
    expect(clearance({ surface: 'none', valueKm: null, status: 'unavailable' })).toMatchObject({ value: null, qualifier: 'No surface model loaded' });
    expect(clearance({ surface: 'shape', valueKm: 0.0042, status: 'current', uncertaintyKm: 0.0016 })).toMatchObject({ label: 'Shape clearance', value: '4.2 m', qualifier: '±1.6 m' });
    expect(clearance({ surface: 'shape', valueKm: null, status: 'unavailable', reason: 'Shape model query failed' })).toMatchObject({ value: null, qualifier: 'Shape model query failed' });
  });

  it('keeps shape clearance as the lead through a position gap and back', () => {
    const tag = (over: Partial<InspectorFacts>) => facts({ name: 'OSIRIS-REx', surfaceAsset: null, surfaceState: undefined,
      reference: { name: 'Bennu', classification: 'asteroid', meanRadiusKm: 0.245, equatorialRadiusKm: null, basis: 'inferred' },
      conic: conic({ ecc: 0.5, periapsisKm: 0.01 }), relative: { rangeKm: 0.2236, speedKmS: 1e-4, velocitySource: 'state' }, ...over });
    const before = buildInspector(tag({ clearance: { surface: 'shape', valueKm: 0.0021, status: 'current', convention: 'radial' } }));
    expect(before.context).toBe('general');
    // Position missing: same context, same metric, with the reason.
    const gap = buildInspector(tag({ positionAvailable: false, conic: null,
      clearance: { surface: 'shape', valueKm: null, status: 'unavailable', convention: 'radial', reason: 'No position now' } }), before.context);
    expect(gap.context).toBe('general');
    expect(gap.primary[0]).toMatchObject({ id: 'clearance', label: 'Shape clearance', value: null, qualifier: 'No position now' });
    // Pending while the query runs, then the value again.
    const pending = buildInspector(tag({ clearance: { surface: 'shape', valueKm: null, status: 'pending', convention: 'radial' } }), gap.context);
    expect(pending.primary[0]).toMatchObject({ id: 'clearance', status: 'pending' });
    const after = buildInspector(tag({ clearance: { surface: 'shape', valueKm: 0.0022, status: 'current', convention: 'radial' } }), pending.context);
    expect(after.primary[0]).toMatchObject({ id: 'clearance', value: '2.2 m' });
  });

  it('shows a moving subject\'s clearance one way through playback, current or freshly held', () => {
    // LRO over terrain: re-read continuously, so frames alternate between a
    // sample at exactly this subpoint and one taken a moment ago. One presentation.
    const shown = [
      { status: 'current' as const, ageMs: 0 }, { status: 'held' as const, ageMs: 16 }, { status: 'held' as const, ageMs: 180 },
      { status: 'current' as const, ageMs: 0 }, { status: 'held' as const, ageMs: 900 },
    ].map(r => buildInspector(facts({ surfaceAsset: null, surfaceState: undefined, conic: conic({ ecc: 0.0045, periapsisKm: 1814.9 }),
      clearance: { surface: 'terrain', valueKm: 81.85, ...r, uncertaintyKm: 1.7, convention: 'radial' } }), 'orbit').motion.find(x => x.id === 'clearance')!);
    expect(new Set(shown.map(r => `${r.status}|${r.qualifier}`))).toEqual(new Set(['ok|±1.7 km']));
  });

  it('names each clearance convention: radial for a shape model, the datum normal for tiled terrain', () => {
    const help = (c: InspectorFacts['clearance']) => buildInspector(facts({ clearance: c })).primary[0].help;
    expect(help({ surface: 'shape', valueKm: 0.004, status: 'current', convention: 'radial' })).toMatch(/shape model, measured radially/);
    expect(help({ surface: 'terrain', valueKm: 0.2, status: 'current', convention: 'datum-normal' })).toMatch(/along the reference ellipsoid's normal/);
    expect(help({ surface: 'terrain', valueKm: 0.2, status: 'current', convention: 'radial' })).toMatch(/measured radially from Moon's center/);
  });

  it('keeps the clearance row, with its reason, when a supported surface cannot be measured', () => {
    // Near a small body without a clear orbit, a failed query still shows shape clearance first, not a different metric.
    const m = buildInspector(facts({ name: 'OSIRIS-REx', surfaceAsset: null, surfaceState: undefined, reference: { name: 'Bennu', classification: 'asteroid', meanRadiusKm: 0.245, equatorialRadiusKm: null },
      conic: conic({ ecc: 0.5, periapsisKm: 0.01 }), clearance: { surface: 'shape', valueKm: null, status: 'unavailable', reason: 'Shape model query failed' },
      relative: { rangeKm: 0.2236, speedKmS: 1e-4, velocitySource: 'state' } }));
    expect(m.primary[0]).toMatchObject({ id: 'clearance', value: null, qualifier: 'Shape model query failed' });
  });

  it('leads a landed asset with its location and elevation, and reads stopped speeds as 0 m/s', () => {
    const m = buildInspector(facts({ surfaceState: 'landed', surface: { ...facts().surface!, groundSpeedKmS: 0, verticalSpeedKmS: 0, headingDeg: null } }));
    expect(m.subtitle).toBe('Landed on the Moon');
    expect(ids(m.primary)).toEqual(['lat-lon', 'height']);
    expect(m.primary[1]).toMatchObject({ label: 'Elevation' });
    expect(m.primary[0]).toMatchObject({ id: 'lat-lon', wide: true });
    expect(m.heightReference).toBe("Heights above the Moon's 1,737.4 km reference sphere");
    expect(value(m.motion, 'ground-speed')).toBe('0 m/s');
  });

  it('leads a driving rover with ground speed and location, with no terrain clearance', () => {
    const m = buildInspector(facts({ name: 'Curiosity', reference: { name: 'Mars', meanRadiusKm: 3389.5 }, surfaceAsset: 'ground', surfaceState: 'driving',
      surface: { ...facts().surface!, groundSpeedKmS: 4e-5, verticalSpeedKmS: 0 } }));
    expect(m.subtitle).toBe('Driving on Mars');
    expect(ids(m.primary)).toEqual(['ground-speed', 'lat-lon']);
    expect(value(m.primary, 'ground-speed')).toBe('40.0 mm/s');
    expect([...m.primary, ...m.motion].some(r => r.id === 'clearance')).toBe(false);
  });

  it('leads an orbiter with altitude and orbital speed, with apsis altitudes above a named figure', () => {
    // LRO: 85.3 km up, e = 0.0045 about a 1,737.4 km sphere.
    const m = buildInspector(facts({ name: 'LRO', surfaceAsset: null, surfaceState: undefined, relative: { rangeKm: 1822.7, speedKmS: 1.63, velocitySource: 'state' },
      conic: conic({ a: 1823.1, ecc: 0.0045, periapsisKm: 1814.9, apoapsisKm: 1831.3, periodS: 7060 }),
      surface: { ...facts().surface!, heightKm: 85.3 }, speAngleDeg: 42, clearance: { surface: 'none', valueKm: null, status: 'unavailable' } }));
    expect(m.context).toBe('orbit');
    expect(m.subtitle).toBe('Spacecraft in lunar orbit');
    expect(m.primary.map(r => [r.label, r.value])).toEqual([['Altitude', '85.3 km'], ['Orbital speed', '1.63 km/s']]);
    expect(m.motion.map(r => [r.id, r.value])).toEqual([
      ['periapsis-altitude', '77.5 km'], ['apoapsis-altitude', '93.9 km'], ['lat-lon', '89.400° S, 30.000° E'], ['spe', '42.0°']]);
    // One reference for altitude and apsis altitudes on a sphere, stated once.
    expect(m.motion[0].qualifier).toBeUndefined();
    expect(m.heightReference).toBe("Heights above the Moon's 1,737.4 km reference sphere");
    // Elements keep enough digits to show the apsidal range, and are radii from the centre.
    expect(m.elements.map(r => [r.id, r.value])).toEqual([
      ['center-distance', '1,822.7 km'], ['semi-major-axis', '1,823.1 km'], ['eccentricity', '0.00450'], ['inclination', '90.00°'],
      ['periapsis-radius', '1,814.9 km'], ['apoapsis-radius', '1,831.3 km'], ['period', '1.96 h'], ['elements-frame', 'J2000']]);
    // On a sphere the shared height note covers the apsides too; no extra note.
    expect(m.apsisNote).toBeNull();
    expect(m.heightReferenceAt).toBe('primary');
  });

  it('states an oblate body\'s apsides once, above its equatorial radius, in one unit', () => {
    const SATURN = { name: 'Saturn', classification: 'planet', meanRadiusKm: 58232, equatorialRadiusKm: 60268, datumLabel: 'reference ellipsoid' };
    const m = buildInspector(facts({ name: 'Cassini', surfaceAsset: null, surfaceState: undefined, reference: SATURN,
      relative: { rangeKm: 81206.2, speedKmS: 30.48, velocitySource: 'state' },
      conic: conic({ a: 7.63e6, ecc: 0.9895, periapsisKm: 80253.6, apoapsisKm: 1.518e7, periodS: 2.15e7 }),
      surface: { ...facts().surface!, heightKm: 21500, datumLabel: 'reference ellipsoid' }, clearance: { surface: 'none', valueKm: null, status: 'unavailable' } }));
    expect(m.motion.filter(r => r.id.endsWith('-altitude')).map(r => [r.label, r.value, r.qualifier])).toEqual([
      ['Periapsis altitude', '19,986 km', undefined], ['Apoapsis altitude', '15,119,732 km', undefined]]);
    expect(m.apsisNote).toBe("Apsides above Saturn's 60,268.0 km equatorial radius");
    expect(m.elements.filter(r => r.id.endsWith('-radius')).map(r => r.value)).toEqual(['80,254 km', '15,180,000 km']);
  });

  it('keeps compared distances in one readable unit', () => {
    expect(formatKmSet([0.0123, 0.4])).toEqual(['12.3 m', '400.0 m']);
    expect(formatKmSet([1814.9, 1831.3])).toEqual(['1,814.9 km', '1,831.3 km']);
    expect(formatKmSet([2.1e6, 3.45e6])).toEqual(['2.10M km', '3.45M km']);
    expect(formatKmSet([2.0e8, 4.5e8])).toEqual(['1.34 AU', '3.01 AU']);
  });

  it('prioritises shape clearance near a small body without a clear orbit (TAG)', () => {
    const m = buildInspector(facts({ name: 'OSIRIS-REx', surfaceAsset: null, surfaceState: undefined, reference: { name: 'Bennu', classification: 'asteroid', meanRadiusKm: 0.245, equatorialRadiusKm: null },
      conic: conic({ ecc: 0.5, periapsisKm: 0.01 }), clearance: { surface: 'shape', valueKm: 0.0021, status: 'current' },
      relative: { rangeKm: 0.2236, speedKmS: 1e-4, velocitySource: 'state' } }));
    expect(m.subtitle).toBe('Spacecraft near Bennu');
    expect(ids(m.primary)).toEqual(['clearance', 'relative-speed']);
    expect(value(m.primary, 'clearance')).toBe('2.1 m');
    // A triaxial body gets no apsis altitude: there is no single reference radius.
    expect(ids(m.motion)).not.toContain('periapsis-altitude');
  });

  it('leads a cruising spacecraft with heliocentric distance and speed', () => {
    const m = buildInspector(facts({ name: 'Psyche', surfaceAsset: null, reference: { name: 'Sun', classification: 'star' },
      heliocentric: { rangeKm: 3.1e8, speedKmS: 21.4 }, earthRangeKm: 2.5e8, speAngleDeg: 3, surface: null }));
    expect(m.context).toBe('deep-space');
    expect(ids(m.primary)).toEqual(['heliocentric-distance', 'heliocentric-speed']);
    expect(value(m.primary, 'heliocentric-distance')).toBe('2.072 AU');
    expect(ids(m.motion)).toEqual(['earth-distance', 'spe']);
    // A small Sun–probe–Earth angle alone is not called a solar conjunction.
    expect(m.motion[1]).toMatchObject({ value: '3.0°', qualifier: undefined });
  });

  it('describes a natural body with physical and orbital facts, without spacecraft labels', () => {
    const m = buildInspector(facts({ name: 'Moon', classification: 'moon', surfaceAsset: null, reference: { name: 'Earth', classification: 'planet', meanRadiusKm: 6371 },
      radiiKm: [1737.4, 1737.4, 1737.4], relative: { rangeKm: 384400, speedKmS: 1.02, velocitySource: 'state' }, heliocentric: { rangeKm: 1.5e8, speedKmS: 30 }, speAngleDeg: 80 }));
    expect(m.subtitle).toBe('Moon of Earth');
    expect(ids(m.primary)).toEqual(['mean-radius', 'center-distance']);
    expect(ids(m.motion)).toEqual(['relative-speed', 'heliocentric-distance']);
    expect([...m.primary, ...m.motion, ...m.elements].some(r => r.id === 'spe' || r.id === 'clearance')).toBe(false);
  });

  it('keeps position readouts when only velocity is missing', () => {
    const m = buildInspector(facts({ surfaceAsset: null, surfaceState: undefined, conic: null, relative: { rangeKm: 7000, speedKmS: null, velocitySource: null },
      reference: { name: 'Earth', meanRadiusKm: 6371, equatorialRadiusKm: 6378 } }), 'orbit');
    expect(value(m.primary, 'height')).toBe('-300.0 m');
    expect(m.primary[1]).toMatchObject({ id: 'relative-speed', value: null, qualifier: 'No velocity at this time' });
    expect(value(m.elements, 'center-distance')).toBe('7,000.0 km');
  });

  it('dashes the lead values and drops derived rows while position is unavailable', () => {
    const m = buildInspector(facts({ surfaceAsset: null, positionAvailable: false, conic: null }), 'orbit');
    expect(m.context).toBe('orbit');
    expect(m.primary.map(r => r.value)).toEqual([null, null]);
    expect(m.primary.every(r => r.qualifier === 'No position now')).toBe(true);
    expect(m.motion).toEqual([]);
    expect(m.elements).toEqual([]);
  });

  it('computes no orbital elements from a velocity estimated at a break in the data', () => {
    const m = buildInspector(facts({ surfaceAsset: null, surfaceState: undefined, conic: null, relative: { rangeKm: 7000, speedKmS: 7.5, velocitySource: 'one-sided' },
      reference: { name: 'Earth', meanRadiusKm: 6371, equatorialRadiusKm: 6378 } }), 'orbit');
    expect(m.primary[1]).toMatchObject({ id: 'relative-speed', value: '7.50 km/s', qualifier: 'Estimated from one side of a data gap' });
    expect(m.elements.some(r => r.id === 'eccentricity')).toBe(false);
    expect(m.elementsSummary).toMatchObject({ title: 'Orbital elements not computed' });
  });

  it('marks a one-sided velocity as estimated', () => {
    const m = buildInspector(facts({ surface: { ...facts().surface!, velocitySource: 'one-sided' } }));
    expect(m.primary[1].qualifier).toBe('Estimated from one side of a data gap');
  });
});

describe('referenceBodyFor', () => {
  // A small body with an asteroid's mass on a heliocentric orbit, and a probe
  // whose trajectory is stated about the Sun but which visits it.
  function scene(probeOffsetKm: number, opts: { enabled?: boolean; probeMissing?: boolean } = {}) {
    const u = new Universe();
    u.addBody(new Body({ name: 'Sun', classification: 'star', trajectory: new FixedPointTrajectory([0, 0, 0]), mu: 1.32712440041e11 }));
    u.addBody(new Body({ name: 'Rock', classification: 'asteroid', parentName: 'Sun', trajectory: new FixedPointTrajectory([1.5e8, 0, 0]), mass: 7.3e10, radii: [0.25, 0.25, 0.25] }));
    u.addBody(new Body({ name: 'Probe', classification: 'spacecraft', parentName: 'Sun',
      trajectory: opts.probeMissing ? new FixedPointTrajectory([NaN, NaN, NaN]) : new FixedPointTrajectory([1.5e8 + probeOffsetKm, 0, 0]) }));
    u.activities.replace('test', [{ version: 1, id: 'tag', name: 'TAG', kind: 'descent', vehicle: 'Probe', body: 'Rock', temporality: 'instant', start: 0, end: 0,
      ...(opts.enabled === false ? { enabled: false } : {}),
      provenance: { source: 't', version: '1', authority: 'observed', limitations: 'Test record.', timing: 'exact' } }]);
    return u;
  }
  it('measures a heliocentric probe from the small body whose Hill sphere it is inside, marked inferred', () => {
    expect(referenceBodyFor(scene(1), 'Probe', 0)).toEqual({ name: 'Rock', basis: 'inferred' });
    // Far outside its Hill sphere (tens of km for such a body), the Sun again.
    expect(referenceBodyFor(scene(5000), 'Probe', 0)).toEqual({ name: 'Sun', basis: 'parent' });
  });

  it('keeps the reference shown while the positions to decide it are missing', () => {
    const shown = { name: 'Rock', basis: 'inferred' as const };
    expect(referenceBodyFor(scene(1, { probeMissing: true }), 'Probe', 0, shown)).toEqual({ ...shown, held: true });
    // With nothing shown yet, the trajectory's own centre.
    expect(referenceBodyFor(scene(1, { probeMissing: true }), 'Probe', 0)).toEqual({ name: 'Sun', basis: 'parent' });
  });

  it('ignores disabled activities', () => {
    expect(referenceBodyFor(scene(1, { enabled: false }), 'Probe', 0)).toEqual({ name: 'Sun', basis: 'parent' });
  });

  it('keeps an inferred reference just past the Hill-sphere boundary', () => {
    // Rock's Hill sphere here: 1.5e8 km × cbrt(G·7.3e10 / (3·GM☉)) ≈ 31.5 km.
    const hill = 1.5e8 * Math.cbrt(6.6743e-20 * 7.3e10 / (3 * 1.32712440041e11));
    const justOutside = hill * 1.01;
    expect(referenceBodyFor(scene(justOutside), 'Probe', 0)?.name).toBe('Sun');
    expect(referenceBodyFor(scene(justOutside), 'Probe', 0, { name: 'Rock', basis: 'inferred' })?.name).toBe('Rock');
    expect(referenceBodyFor(scene(hill * 1.05), 'Probe', 0, { name: 'Rock', basis: 'inferred' })?.name).toBe('Sun');
  });
});

describe('formatting', () => {
  it('formats headings, speeds and precise distances', () => {
    expect(formatHeading(0)).toBe('0° N');
    expect(formatHeading(359.6)).toBe('0° N');
    expect(formatHeading(200)).toBe('200° S');
    expect(formatSpeedReadout(0)).toBe('0 m/s');
    expect(formatSpeedReadout(4e-5)).toBe('40.0 mm/s');
    expect(formatKmPrecise(1822.66)).toBe('1,822.7 km');
    expect(formatKmPrecise(0.2236)).toBe('223.6 m');
    expect(formatKmPrecise(-0.00001)).toBe('0.0 m');
    expect(formatVerticalSpeed(0.0000634)).toBe('+0.06 m/s');
    expect(formatVerticalSpeed(-0.0000203)).toBe('−0.02 m/s');
    expect(formatVerticalSpeed(0.000003)).toBe('0 m/s');
    expect(formatVerticalSpeed(0.0025)).toBe('+2.5 m/s');
  });
});

describe('sites, irregular bodies and two-body estimates (#349)', () => {
  const BENNU = { name: 'Bennu', classification: 'asteroid', meanRadiusKm: 0.245, equatorialRadiusKm: null, datumLabel: '300.0 m reference sphere' };
  const nearBennu = { latDeg: 10, lonDeg: 40, heightKm: -0.0764, datumLabel: '300.0 m reference sphere', groundSpeedKmS: null, verticalSpeedKmS: null, headingDeg: null, velocitySource: null };

  it('shows a geographic marker as a surface site: location and distance from the center, no motion or elements', () => {
    const m = buildInspector(facts({ name: 'Kingfisher', classification: 'other', site: true, surfaceAsset: null, surfaceState: undefined,
      reference: BENNU, surface: nearBennu, relative: { rangeKm: 0.2584, speedKmS: 0.0001, velocitySource: 'state' },
      clearance: { surface: 'shape', valueKm: 0, status: 'current', convention: 'radial' } }));
    expect(m.context).toBe('site');
    expect(m.subtitle).toBe('Surface site on Bennu');
    expect(ids(m.primary)).toEqual(['lat-lon', 'center-distance']);
    // The nominal-sphere height is a reference detail, named as such, not a lead row.
    expect(m.motion).toEqual([]);
    expect(ids(m.reference)).toEqual(['height']);
    expect(m.reference[0].label).toBe('Height above reference sphere');
    expect(m.elements).toEqual([]);
    expect(m.elementsSummary).toBeNull();
    expect(m.heightReference).toBeNull();
  });

  it('leads with shape clearance and center distance near an irregular body; the sphere height is named in the details', () => {
    const m = buildInspector(facts({ name: 'OSIRIS-REx', surfaceAsset: null, surfaceState: undefined, reference: BENNU, surface: nearBennu,
      relative: { rangeKm: 0.2236, speedKmS: 0.0001, velocitySource: 'state' }, conic: conic({ ecc: 0.9, periapsisKm: 0.01 }),
      clearance: { surface: 'shape', valueKm: 0.0037, status: 'current', uncertaintyKm: 0.00002, convention: 'radial' } }));
    expect(m.context).toBe('general');
    expect(ids(m.primary)).toEqual(['clearance', 'relative-speed']);
    expect(ids(m.motion)).toContain('center-distance');
    expect(ids(m.motion)).not.toContain('height');
    expect(m.heightReference).toBeNull();
    const sphere = m.elements.find(r => r.id === 'height')!;
    expect(sphere).toMatchObject({ label: 'Height above reference sphere', value: '-76.4 m', qualifier: 'above 300.0 m reference sphere' });
    // A sub-decimetre model error is a bound, and named as the model's.
    expect(m.primary[0].qualifier).toBe('±<0.1 m');
    expect(m.primary[0].help).toMatch(/not uncertainty in this object's position/);
    // The camera's height above the nominal sphere is not height above Bennu.
    const cam = buildInspector(facts({ name: 'OSIRIS-REx', surfaceAsset: null, surfaceState: undefined, reference: BENNU, surface: nearBennu,
      clearance: { surface: 'shape', valueKm: 0.0037, status: 'current', convention: 'radial' },
      camera: { rangeKm: 0.007, height: { valueKm: -0.1795, surface: 'reference', status: 'current', bodyName: 'Bennu' } } }));
    expect(cam.view.find(r => r.id === 'camera-height')).toBeUndefined();
  });

  it('calls a near-surface conic a two-body estimate, with no claim about meeting the surface', () => {
    const m = buildInspector(facts({ surfaceAsset: null, surfaceState: undefined }));
    expect(m.context).toBe('general');
    expect(m.elementsSummary).toMatchObject({ title: 'Two-body orbit estimate', detail: '2028-12-15 10:04:00 UTC · J2000' });
    expect(m.elementsSummary!.help).toMatch(/not the actual trajectory and does not predict contact/);
    expect(JSON.stringify(m)).not.toMatch(/stay clear of the surface/);
  });

  it('gives landed and parked vehicles no orbital elements', () => {
    for (const state of ['landed', 'stationary'] as const) {
      const m = buildInspector(facts({ surfaceState: state, parked: state === 'stationary' }));
      expect(m.elementsSummary).toBeNull();
      expect(m.elements).toEqual([]);
    }
  });
});

describe('site classification from the scene (#349)', () => {
  // A rotating rock with a sampling-site marker, a parked lander and a
  // spacecraft, each held at a fixed point in the rock's rotating frame.
  function rock() {
    const u = new Universe();
    u.addBody(new Body({ name: 'Sun', classification: 'star', trajectory: new FixedPointTrajectory([0, 0, 0]), mu: 1.32712440041e11 }));
    u.addBody(new Body({ name: 'Rock', classification: 'asteroid', parentName: 'Sun', trajectory: new FixedPointTrajectory([1.5e8, 0, 0]),
      mass: 7.3e10, radii: [0.25, 0.25, 0.25], rotation: new UniformRotation(15400, 0, 0, 0, Math.PI / 2) }));
    const onRock = (name: string, classification: string) => u.addBody(new Body({ name, classification, parentName: 'Rock',
      trajectoryFrame: 'BODY_FIXED', trajectory: new FixedPointTrajectory([0.25, 0, 0]) }));
    onRock('Kingfisher', 'other');
    onRock('Lander', 'spacecraft');
    onRock('Flag', 'other');
    u.activities.replace('test', [{ version: 1, id: 'hop', name: 'Hop', kind: 'hop', vehicle: 'Flag', body: 'Rock', temporality: 'interval', start: -10, end: -5,
      provenance: { source: 't', version: '1', authority: 'observed', limitations: 'Test record.', timing: 'exact' } }]);
    return u;
  }
  it('marks a fixed non-vehicle point with no motion activities as a site, and keeps vehicles parked', () => {
    const u = rock();
    const at = (name: string) => inspectorMotionFacts(u, name, 0, { positionAvailable: true })!;
    expect(at('Kingfisher')).toMatchObject({ site: true, surfaceAsset: null, parked: false });
    // A spacecraft at a fixed surface point is a parked vehicle, not a site.
    expect(at('Lander')).toMatchObject({ site: false, parked: true });
    // An object with motion activities is a vehicle too.
    expect(at('Flag').site).toBe(false);
  });
});

describe('nominal radius and shape-model camera height (#349)', () => {
  it('calls a shape-model body\'s catalog radius nominal, and names a shape-model camera height', () => {
    const bennu = buildInspector(facts({ name: 'Bennu', classification: 'asteroid', reference: { name: 'Sun', classification: 'star' }, surfaceAsset: null,
      surface: null, radiiKm: [0.3, 0.3, 0.3], ownShapeModel: true,
      camera: { rangeKm: 0.3569, height: { valueKm: 0.112, status: 'current', bodyName: 'Bennu', surface: 'shape' } } }));
    expect(bennu.primary[0]).toMatchObject({ label: 'Nominal reference radius', value: '300.0 m' });
    expect(bennu.view.find(r => r.id === 'camera-height')).toMatchObject({ label: 'Camera height', qualifier: 'above shape model' });
    // While the camera moves: the latest nearby reading reads plainly, with the
    // same datum; only a lasting delay is marked, and it keeps the datum too.
    const cam = (h: Partial<CameraHeightFact>) => buildInspector(facts({ camera: { rangeKm: 10,
      height: { valueKm: 0.071, bodyName: 'Moon', surface: 'terrain', status: 'current', ...h } } })).view.find(r => r.id === 'camera-height');
    const sampling = [cam({}), cam({ status: 'held', ageMs: 30 }), cam({ status: 'held', ageMs: 400 }), cam({}), cam({ status: 'held', ageMs: 1200 })];
    expect(new Set(sampling.map(r => `${r?.status}|${r?.qualifier}`))).toEqual(new Set(['ok|above terrain']));
    expect(cam({ status: 'held', ageMs: 4000 })).toMatchObject({ status: 'approximate', value: '71.0 m', qualifier: 'above terrain · delayed' });
    expect(cam({ status: 'held', ageMs: 4000 })?.help).toMatch(/read 4\.0 s ago/);
    // No reading yet: the row stays, with the same label, and says it is sampling.
    expect(cam({ status: 'pending', valueKm: null })).toMatchObject({ label: 'Camera height above the Moon', status: 'pending', value: null, qualifier: 'sampling terrain' });
    // No terrain here: unavailable with the reason, never the reference figure in its place.
    expect(cam({ status: 'uncovered', valueKm: null, reason: 'no terrain data here' })).toMatchObject({ status: 'unavailable', value: null, qualifier: 'no terrain data here' });
    // A shape model's row is kept while a query is in flight.
    const shapeCam = buildInspector(facts({ name: 'Bennu', classification: 'asteroid', reference: { name: 'Sun', classification: 'star' }, surfaceAsset: null,
      surface: null, radiiKm: [0.3, 0.3, 0.3], ownShapeModel: true, camera: { rangeKm: 0.05, height: { valueKm: null, status: 'pending', bodyName: 'Bennu', surface: 'shape' } } }));
    expect(shapeCam.view.find(r => r.id === 'camera-height')).toMatchObject({ status: 'pending', value: null, qualifier: 'querying shape model' });
    const moon = buildInspector(facts({ name: 'Moon', classification: 'moon', reference: { name: 'Earth' }, surfaceAsset: null, radiiKm: [1737.4, 1737.4, 1737.4] }));
    expect(moon.primary[0].label).toBe('Mean radius');
  });
});
