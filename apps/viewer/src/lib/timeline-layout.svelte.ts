/**
 * The personal timeline layout for the current catalog (#344): row order,
 * hidden rows, heights, grouping, collapsed groups and the overview toggle.
 *
 * Layering follows the design review: catalog defaults (the natural order of
 * the scene's tracks and `defaultTrackLayout`) → this personal override,
 * stored locally per catalog identity. Nothing here is serialized into share
 * links; analysis definitions travel in the view state as before.
 */
import {
  defaultTrackLayout, parseTrackLayout, trackLayoutKey, moveTrack, setTrackHidden, setTrackHeight,
  setGroupCollapsed, setGrouping, type TrackDescriptor, type TrackGrouping, type TrackLayout,
} from './timeline-tracks';

export const trackLayout = $state({
  /** The catalog identity the layout belongs to; null before a scene. */
  catalog: null as string | null,
  layout: defaultTrackLayout(),
});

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
  trackLayout.layout = layout;
}

function commit(next: TrackLayout) {
  trackLayout.layout = next;
  const catalog = trackLayout.catalog;
  const store = storage();
  if (!catalog || !store) return;
  try {
    store.setItem(trackLayoutKey(catalog), JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the layout still holds for this page.
  }
}

export function moveTimelineTrack(tracks: readonly TrackDescriptor[], id: string, delta: -1 | 1) {
  commit(moveTrack(trackLayout.layout, tracks, id, delta));
}

export function setTimelineTrackHidden(id: string, hidden: boolean) {
  commit(setTrackHidden(trackLayout.layout, id, hidden));
}

export function setTimelineTrackHeight(id: string, px: number | null) {
  commit(setTrackHeight(trackLayout.layout, id, px));
}

export function setTimelineGroupCollapsed(key: string, collapsed: boolean) {
  commit(setGroupCollapsed(trackLayout.layout, key, collapsed));
}

export function setTimelineGrouping(grouping: TrackGrouping) {
  commit(setGrouping(trackLayout.layout, grouping));
}

export function setTimelineOverview(on: boolean | null) {
  commit({ ...trackLayout.layout, overview: on });
}

/** Back to the catalog's defaults: forget every personal override. */
export function resetTimelineLayout() {
  commit(defaultTrackLayout());
  const catalog = trackLayout.catalog;
  try {
    if (catalog) storage()?.removeItem(trackLayoutKey(catalog));
  } catch {
    // Nothing stored to remove.
  }
}
