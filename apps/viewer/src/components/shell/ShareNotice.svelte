<script lang="ts">
  /** What became of Copy view link, wherever it was pressed. */
  import { share, dismissShareNotice } from '../../lib/share-link.svelte';
</script>

{#if share.status}
  <div data-scene-occluder class="shell-surface fixed left-1/2 top-3 z-40 flex max-w-[calc(100cqw-2rem)] -translate-x-1/2 items-start gap-3 rounded-md border px-3 py-2 text-[12px] text-text-secondary backdrop-blur-md" role={share.error ? 'alert' : 'status'}>
    <span class="min-w-0 break-words">{share.status}</span>
    <button aria-label="Dismiss link message" class="text-text-muted hover:text-text-primary" onclick={dismissShareNotice}>&times;</button>
  </div>
{/if}
