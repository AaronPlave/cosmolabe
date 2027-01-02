import { describe, expect, it } from 'vitest';
import { boundedSpan, resolvePluginTracks } from '../plugin-tracks';

describe('window-limited plugin tracks (#344)', () => {
  it('reads at most maxSpan, around the middle of the ask, and never the whole mission', () => {
    expect(boundedSpan(0, 100, 1000)).toEqual({ start: 0, end: 100 });
    expect(boundedSpan(0, 10_000, 1000)).toEqual({ start: 4500, end: 5500 });
    expect(boundedSpan(-Infinity, Infinity, 1000)).toBeNull();
  });

  it('asks a bounded track only for its span and reports what was loaded and known; eager tracks as asked', () => {
    const asks: [string, number, number][] = [];
    const track = (id: string, bounded?: { maxSpan: number; knownCount?: () => number | null }) => ({
      id, label: id, color: '#fff', bounded,
      getIntervals: (s: number, e: number) => { asks.push([id, s, e]); return [{ startEt: s, endEt: s + 1 }]; },
    });
    const source = {
      getPlugins: () => [{ ui: { timelineTracks: [track('eager'), track('feed', { maxSpan: 100, knownCount: () => 42 })] } }],
      getContext: () => ({}) as never,
    };
    const resolved = resolvePluginTracks(source, 0, 1000);
    expect(asks).toEqual([['eager', 0, 1000], ['feed', 450, 550]]);
    expect(resolved[0]!.loaded).toBeUndefined();
    expect(resolved[1]).toMatchObject({ loaded: { start: 450, end: 550 }, known: 42 });
    asks.length = 0;
    const whole = resolvePluginTracks(source, -Infinity, Infinity);
    expect(asks.map(a => a[0])).toEqual(['eager']);
    expect(whole[1]).toMatchObject({ intervals: [], loaded: null });
  });

  it('keeps a window-limited track that failed, marked failed, so its records read as unknown', () => {
    const source = {
      getPlugins: () => [{ ui: { timelineTracks: [
        { id: 'feed', label: 'Feed', color: '#fff', bounded: { maxSpan: 100 }, getIntervals: () => { throw new Error('offline'); } },
        { id: 'eager', label: 'Eager', color: '#fff', getIntervals: () => { throw new Error('broken'); } },
      ] } }],
      getContext: () => ({}) as never,
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const resolved = resolvePluginTracks(source, 0, 1000);
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ track: { id: 'feed' }, intervals: [], loaded: { start: 450, end: 550 }, failed: true });
    } finally { console.warn = warn; }
  });
});
