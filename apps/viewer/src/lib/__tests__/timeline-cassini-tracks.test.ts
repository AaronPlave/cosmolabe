/**
 * The timeline's track adapters against the real Cassini mission plugin's
 * two-track contract (#344 review): `cassini-campaigns` first, whose spans
 * name their first product's observation but no exposure, then
 * `cassini-frames`, one interval per product exposure. Spans must stay
 * campaign records; exposures belong to the frames track.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Universe, type CatalogJson } from '@cosmolabe/core';
import type { RendererContext, RendererPlugin, TimeInterval } from '@cosmolabe/three';
import { buildTrackAdapters, exposureMatcher, intervalRecordId, markRecord, rowInterval, OBSERVATION_WINDOWS, type TrackOperations } from '../timeline-track-adapters';
import type { LoadedObservation } from '../observation-control.svelte';
import type { ResolvedTrack } from '../plugin-tracks';

// The plugin is a workspace package the viewer project doesn't reference, so
// it is imported at run time only: a static import would pull its sources
// into the viewer's typecheck.
const pluginModule = fileURLToPath(new URL('../../../../../packages/mission-cassini/src/plugin.ts', import.meta.url));
const { CassiniMissionPlugin } = await import(/* @vite-ignore */ pluginModule) as { CassiniMissionPlugin: new () => RendererPlugin };

const catalog = (name: string): CatalogJson =>
  JSON.parse(readFileSync(new URL(`../../../test-catalogs/${name}`, import.meta.url), 'utf8'));

/** The Cassini observations demo with the sensors it names, offline (no SPICE). */
function demo(): Universe {
  const obs = catalog('cassini-observations.json') as unknown as { items: unknown[] };
  const universe = new Universe();
  universe.loadCatalog({
    items: [
      { name: 'Saturn', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
      { name: 'Titan', center: 'Saturn', trajectory: { type: 'FixedPoint', position: [1e6, 0, 0] } },
      {
        name: 'Cassini', center: 'Saturn', trajectory: { type: 'FixedPoint', position: [2e6, 0, 0] },
        items: ['ISS NAC', 'ISS WAC'].map(name => ({
          name, center: 'Cassini', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Sensor' },
        })),
      },
      ...obs.items,
    ],
  } as never);
  return universe;
}

function resolve(plugin: RendererPlugin, ctx: RendererContext, start: number, end: number): ResolvedTrack[] {
  return plugin.ui!.timelineTracks!.map(track => ({ track, intervals: track.getIntervals(start, end, ctx) }));
}

/** Loaded exposures as `loadedObservations` builds them: one per interval
 *  that names an exposure, with its alternatives. */
function loaded(tracks: readonly ResolvedTrack[]): LoadedObservation[] {
  const rows: LoadedObservation[] = [];
  for (const { intervals } of tracks) {
    for (const iv of intervals) {
      const selection = iv.observation;
      if (!selection?.exposure) continue;
      rows.push({
        selections: [selection, ...(iv.observationAlternatives ?? [])],
        record: {
          ref: { scene: 1, observation: selection.name, groupIndex: selection.exposure.groupIndex },
          label: selection.exposure.recordId ?? selection.name, productId: selection.exposure.recordId ?? null,
          spacecraft: 'Cassini', startEt: iv.startEt, endEt: iv.endEt, acquisitionEt: selection.exposure.et,
        },
      } as unknown as LoadedObservation);
    }
  }
  return rows;
}

function setup(windowTracks: ResolvedTrack[], all: ResolvedTrack[]) {
  const calls: string[] = [];
  const state = { interval: null as { trackId: string; recordId: string } | null };
  const ops = {
    observationKey: ref => `${ref.observation}:${ref.groupIndex}`,
    isSelectedObservation: () => false,
    observation: (row, action) => { calls.push(`${action} ${row.record.label}`); },
    replayAvailable: () => false,
    observationInterval: iv => { calls.push(`observationInterval ${iv.label}`); },
    seekTo: et => { calls.push(`seekTo ${et}`); },
    selectedInterval: () => state.interval,
    selectInterval: (trackId, recordId) => { state.interval = { trackId, recordId }; },
  } as Partial<TrackOperations> as TrackOperations;
  const observations = loaded(all);
  const adapters = buildTrackAdapters({
    activitySeries: [], eventQueries: [], eventResults: {}, eventLaneTitle: () => '', profiles: [], profileTitle: () => '',
    pluginTracks: windowTracks, membershipTracks: all, observations,
  }, ops);
  return { adapters, calls, state, observations };
}

describe('timeline tracks for the Cassini mission plugin', () => {
  const plugin = new CassiniMissionPlugin();
  const ctx = { universe: demo() } as unknown as RendererContext;
  const all = resolve(plugin, ctx, -Infinity, Infinity);
  const [spans, frames] = [all[0]!.intervals, all[1]!.intervals];

  it('keeps campaign spans as campaign records and every exposure on the frames track', () => {
    const { adapters, observations } = setup(all, all);
    expect(observations).toHaveLength(299);
    const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
    expect([...byId.keys()]).toEqual(['plugin:cassini-campaigns', 'plugin:cassini-frames']);
    const campaigns = byId.get('plugin:cassini-campaigns')!;
    expect(campaigns.noun).toBe('interval');
    expect(campaigns.records).toHaveLength(spans.length);
    expect(campaigns.records.every(r => r.label.includes('campaign span'))).toBe(true);
    const exposures = byId.get('plugin:cassini-frames')!;
    expect(exposures.noun).toBe('exposure');
    expect(exposures.records).toHaveLength(299);
    expect(byId.has(`plugin:${OBSERVATION_WINDOWS}`)).toBe(false);
  });

  it('gives every visible mark a record on its own track, in a narrow window too', () => {
    const first = spans[3]!;
    const windowTracks = resolve(plugin, ctx, first.startEt, first.endEt);
    const { adapters, observations } = setup(windowTracks, all);
    const match = exposureMatcher(observations);
    for (const track of windowTracks) {
      const adapter = adapters.find(a => a.descriptor.id === `plugin:${track.track.id}`)!;
      const ids = new Set(adapter.records.map(r => r.id));
      for (const iv of track.intervals as TimeInterval[]) {
        const row = match(iv);
        expect(ids.has(row ? `${row.record.ref.observation}:${row.record.ref.groupIndex}` : intervalRecordId(iv))).toBe(true);
      }
    }
    // Exposure membership does not follow the window.
    expect(adapters.find(a => a.descriptor.id === 'plugin:cassini-frames')!.records).toHaveLength(299);
    expect(frames.filter(iv => iv.endEt >= first.startEt && iv.startEt <= first.endEt).length).toBeLessThan(299);
  });

  it('selects, seeks and fits a campaign span as the span, not as its first exposure', () => {
    const { adapters, calls, state } = setup(all, all);
    const campaigns = adapters.find(a => a.descriptor.id === 'plugin:cassini-campaigns')!;
    const span = spans[0]!;
    const id = intervalRecordId(span);
    const record = campaigns.records.find(r => r.id === id)!;
    expect(record).toMatchObject({ et: span.startEt, end: span.endEt });
    campaigns.run(id, 'seek');
    expect(calls).toEqual([`observationInterval ${span.label}`, `seekTo ${span.startEt}`]);
    expect(state.interval).toEqual({ trackId: 'plugin:cassini-campaigns', recordId: id });
    expect(campaigns.actions).toEqual([]);
  });
  it('resolves overview marks to the same record as the lane bars', () => {
    const first = spans[3]!;
    const windowTracks = resolve(plugin, ctx, first.startEt, first.endEt);
    const { adapters, observations } = setup(windowTracks, all);
    const match = exposureMatcher(observations);
    const key = (ref: LoadedObservation['record']['ref']) => `${ref.observation}:${ref.groupIndex}`;
    let checked = 0;
    for (const track of windowTracks) {
      for (const iv of track.intervals as TimeInterval[]) {
        const lane = markRecord(adapters, iv, match, key, `plugin:${track.track.id}`);
        expect(lane).not.toBeNull();
        const row = observations.find(r => rowInterval([track], r) === iv);
        if (!row) continue;
        expect(markRecord(adapters, rowInterval(windowTracks, row)!, match, key)).toEqual(lane);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
