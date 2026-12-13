<script lang="ts">
  import Button from '$lib/components/ui/button/button.svelte';

  let { url, label }: { url: string; label: string } = $props();
  let open = $state(false);
  let failed = $state(false);
  let rotation = $state(0);
</script>

<div class="flex flex-wrap items-center gap-1">
  <Button size="sm" variant="outline" aria-expanded={open} onclick={() => { open = !open; failed = false; }}>
    {open ? 'Close photo' : 'View photo'}
  </Button>
  {#if open && !failed}
    <Button size="sm" variant="ghost" onclick={() => rotation = (rotation + 90) % 360}>Rotate photo</Button>
  {/if}
</div>
{#if open}
  {#if failed}
    <p class="ui-helper text-warning" role="status">The recorded photo could not be loaded.</p>
  {:else}
    <figure class="grid h-48 place-items-center overflow-hidden rounded bg-surface-2">
      <img class="max-h-48 max-w-48 object-contain" src={url} alt={label} referrerpolicy="no-referrer"
        style:transform={`rotate(${rotation}deg)`} onerror={() => failed = true} />
    </figure>
  {/if}
{/if}
