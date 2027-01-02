import { describe, expect, it } from 'vitest';
import {
  sharedTrackOverlay, shareTrackLayout, trackRefMap, validateTimelineLinkState,
} from '../timeline-link-state';
import { defaultTrackLayout, setGrouping, setTrackAnnotation, setTrackHeight, setTrackHidden, setTrackRemoved } from '../timeline-tracks';

describe('timeline link state', () => {
  it('names analysis tracks by place, catalog tracks by id, and maps them back', () => {
    const sender = trackRefMap(['q-a', 'q-b'], ['p-x']);
    expect(sender.toRef('event:q-b')).toBe('event#1');
    expect(sender.toRef('profile:p-x')).toBe('profile#0');
    expect(sender.toRef('activity:flights')).toBe('activity:flights');
    expect(sender.toRef('event:gone')).toBeNull();
    // The recipient's copies have new ids, in the same order.
    const recipient = trackRefMap(['new-a', 'new-b'], ['new-x']);
    expect(recipient.toId('event#1')).toBe('event:new-b');
    expect(recipient.toId('profile#0')).toBe('profile:new-x');
    expect(recipient.toId('profile#4')).toBeNull();
    expect(recipient.toId('event:q-a')).toBeNull();
    expect(recipient.toId('plugin:frames')).toBe('plugin:frames');
  });

  it('shares only what differs from the defaults, and round-trips through validation', () => {
    expect(shareTrackLayout(defaultTrackLayout(), trackRefMap([], []))).toBeUndefined();
    let layout = setGrouping(defaultTrackLayout(), 'none');
    layout = setTrackHidden(layout, 'activity:flights', true);
    layout = setTrackRemoved(layout, 'event:q-b', true);
    layout = setTrackHeight(layout, 'profile:p-x', 90);
    layout = { ...layout, order: ['profile:p-x', 'event:q-a'], dockHeight: 300 };
    const tracks = shareTrackLayout(layout, trackRefMap(['q-a', 'q-b'], ['p-x']))!;
    expect(tracks).toEqual({
      order: ['profile#0', 'event#0'], hidden: ['activity:flights'], removed: ['event#1'],
      grouping: 'none', dockHeight: 300, heights: { 'profile#0': 90 },
    });
    const link = validateTimelineLinkState(JSON.parse(JSON.stringify({ version: 1, window: { start: 10, end: 20 }, follow: false, focused: 'event#0', tracks })));
    const overlay = sharedTrackOverlay(link.tracks!, trackRefMap(['n-a', 'n-b'], ['n-x']));
    expect(overlay).toEqual({
      order: ['profile:n-x', 'event:n-a'], hidden: ['activity:flights'], removed: ['event:n-b'],
      grouping: 'none', dockHeight: 300, heights: { 'profile:n-x': 90 },
    });
    expect(link.window).toEqual({ start: 10, end: 20 });
    expect(link.follow).toBe(false);
  });

  it('refuses malformed state and stays small', () => {
    expect(() => validateTimelineLinkState({ version: 2 })).toThrow(/unsupported version/);
    expect(() => validateTimelineLinkState({ version: 1, window: { start: 5, end: 5 } })).toThrow(/invalid window/);
    expect(() => validateTimelineLinkState({ version: 1, tracks: { grouping: 'vehicle' } })).toThrow(/invalid grouping/);
    expect(() => validateTimelineLinkState({ version: 1, tracks: { order: Array.from({ length: 65 }, (_, i) => `t${i}`) } })).toThrow(/track order/);
    expect(validateTimelineLinkState({ version: 1, extra: 'dropped' })).toEqual({ version: 1 });
    // A full layout of 64 tracks stays well inside the 8,192-character link.
    const many = Array.from({ length: 64 }, (_, i) => `activity:series-${i}`);
    const big = validateTimelineLinkState({ version: 1, window: { start: 0, end: 1 }, tracks: { order: many, hidden: many.slice(0, 20), heights: Object.fromEntries(many.slice(0, 30).map(id => [id, 46])) } });
    expect(JSON.stringify(big).length).toBeLessThan(5000);
  });
  it('carries source and coverage tracks', () => {
    const map = trackRefMap([], []);
    const tracks = shareTrackLayout({ ...defaultTrackLayout(), sources: ['@tracked', 'Cassini'] }, map)!;
    const link = validateTimelineLinkState(JSON.parse(JSON.stringify({ version: 1, tracks })));
    expect(sharedTrackOverlay(link.tracks!, map)).toEqual({ sources: ['@tracked', 'Cassini'] });
    expect(() => validateTimelineLinkState({ version: 1, tracks: { sources: [3] } })).toThrow(/source tracks/);
  });
});

describe('profile annotations in a shared view (#344 Jan 1)', () => {
  it('carry each profile track\'s mode by its place and restore it onto the recipient\'s copy', () => {
    const sender = trackRefMap([], ['p-x', 'p-y']);
    const layout = setTrackAnnotation(setTrackAnnotation(defaultTrackLayout(), 'profile:p-y', 'none'), 'profile:gone', 'all');
    const shared = shareTrackLayout(layout, sender)!;
    expect(shared.annotations).toEqual({ 'profile#1': 'none' });
    const valid = validateTimelineLinkState({ version: 1, tracks: shared });
    const overlay = sharedTrackOverlay(valid.tracks!, trackRefMap([], ['new-x', 'new-y']));
    expect(overlay.annotations).toEqual({ 'profile:new-y': 'none' });
  });
  it('refuses a malformed annotation', () => {
    expect(() => validateTimelineLinkState({ version: 1, tracks: { annotations: { 'profile#0': 'some' } } })).toThrow();
  });
});
