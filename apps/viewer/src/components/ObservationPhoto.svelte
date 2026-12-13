<script lang="ts">
  import { Image, RotateCw, X } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';

  let { url, label, iconOnly = false, source }: { url: string; label: string; iconOnly?: boolean; source?: string | null } = $props();
  let open = $state(false);
  let failed = $state(false);
  let rotation = $state(0);
</script>

<Popover.Root bind:open onOpenChange={showing => { if (showing) { failed = false; rotation = 0; } }}>
  <Popover.Trigger aria-label={iconOnly ? `View photo of ${label}` : 'View photo'} title="View photo"
    class={iconOnly
      ? 'grid size-8 shrink-0 place-items-center rounded text-text-secondary hover:bg-surface-3 hover:text-text-primary'
      : 'ui-control flex items-center gap-1.5 rounded px-1.5 py-1 text-text-secondary hover:bg-surface-3 hover:text-text-primary'}>
    <Image size={15} />
    {#if !iconOnly}View photo{/if}
  </Popover.Trigger>
  <Popover.Content role="dialog" side="right" align="start" class="w-72 max-w-[calc(100cqw-24px)]" aria-label={`Photo of ${label}`}>
    <div class="flex items-center gap-1">
      <span class="ui-body min-w-0 flex-1 truncate" title={label}>{label}</span>
      {#if !failed}
        <button class="rounded p-1 hover:bg-surface-3" aria-label="Rotate photo" title="Rotate photo"
          onclick={() => rotation = (rotation + 90) % 360}><RotateCw size={15} /></button>
        {#if rotation}
          <button class="ui-control px-1 hover:bg-surface-3" onclick={() => rotation = 0}>Reset</button>
        {/if}
      {/if}
      <button class="rounded p-1 hover:bg-surface-3" aria-label="Close photo" title="Close photo" onclick={() => open = false}><X size={15} /></button>
    </div>
    {#if failed}
      <p class="ui-helper text-warning" role="status">The recorded photo could not be loaded.</p>
    {:else}
      <figure class="grid aspect-square max-h-[min(16rem,48vh)] place-items-center overflow-hidden rounded bg-surface-2">
        <img class="size-full min-h-0 object-contain" src={url} alt={label} referrerpolicy="no-referrer"
          style:transform={`rotate(${rotation}deg)`} onerror={() => failed = true} />
      </figure>
    {/if}
    {#if source}<a class="ui-control self-start underline" href={source} target="_blank" rel="noreferrer">Open source product</a>{/if}
  </Popover.Content>
</Popover.Root>
