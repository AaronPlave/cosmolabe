import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { NATIVE_BUDGET_MESSAGE, nativeAttitude, NativeAttitudeCache, writeCk, type NativeAttitude, type SourceSegment } from './native-attitude';
import type { KernelManifest } from './kernel-residency';

// A two-segment "archive" CK: the file record of a little-endian CK, then the segments' data.
const fileRecord = new Uint8Array(1024);
new DataView(fileRecord.buffer).setInt32(8, 2, true);
new DataView(fileRecord.buffer).setInt32(12, 6, true);
fileRecord.set(new TextEncoder().encode('DAF/CK  '), 0);
fileRecord.set(new TextEncoder().encode('LTL-IEEE'), 88);
const header = { little: true, nd: 2, ni: 6, fileRecord };
const data = (seed: number) => new Uint8Array(new Float64Array(Array.from({ length: 300 }, (_, i) => seed + i)).buffer);
const seg = (id: number, coverage: [number, number]): SourceSegment => ({
  id, ref: 1, type: 3, av: true, ticks: coverage, name: `SEG ${id}`, coverage, byteRange: [0, 0], sha256: '',
});
const parts = [{ segment: seg(-85000, [0, 100]), data: data(1) }, { segment: seg(-85000, [100, 200]), data: data(2) }];
const archive = writeCk(header, parts, 'archive');
const firstData = 3 * 1024;
const segments = parts.map((p, i) => {
  const at = firstData + (i ? parts[0]!.data.byteLength : 0);
  return { ...p.segment, byteRange: [at, at + p.data.byteLength] as const, sha256: createHash('sha256').update(p.data).digest('hex') };
});
const url = 'https://archive.example/pub/naif/ck/bus.bc';
const index = new TextEncoder().encode(JSON.stringify({ schema: 'cosmolabe.native-segments/1', name: 'bus.bc', url, bytes: archive.byteLength, sha256: 'f'.repeat(64), segments }));
globalThis.fetch = (async (input: string | URL) => String(input) === 'https://host/pub/objects/bus.bc.segments.json'
  ? new Response(index) : new Response(null, { status: 404 })) as typeof fetch;
const manifest = { schema: 'cosmolabe.kernel-manifest/1', catalog: 'x', kernels: [
  { order: 0, name: 'bus.thin.bc', url: 'objects/bus.thin.bc.gz', kind: 'CK', residency: 'temporal', coverage: [[0, 200]], bytes: 10,
    ck: [{ id: -85000 }], precision: 'thinned', derivedFrom: { name: 'bus.bc', url, bytes: archive.byteLength, sha256: 'f'.repeat(64), toleranceArcsec: 10,
    segmentIndex: { url: 'objects/bus.bc.segments.json', bytes: index.byteLength, sha256: createHash('sha256').update(index).digest('hex') } } },
  { order: 1, name: 'cam.bc', url: 'objects/cam.bc.gz', kind: 'CK', residency: 'temporal', coverage: [[0, 200]], bytes: 10, ck: [{ id: -85600 }], precision: 'native' },
  { order: 2, name: 'sa.bc', url: 'objects/sa.bc.gz', kind: 'CK', residency: 'temporal', coverage: [[0, 200]], bytes: 10, ck: [{ id: -85030 }], precision: 'native' },
] } as unknown as KernelManifest;

const served = (file: Uint8Array) => {
  const calls: [number, number][] = [];
  return { calls, fetchRange: async (_: string, a: number, b: number) => {
    calls.push([a, b]);
    return { bytes: file.slice(a, b + 1), total: file.byteLength };
  } };
};
const request = (fetchRange: ReturnType<typeof served>['fetchRange'], start = 120, end = 130, maxBytes?: number) => nativeAttitude({
  manifest, manifestUrl: 'https://host/pub/coverage.json', start, end, structures: new Set([-85000]), consumer: new Set([-85000, -85600]),
  route: { archive: 'https://archive.example/pub/naif/', mirror: '/naif/pub/naif/' }, base: 'https://host/', fetchRange, signal: new AbortController().signal,
  maxBytes,
});

describe('native attitude', () => {
  it('fetches only the overlapping segment, through the route, and repacks it word for word', async () => {
    const { calls, fetchRange } = served(archive);
    const result = await request(fetchRange);
    expect(calls).toEqual([[0, 1023], [segments[1]!.byteRange[0], segments[1]!.byteRange[1] - 1]]);
    expect(result.sources).toMatchObject([{ name: 'bus.bc', segments: 1, bytes: parts[1]!.data.byteLength }]);
    expect(result.pool.kernels.map(k => k.name)).toEqual(['bus.native-120-130.bc', 'cam.bc']);
    const kernel = result.pool.kernels[0]!;
    if (!('data' in kernel)) throw new Error('expected the native subset in memory, not behind a URL');
    const daf = new Uint8Array(kernel.data);
    expect(result.heldBytes).toBe(daf.byteLength);
    expect(daf.slice(firstData, firstData + parts[1]!.data.byteLength)).toEqual(parts[1]!.data);
    expect(result.pool.id).toMatch(/^native:[a-f0-9]{64}:120-130$/);
  });

  it('uses distinct pool keys for sub-second windows across a segment seam', async () => {
    const { fetchRange } = served(archive);
    const before = await request(fetchRange, 99.9, 100);
    const after = await request(fetchRange, 100, 100.1);
    expect(before.pool.id).not.toBe(after.pool.id);
  });

  it('refuses altered bytes and a changed upstream file', async () => {
    const altered = archive.slice();
    altered[segments[1]!.byteRange[0] + 3]! ^= 1;
    await expect(request(served(altered).fetchRange)).rejects.toThrow(/differ from the published record/);
    await expect(request(served(new Uint8Array([...archive, 0])).fetchRange)).rejects.toThrow(/bytes upstream/);
  });

  it('reports intervals with no native segments', async () => {
    await expect(request(served(archive).fetchRange, 500, 600)).rejects.toThrow(/No native segments/);
  });

  it('refuses a working set over the byte budget before downloading any segment', async () => {
    const { calls, fetchRange } = served(archive);
    // Published camera CK (10) + one native segment + its three header records.
    const needed = 10 + parts[1]!.data.byteLength + 3 * 1024;
    await expect(request(fetchRange, 120, 130, needed - 1)).rejects.toThrow(NATIVE_BUDGET_MESSAGE);
    expect(calls).toEqual([]);
    await expect(request(fetchRange, 120, 130, needed)).resolves.toBeDefined();
  });
});

describe('native attitude cache', () => {
  const result = (id: string, heldBytes = 100): NativeAttitude => ({ pool: { id, replacesKinds: [], kernels: [] }, heldBytes, sources: [] });
  const deferred = () => {
    let resolve!: (v: NativeAttitude) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<NativeAttitude>((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
  };

  it('keeps a bounded number of entries and bytes over repeated inspections, least recently used out', async () => {
    const lifetime = new AbortController();
    const cache = new NativeAttitudeCache(lifetime.signal, { maxEntries: 3, maxBytes: 250 });
    const loads: string[] = [];
    const get = (key: string, bytes = 100) => cache.get(key, async () => { loads.push(key); return result(key, bytes); }, new AbortController().signal);
    for (let round = 0; round < 3; round++) for (const key of ['a', 'b', 'c', 'd']) await get(key);
    expect(cache.size).toBeLessThanOrEqual(2);
    expect(cache.heldBytes).toBeLessThanOrEqual(250);
    // A hit refreshes recency and does not reload.
    loads.length = 0;
    await get('d');
    expect(loads).toEqual([]);
    // Too large to keep at all: returned, never retained.
    expect((await get('huge', 1000)).pool.id).toBe('huge');
    expect(cache.heldBytes).toBeLessThanOrEqual(250);
    await get('huge', 1000);
    expect(loads.filter(k => k === 'huge')).toHaveLength(2);
  });

  it('shares one download between callers and aborts it once every caller has gone', async () => {
    const lifetime = new AbortController();
    const cache = new NativeAttitudeCache(lifetime.signal);
    const pending = deferred();
    let downloadSignal: AbortSignal | undefined;
    const load = vi.fn((signal: AbortSignal) => { downloadSignal = signal; return pending.promise; });
    const first = new AbortController();
    const second = new AbortController();
    const a = cache.get('k', load, first.signal);
    const b = cache.get('k', load, second.signal);
    expect(load).toHaveBeenCalledOnce();
    first.abort(new DOMException('superseded', 'AbortError'));
    await expect(a).rejects.toThrow(/superseded/);
    expect(downloadSignal!.aborted).toBe(false); // the second caller still wants it
    second.abort(new DOMException('cancelled', 'AbortError'));
    await expect(b).rejects.toThrow(/cancelled/);
    expect(downloadSignal!.aborted).toBe(true);
    expect(cache.pending).toBe(0);
    pending.resolve(result('k'));
    await Promise.resolve();
    expect(cache.size).toBe(0); // an abandoned download is not kept
  });

  it('keeps nothing from a failure and retries it on the next request', async () => {
    const cache = new NativeAttitudeCache(new AbortController().signal);
    const signal = new AbortController().signal;
    await expect(cache.get('k', async () => { throw new Error('HTTP 503'); }, signal)).rejects.toThrow(/503/);
    expect(cache.size).toBe(0);
    expect(cache.pending).toBe(0);
    expect((await cache.get('k', async () => result('k'), signal)).pool.id).toBe('k');
  });

  it('aborts downloads and drops every entry when the scene is disposed', async () => {
    const lifetime = new AbortController();
    const cache = new NativeAttitudeCache(lifetime.signal);
    await cache.get('kept', async () => result('kept'), new AbortController().signal);
    let downloadSignal: AbortSignal | undefined;
    const running = cache.get('running', (signal) => { downloadSignal = signal; return deferred().promise; }, new AbortController().signal);
    lifetime.abort(new DOMException('scene disposed', 'AbortError'));
    await expect(running).rejects.toThrow(/disposed/);
    expect(downloadSignal!.aborted).toBe(true);
    expect(cache.size).toBe(0);
    expect(cache.heldBytes).toBe(0);
    expect(() => cache.get('kept', async () => result('kept'), new AbortController().signal)).toThrow(/disposed/);
  });
});
