/**
 * Body-fixed orientation of solar-system bodies (#118).
 *
 * A planet or moon's rendered globe must sit in the same body-fixed frame the
 * SPICE-backed analysis uses (sub-points, footprints, event finders), so the
 * checks here compare against CSPICE's own IAU_<BODY> frames rather than
 * against a hand-tuned snapshot:
 *
 *   - `Builtin` rotations with a PCK loaded ARE the SPICE frame: the body→world
 *     orientation the renderer composes equals pxform(IAU_<BODY>, ECLIPJ2000).
 *   - The SPICE-free analytical fallback puts the pole and prime meridian where
 *     the PCK does (this is what catches a pole-convention mistake, e.g. an
 *     axial tilt w.r.t. the orbit fed in as an inclination from the J2000
 *     equator — the Europa Clipper Jupiter bug, ~25° off).
 *   - With SPICE present but no orientation data, `Builtin` falls back to the
 *     analytical model instead of producing a rotation that throws per frame.
 *   - The SPICE-free Earth is the analytical Earth-fixed frame (precession,
 *     nutation and GMST), so Earth-fixed and J2000 inputs land on the same
 *     point of the drawn globe.
 *   - Every hand-authored `Uniform` rotation left in the bundled catalogs for a
 *     body the PCK knows still agrees with the PCK pole.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHeritageSpice } from '@cosmolabe/frames';
import type { RotationMatrix, SpiceInstance, Vec3 } from '../spice-injection.js';
import { furnishKernels } from './_harness/kernels.js';
import { CatalogLoader, type CatalogItem, type CatalogJson } from '../catalog/CatalogLoader.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { UniformRotation } from '../rotations/UniformRotation.js';
import { IauMoonRotation } from '../rotations/IauMoonRotation.js';
import { EarthOrientationRotation } from '../rotations/EarthOrientationRotation.js';
import type { RotationModel } from '../rotations/RotationModel.js';
import { composeBodyToWorldQuat, rotateVecByQuat, subPointOf } from '../kinematics.js';
import { quatToMat3, mat3Mul, mat3Transpose, mat3Vec } from '../frames/mat3.js';
import { BODY_FIXED, DEFAULT_FRAMES } from '../frames/FrameRegistry.js';
import { j2000ToEarthFixed } from '../frames/earthOrientation.js';
import { Universe } from '../Universe.js';
import { Body } from '../Body.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import { etFromCalendarString } from '../time.js';

const DEG = 180 / Math.PI;

/** Bodies with an IAU orientation model in pck00010.tpc. */
const PCK_BODIES = [
  'Sun', 'Mercury', 'Venus', 'Earth', 'Moon', 'Mars', 'Phobos', 'Deimos',
  'Jupiter', 'Io', 'Europa', 'Ganymede', 'Callisto',
  'Saturn', 'Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Iapetus', 'Phoebe',
  'Uranus', 'Neptune', 'Pluto',
];

/** Bodies with an entry in the loader's analytical IAU table. */
const ANALYTICAL_BODIES = [
  'Sun', 'Mercury', 'Venus', 'Earth', 'Moon', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune', 'Pluto',
];

function angleDeg(a: Vec3, b: Vec3): number {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const na = Math.hypot(...a), nb = Math.hypot(...b);
  return Math.acos(Math.max(-1, Math.min(1, dot / (na * nb)))) * DEG;
}

/** Body-fixed axis `v` expressed in J2000, from a rotation model. */
function axisInJ2000(rot: RotationModel, v: Vec3, et: number): Vec3 {
  const inSource = mat3Vec(mat3Transpose(quatToMat3(rot.rotationAt(et))), v);
  const toJ2000 = DEFAULT_FRAMES.rotation(rot.sourceFrame, 'J2000', et)!;
  return mat3Vec(toJ2000, inSource);
}

function loadRotation(loader: CatalogLoader, item: Partial<CatalogItem>): RotationModel | undefined {
  const json: CatalogJson = {
    items: [{ name: 'X', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, ...item } as CatalogItem],
  };
  return loader.load(json).bodies[0].rotation;
}

describe('SPICE-backed body-fixed orientation', () => {
  let spice: SpiceInstance;
  const epochs = [
    0,
    etFromCalendarString('2004-07-01T00:00:00Z'),
    etFromCalendarString('2031-03-06T12:00:00Z'), // Europa Clipper science phase
  ];

  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnishKernels(spice, ['naif0012.tls', 'pck00010.tpc']);
  });

  for (const trajectoryFrame of ['J2000', 'ECLIPJ2000'] as const) {
    it(`Builtin rotation equals pxform(IAU_<BODY>) through the render composition (trajectoryFrame ${trajectoryFrame})`, () => {
      const loader = new CatalogLoader(spice);
      for (const name of PCK_BODIES) {
        const rot = loadRotation(loader, { name, trajectoryFrame, rotationModel: { type: 'Builtin' } });
        expect(rot, name).toBeInstanceOf(SpiceRotation);
        const iau = `IAU_${name.toUpperCase()}`;
        for (const et of epochs) {
          // What BodyMesh applies to the globe: body-fixed → EclipticJ2000.
          const q = composeBodyToWorldQuat(rot!.rotationAt(et), rot!.sourceFrame, 'EclipticJ2000', et);
          const truth: RotationMatrix = spice.pxform(iau, 'ECLIPJ2000', et);
          for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec3[]) {
            const rendered = rotateVecByQuat(axis, q);
            const expected = mat3Vec(truth, axis);
            // 1e-6 rad ≈ 0.2″ — quaternion round-trip noise only.
            expect(angleDeg(rendered, expected) / DEG, `${name} axis ${axis} @ ${et}`).toBeLessThan(1e-6);
          }
        }
      }
    });
  }

  it('Spice rotation defaults to IAU_<BODY>', () => {
    const loader = new CatalogLoader(spice);
    const rot = loadRotation(loader, { name: 'Jupiter', trajectoryFrame: 'J2000', rotationModel: { type: 'Spice' } });
    const m = spice.pxform('J2000', 'IAU_JUPITER', epochs[2]);
    const q = quatToMat3(rot!.rotationAt(epochs[2]));
    for (let i = 0; i < 9; i++) expect(q[i]).toBeCloseTo(m[i], 9);
  });

  it('default body-fixed frame names normalise like the frame registry (multi-word, hyphens, padding)', () => {
    // Record the frame each rotation asks SPICE for; answer with identity.
    const asked: string[] = [];
    const recorder = {
      furnish: async () => {},
      str2et: () => 0,
      bodn2c: () => null,
      pxform: (_from: string, to: string) => { asked.push(to); return [1, 0, 0, 0, 1, 0, 0, 0, 1]; },
    } as unknown as SpiceInstance;
    const loader = new CatalogLoader(recorder);
    for (const type of ['Spice', 'Builtin']) {
      for (const [name, frame] of [['Ingenuity Heli', 'IAU_INGENUITY_HELI'], [' Comet-Wild 2 ', 'IAU_COMET_WILD_2']]) {
        asked.length = 0;
        const rot = loadRotation(loader, { name, trajectoryFrame: 'J2000', rotationModel: { type } });
        expect(rot, `${type} ${name}`).toBeInstanceOf(SpiceRotation);
        rot!.rotationAt(0);
        expect(asked.at(-1), `${type} ${name}`).toBe(frame);
      }
    }
    // An explicit Builtin frame name is normalised the same way.
    asked.length = 0;
    loadRotation(loader, { name: 'Moon', rotationModel: { type: 'Builtin', name: 'IAU Moon' } })!.rotationAt(0);
    expect(asked.at(-1)).toBe('IAU_MOON');
  });

  it('analytical IAU fallback puts pole and prime meridian where the PCK does', () => {
    const loader = new CatalogLoader();
    // The Moon and Earth have models of their own, checked below.
    for (const name of ANALYTICAL_BODIES.filter((n) => n !== 'Moon' && n !== 'Earth')) {
      const rot = loadRotation(loader, { name, rotationModel: { type: 'Builtin' } });
      expect(rot, name).toBeInstanceOf(UniformRotation);
      const iauToJ2000 = spice.pxform(`IAU_${name.toUpperCase()}`, 'J2000', 0);
      const pole = angleDeg(axisInJ2000(rot!, [0, 0, 1], 0), mat3Vec(iauToJ2000, [0, 0, 1]));
      const meridian = angleDeg(axisInJ2000(rot!, [1, 0, 0], 0), mat3Vec(iauToJ2000, [1, 0, 0]));
      // The table is the constant-rate baseline. The PCK adds periodic terms
      // it omits: ~0.7° for Neptune.
      expect(pole, `${name} pole`).toBeLessThan(1);
      expect(meridian, `${name} prime meridian`).toBeLessThan(1);
    }
  });

  // The Moon's periodic terms are its 1.5° tilt to the ecliptic pole and ~12°
  // of prime meridian by 2028; without them the Sun sits on the horizon at the
  // south pole all year. The fallback carries them, so it is the PCK frame.
  it('analytical Moon is IAU_MOON, periodic terms included', () => {
    const rot = loadRotation(new CatalogLoader(), { name: 'Moon', rotationModel: { type: 'Builtin', name: 'IAU_MOON' } });
    expect(rot).toBeInstanceOf(IauMoonRotation);
    for (const et of [...epochs, etFromCalendarString('2028-12-15T10:04:00Z')]) {
      const iauToJ2000 = spice.pxform('IAU_MOON', 'J2000', et);
      for (const axis of [[1, 0, 0], [0, 0, 1]] as Vec3[]) {
        expect(angleDeg(axisInJ2000(rot!, axis, et), mat3Vec(iauToJ2000, axis)), `axis ${axis} @ ${et}`).toBeLessThan(1e-6);
      }
    }
  });

  // Earth's imagery and geographic coordinates are Earth-fixed, so its
  // fallback is the registry's SPICE-free ITRF (polar motion neglected: PEF),
  // not the constant-rate IAU model, which drifts ~0.4° in longitude by 2026.
  it('analytical Earth is the SPICE-free Earth-fixed frame, and stays near IAU_EARTH', () => {
    const rot = loadRotation(new CatalogLoader(), { name: 'Earth', rotationModel: { type: 'Builtin' } });
    expect(rot).toBeInstanceOf(EarthOrientationRotation);
    expect(rot!.bodyFixedFrame).toBeUndefined();
    for (const et of [...epochs, etFromCalendarString('2026-06-01T00:00:00Z')]) {
      const iauToJ2000 = spice.pxform('IAU_EARTH', 'J2000', et);
      expect(angleDeg(axisInJ2000(rot!, [0, 0, 1], et), mat3Vec(iauToJ2000, [0, 0, 1])), `pole @ ${et}`).toBeLessThan(1);
      expect(angleDeg(axisInJ2000(rot!, [1, 0, 0], et), mat3Vec(iauToJ2000, [1, 0, 0])), `meridian @ ${et}`).toBeLessThan(1);
    }
  });

  it('Europa Clipper Jupiter sits in the Galilean system, not tilted ~25° off it', () => {
    const catalog = JSON.parse(readFileSync(join(__dirname, '../../../../apps/viewer/test-catalogs/europa-clipper.json'), 'utf8')) as CatalogJson;
    const loader = new CatalogLoader(spice);
    const flatten = (items: CatalogItem[]): CatalogItem[] => items.flatMap((i) => [i, ...flatten(i.items ?? [])]);
    const byName = new Map(flatten(catalog.items ?? []).map((i) => [i.name, i]));
    const et = epochs[2];
    const jupiterPole = mat3Vec(spice.pxform('IAU_JUPITER', 'J2000', et), [0, 0, 1]);
    for (const name of ['Jupiter', 'Io', 'Europa', 'Ganymede', 'Callisto']) {
      const item = byName.get(name)!;
      const rot = loadRotation(loader, { name, trajectoryFrame: item.trajectoryFrame, rotationModel: item.rotationModel });
      const pole = axisInJ2000(rot!, [0, 0, 1], et);
      // The Galilean moons orbit within ~0.5° of Jupiter's equator and are
      // tidally locked, so their spin poles all lie within ~1° of Jupiter's.
      expect(angleDeg(pole, jupiterPole), name).toBeLessThan(1);
    }
  });
});

describe('Builtin rotation with SPICE but no orientation data', () => {
  it('falls back to the analytical model instead of a rotation that throws', () => {
    const noPck = {
      furnish: async () => {},
      pxform: () => { throw new Error('SPICE(FRAMEDATANOTFOUND): insufficient orientation data'); },
      str2et: () => 0,
      bodn2c: () => null,
    } as unknown as SpiceInstance;
    const loader = new CatalogLoader(noPck);
    const rot = loadRotation(loader, { name: 'Jupiter', trajectoryFrame: 'J2000', rotationModel: { type: 'Builtin' } });
    expect(rot).toBeInstanceOf(UniformRotation);
    expect(() => rot!.rotationAt(0)).not.toThrow();
  });
});

describe('SPICE-free Earth: rendered orientation and placement', () => {
  const epochs = [
    0,
    etFromCalendarString('2004-04-06T07:51:28Z'),
    etFromCalendarString('2026-12-18T00:00:00Z'),
    etFromCalendarString('2031-03-06T12:00:00Z'),
  ];
  const DEG_RAD = Math.PI / 180;
  // A point on the equator-ish surface, Earth-fixed km (Vallado example 3-15).
  const surface: Vec3 = [-1033.479383, 7901.2952754, 6380.3565958];

  /** Earth-fixed → ECLIPJ2000 from the analytical theory alone. */
  function earthFixedToEcliptic(et: number) {
    return mat3Mul(DEFAULT_FRAMES.rotation('J2000', 'ECLIPJ2000', et)!, mat3Transpose(j2000ToEarthFixed(et)));
  }

  for (const trajectoryFrame of ['J2000', 'ECLIPJ2000'] as const) {
    it(`the drawn globe is the analytical Earth-fixed frame (trajectoryFrame ${trajectoryFrame})`, () => {
      const rot = loadRotation(new CatalogLoader(), { name: 'Earth', trajectoryFrame, rotationModel: { type: 'Builtin' } })!;
      for (const et of epochs) {
        // What BodyMesh applies to the globe: body-fixed → EclipticJ2000.
        const q = composeBodyToWorldQuat(rot.rotationAt(et), rot.sourceFrame, 'EclipticJ2000', et);
        const truth = earthFixedToEcliptic(et);
        for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec3[]) {
          expect(angleDeg(rotateVecByQuat(axis, q), mat3Vec(truth, axis)) * DEG_RAD, `axis ${axis} @ ${et}`).toBeLessThan(1e-6);
        }
      }
    });
  }

  it('puts a body-fixed child and the same point given in J2000 in one place, at one longitude', () => {
    const u = new Universe();
    u.loadCatalog({ name: 'earth', items: [{ name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, rotationModel: { type: 'Builtin' } }] } as unknown as CatalogJson);
    expect(u.getBody('Earth')!.rotation).toBeInstanceOf(EarthOrientationRotation);
    u.addBody(new Body({ name: 'Station', parentName: 'Earth', trajectory: new FixedPointTrajectory(surface, { frame: BODY_FIXED }) }));
    const lookup = (n: string) => u.getBody(n);
    const lonDeg = Math.atan2(surface[1], surface[0]) * DEG;
    const latDeg = Math.asin(surface[2] / Math.hypot(...surface)) * DEG;
    for (const et of epochs) {
      // An embedding host's J2000 state for the same Earth-fixed point (#305).
      const j2000 = mat3Vec(mat3Transpose(j2000ToEarthFixed(et)), surface);
      const name = `Host sample ${et}`;
      u.addBody(new Body({ name, parentName: 'Earth', trajectory: new FixedPointTrajectory(j2000, { frame: 'J2000' }) }));
      const station = u.absolutePositionOf('Station', et);
      const sample = u.absolutePositionOf(name, et);
      expect(Math.hypot(station[0] - sample[0], station[1] - sample[1], station[2] - sample[2]), `@ ${et}`).toBeLessThan(1e-6);
      expect(Math.hypot(...station.map((c, i) => c - mat3Vec(earthFixedToEcliptic(et), surface)[i]))).toBeLessThan(1e-6);
      const sub = subPointOf(lookup, name, et, u.frames)!;
      expect(sub.lon, `lon @ ${et}`).toBeCloseTo(lonDeg, 9);
      expect(sub.lat, `lat @ ${et}`).toBeCloseTo(latDeg, 9);
    }
  });

  it('leaves the same J2000 sample ~0.4° off in longitude by 2026 under the constant-rate IAU model it replaced', () => {
    const iau = new UniformRotation(86164.0905, 0, 190.147 * DEG_RAD, 0, Math.PI / 2);
    const et = epochs[2]!;
    const j2000 = mat3Vec(mat3Transpose(j2000ToEarthFixed(et)), surface);
    const bf = rotateVecByQuat(j2000, iau.rotationAt(et));
    const dLon = (Math.atan2(bf[1], bf[0]) - Math.atan2(surface[1], surface[0])) * DEG;
    expect(Math.abs(dLon)).toBeGreaterThan(0.3);
  });
});

describe('SPICE-free Earth with SPICE loaded but no Earth orientation data', () => {
  let spice: SpiceInstance;
  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnishKernels(spice, ['naif0012.tls']); // no text or binary PCK
  });

  it('falls back to the analytical Earth, and IAU_EARTH, ITRF93 and the globe agree', () => {
    const u = new Universe(spice);
    u.loadCatalog({ name: 'earth', items: [{ name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, trajectoryFrame: 'J2000', rotationModel: { type: 'Builtin' } }] } as unknown as CatalogJson);
    const rot = u.getBody('Earth')!.rotation!;
    expect(rot).toBeInstanceOf(EarthOrientationRotation);
    for (const et of [0, etFromCalendarString('2026-12-18T00:00:00Z')]) {
      const globe = mat3Transpose(j2000ToEarthFixed(et));
      const diff = (m: readonly number[]) => Math.max(...m.map((v, i) => Math.abs(v - globe[i]!)));
      // IAU_EARTH resolves through the drawn globe, as the IAU fallback did.
      expect(diff(u.frames.toICRF('IAU_EARTH', et)!), `IAU_EARTH @ ${et}`).toBeLessThan(1e-12);
      // ITRF93 has no binary PCK behind it, so it is the same analytical frame.
      expect(diff(u.frames.toICRF('ITRF93', et)!), `ITRF93 @ ${et}`).toBeLessThan(1e-12);
      expect(diff(mat3Transpose(quatToMat3(rot.rotationAt(et))))).toBeLessThan(1e-9);
    }
  });
});

describe('bundled catalogs: remaining Uniform rotations agree with the IAU pole', () => {
  let spice: SpiceInstance;
  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnishKernels(spice, ['naif0012.tls', 'pck00010.tpc']);
  });

  const dirs = [
    join(__dirname, '../../../../apps/viewer/test-catalogs'),
    join(__dirname, '../../../../apps/viewer/test-catalogs/base'),
    join(__dirname, '../builtin-catalogs'),
  ];

  it('every hand-authored Uniform pole for a PCK body is within 2° of the PCK pole', () => {
    const loader = new CatalogLoader();
    const checked: string[] = [];
    const walk = (file: string, items: CatalogItem[]) => {
      for (const item of items) {
        const spec = item.rotationModel;
        const pckName = PCK_BODIES.find((b) => b.toUpperCase() === item.name.toUpperCase());
        if (spec?.type === 'Uniform' && pckName) {
          const rot = loadRotation(loader, { name: item.name, rotationModel: spec })!;
          const truth = mat3Vec(spice.pxform(`IAU_${pckName.toUpperCase()}`, 'J2000', 0), [0, 0, 1]);
          expect(angleDeg(axisInJ2000(rot, [0, 0, 1], 0), truth), `${file}: ${item.name}`).toBeLessThan(2);
          checked.push(`${file}:${item.name}`);
        }
        walk(file, item.items ?? []);
      }
    };
    for (const dir of dirs) {
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        const json = JSON.parse(readFileSync(join(dir, f), 'utf8')) as CatalogJson;
        walk(f, json.items ?? []);
      }
    }
    // Guard against the walk silently finding nothing (e.g. a moved directory).
    expect(checked.length).toBeGreaterThan(0);
  });

  it('gives no rotation, and says why, for bodies only a SPICE kernel can orient', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const name of ['Triton', 'Charon', 'Ceres', 'Miranda', 'Ariel', 'Umbriel', 'Titania', 'Oberon']) {
      expect(loadRotation(new CatalogLoader(), { name, rotationModel: { type: 'Builtin' } }), name).toBeUndefined();
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining(`${name}: no rotation available`));
    }
    log.mockRestore();
  });
});
