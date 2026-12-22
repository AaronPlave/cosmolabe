import { describe, expect, it } from 'vitest';
import {
  assertWithinTexels, chooseGlobeMapSource, ddsPixelFormat, declaredVariants, GlobeMapTilesMismatched, GlobeMapTooLarge,
  parseImageSize, probeImageSize, stitchedTileSize,
} from '../GlobeTextureSources.js';

// Issue #88: a globe map's source and size are settled before it is decoded.

const jpeg = (w: number, h: number, exif = 0) => new Uint8Array([
  0xff, 0xd8,
  ...(exif ? [0xff, 0xe1, (exif + 2) >> 8, (exif + 2) & 0xff, ...new Array(exif).fill(0)] : []),
  0xff, 0xc2, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 0, 0, 0, 0, 0, 0, 0, 0,
]);
const png = (w: number, h: number) => {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h);
  return b;
};
const dds = (w: number, h: number, fourCC = 'DXT1', dxgi?: number) => {
  const b = new Uint8Array(dxgi === undefined ? 128 : 148);
  b.set([0x44, 0x44, 0x53, 0x20]);
  const v = new DataView(b.buffer);
  v.setUint32(12, h, true); v.setUint32(16, w, true);
  v.setUint32(80, 0x4, true);
  b.set([...fourCC].map(c => c.charCodeAt(0)), 84);
  if (dxgi !== undefined) v.setUint32(128, dxgi, true);
  return b;
};
const webpLossless = (w: number, h: number) => {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0, 0x2f]);
  new DataView(b.buffer).setUint32(21, (w - 1) | ((h - 1) << 14), true);
  return b;
};

describe('image header sizes', () => {
  it('reads JPEG (past an EXIF block, progressive), PNG, DDS and WebP', () => {
    expect(parseImageSize(jpeg(16384, 8192))).toEqual({ width: 16384, height: 8192, format: 'jpeg' });
    expect(parseImageSize(jpeg(4096, 2048, 5000))).toEqual({ width: 4096, height: 2048, format: 'jpeg' });
    expect(parseImageSize(png(5120, 2560))).toEqual({ width: 5120, height: 2560, format: 'png' });
    expect(parseImageSize(dds(4096, 2048))).toEqual({ width: 4096, height: 2048, format: 'dds' });
    expect(parseImageSize(webpLossless(3000, 1500))).toEqual({ width: 3000, height: 1500, format: 'webp' });
  });

  it('returns null for unknown or truncated bytes', () => {
    expect(parseImageSize(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(parseImageSize(jpeg(4096, 2048, 5000).subarray(0, 100))).toBeNull();
  });
});

describe('probing a remote map', () => {
  it('asks for a byte range and stops reading once the header is found', async () => {
    let cancelled = false;
    let range: string | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      range = new Headers(init?.headers).get('Range');
      // A server that ignores the range: the whole (fake) file streams back.
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(jpeg(16384, 8192)); },
        cancel() { cancelled = true; },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    expect(await probeImageSize('moon.jpg', undefined, fetchImpl)).toMatchObject({ width: 16384, height: 8192 });
    expect(range).toBe('bytes=0-262143');
    expect(cancelled).toBe(true);
  });

  it('fails on an HTTP error', async () => {
    const fetchImpl = (async () => new Response(null, { status: 404 })) as typeof fetch;
    await expect(probeImageSize('missing.jpg', undefined, fetchImpl)).rejects.toThrow('HTTP 404');
  });
});

describe('choosing a map source', () => {
  const variants = [
    { source: 'moon-normal-2k.jpg', width: 2048, height: 1024 },
    { source: 'moon-normal-4k.jpg', width: 4096, height: 2048 },
    { source: 'moon-normal-8k.jpg', width: 8192, height: 4096 },
  ];

  it('keeps the catalog\'s own map on a desktop, whatever variants exist', () => {
    expect(chooseGlobeMapSource('moon-normal-16k.jpg', variants, Infinity)).toEqual({ url: 'moon-normal-16k.jpg', variant: false });
  });

  it('takes the largest declared variant that fits, without touching the original', () => {
    expect(chooseGlobeMapSource('moon-normal-16k.jpg', variants, 16 * 2 ** 20))
      .toEqual({ url: 'moon-normal-4k.jpg', width: 4096, height: 2048, variant: true });
  });

  it('falls back to the original, to be measured, when nothing declared fits', () => {
    expect(chooseGlobeMapSource('earth-5k.jpg', [], 16 * 2 ** 20)).toEqual({ url: 'earth-5k.jpg', variant: false });
  });

  it('resolves sources and skips a variant that does not resolve', () => {
    const resolve = (s: string) => (s === 'moon-normal-4k.jpg' ? undefined : `https://x/${s}`);
    expect(chooseGlobeMapSource('moon-normal-16k.jpg', variants, 16 * 2 ** 20, resolve)?.url).toBe('https://x/moon-normal-2k.jpg');
  });

  it('reads only well-formed declarations', () => {
    const geometry = { textureVariants: { normalMap: [variants[0], { source: 'x.jpg' }, { source: 'y.jpg', width: -1, height: 2 }] } };
    expect(declaredVariants(geometry, 'normalMap')).toEqual([variants[0]]);
    expect(declaredVariants(geometry, 'baseMap')).toEqual([]);
    expect(declaredVariants(undefined, 'baseMap')).toEqual([]);
  });

  it('refuses a map over the budget as a permanent failure', () => {
    expect(() => assertWithinTexels('m.jpg', { width: 16384, height: 8192 }, 16 * 2 ** 20)).toThrow(GlobeMapTooLarge);
    expect(() => assertWithinTexels('m.jpg', { width: 5120, height: 2560 }, 16 * 2 ** 20)).not.toThrow();
    expect(() => assertWithinTexels('m.jpg', { width: 16384, height: 8192 }, Infinity)).not.toThrow();
  });
});

describe('stitched two-tile base maps', () => {
  const MAX = 16 * 2 ** 20;
  const tile = (bytes: Uint8Array) => ({ bytes, size: parseImageSize(bytes) });

  it('reads a DDS pixel format, DX10 included', () => {
    expect(ddsPixelFormat(dds(64, 64, 'DXT5'))).toBe('DXT5');
    expect(ddsPixelFormat(dds(64, 64, 'DX10', 98))).toBe('DX10:98');
    expect(ddsPixelFormat(jpeg(64, 64))).toBeNull();
  });

  it('checks image tiles at their combined width and the taller height', () => {
    expect(stitchedTileSize('t.jpg', [tile(jpeg(4096, 2048)), tile(jpeg(2048, 2048))], MAX)).toEqual({ width: 6144, height: 2048 });
    expect(() => stitchedTileSize('t.jpg', [tile(jpeg(4096, 2048)), tile(jpeg(4096, 4096))], MAX)).toThrow(GlobeMapTooLarge);
  });

  it('checks DDS tiles at the render target they are drawn into, which needs them to match', () => {
    expect(stitchedTileSize('t.dds', [tile(dds(2048, 2048)), tile(dds(2048, 2048))], MAX)).toEqual({ width: 4096, height: 2048 });
    expect(() => stitchedTileSize('t.dds', [tile(dds(4096, 4096)), tile(dds(4096, 4096))], MAX)).toThrow(GlobeMapTooLarge);
    // (3072 + 64) × 4096 would fit; the 6144 × 4096 target would not.
    expect(() => stitchedTileSize('t.dds', [tile(dds(3072, 4096)), tile(dds(64, 64))], MAX)).toThrow(GlobeMapTilesMismatched);
    expect(() => stitchedTileSize('t.dds', [tile(dds(2048, 2048, 'DXT1')), tile(dds(2048, 2048, 'DXT5'))], MAX)).toThrow(/formats DXT1 and DXT5/);
    expect(() => stitchedTileSize('t.dds', [tile(dds(2048, 2048, 'DX10', 71)), tile(dds(2048, 2048, 'DX10', 98))], MAX)).toThrow(GlobeMapTilesMismatched);
    expect(() => stitchedTileSize('t.dds', [tile(dds(2048, 2048)), tile(jpeg(2048, 2048))], MAX)).toThrow(/dds and jpeg/);
  });

  it('refuses nothing without a budget', () => {
    expect(stitchedTileSize('t.dds', [tile(dds(3072, 4096)), tile(dds(64, 64, 'DXT5'))], Infinity)).toEqual({ width: 3136, height: 4096 });
  });
});
