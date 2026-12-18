<script lang="ts">
  /**
   * One plugin timeline track (`ui.timelineTracks`) as a lane: the track's
   * intervals as bars on the shared axis. Same row grammar as `EventLane` —
   * label gutter, plot, readout rail — so a mission plugin's spans read like
   * any other lane. A bar click selects its record and gives this track the
   * navigator's focus (#344) without moving the clock; hover, ghost and
   * playhead belong to the dock's one interaction surface.
   */
  import type { ResolvedTrack } from '../../lib/plugin-tracks';
  import { intervalsAt, observationTrackMarks, sameExposure } from '../../lib/plugin-tracks';
  import { vs, previewObservationSelection, selectObservationInterval } from '../../lib/viewer-state.svelte';
  import { timeline, ghostEt, focusTrack, selectTimelineInterval, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import { intervalRecordId } from '../../lib/timeline-track-adapters';
  import type { TimeInterval } from '@cosmolabe/three';
  import { observationUtc } from '../../lib/observation-control.svelte';
  import PlotCursor from './PlotCursor.svelte';

  interface Props {
    resolved: ResolvedTrack;
    wide: boolean;
    /** The track's id in the timeline's track model. */
    trackId: string;
    /** A height set in the track manager, px; null keeps the lane's own. */
    height?: number | null;
    /** The track that holds the exposure a bar stands for, if another does. */
    exposureTrack?: (interval: TimeInterval) => string | null;
  }

  let { resolved, wide, trackId, height = null, exposureTrack }: Props = $props();

  const H = $derived(height ?? (wide ? 24 : TL_HEAD_PX + 24));
  const focused = $derived(timeline.focusedTrack === trackId);
  const rowId = $derived(`plugin:${resolved.track.id}`);

  /** A bar click never moves the clock. An exposure selects its record and
   *  focuses the track that holds it; anything else (a campaign span, a
   *  swath, a plain interval) also becomes this track's navigator record. */
  function choose(interval: TimeInterval) {
    if (interval.observation) selectObservationInterval(interval);
    const owner = interval.observation?.exposure || interval.observationAlternatives?.some(o => o.exposure)
      ? exposureTrack?.(interval) : null;
    if (owner) focusTrack(owner);
    else selectTimelineInterval(trackId, intervalRecordId(interval));
  }
  const selectedInterval = $derived(timeline.selectedInterval?.trackId === trackId ? timeline.selectedInterval.recordId : null);

  const bars = $derived(observationTrackMarks(resolved, vs.scrubMin, vs.scrubMax, vs.selectedObservation));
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
    <button class="tl-label-main" onclick={() => focusTrack(trackId)} aria-pressed={focused}
      title="{resolved.track.label} — navigate this track">
      <span class="tl-primary">{resolved.track.label}</span>
    </button>
  </div>

  <div class="tl-plot lane-plot" data-tl-plot role="group" aria-label="{resolved.track.label} intervals">
    {#each bars as bar (bar.id)}
      {@const selected = sameExposure(bar.interval.observation, vs.selectedObservation) ||
        (!!bar.interval.observation && !bar.interval.observation.exposure && (bar.interval.observation.campaign ? bar.interval.observation.campaign === vs.selectedObservation?.campaign
          : bar.interval.observation.name === vs.selectedObservation?.name)) ||
        (!bar.interval.observation && selectedInterval === intervalRecordId(bar.interval))}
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
        title={bar.interval.observation ? undefined : bar.interval.label ?? resolved.track.label}
        aria-label={bar.interval.label ?? resolved.track.label}
        data-tl-event-mark
        onclick={() => choose(bar.interval)}
        onfocus={() => previewObservationSelection(bar.interval.observation ?? null)}
        onblur={() => previewObservationSelection(null)}
      ></button>
    {/each}
    {#if !wide}<PlotCursor />{/if}
  </div>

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
</style>
