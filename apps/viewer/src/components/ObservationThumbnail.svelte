<script lang="ts">
  import { Image } from 'lucide-svelte';

  let { url }: { url?: string | null } = $props();
</script>

<span class="thumb" aria-hidden="true">
  <Image size={15} />
  {#if url}
    <img loading="lazy" src={url} alt="" referrerpolicy="no-referrer"
      onerror={e => e.currentTarget.setAttribute('hidden', '')} />
  {/if}
</span>

<style>
  .thumb {
    position: relative;
    display: grid;
    place-items: center;
    flex: none;
    width: 36px;
    height: 36px;
    overflow: hidden;
    border-radius: 3px;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
  }
  img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
</style>
