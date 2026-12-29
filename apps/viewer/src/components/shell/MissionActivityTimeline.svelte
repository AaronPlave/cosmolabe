<script lang="ts">
  /**
   * One mission-activity track: its marks on the shared axis, under a label.
   *
   * A mark click chooses the activity (#344 owner review): it focuses this
   * track, selects the activity and moves the clock to its start, through
   * the track adapter, as the navigator's Previous / Next do. It never
   * moves the camera. A cluster zooms into its members while the window
   * can still separate them; once it cannot, it offers them as a choice
   * rather than picking one.
   */
  import type { MissionActivity } from '@cosmolabe/core';
  import { clusterPx, activityEvent, activityLayout, activityMarkLabel, laneColor, visibleActivityMarks } from '../../lib/mission-activities';
  import { bandPaint } from '../../lib/label-contrast';
  import { clusterClick, clusterHint, clusterZoomWindow } from '../../lib/timeline-aggregate';
  import { selectActivity, seekActivity } from '../../lib/activity-control';
  import { previewEvent, isSelectedEvent } from '../../lib/event-finder.svelte';
  import { timeline, eventKey, setTimelineHover, focusTrack, toggleTrackFocus, chooseTimelineRecord, publishRowHover } from '../../lib/timeline.svelte';
  import { untrack } from 'svelte';
  import { vs, setScrubberWindow, etToUtcString, detachTimelineFollow, setPlaying, MIN_WINDOW_SECONDS } from '../../lib/viewer-state.svelte';
  import { CircleAlert } from 'lucide-svelte';
  import TrackMenu from './TrackMenu.svelte';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';

  let { items, label, grouped = false, wide, axis, trackId, height = null, showEntity = true, track }: {
    items: MissionActivity[]; label: string; grouped?: boolean; wide: boolean;
    /** Name the vehicle beside the heading; false under a header that already names it. */
    showEntity?: boolean;
    /** The track, for its actions menu. */
    track?: TrackDescriptor;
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
  // Opaque fills with the ink that reads on each: dim for the rest, the
  // lane's full colour for what is current (#344 re-review: no faded labels).
  const paint = $derived({ dim: bandPaint(color, 0.3), on: bandPaint(color, 1) });
  let menu = $state<ReturnType<typeof TrackMenu>>();
  const vehicleLabel = $derived(items[0]?.vehicle);
  const selected = $derived(items.find(a => isSelectedEvent(activityEvent(a))));
  const focused = $derived(timeline.focusedTrack === trackId);
  const layout = $derived(activityLayout(items));
  let axisWidth = $state(0);
  const marks = $derived(visibleActivityMarks(layout, vs.scrubMin, vs.scrubMax, 200, axisWidth || 1000, MIN_WINDOW_SECONDS));
  // Hover snaps to the marks this lane draws, with their own identity and
  // geometry (#344 Dec 27): a point to its epoch, an interval to its start
  // and end and previewed inside, a cluster previewed as the cluster.
  const rowId = $derived(`lane:activity:${items[0]?.vehicle}:${label}`);
  $effect(() => {
    const row = rowId, w = axisWidth || 1000, width = vs.scrubMax - vs.scrubMin;
    const frac = (et: number) => (et - vs.scrubMin) / Math.max(1e-9, width);
    const singles = marks.flatMap(m => m.count > 1 ? [] : [{ id: eventKey(activityEvent(m.item)), fraction: frac(m.item.start), endFraction: frac(m.item.end) }]);
    const clusters = marks.flatMap(m => m.count > 1 ? [{
      id: `cluster:${row}:${m.item.id}:${m.count}`, fraction: m.left / w, endFraction: (m.left + m.width) / w,
      count: m.count, noun: 'activities', start: m.windowStart, end: m.windowEnd,
      members: m.members.slice(0, 4).map(a => a.name), hint: clusterHint(m.windowStart, m.windowEnd, width, MIN_WINDOW_SECONDS),
    }] : []);
    return untrack(() => publishRowHover(row, singles, clusters));
  });
  const rows = $derived(Math.max(1, ...marks.map(m => m.row + 1)));
  const fitHeight = $derived(rows * 21 + 4);
  function clearPreview() { setTimelineHover(null); previewEvent(null); }
  /** Choose: this track, the activity selected, the clock at its start. */
  function select(item: MissionActivity | undefined) {
    if (!item) return;
    clearPreview();
    choice = null;
    if (chooseTimelineRecord(trackId, item.id)) return;
    setPlaying(false);
    if (selectActivity(item.id)) seekActivity(item.id);
    focusTrack(trackId);
  }

  // A cluster the window can no longer separate: its members, to choose from.
  let choiceMenu = $state<HTMLDivElement>();
  let choice = $state<{ members: MissionActivity[]; left: number; bottom: number } | null>(null);
  function offer(members: MissionActivity[], event: MouseEvent) {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    choice = { members, left: Math.max(8, Math.min(rect.left, innerWidth - 268)), bottom: innerHeight - rect.top + 6 };
    queueMicrotask(() => { choiceMenu?.showPopover(); choiceMenu?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus(); });
  }
  function zoomTo(start: number, end: number) {
    detachTimelineFollow();
    const w = clusterZoomWindow(start, end);
    setScrubberWindow(w.start, w.end);
    focusTrack(trackId);
  }
  const fraction = (et: number) => (et - vs.scrubMin) / (vs.scrubMax - vs.scrubMin) * 100;
</script>

{#if items.length}
  <div class="activity-lane" class:wide class:focused
    style={wide ? `grid-template-columns: ${axis.left}px ${axis.width}px minmax(0, 1fr)` : ''}
    onpointerdowncapture={event => { if (event.pointerType === 'touch') clearPreview(); }}
    data-tl-row={rowId}>
    <div class="activity-label" data-tl-no-axis>
      <button class="tl-label-main" onclick={() => toggleTrackFocus(trackId)} aria-pressed={focused} oncontextmenu={e => menu?.contextMenu(e)}
        title={`${vehicleLabel} · ${heading}${selected ? ` · ${selected.name}` : ''} — ${focused ? 'selected; click again to clear' : 'click to select this track'}`}>
        <span class="tl-primary">{heading}</span>{#if showEntity && vehicleLabel}<span class="tl-secondary">{vehicleLabel}</span>{/if}
      </button>
      {#if track}<span class="tl-label-controls"><TrackMenu bind:this={menu} {track} size={11} /></span>{/if}
    </div>
    <!-- Never an internal scrollbar: the plot is at least as tall as its
         rows, and the dock's track region scrolls. -->
    <div class="activity-axis" bind:clientWidth={axisWidth} style={`height: ${Math.max(height ?? fitHeight, fitHeight)}px`} data-tl-plot role="group" aria-label={`${vehicleLabel} ${heading} intervals`}>
        {#each marks as mark (mark.item.id)}
          {@const { item, row, count, windowStart, windowEnd, members, labelRoom, labelLeft, labelSide, insideLabel, sliver, point, failed, left, width } = mark}
          <button class="activity-mark" class:point={point && count === 1} class:cluster={count > 1} class:tl-cluster={count > 1} class:failed={failed} class:sliver={sliver} class:active={vs.et >= (count > 1 ? windowStart : item.start) && vs.et <= (count > 1 ? windowEnd : item.end)}
            class:selected={members.some(a => a.id === selected?.id)} class:bounded={item.provenance.timing === 'bounded'}
            class:previewed={timeline.previewEventId === eventKey(activityEvent(item))}
            disabled={count === 1 && item.enabled === false} data-tl-event-mark data-ev-kind="mission-activity"
            style={`--ev: ${color}; --ev-fill: ${paint.dim.fill}; --ev-ink: ${paint.dim.ink}; --ev-fill-on: ${paint.on.fill}; --ev-ink-on: ${paint.on.ink}; top: ${row * 21 + 3}px; left: ${left}px; width: ${width}px`}
            aria-label={activityMarkLabel({ ...mark, zoom: count > 1 && clusterClick(windowStart, windowEnd, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS) === 'zoom' })}
            onclick={event => count > 1 ? (clusterClick(windowStart, windowEnd, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS, event) === 'zoom' ? zoomTo(windowStart, windowEnd) : offer(members, event)) : select(item)} onfocus={() => { if (matchMedia('(hover: hover)').matches) previewEvent(count > 1 ? null : activityEvent(item)); }} onblur={() => previewEvent(null)}
          >{#if count > 1}{#if width >= clusterPx(count)}<span class="count">{count}</span>{/if}{:else if insideLabel}{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span>{/if}</button>
          {#if labelRoom}<span class="beside" class:end={labelSide === 'end'} class:failed={item.outcome?.status === 'failed'} style={`top: ${row * 21 + 3}px; left: ${labelLeft}px; max-width: ${labelRoom}px`} aria-hidden="true">{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span></span>{/if}
        {/each}
        {#if vs.et >= vs.scrubMin && vs.et <= vs.scrubMax}<span class="activity-playhead" style={`left: ${fraction(vs.et)}%`}></span>{/if}
    </div>
    {#if choice}
      <div bind:this={choiceMenu} popover="auto" class="cluster-choice" role="menu" aria-label={`${choice.members.length} activities`}
        style={`left:${choice.left}px; bottom:${choice.bottom}px`} data-tl-no-axis
        ontoggle={e => { if ((e as ToggleEvent).newState === 'closed') choice = null; }}>
        {#each choice.members as member (member.id)}
          <button role="menuitem" disabled={member.enabled === false} onclick={() => select(member)}>
            <span>{member.name}</span><small>{etToUtcString(member.start).replace(' UTC', '')}</small>
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .cluster-choice { position:fixed; top:auto; right:auto; margin:0; width:260px; max-height:min(300px, 50vh); overflow-y:auto; padding:4px; border:1px solid var(--color-chrome-border); border-radius:6px; background:var(--color-surface-1); color:var(--color-text-primary); box-shadow:0 4px 18px #0008; font-size:var(--text-label); }
  .cluster-choice button { display:flex; flex-direction:column; gap:1px; width:100%; padding:5px 8px; border-radius:3px; text-align:left; }
  .cluster-choice button:hover:not(:disabled), .cluster-choice button:focus-visible { background:var(--color-control-hover); }
  .cluster-choice button:disabled { opacity:.45; }
  .cluster-choice small { color:var(--color-text-secondary); font-variant-numeric:tabular-nums; }
  .activity-lane:hover .tl-label-controls { opacity:1; }
  .activity-label { display:flex; align-items:stretch; min-width:0; padding:0 0 0 calc(var(--tl-label-inset, 9px) + var(--tl-indent, 0px) - 4px); }
  .activity-label > :global(button.tl-label-main) { align-self:stretch; align-items:center; padding-left: calc(var(--tl-chevron-col, 16px) + 4px); padding-right: 10px; }
  .activity-label > :global(.tl-label-controls) { align-self:center; }
  .activity-lane:not(.focused):not(:hover) .tl-primary { color:var(--color-text-secondary); }
  .activity-lane { padding:2px 0; font-size:11px; }
  .activity-lane.wide { display:grid; align-items:center; }
  /* Clipped at the plot, with a few px of margin so a diamond at either end
     of the window keeps its silhouette. */
  .activity-axis { position:relative; background:rgb(255 255 255 / 3%); overflow:clip; overflow-clip-margin:6px; }
  .activity-mark { position:absolute; height:17px; background:var(--ev-fill); color:var(--ev-ink); border-radius:2px; overflow:hidden; font-size:10px; white-space:nowrap; text-align:center; }
  .activity-mark.bounded { background:color-mix(in srgb, var(--ev) 12%, transparent); box-shadow:inset 0 -2px color-mix(in srgb, var(--ev) 55%, transparent); color:var(--color-text-primary); }
  .activity-mark.active:not(.bounded):not(.point) { background:var(--ev-fill-on); color:var(--ev-ink-on); }
  .activity-mark:not(.point).previewed, .activity-mark:not(.point):hover { outline:1px solid rgb(255 255 255 / 60%); outline-offset:-1px; }
  .activity-mark:not(.point).selected { outline:2px solid white; outline-offset:-1px; }
  .activity-mark:not(.point) { display:flex; align-items:center; justify-content:center; }
  .activity-mark span { padding:0 4px; min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .activity-mark :global(svg) { flex:none; margin-left:3px; }
  .beside :global(svg) { flex:none; }
  .activity-mark.failed { background:color-mix(in srgb, var(--color-error) 40%, var(--color-surface-3)); opacity:1; color:var(--color-text-primary); }
  .activity-mark.failed.active { color:var(--color-text-primary); }
  /* An instant is a diamond in every state (#344 Dec 28): default, hover,
     focus, current and selected only change the diamond itself (brighter,
     outlined, larger), never add a filled or outlined rectangle around the
     invisible hit target. */
  /* The glyph is drawn outside the hit target's box (overflow visible), so
     no state can clip the diamond (#344 Dec 29: the selected one was cut). */
  .activity-mark.point, .activity-mark.point.active, .activity-mark.point.selected, .activity-mark.point:hover, .activity-mark.point.previewed { background:none; opacity:1; border-radius:0; outline:none; box-shadow:none; overflow:visible; }
  .activity-mark.point:focus-visible { outline:none; }
  .activity-mark.point::before { content:''; position:absolute; left:calc(50% - 3.5px); top:calc(50% - 3.5px); width:7px; height:7px; transform:rotate(45deg); background:var(--ev); transition:box-shadow var(--duration-chrome) var(--ease-chrome); }
  .activity-mark.point.active::before { background:color-mix(in srgb, var(--ev) 70%, white); }
  .activity-mark.point:hover::before, .activity-mark.point.previewed::before { box-shadow:0 0 0 1px rgb(255 255 255 / 70%); }
  .activity-mark.point:focus-visible::before { box-shadow:0 0 0 2px var(--color-accent); }
  .activity-mark.point.selected::before { background:color-mix(in srgb, var(--ev) 55%, white); box-shadow:0 0 0 1.5px white; }
  /* A failed instant is a warning triangle, not only a differently colored diamond. */
  .activity-mark.point.failed::before { left:calc(50% - 4.5px); top:calc(50% - 4px); width:9px; height:8px; transform:none; clip-path:polygon(50% 0, 100% 100%, 0 100%); background:var(--color-error); }
  /* A cluster with a failure keeps the shared cluster shape, ringed in red. */
  .activity-mark.cluster.failed { --ev: var(--color-error); }
  /* Flex keeps an icon and its text on one line: the host's reset makes svg a block. */
  .beside { position:absolute; height:17px; display:flex; align-items:center; gap:3px; font-size:10px; white-space:nowrap; color:var(--color-text-secondary); pointer-events:none; }
  .beside span { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .beside.end { justify-content:flex-end; }
  /* A bar narrower than a target: drawn at its true width, with an invisible
     hit area around it that does not widen what is drawn. */
  .activity-mark.sliver { overflow:visible; min-width:1px; }
  .activity-mark.sliver::after { content:''; position:absolute; top:0; bottom:0; left:-3px; right:-3px; }
  .beside.failed { color:var(--color-error); }
  .activity-playhead { position:absolute; width:1px; height:100%; background:white; pointer-events:none; }
</style>
