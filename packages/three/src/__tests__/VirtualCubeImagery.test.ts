import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CubeImageryLayer, cubeBlockInsideBounds, cubeBlockOverlapsBounds, renderBounds } from '../CubeImageryLayer.js';
import { InThreadExecutor, SourceTileCache, VirtualCubeSource, VirtualSourceConfigError, WorkerExecutor, buildTileUrl, capabilitiesGrid, produceVirtualTile, splitBudget, type VirtualWorkerRequest, type VirtualWorkerReply, type VirtualSourceDescriptor } from '../VirtualCubeImagery.js';
import { SourceBudgetError, containingSourceTile, upsampleFromParent, type ProjectedSourceGrid } from '../surface/ProjectedImagery.js';
import { cubeFaceToDirection, cubeTileAt, cubeTileId, type CubeFace } from '../surface/CubeSphere.js';
import { imageryTileRect, type CubeImageryManifest, type ImageryAddress } from '../surface/CubeImagery.js';
import type { DecodedSourceTile } from '../surface/ProjectedImagery.js';
import type { TerrainImageryConfig } from '../TerrainManager.js';
import { describeImageryLayers } from '../ImageryLayers.js';

const R = 1737.4e3;
const tick = () => new Promise(r => setTimeout(r, 0));
const faces: CubeFace[] = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];

/** A fake tile server: answers by URL, records requests, can hold or fail them. */
function server(answer: (url: string) => number = () => 200, ignoreAbort = false) {
  const requests: string[] = [];
  const held = new Map<string, () => void>();
  let hold = false;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (hold) await new Promise<void>((resolve, reject) => {
      held.set(url, resolve);
      if (!ignoreAbort) init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
    const status = answer(url);
    return new Response(status === 200 ? new Blob([url]) : null, { status });
  }) as unknown as typeof fetch;
  // One colour per URL day (or per URL), so pixels say which day was drawn.
  const decode = async (blob: Blob): Promise<DecodedSourceTile> => {
    const url = await blob.text();
    if (url.includes('corrupt')) throw new Error('corrupt PNG');
    const day = /\d{4}-\d{2}-(\d{2})/.exec(url)?.[1];
    const value = day ? Number(day) * 10 : 200;
    return { width: 4, height: 4, data: new Uint8ClampedArray(64).map((_, i) => (i % 4 === 3 ? 255 : value)) };
  };
  return { requests, fetchImpl, decode, held, setHold: (v: boolean) => { hold = v; }, release: () => { for (const r of held.values()) r(); held.clear(); } };
}

const XYZ: TerrainImageryConfig = { id: 'daily', type: 'xyz', projection: 'EPSG:3857', levels: 6, dimension: 4,
  url: 'https://tiles.test/Layer/default/2024-06-01/GoogleMapsCompatible/{z}/{y}/{x}.jpg' };
const options = (cache: SourceTileCache) => ({ tileSize: 8, gutter: 1, ellipsoid: null, radiusKm: 6371, executor: new InThreadExecutor(cache) });

const xyzGridMatrices = () => [
  { id: '0', index: 0, cols: 2, rows: 1, tileWidth: 4, tileHeight: 4, x0: -180, y0: 90, dx: 45, dy: 45 },
  { id: '1', index: 1, cols: 4, rows: 2, tileWidth: 4, tileHeight: 4, x0: -180, y0: 90, dx: 22.5, dy: 22.5 },
];

describe('SourceTileCache', () => {
  it('shares a request between consumers and aborts it only when all abandon it', async () => {
    const s = server(); s.setHold(true);
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode });
    const a = new AbortController(), b = new AbortController();
    const first = cache.get('https://t/1', a.signal), second = cache.get('https://t/1', b.signal);
    await tick();
    expect(s.requests).toEqual(['https://t/1']);
    a.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(cache.stats.aborted).toBe(0);
    s.release();
    expect((await second).data![0]).toBe(200);
    expect(cache.stats).toMatchObject({ requests: 1, tiles: 1 });
    // A later reader is served from memory.
    await cache.get('https://t/1', new AbortController().signal);
    expect(cache.stats.hits).toBe(1);
    // Both consumers abandoning a request aborts it.
    s.setHold(true);
    const c = new AbortController(), d = new AbortController();
    const p1 = cache.get('https://t/2', c.signal).catch(e => e), p2 = cache.get('https://t/2', d.signal).catch(e => e);
    await tick(); c.abort(); d.abort();
    expect((await p1).name).toBe('AbortError'); expect((await p2).name).toBe('AbortError');
    expect(cache.stats.aborted).toBe(1);
  });

  it('caches declared gaps as transparent and remembers failures with backoff', async () => {
    const s = server(url => (url.endsWith('404') ? 404 : url.endsWith('500') ? 500 : 200));
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode, retryFailedMs: 60_000 });
    expect((await cache.get('https://t/404', new AbortController().signal)).data).toBeNull();
    expect(cache.stats.nodata).toBe(1);
    await expect(cache.get('https://t/500', new AbortController().signal)).rejects.toThrow('HTTP 500');
    const before = s.requests.length;
    await expect(cache.get('https://t/500', new AbortController().signal)).rejects.toThrow('HTTP 500');
    expect(s.requests.length).toBe(before); // within backoff: not requested again
    cache.retryFailed();
    await expect(cache.get('https://t/500', new AbortController().signal)).rejects.toThrow();
    expect(s.requests.length).toBeGreaterThan(before);
  }, 20_000);

  it('escalates the failure backoff across consecutive failures; retryFailed resets it', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const s = server();
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => s.fetchImpl(`${String(input)}#corrupt`, init)) as typeof fetch;
      const cache = new SourceTileCache({ fetchImpl, decode: s.decode, retryFailedMs: 1000 });
      const get = () => cache.get('https://t/0/0/0.png', new AbortController().signal).catch(() => {});
      // Returns the time of the next request: the first moment the backoff lets it through.
      const nextRequestAfter = async (from: number) => {
        const before = s.requests.length;
        for (now = from; s.requests.length === before; now += 100) await get();
        return now - 100 - from;
      };
      await get();
      expect(s.requests.length).toBe(1);
      const delays = [];
      for (let i = 0; i < 3; i++) delays.push(await nextRequestAfter(now));
      expect(delays.map(d => Math.round(d / 1000))).toEqual([1, 2, 4]);
      cache.retryFailed();
      await get(); // forgotten: requested at once, and the backoff starts again from the base
      expect(await nextRequestAfter(now)).toBeLessThanOrEqual(1100);
    } finally { clock.mockRestore(); }
  });

  it('keeps fully transparent tiles as gaps, not decoded zeros', async () => {
    const s = server();
    const decode = async () => ({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode });
    const tile = await cache.get('https://t/empty', new AbortController().signal);
    expect(tile.data).toBeNull();
    expect(cache.stats).toMatchObject({ transparent: 1, tiles: 1 });
    expect(cache.stats.residentBytes).toBeLessThan(1024);
  });

  it('bounds concurrency and decoded bytes', async () => {
    const s = server(); s.setHold(true);
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode, maxConcurrent: 2, maxBytes: 64 * 3 });
    const all = Array.from({ length: 5 }, (_, i) => cache.get(`https://t/${i}`, new AbortController().signal));
    await tick();
    expect(s.requests.length).toBe(2);
    expect(cache.stats.queued).toBe(3);
    for (let i = 0; i < 5; i++) { s.release(); await tick(); await tick(); }
    await Promise.all(all);
    expect(s.requests.length).toBe(5);
    expect(cache.stats.residentBytes).toBeLessThanOrEqual(64 * 3);
    expect(cache.stats.evicted).toBe(2);
  });
});

describe('VirtualCubeSource', () => {
  it('produces registered tiles from the day it is given and never another', async () => {
    const s = server();
    const source = new VirtualCubeSource(XYZ, options(new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode })));
    source.setDate('2024-06-03');
    await source.ready;
    const result = await source.produce({ face: 'px', level: 2, x: 1, y: 2 }, new AbortController().signal);
    expect(s.requests.length).toBeGreaterThan(0);
    expect(s.requests.every(u => u.includes('/default/2024-06-03/'))).toBe(true);
    expect(result.data[0]).toBe(30);
    expect(result.data[3]).toBe(255);
    expect(source.coverage).toMatchObject({ kind: 'virtual', projection: 'mercator', nativeMatrix: '5', minLevel: 0 });
    // Retired mid-flight: a day change while fetching never yields the old day's pixels.
    s.setHold(true);
    const pending = source.produce({ face: 'px', level: 3, x: 3, y: 3 }, new AbortController().signal).catch(e => e);
    await tick();
    source.setDate('2024-06-04');
    s.release();
    expect((await pending).name).toBe('AbortError');
  });

  it('abandons a failed tile\'s other source requests', async () => {
    const s = server(url => (url.endsWith('/1/0/0.png') ? 404 : 200));
    s.setHold(true);
    const geographic: TerrainImageryConfig = { type: 'xyz', levels: 1, dimension: 4, url: 'https://t/{z}/{y}/{x}.png', latitudeConvention: 'planetocentric' };
    const cache = new SourceTileCache({ fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/0/0/0.png')) throw new TypeError('network down'); // no parent at level 0
      return s.fetchImpl(input, init);
    }) as typeof fetch, decode: s.decode, retryFailedMs: 60_000 });
    const source = new VirtualCubeSource(geographic, options(cache));
    await source.ready;
    // The px face reads tiles (0,0) and (1,0) at level 0: one fails at once, the other is held.
    await expect(source.produce({ face: 'px', level: 0, x: 0, y: 0 }, new AbortController().signal)).rejects.toThrow();
    await tick();
    expect(cache.stats.aborted).toBe(1); // the held request was abandoned, not left running
    s.release();
  }, 20_000);

  it('fails closed for a dated layer whose URL cannot carry the day', async () => {
    const s = server();
    const source = new VirtualCubeSource({ ...XYZ, url: 'https://tiles.test/static/{z}/{y}/{x}.jpg' }, options(new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode })));
    await source.ready;
    expect(() => source.setDate('2024-06-01')).toThrow(/cannot take effect/);
    // A capabilities source learns its template late; the day is checked when it arrives.
    const rad = Math.PI / 180;
    const capabilities = { layers: [{ identifier: 'Static', boundingBox: null, styles: [], dimensions: [],
      resourceUrls: [{ template: 'https://t/{TileMatrix}/{TileRow}/{TileCol}.jpg', resourceType: 'tile', format: 'image/jpeg' }],
      tileMatrixSets: [{ identifier: 'g', supportedCRS: 'EPSG:4326', tileMatrices: [{ identifier: '0', tileWidth: 4, tileHeight: 4, matrixWidth: 2, matrixHeight: 1, bounds: [-180 * rad, -90 * rad, 180 * rad, 90 * rad] }] }] }] };
    const early = new VirtualCubeSource({ type: 'wmts-capabilities', url: 'https://t/caps.xml' }, { ...options(new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode })),
      fetchCapabilities: async () => { await tick(); return capabilities as never; } });
    early.setDate('2024-06-01');
    await expect(early.ready).rejects.toThrow(/cannot take effect/);
  });

  it('draws a corrupt tile from its true parent, counted degraded, and fails when no parent loads', async () => {
    const s = server();
    const corrupt = (u: string) => /\/3\/\d+\/\d+/.test(u);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => s.fetchImpl(corrupt(String(input)) ? `${String(input)}#corrupt` : input, init)) as typeof fetch;
    const geographic: TerrainImageryConfig = { type: 'xyz', levels: 4, dimension: 4, url: 'https://t/{z}/{y}/{x}.png', latitudeConvention: 'planetocentric' };
    const source = new VirtualCubeSource(geographic, options(new SourceTileCache({ fetchImpl, decode: s.decode })));
    await source.ready;
    const address = cubeTileAt([1, 0.2, 0.1], 3);
    const result = await source.produce(address, new AbortController().signal);
    expect(result.matrix).toBe('3');
    expect(result.degradedTiles).toBeGreaterThan(0);
    expect(source.stats.degraded).toBe(1);
    expect(result.displayedMatrices).toEqual(['2']);
    source.setInterpolation('nearest');
    const nearest = await source.produce(address, new AbortController().signal);
    expect(nearest.displayedMatrices).toEqual(['2']);
    expect(nearest.degradedTiles).toBeGreaterThan(0);
    source.dispose();
    const all = (async (input: RequestInfo | URL, init?: RequestInit) => s.fetchImpl(`${String(input)}#corrupt`, init)) as typeof fetch;
    const broken = new VirtualCubeSource(geographic, options(new SourceTileCache({ fetchImpl: all, decode: s.decode })));
    await expect(broken.produce(address, new AbortController().signal)).rejects.toThrow('corrupt');
  });

  it('never reads below the declared floor when producing a regional cube overlay', async () => {
    const s = server(url => Number(new URL(url).pathname.split('/')[2]) < 2 ? 404 : 200);
    const source = new VirtualCubeSource({
      type: 'xyz', url: 'https://tiles.test/regional/{z}/{y}/{x}.png', projection: 'CRS:84', latitudeConvention: 'planetocentric',
      bounds: [-25, -25, 25, 25], levels: 4, minZoom: 2, dimension: 4,
    }, options(new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode })));
    try {
      await source.ready;
      const result = await source.produce(cubeTileAt([1, 0.1, 0.1], 3), new AbortController().signal);
      expect(result.sourceTiles).toBeGreaterThan(0);
      expect(source.coverage?.firstMatrix).toBe('2');
      expect(s.requests.every(url => /\/regional\/[23]\//.test(url))).toBe(true);
    } finally {
      source.dispose();
    }
  });

  it('falls back only to a coarser WMTS tile that wholly contains the failed one', async () => {
    // Non-nested matrices: matrix 1 starts 10° west of matrix 0, so its tiles straddle matrix-0 edges.
    const m0 = { id: 'A', index: 0, cols: 2, rows: 1, tileWidth: 4, tileHeight: 4, x0: -180, y0: 90, dx: 45, dy: 45 };
    const m1 = { id: 'B', index: 1, cols: 5, rows: 2, tileWidth: 4, tileHeight: 4, x0: -190, y0: 90, dx: 22.5, dy: 22.5 };
    expect(containingSourceTile(m0, m1, 3, 0)).toEqual({ col: 1, row: 0 }); // 80..170°E inside 0..180°E
    expect(containingSourceTile(m0, m1, 1, 1)).toEqual({ col: 0, row: 0 }); // 100..10°W inside 180..0°W
    expect(containingSourceTile(m0, m1, 2, 0)).toBeNull(); // 10°W..80°E straddles 0°
    const nested = xyzGridMatrices();
    expect(containingSourceTile(nested[0], nested[1], 1, 1)).toEqual({ col: 0, row: 0 });
    // Addressing agrees with containment: the pixels come from the tile that holds the child, by position.
    const ramp: DecodedSourceTile = { width: 4, height: 4, data: new Uint8ClampedArray(64).map((_, i) => (i % 4 === 3 ? 255 : (i >> 2) % 4 * 60)) };
    const up = upsampleFromParent(ramp, m0, 1, 0, m1, 3, 0);
    // Child pixel 0 centre is at 85.6°E: parent column 85.6/45 − 0.5 ≈ 1.4 → between 60 and 120.
    expect(up.data![0]).toBeGreaterThan(60); expect(up.data![0]).toBeLessThan(120);

    // Through the producer: every matrix-1 tile is corrupt; matrix-0 tiles have distinct colours.
    const fetchImpl = (async (input: RequestInfo | URL) => new Response(new Blob([String(input)]), { status: 200 })) as typeof fetch;
    const decode = async (blob: Blob): Promise<DecodedSourceTile> => {
      const url = await blob.text();
      if (url.includes('/B/')) throw new Error('corrupt PNG');
      const value = url.endsWith('/A/0/0.png') ? 50 : 150;
      return { width: 4, height: 4, data: new Uint8ClampedArray(64).map((_, i) => (i % 4 === 3 ? 255 : value)) };
    };
    const grid: ProjectedSourceGrid = { projection: 'geographic', latitudeConvention: 'planetocentric', matrices: [m0, m1], minMatrix: 0, bounds: null };
    const descriptor: VirtualSourceDescriptor = { grid, url: { template: 'https://t/{TileMatrix}/{TileRow}/{TileCol}.png', tms: false, dimensions: {} }, tileSize: 8, gutter: 1, ellipsoid: null, maxSourcePixels: 1e6 };
    const at = (lat: number, lon: number) => cubeTileAt([Math.cos(lat * Math.PI / 180) * Math.cos(lon * Math.PI / 180), Math.cos(lat * Math.PI / 180) * Math.sin(lon * Math.PI / 180), Math.sin(lat * Math.PI / 180)], 3);
    const cache = new SourceTileCache({ fetchImpl, decode });
    const contained = await produceVirtualTile(descriptor, at(20, 120), undefined, cache, new AbortController().signal);
    expect(contained.matrix).toBe('B');
    expect(contained.degradedTiles).toBe(contained.sourceTiles); // all read tiles failed and were drawn from their container
    expect(contained.data[0]).toBe(150); // from matrix-0 tile 1 (0..180°E), the one that holds it
    // Over 0° the child straddles both matrix-0 tiles: no fallback, the cube tile fails and its ancestor stays.
    await expect(produceVirtualTile(descriptor, at(20, 0), undefined, cache, new AbortController().signal)).rejects.toThrow('corrupt');
  });

  it('keeps limited WMTS gutters transparent and skips excluded coarser addresses during fallback', async () => {
    const coarse = { id: 'coarse', index: 0, cols: 2, rows: 1, tileWidth: 64, tileHeight: 64, x0: -180, y0: 90, dx: 2.8125, dy: 2.8125,
      limits: { minCol: 1, maxCol: 1, minRow: 0, maxRow: 0 } };
    const fine = { ...coarse, id: 'fine', index: 1, cols: 4, rows: 2, dx: 1.40625, dy: 1.40625,
      limits: { minCol: 2, maxCol: 2, minRow: 0, maxRow: 1 } };
    expect(containingSourceTile(coarse, fine, 1, 0)).toBeNull();
    expect(containingSourceTile(coarse, fine, 2, 0)).toEqual({ col: 1, row: 0 });
    const grid: ProjectedSourceGrid = { projection: 'geographic', latitudeConvention: 'planetocentric', matrices: [coarse, fine], minMatrix: 0, bounds: null };
    const source: VirtualSourceDescriptor = { grid, url: { template: 'https://t/{TileMatrix}/{TileRow}/{TileCol}.png', tms: false, dimensions: {} },
      tileSize: 8, gutter: 2, ellipsoid: null, maxSourcePixels: 1e6 };
    const s = server();
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: async blob => {
      if ((await blob.text()).includes('/fine/')) throw new Error('corrupt PNG');
      return { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4).fill(255) };
    } });
    const address = cubeTileAt([1, 0.01, 0.09], 4);
    const tile = await produceVirtualTile(source, address, undefined, cache, new AbortController().signal);
    expect(tile.matrix).toBe('fine');
    expect(tile.degradedTiles).toBeGreaterThan(0);
    expect(s.requests.every(url => /\/fine\/[01]\/2\.png$|\/coarse\/0\/1\.png$/.test(url))).toBe(true);
    const alpha = tile.data.filter((_, i) => i % 4 === 3);
    expect(alpha).toContain(0);
    expect(alpha).toContain(255);
  });

  it('builds a GIBS-style EPSG:4326 grid from capabilities, with its own matrices and time dimension', () => {
    const rad = Math.PI / 180;
    // GIBS 250m: level 0 is 2×1 tiles of 512 px at 0.5625°/px (576° wide, data in the first 360°).
    const tm = (id: string, w: number, h: number, deg: number) => ({ identifier: id, tileWidth: 512, tileHeight: 512, matrixWidth: w, matrixHeight: h,
      bounds: [-180 * rad, (90 - h * 512 * deg) * rad, (-180 + w * 512 * deg) * rad, 90 * rad] });
    const capabilities = { layers: [{ identifier: 'VIIRS', boundingBox: { bounds: [-180 * rad, -90 * rad, 180 * rad, 90 * rad] },
      resourceUrls: [{ template: 'https://gibs/wmts/epsg4326/best/VIIRS/default/{Time}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.jpg', resourceType: 'tile', format: 'image/jpeg' }],
      styles: [{ identifier: 'default', isDefault: true }], dimensions: [{ identifier: 'Time', defaultValue: '2026-11-26', values: [], uom: '', current: false }],
      tileMatrixSets: [{ identifier: '250m', supportedCRS: 'urn:ogc:def:crs:OGC:1.3:CRS84', tileMatrices: [tm('0', 2, 1, 0.5625), tm('1', 3, 2, 0.28125)] }] }] };
    const built = capabilitiesGrid(capabilities as never, { url: '', layer: 'VIIRS', tileMatrixSet: '250m' }, 'geodetic');
    expect(built.grid.projection).toBe('geographic');
    expect(built.grid.matrices[1]).toMatchObject({ cols: 3, rows: 2, x0: -180, y0: 90 });
    expect(built.grid.matrices[1].dx).toBeCloseTo(0.28125, 12);
    expect(buildTileUrl(built.url, built.grid.matrices[1], 2, 1, '2024-06-01')).toBe('https://gibs/wmts/epsg4326/best/VIIRS/default/2024-06-01/250m/1/1/2.jpg');
    expect(buildTileUrl(built.url, built.grid.matrices[0], 0, 0, undefined)).toContain('/default/2026-11-26/');
    expect(built.grid.bounds).toBeNull();
  });
});

describe('WorkerExecutor protocol', () => {
  /** The worker's message handler, run in-process behind a Worker-shaped object. */
  function fakeWorker(s: ReturnType<typeof server>) {
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode });
    const sources = new Map<string, VirtualSourceDescriptor>(), jobs = new Map<number, AbortController>();
    const posted: VirtualWorkerRequest[] = [];
    const worker = { onmessage: null as ((e: MessageEvent<VirtualWorkerReply>) => void) | null, onerror: null, terminate: vi.fn(),
      postMessage(msg: VirtualWorkerRequest) {
        posted.push(msg);
        if (msg.type === 'source') sources.set(msg.key, msg.source);
        else if (msg.type === 'abort') jobs.get(msg.id)?.abort();
        else if (msg.type === 'produce') {
          const c = new AbortController(); jobs.set(msg.id, c);
          produceVirtualTile(sources.get(msg.key)!, msg.address, msg.date, cache, c.signal)
            .then(result => worker.onmessage?.({ data: { type: 'tile', id: msg.id, result, stats: cache.stats } } as MessageEvent<VirtualWorkerReply>))
            .catch(e => worker.onmessage?.({ data: { type: 'error', id: msg.id, message: String(e?.message), aborted: e?.name === 'AbortError', stats: cache.stats } } as MessageEvent<VirtualWorkerReply>));
        }
      } };
    return { worker, posted };
  }

  it('sends each source once, returns tiles with the shared cache stats, and forwards aborts', async () => {
    const s = server(), { worker, posted } = fakeWorker(s);
    const executor = new WorkerExecutor(worker as unknown as Worker, { maxBytes: 1 << 20 });
    const source = new VirtualCubeSource(XYZ, { tileSize: 8, gutter: 1, ellipsoid: null, radiusKm: 6371, executor });
    source.setDate('2024-06-02');
    const tile = await source.produce({ face: 'px', level: 2, x: 1, y: 2 }, new AbortController().signal);
    await source.produce({ face: 'px', level: 2, x: 2, y: 2 }, new AbortController().signal);
    expect(tile.data[0]).toBe(20);
    expect(posted.filter(m => m.type === 'source')).toHaveLength(1);
    expect(executor.stats.requests).toBe(s.requests.length);
    s.setHold(true);
    const c = new AbortController();
    const pending = source.produce({ face: 'nx', level: 4, x: 9, y: 9 }, c.signal).catch(e => e); // uncached source tiles
    await tick(); c.abort();
    expect(posted.some(m => m.type === 'abort')).toBe(true);
    expect((await pending).name).toBe('AbortError');
    source.dispose();
    expect(posted.find(m => m.type === 'release-source')).toMatchObject({ key: posted.find(m => m.type === 'source')!.key });
    await expect(source.produce({ face: 'px', level: 2, x: 1, y: 2 }, new AbortController().signal)).rejects.toThrow('Layer removed');
    executor.dispose();
    expect(worker.terminate).toHaveBeenCalled();
  });
});

describe('WorkerExecutor pool routing', () => {
  it('keeps neighbouring tiles on one worker cache and spreads distant ones, with pooled stats', () => {
    const posted: Array<Array<{ type: string; address?: ImageryAddress }>> = [[], [], []];
    const workers = posted.map(log => ({ onmessage: null, onerror: null, terminate: vi.fn(), postMessage: (m: { type: string; address?: ImageryAddress }) => log.push(m) }));
    const executor = new WorkerExecutor(workers as unknown as Worker[], { maxBytes: 3 << 20, maxConcurrent: 9 });
    const source = { grid: null, url: { template: '', tms: false, dimensions: {} }, tileSize: 8, gutter: 1, ellipsoid: null, maxSourcePixels: 1 } as unknown as VirtualSourceDescriptor;
    const go = (a: ImageryAddress) => { void executor.produce('s', source, a, undefined, new AbortController().signal).catch(() => {}); };
    // Four siblings and their children share a level-(L−3) ancestor: one worker.
    for (let x = 64; x < 66; x++) for (let y = 64; y < 66; y++) go({ face: 'px', level: 10, x, y });
    const busy = posted.map(log => log.filter(m => m.type === 'produce').length);
    expect(busy.filter(n => n > 0)).toHaveLength(1);
    for (let i = 0; i < 24; i++) go({ face: (['px', 'nx', 'py', 'ny', 'pz', 'nz'] as const)[i % 6], level: 10, x: i * 40, y: i * 13 });
    expect(posted.filter(log => log.some(m => m.type === 'produce')).length).toBeGreaterThan(1);
    // Budgets are split across the pool; stats are its totals.
    expect(posted.every(log => log[0].type === 'init')).toBe(true);
    expect(executor.stats.maxBytes).toBe(3 << 20);
    executor.dispose();
  });
});

/** A cube product listing every tile to level 1 (a base). */
function cubeManifest(): CubeImageryManifest {
  const tiles: string[] = [];
  for (const face of faces) for (let level = 0; level <= 1; level++) for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) tiles.push(cubeTileId({ face, level, x, y }));
  return { format: 'cosmolabe-cube-imagery-1', source: { id: 'base', kind: 'imagery', version: 'v1' }, bodyId: 'Moon',
    registration: { crsId: 'cosmolabe:cube-gnomonic-1/IAU_MOON', pixelConvention: 'corner', registrationErrorKm: 0, resampling: 'test', footprint: 'test' },
    tileSize: 8, gutter: 1, encoding: 'png', colorSpace: 'srgb', minLevel: 0, maxLevel: 1, uri: 'tiles/{face}/{level}/{x}/{y}.png', tiles };
}

function geometryTile(a: ImageryAddress, n = 9): THREE.Group {
  const { u0, v0, size } = imageryTileRect(a);
  const pts: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) pts.push(...cubeFaceToDirection(a.face, u0 + size * i / (n - 1), v0 + size * j / (n - 1)).map(c => c * R));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pts), 3));
  const index: number[] = [];
  for (let j = 0; j + 1 < n; j++) for (let i = 0; i + 1 < n; i++) { const k = j * n + i; index.push(k, k + 1, k + n + 1, k, k + n + 1, k + n); }
  geometry.setIndex(index);
  const scene = new THREE.Group(); scene.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()));
  return scene;
}

describe('mixed cube + virtual imagery stack', () => {
  async function stack(s = server()) {
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode });
    const loadTexture = vi.fn(async () => ({ texture: new THREE.Texture(), bytes: 10 * 10 * 4 * 4 / 3, downloadBytes: 1 }));
    const layers: TerrainImageryConfig[] = [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, XYZ];
    const layer = new CubeImageryLayer({ url: layers[0].url, layers, residentLevel: 0 }, { fetchManifest: async () => cubeManifest(), loadTexture, sourceCache: cache });
    const address = cubeTileAt([1, 0, 0], 2);
    const tileSet = new THREE.Group(), scene = geometryTile(address);
    tileSet.add(scene); layer.addTile(scene, scene, address);
    const cam = new THREE.PerspectiveCamera(60, 1.6, 1, 1e8);
    cam.position.set(R + 2_000_000, 0, 0); cam.up.set(0, 0, 1); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    const frame = async (n = 1) => { for (let i = 0; i < n; i++) { layer.update(cam, tileSet.matrixWorld, 2 * Math.tan(Math.PI / 6) / 800, null); await tick(); await tick(); } };
    return { s, cache, layer, frame, loadTexture };
  }

  it('composes a cube product with a resampled XYZ layer under one budget and identity', async () => {
    const { s, layer, frame, loadTexture } = await stack();
    layer.setSourceDate('daily', '2024-06-02');
    await layer.ready;
    await frame(20);
    expect(loadTexture).toHaveBeenCalled(); // cube base pages
    expect(s.requests.length).toBeGreaterThan(0); // source tiles for the virtual layer
    expect(s.requests.every(u => u.includes('2024-06-02'))).toBe(true);
    const report = layer.virtualSources[0];
    expect(report).toMatchObject({ id: 'daily', date: '2024-06-02' });
    expect(report.stats.produced).toBeGreaterThan(0);
    expect(layer.stats.textures).toBeGreaterThan(1);
    expect(layer.stats.sourceCache!.requests).toBe(s.requests.length);
    const info = layer.imageryLayers.find(l => l.id === 'daily')!;
    expect(info.view?.zoomLevel).not.toBeNull();
  });

  it('reuses a middle slot while its old work is still settling and bounds repeated add/remove', async () => {
    const { layer, frame, s } = await stack(server(() => 200, true));
    const add = (id: string) => {
      const config = { ...XYZ, id, url: `https://tiles.test/${id}/{z}/{y}/{x}.jpg` };
      const [info] = describeImageryLayers([config], R / 1000);
      return layer.addLayer(config, { ...info, role: 'overlay', optional: true, runtime: { product: id, provider: null, license: null } }, undefined);
    };
    const order = () => layer.imageryLayers.map(info => info.id);
    try {
      await layer.ready;
      await frame(8);
      s.setHold(true);
      await add('middle');
      await vi.waitFor(async () => { await frame(); expect(s.requests.some(url => url.includes('/middle/'))).toBe(true); });
      await add('top');
      expect(order()).toEqual(['base', 'daily', 'middle', 'top']);
      expect(layer.removeLayer('middle')).toBe(true);
      const pending = add('removed-during-setup');
      const retired = expect(pending).rejects.toThrow('removed during setup');
      expect(layer.removeLayer('removed-during-setup')).toBe(true);
      await add('replacement');
      await retired;
      s.setHold(false);
      s.release();
      await vi.waitFor(async () => {
        await frame();
        expect(layer.imageryLayers.at(-1)).toMatchObject({ id: 'replacement', status: 'ok', view: { drawn: true } });
      });
      expect(order()).toEqual(['base', 'daily', 'top', 'replacement']);
      const stable = ['base', 'daily', 'top'];
      expect(layer.setLayerVisible('replacement', false)).toBe(true);
      await frame();
      expect(layer.sampleAt([1, 0, 0]).at(-1)).toMatchObject({ id: 'replacement', enabled: 0 });
      expect(layer.removeLayer('replacement')).toBe(true);
      for (const id of ['again-1', 'again-2', 'again-3']) {
        await add(id);
        await frame(2);
        expect(layer.removeLayer(id)).toBe(true);
        expect(order()).toEqual(stable);
      }
      await frame(5);
      const report = layer.stats;
      expect(report.sourceCache!.aborted).toBeGreaterThan(0);
      expect(report.sourceCache!.residentBytes).toBeLessThanOrEqual(report.sourceCache!.maxBytes);
      expect(layer.virtualSources.map(source => source.id).sort()).toEqual(['daily', 'top']);
      const internals = layer as unknown as { entries: Map<string, { source: { info: { id: string } } }> };
      expect([...internals.entries.values()].every(entry => stable.includes(entry.source.info.id))).toBe(true);
    } finally {
      layer.dispose();
      s.release();
    }
  });

  it('switches days atomically: old work aborted, old pages released, only the new day requested', async () => {
    const { s, layer, frame } = await stack();
    layer.setSourceDate('daily', '2024-06-02');
    await layer.ready; await frame(20);
    const resident = layer.virtualSources[0].stats.produced;
    expect(resident).toBeGreaterThan(0);
    s.requests.length = 0;
    layer.setSourceDate('daily', '2024-06-05');
    expect(layer.imageryLayers.find(l => l.id === 'daily')!.requests).toBe(0);
    await frame(20);
    expect(s.requests.length).toBeGreaterThan(0);
    expect(s.requests.every(u => u.includes('2024-06-05'))).toBe(true);
    // No day: nothing requested, nothing drawn for the layer.
    s.requests.length = 0;
    layer.setSourceDate('daily', null);
    await frame(5);
    expect(s.requests).toEqual([]);
    expect(layer.sampleAt(cubeFaceToDirection('px', 0.1, 0.1) as [number, number, number])[1].enabled).toBe(0);
  });

  it('a failing virtual base leaves base coverage unproven, and recovers on explicit retry', async () => {
    let down = true;
    const s = server(() => (down ? 503 : 200));
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode, retryFailedMs: 60_000 });
    const layer = new CubeImageryLayer({ url: XYZ.url, layers: [{ ...XYZ, id: 'base' }], residentLevel: 0, virtualTileSize: 8, virtualGutter: 1, retryFailedMs: 60_000, maxSourcePixels: 16 * 4 * 4 }, { sourceCache: cache });
    const address = cubeTileAt([1, 0, 0], 2);
    const tileSet = new THREE.Group(), scene = geometryTile(address);
    tileSet.add(scene); layer.addTile(scene, scene, address);
    const cam = new THREE.PerspectiveCamera(60, 1.6, 1, 1e8);
    cam.position.set(R + 2_000_000, 0, 0); cam.up.set(0, 0, 1); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    const frame = async (n = 1) => { for (let i = 0; i < n; i++) { layer.update(cam, tileSet.matrixWorld, 2 * Math.tan(Math.PI / 6) / 800, null); await tick(); await tick(); } };
    await layer.ready;
    await vi.waitFor(async () => { await frame(); expect(layer.stats.failures).toBeGreaterThan(0); }, { timeout: 15_000 });
    await frame(3);
    expect(layer.stats.baseUncoveredBlocks).toBeGreaterThan(0); // the static map stays: no unproven base
    expect(layer.imageryLayers[0].status).not.toBe('ok');
    down = false;
    layer.retryFailed();
    await vi.waitFor(async () => { await frame(); expect(layer.stats.baseUncoveredBlocks).toBe(0); }, { timeout: 15_000 });
    layer.dispose();
  }, 40_000);

  it('a hidden virtual layer requests nothing until switched on', async () => {
    const s = server();
    const cache = new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode });
    const layers: TerrainImageryConfig[] = [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, { ...XYZ, visible: false }];
    const layer = new CubeImageryLayer({ url: layers[0].url, layers }, { fetchManifest: async () => cubeManifest(), loadTexture: async () => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }), sourceCache: cache });
    await layer.ready;
    expect(layer.virtualSources).toEqual([]); // not even its grid is set up
    expect(s.requests).toEqual([]);
    layer.dispose();
  });
});

describe('TerrainManager: dated non-cube layers over cube terrain', () => {
  const NO_RENDERER = undefined as unknown as THREE.WebGLRenderer;
  async function make(daily: Partial<TerrainImageryConfig>) {
    const { TerrainManager } = await import('../TerrainManager.js');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).endsWith('imagery.json') ? Response.json({ ...cubeManifest(), bodyId: 'Earth', registration: { ...cubeManifest().registration, crsId: 'cosmolabe:cube-gnomonic-1/IAU_EARTH' } }) : new Response('', { status: 404 })));
    return new TerrainManager({ type: '3dtiles', url: 'https://example.invalid/t/tileset.json', datum: { verticalDatum: 'reference-sphere', heightConvention: 'radial' },
      cubeSphere: { cpuGrids: 'https://example.invalid/t/cpu-grids.json', residentLevel: 0 },
      imagery: [{ id: 'base', type: 'cube', url: 'https://example.invalid/i/imagery.json' }, { ...XYZ, ...daily }] }, [6378.137, 6378.137, 6356.752], NO_RENDERER);
  }

  it('follows the simulation day through the cube renderer and reports it', async () => {
    const tm = await make({ temporal: { policy: 'follow-simulation', start: '2022-01-14', end: 'present', latencyDays: 1 } });
    try {
      await tm.cubeImageryLayer!.ready;
      expect(tm.cubeImageryLayer!.virtualSources[0].date).toBeNull(); // no clock yet: nothing requested
      tm.updateImageryTime(Date.parse('2024-03-09T17:00:00Z'), 0);
      await vi.waitFor(() => expect(tm.cubeImageryLayer!.virtualSources[0].date).toBe('2024-03-09'));
      expect(tm.imageryLayers.find(l => l.id === 'daily')!.temporal).toMatchObject({ policy: 'follow-simulation', date: '2024-03-09' });
      expect(tm.setImageryLayerTime('daily', { date: '2024-03-01' })).toBe(true);
      expect(tm.cubeImageryLayer!.virtualSources[0].date).toBe('2024-03-01');
      // Before the product's first day: none shown, none requested.
      expect(tm.setImageryLayerTime('daily', { date: '2020-01-01' })).toBe(true);
      expect(tm.cubeImageryLayer!.virtualSources[0].date).toBeNull();
    } finally { tm.dispose(); vi.unstubAllGlobals(); }
  });

  it('fails closed when a dated layer URL cannot carry the day', async () => {
    const tm = await make({ url: 'https://tiles.test/static/{z}/{y}/{x}.jpg', temporal: { policy: 'fixed', date: '2024-06-01' } });
    try {
      await tm.cubeImageryLayer!.ready.catch(() => {});
      await vi.waitFor(() => expect(tm.imageryLayers.find(l => l.id === 'daily')!.status).toBe('failed'));
      expect(tm.cubeImageryLayer!.virtualSources.find(v => v.id === 'daily')?.date ?? null).toBeNull();
    } finally { tm.dispose(); vi.unstubAllGlobals(); }
  });
});

/** Review regressions (#398): stacks, ellipsoidal bounds, recovery, strict limits. */
describe('virtual imagery review regressions', () => {
  const direction = (latDeg: number, lonDeg = 0): [number, number, number] => {
    const p = latDeg * Math.PI / 180, l = lonDeg * Math.PI / 180;
    return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
  };
  /** One geometry tile under a camera 2000 km above `dir`; `frame(n)` updates and lets work settle. */
  function view(layer: CubeImageryLayer, dir: [number, number, number], level = 2) {
    const address = cubeTileAt(dir, level);
    const tileSet = new THREE.Group(), scene = geometryTile(address);
    tileSet.add(scene); layer.addTile(scene, scene, address);
    const cam = new THREE.PerspectiveCamera(60, 1.6, 1, 1e8);
    cam.position.set(...dir.map(c => c * (R + 2_000_000)) as [number, number, number]);
    cam.up.set(0, 0, 1); if (Math.abs(dir[2]) > 0.99) cam.up.set(1, 0, 0);
    cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    return async (n = 1) => { for (let i = 0; i < n; i++) { layer.update(cam, tileSet.matrixWorld, 2 * Math.tan(Math.PI / 6) / 800, null); await tick(); await tick(); } };
  }
  const texture = async () => ({ texture: new THREE.Texture(), bytes: Math.round(10 * 10 * 4 * 4 / 3), downloadBytes: 1 });
  const GLOBAL: TerrainImageryConfig = { id: 'global', type: 'xyz', projection: 'EPSG:4326', levels: 6, dimension: 4, url: 'https://tiles.test/global/{z}/{y}/{x}.png', latitudeConvention: 'planetocentric' };

  describe('P1: a virtual base under native cube products', () => {
    const region: TerrainImageryConfig = { id: 'mission', type: 'cube', url: 'http://test/mission/imagery.json', bounds: [-20, -20, 20, 20] };
    it('stacks a native mission-region product over global virtual imagery of the same body', async () => {
      const s = server();
      const layer = new CubeImageryLayer({ url: GLOBAL.url, layers: [GLOBAL, region], residentLevel: 0, virtualTileSize: 8, virtualGutter: 1 },
        { frame: 'IAU_MOON', bodyId: 'Moon', fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode }) });
      await layer.ready;
      const frame = view(layer, [1, 0, 0]);
      await vi.waitFor(async () => {
        await frame();
        expect(layer.imageryLayers.map(l => l.status)).toEqual(['ok', 'ok']);
        expect(layer.virtualSources[0].stats.produced).toBeGreaterThan(0);
        expect(layer.stats.textures).toBeGreaterThan(6); // virtual base roots and native mission pages
      });
      expect(layer.productMetadata).not.toBeNull();
      layer.dispose();
    });
    it('names the mismatch when the body or the virtual tile size differs', async () => {
      for (const [deps, cfg, expected] of [
        [{ bodyId: 'Mars' }, {}, /body Moon ≠ Mars/],
        [{ bodyId: 'Moon' }, { virtualTileSize: 16 }, /tile 8\+1 ≠ 16\+1 \(virtual base: set cubeSphere.imagery.virtualTileSize/],
      ] as const) {
        const layer = new CubeImageryLayer({ url: GLOBAL.url, layers: [GLOBAL, region], residentLevel: 0, virtualTileSize: 8, virtualGutter: 1, ...cfg },
          { frame: 'IAU_MOON', ...deps, fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: server().fetchImpl, decode: server().decode }) });
        await layer.ready;
        await vi.waitFor(() => expect(layer.imageryLayers[1].status).toBe('failed'));
        // The base keeps working; the overlay alone is refused, with its reason.
        expect(layer.imageryLayers[0].status).not.toBe('failed');
        expect(layer.imageryLayers[1].setupError).toMatch(expected);
        layer.dispose();
      }
    });
    it('TerrainManager passes the terrain body to the cube renderer', async () => {
      const { TerrainManager } = await import('../TerrainManager.js');
      vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).endsWith('imagery.json') ? Response.json({ ...cubeManifest(), bodyId: 'Earth', registration: { ...cubeManifest().registration, crsId: 'cosmolabe:cube-gnomonic-1/IAU_EARTH' } }) : new Response('', { status: 404 })));
      const tm = new TerrainManager({ type: '3dtiles', url: 'https://example.invalid/t/tileset.json', bodyId: 'Earth', frame: 'IAU_EARTH', datum: { verticalDatum: 'reference-sphere', heightConvention: 'radial' },
        cubeSphere: { cpuGrids: 'https://example.invalid/t/cpu-grids.json', residentLevel: 0, imagery: { virtualTileSize: 8, virtualGutter: 1 } },
        imagery: [{ ...GLOBAL, id: 'base' }, { id: 'mission', type: 'cube', url: 'https://example.invalid/i/imagery.json' }] }, [6378.137, 6378.137, 6356.752], undefined as unknown as THREE.WebGLRenderer);
      try {
        await tm.cubeImageryLayer!.ready;
        await vi.waitFor(() => expect((tm.cubeImageryLayer as unknown as { sources: Array<{ manifest: unknown; setupFailed: boolean }> }).sources[1].manifest).not.toBeNull());
        expect(tm.cubeImageryLayer!.imageryLayers.map(l => l.status)).not.toContain('failed');
      } finally { tm.dispose(); vi.unstubAllGlobals(); }
    });
  });

  describe('P1: geodetic bounds in the cube renderer', () => {
    // Strongly flattened so the conventions differ by degrees: geocentric 41° is geodetic ≈ 47°.
    const ellipsoid: [number, number] = [R, 0.9 * R];
    const declared: [number, number, number, number] = [-60, 45, 60, 80];
    const regional: TerrainImageryConfig = { id: 'regional', type: 'xyz', projection: 'EPSG:4326', levels: 6, dimension: 4, url: 'https://tiles.test/r/{z}/{y}/{x}.png', bounds: declared, latitudeConvention: 'geodetic' };
    it('converts declared geodetic latitude edges to geocentric, longitudes and cube products unchanged', () => {
      const geocentric = renderBounds(regional, declared, ellipsoid)!;
      expect(geocentric[1]).toBeCloseTo(Math.atan(0.81 * Math.tan(45 * Math.PI / 180)) * 180 / Math.PI, 9); // ≈ 39.0°
      expect([geocentric[0], geocentric[2]]).toEqual([-60, 60]);
      expect(renderBounds({ ...regional, latitudeConvention: 'planetocentric' }, declared, ellipsoid)).toEqual(declared);
      expect(renderBounds({ type: 'cube', url: '' }, declared, ellipsoid)).toEqual(declared);
      // A tile wholly between geocentric 39.5° and 44°: inside the source (geodetic 45.6–50°), outside the raw numbers.
      const tile = cubeTileAt(direction(41.5, 0), 6);
      expect(cubeBlockOverlapsBounds(tile, declared)).toBe(false);
      expect(cubeBlockOverlapsBounds(tile, geocentric)).toBe(true);
      expect(cubeBlockInsideBounds(tile, geocentric)).toBe(true);
    });
    it('draws a mid-latitude geodetic regional layer where its data is, not where its raw numbers are', async () => {
      const s = server();
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, regional], residentLevel: 0 },
        { frame: 'IAU_MOON', bodyId: 'Moon', ellipsoidM: ellipsoid, fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode }) });
      await layer.ready;
      const frame = view(layer, direction(41, 0));
      await vi.waitFor(async () => { await frame(); expect(layer.sampleAt(direction(41, 0))[1].enabled).toBe(1); });
      // Below the converted southern edge (geocentric 39.0°) the layer is clipped.
      expect(layer.sampleAt(direction(37, 0))[1].enabled).toBe(0);
      layer.dispose();
    });
  });

  describe('P1: degraded tiles recover without moving the camera', () => {
    async function degradedStack(retryFailedMs: number) {
      let down = true;
      const s = server();
      // Fine source tiles (z ≥ 3) are corrupt while down; their parents stay healthy.
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input), z = Number(/\/(\d+)\/\d+\/\d+\.jpg$/.exec(url)?.[1] ?? 0);
        return s.fetchImpl(down && z >= 3 ? `${url}#corrupt` : url, init);
      }) as typeof fetch;
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, XYZ], residentLevel: 0, retryFailedMs },
        { fetchManifest: async () => ({ ...cubeManifest(), maxLevel: 1 }), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl, decode: s.decode, retryFailedMs }) });
      layer.setSourceDate('daily', '2024-06-02');
      await layer.ready;
      const frame = view(layer, [1, 0, 0], 3);
      await vi.waitFor(async () => { await frame(); expect(layer.virtualSources[0].degradedResident).toBeGreaterThan(0); }, { timeout: 10_000 });
      return { layer, frame, up: () => { down = false; } };
    }
    it('retryFailed refreshes parent-filled tiles; the old pixels stay until the replacement commits', async () => {
      const { layer, frame, up } = await degradedStack(60_000);
      const probe = cubeFaceToDirection('px', 0.02, 0.02) as [number, number, number];
      await vi.waitFor(async () => { await frame(); expect(layer.sampleAt(probe)[1].enabled).toBe(1); });
      await frame(5);
      expect(layer.virtualSources[0].degradedResident).toBeGreaterThan(0); // no recovery before the backoff
      up();
      layer.retryFailed();
      await vi.waitFor(async () => {
        await frame();
        expect(layer.sampleAt(probe)[1].enabled).toBe(1); // never a frame without the layer's pixels
        expect(layer.virtualSources[0].degradedResident).toBe(0);
      }, { timeout: 10_000 });
      expect(layer.imageryLayers[1].view?.degradedTiles).toBe(0);
      layer.dispose();
    });
    it('recovers on the failure backoff alone', async () => {
      const { layer, frame, up } = await degradedStack(40);
      up();
      await vi.waitFor(async () => { await frame(); expect(layer.virtualSources[0].degradedResident).toBe(0); }, { timeout: 10_000 });
      layer.dispose();
    });
  });

  describe('P1: capabilities outages are not permanent', () => {
    const rad = Math.PI / 180;
    const caps = { layers: [{ identifier: 'VIIRS', boundingBox: { bounds: [-180 * rad, -90 * rad, 180 * rad, 90 * rad] },
      resourceUrls: [{ template: 'https://gibs/wmts/VIIRS/default/{Time}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.jpg', resourceType: 'tile', format: 'image/jpeg' }],
      styles: [{ identifier: 'default', isDefault: true }], dimensions: [{ identifier: 'Time', defaultValue: '2026-11-26', values: [], uom: '', current: false }],
      tileMatrixSets: [{ identifier: 'g', supportedCRS: 'urn:ogc:def:crs:OGC:1.3:CRS84', tileMatrices: [0, 1, 2, 3].map(z => ({ identifier: String(z), tileWidth: 4, tileHeight: 4, matrixWidth: 2 * 2 ** z, matrixHeight: 2 ** z,
        bounds: [-180 * rad, -90 * rad, 180 * rad, 90 * rad] })) }] }] };
    const wmts: TerrainImageryConfig = { id: 'daily', type: 'wmts-capabilities', url: 'https://gibs/caps.xml', layer: 'VIIRS', tileMatrixSet: 'g' };
    it('an optional source retries setup on retryFailed and on re-enable, keeping its requested day', async () => {
      let outages = 2;
      const fetchCapabilities = vi.fn(async () => { if (outages-- > 0) throw new Error('503 capabilities'); return caps as never; });
      const s = server();
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, wmts], residentLevel: 0 },
        { fetchManifest: async () => cubeManifest(), loadTexture: texture, fetchCapabilities, sourceCache: new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode }) });
      layer.setSourceDate('daily', '2024-06-03');
      await layer.ready;
      const frame = view(layer, [1, 0, 0]);
      await vi.waitFor(() => expect(layer.imageryLayers[1].status).toBe('failed'));
      expect(layer.virtualSources[0]).toMatchObject({ date: '2024-06-03' });
      expect(layer.virtualSources[0].setupError).toMatch(/503/);
      layer.retryFailed(); // second outage
      await vi.waitFor(() => expect(fetchCapabilities).toHaveBeenCalledTimes(2));
      await frame(2);
      expect(layer.imageryLayers[1].status).toBe('failed');
      layer.setLayerVisible('daily', false); layer.setLayerVisible('daily', true); // re-enable: recovers
      await vi.waitFor(async () => { await frame(); expect(layer.virtualSources[0].stats.produced).toBeGreaterThan(0); });
      expect(layer.virtualSources[0]).toMatchObject({ date: '2024-06-03', setupError: null });
      expect(s.requests.length).toBeGreaterThan(0);
      expect(s.requests.every(u => u.includes('/default/2024-06-03/'))).toBe(true);
      layer.dispose();
    });
    it('a virtual base waits out a capabilities outage like a native base', async () => {
      let outages = 1;
      const fetchCapabilities = vi.fn(async () => { if (outages-- > 0) throw new Error('capabilities unreachable'); return caps as never; });
      const layer = new CubeImageryLayer({ url: wmts.url, layers: [{ ...wmts, id: 'base' }], residentLevel: 0, virtualTileSize: 8, virtualGutter: 1 },
        { fetchCapabilities, sourceCache: new SourceTileCache({ fetchImpl: server().fetchImpl, decode: server().decode }) });
      await layer.ready; // resolves after the retry, never rejects for a transient outage
      expect(fetchCapabilities).toHaveBeenCalledTimes(2);
      expect(layer.stats.manifestFailed).toBe(false);
      layer.dispose();
    }, 10_000);
    it('a configuration that cannot work is refused at once, not retried', async () => {
      const fetchCapabilities = vi.fn(async () => caps as never);
      const layer = new CubeImageryLayer({ url: wmts.url, layers: [{ ...wmts, id: 'base', layer: 'MISSING' }], residentLevel: 0 },
        { fetchCapabilities, sourceCache: new SourceTileCache() });
      await expect(layer.ready).rejects.toBeInstanceOf(VirtualSourceConfigError);
      expect(fetchCapabilities).toHaveBeenCalledTimes(1);
      layer.dispose();
    });
    it('TerrainManager forgets a failed capabilities request', async () => {
      const { TerrainManager } = await import('../TerrainManager.js');
      const fetchMock = vi.fn(async () => new Response('', { status: 503 }));
      vi.stubGlobal('fetch', fetchMock);
      const tm = new TerrainManager({ type: '3dtiles', url: 'https://example.invalid/t/tileset.json', datum: { verticalDatum: 'reference-sphere', heightConvention: 'radial' } }, [1737.4, 1737.4, 1737.4], undefined as unknown as THREE.WebGLRenderer);
      try {
        const load = (tm as unknown as { fetchCapabilities(url: string): Promise<unknown> }).fetchCapabilities.bind(tm);
        await load('https://caps.test/wmts.xml').catch(() => {});
        await tick();
        const calls = fetchMock.mock.calls.length;
        await load('https://caps.test/wmts.xml').catch(() => {});
        expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
      } finally { tm.dispose(); vi.unstubAllGlobals(); }
    });
  });

  describe('P2: strict resource limits and diagnostics', () => {
    it('forgets the oldest remembered failures beyond the bound', async () => {
      const s = server();
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => s.fetchImpl(`${String(input)}#corrupt`, init)) as typeof fetch;
      const cache = new SourceTileCache({ fetchImpl, decode: s.decode, maxFailedEntries: 5 });
      for (let i = 0; i < 20; i++) await cache.get(`https://t/day-${i}/0/0/0.png`, new AbortController().signal).catch(() => {});
      expect(cache.stats.failures).toBe(20);
      expect(cache.stats.failedEntries).toBe(5);
    });
    it('splits pool concurrency and bytes exactly, never running more workers than requests allowed', () => {
      expect(splitBudget(8, 3)).toEqual([3, 3, 2]);
      expect(splitBudget(100, 3).reduce((a, b) => a + b)).toBe(100);
      const inits: Array<{ maxConcurrent?: number; maxBytes?: number }> = [];
      const workers = [0, 1, 2].map(() => ({ onmessage: null, onerror: null, terminate: vi.fn(), postMessage: (m: { type: string; maxConcurrent?: number; maxBytes?: number }) => { if (m.type === 'init') inits.push(m); } }));
      const executor = new WorkerExecutor(workers as unknown as Worker[], { maxBytes: 1000, maxConcurrent: 2 });
      expect(executor.size).toBe(2);
      expect(workers[2].terminate).toHaveBeenCalled();
      expect(inits.reduce((n, m) => n + m.maxConcurrent!, 0)).toBe(2);
      expect(inits.reduce((n, m) => n + m.maxBytes!, 0)).toBe(1000);
      executor.dispose();
    });
    it('a tile beyond the read budget shows its ancestor as lower resolution, not a failure, and is not retried', async () => {
      const s = server();
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, XYZ], residentLevel: 0 },
        { fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode }) });
      layer.setSourceDate('daily', '2024-06-02');
      await layer.ready;
      const virtual = (layer as unknown as { sources: Array<{ virtual: VirtualCubeSource }> }).sources[1].virtual;
      const produce = virtual.produce.bind(virtual);
      let refused = 0;
      virtual.produce = (a, signal) => { if (a.level >= 2) { refused++; return Promise.reject(new SourceBudgetError('over budget')); } return produce(a, signal); };
      const frame = view(layer, [1, 0, 0]);
      await vi.waitFor(async () => { await frame(); expect(layer.virtualSources[0].limitedTiles).toBeGreaterThan(0); });
      await frame(3);
      const info = layer.imageryLayers[1];
      expect(info.status).toBe('ok');
      expect(info.view!.degradedTiles).toBeGreaterThan(0); // "Lower res"
      expect(info.view?.sourceMatrices?.readBudgetTiles).toBeGreaterThan(0);
      expect(info.view!.missingTiles).toBe(0);
      expect(layer.stats.failures).toBe(0);
      const before = refused;
      layer.retryFailed(); await frame(5);
      expect(refused).toBe(before);
      layer.dispose();
    });
    it('a tile produced from a coarser matrix to fit the read budget shows as lower resolution and is not refreshed', async () => {
      const s = server();
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json' }, XYZ], residentLevel: 0 },
        { fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: s.fetchImpl, decode: s.decode }) });
      layer.setSourceDate('daily', '2024-06-02');
      await layer.ready;
      const virtual = (layer as unknown as { sources: Array<{ virtual: VirtualCubeSource }> }).sources[1].virtual;
      const produce = virtual.produce.bind(virtual);
      let produced = 0;
      // Every tile at level ≥ 2 reads one matrix coarser than it asked for, as a tight read budget would make it.
      virtual.produce = async (a, signal) => { const r = await produce(a, signal); if (a.level >= 2) { produced++; return { ...r, wantedMatrix: `${r.matrix}+1` }; } return r; };
      const frame = view(layer, [1, 0, 0]);
      await vi.waitFor(async () => { await frame(); expect(layer.virtualSources[0].coarsenedResident).toBeGreaterThan(0); });
      await frame(3);
      const info = layer.imageryLayers[1];
      expect(info.status).toBe('ok');
      expect(info.view!.degradedTiles).toBeGreaterThan(0); // "Lower res"
      expect(info.view?.sourceMatrices?.readBudgetTiles).toBeGreaterThan(0);
      expect(info.view!.missingTiles).toBe(0);
      expect(layer.virtualSources[0].degradedResident).toBe(0);
      const before = produced;
      layer.retryFailed(); await frame(5);
      expect(produced).toBe(before); // deterministic: nothing to retry
      layer.dispose();
    });
    it('reports a worker-side budget refusal as SourceBudgetError', async () => {
      const worker = { onmessage: null as ((e: MessageEvent<VirtualWorkerReply>) => void) | null, onerror: null, terminate: vi.fn(),
        postMessage(msg: VirtualWorkerRequest) { if (msg.type === 'produce') queueMicrotask(() => worker.onmessage?.({ data: { type: 'error', id: msg.id, message: 'over', aborted: false, code: 'source-budget', stats: { ...new SourceTileCache().stats } } } as MessageEvent<VirtualWorkerReply>)); } };
      const executor = new WorkerExecutor(worker as unknown as Worker);
      await expect(executor.produce('k', {} as VirtualSourceDescriptor, { face: 'px', level: 1, x: 0, y: 0 }, undefined, new AbortController().signal)).rejects.toBeInstanceOf(SourceBudgetError);
      executor.dispose();
    });
  });

  describe('compatibility of existing layer options over cube terrain', () => {
    it('refuses projections and WMTS CRSs it cannot resample instead of guessing geographic', async () => {
      const source = new VirtualCubeSource({ ...XYZ, projection: 'EPSG:3413' }, options(new SourceTileCache()));
      await expect(source.ready).rejects.toBeInstanceOf(VirtualSourceConfigError);
      const rad = Math.PI / 180;
      const arctic = { layers: [{ identifier: 'L', resourceUrls: [{ template: 'https://x/{TileMatrix}/{TileRow}/{TileCol}.png' }], styles: [], dimensions: [],
        tileMatrixSets: [{ identifier: '1km', supportedCRS: 'urn:ogc:def:crs:EPSG::3413', tileMatrices: [{ identifier: '0', tileWidth: 512, tileHeight: 512, matrixWidth: 2, matrixHeight: 2, bounds: [0, 0, rad, rad] }] }] }] };
      expect(() => capabilitiesGrid(arctic as never, { url: '' }, 'geodetic')).toThrow(/EPSG::3413.*EPSG:4326\/CRS84 and EPSG:3857/);
      const mercator = { ...arctic, layers: [{ ...arctic.layers[0], tileMatrixSets: [{ ...arctic.layers[0].tileMatrixSets[0], supportedCRS: 'urn:ogc:def:crs:EPSG::3857' }] }] };
      expect(capabilitiesGrid(mercator as never, { url: '' }, 'geodetic').grid.projection).toBe('mercator');
    });
    it('applies a layer tint (color) to virtual and cube sources', async () => {
      const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', layers: [{ id: 'base', type: 'cube', url: 'http://test/imagery.json', color: 0xff0000 }, { ...XYZ, color: 0x00ff00 }], residentLevel: 0 },
        { fetchManifest: async () => cubeManifest(), loadTexture: texture, sourceCache: new SourceTileCache({ fetchImpl: server().fetchImpl, decode: server().decode }) });
      await layer.ready;
      const frame = view(layer, [1, 0, 0]);
      await frame();
      const record = [...(layer as unknown as { tiles: Map<object, { meshes: Array<{ uniforms: { cubeLayers: { value: Array<{ tint: THREE.Color }> } } }> }> }).tiles.values()][0];
      const [base, overlay] = record.meshes[0].uniforms.cubeLayers.value;
      expect(base.tint.getHex()).toBe(0xff0000);
      expect(overlay.tint.getHex()).toBe(0x00ff00);
      layer.dispose();
    });
  });
});
