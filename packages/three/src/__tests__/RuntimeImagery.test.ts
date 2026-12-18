import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { imageryBoundsInBody, type ImageryBounds } from '@cosmolabe/control';
import { RuntimeImagery, type ImagerySelection } from '../RuntimeImagery.js';
import { classifyImageryCoverage, describeImageryLayers } from '../ImageryLayers.js';
import { overlapsCubeBlockBounds } from '../CubeImageryLayer.js';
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
  it('keeps Titan Trek mosaic latitude extents and wrapped regional coverage in discovery', async () => {
    const { imagery } = fixture();
    const sourceBounds: ImageryBounds[] = [
      [-179.9999889, -90, 180, 89.9999889], // Cassini VIMS color-ratio, 2- and 5-micron mosaics
      [-180, -65.0034525, 179.9910756, 45.0077818], // Cassini controlled ISS mosaic
      [-2, -10, 3, 20],
    ];
    imagery.register({ id: 'titan', label: 'Titan', resolve: vi.fn(), search: async () =>
      sourceBounds.map((bounds, i) => ({ id: String(i), title: String(i), bounds: imageryBoundsInBody(bounds, 180) })) });
    const { products } = await imagery.discover('Titan', { kind: 'provider', provider: 'titan' });
    const [vims, iss, regional] = products.map(product => product.bounds);
    expect(vims).toEqual([-180, -90, 180, 89.9999889]);
    expect(iss).toEqual([-180, -65.0034525, 180, 45.0077818]);
    expect(regional).toEqual([178, -10, -177, 20]);
    expect(classifyImageryCoverage(vims)).toMatchObject({ global: true });
    expect(classifyImageryCoverage(iss)).toMatchObject({ global: false, fullLongitude: true });
    expect(classifyImageryCoverage(regional)).toMatchObject({ localized: true, eastUnwrapped: 183 });
    expect(overlapsCubeBlockBounds([178, -1, 179, 1], regional!)).toBe(true);
    expect(overlapsCubeBlockBounds([-179, -1, -178, 1], regional!)).toBe(true);
    expect(overlapsCubeBlockBounds([-1, -1, 1, 1], regional!)).toBe(false);
    expect(imageryBoundsInBody([-2, -10, 0, 20], 180)).toEqual([178, -10, 180, 20]);
    expect(imageryBoundsInBody([0, -10, 3, 20], 180)).toEqual([-180, -10, -177, 20]);
    imagery.dispose();
  });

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

  it('rejects a known incompatible body, frame, or projection despite a manual override', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const imagery = new RuntimeImagery(() => ({ frame: 'MOON_ME_DE421', naifId: 301, add: vi.fn(), remove: vi.fn(), layers: () => [] }));
    try {
      for (const [crs, error] of [['IAU_2015:49900', /different body/], ['IAU:2015:30130', /Polar stereographic/],
        ['urn:example:crs:MOON_PA_DE421', /MOON_PA_DE421 does not match/]] as const) {
        const registration = {
          body: 'Moon', frame: 'MOON_ME_DE421', crs, matrixSet: 'grid', radiusMeters: 1737400,
          projection: 'geographic', units: 'degrees', axisOrder: 'east-north',
          longitudeConvention: 'east-positive-180', latitudeConvention: 'planetocentric',
        } as const;
        const source = { kind: 'wmts', url: 'https://tiles.example/capabilities.xml', registration } as const;
        await expect(imagery.discover('Moon', source)).rejects.toThrow(error);
        await expect(imagery.add('Moon', { ...source, matrixSet: 'grid', layer: 'test', format: 'image/png' })).rejects.toThrow(error);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { imagery.dispose(); }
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

  it.each(['xyz', 'tms'] as const)('probes a regional %s source at its first available zoom', async kind => {
    const fetch = vi.fn(async (url: string) => url.includes('/5/') ? bitmap() : new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    const bounds: [number, number, number, number] = [10, 50, 12, 52];
    await expect(imagery.add('Mars', { ...template, kind, bounds })).rejects.toThrow('HTTP 404');
    await expect(imagery.add('Mars', { ...template, kind, bounds, minZoom: 12 })).rejects.toThrow('Invalid imagery levels');
    await imagery.add('Mars', { ...template, kind, bounds, minZoom: 5 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(`https://tiles.example/5/33/${kind === 'xyz' ? 6 : 25}.png`, expect.anything());
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: kind, minZoom: 5, bounds }), expect.anything(), undefined);
    imagery.dispose();
  });

  it('pages provider searches and caches each page independently', async () => {
    const { imagery } = fixture();
    const inventory = Array.from({ length: 85 }, (_, i) => ({ id: String(i), title: `Product ${i}` }));
    const search = vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => ({
      products: inventory.slice(offset, offset + limit), more: offset + limit < inventory.length, total: inventory.length,
    }));
    imagery.register({ id: 'many', label: 'Many', search, resolve: vi.fn() });
    const source = { kind: 'provider', provider: 'many' } as const;
    const first = await imagery.discover('Mars', source);
    const second = await imagery.discover('Mars', source, { offset: first.nextOffset! });
    expect(second.products.map(p => p.id)).toEqual(inventory.slice(40, 80).map(p => p.id));
    const end = await imagery.discover('Mars', source, { offset: second.nextOffset! });
    expect(end).toMatchObject({ total: 85, more: false, nextOffset: null });
    expect(end.products.map(p => p.id)).toEqual(['80', '81', '82', '83', '84']);
    expect(await imagery.discover('Mars', source, { offset: first.nextOffset! })).toEqual(second);
    expect(search).toHaveBeenCalledTimes(3);
    imagery.dispose();
  });

  it('discards provider discovery that finishes after the scene changes', async () => {
    const { imagery } = fixture();
    const search = deferred<{ id: string; title: string }[]>();
    const run = vi.fn((_request: { signal: AbortSignal }) => search.promise);
    imagery.register({ id: 'late', label: 'Late', search: run, resolve: vi.fn() });
    const pending = imagery.discover('Mars', { kind: 'provider', provider: 'late' });
    const signal = run.mock.lastCall?.[0]?.signal;
    imagery.dispose();
    search.resolve([{ id: 'stale', title: 'Stale' }]);
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(signal?.aborted).toBe(true);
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

  it('draws a provider\'s emitted-light raster as night, passing only declared values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bitmap()));
    const { imagery, add } = fixture();
    const metadata = { id: 'lights', title: 'Night lights', illumination: 'night' as const };
    const unregister = imagery.register({ id: 'host', label: 'Host', search: async () => [metadata, { id: 'odd', title: 'Odd', illumination: 'glow' as never }],
      resolve: async ({ product }) => ({ source: template, metadata: product === 'odd' ? { id: 'odd', title: 'Odd', illumination: 'glow' as never } : metadata }) });
    const found = await imagery.discover('Mars', { kind: 'provider', provider: 'host' });
    expect(found.products.map(p => p.illumination)).toEqual(['night', undefined]);
    await imagery.add('Mars', { kind: 'provider', provider: 'host', product: 'lights' });
    await imagery.add('Mars', { kind: 'provider', provider: 'host', product: 'odd' });
    expect(add.mock.calls.map(([config]) => config.illumination)).toEqual(['night', undefined]);
    unregister();
    imagery.dispose();
  });

  it('resolves a host provider lazily and normalizes its raster through the same add path', async () => {
    const fetch = vi.fn(async () => bitmap());
    vi.stubGlobal('fetch', fetch);
    const { imagery, add } = fixture();
    const metadata = { id: 'ctx', title: 'CTX mosaic', attribution: 'Provider credits', license: 'Provider license', illumination: 'baked' as const };
    const resolve = vi.fn(async () => ({ source: template, metadata }));
    const search = vi.fn(async () => [metadata]);
    const source = { kind: 'provider', provider: 'host-provider' } as const;
    const unregister = imagery.register({ id: source.provider, label: 'Host provider', search, resolve });
    const initial = await imagery.discover('Mars', source);
    expect(initial.products[0]).toMatchObject({ id: metadata.id, title: metadata.title, attribution: metadata.attribution, license: metadata.license });
    initial.products[0].title = 'Changed by caller';
    expect((await imagery.discover('Mars', source)).products[0].title).toBe(metadata.title);
    expect(search).toHaveBeenCalledTimes(1);
    await imagery.discover('Mars', source, { refresh: true });
    expect(search).toHaveBeenCalledTimes(2);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await imagery.add('Mars', { kind: 'provider', provider: 'host-provider', product: 'ctx' });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ attribution: metadata.attribution, illumination: 'baked' }),
      { provider: 'host-provider', product: 'ctx', license: metadata.license }, undefined);
    unregister();
    expect(imagery.listProviders()).toEqual([]);
    imagery.dispose();
  });
});
