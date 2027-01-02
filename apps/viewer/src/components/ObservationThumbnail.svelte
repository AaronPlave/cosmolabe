<script module lang="ts">
  /** Images that have loaded, so that a row coming back shows its own at once. */
  const shown = new Set<string>();
</script>

<script lang="ts">
  import { Image, LoaderCircle } from 'lucide-svelte';
  import type { ObservationArchiveProvider } from '../embed-api';
  import { resolveObservationPhoto, resolvedObservationPhoto } from '../lib/observation-photos';

  let { url, photo, productId }: {
    url?: string | null;
    photo?: ObservationArchiveProvider['photo'];
    productId?: string | null;
  } = $props();
  let element = $state<HTMLSpanElement>();
  let found = $state<string>();
  let status = $state<'loading' | 'unavailable' | 'failed' | 'ready'>('unavailable');
  // Deriveds pass on only a different value. A parent that hands over the same product in a new object,
  // as a list rebuilt on a timer does, must not start the thumbnail again.
  const given = $derived(url ?? undefined);
  const provider = $derived(photo);
  const id = $derived(productId);
  const source = $derived(given ?? found);
  $effect(() => {
    const known = !given && provider && id ? resolvedObservationPhoto(provider, id, 'thumbnail') : undefined;
    found = known?.url;
    const now = given ?? known?.url;
    status = !now ? 'unavailable' : shown.has(now) ? 'ready' : 'loading';
    if (given || known || !provider || !id || !element) return;
    const from = provider;
    const product = id;
    const request = new AbortController();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      status = 'loading';
      void resolveObservationPhoto(from, product, 'thumbnail', request.signal).then(result => {
        if (request.signal.aborted) return;
        found = result;
        if (!result) status = 'unavailable';
      }).catch(() => { if (!request.signal.aborted) status = 'failed'; });
    });
    observer.observe(element);
    return () => { observer.disconnect(); request.abort(); };
  });
</script>

<span bind:this={element} class="thumb" aria-hidden="true" data-thumbnail={status}
  title={status === 'ready' ? undefined : status === 'loading' ? 'Loading thumbnail' : status === 'failed' ? 'Thumbnail failed' : 'Thumbnail unavailable'}>
  {#if status === 'loading'}<LoaderCircle size={15} />{:else}<Image size={15} />{/if}
  {#if source}
    {#key source}
      <img loading="lazy" src={source} alt="" referrerpolicy="no-referrer"
        onload={() => { shown.add(source); status = 'ready'; }} onerror={e => { status = 'failed'; e.currentTarget.setAttribute('hidden', ''); }} />
    {/key}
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
