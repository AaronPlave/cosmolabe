/**
 * The mission overview's model (#344 owner review): full-mission context
 * from what the scene already holds — mission phases, meaningful encounters,
 * activity, event and observation density, what window-limited tracks have
 * actually loaded — at the overview's pixel scale. Pure and cheap: no seeks,
 * no geometry, no archive or kernel requests; it reads records in memory.
 */

export interface OverviewInput {
  /** The mission's navigable range, ET. */
  start: number;
  end: number;
  /** Phase spans (mission activities of kind phase), drawn as labelled bands. */
  phases: readonly { id: string; label: string; start: number; end: number; color?: string }[];
  /** Candidate encounters: point-like activities and event results. */
  encounters: readonly { id: string; label: string; et: number; weight?: number }[];
  /** Record epochs for density: activities and events. */
  activityEts: readonly number[];
  /** Loaded observation epochs for density. */
  observationEts: readonly number[];
  /**
   * Window-limited tracks: the spans actually queried. Elsewhere their
   * records are unknown — "not queried", never zero.
   */
  queried?: readonly { start: number; end: number }[] | null;
}

export interface OverviewModel {
  phases: { id: string; label: string; left: number; right: number; color?: string; labelled: boolean }[];
  /** Encounter ticks; `labelled` where there is room for a label. */
  encounters: { id: string; label: string; x: number; labelled: boolean }[];
  /** Density bins, 0..1 of the busiest bin, for activities/events and observations. */
  activityDensity: number[];
  observationDensity: number[];
  /** Raw counts per bin, for the hover readout. */
  activityCounts: number[];
  observationCounts: number[];
  /** Fractions of the mission not queried by a window-limited track. */
  notQueried: { left: number; right: number }[];
  binCount: number;
}

const LABEL_PX = 72;

export function missionOverviewModel(input: OverviewInput, widthPx: number): OverviewModel {
  const span = input.end - input.start;
  const width = Math.max(1, widthPx);
  const frac = (et: number) => (span > 0 ? (et - input.start) / span : 0);
  const binCount = Math.max(1, Math.min(400, Math.round(width / 3)));

  const phases = input.phases
    .filter(p => p.end >= input.start && p.start <= input.end)
    .map(p => {
      const left = Math.max(0, frac(p.start)), right = Math.min(1, frac(p.end));
      return { id: p.id, label: p.label, left, right, color: p.color, labelled: (right - left) * width >= Math.min(LABEL_PX, p.label.length * 6 + 8) };
    });

  // Encounters: heaviest first get labels where they don't collide.
  const ticks = input.encounters
    .filter(e => e.et >= input.start && e.et <= input.end)
    .map(e => ({ id: e.id, label: e.label, x: frac(e.et), weight: e.weight ?? 1 }));
  const taken: number[] = [];
  const labelled = new Set<string>();
  for (const t of [...ticks].sort((a, b) => b.weight - a.weight)) {
    const px = t.x * width;
    if (taken.every(o => Math.abs(o - px) >= LABEL_PX)) { taken.push(px); labelled.add(t.id); }
  }
  const encounters = ticks.sort((a, b) => a.x - b.x).map(t => ({ id: t.id, label: t.label, x: t.x, labelled: labelled.has(t.id) }));

  const bin = (ets: readonly number[]) => {
    const counts = new Array<number>(binCount).fill(0);
    for (const et of ets) {
      const f = frac(et);
      if (f < 0 || f > 1) continue;
      counts[Math.min(binCount - 1, Math.floor(f * binCount))]!++;
    }
    return counts;
  };
  const activityCounts = bin(input.activityEts);
  const observationCounts = bin(input.observationEts);
  // Square-root scaling: a few records still show beside a dense burst.
  const scale = (counts: number[]) => {
    const max = Math.max(0, ...counts);
    return counts.map(c => (max > 0 ? Math.sqrt(c / max) : 0));
  };

  const notQueried: { left: number; right: number }[] = [];
  if (input.queried) {
    const spans = input.queried.map(q => ({ left: Math.max(0, frac(q.start)), right: Math.min(1, frac(q.end)) }))
      .filter(q => q.right > q.left).sort((a, b) => a.left - b.left);
    let at = 0;
    for (const q of spans) {
      if (q.left > at) notQueried.push({ left: at, right: q.left });
      at = Math.max(at, q.right);
    }
    if (at < 1) notQueried.push({ left: at, right: 1 });
  }

  return {
    phases, encounters, activityDensity: scale(activityCounts), observationDensity: scale(observationCounts),
    activityCounts, observationCounts, notQueried, binCount,
  };
}

/**
 * The window an overview gesture asks for, kept inside the mission and at
 * least `minSpan` wide: panning keeps the span, resizing moves one edge.
 */
export function overviewWindow(
  base: { start: number; end: number }, window: { start: number; end: number },
  gesture: { kind: 'pan'; delta: number } | { kind: 'edge'; edge: 'start' | 'end'; to: number } | { kind: 'center'; at: number } | { kind: 'range'; from: number; to: number },
  minSpan: number,
): { start: number; end: number } {
  const baseSpan = base.end - base.start;
  const clampSpan = (s: number) => Math.max(Math.min(minSpan, baseSpan), Math.min(baseSpan, s));
  let start = window.start, end = window.end;
  if (gesture.kind === 'pan') { start += gesture.delta; end += gesture.delta; }
  else if (gesture.kind === 'center') { const half = (end - start) / 2; start = gesture.at - half; end = gesture.at + half; }
  else if (gesture.kind === 'range') {
    start = Math.min(gesture.from, gesture.to); end = Math.max(gesture.from, gesture.to);
    const s = clampSpan(end - start), mid = (start + end) / 2;
    start = mid - s / 2; end = mid + s / 2;
  } else if (gesture.edge === 'start') start = Math.min(gesture.to, end - Math.min(minSpan, baseSpan));
  else end = Math.max(gesture.to, start + Math.min(minSpan, baseSpan));
  const s = clampSpan(end - start);
  if (gesture.kind === 'edge') {
    if (gesture.edge === 'start') start = end - s; else end = start + s;
  }
  if (start < base.start) { end += base.start - start; start = base.start; }
  if (end > base.end) { start -= end - base.end; end = base.end; }
  return { start: Math.max(base.start, start), end: Math.min(base.end, end) };
}
