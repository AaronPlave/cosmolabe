/**
 * The timeline's track presentation model (#344).
 *
 * Every row that draws on the shared time axis — activity series, event
 * queries, plugin/observation tracks and continuous profiles — is described
 * here by one small descriptor: a stable id, a label, what kind of row it is
 * and which entity (body, vehicle, station) it is about. The domain records
 * stay where they are (`vs.activities`, the analysis store, the plugin
 * slot); this module only decides presentation: order, grouping, which rows
 * are hidden, how tall a row is and which groups are collapsed.
 *
 * Layouts are plain data so they can be persisted per catalog and validated
 * on the way back in. A layout names tracks by id; ids it no longer finds
 * (a removed query, another catalog's rows) are ignored rather than dropped,
 * so a row that comes back keeps its place.
 */

export type TrackKind = 'activity' | 'event' | 'plugin' | 'profile' | 'source';

export interface TrackDescriptor {
  /** Stable across sessions for the same catalog: `kind:…`. */
  id: string;
  kind: TrackKind;
  label: string;
  /** What the row is about, for the default grouping; null when nothing. */
  entity: string | null;
}

export type TrackGrouping = 'entity' | 'type' | 'none';

export interface TrackLayout {
  /** Track ids in the user's order; unlisted tracks follow, in catalog order. */
  order: string[];
  /** Hidden on the timeline only: the analysis and the 3D scene are untouched.
   *  Listed in the manager's Hidden section, one click from coming back. */
  hidden: string[];
  /** Removed from the timeline: gone from the rows and the manager's list,
   *  re-added from the manager's Add search. For catalog and plugin tracks;
   *  an analysis track (an event search, a profile) is removed through its
   *  definition's own timeline flag, which share links carry. */
  removed: string[];
  /** Row heights the user dragged to, px. Absent: the row's own default. */
  heights: Record<string, number>;
  grouping: TrackGrouping;
  /** Collapsed group keys. */
  collapsed: string[];
  /** Mission overview strip: null follows the scene's default. */
  overview: boolean | null;
  /** The expanded track region's height, px; null fits its rows. */
  dockHeight: number | null;
  /** Entities with a source and coverage track, in the order added;
   *  `@tracked` follows the camera's tracked entity. Off by default. */
  sources: string[];
  /**
   * Profile tracks' event annotation, by track id (#344 Jan 1): `all` or
   * `none`; absent is `related`, the default.
   */
  annotations: Record<string, ProfileAnnotation>;
}

export type ProfileAnnotation = 'related' | 'all' | 'none';
const isAnnotation = (v: unknown): v is ProfileAnnotation => v === 'related' || v === 'all' || v === 'none';

export const DEFAULT_TRACK_LAYOUT: Readonly<TrackLayout> = Object.freeze({
  order: [], hidden: [], removed: [], heights: {}, grouping: 'entity', collapsed: [], overview: null, dockHeight: null, sources: [], annotations: {},
});

export function defaultTrackLayout(): TrackLayout {
  return { order: [], hidden: [], removed: [], heights: {}, grouping: 'entity', collapsed: [], overview: null, dockHeight: null, sources: [], annotations: {} };
}

/** The track region's height limits, px. */
export const MIN_DOCK_HEIGHT = 48;
export const MAX_DOCK_HEIGHT = 2000;

/**
 * A layout with another laid over it, field by field: catalog defaults →
 * personal layout → an explicit shared view's tracks (#344 design review).
 * Only the fields the overlay sets replace the base.
 */
export function overlayTrackLayout(base: TrackLayout, overlay: Partial<TrackLayout> | null | undefined): TrackLayout {
  if (!overlay) return base;
  const out = { ...base };
  for (const key of Object.keys(overlay) as (keyof TrackLayout)[]) {
    if (overlay[key] !== undefined) (out as Record<string, unknown>)[key] = overlay[key];
  }
  return out;
}

/** Row height limits, px, for a dragged row. */
export const MIN_TRACK_HEIGHT = 16;
export const MAX_TRACK_HEIGHT = 320;

/** Size shortcuts: a convenience over dragging, not a substitute for it. */
export const TRACK_SIZE_SHORTCUTS = { S: 24, M: 46, L: 116 } as const;

const TYPE_LABELS: Record<TrackKind, string> = {
  // The parent of Encounters, Mission phases and the like (#344 Dec 31),
  // named apart from any one Activities track.
  activity: 'Mission activities',
  plugin: 'Observations and tracks',
  event: 'Events',
  profile: 'Profiles',
  source: 'Data coverage',
};

const TYPE_ORDER: TrackKind[] = ['activity', 'plugin', 'event', 'profile', 'source'];

export interface TrackGroup {
  key: string;
  label: string;
  collapsed: boolean;
  tracks: TrackDescriptor[];
}

export interface ArrangedTracks {
  groups: TrackGroup[];
  /** Hidden tracks, in order, for the manager's restore list. */
  hidden: TrackDescriptor[];
  /** Removed tracks, in order, for the manager's Add search. */
  removed: TrackDescriptor[];
  /**
   * Whether group headers carry information. A simple scene — one group, or
   * no grouping — draws its rows without a redundant header.
   */
  showGroupHeaders: boolean;
}

/** `tracks` in the layout's order: listed ids first, the rest as given. */
export function orderTracks(tracks: readonly TrackDescriptor[], order: readonly string[]): TrackDescriptor[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return tracks
    .map((track, natural) => ({ track, natural, rank: rank.get(track.id) }))
    .sort((a, b) => {
      // Listed tracks keep the user's order. An unlisted track (new since the
      // layout was saved) slots in after the listed track that precedes it
      // in catalog order, so new rows appear near their siblings.
      const ra = a.rank ?? anchorRank(tracks, a.natural, rank);
      const rb = b.rank ?? anchorRank(tracks, b.natural, rank);
      return ra - rb || a.natural - b.natural;
    })
    .map(({ track }) => track);
}

function anchorRank(tracks: readonly TrackDescriptor[], natural: number, rank: ReadonlyMap<string, number>): number {
  for (let i = natural - 1; i >= 0; i--) {
    const r = rank.get(tracks[i]!.id);
    if (r != null) return r + 0.5;
  }
  return -0.5;
}

function groupKeyOf(track: TrackDescriptor, grouping: TrackGrouping): { key: string; label: string } {
  if (grouping === 'none') return { key: 'all', label: 'Tracks' };
  if (grouping === 'type') return { key: `type:${track.kind}`, label: TYPE_LABELS[track.kind] };
  return track.entity
    ? { key: `entity:${track.entity}`, label: track.entity }
    : { key: 'entity:', label: 'Other' };
}

/** The visible tracks grouped and ordered, and the hidden ones. */
export function arrangeTracks(tracks: readonly TrackDescriptor[], layout: TrackLayout): ArrangedTracks {
  const hiddenIds = new Set(layout.hidden);
  const removedIds = new Set(layout.removed);
  const ordered = orderTracks(tracks, layout.order);
  const groups = new Map<string, TrackGroup>();
  for (const track of ordered) {
    if (hiddenIds.has(track.id) || removedIds.has(track.id)) continue;
    const { key, label } = groupKeyOf(track, layout.grouping);
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, label, collapsed: layout.collapsed.includes(key), tracks: [] });
    group.tracks.push(track);
  }
  let list = [...groups.values()];
  if (layout.grouping === 'type') {
    list = list.sort((a, b) => TYPE_ORDER.indexOf(a.tracks[0]!.kind) - TYPE_ORDER.indexOf(b.tracks[0]!.kind));
  } else if (layout.grouping === 'entity') {
    // Rows about nothing in particular go last.
    list = [...list.filter(g => g.key !== 'entity:'), ...list.filter(g => g.key === 'entity:')];
  }
  return {
    groups: list,
    hidden: ordered.filter(t => hiddenIds.has(t.id) && !removedIds.has(t.id)),
    removed: ordered.filter(t => removedIds.has(t.id)),
    // Headers only where they group something: more than one group, and at
    // least one holding more than one track (#344 Dec 31).
    showGroupHeaders: layout.grouping !== 'none' && list.length > 1 && list.some(g => g.tracks.length > 1),
  };
}

/** The visible track ids, top to bottom, skipping collapsed groups. */
export function visibleTrackIds(arranged: ArrangedTracks): string[] {
  return arranged.groups.flatMap(g => (g.collapsed && arranged.showGroupHeaders ? [] : g.tracks.map(t => t.id)));
}

/**
 * Move a track one place up (-1) or down (+1) within its group. The whole
 * current order is written back, so the move survives tracks coming and going.
 */
export function moveTrack(
  layout: TrackLayout, tracks: readonly TrackDescriptor[], id: string, delta: -1 | 1,
): TrackLayout {
  const arranged = arrangeTracks(tracks, layout);
  const group = arranged.groups.find(g => g.tracks.some(t => t.id === id));
  if (!group) return layout;
  const i = group.tracks.findIndex(t => t.id === id);
  const j = i + delta;
  if (j < 0 || j >= group.tracks.length) return layout;
  const ids = orderTracks(tracks, layout.order).map(t => t.id);
  const a = ids.indexOf(id);
  const b = ids.indexOf(group.tracks[j]!.id);
  [ids[a], ids[b]] = [ids[b]!, ids[a]!];
  // Keep ids of tracks not present now, after the present ones.
  const present = new Set(ids);
  return { ...layout, order: [...ids, ...layout.order.filter(x => !present.has(x))] };
}

/**
 * Put track `id` at `index` among the other shown tracks of its own group
 * (#344 re-review). The legal scope of a reorder is the group: the moved
 * group's tracks swap among the positions they already hold in the whole
 * order, so no other track and no group's place changes. With grouping
 * "none" the group is every shown track.
 */
export function placeTrackInGroup(layout: TrackLayout, tracks: readonly TrackDescriptor[], id: string, index: number): TrackLayout {
  const group = arrangeTracks(tracks, layout).groups.find(g => g.tracks.some(t => t.id === id));
  if (!group) return layout;
  const members = group.tracks.map(t => t.id);
  const rest = members.filter(x => x !== id);
  const at = Math.max(0, Math.min(rest.length, index));
  rest.splice(at, 0, id);
  if (rest.every((x, i) => x === members[i])) return layout;
  const ids = orderTracks(tracks, layout.order).map(t => t.id);
  const slots = members.map(m => ids.indexOf(m)).sort((a, b) => a - b);
  slots.forEach((slot, i) => { ids[slot] = rest[i]!; });
  const present = new Set(ids);
  return { ...layout, order: [...ids, ...layout.order.filter(x => !present.has(x))] };
}

/**
 * Move a whole group up or down among the groups, for body grouping, where
 * the order is the user's (type groups keep their fixed order).
 */
export function moveGroup(layout: TrackLayout, tracks: readonly TrackDescriptor[], key: string, delta: -1 | 1): TrackLayout {
  if (layout.grouping !== 'entity') return layout;
  const groups = arrangeTracks(tracks, layout).groups.filter(g => g.key !== 'entity:');
  const i = groups.findIndex(g => g.key === key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= groups.length) return layout;
  [groups[i], groups[j]] = [groups[j]!, groups[i]!];
  const grouped = groups.flatMap(g => g.tracks.map(t => t.id));
  const ids = orderTracks(tracks, layout.order).map(t => t.id);
  const order = [...grouped, ...ids.filter(x => !grouped.includes(x))];
  const present = new Set(order);
  return { ...layout, order: [...order, ...layout.order.filter(x => !present.has(x))] };
}

export function setTrackHidden(layout: TrackLayout, id: string, hidden: boolean): TrackLayout {
  const rest = layout.hidden.filter(x => x !== id);
  return { ...layout, hidden: hidden ? [...rest, id] : rest };
}

/** Take a track off the timeline (or back on); either way it is no longer hidden. */
export function setTrackRemoved(layout: TrackLayout, id: string, removed: boolean): TrackLayout {
  const rest = layout.removed.filter(x => x !== id);
  return { ...layout, hidden: layout.hidden.filter(x => x !== id), removed: removed ? [...rest, id] : rest };
}

export function setDockHeight(layout: TrackLayout, px: number | null): TrackLayout {
  return { ...layout, dockHeight: px == null || !Number.isFinite(px) ? null : Math.round(Math.max(MIN_DOCK_HEIGHT, Math.min(MAX_DOCK_HEIGHT, px))) };
}

export function setTrackHeight(layout: TrackLayout, id: string, px: number | null): TrackLayout {
  const heights = { ...layout.heights };
  if (px == null || !Number.isFinite(px)) delete heights[id];
  else heights[id] = Math.round(Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, px)));
  return { ...layout, heights };
}

export function setGroupCollapsed(layout: TrackLayout, key: string, collapsed: boolean): TrackLayout {
  const rest = layout.collapsed.filter(x => x !== key);
  return { ...layout, collapsed: collapsed ? [...rest, key] : rest };
}

export function setGrouping(layout: TrackLayout, grouping: TrackGrouping): TrackLayout {
  return { ...layout, grouping, collapsed: [] };
}

const MAX_IDS = 500;
const MAX_ID_LENGTH = 300;

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH && !out.includes(v)) out.push(v);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

/**
 * A stored layout, validated: anything malformed falls back to the default
 * for that field, never to an exception, since storage is user-editable.
 */
export function parseTrackLayout(raw: unknown): TrackLayout {
  const layout = defaultTrackLayout();
  if (!raw || typeof raw !== 'object') return layout;
  const r = raw as Record<string, unknown>;
  layout.order = ids(r.order);
  layout.hidden = ids(r.hidden);
  layout.removed = ids(r.removed);
  layout.collapsed = ids(r.collapsed);
  layout.sources = ids(r.sources);
  if (typeof r.dockHeight === 'number' && Number.isFinite(r.dockHeight)) {
    layout.dockHeight = Math.round(Math.max(MIN_DOCK_HEIGHT, Math.min(MAX_DOCK_HEIGHT, r.dockHeight)));
  }
  if (r.grouping === 'entity' || r.grouping === 'type' || r.grouping === 'none') layout.grouping = r.grouping;
  if (typeof r.overview === 'boolean') layout.overview = r.overview;
  if (r.heights && typeof r.heights === 'object' && !Array.isArray(r.heights)) {
    for (const [id, px] of Object.entries(r.heights as Record<string, unknown>).slice(0, MAX_IDS)) {
      if (id.length <= MAX_ID_LENGTH && typeof px === 'number' && Number.isFinite(px)) {
        layout.heights[id] = Math.round(Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, px)));
      }
    }
  }
  layout.annotations = parseAnnotations(r.annotations);
  return layout;
}

/** Profile annotation modes, validated; `related` (the default) is not stored. */
export function parseAnnotations(raw: unknown): Record<string, ProfileAnnotation> {
  const out: Record<string, ProfileAnnotation> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, mode] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_IDS)) {
    if (id.length > 0 && id.length <= MAX_ID_LENGTH && isAnnotation(mode) && mode !== 'related') out[id] = mode;
  }
  return out;
}

/** Set one profile track's annotation mode; `related` clears it back to the default. */
export function setTrackAnnotation(layout: TrackLayout, id: string, mode: ProfileAnnotation): TrackLayout {
  const annotations = { ...layout.annotations };
  if (mode === 'related') delete annotations[id];
  else annotations[id] = mode;
  return { ...layout, annotations };
}

/** Whether a layout differs from the catalog default (for "Reset" affordances). */
export function isDefaultTrackLayout(layout: TrackLayout): boolean {
  return layout.order.length === 0 && layout.hidden.length === 0 && layout.removed.length === 0
    && Object.keys(layout.heights).length === 0 && layout.grouping === 'entity' && layout.collapsed.length === 0
    && layout.overview == null && layout.dockHeight == null && layout.sources.length === 0
    && Object.keys(layout.annotations).length === 0;
}

/** The storage key for a catalog's personal layout. */
export function trackLayoutKey(catalog: string): string {
  return `cosmolabe.timeline.layout.v1:${catalog}`;
}
