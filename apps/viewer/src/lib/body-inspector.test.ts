import { describe, expect, it } from 'vitest';
import { geodeticToBodyFixed } from '@cosmolabe/core';
import {
  buildInspector, classifyContext, referenceDatum, surfaceKinematics, surfaceMotionState, formatHeading,
  type InspectorFacts, type Readout,
} from './body-inspector';

const MOON = { name: 'Moon', classification: 'moon', meanRadiusKm: 1737.4 };
const sphere = referenceDatum(undefined, [1737.4, 1737.4, 1737.4])!;

function facts(over: Partial<InspectorFacts> = {}): InspectorFacts {
  return {
    name: 'Polaris-B', classification: 'spacecraft', parent: MOON, surfaceRelative: true, positionAvailable: true,
    surface: { latDeg: -89.4, lonDeg: 30, heightKm: -0.3, datumLabel: 'reference sphere', groundSpeedKmS: 0.0123, verticalSpeedKmS: -0.0011, headingDeg: 135 },
    surfaceState: 'flight',
    terrain: { clearanceKm: 0.2345, status: 'sampled' },
    relative: { rangeKm: 1737.1, speedKmS: 0.0668 },
    conic: { ecc: 0.9985, periapsisKm: 1.3 },
    camera: { rangeKm: 17.7, height: { valueKm: 3.2, sampled: true } },
    ...over,
  };
}
const ids = (rows: readonly Readout[]) => rows.map(r => r.id);
const value = (rows: readonly Readout[], id: string) => rows.find(r => r.id === id)?.value;

describe('classifyContext', () => {
  it('reads catalog semantics before motion', () => {
    expect(classifyContext(facts())).toBe('surface');
    expect(classifyContext(facts({ classification: 'moon', surfaceRelative: false }))).toBe('natural');
    expect(classifyContext(facts({ surfaceRelative: false, parent: { name: 'Sun', classification: 'star' } }))).toBe('deep-space');
    expect(classifyContext(facts({ surfaceRelative: false, conic: { ecc: 0.01, periapsisKm: 1850 } }))).toBe('orbit');
    expect(classifyContext(facts({ surfaceRelative: false, conic: { ecc: 1.4, periapsisKm: 1850 } }))).toBe('flyby');
    // A bound conic through the surface (a descent) is not an orbit.
    expect(classifyContext(facts({ surfaceRelative: false }))).toBe('general');
  });

  it('keeps the last context inside the hysteresis bands and while state is missing', () => {
    const near = (ecc: number) => facts({ surfaceRelative: false, conic: { ecc, periapsisKm: 5000 } });
    expect(classifyContext(near(1.004), 'orbit')).toBe('orbit');
    expect(classifyContext(near(0.996), 'flyby')).toBe('flyby');
    expect(classifyContext(near(1.02), 'orbit')).toBe('flyby');
    const grazing = facts({ surfaceRelative: false, conic: { ecc: 0.1, periapsisKm: 1737.4 * 0.995 } });
    expect(classifyContext(grazing, 'orbit')).toBe('orbit');
    expect(classifyContext(grazing)).toBe('general');
    expect(classifyContext(facts({ surfaceRelative: false, positionAvailable: false, conic: null }), 'orbit')).toBe('orbit');
  });
});

describe('surfaceMotionState', () => {
  const at = (x: number) => ({ xKm: 1737.4 + x, yKm: 0, zKm: 0 });
  it('reads motion across the window, then clearance once still', () => {
    expect(surfaceMotionState([at(0), at(0.002), at(0.004)], 0.2)).toBe('flight');
    expect(surfaceMotionState([at(0), at(0), at(0.0001)], 0.0002)).toBe('landed');
    expect(surfaceMotionState([at(0), at(0), at(0)], 0.005)).toBe('hovering');
    expect(surfaceMotionState([at(0), at(0), at(0)], null)).toBe('stationary');
    expect(surfaceMotionState([at(0), null, at(0)], 0)).toBe('unknown');
  });
});

describe('referenceDatum', () => {
  it('prefers a supported terrain datum and never invents one for a triaxial body', () => {
    expect(referenceDatum(sphere.datum, undefined)?.label).toBe('reference sphere');
    expect(referenceDatum(undefined, [3396.2, 3396.2, 3376.2])?.label).toBe('reference ellipsoid');
    const triaxial = referenceDatum(undefined, [10, 8, 6])!;
    expect(triaxial.label).toBe('mean-radius sphere');
    expect(triaxial.datum.referenceShape).toEqual({ kind: 'sphere', radiusKm: 8 });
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
    expect(k.groundSpeedKmS!).toBeCloseTo(3389.5 * 0.0001 * Math.PI / 180, 4);
    const east = point(18.4, 77.4001, 0.01);
    expect(surfaceKinematics(p0, [0, 1, 2].map(i => east[i] - p0[i]), mars)!.headingDeg!).toBeCloseTo(90, 2);
  });

  it('gives no heading when not moving, and no motion without a velocity', () => {
    const p0 = point(-30, 10, 0);
    expect(surfaceKinematics(p0, [0, 0, 0], mars)!.headingDeg).toBeNull();
    const still = surfaceKinematics(p0, null, mars)!;
    expect([still.groundSpeedKmS, still.verticalSpeedKmS, still.headingDeg]).toEqual([null, null, null]);
  });
});

describe('buildInspector', () => {
  it('leads a low surface flight with terrain clearance and ground speed, keeping orbit data advanced', () => {
    const m = buildInspector(facts());
    expect(m.subtitle).toBe('Spacecraft · Moon · Surface flight');
    expect(ids(m.primary)).toEqual(['clearance', 'ground-speed']);
    // The Finder's formatter: 234.5 m, not 234 m.
    expect(value(m.primary, 'clearance')).toBe('234.5 m');
    expect(value(m.primary, 'ground-speed')).toBe('12.3 m/s');
    expect(ids(m.motion)).toEqual(['lat-lon', 'height', 'vertical-speed', 'heading']);
    expect(value(m.motion, 'vertical-speed')).toBe('−1.1 m/s');
    expect(value(m.motion, 'heading')).toBe('135° SE');
    // Centre distance and inertial speed are not lead facts for a surface flight.
    expect(ids(m.trajectory)).toEqual(['center-distance', 'relative-speed']);
    expect(m.trajectory[1].label).toBe('Inertial speed relative to Moon');
    expect(m.elementsNote).toMatch(/do not describe a surface flight/);
    expect(ids(m.view)).toEqual(['camera-distance', 'camera-height']);
  });

  it('shows an honest unavailable clearance rather than a reference-sphere value', () => {
    const none = buildInspector(facts({ terrain: { clearanceKm: null, status: 'no-terrain' } }));
    expect(none.primary[0]).toMatchObject({ id: 'clearance', value: null, status: 'unavailable', qualifier: 'No terrain loaded here' });
    expect(buildInspector(facts({ terrain: { clearanceKm: null, status: 'loading' } })).primary[0].status).toBe('pending');
    // Ground speed is unknown, not relabelled inertial speed.
    const noVelocity = buildInspector(facts({ surface: { ...facts().surface!, groundSpeedKmS: null, verticalSpeedKmS: null, headingDeg: null } }));
    expect(value(noVelocity.primary, 'ground-speed')).toBeNull();
  });

  it('leads a landed asset with its location and elevation', () => {
    const m = buildInspector(facts({ surfaceState: 'landed', surface: { ...facts().surface!, groundSpeedKmS: 0, headingDeg: null } }));
    expect(m.subtitle).toBe('Spacecraft · Moon · Landed');
    expect(ids(m.primary)).toEqual(['lat-lon', 'height']);
    expect(m.primary[1]).toMatchObject({ label: 'Elevation', qualifier: 'above reference sphere' });
    expect(value(m.primary, 'lat-lon')).toBe('89.400° S, 30.000° E');
  });

  it('leads an orbiter with altitude and orbital speed', () => {
    const m = buildInspector(facts({ name: 'LRO', surfaceRelative: false, conic: { ecc: 0.01, periapsisKm: 1780 }, relative: { rangeKm: 1787.4, speedKmS: 1.63 },
      surface: { ...facts().surface!, heightKm: 50 }, speAngleDeg: 42 }));
    expect(m.context).toBe('orbit');
    expect(m.subtitle).toBe('Spacecraft · Moon · Orbiting');
    expect(m.primary.map(r => [r.label, r.value])).toEqual([['Altitude', '50.0 km'], ['Orbital speed', '1.63 km/s']]);
    expect(ids(m.motion)).toEqual(['center-distance', 'lat-lon', 'spe']);
    expect(m.trajectory).toEqual([]);
    expect(m.elementsNote).toMatch(/^Osculating/);
  });

  it('leads a cruising spacecraft with heliocentric distance and speed', () => {
    const m = buildInspector(facts({ name: 'Psyche', surfaceRelative: false, parent: { name: 'Sun', classification: 'star' },
      heliocentric: { rangeKm: 3.1e8, speedKmS: 21.4 }, earthRangeKm: 2.5e8, speAngleDeg: 3, surface: null }));
    expect(m.context).toBe('deep-space');
    expect(ids(m.primary)).toEqual(['heliocentric-distance', 'heliocentric-speed']);
    expect(value(m.primary, 'heliocentric-distance')).toBe('2.072 AU');
    expect(ids(m.motion)).toEqual(['earth-distance', 'spe']);
    expect(m.motion[1].qualifier).toBe('Near solar conjunction');
  });

  it('describes a natural body with physical and orbital facts, without spacecraft labels', () => {
    const m = buildInspector(facts({ name: 'Moon', classification: 'moon', surfaceRelative: false, parent: { name: 'Earth', classification: 'planet', meanRadiusKm: 6371 },
      radiiKm: [1737.4, 1737.4, 1737.4], relative: { rangeKm: 384400, speedKmS: 1.02 }, heliocentric: { rangeKm: 1.5e8, speedKmS: 30 }, speAngleDeg: 80 }));
    expect(m.subtitle).toBe('Moon · Earth');
    expect(ids(m.primary)).toEqual(['mean-radius', 'center-distance']);
    expect(ids(m.motion)).toEqual(['relative-speed', 'heliocentric-distance']);
    expect([...m.primary, ...m.motion, ...m.trajectory].some(r => r.id === 'spe' || r.id === 'clearance')).toBe(false);
  });

  it('dashes the lead values and drops derived rows while position is unavailable', () => {
    const m = buildInspector(facts({ surfaceRelative: false, positionAvailable: false, conic: null }), 'orbit');
    expect(m.context).toBe('orbit');
    expect(m.primary.map(r => r.value)).toEqual([null, null]);
    expect(m.primary.every(r => r.qualifier === 'No position now')).toBe(true);
    expect(m.motion).toEqual([]);
    expect(m.trajectory).toEqual([]);
  });

  it('marks object heights, not camera heights, as heights', () => {
    const m = buildInspector(facts());
    expect([...m.primary, ...m.motion, ...m.view].filter(r => r.height).map(r => r.id)).toEqual(['clearance', 'height']);
  });
});

describe('formatHeading', () => {
  it('names the nearest compass point', () => {
    expect(formatHeading(0)).toBe('0° N');
    expect(formatHeading(359.6)).toBe('0° N');
    expect(formatHeading(200)).toBe('200° S');
  });
});
