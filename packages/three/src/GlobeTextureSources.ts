/**
 * Which file a globe map is loaded from, and how large it is, decided before
 * anything is decoded (#88).
 *
 * The shared Earth system's Moon normal map is 16384 × 8192: 512 MiB as one
 * uncompressed RGBA8 level, before mipmaps or the decode copy. Deferring it
 * until the Moon is close on a phone only moves the moment the tab dies. So on
 * a device with a finite `maxTexels`:
 *
 * 1. A catalog may declare lower-resolution variants of a map
 *    (`Globe.textureVariants`). The largest declared variant that fits is used
 *    instead of the original, which is then never fetched.
 * 2. Whatever is chosen is measured before it is decoded: its declared size,
 *    or the header of the file, read from its first bytes (`probeImageSize`).
 * 3. A map that does not fit is refused (`GlobeMapTooLarge`), never fetched in
 *    full and shrunk in the browser. The body draws without that map.
 *
 * With no limit (a desktop) the catalog's own map is used and nothing is
 * probed, so desktop quality and loading are exactly as before.
 */

/** A lower-resolution copy of a globe map, as a catalog declares it. */
export interface GlobeMapVariant {
  source: string;
  width: number;
  height: number;
}

/** The globe fields that hold an equirectangular map. */
export const GLOBE_MAP_ROLES = ['baseMap', 'normalMap', 'displacementMap', 'bumpMap'] as const;
export type GlobeMapRole = typeof GLOBE_MAP_ROLES[number];

/** The source a map will load from, and its size when known before fetching. */
export interface GlobeMapChoice {
  url: string;
  width?: number;
  height?: number;
  /** True when a declared variant replaced the catalog's own map. */
  variant: boolean;
}

/** Thrown for a map larger than the device allows; permanent, not retried. */
/** A map the renderer will not load on this device; remembered, never retried. */
export class GlobeMapRefused extends Error {
  constructor(readonly url: string, message: string) {
    super(message);
    this.name = 'GlobeMapRefused';
  }
}

export class GlobeMapTooLarge extends GlobeMapRefused {
  constructor(url: string, readonly width: number, readonly height: number, readonly maxTexels: number) {
    super(url, `${width}×${height} map exceeds this device's ${Math.round(maxTexels / 2 ** 20)} Mtexel budget: ${url}`);
    this.name = 'GlobeMapTooLarge';
  }
}

/** Two tiles of one base map that cannot be stitched within a budget: different sizes or formats. */
export class GlobeMapTilesMismatched extends GlobeMapRefused {
  constructor(url: string, detail: string) {
    super(url, `tiled map's two tiles do not match (${detail}): ${url}`);
    this.name = 'GlobeMapTilesMismatched';
  }
}

/** Read a Globe geometry's `textureVariants` for one map, dropping malformed entries. */
export function declaredVariants(geometry: Record<string, unknown> | undefined, role: GlobeMapRole): GlobeMapVariant[] {
  const all = geometry?.textureVariants;
  if (!all || typeof all !== 'object') return [];
  const list = (all as Record<string, unknown>)[role];
  if (!Array.isArray(list)) return [];
  return list.filter((v): v is GlobeMapVariant => !!v && typeof v === 'object'
    && typeof (v as GlobeMapVariant).source === 'string'
    && positive((v as GlobeMapVariant).width) && positive((v as GlobeMapVariant).height));
}

/**
 * Pick the source for one map. Unlimited: always the catalog's own map. Under
 * a limit: the largest declared variant within it; failing that the original,
 * to be measured before it is decoded.
 */
export function chooseGlobeMapSource(
  primary: string,
  variants: readonly GlobeMapVariant[],
  maxTexels: number,
  resolve: (source: string) => string | undefined = source => source,
): GlobeMapChoice | null {
  const url = resolve(primary);
  if (!Number.isFinite(maxTexels)) return url ? { url, variant: false } : null;
  const fitting = variants
    .filter(v => v.width * v.height <= maxTexels)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  for (const v of fitting) {
    const resolved = resolve(v.source);
    if (resolved) return { url: resolved, width: v.width, height: v.height, variant: true };
  }
  return url ? { url, variant: false } : null;
}

export interface ImageSize {
  width: number;
  height: number;
  format: 'jpeg' | 'png' | 'webp' | 'dds';
}

/**
 * The pixel size in an image file's header, from its first bytes: JPEG (any
 * SOF), PNG, WebP (lossy, lossless, extended) and DDS. Null when the bytes
 * hold no recognisable header, or end before it.
 */
export function parseImageSize(bytes: Uint8Array): ImageSize | null {
  const n = bytes.length;
  const u16be = (i: number) => (bytes[i] << 8) | bytes[i + 1];
  const u32le = (i: number) => (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
  const u32be = (i: number) => ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
  // PNG: signature, then IHDR.
  if (n >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: u32be(16), height: u32be(20), format: 'png' };
  }
  // DDS: "DDS ", header height then width.
  if (n >= 20 && bytes[0] === 0x44 && bytes[1] === 0x44 && bytes[2] === 0x53 && bytes[3] === 0x20) {
    return { width: u32le(16), height: u32le(12), format: 'dds' };
  }
  // WebP: RIFF....WEBP, then VP8 / VP8L / VP8X.
  if (n >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8 ') return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff, format: 'webp' };
    if (chunk === 'VP8L') {
      const bits = u32le(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: 'webp' };
    }
    if (chunk === 'VP8X') {
      return {
        width: (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1,
        height: (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1,
        format: 'webp',
      };
    }
    return null;
  }
  // JPEG: walk the markers to the first start-of-frame.
  if (n >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < n) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const length = u16be(i + 2);
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (sof) return { width: u16be(i + 7), height: u16be(i + 5), format: 'jpeg' };
      i += 2 + length;
    }
  }
  return null;
}

/** Bytes read to find a header: generous for a JPEG with a large EXIF block. */
const PROBE_BYTES = 256 * 1024;

/**
 * Read a remote image's size from its first bytes, without decoding it or
 * downloading the rest. Asks for a byte range; a server that ignores the range
 * is read only until the header is found, then the transfer is cancelled.
 * Null when no header is found in the first `PROBE_BYTES`.
 */
export async function probeImageSize(url: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<ImageSize | null> {
  const response = await fetchImpl(url, { headers: { Range: `bytes=0-${PROBE_BYTES - 1}` }, signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const reader = response.body?.getReader();
  if (!reader) return parseImageSize(new Uint8Array(await response.arrayBuffer()).subarray(0, PROBE_BYTES));
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      length += value.length;
      const size = parseImageSize(concat(chunks, length));
      if (size) return size;
    }
    return parseImageSize(concat(chunks, length));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * Read an image response in one pass, refusing it from its header before the
 * rest is downloaded or anything is decoded (#88).
 *
 * Under a finite `maxTexels` the stream is read until the header is found; a
 * map over the limit cancels the transfer there, and a file whose header is
 * not within its first `PROBE_BYTES` is refused, since its size cannot be
 * known before decoding. The size is the file's own: a catalog's declared
 * variant size chooses the source, but never stands in for this check.
 * Without a limit the body is read whole, as any fetch would.
 */
export async function readImageResponse(response: Response, url: string, maxTexels: number,
  check: (size: ImageSize) => void = size => assertWithinTexels(url, size, maxTexels)): Promise<{ bytes: Uint8Array<ArrayBuffer>; size: ImageSize | null }> {
  if (!Number.isFinite(maxTexels) || !response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const size = parseImageSize(bytes.subarray(0, PROBE_BYTES));
    if (Number.isFinite(maxTexels)) {
      if (!size) throw new Error(`Could not read the size of ${url} before decoding it`);
      check(size);
    }
    return { bytes, size };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let size: ImageSize | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      length += value.length;
      if (!size) {
        size = parseImageSize(concat(chunks, length).subarray(0, PROBE_BYTES));
        if (size) check(size);
        else if (length >= PROBE_BYTES) throw new Error(`Could not read the size of ${url} before decoding it`);
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  }
  if (!size) throw new Error(`Could not read the size of ${url} before decoding it`);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return { bytes, size };
}

/** Refuse a size over the budget; a no-op without a limit. */
export function assertWithinTexels(url: string, size: { width: number; height: number }, maxTexels: number): void {
  if (Number.isFinite(maxTexels) && size.width * size.height > maxTexels) {
    throw new GlobeMapTooLarge(url, size.width, size.height, maxTexels);
  }
}

/**
 * A DDS file's pixel format, from its header: the FourCC (with the DXGI format
 * of a DX10 header), or the bit count and masks of an uncompressed one. Null
 * when the bytes are not a DDS header.
 */
export function ddsPixelFormat(bytes: Uint8Array): string | null {
  if (bytes.length < 128 || bytes[0] !== 0x44 || bytes[1] !== 0x44 || bytes[2] !== 0x53 || bytes[3] !== 0x20) return null;
  const u32le = (i: number) => (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
  const flags = u32le(80);
  if (flags & 0x4) {
    const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87]);
    if (fourCC !== 'DX10') return fourCC;
    return bytes.length >= 132 ? `DX10:${u32le(128)}` : null;
  }
  return `rgb${u32le(88)}:${[92, 96, 100, 104].map(i => u32le(i).toString(16)).join(':')}`;
}

/**
 * The size a two-tile base map is allocated at once stitched, checked against
 * the budget before either tile is decoded (#88). Image tiles are drawn side by
 * side on a canvas of their combined width and the taller height. DDS tiles
 * are drawn into a render target twice the first tile's width, so under a
 * budget they must match in size and format, or the target would not be the
 * size that was checked. Without a budget nothing is refused.
 */
export function stitchedTileSize(
  url: string,
  tiles: readonly { bytes: Uint8Array; size: ImageSize | null }[],
  maxTexels: number,
): { width: number; height: number } | null {
  const sizes = tiles.map(t => t.size ?? parseImageSize(t.bytes));
  if (!Number.isFinite(maxTexels)) {
    const [a, b] = sizes;
    return a && b ? { width: a.width + b.width, height: Math.max(a.height, b.height) } : null;
  }
  const [a, b] = sizes;
  if (!a || !b) throw new GlobeMapTilesMismatched(url, 'a tile has no readable header');
  if ((a.format === 'dds') !== (b.format === 'dds')) {
    throw new GlobeMapTilesMismatched(url, `${a.format} and ${b.format}`);
  }
  let size: { width: number; height: number };
  if (a.format === 'dds') {
    if (a.width !== b.width || a.height !== b.height) {
      throw new GlobeMapTilesMismatched(url, `${a.width}×${a.height} and ${b.width}×${b.height}`);
    }
    const [fa, fb] = tiles.map(t => ddsPixelFormat(t.bytes));
    if (!fa || fa !== fb) throw new GlobeMapTilesMismatched(url, `formats ${fa ?? 'unknown'} and ${fb ?? 'unknown'}`);
    size = { width: a.width * 2, height: a.height };
  } else {
    size = { width: a.width + b.width, height: Math.max(a.height, b.height) };
  }
  assertWithinTexels(url, size, maxTexels);
  return size;
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  chunks.splice(0, chunks.length, out);
  return out;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
