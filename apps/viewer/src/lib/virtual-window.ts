/**
 * Which rows of a long list to mount for a scroll position, so thousands of
 * results keep only the rows near the view in the DOM. Heights are measured
 * where known and estimated elsewhere; spacers stand in for the rest, so the
 * scroll range, sorting, selection and order stay those of the whole list.
 */
export interface VirtualWindow {
  first: number;
  /** Exclusive. */
  last: number;
  /** Height of the rows above `first`. */
  top: number;
  /** Height of the rows from `last` on. */
  bottom: number;
}

export function virtualWindow(heights: readonly number[], viewTop: number, viewBottom: number, overscan: number): VirtualWindow {
  const n = heights.length;
  let offset = 0, first = n, last = n, top = 0;
  const from = viewTop - overscan, to = viewBottom + overscan;
  for (let i = 0; i < n; i++) {
    const end = offset + heights[i];
    if (first === n && end > from) { first = i; top = offset; }
    if (first !== n && offset >= to) { last = i; break; }
    offset = end;
  }
  if (first === n) {
    // Scrolled past the end (the list shrank): keep the tail mounted.
    first = Math.max(0, n - 1);
    top = heights.slice(0, first).reduce((a, b) => a + b, 0);
  }
  let total = 0;
  for (const h of heights) total += h;
  const through = heights.slice(0, last).reduce((a, b) => a + b, 0);
  return { first, last, top, bottom: total - through };
}

/** Where row `index` starts. */
export function rowOffset(heights: readonly number[], index: number): number {
  let offset = 0;
  for (let i = 0; i < index && i < heights.length; i++) offset += heights[i];
  return offset;
}
