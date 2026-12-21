/**
 * The source and coverage track (#344 owner review, section 4).
 *
 * An optional row per entity that says, across the visible window, where its
 * position and attitude come from and whether they can be shown. Two things
 * are kept apart on purpose:
 *
 * - **Provenance**: what kind of product supplies the state there
 *   (reconstructed, predicted, simulated, or unknown). Read only from the
 *   classification the supplying product declares through `StateAvailability`.
 *   It is never inferred from the time relative to the playhead, a NAIF ID, a
 *   file extension or a cache hit: a product that declares nothing is
 *   `unknown`, and an `authoritative` host product that does not say whether
 *   it is measured or planned is `unknown` too.
 * - **Readiness**: whether the state can be evaluated now (resident), is on
 *   its way (pending), is not loaded (not fetched), failed, has gone stale, has
 *   a gap, or does not exist there (unavailable).
 *
 * Coverage first: each channel is walked interval by interval along the
 * coverage windows its own models report (SPK windows, declared CK coverage,
 * host sample runs, interpolated records), so a gap or source change is found
 * however narrow it is. Only where a model reports no coverage is the channel
 * sampled, and those spans are marked `sampled`: drawn and described as
 * approximate, never as established coverage. Reads are metadata only:
 * `Universe.stateAvailability` never starts a fetch.
 *
 * Readiness is the entity's own. The scene's kernel buffer is not laid over
 * a row (it is scene-wide and says nothing about one body); it is used only
 * to call an evaluation that failed where the scene has not loaded its data
 * `unresolved` rather than failed.
 */
import type { StateAvailability, UnavailableReason } from '@cosmolabe/core';

export type SourceClass = 'reconstructed' | 'predicted' | 'simulated' | 'unknown';
export type SourceChannel = 'position' | 'attitude';
export type Readiness = 'resident' | 'unresolved' | 'pending' | 'failed' | 'stale' | 'gap' | 'unavailable';

/** Follows the camera's tracked entity instead of naming one. */
export const FOLLOW_TRACKED = '@tracked';

export function sourceTrackId(entity: string): string { return `source:${entity}`; }

/** One span of one channel with a single provenance and readiness. */
export interface SourceSegment {
  start: number;
  end: number;
  /** Null where nothing can be evaluated: no provenance is claimed there. */
  cls: SourceClass | null;
  readiness: Readiness;
  reason?: UnavailableReason;
  sourceId?: string;
  message?: string;
  /** The product's own classification word, for the hover card. */
  declared?: string;
  /** Found by sampling where no coverage windows were reported: approximate. */
  sampled?: boolean;
}

/** A span of the combined row: both channels agree, or they do not. */
export interface CombinedSegment {
  start: number;
  end: number;
  /** One class when every channel present agrees; `mixed` when they differ. */
  cls: SourceClass | 'mixed' | null;
  /** True when one channel can be shown and another cannot. */
  partial: boolean;
  /** Either channel was found by sampling here: approximate. */
  sampled: boolean;
  readiness: Readiness;
  position: SourceSegment | null;
  attitude: SourceSegment | null;
}

export const SOURCE_CLASS_LABELS: Record<SourceClass | 'mixed', string> = {
  reconstructed: 'Reconstructed',
  predicted: 'Predicted',
  simulated: 'Simulated',
  unknown: 'Unknown provenance',
  mixed: 'Mixed: position and attitude differ',
};

export const READINESS_LABELS: Record<Readiness, string> = {
  resident: 'Resident',
  unresolved: 'Not resolved: scene data not loaded',
  pending: 'Pending',
  failed: 'Failed',
  stale: 'Stale',
  gap: 'Gap',
  unavailable: 'Unavailable',
};

/** The product's declared classification, mapped without inference. */
export function sourceClass(a: StateAvailability): SourceClass {
  switch (a.classification ?? a.provenance?.classification) {
    case 'reconstructed': return 'reconstructed';
    case 'planned': return 'predicted';
    case 'synthetic':
    case 'exploratory': return 'simulated';
    // `authoritative` says who supplied it, not whether it was measured.
    default: return 'unknown';
  }
}

/** Whether, and why not, a state can be shown, from its availability alone. */
export function readinessOf(a: StateAvailability): Readiness {
  if (a.available) return 'resident';
  switch (a.reason) {
    case 'pending': return 'pending';
    case 'gap': return 'gap';
    case 'stale':
    case 'disconnected': return 'stale';
    case 'error': return 'failed';
    default: return 'unavailable';
  }
}

function segmentOf(a: StateAvailability, start: number, end: number): SourceSegment {
  const seg: SourceSegment = { start, end, cls: a.available ? sourceClass(a) : null, readiness: readinessOf(a) };
  if (a.reason) seg.reason = a.reason;
  if (a.sourceId) seg.sourceId = a.sourceId;
  if (a.message) seg.message = a.message;
  const declared = a.classification ?? a.provenance?.classification;
  if (declared) seg.declared = declared;
  return seg;
}

function sameKind(a: SourceSegment, b: SourceSegment): boolean {
  return a.cls === b.cls && a.readiness === b.readiness && a.reason === b.reason && a.sourceId === b.sourceId
    && !!a.sampled === !!b.sampled;
}

/**
 * One channel's segments over [start, end], from `samples` evaluations of
 * `at`, merging neighbours that agree. A boundary between two samples that
 * disagree is refined by bisection, so an edge lands within
 * `(end - start) / samples / 2^refine` of where the data changes. A change
 * narrower than the sample spacing can be missed; `samples` bounds the cost.
 */
export function sampleChannel(
  at: (et: number) => StateAvailability | undefined,
  start: number,
  end: number,
  samples = 160,
  refine = 6,
): SourceSegment[] | null {
  if (!(end > start) || samples < 2) return null;
  const step = (end - start) / (samples - 1);
  const first = at(start);
  if (!first) return null;
  const out: SourceSegment[] = [];
  let cur = segmentOf(first, start, start);
  let prevEt = start;
  for (let i = 1; i < samples; i++) {
    const et = i === samples - 1 ? end : start + i * step;
    const a = at(et);
    if (!a) return null;
    const seg = segmentOf(a, et, et);
    if (sameKind(seg, cur)) { prevEt = et; continue; }
    // Bisect between the last agreeing sample and this one.
    let lo = prevEt, hi = et;
    for (let k = 0; k < refine; k++) {
      const mid = (lo + hi) / 2;
      const m = at(mid);
      if (m && sameKind(segmentOf(m, mid, mid), cur)) lo = mid; else hi = mid;
    }
    out.push({ ...cur, end: hi });
    cur = { ...seg, start: hi };
    prevEt = et;
  }
  out.push({ ...cur, end });
  return out;
}

const READINESS_RANK: Record<Readiness, number> = {
  resident: 0, pending: 1, unresolved: 2, stale: 3, gap: 4, unavailable: 5, failed: 6,
};

/** The worse of two readiness states, for a span covered by both. */
export function worseReadiness(a: Readiness, b: Readiness): Readiness {
  return READINESS_RANK[a] >= READINESS_RANK[b] ? a : b;
}

/**
 * Where an entity's own evaluation failed while the scene's data for that
 * time is not loaded (`notLoaded`), the failure can't be told apart from
 * missing data: call it unresolved. Nothing else in the row changes; a span
 * the entity can evaluate stays resident whatever the scene buffer says.
 */
export function markUnresolved(
  segments: readonly SourceSegment[],
  notLoaded: readonly { start: number; end: number }[] | null,
): SourceSegment[] {
  if (!notLoaded?.length) return [...segments];
  const out: SourceSegment[] = [];
  for (const seg of segments) {
    if (seg.readiness !== 'failed') { out.push(seg); continue; }
    let at = seg.start;
    for (const b of notLoaded) {
      const s = Math.max(seg.start, b.start), e = Math.min(seg.end, b.end);
      if (e <= s) continue;
      if (s > at) out.push({ ...seg, start: at, end: s });
      out.push({ ...seg, start: s, end: e, readiness: 'unresolved' });
      at = e;
    }
    if (seg.end > at) out.push({ ...seg, start: at, end: seg.end });
  }
  return mergeAdjacent(out);
}

/** Most coverage intervals walked in one window before the rest is sampled. */
export const MAX_COVERAGE_INTERVALS = 600;

/**
 * One channel over [start, end], coverage first (see the module comment).
 * `samples` is the budget for checking inside covered spans (for a source
 * or class change within one run) and for spans with no coverage windows.
 */
export function resolveChannel(
  at: (et: number) => StateAvailability | undefined,
  start: number,
  end: number,
  samples = 120,
): SourceSegment[] | null {
  if (!(end > start)) return null;
  const span = end - start;
  const eps = Math.max(1e-3, span * 1e-9);
  const out: SourceSegment[] = [];
  const budget = (a: number, b: number) => Math.max(2, Math.ceil(samples * (b - a) / span));
  let et = start;
  let walked = 0;
  while (et < end) {
    const a = at(et);
    if (!a) return null;
    const cover = a.coverage?.filter(c => c.end >= c.start) ?? [];
    const here = cover.find(c => et >= c.start && et <= c.end);
    if (walked++ < MAX_COVERAGE_INTERVALS && a.available && here) {
      // A covered run: check inside for a source or class change.
      const runEnd = Math.min(here.end, end);
      const inner = runEnd > et ? sampleChannel(at, et, runEnd, budget(et, runEnd)) : [segmentOf(a, et, runEnd)];
      if (!inner) return null;
      out.push(...inner);
      et = runEnd + eps;
      continue;
    }
    if (walked < MAX_COVERAGE_INTERVALS && !a.available && cover.length) {
      // Not evaluable here; the coverage says where the next run starts.
      const next = cover.map(c => c.start).filter(s => s > et).sort((x, y) => x - y)[0];
      const gapEnd = Math.min(next ?? end, end);
      out.push(segmentOf(a, et, gapEnd));
      et = next != null && next < end ? next : end;
      continue;
    }
    // No coverage reported (or too many intervals): sample, and say so.
    const rest = sampleChannel(at, et, end, budget(et, end));
    if (!rest) return null;
    out.push(...rest.map(s => ({ ...s, sampled: true })));
    break;
  }
  // Close the step taken past each run's end, then merge what agrees.
  for (let i = 0; i + 1 < out.length; i++) {
    if (out[i + 1]!.start - out[i]!.end <= 2 * eps) out[i]!.end = out[i + 1]!.start;
  }
  const last = out[out.length - 1];
  if (last) last.end = end;
  return mergeAdjacent(out);
}

/**
 * Per pixel bucket, whether the row changes inside it: a gap or source
 * change narrower than a pixel is drawn as a fragment mark rather than
 * hidden under its neighbours, so the row never looks more continuous than
 * it is.
 */
export function fragmentBuckets<T extends { start: number; end: number }>(segments: readonly T[], start: number, end: number, widthPx: number): { start: number; end: number }[] {
  if (!(end > start) || !(widthPx > 0)) return [];
  const px = (end - start) / widthPx;
  const out: { start: number; end: number }[] = [];
  for (const s of segments) {
    if (s.end - s.start >= px) continue;
    const last = out[out.length - 1];
    if (last && s.start - last.end <= px) last.end = Math.max(last.end, s.end);
    else out.push({ start: s.start, end: Math.max(s.end, s.start) });
  }
  return out;
}

function mergeAdjacent(list: SourceSegment[]): SourceSegment[] {
  const out: SourceSegment[] = [];
  for (const seg of list) {
    const last = out[out.length - 1];
    if (last && sameKind(last, seg) && last.end === seg.start) last.end = seg.end;
    else out.push({ ...seg });
  }
  return out;
}

function at<T extends { start: number; end: number }>(list: readonly T[] | null, et: number): T | null {
  if (!list) return null;
  for (const s of list) if (et >= s.start && et <= s.end) return s;
  return null;
}

/**
 * The combined row: one span per change in either channel. A span where the
 * channels' classes differ is `mixed`; where one can be shown and the other
 * cannot it is `partial`, and takes the worse readiness.
 */
export function combineChannels(position: readonly SourceSegment[], attitude: readonly SourceSegment[] | null): CombinedSegment[] {
  const edges = new Set<number>();
  for (const s of position) { edges.add(s.start); edges.add(s.end); }
  for (const s of attitude ?? []) { edges.add(s.start); edges.add(s.end); }
  const sorted = [...edges].sort((a, b) => a - b);
  const out: CombinedSegment[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!, b = sorted[i + 1]!;
    if (b <= a) continue;
    const mid = (a + b) / 2;
    const p = at(position, mid);
    const q = at(attitude, mid);
    const present = [p, q].filter((s): s is SourceSegment => s != null);
    if (!present.length) continue;
    const shown = present.filter(s => s.cls != null);
    const classes = new Set(shown.map(s => s.cls));
    const cls = shown.length === 0 ? null : classes.size > 1 ? 'mixed' : shown[0]!.cls;
    const partial = shown.length > 0 && shown.length < present.length;
    const readiness = present.map(s => s.readiness).reduce(worseReadiness);
    const last = out[out.length - 1];
    const sampled = !!(p?.sampled || q?.sampled);
    if (last && last.end === a && last.cls === cls && last.partial === partial && last.readiness === readiness && last.sampled === sampled
      && last.position?.sourceId === p?.sourceId && last.attitude?.sourceId === q?.sourceId) {
      last.end = b;
      continue;
    }
    out.push({ start: a, end: b, cls, partial, readiness, sampled, position: p, attitude: q });
  }
  return out;
}

/** A plain-language summary of a span, for the hover card and screen readers. */
export function describeSegment(seg: SourceSegment, channel: SourceChannel): string {
  const what = channel === 'position' ? 'Position' : 'Attitude';
  const parts = [`${what}: ${seg.cls ? SOURCE_CLASS_LABELS[seg.cls] : 'not available'}`];
  if (seg.readiness !== 'resident') parts.push(READINESS_LABELS[seg.readiness]);
  if (seg.sampled) parts.push('approximate: no coverage windows reported, found by sampling');
  if (seg.declared && seg.cls === 'unknown') parts.push(`declared ${seg.declared}`);
  if (seg.sourceId) parts.push(`source ${seg.sourceId}`);
  if (seg.message) parts.push(seg.message);
  return parts.join(' · ');
}
