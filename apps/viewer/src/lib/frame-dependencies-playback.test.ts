import { describe, expect, it } from 'vitest';
import { ckKernelWanted, FrameDependencies, manifestCkRefs, parseTextKernelData } from './frame-dependencies';
import { KERNEL_MANIFEST_SCHEMA, KernelResidency, parseKernelManifest, planResidency, type ManifestKernel } from './kernel-residency';

// Frame definitions in the shape of lro_frames_2014049_v01.tf and lro_dlre_frames_2026015_v05.tf.
const FK = `KPL/FK
Example only, not data: FRAME_FAKE = 1
\\begindata
      FRAME_LRO_SC_BUS         = -85000
      FRAME_-85000_NAME        = 'LRO_SC_BUS'
      FRAME_-85000_CLASS       = 3
      FRAME_-85000_CLASS_ID    = -85000
      FRAME_LRO_LROCNACL       = -85600
      FRAME_-85600_NAME        = 'LRO_LROCNACL'
      FRAME_-85600_CLASS       = 3
      FRAME_-85600_CLASS_ID    = -85600
      FRAME_LRO_SA             = -85030
      FRAME_-85030_NAME        = 'LRO_SA'
      FRAME_-85030_CLASS       = 3
      FRAME_-85030_CLASS_ID    = -85030
      FRAME_LRO_LOLA           = -85500
      FRAME_-85500_NAME        = 'LRO_LOLA'
      FRAME_-85500_CLASS       = 4
      TKFRAME_-85500_RELATIVE  = 'LRO_SC_BUS'
      TKFRAME_-85500_ANGLES    = ( 0.0, 0.0
                                   0.0 )
      FRAME_LRO_DLRE           = -85200
      FRAME_-85200_NAME        = 'LRO_DLRE'
      FRAME_-85200_CLASS       = 4
      TKFRAME_-85200_RELATIVE  = 'LRO_SC_BUS'
      FRAME_LRO_DLRE_AZI_REF   = -85201
      FRAME_-85201_NAME        = 'LRO_DLRE_AZI_REF'
      FRAME_-85201_CLASS       = 4
      TKFRAME_-85201_RELATIVE  = 'LRO_DLRE'
      FRAME_LRO_DLRE_AZI_GIM   = -85202
      FRAME_-85202_NAME        = 'LRO_DLRE_AZI_GIM'
      FRAME_-85202_CLASS       = 3
      FRAME_-85202_CLASS_ID    = -85202
      FRAME_LRO_DYN            = -85900
      FRAME_-85900_NAME        = 'LRO_DYN'
      FRAME_-85900_CLASS       = 5
      FRAME_MOON_ME_DE421      = 31007
      FRAME_31007_NAME         = 'MOON_ME_DE421'
      FRAME_31007_CLASS        = 4
      TKFRAME_31007_RELATIVE   = 'MOON_PA_DE421'
      FRAME_MOON_PA_DE421      = 31006
      FRAME_31006_NAME         = 'MOON_PA_DE421'
      FRAME_31006_CLASS        = 2
\\begintext
`;

const ck = (order: number, name: string, structures: { id: number; refs?: number[] }[], start = 0, end = 86_400): ManifestKernel => ({
  order, name, url: name, kind: 'CK', residency: 'temporal', coverage: [[start, end]], bytes: 10, ck: structures,
});
const kernels: ManifestKernel[] = [
  { order: 0, name: 'lro.tf', url: 'lro.tf', kind: 'FK', residency: 'baseline' },
  ck(1, 'bus.bc', [{ id: -85000, refs: [1] }]),
  ck(2, 'lroc.bc', [{ id: -85600, refs: [-85000] }]),
  ck(3, 'sa.bc', [{ id: -85030, refs: [-85000] }]),
  ck(4, 'dlre.bc', [{ id: -85202, refs: [-85201] }]),
];

describe('frame dependencies', () => {
  const pool = parseTextKernelData(FK);
  const deps = new FrameDependencies(pool, manifestCkRefs(kernels));

  it('reads data sections only, including multi-line arrays', () => {
    expect(pool.has('FRAME_FAKE')).toBe(false);
    expect(pool.get('TKFRAME_-85500_RELATIVE')).toEqual(['LRO_SC_BUS']);
    expect(pool.get('TKFRAME_-85500_ANGLES')).toEqual([0, 0, 0]);
  });

  it('follows CK segment references and TK parents to the structures a frame needs', () => {
    expect([...deps.structures('J2000')!]).toEqual([]);
    expect([...deps.structures('MOON_ME_DE421')!]).toEqual([]);
    expect([...deps.structures('LRO_SC_BUS')!]).toEqual([-85000]);
    expect([...deps.structures('lro_lola')!]).toEqual([-85000]);
    expect([...deps.structures('LRO_SA')!].sort()).toEqual([-85030, -85000].sort());
    expect([...deps.structures('LRO_LROCNACL')!].sort()).toEqual([-85600, -85000].sort());
    expect([...deps.structures('LRO_DLRE_AZI_GIM')!].sort()).toEqual([-85202, -85000].sort());
    expect([...deps.union(['LRO_SA', 'J2000'])!].sort()).toEqual([-85030, -85000].sort());
  });

  it('assumes every CK where it cannot follow the chain', () => {
    expect(deps.structures('LRO_DYN')).toBeNull();
    expect(deps.structures('NOT_A_FRAME')).toBeNull();
    expect(deps.union(['LRO_SA', 'LRO_DYN'])).toBeNull();
    const unrecorded = new FrameDependencies(pool, manifestCkRefs([ck(1, 'bus.bc', [{ id: -85000 }])]));
    expect(unrecorded.structures('LRO_LOLA')).toBeNull();
  });

  it('plans only the CKs active consumers need', () => {
    const manifest = parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'lro.json', kernels });
    const plan = (structures: ReadonlySet<number> | null) =>
      planResidency(manifest, 43_200, 0, new Set(), { padSeconds: 60, prefetchWallSeconds: 0, minPrefetchSeconds: 0, retainFactor: 0, temporalByteBudget: 1e9, ckStructures: () => structures });
    expect(plan(null).required).toEqual(['lro.tf', 'bus.bc', 'lroc.bc', 'sa.bc', 'dlre.bc']);
    expect(plan(new Set()).required).toEqual(['lro.tf']);
    expect(plan(deps.structures('LRO_SA')).required).toEqual(['lro.tf', 'bus.bc', 'sa.bc']);
    expect(ckKernelWanted({ kind: 'CK' }, new Set())).toBe(true);
  });

  it('reports one consumer ready while another articulation is still pending', () => {
    const manifest = parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'lro.json', kernels });
    const loaded: string[] = [];
    const residency = new KernelResidency(manifest, {
      fetchBytes: async () => new Uint8Array(1),
      pool: { furnish: (n) => { loaded.push(n); }, unload: () => {} },
      policy: { padSeconds: 60, prefetchWallSeconds: 0, minPrefetchSeconds: 0, retainFactor: 0, temporalByteBudget: 1e9, ckStructures: () => null },
    });
    residency['loadedList'] = ['lro.tf', 'bus.bc'];
    expect(residency.readiness(43_200, { structures: deps.structures('LRO_SC_BUS') }).status).toBe('ready');
    expect(residency.readiness(43_200, { structures: deps.structures('LRO_SA') })).toEqual({ status: 'pending', missing: ['sa.bc'], requested: false });
  });
});
