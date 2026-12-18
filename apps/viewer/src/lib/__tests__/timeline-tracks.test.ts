import { describe, expect, it } from 'vitest';
import {
  arrangeTracks, defaultTrackLayout, isDefaultTrackLayout, moveTrack, orderTracks, parseTrackLayout,
  setGroupCollapsed, setGrouping, setTrackHeight, setTrackHidden, trackLayoutKey, visibleTrackIds,
  MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT, type TrackDescriptor,
} from '../timeline-tracks';

const tracks: TrackDescriptor[] = [
  { id: 'plugin:obs', kind: 'plugin', label: 'Observations', entity: 'CASSINI' },
  { id: 'activity:a', kind: 'activity', label: 'Flights', entity: 'Ingenuity' },
  { id: 'activity:b', kind: 'activity', label: 'Drives', entity: 'Perseverance' },
  { id: 'event:e', kind: 'event', label: 'Occultations', entity: 'CASSINI' },
  { id: 'profile:p', kind: 'profile', label: 'Range', entity: null },
];
const ids = (list: readonly { id: string }[]) => list.map(t => t.id);

describe('timeline track model', () => {
  it('keeps catalog order with no personal layout', () => {
    expect(ids(orderTracks(tracks, []))).toEqual(ids(tracks));
  });

  it('puts listed tracks in the stored order and slots new ones in after their catalog neighbour', () => {
    const ordered = orderTracks(tracks, ['event:e', 'plugin:obs']);
    // Each unlisted track follows the listed track before it in catalog
    // order: the activities follow plugin:obs, the profile follows event:e.
    expect(ids(ordered)).toEqual(['event:e', 'profile:p', 'plugin:obs', 'activity:a', 'activity:b']);
  });

  it('groups by body by default, with rows about no body last', () => {
    const arranged = arrangeTracks(tracks, defaultTrackLayout());
    expect(arranged.groups.map(g => g.label)).toEqual(['CASSINI', 'Ingenuity', 'Perseverance', 'Other']);
    expect(arranged.groups[0]!.tracks.map(t => t.id)).toEqual(['plugin:obs', 'event:e']);
    expect(arranged.showGroupHeaders).toBe(true);
  });

  it('groups by type in a fixed type order', () => {
    const arranged = arrangeTracks(tracks, setGrouping(defaultTrackLayout(), 'type'));
    expect(arranged.groups.map(g => g.label)).toEqual(['Activities', 'Observations and tracks', 'Events', 'Profiles']);
  });

  it('omits group headers where they would only repeat the scene', () => {
    expect(arrangeTracks(tracks, setGrouping(defaultTrackLayout(), 'none')).showGroupHeaders).toBe(false);
    expect(arrangeTracks(tracks.filter(t => t.entity === 'CASSINI'), defaultTrackLayout()).showGroupHeaders).toBe(false);
  });

  it('hides a track from the rows but keeps it for the manager, and restores it', () => {
    const hidden = setTrackHidden(defaultTrackLayout(), 'event:e', true);
    const arranged = arrangeTracks(tracks, hidden);
    expect(visibleTrackIds(arranged)).not.toContain('event:e');
    expect(ids(arranged.hidden)).toEqual(['event:e']);
    expect(visibleTrackIds(arrangeTracks(tracks, setTrackHidden(hidden, 'event:e', false)))).toContain('event:e');
  });

  it('leaves a collapsed group out of the visible rows', () => {
    const layout = setGroupCollapsed(defaultTrackLayout(), 'entity:CASSINI', true);
    expect(visibleTrackIds(arrangeTracks(tracks, layout))).toEqual(['activity:a', 'activity:b', 'profile:p']);
    // Changing the grouping forgets collapsed groups that no longer exist.
    expect(setGrouping(layout, 'type').collapsed).toEqual([]);
  });

  it('moves a track within its group only', () => {
    const layout = setGrouping(defaultTrackLayout(), 'none');
    const moved = moveTrack(layout, tracks, 'event:e', -1);
    expect(visibleTrackIds(arrangeTracks(tracks, moved))).toEqual(['plugin:obs', 'activity:a', 'event:e', 'activity:b', 'profile:p']);
    expect(moveTrack(layout, tracks, 'plugin:obs', -1)).toBe(layout);
    // By body, CASSINI's two rows swap; nothing crosses into another group.
    const byBody = moveTrack(defaultTrackLayout(), tracks, 'event:e', -1);
    expect(arrangeTracks(tracks, byBody).groups[0]!.tracks.map(t => t.id)).toEqual(['event:e', 'plugin:obs']);
  });

  it('keeps the order of tracks that are absent for now', () => {
    const layout = { ...defaultTrackLayout(), grouping: 'none' as const, order: ['gone', 'plugin:obs'] };
    expect(moveTrack(layout, tracks, 'activity:a', -1).order).toContain('gone');
  });

  it('clamps heights and clears them with null', () => {
    expect(setTrackHeight(defaultTrackLayout(), 'x', 2).heights.x).toBe(MIN_TRACK_HEIGHT);
    expect(setTrackHeight(defaultTrackLayout(), 'x', 9999).heights.x).toBe(MAX_TRACK_HEIGHT);
    expect(setTrackHeight(setTrackHeight(defaultTrackLayout(), 'x', 40), 'x', null).heights).toEqual({});
  });

  it('parses stored layouts defensively', () => {
    expect(parseTrackLayout(null)).toEqual(defaultTrackLayout());
    expect(parseTrackLayout('nonsense')).toEqual(defaultTrackLayout());
    const parsed = parseTrackLayout({
      order: ['a', 'a', 3, '', 'b'], hidden: 'x', grouping: 'sideways', overview: false,
      heights: { a: 1000, b: 'tall', c: 30 },
    });
    expect(parsed.order).toEqual(['a', 'b']);
    expect(parsed.hidden).toEqual([]);
    expect(parsed.grouping).toBe('entity');
    expect(parsed.overview).toBe(false);
    expect(parsed.heights).toEqual({ a: MAX_TRACK_HEIGHT, c: 30 });
  });

  it('knows a default layout, and keys layouts by catalog', () => {
    expect(isDefaultTrackLayout(defaultTrackLayout())).toBe(true);
    expect(isDefaultTrackLayout(setTrackHidden(defaultTrackLayout(), 'a', true))).toBe(false);
    expect(trackLayoutKey('catalogs/cassini.json')).toBe('cosmolabe.timeline.layout.v1:catalogs/cassini.json');
  });
});
