<script lang="ts">
  /**
   * The timeline — a first-class instrument docked along the bottom, not a
   * toolbar that happens to contain a slider.
   *
   * Lifted out of `BottomBar.svelte`, which fused three unrelated things: the
   * transport, the time axis, and the tool buttons that are now the rail's.
   * What is left here is everything that shares the time axis.
   *
   * `shell.timelineDepth` is the progressive-depth control #71 asks for: a
   * minimal transport strip by default — which already carries the configured
   * event results as marks on the track — and an expanded region below the
   * axis: one lane per configured event query, then the continuous geometry
   * profiles (#65). Every row is laid over
   * the track's own horizontal extent and reads the same window, playhead and
   * ghost playhead, so the whole dock is one instrument rather than a
   * transport with charts attached. Collapsing returns the region's height to
   * the scene; the profiles stay configured.
   */
  import {
    vs, togglePlay, setTimeRate, setDirection,
    stepForward, stepBackward, scrubTo, scrubToEt, jumpToEt, cancelScrub, setTime,
    resetScrubberZoom, setZoomDuration, etToUtcString,
    setScrubberWindow, panScrubberBy, getRenderer, previewObservationSelection,
    detachTimelineFollow, recenterOnPlayhead, openBodyInfo, selectObservationInterval, setPlaying, MIN_WINDOW_SECONDS,
  } from '../../lib/viewer-state.svelte';
  import { navigatorPosition, nearestAcrossTracks } from '../../lib/timeline-navigator';
  import {
    timeline, rowHover, isClusterId, publishRowHover, timelineSurface, ghostEt, timelineFraction, clockLines, pointerTimestamp, zoomTimeline, stepZoomAnchor, TIMELINE_ZOOM_STEP,
    eventKey, eventHoverTargets, focusTrack, registerTimelineNavigator, registerRecordChooser, chooseTimelineRecord, profileRowHeight, selectTimelineInterval,
    type ProfileEventTick, type TimelineGestureOptions,
  } from '../../lib/timeline.svelte';
  import { eventEnd, eventStart } from '@cosmolabe/core';
  import { untrack } from 'svelte';
  import ProfileRow from './ProfileRow.svelte';
  import TimelineNavigator from './TimelineNavigator.svelte';
  import TimelineNavigatorEmpty from './TimelineNavigatorEmpty.svelte';
  import MissionOverview, { type OverviewTip } from './MissionOverview.svelte';
  import { isOverviewPhase, overviewMilestone, OVERVIEW_WEIGHT } from '../../lib/mission-overview';
  import TimelineTrackManager from './TimelineTrackManager.svelte';
  import EventLane from './EventLane.svelte';
  import PluginTrackLane from './PluginTrackLane.svelte';
  import SourceTrackLane from './SourceTrackLane.svelte';
  import { TimeController, rateLabel, type TimeInterval } from '@cosmolabe/three';
  import {
    loadedObservations, matchesObservation, observationControl, observationKey, observationReplayLabel, observationUtc,
    type LoadedObservation,
  } from '../../lib/observation-control.svelte';
  import { observationTrackMarks, resolvePluginTracks } from '../../lib/plugin-tracks';
  import MissionActivityTimeline from './MissionActivityTimeline.svelte';
  import { activityEvent, activitySeries, laneColor } from '../../lib/mission-activities';
  import { clusterTooltip, eventTooltip, type TooltipContent } from '../../lib/timeline-tooltip';
  import { selectActivity, seekActivity } from '../../lib/activity-control';
  import {
    buildTrackAdapters, activityTrackId, eventTrackId, pluginTrackId, profileTrackId, exposureMatcher, markRecord, rowInterval, type RecordAction, type TrackOperations, type TimelineTrackAdapter,
  } from '../../lib/timeline-track-adapters';
  import { arrangeTracks, visibleTrackIds, MIN_TRACK_HEIGHT, MAX_TRACK_HEIGHT, type TrackDescriptor } from '../../lib/timeline-tracks';
  import type { SourceEntity } from './TimelineTrackManager.svelte';
  import { trackLayout, loadTrackLayout, setTimelineOverview, setTimelineGroupCollapsed, setTimelineTrackHeight, setTimelineDockHeight, registerTimelineTracks, setTimelineSourceTrack } from '../../lib/timeline-layout.svelte';
  import { timelineStep, runTimelineStep, supersedeTimelineStep, clearTimelineStepMessage } from '../../lib/timeline-navigation.svelte';
  import { sourceTrackId, FOLLOW_TRACKED, coverageCache } from '../../lib/source-coverage';
  import { getUniverse } from '../../lib/loader';
  import { coverageRevision } from '../../lib/scene-buffer.svelte';
  import { etFromDate, etToDate, etFromCalendarString, type GeometryEvent, type MissionActivity } from '@cosmolabe/core';
  import ClusterChoice from './ClusterChoice.svelte';
  import { aggregateSpans, clusterClick, clusterZoomWindow, clusterHint, unionSpans, type AggregatedMark } from '../../lib/timeline-aggregate';
  import { extentText, checkCustomRange } from '../../lib/timeline-range';
  import { catalogs } from '../../lib/catalogs.svelte';
  import { profileQuantity, profileAnnotations, profileTickMarks } from '../../lib/profile-sampling';
  import SelectedEventInspector from './SelectedEventInspector.svelte';
  import RangeControl, { type RangeControlProps } from '../RangeControl.svelte';
  import { shell, setTimelineDepth, isToolOpen } from '../../lib/shell.svelte';
  import { inWindow } from '../../lib/scrubber-math';
  import { getSpice } from '../../lib/loader';
  import {
    ef, previewEvent, selectEvent, selectEventForInspection, syncOccultationGeometryAtTime, configuredEventQueries,
    isSelectedEvent, selectedEventOf, EVENT_KINDS,
  } from '../../lib/event-finder.svelte';
  import { allTimelineEvents, visibleTimelineEvents, analysis, configuredProfiles, resolveProfile } from '../../lib/analysis.svelte';
  import {
    eventContainsTime, eventLaneTitle, eventTimelineFractions,
  } from '../../lib/event-query';
  import {
    ChevronLeft, Play, Pause, Check,
    ChevronRight, ChevronUp, ChevronDown,
  } from 'lucide-svelte';
  import TimeScrubber from '../TimeScrubber.svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { Button, buttonVariants } from '$lib/components/ui/button';
  import { Separator } from '$lib/components/ui/separator';
  import { Kbd } from '$lib/components/ui/kbd';
  import SegmentedControl from '$lib/components/ui/segmented-control.svelte';
  import { cn } from '$lib/utils.js';
  import Input from '$lib/components/ui/input/input.svelte';
  import { layerRoot, toWorkspace, workspaceSize } from '../../lib/workspace.svelte';

  interface Props {
    /** Render bare, for a parent that supplies the surrounding chrome. */
    inline?: boolean;
  }

  let { inline = false }: Props = $props();

  let height = $state(0);
  $effect(() => {
    // Only the outermost bottom surface reports: when compact folds this into
    // the shared dock, that dock measures itself and this would report the
    // inner row's height instead.
    if (!inline) shell.chromeBottom = height;
  });

  let gotoTimeOpen = $state(false);
  let gotoTimeValue = $state('');
  let gotoTimeError = $state(false);

  const compact = $derived(shell.layout === 'compact');
  const expanded = $derived(shell.timelineDepth === 'expanded');
  /**
   * The rate and step controls are secondary: on a phone they are what pushes
   * the transport onto extra rows. Expanding the timeline brings them back,
   * which is the same progressive-depth control the lane region uses.
   */
  const secondaryHidden = $derived(compact && !expanded);
  /**
   * Desktop, expanded: the dock is one grid — label gutter, time axis,
   * readout rail — and the transport takes two rows of it: controls, track
   * and clock; then "+ Profile", the axis caption, nothing. So the track is
   * the axis column every row below draws on, and the controls and clock
   * centre on the track rather than on the track and its caption together.
   * Collapsed keeps the one-row transport strip.
   */
  const gridded = $derived(expanded && !compact);
  /**
   * A phone, expanded: a header line — controls, clock, actions — over a
   * full-width track, the same width as the stacked rows' plots below it.
   */
  const phoneStacked = $derived(expanded && compact);

  // ── Scrubber state ──

  // Unclamped: a playhead outside the zoomed window is out of view — on the
  // track, on the lanes, everywhere — rather than pinned to an edge where it
  // would name a time it is not at.
  let currentFraction = $derived(timelineFraction(vs.et));

  // A streamed catalog (#440): which spans of the visible range can be shown
  // at once, which are on their way, which are not loaded; and the time asked
  // for while the clock holds at the last ready one.
  const kernelBuffer = $derived.by(() => {
    void vs.kernelBufferRevision;
    const src = vs.kernelBuffer;
    if (!src || !(vs.scrubMax > vs.scrubMin)) return null;
    return {
      ranges: src.buffer(vs.scrubMin, vs.scrubMax).map((r) => ({
        start: timelineFraction(r.start), end: timelineFraction(r.end), state: r.state,
        title: `${{ ready: 'Positions resident', loading: 'Positions loading', absent: 'Positions not resident', failed: 'Position kernels failed' }[r.state]} · ${etToUtcString(r.start)} – ${etToUtcString(r.end)}`,
      })),
      attitudeGaps: src.attitudeGaps(vs.scrubMin, vs.scrubMax).map(([a, b]) => ({
        start: timelineFraction(a), end: timelineFraction(b),
        title: `No pointing data for ${src.pointingOf ?? 'the spacecraft'} · ${etToUtcString(a)} – ${etToUtcString(b)}`,
      })),
    };
  });
  const requestedFraction = $derived(vs.kernelRequestedEt == null ? null : timelineFraction(vs.kernelRequestedEt));

  let baseRange = $derived(vs.scrubBaseMax - vs.scrubBaseMin);
  let currentRange = $derived(vs.scrubMax - vs.scrubMin);


  // A clicked result is navigation/detail state. The 3D explanatory overlay
  // follows whichever enabled occultation the shared playhead is actually in,
  // so scrubbing and playback reveal cached events without extra clicks.
  $effect(() => {
    syncOccultationGeometryAtTime();
  });

  // One lane per participating query. Hidden ones stay listed (dimmed, with
  // their eye toggle) so they can be shown again from here; disabled ones are
  // out of the analysis entirely and have nothing to draw.
  // An event search or profile is a track while its definition is on the
  // timeline (`visible`, which share links carry); off it, the manager's Add
  // search lists it (#344 owner review).
  let eventLanes = $derived(configuredEventQueries().filter((item) => item.enabled && item.visible));
  const missionActivitySeries = $derived.by(() => {
    return activitySeries(vs.activities);
  });

  // Plugin-contributed tracks (`ui.timelineTracks`), re-asked whenever the
  // window or the scene changes — the slot's contract is "called when the
  // timeline range changes".
  const pluginTracks = $derived.by(() => {
    void vs.observationRevision;
    return vs.sceneLoaded ? resolvePluginTracks(getRenderer(), vs.scrubMin, vs.scrubMax) : [];
  });
  const observationRows = $derived(loadedObservations());
  const exposures = $derived(observationRows.filter(row => row.record.acquisitionEt !== null || row.record.productId !== null)
    .sort((a, b) => (a.record.acquisitionEt ?? a.record.startEt) - (b.record.acquisitionEt ?? b.record.startEt)));
  // The same eager tracks over the whole navigable range (and every loaded
  // exposure's span), so a track's records, which track an exposure belongs
  // to, and the navigator's counts do not change as the window pans or
  // zooms. Window-limited tracks are listed but never asked here. Re-asked
  // when the observations or the range change.
  const membershipTracks = $derived.by(() => {
    void vs.observationRevision;
    if (!vs.sceneLoaded) return [];
    let min = vs.scrubBaseMin, max = vs.scrubBaseMax;
    for (const row of exposures) {
      min = Math.min(min, row.record.startEt);
      max = Math.max(max, row.record.endEt);
    }
    if (!(max > min)) return [];
    return untrack(() => resolvePluginTracks(getRenderer(), min, max, { skipBounded: true }));
  });
  const externalObservationPreview = $derived(vs.observationPreview ?? vs.observationHover?.observation);

  // ── Tracks (#344) ──
  //
  // One ordered presentation model over the rows the dock draws: plugin and
  // observation tracks, mission activities, event lanes, profiles. It decides
  // order, grouping, visibility, height and which track the navigator is on;
  // what a record *is* and how it is selected stays with its domain.
  const profileItems = $derived(configuredProfiles().filter(item => item.visible));
  $effect(() => {
    const catalog = catalogs.currentUrl ?? vs.catalogName ?? null;
    untrack(() => loadTrackLayout(catalog));
  });

  function selectExposure(row: LoadedObservation) {
    if (!observationControl.selectObservation(row.record.ref, { action: 'select' })) return false;
    const selection = row.selections[0];
    if (selection?.exposure?.previewImage) openBodyInfo(selection.name);
    return true;
  }
  const trackOps: TrackOperations = {
    isSelectedEvent,
    activityEvent,
    selectActivity: id => { selectActivity(id); },
    seekActivity: id => { seekActivity(id); },
    selectEventForInspection,
    selectEvent: event => { selectEvent(event); },
    observationKey,
    isSelectedObservation: row => row.selections.some(part => matchesObservation(vs.selectedObservation, part)),
    observation: (row, action: RecordAction, opts) => {
      if (action === 'replay') return observationControl.replayObservation(row.record.ref, { signal: opts?.signal });
      if (action === 'select') return void selectExposure(row);
      return observationControl.selectObservation(row.record.ref, { action, openInspector: true });
    },
    replayAvailable: row => observationReplayLabel(row, 0) !== 'Replay unavailable',
    observationInterval: interval => selectObservationInterval(interval),
    seekTo: et => setTime(et),
    selectedInterval: () => timeline.selectedInterval,
    selectInterval: (trackId, recordId, record) => selectTimelineInterval(trackId, recordId, record),
    trackNeighbor: async (trackKey, et, direction, signal) => {
      const r = getRenderer();
      const track = r?.getPlugins().flatMap(p => p.ui?.timelineTracks ?? []).find(t => t.id === trackKey);
      if (!r || !track?.bounded?.neighbor) return null;
      return await track.bounded.neighbor(et, direction, r.getContext(), signal);
    },
    profileObserver: item => resolveProfile(item).bodies.observer ?? null,
  };
  const trackAdapters = $derived(buildTrackAdapters({
    activitySeries: missionActivitySeries,
    eventQueries: eventLanes,
    eventResults: analysis.eventResults,
    eventLaneTitle: item => eventLaneTitle(item, EVENT_KINDS.find(k => k.kind === item.query.kind)?.label),
    pluginTracks,
    membershipTracks,
    observations: observationRows,
    profiles: profileItems,
    profileTitle: item => profileQuantity(item.profile.quantity)?.label ?? item.profile.quantity,
  }, trackOps));
  // Data coverage tracks (#344 §4): listed by entity in the layout,
  // off until added. `@tracked` follows the camera's tracked entity.
  const sourceDescriptors = $derived(trackLayout.layout.sources.map((entity): TrackDescriptor => ({
    id: sourceTrackId(entity), kind: 'source',
    label: entity === FOLLOW_TRACKED ? 'Data coverage · tracked entity' : `Data coverage · ${entity}`,
    entity: entity === FOLLOW_TRACKED ? vs.trackedBodyName : entity,
  })));
  // Entities a source track can be added for: the tracked entity (followed)
  // and the selected one first, then spacecraft, then every other body; the
  // manager lists the first few and searches the rest.
  const sourceEntities = $derived.by((): SourceEntity[] => {
    const listed = new Set(trackLayout.layout.sources);
    const out: SourceEntity[] = [];
    if (!listed.has(FOLLOW_TRACKED)) out.push({ id: FOLLOW_TRACKED, label: 'Follow tracked entity', detail: vs.trackedBodyName ? `Now ${vs.trackedBodyName}; changes with the camera` : 'Changes with the camera' });
    const rank = (b: typeof vs.bodies[number]) => b.name === vs.trackedBodyName ? 0 : b.name === vs.selectedBodyName ? 1 : b.classification === 'spacecraft' ? 2 : b.role === 'instrument' ? 3 : 4;
    const bodies = vs.bodies.filter(b => !listed.has(b.name)).map((b, i) => ({ b, i })).sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i);
    for (const { b } of bodies) {
      const why = b.name === vs.trackedBodyName ? 'Tracked' : b.name === vs.selectedBodyName ? 'Selected' : b.classification ?? b.role;
      out.push({ id: b.name, label: b.name, detail: why ? String(why).replace(/^./, c => c.toUpperCase()) : undefined });
    }
    return out;
  });
  const trackDescriptors = $derived([...trackAdapters.map(a => a.descriptor), ...sourceDescriptors]);
  $effect(() => registerTimelineTracks(() => trackDescriptors));
  const arranged = $derived(arrangeTracks(trackDescriptors, trackLayout.layout));
  // A header that names the entity: its rows needn't repeat it.
  const groupNamesEntity = $derived(arranged.showGroupHeaders && trackLayout.layout.grouping === 'entity');
  // What each plugin lane draws: the window's intervals, else (a track whose
  // exposures are all outside the window) the track with nothing in view.
  const resolvedById = $derived.by(() => {
    const byId = new Map(pluginTracks.map(t => [pluginTrackId(t.track.id), t]));
    for (const a of trackAdapters) {
      if (a.descriptor.kind !== 'plugin' || byId.has(a.descriptor.id)) continue;
      const known = membershipTracks.find(t => pluginTrackId(t.track.id) === a.descriptor.id);
      byId.set(a.descriptor.id, known ?? {
        track: { id: a.descriptor.id.slice('plugin:'.length), label: a.descriptor.label, color: '#6cadd4', getIntervals: () => [] },
        intervals: [],
      });
    }
    return byId;
  });
  const seriesById = $derived(new Map(missionActivitySeries.map(s => [activityTrackId(s.id), s])));
  const eventById = $derived(new Map(eventLanes.map(item => [eventTrackId(item.id), item])));
  const profileById = $derived(new Map(profileItems.map((item, i) => [profileTrackId(item.id), { item, i }])));

  // The navigator is on the focused track while it is shown and has records
  // to step through; otherwise on the first such track. Nothing but a mark
  // click, a row label or the navigator's own track menu moves the focus —
  // hover, playback and selection in the scene leave it where it is.
  const navTracks = $derived.by(() => {
    const byId = new Map(trackAdapters.map(a => [a.descriptor.id, a]));
    return visibleTrackIds(arranged).map(id => byId.get(id)!).filter(a => a && (a.records.length > 0 || !!a.stepBeyond));
  });
  // Only a focused track gets the navigator: nothing is reselected for the
  // user, and with no focus there is no navigator row at all.
  const navTrack = $derived(navTracks.find(a => a.descriptor.id === timeline.focusedTrack));
  /**
   * Previous / next on the focused track: select the record and move the
   * clock to it (with `seek` false, select only — the host's promise for its
   * selection-only call). From the dock itself, not the navigator bar, so it
   * works collapsed (no bar), streaming, and from the global keys.
   */
  function stepRecord(direction: -1 | 1, seek = true): boolean {
    const adapter = navTrack;
    if (!adapter) {
      // Nothing focused (or the focused track was hidden or removed): step to
      // the nearest record on any shown track, which focuses that track.
      const hit = nearestAcrossTracks(navTracks, vs.et, direction);
      if (!hit) return false;
      supersedeTimelineStep();
      if (seek) setPlaying(false);
      hit.track.run(hit.record.id, seek ? 'seek' : 'select');
      focusTrack(hit.track.descriptor.id);
      return true;
    }
    const position = navigatorPosition(adapter.records, adapter.selectedId ?? null, vs.et);
    const record = direction < 0 ? position.previous : position.next;
    if (!record) {
      // Past a window-limited track's loaded span: ask its provider,
      // through the one shared, cancellable step.
      if (!seek || !adapter.stepBeyond) return false;
      const from = position.index >= 0 ? adapter.records[position.index]!.et : vs.et;
      setPlaying(false);
      focusTrack(adapter.descriptor.id);
      void stepPastLoaded(adapter, direction, from);
      return true;
    }
    supersedeTimelineStep();
    if (seek) setPlaying(false);
    adapter.run(record.id, seek ? 'seek' : 'select');
    focusTrack(adapter.descriptor.id);
    return true;
  }
  function stepPastLoaded(adapter: TimelineTrackAdapter, direction: -1 | 1, from: number) {
    return runTimelineStep(adapter.descriptor.id, vs.et, signal => adapter.stepBeyond!(direction, from, signal), {
      none: `No ${direction < 0 ? 'earlier' : 'later'} ${adapter.noun}.`,
      failed: e => `Couldn't load the ${direction < 0 ? 'previous' : 'next'} ${adapter.noun}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  // Anything newer cancels a provider step in flight: a seek or clock change,
  // another focused track, another catalog, or the dock going away.
  $effect(() => {
    const et = vs.et, focused = timeline.focusedTrack;
    void trackLayout.catalog;
    untrack(() => {
      if (!timelineStep.busy) return;
      if (et !== timelineStep.startEt || focused !== timelineStep.trackId) supersedeTimelineStep();
    });
  });
  $effect(() => () => supersedeTimelineStep());
  // A step's outcome, said once, then cleared.
  $effect(() => {
    if (!timelineStep.message) return;
    const id = setTimeout(clearTimelineStepMessage, 5000);
    return () => clearTimeout(id);
  });
  $effect(() => registerTimelineNavigator((direction, seek) => stepRecord(direction, seek)));
  /** A mark's click: focus its track, select the record, move the clock to it. */
  function chooseRecord(trackId: string, recordId: string): boolean {
    const adapter = trackAdapters.find(a => a.descriptor.id === trackId);
    if (!adapter?.records.some(r => r.id === recordId)) return false;
    supersedeTimelineStep();
    setPlaying(false);
    adapter.run(recordId, 'seek');
    focusTrack(trackId);
    return true;
  }
  $effect(() => registerRecordChooser(chooseRecord));

  $effect(() => {
    const root = rootEl;
    if (!root) return;
    root.addEventListener('keydown', onDockKeydown);
    return () => root.removeEventListener('keydown', onDockKeydown);
  });
  /**
   * `[` / `]` inside the dock: previous / next on the focused track (or the
   * nearest on any shown track). Escape inside the dock clears the track
   * focus; popovers are portalled out of the dock, so their own Escape never
   * reaches here.
   */
  function onDockKeydown(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
    if (e.key === 'Escape') {
      if (timeline.focusedTrack == null) return;
      e.preventDefault();
      focusTrack(null);
      return;
    }
    if (e.key !== '[' && e.key !== ']') return;
    if (!navTracks.length) return;
    // Handled here, so the global camera dolly on [ / ] does not also run.
    e.preventDefault();
    stepRecord(e.key === '[' ? -1 : 1);
  }

  /** The track a timeline event belongs to, for focus. */
  function trackOfEvent(event: { id: string; queryId: string; kind: string }): string | null {
    if (event.kind === 'mission-activity') {
      const series = missionActivitySeries.find(s => s.items.some(a => a.id === event.id));
      return series ? activityTrackId(series.id) : null;
    }
    return eventById.has(eventTrackId(event.queryId)) ? eventTrackId(event.queryId) : null;
  }
  function trackOfExposure(row: LoadedObservation): string | null {
    const key = observationKey(row.record.ref);
    return trackAdapters.find(a => a.descriptor.kind === 'plugin' && a.records.some(r => r.id === key))?.descriptor.id ?? null;
  }
  // One mapping from a mark to its navigator record, for lane bars and
  // overview marks alike: selecting through the record's own track keeps
  // the scene, the navigator and a later Seek on the same thing.
  const matchExposure = $derived(exposureMatcher(exposures));
  function chooseMark(interval: TimeInterval, laneTrack?: string): boolean {
    const target = markRecord(trackAdapters, interval, matchExposure, observationKey, laneTrack);
    return !!target && chooseRecord(target.trackId, target.recordId);
  }

  // Direct resize: a row's lower edge, live while dragged, stored on release.
  let dragHeight = $state<{ id: string; px: number } | null>(null);
  function heightOf(id: string): number | null {
    return dragHeight?.id === id ? dragHeight.px : trackLayout.layout.heights[id] ?? null;
  }
  function onTrackResizeStart(e: PointerEvent, id: string) {
    if (e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    const slot = handle.parentElement;
    if (!slot) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    // A row with nested rows (a source track's channels) resizes its own
    // main row, never the whole slot.
    const startHeight = (slot.querySelector<HTMLElement>('[data-tl-resize-base]') ?? slot).getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      const px = Math.round(Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, startHeight + ev.clientY - startY)));
      dragHeight = { id, px };
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      if (dragHeight?.id === id) setTimelineTrackHeight(id, dragHeight.px);
      dragHeight = null;
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // ── Transport overview ──
  //
  // The track is an overview, not a lossless stack: each event family (query)
  // gets a sub-band a few px tall, so overlapping results from different
  // queries do not share pixels; within a family, overlaps merge visually.
  // Exact distinctions are the lanes'. Past three families, bands get too
  // thin to read and the overview becomes a density instead.
  const MAX_BANDS = 3;
  const overviewEvents = $derived.by(() => {
    const events = visibleTimelineEvents();
    if (expanded) return events;
    // Collapsed, the ruler leads with dates and a quiet row of marks: mission
    // phases (which can span the whole window) are left to the expanded
    // dock's phase row and overview, never filled over the dates (#344 Dec 27).
    const omitted = new Set(vs.activities.filter(a => a.showInSummary === false || a.kind === 'phase').map(a => a.id));
    return events.filter(event => event.kind !== 'mission-activity' || !omitted.has(event.id));
  });
  const eventGeometry = $derived.by(() => {
    const range = { start: vs.scrubMin, end: vs.scrubMax };
    const drawn = overviewEvents.flatMap((event) => {
      // Events outside the window are dropped rather than clamped to an edge,
      // where they would read as happening at a time they do not.
      const span = eventTimelineFractions(event, range);
      return span ? [{ event, span }] : [];
    });
    // Semantic zoom by the transport's actual pixel width, per family, with
    // the lanes' grammar (timeline-aggregate): marks the screen can't tell
    // apart become one counted cluster; the selected record stays itself.
    const byFamily = new Map<string, typeof drawn>();
    for (const d of drawn) byFamily.set(d.event.queryId, [...(byFamily.get(d.event.queryId) ?? []), d]);
    const marks: AggregatedMark<typeof drawn[number]>[] = [];
    for (const list of byFamily.values()) {
      marks.push(...aggregateSpans(list.map(d => ({ item: d, start: d.span.start, end: d.span.end })),
        { widthPx: trackBox.width || 1000, keep: d => isSelectedEvent(d.event) }));
    }
    return { marks, families: [...byFamily.keys()], drawn };
  });
  let clusterChoice = $state<ReturnType<typeof ClusterChoice>>();
  let clusterChoose: ((id: string) => void) | null = null;
  /** A cluster at its narrowest (members sharing an instant): offer them. */
  function offerMembers(members: { id: string; label: string; et: number }[], choose: (id: string) => void) {
    const anchor = document.activeElement instanceof HTMLElement ? document.activeElement : rootEl;
    if (!anchor) return;
    clusterChoose = choose;
    void clusterChoice?.open(anchor, members.map(m => ({ id: m.id, label: m.label, detail: etToUtcString(m.et) })));
  }
  /** Zoom onto a cluster while that separates it; else offer its members. */
  function openCluster(start: number, end: number, members: { id: string; label: string; et: number }[], choose: (id: string) => void, e?: MouseEvent) {
    if (clusterClick(start, end, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS, e) === 'zoom') {
      detachTimelineFollow();
      const w = clusterZoomWindow(start, end);
      setScrubberWindow(w.start, w.end);
      return;
    }
    offerMembers(members, choose);
  }
  const eventChoose = (event: GeometryEvent) => {
    const track = trackOfEvent(event);
    if (track && chooseTimelineRecord(track, event.id)) return;
    setPlaying(false);
    selectEvent(event);
  };
  const clusterMarkers = $derived(eventGeometry.marks.flatMap(mark => {
    if (mark.kind !== 'cluster') return [];
    const families = eventGeometry.families;
    const first = mark.items[0]!.event;
    const n = mark.items.length;
    const noun = first.kind === 'mission-activity' ? 'activities' : 'events';
    return [{
      id: `cluster:${eventKey(first)}:${n}`,
      queryId: first.queryId,
      fraction: mark.start,
      endFraction: mark.end,
      selected: false,
      preview: false,
      active: mark.items.some(d => eventContainsTime(d.event, vs.et)),
      title: `${n} ${noun} · ${etToUtcString(eventStart(first))} – ${etToUtcString(Math.max(...mark.items.map(d => eventEnd(d.event))))} · ${clusterHint(eventStart(first), Math.max(...mark.items.map(d => eventEnd(d.event))), vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS)}`,
      // Drawn where its members fall, not as the aggregation's badge box.
      segments: unionSpans(mark.items.map(d => d.span), 1 / Math.max(1, trackBox.width || 1000)),
      kind: first.kind,
      state: first.state,
      participants: relevanceOf(first),
      previewed: false,
      count: n,
      band: families.length <= MAX_BANDS ? families.indexOf(first.queryId) : undefined,
      bands: families.length,
      onSelect: (e?: MouseEvent) => openCluster(
        Math.min(...mark.items.map(d => eventStart(d.event))), Math.max(...mark.items.map(d => eventEnd(d.event))),
        mark.items.map(d => ({ id: eventKey(d.event), label: d.event.label, et: eventStart(d.event) })),
        id => { const hit = mark.items.find(d => eventKey(d.event) === id); if (hit) eventChoose(hit.event); },
        e,
      ),
      onPreview: () => {},
      onPreviewEnd: () => {},
    }];
  }));
  // Who an event is about, for a profile's relevance: its roles, and for a
  // mission activity its body too (Jupiter for Cassini's Jupiter flyby), so
  // it shows on the Cassini to Jupiter distance plot (#344 re-review).
  const activityBody = $derived(new Map(vs.activities.map(a => [a.id, a.body])));
  function relevanceOf(event: GeometryEvent): Readonly<Record<string, string | undefined>> {
    const body = event.kind === 'mission-activity' ? activityBody.get(event.id) : undefined;
    return body ? { ...event.bodies, body } : event.bodies;
  }
  let eventMarkers = $derived.by(() => {
    const { marks, families } = eventGeometry;
    const drawn = marks.flatMap(m => (m.kind === 'one' ? [m.item] : []));
    return drawn.map(({ event, span }) => ({
      id: eventKey(event),
      queryId: event.queryId,
      fraction: span.start,
      endFraction: span.end,
      selected: isSelectedEvent(event),
      preview: ef.previewId === event.id && ef.previewQueryId === event.queryId,
      active: eventContainsTime(event, vs.et),
      title: event.label,
      kind: event.kind,
      state: event.state,
      participants: relevanceOf(event),
      previewed: timeline.previewEventId === eventKey(event),
      band: families.length <= MAX_BANDS ? families.indexOf(event.queryId) : undefined,
      bands: families.length,
      // A deliberate click chooses the event: its track, selected, the clock
      // at its start (#344 owner review). No track lists it: select and seek.
      onSelect: () => eventChoose(event),
      // Keyboard focus previews; pointer hover is the surface's.
      onPreview: () => previewEvent(event),
      onPreviewEnd: () => previewEvent(null),
    }));
  });
  // Observations by the same pixel aggregation: a cluster zooms while that
  // separates it and otherwise offers its members; the selected exposure
  // always stays its own mark (#344 re-review).
  const observationMarks = $derived.by(() => {
    if (!(vs.scrubMax > vs.scrubMin)) return [];
    const inWindow = observationRows.filter(row => row.record.endEt >= vs.scrubMin && row.record.startEt <= vs.scrubMax);
    const isSel = (row: typeof observationRows[number]) => row.selections.some(part => matchesObservation(vs.selectedObservation, part));
    const marks = aggregateSpans(inWindow.map(row => ({ item: row, start: timelineFraction(row.record.startEt), end: timelineFraction(row.record.endEt) })),
      { widthPx: trackBox.width || 1000, keep: isSel });
    return marks.map(mark => {
      const members = mark.kind === 'one' ? [mark.item] : mark.items;
      // A cluster is not one observation: `row` is only its key; nothing
      // about the cluster (selection, preview, activity) reads from it.
      const row = members[0]!;
      return {
        row,
        members,
        id: mark.kind === 'one' ? `observation:${observationKey(row.record.ref)}` : `observation-cluster:${observationKey(row.record.ref)}:${members.length}`,
        fraction: Math.max(0, mark.start),
        endFraction: Math.min(1, mark.end),
        boxFraction: mark.kind === 'cluster' ? Math.max(0, mark.boxStart) : undefined,
        boxEndFraction: mark.kind === 'cluster' ? Math.min(1, mark.boxEnd) : undefined,
        display: mark.kind === 'cluster' ? mark.display : undefined,
      };
    });
  });
  // The transport ruler publishes what it draws too (#344 Dec 28): a lone
  // event snaps and previews, overlapping ones preview as a count and range.
  $effect(() => {
    const singles = [
      ...eventMarkers.map(m => ({ id: m.id, fraction: m.fraction, endFraction: m.endFraction })),
      ...observationMarks.filter(m => m.members.length === 1).map(m => ({ id: m.id, fraction: m.fraction, endFraction: m.endFraction })),
    ];
    const clusters = [
      ...eventGeometry.marks.flatMap(mark => {
        if (mark.kind !== 'cluster') return [];
        const first = mark.items[0]!.event;
        const start = Math.min(...mark.items.map(d => eventStart(d.event))), end = Math.max(...mark.items.map(d => eventEnd(d.event)));
        return [{ id: `cluster:transport:${eventKey(first)}:${mark.items.length}`, fraction: mark.boxStart, endFraction: mark.boxEnd,
          count: mark.items.length, noun: first.kind === 'mission-activity' ? 'activities' : 'events', start, end,
          members: mark.items.slice(0, 4).map(d => d.event.label), hint: 'Zoom in to tell them apart', kind: first.kind, color: eventColor(first) }];
      }),
      ...observationMarks.filter(m => m.members.length > 1).map(m => {
        const start = Math.min(...m.members.map(x => x.record.startEt)), end = Math.max(...m.members.map(x => x.record.endEt));
        return { id: `cluster:transport:${m.id}`, fraction: m.boxFraction ?? m.fraction, endFraction: m.boxEndFraction ?? m.endFraction,
          count: m.members.length, noun: 'observations', start, end, members: m.members.slice(0, 4).map(x => x.record.label),
          hint: 'Zoom in to tell them apart', kind: 'observation' };
      }),
    ];
    // Expanded with grouped rows, the ruler draws no marks: it publishes
    // none, so a click there maps straight to the time under the pointer
    // and never snaps to or chooses a record it doesn't show (#344 Dec 30).
    if (!rulerMarksShown) return untrack(() => publishRowHover('transport', [], []));
    return untrack(() => publishRowHover('transport', singles, clusters));
  });
  const familyCount = $derived(eventGeometry.families.length + (observationMarks.length ? 1 : 0));
  const overviewMarkers = $derived([...eventMarkers, ...clusterMarkers, ...observationMarks.map(mark => ({
    id: mark.id, fraction: mark.fraction, endFraction: mark.endFraction,
    segments: mark.members.length > 1
      ? unionSpans(mark.members.map(m => ({ start: timelineFraction(m.record.startEt), end: timelineFraction(m.record.endEt) })), 1 / Math.max(1, trackBox.width || 1000))
      : undefined,
    count: mark.members.length > 1 ? mark.members.length : undefined,
    kind: 'observation', title: mark.members.length > 1
      ? `${mark.members.length} observations · ${etToUtcString(Math.min(...mark.members.map(m => m.record.startEt)))} – ${etToUtcString(Math.max(...mark.members.map(m => m.record.endEt)))} · ${clusterHint(Math.min(...mark.members.map(m => m.record.startEt)), Math.max(...mark.members.map(m => m.record.endEt)), vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS)}`
      : `${mark.row.record.label} · ${etToUtcString(mark.row.record.acquisitionEt ?? mark.row.record.startEt)}`,
    band: familyCount <= MAX_BANDS ? familyCount - 1 : undefined,
    selected: mark.members.length === 1 && mark.row.selections.some(part => matchesObservation(vs.selectedObservation, part)),
    previewed: timeline.previewEventId === mark.id || (mark.members.length === 1 && mark.row.selections.some(part => matchesObservation(externalObservationPreview, part))),
    active: mark.members.some(m => vs.et >= m.record.startEt && vs.et <= m.record.endEt),
    onSelect: (e?: MouseEvent) => {
      if (mark.members.length > 1) {
        const start = Math.min(...mark.members.map(m => m.record.startEt));
        const end = Math.max(...mark.members.map(m => m.record.endEt));
        openCluster(start, end, mark.members.map(m => ({ id: observationKey(m.record.ref), label: m.record.label, et: m.record.acquisitionEt ?? m.record.startEt })),
          id => { const row = mark.members.find(m => observationKey(m.record.ref) === id); if (row) chooseObservationRow(row); }, e);
        return;
      }
      chooseObservationRow(mark.row);
    },
    // Only a single observation previews in the scene; a cluster changes nothing until a member is chosen.
    onPreview: () => { if (mark.members.length === 1) previewObservationSelection(mark.row.selections[0] ?? null); },
    onPreviewEnd: () => { if (mark.members.length === 1) previewObservationSelection(null); },
  }))]);

  /** Choose one observation: its record on the track that holds it, selected and sought. */
  function chooseObservationRow(row: typeof observationRows[number]) {
    const interval = rowInterval(pluginTracks, row);
    if (interval && chooseMark(interval)) return;
    // No track lists it (not in the window's tracks): select it in the scene.
    if (!selectExposure(row)) return;
    const track = trackOfExposure(row);
    if (track) focusTrack(track);
  }

  // The same results, as the profile rows draw them: with their kind and
  // state, so the spans behind a trace speak the lanes' vocabulary.
  // From every event record in view, not from the ruler's aggregated marks:
  // each profile filters these first (`profileAnnotations`), so a related
  // event never vanishes for having clustered with another (#344 Dec 31).
  let profileTicks = $derived(
    eventGeometry.drawn.map(({ event, span }): ProfileEventTick => ({
      id: eventKey(event),
      fraction: span.start,
      endFraction: span.end,
      selected: isSelectedEvent(event),
      previewed: timeline.previewEventId === eventKey(event) || (ef.previewId === event.id && ef.previewQueryId === event.queryId),
      active: eventContainsTime(event, vs.et),
      kind: event.kind,
      state: event.state,
      participants: relevanceOf(event),
    })),
  );

  // What a hover snaps to and previews, by row: each row only what it draws.
  const laneTargets = $derived.by(() => {
    const byQuery = new Map<string, typeof eventMarkers>();
    for (const m of eventMarkers) byQuery.set(m.queryId, [...(byQuery.get(m.queryId) ?? []), m]);
    return new Map([...byQuery].map(([id, ms]) => [id, eventHoverTargets(ms)]));
  });
  const pluginMarks = $derived(new Map(pluginTracks.map(track => [
    `plugin:${track.track.id}`, observationTrackMarks(track, vs.scrubMin, vs.scrubMax, vs.selectedObservation),
  ])));
  const pluginTargets = $derived(new Map([...pluginMarks].map(([id, marks]) => [id, eventHoverTargets(marks)])));
  const NO_TARGETS: TimelineGestureOptions = { snapTargets: [] };
  // A profile row snaps and previews only the marks it draws (its own
  // bodies' events), never a span: hovering a trace reads a value at any
  // time, not the card of a phase it happens to sit in (#344 re-review).
  const profileTargets = $derived(new Map(profileItems.map(item => {
    const r = resolveProfile(item).bodies;
    const observer = r.observer ?? vs.trackedBodyName ?? '';
    const target = r.target ?? '';
    const bodies = observer && target && observer !== target ? { observer, target } : null;
    const shown = profileAnnotations(profileTicks, bodies, trackLayout.layout.annotations[`profile:${item.id}`] ?? 'related');
    const singles = profileTickMarks(shown, axis.width || 1000).flatMap(m => (m.kind === 'one' ? [m.item] : []));
    return [`profile:${item.id}` as string, { snapTargets: eventHoverTargets(singles).snapTargets } as TimelineGestureOptions] as const;
  })));
  /** Whether the ruler draws marks: collapsed, or expanded without grouped rows. */
  const rulerMarksShown = $derived(!(expanded && arranged.groups.length));
  function targetsFor(row: string | null): TimelineGestureOptions {
    if (row?.startsWith('profile:')) return profileTargets.get(row) ?? NO_TARGETS;
    // A row that publishes what it draws snaps to exactly that (#344 Dec 27).
    const own = row ? rowHover.targets[row] : undefined;
    if (own) return own;
    if (row?.startsWith('plugin:')) return pluginTargets.get(row) ?? NO_TARGETS;
    if (row?.startsWith('lane:')) return laneTargets.get(row.slice(5)) ?? NO_TARGETS;
    // Anywhere else (gaps between rows, a row that draws no marks): the
    // exact time under the pointer. Nothing snaps to marks it can't see
    // (#344 Dec 30).
    return NO_TARGETS;
  }

  // ── Shared axis ──
  //
  // Every row aligns to the transport track, measured rather than assumed:
  // its extent moves with the layout. The lane region exposes it to its rows
  // as grid columns (`--tl-gutter`, `--tl-axis`, `--tl-rail-end`); the dock
  // uses it for the lines drawn through every row and for the interaction
  // surface's bounds.
  let rootEl: HTMLDivElement | undefined = $state();
  let trackEl: HTMLDivElement | undefined = $state();
  let transportCellEl: HTMLDivElement | undefined = $state();
  let regionEl: HTMLDivElement | undefined = $state();
  let clockEl: HTMLDivElement | undefined = $state();
  let axis = $state({ left: 0, width: 0, railEnd: 0 });
  /** Geometry of the through-lines, relative to the dock. */
  let lines = $state<{ left: number; width: number; top: number; lanesTop: number; bottom: number } | null>(null);

  $effect(() => {
    const root = rootEl;
    const track = trackEl;
    const region = regionEl;
    if (!root || !track || !region) {
      lines = null;
      return;
    }
    const measure = () => {
      const o = root.getBoundingClientRect();
      const r = region.getBoundingClientRect();
      const t = track.getBoundingClientRect();
      const cell = transportCellEl?.getBoundingClientRect() ?? t;
      // A phone's rows are full width, as is its expanded track.
      // A phone's rows stack a header over each plot; each plot draws its
      // own lines (`PlotCursor`) so none crosses a label or a button.
      if (compact) {
        axis = { left: 0, width: region.clientWidth, railEnd: 0 };
        lines = null;
        return;
      }
      // The rail's values right-align under the clock.
      // (The clock button's text ends 8 px inside its padding.)
      const clockRight = clockEl ? clockEl.getBoundingClientRect().right - 8 : r.right;
      axis = { left: t.left - r.left, width: t.width, railEnd: Math.max(0, r.left + region.clientWidth - clockRight) };
      lines = { left: t.left - o.left, width: t.width, top: cell.top - o.top, lanesTop: r.top - o.top, bottom: r.bottom - o.top };
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    ro.observe(track);
    ro.observe(region);
    return () => ro.disconnect();
  });

  const wideLanes = $derived(gridded);

  /**
   * Where the surface's shared axis is live for a pointer. Desktop: one axis,
   * the track's extent, from the transport down through the lanes. A phone's
   * lanes span the full width while its track does not, so there the axis is
   * whichever of the two the pointer is over.
   */
  function surfaceBounds(e: { clientY: number }) {
    if (!trackEl) return null;
    const t = trackEl.getBoundingClientRect();
    const cell = transportCellEl?.getBoundingClientRect() ?? t;
    const r = expanded ? regionEl?.getBoundingClientRect() : undefined;
    if (compact && r && regionEl && e.clientY >= r.top) {
      return { left: r.left, width: regionEl.clientWidth, top: r.top, bottom: r.bottom };
    }
    return { left: t.left, width: t.width, top: cell.top, bottom: compact || !r ? cell.bottom : r.bottom };
  }

  // ── Hover callout ──
  //
  // What a previewed event *is*, anchored where it was pointed at. The copy
  // is the scene callouts' (`eventCalloutLines`), so the timeline and the 3D
  // view name events in one language.
  const hoveredEvent = $derived(
    timeline.previewEventId == null
      ? undefined
      : visibleTimelineEvents().find((event) => eventKey(event) === timeline.previewEventId),
  );
  const hoveredObservation = $derived.by(() => {
    // Never a cluster's first member: a collection is not one observation.
    const mark = observationMarks.find(mark => mark.id === timeline.previewEventId && mark.members.length === 1);
    if (mark) return {
      selection: mark.row.selections[0]!, title: mark.row.record.label,
      et: mark.row.record.acquisitionEt ?? mark.row.record.startEt,
    };
    if (!timeline.hoverRow) return null;
    const interval = pluginMarks.get(timeline.hoverRow)?.find(mark => mark.id === timeline.previewEventId)?.interval;
    return interval?.observation ? {
      selection: interval.observation, title: interval.label ?? interval.observation.name,
      et: interval.observation.exposure?.et ?? interval.startEt,
    } : null;
  });
  $effect(() => {
    if (!hoveredObservation) return;
    const selection = hoveredObservation.selection;
    untrack(() => previewObservationSelection(selection));
    return () => untrack(() => {
      if (vs.observationPreview?.name === selection.name &&
          vs.observationPreview.exposure?.groupIndex === selection.exposure?.groupIndex) previewObservationSelection(null);
    });
  });
  // Rendered in a page-level layer (`portal`) at viewport coordinates, so no
  // clipping ancestor — the phone's rounded dock — can cut it, and it rises
  // over the scene and the dock's own chrome alike.
  //
  // Sized to its content and measured: it is clamped to the viewport by its
  // real width, and drops below the pointed-at row when there is no room
  // above. The key facts — name, metric, time — each get a line and wrap
  // rather than ellipsize. Brief on purpose: the selected-event inspector is
  // where the full detail lives.
  let calloutSize = $state({ w: 0, h: 0 });
  // What the readiness strip says at the pointer, while the pointer is on it.
  let readinessLines = $state<string[] | null>(null);
  // A cluster under the hover: its count, range and members, never one
  // event's card or a synthetic date (#344 Dec 27).
  const hoveredCluster = $derived(isClusterId(timeline.previewEventId) ? rowHover.clusters[timeline.previewEventId!] : undefined);
  // One content model for every hover (`timeline-tooltip.ts`): title and
  // category color, when, a few facts, and for a cluster its members.
  // No hint about clicking, and no "at its start or end" (#344 Dec 29).
  const callout = $derived.by(() => {
    if (!timeline.anchor) return null;
    let content: TooltipContent | null = null, kind: string | null = null, state: string | undefined, color: string | undefined;
    if (hoveredCluster) {
      content = clusterTooltip(hoveredCluster, etToUtcString);
      kind = hoveredCluster.kind ?? null; color = hoveredCluster.color;
    } else if (hoveredObservation) {
      const r = hoveredObservation;
      content = { title: r.title, time: observationUtc(r.et), lines: r.selection.target ? [r.selection.target] : [] };
      kind = 'observation';
    } else if (hoveredEvent) {
      content = eventTooltip(hoveredEvent, etToUtcString);
      kind = hoveredEvent.kind; state = hoveredEvent.state; color = eventColor(hoveredEvent);
    }
    if (!content) return null;
    const half = (calloutSize.w || 200) / 2;
    const anchor = toWorkspace(timeline.anchor.x, timeline.anchor.y);
    const x = Math.max(half + 8, Math.min(workspaceSize().width - half - 8, anchor.x));
    const { y, below } = calloutY(anchor.y, calloutSize.h || 60);
    return { ...content, x, y, below, kind, state, color, timestamp: false };
  });
  /**
   * A press on the collapsed ruler, resolved to one record by the same
   * targets its hover uses: choose it as a click on its mark would (#344
   * Dec 29). The marks themselves take no pointer events, so this is the
   * ruler's only way to select, and hover and click always agree. The
   * expanded lanes' marks are their own buttons.
   */
  function chooseOnRuler(row: string | null, id: string): boolean {
    if (row !== 'transport' || !rulerMarksShown) return false;
    const mark = overviewMarkers.find(m => m.id === id && !('count' in m && (m.count ?? 0) > 1));
    if (!mark?.onSelect) return false;
    mark.onSelect();
    return true;
  }
  /** An overview tip's glyph: its phase's color, or the color of the record its pin stands for. */
  function overviewRecordPaint(tip: OverviewTip): { kind: string | null; color: string | undefined } {
    if (tip.color) return { kind: null, color: tip.color };
    const id = tip.recordId;
    if (id?.startsWith('activity:')) {
      const a = vs.activities.find(x => x.id === id.slice('activity:'.length));
      return { kind: 'mission-activity', color: a ? eventColor(activityEvent(a)) : undefined };
    }
    if (id?.startsWith('event:')) {
      const e = visibleTimelineEvents().find(x => eventKey(x) === id.slice('event:'.length));
      return { kind: e?.kind ?? null, color: undefined };
    }
    return { kind: null, color: undefined };
  }
  /** An event's color as its own lane draws it: an activity in its lane's color, others by kind (CSS). */
  function eventColor(event: GeometryEvent): string | undefined {
    if (event.kind !== 'mission-activity') return undefined;
    const series = missionActivitySeries.find(s => s.items.some(a => a.id === event.id));
    return series ? laneColor(series.items, series.label) : undefined;
  }

  // ── The one timeline tooltip (#344 re-review) ──
  //
  // Every transient hover on the timeline — an event or observation on a
  // lane or the ruler, the overview's phases, density and encounters, the
  // readiness strip — shows in this one tooltip, never two at once. A
  // surface with its own hover (the overview, the readiness strip) owns the
  // tooltip while the pointer is on it; elsewhere an event preview does.
  // A pan shows nothing; a scrub shows the requested UTC time at the
  // playhead, in the same place, even while streamed data catches up, and
  // never a stale event card (#344 Jan 1). The selected-event inspector is
  // persistent and separate.
  const tooltip = $derived.by(() => {
    if (timeline.dragMode === 'pan') return null;
    if (timeline.dragMode === 'scrub') {
      const et = vs.kernelRequestedEt ?? vs.et;
      const box = trackEl?.getBoundingClientRect();
      if (!box) return null;
      const half = (calloutSize.w || 160) / 2;
      const f = Math.max(0, Math.min(1, timelineFraction(et)));
      const at = toWorkspace(box.left + f * box.width, box.top);
      const { y, below } = calloutY(at.y, calloutSize.h || 28);
      const spp = currentRange / Math.max(1, box.width);
      return {
        title: pointerTimestamp(et, spp), time: undefined, lines: vs.kernelRequestedEt != null ? ['Requested time'] : [], members: undefined, more: 0, below,
        x: Math.max(half + 8, Math.min(workspaceSize().width - half - 8, at.x)),
        y, kind: null, state: undefined, color: undefined, timestamp: true,
      };
    }
    if (hoverTip) {
      const half = (calloutSize.w || 160) / 2;
      const at = toWorkspace(hoverTip.x, hoverTip.y);
      const { y, below } = calloutY(at.y, calloutSize.h || 48);
      return {
        title: hoverTip.title, time: hoverTip.time, lines: hoverTip.lines, members: hoverTip.members, more: hoverTip.more, below,
        x: Math.max(half + 8, Math.min(workspaceSize().width - half - 8, at.x)),
        y, ...overviewRecordPaint(hoverTip), state: undefined, timestamp: !!hoverTip.timestamp,
      };
    }
    if (callout) return callout;
    // Bare time under the pointer on the ruler or a row: the same tooltip,
    // in the same place above the dock, never a label of its own on the
    // ruler (#344 Dec 29), so the date doesn't jump when it meets a mark.
    if (timeline.hoverEt != null && timeline.anchor) {
      const half = (calloutSize.w || 160) / 2;
      const at = toWorkspace(timeline.anchor.x, timeline.anchor.y);
      const { y, below } = calloutY(at.y, calloutSize.h || 28);
      const spp = currentRange / Math.max(1, trackEl?.clientWidth ?? 1);
      return {
        title: pointerTimestamp(timeline.hoverEt, spp), time: undefined, lines: readinessLines ?? [], members: undefined, more: 0, below,
        x: Math.max(half + 8, Math.min(workspaceSize().width - half - 8, at.x)),
        y, kind: null, state: undefined, color: undefined, timestamp: true,
      };
    }
    return null;
  });
  /**
   * Where a callout sits (#344 re-review): above the whole dock when there is
   * room, so it never covers the rows being read; otherwise at its anchor,
   * flipped below near the top of the viewport. Profile values keep their own
   * readout beside the line.
   */
  function calloutY(anchorY: number, h: number): { y: number; below: boolean } {
    const top = rootEl ? toWorkspace(0, rootEl.getBoundingClientRect().top).y : anchorY;
    if (top - h - 8 >= 8) return { y: top, below: false };
    const below = anchorY - h - 8 < 8;
    return { y: below ? anchorY + 24 : anchorY, below };
  }

  /** Moves an element to the end of the page, out of every clipping ancestor. */
  function portal(node: HTMLElement) {
    layerRoot().appendChild(node);
    return { destroy: () => node.remove() };
  }

  // Hover = preview across linked surfaces: an event hovered on any timeline
  // row is previewed in the scene through the Event Finder's own
  // `previewEvent`. Only changes are pushed, and leaving clears only the
  // preview this set, so a preview from the Event Finder's list is not
  // cleared by an unrelated timeline hover.
  let drivenPreview: string | null = null;
  $effect(() => {
    const event = hoveredEvent;
    const key = event ? eventKey(event) : null;
    untrack(() => {
      if (key === drivenPreview) return;
      if (event) {
        previewEvent(event);
      } else if (
        drivenPreview != null && ef.previewId != null
        && eventKey({ id: ef.previewId, queryId: ef.previewQueryId ?? '' }) === drivenPreview
      ) {
        previewEvent(null);
      }
      drivenPreview = key;
    });
  });

  // And the other way: an event previewed elsewhere — the Event Finder's
  // list, the scene — puts the ghost on it, so every profile reads out at
  // that event while it is previewed.
  $effect(() => {
    const id = ef.previewId;
    const queryId = ef.previewQueryId;
    const fromTimeline = timeline.previewEventId;
    let linked: number | null = null;
    if (id != null && (fromTimeline == null || fromTimeline !== eventKey({ id, queryId: queryId ?? '' }))) {
      const event = visibleTimelineEvents().find((e) => e.id === id && e.queryId === queryId);
      if (event) linked = eventStart(event);
    }
    if (timeline.linkedEt !== linked) timeline.linkedEt = linked;
  });

  const ghost = $derived(ghostEt());
  const hoverFraction = $derived(ghost == null || !(currentRange > 0) ? null : timelineFraction(ghost));
  // The tooltip carries the time when it shows; the bare timestamp would
  // only collide with it.

  // ── Framing presets ──
  //
  // Behind the range control rather than as a row of buttons. "Fit mission"
  // is the existing reset to the full range.
  // Where the tracked entity's position has usable data, from its cached
  // coverage inventory (metadata only; nothing evaluated or fetched).
  function availableSpan(body: string): [number, number] | null {
    const u = getUniverse();
    if (!u?.getBody(body)) return null;
    const inv = coverageCache.get(u, body, coverageRevision()).position;
    if (!inv || inv.basis === 'continuous' || inv.basis === 'undetermined') return null;
    const usable = inv.spans.filter(s => s.state === 'usable');
    return usable.length ? [usable[0]!.start, usable[usable.length - 1]!.end] : null;
  }

  // Wall-clock Now, kept apart from the clock and any requested seek.
  let nowEt = $state<number | null>(null);
  $effect(() => {
    const tick = () => { nowEt = etFromDate(new Date()); };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  });
  const nowFraction = $derived(nowEt != null && nowEt >= vs.scrubBaseMin && nowEt <= vs.scrubBaseMax ? timelineFraction(nowEt) : null);

  function fitSpan(start: number, end: number) {
    detachTimelineFollow();
    const span = end - start;
    const pad = span > 0 ? span * 0.08 : Math.min(currentRange, 6 * 3600) / 2;
    setScrubberWindow(start - pad, end + pad);
  }

  // From every enabled search's results, not only the timeline-visible ones:
  // selection is global, and `visible` is about timeline presentation only.
  // Hiding a lane keeps its selected event (and its inspector); disabling
  // the search clears it (`setConfiguredQueryEnabled`).
  const selectedEvent = $derived(selectedEventOf(allTimelineEvents()));

  // ── Selected-event inspector ──
  //
  // Over the selected event's place on the track (pinned to the track's end
  // when it is out of the window). Not shown while the Event Finder is open
  // on that event's own search, whose selected row already shows it.
  let trackBox = $state({ left: 0, width: 0 });
  $effect(() => {
    const track = trackEl;
    if (!track) return;
    const measure = () => {
      const r = track.getBoundingClientRect();
      trackBox = { left: r.left, width: r.width };
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  });
  const inspector = $derived.by(() => {
    const event = selectedEvent;
    if (!event) return null;
    const exposure = vs.selectedObservation?.exposure;
    if (event.kind === 'mission-activity' && exposure &&
        (exposure.et < eventStart(event) || exposure.et > eventEnd(event))) return null;
    // The compact Ask sheet needs its answer and input unobscured. Selection
    // remains intact; the activity inspector returns when the sheet is closed.
    if (compact && shell.activeSheet === 'ask' && isToolOpen('ask')) return null;
    if (isToolOpen('events') && ef.configuredId === event.queryId) return null;
    const span = eventTimelineFractions(event, { start: vs.scrubMin, end: vs.scrubMax });
    const f = span ? (span.start + span.end) / 2 : timelineFraction(eventStart(event)) < 0 ? 0 : 1;
    // Desktop: above the dock and its edge handle. A phone: above the
    // floating dock (inset 8 px from the bottom).
    const bottom = shell.chromeBottom + (compact ? 16 : 20);
    return { event, x: toWorkspace(trackBox.left + f * trackBox.width, 0).x, bottom };
  });

  const fitOptions = $derived.by(() => {
    const events = visibleTimelineEvents();
    const options: { label: string; onSelect: () => void }[] = [];
    const selected = selectedEvent;
    if (selected) {
      options.push({ label: selected.kind === 'mission-activity' ? 'Fit selected activity' : 'Fit selected event', onSelect: () => fitSpan(eventStart(selected), eventEnd(selected)) });
    }
    if (events.length > 0) {
      options.push({
        label: 'Fit search results',
        onSelect: () => fitSpan(Math.min(...events.map(eventStart)), Math.max(...events.map(eventEnd))),
      });
    }
    const activities = missionActivitySeries.flatMap(s => s.items);
    if (activities.length > 0) {
      options.push({
        label: 'Fit all activities',
        onSelect: () => fitSpan(Math.min(...activities.map(a => a.start)), Math.max(...activities.map(a => a.end))),
      });
    }
    const tracked = vs.trackedBodyName;
    if (tracked) {
      options.push({ label: `Fit available data (${tracked})`, onSelect: () => {
        const span = availableSpan(tracked);
        if (span) fitSpan(span[0], span[1]);
      } });
    }
    if (nowEt != null && nowEt >= vs.scrubBaseMin && nowEt <= vs.scrubBaseMax) {
      // Deliberate time navigation: seek to Now and follow it.
      options.push({ label: 'Go to Now', onSelect: () => { setTime(etFromDate(new Date())); recenterOnPlayhead(); } });
    }
    return options;
  });

  // ── Analysis region height ──
  //
  // Three states, remembered for the session per layout:
  // - automatic (default): the region fits its rows and stops growing at
  //   about a third of the viewport (`.lane-region`'s max-height), then
  //   scrolls;
  // - fit (double-click the top edge): sized to its content, clamped only by
  //   the hard scene-preserving cap, so it scrolls only if the rows genuinely
  //   exceed that — and it keeps fitting as rows come and go, since the
  //   region is content-sized rather than given a measured height;
  // - manual: dragged to a height.
  const MIN_LANE_HEIGHT = 44;
  const heightKey = () => `cosmolabe.timeline.laneHeight.${shell.layout}`;
  function readLaneHeight(): { height: number | null; fit: boolean } {
    try {
      const raw = sessionStorage.getItem(heightKey());
      if (raw === 'fit') return { height: null, fit: true };
      const v = Number(raw);
      return { height: v > 0 ? v : null, fit: false };
    } catch {
      return { height: null, fit: false };
    }
  }
  function writeLaneHeight(v: number | 'fit' | null) {
    timeline.laneHeight = typeof v === 'number' ? v : null;
    timeline.laneFit = v === 'fit';
    // A desktop's dragged height is part of the catalog's saved layout
    // (#344 owner review); a phone's stays with the session.
    if (!compact) setTimelineDockHeight(typeof v === 'number' ? v : null);
    try {
      if (v == null) sessionStorage.removeItem(heightKey());
      else sessionStorage.setItem(heightKey(), String(v));
    } catch {
      // Storage unavailable: the height still holds for this page.
    }
  }
  $effect(() => {
    void shell.layout;
    const saved = compact ? null : trackLayout.layout.dockHeight;
    untrack(() => {
      const stored = readLaneHeight();
      timeline.laneHeight = saved ?? stored.height;
      timeline.laneFit = saved == null && stored.fit;
    });
  });
  const regionSize = $derived(
    timeline.laneHeight != null
      ? ` height: ${timeline.laneHeight}px; max-height: none;`
      : timeline.laneFit ? ' max-height: 58cqh;' : '',
  );
  function maxLaneHeight() {
    return Math.round(workspaceSize().height * 0.58);
  }
  function onResizeStart(e: PointerEvent) {
    if (e.button !== 0 || !regionEl) return;
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startHeight = regionEl.clientHeight;
    const move = (ev: PointerEvent) => {
      const h = startHeight + (startY - ev.clientY);
      timeline.laneHeight = Math.round(Math.max(MIN_LANE_HEIGHT, Math.min(maxLaneHeight(), h)));
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      writeLaneHeight(timeline.laneHeight);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // The range control names what it frames — Hour … Year, Mission, or the
  // span after a manual zoom — and the window's actual extent (#344).
  // ── Mission overview (#344 owner review) ──
  //
  // Full-mission context from records in memory: phases, encounters,
  // activity / event / observation density and what window-limited tracks
  // have queried. On by default when the scene has a mission to show; a
  // minimal or unbounded scene starts without it. Its gestures move the
  // viewport only.
  const overviewInput = $derived.by(() => {
    const activities = vs.activities;
    // Phases are bands; milestones follow the overview policy in
    // `overviewMilestone` (catalog priority, then authored, then computed).
    const phases = activities.filter(isOverviewPhase).map(a => ({ id: a.id, label: a.name, start: a.start, end: a.end }));
    const events = visibleTimelineEvents().filter(e => e.kind !== 'mission-activity');
    // One representation per record (#344 Dec 29): a phase is a band, a
    // milestone a tick (merged ticks keep every member), and only what
    // neither shows counts toward the density.
    const span = vs.scrubBaseMax - vs.scrubBaseMin;
    const milestones = activities.map(a => [a, overviewMilestone(a, span)] as const);
    const encounters = [
      ...milestones.flatMap(([, m]) => m ? [m] : []),
      ...events.map(e => ({ id: `event:${eventKey(e)}`, label: e.label, et: eventStart(e), weight: OVERVIEW_WEIGHT.event })),
    ];
    const bounded = pluginTracks.filter(t => t.track.bounded);
    // The overview's domain is the stable reference range: the catalog's
    // navigable range, which only ever grows. Never the visible window, so
    // zooming or panning the detail never moves the overview's scale and
    // the brush always shows the window's true proportion. The catalog
    // declares no mission lifetime, so the records' own extent is marked
    // for what it is.
    const recordExtent = recordSpan(activities, observationRows, events);
    return {
      start: vs.scrubBaseMin, end: vs.scrubBaseMax, phases, encounters, recordExtent,
      activityEts: milestones.filter(([a, m]) => !m && a.kind !== 'phase').map(([a]) => a.start),
      observationEts: observationRows.map(r => r.record.acquisitionEt ?? r.record.startEt),
      providers: bounded.length ? bounded.map(t => ({ id: t.track.id, label: t.track.label, queried: t.loaded ? [t.loaded] : [], known: t.known ?? null, failed: !!t.failed })) : null,
    };
  });
  /** The span of the records on file, and which records they are, or null. */
  function recordSpan(activities: readonly MissionActivity[], rows: readonly { record: { startEt: number; endEt: number } }[], events: readonly GeometryEvent[]) {
    const kind = activities.length ? 'activities' as const : rows.length ? 'observations' as const : events.length ? 'events' as const : null;
    if (!kind) return null;
    const spans = kind === 'activities' ? activities.map(a => [a.start, a.end] as const)
      : kind === 'observations' ? rows.map(r => [r.record.startEt, r.record.endEt] as const)
      : events.map(e => [eventStart(e), eventEnd(e)] as const);
    let start = Infinity, end = -Infinity;
    for (const [a, z] of spans) { if (a < start) start = a; if (z > end) end = z; }
    return end > start ? { start, end, kind } : null;
  }
  // The transport is the local ruler for the visible window: calendar ticks
  // in UTC. The offset is taken once per window (leap seconds are constant
  // across any window this short; across decades labels are years).
  const rulerWindow = $derived.by(() => {
    const start = vs.scrubMin, end = vs.scrubMax;
    if (!(end > start) || !Number.isFinite(start)) return null;
    const unixOffset = etToDate(start).getTime() / 1000 - start;
    return Number.isFinite(unixOffset) ? { start, end, unixOffset } : null;
  });
  const overviewHasContent = $derived(baseRange > 3 * 86400 && (overviewInput.phases.length > 0 || overviewInput.activityEts.length > 0 || overviewInput.encounters.length > 0
    || overviewInput.observationEts.length > 0 || overviewInput.providers != null));
  const overviewOn = $derived(trackLayout.layout.overview ?? overviewHasContent);
  // The overview's grip seeks through the transport's own scrub path: the
  // same held clock and requested time in a streamed scene, the same cancel.
  let overviewSeek: number | undefined;
  function onOverviewSeek(et: number) { overviewSeek = scrubToEt(et); }
  // A click on an overview event is a jump: seek there, and when that time
  // is outside the detail window, move the window to it (Follow stays as it
  // is; nothing else starts moving the window).
  // An overview tick that is one record selects it and goes to its time, as
  // a mark on its own track does; a tick several records share only moves
  // the view and the clock, never choosing one of them (#344 Dec 30).
  function onOverviewJump(et: number, recordId: string | null) {
    overviewSeek = jumpToEt(et);
    const record = recordId ? overviewRecord(recordId) : null;
    if (record) eventChoose(record);
  }
  /** The record behind an overview tick's id (`activity:…` or `event:…`). */
  function overviewRecord(id: string): GeometryEvent | null {
    if (id.startsWith('activity:')) {
      const a = vs.activities.find(x => x.id === id.slice('activity:'.length));
      return a ? activityEvent(a) : null;
    }
    if (id.startsWith('event:')) return visibleTimelineEvents().find(e => eventKey(e) === id.slice('event:'.length)) ?? null;
    return null;
  }
  function onOverviewSeekCancel() { cancelScrub(overviewSeek); overviewSeek = undefined; }
  // Its wheel zooms and pans the same window as the ruler, by the same rule.
  function onOverviewZoom(factor: number, anchorEt: number) { zoomTimeline(factor, anchorEt); }
  /** A zoom step from the keys or the range menu: the same zoom as the wheel. */
  function zoomStep(direction: 'in' | 'out') {
    zoomTimeline(direction === 'in' ? 1 / TIMELINE_ZOOM_STEP : TIMELINE_ZOOM_STEP, stepZoomAnchor());
  }

  /** Custom range: exactly the typed window, or why not. Moves the view only, never the time. */
  // An explicit range is a fixed window: Follow stays off until it's turned
  // back on, so playback never moves the dates that were typed.
  function applyCustomRange(start: string, end: string): string | null {
    const checked = checkCustomRange(start, end, { min: vs.scrubBaseMin, max: vs.scrubBaseMax, minSpan: MIN_WINDOW_SECONDS }, etFromCalendarString);
    if ('error' in checked) return checked.error;
    detachTimelineFollow();
    setScrubberWindow(checked.start, checked.end);
    vs.rangeChoice = null;
    return null;
  }
  function onOverviewPan(seconds: number) { detachTimelineFollow(); panScrubberBy(seconds); }
  let hoverTip = $state<OverviewTip | null>(null);
  function onOverviewWindow(start: number, end: number) {
    // Viewport navigation: it detaches Follow, never seeks.
    detachTimelineFollow();
    setScrubberWindow(start, end);
  }
  const rangeProps = $derived<RangeControlProps>({
    span: currentRange,
    baseSpan: baseRange,
    chosen: vs.rangeChoice,
    baseIsMission: vs.scrubBaseIsMission,
    extent: currentRange > 0 ? extentText(etToUtcString(vs.scrubMin), etToUtcString(vs.scrubMax), currentRange) : '',
    fitOptions,
    overview: overviewOn,
    onOverviewChange: on => setTimelineOverview(on === overviewHasContent ? null : on),
    follow: vs.followPlayhead,
    onFollowChange: on => (on ? recenterOnPlayhead() : detachTimelineFollow()),
    onRecenter: recenterOnPlayhead,
    onSetZoom: setZoomDuration,
    onResetZoom: resetScrubberZoom,
    onZoom: zoomStep,
    canZoomIn: currentRange > MIN_WINDOW_SECONDS * 1.001,
    canZoomOut: currentRange < baseRange * 0.999,
    windowStart: currentRange > 0 ? etToUtcString(vs.scrubMin) : '',
    windowEnd: currentRange > 0 ? etToUtcString(vs.scrubMax) : '',
    onApplyRange: applyCustomRange,
  });

  // ── Current time ──
  //
  // A desktop has room for the whole timestamp. A phone measures what the
  // transport leaves the clock and steps down a ladder that keeps the date
  // to the end (`clockLines`).
  let transportWidth = $state(0);
  let controlsWidth = $state(0);
  const TOUCH_BTN = 34;
  let speedOpen = $state(false);
  // The supported rates, from the clock's own tiers: each speed once, its
  // direction set apart (#344 re-review: pick a speed, don't cycle to it).
  const SPEEDS = TimeController.rateTiers.filter(r => r > 0);
  // Forward reads as the plain rate ("1 day/s"); reverse carries a minus
  // ("−1 day/s"), so the normal state needs no arrow to parse.
  const speedText = $derived(`${vs.rate < 0 ? '\u2212' : ''}${rateLabel(Math.abs(vs.rate))}`);
  // Choosing a speed or a direction never starts or stops playback: a
  // paused clock stays paused at its new rate.
  function chooseSpeed(speed: number) {
    setTimeRate(vs.rate < 0 ? -speed : speed);
    speedOpen = false;
  }

  let trackManager = $state<ReturnType<typeof TimelineTrackManager>>();
  // Expanded on a desktop (#344 timeline layout 1C): one row of playback,
  // speed and Tracks in the label gutter, the ruler over the plots, then the
  // range and the clock in the readout rail. Below about a 1200 px window
  // the clock stacks date over time; where the gutter is under 248 px,
  // Tracks shows as its icon. Fixed widths, so no label change moves the axis.
  const narrowGrid = $derived(gridded && transportWidth > 0 && transportWidth < 1176);
  // Tracks keeps its label unless the gutter truly can't hold it beside
  // playback and speed: measured, not a width threshold (#344 Dec 31).
  let playbackWidth = $state(0);
  // The labeled Tracks button's own rendered width, measured while it shows
  // its label and kept while it is an icon, so the choice never flickers.
  let tracksWidth = $state(0);
  let tracksLabelledWidth = $state(0);
  $effect(() => { if (!tracksCompact && tracksWidth > 0) tracksLabelledWidth = tracksWidth; });
  const tracksCompact = $derived(controlsWidth > 0 && playbackWidth > 0
    && playbackWidth + 16 + (tracksLabelledWidth || 110) > controlsWidth);
  const clockRoom = $derived.by(() => {
    // Collapsed on a desktop the axis comes first: the clock drops its
    // " UTC" suffix (the readout's label and the go-to dialog say it).
    if (!compact) return expanded ? Infinity : 19 * 7.3 + 16;
    // A phone's collapsed bar: date over time, so the scrubber keeps the room.
    if (!expanded) return 0;
    // Collapsed, the track keeps a usable width beside the clock; expanded,
    // the track has a line of its own and the clock shares with the actions.
    const beside = phoneStacked ? TOUCH_BTN + 84 : TOUCH_BTN + 110;
    return transportWidth - controlsWidth - beside - 12;
  });
  const clock = $derived(clockLines(vs.timeText, clockRoom, narrowGrid));

  function toggleDepth() {
    setTimelineDepth(expanded ? 'transport' : 'expanded');
  }

  // ── Go to time ──

  function onGotoOpen(open: boolean) {
    gotoTimeOpen = open;
    if (open) {
      gotoTimeValue = vs.timeText.replace(' UTC', '');
      gotoTimeError = false;
    }
  }

  function goToTime() {
    const spice = getSpice();
    if (!spice) return;
    try {
      setTime(spice.str2et(gotoTimeValue.trim()));
      gotoTimeOpen = false;
    } catch {
      gotoTimeError = true;
      setTimeout(() => gotoTimeError = false, 1500);
    }
  }

  function onGotoKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') goToTime();
  }

</script>

<!-- Desktop: its own dock along the full bottom edge. Compact:
     rendered bare inside the shared bottom dock, so the phone gets one bar of
     chrome rather than two stacked boxes. -->
<div
  bind:this={rootEl}
  data-scene-occluder
  role="region"
  aria-label="Timeline"
  bind:clientHeight={height}
  use:timelineSurface={{ bounds: surfaceBounds, targets: targetsFor, choose: chooseOnRuler }}
  class="timeline flex flex-col gap-0.5"
  class:pointer-events-auto={!inline}
  class:absolute={!inline}
  class:z-20={!inline}
  class:desktop-timeline={!inline}
  class:relative={inline}
  class:px-3={expanded}
  class:py-1.5={expanded}
  class:px-2={!expanded}
  class:py-1={!expanded}
>
  <!-- A provider step's outcome when no navigator bar shows it (collapsed):
       over the dock, so nothing in it moves. -->
  <ClusterChoice bind:this={clusterChoice} label="Records here" onChoose={id => clusterChoose?.(id)} />
  {#if !expanded && (timelineStep.busy || timelineStep.message)}
    <div class="step-note" role="status" aria-live="polite">{timelineStep.busy ? 'Loading…' : timelineStep.message}</div>
  {/if}
  {#if expanded}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      data-tl-no-axis
      class="resize-handle"
      class:manual={timeline.laneHeight != null || timeline.laneFit}
      title="Drag to resize the analysis area · double-click to fit it to its rows"
      onpointerdown={onResizeStart}
      ondblclick={() => writeLaneHeight('fit')}
    ></div>
  {/if}
  {#if !compact}
    <!-- Collapse / expand belongs to the timeline's edge, not the clock: a
         tab centred on the top edge. The rest of the edge is the resize
         grip. -->
    <button
      class="edge-tab"
      aria-pressed={expanded}
      aria-label={expanded ? 'Collapse timeline' : 'Expand timeline'}
      title={expanded ? 'Collapse timeline' : 'Expand timeline'}
      onclick={toggleDepth}
    >
      {#if expanded}<ChevronDown size={14} />{:else}<ChevronUp size={14} />{/if}
    </button>
  {/if}
  {#if tooltip}
    <div
      use:portal
      class="event-callout"
      class:below={tooltip.below}
      class:timestamp={tooltip.timestamp}
      style="left: {tooltip.x}px; top: {tooltip.y}px"
      role="tooltip"
      bind:clientWidth={calloutSize.w}
      bind:clientHeight={calloutSize.h}
    >
      <div class="callout-title">
        {#if tooltip.kind || tooltip.color}<span class="callout-glyph" data-ev-kind={tooltip.kind ?? undefined} data-ev-state={tooltip.state} style={tooltip.color ? `--ev: ${tooltip.color}` : undefined}></span>{/if}
        {tooltip.title}
      </div>
      <!-- Times in mono, words in the UI face (#344 Dec 29). -->
      {#if tooltip.time}<div class="callout-line">{tooltip.time}</div>{/if}
      {#each tooltip.lines as line}
        <div class="callout-line prose">{line}</div>
      {/each}
      {#if tooltip.members?.length}
        <ul class="callout-members">
          {#each tooltip.members as m}
            <li>{#if m.kind || m.color}<span class="callout-glyph" data-ev-kind={m.kind} style={m.color ? `--ev: ${m.color}` : undefined}></span>{/if}{m.label}</li>
          {/each}
          {#if tooltip.more}<li class="callout-more">and {tooltip.more} more</li>{/if}
        </ul>
      {/if}
    </div>
  {/if}
  {#if inspector}
    <SelectedEventInspector event={inspector.event} x={inspector.x} bottom={inspector.bottom} />
  {/if}
  {#if expanded && overviewOn}
    <!-- Full width, independent of the detail axis below: its own domain,
         its own geometry (#344 re-review). Only the ruler and the tracks
         share an x mapping. -->
    <div class="overview-wrap">
      <MissionOverview input={overviewInput} windowStart={vs.scrubMin} windowEnd={vs.scrubMax} et={vs.et} requestedEt={vs.kernelRequestedEt}
        minSpan={MIN_WINDOW_SECONDS} onWindow={onOverviewWindow} onZoom={onOverviewZoom} onPan={onOverviewPan}
        onSeek={onOverviewSeek} onJump={onOverviewJump} onSeekCancel={onOverviewSeekCancel} onTip={t => { hoverTip = t; }} />
    </div>
  {/if}
  <!-- The transport. Collapsed, one row: play, axis, clock — the wrapped
       three-row transport it replaced cost the scene a third of a phone
       screen before a sheet was even open. Expanded on a desktop, two rows
       of the dock's grid (see `gridded`); expanded on a phone, a header line
       over a full-width track (see `phoneStacked`). -->
  <div
    class="transport"
    class:gridded
    class:phone-stacked={phoneStacked}
    class:narrow-grid={narrowGrid}
    bind:clientWidth={transportWidth}
  >
    <div class="transport-controls flex shrink-0 items-center gap-1.5" bind:clientWidth={controlsWidth}>
      <!-- Playback is one group: step, play, step and the speed beside them. -->
      <div class="playback-group" bind:clientWidth={playbackWidth}>
      <div class="flex shrink-0 gap-px">
        {#if !secondaryHidden}
          <Button variant="toolbar" size={compact ? 'transport-touch' : 'transport'} onclick={stepBackward} title="Step back (Left)" aria-label="Step back"><ChevronLeft /></Button>
        {/if}
        <Button variant="toolbar" size={compact ? 'transport-touch' : 'transport'} class="play-btn" onclick={togglePlay} title="Play/Pause (Space)" aria-label={vs.playing ? 'Pause' : 'Play'}>
          {#if vs.playing}<Pause class="size-[18px]" fill="currentColor" />{:else}<Play class="size-[18px]" fill="currentColor" />{/if}
        </Button>
        {#if !secondaryHidden}
          <Button variant="toolbar" size={compact ? 'transport-touch' : 'transport'} onclick={stepForward} title="Step forward (Right)" aria-label="Step forward"><ChevronRight /></Button>
        {/if}
      </div>

      {#if !secondaryHidden}
        <!-- Speed and reverse in one menu, collapsed and expanded alike: a
             button of fixed width labeled with the rate, with a chevron. A
             phone's collapsed bar keeps play alone. -->
        <Popover.Root bind:open={speedOpen}>
          <!-- The closed trigger shows the direction and the whole rate, in a
               slot wide enough for every supported rate: a new rate never
               truncates or moves the timeline. -->
          <!-- Collapsed, the controls are content-sized, so the speed keeps a
               slot as wide as its longest rate and the ruler never moves with
               it; the button itself stays natural, chevron beside the rate
               (#344 Jan 1). Expanded, the fixed gutter holds the axis. -->
          <span class="speed-slot" class:reserved={!gridded && !compact}>
          <Popover.Trigger class={cn(buttonVariants({ variant: 'toolbar', size: 'toolbar' }), 'speed-btn')} aria-label="Playback speed {rateLabel(Math.abs(vs.rate))}, {vs.rate < 0 ? 'reverse' : 'forward'}{vs.playing ? '' : ', paused'}" title="Playback speed and direction">
            <span class="speed-text">{speedText}</span><ChevronDown class="text-muted-foreground" />
          </Popover.Trigger>
          </span>
          <Popover.Portal>
            <!-- Built from the shared primitives (#344 Dec 29): sized to its
                 content within the viewport, scrolling at short heights. -->
            <Popover.Content side="top" sideOffset={8} collisionPadding={8} class="w-52 max-h-(--bits-popover-content-available-height) overflow-y-auto">
              <Popover.Header><Popover.Title>Playback speed</Popover.Title></Popover.Header>
              <SegmentedControl label="Direction" options={['forward', 'reverse']} value={vs.rate < 0 ? 'reverse' : 'forward'} onValueChange={v => setDirection(v === 'reverse' ? -1 : 1)} />
              <div class="flex flex-col" role="radiogroup" aria-label="Rate">
                {#each SPEEDS as s (s)}
                  <Button variant="menuitem" class="justify-between font-normal tabular-nums" role="radio" aria-checked={Math.abs(vs.rate) === s} onclick={() => chooseSpeed(s)}>
                    {rateLabel(s)}<span class="inline-flex w-3.5">{#if Math.abs(vs.rate) === s}<Check />{/if}</span>
                  </Button>
                {/each}
              </div>
              <Separator />
              <div class="ui-meta flex flex-col gap-1">
                <p class="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> Faster, slower</p>
                <p class="flex items-center gap-1"><Kbd>R</Kbd> Reverse</p>
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      {/if}
      </div>
      {#if gridded}
        <!-- One toolbar: Tracks ends the label gutter, apart from playback,
             so no second row is spent on it; a narrow gutter keeps its icon. -->
        <!-- Two restrained, inset dividers in the toolbar (#344 Jan 1): here,
             between playback and Tracks, and between the range and the clock. -->
        <Separator orientation="vertical" class="toolbar-sep" />
        <span class="transport-add" bind:clientWidth={tracksWidth}><TimelineTrackManager bind:this={trackManager} tracks={trackDescriptors} {arranged} {sourceEntities} compact={tracksCompact} onAddSource={id => setTimelineSourceTrack(id, true)} /></span>
      {/if}
    </div>

    <!-- The ruler is the surface's axis like any track (data-tl-plot on the
         track); the cell around it, with the readiness strip, is chrome. -->
    <div bind:this={transportCellEl} class="transport-axis flex min-w-24 flex-1 items-center self-stretch" data-tl-row="transport">
      <TimeScrubber
        fraction={currentFraction}
        onScrub={(fraction) => { scrubTo(fraction); }}
        dragMode={timeline.dragMode}
        {hoverFraction}
        ghostLine={!lines}
        layout={expanded ? 'stacked' : 'inline'}
        bind:trackEl
        startLabel=""
        endLabel=""
        range={rangeProps}
        trackHeight={20}
        markers={rulerMarksShown ? overviewMarkers : []}
        buffer={kernelBuffer}
        ruler={rulerWindow}
        onReadinessTip={l => { readinessLines = l; }}
        requestedFraction={lines ? null : requestedFraction}
        {nowFraction}
      />
    </div>

    <div bind:this={clockEl} class="transport-rail flex shrink-0 items-center gap-0.5">
      {#if gridded}
        <!-- The span, with the exact extent in its menu, beside the clock:
             never under the playhead's line. -->
        <RangeControl {...rangeProps} variant="caption" />
        <Separator orientation="vertical" class="toolbar-sep" />
      {/if}
      <Popover.Root bind:open={gotoTimeOpen} onOpenChange={onGotoOpen}>
        <Popover.Trigger
          class="{buttonVariants({ variant: 'toolbar' })} current-time shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 font-mono text-text-primary cursor-pointer {compact ? 'compact-current' : ''} {clock.length > 1 ? 'two-line' : ''} {narrowGrid ? 'stacked-full' : ''}"
          aria-label="Current time {vs.timeText} — go to time"
        >
          {#each clock as line}<span class="clock-line">{#if narrowGrid && line.endsWith(' UTC')}{line.slice(0, -4)}<span class="text-muted-foreground"> UTC</span>{:else}{line}{/if}</span>{/each}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content side="top" sideOffset={8} class="w-80 max-w-[calc(100cqw-16px)] p-3">
            <div class="flex flex-col gap-2">
              <span class="ui-label">Go to time</span>
              <div class="flex gap-1.5">
                <Input
                  bind:value={gotoTimeValue}
                  class="font-mono text-[13px] h-8 {gotoTimeError ? 'border-error' : ''}"
                  placeholder="e.g. 2004-06-30T12:00:00"
                  onkeydown={onGotoKeydown}
                  autofocus
                />
                <Button onclick={goToTime}>Go</Button>
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      {#if compact}
        {#if expanded}<TimelineTrackManager bind:this={trackManager} tracks={trackDescriptors} {arranged} compact {sourceEntities} onAddSource={id => setTimelineSourceTrack(id, true)} />{/if}
        <!-- A phone keeps a full-size button: the edge tab is too small a
             touch target, and the shared dock owns the edge above it. -->
        <Button
          variant="ghost"
          size="transport-touch"
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse timeline' : 'Expand timeline'}
          title={expanded ? 'Collapse timeline' : 'Expand timeline'}
          onclick={toggleDepth}
        >
          {#if expanded}<ChevronDown />{:else}<ChevronUp />{/if}
        </Button>
      {/if}
    </div>

  </div>

  {#if expanded}
    <!-- The shared-axis region: event lanes, then continuous profiles, all
         drawn on the track's extent and window. Fits its rows, up to a third
         or so of the viewport, then scrolls. -->
    <div
      bind:this={regionEl}
      class="lane-region"
      style="--tl-gutter: {axis.left}px; --tl-axis: {axis.width}px; --tl-rail-end: {axis.railEnd}px;{arranged.showGroupHeaders ? ' --tl-indent: var(--tl-indent-step);' : ''}{regionSize}"
    >
      <!-- No default "no records" line: an empty catalog is not a status to
           report on every scene. With nothing shown, offer to add a track. -->
      {#if !arranged.groups.length}
        <div class="lanes-empty"><span>No tracks shown.</span><button class="lanes-add" onclick={() => trackManager?.openAdd()}>Add track</button></div>
      {/if}
      {#each arranged.groups as group (group.key)}
        {#if arranged.showGroupHeaders}
          <!-- Only the gutter's chevron and label collapse the group. The rest
               of the header row is the time axis, like every track: a click
               there seeks, a drag pans (#344 owner review). -->
          <div class="track-group" class:wide={wideLanes} data-tl-row={`group:${group.key}`}>
            <button class="track-group-toggle" data-tl-no-axis aria-expanded={!group.collapsed}
              aria-label={group.collapsed ? `Show ${group.label}` : `Collapse ${group.label}`}
              onclick={() => setTimelineGroupCollapsed(group.key, !group.collapsed)}>
              <span class="tl-disclosure" aria-hidden="true">{#if group.collapsed}<ChevronRight size={12} />{:else}<ChevronDown size={12} />{/if}</span>
              <span class="group-name">{group.label}</span>
            </button>
          </div>
        {/if}
        {#if !group.collapsed || !arranged.showGroupHeaders}
          {#each group.tracks as track (track.id)}
            {@const h = heightOf(track.id)}
            <div class="track-slot" data-track-id={track.id}>
              {#if track.kind === 'plugin'}
                {@const resolved = resolvedById.get(track.id)}
                {#if resolved}<PluginTrackLane {resolved} wide={wideLanes} trackId={track.id} height={h} onChoose={iv => chooseMark(iv, track.id)} {track} />{/if}
              {:else if track.kind === 'activity'}
                {@const series = seriesById.get(track.id)}
                {#if series}<MissionActivityTimeline items={series.items} label={series.label} grouped={series.grouped} wide={wideLanes} {axis} trackId={track.id} height={h} showEntity={!groupNamesEntity} {track} />{/if}
              {:else if track.kind === 'source'}
                <SourceTrackLane entity={track.id.slice('source:'.length)} {track} wide={wideLanes} height={h} showEntity={!groupNamesEntity} />
              {:else if track.kind === 'event'}
                {@const item = eventById.get(track.id)}
                {#if item}<EventLane {item} wide={wideLanes} trackId={track.id} height={h} {track} />{/if}
              {:else}
                {@const entry = profileById.get(track.id)}
                {#if entry}
                  <ProfileRow item={entry.item} axisWidth={axis.width} wide={wideLanes} ticks={profileTicks}
                    height={h ?? profileRowHeight(!!timeline.expandedRows[entry.item.id], wideLanes)}
                    boundary={false} {track} />
                {/if}
              {/if}
              {#if wideLanes && (track.kind !== 'plugin' || resolvedById.has(track.id))}
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div class="track-resize" data-tl-no-axis title="Drag to resize this row · double-click to reset"
                  onpointerdown={e => onTrackResizeStart(e, track.id)}
                  ondblclick={() => setTimelineTrackHeight(track.id, null)}></div>
              {/if}
            </div>
          {/each}
        {/if}
      {/each}
    </div>

    <!-- A steady footer while expanded with tracks to navigate (#344 Dec
         31): the navigator for the focused track, or the same footer asking
         for one, so focusing a track never changes the dock's height. None
         for a scene with nothing to navigate, and none collapsed. -->
    {#if expanded && navTrack}
      <TimelineNavigator tracks={navTracks} track={navTrack} {compact} onTrackChange={focusTrack} />
    {:else if expanded && navTracks.length}
      <TimelineNavigatorEmpty tracks={navTracks} {compact} onTrackChange={focusTrack} />
    {/if}

    <!-- One ghost line and one playhead from the ruler through every row,
         the caption between them included, so the local playhead reads as
         one line. Out of the window, they are not drawn. -->
    {#if lines}
      {#if hoverFraction != null && inWindow(hoverFraction)}
        <div
          class="axis-line ghost"
          style="left: {lines.left + hoverFraction * lines.width}px; top: {lines.top}px; height: {lines.bottom - lines.top}px"
        ></div>
      {/if}
      <!-- The requested time, while the clock holds for data: one dashed
           line from the ruler through every row (and on the overview, at its
           own scale), from the same held seek the clock reports. Gone when
           the seek is shown, canceled or superseded. -->
      {#if requestedFraction != null && inWindow(requestedFraction)}
        <div
          class="axis-line requested"
          style="left: {lines.left + requestedFraction * lines.width}px; top: {lines.top}px; height: {lines.bottom - lines.top}px"
        ></div>
      {/if}
      {#if inWindow(currentFraction)}
        <!-- One playhead. Its forgiving grab target covers the ruler only:
             over the rows, a mark under the line (a cluster badge) stays
             clickable, and the surface still scrubs from a press near the
             line on a plot. -->
        <div
          class="axis-line playhead"
          style="left: {lines.left + currentFraction * lines.width}px; top: {lines.top}px; height: {lines.bottom - lines.top}px"
        ><div class="playhead-grab" data-tl-playhead aria-hidden="true" style="height: {Math.max(0, lines.lanesTop - lines.top)}px"></div></div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .timeline {
    font-family: var(--font-sans);
  }
  .desktop-timeline {
    right: 0;
    bottom: 0;
    left: 0;
    border-top: 1px solid var(--color-chrome-border);
    background: var(--color-panel);
    box-shadow: inset 0 1px var(--color-chrome-inset);
    backdrop-filter: blur(8px);
  }
  /* The top edge, while the analysis region is open. A few px of grab target
     over the dock's border, visible only as a faint bar on hover. */
  .resize-handle {
    position: absolute;
    top: -4px;
    right: 0;
    left: 0;
    height: 8px;
    cursor: ns-resize;
    touch-action: none;
    z-index: var(--tl-z-chrome);
  }
  .resize-handle::after {
    content: '';
    position: absolute;
    top: 3px;
    right: 0;
    left: 0;
    height: 2px;
    border-radius: 1px;
    background: var(--color-text-muted);
    opacity: 0;
    transition: opacity var(--duration-chrome) var(--ease-chrome);
  }
  .resize-handle:hover::after {
    opacity: 0.35;
  }
  /* The collapse tab: a notch on the dock's top edge, panel-coloured with a
     border, over the resize grip. Quiet, but visible against the scene. */
  .edge-tab {
    position: absolute;
    top: -13px;
    left: 50%;
    z-index: var(--tl-z-chrome);
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 13px;
    padding: 0;
    border: 1px solid rgba(220, 224, 232, 0.12);
    border-bottom: none;
    border-radius: 5px 5px 0 0;
    background: var(--color-panel);
    color: var(--color-text-muted);
    cursor: pointer;
    transform: translateX(-50%);
    transition: color var(--duration-chrome) var(--ease-chrome), background var(--duration-chrome) var(--ease-chrome);
  }
  /* Opaque in every state (#344 Dec 29): the tab floats over the scene, so
     the hover tint is layered over the panel color, never instead of it. */
  .edge-tab:hover, .edge-tab:focus-visible {
    border-color: rgba(220, 224, 232, 0.32);
    color: var(--color-text-primary);
    background: linear-gradient(var(--color-control-hover), var(--color-control-hover)), var(--color-panel);
  }
  /* A dragged height shows its grip faintly, as the sign it is not automatic. */
  .resize-handle.manual::after {
    opacity: 0.12;
  }

  /* Hover callout: what a previewed event is, anchored above the row it was
     pointed at. Same copy as the scene's callouts. Portalled to the page and
     fixed at viewport coordinates, above all timeline chrome. */
  .event-callout {
    position: fixed;
    z-index: var(--tl-z-callout);
    font-family: var(--font-sans);
    width: max-content;
    max-width: min(420px, calc(100cqw - 16px));
    padding: 5px 8px;
    border: 1px solid var(--color-chrome-border);
    border-radius: 4px;
    background: var(--color-panel);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    transform: translate(-50%, calc(-100% - 6px));
    pointer-events: none;
    overflow-wrap: anywhere;
  }
  .event-callout.below {
    transform: translate(-50%, 0);
  }
  /* A bare time: the one timestamp style, as on the ruler. */
  .event-callout.timestamp {
    padding: 1px 6px;
  }
  .event-callout.timestamp .callout-title {
    font-family: var(--font-mono);
    font-size: var(--text-section);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    color: var(--color-text-secondary);
  }
  .callout-title {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--color-text-primary);
    font-size: var(--text-section);
    font-weight: 560;
  }
  .callout-line {
    color: var(--color-text-secondary);
    font-family: var(--font-mono);
    font-size: var(--text-metadata);
    font-variant-numeric: tabular-nums;
  }
  .callout-line.prose { font-family: var(--font-sans); }
  .callout-members { margin: 2px 0 0; padding: 0; list-style: none; display: grid; gap: 1px; color: var(--color-text-secondary); font-size: var(--text-metadata); }
  .callout-members li { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .callout-more { color: var(--color-text-muted); }
  .callout-glyph {
    flex-shrink: 0;
    width: 7px;
    height: 7px;
    border-radius: 1px;
    background: var(--ev);
  }

  /* Collapsed: one row. */
  .transport {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
  }
  /* Desktop, expanded: two rows on the dock's grid. The gutter is the label
     column below; the rail sizes to the clock. Each row centres on its own
     content, so the controls and clock line up with the track itself. */
  /* Every column has a stable width: the rail's range and clock have fixed
     slots, so a new duration, unit or time never moves the axis (#344
     re-review: the axis, and everything measured from it, must not jitter). */
  .overview-wrap {
    padding: 0 12px;
  }
  /* Desktop, expanded (#344 timeline layout 1C): the original single row.
     The label gutter (playback at full button size, speed, Tracks) follows
     the window between 272 and 320 px (#344 Jan 1); the readout rail is as wide as the range and the clock;
     the ruler in between sets the axis every row aligns to. */
  .transport.gridded {
    display: grid;
    grid-template-columns: clamp(272px, 21cqw, 320px) minmax(0, 1fr) max-content;
    grid-template-areas: 'controls track clock';
    column-gap: 0;
  }
  .transport.gridded .transport-controls {
    grid-area: controls;
    min-width: 0;
    overflow: hidden;
  }
  .transport.gridded .transport-axis {
    grid-area: track;
  }
  .transport.gridded .transport-rail {
    grid-area: clock;
    padding-left: 6px;
  }
  /* Tracks follows the speed picker with a modest group gap (#344 Dec 31). */
  /* After the divider, with the controls' own gap. */
  .transport.gridded .transport-add {
    margin-left: 0;
    padding-left: 0;
    padding-right: 6px;
  }
  .transport.gridded :global(.current-time) {
    min-width: 24ch;
    text-align: right;
  }
  .transport.gridded.narrow-grid :global(.current-time) {
    min-width: 0;
  }
  /* Stacked on a narrow window: date and time at the same size, weight and
     brightness; only the UTC suffix is quieter. */
  .transport.gridded :global(.current-time.stacked-full .clock-line + .clock-line) {
    color: var(--color-text-primary);
  }
  .transport.gridded :global(.current-time.stacked-full) {
    line-height: 15px;
  }
  .playback-group {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
  }
  /* Tracks ends the controls column, before the axis, with room between it
     and playback. */
  .transport-add {
    display: flex;
    align-items: center;
    margin-left: auto;
    padding-left: 12px;
    padding-right: 8px;
  }
  /* A phone, expanded: a header line over a full-width track. */
  .transport.phone-stacked {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      'controls clock'
      'track track';
    row-gap: 2px;
    column-gap: 4px;
  }
  .transport.phone-stacked .transport-controls {
    grid-area: controls;
  }
  .transport.phone-stacked .transport-rail {
    grid-area: clock;
    justify-self: end;
  }
  .transport.phone-stacked .transport-axis {
    grid-area: track;
    padding-top: 2px; /* the hover time floats above the dock now (#344 Dec 29) */
  }
  /* The ghost and the playhead, once, through every row. Weight and opacity
     tell them apart, not colour. */
  .axis-line {
    position: absolute;
    z-index: var(--tl-z-cursor);
    transform: translateX(-50%);
    pointer-events: none;
  }
  .axis-line.ghost {
    width: 1px;
    background: var(--color-text-secondary);
    opacity: 0.6;
  }
  .axis-line.requested {
    width: 0;
    border-left: 2px dashed rgba(170, 190, 255, 0.9);
  }
  .axis-line.playhead {
    width: 2px;
    background: var(--color-text-primary);
    opacity: 0.85;
  }
  .playhead-grab {
    position: absolute;
    top: 0;
    left: 50%;
    width: 14px;
    transform: translateX(-50%);
    pointer-events: auto;
    cursor: ew-resize;
    touch-action: none;
  }

  /* One boundary policy for every track type (#344 Jan 1, second review),
     each boundary drawn once, as the top rule of what follows it:
     - a structural rule at each group boundary (the header's top) and
       between a group's heading and its first track;
     - a subtle rule between peer tracks, and between a track's nested
       channels (SourceTrackLane);
     - a subtle closing rule below whatever comes last, track or collapsed
       header. The navigator footer draws no rule of its own over it. */
  .track-slot {
    position: relative;
    border-top: 1px solid var(--color-divider-subtle);
  }
  .track-group + .track-slot {
    border-top-color: var(--color-divider-structural);
  }
  .lane-region > :last-child:is(.track-slot, .track-group) {
    border-bottom: 1px solid var(--color-divider-subtle);
  }
  .track-resize {
    position: absolute;
    left: 0;
    width: var(--tl-gutter, 100%);
    bottom: -3px;
    height: 6px;
    cursor: ns-resize;
    z-index: var(--tl-z-chrome);
  }
  .track-resize:hover {
    background: linear-gradient(transparent 2px, rgba(255, 255, 255, 0.18) 2px, rgba(255, 255, 255, 0.18) 4px, transparent 4px);
  }
  .track-group {
    display: flex;
    align-items: center;
    min-height: 20px;
    /* A group is the clearest division in the lanes (#344 Dec 31). */
    border-top: 1px solid var(--color-divider-structural);
  }
  /* The toggle fills the label gutter only; the axis to its right stays axis. */
  .track-group.wide .track-group-toggle {
    width: var(--tl-gutter);
  }
  .track-group-toggle {
    display: flex;
    flex: none;
    max-width: 100%;
    align-items: center;
    gap: 0;
    padding: 2px 6px 2px calc(var(--tl-label-inset) - 4px);
    overflow: hidden;
    border: none;
    background: none;
    cursor: pointer;
    color: var(--color-text-secondary);
    font-size: var(--text-section);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    text-align: left;
    white-space: nowrap;
  }
  .track-group-toggle .group-name {
    padding-left: 4px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .track-group-toggle:hover, .track-group-toggle:focus-visible {
    color: var(--color-text-primary);
  }
  .track-group-toggle:hover .tl-disclosure, .track-group-toggle:focus-visible .tl-disclosure {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  /* Fixed size in both states: Follow never reflows the rail or the axis. */
  .lane-region {
    position: relative;
    /* Vertical swipes scroll; horizontal ones are the surface's, gaps between
       rows included. */
    touch-action: pan-y;
    max-height: 38cqh;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  :global(.current-time) {
    font-size: var(--text-readout-strong);
    font-variant-numeric: tabular-nums slashed-zero;
    /* A whole UTC stamp's width, reserved: the clock never resizes the rail. */
    min-width: calc(23ch + 16px);
  }
  /* Collapsed on a desktop: the stamp without " UTC", reserved at its width. */
  .transport:not(.gridded) :global(.current-time:not(.compact-current)) { min-width: calc(19ch + 16px); }
  /* A compact control that reads as one: border, chevron, states. */
  /* The speed trigger: the shared toolbar control, sized for the longest
     rate with its minus ("−1 day/s") so a new rate never moves the axis. */
  /* A reserved slot (fixed width, so a longer rate never shifts the axis)
     holding one group: the label and its chevron together, a small gap
     apart, as on the range and Tracks controls (#344 Dec 27). */
  /* The speed label at its natural width, chevron beside it, so Tracks
     follows without a gap; the gutter is fixed, so the axis never moves
     with the rate (#344 Jan 1). */
  :global(.speed-btn) {
    justify-content: flex-start;
  }
  .speed-slot { display: inline-flex; flex: none; justify-content: flex-start; }
  /* The longest supported rate ("−100 yr/s") plus the chevron and padding. */
  .speed-slot.reserved { min-width: calc(9ch + 30px); }
  /* The toolbar's two dividers: inset, the shared structural token. */
  :global(.toolbar-sep[data-orientation='vertical']) { height: 16px; align-self: center; margin: 0 4px; background: var(--color-divider-structural); }
  :global(.speed-btn .speed-text) { flex: none; white-space: nowrap; }
  :global(.current-time.compact-current) {
    font-size: 12px;
    min-width: 0;
  }
  :global(.current-time) {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
  }
  :global(.current-time.two-line) {
    line-height: 13px;
  }
  :global(.current-time.two-line .clock-line + .clock-line) {
    color: var(--color-text-secondary);
  }
  @media (max-width: 719px) {
    .transport {
      min-height: 38px;
    }
    .lane-region {
      max-height: 30cqh;
    }
  }
  .lanes-add {
    padding: 2px 8px;
    border-radius: 4px;
    color: var(--color-accent);
  }
  .lanes-add:hover { background: var(--color-control-hover); }
  .lanes-empty {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    color: var(--color-text-muted);
    font-size: var(--text-label);
  }
  .step-note {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 12px;
    max-width: min(420px, 80vw);
    padding: 3px 8px;
    border-radius: 4px;
    background: var(--color-surface-raised, #1b222b);
    color: var(--color-text-secondary);
    font-size: var(--text-label);
    pointer-events: none;
  }
</style>
