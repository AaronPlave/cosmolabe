import { describe, it, expect } from 'vitest';
import { KERNEL_WINDOW_PAD_SECONDS } from './geometry-kernels';
import {
  DEFAULT_RESIDENCY_POLICY,
  KernelResidency,
  KERNEL_MANIFEST_SCHEMA,
  parseKernelManifest,
  planResidency,
  reconcileOps,
  residencyWindows,
  type KernelManifest,
  type ManifestKernel,
  type ResidencyPolicy,
} from './kernel-residency';

const DAY = 86_400;

/**
 * A synthetic tour: two baseline kernels, then four mission SPKs chained in
 * time with deliberate one-day overlaps at each seam (as Cassini's
 * reconstructions overlap), and a CK inside the second.
 */
function tour(): KernelManifest {
  const k = (order: number, name: string, residency: ManifestKernel['residency'], coverage?: [number, number][], bytes = 10): ManifestKernel => ({
    order, name, url: name, kind: name.endsWith('.bc') ? 'CK' : name.endsWith('.bsp') ? 'SPK' : 'LSK', residency, coverage, bytes,
  });
  return parseKernelManifest({
    schema: KERNEL_MANIFEST_SCHEMA,
    catalog: 'tour.json',
    kernels: [
      k(0, 'naif.tls', 'baseline'),
      k(1, 'planets.bsp', 'baseline', [[-1e9, 1e9]], 30),
      k(2, 'a.bsp', 'temporal', [[0, 10 * DAY]]),
      k(3, 'b.bsp', 'temporal', [[9 * DAY, 20 * DAY]]),
      k(4, 'c.bsp', 'temporal', [[19 * DAY, 30 * DAY]]),
      k(5, 'd.bsp', 'temporal', [[29 * DAY, 40 * DAY]]),
      k(6, 'b.bc', 'temporal', [[12 * DAY, 13 * DAY], [14 * DAY, 15 * DAY]]),
      k(7, 'local.bsp', 'unindexed'),
    ],
  });
}

const tight: ResidencyPolicy = {
  padSeconds: DAY / 2,
  prefetchWallSeconds: 10,
  minPrefetchSeconds: DAY,
  retainFactor: 2,
  temporalByteBudget: 40,
};

it('requires the same padding geometry searches use', () => {
  expect(DEFAULT_RESIDENCY_POLICY.padSeconds).toBe(KERNEL_WINDOW_PAD_SECONDS);
});

describe('parseKernelManifest', () => {
  it('rejects what would make a loader drop a kernel it needs', () => {
    const base = { schema: KERNEL_MANIFEST_SCHEMA, catalog: 'x' };
    expect(() => parseKernelManifest({ ...base, kernels: [{ order: 1, name: 'a', residency: 'baseline' }] })).toThrow(/order/);
    expect(() => parseKernelManifest({ ...base, kernels: [{ order: 0, name: 'a', residency: 'temporal' }] })).toThrow(/no coverage/);
    expect(() =>
      parseKernelManifest({ ...base, kernels: [{ order: 0, name: 'a', residency: 'temporal', coverage: [[5, 6], [1, 2]] }] }),
    ).toThrow(/ordered/);
    expect(() => parseKernelManifest({ schema: 'other', kernels: [] })).toThrow(/schema/);
  });
});

describe('planResidency', () => {
  it('always holds baseline and unindexed kernels, and nothing temporal far from any coverage', () => {
    const plan = planResidency(tour(), 100 * DAY, 0, new Set(), tight);
    expect(plan.required).toEqual(['naif.tls', 'planets.bsp', 'local.bsp']);
  });

  it('requires every kernel covering the padded epoch, overlaps included, in canonical order', () => {
    const plan = planResidency(tour(), 9.5 * DAY, 0, new Set(), tight);
    expect(plan.required).toEqual(['naif.tls', 'planets.bsp', 'a.bsp', 'b.bsp', 'local.bsp']);
  });

  it('prefetches in the direction of play, scaled by rate', () => {
    const fwd = planResidency(tour(), 5 * DAY, 2 * DAY, new Set(), tight); // 20 days ahead
    expect(fwd.wanted).toContain('c.bsp');
    expect(fwd.wanted).not.toContain('d.bsp'); // beyond 20 days of look-ahead
    const rev = planResidency(tour(), 35 * DAY, -2 * DAY, new Set(), tight);
    expect(rev.wanted).toContain('c.bsp');
    expect(rev.wanted).not.toContain('a.bsp');
  });

  it('never trims required kernels to the budget', () => {
    const plan = planResidency(tour(), 12.5 * DAY, 0, new Set(), { ...tight, temporalByteBudget: 0 });
    expect(plan.required).toEqual(['naif.tls', 'planets.bsp', 'b.bsp', 'b.bc', 'local.bsp']);
    expect(plan.wanted).toEqual(plan.required);
  });

  it('keeps already-resident kernels within the retain window (hysteresis)', () => {
    const w = residencyWindows(15 * DAY, DAY, tight);
    expect(w.retain.start).toBeLessThan(w.prefetch.start);
    const fresh = planResidency(tour(), 15 * DAY, DAY, new Set(), tight);
    const held = planResidency(tour(), 15 * DAY, DAY, new Set(['a.bsp']), { ...tight, minPrefetchSeconds: 20 * DAY });
    expect(fresh.wanted).not.toContain('a.bsp');
    expect(held.wanted).toContain('a.bsp');
  });
});

describe('reconcileOps', () => {
  const order = (n: string) => n.charCodeAt(0);
  it('appends when the new kernel sorts last', () => {
    expect(reconcileOps(['a', 'b'], ['a', 'b', 'c'], order)).toEqual({ unload: [], furnish: ['c'] });
  });
  it('unloads anywhere without refurnishing', () => {
    expect(reconcileOps(['a', 'b', 'c'], ['a', 'c'], order)).toEqual({ unload: ['b'], furnish: [] });
  });
  it('re-furnishes the suffix behind an inserted kernel', () => {
    expect(reconcileOps(['a', 'c', 'd'], ['a', 'b', 'c'], order)).toEqual({ unload: ['d', 'c'], furnish: ['b', 'c'] });
  });
  it('leaves other kinds of kernel alone: they never compete for an answer', () => {
    const kind = (n: string) => (n === 'd' ? 'CK' : 'SPK');
    expect(reconcileOps(['a', 'c', 'd'], ['a', 'b', 'c', 'd'], order, kind)).toEqual({ unload: ['c'], furnish: ['b', 'c'] });
    expect(reconcileOps(['a', 'd'], ['a', 'b', 'c', 'd'], order, kind)).toEqual({ unload: [], furnish: ['b', 'c'] });
  });
});

/** A fake CSPICE pool recording furnish order, with a SPICE-like "later wins" lookup. */
class FakePool {
  loaded: string[] = [];
  furnish(name: string, bytes: Uint8Array) {
    if (this.loaded.includes(name)) throw new Error(`double furnish ${name}`);
    if (bytes[0] !== name.length) throw new Error(`wrong bytes for ${name}`);
    this.loaded.push(name);
  }
  unload(name: string) {
    this.loaded = this.loaded.filter((n) => n !== name);
  }
  /** Which file of a kind answers at `et`: the last loaded whose coverage contains it. */
  answer(m: KernelManifest, et: number, kind: 'SPK' | 'CK'): string | null {
    for (let i = this.loaded.length - 1; i >= 0; i--) {
      const k = m.kernels.find((x) => x.name === this.loaded[i])!;
      if (k.kind === kind && k.coverage?.some(([s, e]) => et >= s && et <= e)) return k.name;
    }
    return null;
  }
}

/** Deterministic PRNG so a failure reproduces. */
function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe('KernelResidency', () => {
  it('answers like the eager pool after arbitrary seeks and out-of-order arrival', async () => {
    const m = tour();
    const eager = new FakePool();
    for (const k of m.kernels) eager.furnish(k.name, new Uint8Array([k.name.length]));

    for (let seed = 1; seed <= 20; seed++) {
      const rand = rng(seed);
      const pool = new FakePool();
      const pending: { resolve: () => void }[] = [];
      const r = new KernelResidency(m, {
        pool,
        policy: { ...tight, temporalByteBudget: 20 + Math.floor(rand() * 40) },
        concurrency: 1 + Math.floor(rand() * 4),
        fetchBytes: (k) => new Promise((resolve) => pending.push({ resolve: () => resolve(new Uint8Array([k.name.length])) })),
      });
      for (let step = 0; step < 60; step++) {
        const epoch = rand() * 45 * DAY - 2 * DAY;
        const rate = [0, DAY, -DAY, 5 * DAY, -5 * DAY][Math.floor(rand() * 5)]!;
        r.update(epoch, rate);
        // Drain fetches in random order, committing at random points.
        for (let guard = 0; guard < 50; guard++) {
          while (pending.length && rand() < 0.7) pending.splice(Math.floor(rand() * pending.length), 1)[0]!.resolve();
          await Promise.resolve();
          await Promise.resolve();
          r.commit();
          // Invariant: always canonical order among kernels of one kind.
          const held = pool.loaded.map((n) => m.kernels.find((k) => k.name === n)!);
          for (const kind of new Set(held.map((k) => k.kind))) {
            const orders = held.filter((k) => k.kind === kind).map((k) => k.order);
            expect(orders).toEqual([...orders].sort((a, b) => a - b));
          }
          expect(held.sort((a, b) => a.order - b.order).map((k) => k.name)).toEqual(r.loaded);
          if (r.readiness(epoch).status === 'ready') break;
        }
        expect(r.readiness(epoch).status).toBe('ready');
        for (const probe of [epoch, epoch - DAY / 4, epoch + DAY / 4]) {
          for (const kind of ['SPK', 'CK'] as const) expect(pool.answer(m, probe, kind)).toBe(eager.answer(m, probe, kind));
        }
      }
      r.dispose();
    }
  });

  it('distinguishes failed from pending, and never reports a failed epoch ready', async () => {
    const m = tour();
    const pool = new FakePool();
    const r = new KernelResidency(m, {
      pool,
      policy: tight,
      fetchBytes: async (k) => {
        if (k.name === 'b.bsp') throw new Error('offline');
        return new Uint8Array([k.name.length]);
      },
    });
    // Nothing asked for yet: pending, but not requested (not "loading").
    expect(r.readiness(15 * DAY)).toMatchObject({ status: 'pending', requested: false });
    r.update(15 * DAY, 0);
    expect(r.readiness(15 * DAY)).toMatchObject({ status: 'pending', requested: true });
    for (let i = 0; i < 10; i++) {
      await new Promise((res) => setTimeout(res, 0));
      r.commit();
    }
    expect(r.readiness(15 * DAY)).toEqual({ status: 'failed', failed: ['b.bsp'] });
    expect(r.state('b.bsp')).toBe('failed');
    expect(r.coveringAt(15 * DAY)).toEqual(['b.bsp', 'b.bc']);
    expect(r.coveringAt(100 * DAY)).toEqual([]);
  });

  it('cancels fetches for kernels a seek made unwanted', async () => {
    const m = tour();
    const aborted: string[] = [];
    const r = new KernelResidency(m, {
      pool: new FakePool(),
      policy: tight,
      fetchBytes: (k, signal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.push(k.name); reject(new Error('aborted')); })),
    });
    r.update(5 * DAY, 0);
    r.update(35 * DAY, 0);
    expect(aborted).toContain('a.bsp');
    expect(r.state('a.bsp')).toBe('absent');
    r.dispose();
  });
});

describe('trail span (spkSpan)', () => {
  it('loads trail SPKs within the optional budget without gating the epoch or widening attitude', () => {
    // b.bc covers days 12-15. At day 25 with a 15-day trail, a.bsp-less tail
    // back to day 10 needs b.bsp (and c.bsp at the epoch), but never the CK.
    const policy: ResidencyPolicy = { ...tight, temporalByteBudget: Infinity, spkSpan: () => [15 * DAY, 0] };
    const plan = planResidency(tour(), 25 * DAY, 0, new Set(), policy);
    expect(plan.wanted).toEqual(['naif.tls', 'planets.bsp', 'a.bsp', 'b.bsp', 'c.bsp', 'local.bsp']);
    const noBudget = planResidency(tour(), 25 * DAY, 0, new Set(), { ...policy, temporalByteBudget: 0 });
    expect(noBudget.wanted).toEqual(noBudget.required);
    const plain = planResidency(tour(), 25 * DAY, 0, new Set(), { ...tight, temporalByteBudget: 0 });
    expect(plain.required).toEqual(['naif.tls', 'planets.bsp', 'c.bsp', 'local.bsp']);
    expect(plan.required).toEqual(plain.required);
  });
});
