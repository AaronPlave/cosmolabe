/** Which windows the archive takes when a manifest gives both exact and merged ones, and the timeline's pointing gaps. */
import { describe, expect, it } from 'vitest';
import { Body, SpiceRotation, type SpiceInstance } from '@cosmolabe/core';
import { residencyArchive } from '../kernel-archive';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type KernelManifest, type KernelState } from '../kernel-residency';
import { KernelStreaming, visibleGaps } from '../kernel-streaming';
import { pointedCraft, pointingStructure } from '../streamed-attitude';

const BUS = -159000;
const ARRAY = -159011;
const manifestOf = (...kernels: object[]) => parseKernelManifest({
  schema: KERNEL_MANIFEST_SCHEMA, catalog: 'm.json',
  kernels: kernels.map((k, order) => ({ name: `k${order}`, url: `k${order}`, order, bytes: 1, residency: 'temporal', ...k })),
});
const archiveOf = (manifest: KernelManifest, state: KernelState = 'resident') => residencyArchive(manifest, () => state);
const gaps = (manifest: KernelManifest, id: number | undefined, state?: KernelState) =>
  KernelStreaming.prototype.attitudeGaps.call({ manifest, archive: archiveOf(manifest, state) } as unknown as KernelStreaming, id, 0, 100);

describe('coverage from a manifest with both formats', () => {
  const ck = { kind: 'CK', coverage: [[0, 100]], structures: [BUS, ARRAY], ck: [{ id: BUS, windows: [[0, 40], [60, 100]] }, { id: ARRAY, windows: [[0, 100]] }] };

  it('takes each structure\'s own windows over the merged ones', () => {
    const archive = archiveOf(manifestOf(ck));
    expect(archive.ckIndex(BUS)!.coverage).toEqual([{ start: 0, end: 40 }, { start: 60, end: 100 }]);
    expect([BUS, ARRAY].map((id) => archive.ckIndex(id)!.readinessAt(50))).toEqual(['uncovered', 'resident']);
  });

  it('takes each body\'s own windows over the merged ones', () => {
    const archive = archiveOf(manifestOf({ kind: 'SPK', coverage: [[0, 100]], bodies: [-159, 5], spk: [{ body: 5, windows: [[0, 100]] }, { body: -159, windows: [[60, 70]] }, { body: -159, windows: [[0, 40]] }] }));
    expect(archive.spkIndex(-159)!.coverage).toEqual([{ start: 0, end: 40 }, { start: 60, end: 70 }]);
    expect(archive.spkIndex(-159)!.readinessAt(50)).toBe('uncovered');
    expect(archive.spkIndex(5)!.readinessAt(50)).toBe('resident');
  });

  it('knows an object with no windows has no data, whatever the merged coverage says', () => {
    const index = archiveOf(manifestOf({ ...ck, ck: [{ id: BUS, windows: [] }, { id: ARRAY, windows: [[0, 100]] }] })).ckIndex(BUS)!;
    expect([index.complete, index.coverage, index.readinessAt(50), index.candidatesAt(50)]).toEqual([true, [], 'uncovered', []]);
  });

  it('still reads a manifest with merged coverage only, and one of each', () => {
    const legacy = { kind: 'CK', coverage: [[0, 40]], structures: [BUS] };
    expect(archiveOf(manifestOf(legacy)).ckIndex(BUS)).toMatchObject({ complete: true, coverage: [{ start: 0, end: 40 }] });
    expect(archiveOf(manifestOf(legacy, { ...ck, coverage: [[50, 100]], ck: [{ id: BUS, windows: [[60, 100]] }] })).ckIndex(BUS)!.coverage)
      .toEqual([{ start: 0, end: 40 }, { start: 60, end: 100 }]);
    // Listed with no coverage at all: unknown, which is not the same as none.
    expect(archiveOf(manifestOf(legacy, { kind: 'CK', residency: 'baseline', structures: [BUS] })).ckIndex(BUS)!.complete).toBe(false);
  });
});

describe('the timeline\'s pointing gaps', () => {
  const both = (bus: number[][], array: number[][]) => manifestOf({ kind: 'CK', coverage: [[0, 100]], ck: [{ id: BUS, windows: bus }, { id: ARRAY, windows: array }] });

  it('shows the spacecraft\'s gap where only an array has data, and not the reverse', () => {
    expect(gaps(both([[0, 40], [60, 100]], [[0, 100]]), BUS)).toEqual([[40, 60]]);
    expect(gaps(both([[0, 100]], [[0, 40]]), BUS)).toEqual([]);
  });

  it('is the same before, while and after the kernels load', () => {
    const manifest = both([[0, 40], [60, 100]], [[0, 100]]);
    for (const state of ['absent', 'pending', 'staged', 'resident', 'failed'] as const) expect(gaps(manifest, BUS, state)).toEqual([[40, 60]]);
  });

  it('claims nothing it cannot know, and everything when no kernel has the spacecraft', () => {
    const arrays = { kind: 'CK', coverage: [[0, 100]], ck: [{ id: ARRAY, windows: [[0, 100]] }] };
    expect(gaps(manifestOf(arrays), BUS)).toEqual([[0, 100]]);
    expect(gaps(manifestOf(arrays), undefined)).toEqual([]);
    expect(gaps(manifestOf(arrays, { kind: 'CK', coverage: [[0, 10]] }), BUS)).toEqual([]);
  });

  it('leaves out gaps too short to see', () => {
    expect(visibleGaps([{ start: -5, end: 10 }, { start: 10.01, end: 90 }, { start: 200, end: 300 }], 0, 100)).toEqual([[90, 100]]);
  });

  it('follows the frame of the first body the catalog names, not of its parts', () => {
    const spice = { frameInfo: (name: string) => ({ id: 1, center: -159, frameClass: 3, classId: name === 'BUS' ? BUS : ARRAY }) } as unknown as SpiceInstance;
    const body = (name: string, frame: string) => ({ name, rotation: new SpiceRotation(spice, frame) }) as unknown as Body;
    const bodies = [body('Array', 'SA'), body('Craft', 'BUS')];
    const attitude = { frames: [], framePrefixes: [], bodies: ['CRAFT', 'ARRAY'] };
    expect(pointingStructure(pointedCraft(bodies, attitude))).toBe(BUS);
    expect(pointingStructure(pointedCraft(bodies, undefined))).toBeUndefined();
  });
});
