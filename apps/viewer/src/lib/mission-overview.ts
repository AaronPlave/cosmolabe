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
  /** Phase spans (mission activities of kind phase), drawn as labeled bands. */
  phases: readonly { id: string; label: string; start: number; end: number; color?: string }[];
  /** Candidate encounters: point-like activities and event results. */
  /**
   * Milestone candidates. `weight` orders who gets a label (see
   * `overviewWeight`); `short` is the label where it differs from the name.
   */
  encounters: readonly { id: string; label: string; et: number; weight?: number; short?: string }[];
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
  /**
   * Encounter ticks, one per pixel: the weightiest candidate there stands for
   * it (`label`, `short`), and `members` names every candidate at that pixel,
   * heaviest first, so none is hidden behind it. `labelled` (the field) where its label
   * fits; `anchor` says which way the label runs from the tick (inward at
   * the overview's ends rather than dropped).
   */
  encounters: {
    id: string; label: string; short: string; x: number; labelled: boolean; labelWidth: number;
    anchor: 'center' | 'start' | 'end'; members: string[];
    /** The exact time of the record the tick stands for: where activating it seeks. */
    et: number;
    /**
     * The one record a tick is, when it is one record: activating it selects
     * that record. Null when several share the pixel (#344 Dec 30): the tick
     * then only moves the view and the clock, never choosing one of them.
     */
    recordId: string | null;
  }[];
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

/** Encounter labels: estimated width per character at the strip's label size, the cap, the gap. */
const LABEL_CHAR_PX = 5.6;
const LABEL_MAX_PX = 120;
const LABEL_GAP_PX = 6;
/** Labels stay inside the strip by this much (the extent dates have their own row). */
const DATE_PX = 2;

/**
 * Mission overview milestone policy (#344 re-review), for any catalog:
 *
 * - An interval phase is a band, never a milestone. An instant phase is a
 *   milestone like any instant.
 * - An activity is a milestone candidate when it is an instant or short
 *   (at most 0.2% of the reference range). `showInSummary: false` keeps it
 *   out of the overview's milestones as well as the collapsed marks, unless
 *   the catalog gives it an explicit `overview.priority`.
 * - Who gets a label goes by weight: a catalog's `landmark`, then `major`,
 *   then a failed activity, then any other authored activity, then `minor`
 *   and computed search results. Computed results and observations never
 *   outrank what the catalog authored. A record without a label is still a
 *   tick, and hover names every record at that pixel.
 */
export const OVERVIEW_WEIGHT = { landmark: 8, major: 4, failed: 3, activity: 2, minor: 1, event: 1 } as const;

export interface OverviewActivity {
  id: string; name: string; kind: string; temporality: 'instant' | 'interval'; start: number; end: number;
  showInSummary?: boolean; outcome?: { status: string }; overview?: { priority?: 'landmark' | 'major' | 'minor'; shortLabel?: string };
}

/** Whether an activity is drawn as a phase band in the overview. */
export function isOverviewPhase(a: Pick<OverviewActivity, 'kind' | 'temporality'>): boolean {
  return a.kind === 'phase' && a.temporality === 'interval';
}

/** An activity as a milestone candidate, or null when the policy leaves it out. */
export function overviewMilestone(a: OverviewActivity, referenceSpan: number): OverviewInput['encounters'][number] | null {
  if (isOverviewPhase(a)) return null;
  const priority = a.overview?.priority;
  if (a.showInSummary === false && !priority) return null;
  if (!priority && !(a.temporality === 'instant' || a.end - a.start <= referenceSpan * 0.002)) return null;
  const weight = priority ? OVERVIEW_WEIGHT[priority]
    : a.outcome?.status === 'failed' ? OVERVIEW_WEIGHT.failed : OVERVIEW_WEIGHT.activity;
  return { id: `activity:${a.id}`, label: a.name, et: a.start, weight, ...(a.overview?.shortLabel ? { short: a.overview.shortLabel } : {}) };
}

/**
 * The instants the overview's activity density counts (#344 Jan 2): every
 * record that is neither a phase band nor a milestone tick, and that does
 * not ask to stay out of the summary (`showInSummary: false`). Such records
 * stay on their detailed tracks; the summary honors the flag for density as
 * it does for milestones. The exceptions stay: interval phases are bands,
 * and a record with a curated overview priority is a milestone.
 */
export function overviewDensityEts(activities: readonly OverviewActivity[], referenceSpan: number): number[] {
  return activities
    .filter(a => !isOverviewPhase(a) && a.kind !== 'phase' && a.showInSummary !== false && !overviewMilestone(a, referenceSpan))
    .map(a => a.start);
}

export function missionOverviewModel(input: OverviewInput, widthPx: number): OverviewModel {
  const span = input.end - input.start;
  const width = Math.max(1, widthPx);
  const frac = (et: number) => (span > 0 ? (et - input.start) / span : 0);
  const binCount = Math.max(1, Math.min(400, Math.round(width / 3)));

  const phases = input.phases
    .filter(p => p.end >= input.start && p.start <= input.end)
    .map(p => {
      const left = Math.max(0, frac(p.start)), right = Math.min(1, frac(p.end));
      return { id: p.id, label: p.label, left, right, color: p.color, labelled: (right - left) * width >= p.label.length * 6 + 8 };
    });

  // Encounters: heaviest first get labels where they don't collide. One
  // tick per pixel, with every candidate there kept as a member.
  type Tick = { id: string; label: string; short: string; x: number; et: number; weight: number; members: { id: string; label: string; weight: number }[] };
  const byPx = new Map<number, Tick>();
  for (const e of input.encounters) {
    if (!(e.et >= input.start && e.et <= input.end)) continue;
    const x = frac(e.et), px = Math.round(x * width), w = e.weight ?? 1;
    const had = byPx.get(px);
    const member = { id: e.id, label: e.label, weight: w };
    if (!had) byPx.set(px, { id: e.id, label: e.label, short: e.short ?? e.label, x, et: e.et, weight: w, members: [member] });
    else {
      had.members.push(member);
      if (w > had.weight) Object.assign(had, { id: e.id, label: e.label, short: e.short ?? e.label, x, et: e.et, weight: w });
    }
  }
  const ticks = [...byPx.values()];
  // Each label at its own estimated width, centered on its tick where it fits,
  // else running inward from a tick near either end; never over another or
  // over the extent's dates.
  const widthOf = (label: string) => Math.min(LABEL_MAX_PX, Math.ceil(label.length * LABEL_CHAR_PX) + 6);
  const taken: { from: number; to: number }[] = [{ from: -Infinity, to: DATE_PX }, { from: width - DATE_PX, to: Infinity }];
  const placed = new Map<string, 'center' | 'start' | 'end'>();
  for (const t of [...ticks].sort((a, b) => b.weight - a.weight || a.x - b.x)) {
    const w = widthOf(t.short), px = t.x * width;
    let anchor: 'center' | 'start' | 'end' = 'center';
    let box = { from: px - w / 2 - LABEL_GAP_PX, to: px + w / 2 + LABEL_GAP_PX };
    if (box.from < DATE_PX) { anchor = 'start'; box = { from: px - LABEL_GAP_PX, to: px + w + LABEL_GAP_PX }; }
    else if (box.to > width - DATE_PX) { anchor = 'end'; box = { from: px - w - LABEL_GAP_PX, to: px + LABEL_GAP_PX }; }
    if (box.from < 0 - LABEL_GAP_PX || box.to > width + LABEL_GAP_PX) continue;
    if (taken.slice(2).every(o => box.to <= o.from || box.from >= o.to)) { taken.push(box); placed.set(t.id, anchor); }
  }
  const encounters = ticks.sort((a, b) => a.x - b.x).map(t => ({
    id: t.id, label: t.label, short: t.short, x: t.x, et: t.et, labelled: placed.has(t.id), labelWidth: widthOf(t.short),
    anchor: placed.get(t.id) ?? 'center',
    members: [...t.members].sort((a, b) => b.weight - a.weight).map(m => m.label),
    recordId: t.members.length === 1 ? t.members[0]!.id : null,
  }));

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
