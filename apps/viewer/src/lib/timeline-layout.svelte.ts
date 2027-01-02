/**
 * The timeline layout for the current catalog (#344): row order, hidden and
 * removed rows, heights, grouping, collapsed groups, the overview toggle and
 * the track region's height.
 *
 * Layering follows the design review: catalog defaults (the natural order of
 * the scene's tracks and `defaultTrackLayout`) → the personal layout, stored
 * locally per catalog identity → an explicit shared view's track layout,
 * laid over the personal one for this session only. The first change made
 * by hand after opening a shared view becomes personal (the shared overlay
 * is folded into it), so nobody's saved layout is overwritten just by
 * opening a link.
 *
 * Changes from the track manager can be undone (`undoTimeline`). Changes to
 * an analysis definition's timeline flag (an event search or a profile
 * removed from the timeline) register their own undo the same way.
 */
import {
  defaultTrackLayout, parseTrackLayout, trackLayoutKey, moveTrack, moveGroup, placeTrackInGroup, overlayTrackLayout, setDockHeight, setTrackHidden,
  setTrackHeight, setTrackRemoved, setGroupCollapsed, setGrouping, setTrackAnnotation, type ProfileAnnotation, type TrackDescriptor, type TrackGrouping, type TrackLayout,
} from './timeline-tracks';

export const trackLayout = $state({
  /** The catalog identity the layout belongs to; null before a scene. */
  catalog: null as string | null,
  /** The layout in effect: personal, with any shared view's overlay. */
  layout: defaultTrackLayout(),
  /** The personal layout alone, as stored. */
  personal: defaultTrackLayout(),
  /** A shared view's track layout, laid over the personal one; null when none. */
  shared: null as Partial<TrackLayout> | null,
  /** What the newest undoable change was, for the manager's Undo; null when nothing. */
  undoLabel: null as string | null,
});

interface UndoEntry { label: string; undo: () => void }
const MAX_UNDO = 20;
let undoStack: UndoEntry[] = [];

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Switch to `catalog`'s stored layout (or the default). */
export function loadTrackLayout(catalog: string | null) {
  if (trackLayout.catalog === catalog) return;
  trackLayout.catalog = catalog;
  let layout = defaultTrackLayout();
  const store = storage();
  if (catalog && store) {
    try {
      const raw = store.getItem(trackLayoutKey(catalog));
      if (raw) layout = parseTrackLayout(JSON.parse(raw));
    } catch {
      // Unreadable: the default layout; the next change overwrites it.
    }
  }
  trackLayout.personal = layout;
  trackLayout.shared = null;
  trackLayout.layout = layout;
  undoStack = [];
  trackLayout.undoLabel = null;
}

function persist(next: TrackLayout) {
  const catalog = trackLayout.catalog;
  const store = storage();
  if (!catalog || !store) return;
  try {
    store.setItem(trackLayoutKey(catalog), JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the layout still holds for this page.
  }
}

/** Register an undo for a change; the newest is undone first. */
export function pushTimelineUndo(label: string, undo: () => void) {
  undoStack = [...undoStack.slice(-(MAX_UNDO - 1)), { label, undo }];
  trackLayout.undoLabel = label;
}

/** Undo the newest change; false when there is none. */
export function undoTimeline(): boolean {
  const entry = undoStack.at(-1);
  if (!entry) return false;
  undoStack = undoStack.slice(0, -1);
  trackLayout.undoLabel = undoStack.at(-1)?.label ?? null;
  entry.undo();
  return true;
}

function commit(next: TrackLayout, label: string | null) {
  const before = { personal: trackLayout.personal, shared: trackLayout.shared, layout: trackLayout.layout };
  // A change by hand becomes personal, the shared overlay folded in.
  trackLayout.personal = next;
  trackLayout.shared = null;
  trackLayout.layout = next;
  persist(next);
  if (label) {
    pushTimelineUndo(label, () => {
      trackLayout.personal = before.personal;
      trackLayout.shared = before.shared;
      trackLayout.layout = before.layout;
      persist(before.personal);
    });
  }
}

export function moveTimelineTrack(tracks: readonly TrackDescriptor[], id: string, delta: -1 | 1) {
  commit(moveTrack(trackLayout.layout, tracks, id, delta), 'Move track');
}

/**
 * Put track `id` just before `beforeId` (null: last) in the order of
 * `tracks` — a drag in the manager. The whole order is written back.
 */
export function placeTimelineTrack(tracks: readonly TrackDescriptor[], id: string, beforeId: string | null) {
  const ids = tracks.map(t => t.id);
  const order = trackLayout.layout.order;
  const ordered = [...order.filter(x => ids.includes(x)), ...ids.filter(x => !order.includes(x))];
  const without = ordered.filter(x => x !== id);
  const at = beforeId == null ? without.length : Math.max(0, without.indexOf(beforeId));
  without.splice(at, 0, id);
  const present = new Set(without);
  commit({ ...trackLayout.layout, order: [...without, ...order.filter(x => !present.has(x))] }, 'Move track');
}

/** A drag in the manager: `id` to `index` within its group (`placeTrackInGroup`). */
export function placeTimelineTrackInGroup(tracks: readonly TrackDescriptor[], id: string, index: number) {
  const next = placeTrackInGroup(trackLayout.layout, tracks, id, index);
  if (next !== trackLayout.layout) commit(next, 'Move track');
}

export function moveTimelineGroup(tracks: readonly TrackDescriptor[], key: string, delta: -1 | 1) {
  const next = moveGroup(trackLayout.layout, tracks, key, delta);
  if (next !== trackLayout.layout) commit(next, 'Move group');
}

export function setTimelineTrackHidden(id: string, hidden: boolean) {
  commit(setTrackHidden(trackLayout.layout, id, hidden), hidden ? 'Hide track' : 'Show track');
}

export function setTimelineTrackRemoved(id: string, removed: boolean) {
  commit(setTrackRemoved(trackLayout.layout, id, removed), removed ? 'Remove track' : 'Add track');
}

export function setTimelineTrackHeight(id: string, px: number | null) {
  commit(setTrackHeight(trackLayout.layout, id, px), 'Resize track');
}

export function setTimelineDockHeight(px: number | null) {
  commit(setDockHeight(trackLayout.layout, px), null);
}

/** A profile track's event annotation: Related (default), All or None (#344 Jan 1). */
export function setTimelineProfileAnnotation(id: string, mode: ProfileAnnotation) {
  commit(setTrackAnnotation(trackLayout.layout, id, mode), null);
}

export function setTimelineGroupCollapsed(key: string, collapsed: boolean) {
  commit(setGroupCollapsed(trackLayout.layout, key, collapsed), null);
}

export function setTimelineGrouping(grouping: TrackGrouping) {
  commit(setGrouping(trackLayout.layout, grouping), 'Change grouping');
}

/** Add an entity's source and coverage track, or take it off (#344). */
export function setTimelineSourceTrack(entity: string, on: boolean) {
  const rest = trackLayout.layout.sources.filter(e => e !== entity);
  commit({ ...trackLayout.layout, sources: on ? [...rest, entity] : rest }, on ? 'Add track' : 'Remove track');
}

export function setTimelineOverview(on: boolean | null) {
  commit({ ...trackLayout.layout, overview: on }, null);
}

/**
 * Lay a shared view's track layout over the personal one, for this session.
 * Fields the view leaves out keep the personal values. Null clears it.
 */
export function applySharedTimelineLayout(shared: Partial<TrackLayout> | null) {
  trackLayout.shared = shared;
  trackLayout.layout = overlayTrackLayout(trackLayout.personal, shared);
}

// The tracks the scene has, for host reads; the dock registers them.
let tracksProvider: (() => readonly TrackDescriptor[]) | null = null;
export function registerTimelineTracks(fn: () => readonly TrackDescriptor[]): () => void {
  tracksProvider = fn;
  return () => { if (tracksProvider === fn) tracksProvider = null; };
}
export function timelineTracks(): readonly TrackDescriptor[] {
  return tracksProvider?.() ?? [];
}

/** Replace the given fields of the personal layout (validated like stored ones). */
export function setTimelineLayoutFields(fields: Partial<TrackLayout>) {
  commit(parseTrackLayout({ ...trackLayout.layout, ...fields }), 'Change layout');
}

/** Back to the catalog's defaults: forget every personal override. */
export function resetTimelineLayout() {
  commit(defaultTrackLayout(), 'Reset layout');
  const catalog = trackLayout.catalog;
  try {
    if (catalog) storage()?.removeItem(trackLayoutKey(catalog));
  } catch {
    // Nothing stored to remove.
  }
}
