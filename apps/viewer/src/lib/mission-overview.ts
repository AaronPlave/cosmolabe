/**
 * The mission overview's model (#344 owner review): full-mission context
 * from what the scene already holds — mission phases, meaningful encounters,
 * activity, event and observation density, what window-limited tracks have
 * actually loaded — at the overview's pixel scale. Pure and cheap: no seeks,
 * no geometry, no archive or kernel requests; it reads records in memory.
 */

export interface OverviewInput {
  /**
   * The reference domain, ET: stable across detail zoom, pan, playback and
   * fetches (the catalog's navigable range; it only ever grows). Never the
   * visible window.
   */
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
   * Window-limited providers, each with the spans it has actually queried.
   * Elsewhere its records are unknown: "not queried", never zero. A span one
   * provider queried and another did not is only partly queried.
   */
  providers?: readonly OverviewProvider[] | null;
  /**
   * The span of the records the scene holds (authored activities, else loaded
   * observations and events), named for what it is. Not the mission's
   * lifetime: the catalog declares none.
   */
  recordExtent?: { start: number; end: number; kind: 'activities' | 'observations' | 'events' } | null;
}

export interface OverviewProvider {
  id: string;
  label: string;
  queried: readonly { start: number; end: number }[];
  /** The provider's whole-archive total, or null when it doesn't know. */
  known: number | null;
  failed?: boolean;
}

export interface OverviewModel {
  phases: { id: string; label: string; left: number; right: number; color?: string; labelled: boolean }[];
  /** Encounter ticks; `labelled` where there is room for a label. */
  encounters: { id: string; label: string; x: number; labelled: boolean; labelWidth: number }[];
  /** Density bins, 0..1 of the busiest bin, for activities/events and observations. */
  activityDensity: number[];
  observationDensity: number[];
  /** Raw counts per bin, for the hover readout. */
  activityCounts: number[];
  observationCounts: number[];
  /** Fractions of the mission, each with the providers that have not queried
   *  it (`missing`) and, of those, the ones whose query failed (`failed`).
   *  Spans every provider has queried are left out. */
  notQueried: { left: number; right: number; missing: string[]; failed: string[]; all: boolean }[];
  binCount: number;
}

const LABEL_PX = 72;
/** Encounter labels: estimated width per character at the strip's label size, the cap, the gap. */
const LABEL_CHAR_PX = 5.6;
const LABEL_MAX_PX = 120;
const LABEL_GAP_PX = 6;
/** Labels stay inside the strip by this much (the extent dates have their own row). */
const DATE_PX = 2;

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
  // One tick per pixel: the heaviest there stands for it (labels and hover
  // still name the nearest encounter, never a random one).
  const byPx = new Map<number, { id: string; label: string; x: number; weight: number }>();
  for (const e of input.encounters) {
    if (!(e.et >= input.start && e.et <= input.end)) continue;
    const x = frac(e.et), px = Math.round(x * width), w = e.weight ?? 1;
    const had = byPx.get(px);
    if (!had || w > had.weight) byPx.set(px, { id: e.id, label: e.label, x, weight: w });
  }
  const ticks = [...byPx.values()];
  // Each label is placed at its own estimated width, centred on its tick,
  // never over another or over the extent's dates at both ends.
  const widthOf = (label: string) => Math.min(LABEL_MAX_PX, Math.ceil(label.length * LABEL_CHAR_PX) + 6);
  const taken: { from: number; to: number }[] = [{ from: -Infinity, to: DATE_PX }, { from: width - DATE_PX, to: Infinity }];
  const labelled = new Set<string>();
  for (const t of [...ticks].sort((a, b) => b.weight - a.weight)) {
    const w = widthOf(t.label), px = t.x * width;
    const box = { from: px - w / 2 - LABEL_GAP_PX, to: px + w / 2 + LABEL_GAP_PX };
    if (taken.every(o => box.to <= o.from || box.from >= o.to)) { taken.push(box); labelled.add(t.id); }
  }
  const encounters = ticks.sort((a, b) => a.x - b.x).map(t => ({ id: t.id, label: t.label, x: t.x, labelled: labelled.has(t.id), labelWidth: widthOf(t.label) }));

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

  // Per provider, never their union: a span counts as queried only for the
  // providers that queried it, and is drawn as partly queried otherwise.
  const notQueried: { left: number; right: number; missing: string[]; failed: string[]; all: boolean }[] = [];
  const providers = input.providers ?? [];
  if (providers.length) {
    const spansOf = providers.map(p => p.failed ? [] : p.queried
      .map(q => ({ left: Math.max(0, frac(q.start)), right: Math.min(1, frac(q.end)) })).filter(q => q.right > q.left));
    // Edges include a failed provider's attempted span, where its failure applies.
    const attempted = providers.flatMap(p => p.queried.map(q => ({ left: Math.max(0, frac(q.start)), right: Math.min(1, frac(q.end)) })));
    const edges = [...new Set([0, 1, ...[...spansOf.flat(), ...attempted].filter(q => q.right > q.left).flatMap(q => [q.left, q.right])])].sort((a, b) => a - b);
    for (let i = 0; i + 1 < edges.length; i++) {
      const left = edges[i]!, right = edges[i + 1]!, mid = (left + right) / 2;
      const out = providers.filter((_, k) => !spansOf[k]!.some(q => mid >= q.left && mid <= q.right));
      if (!out.length) continue;
      const missing = out.map(p => p.label);
      // A failed provider failed over the span it was asked for, not the
      // whole mission: elsewhere it simply was not asked.
      const failed = out.filter(p => p.failed && p.queried.some(q => mid >= frac(q.start) && mid <= frac(q.end))).map(p => p.label);
      const all = missing.length === providers.length;
      const last = notQueried[notQueried.length - 1];
      if (last && last.right === left && last.all === all && last.missing.join('|') === missing.join('|') && last.failed.join('|') === failed.join('|')) last.right = right;
      else notQueried.push({ left, right, missing, failed, all });
    }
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
