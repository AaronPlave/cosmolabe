<script lang="ts">
  /**
   * One plugin timeline track (`ui.timelineTracks`) as a lane: the track's
   * intervals as bars on the shared axis. Same row grammar as `EventLane` —
   * label gutter, plot, readout rail — so a mission plugin's spans read like
   * any other lane. Observation marks select their record; hover, ghost and
   * playhead belong to the dock's one interaction surface.
   */
  import type { ResolvedTrack } from '../../lib/plugin-tracks';
  import { intervalsAt, observationTrackMarks, sameExposure } from '../../lib/plugin-tracks';
  import { vs, previewObservationSelection, inspectObservationInterval } from '../../lib/viewer-state.svelte';
  import { timeline, ghostEt, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import { observationUtc } from '../../lib/observation-control.svelte';
  import { autoObservationFocus, jumpToAutoObservation } from '../../lib/observation-auto.svelte';
  import { AUTOMATIC_TRACK, unsearched } from '../../lib/observation-auto-track';
  import PlotCursor from './PlotCursor.svelte';

  interface Props {
    resolved: ResolvedTrack;
    wide: boolean;
  }

  let { resolved, wide }: Props = $props();

  const H = $derived(wide ? 24 : TL_HEAD_PX + 24);
  const rowId = $derived(`plugin:${resolved.track.id}`);

  const bars = $derived(observationTrackMarks(resolved, vs.scrubMin, vs.scrubMax, vs.selectedObservation));
  const preview = $derived(vs.observationPreview ?? vs.observationHover?.observation ?? null);

  const automatic = $derived(resolved.track.id === AUTOMATIC_TRACK);
  /** Where the archive has not been searched, so that an empty stretch is not taken for no observations. */
  const gaps = $derived(resolved.coverage ? unsearched(resolved.coverage.searched, vs.scrubMin, vs.scrubMax) : []);
  const place = (part: { startEt: number; endEt: number }) => {
    const at = (et: number) => 100 * (Math.min(vs.scrubMax, Math.max(vs.scrubMin, et)) - vs.scrubMin) / (vs.scrubMax - vs.scrubMin);
    return `left: ${at(part.startEt)}%; width: ${at(part.endEt) - at(part.startEt)}%`;
  };

  const inspected = $derived(ghostEt());
  const readout = $derived.by((): { text: string; title?: string; value: boolean } => {
    const selected = resolved.intervals.find(iv => sameExposure(iv.observation, vs.selectedObservation));
    if (selected && inspected == null) return { text: observationUtc(selected.observation?.exposure?.et ?? selected.startEt), value: true };
    const here = intervalsAt(resolved.intervals, inspected ?? vs.et);
    if (here.length === 1) return { text: here[0]!.observation?.exposure ? 'Exposure'
      : here[0]!.observation?.campaign ? 'Campaign span' : (automatic && here[0]!.recordId) || (here[0]!.label ?? 'Active'), title: here[0]!.label, value: true };
    if (here.length > 1) return { text: `${here.length} in window`, value: true };
    const n = resolved.intervals.length;
    if (resolved.coverage) {
      return { text: `${n} found${resolved.coverage.capped.length ? ', more exist' : gaps.length ? ', part searched' : ''}`, value: false };
    }
    return { text: `${n} ${n === 1 ? 'interval' : 'intervals'}`, value: false };
  });
</script>

<div
  class="tl-row plugin-lane"
  class:stacked={!wide}
  class:inspected={timeline.hoverRow === rowId}
  data-tl-row={rowId}
  data-tl-no-axis={!wide || undefined}
  style="height: {H}px"
>
  <div data-tl-no-axis class="tl-label">
    <span class="tl-label-main" title={resolved.track.label}>
      <span class="tl-primary">{resolved.track.label}</span>
    </span>
  </div>

  <div class="tl-plot lane-plot" data-tl-plot role="group" aria-label="{resolved.track.label} intervals">
    {#each gaps as gap (gap.startEt)}<span class="lane-gap" style={place(gap)} title="Not searched"></span>{/each}
    {#each resolved.coverage?.capped ?? [] as part (part.startEt)}<span class="lane-capped" style={place(part)} title="More observations exist here than are listed"></span>{/each}
    {#each bars as bar (bar.interval.recordId ?? bar.id)}
      {@const selected = sameExposure(bar.interval.observation, vs.selectedObservation) ||
        (!!bar.interval.observation && !bar.interval.observation.exposure && (bar.interval.observation.campaign ? bar.interval.observation.campaign === vs.selectedObservation?.campaign
          : bar.interval.observation.name === vs.selectedObservation?.name)) ||
        (automatic && (bar.interval.recordId === autoObservationFocus() || bar.interval.recordId === vs.selectedObservation?.exposure?.recordId))}
      <!-- Constants of their own: the clock moves every frame, and a mark is redone only when it becomes active or stops. -->
      {@const active = vs.et >= bar.interval.startEt && vs.et <= bar.interval.endEt}
      {@const title = bar.interval.observation ? undefined : automatic
        ? `Jump to ${observationUtc(bar.interval.epochEt ?? bar.interval.startEt)}\n${bar.interval.label} · ${bar.interval.detail}` : bar.interval.label ?? resolved.track.label}
      <button
        type="button"
        class="lane-bar"
        class:selected
        class:previewed={timeline.previewEventId === bar.id || sameExposure(bar.interval.observation, preview)}
        class:campaign={bar.interval.observation?.campaign && !bar.interval.observation.exposure}
        class:instant={bar.interval.startEt === bar.interval.endEt}
        aria-pressed={bar.interval.observation || automatic ? selected : undefined}
        class:active
        style="left: {bar.fraction * 100}%; width: {Math.max(0, bar.endFraction - bar.fraction) * 100}%; --bar: {bar.interval.color ?? resolved.track.color}"
        {title}
        aria-label={automatic ? `Jump to ${bar.interval.label}` : bar.interval.label ?? resolved.track.label}
        data-tl-event-mark
        onclick={() => { if (!automatic || !jumpToAutoObservation(bar.interval.recordId!)) inspectObservationInterval(bar.interval); }}
        onfocus={() => previewObservationSelection(bar.interval.observation ?? null)}
        onblur={() => previewObservationSelection(null)}
      ></button>
    {/each}
    {#if !wide}<PlotCursor />{/if}
  </div>

  <div data-tl-no-axis class="tl-readout">
    {#if readout.value}
      <span class="tl-num" class:preview={inspected != null} title={readout.title}>{readout.text}</span>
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
  .lane-gap, .lane-capped {
    position: absolute;
    inset-block: 0;
  }
  .lane-gap {
    background: repeating-linear-gradient(135deg, transparent 0 4px, color-mix(in srgb, var(--color-text-secondary) 16%, transparent) 4px 5px);
  }
  .lane-capped {
    border-bottom: 2px dotted var(--color-text-secondary);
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
  /* The rail aligns to its end, so a name too long for it would lose its start. */
  .tl-readout > span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
