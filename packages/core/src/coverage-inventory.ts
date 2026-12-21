import type { CoverageInterval } from './availability.js';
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
 *
 * Time outside every span has no known data. A model that can't say where
 * its data is without evaluating it reports `undetermined`, which is not a
 * gap.
 */
export type CoverageSpanState = 'usable' | 'not-loaded' | 'loading' | 'failed' | 'stale' | 'gap';

export interface CoverageSpan {
  readonly start: number;
  readonly end: number;
  readonly state: CoverageSpanState;
  readonly sourceId?: string;
  /** The supplying product's declared classification; absent when not specified. */
  readonly classification?: DataProvenance['classification'];
  readonly message?: string;
}

export interface CoverageInventory {
  /** Sorted, non-overlapping. */
  readonly spans: readonly CoverageSpan[];
  /**
   * `declared`: the spans are the model's own declared or held intervals.
   * `bounds`: only a start and end are known; the span between is assumed usable.
   * `continuous`: an analytic model, usable at any time.
   * `undetermined`: the model can't say without evaluating state.
   */
  readonly basis: 'declared' | 'bounds' | 'continuous' | 'undetermined';
  /** Changes whenever the spans can have changed; equal revisions, equal spans. */
  readonly revision: string;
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
