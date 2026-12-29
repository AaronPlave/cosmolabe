import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeCassiniVicar, decodeCassiniVicarInWorker, type VicarDecodeReply } from '../cassini-vicar';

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
    expect(() => decodeCassiniVicar(bytes.slice(0, 155), 2)).toThrow(/truncated/i);
  });

  it('stretches to the exact 99.9th percentile of the positive pixels, whatever their order', () => {
    const size = 64;
    const label = `LBLSIZE=128 FORMAT='REAL' ORG='BSQ' NB=1 NS=${size} NL=${size} NBB=0 NLB=0 RECSIZE=${4 * size} REALFMT='RIEEE'`;
    let seed = 7;
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    for (const value of [() => random() - 0.2, (i: number) => i, (i: number) => size * size - i, () => 3, (i: number) => i % 5]) {
      const bytes = new ArrayBuffer(128 + 4 * size * size);
      new Uint8Array(bytes).set(new TextEncoder().encode(label));
      const pixels = Float32Array.from({ length: size * size }, (_, i) => value(i));
      pixels.forEach((v, i) => new DataView(bytes).setFloat32(128 + 4 * i, v, true));
      const positive = [...pixels].filter(v => v > 0).sort((a, b) => a - b);
      const high = positive[Math.floor(0.999 * (positive.length - 1))]!;
      const source = decodeCassiniVicar(bytes, size).source as Uint8Array;
      expect([...pixels].every((v, i) => source[4 * i] === Math.round(Math.min(1, Math.max(0, v) / high) * 255))).toBe(true);
    }
  });

  describe('off the UI thread', () => {
    afterEach(() => vi.unstubAllGlobals());
    const signal = () => new AbortController().signal;
    interface Answering { onmessage?: (event: { data: VicarDecodeReply }) => void; onerror?: (event: { preventDefault(): void }) => void }
    /** A worker that answers as `answer` says, once asked. */
    function worker(answer: (self: Answering, bytes: ArrayBuffer, size: number) => void) {
      const terminate = vi.fn();
      vi.stubGlobal('Worker', class implements Answering {
        onmessage?: Answering['onmessage'];
        onerror?: Answering['onerror'];
        terminate = terminate;
        postMessage([bytes, size]: [ArrayBuffer, number]) { queueMicrotask(() => answer(this, bytes, size)); }
      });
      return terminate;
    }

    it('returns what the worker decoded, and its refusal, and lets it go', async () => {
      const terminate = worker((self, bytes, size) => {
        try { self.onmessage!({ data: { image: decodeCassiniVicar(bytes, size) as { width: number; height: number; source: Uint8Array } } }); }
        catch (error) { self.onmessage!({ data: { error: (error as Error).message } }); }
      });
      expect(await decodeCassiniVicarInWorker(detector('RIEEE'), 2, signal())).toEqual(decodeCassiniVicar(detector('RIEEE'), 2));
      await expect(decodeCassiniVicarInWorker(detector('RIEEE'), 4, signal())).rejects.toThrow(/unsupported/i);
      expect(terminate).toHaveBeenCalledTimes(2);
    });

    it('decodes here when no worker can start', async () => {
      const expected = decodeCassiniVicar(detector('IEEE'), 2);
      vi.stubGlobal('Worker', undefined);
      expect(await decodeCassiniVicarInWorker(detector('IEEE'), 2, signal())).toEqual(expected);
      worker(self => self.onerror!({ preventDefault() {} }));
      expect(await decodeCassiniVicarInWorker(detector('IEEE'), 2, signal())).toEqual(expected);
    });

    it('stops the worker when the image is no longer wanted', async () => {
      const terminate = worker(() => {});
      const controller = new AbortController();
      const image = decodeCassiniVicarInWorker(detector('IEEE'), 2, controller.signal);
      controller.abort(new Error('left'));
      await expect(image).rejects.toThrow('left');
      expect(terminate).toHaveBeenCalledOnce();
    });
  });
});
