/**
 * The data coverage track (#344): for one entity, is position and attitude
 * data held at this time, and what does its product declare about it?
 *
 * Metadata only. Each channel's spans come from the model's own coverage
 * inventory (`Universe.coverageInventory`: SPK windows in the loaded pool,
 * declared CK coverage, host sample runs and requests, interpolated
 * records), cached per entity and re-read only when kernels, the streamed
 * buffer or host data change. No state is evaluated, sampled or fetched.
 *
 * Exact answers and drawing are separate: `exactAt` reads the cached spans
 * at one time, independent of the window and the zoom; `channelBands` and
 * `toPixels` only draw. A readout never comes from merged pixels.
 *
 * States, each meaning one thing, and claiming no more than the metadata:
 *
 * - `usable` ("Data held"): the model holds data for this body here. Not a
 *   proof that every centre and frame it depends on resolves: one level of
 *   centre is checked (`declared` where the centre has none), deeper
 *   chains are not.
 * - `declared`: the catalog declares data here (trajectory bounds), but
 *   nothing shows it is held.
 * - `not-loaded`: the body's own source knows of data that isn't loaded.
 * - `loading`: a request for this body's own data is queued or in flight.
 * - `problem` ("Failed"): this body's own request failed, or its feed went quiet.
 * - `gap`: no data, in an eager scene or outside the body's existence.
 * - `undetermined` ("Unknown"): coverage can't be established from
 *   metadata. In a streamed scene, time outside the loaded pool that the
 *   body's own archive index doesn't cover is this, unless that index is
 *   complete (then a gap). Known coverage that isn't loaded comes from the
 *   body's own index (`not-loaded`); the scene's readiness is never
 *   attributed to one body (it is in the transport's readiness strip).
 *
 * Provenance is what the product declares (`classification`); a product that
 * declares none is "source not specified".
 */
import type { CoverageInventory, CoverageSpan, Universe } from '@cosmolabe/core';

export type CoverageState = 'usable' | 'declared' | 'not-loaded' | 'loading' | 'problem' | 'gap' | 'undetermined';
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
}

export const STATE_LABELS: Record<CoverageState, string> = {
  usable: 'Data held',
  declared: 'Declared, not shown held',
  'not-loaded': 'Not loaded',
  loading: 'Loading',
  problem: 'Failed',
  gap: 'No data',
  undetermined: 'Unknown',
};

const CLASS_WORDS: Record<string, string> = {
  reconstructed: 'reconstructed', planned: 'predicted', synthetic: 'simulated', exploratory: 'simulated', authoritative: 'host-authoritative',
};

function fromSpan(s: CoverageSpan, basis: CoverageInventory['basis']): Band {
  const raw: CoverageState = s.state === 'failed' || s.state === 'stale' ? 'problem' : s.state;
  const state: CoverageState = raw === 'usable' && basis === 'bounds' ? 'declared' : raw;
  const band: Band = { start: s.start, end: s.end, state };
  if (s.classification) band.classification = s.classification;
  if (state === 'usable' && (s.classification === 'planned' || s.classification === 'synthetic' || s.classification === 'exploratory')) band.notMeasured = true;
  if (s.sourceId) band.sourceId = s.sourceId;
  if (s.message) band.message = s.message;
  return band;
}

/** How to read time a channel's inventory doesn't cover. */
export interface CoverageContext {
  /** A streamed scene: the loaded pool isn't the whole archive. */
  streaming: boolean;
  /** The body's own existence window. */
  existence?: { start?: number; end?: number };
  /** The centre's position inventory (one level of the chain), when known. */
  center?: { name: string; inventory: CoverageInventory | null } | null;
}

function restOf(inv: CoverageInventory, ctx: CoverageContext): Band {
  if (inv.basis === 'undetermined' || inv.basis === 'continuous') {
    return { start: 0, end: 0, state: 'undetermined', message: 'The model declares no coverage; whether it holds data here is not established.' };
  }
  // The source's index is complete for this body: outside its spans, a gap.
  if (inv.basis === 'complete') return { start: 0, end: 0, state: 'gap' };
  if (ctx.streaming && inv.basis === 'declared') {
    return { start: 0, end: 0, state: 'undetermined', message: 'Not in the loaded files; a file the scene hasn\'t loaded may hold it.' };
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
  return withCenter(band, et, ctx);
}

/** Data held for a body whose centre has none there is declared, not held. */
function withCenter(band: Band, et: number, ctx: CoverageContext): Band {
  const c = ctx.center;
  if (band.state !== 'usable' || !c?.inventory || c.inventory.basis === 'continuous' || c.inventory.basis === 'undetermined') return band;
  const held = c.inventory.spans.some(s => s.state === 'usable' && s.start <= et && et <= s.end);
  if (held) return band;
  if (ctx.streaming && c.inventory.basis === 'declared') {
    return { ...band, state: 'declared', message: `Its centre, ${c.name}, has no data loaded here.` };
  }
  return { ...band, state: 'declared', message: `Its centre, ${c.name}, has no data here.` };
}

/**
 * One channel's bands over [start, end], for drawing only: the inventory's
 * spans, the rest read by `ctx`, clipped to the body's existence. Scene-wide
 * readiness is never folded in.
 */
export function channelBands(inv: CoverageInventory | null | undefined, start: number, end: number, ctx: CoverageContext = { streaming: false }): Band[] {
  if (!(end > start) || !inv) return [];
  const rest = restOf(inv, ctx);
  if (inv.basis === 'continuous') return clipExistence([{ ...rest, start, end }], ctx, start, end);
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
  return clipExistence(splitByCenter(out, ctx), ctx, start, end);
}

/** Held stretches whose centre holds nothing are drawn as declared, as `exactAt` reads them. */
function splitByCenter(bands: Band[], ctx: CoverageContext): Band[] {
  const c = ctx.center;
  if (!c?.inventory || c.inventory.basis === 'continuous' || c.inventory.basis === 'undetermined') return bands;
  const held = c.inventory.spans.filter(s => s.state === 'usable');
  const message = `Its centre, ${c.name}, has no data${ctx.streaming && c.inventory.basis === 'declared' ? ' loaded' : ''} here.`;
  const out: Band[] = [];
  for (const b of bands) {
    if (b.state !== 'usable') { out.push(b); continue; }
    let at = b.start;
    for (const h of held) {
      if (h.end <= at || h.start >= b.end) continue;
      if (h.start > at) out.push({ ...b, start: at, end: h.start, state: 'declared', message });
      out.push({ ...b, start: Math.max(at, h.start), end: Math.min(b.end, h.end) });
      at = Math.min(b.end, h.end);
    }
    if (at < b.end) out.push({ ...b, start: at, end: b.end, state: 'declared', message });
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

const PRIORITY: Record<CoverageState, number> = { problem: 6, loading: 5, gap: 4, 'not-loaded': 3, undetermined: 2, declared: 1, usable: 0 };

/**
 * Bands merged to the screen: runs of bands narrower than a pixel become
 * one, marked `merged`, with the most important state among them, so the row
 * never looks more continuous (or more broken) than it is, and the DOM stays
 * bounded by the width.
 */
export function toPixels(bands: readonly Band[], start: number, end: number, widthPx: number): Band[] {
  if (!(end > start) || !(widthPx > 0)) return [...bands];
  const px = (end - start) / widthPx;
  const out: Band[] = [];
  for (const b of bands) {
    const last = out[out.length - 1];
    const narrow = b.end - b.start < px;
    if (last && narrow && (last.merged || last.end - last.start < px) && b.start - last.end <= px) {
      const keep = PRIORITY[b.state] > PRIORITY[last.state] ? b : last;
      out[out.length - 1] = { ...keep, start: last.start, end: b.end, merged: true };
    } else if (last && !narrow && !last.merged && last.state === b.state && last.end === b.start && !!last.notMeasured === !!b.notMeasured
      && last.classification === b.classification && last.sourceId === b.sourceId) {
      out[out.length - 1] = { ...last, end: b.end };
    } else {
      out.push({ ...b });
    }
  }
  return out;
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

/** A short state for one channel: the state, and the declared source when held. */
export function bandText(b: Band | null): string {
  if (!b) return 'Unknown';
  if (b.state === 'usable') return b.classification ? `Data held · ${CLASS_WORDS[b.classification] ?? b.classification}` : 'Data held';
  return STATE_LABELS[b.state];
}

/** The longer description for details and screen readers. */
export function bandDetail(b: Band, channel: SourceChannel): string {
  const what = channel === 'position' ? 'Position' : 'Attitude';
  const parts = [`${what}: ${STATE_LABELS[b.state]}`];
  if (b.state === 'usable') parts.push(b.classification ? `declared ${CLASS_WORDS[b.classification] ?? b.classification}` : 'source not specified');
  if (b.sourceId) parts.push(b.sourceId);
  if (b.message) parts.push(b.message);
  if (b.merged) parts.push('several changes narrower than the screen can show here');
  return parts.join(' · ');
}

/**
 * The row's concise readout at one time, from exact answers. `a` is
 * undefined when the body has no attitude model, which differs from attitude
 * data being absent.
 */
export function primaryText(p: Band | null, a: Band | null | undefined): string {
  const ph = p?.state === 'usable', ah = a?.state === 'usable';
  if (ph && ah) return 'Position + attitude';
  if (ph) return a === undefined ? 'Position · no attitude model' : 'Position only';
  if (ah) return 'Attitude only';
  for (const s of ['loading', 'problem', 'not-loaded', 'declared', 'gap', 'undetermined'] as const) {
    if (p?.state === s || a?.state === s) return s === 'undetermined' ? 'Coverage unknown' : STATE_LABELS[s];
  }
  return 'Coverage unknown';
}

/** The full readout behind the concise one: per channel, and what it means for the scene. */
export function detailLines(p: Band | null, a: Band | null | undefined): string[] {
  const lines: string[] = [];
  lines.push(p ? bandDetail(p, 'position') : 'Position: unknown');
  lines.push(a === undefined ? 'Attitude: no attitude model for this body' : a ? bandDetail(a, 'attitude') : 'Attitude: unknown');
  if (p && p.state !== 'usable') lines.push('Without position data the body is not placed in the scene at this time.');
  else if (a && a.state !== 'usable') lines.push('Without attitude data its orientation is not shown at this time.');
  if (p?.state === 'usable') lines.push('Held data is not checked against every centre and frame beyond its own centre.');
  return lines;
}

/** The band at `et`, if any. */
export function bandAt(bands: readonly Band[], et: number): Band | null {
  for (const b of bands) if (et >= b.start && et <= b.end) return b;
  return null;
}
