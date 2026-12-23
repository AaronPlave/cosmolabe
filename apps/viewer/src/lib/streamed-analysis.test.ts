import { describe, expect, it, vi } from 'vitest';
import { EventSearch, builtinEventKinds, type EtInterval, type GeometryFinderProvider } from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { ChunkedSearchUnsupported, StreamedAnalysisPlan, chunkedProvider, clipIntervals, mergeIntervals, type StreamedScope } from './streamed-analysis';
import { StreamedProfileSampler } from './streamed-profiles';

const DAY = 86_400;
const MB = 1024 * 1024;

/** Ten 100-day SPKs of 100 MB each, a CK, and the text kernels. */
function manifest() {
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
    { order: 1, name: 'scene.tpc', url: 'scene.tpc', kind: 'PCK', residency: 'baseline', bytes: 1 },
  ];
  for (let i = 0; i < 10; i++) {
    kernels.push({
      order: kernels.length, name: `s${i}.bsp`, url: `s${i}.bsp`, kind: 'SPK', residency: 'temporal',
      bytes: 100 * MB, coverage: [[i * 100 * DAY, (i + 1) * 100 * DAY]],
    });
  }
  kernels.push({ order: kernels.length, name: 'a.bc', url: 'a.bc', kind: 'CK', residency: 'temporal', bytes: 50 * MB, coverage: [[0, 1000 * DAY]] });
  return parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels });
}

describe('StreamedAnalysisPlan', () => {
  const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 250 * MB });

  it('plans a window from coverage, in canonical order, without attitude unless asked', () => {
    expect(plan.kernelsFor({ start: 150 * DAY, end: 160 * DAY }).map((k) => k.name)).toEqual(['naif.tls', 'scene.tpc', 's1.bsp']);
    expect(plan.kernelsFor({ start: 150 * DAY, end: 160 * DAY }, true).map((k) => k.name)).toEqual(['naif.tls', 'scene.tpc', 's1.bsp', 'a.bc']);
    // The pad reaches across a coverage edge.
    expect(plan.kernelsFor({ start: 199.5 * DAY, end: 199.6 * DAY }).map((k) => k.name)).toEqual(['naif.tls', 'scene.tpc', 's1.bsp', 's2.bsp']);
    expect(plan.sourcesFor(plan.scope({ start: 150 * DAY, end: 160 * DAY }))).toMatchObject([
      { name: 'naif.tls', url: 'http://x/naif.tls', bytes: 1 },
      { name: 'scene.tpc' },
      { name: 's1.bsp', url: 'http://x/s1.bsp', bytes: 100 * MB },
    ]);
  });

  it('furnishes another solution over the baseline, never with the scene\'s temporal or replaced kernels', () => {
    const pool = { id: 'http://y/source.json', replacesKinds: ['PCK'], kernels: [
      { name: 'other.tpc', url: 'http://y/other.tpc' }, { name: 'other.bc', url: 'http://y/other.bc' }] };
    const scope = plan.scope({ start: 150 * DAY, end: 160 * DAY }, true, pool);
    expect(plan.sourcesFor(scope).map((k) => typeof k === 'string' ? k : k.name)).toEqual(['naif.tls', 'other.tpc', 'other.bc']);
    expect(scope.key).not.toBe(plan.scope({ start: 150 * DAY, end: 160 * DAY }, true).key);
  });

  it('splits a window whose working set exceeds the budget into chunks that each fit', () => {
    const chunks = plan.chunks({ start: 0, end: 1000 * DAY });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].start).toBe(0);
    expect(chunks[chunks.length - 1].end).toBe(1000 * DAY);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i].start).toBe(chunks[i - 1].end);
    for (const c of chunks) expect(plan.temporalBytes(c)).toBeLessThanOrEqual(250 * MB);
  });
});

describe('interval helpers', () => {
  it('merges intervals that meet at a seam, and clips instants half-open', () => {
    expect(mergeIntervals([{ start: 5, end: 10 }, { start: 0, end: 5 }, { start: 12, end: 13 }])).toEqual([
      { start: 0, end: 10 }, { start: 12, end: 13 },
    ]);
    expect(clipIntervals([{ start: 10, end: 10 }, { start: 0, end: 20 }], 0, 10, false)).toEqual([{ start: 0, end: 10 }]);
    expect(clipIntervals([{ start: 10, end: 10 }], 0, 10, true)).toEqual([{ start: 10, end: 10 }]);
  });
});

/**
 * A fake worker: distance is a function of time; a search answers only inside
 * the coverage its scope would have furnished (as a real working set would).
 */
function fakeSearch(distance: (t: number) => number, scopes: StreamedScope[], separation: (t: number) => number = () => 1) {
  return (scope: StreamedScope): GeometrySearch => {
    scopes.push(scope);
    const inScope = (cn: EtInterval[]) => {
      for (const w of cn) if (w.start < scope.window.start || w.end > scope.window.end) throw new Error('outside the furnished set');
    };
    const sample = (cn: EtInterval[], step: number, test: (t: number) => boolean): EtInterval[] => {
      inScope(cn);
      const out: EtInterval[] = [];
      for (const w of cn) {
        let open: number | null = null;
        for (let t = w.start; t <= w.end; t += step) {
          if (test(t)) open ??= t;
          else if (open !== null) {
            out.push({ start: open, end: t });
            open = null;
          }
        }
        if (open !== null) out.push({ start: open, end: w.end });
      }
      return out;
    };
    const provider = {
      gfdist: (_t: string, _a: string, _o: string, relate: string, refval: number, _adj: number, step: number, cn: EtInterval[]) => {
        if (relate === 'LOCMIN' || relate === 'ABSMIN') {
          inScope(cn);
          const mins: EtInterval[] = [];
          for (const w of cn) {
            for (let t = w.start + step; t < w.end; t += step) {
              if (distance(t) < distance(t - step) && distance(t) <= distance(t + step)) mins.push({ start: t, end: t });
            }
          }
          if (relate === 'ABSMIN') return mins.length ? [mins.reduce((a, b) => (distance(b.start) < distance(a.start) ? b : a))] : [];
          return mins;
        }
        return sample(cn, step, (t) => distance(t) < refval);
      },
      range: (_t: string, _a: string, _o: string, et: number) => distance(et),
      // Separation (rad) as a function of time, searched the way GFSEP does:
      // relations by sampling, extrema by comparing neighbouring samples.
      gfsep: (_t1: string, _s1: string, _f1: string, _t2: string, _s2: string, _f2: string, _a: string, _o: string,
        relate: string, refval: number, _adj: number, step: number, cn: EtInterval[]) => {
        inScope(cn);
        // Samples on a grid fixed in time, plus the window's ends, so a chunk
        // and the whole window see the same samples where they overlap.
        const grid = (w: EtInterval) => {
          const ts = [w.start];
          for (let t = Math.floor(w.start / step) * step + step; t < w.end; t += step) ts.push(t);
          ts.push(w.end);
          return ts;
        };
        if (relate === '<' || relate === '>') {
          const holds = (t: number) => (relate === '<' ? separation(t) < refval : separation(t) > refval);
          const out: EtInterval[] = [];
          for (const w of cn) {
            let open: number | null = null;
            for (const t of grid(w)) {
              if (holds(t)) open ??= t;
              else if (open !== null) { out.push({ start: open, end: t }); open = null; }
            }
            if (open !== null) out.push({ start: open, end: w.end });
          }
          return out;
        }
        const sign = relate.endsWith('MIN') ? 1 : -1;
        const found: EtInterval[] = [];
        for (const w of cn) {
          for (let t = Math.floor(w.start / step) * step + step; t < w.end; t += step) {
            if (sign * separation(t) < sign * separation(t - step) && sign * separation(t) <= sign * separation(t + step)) found.push({ start: t, end: t });
          }
        }
        if (!relate.startsWith('ABS')) return found;
        // GF's absolute extremum is over the whole confinement, its ends included.
        let best: number | null = null;
        for (const w of cn) {
          for (const t of grid(w)) {
            if (best === null || sign * separation(t) < sign * separation(best)) best = t;
          }
        }
        return best === null ? [] : [{ start: best, end: best }];
      },
      angle: (m: { quantity: string }, et: number) => {
        if (m.quantity !== 'separation') throw new Error('this fake measures separation only');
        return separation(et);
      },
    } as unknown as GeometryFinderProvider;
    return {
      provider,
      cancelled: false,
      progress: null,
      busy: false,
      cancel() {},
      finish() {},
      states: async () => new Float64Array(),
    } as unknown as GeometrySearch;
  };
}

describe('chunkedProvider', () => {
  const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 250 * MB });
  const window = { start: 0, end: 1000 * DAY };
  // A dip below 1000 km that straddles a chunk seam, and a deeper brief one.
  const seam = plan.chunks(window)[1].start;
  const distance = (t: number) => {
    const a = Math.abs(t - seam) < 5 * DAY ? 500 : 5000 + 1000 * Math.sin(t / (7 * DAY));
    const flyby = 3000 + Math.abs(t - 777.25 * DAY) / 60;
    return Math.min(a, flyby);
  };

  it('finds a condition across a seam as one interval, each chunk in its own working set', async () => {
    const scopes: StreamedScope[] = [];
    const run = chunkedProvider(plan, fakeSearch(distance, scopes), window);
    const found = await run.provider.gfdist('A', 'NONE', 'B', '<', 1000, 0, 3600, [window]);
    expect(run.chunks).toBeGreaterThan(1);
    expect(new Set(scopes.map((s) => s.key)).size).toBeGreaterThan(1);
    const across = found.filter((iv) => iv.start < seam && iv.end > seam);
    expect(across).toHaveLength(1);
    expect(across[0].start).toBeCloseTo(seam - 5 * DAY, -4);
    expect(across[0].end).toBeCloseTo(seam + 5 * DAY, -4);
  });

  it('combines a global minimum of distance across chunks by its range, and refuses what it cannot combine', async () => {
    const run = chunkedProvider(plan, fakeSearch(distance, []), window);
    const [abs] = await run.provider.gfdist('A', 'NONE', 'B', 'ABSMIN', 0, 0, 900, [window]);
    expect(abs.start).toBeLessThan(seam + 5 * DAY);
    await expect(run.provider.gfdist('A', 'NONE', 'B', 'ABSMIN', 0, 100, 900, [window])).rejects.toBeInstanceOf(ChunkedSearchUnsupported);
    await expect(run.provider.gfsep('A', 'POINT', '', 'B', 'POINT', '', 'NONE', 'C', 'ABSMAX', 0, 100, 900, [window])).rejects.toBeInstanceOf(ChunkedSearchUnsupported);
  });

  describe('angular separation across working sets', () => {
    // A slow oscillation, a dip below 10° that straddles the seam (deepest just
    // after it), and the window's smallest separation in a later chunk.
    const deepest = 612.5 * DAY;
    const separation = (t: number) => {
      const slow = (40 + 20 * Math.sin(t / (11 * DAY))) * (Math.PI / 180);
      const dip = (2 + Math.abs(t - (seam + DAY)) / DAY) * (Math.PI / 180);
      const late = (1 + Math.abs(t - deepest) / DAY) * (Math.PI / 180);
      return Math.min(slow, dip, late);
    };
    const query = (params: Record<string, unknown>) => ({
      id: 'sep', kind: 'angular-separation', bodies: { observer: 'C', target: 'A', secondary: 'B' },
      window, step: 3600, abcorr: 'NONE', params,
    });
    const eager = () => new EventSearch({ registry: builtinEventKinds(), provider: fakeSearch(distance, [], separation)({ key: 'all', window } as unknown as StreamedScope).provider });
    const streamed = (scopes: StreamedScope[] = []) => {
      const run = chunkedProvider(plan, fakeSearch(distance, scopes, separation), window);
      return { run, search: new EventSearch({ registry: builtinEventKinds(), provider: run.provider }) };
    };

    it('finds the global smallest separation by comparing the measured angle across chunks', async () => {
      const scopes: StreamedScope[] = [];
      const { run, search } = streamed(scopes);
      const result = await search.run(query({ relation: 'ABSMIN' }));
      if (!result.ok) throw new Error(result.fault.message);
      expect(run.chunks).toBeGreaterThan(1);
      expect(new Set(scopes.map((s) => s.key)).size).toBeGreaterThan(1);
      expect(result.events).toHaveLength(1);
      expect(Math.abs((result.events[0] as { et: number }).et - deepest)).toBeLessThan(3600);
      const direct = await eager().run(query({ relation: 'ABSMIN' }));
      expect(result.events).toEqual(direct.ok ? direct.events : null);
    });

    it('annotates a window that crosses a seam with its true minimum, as the eager search does', async () => {
      const { search } = streamed();
      const result = await search.run(query({ relation: '<', angleDeg: 10 }));
      if (!result.ok) throw new Error(result.fault.message);
      const across = result.events.filter((e) => e.temporality === 'interval' && e.start < seam && e.end > seam);
      expect(across).toHaveLength(1);
      const min = across[0].metrics!.find((m) => m.key === 'minSeparation')!;
      expect(min.value).toBeCloseTo(2, 1);
      const direct = await eager().run(query({ relation: '<', angleDeg: 10 }));
      if (!direct.ok) throw new Error(direct.fault.message);
      // Same windows; the same minimum up to this fake's sampling grid, which
      // real GF refines away.
      const spans = (events: typeof result.events) => events.map((e) => (e.temporality === 'interval' ? [e.start, e.end] : e.et));
      expect(spans(result.events)).toEqual(spans(direct.events));
      result.events.forEach((e, i) => {
        const a = e.metrics!.find((m) => m.key === 'minSeparation')!.value;
        const b = direct.events[i].metrics!.find((m) => m.key === 'minSeparation')!.value;
        expect(Math.abs(a - b)).toBeLessThan(0.05);
      });
    });

    it('keeps a confined global extremum inside the confinement, not at a chunk pad beyond it', async () => {
      const { run } = streamed();
      const confined = { start: seam - 3 * DAY, end: seam + 0.5 * DAY };
      const [abs] = await run.provider.gfsep('A', 'POINT', 'J2000', 'B', 'POINT', 'J2000', 'NONE', 'C', 'ABSMIN', 0, 0, 3600, [confined]);
      expect(abs.start).toBeGreaterThanOrEqual(confined.start);
      expect(abs.start).toBeLessThanOrEqual(confined.end);
    });
  });

  it('refuses an attitude-dependent search before opening a position-only scope', async () => {
    const scopes: StreamedScope[] = [];
    const run = chunkedProvider(plan, fakeSearch(distance, scopes), window);
    await expect(run.provider.gfposc('A', 'CASSINI_SC_COORD', 'NONE', 'B', 'RECTANGULAR', 'X',
      'LOCMIN', 0, 0, 900, [window])).rejects.toBeInstanceOf(ChunkedSearchUnsupported);
    expect(scopes).toHaveLength(0);
  });

  it('cancels in-flight result enrichment and never starts queued lookups', async () => {
    const handles: { cancel: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn> }[] = [];
    let resolve!: (value: number) => void;
    const run = chunkedProvider(plan, () => {
      const handle = {
        cancel: vi.fn(), finish: vi.fn(),
        provider: {
          gfdist: () => [{ start: DAY, end: DAY }],
          range: () => new Promise<number>((done) => { resolve = done; }),
          altitude: vi.fn(),
        },
      };
      handles.push(handle);
      return handle as unknown as GeometrySearch;
    }, { start: 0, end: 2 * DAY });
    const [event] = await run.provider.gfdist('A', 'NONE', 'B', 'LOCMIN', 0, 0, 900, [{ start: 0, end: 2 * DAY }]);
    const range = run.provider.range!('A', 'NONE', 'B', event.start);
    const altitude = run.provider.altitude!('A', 'NONE', 'B', event.start);
    const replies = Promise.allSettled([range, altitude]);
    await Promise.resolve();
    run.cancel();
    expect(handles[1].cancel).toHaveBeenCalledOnce();
    resolve(123);
    expect((await replies).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(handles).toHaveLength(2);
    expect(handles[1].finish).toHaveBeenCalledOnce();
  });

  it('reports each local minimum once, including the brief flyby', async () => {
    const run = chunkedProvider(plan, fakeSearch(distance, []), window);
    const mins = await run.provider.gfdist('A', 'NONE', 'B', 'LOCMIN', 0, 0, 900, [window]);
    const times = mins.map((m) => m.start);
    expect(new Set(times).size).toBe(times.length);
    expect(times.some((t) => Math.abs(t - 777.25 * DAY) < 1800)).toBe(true);
  });
});

describe('StreamedProfileSampler', () => {
  /** A worker whose states put B at |r| = distance(t) along x. */
  function sampler(distance: (t: number, target: string) => number, calls: number[][]) {
    const plan = new StreamedAnalysisPlan(manifest(), 'http://x/m.json', { budgetBytes: 10_000 * MB });
    const worker = {
      runScoped: (_scope: unknown, _signal: AbortSignal, run: (search: unknown) => unknown) => run({
        states: async (_t: string, _o: string, ets: readonly number[]) => {
          calls.push([...ets]);
          const out = new Float64Array(ets.length * 6);
          ets.forEach((t, i) => {
            const d = distance(t, _t);
            out.set(Number.isFinite(d) ? [d, 0, 0, 1, 0, 0] : [NaN, NaN, NaN, NaN, NaN, NaN], i * 6);
          });
          return out;
        },
      }),
    };
    return new StreamedProfileSampler(plan, worker as never);
  }
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const bodies = { observer: 'B', target: 'A' };

  it('marks samples pending until computed, gaps as unavailable, and reuses the coarse grid when zooming in', async () => {
    const calls: number[][] = [];
    const s = sampler((t) => (t > 500 * DAY && t < 520 * DAY ? NaN : 10_000), calls);
    const first = s.series('p', 'range', bodies, { start: 0, end: 1000 * DAY }, 100);
    expect(first.pending.every(Boolean)).toBe(true);
    expect(first.progress).toBe(0);
    await settle();
    const done = s.series('p', 'range', bodies, { start: 0, end: 1000 * DAY }, 100);
    expect(done.progress).toBe(1);
    const gapIdx = done.ets.findIndex((t) => t > 500 * DAY && t < 520 * DAY);
    expect(done.values[gapIdx]).toBeNull();
    expect(done.pending[gapIdx]).toBe(false);
    const asked = calls.flat().length;
    // Zoom in 2x: half the new grid is the old grid.
    const zoomed = s.series('p', 'range', bodies, { start: 0, end: 500 * DAY }, 100);
    expect(zoomed.pending.filter((p) => !p).length).toBeGreaterThan(zoomed.ets.length / 3);
    await settle();
    expect(calls.flat().length - asked).toBeLessThan(zoomed.ets.length);
  });

  it.each(['range', 'phase-angle'] as const)('preserves a fine-scale %s gap when zoomed out', async (quantity) => {
    const s = sampler((t, target) => t === 123 && target === (quantity === 'range' ? 'A' : 'SUN') ? NaN : 4000, []);
    s.series('p', quantity, bodies, { start: 120, end: 126 }, 100);
    await settle();
    const window = { start: 0, end: 512 };
    s.series('p', quantity, bodies, window, 4);
    await settle();
    const coarse = s.series('p', quantity, bodies, window, 4);
    const gap = coarse.ets.indexOf(123);
    expect(gap).toBeGreaterThan(0);
    expect(coarse.values[gap]).toBeNull();
    expect(coarse.pending[gap]).toBe(false);
    expect(coarse.failed).toBe(false);
    expect(coarse.progress).toBe(1);
  });

  it('samples a singleton and both exact endpoints of a second-scale viewport', async () => {
    const s = sampler(() => 4000, []);
    const start = 12 * DAY + 0.125;
    const point = { start, end: start };
    s.series('p', 'range', bodies, point, 100);
    await settle();
    expect(s.series('p', 'range', bodies, point, 100).values).toEqual([4000]);
    const window = { start, end: start + 12.5 };
    s.series('p', 'range', bodies, window, 100);
    await settle();
    const done = s.series('p', 'range', bodies, window, 100);
    expect(done.ets[0]).toBe(window.start);
    expect(done.ets.at(-1)).toBe(window.end);
    expect(done.pending.some(Boolean)).toBe(false);
    expect(done.values.every((v) => v === 4000)).toBe(true);
  });

  it('reports a failed load separately from coverage gaps and permits a retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let fail = true;
      const s = sampler(() => {
        if (fail) throw new Error('Kernel download failed');
        return 4000;
      }, []);
      const window = { start: 12 * DAY, end: 12 * DAY + 12 };
      s.series('p', 'range', bodies, window, 10);
      await settle();
      const failed = s.series('p', 'range', bodies, window, 10);
      expect(failed.failed).toBe(true);
      expect(failed.pending.some(Boolean)).toBe(false);
      fail = false;
      s.retry();
      s.series('p', 'range', bodies, window, 10);
      await settle();
      const recovered = s.series('p', 'range', bodies, window, 10);
      expect(recovered.failed).toBe(false);
      expect(recovered.values.every((v) => v === 4000)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('refines around a distance minimum so a brief flyby is drawn at its depth on a wide view', async () => {
    // A flyby happens where the orbits cross: near a broad minimum of the
    // distance, which the grid does see. Hours wide, on a view where one grid
    // step is about twelve days.
    const flyby = (16 * Math.PI * 9 + 3) * DAY;
    const d = (t: number) => Math.min(1e6 + 2e5 * Math.cos(t / (16 * DAY)), 1000 + Math.abs(t - flyby) * 5);
    const s = sampler(d, []);
    const view = { start: 0, end: 1000 * DAY };
    let series = s.series('p', 'range', bodies, view, 100);
    for (let i = 0; i < 6; i++) {
      await settle();
      series = s.series('p', 'range', bodies, view, 100);
    }
    const best = Math.min(...series.values.filter((v): v is number => v != null));
    expect(series.step).toBeGreaterThan(5 * DAY);
    expect(best).toBeLessThan(50_000); // the true minimum is 1000 km; the grid alone sees ~8e5
  });
});
