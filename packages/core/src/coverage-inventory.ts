import { intersectCoverage, type CoverageInterval } from './availability.js';
import type { DataProvenance } from './plugins/PluginData.js';

/**
 * Coverage as metadata (#344 re-review): where a state model has data, from
 * what it declares or already holds, never from evaluating state. A timeline
 * draws this; exact-time scientific reads keep using `availabilityAt`.
 *
 * The states are the ones a person acts on differently:
 *
 * - `usable`: can be evaluated now.
 * - `not-loaded`: known coverage that is not requested or not resident. The
 *   normal state of most of a streamed mission; not an alarm.
 * - `loading`: a request for this very source is queued or in flight.
 * - `failed`: a request for this source failed.
 * - `stale`: a live source has stopped updating after its last sample.
 * - `gap`: inside what was answered, no data.
 * - `declared`: the catalog declares data here (bounds), nothing shows it held.
 * - `unknown`: coverage here can't be established from metadata (a composed
 *   model's part that reports none, or a streamed part outside its index).
 *
 * Time outside every span has no known data. A model that can't say where
 * its data is without evaluating it reports `undetermined`, which is not a
 * gap.
 */
export type CoverageSpanState = 'usable' | 'analytic' | 'not-loaded' | 'loading' | 'failed' | 'stale' | 'gap' | 'declared' | 'unknown';

export interface CoverageSpan {
  readonly start: number;
  readonly end: number;
  readonly state: CoverageSpanState;
  readonly sourceId?: string;
  /**
   * The body this span's positions are relative to, where it differs by time
   * (a composed trajectory's arc centre). Absent: the body's own parent.
   */
  readonly center?: string;
  /** The supplying product's declared classification; absent when not specified. */
  readonly classification?: DataProvenance['classification'];
  readonly message?: string;
}

export interface CoverageInventory {
  /** Sorted, non-overlapping. */
  readonly spans: readonly CoverageSpan[];
  /**
   * `declared`: the spans are the model's own declared or held intervals;
   * time outside them may still hold data the model doesn't know of.
   * `complete`: as declared, and the source's index is complete, so time
   * outside the spans is a gap in the source.
   * `bounds`: only a start and end are declared; nothing shows the data is held.
   * `analytic`: the model evaluates in closed form at any time (a uniform or
   * fixed rotation, Keplerian elements, a fixed point): there is no data to
   * load. Stated by the model itself; dependencies (its centre or frame) are
   * judged on their own.
   * `continuous`: the model reports no coverage at all; whether it has data
   * at a time is not established from metadata.
   * `undetermined`: the model can't say without evaluating state.
   */
  readonly basis: 'declared' | 'complete' | 'bounds' | 'analytic' | 'continuous' | 'undetermined';
  /** Changes whenever the spans can have changed; equal revisions, equal spans. */
  readonly revision: string;
  /**
   * Where the model's own data has none, it evaluates in this fallback frame
   * instead (a part's rest pose): the scene shows a deliberate attitude there
   * that is not the primary one. Named so a timeline can say so.
   */
  readonly fallbackFrame?: string;
}

/** Spans that are all `usable`, from intervals, sorted and merged. */
export function usableSpans(intervals: readonly CoverageInterval[], extra: Partial<CoverageSpan> = {}): CoverageSpan[] {
  const sorted = [...intervals].filter(i => i.end >= i.start).sort((a, b) => a.start - b.start);
  const out: CoverageSpan[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) (out[out.length - 1] = { ...last, end: Math.max(last.end, i.end) });
    else out.push({ ...extra, start: i.start, end: i.end, state: 'usable' });
  }
  return out;
}

/**
 * `base` with `fallback`'s usable spans filling the time where `base` is not
 * usable: the effective source by precedence, as a fallback trajectory reads.
 */
export function overlayUsable(base: readonly CoverageSpan[], fallback: readonly CoverageSpan[]): CoverageSpan[] {
  const usable = fallback.filter(s => s.state === 'usable');
  if (!usable.length) return [...base];
  const covered = base.filter(s => s.state === 'usable');
  // Fallback pieces outside every usable base span.
  const pieces: CoverageSpan[] = [];
  for (const f of usable) {
    let parts: CoverageSpan[] = [f];
    for (const c of covered) {
      parts = parts.flatMap(p => {
        if (c.end < p.start || c.start > p.end) return [p];
        const out: CoverageSpan[] = [];
        if (p.start < c.start) out.push({ ...p, end: c.start });
        if (p.end > c.end) out.push({ ...p, start: c.end });
        return out;
      });
    }
    pieces.push(...parts);
  }
  // Base non-usable spans lose the time a fallback now covers.
  const rest: CoverageSpan[] = [];
  for (const b of base) {
    if (b.state === 'usable') { rest.push(b); continue; }
    let parts: CoverageSpan[] = [b];
    for (const p of pieces) {
      parts = parts.flatMap(x => {
        if (p.end <= x.start || p.start >= x.end) return [x];
        const out: CoverageSpan[] = [];
        if (x.start < p.start) out.push({ ...x, end: p.start });
        if (x.end > p.end) out.push({ ...x, start: p.end });
        return out;
      });
    }
    rest.push(...parts);
  }
  return [...rest, ...pieces].filter(s => s.end > s.start || s.state === 'usable').sort((a, b) => a.start - b.start);
}

/** `from` minus `cut`: the parts of each interval no interval of `cut` covers. Both ascending. */
export function subtractCoverage(from: readonly CoverageInterval[], cut: readonly CoverageInterval[]): CoverageInterval[] {
  const out: CoverageInterval[] = [];
  for (const f of from) {
    let at = f.start;
    for (const c of cut) {
      if (c.end <= at || c.start >= f.end) continue;
      if (c.start > at) out.push({ start: at, end: c.start });
      at = Math.max(at, c.end);
      if (at >= f.end) break;
    }
    if (at < f.end) out.push({ start: at, end: f.end });
  }
  return out;
}

/**
 * A composed model's inventory: each part's own inventory over the part's
 * window, partitioned at the boundaries, with the part's centre on every span.
 * Before the first part and after the last, the nearest part answers, as the
 * composed model's reads do. Time a part's inventory leaves open is filled
 * with what that part's basis says it is: a gap when its basis is complete,
 * `declared` for bounds, `unknown` otherwise. Never treats a part that
 * reports nothing as absence of data. The result is complete: every instant
 * is accounted for.
 */
export function composeInventories(parts: readonly {
  start: number; end: number; inventory: CoverageInventory | null | undefined; center?: string; bounds?: { start: number; end: number };
}[]): CoverageInventory {
  const spans: CoverageSpan[] = [];
  const revs: string[] = [];
  parts.forEach((p, i) => {
    const from = i === 0 ? -Infinity : p.start;
    const to = i === parts.length - 1 ? Infinity : p.end;
    const inv = p.inventory;
    revs.push(inv?.revision ?? 'none');
    const tag = p.center ? { center: p.center } : {};
    const rest: CoverageSpanState = !inv ? 'unknown' : inv.basis === 'complete' ? 'gap' : inv.basis === 'bounds' ? 'gap' : inv.basis === 'analytic' ? 'analytic' : 'unknown';
    const own = (inv?.spans ?? [])
      .map(s => ({ ...s, ...tag, state: inv?.basis === 'bounds' && s.state === 'usable' ? 'declared' as const : s.state, start: Math.max(from, s.start), end: Math.min(to, s.end) }))
      .filter(s => s.end > s.start);
    let at = from;
    for (const s of own) {
      if (s.start > at) spans.push({ start: at, end: s.start, state: rest, ...tag });
      spans.push(s);
      at = Math.max(at, s.end);
    }
    if (to > at) spans.push({ start: at, end: to, state: rest, ...tag });
  });
  return { basis: 'complete', revision: `compose:${revs.join('|')}`, spans };
}

/** The inventory of a model that evaluates in closed form at any time. */
export const ANALYTIC_INVENTORY: CoverageInventory = Object.freeze({ basis: 'analytic', revision: 'analytic', spans: Object.freeze([]) as readonly CoverageSpan[] });

/**
 * A streamed source's spans for one object: what is held (usable), and of
 * what its index covers but isn't held, what has actually been asked for
 * (loading) and what hasn't (not loaded).
 *
 * With the index (its `readinessAt`, and its kernels' `boundaries` where it
 * can give them), the index decides wherever it covers, exactly as the exact
 * availability answer does (it never asks SPICE where the index says a
 * covering file is pending, absent or failed): so the timeline and the
 * readout can't disagree because the pool happens to hold the same time from
 * another file. Every kernel's own start and end is a cut, so a file that
 * starts and ends inside one union window still changes the spans there.
 */
export function archiveSpans(
  held: readonly CoverageInterval[], indexed: readonly CoverageInterval[] | undefined,
  requested: readonly CoverageInterval[] | undefined, extra: Partial<CoverageSpan>,
  index?: {
    readinessAt(et: number): 'resident' | 'pending' | 'absent' | 'failed' | 'uncovered';
    boundaries?(): readonly number[];
  },
): CoverageSpan[] {
  const tag = extra.sourceId ? { sourceId: extra.sourceId } : {};
  const readiness = index ? (et: number) => index.readinessAt(et) : undefined;
  if (indexed && readiness) {
    const cuts = new Set<number>(index?.boundaries?.() ?? []);
    for (const list of [held, indexed, requested ?? []]) for (const w of list) { cuts.add(w.start); cuts.add(w.end); }
    const points = [...cuts].sort((x, y) => x - y);
    const inside = (list: readonly CoverageInterval[], et: number) => list.some(w => et >= w.start && et <= w.end);
    const out: CoverageSpan[] = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const start = points[i], end = points[i + 1], mid = (start + end) / 2;
      const isHeld = inside(held, mid);
      let state: CoverageSpanState | null;
      if (!inside(indexed, mid)) state = isHeld ? 'usable' : null;
      else {
        const r = readiness(mid);
        state = r === 'pending' ? 'loading' : r === 'absent' ? 'not-loaded' : r === 'failed' ? 'failed'
          : isHeld ? 'usable' : requested && inside(requested, mid) ? 'loading' : 'not-loaded';
      }
      if (!state) continue;
      const last = out[out.length - 1];
      if (last && last.state === state && last.end >= start) out[out.length - 1] = { ...last, end };
      else out.push(state === 'usable' ? { ...extra, start, end, state } : { start, end, state, ...tag });
    }
    return out;
  }
  const out: CoverageSpan[] = usableSpans(held, extra);
  if (indexed) {
    const missing = subtractCoverage(indexed, held);
    const loading = requested?.length ? intersectCoverage(missing, requested) : [];
    const idle = loading.length ? subtractCoverage(missing, loading) : missing;
    for (const w of loading) out.push({ start: w.start, end: w.end, state: 'loading', ...tag });
    for (const w of idle) out.push({ start: w.start, end: w.end, state: 'not-loaded', ...tag });
  }
  return out.sort((x, y) => x.start - y.start);
}

