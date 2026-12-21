import { describe, expect, it } from 'vitest';
import { aggregateSpans, clusterAction } from '../timeline-aggregate';

const at = (id: string, start: number, end = start) => ({ item: id, start, end });

describe('semantic zoom aggregation (#344)', () => {
  it('merges point-like marks that touch on screen into a cluster with every member', () => {
    const marks = aggregateSpans([at('a', 0.1), at('b', 0.1005), at('c', 0.101), at('d', 0.5)], { widthPx: 1000 });
    expect(marks).toEqual([
      { kind: 'cluster', items: ['a', 'b', 'c'], start: 0.1, end: 0.101 },
      { kind: 'one', item: 'd', start: 0.5, end: 0.5 },
    ]);
  });

  it('keeps a mark wide enough to read as itself, and never folds in the selected record', () => {
    const marks = aggregateSpans([at('wide', 0.1, 0.3), at('p1', 0.2), at('p2', 0.2001), at('sel', 0.2002)],
      { widthPx: 1000, keep: id => id === 'sel' });
    expect(marks.map(m => (m.kind === 'one' ? m.item : m.items.join('+')))).toEqual(['wide', 'p1+p2', 'sel']);
  });

  it('separates the same marks at a finer scale: aggregation follows pixels, not tiers', () => {
    const inputs = [at('a', 0.1), at('b', 0.1005)];
    expect(aggregateSpans(inputs, { widthPx: 1000 })).toHaveLength(1);
    expect(aggregateSpans(inputs, { widthPx: 100_000 })).toHaveLength(2);
  });

  it('bounds the drawn marks without losing any member', () => {
    const many = Array.from({ length: 5000 }, (_, i) => at(`m${i}`, i / 5000));
    const marks = aggregateSpans(many, { widthPx: 100_000, maxMarks: 100 });
    expect(marks.length).toBeLessThanOrEqual(100);
    expect(marks.flatMap(m => (m.kind === 'one' ? [m.item] : m.items))).toHaveLength(5000);
  });

  it('zooms into a cluster while it separates, and offers a choice once it cannot', () => {
    expect(clusterAction(100, 200, 10_000, 2)).toBe('zoom');
    expect(clusterAction(100, 100, 10_000, 2)).toBe('choose');
    expect(clusterAction(0, 9500, 10_000, 2)).toBe('choose');
  });
});
