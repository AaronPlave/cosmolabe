import type { ProjectionImage } from '@cosmolabe/three';

/** CISSCAL stores a single float32 band in VICAR detector order. The label,
 * binary header and record prefixes are distinct from the physical pixels. */
export function decodeCassiniVicar(bytes: ArrayBuffer, expectedSize: number): ProjectionImage {
  const data = new DataView(bytes);
  const ascii = new TextDecoder('ascii');
  const head = ascii.decode(bytes.slice(0, 64));
  const labelSize = Number(/^LBLSIZE\s*=\s*(\d+)/.exec(head)?.[1]);
  if (!Number.isInteger(labelSize) || labelSize < 64 || labelSize > Math.min(bytes.byteLength, 65536)) {
    throw new Error('Invalid VICAR label size');
  }
  const label = ascii.decode(bytes.slice(0, labelSize)).split(/\bPROPERTY\s*=/, 1)[0]!;
  const field = (key: string) => new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:'([^']*)'|(\\d+))`).exec(label)?.slice(1).find(v => v !== undefined);
  const num = (key: string) => Number(field(key));
  const width = num('NS'), height = num('NL'), stride = num('RECSIZE'), prefix = num('NBB'), headers = num('NLB');
  const endian = field('REALFMT');
  if (field('FORMAT') !== 'REAL' || field('ORG') !== 'BSQ' || num('NB') !== 1 ||
      width !== expectedSize || height !== expectedSize || !['RIEEE', 'IEEE'].includes(endian ?? '') ||
      !Number.isInteger(prefix) || !Number.isInteger(headers) || stride < prefix + width * 4 ||
      !Number.isInteger(stride) || labelSize + (headers + height) * stride > data.byteLength) {
    throw new Error('Unsupported calibrated detector layout');
  }
  const littleEndian = endian === 'RIEEE';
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
