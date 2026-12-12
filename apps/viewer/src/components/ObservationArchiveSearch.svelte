<script lang="ts">
  import { onDestroy } from 'svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import type { ArchiveObservation } from '@cosmolabe/interop';
  import type { ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
  import {
    ARCHIVE_LOAD_LIMIT, ARCHIVE_PAGE_SIZE, materializeArchiveRecord, validateArchiveQuery, type ArchiveDetails,
  } from '../lib/observation-archives';
  import { loadedObservations, observationControl } from '../lib/observation-control.svelte';
  import { getRenderer, vs } from '../lib/viewer-state.svelte';

  let { active, providers, onLoaded }: { active: boolean; providers: readonly ObservationArchiveProvider[]; onLoaded: () => void } = $props();
  let useRegion = $state(false);
  let spatialMatch = $state<'overlap' | 'inside'>('overlap');
  let providerId = $state('');
  const provider = $derived(providers.find(p => p.id === providerId) ?? providers[0]!);
  const regionEnabled = $derived(provider.needsRegion || (provider.supportsRegionBounds && useRegion));
  let target = $derived(provider.defaults.target);
  let start = $derived(provider.defaults.start ?? '');
  let end = $derived(provider.defaults.end ?? '');
  let product = $state('');
  let detector = $derived(provider.defaults.detector ?? '');
  let west = $derived(provider.defaults.region?.west);
  let east = $derived(provider.defaults.region?.east);
  let south = $derived(provider.defaults.region?.south);
  let north = $derived(provider.defaults.region?.north);
  let query = $state<ObservationArchiveQuery | null>(null);
  let page = $state.raw<Awaited<ReturnType<ObservationArchiveProvider['search']>> | null>(null);
  let selected = $state.raw<ArchiveObservation | null>(null);
  let details = $state.raw<ArchiveDetails | null>(null);
  let status = $state('');
  let error = $state('');
  let busy = $state(false);
  let sortResolution = $state(false);
  let resolution = $state<number>();
  const angles = ['incidenceDeg', 'emissionDeg', 'phaseDeg'] as const;
  const labels = { incidenceDeg: 'Incidence', emissionDeg: 'Emission', phaseDeg: 'Phase' };
  let ranges = $state<Partial<Record<typeof angles[number], { min?: number; max?: number }>>>({});
  let advanced = $state(false);
  let pending: AbortController | null = null;
  const loaded = $derived.by(() => {
    void vs.observationRevision;
    return loadedObservations().filter(row => row.record.runtimeSource?.startsWith('archive:'));
  });
  const rows = $derived.by(() => {
    const records = page?.records.filter(r => {
      if (resolution !== undefined && (r.resolutionKm === undefined || r.resolutionKm * 1000 > resolution)) return false;
      return angles.every(key => {
        const range = ranges[key];
        if (!range || (range.min === undefined && range.max === undefined)) return true;
        const value = r.illumination?.[key];
        return value !== undefined && value >= (range.min ?? 0) && value <= (range.max ?? 180);
      });
    }) ?? [];
    return sortResolution
      ? [...records].sort((a, b) => (a.resolutionKm ?? Infinity) - (b.resolutionKm ?? Infinity))
      : records;
  });

  function cancel() {
    pending?.abort();
    pending = null;
    busy = false;
    status = '';
  }
  onDestroy(cancel);
  $effect(() => { if (!active) cancel(); });

  function reset() {
    cancel();
    ranges = {};
    useRegion = false;
    page = null; query = null; selected = null; details = null; error = ''; product = ''; resolution = undefined;
  }

  async function run(label: string, work: (signal: AbortSignal) => Promise<void>) {
    cancel();
    const request = new AbortController();
    pending = request;
    busy = true; status = label; error = '';
    try { await work(request.signal); }
    catch (e) { if (!request.signal.aborted) error = e instanceof Error ? e.message : String(e); }
    finally { if (pending === request) cancel(); }
  }

  function search(q: ObservationArchiveQuery) {
    const p = provider;
    void run('Searching archive…', async signal => {
      validateArchiveQuery(p, q);
      page = null; selected = null; details = null;
      query = q;
      const result = await p.search(q, signal);
      signal.throwIfAborted();
      page = { ...result, records: result.records.slice(0, ARCHIVE_PAGE_SIZE) };
    });
  }

  function inspect(record: ArchiveObservation) {
    selected = record;
    details = null;
    const p = provider;
    void run('Finding preview and products…', async signal => {
      const result = await p.inspect(record, signal);
      signal.throwIfAborted();
      details = result;
    });
  }

  function load(record: ArchiveObservation, productDetails: ArchiveDetails) {
    const p = provider;
    const renderer = getRenderer();
    if (!renderer) return;
    const source = `archive:${p.id}:${record.id}`;
    const current = loaded.find(row => row.record.runtimeSource === source);
    if (current) {
      observationControl.selectObservation(current.record.ref);
      onLoaded();
      return;
    }
    void run('Loading observation metadata…', async signal => {
      if (loaded.length >= ARCHIVE_LOAD_LIMIT) throw new Error(`Remove an archive record first (limit: ${ARCHIVE_LOAD_LIMIT}).`);
      const { observation, image } = await materializeArchiveRecord(p, record, productDetails, renderer, signal);
      signal.throwIfAborted();
      if (getRenderer() !== renderer) return;
      const imageId = observation.groups[0]?.recordId;
      const loaders = image && imageId ? new Map([[observation.name, new Map([[imageId, image]])]]) : undefined;
      const [name] = renderer.replaceObservationSource(source, [observation], loaders);
      const row = loadedObservations().find(row => row.record.ref.observation === name);
      if (row) observationControl.selectObservation(row.record.ref);
      onLoaded();
    });
  }
</script>

<form class="grid grid-cols-2 gap-1" onsubmit={event => {
  event.preventDefault();
  search({ target, start: start || undefined, end: end || undefined, product: product.trim() || undefined, detector: detector || undefined, offset: 0,
    spatialMatch, region: regionEnabled ? { west: west ?? NaN, east: east ?? NaN, south: south ?? NaN, north: north ?? NaN } : undefined });
}}>
  <label class="ui-meta">Archive
    <select class="field" bind:value={providerId} onchange={reset}>
      {#each providers as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
    </select>
  </label>
  <label class="ui-meta">Target
    <select class="field" bind:value={target}>
      {#each provider.targets as name (name)}<option value={name}>{name}</option>{/each}
    </select>
  </label>
  {#if provider.detectors?.length}
    <label class="ui-meta col-span-2">Detector
      <select class="field" bind:value={detector}>
        <option value="">All detectors</option>
        {#each provider.detectors as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    </label>
  {/if}
  <label class="ui-meta">From (UTC)<input class="field" type="datetime-local" step="1" bind:value={start} /></label>
  <label class="ui-meta">To (UTC)<input class="field" type="datetime-local" step="1" bind:value={end} /></label>
  {#if provider.supportsRegionBounds && !provider.needsRegion}
    <label class="ui-meta col-span-2 flex items-center gap-1">
      <input type="checkbox" bind:checked={useRegion} /> Overlap archive latitude and longitude bounds
    </label>
  {/if}
  {#if regionEnabled}
    <label class="ui-meta">West (°E)<input class="field" type="number" step="any" bind:value={west} /></label>
    <label class="ui-meta">East (°E)<input class="field" type="number" step="any" bind:value={east} /></label>
    <label class="ui-meta">South (°)<input class="field" type="number" step="any" bind:value={south} /></label>
    <label class="ui-meta">North (°)<input class="field" type="number" step="any" bind:value={north} /></label>
    {#if provider.needsRegion}
      <label class="ui-meta col-span-2">Archive footprint match
        <select class="field" bind:value={spatialMatch}><option value="overlap">Overlaps region</option><option value="inside">Fully inside region</option></select>
      </label>
    {/if}
  {/if}
  <label class="ui-meta col-span-2">Product ID<input class="field" placeholder="Optional exact archive ID" bind:value={product} /></label>
  <div class="col-span-2 flex gap-1">
    <Button size="sm" type="submit">Search archive</Button>
    {#if busy}<Button size="sm" variant="outline" onclick={cancel}>Cancel</Button>{/if}
  </div>
</form>
{#if status}<p class="ui-meta" role="status">{status}</p>{/if}
{#if error}<p class="ui-meta text-warning" role="status">{error}</p>{/if}
{#if page && query}
  <div class="grid grid-cols-2 gap-1">
    <label class="ui-meta">This page · resolution ≤ m/px
      <input class="field" type="number" min="0" step="any" bind:value={resolution} />
    </label>
    <label class="ui-meta">Sort this page
      <select class="field" bind:value={sortResolution}><option value={false}>Archive order</option><option value={true}>Finest resolution</option></select>
    </label>
  </div>
  {#if page.records.some(record => record.illumination)}
    <button class="ui-meta self-start underline" onclick={() => advanced = !advanced}>{advanced ? 'Hide illumination filters' : 'Illumination filters for this page'}</button>
    {#if advanced}
      <div class="grid grid-cols-2 gap-1">
        {#each angles.filter(key => page?.records.some(record => record.illumination?.[key] !== undefined)) as key (key)}
          <label class="ui-meta">{labels[key]} minimum (°)<input class="field" type="number" min="0" max="180" step="any" value={ranges[key]?.min}
            oninput={e => ranges[key] = { ...ranges[key], min: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber }} /></label>
          <label class="ui-meta">{labels[key]} maximum (°)<input class="field" type="number" min="0" max="180" step="any" value={ranges[key]?.max}
            oninput={e => ranges[key] = { ...ranges[key], max: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber }} /></label>
        {/each}
      </div>
    {/if}
  {/if}
  <p class="ui-meta" aria-live="polite">{rows.length} shown on this page{page.total === null ? ' · source total unavailable' : ` · ${page.total} archive results`}</p>
  {#if !rows.length}<p class="ui-meta">{page.records.length ? 'No records match the local filters.' : 'The archive returned no observations.'}</p>{/if}
  <ul class="results" aria-label="Archive results">
    {#each rows as record (record.id)}
      {@const thumbnail = page.thumbnails?.get(record.id)}
      <li><button class="result" aria-pressed={selected?.id === record.id} onclick={() => inspect(record)}>
        {#if thumbnail}<img class="size-9 rounded object-cover" loading="lazy" src={thumbnail} alt="" referrerpolicy="no-referrer" />{/if}
        <span class="grid">
          <span>{record.id}</span>
          <span class="ui-meta">{record.startTime} · {record.detector ?? record.instrument ?? 'Instrument unavailable'}</span>
        </span>
      </button></li>
    {/each}
  </ul>
  <div class="flex justify-between">
    <Button size="sm" variant="ghost" disabled={busy || query.offset === 0} onclick={() => search({ ...query!, offset: query!.offset - ARCHIVE_PAGE_SIZE })}>Previous</Button>
    <Button size="sm" variant="ghost" disabled={busy || !page.more} onclick={() => search({ ...query!, offset: query!.offset + ARCHIVE_PAGE_SIZE })}>Next</Button>
  </div>
{/if}
{#if selected && details}
  {@const record = selected}
  {@const info = details}
  <section class="flex flex-col gap-1 border-t border-border pt-2" aria-label="Archive observation details">
    <p class="ui-label">{record.id}</p>
    <p class="ui-meta">{record.target ?? 'Target unavailable'} · {record.startTime} {record.timeSystem}</p>
    <p class="ui-meta">{record.resolutionKm === undefined ? 'Resolution unavailable'
      : `${(record.resolutionKm * 1000).toPrecision(3)} m/px (${provider.id === 'opus' ? 'body center' : 'archive metadata'})`}</p>
    {#if info.previewUrl}
      <img class="max-h-44 self-center object-contain" src={info.previewUrl} alt={record.id} referrerpolicy="no-referrer"
        onerror={() => error = 'The archive preview image could not be loaded.'} />
    {:else}<p class="ui-meta">Archive preview unavailable.</p>{/if}
    {#if info.sourceUrl}<a class="ui-meta underline" href={info.sourceUrl} target="_blank" rel="noreferrer">Archive product</a>{/if}
    {#if info.calibratedUrl}<a class="ui-meta underline" href={info.calibratedUrl} target="_blank" rel="noreferrer">Calibrated science product (VICAR)</a>{/if}
    <p class="ui-meta">{record.footprint?.length ? 'Archive footprint on the reference surface.' :
      'No archive footprint. Camera coverage requires acquisition-time geometry.'}</p>
    <Button size="sm" variant="outline" disabled={busy} onclick={() => load(record, info)}>Load observation</Button>
  </section>
{/if}

<style>
  .field { display: block; width: 100%; min-width: 0; color: var(--color-text-primary); background: var(--color-surface-2); border: 1px solid var(--color-border); border-radius: 4px; padding: 3px 5px; font-size: 12px; }
  .results { max-height: min(25cqh, 170px); overflow-y: auto; overscroll-behavior: contain; }
  .result { display: flex; align-items: center; gap: 6px; text-align: left; width: 100%; padding: 4px 6px; border-radius: 4px; font-size: 12px; }
  .result:hover, .result[aria-pressed='true'] { background: var(--color-surface-3); }
</style>
