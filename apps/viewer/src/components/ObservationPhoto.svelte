<script lang="ts">
  import { Image, RotateCw, X } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';

  let { url, label, inline = false, source }: { url: string; label: string; inline?: boolean; source?: string | null } = $props();
  let open = $state(false);
  let failed = $state(false);
  let rotation = $state(0);
  const link = $derived(source ?? (/^(https?:|blob:)/i.test(url) ? url : undefined));
</script>

{#snippet photograph()}
  <figure class="flex flex-col gap-1">
    <figcaption class="flex items-center gap-1">
      <span class="ui-body min-w-0 flex-1 truncate font-medium" title={label}>{inline ? 'Archived photograph' : label}</span>
      {#if !failed}
        <button class="rounded p-1 hover:bg-surface-3" aria-label="Rotate photo" title="Rotate photo"
          onclick={() => rotation = (rotation + 90) % 360}><RotateCw size={15} /></button>
        {#if rotation}
          <button class="ui-control px-1 hover:bg-surface-3" onclick={() => rotation = 0}>Reset</button>
        {/if}
      {/if}
      {#if !inline}
        <button class="rounded p-1 hover:bg-surface-3" aria-label="Close photo" title="Close photo" onclick={() => open = false}><X size={15} /></button>
      {/if}
    </figcaption>
    {#if failed}
      <p class="ui-helper text-warning" role="status">The recorded photo could not be loaded.</p>
    {:else}
      <div class="grid aspect-square max-h-[min(16rem,48vh)] place-items-center overflow-hidden rounded bg-surface-2">
        <img class="size-full min-h-0 object-contain" src={url} alt={label} referrerpolicy="no-referrer"
          style:transform={`rotate(${rotation}deg)`} onerror={() => failed = true} />
      </div>
    {/if}
    {#if link}
      <a class="ui-control self-start underline" href={link} target="_blank" rel="noreferrer">
        {source ? 'Open source product' : 'Open archived photograph'}
      </a>
    {/if}
  </figure>
{/snippet}

{#if inline}
  {@render photograph()}
{:else}
  <Popover.Root bind:open onOpenChange={showing => { if (showing) { failed = false; rotation = 0; } }}>
    <Popover.Trigger title="View recorded photo"
      class="ui-control flex items-center gap-1.5 rounded px-1.5 py-1 text-text-secondary hover:bg-surface-3 hover:text-text-primary">
      <Image size={15} />View photo
    </Popover.Trigger>
    <Popover.Content role="dialog" side="right" align="start" class="w-72 max-w-[calc(100cqw-24px)]" aria-label={`Photo of ${label}`}>
      {@render photograph()}
    </Popover.Content>
  </Popover.Root>
{/if}
