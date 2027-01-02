/**
 * Structured faults over a streamed pool (#43 on #440's residency): the scene
 * tells data still on its way, data that failed to load and a true gap in the
 * source apart, and SPICE stays the judge once a covering kernel is resident.
 *
 * Two halves. The first drives the real residency controller furnishing real
 * Cassini SOI kernels into real CSPICE, through valid, pending, ready, a seek
 * that evicts, a failed fetch and a source gap. The second reads the full
 * Cassini mission manifest (1,391 kernels) as the archive and checks how it
 * classifies real mission epochs, before a byte is fetched.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { SpiceRotation, SpiceTrajectory, Universe, setKernelArchive, kernelArchiveOf } from '@cosmolabe/core';
import { KERNEL_MANIFEST_SCHEMA, KernelResidency, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { residencyArchive } from './kernel-archive';
import { headline } from './state-fault';

const DAY = 86_400;
const file = (path: string) => fileURLToPath(new URL(`../../../../${path}`, import.meta.url));
const bytes = (path: string) => new Uint8Array(readFileSync(file(path)));
const CAS = 'kernels/test-data/cassini';
const SOI_CK = '04183_04185ra.bc';
const SOI_SPK = '040629AP_SCPSE_04179_04185.bsp';

describe('a streamed Cassini pool, real CSPICE', () => {
  let spice: HeritageSpice;
  let ckStart: number;
  let ckEnd: number;
  let spkWindow: { start: number; end: number };

  beforeAll(async () => {
    // Coverage of the real files, read once from an eager instance.
    const probe = await createHeritageSpice();
    for (const [dir, name] of [['kernels/test-data', 'naif0012.tls'], [CAS, 'cas00172.tsc'], [CAS, SOI_CK], [CAS, SOI_SPK]] as const) {
      probe.frames.furnish(name, bytes(`${dir}/${name}`));
    }
    const ck = probe.ckcov(-82000);
    ckStart = ck[0].start;
    ckEnd = ck[ck.length - 1].end;
    spkWindow = probe.spkcov(-82)[0];
    spice = await createHeritageSpice();
  });

  it('goes valid, pending, ready, evicted (pending, not a gap), failed, and gap at the source boundary', async () => {
    const LATER = 'later_ra.bc';
    const k = (order: number, name: string, kind: string, residency: ManifestKernel['residency'], extra: Partial<ManifestKernel> = {}): ManifestKernel =>
      ({ order, name, url: name, kind, residency, bytes: 1, ...extra });
    const manifest = parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA,
      catalog: 'cassini-streamed.json',
      kernels: [
        k(0, 'naif0012.tls', 'LSK', 'baseline'),
        k(1, 'pck00010.tpc', 'PCK', 'baseline'),
        k(2, 'cas_v43.tf', 'FK', 'baseline'),
        k(3, 'cas00172.tsc', 'SCLK', 'baseline'),
        k(4, SOI_SPK, 'SPK', 'temporal', { coverage: [[spkWindow.start, spkWindow.end]], bodies: [-82] }),
        k(5, SOI_CK, 'CK', 'temporal', { coverage: [[ckStart, ckEnd]], structures: [-82000] }),
        // Further along the tour; its download fails.
        k(6, LATER, 'CK', 'temporal', { coverage: [[ckEnd + 30 * DAY, ckEnd + 40 * DAY]], structures: [-82000] }),
      ],
    });
    const paths: Record<string, string> = {
      'naif0012.tls': 'kernels/test-data/naif0012.tls', 'pck00010.tpc': 'kernels/test-data/pck00010.tpc',
      'cas_v43.tf': `${CAS}/cas_v43.tf`, 'cas00172.tsc': `${CAS}/cas00172.tsc`, [SOI_SPK]: `${CAS}/${SOI_SPK}`, [SOI_CK]: `${CAS}/${SOI_CK}`,
    };
    const held = new Map<string, () => void>();
    const residency = new KernelResidency(manifest, {
      pool: {
        furnish: (name, b) => spice.frames.furnish(name, b),
        unload: (name) => spice.unload(name),
        bytesOf: (name) => spice.frames.kernelBytes(name),
      },
      policy: { padSeconds: DAY / 2, prefetchWallSeconds: 0, minPrefetchSeconds: 0, retainFactor: 1, temporalByteBudget: 0 },
      // Each download waits until the test releases it; the later CK fails.
      fetchBytes: (kernel) => new Promise((resolve, reject) => {
        held.set(kernel.name, () => (kernel.name === LATER ? reject(new Error('503')) : resolve(bytes(paths[kernel.name]!))));
      }),
    });
    // The real engine: the bus structure comes from frinfo once cas_v43.tf is furnished.
    const engine = spice;
    setKernelArchive(engine, residencyArchive(manifest, (name) => residency.state(name)));
    const universe = new Universe(engine);
    const settle = async (hold: readonly string[] = []) => {
      for (let i = 0; i < 20; i++) {
        for (const [name, release] of held) {
          if (hold.includes(name)) continue;
          release();
          held.delete(name);
        }
        await new Promise((r) => setTimeout(r, 0));
        residency.commit((name) => !hold.includes(name));
      }
      universe.invalidateKernelPool();
    };

    const rotation = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000');
    const trajectory = new SpiceTrajectory(engine, 'CASSINI', 'SATURN', 'J2000');
    const soi = (ckStart + ckEnd) / 2;

    // Asked for; everything but the CK has arrived, so the frame kernel names
    // the bus structure and the CK is reported pending, naming the file on its way.
    residency.update(soi, 0);
    await settle([SOI_CK]);
    expect(rotation.ckId).toBe(-82000);
    const pending = rotation.availabilityAt(soi);
    expect(pending).toMatchObject({ available: false, reason: 'pending' });
    expect(pending.kernels?.map((c) => [c.kernel, c.residency])).toEqual([[SOI_CK, 'pending']]);
    expect(headline(pending.reason!)).toBe('Loading');

    // Furnished: SPICE answers.
    await settle();
    expect(residency.readiness(soi).status).toBe('ready');
    expect(rotation.availabilityAt(soi)).toMatchObject({ available: true });
    expect(() => rotation.rotationAt(soi)).not.toThrow();
    expect(trajectory.availabilityAt(soi)).toMatchObject({ available: true });

    // A seek far away evicts the SOI files. Going back reads "not loaded" until
    // it is asked for again: never a gap, and never "loading" with no request out.
    residency.update(ckEnd + 35 * DAY, 0);
    await settle();
    expect(residency.state(SOI_CK)).toBe('absent');
    expect(rotation.availabilityAt(soi)).toMatchObject({ available: false, reason: 'not-loaded' });
    expect(trajectory.availabilityAt(soi)).toMatchObject({ available: false });
    expect(trajectory.availabilityAt(soi).reason).not.toBe('gap');

    // The later CK's download failed: load-failed, not a gap, and the position is its own answer.
    expect(residency.state(LATER)).toBe('failed');
    const failed = rotation.availabilityAt(ckEnd + 35 * DAY);
    expect(failed).toMatchObject({ available: false, reason: 'load-failed' });
    expect(failed.kernels?.map((c) => [c.kernel, c.residency])).toEqual([[LATER, 'failed']]);

    // Between the files, the source has no pointing at all: a true gap, with both files named.
    const gap = rotation.availabilityAt(ckEnd + 10 * DAY);
    expect(gap).toMatchObject({ available: false, reason: 'gap' });
    expect(gap.kernels?.map((c) => [c.kernel, c.relation])).toEqual([[SOI_CK, 'last-before'], [LATER, 'next-after']]);

    // Back to SOI with the network restored: ready again.
    residency.retryFailed();
    residency.update(soi, 0);
    await settle();
    expect(rotation.availabilityAt(soi)).toMatchObject({ available: true });
    setKernelArchive(engine, null);
    expect(kernelArchiveOf(engine)).toBeUndefined();
    residency.dispose();
  });
});

describe('the full Cassini mission manifest as the archive', () => {
  const manifest = parseKernelManifest(JSON.parse(readFileSync(file('apps/viewer/test-catalogs/cassini-mission.prepared.kernels.json'), 'utf8')));
  const archive = residencyArchive(manifest, () => 'absent');

  it('lets a drawn attitude ask for its CK structure, and only CK structures', () => {
    const asked: number[] = [];
    const requesting = residencyArchive(manifest, () => 'absent', (id) => asked.push(id));
    requesting.ckIndex(-82000)!.request!(0);
    expect(asked).toEqual([-82000]);
    // Positions are planned by epoch already: an SPK index asks for nothing.
    expect(requesting.spkIndex(-82)!.request).toBeUndefined();
    // Without a hook, nothing is offered.
    expect(archive.ckIndex(-82000)!.request).toBeUndefined();
  });

  it('indexes the bus CKs and the SPKs completely: every file records what it holds', () => {
    const bus = archive.ckIndex(-82000)!;
    expect(bus.complete).toBe(true);
    expect(bus.coverage.length).toBeGreaterThan(0);
    const spk = archive.spkIndex(-82)!;
    expect(spk.complete).toBe(true);
    expect(spk.coverage.length).toBeGreaterThan(0);
    expect(archive.spkIndex(699)?.complete).toBe(true);
    // Nothing the manifest does not index is offered: the loaded pool decides there.
    expect(archive.ckIndex(-82360)).toBeUndefined();
  });

  it('offers the SPKs only as candidates where de440s.bsp names no bodies, as in manifests before #361', () => {
    const kernels = manifest.kernels.map((k) => (k.name === 'de440s.bsp' ? { ...k, spk: undefined, bodies: undefined } : k));
    const older = residencyArchive({ ...manifest, kernels }, () => 'absent');
    // A baseline planetary SPK with no body list could hold any body: no SPK index proves a gap.
    expect(older.spkIndex(-82)!.complete).toBe(false);
    expect(older.spkIndex(699)?.complete ?? false).toBe(false);
  });

  it('classifies real mission epochs before a byte is fetched: not loaded where the archive has pointing, a gap outside it', async () => {
    const spice = await createHeritageSpice();
    spice.frames.furnish('cas_v43.tf', bytes(`${CAS}/cas_v43.tf`));
    const engine = spice;
    setKernelArchive(engine, archive);
    const rotation = new SpiceRotation(engine, 'CASSINI_SC_COORD', 'J2000');
    const bus = archive.ckIndex(-82000)!;
    const covered = bus.coverage[Math.floor(bus.coverage.length / 2)]!;
    const atCovered = rotation.availabilityAt((covered.start + covered.end) / 2);
    expect(atCovered.reason).toBe('not-loaded');
    expect(atCovered.kernels?.every((c) => c.relation === 'covers-epoch' && c.residency === 'absent')).toBe(true);

    // Outside everything the complete CK index holds is a true gap in the source, named by the files at its ends.
    const before = rotation.availabilityAt(bus.coverage[0]!.start - DAY);
    expect(before.reason).toBe('before-coverage');
    expect(before.kernels?.every((c) => c.relation === 'next-after')).toBe(true);
    const after = rotation.availabilityAt(bus.coverage[bus.coverage.length - 1]!.end + DAY);
    expect(after.reason).toBe('after-coverage');
    expect(after.kernels?.every((c) => c.relation === 'last-before')).toBe(true);
    // Every gap the index has between windows is reported as one, at its midpoint.
    for (let i = 1; i < Math.min(bus.coverage.length, 40); i++) {
      const mid = (bus.coverage[i - 1]!.end + bus.coverage[i]!.start) / 2;
      expect(rotation.availabilityAt(mid).reason).toBe('gap');
    }
    setKernelArchive(engine, null);
  });
});

describe('mixed baseline and temporal kernels, and missing object metadata', () => {
  const k = (order: number, name: string, kind: string, residency: ManifestKernel['residency'], extra: Partial<ManifestKernel> = {}): ManifestKernel =>
    ({ order, name, url: name, kind, residency, bytes: 1, ...extra });

  it('does not let a partial index reject geometry a baseline kernel can supply', async () => {
    // A long-span planetary SPK with no body list (as de440s.bsp is in the Cassini manifest),
    // and a temporal SPK that does list Cassini but covers a window far from SOI.
    const spice = await createHeritageSpice();
    for (const [dir, name] of [['kernels/test-data', 'naif0012.tls'], [CAS, SOI_SPK]] as const) spice.frames.furnish(name, bytes(`${dir}/${name}`));
    const soi = spice.spkcov(-82)[0]!;
    const manifest = parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA, catalog: 'mixed.json',
      kernels: [
        k(0, 'naif0012.tls', 'LSK', 'baseline'),
        k(1, SOI_SPK, 'SPK', 'baseline', { coverage: [[soi.start, soi.end]] }),
        k(2, 'tour.bsp', 'SPK', 'temporal', { coverage: [[soi.end + 100 * DAY, soi.end + 110 * DAY]], bodies: [-82] }),
      ],
    });
    const states: Record<string, 'resident' | 'absent'> = { 'naif0012.tls': 'resident', [SOI_SPK]: 'resident', 'tour.bsp': 'absent' };
    const archive = residencyArchive(manifest, (name) => states[name] ?? 'absent');
    expect(archive.spkIndex(-82)?.complete).toBe(false);
    setKernelArchive(spice, archive);
    const trajectory = new SpiceTrajectory(spice, 'CASSINI', 'SATURN', 'J2000');
    // SOI is outside every indexed file for -82, yet the baseline file answers: available.
    expect(trajectory.availabilityAt((soi.start + soi.end) / 2)).toMatchObject({ available: true });
    // The indexed tour file is still waited for where it covers: not loaded, nobody asked for it.
    expect(trajectory.availabilityAt(soi.end + 105 * DAY)).toMatchObject({ available: false, reason: 'not-loaded' });
    // Between them nothing loaded answers: SPICE's own after-coverage, never a claimed source gap.
    const between = trajectory.availabilityAt(soi.end + 50 * DAY);
    expect(between.available).toBe(false);
    expect(between.reason).not.toBe('pending');
    expect(between.reason).not.toBe('not-loaded');
    setKernelArchive(spice, null);
  });

  it('a CK index is complete only when every CK in the manifest says which structures it carries', () => {
    const coverage: [number, number][] = [[0, 10 * DAY]];
    const listed = residencyArchive(parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA, catalog: 'm.json',
      kernels: [k(0, 'a.bc', 'CK', 'temporal', { coverage, structures: [-1000] }), k(1, 'b.bc', 'CK', 'temporal', { coverage: [[20 * DAY, 30 * DAY]], structures: [-1000] })],
    }), () => 'resident');
    expect(listed.ckIndex(-1000)?.complete).toBe(true);
    expect(listed.ckIndex(-1000)?.readinessAt(15 * DAY)).toBe('uncovered');
    expect(listed.ckIndex(-1000)?.readinessAt(5 * DAY)).toBe('resident');
    const unlabeled = residencyArchive(parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA, catalog: 'm.json',
      kernels: [k(0, 'a.bc', 'CK', 'temporal', { coverage, structures: [-1000] }), k(1, 'b.bc', 'CK', 'temporal', { coverage: [[20 * DAY, 30 * DAY]] })],
    }), () => 'resident');
    expect(unlabeled.ckIndex(-1000)?.complete).toBe(false);
    // A baseline kernel listing the structure without coverage also leaves it incomplete.
    const noCoverage = residencyArchive(parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA, catalog: 'm.json',
      kernels: [k(0, 'a.bc', 'CK', 'temporal', { coverage, structures: [-1000] }), k(1, 'all.bc', 'CK', 'baseline', { structures: [-1000] })],
    }), () => 'resident');
    expect(noCoverage.ckIndex(-1000)?.complete).toBe(false);
  });
});
