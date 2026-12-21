import { describe, expect, it, vi } from 'vitest';
import { acquisitionAttitudeSource, TimeController, type GeometrySearchWorker, type UniverseRenderer } from '@cosmolabe/three';
import type { HeritageSpice } from '@cosmolabe/frames';
import type { KernelStreaming } from './kernel-streaming';
import { KERNEL_MANIFEST_SCHEMA, type KernelManifest } from './kernel-residency';
import type { AcquisitionGeometryRequest } from './observation-geometry';
import { StreamedAnalysisPlan } from './streamed-analysis';
import { streamedAcquisitionGeometry } from './streamed-acquisition';

const manifest: KernelManifest = {
  schema: KERNEL_MANIFEST_SCHEMA, catalog: 'cassini-mission.json',
  kernels: [
    { order: 0, name: 'base', url: 'base', kind: 'FK', residency: 'baseline', bytes: 1 },
    { order: 1, name: '04182_04187pd.bc', url: 'early', kind: 'CK', residency: 'temporal', bytes: 1, coverage: [[0, 100]] },
    { order: 2, name: '07252_07257ra.bc', url: 'late', kind: 'CK', residency: 'temporal', bytes: 1, coverage: [[200, 300]] },
  ],
};
const request: AcquisitionGeometryRequest = {
  acquisition: { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC', abcorr: 'NONE' },
  target: 'Iapetus', frame: 'IAU_IAPETUS', et: 250, attitudeStructureId: -82000,
};

function fixture(budgetBytes = 400) {
  const clock = new TimeController(10);
  const renderer = { timeController: clock };
  const lifetime = new AbortController();
  const stream = {
    manifest, config: { manifestUrl: 'https://example.com/coverage.json' }, signal: lifetime.signal,
    structuresFor: () => null,
  };
  const pool = {
    frames: { furnishedNames: () => manifest.kernels.map(k => k.name) },
    ckFileCoverage: (name: string) => manifest.kernels.find(k => k.name === name)?.coverage?.map(([start, end]) => ({ start, end })) ?? [],
  } as unknown as HeritageSpice;
  const runScoped = vi.fn<GeometrySearchWorker['runScoped']>().mockImplementation((_, signal, run) => {
    signal.throwIfAborted();
    return run({ acquisition: async ({ request, ckQuality }) => ({ attitude: acquisitionAttitudeSource(pool, request, ckQuality) }) } as Parameters<typeof run>[0]);
  });
  const plan = new StreamedAnalysisPlan(manifest, stream.config.manifestUrl, { pad: 0, budgetBytes });
  const service = streamedAcquisitionGeometry(renderer as unknown as UniverseRenderer, stream as unknown as KernelStreaming,
    plan, { runScoped } as unknown as GeometrySearchWorker);
  return { clock, plan, runScoped, service, lifetime };
}

describe('streamed archive geometry', () => {
  it('looks up exact scoped acquisitions and pointing quality without requesting clock changes', async () => {
    const { clock, plan, runScoped, service, lifetime } = fixture();
    const seek = vi.fn();
    clock.onRequest(seek);
    expect(service.indexedAt?.(250)).toBe(true);
    expect(service.indexedAt?.(150)).toBe(false);
    const late = await service.queryGeometry({ request }, lifetime.signal);
    expect(late.attitude).toEqual({ name: '07252_07257ra.bc', quality: 'reconstructed' });
    const early = await service.queryGeometry({ request: { ...request, et: 20 } }, lifetime.signal);
    expect(early.attitude).toEqual({ name: '04182_04187pd.bc', quality: 'predicted' });
    expect(runScoped.mock.calls.map(([scope]) => scope.key)).toEqual([250, 20].map(et =>
      `acquisition:${plan.scope({ start: et, end: et }, true).key}`));
    expect(clock.et).toBe(10);
    expect(seek).not.toHaveBeenCalled();
  });

  it('reports a retryable inspection failure from the worker and permits the next check', async () => {
    const { runScoped, service, lifetime } = fixture();
    runScoped.mockRejectedValueOnce(new Error('offline'));
    await expect(service.queryGeometry({ request }, lifetime.signal)).rejects.toThrow('Retry the product check');
    await expect(service.queryGeometry({ request }, lifetime.signal)).resolves.toMatchObject({ attitude: { quality: 'reconstructed' } });
  });

  it('refuses an oversized scope and rejects checks for a disposed scene', async () => {
    const { runScoped, service, lifetime } = fixture(1);
    const signal = new AbortController().signal;
    await expect(service.queryGeometry({ request }, signal)).rejects.toThrow('historical geometry memory limit');
    lifetime.abort();
    await expect(service.queryGeometry({ request }, signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(runScoped).not.toHaveBeenCalled();
  });
});

describe('native acquisition attitude through the scene', () => {
  const thinned = {
    order: 3, name: 'bus.thin.bc', url: 'bus.thin.bc', kind: 'CK', residency: 'temporal', bytes: 10, coverage: [[0, 300]],
    ck: [{ id: -85000 }], precision: 'thinned',
    derivedFrom: { name: 'bus.bc', url: 'https://archive.example/pub/naif/bus.bc', bytes: 4096, sha256: 'f'.repeat(64),
      segmentIndex: { url: 'bus.bc.segments.json', bytes: 2, sha256: 'e'.repeat(64) } },
  } as const;

  function scene(budgetBytes = 1e9) {
    const lro: KernelManifest = { ...manifest, catalog: 'lro-mission.json', kernels: [...manifest.kernels, thinned as unknown as KernelManifest['kernels'][number]] };
    const lifetime = new AbortController();
    const stream = {
      manifest: lro, signal: lifetime.signal, structuresFor: () => new Set([-85000]),
      config: { manifestUrl: 'https://example.com/coverage.json', nativeArchive: { archive: 'https://archive.example/pub/naif/', mirror: 'https://mirror.example/' } },
    };
    const plan = new StreamedAnalysisPlan(lro, stream.config.manifestUrl, { pad: 0, budgetBytes });
    const service = streamedAcquisitionGeometry({ timeController: new TimeController(10) } as unknown as UniverseRenderer,
      stream as unknown as KernelStreaming, plan, { runScoped: vi.fn() } as unknown as GeometrySearchWorker);
    // The segment index never arrives on its own: only an abort settles it.
    const downloads: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_, reject) => {
      downloads.push(init!.signal!);
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
    }));
    return { service, lifetime, downloads };
  }

  it('aborts a superseded inspection download once no inspection waits for it', async () => {
    const { service, downloads } = scene();
    try {
      const first = new AbortController();
      const second = new AbortController();
      const a = service.nativeAttitude!(10, 20, ['LRO_LROCNACL'], first.signal);
      const b = service.nativeAttitude!(10, 20, ['LRO_LROCNACL'], second.signal);
      await Promise.resolve();
      expect(downloads).toHaveLength(1);
      first.abort(new DOMException('superseded', 'AbortError'));
      await expect(a).rejects.toThrow(/superseded/);
      expect(downloads[0]!.aborted).toBe(false);
      second.abort(new DOMException('closed', 'AbortError'));
      await expect(b).rejects.toThrow(/closed/);
      expect(downloads[0]!.aborted).toBe(true);
      expect(service.nativeCache).toEqual({ entries: 0, heldBytes: 0, pending: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aborts native downloads when the catalog is disposed', async () => {
    const { service, lifetime, downloads } = scene();
    try {
      const inspection = service.nativeAttitude!(10, 20, ['LRO_LROCNACL'], new AbortController().signal);
      await Promise.resolve();
      lifetime.abort(new DOMException('catalog closed', 'AbortError'));
      await expect(inspection).rejects.toThrow(/catalog closed/);
      expect(downloads[0]!.aborted).toBe(true);
      expect(service.nativeCache?.pending).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
