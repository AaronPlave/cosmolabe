/**
 * Structured faults (#43): an unavailable state says why, with the coverage
 * window that explains it, the epoch, and the kernel that would have
 * supplied it, rather than a bare null or a SPICE error string.
 *
 * The SPICE half runs on real Cassini SOI kernels: the reconstructed-attitude
 * CK covers 2004 days 183–185, the SCPSE SPK days 179–185, so day 181 is a
 * body whose position is valid and whose attitude has run out — the case the
 * issue's acceptance names.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { Universe } from '../Universe.js';
import { Body } from '../Body.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { StateUnavailableError, intersectCoverage, coverageAround, type StateAvailability } from '../availability.js';
import { subPointAt, bodyFixedSpeedAt, subPointOf, type BodyLookup } from '../kinematics.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import type { Quaternion, RotationModel } from '../rotations/RotationModel.js';
import type { CatalogJson } from '../catalog/CatalogLoader.js';
import { kernelArrayBuffer } from './_harness/kernels.js';

const KERNEL_DIR = join(__dirname, '../../../../kernels/test-data');
const CASSINI_DIR = join(KERNEL_DIR, 'cassini');
const SOI_CK = join(CASSINI_DIR, '04183_04185ra.bc');
const SOI_SPK = '040629AP_SCPSE_04179_04185.bsp';
const HAS_SOI_CK = existsSync(SOI_CK) && statSync(SOI_CK).size > 100_000;

describe('coverage helpers', () => {
  it('intersects two window lists', () => {
    expect(intersectCoverage(
      [{ start: 0, end: 10 }, { start: 20, end: 30 }],
      [{ start: 5, end: 25 }, { start: 28, end: 40 }],
    )).toEqual([{ start: 5, end: 10 }, { start: 20, end: 25 }, { start: 28, end: 30 }]);
    expect(intersectCoverage([{ start: 0, end: 1 }], [{ start: 2, end: 3 }])).toEqual([]);
  });

  it('finds the window around an epoch', () => {
    const c = [{ start: 0, end: 10 }, { start: 20, end: 30 }];
    expect(coverageAround(c, 5)).toEqual({ containing: c[0] });
    expect(coverageAround(c, 15)).toEqual({ before: c[0], after: c[1] });
    expect(coverageAround(c, -1)).toEqual({ before: undefined, after: c[0] });
    expect(coverageAround(c, 31)).toEqual({ before: c[1] });
  });
});

describe.skipIf(!HAS_SOI_CK)('SPICE attitude and position faults (real Cassini kernels)', () => {
  let spice: HeritageSpice;
  let ckStart: number;
  let ckEnd: number;
  const furnish = (dir: string, f: string) =>
    spice.furnish({ type: 'buffer', data: kernelArrayBuffer(readFileSync(join(dir, f))), filename: f });

  beforeAll(async () => {
    spice = await createHeritageSpice();
    await furnish(KERNEL_DIR, 'naif0012.tls');
    await furnish(KERNEL_DIR, 'pck00010.tpc');
    await furnish(CASSINI_DIR, 'cas_v43.tf');
    await furnish(CASSINI_DIR, 'cas00172.tsc');
    await furnish(CASSINI_DIR, SOI_SPK);
    await furnish(CASSINI_DIR, '04183_04185ra.bc');
    const windows = spice.ckcov(-82000);
    ckStart = windows[0].start;
    ckEnd = windows[windows.length - 1].end;
  });

  const busRotation = (ckId?: number) => new SpiceRotation(spice, 'CASSINI_SC_COORD', 'J2000', undefined, undefined, { ckId });

  it('names the C-kernel behind the attitude, with its own windows', () => {
    expect(spice.ckSources(-82000)).toEqual([{ kernel: '04183_04185ra.bc', coverage: spice.ckcov(-82000) }]);
    expect(spice.ckSources(-999000)).toEqual([]);
    expect(busRotation(-82000).kernels?.map(k => k.kernel)).toEqual(['04183_04185ra.bc']);
  });

  it('names the SP-kernel behind a position', () => {
    const sources = spice.spkSources(-82);
    expect(sources.map(s => s.kernel)).toEqual([SOI_SPK]);
    expect(sources[0].coverage[0].start).toBeLessThan(ckStart);
  });

  it('reports available attitude with its coverage and source', () => {
    const et = (ckStart + ckEnd) / 2;
    const a = busRotation(-82000).availabilityAt(et);
    expect(a).toMatchObject({ available: true, epoch: et });
    expect(a.coverage?.length).toBeGreaterThan(0);
    expect(a.kernels?.[0].kernel).toBe('04183_04185ra.bc');
  });

  it('reports an epoch before the CK as before-coverage, with window, epoch and kernel', () => {
    const et = ckStart - 86400;
    const rotation = busRotation(-82000);
    const a = rotation.availabilityAt(et);
    expect(a).toMatchObject({ available: false, reason: 'before-coverage', epoch: et });
    expect(a.coverage?.[0].start).toBe(ckStart);
    expect(a.kernels?.map(k => k.kernel)).toEqual(['04183_04185ra.bc']);
    expect(a.message).toMatch(/CASSINI_SC_COORD/);
    let thrown: unknown;
    try { rotation.rotationAt(et); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(StateUnavailableError);
    expect((thrown as StateUnavailableError).availability).toEqual(a);
  });

  it('reports an epoch after the CK as after-coverage', () => {
    const a = busRotation(-82000).availabilityAt(ckEnd + 3600);
    expect(a).toMatchObject({ available: false, reason: 'after-coverage' });
    expect(a.coverage?.[a.coverage.length - 1].end).toBe(ckEnd);
  });

  it('names no kernel without a declared CK structure, and never guesses one', () => {
    const a = busRotation().availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'gap', epoch: ckStart - 86400 });
    expect(a.kernels).toBeUndefined();
    expect(a.coverage).toBeUndefined();
  });

  it('does not refuse pointing for a structure no loaded CK carries', () => {
    const rotation = busRotation(-999000);
    expect(rotation.availabilityAt((ckStart + ckEnd) / 2).available).toBe(true);
    const a = rotation.availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'gap' });
    expect(a.message).toMatch(/No loaded C-kernel carries CK structure -999000/);
  });

  it('a frame SPICE does not know is an error, not a coverage gap', () => {
    const a = new SpiceRotation(spice, 'NO_SUCH_FRAME', 'J2000', undefined, undefined, { ckId: -82000 }).availabilityAt(ckStart - 86400);
    // The declared CK says the epoch is outside coverage before pxform is asked.
    expect(a.reason).toBe('before-coverage');
    const inside = new SpiceRotation(spice, 'NO_SUCH_FRAME', 'J2000').availabilityAt((ckStart + ckEnd) / 2);
    expect(inside.reason).toBe('error');
  });

  it('acceptance: a body whose CK runs out mid-scene carries both coverage windows, the epoch and the kernel', () => {
    const catalog: CatalogJson = {
      name: 'Cassini CK fault',
      items: [
        { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
        {
          name: 'Saturn', class: 'planet', center: 'Sun',
          trajectory: { type: 'Builtin', name: 'Saturn' },
          geometry: { type: 'Globe', radii: [60268, 60268, 54364] },
          items: [{
            name: 'Cassini', class: 'spacecraft', center: 'Saturn', trajectoryFrame: 'J2000',
            trajectory: { type: 'Spice', target: 'CASSINI', center: 'SATURN' },
            rotationModel: { type: 'Spice', bodyFrame: 'CASSINI_SC_COORD', ckId: -82000 },
          }],
        },
      ],
    };
    const universe = new Universe(spice);
    universe.loadCatalog(catalog);
    const et = ckStart - 2 * 86400;

    const { position, attitude } = universe.stateAvailability('Cassini', et);
    expect(position).toMatchObject({ available: true, epoch: et });
    expect(position.coverage?.[0].start).toBeLessThan(et);
    expect(position.kernels?.map(k => k.kernel)).toEqual([SOI_SPK]);

    expect(attitude).toMatchObject({ available: false, reason: 'before-coverage', epoch: et });
    expect(attitude?.coverage?.[0].start).toBe(ckStart);
    expect(attitude?.kernels?.map(k => k.kernel)).toEqual(['04183_04185ra.bc']);

    // The body stays in the scene: its position is still drawn.
    expect(universe.absolutePositionOf('Cassini', et).every(Number.isFinite)).toBe(true);
  });

  it('refuses a ckId that is not a CK structure id', () => {
    const universe = new Universe(spice);
    expect(() => universe.loadCatalog({
      name: 'bad ckId',
      items: [{ name: 'Probe', trajectory: { type: 'FixedPoint', position: [0, 0, 0] },
        rotationModel: { type: 'Spice', bodyFrame: 'CASSINI_SC_COORD', ckId: -82000.5 } }],
    })).toThrow(/Invalid ckId/);
  });

  it('refreshes the named kernels when the pool changes', async () => {
    const rotation = busRotation(-82000);
    expect(rotation.kernels).toBeDefined();
    const universe = new Universe(spice);
    spice.unload('04183_04185ra.bc');
    universe.invalidateKernelPool();
    try {
      expect(rotation.kernels).toBeUndefined();
      expect(rotation.availabilityAt((ckStart + ckEnd) / 2)).toMatchObject({ available: false, reason: 'gap' });
    } finally {
      await furnish(CASSINI_DIR, '04183_04185ra.bc');
      universe.invalidateKernelPool();
    }
    expect(rotation.kernels?.map(k => k.kernel)).toEqual(['04183_04185ra.bc']);
  });
});

// ── Derived geometry: three situations a null used to collapse ─────────────

class IdentityRotation implements RotationModel {
  readonly sourceFrame = 'EclipticJ2000';
  rotationAt(): Quaternion { return [1, 0, 0, 0]; }
}

/** Attitude only inside [0, 100], reporting it the way a coverage-aware model does. */
class WindowedRotation implements RotationModel {
  readonly sourceFrame = 'EclipticJ2000';
  readonly coverage = [{ start: 0, end: 100 }];
  availabilityAt(et: number): StateAvailability {
    return et >= 0 && et <= 100
      ? { available: true, coverage: this.coverage, epoch: et }
      : { available: false, reason: et < 0 ? 'before-coverage' : 'after-coverage', coverage: this.coverage, epoch: et,
        kernels: [{ kernel: 'planet.bc', coverage: this.coverage }] };
  }
  rotationAt(et: number): Quaternion {
    const a = this.availabilityAt(et);
    if (!a.available) throw new StateUnavailableError(a);
    return [1, 0, 0, 0];
  }
}

class BrokenRotation implements RotationModel {
  readonly sourceFrame = 'EclipticJ2000';
  rotationAt(): Quaternion { throw new Error('catalog bug: quaternion table is empty'); }
}

function scene(parentRotation: RotationModel | undefined, satTrajectory = new FixedPointTrajectory([6800, 0, 0])) {
  const u = new Universe();
  u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: parentRotation, radii: [6378, 6378, 6357] }));
  u.addBody(new Body({ name: 'Sat', trajectory: satTrajectory, parentName: 'Earth', trajectoryFrame: 'ecliptic' }));
  u.addBody(new Body({ name: 'Orphan', trajectory: new FixedPointTrajectory([1, 0, 0]) }));
  const look: BodyLookup = (name) => u.getBody(name);
  return look;
}

describe('subPointAt / bodyFixedSpeedAt', () => {
  it('returns the value, with joint coverage when every input declares windows', () => {
    const r = subPointAt(scene(new WindowedRotation()), 'Sat', 50);
    expect(r.value?.lat).toBeCloseTo(0, 6);
    expect(r.availability).toMatchObject({ available: true, epoch: 50 });
    // A fixed point declares no coverage, so no joint window is claimed.
    expect(r.availability.coverage).toBeUndefined();
  });

  it('tells "no such body" from "no model" from "no data" from "threw"', () => {
    expect(subPointAt(scene(new IdentityRotation()), 'Nope', 0).availability.reason).toBe('unbound');
    expect(subPointAt(scene(new IdentityRotation()), 'Orphan', 0).availability.reason).toBe('unmodeled');

    const noModel = subPointAt(scene(undefined), 'Sat', 0);
    expect(noModel.value).toBeNull();
    expect(noModel.availability).toMatchObject({ available: false, reason: 'unmodeled' });
    expect(noModel.availability.dependencies?.[0]).toMatchObject({ body: 'Earth', channel: 'attitude' });

    const noData = subPointAt(scene(new WindowedRotation()), 'Sat', 150);
    expect(noData.value).toBeNull();
    expect(noData.availability).toMatchObject({ available: false, reason: 'dependency', epoch: 150 });
    const dep = noData.availability.dependencies?.[0];
    expect(dep).toMatchObject({ body: 'Earth', channel: 'attitude' });
    expect(dep?.availability).toMatchObject({ reason: 'after-coverage', coverage: [{ start: 0, end: 100 }] });
    expect(dep?.availability.kernels?.[0].kernel).toBe('planet.bc');

    const threw = subPointAt(scene(new BrokenRotation()), 'Sat', 0);
    expect(threw.availability).toMatchObject({ available: false, reason: 'error' });
    expect(threw.availability.message).toMatch(/quaternion table is empty/);
  });

  it('reports a missing body position as a position dependency', () => {
    const r = subPointAt(scene(new IdentityRotation(), new FixedPointTrajectory([NaN, NaN, NaN])), 'Sat', 0);
    expect(r.availability).toMatchObject({ available: false, reason: 'dependency' });
    expect(r.availability.dependencies?.[0]).toMatchObject({ body: 'Sat', channel: 'position' });
  });

  it('keeps subPointOf as the value alone', () => {
    expect(subPointOf(scene(new WindowedRotation()), 'Sat', 150)).toBeNull();
    expect(subPointOf(scene(new WindowedRotation()), 'Sat', 50)).not.toBeNull();
  });

  it('reports the end of a speed difference that has no data', () => {
    const look = scene(new WindowedRotation());
    expect(bodyFixedSpeedAt(look, 'Sat', 50).value).toBeCloseTo(0, 9);
    const edge = bodyFixedSpeedAt(look, 'Sat', 100, 1);
    expect(edge.value).toBeNull();
    expect(edge.availability).toMatchObject({ reason: 'dependency', epoch: 101 });
    expect(bodyFixedSpeedAt(scene(undefined), 'Sat', 0).availability.reason).toBe('unmodeled');
    expect(bodyFixedSpeedAt(scene(new BrokenRotation()), 'Sat', 0).availability.reason).toBe('error');
  });
});
