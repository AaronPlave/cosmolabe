import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpiceTrajectory, type CoverageAssessment, type EtInterval, type EventGeometryDependencies } from '@cosmolabe/core';

/**
 * Which participants a streamed search accepts (#216 review).
 *
 * A catalog body is searched through the SPICE object its trajectory reads; a
 * name the catalog does not list at all (the picker's SPICE-only defaults,
 * such as SUN for phase angle's illuminator) goes to the streamed worker as it
 * is, where each chunk's coverage check decides. A catalog body whose
 * trajectory SPICE cannot reproduce is refused, never swapped for whatever
 * the kernels hold under its name.
 */

const spiceBody = (name: string, target: string) => ({
  name,
  // A SpiceTrajectory in all the finder looks at: its class and its target.
  trajectory: Object.create(SpiceTrajectory.prototype, { spiceTarget: { value: target } }) as SpiceTrajectory,
});
const BODIES: Record<string, unknown> = {
  Earth: spiceBody('Earth', 'EARTH'),
  Mars: spiceBody('Mars', 'MARS'),
  // Sampled states, say: nothing in the kernels reproduces it.
  Probe: { name: 'Probe', trajectory: {} },
};

const calls = {
  coverage: [] as EventGeometryDependencies[],
  gfpa: [] as unknown[][],
};

const MANIFEST = {
  schema: 'cosmolabe.kernel-manifest/1',
  catalog: 'c.json',
  kernels: [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
    { order: 1, name: 'de.bsp', url: 'de.bsp', kind: 'SPK', residency: 'temporal', bytes: 1, coverage: [[0, 1e6]] },
  ],
};

const streamed = vi.hoisted(() => ({ value: null as unknown }));

vi.mock('../loader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../loader')>()),
  getSpice: () => ({ bodn2c: () => null, spkSegments: () => [] }),
  getGeometryWorker: () => null,
  getUniverse: () => ({ getBody: (name: string) => BODIES[name] }),
  getStreamedAnalysis: () => streamed.value,
}));

const { KERNEL_MANIFEST_SCHEMA, parseKernelManifest } = await import('../kernel-residency');
const { StreamedAnalysisPlan } = await import('../streamed-analysis');
const finder = await import('../event-finder.svelte');
const { ef, currentSearchUnavailable, resetForScene, resetForm, setRole, setWindow, runSearch } = finder;
const { analysis } = await import('../analysis.svelte');
const { vs } = await import('../viewer-state.svelte');

function worker() {
  return {
    search: () => ({
      cancelled: false, progress: null, busy: false, cancel() {}, finish() {},
      coverage: async (dependencies: EventGeometryDependencies): Promise<CoverageAssessment> => {
        calls.coverage.push(dependencies);
        return { status: 'available', windows: [{ start: 0, end: 1e6 }], exact: true, problems: [], caveats: [] };
      },
      provider: {
        gfpa: async (...args: unknown[]): Promise<EtInterval[]> => {
          calls.gfpa.push(args);
          return [{ start: 2_000, end: 3_000 }];
        },
        angle: async () => 12.5,
        gfsep: async () => [], gfdist: async () => [], gfoclt: async () => [], gfposc: async () => [],
      },
    }),
  };
}

beforeEach(() => {
  calls.coverage.length = 0;
  calls.gfpa.length = 0;
  streamed.value = {
    plan: new StreamedAnalysisPlan(parseKernelManifest({ ...MANIFEST, schema: KERNEL_MANIFEST_SCHEMA } as never), 'http://x/m.json'),
    search: worker(),
    profiles: worker(),
  };
  analysis.reference.abcorr = 'LT+S';
  vs.kernelCount = 1;
  vs.scrubBaseMin = 0;
  vs.scrubBaseMax = 1e6;
  ef.kind = 'phase-angle';
  resetForm();
  setRole('observer', 'Earth');
  setRole('target', 'Mars');
  setRole('illuminator', 'SUN');
  setWindow(1_000, 9_000);
});

afterEach(() => {
  resetForScene();
  streamed.value = null;
  vs.kernelCount = 0;
});

describe('streamed search participants', () => {
  it('searches phase with the default SUN illuminator the catalog does not list', async () => {
    expect(ef.form?.bodies.illuminator).toBe('SUN');
    expect(currentSearchUnavailable()).toBeNull();

    await runSearch();
    expect(ef.fault).toBeNull();
    expect(ef.events).toHaveLength(1);
    // The window search, then the extreme angle inside the window it found.
    expect(calls.gfpa.map((args) => args[4])).toEqual(['<', 'ABSMIN']);
    // SPICE gets the raw name, alongside the catalog bodies' own SPICE objects,
    // and the chunk's coverage check is asked about it.
    expect(calls.gfpa[0].slice(0, 4)).toEqual(['MARS', 'SUN', 'LT+S', 'EARTH']);
    expect(calls.coverage).toHaveLength(1);
    const read = calls.coverage[0].vectors.flatMap((v) => [v.target, v.observer]);
    expect(read).toContain('SUN');
    expect(read).toContain('MARS');
    expect(read).toContain('EARTH');
  });

  it('refuses a catalog body whose trajectory SPICE cannot reproduce, without searching', async () => {
    setRole('target', 'Probe');
    expect(currentSearchUnavailable()?.message).toMatch(/Probe has no supported SPICE trajectory/);

    await runSearch();
    expect(ef.fault?.message).toMatch(/Probe has no supported SPICE trajectory/);
    expect(calls.gfpa).toHaveLength(0);
    expect(calls.coverage).toHaveLength(0);
  });
});
