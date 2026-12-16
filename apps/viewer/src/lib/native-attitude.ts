/**
 * Native-precision attitude for one acquisition interval (#457).
 *
 * A streamed catalog may publish a lossy derivative of a reconstructed CK
 * (`precision: "thinned"`). Its `derivedFrom` names the archive original and a
 * segment index listing every source segment: descriptor, ET span, byte range
 * and sha256 (scripts/build-streamed-archive.mjs). Playback uses the compact derivative;
 * an acquisition consumer that needs the archive's own attitude asks for it
 * here, for a bounded interval only:
 *
 * 1. the original's DAF file record is read with one HTTP Range request, and
 *    the file's length must equal the recorded `derivedFrom.bytes`;
 * 2. only the segments of the requested structures whose spans touch the
 *    interval are fetched (one range each, ~6 MB for LRO's 10 Hz bus), each
 *    must hash to its recorded sha256, and they are packed into a new DAF word
 *    for word, in their original order.
 *
 * The result is an {@link AlternatePool}: solved in the acquisition worker's
 * own scope, never furnished into the playback pool. Its id names the source
 * revision (segment hashes) and precision, so geometry from the derivative and
 * from native attitude can never be confused.
 *
 * The archive must be reachable through a CORS-capable route (NAIF sends no
 * CORS headers): the dev server's /naif/ proxy, or a configured mirror. With
 * none, callers report native precision as unavailable.
 */
import type { KernelManifest, ManifestKernel } from './kernel-residency';
import type { AlternatePool } from './streamed-analysis';

const RECORD = 1024;

export interface DerivedFrom {
  readonly name: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly toleranceArcsec?: number;
  /** The archive file's segment index (`cosmolabe.native-segments/1`), relative to the manifest. */
  readonly segmentIndex?: { readonly url: string; readonly bytes: number; readonly sha256: string };
}

export type PublishedKernel = ManifestKernel & {
  readonly precision?: 'native' | 'thinned' | 'merged';
  readonly derivedFrom?: DerivedFrom;
  readonly preparedFrom?: string;
  readonly sourceUrl?: string;
};

export interface NativeArchiveRoute {
  /** Archive URL prefix as recorded in `derivedFrom.url`. */
  readonly archive: string;
  /** Where that prefix is served with CORS and Range support (absolute, or relative to `base`). */
  readonly mirror: string;
}

export type RangeFetch = (url: string, start: number, end: number, signal: AbortSignal) => Promise<{ bytes: Uint8Array; total: number }>;

export const rangeFetch: RangeFetch = async (url, start, end, signal) => {
  const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
  if (response.status !== 206) throw new Error(`Range request returned HTTP ${response.status}`);
  const total = Number(response.headers.get('content-range')?.split('/')[1]);
  return { bytes: new Uint8Array(await response.arrayBuffer()), total };
};

/** One source segment as recorded by the build. */
export interface SourceSegment {
  readonly id: number;
  readonly ref: number;
  readonly type: number;
  readonly av: boolean;
  /** Encoded SCLK bounds, as in the descriptor. */
  readonly ticks: readonly [number, number];
  readonly name: string;
  /** ET span. */
  readonly coverage: readonly [number, number];
  /** Byte range [first, end) of the segment's data in the archive file. */
  readonly byteRange: readonly [number, number];
  readonly sha256: string;
}

interface DafHeader { little: boolean; nd: number; ni: number; fileRecord: Uint8Array }

function header(record: Uint8Array): DafHeader {
  const fmt = new TextDecoder('latin1').decode(record.subarray(88, 96));
  const little = fmt === 'LTL-IEEE';
  if (!little && fmt !== 'BIG-IEEE') throw new Error(`unexpected DAF format ${JSON.stringify(fmt)}`);
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  const nd = view.getInt32(8, little);
  const ni = view.getInt32(12, little);
  if (nd !== 2 || ni !== 6) throw new Error(`not a CK (ND=${nd}, NI=${ni})`);
  return { little, nd, ni, fileRecord: record };
}

/** A CK DAF of `segments` (one summary record), as scripts/prepare-streamed-kernels.mjs writeDafSubset lays it out. */
export function writeCk(h: DafHeader, segments: readonly { segment: SourceSegment; data: Uint8Array }[], internalName: string): Uint8Array {
  const ss = 5; // ND=2 doubles + NI=6 ints
  if (segments.length > Math.floor(125 / ss)) throw new Error('too many segments for one summary record');
  const words = segments.reduce((sum, s) => sum + s.data.byteLength / 8, 0);
  const firstData = 3 * 128 + 1;
  const out = new Uint8Array((3 + Math.ceil(words / 128)) * RECORD);
  const view = new DataView(out.buffer);
  const le = h.little;
  out.set(h.fileRecord.subarray(0, RECORD), 0);
  out.fill(0x20, 16, 76);
  out.set(new TextEncoder().encode(internalName.slice(0, 60)), 16);
  view.setInt32(76, 2, le);
  view.setInt32(80, 2, le);
  view.setInt32(84, firstData + words, le);
  view.setFloat64(RECORD + 16, segments.length, le);
  out.fill(0x20, 2 * RECORD, 3 * RECORD);
  let addr = firstData;
  segments.forEach(({ segment: s, data }, i) => {
    const at = RECORD + 24 + i * ss * 8;
    view.setFloat64(at, s.ticks[0], le);
    view.setFloat64(at + 8, s.ticks[1], le);
    [s.id, s.ref, s.type, s.av ? 1 : 0, addr, addr + data.byteLength / 8 - 1].forEach((v, k) => view.setInt32(at + 16 + 4 * k, v, le));
    out.set(new TextEncoder().encode(s.name.slice(0, 8 * ss)), 2 * RECORD + i * 8 * ss);
    out.set(data, (addr - 1) * 8);
    addr += data.byteLength / 8;
  });
  return out;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface NativeAttitudeRequest {
  readonly manifest: KernelManifest;
  readonly manifestUrl: string;
  /** ET interval the acquisition needs. */
  readonly start: number;
  readonly end: number;
  /** CK structures to resolve natively (e.g. the bus). */
  readonly structures: ReadonlySet<number>;
  /** Every CK structure the consumer's frames need; their other CKs come from the manifest as published. */
  readonly consumer: ReadonlySet<number>;
  readonly route: NativeArchiveRoute;
  readonly base: string;
  readonly fetchRange?: RangeFetch;
  readonly signal: AbortSignal;
}

export interface NativeAttitude {
  readonly pool: AlternatePool;
  /** Archive files and segments the native subset was cut from. */
  readonly sources: readonly { name: string; url: string; sha256: string; segments: number; bytes: number; toleranceArcsec?: number }[];
}

/** Whether `kernel` is a thinned CK whose native segments can be requested. */
export const hasNativeSource = (k: PublishedKernel) => k.kind === 'CK' && k.precision === 'thinned' && !!k.derivedFrom?.segmentIndex;

/** A published segment index, checked against the hash the manifest records for it. */
async function segmentIndex(from: DerivedFrom, manifestUrl: string, signal: AbortSignal): Promise<readonly SourceSegment[]> {
  const ref = from.segmentIndex!;
  const response = await fetch(new URL(ref.url, manifestUrl), { signal });
  if (!response.ok) throw new Error(`${from.name}: segment index returned HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== ref.bytes || await sha256(bytes) !== ref.sha256) throw new Error(`${from.name}: segment index does not match the manifest`);
  const index = JSON.parse(new TextDecoder().decode(bytes)) as { schema?: string; url?: string; sha256?: string; segments?: SourceSegment[] };
  if (index.schema !== 'cosmolabe.native-segments/1' || index.url !== from.url || index.sha256 !== from.sha256 || !Array.isArray(index.segments)) {
    throw new Error(`${from.name}: segment index describes another file`);
  }
  return index.segments;
}

/**
 * An alternate pool for [start, end]: the manifest's SPKs and the consumer's
 * other CKs covering the interval as published, with the thinned CKs of
 * `structures` replaced by their native segments from the archive.
 */
export async function nativeAttitude(req: NativeAttitudeRequest): Promise<NativeAttitude> {
  const { manifest, start, end, structures, signal } = req;
  const fetchRange = req.fetchRange ?? rangeFetch;
  const overlaps = ([s, e]: readonly [number, number]) => e >= start && s <= end;
  const temporal = (manifest.kernels as readonly PublishedKernel[]).filter((k) => k.residency === 'temporal' && (k.coverage ?? []).some(overlaps));
  const replaced = temporal.filter((k) => hasNativeSource(k) && k.ck?.some((c) => structures.has(c.id)));
  const kept = temporal.filter((k) => !replaced.includes(k) && (k.kind !== 'CK' || k.ck?.some((c) => req.consumer.has(c.id))));
  const mirror = (url: string) => {
    if (!url.startsWith(req.route.archive)) throw new Error(`No native route for ${url}`);
    return new URL(req.route.mirror + url.slice(req.route.archive.length), req.base).href;
  };
  // Prepared chunks of one archive file share its derivedFrom; manifest order is precedence order.
  const byArchive = new Map<string, { from: DerivedFrom; order: number }>();
  for (const k of replaced) {
    const from = k.derivedFrom!;
    if (!byArchive.has(from.url)) byArchive.set(from.url, { from, order: k.order });
  }
  const kernels: (AlternatePool['kernels'][number] & { order: number })[] = kept.map(({ order, name, url, bytes, sha256: hash }) => ({
    order, name, url: new URL(url, req.manifestUrl).href, bytes, sha256: hash,
  }));
  const revisions: string[][] = [];
  const sources: NativeAttitude['sources'][number][] = [];
  for (const [archiveUrl, { from, order }] of byArchive) {
    const wanted = (await segmentIndex(from, req.manifestUrl, signal)).filter((s) => req.consumer.has(s.id) && overlaps(s.coverage));
    if (!wanted.length) continue;
    const url = mirror(archiveUrl);
    const first = await fetchRange(url, 0, RECORD - 1, signal);
    if (first.total !== from.bytes) throw new Error(`${from.name} is ${first.total} bytes upstream; the publication recorded ${from.bytes}`);
    const h = header(first.bytes);
    const picked: { segment: SourceSegment; data: Uint8Array }[] = [];
    for (const segment of wanted) {
      if (segment.type !== 3) throw new Error(`${from.name}: native segment type ${segment.type} is not supported`);
      const [a, b] = segment.byteRange;
      const { bytes } = await fetchRange(url, a, b - 1, signal);
      if (bytes.byteLength !== b - a || await sha256(bytes) !== segment.sha256) {
        throw new Error(`${from.name}: native segment bytes differ from the published record (changed upstream or altered in transit)`);
      }
      picked.push({ segment, data: bytes });
    }
    const daf = writeCk(h, picked, `${from.name} native subset`);
    const name = `${from.name.replace(/\.bc$/i, '')}.native-${Math.floor(start)}-${Math.ceil(end)}.bc`;
    // ponytail: blob URLs live for the page session (a few MB per inspected acquisition); revoke on eviction if many accumulate.
    kernels.push({ order, name, url: URL.createObjectURL(new Blob([daf as Uint8Array<ArrayBuffer>])), bytes: daf.byteLength });
    revisions.push([from.sha256, ...wanted.flatMap(s => [String(s.byteRange[0]), s.sha256])]);
    sources.push({ name: from.name, url: archiveUrl, sha256: from.sha256, segments: picked.length,
      bytes: picked.reduce((s, p) => s + p.data.byteLength, 0), toleranceArcsec: from.toleranceArcsec });
  }
  if (!sources.length) throw new Error('No native segments cover this interval');
  const id = `native:${await sha256(new TextEncoder().encode(JSON.stringify(revisions)))}:${start}-${end}`;
  kernels.sort((a, b) => a.order - b.order);
  return { pool: { id, replacesKinds: [], kernels: kernels.map(({ order: _, ...kernel }) => kernel) }, sources };
}
