import { describe, expect, it } from 'vitest';
import { aggregateSpans, clusterAction, unionSpans } from '../timeline-aggregate';

const at = (id: string, start: number, end = start) => ({ item: id, start, end });

describe('semantic zoom aggregation (#344)', () => {
  it('merges point-like marks that touch on screen into a cluster with every member', () => {
    const marks = aggregateSpans([at('a', 0.1), at('b', 0.1005), at('c', 0.101), at('d', 0.5)], { widthPx: 1000 });
    expect(marks.map(m => (m.kind === 'one' ? m.item : m.items.join('+')))).toEqual(['a+b+c', 'd']);
    const c = marks[0]!;
    if (c.kind !== 'cluster') throw new Error('expected a cluster');
    expect([c.start, c.end]).toEqual([0.1, 0.101]);
    // A count capsule fits here: 16 px (one digit) centered on the members' extent.
    expect(c.display).toBe('capsule');
    expect(c.boxStart).toBeCloseTo(0.0925, 9);
    expect(c.boxEnd).toBeCloseTo(0.1085, 9);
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

  it('draws a count capsule only where it fits between neighbours, else a density mark at the true extent', () => {
    // Two tight clusters 6 px apart: a 14 px capsule cannot fit for the first.
    const marks = aggregateSpans([at('a', 0.1), at('b', 0.1001), at('c', 0.106), at('d', 0.1061)], { widthPx: 1000, gapPx: 1 });
    const clusters = marks.filter(m => m.kind === 'cluster');
    expect(clusters.length).toBe(2);
    const [first] = clusters;
    expect(first!.kind === 'cluster' && first!.display).toBe('density');
    if (first!.kind === 'cluster') expect([first!.boxStart, first!.boxEnd]).toEqual([first!.start, first!.end]);
    // No two drawn boxes overlap.
    const boxes = marks.map(m => (m.kind === 'cluster' ? [m.boxStart, m.boxEnd] : [m.start, m.end]) as [number, number]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]![0]).toBeGreaterThanOrEqual(boxes[i - 1]![1]);
  });

  it('sizes a capsule for its digits and keeps it inside the lane', () => {
    const many = Array.from({ length: 1200 }, (_, i) => at(`m${i}`, 0.999 + i * 1e-7));
    const [m] = aggregateSpans(many, { widthPx: 1000 });
    expect(m!.kind).toBe('cluster');
    if (m!.kind === 'cluster') {
      expect(m.display).toBe('capsule');
      expect((m.boxEnd - m.boxStart) * 1000).toBeCloseTo(4 * 6 + 10, 5);
      expect(m.boxEnd).toBeLessThanOrEqual(1);
    }
  });
});

describe('density marks where members fall (#344 Dec 29)', () => {
  it('unions spans closer than a pixel and keeps empty time empty', () => {
    expect(unionSpans([{ start: 0.1, end: 0.1 }, { start: 0.1005, end: 0.11 }, { start: 0.3, end: 0.31 }], 0.001))
      .toEqual([{ start: 0.1, end: 0.11 }, { start: 0.3, end: 0.31 }]);
  });
});
