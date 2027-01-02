import { describe, expect, it } from 'vitest';
import {
  arrangeTracks, defaultTrackLayout, isDefaultTrackLayout, moveTrack, orderTracks, parseTrackLayout,
  setGroupCollapsed, setGrouping, setTrackHeight, setTrackHidden, trackLayoutKey, visibleTrackIds,
  setTrackRemoved, setDockHeight, overlayTrackLayout, MAX_DOCK_HEIGHT, MIN_DOCK_HEIGHT,
  MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT, placeTrackInGroup, moveGroup, setTrackAnnotation, type TrackDescriptor,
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
    expect(arranged.groups.map(g => g.label)).toEqual(['Mission activities', 'Observations and tracks', 'Events', 'Profiles']);
  });

  it('omits group headers where they would only repeat the scene', () => {
    expect(arrangeTracks(tracks, setGrouping(defaultTrackLayout(), 'none')).showGroupHeaders).toBe(false);
    expect(arrangeTracks(tracks.filter(t => t.entity === 'CASSINI'), defaultTrackLayout()).showGroupHeaders).toBe(false);
  });

  it('omits group headers when every group holds a single track (#344 Dec 31)', () => {
    const singles = [tracks.find(t => t.kind === 'event')!, tracks.find(t => t.kind === 'profile')!];
    expect(arrangeTracks(singles, setGrouping(defaultTrackLayout(), 'type')).showGroupHeaders).toBe(false);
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

  it('tells hiding from removing: hidden stays listed, removed goes to the Add list', () => {
    let layout = setTrackHidden(defaultTrackLayout(), 'activity:a', true);
    layout = setTrackRemoved(layout, 'event:e', true);
    const arranged = arrangeTracks(tracks, layout);
    expect(ids(arranged.hidden)).toEqual(['activity:a']);
    expect(ids(arranged.removed)).toEqual(['event:e']);
    expect(arranged.groups.flatMap(g => ids(g.tracks))).not.toContain('event:e');
    // Removing a hidden track takes it out of Hidden; adding it back shows it.
    layout = setTrackRemoved(layout, 'activity:a', true);
    expect(ids(arrangeTracks(tracks, layout).hidden)).toEqual([]);
    layout = setTrackRemoved(layout, 'activity:a', false);
    expect(arrangeTracks(tracks, layout).groups.flatMap(g => ids(g.tracks))).toContain('activity:a');
    expect(isDefaultTrackLayout(setTrackRemoved(defaultTrackLayout(), 'event:e', true))).toBe(false);
  });

  it('keeps the track region height within limits, and reads it back', () => {
    expect(setDockHeight(defaultTrackLayout(), 10).dockHeight).toBe(MIN_DOCK_HEIGHT);
    expect(setDockHeight(defaultTrackLayout(), 1e6).dockHeight).toBe(MAX_DOCK_HEIGHT);
    expect(setDockHeight(defaultTrackLayout(), null).dockHeight).toBeNull();
    const parsed = parseTrackLayout({ removed: ['a', 'a', 7], dockHeight: 240.4 });
    expect(parsed.removed).toEqual(['a']);
    expect(parsed.dockHeight).toBe(240);
    expect(parseTrackLayout({ dockHeight: 'tall' }).dockHeight).toBeNull();
  });

  it('lays a shared layout over the personal one field by field', () => {
    const personal = { ...setGrouping(defaultTrackLayout(), 'type'), hidden: ['activity:a'] };
    const merged = overlayTrackLayout(personal, { order: ['event:e'], hidden: undefined });
    expect(merged.grouping).toBe('type');
    expect(merged.hidden).toEqual(['activity:a']);
    expect(merged.order).toEqual(['event:e']);
    expect(overlayTrackLayout(personal, null)).toBe(personal);
  });
});

describe('reordering within a group', () => {
  const arrange = (l: ReturnType<typeof defaultTrackLayout>) => arrangeTracks(tracks, l).groups.map(g => [g.key, ids(g.tracks)]);
  it('moves a track inside its group without moving any other group', () => {
    const before = arrange(defaultTrackLayout());
    expect(before).toEqual([
      ['entity:CASSINI', ['plugin:obs', 'event:e']], ['entity:Ingenuity', ['activity:a']], ['entity:Perseverance', ['activity:b']], ['entity:', ['profile:p']],
    ]);
    // The first track of the first group to its end: CASSINI stays first.
    const moved = placeTrackInGroup(defaultTrackLayout(), tracks, 'plugin:obs', 1);
    expect(arrange(moved)).toEqual([
      ['entity:CASSINI', ['event:e', 'plugin:obs']], ['entity:Ingenuity', ['activity:a']], ['entity:Perseverance', ['activity:b']], ['entity:', ['profile:p']],
    ]);
    // Past the end clamps; to its own place is no change.
    expect(arrange(placeTrackInGroup(defaultTrackLayout(), tracks, 'plugin:obs', 9))).toEqual(arrange(moved));
    expect(placeTrackInGroup(moved, tracks, 'plugin:obs', 1)).toBe(moved);
  });
  it('orders every shown track freely with grouping none', () => {
    const none = setGrouping(defaultTrackLayout(), 'none');
    expect(ids(arrangeTracks(tracks, placeTrackInGroup(none, tracks, 'profile:p', 0)).groups[0]!.tracks)[0]).toBe('profile:p');
  });
  it('moves whole body groups, and leaves type groups in their fixed order', () => {
    const l = moveGroup(defaultTrackLayout(), tracks, 'entity:Perseverance', -1);
    expect(arrange(l).map(([k]) => k)).toEqual(['entity:CASSINI', 'entity:Perseverance', 'entity:Ingenuity', 'entity:']);
    const type = setGrouping(defaultTrackLayout(), 'type');
    expect(moveGroup(type, tracks, 'type:event', -1)).toBe(type);
  });
});

describe('profile annotation modes in the track layout (#344 Jan 1)', () => {
  it('stores All and None, drops Related as the default, and validates stored values', () => {
    let l = setTrackAnnotation(defaultTrackLayout(), 'profile:p1', 'all');
    l = setTrackAnnotation(l, 'profile:p2', 'none');
    expect(l.annotations).toEqual({ 'profile:p1': 'all', 'profile:p2': 'none' });
    expect(isDefaultTrackLayout(l)).toBe(false);
    l = setTrackAnnotation(setTrackAnnotation(l, 'profile:p1', 'related'), 'profile:p2', 'related');
    expect(l.annotations).toEqual({});
    expect(isDefaultTrackLayout(l)).toBe(true);
    expect(parseTrackLayout({ annotations: { 'profile:a': 'all', 'profile:b': 'bogus', 'profile:c': 'related', '': 'none' } }).annotations)
      .toEqual({ 'profile:a': 'all' });
    expect(parseTrackLayout({ annotations: ['all'] }).annotations).toEqual({});
  });
});
