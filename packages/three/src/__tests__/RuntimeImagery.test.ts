import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeImagery, type ImagerySelection } from '../RuntimeImagery.js';
import { describeImageryLayers } from '../ImageryLayers.js';
import type { TerrainImageryConfig } from '../TerrainManager.js';

const template: Extract<ImagerySelection, { kind: 'xyz' | 'tms' }> = {
  kind: 'xyz', template: 'https://tiles.example/{z}/{x}/{y}.png', body: 'Mars',
  projection: 'geographic', latitudeConvention: 'planetocentric', levels: 12, tileSize: 256,
};
const bitmap = () => new Response('tile', { headers: { 'Content-Type': 'image/png' } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

function fixture() {
  const add = vi.fn(async (config: TerrainImageryConfig) => describeImageryLayers([{ ...config, id: 'runtime-1' }], 3396)[0]);
  const remove = vi.fn(() => true);
  const imagery = new RuntimeImagery(() => ({ add, remove, layers: () => [] }));
  return { add, imagery, remove };
}

beforeEach(() => vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 256, height: 256, close() {} }))));
afterEach(() => vi.unstubAllGlobals());

describe('runtime imagery discovery and validation', () => {
  it('deduplicates capabilities reads and evicts a rejected or oversized document', async () => {
    const fetch = vi.fn(async () => new Response('oversized', { headers: { 'Content-Length': '13000000' } }));
    vi.stubGlobal('fetch', fetch);
    const { imagery } = fixture();
    const source = { kind: 'wmts', url: 'https://example.com/wmts.xml' } as const;
    const requests = await Promise.allSettled([imagery.discover('Earth', source), imagery.discover('Earth', source)]);
    expect(requests.every(r => r.status === 'rejected' && /exceeds 12 MiB/.test(String(r.reason)))).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(imagery.discover('Earth', source, { refresh: true })).rejects.toThrow('exceeds 12 MiB');
    expect(fetch).toHaveBeenCalledTimes(2);
    imagery.dispose();
  });

  it('rejects unregistered grids before fetching and non-raster responses before mutating the stack', async () => {
    const fetch = vi.fn(async () => new Response('<html>'));
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    await expect(imagery.add('Earth', template)).rejects.toThrow('differs');
    await expect(imagery.add('Mars', { ...template, projection: 'web-mercator' })).rejects.toThrow('Web Mercator for Earth');
    await expect(imagery.add('Mars', { ...template, template: 'https://tiles.example/{x}.png' })).rejects.toThrow('placeholders');
    expect(fetch).not.toHaveBeenCalled();
    await expect(imagery.add('Mars', template)).rejects.toThrow('supported raster image');
    expect(add).not.toHaveBeenCalled();
    fetch.mockResolvedValue(bitmap());
    vi.mocked(createImageBitmap).mockResolvedValueOnce({ width: 128, height: 128, close() {} });
    await expect(imagery.add('Mars', template)).rejects.toThrow('dimensions do not match');
    expect(add).not.toHaveBeenCalled();
    imagery.dispose();
  });

  it('uses the declared row origin for the probe and passes the same registration through to the stack', async () => {
    const fetch = vi.fn(async () => bitmap());
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    await imagery.add('Mars', { ...template, kind: 'tms', bounds: [10, 50, 12, 52] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://tiles.example/0/1/0.png', expect.objectContaining({ credentials: 'omit' }));
    expect(add).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tms', latitudeConvention: 'planetocentric', bounds: [10, 50, 12, 52],
    }), expect.any(Object), undefined);
    imagery.dispose();
  });

  it('retires a pending probe on scene disposal and rejects a concurrent addition', async () => {
    const fetch = vi.fn((_url: string, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }));
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    const pending = imagery.add('Mars', template);
    await expect(imagery.add('Mars', template)).rejects.toThrow('already being validated');
    imagery.dispose();
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(add).not.toHaveBeenCalled();
  });

  it('rolls back a layer when its setup completes after the scene was disposed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bitmap()));
    const entering = deferred<void>();
    const finish = deferred<ReturnType<typeof describeImageryLayers>[number]>();
    const remove = vi.fn(() => true);
    const imagery = new RuntimeImagery(() => ({
      layers: () => [],
      add: () => { entering.resolve(); return finish.promise; },
      remove,
    }));
    const pending = imagery.add('Mars', template);
    await entering.promise;
    imagery.dispose();
    finish.resolve(describeImageryLayers([{ url: template.template, id: 'runtime-1' }], 3396)[0]);
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(remove).toHaveBeenCalledExactlyOnceWith('runtime-1');
  });

  it('resolves a host provider lazily and normalizes its raster through the same add path', async () => {
    const fetch = vi.fn(async () => bitmap());
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    const metadata = { id: 'ctx', title: 'CTX mosaic', attribution: 'Provider credits', license: 'Provider license' };
    const resolve = vi.fn(async () => ({ source: template, metadata }));
    const search = vi.fn(async () => [metadata]);
    const source = { kind: 'provider', provider: 'host-provider' } as const;
    const unregister = imagery.register({ id: source.provider, label: 'Host provider', search, resolve });
    const initial = await imagery.discover('Mars', source);
    expect(initial.products[0]).toMatchObject(metadata);
    initial.products[0].title = 'Changed by caller';
    expect((await imagery.discover('Mars', source)).products[0].title).toBe(metadata.title);
    expect(search).toHaveBeenCalledTimes(1);
    await imagery.discover('Mars', source, { refresh: true });
    expect(search).toHaveBeenCalledTimes(2);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await imagery.add('Mars', { kind: 'provider', provider: 'host-provider', product: 'ctx' });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ attribution: metadata.attribution }),
      { provider: 'host-provider', product: 'ctx', license: metadata.license }, undefined);
    unregister();
    expect(imagery.listProviders()).toEqual([]);
    imagery.dispose();
  });
});
