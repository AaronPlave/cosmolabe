<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import ObservationPhoto from './ObservationPhoto.svelte';
  import { formatArchiveTime, formatObservationResolution } from '../lib/observation-format';
  import { imageDisplayAction, imageDisplayLabel, toggleSurfaceImage } from '../lib/observation-image-display';
  import type { ArchiveObservation } from '@cosmolabe/interop';
  import type { ObservationArchiveAvailability, ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
  import { ARCHIVE_PAGE_SIZE, archiveObservationSource, materializeArchiveObservation, validateArchiveQuery, type ArchiveDetails } from '../lib/observation-archives';
  import { loadedObservations, observationControl, observationUtc } from '../lib/observation-control.svelte';
  import { surfaceSearchRegion, type ViewPoint } from '../lib/observation-search-region';
  import { getRenderer, vs } from '../lib/viewer-state.svelte';

  let { active, providers }: { active: boolean; providers: readonly ObservationArchiveProvider[] } = $props();
  let target = $state('');
  let archive = $state('');
  let detector = $state('');
  const targets = $derived([...new Set(providers.flatMap(p => p.targets))]);
  const selectedTarget = $derived(target || targets.find(name => name === vs.trackedBodyName) ||
    providers[0]?.defaults.target || targets[0] || '');
  const compatible = $derived(providers.filter(p => p.targets.includes(selectedTarget)));
  const provider = $derived(compatible.find(p => p.id === archive) ?? compatible[0]);
  let time = $state('');
  const timeMode = $derived(time || (provider?.supportsReplay ? 'replay' : 'all'));
  let start = $state('');
  let end = $state('');
  let product = $state('');
  let regionMode = $state<'anywhere' | 'view' | 'point' | 'draw' | 'bounds'>('anywhere');
  let pickedRegion = $state<ObservationArchiveQuery['region']>();
  let west = $state<number>(), east = $state<number>(), south = $state<number>(), north = $state<number>();
  let spatialMatch = $state<'overlap' | 'inside'>('overlap');
  let sort = $state<'time' | 'resolution'>('time');
  let maxResolutionM = $state<number>();
  let illumination = $state<NonNullable<ObservationArchiveQuery['illumination']>>({});
  const angleLabels = { incidence: 'Incidence', emission: 'Emission', phase: 'Phase' };
  let query = $state<ObservationArchiveQuery | null>(null);
  let page = $state.raw<Awaited<ReturnType<ObservationArchiveProvider['search']>> | null>(null);
  let previous = $state<number[]>([]);
  let selected = $state.raw<ArchiveObservation | null>(null);
  let details = $state.raw<ArchiveDetails | null>(null);
  let status = $state('');
  let error = $state('');
  let notice = $state('');
  let pending: AbortController | null = null;
  let stopPicking: (() => void) | undefined;
  let picking = $state(false);
  let firstCorner = $state<ViewPoint>();
  const sceneRows = $derived(new Map(loadedObservations().filter(row => row.record.runtimeSource)
    .map(row => [row.record.runtimeSource, row.record])));
  const selectedRow = $derived(provider && selected ? sceneRows.get(archiveObservationSource(provider, selected)) : undefined);
  const projectionStatuses = $derived.by(() => {
    void vs.frameTick; void displayRevision;
    return new Map(active ? getRenderer()?.observationProjections.statuses().map(status => [status.id, status] as const) : []);
  });
  let displayRevision = $state(0);
  const imageStatus = $derived(projectionStatuses.get(selectedRow?.components[0]?.projectionId ?? ''));
  const footprintPinned = $derived.by(() => {
    void vs.frameTick; void displayRevision;
    return !!selectedRow && !!getRenderer()?.getObservationsVisualizer().isPinned(selectedRow.ref.observation, selectedRow.ref.groupIndex);
  });
  const selectedAvailability = $derived(details?.availability ?? (selected ? provider?.availability?.(selected) : undefined));
  const replayLabel: Record<ObservationArchiveAvailability['replay'], string> = {
    resident: 'Replay available', 'on-demand': 'Replay needs preparation',
    none: 'Replay unavailable', unverified: 'Replay not checked',
  };

  const surfaceLabel: Record<ObservationArchiveAvailability['surface'], string> = {
    image: 'Image available', footprint: 'Footprint only · No surface image', none: 'No surface image', unverified: 'Projection not checked',
  };

  function cancel() {
    pending?.abort();
    pending = null;
    status = '';
    stopPicking?.();
  }

  function preview(record: ArchiveObservation | null, info?: ArchiveDetails) {
    const renderer = getRenderer();
    if (!renderer) return;
    try { renderer.setArchiveFootprintPreview(record && provider?.previewFootprint?.(record, info) || null); }
    catch { renderer.setArchiveFootprintPreview(null); }
  }

  onDestroy(() => { cancel(); preview(null); });
  $effect(() => { if (!active) { cancel(); preview(null); } });

  $effect(() => {
    const defaults = provider?.defaults;
    if (!defaults) return;
    untrack(() => {
      detector = defaults.detector ?? '';
      start = defaults.start ?? '';
      end = defaults.end ?? '';
      time = start || end ? 'custom' : '';
      ({ west, east, south, north } = defaults.region ?? {});
      regionMode = defaults.region ? 'bounds' : provider?.needsRegion ? 'view' : 'anywhere';
      pickedRegion = undefined;
      reset();
    });
  });

  function reset() {
    cancel();
    preview(null);
    page = null; query = null; selected = null; details = null; error = ''; notice = '';
  }

  async function run(label: string, work: (signal: AbortSignal) => Promise<void>) {
    cancel();
    const request = new AbortController();
    pending = request;
    status = label; error = ''; notice = '';
    try { await work(request.signal); }
    catch (e) { if (!request.signal.aborted) error = e instanceof Error ? e.message : String(e); }
    finally { if (pending === request) cancel(); }
  }

  function search(p: ObservationArchiveProvider, q: ObservationArchiveQuery) {
    void run('Searching archive…', async signal => {
      validateArchiveQuery(p, q);
      preview(null);
      page = null; selected = null; details = null;
      query = q;
      const result = await p.search(q, signal);
      signal.throwIfAborted();
      page = result;
    });
  }

  function submit() {
    const p = provider;
    const renderer = getRenderer();
    if (!renderer || !p) return;
    let region: ObservationArchiveQuery['region'];
    if (regionMode === 'view') region = surfaceSearchRegion(renderer, selectedTarget);
    else if (regionMode === 'point' || regionMode === 'draw') region = pickedRegion;
    else if (regionMode === 'bounds') region = { west: west ?? NaN, east: east ?? NaN, south: south ?? NaN, north: north ?? NaN };
    if (regionMode !== 'anywhere' && !region) {
      error = 'Put the selected target in view or pick a point on its surface.';
      return;
    }
    let from = start, to = end;
    if (timeMode === 'near' && Number.isFinite(vs.et)) {
      const format = (et: number) => observationUtc(et).replace(' ', 'T').replace(/ UTC$/, '');
      try { from = format(vs.et - 12 * 3600); to = format(vs.et + 12 * 3600); }
      catch { error = 'The current clock could not be converted to UTC.'; return; }
    }
    const replayOnly = timeMode === 'replay' && p.supportsReplay;
    target = selectedTarget;
    previous = [];
    search(p, { target: selectedTarget, start: timeMode === 'custom' || timeMode === 'near' ? from || undefined : undefined,
      end: timeMode === 'custom' || timeMode === 'near' ? to || undefined : undefined,
      detector: detector || undefined, product: product.trim() || undefined, offset: 0,
      region, spatialMatch: p.supportsContainment ? spatialMatch : undefined,
      sort: p.supportsResolutionSort ? sort : undefined, maxResolutionM: p.supportsResolutionFilter ? maxResolutionM : undefined,
      illumination: p.illuminationFilters?.length ? $state.snapshot(illumination) : undefined, replayOnly });
  }

  function pickRegion() {
    const renderer = getRenderer();
    if (!renderer) return;
    stopPicking?.();
    const canvas = renderer.renderer.domElement;
    firstCorner = undefined;
    const pick = (event: MouseEvent) => {
      event.preventDefault(); event.stopImmediatePropagation();
      const rect = canvas.getBoundingClientRect();
      const point = { x: 2 * (event.clientX - rect.left) / rect.width - 1,
        y: 1 - 2 * (event.clientY - rect.top) / rect.height };
      if (regionMode === 'draw' && !firstCorner) { firstCorner = point; return; }
      pickedRegion = surfaceSearchRegion(renderer, selectedTarget, firstCorner ? [firstCorner, point] : [point]);
      error = pickedRegion ? '' : 'Pick a point on the selected target.';
      stopPicking?.();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') stopPicking?.(); };
    canvas.addEventListener('click', pick, true);
    window.addEventListener('keydown', escape, true);
    picking = true;
    stopPicking = () => {
      canvas.removeEventListener('click', pick, true);
      window.removeEventListener('keydown', escape, true);
      picking = false;
      stopPicking = undefined;
    };
  }

  function inspect(record: ArchiveObservation) {
    selected = record;
    details = null;
    preview(record);
    const p = provider;
    if (!p) return;
    void run('Checking product and geometry…', async signal => {
      const result = await p.inspect(record, signal);
      signal.throwIfAborted();
      details = result;
      preview(record, result);
    });
  }

  function act(record: ArchiveObservation, info: ArchiveDetails, action: 'surface' | 'footprint' | 'fly' | 'replay' | 'keep') {
    const p = provider;
    const renderer = getRenderer();
    if (!renderer || !p) return;
    void run(action === 'replay' ? 'Preparing replay geometry…' : 'Preparing observation…', async signal => {
      const existing = sceneRows.get(archiveObservationSource(p, record));
      const name = await materializeArchiveObservation(renderer, p, record, info, signal, existing?.ref.observation);
      if (getRenderer() !== renderer) return;
      const row = loadedObservations().find(entry => entry.record.ref.observation === name);
      if (!row) throw new Error('This observation could not be added to the scene.');
      const ref = row.record.ref;
      if (action === 'surface') {
        const id = row.record.components[0]?.projectionId;
        if (!id || !row.record.productId) throw new Error('This product has no supported surface image.');
        toggleSurfaceImage(ref.observation, row.record.productId, id);
        preview(null);
      } else if (action === 'footprint') {
        if (!observationControl.setObservationFootprintPinned(ref, true)) throw new Error('This product has no supported footprint.');
        if (!vs.showObservations) observationControl.setObservationDisplayMode('footprint', 'auto');
        preview(null);
      } else if (action === 'fly' || action === 'replay') {
        const ok = action === 'replay' ? await observationControl.replayObservation(ref, { signal })
          : observationControl.selectObservation(ref, { action: 'fly' });
        if (!ok) {
          throw new Error('This action is unavailable in the current scene.');
        }
      } else notice = 'Added to the scene.';
      displayRevision++;
    });
  }

  function changeDisplay(action: 'release' | 'remove') {
    const renderer = getRenderer();
    const row = selectedRow;
    if (!renderer || !row) return;
    if (action === 'release') {
      observationControl.setObservationFootprintPinned(row.ref, false);
      preview(null);
    } else if (row.runtimeSource) {
      renderer.replaceObservationSource(row.runtimeSource, []);
      preview(null);
    }
    displayRevision++;
  }

  function changeImage(record: ArchiveObservation, info: ArchiveDetails) {
    const id = selectedRow?.components[0]?.projectionId;
    if (!id || !selectedRow?.productId) {
      act(record, info, 'surface');
      return;
    }
    try {
      toggleSurfaceImage(selectedRow.ref.observation, selectedRow.productId, id);
      displayRevision++;
      error = '';
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
</script>

{#if provider}
  <form aria-label="Archive observation search" class="grid grid-cols-2 gap-1" onsubmit={event => { event.preventDefault(); submit(); }}>
    <label class="ui-helper text-text-secondary">Target
      <select class="field" aria-label="Target" value={selectedTarget} onchange={e => { target = e.currentTarget.value; detector = ''; pickedRegion = undefined; reset(); }}>
        {#each targets as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    </label>
    <label class="ui-helper text-text-secondary">Instrument
      <select class="field" aria-label="Instrument" bind:value={detector}>
        <option value="">{provider.name}</option>
        {#each provider.detectors ?? [] as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    </label>
    <label class="ui-helper text-text-secondary">Time
      <select class="field" aria-label="Archive time" value={timeMode} onchange={e => time = e.currentTarget.value}>
        {#if provider.supportsReplay}<option value="replay">Replay coverage</option>{/if}
        <option value="all">Entire archive</option>
        <option value="near">Within 12 hours of the clock</option>
        <option value="custom">Custom UTC range</option>
      </select>
    </label>
    {#if provider.supportsRegionBounds || provider.needsRegion}
      <label class="ui-helper text-text-secondary">Region
        <select class="field" aria-label="Region" bind:value={regionMode} onchange={() => { stopPicking?.(); pickedRegion = undefined; }}>
          <option value="anywhere" disabled={provider.needsRegion}>Anywhere</option>
          <option value="view">Current view</option><option value="point">Picked surface location</option>
          <option value="draw">Draw a region</option><option value="bounds">Enter coordinates</option>
        </select>
      </label>
    {/if}
    {#if timeMode === 'custom'}
      <label class="ui-helper text-text-secondary">From (UTC)<input class="field" type="datetime-local" step="1" bind:value={start} /></label>
      <label class="ui-helper text-text-secondary">To (UTC)<input class="field" type="datetime-local" step="1" bind:value={end} /></label>
    {/if}
    {#if regionMode === 'point' || regionMode === 'draw'}
      <div class="col-span-2 flex items-center gap-1">
        <Button size="sm" variant="outline" onclick={pickRegion}>{regionMode === 'draw' ? 'Choose region corners' : pickedRegion ? 'Pick a different location' : 'Pick on surface'}</Button>
        {#if picking}<span class="ui-helper text-text-secondary">{regionMode === 'draw' ? firstCorner ? 'Click the opposite corner.' : 'Click the first corner.' : 'Click the target surface.'} Esc to cancel.</span>{/if}
      </div>
    {/if}
    {#if regionMode === 'bounds'}
      <label class="ui-helper text-text-secondary">West (°E)<input class="field" type="number" step="any" bind:value={west} /></label>
      <label class="ui-helper text-text-secondary">East (°E)<input class="field" type="number" step="any" bind:value={east} /></label>
      <label class="ui-helper text-text-secondary">South (°)<input class="field" type="number" step="any" bind:value={south} /></label>
      <label class="ui-helper text-text-secondary">North (°)<input class="field" type="number" step="any" bind:value={north} /></label>
    {/if}
    <label class="ui-helper text-text-secondary col-span-2">Product ID<input class="field" placeholder="Optional exact archive ID" bind:value={product} /></label>
    {#if product.trim() && timeMode === 'replay' && provider.supportsReplay}
      <p class="col-span-2 ui-helper text-text-secondary">Exact product search includes matches outside replay coverage.</p>
    {/if}
    <details class="col-span-2 ui-helper text-text-secondary">
      <summary>Search options</summary>
      {#if compatible.length > 1}
        <label>Archive <select class="field" bind:value={archive} onchange={() => { detector = ''; reset(); }}>
          {#each compatible as p (p.id)}<option value={p.id}>{p.name}{p.archiveName ? ` · ${p.archiveName}` : ''}</option>{/each}
        </select></label>
      {/if}
      {#if provider.supportsResolutionSort}
        <label>Sort archive results<select class="field" bind:value={sort}>
          <option value="time">Acquisition time</option><option value="resolution">Finest published resolution</option>
        </select></label>
      {/if}
      {#if provider.supportsResolutionFilter}
        <label>Maximum metres per pixel<input class="field" type="number" step="any" min="0" bind:value={maxResolutionM} /></label>
      {/if}
      {#if provider.illuminationFilters?.length}
        <div class="grid grid-cols-2 gap-1">
          {#each provider.illuminationFilters as angle (angle)}
            {#each ['min', 'max'] as limit (limit)}
              <label>{angleLabels[angle]} {limit === 'min' ? 'minimum' : 'maximum'} (°)
                <input class="field" type="number" min="0" max="180" step="any"
                  value={illumination[angle]?.[limit as 'min' | 'max']}
                  oninput={e => { illumination[angle] = { ...illumination[angle],
                    [limit]: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber }; }} />
              </label>
            {/each}
          {/each}
        </div>
      {/if}
      {#if provider.supportsContainment && regionMode !== 'anywhere'}
        <label>Footprint match<select class="field" bind:value={spatialMatch}>
          <option value="overlap">Overlaps region</option><option value="inside">Fully inside region</option>
        </select></label>
      {/if}
    </details>
    <div class="col-span-2 flex gap-1">
      <Button size="sm" type="submit">Find observations</Button>
      {#if status}<Button size="sm" variant="outline" onclick={cancel}>Cancel</Button>{/if}
    </div>
  </form>
{/if}
{#if status || notice}<p class="ui-helper text-text-secondary" role="status">{status || notice}</p>{/if}
{#if error}<p class="ui-helper text-text-secondary text-warning" role="status">{error}</p>{/if}
{#if page && query && provider}
  {@const p = provider}
  {@const q = query}
  {@const result = page}
  {#if result.status}<p class="ui-helper text-text-secondary">{result.status}</p>{/if}
  <p class="ui-helper text-text-secondary" aria-live="polite">{result.records.length} shown{result.total === null ? '' : ` · ${result.total} archive results`}</p>
  {#if !result.records.length}<p class="ui-helper text-text-secondary">{q.replayOnly && !q.product
    ? 'No verified replay records in this batch. Continue searching or choose Entire archive.'
    : 'The archive returned no observations.'}</p>{/if}
  <div class="flex justify-between">
    <Button size="sm" variant="ghost" disabled={!!status || !previous.length} onclick={() => {
      const offset = previous.at(-1)!; previous = previous.slice(0, -1); search(p, { ...q, offset });
    }}>Previous</Button>
    <Button size="sm" variant="ghost" disabled={!!status || !result.more} onclick={() => {
      previous = [...previous, q.offset];
      search(p, { ...q, offset: result.nextOffset ?? q.offset + ARCHIVE_PAGE_SIZE });
    }}>Next</Button>
  </div>
  <ul class="results" aria-label="Archive results">
    {#each result.records as record (record.id)}
      {@const thumbnail = result.thumbnails?.get(record.id) ?? record.browseUrl}
      {@const availability = selected?.id === record.id ? selectedAvailability : p.availability?.(record)}
      {@const scene = sceneRows.get(archiveObservationSource(p, record))}
      {@const id = scene?.components[0]?.projectionId}
      {@const image = id ? projectionStatuses.get(id) : undefined}
      <li class="border-b border-border last:border-b-0"><button class="result ui-body" aria-pressed={selected?.id === record.id} onclick={() => inspect(record)}
        onpointerenter={() => preview(record, selected?.id === record.id ? details ?? undefined : undefined)}
        onpointerleave={() => preview(selected, details ?? undefined)}>
        {#if thumbnail}<img class="size-10 rounded object-cover" loading="lazy" src={thumbnail} alt="" referrerpolicy="no-referrer" />{/if}
        <span class="min-w-0 break-words">
          <span class="block font-medium">{record.id}</span>
          {#if record.resolutionKm !== undefined}
            <span class="block ui-helper text-text-secondary">{formatObservationResolution(record.resolutionKm)} {p.resolutionLabel ?? ''}</span>
          {/if}
          <span class="block ui-helper text-text-secondary">{formatArchiveTime(record.startTime, record.timeSystem)} · {record.detector ?? record.instrument ?? p.name}</span>
          {#if scene || selected?.id !== record.id || !details}
            <span class="block ui-helper text-text-secondary">
              {#if scene}In scene{/if}
              {#if selected?.id !== record.id || !details}
                {#if scene} · {/if}
                {#if id}{imageDisplayLabel(image, true)}
                {:else if availability}{surfaceLabel[availability.surface]}
                {:else}Projection not checked{/if}
              {/if}
            </span>
          {/if}
        </span>
      </button>
      {#if selected?.id === record.id}{@render selectedDetails(record)}{/if}
      </li>
    {/each}
  </ul>

{/if}
{#snippet selectedDetails(record: ArchiveObservation)}
  <section class="my-1 flex flex-col gap-2 rounded bg-surface-2 p-2" aria-label="Archive observation details">
    {#if details}
      {@const info = details}
      {@const surface = selectedRow?.components[0]?.projectionId ? 'image' : selectedAvailability?.surface}
      {#if surface === 'image'}
        <div class="flex flex-wrap items-center gap-2">
          <Button size="sm" variant={imageDisplayAction(imageStatus) === 'Hide image' ? 'outline' : 'default'} disabled={!!status} onclick={() => changeImage(record, info)}>{imageDisplayAction(imageStatus)}</Button>
          <span class="ui-helper text-text-secondary" data-archive-display>{imageDisplayLabel(imageStatus, true)}</span>
        </div>
      {:else}
        <p class="ui-body" data-archive-display>{surface ? surfaceLabel[surface] : 'Projection not checked'}</p>
      {/if}
      {#if selectedAvailability}<p class="ui-helper text-text-secondary">{replayLabel[selectedAvailability.replay]}</p>{/if}
      {#if imageStatus?.reason === 'image-failed'}
        <p class="ui-helper text-warning">The image download failed. Retry to request it again.</p>
      {:else if imageStatus?.state === 'unavailable' && imageStatus.message}
        <p class="ui-helper text-warning">{imageStatus.message}</p>
      {/if}
      {#if surface === 'footprint' || surface === 'image' && (record.footprint?.length || selectedRow?.components[0]?.coverage && selectedRow.components[0].coverage !== 'unavailable')}
        <label class="ui-body flex items-center gap-2">
          <input type="checkbox" checked={footprintPinned} disabled={!!status}
            onchange={event => event.currentTarget.checked ? act(record, info, 'footprint') : changeDisplay('release')} />
          Show persistent footprint
        </label>
        {#if footprintPinned}
          <p class="ui-helper text-text-secondary">{vs.showObservations ? 'Keeps the outline across clock changes.' : 'Persistent outline · Footprints are off for the scene.'}</p>
        {/if}
      {/if}
      <div class="flex flex-wrap gap-1">
        {#if provider?.replay && (selectedAvailability?.replay === 'resident' || selectedAvailability?.replay === 'on-demand')}
          <Button size="sm" variant="outline" disabled={!!status} onclick={() => act(record, info, 'replay')}>Replay acquisition</Button>
        {/if}
        {#if surface === 'image' || surface === 'footprint'}
          <Button size="sm" variant="ghost" disabled={!!status} onclick={() => act(record, info, 'fly')}>Go to location</Button>
        {/if}
        {#if !selectedAvailability && !selectedRow}
          <Button size="sm" variant="outline" disabled={!!status} onclick={() => act(record, info, 'keep')}>Add to scene</Button>
        {/if}
      </div>
      {#if info.previewUrl}
        {#key info.previewUrl}<ObservationPhoto url={info.previewUrl} label={record.id} />{/key}
      {/if}
      <details class="ui-helper text-text-secondary">
        <summary>Product details</summary>
        <p>{record.target ?? 'Target unavailable'} · Start {formatArchiveTime(record.startTime, record.timeSystem)}</p>
        {#if record.stopTime && record.stopTime !== record.startTime}<p>End {formatArchiveTime(record.stopTime, record.timeSystem)}</p>{/if}
        {#if record.resolutionKm !== undefined}<p>{formatObservationResolution(record.resolutionKm)} {provider?.resolutionLabel ?? ''}</p>{/if}
        {#if selectedAvailability?.message}<p>{selectedAvailability.message}</p>{/if}
        {#if info.sourceUrl}<a class="block underline" href={info.sourceUrl} target="_blank" rel="noreferrer">Archive product</a>{/if}
        {#if info.calibratedUrl}<a class="block underline" href={info.calibratedUrl} target="_blank" rel="noreferrer">Calibrated science product</a>{/if}
        {#if record.illumination}
          <p>{[['Incidence', record.illumination.incidenceDeg], ['Emission', record.illumination.emissionDeg],
            ['Phase', record.illumination.phaseDeg]].filter(([, angle]) => angle !== undefined)
            .map(([label, angle]) => `${label} ${angle}°`).join(' · ')}</p>
        {/if}
        {#if selectedRow}<Button size="sm" variant="ghost" disabled={!!status} onclick={() => changeDisplay('remove')}>Remove from scene</Button>{/if}
      </details>
    {:else if status}
      <p class="ui-body">Checking projection and replay…</p>
    {:else}
      <p class="ui-body">Product check failed</p>
      <Button size="sm" variant="outline" class="self-start" onclick={() => inspect(record)}>Retry product check</Button>
    {/if}
  </section>
{/snippet}

<style>
  .field { display: block; width: 100%; min-width: 0; color: var(--color-text-primary); border: 1px solid var(--color-border); }
  .result { display: flex; align-items: center; gap: 8px; text-align: left; width: 100%; padding: 6px; border-radius: 4px; }
  .result:hover, .result[aria-pressed='true'] { background: var(--color-surface-3); }
</style>
