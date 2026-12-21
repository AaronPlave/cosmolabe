import { describe, expect, it } from 'vitest';
import type { ConfiguredEventQuery, GeometryEvent, MissionActivity } from '@cosmolabe/core';
import { buildTrackAdapters, exposureMatcher, intervalRecordId, markRecord, rowInterval, OBSERVATION_WINDOWS, type TrackInputs, type TrackOperations } from '../timeline-track-adapters';
import { navigatorPosition } from '../timeline-navigator';
import type { LoadedObservation } from '../observation-control.svelte';
import type { ResolvedTrack } from '../plugin-tracks';

function activity(id: string, start: number, extra: Partial<MissionActivity> = {}): MissionActivity {
  return { id, name: `Hop ${id}`, kind: 'hop', vehicle: 'Ingenuity', start, end: start + 60, provenance: { timing: 'exact' }, ...extra } as MissionActivity;
}
function exposure(n: number, et: number): LoadedObservation {
  return {
    record: { ref: { scene: 1, observation: `obs${n}`, groupIndex: 0 }, label: `Image ${n}`, spacecraft: 'CASSINI', startEt: et, endEt: et + 1, acquisitionEt: et, productId: `P${n}` },
    selections: [{ name: `obs${n}`, exposure: { groupIndex: 0, sampleIndex: 0, et } }],
  } as unknown as LoadedObservation;
}

function issTrack(...names: string[]): ResolvedTrack {
  return {
    track: { id: 'iss', label: 'ISS', color: '#fff', getIntervals: () => [] },
    intervals: names.map(name => {
      const et = 10 * Number(name.slice(3));
      return { startEt: et, endEt: et + 1, observation: { name, exposure: { groupIndex: 0, sampleIndex: 0, et } } as never };
    }),
  };
}
const ids = (adapters: { descriptor: { id: string } }[]) => adapters.map(a => a.descriptor.id);

function setup(overrides: Partial<TrackInputs> = {}, state = { interval: null as { trackId: string; recordId: string } | null }) {
  const calls: string[] = [];
  const ops: TrackOperations = {
    isSelectedEvent: e => e.id === 'a2',
    activityEvent: a => ({ id: a.id, queryId: 'activities' }) as GeometryEvent,
    selectActivity: id => { calls.push(`select ${id}`); },
    seekActivity: id => { calls.push(`seek ${id}`); },
    selectEventForInspection: e => { calls.push(`inspect ${e.id}`); },
    selectEvent: e => { calls.push(`select+seek ${e.id}`); },
    observationKey: ref => `${ref.observation}:${ref.groupIndex}`,
    isSelectedObservation: row => row.record.label === 'Image 2',
    observation: (row, action, opts) => { calls.push(`${action} ${row.record.label}${opts?.signal ? ' with signal' : ''}`); },
    replayAvailable: () => true,
    observationInterval: iv => { calls.push(`observationInterval ${iv.label}`); },
    seekTo: et => { calls.push(`seekTo ${et}`); },
    selectedInterval: () => state.interval,
    selectInterval: (trackId, recordId) => { state.interval = { trackId, recordId }; calls.push(`selectInterval ${recordId}`); },
    profileObserver: () => 'CASSINI',
  };
  const input: TrackInputs = {
    activitySeries: [{ id: 'hops', label: 'hop', grouped: false, items: [activity('a1', 100), activity('a2', 200), activity('a3', 300)] }],
    eventQueries: [{ id: 'q', label: 'Occ', type: 'event-query', enabled: true, visible: true, query: { kind: 'occultation', bodies: { observer: 'CASSINI', front: 'Saturn', back: 'Sun' } } } as ConfiguredEventQuery],
    eventResults: { q: [{ id: 'e1', queryId: 'q', label: 'Occultation', kind: 'occultation', start: 50, end: 60 } as unknown as GeometryEvent] },
    eventLaneTitle: () => 'Occultations',
    pluginTracks: [],
    observations: [exposure(1, 10), exposure(2, 20), exposure(3, 30)],
    profiles: [],
    profileTitle: () => 'Range',
    ...overrides,
  };
  return { adapters: buildTrackAdapters(input, ops), calls, state };
}

describe('timeline track adapters', () => {
  it('describes every row as a track, in the dock\'s catalog order', () => {
    const { adapters } = setup();
    expect(adapters.map(a => a.descriptor.id)).toEqual([`plugin:${OBSERVATION_WINDOWS}`, 'activity:hops', 'event:q']);
    expect(adapters[1]!.descriptor).toMatchObject({ kind: 'activity', label: 'Hops', entity: 'Ingenuity' });
    expect(adapters[2]!.descriptor.entity).toBe('CASSINI');
  });

  it('takes the selection from the domain, not from the navigator', () => {
    const { adapters } = setup();
    expect(adapters[1]!.selectedId).toBe('a2');
    expect(adapters[0]!.selectedId).toBe('obs2:0');
    expect(adapters[0]!.actions).toEqual(['fly', 'replay']);
  });

  it('selects without seeking, and seeks only when asked', () => {
    const { adapters, calls } = setup();
    adapters[1]!.run('a3', 'select');
    adapters[2]!.run('e1', 'select');
    expect(calls).toEqual(['select a3', 'inspect e1']);
    adapters[1]!.run('a3', 'seek');
    adapters[2]!.run('e1', 'seek');
    adapters[0]!.run('obs3:0', 'fly');
    expect(calls.slice(2)).toEqual(['select a3', 'seek a3', 'select+seek e1', 'fly Image 3']);
  });

  it('keeps every loaded exposure navigable, on exactly one track', () => {
    // The window shows only obs2; over the exposures' span the ISS track
    // names obs2 and obs3. obs1 is on no contributed track.
    const { adapters } = setup({ pluginTracks: [issTrack('obs2')], membershipTracks: [issTrack('obs2', 'obs3')] });
    expect(ids(adapters).slice(0, 2)).toEqual(['plugin:iss', `plugin:${OBSERVATION_WINDOWS}`]);
    expect(adapters[0]!.records.map(r => r.label)).toEqual(['Image 2', 'Image 3']);
    expect(adapters[1]!.records.map(r => r.label)).toEqual(['Image 1']);
    expect(new Set(ids(adapters)).size).toBe(adapters.length);
    const all = adapters.filter(a => a.noun === 'exposure').flatMap(a => a.records.map(r => r.id));
    expect(all.sort()).toEqual(['obs1:0', 'obs2:0', 'obs3:0']);
  });

  it('does not change a track\'s records or counts as the window pans or zooms', () => {
    const membershipTracks = [issTrack('obs2', 'obs3')];
    const windows = [[issTrack('obs2')], [issTrack('obs3')], [], [issTrack()]];
    const shapes = windows.map(pluginTracks => setup({ pluginTracks, membershipTracks }).adapters
      .filter(a => a.descriptor.kind === 'plugin').map(a => `${a.descriptor.id}=${a.records.map(r => r.id).join(',')}`));
    for (const shape of shapes) expect(shape).toEqual(shapes[0]);
  });

  it('steps to the next exposure even when it is outside the window', () => {
    // Window holds obs2 only; obs3 is beyond its end.
    const { adapters } = setup({ pluginTracks: [issTrack('obs2')], membershipTracks: [issTrack('obs2', 'obs3')] });
    const iss = adapters[0]!;
    expect(iss.selectedId).toBe('obs2:0');
    const position = navigatorPosition(iss.records, iss.selectedId, 20);
    expect(position.next?.id).toBe('obs3:0');
    expect(navigatorPosition(iss.records, 'obs3:0', 20).previous?.id).toBe('obs2:0');
  });

  it('merges the viewer\'s own observation track with unassigned exposures, without a duplicate id', () => {
    const own: ResolvedTrack = {
      track: { id: OBSERVATION_WINDOWS, label: 'Observations', color: '#fff', getIntervals: () => [] },
      intervals: [{ startEt: 10, endEt: 11, observation: { name: 'obs1', exposure: { groupIndex: 0, sampleIndex: 0, et: 10 } } as never }],
    };
    const { adapters } = setup({ pluginTracks: [own], membershipTracks: [issTrack('obs3'), own] });
    expect(ids(adapters).filter(id => id.startsWith('plugin:'))).toEqual(['plugin:iss', `plugin:${OBSERVATION_WINDOWS}`]);
    expect(adapters[1]!.records.map(r => r.label)).toEqual(['Image 1', 'Image 2']);
  });

  it('selects a plain plugin interval through the shared selection, and seeks to the one selected', () => {
    const power: ResolvedTrack = {
      track: { id: 'power', label: 'Power', color: '#fff', getIntervals: () => [] },
      intervals: [{ startEt: 70, endEt: 80, label: 'Low' }, { startEt: 90, endEt: 95, label: 'Low' }],
    };
    const first = setup({ pluginTracks: [power, issTrack('obs2')], membershipTracks: [issTrack('obs2')] });
    const track = first.adapters.find(a => a.descriptor.id === 'plugin:power')!;
    expect(track.noun).toBe('interval');
    expect(track.selectedId).toBeNull();
    // A bar click and the navigator share one record id.
    const clicked = intervalRecordId(power.intervals[1]!);
    track.run(clicked, 'select');
    expect(first.state.interval).toEqual({ trackId: 'plugin:power', recordId: clicked });
    const again = setup({ pluginTracks: [power, issTrack('obs2')], membershipTracks: [issTrack('obs2')] }, first.state);
    const selected = again.adapters.find(a => a.descriptor.id === 'plugin:power')!;
    expect(selected.selectedId).toBe(clicked);
    selected.run(selected.selectedId!, 'seek');
    expect(again.calls).toEqual([`selectInterval ${clicked}`, 'seekTo 90']);
    // The mixed scene keeps its exposure track too.
    expect(again.adapters.some(a => a.descriptor.id === 'plugin:iss' && a.noun === 'exposure')).toBe(true);
  });

  it('keeps observation windows without an exposure, beside exposures on the same track', () => {
    // The viewer's own track: a swath with no product or epoch, and obs1's frame.
    const own: ResolvedTrack = {
      track: { id: OBSERVATION_WINDOWS, label: 'Observations', color: '#fff', getIntervals: () => [] },
      intervals: [
        { startEt: 5, endEt: 40, label: 'Radar swath', observation: { name: 'swath', target: 'Titan' } as never },
        { startEt: 10, endEt: 11, observation: { name: 'obs1', exposure: { groupIndex: 0, sampleIndex: 0, et: 10 } } as never },
      ],
    };
    const { adapters, calls, state } = setup({ observations: [exposure(1, 10)], pluginTracks: [own], membershipTracks: [own] });
    const track = adapters.find(a => a.descriptor.id === `plugin:${OBSERVATION_WINDOWS}`)!;
    expect(track.noun).toBe('record');
    expect(track.records.map(r => r.label)).toEqual(['Radar swath', 'Image 1']);
    const swath = intervalRecordId(own.intervals[0]!);
    track.run(swath, 'seek');
    expect(calls).toEqual(['observationInterval Radar swath', `selectInterval ${swath}`, 'seekTo 5']);
    expect(state.interval).toEqual({ trackId: `plugin:${OBSERVATION_WINDOWS}`, recordId: swath });
    // With no exposures at all, the windows are still a track.
    const only = setup({ observations: [], pluginTracks: [{ ...own, intervals: [own.intervals[0]!] }] }).adapters;
    expect(only.find(a => a.descriptor.id === `plugin:${OBSERVATION_WINDOWS}`)?.records.map(r => r.label)).toEqual(['Radar swath']);
  });

  it('maps a group-shaped swath\'s overview mark and lane bar to the same navigator record', () => {
    // A swath loaded as an observation group: it names a group and an
    // exposure descriptor, but has no product id and no acquisition epoch,
    // so it is an interval record, not an exposure — beside a real frame.
    const swathPart = { name: 'swath', target: 'Titan', exposure: { groupIndex: 0, sampleIndex: 0, et: 5 } };
    const radar: ResolvedTrack = {
      track: { id: 'radar', label: 'RADAR', color: '#fff', getIntervals: () => [] },
      intervals: [
        { startEt: 5, endEt: 40, label: 'Radar swath', observation: swathPart as never },
        { startEt: 10, endEt: 11, observation: { name: 'obs1', exposure: { groupIndex: 0, sampleIndex: 0, et: 10 } } as never },
      ],
    };
    const swathRow = {
      record: { ref: { scene: 1, observation: 'swath', groupIndex: 0 }, label: 'swath', spacecraft: 'CASSINI', startEt: 5, endEt: 40, acquisitionEt: null, productId: null },
      selections: [swathPart],
    } as unknown as LoadedObservation;
    const frameRow = exposure(1, 10);
    const state = { interval: null as { trackId: string; recordId: string } | null };
    const { adapters, calls } = setup({ observations: [swathRow, frameRow], pluginTracks: [radar], membershipTracks: [radar] }, state);
    const match = exposureMatcher([frameRow]);
    const key = (ref: LoadedObservation['record']['ref']) => `${ref.observation}:${ref.groupIndex}`;
    const swath = { trackId: 'plugin:radar', recordId: intervalRecordId(radar.intervals[0]!) };

    // The overview draws rows; it finds the row's interval and resolves it
    // exactly as the lane resolves its own bar.
    expect(rowInterval([radar], swathRow)).toBe(radar.intervals[0]);
    expect(markRecord(adapters, rowInterval([radar], swathRow)!, match, key)).toEqual(swath);
    expect(markRecord(adapters, radar.intervals[0]!, match, key, 'plugin:radar')).toEqual(swath);
    expect(markRecord(adapters, rowInterval([radar], frameRow)!, match, key)).toEqual({ trackId: 'plugin:radar', recordId: 'obs1:0' });

    // Selecting it makes it the navigator's record, so Seek acts on it.
    const track = adapters.find(a => a.descriptor.id === 'plugin:radar')!;
    track.run(swath.recordId, 'select');
    expect(state.interval).toEqual(swath);
    const after = setup({ observations: [swathRow, frameRow], pluginTracks: [radar], membershipTracks: [radar] }, state).adapters;
    expect(after.find(a => a.descriptor.id === 'plugin:radar')!.selectedId).toBe(swath.recordId);
    track.run(swath.recordId, 'seek');
    expect(calls).toEqual([
      'observationInterval Radar swath', `selectInterval ${swath.recordId}`,
      'observationInterval Radar swath', `selectInterval ${swath.recordId}`, 'seekTo 5',
    ]);
  });

  it('reads a window-limited track as loaded records, with honest counts and stepping past the window', async () => {
    const neighbor = { startEt: 500, endEt: 510, label: 'Pass 9' };
    const feed = (intervals: { startEt: number; endEt: number; label: string }[]): ResolvedTrack => ({
      track: { id: 'feed', label: 'Live passes', color: '#fff', getIntervals: () => [], bounded: { maxSpan: 1000 } },
      intervals, loaded: { start: 0, end: 300 }, known: 340,
    });
    const state = { interval: null as { trackId: string; recordId: string; record?: { label: string; et: number; end?: number } } | null };
    const passes = [{ startEt: 100, endEt: 110, label: 'Pass 1' }, { startEt: 200, endEt: 210, label: 'Pass 2' }];
    const asked: number[] = [];
    const build = (intervals: typeof passes) => {
      const { adapters, calls } = setup({ observations: [], pluginTracks: [feed(intervals)], membershipTracks: [] }, state);
      return { track: adapters.find(a => a.descriptor.id === 'plugin:feed')!, calls };
    };
    let { track } = build(passes);
    expect(track.coverage).toEqual({ loaded: 2, known: 340 });
    expect(track.records.map(r => r.label)).toEqual(['Pass 1', 'Pass 2']);
    // Past the loaded span, the provider is asked for the neighbour.
    const ops = (await import('../timeline-track-adapters')).buildTrackAdapters;
    const calls: string[] = [];
    const withNeighbor = ops({
      activitySeries: [], eventQueries: [], eventResults: {}, eventLaneTitle: () => '', profiles: [], profileTitle: () => '',
      observations: [], pluginTracks: [feed(passes)], membershipTracks: [],
    }, {
      observationKey: ref => `${ref.observation}:${ref.groupIndex}`,
      isSelectedObservation: () => false,
      observation: () => {}, replayAvailable: () => false,
      observationInterval: () => {},
      seekTo: et => { calls.push(`seekTo ${et}`); },
      selectedInterval: () => state.interval,
      selectInterval: (trackId, recordId, record) => { state.interval = { trackId, recordId, record }; },
      trackNeighbor: async (trackId, et, direction) => { asked.push(et * direction); return trackId === 'feed' ? neighbor : null; },
    } as Partial<TrackOperations> as TrackOperations).find(a => a.descriptor.id === 'plugin:feed')!;
    expect(await withNeighbor.stepBeyond!(1, 210, new AbortController().signal)).toBe(true);
    expect(asked).toEqual([210]);
    expect(calls).toEqual(['seekTo 500']);
    expect(state.interval).toMatchObject({ trackId: 'plugin:feed', record: { label: 'Pass 9', et: 500 } });
    // Its selection is remembered while the loaded span doesn't hold it.
    ({ track } = build(passes));
    expect(track.selectedId).toBe(intervalRecordId(neighbor));
    expect(track.records.map(r => r.label)).toEqual(['Pass 1', 'Pass 2', 'Pass 9']);
    expect(track.coverage!.loaded).toBe(2);
    // An empty loaded span is still a track (the provider may have more).
    expect(build([]).track.coverage).toEqual({ loaded: 0, known: 340 });
  });

  it('keeps an eager track\'s plain intervals navigable after they leave the window', () => {
    const all = [{ startEt: 70, endEt: 80, label: 'Low' }, { startEt: 900, endEt: 910, label: 'Low' }];
    const power = (intervals: typeof all): ResolvedTrack => ({ track: { id: 'power', label: 'Power', color: '#fff', getIntervals: () => [] }, intervals });
    // The window shows only the first; the whole-range resolve has both.
    const { adapters } = setup({ pluginTracks: [power(all.slice(0, 1))], membershipTracks: [power(all)] });
    const track = adapters.find(a => a.descriptor.id === 'plugin:power')!;
    expect(track.records.map(r => r.et)).toEqual([70, 900]);
    // And a track the window no longer shows at all keeps its records.
    const gone = setup({ pluginTracks: [], membershipTracks: [power(all)] }).adapters.find(a => a.descriptor.id === 'plugin:power')!;
    expect(gone.records).toHaveLength(2);
  });

  it('gives a window-limited track its exposure-backed intervals, not the fallback track', () => {
    const feed: ResolvedTrack = {
      track: { id: 'feed', label: 'Frames', color: '#fff', getIntervals: () => [], bounded: { maxSpan: 1000 } },
      intervals: [
        { startEt: 20, endEt: 21, observation: { name: 'obs2', exposure: { groupIndex: 0, sampleIndex: 0, et: 20 } } as never },
        { startEt: 40, endEt: 50, label: 'Campaign' },
      ],
      loaded: { start: 0, end: 100 }, known: null,
    };
    const { adapters, calls } = setup({ pluginTracks: [feed], membershipTracks: [{ ...feed, intervals: [] }] });
    const track = adapters.find(a => a.descriptor.id === 'plugin:feed')!;
    expect(track.records.map(r => r.et)).toEqual([20, 40]);
    expect(track.coverage!.loaded).toBe(2);
    // The exposure is not also on the fallback Observations track.
    const fallback = adapters.find(a => a.descriptor.id === 'plugin:observation-windows')!;
    expect(fallback.records.map(r => r.et)).toEqual([10, 30]);
    // Choosing it selects that observation interval on this track and seeks.
    track.run(track.records[0]!.id, 'seek');
    expect(calls).toEqual(['observationInterval undefined', `selectInterval ${track.records[0]!.id}`, 'seekTo 20']);
  });

  it('passes a signal to Replay, so a superseded request can be cancelled', () => {
    const { adapters, calls } = setup();
    adapters[0]!.run('obs3:0', 'replay', { signal: new AbortController().signal });
    expect(calls).toEqual(['replay Image 3 with signal']);
  });

  it('gives profiles a track with nothing to step through', () => {
    const { adapters } = setup({ profiles: [{ id: 'p', label: 'Range', type: 'continuous-profile', enabled: true, visible: true, profile: { quantity: 'range' } }] });
    const profile = adapters.at(-1)!;
    expect(profile.descriptor).toMatchObject({ id: 'profile:p', kind: 'profile', entity: 'CASSINI' });
    expect(profile.records).toEqual([]);
  });
});
