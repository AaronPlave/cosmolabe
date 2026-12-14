import { describe, expect, it, vi } from 'vitest';
import type { HeritageSpice } from '@cosmolabe/frames';
import { TimeController, type UniverseRenderer } from '@cosmolabe/three';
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
  target: 'Iapetus', frame: 'IAU_IAPETUS', et: 250,
};

function fixture() {
  const clock = new TimeController(10);
  const posePool = {
    spkpos: () => ({ position: [1, 0, 0], lightTime: 0 }),
    pxform: () => [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };
  const renderer = { timeController: clock, getContext: () => ({ universe: { spiceInstance: posePool } }) };
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  let status: 'pending' | 'ready' | 'failed' = 'pending';
  const stream = {
    manifest, config: { manifestUrl: 'https://example.com/coverage.json' }, signal: lifetime.signal,
    fetchAcquisitionKernel: vi.fn(async () => new Uint8Array(1)),
    residency: { readiness: () => ({ status }) },
    onBufferChange(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    retry: vi.fn(),
  };
  const pool = {
    frames: { clearAll: vi.fn(), furnish: vi.fn(), furnishedNames: () => manifest.kernels.map(k => k.name) },
    ckFileCoverage: (name: string) => manifest.kernels.find(k => k.name === name)?.coverage?.map(([start, end]) => ({ start, end })) ?? [],
  };
  const plan = new StreamedAnalysisPlan(manifest, stream.config.manifestUrl, { pad: 0 });
  const service = streamedAcquisitionGeometry(renderer as unknown as UniverseRenderer, stream as unknown as KernelStreaming,
    plan, async () => pool as unknown as HeritageSpice);
  return { clock, stream, pool, service, lifetime, setStatus(value: typeof status) {
    status = value;
    for (const notify of listeners) notify();
  } };
}

describe('streamed archive geometry', () => {
  it('furnishes historical scopes in manifest order and reuses them without requesting clock changes', async () => {
    const { clock, pool, service, lifetime } = fixture();
    const seek = vi.fn();
    clock.onRequest(seek);
    expect(service.indexedAt?.(250)).toBe(true);
    expect(service.indexedAt?.(150)).toBe(false);
    expect(await service.withGeometry(request, lifetime.signal, spice => spice)).toBe(pool);
    await service.withGeometry({ ...request, et: 260 }, lifetime.signal, () => {});
    await service.withGeometry({ ...request, et: 20 }, lifetime.signal, () => {});
    expect(pool.frames.furnish.mock.calls.map(call => call[0])).toEqual(['base', '07252_07257ra.bc', 'base', '04182_04187pd.bc']);
    expect(clock.et).toBe(10);
    expect(seek).not.toHaveBeenCalled();
  });

  it('distinguishes predicted and reconstructed pointing by file interval', async () => {
    const { service, lifetime } = fixture();
    const findSource = (et: number) => service.withGeometry({ ...request, et, attitudeStructureId: -82000 },
      lifetime.signal, (_pool, source) => source);
    await expect(findSource(20)).resolves.toEqual({ name: '04182_04187pd.bc', quality: 'predicted' });
    await expect(findSource(250)).resolves.toEqual({ name: '07252_07257ra.bc', quality: 'reconstructed' });
  });

  it('clears partially furnished scopes on failure and allows retry', async () => {
    const { stream, pool, service, lifetime } = fixture();
    stream.fetchAcquisitionKernel.mockResolvedValueOnce(new Uint8Array(1)).mockRejectedValueOnce(new Error('offline'));
    await expect(service.withGeometry(request, lifetime.signal, () => {})).rejects.toThrow('Could not fetch acquisition geometry');
    expect(pool.frames.clearAll).toHaveBeenCalledTimes(2);
    await expect(service.withGeometry(request, lifetime.signal, () => 42)).resolves.toBe(42);
  });

  it('cancels historical preparation without querying a partial pool', async () => {
    const { stream, service } = fixture();
    const cancel = new AbortController();
    stream.fetchAcquisitionKernel.mockImplementationOnce(async () => {
      cancel.abort();
      return new Uint8Array(1);
    });
    const query = vi.fn();
    await expect(service.withGeometry(request, cancel.signal, query)).rejects.toMatchObject({ name: 'AbortError' });
    expect(query).not.toHaveBeenCalled();
    await expect(service.withGeometry(request, new AbortController().signal, () => 42)).resolves.toBe(42);
  });

  it('waits for live attitude after positions and cancels a held replay seek', async () => {
    const { clock, service, setStatus } = fixture();
    clock.setGate(() => false);
    const cancel = new AbortController();
    const replay = service.prepareReplay(request, cancel.signal);
    expect(clock.requestedEt).toBe(250);
    cancel.abort();
    await expect(replay).rejects.toMatchObject({ name: 'AbortError' });
    expect(clock.requestedEt).toBe(10);
    let done = false;
    const retry = service.prepareReplay(request, new AbortController().signal).then(() => { done = true; });
    clock.setGate(null);
    expect(clock.et).toBe(250);
    await Promise.resolve();
    expect(done).toBe(false);
    setStatus('ready');
    await retry;
    expect(done).toBe(true);
  });
});
