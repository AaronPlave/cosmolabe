<script lang="ts">
  /**
   * The selected event, wherever it was selected — a timeline mark, a lane,
   * the scene, the Event Finder — and whether or not the Event Finder is
   * open. Selection is global state, so its detail is too.
   *
   * Compact by default: what the event is, its key metric and its time. The
   * rest (roles, state, other measurements) is one click away, from the same
   * `EventDetails` the Event Finder uses. It is the persistent counterpart of
   * the timeline's hover callout, which stays transient and brief.
   *
   * Positioned by the dock over the event's place on the track, in a
   * page-level layer (fixed, viewport coordinates), clamped by its measured
   * width.
   */
  import { getActivity, seekActivity } from '../../lib/activity-control';
  import type { GeometryEvent } from '@cosmolabe/core';
  import { eventDuration, eventEnd, eventStart, focusForEvent, isIntervalEvent } from '@cosmolabe/core';
  import { etToUtcString, flyToBody, hasBody, applyViewpoint } from '../../lib/viewer-state.svelte';
  import { clearSelection, openConfiguredQuery, selectEvent } from '../../lib/event-finder.svelte';
  import { configuredItem } from '../../lib/analysis.svelte';
  import { eventCalloutTitle, formatSeconds, headlineMetric } from '../../lib/event-query';
  import { openTool } from '../../lib/shell.svelte';
  import { ChevronDown, ChevronUp, X } from 'lucide-svelte';
  import EventDetails from '../EventDetails.svelte';
  import EventMetricValue from '../EventMetricValue.svelte';
  import { layerRoot, workspaceSize } from '../../lib/workspace.svelte';

  interface Props {
    event: GeometryEvent;
    /** Viewport x to centre on: the event's place on the track. */
    x: number;
    /** Distance from the viewport's bottom edge to sit above, px. */
    bottom: number;
  }

  let { event, x, bottom }: Props = $props();

  let open = $state(false);
  let width = $state(0);

  const activity = $derived(event.kind === 'mission-activity' ? getActivity(event.id) : undefined);
  const title = $derived(eventCalloutTitle(event));
  const headline = $derived(headlineMetric(event));
  const search = $derived(configuredItem(event.queryId)?.label);
  // Selecting the event already selected its primary body without moving the
  // camera; going there is a separate, explicit navigation.
  const primary = $derived.by(() => {
    const name = focusForEvent(event).primary;
    return name && hasBody(name) ? name : null;
  });
  const utc = (et: number) => etToUtcString(et);
  const bare = (et: number) => etToUtcString(et).replace(' UTC', '');
  const left = $derived.by(() => {
    const half = (width || 280) / 2;
    return Math.max(half + 8, Math.min(workspaceSize().width - half - 8, x));
  });

  function edit() {
    openConfiguredQuery(event.queryId);
    openTool('events');
  }

  function portal(node: HTMLElement) {
    layerRoot().appendChild(node);
    return { destroy: () => node.remove() };
  }
</script>

<div
  use:portal
  class="inspector"
  style="left: {left}px; bottom: {bottom}px"
  bind:clientWidth={width}
  role="region"
  aria-label="Selected event"
  data-scene-occluder
>
  <div class="head">
    <span class="glyph" data-ev-kind={event.kind} data-ev-state={event.state}></span>
    <span class="title">{title}</span>
    <button class="icon" onclick={clearSelection} aria-label="Clear selection" title="Clear selection (Esc)">
      <X size={13} />
    </button>
  </div>
  {#if headline}
    <div class="metric"><span class="ui-label">{headline.label}</span><EventMetricValue {event} metric={headline} class="value" /></div>
  {/if}
  <!-- Time as structure, not one wrapping run: the span, then (collapsed)
       its duration on a line of its own. Expanded, the details carry the
       duration, so it is not repeated here. -->
  <div class="when">
    {#if isIntervalEvent(event)}
      <span class="stamp">{bare(eventStart(event))}</span>
      <span class="arrow">→</span>
      <button class="stamp end" onclick={() => activity ? seekActivity(activity.id, 'end') : selectEvent(event, 'end')} title="Go to the end">{utc(eventEnd(event))}</button>
    {:else}
      <span class="stamp">{utc(eventStart(event))}</span>
    {/if}
  </div>
  {#if isIntervalEvent(event) && (!open || activity)}
    <div class="when">{activity?.provenance.timing === 'bounded' ? 'Actual duration unknown' : `${activity?.provenance.timing === 'estimated' ? 'Estimated duration' : 'Duration'} ${formatSeconds(eventDuration(event))}`}</div>
  {/if}
  {#if activity}<div class="when">{activity.provenance.timing === 'bounded' ? 'Reported dates · exact timing unknown' : activity.provenance.authority === 'authored' ? 'Authored activity' : activity.provenance.authority === 'estimated' ? 'Estimated activity' : activity.provenance.authority === 'inferred' ? 'Inferred activity' : 'Observed activity'}
    {#if /^https?:/.test(activity.provenance.source)} · <a class="link" href={activity.provenance.source} target="_blank" rel="noreferrer">Source</a>{/if}
  </div>{/if}
  {#if activity?.outcome?.status === 'failed'}<div class="when failed" role="status">Failed{activity.outcome.reason ? `: ${activity.outcome.reason}` : ''}</div>{/if}
  {#if open}
    <div class="details">
      {#if activity}
        <div class="technical">
          <p>{activity.provenance.limitations}</p>
          <p>{activity.provenance.authority} · {activity.provenance.timing} timing</p>
          <p>{activity.provenance.source} · version {activity.provenance.version}</p>
        </div>
      {:else}<EventDetails {event} showEnd={false} />{/if}
    </div>
  {/if}
  <div class="actions">
    <button class="link" onclick={() => open = !open} aria-expanded={open}>
      {#if open}<ChevronUp size={11} /> Less{:else}<ChevronDown size={11} /> Details{/if}
    </button>
    {#if search}
      <button class="link" onclick={edit} title={`Edit “${search}” in Event Finder`}>
        Edit search
      </button>
    {/if}
    {#if activity?.references?.viewpoint}
      {@const viewpoint = activity.references.viewpoint}
      <button class="link" onclick={() => applyViewpoint(viewpoint)} title="Go to the catalog viewpoint “{viewpoint}”: its time and camera" data-activity-viewpoint>
        View
      </button>
    {/if}
    {#if primary}
      <button class="link" onclick={() => flyToBody(primary)} title="Fly the camera to {primary}">
        Fly to {primary}
      </button>
    {/if}
  </div>
</div>

<style>
  .technical { max-height:160px; overflow:auto; overflow-wrap:anywhere; }
  .inspector {
    position: fixed;
    z-index: calc(var(--tl-z-callout) - 1);
    width: max-content;
    min-width: 220px;
    max-width: min(420px, calc(100cqw - 16px));
    padding: 7px 9px 5px;
    border: 1px solid var(--color-chrome-border);
    border-radius: 5px;
    background: var(--color-panel);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    font-family: var(--font-sans);
    transform: translateX(-50%);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .glyph {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    border-radius: 1px;
    background: var(--ev);
  }
  .title {
    flex: 1;
    min-width: 0;
    color: var(--color-text-primary);
    font-size: var(--text-section);
    font-weight: 560;
  }
  .icon {
    display: flex;
    margin: -3px -5px -3px 0;
    padding: 3px;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
  }
  .icon:hover {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  .metric {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-top: 3px;
  }
  /* Rendered by EventMetricValue, so reached through the metric row. */
  .metric :global(.value) {
    color: var(--color-text-primary);
    font-family: var(--font-mono);
    font-size: var(--text-readout);
    font-variant-numeric: tabular-nums;
  }
  .when.failed { color:var(--color-error); }
  .when {
    display: flex;
    flex-wrap: wrap;
    column-gap: 5px;
    margin-top: 1px;
    color: var(--color-text-secondary);
    font-family: var(--font-mono);
    font-size: var(--text-metadata);
    font-variant-numeric: tabular-nums;
  }
  /* Each timestamp stays whole; a narrow inspector breaks at the arrow. */
  .stamp {
    white-space: nowrap;
  }
  .end {
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .end:hover {
    color: var(--color-text-primary);
  }
  .arrow {
    color: var(--color-text-muted);
  }
  .details {
    margin-top: 5px;
    padding-top: 5px;
    border-top: 1px solid var(--color-border);
  }
  .actions {
    display: flex;
    justify-content: space-between;
    margin-top: 4px;
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 0;
    border: none;
    background: none;
    color: var(--color-text-muted);
    font-size: var(--text-metadata);
    cursor: pointer;
  }
  .link:hover {
    color: var(--color-text-primary);
  }
</style>
