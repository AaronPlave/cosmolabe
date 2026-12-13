<script lang="ts">
  import { RotateCw } from 'lucide-svelte';
  import Button from '$lib/components/ui/button/button.svelte';

  let { url, label, source }: { url: string; label: string; source?: string | null } = $props();
  let failed = $state(false);
  let rotation = $state(0);
  let frame = $state<HTMLDivElement>();
  let width = $state(0);
  let height = $state(0);
  const sideways = $derived(rotation % 180 !== 0);
  const link = $derived(source ?? (/^(https?:|blob:)/i.test(url) ? url : undefined));

  $effect(() => {
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width;
      height = entry.contentRect.height;
    });
    observer.observe(frame);
    return () => observer.disconnect();
  });
</script>

<figure class="flex min-w-0 flex-col gap-2">
  <figcaption class="flex items-center gap-1">
    <span class="ui-body min-w-0 flex-1 font-medium">Archived photograph</span>
    <Button size="icon-sm" variant="ghost" aria-label="Rotate photo" title="Rotate photo" disabled={failed}
      onclick={() => rotation = (rotation + 90) % 360}><RotateCw size={15} /></Button>
    <Button size="sm" variant="ghost" disabled={failed || rotation === 0} onclick={() => rotation = 0}>Reset</Button>
  </figcaption>
  {#if failed}
    <p class="ui-helper text-warning" role="status">The recorded photo could not be loaded.</p>
  {:else}
    <div bind:this={frame} class="photo-frame">
      <img src={url} alt={label} referrerpolicy="no-referrer"
        style:width={sideways ? `${height}px` : '100%'} style:height={sideways ? `${width}px` : '100%'}
        style:transform={`translate(-50%, -50%) rotate(${rotation}deg)`} onerror={() => failed = true} />
    </div>
  {/if}
  {#if link}
    <a class="ui-control self-start underline" href={link} target="_blank" rel="noreferrer">
      {source ? 'Open source product' : 'Open archived photograph'}
    </a>
  {/if}
</figure>

<style>
  figure { container-type: inline-size; }
  .photo-frame {
    position: relative;
    height: clamp(10rem, 42vh, 34rem);
    height: min(66vh, max(10rem, 85cqi));
    background: var(--color-surface-2);
    border-radius: var(--radius-sm);
  }
  img { position: absolute; top: 50%; left: 50%; max-width: none; object-fit: contain; }
</style>
