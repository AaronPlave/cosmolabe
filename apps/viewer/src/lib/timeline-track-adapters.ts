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
import { sortNavRecords, type NavRecord, type TrackCoverage } from './timeline-navigator';
import type { LoadedObservation } from './observation-control.svelte';
import { sameExposure, type ResolvedTrack } from './plugin-tracks';
import type { TimeInterval } from '@cosmolabe/three';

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
  /** A window-limited track's loaded and known counts; absent for an eager track. */
  coverage?: TrackCoverage;
  /**
   * A window-limited track: reach the nearest record past the loaded span
   * (asking the provider), select it and move the clock to it. Resolves
   * false at the end of the record or when superseded; rejects on failure.
   */
  stepBeyond?(direction: -1 | 1, fromEt: number, signal: AbortSignal): Promise<boolean>;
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
  /** Select what an interval without an exposure stands for (a campaign
   *  span, a swath): the same as clicking its mark. Never seeks. */
  observationInterval(interval: TimeInterval): void;
  /** Seek for a record with no domain selection (a plain plugin interval). */
  seekTo(et: number): void;
  /** The selected plain plugin interval, as `{ trackId, recordId }`, if any. */
  selectedInterval(): { trackId: string; recordId: string; record?: { label: string; et: number; end?: number } } | null;
  selectInterval(trackId: string, recordId: string, record?: { label: string; et: number; end?: number }): void;
  /** A window-limited track's nearest record past `et` (`BoundedTrackSource.neighbor`); null when none or unsupported. */
  trackNeighbor?(trackId: string, et: number, direction: -1 | 1, signal: AbortSignal): Promise<TimeInterval | null>;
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

type ObservationPart = NonNullable<TimeInterval['observation']>;

/** The exposures an interval stands for: its observation and alternatives
 *  that name one. A campaign span or a swath stands for none. */
function intervalExposures(iv: TimeInterval): ObservationPart[] {
  return [iv.observation, ...(iv.observationAlternatives ?? [])].filter((o): o is ObservationPart => !!o?.exposure);
}

/** Lookup keys that any two `sameExposure` matches share at least one of. */
function exposureKeys(o: ObservationPart): string[] {
  const e = o.exposure!;
  const keys = [`n:${o.name}:${e.groupIndex}:${e.sampleIndex ?? ''}`];
  if (e.recordId && o.campaign) keys.push(`r:${o.campaign}:${e.recordId}:${e.et}`);
  return keys;
}

/** Finds the loaded exposure an interval stands for, by exposure identity. */
export function exposureMatcher(exposures: readonly LoadedObservation[]): (iv: TimeInterval) => LoadedObservation | null {
  const index = new Map<string, LoadedObservation[]>();
  for (const row of exposures) {
    for (const part of row.selections) {
      if (!part.exposure) continue;
      for (const key of exposureKeys(part)) {
        const list = index.get(key);
        if (list) { if (!list.includes(row)) list.push(row); } else index.set(key, [row]);
      }
    }
  }
  return iv => {
    for (const part of intervalExposures(iv)) {
      for (const key of exposureKeys(part)) {
        const hit = index.get(key)?.find(row => row.selections.some(s => sameExposure(part, s)));
        if (hit) return hit;
      }
    }
    return null;
  };
}

/**
 * Which plugin track each loaded exposure belongs to: the first track (in
 * track order) with an interval for that very exposure. Intervals without
 * an exposure (a campaign span naming its first product, a swath) claim
 * nothing, so they stay records of their own. Every exposure lands on
 * exactly one track — those no track holds go to the viewer's own
 * observation track — so counts never double and nothing is lost.
 */
export function assignExposures(
  tracks: readonly ResolvedTrack[], exposures: readonly LoadedObservation[],
): Map<string, LoadedObservation[]> {
  const out = new Map<string, LoadedObservation[]>();
  const assigned = new Set<LoadedObservation>();
  const match = exposureMatcher(exposures);
  for (const resolved of tracks) {
    const rows: LoadedObservation[] = [];
    for (const iv of resolved.intervals) {
      const row = match(iv);
      if (row && !assigned.has(row)) { assigned.add(row); rows.push(row); }
    }
    if (rows.length) out.set(resolved.track.id, [...(out.get(resolved.track.id) ?? []), ...rows]);
  }
  const rest = exposures.filter(row => !assigned.has(row));
  if (rest.length) out.set(OBSERVATION_WINDOWS, [...(out.get(OBSERVATION_WINDOWS) ?? []), ...rest]);
  return out;
}

/** A plain plugin interval's record id: stable across windows. */
export function intervalRecordId(iv: { startEt: number; endEt: number; label?: string }): string {
  return `${iv.startEt}:${iv.endEt}:${iv.label ?? ''}`;
}

/**
 * The navigator record a timeline mark for `interval` stands for: the
 * loaded exposure it names, on the track that holds that exposure, else
 * the plain interval record (a campaign span, a swath or group with no
 * product or epoch) on the track that lists it — `laneTrack` first, since
 * a lane's own bar belongs to it. Lane bars and overview marks both resolve
 * here, so a click selects and focuses the same record either way, and a
 * later Seek acts on it.
 */
export function markRecord(
  adapters: readonly TimelineTrackAdapter[],
  interval: TimeInterval,
  match: (iv: TimeInterval) => LoadedObservation | null,
  observationKey: (ref: LoadedObservation['record']['ref']) => string,
  laneTrack?: string,
): { trackId: string; recordId: string } | null {
  const row = match(interval);
  const recordId = row ? observationKey(row.record.ref) : intervalRecordId(interval);
  const holds = (a: TimelineTrackAdapter) => a.descriptor.kind === 'plugin' && a.records.some(r => r.id === recordId);
  const lane = !row && laneTrack ? adapters.find(a => a.descriptor.id === laneTrack && holds(a)) : undefined;
  const owner = lane ?? adapters.find(holds);
  return owner ? { trackId: owner.descriptor.id, recordId } : null;
}

/**
 * The plugin interval a loaded observation row came from, among the
 * window's tracks: the same observation and group over the same span. The
 * overview draws rows; this hands its marks the interval a lane would.
 */
export function rowInterval(tracks: readonly ResolvedTrack[], row: LoadedObservation): TimeInterval | null {
  const part = row.selections[0];
  if (!part?.exposure) return null;
  for (const { intervals } of tracks) {
    for (const iv of intervals) {
      const o = iv.observation;
      if (o?.name === part.name && o.exposure?.groupIndex === part.exposure.groupIndex
        && iv.startEt === row.record.startEt && iv.endEt === row.record.endEt) return iv;
    }
  }
  return null;
}

const exposureEt = (row: LoadedObservation) => row.record.acquisitionEt ?? row.record.startEt;

export function buildTrackAdapters(input: TrackInputs, ops: TrackOperations): TimelineTrackAdapter[] {
  const out: TimelineTrackAdapter[] = [];

  // Plugin and observation tracks first, then activities, events and
  // profiles: the order the dock has always drawn them in, which is the
  // catalog default a personal layout starts from.
  const exposures = input.observations.filter(row => row.record.acquisitionEt !== null || row.record.productId !== null);
  const exposureRecord = (row: LoadedObservation): NavRecord => ({
    id: ops.observationKey(row.record.ref), label: row.record.label, et: exposureEt(row), end: row.record.endEt,
    keywords: [row.record.productId, row.record.target, row.record.instrument, row.record.spacecraft].filter(Boolean).join(' '),
  });
  // Track order and exposure membership come from the window-independent
  // resolve where there is one; tracks that only the window has follow.
  const membership = input.membershipTracks ?? input.pluginTracks;
  const byExposureTrack = assignExposures(membership, exposures);
  const matchExposure = exposureMatcher(exposures);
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

  // Exposures a window-limited track holds in its loaded span are that
  // track's records (it has no whole-mission membership), never the
  // fallback observation track's.
  const boundedHeld = new Set<LoadedObservation>();
  for (const t of input.pluginTracks) {
    if (!t.track.bounded) continue;
    for (const iv of t.intervals) { const row = matchExposure(iv); if (row) boundedHeld.add(row); }
  }
  const membershipById = new Map(membership.map(t => [t.track.id, t]));
  const selectedInterval = ops.selectedInterval();
  for (const { id: trackKey, label } of ordered) {
    const id = pluginTrackId(trackKey);
    // A track's records: the exposures it holds and its intervals that stand
    // for no loaded exposure (campaign spans, swaths, observation windows
    // without a product, plain plugin intervals), both over the whole range
    // for an eager track, so a record never drops out of navigation when it
    // leaves the window. Every mark in the window has a record.
    // A window-limited track (`bounded`) has no whole-mission membership:
    // its records are every interval its loaded span holds, exposures
    // included, counted as loaded, and its selection is remembered while the
    // window moves away from it.
    const window = windowById.get(trackKey);
    const whole = membershipById.get(trackKey);
    const bounded = window?.track.bounded ?? whole?.track.bounded;
    const rows = bounded ? [] : (byExposureTrack.get(trackKey) ?? []).filter(row => trackKey !== OBSERVATION_WINDOWS || !boundedHeld.has(row));
    const intervals = bounded
      ? window?.intervals ?? []
      : ((whole && whole.intervals.length ? whole.intervals : window?.intervals) ?? []).filter(iv => !matchExposure(iv));
    const remembered = bounded && selectedInterval?.trackId === id && selectedInterval.record
      && !intervals.some(iv => intervalRecordId(iv) === selectedInterval.recordId)
      ? { id: selectedInterval.recordId, ...selectedInterval.record } : null;
    if (!rows.length && !intervals.length && !bounded) continue;
    const rowById = new Map(rows.map(row => [ops.observationKey(row.record.ref), row]));
    const ivById = new Map(intervals.map(iv => [intervalRecordId(iv), iv]));
    const intervalRecord = (iv: TimeInterval): NavRecord => ({ id: intervalRecordId(iv), label: iv.label ?? label, et: iv.startEt, end: iv.endEt });
    const records = sortNavRecords([
      ...rows.map(exposureRecord),
      ...intervals.map(intervalRecord),
      ...(remembered ? [remembered] : []),
    ]);
    const selectedRow = rows.find(ops.isSelectedObservation);
    const selectedId = selectedRow ? ops.observationKey(selectedRow.record.ref)
      : selectedInterval?.trackId === id && (ivById.has(selectedInterval.recordId) || remembered) ? selectedInterval.recordId : null;
    const choose = (iv: TimeInterval, seek: boolean) => {
      if (iv.observation) ops.observationInterval(iv);
      const record = intervalRecord(iv);
      ops.selectInterval(id, record.id, bounded ? { label: record.label, et: record.et, end: record.end } : undefined);
      if (seek) ops.seekTo(iv.startEt);
    };
    out.push({
      descriptor: { id, kind: 'plugin', label, entity: rows.find(r => r.record.spacecraft)?.record.spacecraft ?? null },
      noun: !intervals.length ? 'exposure' : !rows.length ? 'interval' : 'record',
      records,
      selectedId,
      actions: selectedRow ? ['fly', ...(ops.replayAvailable(selectedRow) ? ['replay' as const] : [])] : [],
      run: (recordId, action, opts) => {
        const row = rowById.get(recordId);
        if (row) return ops.observation(row, action, opts);
        if (action !== 'select' && action !== 'seek') return;
        const iv = ivById.get(recordId);
        if (iv) return choose(iv, action === 'seek');
        // The remembered selection, outside the loaded span: seek still works.
        if (remembered?.id === recordId && action === 'seek') ops.seekTo(remembered.et);
      },
      ...(bounded ? {
        coverage: { loaded: intervals.length, known: window?.known ?? null },
        ...(ops.trackNeighbor ? {
          stepBeyond: async (direction: -1 | 1, fromEt: number, signal: AbortSignal) => {
            const iv = await ops.trackNeighbor!(trackKey, fromEt, direction, signal);
            if (!iv || signal.aborted) return false;
            choose(iv, true);
            return true;
          },
        } : {}),
      } : {}),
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
