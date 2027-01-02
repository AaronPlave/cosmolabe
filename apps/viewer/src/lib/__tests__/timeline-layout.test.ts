import { beforeEach, describe, expect, it } from 'vitest';

// A memory store: the layout persists per catalog in localStorage.
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => { memory.set(k, String(v)); },
  removeItem: (k: string) => { memory.delete(k); },
  clear: () => memory.clear(),
} });
import {
  trackLayout, loadTrackLayout, setTimelineTrackHidden, setTimelineTrackRemoved, setTimelineGrouping, placeTimelineTrack,
  applySharedTimelineLayout, undoTimeline, resetTimelineLayout, setTimelineLayoutFields, pushTimelineUndo, setTimelineSourceTrack,
} from '../timeline-layout.svelte';
import { trackLayoutKey, type TrackDescriptor } from '../timeline-tracks';

const tracks: TrackDescriptor[] = ['a', 'b', 'c'].map(id => ({ id: `activity:${id}`, kind: 'activity', label: id, entity: 'X' }));
let n = 0;

describe('timeline layout store', () => {
  beforeEach(() => {
    localStorage.clear();
    loadTrackLayout(`catalog-${++n}`);
  });

  it('saves each change per catalog and undoes changes newest first', () => {
    setTimelineTrackHidden('activity:a', true);
    setTimelineGrouping('type');
    expect(JSON.parse(localStorage.getItem(trackLayoutKey(trackLayout.catalog!))!).grouping).toBe('type');
    expect(trackLayout.undoLabel).toBe('Change grouping');
    expect(undoTimeline()).toBe(true);
    expect(trackLayout.layout.grouping).toBe('entity');
    expect(trackLayout.layout.hidden).toEqual(['activity:a']);
    expect(JSON.parse(localStorage.getItem(trackLayoutKey(trackLayout.catalog!))!).grouping).toBe('entity');
    expect(undoTimeline()).toBe(true);
    expect(trackLayout.layout.hidden).toEqual([]);
    expect(undoTimeline()).toBe(false);
  });

  it('runs undos that other changes registered', () => {
    let flag = false;
    pushTimelineUndo('Remove track', () => { flag = true; });
    expect(trackLayout.undoLabel).toBe('Remove track');
    undoTimeline();
    expect(flag).toBe(true);
  });

  it('drags a track before another, keeping the rest of the order', () => {
    placeTimelineTrack(tracks, 'activity:c', 'activity:a');
    expect(trackLayout.layout.order).toEqual(['activity:c', 'activity:a', 'activity:b']);
    placeTimelineTrack(tracks, 'activity:c', null);
    expect(trackLayout.layout.order).toEqual(['activity:a', 'activity:b', 'activity:c']);
  });

  it('lays a shared view over the personal layout without saving it, until a change by hand', () => {
    setTimelineTrackHidden('activity:a', true);
    const key = trackLayoutKey(trackLayout.catalog!);
    applySharedTimelineLayout({ grouping: 'none', removed: ['activity:b'] });
    expect(trackLayout.layout.grouping).toBe('none');
    expect(trackLayout.layout.hidden).toEqual(['activity:a']);
    expect(JSON.parse(localStorage.getItem(key)!).grouping).toBe('entity');
    // The first change by hand folds the shared overlay into the personal layout.
    setTimelineTrackRemoved('activity:c', true);
    expect(trackLayout.shared).toBeNull();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ grouping: 'none', removed: ['activity:b', 'activity:c'] });
    // Undo brings back the overlay and the personal layout as they were.
    undoTimeline();
    expect(trackLayout.shared).toEqual({ grouping: 'none', removed: ['activity:b'] });
    expect(JSON.parse(localStorage.getItem(key)!).grouping).toBe('entity');
  });

  it('sets host-given fields through the same validation, and resets to the catalog defaults', () => {
    setTimelineLayoutFields({ grouping: 'type', heights: { 'activity:a': 9999 } } as never);
    expect(trackLayout.layout.grouping).toBe('type');
    expect(trackLayout.layout.heights['activity:a']).toBe(320);
    resetTimelineLayout();
    expect(trackLayout.layout.grouping).toBe('entity');
    expect(localStorage.getItem(trackLayoutKey(trackLayout.catalog!))).toBeNull();
  });
  it('lists source and coverage tracks by entity, off until added, with undo', () => {
    expect(trackLayout.layout.sources).toEqual([]);
    setTimelineSourceTrack('@tracked', true);
    setTimelineSourceTrack('Cassini', true);
    expect(trackLayout.layout.sources).toEqual(['@tracked', 'Cassini']);
    expect(JSON.parse(localStorage.getItem(trackLayoutKey(trackLayout.catalog!))!).sources).toEqual(['@tracked', 'Cassini']);
    setTimelineSourceTrack('@tracked', false);
    expect(trackLayout.layout.sources).toEqual(['Cassini']);
    expect(undoTimeline()).toBe(true);
    expect(trackLayout.layout.sources).toEqual(['@tracked', 'Cassini']);
  });
});
