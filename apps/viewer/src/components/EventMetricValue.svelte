<script lang="ts">
  /**
   * A metric's value as the event panels show it. A metric measured at an
   * instant of its own (the extreme angle inside a window) is also a seek
   * target: the value itself is the control, a native button, so nothing is
   * added to the panel and click, Enter and Space all seek. It must never sit
   * inside another control: a result card places it beside its selection
   * button, not in it.
   */
  import type { EventMetric, GeometryEvent } from '@cosmolabe/core';
  import { seekToMetric } from '../lib/event-finder.svelte';
  import { formatMetric, metricSeekTitle } from '../lib/event-query';

  interface Props {
    event: GeometryEvent;
    metric: EventMetric;
    class?: string;
  }

  let { event, metric, class: className = 'ui-readout' }: Props = $props();
  const title = $derived(metricSeekTitle(metric));
</script>

{#if title}
  <button
    type="button"
    class="metric-seek {className}"
    {title}
    aria-label="{title}: {formatMetric(metric)}"
    onclick={() => seekToMetric(event, metric)}
  >{formatMetric(metric)}</button>
{:else}
  <span class={className}>{formatMetric(metric)}</span>
{/if}

<style>
  /* Zero specificity: the panel's own readout styles decide how it looks;
     this only takes away the browser's button chrome. */
  :where(.metric-seek) {
    appearance: none;
    margin: 0;
    padding: 0;
    border: none;
    background: none;
    font: inherit;
    color: inherit;
    text-align: inherit;
    cursor: pointer;
    text-decoration: underline dotted transparent;
    text-underline-offset: 2px;
  }
  :where(.metric-seek):hover {
    color: var(--color-text-primary);
    text-decoration-color: currentColor;
  }
</style>
