<script lang="ts">
  /**
   * One mission-activity track: its marks on the shared axis, under a label.
   *
   * Navigation is the timeline navigator's (#344), not this row's: a mark
   * click selects the activity and gives this track the navigator's focus,
   * and never moves the clock — seeking is the navigator's explicit Seek,
   * or Next & seek. A cluster zooms into its members while the window can
   * still narrow, and selects its first member once it cannot.
   */
  import type { MissionActivity } from '@cosmolabe/core';
  import { activityDuration, clusterPx, activityEvent, activityLayout, activityMarkLabel, laneColor, visibleActivityMarks } from '../../lib/mission-activities';
  import { selectActivity } from '../../lib/activity-control';
  import { previewEvent, isSelectedEvent } from '../../lib/event-finder.svelte';
  import { timeline, eventKey, setTimelineHover, focusTrack } from '../../lib/timeline.svelte';
  import { vs, setScrubberWindow, etToUtcString, detachTimelineFollow, MIN_WINDOW_SECONDS } from '../../lib/viewer-state.svelte';
  import { CircleAlert } from 'lucide-svelte';

  let { items, label, grouped = false, wide, axis, trackId, height = null }: {
    items: MissionActivity[]; label: string; grouped?: boolean; wide: boolean;
    axis: { left: number; width: number; railEnd: number };
    /** The track's id in the timeline's track model. */
    trackId: string;
    /** A height set in the track manager, px; null fits the rows. */
    height?: number | null;
  } = $props();
  const kinds: Record<string, string> = {flight:'Flights', drive:'Drives', hop:'Hops', descent:'Descents', landing:'Landings', phase:'Phases', other:'Activities'};
  // A host-named group is its own heading; kinds get their plural.
  const heading = $derived(grouped ? label : kinds[label] ?? label);
  const color = $derived(laneColor(items, label));
  const vehicleLabel = $derived(items[0]?.vehicle);
  const selected = $derived(items.find(a => isSelectedEvent(activityEvent(a))));
  const focused = $derived(timeline.focusedTrack === trackId);
  const layout = $derived(activityLayout(items));
  let axisWidth = $state(0);
  const marks = $derived(visibleActivityMarks(layout, vs.scrubMin, vs.scrubMax, 200, axisWidth || 1000, MIN_WINDOW_SECONDS));
  /** A group's tooltip: its members, a screenful at most. */
  function groupTitle(members: MissionActivity[]) {
    const names = members.slice(0, 12).map(a => `${a.name}${a.outcome?.status === 'failed' ? ' (failed)' : ''}`);
    return `${members.length} activities:\n${names.join('\n')}${members.length > 12 ? `\n… and ${members.length - 12} more` : ''}`;
  }
  const rows = $derived(Math.max(1, ...marks.map(m => m.row + 1)));
  const fitHeight = $derived(rows * 21 + 4);
  function clearPreview() { setTimelineHover(null); previewEvent(null); }
  /** Select only: the clock and the camera stay where they are. */
  function select(item: MissionActivity | undefined) {
    if (!item) return;
    clearPreview();
    selectActivity(item.id);
    focusTrack(trackId);
  }
  function zoomTo(start: number, end: number) {
    detachTimelineFollow();
    setScrubberWindow(start, end);
    focusTrack(trackId);
  }
  const fraction = (et: number) => (et - vs.scrubMin) / (vs.scrubMax - vs.scrubMin) * 100;
  function description(a: MissionActivity) {
    const duration = activityDuration(a);
    const date = `${etToUtcString(a.start)}${duration ? ` · ${duration}` : ''}`;
    const failed = a.outcome?.status === 'failed' ? `\nFailed${a.outcome.reason ? `: ${a.outcome.reason}` : ''}` : '';
    return `${a.name} · ${date}${failed}`;
  }
</script>

{#if items.length}
  <div class="activity-lane" class:wide class:focused
    style={wide ? `grid-template-columns: ${axis.left}px ${axis.width}px minmax(0, 1fr)` : ''}
    onpointerdowncapture={event => { if (event.pointerType === 'touch') clearPreview(); }}
    data-tl-row={`lane:activity:${items[0].vehicle}:${label}`}>
    <div class="activity-label" data-tl-no-axis>
      <button class="tl-label-main" onclick={() => focusTrack(trackId)} aria-pressed={focused}
        title={`${vehicleLabel} · ${heading}${selected ? ` · ${selected.name}` : ''} — navigate this track`}>
        <span class="tl-primary">{heading}</span><span class="tl-secondary">{vehicleLabel}</span>
      </button>
    </div>
    <div class="activity-axis" bind:clientWidth={axisWidth} style={`height: ${height ?? fitHeight}px`} class:scrolls={height != null && height < fitHeight} data-tl-plot role="group" aria-label={`${vehicleLabel} ${heading} intervals`}>
        {#each marks as mark (mark.item.id)}
          {@const { item, row, count, windowStart, windowEnd, members, zoom, labelRoom, labelLeft, point, failed, left, width } = mark}
          <button class="activity-mark" class:point={point && count === 1} class:cluster={point && count > 1} class:failed={failed} class:active={vs.et >= (count > 1 ? windowStart : item.start) && vs.et <= (count > 1 ? windowEnd : item.end)}
            class:selected={members.some(a => a.id === selected?.id)} class:bounded={item.provenance.timing === 'bounded'}
            class:previewed={timeline.previewEventId === eventKey(activityEvent(item))}
            disabled={count === 1 && item.enabled === false} data-tl-event-mark data-ev-kind="mission-activity"
            style={`--ev: ${color}; top: ${row * 21 + 3}px; left: ${left}px; width: ${width}px`}
            aria-label={activityMarkLabel(mark)} title={count > 1 ? zoom ? `Zoom into ${count} activities` : groupTitle(members) : description(item)}
            onclick={() => count > 1 ? (zoom ? zoomTo(windowStart, windowEnd) : select(members.find(a => a.enabled !== false))) : select(item)} onfocus={() => { if (matchMedia('(hover: hover)').matches) previewEvent(count > 1 ? null : activityEvent(item)); }} onblur={() => previewEvent(null)}
          >{#if count > 1}{#if width >= clusterPx(count)}<span class="count">{zoom && width >= clusterPx(count) + 60 ? `${count} activities` : count}</span>{/if}{:else if !point && !labelRoom}{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span>{/if}</button>
          {#if labelRoom}<span class="beside" class:failed={item.outcome?.status === 'failed'} style={`top: ${row * 21 + 3}px; left: ${labelLeft}px; max-width: ${labelRoom}px`} aria-hidden="true">{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span></span>{/if}
        {/each}
        {#if vs.et >= vs.scrubMin && vs.et <= vs.scrubMax}<span class="activity-playhead" style={`left: ${fraction(vs.et)}%`}></span>{/if}
    </div>
  </div>
{/if}

<style>
  .activity-label { display:flex; align-items:center; min-width:0; padding:2px 10px 2px calc(var(--tl-label-inset, 9px) - 4px); }
  .activity-lane:not(.focused):not(:hover) .tl-primary { color:var(--color-text-secondary); }
  .activity-lane.focused .activity-label .tl-label-main { box-shadow:inset 2px 0 var(--color-accent); }
  .activity-axis.scrolls { overflow-y:auto; }
  .activity-lane { padding:2px 0; font-size:11px; }
  .activity-lane.wide { display:grid; align-items:center; }
  .activity-axis { position:relative; background:rgb(255 255 255 / 3%); overflow:hidden; }
  .activity-mark { position:absolute; height:17px; background:var(--ev); opacity:.72; border-radius:2px; overflow:hidden; font-size:10px; white-space:nowrap; text-align:center; }
  .activity-mark.bounded { background:color-mix(in srgb, var(--ev) 12%, transparent); box-shadow:inset 0 -2px color-mix(in srgb, var(--ev) 55%, transparent); color:var(--color-text-secondary); }
  .activity-mark.active:not(.bounded) { opacity:1; color:#111; }
  .activity-mark.selected, .activity-mark.previewed, .activity-mark:hover { outline:1px solid white; outline-offset:-1px; }
  .activity-mark:not(.point) { display:flex; align-items:center; justify-content:center; }
  .activity-mark span { padding:0 4px; min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .activity-mark :global(svg) { flex:none; margin-left:3px; }
  .beside :global(svg) { flex:none; }
  .activity-mark.failed { background:color-mix(in srgb, var(--color-error) 40%, var(--color-surface-3)); opacity:1; color:var(--color-text-primary); }
  .activity-mark.failed.active { color:var(--color-text-primary); }
  .activity-mark.point { background:none; opacity:1; border-radius:0; }
  .activity-mark.point::before { content:''; position:absolute; left:calc(50% - 3.5px); top:calc(50% - 3.5px); width:7px; height:7px; transform:rotate(45deg); background:var(--ev); }
  /* A failed instant is a warning triangle, not only a differently colored diamond. */
  .activity-mark.point.failed::before { left:calc(50% - 4.5px); top:calc(50% - 4px); width:9px; height:8px; transform:none; clip-path:polygon(50% 0, 100% 100%, 0 100%); background:var(--color-error); }
  .activity-mark.cluster { opacity:1; border-radius:8px; background:color-mix(in srgb, var(--ev) 80%, #000); color:#111; font-weight:600; }
  .activity-mark.cluster .count { padding:0; }
  .activity-mark.cluster.failed { background:color-mix(in srgb, var(--color-error) 60%, var(--color-surface-0)); color:var(--color-text-primary); }
  /* Flex keeps an icon and its text on one line: the host's reset makes svg a block. */
  .beside { position:absolute; height:17px; display:flex; align-items:center; gap:3px; font-size:10px; white-space:nowrap; color:var(--color-text-secondary); pointer-events:none; }
  .beside span { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .beside.failed { color:var(--color-error); }
  .activity-playhead { position:absolute; width:1px; height:100%; background:white; pointer-events:none; }
</style>
