import { describe, it, expect } from 'vitest';
import type { CoverageInventory, Universe } from '@cosmolabe/core';
import { channelBands, toPixels, bandText, primaryText, bandDetail, detailLines, exactAt, CoverageCache, bandAt } from '../source-coverage';

const inv = (spans: CoverageInventory['spans'], basis: CoverageInventory['basis'] = 'declared'): CoverageInventory => ({ basis, revision: 'r', spans });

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

  it('in a streamed scene leaves time outside the loaded pool unknown, never a gap and never the scene\'s loading state', () => {
    const b = channelBands(inv([{ start: 0, end: 10, state: 'usable' }]), 0, 40, { streaming: true });
    expect(b.map(x => [x.start, x.end, x.state])).toEqual([[0, 10, 'usable'], [10, 40, 'undetermined']]);
  });

  it('clips to the body\'s existence and checks one level of centre', () => {
    const center = { name: 'Saturn', inventory: inv([{ start: 0, end: 5, state: 'usable' }]) };
    const b = channelBands(inv([{ start: 0, end: 10, state: 'usable' }]), 0, 20, { streaming: false, existence: { end: 15 }, center });
    expect(b.map(x => [x.start, x.end, x.state])).toEqual([[0, 5, 'usable'], [5, 10, 'declared'], [10, 15, 'gap'], [15, 20, 'gap']]);
    expect(exactAt(inv([{ start: 0, end: 10, state: 'usable' }]), 7, { streaming: false, center })?.state).toBe('declared');
    expect(exactAt(inv([{ start: 0, end: 10, state: 'usable' }]), 17, { streaming: false, existence: { end: 15 } })?.state).toBe('gap');
  });

  it('maps failed and stale to one problem state', () => {
    const b = channelBands(inv([{ start: 0, end: 5, state: 'failed', message: 'HTTP 500' }, { start: 5, end: 9, state: 'stale' }]), 0, 9);
    expect(b.map(x => x.state)).toEqual(['problem', 'problem']);
  });
});

describe('toPixels', () => {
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
});

describe('readouts', () => {
  it('gives concise states, the declared source when held, and full details behind them', () => {
    expect(bandText({ start: 0, end: 1, state: 'usable', classification: 'reconstructed' })).toBe('Data held · reconstructed');
    expect(bandText({ start: 0, end: 1, state: 'usable' })).toBe('Data held');
    expect(bandDetail({ start: 0, end: 1, state: 'usable' }, 'attitude')).toMatch(/source not specified/);
    const held = { start: 0, end: 1, state: 'usable' as const };
    expect(primaryText(held, { start: 0, end: 1, state: 'undetermined' })).toBe('Position only');
    expect(primaryText(held, held)).toBe('Position + attitude');
    expect(primaryText(held, undefined)).toBe('Position · no attitude model');
    expect(primaryText({ start: 0, end: 1, state: 'undetermined' }, null)).toBe('Coverage unknown');
    expect(detailLines(held, undefined).join(' ')).toMatch(/no attitude model/);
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
