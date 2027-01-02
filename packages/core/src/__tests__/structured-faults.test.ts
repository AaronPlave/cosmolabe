/**
 * Structured faults (#43): an unavailable state says why, with the coverage
 * window that explains it, the epoch, and the kernels around that epoch,
 * rather than a bare null or a SPICE error string.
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
import { StateUnavailableError, intersectCoverage, coverageAround, kernelsAround, shrinkCoverage, unionCoverage, type StateAvailability } from '../availability.js';
import { spkSourcesOf, setKernelArchive, type ArchiveIndex, type KernelResidencyState } from '../kernel-sources.js';
import { resolveCkStructure, type FrameInfo } from '../frame-metadata.js';
import { SpiceTrajectory } from '../trajectories/SpiceTrajectory.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import type { SpiceInstance } from '../spice-injection.js';
import { subPointAt, bodyFixedSpeedAt, subPointOf, type BodyLookup } from '../kinematics.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import type { Quaternion, RotationModel } from '../rotations/RotationModel.js';
import type { CatalogJson } from '../catalog/CatalogLoader.js';
import { kernelArrayBuffer } from './_harness/kernels.js';

/** A plain archive index over listed kernels, as a streamed source would build one. */
function testIndex(
  kernels: () => readonly { kernel: string; coverage: readonly { start: number; end: number }[]; residency: KernelResidencyState }[],
  complete = true,
): ArchiveIndex {
  return {
    get coverage() { return unionCoverage(kernels().flatMap(k => k.coverage)); },
    complete,
    readinessAt(et) {
      const covering = kernels().filter(k => k.coverage.some(c => et >= c.start && et <= c.end));
      if (!covering.length) return 'uncovered';
      if (covering.some(k => k.residency === 'pending')) return 'pending';
      if (covering.some(k => k.residency === 'absent')) return 'absent';
      return covering.some(k => k.residency === 'failed') ? 'failed' : 'resident';
    },
    requestedCoverage() { return unionCoverage(kernels().filter(k => k.residency === 'pending').flatMap(k => k.coverage)); },
    boundaries() { return [...new Set(kernels().flatMap(k => k.coverage.flatMap(c => [c.start, c.end])))].sort((a, b) => a - b); },
    candidatesAt(et) { return kernelsAround(kernels(), et); },
  };
}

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

  it('tags kernels by how they bear on an epoch, without picking one', () => {
    const recon = { kernel: 'recon.bc', coverage: [{ start: 0, end: 10 }, { start: 20, end: 30 }] };
    const pred = { kernel: 'pred.bc', coverage: [{ start: 5, end: 25 }] };
    const late = { kernel: 'late.bc', coverage: [{ start: 40, end: 50 }] };
    // Overlapping windows: both are candidates, neither is called the source.
    expect(kernelsAround([recon, pred, late], 7).map(k => [k.kernel, k.relation]))
      .toEqual([['recon.bc', 'covers-epoch'], ['pred.bc', 'covers-epoch']]);
    // In a gap: only the files holding the nearest boundary on each side.
    expect(kernelsAround([recon, pred, late], 35).map(k => [k.kernel, k.relation]))
      .toEqual([['recon.bc', 'last-before'], ['late.bc', 'next-after']]);
    expect(kernelsAround([recon], 15).map(k => k.relation)).toEqual(['last-before', 'next-after']);
    expect(kernelsAround([recon, late], -1).map(k => [k.kernel, k.relation])).toEqual([['recon.bc', 'next-after']]);
  });

  it('shrinks windows by a difference half-width, merging touching ones first', () => {
    expect(shrinkCoverage([{ start: 0, end: 100 }], 1)).toEqual([{ start: 1, end: 99 }]);
    expect(shrinkCoverage([{ start: 0, end: 50 }, { start: 50, end: 100 }], 1)).toEqual([{ start: 1, end: 99 }]);
    expect(shrinkCoverage([{ start: 0, end: 1 }, { start: 10, end: 20 }], 1)).toEqual([{ start: 11, end: 19 }]);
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

  /** The same pool seen through another engine object, with some methods replaced. */
  const engineWith = (overrides: Record<string, unknown>): SpiceInstance => new Proxy(spice, {
    get(target, key, receiver) {
      if (typeof key === 'string' && key in overrides) return overrides[key];
      const v = Reflect.get(target, key, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as unknown as SpiceInstance;

  /** frinfo's answer for the frames cas_v43.tf defines, as the rebuilt engine gives it. */
  const casFrames: Record<string, FrameInfo> = {
    CASSINI_SC_COORD: { id: -82000, center: -82, frameClass: 3, classId: -82000 },
    IAU_SATURN: { id: 10016, center: 699, frameClass: 2, classId: 699 },
    CASSINI_ISS_NAC: { id: -82360, center: -82, frameClass: 4, classId: -82360 },
  };
  const withFrames = (extra: Record<string, unknown> = {}) => engineWith({ frameInfo: (name: string) => casFrames[name] ?? null, ...extra });

  it('reads the CK structure from the frame definition, so no catalog has to state it', () => {
    const engine = withFrames();
    expect(resolveCkStructure(engine, 'CASSINI_SC_COORD')).toEqual({ kind: 'ck', structure: -82000 });
    expect(resolveCkStructure(engine, 'IAU_SATURN')).toEqual({ kind: 'not-ck', frameClass: 2 });
    // A TK frame on a CK frame is not followed here: unknown, never guessed.
    expect(resolveCkStructure(engine, 'CASSINI_ISS_NAC')).toMatchObject({ kind: 'unknown', why: 'derived-frame' });
    expect(resolveCkStructure(engine, 'NOT_LOADED_YET')).toMatchObject({ kind: 'unknown', why: 'undefined-frame' });
    expect(resolveCkStructure(engineWith({ frameInfo: () => { throw new Error('no frinfo'); } }), 'CASSINI_SC_COORD'))
      .toMatchObject({ kind: 'unknown', why: 'lookup-failed', detail: 'no frinfo' });
    expect(resolveCkStructure({}, 'CASSINI_SC_COORD')).toEqual({ kind: 'unknown', why: 'unsupported' });

    const rotation = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000');
    expect(rotation.ckId).toBe(-82000);
    const a = rotation.availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'before-coverage' });
    expect(a.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'next-after']]);
    // A PCK rotation is not CK-backed and reads no C-kernels.
    expect(new SpiceRotation(engine, 'IAU_SATURN', 'J2000').ckId).toBeUndefined();
    // An explicit ckId stays an override.
    expect(new SpiceRotation(engine, 'CASSINI_ISS_NAC', 'J2000', undefined, undefined, { ckId: -82000 }).ckId).toBe(-82000);
  });

  it('tells loading, failed-to-load and a true source gap apart for a streamed source', () => {
    const engine = withFrames();
    const recon = spice.ckcov(-82000);
    const later = [{ start: ckEnd + 10 * 86400, end: ckEnd + 20 * 86400 }];
    let residency: Record<string, KernelResidencyState> = { '04183_04185ra.bc': 'absent', 'later.bc': 'failed' };
    const index = testIndex(() => [
      { kernel: '04183_04185ra.bc', coverage: recon, residency: residency['04183_04185ra.bc'] },
      { kernel: 'later.bc', coverage: later, residency: residency['later.bc'] },
    ]);
    setKernelArchive(engine, { ckIndex: (id) => (id === -82000 ? index : undefined), spkIndex: () => undefined });
    const rotation = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000');
    const inside = (ckStart + ckEnd) / 2;

    // Not asked for yet: not loaded (never "loading"), and SPICE is not asked
    // (the pool might answer from a lower-priority file).
    const loading = rotation.availabilityAt(inside);
    expect(loading).toMatchObject({ available: false, reason: 'not-loaded' });
    expect(loading.kernels?.map(k => [k.kernel, k.relation, k.residency])).toEqual([['04183_04185ra.bc', 'covers-epoch', 'absent']]);
    // Asked for and on its way: loading.
    residency = { ...residency, '04183_04185ra.bc': 'pending' };
    expect(rotation.availabilityAt(inside)).toMatchObject({ available: false, reason: 'pending' });
    // The timeline's spans say the same: loading only where a request is out.
    expect(rotation.coverageInventory().spans.find(s => s.start <= inside && inside <= s.end)?.state).toBe('loading');
    residency = { ...residency, '04183_04185ra.bc': 'absent' };
    expect(rotation.coverageInventory().spans.find(s => s.start <= inside && inside <= s.end)?.state).toBe('not-loaded');
    // Coverage is the source's, not the pool's.
    expect(loading.coverage?.[loading.coverage.length - 1].end).toBe(later[0].end);

    residency = { ...residency, '04183_04185ra.bc': 'resident' };
    expect(rotation.availabilityAt(inside)).toMatchObject({ available: true });

    // A file that failed to load is not a gap.
    const failed = rotation.availabilityAt(later[0].start + 86400);
    expect(failed).toMatchObject({ available: false, reason: 'load-failed' });
    expect(failed.kernels?.map(k => [k.kernel, k.residency])).toEqual([['later.bc', 'failed']]);

    // Between the two files the source has nothing: a real gap, with both boundaries' files.
    const gap = rotation.availabilityAt(ckEnd + 5 * 86400);
    expect(gap).toMatchObject({ available: false, reason: 'gap' });
    expect(gap.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'last-before'], ['later.bc', 'next-after']]);
    expect(rotation.availabilityAt(later[0].end + 86400).reason).toBe('after-coverage');

    // A fallback frame still applies in a true gap, and not while data is loading.
    const withRest = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000', 'J2000');
    expect(withRest.availabilityAt(ckEnd + 5 * 86400)).toMatchObject({ available: true, fallbackFrame: 'J2000' });
    // The timeline is told which frame the scene shows where the primary has none.
    expect(withRest.coverageInventory().fallbackFrame).toBe('J2000');
    expect(rotation.coverageInventory().fallbackFrame).toBeUndefined();
    expect(withRest.availabilityAt(later[0].start + 86400)).toMatchObject({ available: false, reason: 'load-failed' });
    setKernelArchive(engine, null);
  });

  it('tells a loading trajectory from a gap in the source', () => {
    const engine = withFrames();
    const soi = spice.spkSourceIndex().get(-82)![0];
    let residency: KernelResidencyState = 'pending';
    const index = testIndex(() => [{ ...soi, residency }]);
    setKernelArchive(engine, { ckIndex: () => undefined, spkIndex: (id) => (id === -82 ? index : undefined) });
    const trajectory = new SpiceTrajectory(engine, 'CASSINI', 'SATURN', 'J2000');
    const inside = (soi.coverage[0].start + soi.coverage[0].end) / 2;
    expect(trajectory.availabilityAt(inside)).toMatchObject({ available: false, reason: 'pending' });
    residency = 'resident';
    expect(trajectory.availabilityAt(inside)).toMatchObject({ available: true });
    const early = trajectory.availabilityAt(soi.coverage[0].start - 86400);
    expect(early).toMatchObject({ available: false, reason: 'before-coverage' });
    expect(early.kernels?.map(k => [k.kernel, k.relation, k.residency])).toEqual([[SOI_SPK, 'next-after', 'resident']]);
    setKernelArchive(engine, null);
  });

  it('leaves an epoch a partial index does not cover to SPICE, and still waits for missing indexed files', () => {
    const engine = withFrames();
    const soi = spice.spkSourceIndex().get(-82)![0];
    // The index knows one file for the body but cannot rule out others (a
    // baseline SPK without body metadata, say), so it proves no gap.
    const later = [{ start: soi.coverage[0].end + 10 * 86400, end: soi.coverage[0].end + 20 * 86400 }];
    let residency: KernelResidencyState = 'absent';
    const partial = testIndex(() => [{ kernel: 'later.bsp', coverage: later, residency }], false);
    setKernelArchive(engine, { ckIndex: () => undefined, spkIndex: (id) => (id === -82 ? partial : undefined) });
    const trajectory = new SpiceTrajectory(engine, 'CASSINI', 'SATURN', 'J2000');
    // SOI is outside the indexed file but the resident SOI SPK answers it: SPICE decides.
    const soiEpoch = (soi.coverage[0].start + soi.coverage[0].end) / 2;
    const atSoi = trajectory.availabilityAt(soiEpoch);
    expect(atSoi).toMatchObject({ available: true });
    expect(atSoi.coverage?.[0].start).toBe(soi.coverage[0].start);
    // An epoch nothing loaded covers is SPICE's own gap, not a claimed source gap.
    expect(trajectory.availabilityAt(soi.coverage[0].start - 30 * 86400).reason).toBe('before-coverage');
    // The indexed file that covers its epoch is still waited for: not loaded until asked for.
    expect(trajectory.availabilityAt(later[0].start + 86400)).toMatchObject({ available: false, reason: 'not-loaded' });
    residency = 'failed';
    expect(trajectory.availabilityAt(later[0].start + 86400)).toMatchObject({ available: false, reason: 'load-failed' });

    // The same for pointing: a partial CK index does not reject an attitude SPICE has.
    const ckPartial = testIndex(() => [{ kernel: 'later.bc', coverage: later, residency: 'absent' }], false);
    setKernelArchive(engine, { ckIndex: (id) => (id === -82000 ? ckPartial : undefined), spkIndex: () => undefined });
    const rotation = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000');
    expect(rotation.availabilityAt((ckStart + ckEnd) / 2)).toMatchObject({ available: true });
    // Outside everything, the loaded pool's own coverage speaks.
    expect(rotation.availabilityAt(ckStart - 86400).reason).toBe('before-coverage');
    setKernelArchive(engine, null);
  });

  it('names the C-kernel behind the attitude, with its own windows', () => {
    expect(spice.ckSources(-82000)).toEqual([{ kernel: '04183_04185ra.bc', coverage: spice.ckcov(-82000) }]);
    expect(spice.ckSources(-999000)).toEqual([]);
    expect(busRotation(-82000).kernels?.map(k => k.kernel)).toEqual(['04183_04185ra.bc']);
  });

  it('indexes the SP-kernels behind every body in one pass, shared per pool generation', () => {
    const sources = spice.spkSourceIndex().get(-82) ?? [];
    expect(sources.map(s => s.kernel)).toEqual([SOI_SPK]);
    expect(sources[0].coverage[0].start).toBeLessThan(ckStart);

    let scans = 0;
    const counting = { ckSources: () => [], spkSourceIndex: () => { scans++; return spice.spkSourceIndex(); } };
    expect(spkSourcesOf(counting, 0, -82)?.map(k => k.kernel)).toEqual([SOI_SPK]);
    spkSourcesOf(counting, 0, 699);
    spkSourcesOf(counting, 0, -82);
    expect(scans).toBe(1);
    spkSourcesOf(counting, 1, -82);
    expect(scans).toBe(2);
  });

  it('reports available attitude with its coverage, and attributes no kernel to it', () => {
    const et = (ckStart + ckEnd) / 2;
    const a = busRotation(-82000).availabilityAt(et);
    expect(a).toMatchObject({ available: true, epoch: et });
    expect(a.coverage?.length).toBeGreaterThan(0);
    // Which segment SPICE evaluated is not determined, so none is named.
    expect(a.kernels).toBeUndefined();
  });

  it('reports an epoch before the CK as before-coverage, with window, epoch and the kernel where coverage starts', () => {
    const et = ckStart - 86400;
    const rotation = busRotation(-82000);
    const a = rotation.availabilityAt(et);
    expect(a).toMatchObject({ available: false, reason: 'before-coverage', epoch: et });
    expect(a.coverage?.[0].start).toBe(ckStart);
    expect(a.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'next-after']]);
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
    expect(a.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'last-before']]);
  });

  it('marks an attitude shown in the fallback frame, and attributes no CK to it', () => {
    const rotation = new SpiceRotation(spice, 'CASSINI_SC_COORD', 'J2000', 'J2000', undefined, { ckId: -82000 });
    const a = rotation.availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: true, fallbackFrame: 'J2000' });
    expect(a.kernels).toBeUndefined();
    // The rest pose is not the primary attitude, so it claims none of the CK's coverage.
    expect(a.coverage).toBeUndefined();
    expect(rotation.availabilityAt((ckStart + ckEnd) / 2).fallbackFrame).toBeUndefined();
  });

  it('reads the bus structure from frinfo with no ckId, and guesses none for a TK frame', () => {
    // The real engine: CASSINI_SC_COORD is CK class 3, structure -82000, in cas_v43.tf.
    expect(spice.frameInfo('CASSINI_SC_COORD')).toEqual({ id: -82000, center: -82, frameClass: 3, classId: -82000 });
    const bus = busRotation();
    expect(bus.ckResolution).toEqual({ kind: 'ck', structure: -82000 });
    const a = bus.availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'before-coverage', epoch: ckStart - 86400 });
    expect(a.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'next-after']]);
    // The NAC is a TK frame on the bus: not followed, so no kernel and no window are claimed.
    const nac = new SpiceRotation(spice, 'CASSINI_ISS_NAC', 'J2000');
    expect(nac.ckResolution).toMatchObject({ kind: 'unknown', why: 'derived-frame' });
    const n = nac.availabilityAt(ckStart - 86400);
    expect(n).toMatchObject({ available: false, reason: 'gap' });
    expect(n.kernels).toBeUndefined();
    expect(n.coverage).toBeUndefined();
    // A PCK frame reads no C-kernels.
    expect(new SpiceRotation(spice, 'IAU_SATURN', 'J2000').ckResolution).toEqual({ kind: 'not-ck', frameClass: 2 });
  });

  it('does not refuse pointing for a structure no loaded CK carries', () => {
    const rotation = busRotation(-999000);
    expect(rotation.availabilityAt((ckStart + ckEnd) / 2).available).toBe(true);
    const a = rotation.availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'gap' });
    expect(a.message).toMatch(/No loaded C-kernel carries CK structure -999000/);
  });

  it('tells a failed C-kernel lookup apart from a structure no kernel carries', () => {
    const failing = new Proxy(spice, {
      get(target, key, receiver) {
        if (key === 'ckSources') return () => { throw new Error('kernel table unreadable'); };
        const v = Reflect.get(target, key, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as SpiceInstance;
    const a = new SpiceRotation(failing, 'CASSINI_SC_COORD', 'J2000', undefined, undefined, { ckId: -82000 }).availabilityAt(ckStart - 86400);
    expect(a).toMatchObject({ available: false, reason: 'gap' });
    expect(a.message).not.toMatch(/No loaded C-kernel carries/);
    expect(a.message).toMatch(/could not be read/);
    expect(a.diagnostic).toMatch(/kernel table unreadable/);
  });

  it('a frame SPICE does not know is an error, not a coverage gap', () => {
    const a = new SpiceRotation(spice, 'NO_SUCH_FRAME', 'J2000', undefined, undefined, { ckId: -82000 }).availabilityAt(ckStart - 86400);
    // The declared CK says the epoch is outside coverage before pxform is asked.
    expect(a.reason).toBe('before-coverage');
    const inside = new SpiceRotation(spice, 'NO_SUCH_FRAME', 'J2000').availabilityAt((ckStart + ckEnd) / 2);
    expect(inside.reason).toBe('error');
    // A plain sentence by default; SPICE's own text only as the diagnostic.
    expect(inside.message).toBe('NO_SUCH_FRAME attitude could not be evaluated.');
    expect(inside.diagnostic).toMatch(/NO_SUCH_FRAME|SPICE/);
  });

  it('acceptance: a body whose CK runs out mid-scene carries both coverage windows, the epoch and the kernels', () => {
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
            rotationModel: { type: 'Spice', bodyFrame: 'CASSINI_SC_COORD' },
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
    expect(position.kernels).toBeUndefined();

    expect(attitude).toMatchObject({ available: false, reason: 'before-coverage', epoch: et });
    expect(attitude?.coverage?.[0].start).toBe(ckStart);
    expect(attitude?.kernels?.map(k => [k.kernel, k.relation])).toEqual([['04183_04185ra.bc', 'next-after']]);

    // The body stays in the scene: its position is still drawn.
    expect(universe.absolutePositionOf('Cassini', et).every(Number.isFinite)).toBe(true);

    // Before the SPK, the position fault names the file its coverage starts in.
    const spkStart = position.coverage![0].start;
    const early = universe.stateAvailability('Cassini', spkStart - 86400).position;
    expect(early).toMatchObject({ available: false, reason: 'before-coverage' });
    expect(early.kernels?.map(k => [k.kernel, k.relation])).toEqual([[SOI_SPK, 'next-after']]);
  });

  it('keeps SPK coverage when kernel attribution fails', () => {
    const throwing = new Proxy(spice, {
      get(target, key, receiver) {
        if (key === 'spkSourceIndex') return () => { throw new Error('segment table unreadable'); };
        const v = Reflect.get(target, key, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as SpiceInstance;
    const trajectory = new SpiceTrajectory(throwing, 'CASSINI', 'SATURN', 'J2000');
    expect(trajectory.coverage.length).toBeGreaterThan(0);
    const before = trajectory.availabilityAt(trajectory.coverage[0].start - 86400);
    expect(before).toMatchObject({ available: false, reason: 'before-coverage' });
    expect(before.coverage?.length).toBeGreaterThan(0);
    expect(before.kernels).toBeUndefined();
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

const MSL_DIR = join(KERNEL_DIR, 'msl');
const MSL_FK = join(__dirname, '../../../../apps/viewer/test-catalogs/kernels/msl/msl.tf');
const HAS_MSL = existsSync(join(MSL_DIR, 'msl_surf_rover_tlm_0449_0583_v1.bc')) && existsSync(MSL_FK);

describe.skipIf(!HAS_MSL)('eager CK coverage in another mission (MSL rover, real kernels)', () => {
  it('reads MSL_ROVER\'s structure from frinfo and reports its CK coverage with no ckId', async () => {
    const spice = await createHeritageSpice();
    const furnish = (path: string) => spice.furnish({ type: 'buffer', data: kernelArrayBuffer(readFileSync(path)), filename: path.split('/').pop()! });
    await furnish(join(KERNEL_DIR, 'naif0012.tls'));
    await furnish(MSL_FK);
    await furnish(join(MSL_DIR, 'MSL_76_SCLKSCET.00012.tsc'));
    await furnish(join(MSL_DIR, 'msl_surf_rover_tlm_0449_0583_v1.bc'));

    // The catalog's rotation as msl-dingo-gap.json states it: a bodyFrame, nothing else.
    const rover = new SpiceRotation(spice, 'MSL_ROVER', 'J2000');
    expect(rover.ckResolution).toEqual({ kind: 'ck', structure: -76000 });
    expect(rover.kernels?.map(k => k.kernel)).toEqual(['msl_surf_rover_tlm_0449_0583_v1.bc']);
    const coverage = rover.effectiveCoverage!;
    expect(coverage.length).toBeGreaterThan(0);

    const before = rover.availabilityAt(coverage[0].start - 86400);
    expect(before).toMatchObject({ available: false, reason: 'before-coverage' });
    expect(before.kernels?.map(k => [k.kernel, k.relation])).toEqual([['msl_surf_rover_tlm_0449_0583_v1.bc', 'next-after']]);
    const after = rover.availabilityAt(coverage[coverage.length - 1].end + 86400);
    expect(after).toMatchObject({ available: false, reason: 'after-coverage' });
    expect(after.kernels?.map(k => k.relation)).toEqual(['last-before']);
    // Between the CK's segments, if it has any gaps, the files on each side are named.
    if (coverage.length > 1) {
      const mid = (coverage[0].end + coverage[1].start) / 2;
      expect(rover.availabilityAt(mid)).toMatchObject({ available: false, reason: 'gap' });
    }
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
        kernels: [{ kernel: 'planet.bc', coverage: this.coverage, relation: et < 0 ? 'next-after' : 'last-before' }] };
  }
  rotationAt(et: number): Quaternion {
    const a = this.availabilityAt(et);
    if (!a.available) throw new StateUnavailableError(a);
    return [1, 0, 0, 0];
  }
}

/** Position only inside [0, 100], declared the way a coverage-aware model does. */
class WindowedTrajectory extends FixedPointTrajectory {
  readonly coverage = [{ start: 0, end: 100 }];
  constructor() { super([6800, 0, 0]); }
  availabilityAt(et: number): StateAvailability {
    return et >= 0 && et <= 100
      ? { available: true, coverage: this.coverage, epoch: et }
      : { available: false, reason: et < 0 ? 'before-coverage' : 'after-coverage', coverage: this.coverage, epoch: et };
  }
}

class ThrowingAvailabilityRotation extends IdentityRotation {
  availabilityAt(): StateAvailability { throw new Error('provider exploded'); }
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
    expect(threw.availability.message).not.toMatch(/quaternion table/);
    expect(threw.availability.diagnostic).toMatch(/quaternion table is empty/);
  });

  it('turns a throwing availability provider into a fault, not an exception', () => {
    const look = scene(new ThrowingAvailabilityRotation());
    const sub = subPointAt(look, 'Sat', 0);
    expect(sub).toMatchObject({ value: null, availability: { available: false, reason: 'error' } });
    expect(sub.availability.diagnostic).toMatch(/provider exploded/);
    expect(bodyFixedSpeedAt(look, 'Sat', 0).availability.reason).toBe('error');
  });

  it('never reports a non-finite result as available', () => {
    const r = subPointAt(scene(new IdentityRotation(), new FixedPointTrajectory([Infinity, 0, 0])), 'Sat', 0);
    expect(r.value).toBeNull();
    expect(r.availability.available).toBe(false);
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

  it('reports a speed window shrunk by the difference half-width', () => {
    const look = scene(new WindowedRotation(), new WindowedTrajectory());
    const r = bodyFixedSpeedAt(look, 'Sat', 50, 1);
    expect(r.value).toBeCloseTo(0, 9);
    expect(r.availability.coverage).toEqual([{ start: 1, end: 99 }]);
    const sub = subPointAt(look, 'Sat', 50);
    expect(sub.availability.coverage).toEqual([{ start: 0, end: 100 }]);
  });

  it('does not difference across a change of parent', () => {
    const u = new Universe();
    u.addBody(new Body({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new IdentityRotation(), radii: [6378, 6378, 6357] }));
    u.addBody(new Body({ name: 'Moon', trajectory: new FixedPointTrajectory([384400, 0, 0]), parentName: 'Earth', rotation: new IdentityRotation(), radii: [1737, 1737, 1737] }));
    const arcs = new CompositeTrajectory([
      { trajectory: new FixedPointTrajectory([6800, 0, 0]), startTime: 0, endTime: 50, centerName: 'Earth' },
      { trajectory: new FixedPointTrajectory([1800, 0, 0]), startTime: 50, endTime: 100, centerName: 'Moon' },
    ]);
    u.addBody(new Body({ name: 'Lander', trajectory: arcs, parentName: 'Earth', trajectoryFrame: 'ecliptic' }));
    const look: BodyLookup = (name) => u.getBody(name);
    expect(bodyFixedSpeedAt(look, 'Lander', 50, 1).availability).toMatchObject({ available: false, reason: 'unmodeled' });
    expect(bodyFixedSpeedAt(look, 'Lander', 25, 1).availability.available).toBe(true);
  });
});
