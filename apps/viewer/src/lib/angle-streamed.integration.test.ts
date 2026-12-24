/**
 * Angular searches in streamed mode against real CSPICE (#216): a real
 * multi-chunk plan, each chunk searched by the viewer's own SPICE provider
 * confined to that chunk's working set, compared with the same search run in
 * one piece. Phase angle is LT+S (GFPA) Mars from Earth over 2024–2025, where
 * light time is minutes and features straddle chunk seams.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import {
  EventSearch,
  builtinEventKinds,
  type EtInterval,
  type EventQuery,
  type GeometryEvent,
  type GeometryFinderProvider,
} from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, chunkedProvider, type StreamedScope } from './streamed-analysis';
import { spiceGeometryFinder } from './event-finder.svelte';

const TEST_DATA = join(__dirname, '../../../../kernels/test-data');
const DAY = 86_400;
const MB = 1024 * 1024;
const registry = builtinEventKinds();

/** Eight 100-day position kernels of 100 MB each: a 250 MB budget takes two at a time. */
function plan(start: number): StreamedAnalysisPlan {
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
  ];
  for (let i = 0; i < 8; i++) {
    kernels.push({
      order: kernels.length, name: `s${i}.bsp`, url: `s${i}.bsp`, kind: 'SPK', residency: 'temporal',
      bytes: 100 * MB, coverage: [[start + i * 100 * DAY, start + (i + 1) * 100 * DAY]],
    });
  }
  return new StreamedAnalysisPlan(parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels }), 'http://x/m.json', { budgetBytes: 250 * MB });
}

/** Every GF window a chunk is asked about must lie inside that chunk's working set. */
function confinedTo(scope: StreamedScope, provider: GeometryFinderProvider, seen: StreamedScope[]): GeometryFinderProvider {
  seen.push(scope);
  const check = (cnfine: EtInterval[]) => {
    for (const w of cnfine) {
      if (w.start < scope.window.start || w.end > scope.window.end) throw new Error('searched outside the working set');
    }
  };
  return {
    ...provider,
    gfsep: (...args) => { check(args[12]); return provider.gfsep(...args); },
    gfpa: (...args) => { check(args[8]); return provider.gfpa!(...args); },
    gfdist: (...args) => { check(args[7]); return provider.gfdist(...args); },
  };
}

describe('angular searches, streamed against eager, real kernels', () => {
  let spice: HeritageSpice;
  let window: EtInterval;

  beforeAll(async () => {
    spice = await createHeritageSpice();
    for (const name of ['naif0012.tls', 'pck00010.tpc', 'de425s.bsp']) {
      const buf = readFileSync(join(TEST_DATA, name));
      await spice.furnish({ type: 'buffer', data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, filename: name });
    }
    window = { start: spice.str2et('2024-01-01'), end: spice.str2et('2025-12-01') };
  }, 120_000);

  const run = async (query: Omit<EventQuery, 'id' | 'window'>) => {
    const scopes: StreamedScope[] = [];
    const streamedPlan = plan(window.start - 50 * DAY);
    const chunked = chunkedProvider(streamedPlan, (scope) => ({
      provider: confinedTo(scope, spiceGeometryFinder(spice), scopes),
      cancelled: false, progress: null, busy: false, cancel() {}, finish() {},
    }) as unknown as GeometrySearch, window);
    const streamed = await new EventSearch({ registry, provider: chunked.provider }).run({ id: 'q', window, ...query });
    const eager = await new EventSearch({ registry, provider: spiceGeometryFinder(spice) }).run({ id: 'q', window, ...query });
    if (!streamed.ok) throw new Error(streamed.fault.message);
    if (!eager.ok) throw new Error(eager.fault.message);
    return { streamed: streamed.events, eager: eager.events, chunks: chunked.chunks, scopes };
  };

  const same = (a: GeometryEvent[], b: GeometryEvent[]) => {
    expect(a.length).toBe(b.length);
    a.forEach((e, i) => {
      const f = b[i];
      expect(e.temporality).toBe(f.temporality);
      if (e.temporality === 'interval' && f.temporality === 'interval') {
        expect(Math.abs(e.start - f.start)).toBeLessThan(1e-3);
        expect(Math.abs(e.end - f.end)).toBeLessThan(1e-3);
      } else if (e.temporality === 'instant' && f.temporality === 'instant') {
        expect(Math.abs(e.et - f.et)).toBeLessThan(1e-2);
      }
      e.metrics?.forEach((m, k) => {
        expect(Math.abs(m.value - f.metrics![k].value)).toBeLessThan(m.unit === 's' ? 1e-2 : 1e-7);
        // An extremum's own epoch is found the same way streamed and eager.
        expect(m.et === undefined).toBe(f.metrics![k].et === undefined);
        if (m.et !== undefined) expect(Math.abs(m.et - f.metrics![k].et!)).toBeLessThan(1e-2);
      });
    });
  };

  it('finds the same corrected phase windows, with the same minima inside, across chunk seams', async () => {
    const r = await run({ kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MARS BARYCENTER' }, step: DAY, abcorr: 'LT+S', params: { relation: '<', angleDeg: 20 } });
    expect(r.chunks).toBeGreaterThan(2);
    expect(new Set(r.scopes.map((s) => s.key)).size).toBeGreaterThan(1);
    expect(r.streamed).toHaveLength(3);
    same(r.streamed, r.eager);
    // Confinement endpoints stay exact: the first window opens at the search start.
    expect((r.streamed[0] as { start: number }).start).toBe(window.start);
    expect((r.streamed[2] as { end: number }).end).toBe(window.end);
  });

  it('finds the same corrected crossings, local minima and global maximum', async () => {
    for (const params of [{ relation: '=', angleDeg: 20 }, { relation: 'LOCMIN' }, { relation: 'ABSMAX' }]) {
      const r = await run({ kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MARS BARYCENTER' }, step: DAY, abcorr: 'LT+S', params });
      expect(r.streamed.length, JSON.stringify(params)).toBeGreaterThan(0);
      same(r.streamed, r.eager);
    }
  });

  it('finds the same separation windows and global minimum', async () => {
    for (const params of [{ relation: '<', angleDeg: 30 }, { relation: 'ABSMIN' }]) {
      const r = await run({ kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MARS BARYCENTER', secondary: 'SUN' }, step: DAY, abcorr: 'LT+S', params });
      expect(r.streamed.length, JSON.stringify(params)).toBeGreaterThan(0);
      same(r.streamed, r.eager);
    }
  });
});
