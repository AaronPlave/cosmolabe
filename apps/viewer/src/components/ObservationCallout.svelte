<script lang="ts">
  import { etToUtcString, vs } from '../lib/viewer-state.svelte';
  const hit = $derived(vs.observationHover);
  let width = $state(0);
  let height = $state(0);
</script>

{#if hit}
  {@const { observation, x, y } = hit}
  <div class="pointer-events-none absolute z-10 rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-primary shadow"
    role="tooltip" bind:clientWidth={width} bind:clientHeight={height}
    style:left={`clamp(4px, ${x + 12}px, calc(100% - ${width + 4}px))`}
    style:top={`clamp(4px, ${y + 14}px, calc(100% - ${height + 4}px))`}>
    <div>{observation.sensor ?? 'Observation'} · {observation.target}</div>
    {#if observation.exposure}
      <div class="ui-meta">{etToUtcString(observation.exposure.et, true)}</div>
      {#if observation.exposure.recordId}<div class="ui-meta">{observation.exposure.recordId}</div>{/if}
    {/if}
  </div>
{/if}
