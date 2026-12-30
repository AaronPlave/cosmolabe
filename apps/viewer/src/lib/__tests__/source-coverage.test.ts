import { describe, it, expect } from 'vitest';
import type { CoverageInventory, Universe } from '@cosmolabe/core';
import { STATE_LABELS, channelBands, toPixels, bandIndexAt, bandText, primaryText, exactText, bandDetail, detailLines, exactAt, CoverageCache, ExactCache, bandAt } from '../source-coverage';

const inv = (spans: CoverageInventory['spans'], basis: CoverageInventory['basis'] = 'complete'): CoverageInventory => ({ basis, revision: 'r', spans });

describe('channelBands', () => {
  it('reads spans in the window and leaves the rest as gaps, with no state evaluated', () => {
    const b = channelBands(inv([
      { start: 0, end: 100, state: 'usable', classification: 'reconstructed' },
      { start: 102, end: 104, state: 'usable', classification: 'planned' },
      { start: 200, end: 300, state: 'not-loaded' },
    ]), 50, 250);
    expect(b.map(x => [x.start, x.end, x.state, !!x.notMeasured])).toEqual([
      [50, 100, 'usable', false], [100, 102, 'gap', false], [102, 104, 'usable', true], [104, 200, 'gap', false], [200, 250, 'not-loaded', false],
    ]);
  });

  it('never calls a model without coverage held or a gap: undetermined and continuous are unknown', () => {
    expect(channelBands(inv([], 'undetermined'), 0, 10).map(b => b.state)).toEqual(['undetermined']);
    expect(channelBands(inv([], 'continuous'), 0, 10).map(b => b.state)).toEqual(['undetermined']);
  });

  it('reads declared trajectory bounds as declared, not held', () => {
    expect(channelBands(inv([{ start: 0, end: 10, state: 'usable' }], 'bounds'), 0, 10).map(b => b.state)).toEqual(['declared']);
  });

  it('leaves time outside a declared (incomplete) inventory unknown, and a complete one a gap', () => {
    const b = channelBands(inv([{ start: 0, end: 10, state: 'usable' }], 'declared'), 0, 40, { streaming: true });
    expect(b.map(x => [x.start, x.end, x.state])).toEqual([[0, 10, 'usable'], [10, 40, 'undetermined']]);
    const c = channelBands(inv([{ start: 0, end: 10, state: 'usable' }], 'complete'), 0, 40);
    expect(c.map(x => [x.start, x.end, x.state])).toEqual([[0, 10, 'usable'], [10, 40, 'gap']]);
  });

  it('clips to the body\'s existence and checks the centre active in each span', () => {
    const centres: Record<string, CoverageInventory> = {
      Sun: inv([{ start: -1e9, end: 1e9, state: 'usable' }], 'complete'),
      Saturn: inv([{ start: 12, end: 100, state: 'usable' }], 'complete'),
    };
    const ctx = { streaming: false, existence: { end: 30 }, center: 'Saturn', inventoryOf: (n: string) => centres[n] ?? null };
    // Cruise relative to the Sun (always loaded), then Saturn (loaded from 12).
    const own = inv([{ start: 0, end: 10, state: 'usable', center: 'Sun' }, { start: 10, end: 20, state: 'usable', center: 'Saturn' }], 'complete');
    const b = channelBands(own, 0, 40, ctx);
    // Saturn has no data before 12: a dependency, naming Saturn's own state (no data, its index is complete).
    expect(b.map(x => [x.start, x.end, x.state])).toEqual([[0, 10, 'usable'], [10, 12, 'dependency'], [12, 20, 'usable'], [20, 30, 'gap'], [30, 40, 'gap']]);
    expect(b[1]).toMatchObject({ centerState: 'gap' });
    expect(b[1]!.message).toContain('Saturn, has no data');
    expect(exactAt(own, 5, ctx)?.state).toBe('usable');
    expect(exactAt(own, 11, ctx)?.state).toBe('dependency');
    expect(exactAt(own, 35, ctx)?.state).toBe('gap');
  });

  it('maps failed and stale to one problem state', () => {
    const b = channelBands(inv([{ start: 0, end: 5, state: 'failed', message: 'HTTP 500' }, { start: 5, end: 9, state: 'stale' }]), 0, 9);
    expect(b.map(x => x.state)).toEqual(['problem', 'problem']);
  });
});

describe('toPixels', () => {
  it('folds a sliver into its long neighbour without marking the whole band (#344 Dec 30)', () => {
    const bands = channelBands(inv([
      { start: 0, end: 600, state: 'usable' },
      { start: 600, end: 602, state: 'gap' },
      { start: 602, end: 1000, state: 'usable' },
    ]), 0, 1000);
    const px = toPixels(bands, 0, 1000, 100);
    expect(px.every(b => !b.merged || b.end - b.start <= 20)).toBe(true);
  });
  it('merges runs narrower than a pixel, keeping the most important state', () => {
    // 1000 s over 100 px: 10 s a pixel.
    const bands = channelBands(inv([
      { start: 0, end: 400, state: 'usable' },
      { start: 401, end: 403, state: 'usable' }, { start: 404, end: 406, state: 'usable' },
      { start: 500, end: 1000, state: 'usable' },
    ]), 0, 1000);
    const px = toPixels(bands, 0, 1000, 100);
    const merged = px.filter(b => b.merged);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.state).toBe('gap');
    expect(px.length).toBeLessThan(bands.length);
  });

  it('folds a lone sub-pixel loaded span into the not-loaded files around it, but keeps a lone failure', () => {
    // 30 days over 900 px: about 48 min a pixel; a 4 s loaded span is no tick.
    const day = 86400, w = 30 * day;
    const bands = channelBands(inv([
      { start: 0, end: 10 * day, state: 'not-loaded' },
      { start: 10 * day, end: 10 * day + 4, state: 'usable' },
      { start: 10 * day + 4, end: w, state: 'not-loaded' },
    ]), 0, w);
    const px = toPixels(bands, 0, w, 900);
    expect(px.some(b => b.state === 'usable')).toBe(false);
    expect(px.every(b => b.end - b.start >= w / 900)).toBe(true);
    // A 4 s failure inside loaded data still shows.
    const failed = toPixels(channelBands(inv([
      { start: 0, end: 10 * day, state: 'usable' },
      { start: 10 * day, end: 10 * day + 4, state: 'failed' },
      { start: 10 * day + 4, end: w, state: 'usable' },
    ]), 0, w), 0, w, 900);
    expect(failed.some(b => b.state === 'problem')).toBe(true);
  });

  it('never merges away the band under the playhead, so the row agrees with its readout', () => {
    // LRO at Mission range: a loaded 10-day CK in years of not-loaded files,
    // under 1.5 px, with the playhead inside it.
    const day = 86400, w = 9000 * day, at = 3004 * day;
    const bands = channelBands(inv([
      { start: 0, end: 2990 * day, state: 'not-loaded' },
      { start: 2990 * day, end: 3000 * day, state: 'not-loaded' },
      { start: 3000 * day, end: 3008 * day, state: 'usable' },
      { start: 3008 * day, end: 3009 * day, state: 'not-loaded' },
      { start: 3009 * day, end: w, state: 'not-loaded' },
    ]), 0, w);
    const pin = bandIndexAt(bands, at);
    expect(bands[pin!]!.state).toBe('usable');
    const px = toPixels(bands, 0, w, 900, pin);
    const here = px.find(b => b.start <= at && at <= b.end);
    expect(here?.state).toBe('usable');
    expect(here?.merged).toBeFalsy();
    // Without the playhead there, it folds away as before.
    expect(toPixels(bands, 0, w, 900).find(b => b.start <= at && at <= b.end)?.state).not.toBe('usable');
    expect(bandIndexAt(bands, -1)).toBeUndefined();
  });
});

describe('readouts', () => {
  it('reads the exact answer in plain words, and the inventory as context', () => {
    expect(bandText({ start: 0, end: 1, state: 'usable', classification: 'reconstructed' })).toBe('Loaded · reconstructed');
    expect(bandText({ start: 0, end: 1, state: 'undetermined' })).toBe('Coverage unknown');
    expect(bandDetail({ start: 0, end: 1, state: 'usable' }, 'attitude')).toMatch(/source not specified/);
    const ok = { available: true };
    expect(primaryText(ok, { available: false, reason: 'gap' })).toBe('Position only');
    expect(primaryText(ok, ok)).toBe('Position + attitude');
    expect(primaryText(ok, undefined)).toBe('Position · no attitude model');
    expect(primaryText({ available: false, reason: 'pending' }, null)).toBe('Loading');
    // Nothing asked for: not loaded, never "loading".
    expect(primaryText({ available: false, reason: 'not-loaded' }, null)).toBe('Not loaded');
    expect(exactText({ available: false, reason: 'load-failed' })).toBe('Load failed');
    expect(primaryText(null, null)).toBe('Coverage unknown');
    expect(exactText({ available: false, reason: 'dependency' })).toBe('Centre missing');
    // A dependency names the body that fails and its own state.
    expect(exactText({ available: false, reason: 'dependency', dependency: { body: 'Saturn', answer: { available: false, reason: 'not-loaded' } } }))
      .toBe('Centre missing: Saturn not loaded');
    // An attitude shown only in a fallback frame says so, never a bare "Loaded".
    expect(exactText({ available: true, fallbackFrame: 'J2000' })).toBe('Fallback frame J2000');
    expect(exactText(ok, { start: 0, end: 1, state: 'analytic' })).toBe('Analytic, always available');
    // Statements about the scene come only from the exact answer.
    const lines = detailLines(ok, undefined, { start: 0, end: 1, state: 'undetermined' }, undefined).join(' ');
    expect(lines).toMatch(/Position: Evaluates here, coverage not declared/);
    expect(lines).toMatch(/no attitude model/);
    expect(lines).not.toMatch(/not placed/);
    expect(bandAt([{ start: 0, end: 5, state: 'gap' }], 3)?.state).toBe('gap');
  });

  it('answers exactly at any time, independent of the window and of merged pixels', () => {
    const i = inv([{ start: 0, end: 400, state: 'usable' }, { start: 401, end: 403, state: 'failed' }, { start: 403, end: 1000, state: 'usable', classification: 'planned' }]);
    expect(exactAt(i, 402, { streaming: false })?.state).toBe('problem');
    expect(exactAt(i, 400.5, { streaming: false })?.state).toBe('gap');
    // A shared endpoint belongs to the span that starts there.
    expect(exactAt(i, 403, { streaming: false })?.classification).toBe('planned');
    // The last span's end is still inside it.
    expect(exactAt(i, 1000, { streaming: false })?.state).toBe('usable');
    expect(exactAt(i, 5000, { streaming: false })?.state).toBe('gap');
  });
});

describe('CoverageCache', () => {
  it('reads an entity\'s inventory once per revision, however many rows or frames ask', () => {
    let calls = 0;
    const u = { coverageInventory: () => { calls++; return { position: inv([]) }; } } as unknown as Universe;
    const cache = new CoverageCache();
    for (let i = 0; i < 50; i++) cache.get(u, 'Cassini', 'k1|m1');
    expect(calls).toBe(1);
    cache.get(u, 'Cassini', 'k2|m1');
    expect(calls).toBe(2);
  });
});

describe('analytic models and shared exact reads', () => {
  it('draws an analytic model as always available, not as unknown coverage', () => {
    const inv: CoverageInventory = { basis: 'analytic', revision: 'analytic', spans: [] };
    const bands = channelBands(inv, 0, 100, { streaming: true });
    expect(bands.map(b => [b.start, b.end, b.state])).toEqual([[0, 100, 'analytic']]);
    expect(exactAt(inv, 50, { streaming: true })?.state).toBe('analytic');
    // An unknown model stays unknown.
    expect(channelBands({ basis: 'continuous', revision: 'c', spans: [] }, 0, 100)[0]!.state).toBe('undetermined');
  });
  it('reads the exact answer once per body, time and revision, shared by every row', () => {
    let reads = 0;
    const u = { stateAvailability: () => { reads++; return { position: { available: true }, attitude: { available: false, reason: 'not-loaded' } }; } } as unknown as Universe;
    const cache = new ExactCache();
    const a = cache.get(u, 'Cassini', 100, 'r1');
    expect(cache.get(u, 'Cassini', 100, 'r1')).toBe(a);
    expect(reads).toBe(1);
    cache.get(u, 'Cassini', 100.5, 'r1');
    cache.get(u, 'Cassini', 100, 'r2');
    expect(reads).toBe(3);
    expect(a?.attitude).toMatchObject({ available: false, reason: 'not-loaded' });
  });
});

describe('states the browser pass could not reach (#344)', () => {
  it('names a declared range "Expected coverage"', () => {
    const b = channelBands(inv([{ start: 0, end: 10, state: 'usable' }], 'bounds'), 0, 10);
    expect(b.map(x => x.state)).toEqual(['declared']);
    expect(bandText(b[0]!)).toBe('Expected coverage');
    expect(STATE_LABELS.declared).toBe('Expected coverage');
  });

  it('says where the scene shows a fallback frame, on the band and the readout', () => {
    const withRest: CoverageInventory = { ...inv([{ start: 0, end: 10, state: 'usable' }], 'complete'), fallbackFrame: 'J2000' };
    const b = channelBands(withRest, 0, 20);
    expect(b.map(x => x.state)).toEqual(['usable', 'gap']);
    expect(b[1]!.message).toMatch(/fallback frame J2000/);
    expect(exactAt(withRest, 15, { streaming: false })?.message).toMatch(/fallback frame J2000/);
    expect(exactText({ available: true, fallbackFrame: 'J2000' })).toBe('Fallback frame J2000');
  });

  it('names a missing centre and its own state', () => {
    const centres: Record<string, CoverageInventory> = { Saturn: inv([{ start: 0, end: 50, state: 'not-loaded' }, { start: 50, end: 100, state: 'usable' }], 'declared') };
    const ctx = { streaming: true, center: 'Saturn', inventoryOf: (n: string) => centres[n] ?? null };
    const own = inv([{ start: 0, end: 100, state: 'usable' }], 'complete');
    const b = channelBands(own, 0, 100, ctx);
    expect(b.map(x => [x.start, x.end, x.state, x.centerState])).toEqual([[0, 50, 'dependency', 'not-loaded'], [50, 100, 'usable', undefined]]);
    expect(bandText(b[0]!)).toBe('Centre missing');
    expect(b[0]!.message).toBe('Loaded, but its centre here, Saturn, is not loaded.');
  });

  it('never reads "Loaded" beside an unknown band, and an analytic attitude does not make "Attitude only"', () => {
    expect(exactText({ available: true }, { start: 0, end: 0, state: 'undetermined' })).toBe('Evaluates here, coverage not declared');
    expect(primaryText({ available: false, reason: 'not-loaded' }, { available: true }, { start: 0, end: 0, state: 'analytic' })).toBe('Not loaded');
    expect(primaryText({ available: false, reason: 'not-loaded' }, { available: true }, { start: 0, end: 0, state: 'usable' })).toBe('Attitude only');
  });

  it('draws no zero-width span as a tick', () => {
    const b = channelBands(inv([{ start: 0, end: 10, state: 'not-loaded' }, { start: 10, end: 10, state: 'usable' }, { start: 10, end: 20, state: 'not-loaded' }]), 0, 20);
    expect(b.every(x => x.end > x.start)).toBe(true);
    expect(b.some(x => x.state === 'usable')).toBe(false);
  });
});
