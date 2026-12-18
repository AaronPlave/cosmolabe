/**
 * Adapters from the scene's domain records to the timeline's track model
 * (#344): one `TimelineTrackAdapter` per row the dock can draw.
 *
 * Each adapter reuses its domain's own operations — activity-control for
 * mission activities, the event finder for event results, observation-control
 * for exposures — so the navigator, the marks and scripts all select, seek
 * and fly in one way. Selecting never seeks or moves the camera; seeking is
 * a separate, explicit action.
 */
import { eventEnd, eventStart, type ConfiguredContinuousProfile, type ConfiguredEventQuery, type GeometryEvent, type MissionActivity } from '@cosmolabe/core';
import type { TrackDescriptor } from './timeline-tracks';
import { sortNavRecords, type NavRecord } from './timeline-navigator';
import type { LoadedObservation } from './observation-control.svelte';
import type { ResolvedTrack } from './plugin-tracks';

export type RecordAction = 'select' | 'seek' | 'fly' | 'replay';

export interface TimelineTrackAdapter {
  descriptor: TrackDescriptor;
  /** Singular noun for the navigator: "activity", "exposure", "event". */
  noun: string;
  /** Navigable records, in time order. Empty: the navigator has nothing to step. */
  records: readonly NavRecord[];
  /**
   * The selected record's id, from the domain's own selection; undefined for
   * a track with no selection of its own (the navigator keeps a cursor).
   */
  selectedId: string | null | undefined;
  /** Actions the track's records support, beyond select and seek. */
  actions: readonly RecordAction[];
  /**
   * Act on a record. `select` and `seek` are synchronous; `fly` and `replay`
   * may return a promise (archive replay prepares geometry first), and take
   * a signal so a superseded request never activates late.
   */
  run(id: string, action: RecordAction, opts?: { signal?: AbortSignal }): unknown;
}

/** What the adapters call into: injected so the model stays testable. */
export interface TrackOperations {
  isSelectedEvent(event: Pick<GeometryEvent, 'id' | 'queryId'>): boolean;
  activityEvent(a: MissionActivity): GeometryEvent;
  selectActivity(id: string): void;
  seekActivity(id: string): void;
  selectEventForInspection(event: GeometryEvent): void;
  selectEvent(event: GeometryEvent): void;
  observationKey(ref: LoadedObservation['record']['ref']): string;
  isSelectedObservation(row: LoadedObservation): boolean;
  observation(row: LoadedObservation, action: RecordAction, opts?: { signal?: AbortSignal }): unknown;
  replayAvailable(row: LoadedObservation): boolean;
  /** Seek for a record with no domain selection (a plain plugin interval). */
  seekTo(et: number): void;
  /** The selected plain plugin interval, as `{ trackId, recordId }`, if any. */
  selectedInterval(): { trackId: string; recordId: string } | null;
  selectInterval(trackId: string, recordId: string): void;
  profileObserver(item: ConfiguredContinuousProfile): string | null;
}

export interface TrackInputs {
  activitySeries: readonly { id: string; label: string; grouped: boolean; items: MissionActivity[] }[];
  eventQueries: readonly ConfiguredEventQuery[];
  eventResults: Readonly<Record<string, readonly GeometryEvent[]>>;
  eventLaneTitle(item: ConfiguredEventQuery): string;
  /** Plugin tracks resolved for the current window: what the lanes draw. */
  pluginTracks: readonly ResolvedTrack[];
  /**
   * The same tracks resolved over every loaded exposure's span, not the
   * window: which track an exposure belongs to must not change as the
   * window pans or zooms, or the navigator would lose records.
   */
  membershipTracks?: readonly ResolvedTrack[];
  observations: readonly LoadedObservation[];
  profiles: readonly ConfiguredContinuousProfile[];
  profileTitle(item: ConfiguredContinuousProfile): string;
}

const ACTIVITY_KINDS: Record<string, string> = {
  flight: 'Flights', drive: 'Drives', hop: 'Hops', descent: 'Descents', landing: 'Landings', phase: 'Phases', other: 'Activities',
};
const ACTIVITY_NOUNS: Record<string, string> = {
  flight: 'flight', drive: 'drive', hop: 'hop', descent: 'descent', landing: 'landing', phase: 'phase', other: 'activity',
};

/** The viewer's own observation track (`resolvePluginTracks`). */
export const OBSERVATION_WINDOWS = 'observation-windows';

export function activityTrackId(seriesId: string): string { return `activity:${seriesId}`; }
export function eventTrackId(queryId: string): string { return `event:${queryId}`; }
export function pluginTrackId(trackId: string): string { return `plugin:${trackId}`; }
export function profileTrackId(itemId: string): string { return `profile:${itemId}`; }

/** The observation names a resolved track's intervals stand for. */
function trackNames(resolved: ResolvedTrack): Set<string> {
  const names = new Set<string>();
  for (const iv of resolved.intervals) {
    if (iv.observation) names.add(iv.observation.name);
    for (const alt of iv.observationAlternatives ?? []) names.add(alt.name);
  }
  return names;
}

/**
 * Which plugin track each loaded exposure belongs to: the first track (in
 * track order) whose intervals name it. Every exposure lands on exactly one
 * track — those no contributed track names go to the viewer's own
 * observation track — so counts never double and nothing is lost.
 */
export function assignExposures(
  tracks: readonly ResolvedTrack[], exposures: readonly LoadedObservation[],
): Map<string, LoadedObservation[]> {
  const out = new Map<string, LoadedObservation[]>();
  const assigned = new Set<LoadedObservation>();
  for (const resolved of tracks) {
    if (resolved.track.id === OBSERVATION_WINDOWS) continue;
    const names = trackNames(resolved);
    if (!names.size) continue;
    const rows = exposures.filter(row => !assigned.has(row) && row.selections.some(s => names.has(s.name)));
    if (!rows.length) continue;
    for (const row of rows) assigned.add(row);
    out.set(resolved.track.id, rows);
  }
  const rest = exposures.filter(row => !assigned.has(row));
  if (rest.length) out.set(OBSERVATION_WINDOWS, rest);
  return out;
}

/** A plain plugin interval's record id: stable across windows. */
export function intervalRecordId(iv: { startEt: number; endEt: number; label?: string }): string {
  return `${iv.startEt}:${iv.endEt}:${iv.label ?? ''}`;
}

const exposureEt = (row: LoadedObservation) => row.record.acquisitionEt ?? row.record.startEt;

export function buildTrackAdapters(input: TrackInputs, ops: TrackOperations): TimelineTrackAdapter[] {
  const out: TimelineTrackAdapter[] = [];

  // Plugin and observation tracks first, then activities, events and
  // profiles: the order the dock has always drawn them in, which is the
  // catalog default a personal layout starts from.
  const exposures = input.observations.filter(row => row.record.acquisitionEt !== null || row.record.productId !== null);
  const exposureAdapter = (id: string, label: string, rows: readonly LoadedObservation[]): TimelineTrackAdapter => {
    const byId = new Map(rows.map(row => [ops.observationKey(row.record.ref), row]));
    const selected = rows.find(ops.isSelectedObservation);
    return {
      descriptor: { id, kind: 'plugin', label, entity: rows.find(r => r.record.spacecraft)?.record.spacecraft ?? null },
      noun: 'exposure',
      records: sortNavRecords(rows.map(row => ({
        id: ops.observationKey(row.record.ref), label: row.record.label, et: exposureEt(row), end: row.record.endEt,
        keywords: [row.record.productId, row.record.target, row.record.instrument, row.record.spacecraft].filter(Boolean).join(' '),
      }))),
      selectedId: selected ? ops.observationKey(selected.record.ref) : null,
      actions: ['fly', ...(selected && ops.replayAvailable(selected) ? ['replay' as const] : [])],
      run: (recordId, action, opts) => {
        const row = byId.get(recordId);
        if (row) return ops.observation(row, action, opts);
      },
    };
  };
  // Track order and membership come from the window-independent resolve
  // where there is one; tracks that only the window has (plain plugin
  // tracks with nothing to resolve over the exposures' span) follow.
  const membership = input.membershipTracks ?? input.pluginTracks;
  const byExposureTrack = assignExposures(membership, exposures);
  const windowById = new Map(input.pluginTracks.map(t => [t.track.id, t]));
  const ordered: { id: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const t of [...membership, ...input.pluginTracks]) {
    if (seen.has(t.track.id)) continue;
    seen.add(t.track.id);
    ordered.push({ id: t.track.id, label: t.track.label });
  }
  if (byExposureTrack.has(OBSERVATION_WINDOWS) && !seen.has(OBSERVATION_WINDOWS)) {
    ordered.push({ id: OBSERVATION_WINDOWS, label: 'Observations' });
  }

  const selectedInterval = ops.selectedInterval();
  for (const { id: trackKey, label } of ordered) {
    const id = pluginTrackId(trackKey);
    const rows = byExposureTrack.get(trackKey);
    if (rows?.length) {
      out.push(exposureAdapter(id, label, rows));
      continue;
    }
    const resolved = windowById.get(trackKey);
    // The viewer's own observation track only stands for exposures; with
    // none assigned to it, it has nothing to show.
    if (trackKey === OBSERVATION_WINDOWS || !resolved) continue;
    // A plain plugin track: its intervals in the window (records beyond the
    // window are a follow-up), selected through the shared interval
    // selection so a mark click and the navigator agree.
    const records = sortNavRecords(resolved.intervals.map(iv => ({
      id: intervalRecordId(iv), label: iv.label ?? label, et: iv.startEt, end: iv.endEt,
    })));
    const byId = new Map(records.map(r => [r.id, r]));
    out.push({
      descriptor: { id, kind: 'plugin', label, entity: null },
      noun: 'interval',
      records,
      selectedId: selectedInterval?.trackId === id && byId.has(selectedInterval.recordId) ? selectedInterval.recordId : null,
      actions: [],
      run: (recordId, action) => {
        const r = byId.get(recordId);
        if (!r) return;
        if (action === 'select') ops.selectInterval(id, recordId);
        else if (action === 'seek') {
          ops.selectInterval(id, recordId);
          ops.seekTo(r.et);
        }
      },
    });
  }

  for (const series of input.activitySeries) {
    const first = series.items[0];
    if (!first) continue;
    const kind = series.grouped ? series.label : ACTIVITY_KINDS[series.label] ?? series.label;
    const selected = series.items.find(a => ops.isSelectedEvent(ops.activityEvent(a)));
    out.push({
      descriptor: { id: activityTrackId(series.id), kind: 'activity', label: kind, entity: first.vehicle },
      noun: series.grouped ? 'activity' : ACTIVITY_NOUNS[series.label] ?? 'activity',
      records: sortNavRecords(series.items.map(a => ({ id: a.id, label: a.name, et: a.start, end: a.end, enabled: a.enabled !== false }))),
      selectedId: selected?.id ?? null,
      actions: [],
      run: (recordId, action) => {
        if (action === 'select') ops.selectActivity(recordId);
        else if (action === 'seek') {
          ops.selectActivity(recordId);
          ops.seekActivity(recordId);
        }
      },
    });
  }

  for (const item of input.eventQueries) {
    const events = input.eventResults[item.id] ?? [];
    const b = item.query.bodies ?? {};
    const byId = new Map(events.map(e => [e.id, e]));
    const selected = events.find(e => ops.isSelectedEvent(e));
    out.push({
      descriptor: {
        id: eventTrackId(item.id), kind: 'event', label: input.eventLaneTitle(item),
        entity: b.observer ?? b.target ?? b.front ?? null,
      },
      noun: 'event',
      records: sortNavRecords(events.map(e => ({ id: e.id, label: e.label, et: eventStart(e), end: eventEnd(e) }))),
      selectedId: selected?.id ?? null,
      actions: [],
      run: (recordId, action) => {
        const event = byId.get(recordId);
        if (!event) return;
        if (action === 'select') ops.selectEventForInspection(event);
        else if (action === 'seek') ops.selectEvent(event);
      },
    });
  }

  for (const item of input.profiles) {
    out.push({
      descriptor: { id: profileTrackId(item.id), kind: 'profile', label: input.profileTitle(item), entity: ops.profileObserver(item) },
      noun: 'sample',
      records: [],
      selectedId: undefined,
      actions: [],
      run: () => {},
    });
  }
  return out;
}
