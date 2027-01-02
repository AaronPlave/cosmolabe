/**
 * The timeline part of a shared view (#344 design review): the visible time
 * window, Follow, the focused track and the track layout — never records,
 * results, samples or other UI state. It rides in the existing ViewState
 * link (`view-state-url.ts`) under its 8,192-character limit, and is laid
 * over the recipient's personal layout for the session (catalog defaults →
 * personal preferences → explicit shared view), so opening a link never
 * overwrites what they saved.
 *
 * Track ids are catalog-stable for catalog and plugin tracks (`activity:…`,
 * `plugin:…`). An event search or profile is named by its place among the
 * link's shared searches or profiles (`event#2`, `profile#0`), since the
 * recipient's copies get new ids.
 */
import { ViewStateError } from '@cosmolabe/control';
import {
  MAX_DOCK_HEIGHT, MAX_TRACK_HEIGHT, MIN_DOCK_HEIGHT, MIN_TRACK_HEIGHT, isDefaultTrackLayout, type TrackLayout,
} from './timeline-tracks';

export interface TimelineLinkTracks {
  order?: string[];
  hidden?: string[];
  removed?: string[];
  heights?: Record<string, number>;
  grouping?: TrackLayout['grouping'];
  collapsed?: string[];
  overview?: boolean;
  dockHeight?: number;
  sources?: string[];
  /** Profile tracks' event annotation, by track ref: `all` or `none`. */
  annotations?: Record<string, 'all' | 'none'>;
}

export interface TimelineLinkState {
  version: 1;
  /** The visible window, ET seconds. */
  window?: { start: number; end: number };
  follow?: boolean;
  focused?: string;
  tracks?: TimelineLinkTracks;
}

const MAX_REFS = 64;
const MAX_REF_LENGTH = 300;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ViewStateError(`Timeline context: ${message}`);
}
const et = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 7.5e9;
const ref = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_REF_LENGTH;
function refs(v: unknown, what: string): string[] {
  check(Array.isArray(v) && v.length <= MAX_REFS && v.every(ref), `invalid ${what}.`);
  return [...new Set(v as string[])];
}

/** Allowlist validation: unknown keys are dropped; anything malformed is refused. */
export function validateTimelineLinkState(value: unknown): TimelineLinkState {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), 'malformed state.');
  const s = value as Record<string, unknown>;
  check(s.version === 1, 'unsupported version.');
  const out: TimelineLinkState = { version: 1 };
  if (s.window !== undefined) {
    const w = s.window as Record<string, unknown> | null;
    check(w && typeof w === 'object' && et(w.start) && et(w.end) && (w.end as number) > (w.start as number), 'invalid window.');
    out.window = { start: w.start as number, end: w.end as number };
  }
  if (s.follow !== undefined) { check(typeof s.follow === 'boolean', 'invalid follow flag.'); out.follow = s.follow; }
  if (s.focused !== undefined) { check(ref(s.focused), 'invalid focused track.'); out.focused = s.focused; }
  if (s.tracks !== undefined) {
    const t = s.tracks as Record<string, unknown> | null;
    check(t && typeof t === 'object' && !Array.isArray(t), 'invalid track layout.');
    const tracks: TimelineLinkTracks = {};
    if (t.order !== undefined) tracks.order = refs(t.order, 'track order');
    if (t.hidden !== undefined) tracks.hidden = refs(t.hidden, 'hidden tracks');
    if (t.removed !== undefined) tracks.removed = refs(t.removed, 'removed tracks');
    if (t.collapsed !== undefined) tracks.collapsed = refs(t.collapsed, 'collapsed groups');
    if (t.sources !== undefined) tracks.sources = refs(t.sources, 'source tracks');
    if (t.grouping !== undefined) {
      check(t.grouping === 'entity' || t.grouping === 'type' || t.grouping === 'none', 'invalid grouping.');
      tracks.grouping = t.grouping;
    }
    if (t.overview !== undefined) { check(typeof t.overview === 'boolean', 'invalid overview flag.'); tracks.overview = t.overview; }
    if (t.dockHeight !== undefined) {
      check(typeof t.dockHeight === 'number' && Number.isFinite(t.dockHeight), 'invalid track region height.');
      tracks.dockHeight = Math.round(Math.max(MIN_DOCK_HEIGHT, Math.min(MAX_DOCK_HEIGHT, t.dockHeight)));
    }
    if (t.heights !== undefined) {
      const h = t.heights as Record<string, unknown> | null;
      check(h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).length <= MAX_REFS, 'invalid track heights.');
      tracks.heights = {};
      for (const [id, px] of Object.entries(h)) {
        check(ref(id) && typeof px === 'number' && Number.isFinite(px), 'invalid track height.');
        tracks.heights[id] = Math.round(Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, px)));
      }
    }
    if (t.annotations !== undefined) {
      const a = t.annotations as Record<string, unknown> | null;
      check(a && typeof a === 'object' && !Array.isArray(a) && Object.keys(a).length <= MAX_REFS, 'invalid profile annotations.');
      tracks.annotations = {};
      for (const [id, mode] of Object.entries(a)) {
        check(ref(id) && (mode === 'all' || mode === 'none' || mode === 'related'), 'invalid profile annotation.');
        if (mode !== 'related') tracks.annotations[id] = mode;
      }
    }
    out.tracks = tracks;
  }
  return out;
}

/** Maps between a session's track ids and a link's portable track refs. */
export interface TrackRefMap {
  /** Session id → portable ref (analysis tracks by place). */
  toRef: (id: string) => string | null;
  /** Portable ref → session id; null when the recipient has no such track. */
  toId: (ref: string) => string | null;
}

/**
 * Track refs for analysis tracks by their place among the shared searches
 * and profiles; other ids as they are.
 */
export function trackRefMap(eventIds: readonly string[], profileIds: readonly string[]): TrackRefMap {
  return {
    toRef: id => {
      if (id.startsWith('event:')) { const i = eventIds.indexOf(id.slice(6)); return i < 0 ? null : `event#${i}`; }
      if (id.startsWith('profile:')) { const i = profileIds.indexOf(id.slice(8)); return i < 0 ? null : `profile#${i}`; }
      return id;
    },
    toId: r => {
      const m = /^(event|profile)#(\d+)$/.exec(r);
      if (!m) return r.startsWith('event:') || r.startsWith('profile:') ? null : r;
      const list = m[1] === 'event' ? eventIds : profileIds;
      const id = list[Number(m[2])];
      return id ? `${m[1]}:${id}` : null;
    },
  };
}

/** The shareable part of a layout: only fields that differ from the default. */
export function shareTrackLayout(layout: TrackLayout, map: TrackRefMap): TimelineLinkTracks | undefined {
  if (isDefaultTrackLayout(layout)) return undefined;
  const list = (ids: readonly string[]) => ids.map(map.toRef).filter((r): r is string => !!r).slice(0, MAX_REFS);
  const out: TimelineLinkTracks = {};
  if (layout.order.length) out.order = list(layout.order);
  if (layout.hidden.length) out.hidden = list(layout.hidden);
  if (layout.removed.length) out.removed = list(layout.removed);
  if (layout.collapsed.length) out.collapsed = layout.collapsed.slice(0, MAX_REFS);
  if (layout.grouping !== 'entity') out.grouping = layout.grouping;
  if (layout.overview != null) out.overview = layout.overview;
  if (layout.dockHeight != null) out.dockHeight = layout.dockHeight;
  if (layout.sources.length) out.sources = layout.sources.slice(0, MAX_REFS);
  const heights = Object.entries(layout.heights).map(([id, px]) => [map.toRef(id), px] as const).filter(([r]) => !!r).slice(0, MAX_REFS);
  if (heights.length) out.heights = Object.fromEntries(heights) as Record<string, number>;
  const annotations = Object.entries(layout.annotations).map(([id, mode]) => [map.toRef(id), mode] as const)
    .filter((e): e is readonly [string, 'all' | 'none'] => !!e[0] && e[1] !== 'related').slice(0, MAX_REFS);
  if (annotations.length) out.annotations = Object.fromEntries(annotations);
  return out;
}

/** A link's track layout as a layout overlay for this session's track ids. */
export function sharedTrackOverlay(tracks: TimelineLinkTracks, map: TrackRefMap): Partial<TrackLayout> {
  const list = (r: readonly string[]) => r.map(map.toId).filter((id): id is string => !!id);
  const out: Partial<TrackLayout> = {};
  if (tracks.order) out.order = list(tracks.order);
  if (tracks.hidden) out.hidden = list(tracks.hidden);
  if (tracks.removed) out.removed = list(tracks.removed);
  if (tracks.collapsed) out.collapsed = [...tracks.collapsed];
  if (tracks.grouping) out.grouping = tracks.grouping;
  if (tracks.overview !== undefined) out.overview = tracks.overview;
  if (tracks.dockHeight !== undefined) out.dockHeight = tracks.dockHeight;
  if (tracks.sources) out.sources = [...tracks.sources];
  if (tracks.heights) {
    out.heights = {};
    for (const [r, px] of Object.entries(tracks.heights)) {
      const id = map.toId(r);
      if (id) out.heights[id] = px;
    }
  }
  if (tracks.annotations) {
    out.annotations = {};
    for (const [r, mode] of Object.entries(tracks.annotations)) {
      const id = map.toId(r);
      if (id) out.annotations[id] = mode;
    }
  }
  return out;
}
