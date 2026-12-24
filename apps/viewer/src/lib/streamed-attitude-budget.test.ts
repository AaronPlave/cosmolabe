/**
 * Attitude-scoped working sets stay within the analysis budget (#471 review):
 * a site frame's CKs are known before rotations are partitioned, so each
 * profile and search working set is budgeted as actually furnished, and a
 * chunk no split can bring under budget is refused with the reason.
 */
import { describe, expect, it } from 'vitest';
import type { GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, type StreamedScope } from './streamed-analysis';
import { StreamedProfileSampler } from './streamed-profiles';
import { streamedSiteSource } from './streamed-site-analysis';

const DAY = 86_400;
const MB = 2 ** 20;

/** Ten 10-day SPKs of 20 MB and ten overlapping 30-day CKs of 60 MB for structure -82000. */
function plan(budgetMB: number, bigCk = false, bigSpk = false) {
  const kernels: ManifestKernel[] = [{ order: 0, name: 'naif.tls', url: 'naif.tls', kind: 'LSK', residency: 'baseline', bytes: 1 }];
  for (let i = 0; i < 10; i++) kernels.push({ order: kernels.length, name: `s${i}.bsp`, url: `s${i}.bsp`, kind: 'SPK', residency: 'temporal', bytes: (bigSpk && i === 4 ? 900 : 20) * MB, coverage: [[i * 10 * DAY, (i + 1) * 10 * DAY]] });
  for (let i = 0; i < 10; i++) kernels.push({ order: kernels.length, name: `a${i}.bc`, url: `a${i}.bc`, kind: 'CK', residency: 'temporal', bytes: (bigCk && i === 4 ? 900 : 60) * MB, coverage: [[i * 10 * DAY, i * 10 * DAY + 30 * DAY]], structures: [-82000] });
  return new StreamedAnalysisPlan(parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels }), 'http://x/m.json', { budgetBytes: budgetMB * MB, pad: 0 });
}
const attitude = { structures: [-82000] };
const window = { start: 0, end: 100 * DAY };

/** A worker that records every scope it is asked to furnish. */
function recorder(scopes: StreamedScope[]) {
  const search = (scope: StreamedScope) => {
    scopes.push(scope);
    return {
      states: async (_t: string, _o: string, ets: readonly number[]) => new Float64Array(ets.length * 6).fill(1),
      rotations: async (_f: string, _t: string, ets: readonly number[]) => Float64Array.from(ets.flatMap(() => [1, 0, 0, 0, 1, 0, 0, 0, 1])),
      finish() {}, cancel() {},
    } as unknown as GeometrySearch;
  };
  return { search, runScoped: async (scope: StreamedScope, _s: AbortSignal, f: (s: GeometrySearch) => Promise<unknown>) => f(search(scope)) };
}

describe('attitude-scoped working sets', () => {
  it('fits the SPK-only plan but not the attitude-expanded one: this is the case to get right', () => {
    const p = plan(300);
    expect(p.chunks(window).length).toBeLessThan(p.chunks(window, attitude).length);
    const coarse = p.chunks(window)[0];
    expect(p.temporalBytes(coarse, attitude)).toBeGreaterThan(p.budgetBytes);
  });

  it('samples a site profile with every working set within budget, CKs included', async () => {
    const p = plan(300);
    const scopes: StreamedScope[] = [];
    const sampler = new StreamedProfileSampler(p, recorder(scopes) as never);
    const site = { rotationFrame: 'SC_TOPO', attitude: Promise.resolve(attitude), value: () => 1 };
    const read = () => sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, window, 400, site);
    let s = read();
    for (let i = 0; i < 200 && s.progress < 1; i++) { await new Promise((r) => setTimeout(r, 0)); s = read(); }
    expect(s.progress).toBe(1);
    expect(s.unavailable).toBeUndefined();
    const withCk = scopes.filter((x) => x.attitude);
    expect(withCk.length).toBeGreaterThan(0);
    for (const x of scopes) expect(p.temporalBytes(x.window, x.attitude)).toBeLessThanOrEqual(p.budgetBytes);
  });

  it('reads search samples with exactly the scope each chunk was budgeted for', async () => {
    const p = plan(300);
    const scopes: StreamedScope[] = [];
    const src = streamedSiteSource(p, recorder(scopes).search, window, (n) => n.toUpperCase(), Promise.resolve(attitude));
    const ets = Array.from({ length: 101 }, (_, i) => i * DAY);
    await src.source.positions('Cassini', 'Titan', ets);
    await src.source.rotations('SC_TOPO', ets);
    expect(scopes.length).toBeGreaterThan(1);
    for (const x of scopes) expect(p.temporalBytes(x.window, x.attitude)).toBeLessThanOrEqual(p.budgetBytes);
  });

  it('refuses, with the reason, a stretch whose single kernel exceeds the budget', async () => {
    const p = plan(300, true);
    const scopes: StreamedScope[] = [];
    const src = streamedSiteSource(p, recorder(scopes).search, window, (n) => n.toUpperCase(), Promise.resolve(attitude));
    await expect(src.source.rotations('SC_TOPO', [45 * DAY])).rejects.toThrow(/need \d+ MB at once, more than the 300 MB analysis budget/);
    const sampler = new StreamedProfileSampler(p, recorder([]) as never);
    const site = { rotationFrame: 'SC_TOPO', attitude: Promise.resolve(attitude), value: () => 1 };
    let s = sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, window, 400, site);
    for (let i = 0; i < 200 && s.progress < 1 && !s.unavailable; i++) { await new Promise((r) => setTimeout(r, 0)); s = sampler.series('row', 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, window, 400, site); }
    expect(s.unavailable).toMatch(/analysis budget/);
  });

  const settle = async (read: () => ReturnType<StreamedProfileSampler['series']>) => {
    let s = read();
    for (let i = 0; i < 200 && s.progress < 1; i++) { await new Promise((r) => setTimeout(r, 0)); s = read(); }
    return s;
  };

  it('keeps a budget refusal stable across renders, poisons no shared store, and samples a narrower window that fits', async () => {
    const p = plan(300, true);
    const sampler = new StreamedProfileSampler(p, recorder([]) as never);
    const site = { rotationFrame: 'SC_TOPO', attitude: Promise.resolve(attitude), value: () => 1 };
    const read = (owner: string, w: { start: number; end: number }) => sampler.series(owner, 'site-elevation', { observer: 'TITAN', target: 'CASSINI' }, w, 400, site);
    const wide = await settle(() => read('row', window));
    expect(wide.progress).toBe(1);
    for (let i = 0; i < 3; i++) {
      const again = read('row', window);
      expect(again.unavailable).toMatch(/analysis budget/);
      expect(again.unavailableKind).toBe('budget');
      expect(again.failed).toBe(false);
    }
    // The refused stretch is absent, not still computing; the rest is sampled.
    const inBig = wide.ets.map((t, i) => [t, i] as const).filter(([t]) => t > 42 * DAY && t < 68 * DAY);
    expect(inBig.length).toBeGreaterThan(0);
    for (const [, i] of inBig) { expect(wide.values[i]).toBeNull(); expect(wide.pending[i]).toBe(false); }
    expect(wide.values.some((v) => v !== null)).toBe(true);
    // Zoomed to a stretch the big CK does not reach: it fits, so it samples.
    const narrow = await settle(() => read('row', { start: 0, end: 25 * DAY }));
    expect(narrow.unavailable).toBeUndefined();
    expect(narrow.failed).toBe(false);
    expect(narrow.values.every((v) => v !== null)).toBe(true);
    // Another row on the same stores is not treated as failed.
    const other = await settle(() => read('other', { start: 0, end: 25 * DAY }));
    expect(other.failed).toBe(false);
    expect(other.values.every((v) => v !== null)).toBe(true);
  });

  it('does the same for an ordinary streamed range profile whose SPK is over budget', async () => {
    const p = plan(300, false, true);
    const sampler = new StreamedProfileSampler(p, recorder([]) as never);
    const read = (w: { start: number; end: number }) => sampler.series('row', 'range', { observer: 'TITAN', target: 'CASSINI' }, w, 400);
    const wide = await settle(() => read(window));
    expect(wide.unavailable).toMatch(/analysis budget/);
    expect(read(window).unavailable).toMatch(/analysis budget/);
    expect(read(window).failed).toBe(false);
    const narrow = await settle(() => read({ start: 0, end: 35 * DAY }));
    expect(narrow.unavailable).toBeUndefined();
    expect(narrow.values.every((v) => v !== null)).toBe(true);
  });
});
