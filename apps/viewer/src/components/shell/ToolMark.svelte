<script lang="ts">
  /** A dot for a tool that is showing, a ring for one put away. The words beside it say the same. */
  import type { ToolState } from '../../lib/shell.svelte';

  let { state, size = 6 }: { state: ToolState; size?: number } = $props();
</script>

{#if state !== 'closed'}
  <span class="mark" class:ring={state === 'minimized'} style="width: {size}px; height: {size}px" data-mark={state} aria-hidden="true"></span>
{/if}

<style>
  .mark {
    display: inline-block;
    box-sizing: border-box;
    flex-shrink: 0;
    border: 1px solid var(--color-chrome-active);
    border-radius: 50%;
    background: var(--color-chrome-active);
  }
  .mark.ring { background: none; }
</style>
