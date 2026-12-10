/**
 * Dynamic kernel residency against the real Cassini tour, in real CSPICE (#440).
 *
 * The unit tests pin the planner and the reorder logic over a fake pool. What
 * they cannot show is that a bounded pool driven through arbitrary seeks, with
 * fetches completing in arbitrary order, answers *bit for bit* what the eager
 * instance answers -- through SPICE's own segment priority, center chaining,
 * light time, CK frames and instrument frames, at the epochs where that is
 * hardest: file seams where reconstructions overlap, coverage endpoints, and
 * CK interpolation gaps. That is what this checks.
 *
 * Cassini's own overlapping reconstructions turn out to carry identical data
 * where they overlap, so on the real files alone a wrong furnish order would go
 * unseen. Two synthetic Cassini SPKs, written by CSPICE from the real
 * trajectory but displaced by 5000 km, are therefore spliced into the catalog
 * order: one *before* the reconstruction it overlaps (so the reconstruction
 * must win) and one *after* everything (so it must win). An order bug in either
 * direction changes Cassini's position by 5000 km at those epochs.
 *
 * Needs the Cassini kernels (scripts/fetch-cassini-kernels.sh) and a built
 * cspice-wasm (npm run build); skipped without them, as CI has neither.
 */
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';

const root = fileURLToPath(new URL('../apps/viewer/test-catalogs/', import.meta.url));
const catalog = `${root}cassini-soi.json`;
const probe = `${root}kernels/cassini/050825R_SCPSE_05186_05205.bsp.gz`;
const built = existsSync(fileURLToPath(new URL('../packages/cspice-wasm/dist/index.js', import.meta.url)));
const available = built && existsSync(probe);

const QUERIES = [
  (s, et) => s.spkpos('CASSINI', et, 'J2000', 'NONE', 'SATURN').position,
  (s, et) => s.spkpos('TITAN', et, 'J2000', 'LT+S', 'CASSINI').position,
  (s, et) => s.spkpos('SATURN', et, 'J2000', 'LT+S', 'EARTH').position,
  (s, et) => s.spkpos('PHOEBE', et, 'IAU_SATURN', 'CN+S', 'CASSINI').position,
  (s, et) => s.pxform('CASSINI_SC_COORD', 'J2000', et),
  (s, et) => s.pxform('CASSINI_ISS_NAC', 'IAU_TITAN', et),
];

/** A query's outcome, errors included: "no data" must match "no data". */
function answer(s, q, et) {
  try {
    return { ok: q(s, et) };
  } catch (err) {
    return { err: String(err.message ?? err).replace(/\s+/g, ' ') };
  }
}

function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe.skipIf(!available)('kernel residency on the Cassini tour (real CSPICE)', () => {
  let manifest;
  let syntheticWindows;
  let bytes;
  let eager;
  let createSpiceBindings;
  let KernelResidency;

  beforeAll(async () => {
    ({ createSpiceBindings } = await import('cspice-wasm'));
    ({ KernelResidency } = await import('../apps/viewer/src/lib/kernel-residency.ts'));
    const { buildManifest } = await import('./build-kernel-manifest.mjs');
    const real = await buildManifest(catalog);
    bytes = new Map(
      real.kernels.map((k) => {
        const b = readFileSync(`${root}${k.url}`);
        return [k.name, new Uint8Array(k.url.endsWith('.gz') ? gunzipSync(b) : b)];
      }),
    );
    // Synthetic conflicting reconstructions, from the real trajectory.
    const gen = await createSpiceBindings();
    for (const k of real.kernels) gen.furnsh(k.name, bytes.get(k.name));
    const conflict = (name, from, to) => {
      const t0 = gen.str2et(from);
      const t1 = gen.str2et(to);
      const n = 200;
      const et = new Float64Array(n);
      const states = new Float64Array(6 * n);
      for (let i = 0; i < n; i++) {
        et[i] = t0 + ((t1 - t0) * i) / (n - 1);
        const s = gen.spkezr('CASSINI', et[i], 'J2000', 'NONE', 'SATURN BARYCENTER');
        const { position: p, velocity: v } = s;
        states.set([p.x + 5000, p.y, p.z, v.x, v.y, v.z], 6 * i);
      }
      gen.writeSpkType13(name, -82, 6, 'J2000', name, 7, et, states);
      bytes.set(name, gen.readKernelBytes(name).slice());
      return { name, url: name, kind: 'SPK', residency: 'temporal', bytes: bytes.get(name).byteLength, coverage: [[t0, t1]] };
    };
    const before = conflict('conflict-before.bsp', '2004-08-01', '2004-08-11');
    const after = conflict('conflict-after.bsp', '2004-08-20', '2004-08-25');
    const list = [...real.kernels];
    list.splice(list.findIndex((k) => k.name.startsWith('041219R')), 0, before);
    list.push(after);
    manifest = { ...real, kernels: list.map((k, order) => ({ ...k, order })) };
    syntheticWindows = [before.coverage[0], after.coverage[0]];
    eager = await createSpiceBindings();
    for (const k of manifest.kernels) eager.furnsh(k.name, bytes.get(k.name));
  }, 60_000);

  /** Epochs where precedence and coverage decide the answer. */
  function hardEpochs() {
    const out = [];
    for (const k of manifest.kernels) {
      if (k.residency !== 'temporal') continue;
      for (const [s, e] of k.coverage) out.push(s, e, s + 1, e - 1, s - 1, e + 1);
      for (const c of k.ck ?? []) for (const [s, e] of c.windows.slice(0, 20)) out.push(e + 0.5, s - 0.5);
    }
    // Seams where consecutive reconstructions overlap: the later file must win.
    const spks = manifest.kernels.filter((k) => k.residency === 'temporal' && k.kind === 'SPK');
    for (let i = 1; i < spks.length; i++) {
      const prevEnd = spks[i - 1].coverage.at(-1)[1];
      const start = spks[i].coverage[0][0];
      if (start < prevEnd) out.push((start + prevEnd) / 2);
    }
    return out;
  }

  it('furnish order is observable: the synthetic conflicts change the answer', async () => {
    const reversed = await createSpiceBindings();
    const order = [...manifest.kernels];
    const a = order.findIndex((k) => k.name === 'conflict-before.bsp');
    [order[a], order[a + 1]] = [order[a + 1], order[a]];
    for (const k of order) reversed.furnsh(k.name, bytes.get(k.name));
    const et = (syntheticWindows[0][0] + syntheticWindows[0][1]) / 2;
    const q = QUERIES[0];
    const [p, r] = [q(reversed, et), q(eager, et)];
    expect(Math.hypot(p.x - r.x, p.y - r.y, p.z - r.z)).toBeCloseTo(5000, 0);
  });

  it('answers exactly as the eager instance after random seeks and out-of-order fetches', async () => {
    const rand = rng(440);
    const pool = await createSpiceBindings();
    const pending = [];
    // Half the reorders re-furnish from bytes read back out of the pool, half
    // from a fresh fetch: both paths must keep the order.
    let readBack = 0;
    const r = new KernelResidency(manifest, {
      pool: {
        furnish: (n, b) => pool.furnsh(n, b),
        unload: (n) => pool.unload(n),
        bytesOf: (n) => {
          if (rand() < 0.5) throw new Error('not this time');
          readBack++;
          return pool.readKernelBytes(n);
        },
      },
      policy: {
        padSeconds: 86_400,
        prefetchWallSeconds: 30,
        minPrefetchSeconds: 2 * 86_400,
        retainFactor: 2,
        temporalByteBudget: 48 * 1024 * 1024,
      },
      concurrency: 4,
      fetchBytes: (k) => new Promise((resolve) => pending.push(() => resolve(bytes.get(k.name)))),
    });

    const tourStart = manifest.kernels.find((k) => k.name.startsWith('040909R')).coverage[0][0];
    const tourEnd = manifest.kernels.find((k) => k.name.startsWith('050825R')).coverage.at(-1)[1];
    const hard = hardEpochs();
    for (const [s0, e0] of syntheticWindows) for (let i = 0; i < 20; i++) hard.push(s0 + ((e0 - s0) * i) / 19);
    const seeks = [];
    for (let i = 0; i < 120; i++) {
      seeks.push(rand() < 0.5 ? hard[Math.floor(rand() * hard.length)] : tourStart + rand() * (tourEnd - tourStart));
    }

    let compared = 0;
    let valued = 0;
    let attitude = 0;
    let peakTemporal = 0;
    for (const epoch of seeks) {
      const rate = [0, 3600, -3600, 86_400, -86_400][Math.floor(rand() * 5)];
      r.update(epoch, rate);
      for (let guard = 0; r.readiness(epoch).status !== 'ready'; guard++) {
        expect(guard).toBeLessThan(200);
        while (pending.length && rand() < 0.6) pending.splice(Math.floor(rand() * pending.length), 1)[0]();
        await new Promise((res) => setImmediate(res));
        r.commit();
      }
      peakTemporal = Math.max(peakTemporal, r.residentTemporalBytes);
      for (const et of [epoch, epoch - 600, epoch + 600]) {
        for (const q of QUERIES) {
          const expected = answer(eager, q, et);
          expect(answer(pool, q, et)).toEqual(expected);
          compared++;
          if (expected.ok) valued++;
          if (expected.ok && QUERIES.indexOf(q) >= 4) attitude++;
        }
      }
    }
    r.dispose();
    expect(compared).toBe(120 * 3 * QUERIES.length);
    expect(readBack).toBeGreaterThan(0);
    // Real geometry, not just matching "no data" errors: four of six queries are
    // ephemeris and almost always answer; CK coverage is sparse, but the hard
    // epochs put enough probes inside it that attitude is compared too.
    expect(valued / compared).toBeGreaterThan(0.5);
    expect(attitude).toBeGreaterThan(50);
    // Bounded: the 38 MB cruise file plus neighbours, never the 154 MB whole.
    expect(peakTemporal).toBeLessThan(110 * 1024 * 1024);
  }, 120_000);

  it('a not-yet-resident reconstruction is pending, never silently a lower-priority answer', async () => {
    const pool = await createSpiceBindings();
    const r = new KernelResidency(manifest, {
      pool: { furnish: (n, b) => pool.furnsh(n, b), unload: (n) => pool.unload(n) },
      fetchBytes: (k) => (k.residency === 'temporal' ? new Promise(() => {}) : Promise.resolve(bytes.get(k.name))),
    });
    // Mid-cruise: de440s alone *can* place Saturn, but not Cassini.
    const et = eager.str2et('2003-06-01T00:00:00');
    r.update(et, 0);
    for (let i = 0; i < 5; i++) {
      await new Promise((res) => setImmediate(res));
      r.commit();
    }
    expect(r.readiness(et)).toMatchObject({ status: 'pending', missing: ['040909R_SCPSE_01066_04199.bsp'] });
    expect(r.coveringAt(et)).toEqual(['040909R_SCPSE_01066_04199.bsp']);
    r.dispose();
  });
});
