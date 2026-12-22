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
  readonly requests: { url: string; range?: string; aborted: boolean }[] = [];
  private pending = new Map<string, Array<{ answer: (status: number, body?: Bytes) => void }>>();
  auto = new Map<string, { status: number; body?: Bytes }>();

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const record = { url, range: headers.get('Range') ?? undefined, aborted: false };
    this.requests.push(record);
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      const abort = () => { record.aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      const answer = (status: number, body: Bytes = new Uint8Array([1, 2, 3])) => {
        signal?.removeEventListener('abort', abort);
        resolve(new Response(body, { status }));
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

/** A JPEG header announcing `width` × `height`: SOI, then a baseline SOF0. */
function jpegHeader(width: number, height: number): Bytes {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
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
  it('reads the size from the header and refuses a 16K map before fetching or decoding it', async () => {
    const bm = globe();
    network.auto.set('moon-normal-16k.jpg', { status: 206, body: jpegHeader(16384, 8192) });
    bm.deferGlobeTextures(tiers(bm, { normal: 'moon-normal-16k.jpg' }, 16 * 2 ** 20), new LoadLimiter(1), { detailAtPx: 100 });
    bm.updateGlobeTextureResidency(true, 500, 0);
    await settle();
    expect(network.requests.map(r => r.range)).toEqual(['bytes=0-262143']);
    expect(decoder.textures).toHaveLength(0);
    expect(material(bm).normalMap).toBeNull();
    // Permanent: no retry on later frames.
    bm.updateGlobeTextureResidency(true, 500, 600_000);
    await settle();
    expect(network.requests).toHaveLength(1);
    bm.dispose();
  });

  it('decodes a map whose header fits, and a declared variant without probing it', async () => {
    const bm = globe();
    network.auto.set('moon-4k.jpg', { status: 200, body: jpegHeader(4096, 2048) });
    network.auto.set('moon-normal-4k.jpg', { status: 200 });
    await bm.loadGlobeTextures('moon-4k.jpg', { url: 'moon-normal-4k.jpg', width: 4096, height: 2048 }, undefined, undefined, undefined, undefined, undefined, renderer,
      { maxTexels: 16 * 2 ** 20, track: false, rethrow: true });
    expect(network.requests.filter(r => r.url === 'moon-4k.jpg').map(r => r.range)).toEqual(['bytes=0-262143', undefined]);
    expect(network.requests.filter(r => r.url === 'moon-normal-4k.jpg').map(r => r.range)).toEqual([undefined]);
    expect(material(bm).map).toBe(decoder.textures[0]);
    expect(material(bm).normalMap).toBe(decoder.textures[1]);
    bm.dispose();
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
