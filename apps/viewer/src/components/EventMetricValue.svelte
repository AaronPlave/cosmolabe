<script lang="ts">
  /**
   * A metric's value as the event panels show it. A metric measured at an
   * instant of its own (the extreme angle inside a window) is also a seek
   * target: the value itself is the control, so nothing is added to the panel,
   * and it works from the keyboard like the panel's other time links. It sits
   * inside clickable rows, so it stops its own click from selecting the row.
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

  function seek(e: Event) {
    e.stopPropagation();
    seekToMetric(event, metric);
  }
</script>

{#if title}
  <span
    class="ctrl-link {className}"
    role="button"
    tabindex="0"
    {title}
    aria-label="{title}: {formatMetric(metric)}"
    onclick={seek}
    onkeydown={(key) => {
      if (key.key === 'Enter' || key.key === ' ') {
        key.preventDefault();
        seek(key);
      }
    }}
  >{formatMetric(metric)}</span>
{:else}
  <span class={className}>{formatMetric(metric)}</span>
{/if}
