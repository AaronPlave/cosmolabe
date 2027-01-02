<script lang="ts">
  /**
   * One configured event query as a lane on the timeline — the middle depth
   * between the transport strip and the continuous profiles.
   *
   * The transport track is an overview of every visible result; a lane
   * separates one query's results onto its own row, on the same axis, so
   * families can be read, compared and hidden independently. Hiding a lane
   * flips the query's shared `visible` flag, which the track, the event
   * finder and this lane all read, so no surface disagrees about it.
   *
   * The lane draws marks only. Hover, the ghost and playhead lines, seeking
   * and panning belong to the dock's one interaction surface — including a
   * drag that starts on a mark (`data-tl-event-mark`). Clicking a mark
   * chooses the event (#344 owner review): this track focused, the event
   * selected and the clock at its start; never the camera.
   */
  import type { ConfiguredEventQuery, GeometryEvent } from '@cosmolabe/core';
  import { eventDuration } from '@cosmolabe/core';
  import { vs, setScrubberWindow, detachTimelineFollow, etToUtcString, MIN_WINDOW_SECONDS } from '../../lib/viewer-state.svelte';
  import ClusterChoice from './ClusterChoice.svelte';
  import { aggregateSpans, clusterClick, clusterZoomWindow, clusterHint } from '../../lib/timeline-aggregate';
  import { eventStart, eventEnd } from '@cosmolabe/core';
  import { analysis } from '../../lib/analysis.svelte';
  import {
    ef, selectEventForInspection,
    EVENT_KINDS, isSelectedEvent,
  } from '../../lib/event-finder.svelte';
  import {
    activeEventsAtTime, eventContainsTime, eventLaneRelation, eventLaneTitle, eventTimelineFractions, formatSeconds,
  } from '../../lib/event-query';
  import { timeline, eventKey, ghostEt, focusTrack, toggleTrackFocus, chooseTimelineRecord, publishRowHover, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import { untrack } from 'svelte';
  import TrackMenu from './TrackMenu.svelte';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';
  import PlotCursor from './PlotCursor.svelte';

  interface Props {
    item: ConfiguredEventQuery;
    /**
     * Desktop: a label gutter and a readout rail around the axis. Otherwise
     * (a phone) the row stacks: a header line — label, readout, controls —
     * over a full-width track.
     */
    wide: boolean;
    /** The track's id in the timeline's track model. */
    trackId: string;
    /** A height set in the track manager, px; null keeps the lane's own. */
    height?: number | null;
    /** The track, for its actions menu. */
    track?: TrackDescriptor;
  }

  let { item, wide, trackId, height = null, track }: Props = $props();
  let menu = $state<ReturnType<typeof TrackMenu>>();
  const focused = $derived(timeline.focusedTrack === trackId);

  /** Lanes are categorical and stay compact; profiles get the height. */
  const H = $derived(height ?? (wide ? 20 : TL_HEAD_PX + 22));
  const rowId = $derived(`lane:${item.id}`);

  const events = $derived<readonly GeometryEvent[]>(analysis.eventResults[item.id] ?? []);

  const marks = $derived.by(() => {
    if (!item.visible) return [];
    const range = { start: vs.scrubMin, end: vs.scrubMax };
    return events.flatMap((event) => {
      const span = eventTimelineFractions(event, range);
      return span ? [{ event, start: span.start, end: span.end }] : [];
    });
  });

  // Label: what the lane finds, then between whom. A default query label
  // ("Closest approach: Earth / Mars") repeats the bodies the secondary text
  // already names, so it is cut back to the kind.
  const relation = $derived(eventLaneRelation(item.query));
  const title = $derived(eventLaneTitle(item, EVENT_KINDS.find(k => k.kind === item.query.kind)?.label));

  const isSelected = isSelectedEvent;

  // Semantic zoom: events the screen can't tell apart become one counted
  // cluster; the selected event always stays itself (#344 owner review).
  let plotWidth = $state(0);
  const drawn = $derived(aggregateSpans(marks.map(m => ({ item: m, start: m.start, end: m.end })),
    { widthPx: plotWidth || 1000, keep: m => isSelected(m.event) }));
  // Hover snaps to what this lane draws: its marks' own edges and its
  // clusters, with their identity (#344 Dec 27).
  $effect(() => {
    const row = rowId, width = vs.scrubMax - vs.scrubMin;
    const singles = drawn.flatMap(d => d.kind === 'one' ? [{ id: eventKey(d.item.event), fraction: d.item.start, endFraction: d.item.end }] : []);
    const clusters = drawn.flatMap(d => {
      if (d.kind === 'one') return [];
      const start = Math.min(...d.items.map(m => eventStart(m.event))), end = Math.max(...d.items.map(m => eventEnd(m.event)));
      return [{ id: `cluster:${row}:${eventKey(d.items[0]!.event)}:${d.items.length}`, fraction: d.boxStart, endFraction: d.boxEnd,
        count: d.items.length, noun: 'events', start, end, members: d.items.slice(0, 4).map(m => m.event.label), kind: d.items[0]!.event.kind,
        hint: clusterHint(start, end, width, MIN_WINDOW_SECONDS) }];
    });
    return untrack(() => publishRowHover(row, singles, clusters));
  });
  let clusterMenu = $state<ReturnType<typeof ClusterChoice>>();
  let clusterEvents: typeof marks = [];
  function chooseEvent(event: GeometryEvent) {
    if (!chooseTimelineRecord(trackId, event.id)) { selectEventForInspection(event); focusTrack(trackId); }
  }
  /** Zoom onto a cluster while that separates it; else offer its events. */
  function openCluster(members: typeof marks, e: MouseEvent) {
    const start = Math.min(...members.map(m => eventStart(m.event)));
    const end = Math.max(...members.map(m => eventEnd(m.event)));
    if (clusterClick(start, end, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS, e) === 'zoom') {
      detachTimelineFollow();
      const w = clusterZoomWindow(start, end);
      setScrubberWindow(w.start, w.end);
      focusTrack(trackId);
      return;
    }
    clusterEvents = members;
    void clusterMenu?.open(e.currentTarget as HTMLElement, members.map(m => ({
      id: eventKey(m.event), label: m.event.label, detail: etToUtcString(eventStart(m.event)),
    })));
  }
  const isPreviewed = (event: GeometryEvent) =>
    timeline.previewEventId === eventKey(event)
    || (ef.previewId === event.id && ef.previewQueryId === event.queryId);

  // Rail: compact state at the inspected instant — never an event's name,
  // which the callout, the selection and the list carry. Every event the
  // instant is inside counts; none is "the" active one.
  const inspected = $derived(ghostEt());
  const active = $derived(item.visible ? activeEventsAtTime(events, inspected ?? vs.et) : []);
  const readout = $derived.by(() => {
    if (active.length > 1) return { text: `${active.length} active`, value: true };
    if (active.length === 1) {
      const d = eventDuration(active[0]);
      return { text: d > 0 ? formatSeconds(d) : 'Active', value: true };
    }
    return { text: `${events.length} ${events.length === 1 ? 'event' : 'events'}`, value: false };
  });

  // The lane rises a little while one of its events is selected or previewed.
  const emphasised = $derived(marks.some((m) => isSelected(m.event) || isPreviewed(m.event)));
</script>

<div
  class="tl-row event-lane"
  class:stacked={!wide}
  class:hidden-row={!item.visible}
  class:inspected={timeline.hoverRow === rowId}
  class:emphasised
  class:focused
  data-tl-row={rowId}
  data-tl-no-axis={!wide || undefined}
  style="height: {item.visible ? H : TL_HEAD_PX}px"
>
  <!-- One grammar for every row: the label focuses the track; its ⋯ menu
       (also right-click) holds Edit, Hide, Remove from timeline and Delete. -->
  <div data-tl-no-axis class="tl-label">
    <button
      class="tl-label-main"
      onclick={() => toggleTrackFocus(trackId)}
      oncontextmenu={e => menu?.contextMenu(e)}
      aria-pressed={focused}
      title="{relation ? `${title} · ${eventLaneRelation(item.query, true)}` : title} — {focused ? 'selected; click again to clear' : 'click to select this track'}"
    >
      <span class="tl-primary">{title}</span>
      {#if relation}<span class="tl-secondary">{relation}</span>{/if}
    </button>
    {#if track}<span class="tl-label-controls"><TrackMenu bind:this={menu} {track} /></span>{/if}
  </div>

  {#if item.visible}
    <div class="tl-plot lane-plot" data-tl-plot role="group" aria-label="{relation ? `${title} · ${relation}` : title} events" bind:clientWidth={plotWidth}>
      {#each drawn as d (d.kind === 'one' ? eventKey(d.item.event) : `cluster:${eventKey(d.items[0]!.event)}:${d.items.length}`)}
        {#if d.kind === 'one'}
          {@const mark = d.item}
          <button
            type="button"
            class="lane-mark"
            class:interval={mark.end > mark.start}
            class:selected={isSelected(mark.event)}
            class:active={eventContainsTime(mark.event, vs.et)}
            class:previewed={isPreviewed(mark.event)}
            data-ev-kind={mark.event.kind}
            data-ev-state={mark.event.state}
            style="left: {mark.start * 100}%; width: {Math.max(0, mark.end - mark.start) * 100}%"
            aria-label={mark.event.label}
            data-tl-event-mark
            onclick={() => chooseEvent(mark.event)}
          ></button>
        {:else}
          {@const n = d.items.length}
          {@const s0 = Math.min(...d.items.map(m => eventStart(m.event)))}
          {@const s1 = Math.max(...d.items.map(m => eventEnd(m.event)))}
          {@const words = `${n} events · ${etToUtcString(s0)} – ${etToUtcString(s1)} · ${clusterHint(s0, s1, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS)}`}
          <button
            type="button"
            class="lane-mark tl-cluster"
            class:density={d.display === 'density'}
            class:active={d.items.some(m => eventContainsTime(m.event, vs.et))}
            data-ev-kind={d.items[0]!.event.kind}
            style="left: {d.boxStart * 100}%; width: {Math.max(0, d.boxEnd - d.boxStart) * 100}%"
            aria-label={`${title}: ${words}`}
            data-tl-event-mark
            onclick={e => openCluster(d.items, e)}
          >{#if d.display === 'capsule'}<span>{n}</span>{/if}</button>
        {/if}
      {/each}
      {#if !wide}<PlotCursor />{/if}
    </div>
  {/if}

  <ClusterChoice bind:this={clusterMenu} label={`${title} events`}
    onChoose={id => { const m = clusterEvents.find(x => eventKey(x.event) === id); if (m) chooseEvent(m.event); }} />

  <div data-tl-no-axis class="tl-readout">
    {#if readout.value && item.visible}
      <span class="tl-num" class:preview={inspected != null}>{readout.text}</span>
    {:else}
      <span class="tl-secondary">{readout.text}</span>
    {/if}
  </div>
</div>

<style>
  /* Inset inside the row's own allocation: the plot stretches to its grid
     cell, so these margins shrink it rather than push past the row. */
  .lane-plot {
    margin-block: 3px;
    border-radius: 2px;
  }

  /* Marks speak the shared event vocabulary (`--ev`): an instant is a line,
     an interval a span. Active, selected and previewed raise them; several
     can be active at once. */
  .lane-mark {
    position: absolute;
    top: 0;
    bottom: 0;
    min-width: 2px;
    padding: 0;
    border: 0;
    border-radius: 1px;
    background: var(--ev);
    opacity: 0.55;
    transform: translateX(-50%);
    cursor: pointer;
  }
  .lane-mark.interval {
    min-width: 4px;
    opacity: 0.62;
    transform: none;
  }
  .lane-mark.active {
    opacity: 0.9;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.45);
  }
  .lane-mark:hover,
  .lane-mark.previewed {
    z-index: 1;
    opacity: 1;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.55);
  }
  .lane-mark.selected {
    z-index: 2;
    opacity: 1;
    box-shadow: inset 0 0 0 1px var(--color-text-primary), 0 0 4px var(--ev);
  }

</style>
