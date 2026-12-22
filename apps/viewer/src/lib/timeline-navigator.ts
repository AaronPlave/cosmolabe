/**
 * The timeline's one contextual navigator (#344): previous / next / n of N
 * for whichever track has focus, instead of a picker and arrows on every row.
 *
 * Pure: records in, position out. What "select" and "seek" do for a record
 * is the track adapter's (an activity selects through activity-control, an
 * observation through observation-control, an event through the event
 * finder), so the same navigator drives every kind of row.
 */

export interface NavRecord {
  /** Stable within its track. */
  id: string;
  label: string;
  /** Where the record sits in time: its start, or an instant's epoch. */
  et: number;
  end?: number;
  /** Disabled records are listed but skipped by previous / next. */
  enabled?: boolean;
  /** Extra words the chooser's search matches, such as a product id. */
  keywords?: string;
}

export interface NavigatorPosition {
  /** Index of the selected record in `records`, or -1. */
  index: number;
  count: number;
  previous?: NavRecord;
  next?: NavRecord;
}

/** Records in time order, ties broken by id (codepoint) for a stable order. */
export function sortNavRecords<T extends NavRecord>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => a.et - b.et || (a.end ?? a.et) - (b.end ?? b.et) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Where the navigator stands. With a selected record in the track, previous
 * and next are its neighbours (skipping disabled ones). Without one, they are
 * relative to the clock, as activity navigation has always been: next starts
 * strictly after `et`, previous is the last starting at or before it. No
 * wrapping at either end.
 */
export function navigatorPosition(
  records: readonly NavRecord[], selectedId: string | null | undefined, et: number,
): NavigatorPosition {
  const enabled = (r: NavRecord) => r.enabled !== false;
  const index = selectedId == null ? -1 : records.findIndex(r => r.id === selectedId);
  let previous: NavRecord | undefined;
  let next: NavRecord | undefined;
  if (index >= 0) {
    for (let i = index - 1; i >= 0; i--) if (enabled(records[i]!)) { previous = records[i]; break; }
    for (let i = index + 1; i < records.length; i++) if (enabled(records[i]!)) { next = records[i]; break; }
  } else {
    for (const r of records) {
      if (!enabled(r)) continue;
      if (r.et <= et) previous = r;
      else if (!next) next = r;
    }
  }
  return { index, count: records.length, previous, next };
}

/**
 * With no track focused, previous / next look across every shown track: the
 * nearest record by start time, each track stepping from its selected
 * record when it has one and from the clock otherwise, ties to the earlier
 * track in display order. Stepping to it focuses its track, as a mark click
 * would; nothing is focused before the user steps.
 */
export function nearestAcrossTracks<T extends { records: readonly NavRecord[]; selectedId?: string | null }>(
  tracks: readonly T[], et: number, direction: -1 | 1,
): { track: T; record: NavRecord } | null {
  let best: { track: T; record: NavRecord } | null = null;
  for (const track of tracks) {
    const p = navigatorPosition(track.records, track.selectedId ?? null, et);
    const r = direction < 0 ? p.previous : p.next;
    if (!r) continue;
    if (!best || (direction < 0 ? r.et > best.record.et : r.et < best.record.et)) best = { track, record: r };
  }
  return best;
}

/** How much of a window-limited track is loaded: never a misleading global "n of N". */
export interface TrackCoverage {
  /** Records loaded now (the window's). */
  loaded: number;
  /** The provider's known total; null when unknown. */
  known: number | null;
}

/**
 * "3 of 41", or "41" with nothing selected; "None" for an empty track. For a
 * window-limited track, what is loaded and, when known, the total: "3 of 12
 * loaded · 340 known", "12 loaded", "None loaded" — never a count that
 * passes off part of the record as all of it.
 */
export function navigatorCountText(position: NavigatorPosition, coverage?: TrackCoverage): string {
  if (coverage) {
    const known = coverage.known != null ? ` · ${coverage.known} known` : '';
    if (coverage.loaded === 0 && position.index < 0) return `None loaded${known}`;
    return position.index >= 0 && position.index < coverage.loaded
      ? `${position.index + 1} of ${coverage.loaded} loaded${known}` : `${coverage.loaded} loaded${known}`;
  }
  if (position.count === 0) return 'None';
  return position.index >= 0 ? `${position.index + 1} of ${position.count}` : `${position.count}`;
}

/** Records whose label matches `query` (case-insensitive, any order of words). */
export function filterNavRecords<T extends NavRecord>(records: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...records];
  return records.filter(r => {
    const text = (r.keywords ? `${r.label} ${r.keywords}` : r.label).toLowerCase();
    return words.every(w => text.includes(w));
  });
}
