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
  | {
    kind: 'cluster'; items: T[];
    /** The members' true extent, fractions. Never widened. */
    start: number; end: number;
    /**
     * How the renderer draws it, decided here with the same pixel budget the
     * grouping used: `capsule` where a readable count fits between its
     * neighbours (`boxStart`..`boxEnd`, fractions, centered on the extent);
     * `density` (a low-profile mark at the true extent, count on hover)
     * where it doesn't. Never an unlabelled blob standing in for one record.
     */
    display: 'capsule' | 'density';
    boxStart: number;
    boxEnd: number;
  };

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
  /** A count capsule's width for `n` members, px (digits and padding). */
  capsulePx?: (n: number) => number;
}

/** A readable count capsule: about 6 px a digit, 5 px padding each side. */
export const capsuleWidth = (n: number) => Math.max(14, String(n).length * 6 + 10);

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
      : { kind: 'cluster', items: group.items, start: group.start, end: group.end, display: 'density', boxStart: group.start, boxEnd: group.end });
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
  return [...layoutClusters(marks, width, opts.capsulePx ?? capsuleWidth), ...kept].sort((a, b) => a.start - b.start);
}

/**
 * Gives each cluster its drawn box with the budget the renderer will use: a
 * capsule wide enough for its count where that box stays clear of the marks
 * either side (and the lane's edges), else a density mark at its true
 * extent. Boxes never overlap, so no count is hidden under another mark.
 */
function layoutClusters<T>(marks: AggregatedMark<T>[], width: number, capsulePx: (n: number) => number): AggregatedMark<T>[] {
  const GAP = 2;
  const sorted = [...marks].sort((a, b) => a.start - b.start);
  let prevRight = -Infinity;
  return sorted.map((m, i) => {
    const l = m.start * width, r = m.end * width;
    if (m.kind === 'one') { prevRight = Math.max(prevRight, r); return m; }
    const next = sorted[i + 1];
    const nextLeft = next ? next.start * width : Infinity;
    const want = Math.max(r - l, capsulePx(m.items.length));
    const mid = (l + r) / 2;
    let bl = mid - want / 2, br = mid + want / 2;
    // Slide inside the lane before giving up.
    if (bl < 0) { br -= bl; bl = 0; }
    if (br > width) { bl -= br - width; br = width; }
    const fits = bl >= Math.max(0, prevRight + GAP) && br <= Math.min(width, nextLeft - GAP);
    const out: AggregatedMark<T> = fits
      ? { ...m, display: 'capsule', boxStart: bl / width, boxEnd: br / width }
      : { ...m, display: 'density', boxStart: m.start, boxEnd: m.end };
    prevRight = Math.max(prevRight, fits ? br : r);
    return out;
  });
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
    : { kind: 'cluster' as const, items: e.items, start: e.start, end: e.end, display: 'density' as const, boxStart: e.start, boxEnd: e.end }));
}

/**
 * What a click on a cluster does: zoom the window onto its members while
 * that still separates them (viewport only, no seek), else offer them as a
 * choice. Members that share one instant never separate.
 */
/** What a click on the cluster will do, in words: the tooltip says only that. */
export function clusterHint(startEt: number, endEt: number, windowSpan: number, minWindow: number): string {
  return clusterAction(startEt, endEt, windowSpan, minWindow) === 'zoom' ? 'Click to zoom in to them, Shift-click to choose one' : 'Click to choose one';
}

/**
 * The one cluster rule (#344 re-review), for activities, observations,
 * Event Finder results and the ruler alike: a click zooms one useful step
 * while that can separate the members, and offers them as a choice when they
 * share an epoch or further zoom can't separate them. Shift- or Alt-click
 * chooses at once. Picking a member seeks; zooming never moves the clock.
 */
export function clusterClick(
  startEt: number, endEt: number, windowSpan: number, minWindow: number,
  e?: { shiftKey?: boolean; altKey?: boolean } | null,
): 'zoom' | 'choose' {
  if (e?.shiftKey || e?.altKey) return 'choose';
  return clusterAction(startEt, endEt, windowSpan, minWindow);
}

/** The window a cluster zooms to: its members with a margin either side. */
export function clusterZoomWindow(startEt: number, endEt: number): { start: number; end: number } {
  const pad = (endEt - startEt) * 0.08;
  return { start: startEt - pad, end: endEt + pad };
}

export function clusterAction(startEt: number, endEt: number, windowSpan: number, minWindow: number): 'zoom' | 'choose' {
  const span = endEt - startEt;
  return span > minWindow && span < 0.9 * windowSpan ? 'zoom' : 'choose';
}

/**
 * Where a cluster's members actually fall, for a density mark (#344 Dec 29):
 * their spans (fractions of the window) unioned where less than `minGap`
 * apart, so a dense run reads as one stretch and empty time between
 * members stays empty. Never the aggregation's box, which is sized for a
 * count badge and would draw time that holds nothing.
 */
export function unionSpans(spans: readonly { start: number; end: number }[], minGap: number): { start: number; end: number }[] {
  const sorted = spans.map(s => ({ start: Math.min(s.start, s.end), end: Math.max(s.start, s.end) })).sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < minGap) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}
