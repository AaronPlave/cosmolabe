<script lang="ts">
  /**
   * The one navigator footer layout (#344 Jan 1, second review): the shell
   * that both the focused navigator (`TimelineNavigator`) and its empty state
   * (`TimelineNavigatorEmpty`) render into, so the two can never diverge.
   * One line on a desktop, the same minimum height either way, and the track
   * and record selectors sized to their contents within a responsive
   * allowance. Its styles are scoped here, not left to global CSS.
   */
  import type { Snippet } from 'svelte';
  let { compact = false, children }: { compact?: boolean; children: Snippet } = $props();
</script>

<div class="navigator" class:compact role="toolbar" aria-label="Timeline navigator" data-tl-no-axis>
  {@render children()}
</div>

<style>
  .navigator { display: flex; flex-wrap: nowrap; align-items: center; gap: 3px; min-width: 0; min-height: 36px; padding: 3px 6px; font-size: var(--text-label); }
  .navigator :global(.nav-track) { flex: 0 1 auto; width: auto; min-width: 0; max-width: min(360px, 32%); }
  .navigator :global(.nav-record) { flex: 1 1 240px; max-width: 520px; min-width: 0; justify-content: flex-start; }
  .navigator.compact :global(.nav-record) { flex-basis: 120px; }
  @media (max-width: 719px) {
    .navigator { flex-wrap: wrap; }
    .navigator.compact :global(.nav-track) { max-width: 110px; }
  }
</style>
