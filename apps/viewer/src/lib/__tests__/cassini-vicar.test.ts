import { describe, expect, it } from 'vitest';
import { decodeCassiniVicar } from '../cassini-vicar';

describe('CISSCAL VICAR conversion', () => {
  function detector(pixelOrder: 'IEEE' | 'RIEEE') {
    const label = "LBLSIZE=128 FORMAT='REAL' ORG='BSQ' NB=1 NS=2 NL=2 NBB=4 NLB=1 RECSIZE=12 REALFMT='" + pixelOrder + "'";
    const bytes = new ArrayBuffer(164);
    new Uint8Array(bytes).set(new TextEncoder().encode(label));
    const view = new DataView(bytes);
    const little = pixelOrder === 'RIEEE';
    view.setFloat32(132, 100, little); // binary header is not a detector row
    view.setFloat32(144, 1, little);
    view.setFloat32(148, 2, little);
    view.setFloat32(156, 4, little);
    view.setFloat32(160, NaN, little);
    return bytes;
  }

  it.each(['IEEE', 'RIEEE'] as const)('keeps the detector line and sample order (%s)', (order) => {
    const image = decodeCassiniVicar(detector(order), 2);
    expect(image).toMatchObject({ width: 2, height: 2 });
    expect(image.source).toEqual(new Uint8Array([
      128, 128, 128, 255, 255, 255, 255, 255,
      255, 255, 255, 255, 0, 0, 0, 255,
    ]));
  });

  it('refuses unsupported dimensions and truncated payloads', () => {
    const bytes = detector('RIEEE');
    expect(() => decodeCassiniVicar(bytes, 4)).toThrow(/unsupported/i);
    expect(() => decodeCassiniVicar(bytes.slice(0, 155), 2)).toThrow(/unsupported/i);
  });
});
