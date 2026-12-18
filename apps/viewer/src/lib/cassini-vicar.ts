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
  const positive: number[] = [];
  for (let line = 0; line < height; line++) {
    const base = labelSize + (headers + line) * stride + prefix;
    for (let sample = 0; sample < width; sample++) {
      const value = data.getFloat32(base + sample * 4, littleEndian);
      if (!Number.isFinite(value) || value <= 0) continue;
      values[line * width + sample] = value;
      positive.push(value);
    }
  }
  if (!positive.length) throw new Error('Calibrated product has no positive finite pixels');
  // Stretch only for presentation. Preserve detector sample/line positions.
  positive.sort((a, b) => a - b);
  const high = positive[Math.floor(0.999 * (positive.length - 1))]!;
  const source = new Uint8Array(4 * values.length);
  for (const [i, value] of values.entries()) {
    const level = Math.round(Math.min(1, value / high) * 255);
    source.set([level, level, level, 255], i * 4);
  }
  return { width, height, source };
}
