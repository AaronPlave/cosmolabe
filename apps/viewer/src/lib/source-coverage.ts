/**
 * The data coverage track (#344; re-reviews §6 and P1): is there usable data
 * for this entity at this time, and where does it come from?
 *
 * Metadata only. Each channel's spans come from the model's own coverage
 * inventory (`Universe.coverageInventory`: SPK windows, declared CK coverage,
 * host sample runs and requests, interpolated records), cached per entity and
 * re-read only when the scene's kernels or host data change. Drawing a window
 * intersects the cached spans and merges what is narrower than a pixel; no
 * state is evaluated, nothing is sampled and nothing is fetched. Playback
 * never rebuilds a row.
 *
 * A few states, each meaning one thing:
 *
 * - `usable`: data can be shown now (predicted or simulated drawn hatched).
 * - `not-loaded`: known or possible coverage that isn't loaded. Normal.
 * - `loading`: a request is actually queued or in flight.
 * - `problem`: a request failed, or a live feed went quiet.
 * - `gap`: no data there (drawn blank).
 * - `undetermined`: the model can't say where its data is without
 *   evaluating it. Faint, never a gap.
 *
 * Provenance is what the product declares (`classification`); a product that
 * declares none is "source not specified", said only in details.
 *
 * Streamed SPICE: an entity's SPK windows come from the loaded pool, so time
 * outside them where the scene still has files to load is `not-loaded` (or
 * `loading` while one is in flight), described as "may have data", never a
 * gap: the manifest doesn't say which bodies a file covers.
 */
import type { CoverageInventory, CoverageSpan, Universe } from '@cosmolabe/core';

export type CoverageState = 'usable' | 'not-loaded' | 'loading' | 'problem' | 'gap' | 'undetermined';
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
  /** From the scene's files, not this entity's own inventory. */
  sceneWide?: boolean;
}

export const STATE_LABELS: Record<CoverageState, string> = {
  usable: 'Usable',
  'not-loaded': 'Not loaded',
  loading: 'Loading',
  problem: 'Problem',
  gap: 'No data',
  undetermined: 'Coverage not declared',
};

const CLASS_WORDS: Record<string, string> = {
  reconstructed: 'reconstructed', planned: 'predicted', synthetic: 'simulated', exploratory: 'simulated', authoritative: 'host-authoritative',
};

/** The scene's position buffer over the navigable range, for streamed SPICE. */
export type SceneBuffer = readonly { start: number; end: number; state: 'ready' | 'loading' | 'absent' | 'failed' }[] | null;

function fromSpan(s: CoverageSpan): Band {
  const state: CoverageState = s.state === 'failed' || s.state === 'stale' ? 'problem' : s.state;
  const band: Band = { start: s.start, end: s.end, state };
  if (s.classification) band.classification = s.classification;
  if (state === 'usable' && (s.classification === 'planned' || s.classification === 'synthetic' || s.classification === 'exploratory')) band.notMeasured = true;
  if (s.sourceId) band.sourceId = s.sourceId;
  if (s.message) band.message = s.message;
  return band;
}

/**
 * One channel's bands over [start, end] from its inventory, with no state
 * evaluated. Time outside the inventory's spans is a gap, except where the
 * scene still has files to load (streamed): not loaded or loading there.
 */
export function channelBands(inv: CoverageInventory | null | undefined, start: number, end: number, scene: SceneBuffer = null): Band[] {
  if (!(end > start) || !inv) return [];
  if (inv.basis === 'continuous') return [{ start, end, state: 'usable' }];
  const own: Band[] = [];
  // Binary search to the first span that can reach the window.
  const spans = inv.spans;
  let lo = 0, hi = spans.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (spans[mid]!.end < start) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < spans.length && spans[i]!.start <= end; i++) {
    const b = fromSpan(spans[i]!);
    own.push({ ...b, start: Math.max(start, b.start), end: Math.min(end, b.end) });
  }
  // Fill the rest: undetermined models stay undetermined; others are gaps.
  const rest: Band = inv.basis === 'undetermined' ? { start: 0, end: 0, state: 'undetermined' } : { start: 0, end: 0, state: 'gap' };
  const out: Band[] = [];
  let at = start;
  for (const b of own) {
    if (b.start > at) out.push(...fillWithScene({ ...rest, start: at, end: b.start }, scene));
    out.push(b);
    at = Math.max(at, b.end);
  }
  if (end > at) out.push(...fillWithScene({ ...rest, start: at, end }, scene));
  return out;
}

/** Time this entity's inventory doesn't cover, where the scene still loads files. */
function fillWithScene(band: Band, scene: SceneBuffer): Band[] {
  if (!scene?.length) return [band];
  const out: Band[] = [];
  let at = band.start;
  for (const r of scene) {
    const s = Math.max(band.start, r.start), e = Math.min(band.end, r.end);
    if (e <= s || r.state === 'ready') continue;
    if (s > at) out.push({ ...band, start: at, end: s });
    const state: CoverageState = r.state === 'loading' ? 'loading' : r.state === 'failed' ? 'problem' : 'not-loaded';
    out.push({ start: s, end: e, state, sceneWide: true,
      message: state === 'loading' ? 'A file covering this time is loading; it may hold this body\'s data.'
        : state === 'problem' ? 'A file covering this time failed to load.'
        : 'A file covering this time is not loaded; it may hold this body\'s data.' });
    at = e;
  }
  if (band.end > at) out.push({ ...band, start: at });
  return out;
}

const PRIORITY: Record<CoverageState, number> = { problem: 5, loading: 4, gap: 3, 'not-loaded': 2, undetermined: 1, usable: 0 };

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
    } else if (last && !narrow && !last.merged && last.state === b.state && last.end === b.start && !!last.notMeasured === !!b.notMeasured) {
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
export class CoverageCache {
  private readonly entries = new Map<string, { revision: string; value: { position: CoverageInventory | null; attitude?: CoverageInventory } }>();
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

/** The band at `et`, if any. */
export function bandAt(bands: readonly Band[], et: number): Band | null {
  for (const b of bands) if (et >= b.start && et <= b.end) return b;
  return null;
}

/** A short readout for a channel's band: state, and the declared source when usable. */
export function bandText(b: Band | null): string {
  if (!b) return 'No data';
  if (b.state === 'usable') return b.classification ? `Usable · ${CLASS_WORDS[b.classification] ?? b.classification}` : 'Usable';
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

/** The combined row's readout: whether usable data exists at `et`, per channel. */
export function combinedText(p: Band | null, a: Band | null | undefined): string {
  const pu = p?.state === 'usable', au = a?.state === 'usable';
  if (a === undefined) return bandText(p);
  if (pu && au) return p!.classification ? `Usable · ${CLASS_WORDS[p!.classification] ?? p!.classification}` : 'Usable';
  if (pu) return `Position only · attitude ${STATE_LABELS[a?.state ?? 'gap'].toLowerCase()}`;
  if (au) return `Attitude only · position ${STATE_LABELS[p?.state ?? 'gap'].toLowerCase()}`;
  return bandText(p);
}
