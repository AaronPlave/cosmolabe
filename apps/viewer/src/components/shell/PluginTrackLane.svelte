<script lang="ts">
  /**
   * One plugin timeline track (`ui.timelineTracks`) as a lane: the track's
   * intervals as bars on the shared axis. Same row grammar as `EventLane` —
   * label gutter, plot, readout rail — so a mission plugin's spans read like
   * any other lane. A bar click chooses its record (#344 owner review):
   * focused track, selected record, clock at the record (an exposure's
   * acquisition epoch, an interval's start); hover, ghost and playhead
   * belong to the dock's one interaction surface.
   */
  import type { ResolvedTrack } from '../../lib/plugin-tracks';
  import { intervalsAt, observationTrackMarks, sameExposure } from '../../lib/plugin-tracks';
  import { vs, previewObservationSelection, selectObservationInterval } from '../../lib/viewer-state.svelte';
  import { timeline, ghostEt, focusTrack, toggleTrackFocus, selectTimelineInterval, publishRowHover, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import { untrack } from 'svelte';
  import { intervalRecordId } from '../../lib/timeline-track-adapters';
  import type { TimeInterval } from '@cosmolabe/three';
  import { observationUtc } from '../../lib/observation-control.svelte';
  import PlotCursor from './PlotCursor.svelte';
  import ClusterChoice from './ClusterChoice.svelte';
  import { aggregateSpans, clusterClick, clusterZoomWindow, clusterHint } from '../../lib/timeline-aggregate';
  import { setScrubberWindow, detachTimelineFollow, etToUtcString, MIN_WINDOW_SECONDS } from '../../lib/viewer-state.svelte';
  import TrackMenu from './TrackMenu.svelte';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';

  interface Props {
    resolved: ResolvedTrack;
    wide: boolean;
    /** The track's id in the timeline's track model. */
    trackId: string;
    /** A height set in the track manager, px; null keeps the lane's own. */
    height?: number | null;
    /** Selects the navigator record a bar stands for, as the dock maps
     *  marks to records (overview marks use the same mapping); false when
     *  no track lists it. */
    onChoose?: (interval: TimeInterval) => boolean;
    /** The track, for its actions menu. */
    track?: TrackDescriptor;
  }

  let { resolved, wide, trackId, height = null, onChoose, track }: Props = $props();
  let menu = $state<ReturnType<typeof TrackMenu>>();

  const H = $derived(height ?? (wide ? 24 : TL_HEAD_PX + 24));
  const focused = $derived(timeline.focusedTrack === trackId);
  const rowId = $derived(`plugin:${resolved.track.id}`);

  /** A bar click chooses the record the bar stands for — an exposure on
   *  the track that holds it, anything else (a campaign span, a swath, a
   *  plain interval) on this track — through the dock's one mark-to-record
   *  mapping. Without the dock (no record listed): select only. */
  function choose(interval: TimeInterval) {
    if (onChoose?.(interval)) return;
    if (interval.observation) selectObservationInterval(interval);
    selectTimelineInterval(trackId, intervalRecordId(interval));
  }
  const selectedInterval = $derived(timeline.selectedInterval?.trackId === trackId ? timeline.selectedInterval.recordId : null);

  const bars = $derived(observationTrackMarks(resolved, vs.scrubMin, vs.scrubMax, vs.selectedObservation));
  function isSelected(interval: TimeInterval) {
    return sameExposure(interval.observation, vs.selectedObservation) ||
      (!!interval.observation && !interval.observation.exposure && (interval.observation.campaign ? interval.observation.campaign === vs.selectedObservation?.campaign
        : interval.observation.name === vs.selectedObservation?.name)) ||
      (!interval.observation && selectedInterval === intervalRecordId(interval));
  }
  // Semantic zoom: marks the screen can't tell apart become one counted
  // cluster; the selected record always stays itself (#344 owner review).
  let plotWidth = $state(0);
  const marks = $derived(aggregateSpans(bars.map(bar => ({ item: bar, start: bar.fraction, end: bar.endFraction })),
    { widthPx: plotWidth || 1000, keep: bar => isSelected(bar.interval) }));
  // Hover snaps to what this lane draws (#344 Dec 27).
  $effect(() => {
    const row = rowId, width = vs.scrubMax - vs.scrubMin;
    const singles = marks.flatMap(m => m.kind === 'one' ? [{ id: m.item.id, fraction: m.item.fraction, endFraction: m.item.endFraction }] : []);
    const clusters = marks.flatMap(m => {
      if (m.kind === 'one') return [];
      const start = Math.min(...m.items.map(b => b.interval.startEt)), end = Math.max(...m.items.map(b => b.interval.endEt));
      return [{ id: `cluster:${row}:${m.items[0]!.id}:${m.items.length}`, fraction: m.boxStart, endFraction: m.boxEnd,
        count: m.items.length, noun: 'records', start, end, members: m.items.slice(0, 4).map(b => b.interval.label ?? b.interval.observation?.name ?? resolved.track.label),
        hint: clusterHint(start, end, width, MIN_WINDOW_SECONDS) }];
    });
    return untrack(() => publishRowHover(row, singles, clusters));
  });
  let clusterMenu = $state<ReturnType<typeof ClusterChoice>>();
  let clusterBars: typeof bars = [];
  /** Zoom onto a cluster while that separates it; else offer its members. */
  function openCluster(members: typeof bars, event: MouseEvent) {
    const start = Math.min(...members.map(b => b.interval.startEt));
    const end = Math.max(...members.map(b => b.interval.endEt));
    if (clusterClick(start, end, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS, event) === 'zoom') {
      detachTimelineFollow();
      const w = clusterZoomWindow(start, end);
      setScrubberWindow(w.start, w.end);
      focusTrack(trackId);
      return;
    }
    clusterBars = members;
    void clusterMenu?.open(event.currentTarget as HTMLElement, members.map(b => ({
      id: b.id, label: b.interval.label ?? resolved.track.label, detail: etToUtcString(b.interval.observation?.exposure?.et ?? b.interval.startEt),
    })));
  }
  const preview = $derived(vs.observationPreview ?? vs.observationHover?.observation ?? null);

  const inspected = $derived(ghostEt());
  const readout = $derived.by(() => {
    const selected = resolved.intervals.find(iv => sameExposure(iv.observation, vs.selectedObservation));
    if (selected && inspected == null) return { text: observationUtc(selected.observation?.exposure?.et ?? selected.startEt), value: true };
    const here = intervalsAt(resolved.intervals, inspected ?? vs.et);
    if (here.length === 1) return { text: here[0]!.observation?.exposure ? 'Exposure'
      : here[0]!.observation?.campaign ? 'Campaign span' : here[0]!.label ?? 'Active', value: true };
    if (here.length > 1) return { text: `${here.length} in window`, value: true };
    const n = resolved.intervals.length;
    return { text: `${n} ${n === 1 ? 'interval' : 'intervals'}`, value: false };
  });
</script>

<div
  class="tl-row plugin-lane"
  class:stacked={!wide}
  class:inspected={timeline.hoverRow === rowId}
  class:focused
  data-tl-row={rowId}
  data-tl-no-axis={!wide || undefined}
  style="height: {H}px"
>
  <div data-tl-no-axis class="tl-label">
    <button class="tl-label-main" onclick={() => toggleTrackFocus(trackId)} aria-pressed={focused}
      oncontextmenu={e => menu?.contextMenu(e)}
      title="{resolved.track.label} — {focused ? 'selected; click again to clear' : 'click to select this track'}">
      <span class="tl-primary">{resolved.track.label}</span>
    </button>
    {#if track}<span class="tl-label-controls"><TrackMenu bind:this={menu} {track} size={wide ? 11 : 13} /></span>{/if}
  </div>

  <div class="tl-plot lane-plot" data-tl-plot role="group" aria-label="{resolved.track.label} intervals" bind:clientWidth={plotWidth}>
    {#if resolved.failed}<span class="lane-failed">Couldn't load these records for this window</span>{/if}
    {#each marks as mark (mark.kind === 'one' ? mark.item.id : `cluster:${mark.items[0]!.id}:${mark.items.length}`)}
      {#if mark.kind === 'one'}
        {@const bar = mark.item}
        {@const selected = isSelected(bar.interval)}
        <button
          type="button"
          class="lane-bar"
          class:selected
          class:previewed={timeline.previewEventId === bar.id || sameExposure(bar.interval.observation, preview)}
          class:campaign={bar.interval.observation?.campaign && !bar.interval.observation.exposure}
          class:instant={bar.interval.startEt === bar.interval.endEt}
          aria-pressed={selected}
          class:active={vs.et >= bar.interval.startEt && vs.et <= bar.interval.endEt}
          style="left: {bar.fraction * 100}%; width: {Math.max(0, bar.endFraction - bar.fraction) * 100}%; --bar: {bar.interval.color ?? resolved.track.color}"
          aria-label={bar.interval.label ?? resolved.track.label}
          data-tl-event-mark
          onclick={() => choose(bar.interval)}
          onfocus={() => previewObservationSelection(bar.interval.observation ?? null)}
          onblur={() => previewObservationSelection(null)}
        ></button>
      {:else}
        {@const n = mark.items.length}
        {@const s0 = Math.min(...mark.items.map(b => b.interval.startEt))}
        {@const s1 = Math.max(...mark.items.map(b => b.interval.endEt))}
        {@const words = `${n} records · ${etToUtcString(s0)} – ${etToUtcString(s1)} · ${clusterHint(s0, s1, vs.scrubMax - vs.scrubMin, MIN_WINDOW_SECONDS)}`}
        <button
          type="button"
          class="lane-bar tl-cluster"
          class:density={mark.display === 'density'}
          class:active={mark.items.some(b => vs.et >= b.interval.startEt && vs.et <= b.interval.endEt)}
          style="left: {mark.boxStart * 100}%; width: {Math.max(0, mark.boxEnd - mark.boxStart) * 100}%; --bar: {resolved.track.color}"
          aria-label={`${resolved.track.label}: ${words}`}
          data-tl-event-mark
          onclick={e => openCluster(mark.items, e)}
        >{#if mark.display === 'capsule'}<span>{n}</span>{/if}</button>
      {/if}
    {/each}
    {#if !wide}<PlotCursor />{/if}
  </div>

  <ClusterChoice bind:this={clusterMenu} label={`${resolved.track.label} records`}
    onChoose={id => { const bar = clusterBars.find(b => b.id === id); if (bar) choose(bar.interval); }} />

  <div data-tl-no-axis class="tl-readout">
    {#if readout.value}
      <span class="tl-num" class:preview={inspected != null}>{readout.text}</span>
    {:else}
      <span class="tl-secondary">{readout.text}</span>
    {/if}
  </div>
</div>

<style>
  .lane-plot {
    margin-block: 3px;
    border-radius: 2px;
  }
  .lane-bar {
    position: absolute;
    top: 0;
    bottom: 0;
    min-width: 2px;
    padding: 0;
    border: 0;
    border-radius: 1px;
    background: var(--bar);
    opacity: 0.6;
    cursor: pointer;
  }
  .lane-bar.active {
    opacity: 0.95;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.45);
  }
  .lane-bar.instant {
    min-width: 5px;
  }
  .lane-bar.selected {
    z-index: 2;
    background: #ffe8a6;
    opacity: 1;
    box-shadow: 0 0 0 1px #ffe8a6;
  }
  .lane-bar.campaign {
    border-top: 1px solid var(--bar);
    border-inline: 1px solid var(--bar);
    background: transparent;
    box-shadow: none;
  }
  .lane-bar.campaign.selected {
    border-color: #ffe8a6;
  }
  .lane-bar:hover, .lane-bar.previewed {
    z-index: 1;
    opacity: 1;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.55);
  }
  .tl-label-main {
    min-width: 0;
  }
  .lane-failed { position: absolute; left: 6px; top: 50%; transform: translateY(-50%); color: var(--color-error); font-size: var(--text-metadata); pointer-events: none; white-space: nowrap; }
</style>
