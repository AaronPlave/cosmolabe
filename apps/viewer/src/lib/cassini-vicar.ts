import type { ProjectionImage } from '@cosmolabe/three';

export const MAX_VICAR_LABEL_BYTES = 65_536;
const ascii = new TextDecoder('ascii');

export function cassiniVicarLabelSize(header: Uint8Array): number {
  const size = Number(/^LBLSIZE\s*=\s*(\d+)/.exec(ascii.decode(header.subarray(0, 64)))?.[1]);
  if (!Number.isInteger(size) || size < 64 || size > MAX_VICAR_LABEL_BYTES) throw new Error('Invalid VICAR label size');
  return size;
}

export function cassiniVicarLayout(bytes: Uint8Array, expectedSize: number) {
  const labelSize = cassiniVicarLabelSize(bytes);
  if (labelSize > bytes.byteLength) throw new Error('The VICAR detector label is truncated');
  const label = ascii.decode(bytes.subarray(0, labelSize));
  const system = label.split(/\bPROPERTY\s*=/, 1)[0]!;
  const field = (key: string) => new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:'([^']*)'|(\\d+))`).exec(system)?.slice(1).find(v => v !== undefined);
  const num = (key: string) => Number(field(key));
  const width = num('NS'), height = num('NL'), stride = num('RECSIZE'), prefix = num('NBB'), headers = num('NLB');
  const endian = field('REALFMT');
  if (field('FORMAT') !== 'REAL' || field('ORG') !== 'BSQ' || num('NB') !== 1 ||
      width !== expectedSize || height !== expectedSize || !['RIEEE', 'IEEE'].includes(endian ?? '') ||
      !Number.isInteger(prefix) || !Number.isInteger(headers) || stride < prefix + width * 4 ||
      !Number.isInteger(stride)) {
    throw new Error('Unsupported calibrated VICAR pixel format or detector layout.');
  }
  return { label, labelSize, width, height, stride, prefix, headers, littleEndian: endian === 'RIEEE',
    minimumBytes: labelSize + (headers + height) * stride };
}

/** CISSCAL stores a single float32 band in VICAR detector order. The label,
 * binary header and record prefixes are distinct from the physical pixels. */
export function decodeCassiniVicar(bytes: ArrayBuffer, expectedSize: number): ProjectionImage {
  const data = new DataView(bytes);
  const { labelSize, width, height, stride, prefix, headers, littleEndian, minimumBytes } =
    cassiniVicarLayout(new Uint8Array(bytes), expectedSize);
  if (minimumBytes > data.byteLength) throw new Error('Calibrated VICAR pixels are truncated.');
  const values = new Float32Array(width * height);
  // Everything is a typed array: boxing a million pixels to sort them held the page for half a second.
  const positive = new Float32Array(values.length);
  let count = 0;
  for (let line = 0; line < height; line++) {
    const base = labelSize + (headers + line) * stride + prefix;
    for (let sample = 0; sample < width; sample++) {
      const value = data.getFloat32(base + sample * 4, littleEndian);
      if (!Number.isFinite(value) || value <= 0) continue;
      values[line * width + sample] = value;
      positive[count++] = value;
    }
  }
  if (!count) throw new Error('Calibrated product has no positive finite pixels');
  // Stretch only for presentation. Preserve detector sample/line positions.
  const high = nthSmallest(positive.subarray(0, count), Math.floor(0.999 * (count - 1)));
  const source = new Uint8Array(4 * values.length);
  for (let i = 0; i < values.length; i++) {
    const level = Math.round(Math.min(1, values[i]! / high) * 255);
    source[4 * i] = source[4 * i + 1] = source[4 * i + 2] = level;
    source[4 * i + 3] = 255;
  }
  return { width, height, source };
}

/** The value that would be at `n` if `a` were sorted. Reorders `a` (Hoare's selection). */
function nthSmallest(a: Float32Array, n: number): number {
  let low = 0, high = a.length - 1;
  while (low < high) {
    const pivot = a[(low + high) >> 1]!;
    let i = low, j = high;
    while (i <= j) {
      while (a[i]! < pivot) i++;
      while (a[j]! > pivot) j--;
      if (i > j) break;
      const swap = a[i]!;
      a[i++] = a[j]!;
      a[j--] = swap;
    }
    if (n <= j) high = j;
    else if (n >= i) low = i;
    else break;
  }
  return a[n]!;
}

export type VicarDecodeReply = { image: { width: number; height: number; source: Uint8Array } } | { error: string };

/**
 * `decodeCassiniVicar` off the UI thread, one short-lived worker per image. Where a worker cannot
 * start (no `Worker`, or a host page whose policy refuses it) the image is decoded here instead.
 */
export function decodeCassiniVicarInWorker(bytes: ArrayBuffer, expectedSize: number, signal: AbortSignal): Promise<ProjectionImage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const here = () => { try { resolve(decodeCassiniVicar(bytes, expectedSize)); } catch (error) { reject(error); } };
    let worker: Worker;
    try { worker = new Worker(new URL('../workers/cassini-vicar.worker.ts', import.meta.url), { type: 'module' }); }
    catch { here(); return; }
    const abort = () => finish(() => reject(signal.reason));
    const finish = (then: () => void) => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
      then();
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<VicarDecodeReply>) =>
      finish(() => 'error' in data ? reject(new Error(data.error)) : resolve(data.image));
    worker.onerror = event => { event.preventDefault(); finish(here); };
    worker.onmessageerror = () => finish(here);
    // Copied, not transferred: the fallback still needs it.
    worker.postMessage([bytes, expectedSize]);
  });
}
