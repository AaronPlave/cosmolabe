import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory } from '@cosmolabe/core';
import { BodyMesh, GlobeTextureLoadError, type GlobeTierLoader } from '../BodyMesh.js';
import { LoadLimiter } from '../GlobeTextureResidency.js';

// Issue #88: on a constrained device a globe's maps are not fetched, decoded or
// uploaded until something draws the body big enough to show them, and are
// freed again when nothing does. These run the real loaders: the network and
// the image decoder are the only fakes.

type Bytes = Uint8Array<ArrayBuffer>;

/** A fake network: each URL answers when the test says, and honours aborts. */
class Network {
  readonly requests: { url: string; range?: string; aborted: boolean; pulled: number; cancelled: boolean }[] = [];
  private pending = new Map<string, Array<{ answer: (status: number, body?: Bytes) => void }>>();
  auto = new Map<string, { status: number; body?: Bytes }>();

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const record = { url, range: headers.get('Range') ?? undefined, aborted: false, pulled: 0, cancelled: false };
    this.requests.push(record);
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      const abort = () => { record.aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      const answer = (status: number, body: Bytes = new Uint8Array([1, 2, 3])) => {
        signal?.removeEventListener('abort', abort);
        // Served in 64 KiB chunks as they are read, so a reader that stops
        // early leaves the rest undownloaded, as a real stream would.
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= body.length) { controller.close(); return; }
            const chunk = body.subarray(offset, offset + 65536);
            offset += chunk.length;
            record.pulled = offset;
            controller.enqueue(chunk);
          },
          cancel() { record.cancelled = true; },
        });
        resolve(new Response(stream, { status }));
      };
      const auto = this.auto.get(url);
      if (auto) { queueMicrotask(() => answer(auto.status, auto.body)); return; }
      const list = this.pending.get(url) ?? [];
      list.push({ answer });
      this.pending.set(url, list);
    });
  };

  answer(url: string, status = 200, body?: Bytes): void {
    const next = this.pending.get(url)?.shift();
    if (!next) throw new Error(`no request pending for ${url}`);
    next.answer(status, body);
  }

  fetched(url: string): number {
    return this.requests.filter(r => r.url === url && !r.range).length;
  }
}

/** A fake decoder: every decode is a fresh texture, released when the test says. */
class Decoder {
  readonly textures: THREE.Texture[] = [];
  hold = false;
  private waiting: Array<() => void> = [];

  install(): void {
    vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(() => new Promise(resolve => {
      const decode = () => { const t = new THREE.Texture() as THREE.Texture<HTMLImageElement>; vi.spyOn(t, 'dispose'); this.textures.push(t); resolve(t); };
      if (this.hold) this.waiting.push(decode); else decode();
    }));
  }

  release(): void {
    this.hold = false;
    for (const decode of this.waiting.splice(0)) decode();
  }
}

/** A JPEG announcing `width` × `height` (SOI, then a baseline SOF0), padded to `length` bytes. */
function jpegHeader(width: number, height: number, length = 20): Bytes {
  const bytes = new Uint8Array(Math.max(20, length));
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3]);
  return bytes;
}

/** A DDS header announcing `width` × `height` in a FourCC format, padded to `length` bytes. */
function ddsHeader(width: number, height: number, length = 128, fourCC = 'DXT1'): Bytes {
  const bytes = new Uint8Array(Math.max(128, length));
  bytes.set([0x44, 0x44, 0x53, 0x20]);
  const view = new DataView(bytes.buffer);
  view.setUint32(12, height, true);
  view.setUint32(16, width, true);
  view.setUint32(80, 0x4, true);
  bytes.set([...fourCC].map(c => c.charCodeAt(0)), 84);
  return bytes;
}

let network: Network;
let decoder: Decoder;
const renderer = { initTexture: vi.fn() } as unknown as THREE.WebGLRenderer & { initTexture: ReturnType<typeof vi.fn> };

beforeEach(() => {
  network = new Network();
  decoder = new Decoder();
  decoder.install();
  vi.stubGlobal('fetch', network.fetch);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  renderer.initTexture.mockClear();
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function globe(name = 'Moon'): BodyMesh {
  const body = new Body({ name, trajectory: new FixedPointTrajectory([0, 0, 0]), radii: [1737, 1737, 1737], geometryType: 'Globe' });
  return new BodyMesh(body);
}

function material(bm: BodyMesh): THREE.MeshStandardMaterial {
  return bm.mesh.material as THREE.MeshStandardMaterial;
}

/** Lets fetches, decodes, the limiter and the per-tier chains settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

/** The loaders UniverseRenderer builds for an on-demand globe. */
function tiers(bm: BodyMesh, maps: { base?: string; normal?: string; displacement?: string }, maxTexels = Infinity) {
  const loaders: Partial<Record<'base' | 'detail', GlobeTierLoader>> = {};
  if (maps.base) loaders.base = ({ signal, stillWanted }) => bm.loadGlobeTextures(maps.base, undefined, undefined, undefined, undefined, undefined, undefined, renderer,
    { track: false, signal, stillWanted, maxTexels, rethrow: true });
  if (maps.normal || maps.displacement) loaders.detail = ({ signal, stillWanted }) => bm.loadGlobeTextures(undefined, maps.normal, maps.displacement, 10, 0, undefined, undefined, renderer,
    { track: false, signal, stillWanted, maxTexels, rethrow: true });
  return loaders;
}

describe('on-demand globe maps through the real loaders', () => {
  it('fetches nothing at scene open, and each tier only once the body is large enough', async () => {
    const bm = globe();
    network.auto.set('base.jpg', { status: 200 });
    network.auto.set('normal.jpg', { status: 200 });
    bm.deferGlobeTextures(tiers(bm, { base: 'base.jpg', normal: 'normal.jpg' }), new LoadLimiter(1), { baseAtPx: 6, detailAtPx: 100 });
    bm.updateGlobeTextureResidency(true, 2, 0);
    bm.updateGlobeTextureResidency(false, 500, 16);
    await settle();
    expect(network.requests).toEqual([]);

    bm.updateGlobeTextureResidency(true, 20, 32);
    await settle();
    expect(network.requests.map(r => r.url)).toEqual(['base.jpg']);
    expect(material(bm).map).toBe(decoder.textures[0]);
    expect(renderer.initTexture).toHaveBeenCalledWith(decoder.textures[0]);

    bm.updateGlobeTextureResidency(true, 200, 48);
    await settle();
    expect(material(bm).normalMap).toBe(decoder.textures[1]);
    bm.dispose();
  });

  it('aborts a fetch whose tier is released mid-flight, and decodes nothing', async () => {
    const bm = globe();
    bm.deferGlobeTextures(tiers(bm, { base: 'base.jpg' }), new LoadLimiter(1), { baseAtPx: 6, releaseDelayMs: 0 });
    bm.updateGlobeTextureResidency(true, 20, 0);
    await settle();
    expect(network.requests).toHaveLength(1);
    bm.updateGlobeTextureResidency(false, 20, 10);
    await settle();
    expect(network.requests[0].aborted).toBe(true);
    expect(decoder.textures).toHaveLength(0);
    expect(material(bm).map).toBeNull();
    bm.dispose();
  });

  it('drops a decode that lands after its tier was released, before it reaches the GPU', async () => {
    const bm = globe();
    network.auto.set('normal.jpg', { status: 200 });
    decoder.hold = true;
    bm.deferGlobeTextures(tiers(bm, { normal: 'normal.jpg' }), new LoadLimiter(1), { detailAtPx: 100, releaseDelayMs: 0 });
    bm.updateGlobeTextureResidency(true, 200, 0);
    await settle();
    bm.updateGlobeTextureResidency(false, 200, 10);
    decoder.release();
    await settle();
    expect(decoder.textures).toHaveLength(1);
    expect(decoder.textures[0].dispose).toHaveBeenCalled();
    expect(material(bm).normalMap).toBeNull();
    expect(renderer.initTexture).not.toHaveBeenCalled();
    bm.dispose();
  });

  it('retries a real failed request with backoff, and stops after the last attempt', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const bm = globe();
    network.auto.set('base.jpg', { status: 503 });
    bm.deferGlobeTextures(tiers(bm, { base: 'base.jpg' }), new LoadLimiter(1), { baseAtPx: 6, retryBaseMs: 1000, maxAttempts: 2 });
    bm.updateGlobeTextureResidency(true, 20, now);
    await settle();
    expect(network.fetched('base.jpg')).toBe(1);
    now = 500; bm.updateGlobeTextureResidency(true, 20, now);
    await settle();
    expect(network.fetched('base.jpg')).toBe(1);
    now = 1000; bm.updateGlobeTextureResidency(true, 20, now);
    await settle();
    expect(network.fetched('base.jpg')).toBe(2);
    now = 60_000; bm.updateGlobeTextureResidency(true, 20, now);
    await settle();
    expect(network.fetched('base.jpg')).toBe(2);
    bm.dispose();
  });

  it('keeps the relief that loaded, retries the rest, and frees what a retry replaces', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const bm = globe();
    network.auto.set('normal.jpg', { status: 200 });
    network.auto.set('displacement.jpg', { status: 404 });
    bm.deferGlobeTextures(tiers(bm, { normal: 'normal.jpg', displacement: 'displacement.jpg' }), new LoadLimiter(1),
      { detailAtPx: 100, retryBaseMs: 1000 });
    bm.updateGlobeTextureResidency(true, 200, now);
    await settle();
    const first = decoder.textures[0];
    expect(material(bm).normalMap).toBe(first);
    expect(material(bm).displacementMap).toBeNull();

    network.auto.set('displacement.jpg', { status: 200 });
    now = 1000; bm.updateGlobeTextureResidency(true, 200, now);
    await settle();
    expect(first.dispose).toHaveBeenCalled();
    expect(material(bm).normalMap).toBe(decoder.textures[1]);
    expect(material(bm).displacementMap).toBe(decoder.textures[2]);
    bm.dispose();
  });

  it('rejects with the failures so a caller can tell them apart', async () => {
    const bm = globe();
    network.auto.set('normal.jpg', { status: 404 });
    await expect(bm.loadGlobeTextures(undefined, 'normal.jpg', undefined, undefined, undefined, undefined, undefined, renderer, { rethrow: true, track: false }))
      .rejects.toBeInstanceOf(GlobeTextureLoadError);
    bm.dispose();
  });
});

describe('globe maps too large for the device', () => {
  const MAX = 16 * 2 ** 20;

  it('refuses a 16K map from its header in the one download, cancelling the rest and decoding nothing', async () => {
    const bm = globe();
    network.auto.set('moon-normal-16k.jpg', { status: 200, body: jpegHeader(16384, 8192, 5_000_000) });
    bm.deferGlobeTextures(tiers(bm, { normal: 'moon-normal-16k.jpg' }, MAX), new LoadLimiter(1), { detailAtPx: 100 });
    bm.updateGlobeTextureResidency(true, 500, 0);
    await settle();
    expect(network.requests).toHaveLength(1);
    expect(network.requests[0]).toMatchObject({ range: undefined, cancelled: true });
    expect(network.requests[0].pulled).toBeLessThan(5_000_000);
    expect(decoder.textures).toHaveLength(0);
    expect(material(bm).normalMap).toBeNull();
    bm.dispose();
  });

  it('checks a declared variant\'s real header: a misdeclared one cannot defeat the budget', async () => {
    const bm = globe();
    // Declared 4096 × 2048, actually 16384 × 8192.
    network.auto.set('moon-normal-4k.jpg', { status: 200, body: jpegHeader(16384, 8192, 1_000_000) });
    await bm.loadGlobeTextures(undefined, { url: 'moon-normal-4k.jpg', width: 4096, height: 2048 }, undefined, undefined, undefined, undefined, undefined, renderer,
      { maxTexels: MAX, track: false, rethrow: true });
    expect(decoder.textures).toHaveLength(0);
    expect(material(bm).normalMap).toBeNull();
    bm.dispose();
  });

  it('decodes a map whose header fits, from the same single download', async () => {
    const bm = globe();
    network.auto.set('moon-4k.jpg', { status: 200, body: jpegHeader(4096, 2048) });
    await bm.loadGlobeTextures('moon-4k.jpg', undefined, undefined, undefined, undefined, undefined, undefined, renderer,
      { maxTexels: MAX, track: false, rethrow: true });
    expect(network.requests.map(r => r.url)).toEqual(['moon-4k.jpg']);
    expect(material(bm).map).toBe(decoder.textures[0]);
    bm.dispose();
  });

  it('keeps the valid relief map reloadable after its sibling was refused: partial success, eviction, revisit', async () => {
    const bm = globe();
    network.auto.set('normal-16k.jpg', { status: 200, body: jpegHeader(16384, 8192, 300_000) });
    network.auto.set('displacement-2k.jpg', { status: 200, body: jpegHeader(2048, 1024) });
    bm.deferGlobeTextures(tiers(bm, { normal: 'normal-16k.jpg', displacement: 'displacement-2k.jpg' }, MAX), new LoadLimiter(1),
      { detailAtPx: 100, releaseDelayMs: 1000 });
    bm.updateGlobeTextureResidency(true, 200, 0);
    await settle();
    expect(material(bm).displacementMap).toBe(decoder.textures[0]);
    expect(bm.residentGlobeTextureTiers).toEqual(['detail']);

    // Zoom away: the displacement map is released.
    bm.updateGlobeTextureResidency(false, 200, 100);
    bm.updateGlobeTextureResidency(false, 200, 1100);
    await settle();
    expect(material(bm).displacementMap).toBeNull();

    // Zoom back: the displacement map loads again; the refused normal map is not refetched.
    bm.updateGlobeTextureResidency(true, 200, 2000);
    await settle();
    expect(material(bm).displacementMap).toBe(decoder.textures[1]);
    expect(network.fetched('normal-16k.jpg')).toBe(1);
    expect(network.fetched('displacement-2k.jpg')).toBe(2);
    bm.dispose();
  });

  it('checks both level-0 tiles and the stitched size before decoding either', async () => {
    const bm = globe();
    // Each 4096 × 4096 tile is exactly the 16 Mtexel budget; side by side they are twice it.
    network.auto.set('tile-0.dds', { status: 200, body: ddsHeader(4096, 4096) });
    network.auto.set('tile-1.dds', { status: 200, body: ddsHeader(4096, 4096) });
    const parse = vi.spyOn((await import('three/examples/jsm/loaders/DDSLoader.js')).DDSLoader.prototype, 'parse');
    await expect(bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true }))
      .rejects.toThrow(/exceeds/);
    expect(parse).not.toHaveBeenCalled();
    expect(material(bm).map).toBeNull();
    // Refused: not fetched again.
    await bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true });
    expect(network.fetched('tile-0.dds')).toBe(1);
    bm.dispose();
  });

  it('checks the combined size of image tiles drawn side by side', async () => {
    const bm = globe();
    // 4096 × 2048 and 4096 × 4096 each fit; the 8192 × 4096 canvas does not.
    network.auto.set('tile-0.jpg', { status: 200, body: jpegHeader(4096, 2048) });
    network.auto.set('tile-1.jpg', { status: 200, body: jpegHeader(4096, 4096) });
    const decode = vi.spyOn(URL, 'createObjectURL');
    await expect(bm.loadTiledBaseMap(['tile-0.jpg', 'tile-1.jpg'], renderer, { maxTexels: MAX, track: false, rethrow: true }))
      .rejects.toThrow(/8192×4096 map exceeds/);
    expect(decode).not.toHaveBeenCalled();
    expect(material(bm).map).toBeNull();
    bm.dispose();
  });

  it('refuses DDS tiles whose checked area fits but whose render target would not', async () => {
    const bm = globe();
    // Side by side 3136 × 4096 (12.25 Mtexel) would fit, but the target is
    // allocated at twice the first tile: 6144 × 4096, 24 Mtexel.
    network.auto.set('tile-0.dds', { status: 200, body: ddsHeader(3072, 4096) });
    network.auto.set('tile-1.dds', { status: 200, body: ddsHeader(64, 64) });
    const parse = vi.spyOn((await import('three/examples/jsm/loaders/DDSLoader.js')).DDSLoader.prototype, 'parse');
    await expect(bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true }))
      .rejects.toThrow(/do not match \(3072×4096 and 64×64\)/);
    expect(parse).not.toHaveBeenCalled();
    expect(material(bm).map).toBeNull();
    // Refused: not fetched again.
    await bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true });
    expect(network.fetched('tile-1.dds')).toBe(1);
    bm.dispose();
  });

  it('refuses DDS tiles of the same size in different formats', async () => {
    const bm = globe();
    network.auto.set('tile-0.dds', { status: 200, body: ddsHeader(2048, 2048, 128, 'DXT1') });
    network.auto.set('tile-1.dds', { status: 200, body: ddsHeader(2048, 2048, 128, 'DXT5') });
    const parse = vi.spyOn((await import('three/examples/jsm/loaders/DDSLoader.js')).DDSLoader.prototype, 'parse');
    await expect(bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true }))
      .rejects.toThrow(/formats DXT1 and DXT5/);
    expect(parse).not.toHaveBeenCalled();
    bm.dispose();
  });

  it('refuses a mismatched second tile that the first one gave no warning of', async () => {
    const bm = globe();
    network.auto.set('tile-0.dds', { status: 200, body: ddsHeader(1024, 1024) });
    network.auto.set('tile-1.dds', { status: 200, body: ddsHeader(16384, 8192) });
    await expect(bm.loadTiledBaseMap(['tile-0.dds', 'tile-1.dds'], renderer, { maxTexels: MAX, track: false, rethrow: true }))
      .rejects.toThrow(/exceeds/);
    expect(material(bm).map).toBeNull();
    bm.dispose();
  });
});

describe('globe map activity for diagnostics', () => {
  it('reports a replaced texture as released, so the resident estimate does not drift', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const bm = globe();
    const activity: { phase: string; role: string }[] = [];
    bm.onGlobeMapActivity = a => activity.push({ phase: a.phase, role: a.role });
    network.auto.set('normal.jpg', { status: 200 });
    network.auto.set('displacement.jpg', { status: 503 });
    bm.deferGlobeTextures(tiers(bm, { normal: 'normal.jpg', displacement: 'displacement.jpg' }), new LoadLimiter(1), { detailAtPx: 100, retryBaseMs: 1000 });
    bm.updateGlobeTextureResidency(true, 200, now);
    await settle();
    now = 1000; bm.updateGlobeTextureResidency(true, 200, now);
    await settle();
    bm.dispose();
    const uploads = activity.filter(a => a.phase === 'uploaded').length;
    const releases = activity.filter(a => a.phase === 'released').length;
    expect(uploads).toBe(2);
    expect(releases).toBe(2);
    expect(activity.filter(a => a.phase === 'failed').map(a => a.role)).toEqual(['displacementMap', 'displacementMap']);
  });
});

describe('teardown during a load', () => {
  it('drops the old scene\'s decode when a catalog switch lands mid-load, eager or on demand', async () => {
    const old = globe('Old Moon');
    network.auto.set('old.jpg', { status: 200 });
    decoder.hold = true;
    const eager = old.loadGlobeTextures('old.jpg', undefined, undefined, undefined, undefined, undefined, undefined, renderer, { track: false });
    await settle();
    old.dispose();
    const next = globe('New Moon');
    network.auto.set('new.jpg', { status: 200 });
    decoder.release();
    await eager;
    await next.loadGlobeTextures('new.jpg', undefined, undefined, undefined, undefined, undefined, undefined, renderer, { track: false });
    expect(decoder.textures[0].dispose).toHaveBeenCalled();
    expect(material(old).map).toBeNull();
    expect(renderer.initTexture).toHaveBeenCalledTimes(1);
    expect(renderer.initTexture).toHaveBeenCalledWith(material(next).map);
    next.dispose();
  });

  it('aborts in-flight fetches on dispose, for repeated switches', async () => {
    const scenes = [globe('A'), globe('B'), globe('C')];
    for (const [i, bm] of scenes.entries()) {
      void bm.loadGlobeTextures(`map-${i}.jpg`, undefined, undefined, undefined, undefined, undefined, undefined, renderer, { track: false });
      await settle();
      bm.dispose();
    }
    await settle();
    expect(network.requests.every(r => r.aborted)).toBe(true);
    expect(decoder.textures).toHaveLength(0);
  });

  it('frees a stitched base map\'s render target, not only its texture', () => {
    const bm = globe();
    const target = new THREE.WebGLRenderTarget(4, 2);
    const freed = vi.spyOn(target, 'dispose');
    (bm as unknown as { globeBaseTarget: THREE.WebGLRenderTarget }).globeBaseTarget = target;
    material(bm).map = target.texture;
    bm.dispose();
    expect(freed).toHaveBeenCalled();
    expect(material(bm).map).toBeNull();
  });
});

describe('what counts as drawing a globe\'s maps', () => {
  it('counts a runtime-imagery reference surface that samples the hidden sphere\'s maps', () => {
    const bm = globe();
    bm.mesh.visible = false;
    expect(bm.globeMapsDrawn).toBe(false);
    Object.assign(bm as unknown as { runtimeGlobe: boolean; terrainVisible: boolean }, { runtimeGlobe: true, terrainVisible: true });
    expect(bm.globeMapsDrawn).toBe(true);
    bm.dispose();
  });
});
