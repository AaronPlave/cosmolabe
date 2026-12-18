import { describe, expect, it } from 'vitest';
import type { ConfiguredEventQuery, GeometryEvent, MissionActivity } from '@cosmolabe/core';
import { buildTrackAdapters, OBSERVATION_WINDOWS, type TrackInputs, type TrackOperations } from '../timeline-track-adapters';
import type { LoadedObservation } from '../observation-control.svelte';
import type { ResolvedTrack } from '../plugin-tracks';

function activity(id: string, start: number, extra: Partial<MissionActivity> = {}): MissionActivity {
  return { id, name: `Hop ${id}`, kind: 'hop', vehicle: 'Ingenuity', start, end: start + 60, provenance: { timing: 'exact' }, ...extra } as MissionActivity;
}
function exposure(n: number, et: number): LoadedObservation {
  return {
    record: { ref: { scene: 1, observation: `obs${n}`, groupIndex: 0 }, label: `Image ${n}`, spacecraft: 'CASSINI', startEt: et, endEt: et + 1, acquisitionEt: et, productId: `P${n}` },
    selections: [{ name: `obs${n}` }],
  } as unknown as LoadedObservation;
}

function setup(overrides: Partial<TrackInputs> = {}) {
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
    observation: (row, action) => { calls.push(`${action} ${row.record.label}`); },
    replayAvailable: () => true,
    seekTo: et => { calls.push(`seekTo ${et}`); },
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
  return { adapters: buildTrackAdapters(input, ops), calls };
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

  it('navigates the exposures a plugin track names', () => {
    const resolved: ResolvedTrack = {
      track: { id: 'iss', label: 'ISS', color: '#fff', getIntervals: () => [] },
      intervals: [{ startEt: 20, endEt: 21, observation: { name: 'obs2' } as never }],
    };
    const { adapters } = setup({ pluginTracks: [resolved] });
    expect(adapters[0]!.descriptor.id).toBe('plugin:iss');
    expect(adapters[0]!.records.map(r => r.label)).toEqual(['Image 2']);
    // The exposures the track does not cover stay navigable on their own track.
    expect(adapters.some(a => a.descriptor.id === `plugin:${OBSERVATION_WINDOWS}`)).toBe(false);
  });

  it('keeps a cursor for plain plugin intervals, which can only seek', () => {
    const resolved: ResolvedTrack = {
      track: { id: 'power', label: 'Power', color: '#fff', getIntervals: () => [] },
      intervals: [{ startEt: 70, endEt: 80, label: 'Low' }],
    };
    const { adapters, calls } = setup({ pluginTracks: [resolved], observations: [] });
    const power = adapters[0]!;
    expect(power.selectedId).toBeUndefined();
    power.run(power.records[0]!.id, 'select');
    power.run(power.records[0]!.id, 'seek');
    expect(calls).toEqual(['seekTo 70']);
  });

  it('gives profiles a track with nothing to step through', () => {
    const { adapters } = setup({ profiles: [{ id: 'p', label: 'Range', type: 'continuous-profile', enabled: true, visible: true, profile: { quantity: 'range' } }] });
    const profile = adapters.at(-1)!;
    expect(profile.descriptor).toMatchObject({ id: 'profile:p', kind: 'profile', entity: 'CASSINI' });
    expect(profile.records).toEqual([]);
  });
});
