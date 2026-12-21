import { describe, it, expect } from 'vitest';
import type { CoverageInventory, Universe } from '@cosmolabe/core';
import { channelBands, toPixels, bandText, combinedText, bandDetail, CoverageCache, bandAt } from '../source-coverage';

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

  it('never calls an undetermined model a gap, and a continuous one is usable throughout', () => {
    expect(channelBands(inv([], 'undetermined'), 0, 10).map(b => b.state)).toEqual(['undetermined']);
    expect(channelBands(inv([], 'continuous'), 0, 10).map(b => b.state)).toEqual(['usable']);
  });

  it('marks time outside an entity\'s loaded windows as not loaded or loading where the scene still has files, never a gap', () => {
    const b = channelBands(inv([{ start: 0, end: 10, state: 'usable' }]), 0, 40, [
      { start: 0, end: 15, state: 'ready' }, { start: 15, end: 25, state: 'absent' }, { start: 25, end: 30, state: 'loading' }, { start: 30, end: 40, state: 'ready' },
    ]);
    expect(b.map(x => [x.start, x.end, x.state, !!x.sceneWide])).toEqual([
      [0, 10, 'usable', false], [10, 15, 'gap', false], [15, 25, 'not-loaded', true], [25, 30, 'loading', true], [30, 40, 'gap', false],
    ]);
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
  it('says usable with the declared source, and leaves an undeclared source to the details', () => {
    expect(bandText({ start: 0, end: 1, state: 'usable', classification: 'reconstructed' })).toBe('Usable · reconstructed');
    expect(bandText({ start: 0, end: 1, state: 'usable' })).toBe('Usable');
    expect(bandDetail({ start: 0, end: 1, state: 'usable' }, 'attitude')).toMatch(/source not specified/);
    expect(combinedText({ start: 0, end: 1, state: 'usable' }, { start: 0, end: 1, state: 'undetermined' })).toBe('Position only · attitude coverage not declared');
    expect(bandAt([{ start: 0, end: 5, state: 'gap' }], 3)?.state).toBe('gap');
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
