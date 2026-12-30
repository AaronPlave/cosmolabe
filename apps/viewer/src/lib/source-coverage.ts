/**
 * The data coverage track (#344): for one entity, where position and
 * attitude data is available, and what the product declares about it.
 *
 * Two answers, kept apart:
 *
 * - Across the window (drawing): each channel's cached coverage inventory
 *   (`Universe.coverageInventory`, composed per arc for composite
 *   trajectories and rotations), re-read only when kernels, the streamed
 *   buffer or host data change. Nothing is evaluated, sampled or fetched.
 * - At the inspected time (readout): the viewer's own exact availability
 *   (`Universe.stateAvailability`), one bounded read per time, which follows
 *   the active arc's centre and frame chain. The inventory state at that time
 *   is shown beside it as context.
 *
 * Inventory states claim no more than metadata: loaded (the model holds
 * data), expected coverage (a range the catalog or the model declares,
 * not verified as held), not loaded, loading, failed, no data, and unknown
 * where metadata can't establish it. A body whose own data is loaded but
 * whose centre at that time has none is a dependency state of its own,
 * naming the centre and its state (checked one level, against the centre
 * active in that span).
 *
 * Provenance is what the product declares (`classification`); a product that
 * declares none is "source not specified".
 */
import type { CoverageInventory, CoverageSpan, Universe } from '@cosmolabe/core';

export type CoverageState = 'usable' | 'analytic' | 'declared' | 'dependency' | 'not-loaded' | 'loading' | 'problem' | 'gap' | 'undetermined';
export type SourceChannel = 'position' | 'attitude';

/** Follows the camera's tracked entity instead of naming one. */
export const FOLLOW_TRACKED = '@tracked';
export function sourceTrackId(entity: string): string { return `source:${entity}`; }

export interface Band {
  start: number;
  end: number;
  state: CoverageState;
  /** Usable data the product calls predicted or simulated (drawn hatched). */
  notMeasured?: boolean;
  classification?: string;
  sourceId?: string;
  message?: string;
  /** Several spans narrower than a pixel, merged: zoom in for detail. */
  merged?: boolean;
  /** Internal to `toPixels`: the band holding the playhead, kept as itself. */
  pinned?: boolean;
  /** The body positions are relative to here (a composite arc's centre). */
  center?: string;
  /** For `dependency`: the centre's own state there. */
  centerState?: CoverageState;
}

/**
 * Plain statuses, the same words on bands, legend and readouts (#344
 * re-review): Loaded, Not loaded (known data, not asked for), Loading (an
 * actual request), No data (a known gap), Expected coverage (a declared
 * range not verified as held), Coverage unknown, Load failed. Analytic
 * models, and data whose centre is missing, are named for what they are.
 */
export const STATE_LABELS: Record<CoverageState, string> = {
  usable: 'Loaded',
  analytic: 'Analytic, always available',
  declared: 'Expected coverage',
  dependency: 'Centre missing',
  'not-loaded': 'Not loaded',
  loading: 'Loading',
  problem: 'Load failed',
  gap: 'No data',
  undetermined: 'Coverage unknown',
};

const CLASS_WORDS: Record<string, string> = {
  reconstructed: 'reconstructed', planned: 'predicted', synthetic: 'simulated', exploratory: 'simulated', authoritative: 'host-authoritative',
};

function fromSpan(s: CoverageSpan, basis: CoverageInventory['basis']): Band {
  const raw: CoverageState = s.state === 'failed' || s.state === 'stale' ? 'problem' : s.state === 'unknown' ? 'undetermined' : s.state;
  const state: CoverageState = raw === 'usable' && basis === 'bounds' ? 'declared' : raw;
  const band: Band = { start: s.start, end: s.end, state };
  if (s.classification) band.classification = s.classification;
  if (state === 'usable' && (s.classification === 'planned' || s.classification === 'synthetic' || s.classification === 'exploratory')) band.notMeasured = true;
  if (s.sourceId) band.sourceId = s.sourceId;
  if (s.message) band.message = s.message;
  if (s.center) band.center = s.center;
  return band;
}

/** How to read time a channel's inventory doesn't cover. */
export interface CoverageContext {
  /** A streamed scene: the loaded pool isn't the whole archive. */
  streaming: boolean;
  /** The body's own existence window. */
  existence?: { start?: number; end?: number };
  /** The body's static parent, the centre where a span names none. */
  center?: string | null;
  /** A centre's position inventory, from the shared cache (one level of the chain). */
  inventoryOf?: (body: string) => CoverageInventory | null;
}

function restOf(inv: CoverageInventory, ctx: CoverageContext): Band {
  if (inv.basis === 'analytic') return { start: 0, end: 0, state: 'analytic', message: 'An analytic model: evaluated at any time, with no data to load.' };
  if (inv.basis === 'undetermined' || inv.basis === 'continuous') {
    return { start: 0, end: 0, state: 'undetermined', message: 'The model declares no coverage; whether it holds data here is not established.' };
  }
  // The source's index is complete for this body: outside its spans, a gap.
  if (inv.basis === 'complete') return { start: 0, end: 0, state: 'gap' };
  if (inv.basis === 'declared') {
    return { start: 0, end: 0, state: 'undetermined', message: ctx.streaming ? 'Not in the loaded files; a file the scene hasn\'t loaded may hold it.' : 'Outside what the source declares; not established.' };
  }
  return { start: 0, end: 0, state: 'gap' };
}

/** The exact state at `et` from the cached spans: no window, no zoom, no pixels. */
export function exactAt(inv: CoverageInventory | null | undefined, et: number, ctx: CoverageContext): Band | null {
  if (!inv) return null;
  const ex = ctx.existence;
  if (ex && ((ex.start != null && et < ex.start) || (ex.end != null && et > ex.end))) {
    return { start: et, end: et, state: 'gap', message: 'Outside the body\'s existence in the catalog.' };
  }
  const spans = inv.spans;
  // The span holding `et`, half-open [start, end); a span's end holds `et`
  // only when no later span starts there.
  let lo = 0, hi = spans.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (spans[mid]!.end <= et) lo = mid + 1; else hi = mid; }
  let hit: CoverageSpan | undefined = spans[lo] && spans[lo]!.start <= et ? spans[lo] : undefined;
  if (!hit && lo > 0 && spans[lo - 1]!.end === et) hit = spans[lo - 1];
  const band = hit ? fromSpan(hit, inv.basis) : { ...restOf(inv, ctx), start: et, end: et };
  return withFallback(withCenter(band, et, ctx), inv);
}

/** Where the model has no data but evaluates in a fallback frame, say what the scene shows there. */
function withFallback(band: Band, inv: CoverageInventory): Band {
  if (!inv.fallbackFrame || band.state !== 'gap') return band;
  return { ...band, message: `No data here; the scene shows the fallback frame ${inv.fallbackFrame} instead.` };
}

/** The centre a band's positions are relative to: the span's own (the active arc's), else the parent. */
const centerOf = (band: Band, ctx: CoverageContext) => band.center ?? ctx.center ?? null;

/** The centre's own state at `et`, from its inventory: what a dependency band names. */
function centerStateAt(inv: CoverageInventory, et: number): CoverageState {
  const s = inv.spans.find(x => x.start <= et && et <= x.end);
  if (s) return fromSpan(s, inv.basis).state;
  return inv.basis === 'complete' ? 'gap' : 'undetermined';
}

const CENTER_WORDS: Partial<Record<CoverageState, string>> = {
  'not-loaded': 'is not loaded', loading: 'is loading', problem: 'failed to load', gap: 'has no data', declared: 'is only expected, not loaded',
};

function dependencyBand(band: Band, name: string, state: CoverageState): Band {
  return {
    ...band, state: 'dependency', centerState: state,
    message: `Loaded, but its centre here, ${name}, ${CENTER_WORDS[state] ?? 'has no data loaded'}.`,
  };
}

/** Loaded data for a body whose active centre has none there is a dependency state, naming the centre and its state. */
function withCenter(band: Band, et: number, ctx: CoverageContext): Band {
  const name = centerOf(band, ctx);
  if (band.state !== 'usable' || !name || !ctx.inventoryOf) return band;
  const inv = ctx.inventoryOf(name);
  if (!inv || inv.basis === 'continuous' || inv.basis === 'undetermined' || inv.basis === 'analytic') return band;
  if (inv.spans.some(s => (s.state === 'usable' || s.state === 'analytic') && s.start <= et && et <= s.end)) return band;
  return dependencyBand(band, name, centerStateAt(inv, et));
}

/**
 * One channel's bands over [start, end], for drawing only: the inventory's
 * spans, the rest read by `ctx`, clipped to the body's existence. Scene-wide
 * readiness is never folded in.
 */
export function channelBands(inv: CoverageInventory | null | undefined, start: number, end: number, ctx: CoverageContext = { streaming: false }): Band[] {
  if (!(end > start) || !inv) return [];
  const rest = restOf(inv, ctx);
  if (inv.basis === 'continuous' || inv.basis === 'analytic') return clipExistence([{ ...rest, start, end }], ctx, start, end);
  const own: Band[] = [];
  const spans = inv.spans;
  let lo = 0, hi = spans.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (spans[mid]!.end < start) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < spans.length && spans[i]!.start <= end; i++) {
    const b = fromSpan(spans[i]!, inv.basis);
    own.push({ ...b, start: Math.max(start, b.start), end: Math.min(end, b.end) });
  }
  const out: Band[] = [];
  let at = start;
  for (const b of own) {
    if (b.start > at) out.push({ ...rest, start: at, end: b.start });
    out.push(b);
    at = Math.max(at, b.end);
  }
  if (end > at) out.push({ ...rest, start: at, end });
  // A zero-width span (two files' touching ends) is no stretch of time:
  // never drawn as a 1 px tick.
  return clipExistence(splitByCenter(out, ctx), ctx, start, end).filter(b => b.end > b.start).map(b => withFallback(b, inv));
}

/** Loaded stretches whose active centre holds nothing are drawn as a dependency, as `exactAt` reads them. */
function splitByCenter(bands: Band[], ctx: CoverageContext): Band[] {
  if (!ctx.inventoryOf) return bands;
  const out: Band[] = [];
  for (const b of bands) {
    const name = centerOf(b, ctx);
    const inv = b.state === 'usable' && name ? ctx.inventoryOf(name) : null;
    if (!inv || inv.basis === 'continuous' || inv.basis === 'undetermined' || inv.basis === 'analytic') { out.push(b); continue; }
    const held = inv.spans.filter(s => s.state === 'usable' || s.state === 'analytic');
    // The missing stretch, split where the centre's own state changes, so a
    // centre that is loading reads apart from one that is not loaded.
    const missing = (from: number, to: number) => {
      const cuts = [from, ...inv.spans.flatMap(s => [s.start, s.end]).filter(t => t > from && t < to), to];
      for (let i = 0; i + 1 < cuts.length; i++) {
        const piece = dependencyBand({ ...b, start: cuts[i]!, end: cuts[i + 1]! }, name!, centerStateAt(inv, (cuts[i]! + cuts[i + 1]!) / 2));
        const last = out[out.length - 1];
        if (last && last.state === 'dependency' && last.centerState === piece.centerState && last.end === piece.start) out[out.length - 1] = { ...last, end: piece.end };
        else out.push(piece);
      }
    };
    let at = b.start;
    for (const h of held) {
      if (h.end <= at || h.start >= b.end) continue;
      if (h.start > at) missing(at, h.start);
      out.push({ ...b, start: Math.max(at, h.start), end: Math.min(b.end, h.end) });
      at = Math.min(b.end, h.end);
    }
    if (at < b.end) missing(at, b.end);
  }
  return out;
}

function clipExistence(bands: Band[], ctx: CoverageContext, start: number, end: number): Band[] {
  const ex = ctx.existence;
  if (!ex) return bands;
  const lo = Math.max(start, ex.start ?? -Infinity), hi = Math.min(end, ex.end ?? Infinity);
  const out: Band[] = [];
  if (lo > start) out.push({ start, end: Math.min(lo, end), state: 'gap', message: 'Outside the body\'s existence in the catalog.' });
  for (const b of bands) {
    const s = Math.max(b.start, lo), e = Math.min(b.end, hi);
    if (e > s) out.push({ ...b, start: s, end: e });
  }
  if (hi < end) out.push({ start: Math.max(hi, start), end, state: 'gap', message: 'Outside the body\'s existence in the catalog.' });
  return out;
}

const PRIORITY: Record<CoverageState, number> = { problem: 7, loading: 6, gap: 5, 'not-loaded': 4, dependency: 3, undetermined: 2, declared: 1, usable: 0, analytic: 0 };

/**
 * Bands merged to the screen: runs of bands narrower than a pixel become
 * one, marked `merged`, with the most important state among them, so the row
 * never looks more continuous (or more broken) than it is, and the DOM stays
 * bounded by the width.
 */
export function toPixels(bands: readonly Band[], start: number, end: number, widthPx: number, pin?: number): Band[] {
  if (!(end > start) || !(widthPx > 0)) return [...bands];
  const px = (end - start) / widthPx;
  // The band holding the playhead (its index in `bands`) is never merged or
  // folded away, however narrow (#344 Dec 27): the row at the playhead must
  // say what its readout says, as a hairline if need be.
  const pinned = pin != null ? bands[pin] : undefined;
  const out: Band[] = [];
  for (const b of bands) {
    const last = out[out.length - 1];
    const narrow = b.end - b.start < px;
    const holdsPin = b === pinned || (!!last && last.pinned);
    if (b === pinned) { out.push({ ...b, pinned: true }); continue; }
    if (last && narrow && !holdsPin && (last.merged || last.end - last.start < px) && b.start - last.end <= px) {
      const keep = PRIORITY[b.state] > PRIORITY[last.state] ? b : last;
      out[out.length - 1] = { ...keep, start: last.start, end: b.end, merged: true };
    } else if (last && !narrow && !last.merged && last.state === b.state && last.end === b.start && !!last.notMeasured === !!b.notMeasured
      && last.classification === b.classification && last.sourceId === b.sourceId && last.center === b.center && last.centerState === b.centerState) {
      out[out.length - 1] = { ...last, end: b.end };
    } else {
      out.push({ ...b });
    }
  }
  // A lone band narrower than a pixel between wider ones (a few seconds of
  // loaded attitude inside a month of not-loaded files) is folded into a
  // neighbour that matters at least as much, so it never draws as a 1 px
  // tick. A narrow band that matters more (a failure, a load in progress)
  // keeps its mark. Exact readouts read the inventory, not these bands.
  const folded: Band[] = [];
  for (let i = 0; i < out.length; i++) {
    const b = out[i]!;
    const narrow = b.end - b.start < px && !b.merged && !b.pinned;
    const prev = folded[folded.length - 1];
    const next = out[i + 1];
    if (narrow && prev && !prev.pinned && PRIORITY[prev.state] >= PRIORITY[b.state] && prev.end >= b.start - px) {
      // Absorbed, not marked: a sliver folded into a long band must not
      // dress the whole band as something else (#344 Dec 30).
      folded[folded.length - 1] = { ...prev, end: b.end };
      continue;
    }
    if (narrow && next && !next.pinned && PRIORITY[next.state] >= PRIORITY[b.state] && next.start <= b.end + px) {
      out[i + 1] = { ...next, start: b.start };
      continue;
    }
    folded.push(b);
  }
  return folded.map(({ pinned: _p, ...b }) => b);
}

/** Index of the band holding `et` in a sorted, non-overlapping list, or undefined. */
export function bandIndexAt(bands: readonly Band[], et: number): number | undefined {
  let lo = 0, hi = bands.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, b = bands[mid]!;
    if (et < b.start) hi = mid - 1;
    else if (et > b.end) lo = mid + 1;
    else return mid;
  }
  return undefined;
}

/**
 * Per-entity inventories, shared by every row: re-read only when `revision`
 * (the scene's kernel and host-data revisions) changes.
 */
type EntityInventory = ReturnType<Universe['coverageInventory']>;
export class CoverageCache {
  private readonly entries = new Map<string, { revision: string; value: EntityInventory }>();
  /** Inventory reads since creation: for tests and diagnostics. */
  reads = 0;
  get(universe: Universe, body: string, revision: string) {
    const hit = this.entries.get(body);
    if (hit && hit.revision === revision) return hit.value;
    this.reads++;
    const value = universe.coverageInventory(body);
    this.entries.set(body, { revision, value });
    return value;
  }
  clear() { this.entries.clear(); }
}
export const coverageCache = new CoverageCache();

/**
 * Exact answers at one time, shared by every row and channel that asks for
 * the same body, time and revision (two rows following one body, a row and
 * its channels, a redraw at an unchanged time): one `stateAvailability` read
 * each. The time is never rounded, so the answer is the scene's own.
 */
export class ExactCache {
  private readonly entries = new Map<string, { position: ExactChannel; attitude?: ExactChannel } | null>();
  /** Availability reads since creation: for tests and measurements. */
  reads = 0;
  constructor(private readonly limit = 64) {}
  get(universe: Universe, body: string, et: number, revision: string) {
    const key = `${revision}|${body}|${et}`;
    if (this.entries.has(key)) {
      const hit = this.entries.get(key)!;
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    this.reads++;
    let value: { position: ExactChannel; attitude?: ExactChannel } | null = null;
    try {
      const r = universe.stateAvailability(body, et);
      type Answer = { available: boolean; reason?: string; message?: string; classification?: string; fallbackFrame?: string; dependencies?: readonly { body: string; availability: Answer }[] };
      const pick = (x: Answer | undefined): ExactChannel | undefined => {
        if (!x) return undefined;
        const out: ExactChannel = { available: x.available, reason: x.reason, message: x.message, classification: x.classification };
        if (x.fallbackFrame) out.fallbackFrame = x.fallbackFrame;
        const dep = x.dependencies?.[0];
        if (dep) out.dependency = { body: dep.body, answer: pick(dep.availability)! };
        return out;
      };
      value = { position: pick(r.position)!, ...(r.attitude ? { attitude: pick(r.attitude) } : {}) };
    } catch { value = null; }
    this.entries.set(key, value);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }
  clear() { this.entries.clear(); }
}
export const exactCache = new ExactCache();

/** One channel's exact answer at the inspected time, from the viewer's own availability. */
export interface ExactChannel {
  available: boolean;
  reason?: string;
  message?: string;
  classification?: string;
  /** Available only in the rotation's fallback frame (a rest pose), not the primary attitude. */
  fallbackFrame?: string;
  /** For `dependency`: the body that fails and its own answer. */
  dependency?: { body: string; answer: ExactChannel };
}

/** The inventory state for one channel, in words, with the declared source when loaded. */
export function bandText(b: Band | null): string {
  if (!b) return STATE_LABELS.undetermined;
  if (b.state === 'usable') return b.classification ? `Loaded · ${CLASS_WORDS[b.classification] ?? b.classification}` : 'Loaded';
  return STATE_LABELS[b.state];
}

/** The longer description of an inventory band, for details and screen readers. */
export function bandDetail(b: Band, channel: SourceChannel): string {
  const what = channel === 'position' ? 'Position' : 'Attitude';
  const parts = [`${what} coverage: ${STATE_LABELS[b.state]}`];
  if (b.state === 'usable') parts.push(b.classification ? `declared ${CLASS_WORDS[b.classification] ?? b.classification}` : 'source not specified');
  if (b.center && channel === 'position') parts.push(`relative to ${b.center}`);
  if (b.sourceId) parts.push(b.sourceId);
  if (b.message) parts.push(b.message);
  if (b.merged) parts.push('several changes narrower than the screen can show here');
  return parts.join(' · ');
}

/** An exact channel answer in plain words. */
export function exactText(x: ExactChannel | null | undefined, band?: Band | null): string {
  if (!x) return 'Not checked';
  if (x.available) {
    if (x.fallbackFrame) return `Fallback frame ${x.fallbackFrame}`;
    if (band?.state === 'analytic') return STATE_LABELS.analytic;
    // Evaluated here, but the model declares no coverage: say both, so the
    // readout never reads "Loaded" beside a "Coverage unknown" band.
    if (band?.state === 'undetermined') return 'Evaluates here, coverage not declared';
    return STATE_LABELS.usable;
  }
  switch (x.reason) {
    case 'pending': return STATE_LABELS.loading;
    case 'not-loaded': return STATE_LABELS['not-loaded'];
    case 'load-failed': case 'error': return STATE_LABELS.problem;
    case 'gap': case 'before-coverage': case 'after-coverage': return STATE_LABELS.gap;
    case 'dependency': return x.dependency ? `${STATE_LABELS.dependency}: ${x.dependency.body} ${exactText(x.dependency.answer).toLowerCase()}` : STATE_LABELS.dependency;
    default: return 'Unavailable';
  }
}

/**
 * The row's concise readout from exact answers at the inspected time. `a`
 * is undefined when the body has no attitude model, which differs from
 * attitude being unavailable.
 */
export function primaryText(p: ExactChannel | null, a: ExactChannel | null | undefined, attitudeBand?: Band | null): string {
  if (!p) return 'Coverage unknown';
  if (p.available && a?.available) return 'Position + attitude';
  // Short enough for the rail (#344 Dec 30): "Position" where the body has
  // no attitude model at all, "Position only" where attitude is unavailable.
  // The detail says which.
  if (p.available) return a === undefined ? 'Position' : 'Position only';
  // An analytic rotation is always available: it says nothing about data, so
  // the summary is the position's own state, not "Attitude only".
  if (a?.available && attitudeBand?.state !== 'analytic') return 'Attitude only';
  return exactText(p);
}

/**
 * The full readout: the exact answer per channel (what the scene can evaluate
 * now, with its reason), then the inventory's context. A statement about the
 * scene is made only from the exact answer, never from incomplete metadata.
 */
export function detailLines(p: ExactChannel | null, a: ExactChannel | null | undefined, invP: Band | null, invA: Band | null | undefined): string[] {
  const lines: string[] = [];
  lines.push(`Position: ${exactText(p, invP)}${p?.message && (!p.available || p.fallbackFrame) ? ` (${p.message})` : ''}`);
  lines.push(a === undefined ? 'Attitude: no attitude model for this body' : `Attitude: ${exactText(a, invA)}${a?.message && (!a.available || a.fallbackFrame) ? ` (${a.message})` : ''}`);
  const cls = p?.classification ?? invP?.classification;
  lines.push(cls ? `Source declared ${CLASS_WORDS[cls] ?? cls}` : 'Source not specified by the product');
  if (invP) lines.push(bandDetail(invP, 'position'));
  if (invA) lines.push(bandDetail(invA, 'attitude'));
  return lines;
}

/** The band at `et`, if any. */
export function bandAt(bands: readonly Band[], et: number): Band | null {
  for (const b of bands) if (et >= b.start && et <= b.end) return b;
  return null;
}
