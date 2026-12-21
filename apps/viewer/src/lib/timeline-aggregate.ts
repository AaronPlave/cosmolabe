/**
 * Semantic zoom for a lane's marks (#344 owner review): aggregate by pixels,
 * not by fixed zoom tiers. Marks too narrow to tell apart where they touch
 * on screen become one cluster with a count; a mark wide enough to read
 * stays itself, at any scale; the selected record is never folded into a
 * cluster, so its identity holds across scales. A cluster is inspectable:
 * its extent and members are there to zoom into or choose from — never a
 * silent stand-in for one arbitrary member.
 */

export interface SpanInput<T> {
  item: T;
  /** Fractions of the visible window; an instant has start === end. */
  start: number;
  end: number;
}

export type AggregatedMark<T> =
  | { kind: 'one'; item: T; start: number; end: number }
  | { kind: 'cluster'; items: T[]; start: number; end: number };

export interface AggregateOptions<T> {
  /** The lane's drawn width, px. */
  widthPx: number;
  /** Narrower than this, px, a mark is point-like and may merge. */
  minPx?: number;
  /** Point-like marks closer than this, px, merge. */
  gapPx?: number;
  /** Never folded into a cluster (the selected record). */
  keep?: (item: T) => boolean;
  /** At most this many marks; past it, point-like marks merge by pixel bins. */
  maxMarks?: number;
}

/** Marks in time order, merged where the screen can't tell them apart. */
export function aggregateSpans<T>(inputs: readonly SpanInput<T>[], opts: AggregateOptions<T>): AggregatedMark<T>[] {
  const width = Math.max(1, opts.widthPx);
  const minPx = opts.minPx ?? 4;
  const gapPx = opts.gapPx ?? 2;
  const sorted = [...inputs].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: AggregatedMark<T>[] = [];
  const kept: AggregatedMark<T>[] = [];
  let group: { items: T[]; start: number; end: number; rightPx: number } | null = null;
  const flush = () => {
    if (!group) return;
    out.push(group.items.length === 1
      ? { kind: 'one', item: group.items[0]!, start: group.start, end: group.end }
      : { kind: 'cluster', items: group.items, start: group.start, end: group.end });
    group = null;
  };
  for (const input of sorted) {
    if (opts.keep?.(input.item)) {
      kept.push({ kind: 'one', item: input.item, start: input.start, end: input.end });
      continue;
    }
    const leftPx = input.start * width;
    const widePx = (input.end - input.start) * width;
    if (widePx >= minPx) {
      // Wide enough to read: itself, at any scale.
      flush();
      out.push({ kind: 'one', item: input.item, start: input.start, end: input.end });
      continue;
    }
    const rightPx = Math.max(leftPx + minPx, input.end * width);
    if (group && leftPx <= group.rightPx + gapPx) {
      group.items.push(input.item);
      group.end = Math.max(group.end, input.end);
      group.rightPx = Math.max(group.rightPx, rightPx);
    } else {
      flush();
      group = { items: [input.item], start: input.start, end: input.end, rightPx };
    }
  }
  flush();
  let marks = out;
  const max = opts.maxMarks ?? 400;
  if (marks.length + kept.length > max) marks = binMarks(marks, Math.max(1, max - kept.length));
  return [...marks, ...kept].sort((a, b) => a.start - b.start);
}

/** Merge marks into at most `bins` pixel bins, keeping every member. */
function binMarks<T>(marks: AggregatedMark<T>[], bins: number): AggregatedMark<T>[] {
  const byBin = new Map<number, { items: T[]; start: number; end: number }>();
  for (const m of marks) {
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(m.start * bins)));
    const items = m.kind === 'one' ? [m.item] : m.items;
    const entry = byBin.get(bin);
    if (entry) { entry.items.push(...items); entry.end = Math.max(entry.end, m.end); entry.start = Math.min(entry.start, m.start); }
    else byBin.set(bin, { items: [...items], start: m.start, end: m.end });
  }
  return [...byBin.values()].map(e => (e.items.length === 1
    ? { kind: 'one' as const, item: e.items[0]!, start: e.start, end: e.end }
    : { kind: 'cluster' as const, items: e.items, start: e.start, end: e.end }));
}

/**
 * What a click on a cluster does: zoom the window onto its members while
 * that still separates them (viewport only, no seek), else offer them as a
 * choice. Members that share one instant never separate.
 */
export function clusterAction(startEt: number, endEt: number, windowSpan: number, minWindow: number): 'zoom' | 'choose' {
  const span = endEt - startEt;
  return span > minWindow && span < 0.9 * windowSpan ? 'zoom' : 'choose';
}
