<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { Ellipsis, SlidersHorizontal } from 'lucide-svelte';
  import { archiveTimeToEt } from '@cosmolabe/core';
  import ObservationThumbnail from './ObservationThumbnail.svelte';
  import * as Popover from '$lib/components/ui/popover';
  import Button from '$lib/components/ui/button/button.svelte';
  import ObservationProductId from './ObservationProductId.svelte';
  import { formatArchiveTime, formatObservationResolution } from '../lib/observation-format';
  import { imageDisplayAction, imageDisplayLabel, imageWindowLabel, setPersistentImage, toggleSurfaceImage, useAuthoredImageTiming } from '../lib/observation-image-display';
  import type { ArchiveObservation } from '@cosmolabe/interop';
  import type { ObservationArchiveAvailability, ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
  import { ARCHIVE_PAGE_SIZE, archiveEpoch, archiveObservationSource, https, materializeArchiveObservation, validateArchiveQuery, type ArchiveDetails } from '../lib/observation-archives';
  import { loadedObservations, observationControl, observationLocationLabel, observationUtc, parseObservationUtc } from '../lib/observation-control.svelte';
  import { observationProjectionControl } from '../lib/observation-projection-control';
  import { surfaceSearchRegion, type ViewPoint } from '../lib/observation-search-region';
  import { flyToBody, getRenderer, inspectObservationPhoto, setTime, vs } from '../lib/viewer-state.svelte';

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
  const timeMode = $derived(time || (provider?.supportsReplay && (provider.defaultReplayOnly?.(selectedTarget) ?? true) ? 'replay' : 'all'));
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
  let editingSearch = $state(true);
  let searchForm: HTMLFormElement | undefined = $state();
  let editButton: HTMLButtonElement | null = $state(null);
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
    image: 'Image available', footprint: 'Footprint only', none: 'Projection unavailable', unverified: 'Projection not checked',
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

  const boundRenderer = untrack(getRenderer);
  onDestroy(() => { cancel(); if (getRenderer() === boundRenderer) preview(null); });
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
    editingSearch = true;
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
      if (result.records.length) {
        const restoreFocus = searchForm?.contains(document.activeElement);
        editingSearch = false;
        if (restoreFocus) {
          await tick();
          editButton?.focus();
        }
      }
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
    const format = (et: number) => observationUtc(et).replace(' ', 'T').replace(/ UTC$/, '');
    let from = '', to = '';
    if (timeMode === 'custom') {
      const [fromEt, toEt] = [parseObservationUtc(start), parseObservationUtc(end)];
      if ((start.trim() && fromEt === null) || (end.trim() && toEt === null)) {
        error = 'Enter UTC times such as 2009-11-21 02:00:00, or leave a bound empty.';
        return;
      }
      from = fromEt === null ? '' : format(fromEt);
      to = toEt === null ? '' : format(toEt);
    }
    if (timeMode === 'near' && Number.isFinite(vs.et)) {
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

  function photoFor(record: ArchiveObservation) {
    const photo = provider?.photo;
    return photo?.matches(record.id) ? photo : undefined;
  }

  function showPhoto(record: ArchiveObservation, info?: ArchiveDetails) {
    const url = info?.previewUrl ?? record.browseUrl;
    inspectObservationPhoto(null, {
      label: record.id, productId: record.id, url, sourceUrl: https(info?.sourceUrl ?? record.sourceUrl), photo: photoFor(record),
      subtitle: [record.target, record.detector ?? record.instrument ?? provider?.name,
        formatArchiveTime(record.startTime, record.timeSystem)].filter(Boolean).join(' · '),
    });
  }

  function seekEpoch(record: ArchiveObservation): number | undefined {
    const renderer = getRenderer();
    if (!renderer) return;
    try {
      const et = archiveTimeToEt(record.startTime, record.timeSystem, time => archiveEpoch(renderer, time, record.timeSystem));
      if (et >= renderer.timeController.minEt && et <= renderer.timeController.maxEt) return et;
    } catch { /* This timestamp cannot be interpreted by the current scene. */ }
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

<div class="archive-results">
{#if provider && editingSearch}
  <form bind:this={searchForm} aria-label="Archive observation search" class="grid grid-cols-2 gap-1" onsubmit={event => { event.preventDefault(); submit(); }}>
    <label class="ui-helper text-text-secondary">Target
      <select class="field" aria-label="Target" value={selectedTarget} onchange={e => { target = e.currentTarget.value; detector = ''; pickedRegion = undefined; reset(); }}>
        {#each targets as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    </label>
    {#if provider.detectors?.length}
      <label class="ui-helper text-text-secondary">Instrument
        <select class="field" aria-label="Instrument" bind:value={detector}>
          <option value="">{provider.name}</option>
          {#each provider.detectors ?? [] as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      </label>
    {/if}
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
      <label class="ui-helper text-text-secondary">From (UTC)<input class="field font-mono" placeholder="2009-11-21 02:00:00" bind:value={start} /></label>
      <label class="ui-helper text-text-secondary">To (UTC)<input class="field font-mono" placeholder="2009-11-21 03:00:00" bind:value={end} /></label>
      <p class="col-span-2 ui-helper text-text-secondary">Finds exposures overlapping this range, both ends inclusive. A date alone means 00:00 UTC.</p>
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
    <div class="col-span-2 flex items-end gap-1">
      <label class="ui-helper min-w-0 flex-1 text-text-secondary">Product ID<input class="field" placeholder="Exact archive ID" bind:value={product} /></label>
      <Button size="sm" variant="secondary" type="submit">Find observations</Button>
      {#if compatible.length > 1 || provider.supportsResolutionSort || provider.supportsResolutionFilter ||
        provider.illuminationFilters?.length || provider.supportsContainment && regionMode !== 'anywhere'}
        <Popover.Root>
          <Popover.Trigger class="grid size-8 shrink-0 place-items-center rounded text-text-secondary hover:bg-surface-3"
            aria-label="Search options" title="Search options"><SlidersHorizontal size={16} /></Popover.Trigger>
          <Popover.Content role="dialog" aria-label="Search options" align="end" class="ui-body max-h-[min(60vh,24rem)] max-w-[calc(100cqw-24px)] overflow-y-auto">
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
          </Popover.Content>
        </Popover.Root>
      {/if}
    </div>
  </form>
{:else if query}
  <div class="flex items-center justify-between gap-1">
    <span class="ui-helper min-w-0 truncate text-text-secondary" title={[query.target, query.detector, query.product].filter(Boolean).join(' · ')}>
      {[query.target, query.detector, query.product].filter(Boolean).join(' · ')}
    </span>
    <Button bind:ref={editButton} size="sm" variant="outline" onclick={async () => {
      editingSearch = true;
      await tick();
      searchForm?.querySelector('select')?.focus();
    }}>Edit search</Button>
  </div>
{/if}
{#if editingSearch ? product.trim() && timeMode === 'replay' && provider?.supportsReplay : query?.product && query.replayOnly}
  <p class="ui-helper text-text-secondary">Exact product search includes matches outside replay coverage.</p>
{/if}
{#if status || notice}
  <div class="flex items-center justify-between gap-1">
    <p class="ui-helper text-text-secondary" role="status">{status || notice}</p>
    {#if status}<Button size="sm" variant="ghost" onclick={cancel}>Cancel</Button>{/if}
  </div>
{/if}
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
      {@const selectedNow = selected?.id === record.id}
      {@const capability = availability?.surface === 'footprint' ? 'Footprint only'
        : availability?.surface === 'image' ? 'Surface image'
        : availability?.surface === 'none' ? (record.browseUrl || thumbnail ? 'Photo only' : 'No projection')
        : availability?.imageCalibrationUnsupported ? 'Image calibration unavailable' : 'Projection unchecked'}
      {@const display = id ? imageDisplayLabel(image, true) : capability}
      {@const resolution = record.resolutionKm === undefined ? '' : `${formatObservationResolution(record.resolutionKm)} ${p.resolutionLabel ?? ''}`.trim()}
      <li class="border-b border-border last:border-b-0">
        <button class="result ui-body" aria-pressed={selectedNow} title={`${record.id} · ${[resolution, display, availability?.projectionReason].filter(Boolean).join(' · ')}`}
          onclick={() => inspect(record)}
          onpointerenter={() => preview(record, selectedNow ? details ?? undefined : undefined)}
          onpointerleave={() => preview(selected, details ?? undefined)}>
          <ObservationThumbnail url={thumbnail} photo={active ? photoFor(record) : undefined} productId={record.id} />
          <span class="min-w-0 flex-1">
            <span class="block truncate font-medium">{record.id}</span>
            <span class="block truncate ui-helper text-text-secondary">
              {formatArchiveTime(record.startTime, record.timeSystem).slice(0, 10)} · {record.detector ?? record.instrument ?? p.name}
            </span>
          </span>
          <span class="result-meta ui-helper text-right text-text-secondary">
            {#if resolution}<span class="block truncate" title={resolution}>{formatObservationResolution(record.resolutionKm!)}</span>{/if}
            <span class="block truncate" title={display} class:text-accent={display === 'Visible'}>{display}</span>
          </span>
        </button>
      </li>
    {/each}
  </ul>

{/if}
</div>
{#if selected}{@render selectedDetails(selected)}{/if}
{#snippet selectedDetails(record: ArchiveObservation)}
  {@const loadedSelection = selectedRow && loadedObservations().find(row =>
    row.record.ref.observation === selectedRow.ref.observation)?.selections[0]}
  {@const info = details}
  {@const surface = selectedRow?.components[0]?.projectionId ? 'image' : selectedAvailability?.surface}
  {@const target = loadedSelection?.target ?? record.target ?? selectedTarget}
  {@const hasLocation = loadedSelection ? observationLocationLabel(loadedSelection) === 'Go to location'
    : provider?.previewFootprint ? !!provider.previewFootprint(record, info ?? undefined) : !!record.footprint?.length}
  {@const canLocate = surface === 'image' || surface === 'footprint'}
  {@const canReplay = !!provider?.replay && (selectedAvailability?.replay === 'resident' || selectedAvailability?.replay === 'on-demand')}
  {@const canView = !!(loadedSelection?.exposure?.previewImage || info?.previewUrl || record.browseUrl || photoFor(record))}
  <section class="archive-selection" aria-label="Archive observation details">
    <div class="selection-header">
      <div class="min-w-0 flex-1">
        <h3 class="ui-body truncate font-medium" title={record.id}>{record.id}</h3>
        <p class="ui-helper truncate text-text-secondary">{record.detector ?? record.instrument ?? provider?.name} · {formatArchiveTime(record.startTime, record.timeSystem).slice(0, 10)}</p>
      </div>
      <Popover.Root>
        <Popover.Trigger class="grid size-8 shrink-0 place-items-center rounded text-text-secondary hover:bg-surface-3"
          aria-label="Product details" title="Product details"><Ellipsis size={16} /></Popover.Trigger>
        <Popover.Content role="dialog" side="right" align="end" aria-label="Product details"
          class="ui-body w-[min(24rem,calc(100vw-2rem))] max-h-[min(65vh,25rem)] overflow-y-auto overflow-x-hidden [overflow-wrap:anywhere]">
          {@render productDetails(record, info)}
        </Popover.Content>
      </Popover.Root>
    </div>
    <div class="projection">
      <div class="min-w-0">
        <p class="ui-body font-medium">Surface projection</p>
        <p class="ui-helper truncate" class:text-accent={imageStatus?.display === 'drawn'}
          class:text-text-secondary={imageStatus?.display !== 'drawn'} data-archive-display title={selectedAvailability?.projectionReason}>
          {surface === 'image' ? imageDisplayLabel(imageStatus, true) : surface === 'unverified' && selectedAvailability?.imageCalibrationUnsupported ? 'Image calibration unavailable' : surface ? surfaceLabel[surface] : status ? 'Checking product…' : 'Projection not checked'}
        </p>
      </div>
      {#if surface === 'image' && info}
        {@const action = imageDisplayAction(imageStatus)}
        <Button size="sm" class="min-h-[var(--size-control)]" variant={action === 'Show on surface' ? 'default' : 'outline'} disabled={!!status} onclick={() => changeImage(record, info)}>{action}</Button>
      {:else if surface === 'footprint' && info}
        <Button size="sm" class="min-h-[var(--size-control)]" variant="outline" aria-pressed={footprintPinned} disabled={!!status}
          title="Selected and time-active footprints can still appear"
          onclick={() => footprintPinned ? changeDisplay('release') : act(record, info, 'footprint')}>
          {footprintPinned ? 'Release footprint' : 'Show footprint'}
        </Button>
      {:else if !info && !status}
        <Button size="sm" variant="outline" onclick={() => inspect(record)}>Retry product check</Button>
      {/if}
    </div>
    {#if selectedAvailability?.projectionReason && surface !== 'image'}
      <p class="ui-helper text-text-secondary">{selectedAvailability.projectionReason}</p>
    {/if}
    {#if surface === 'image' && info?.registration?.length}
      <ul class="ui-helper text-text-secondary" aria-label="Registration basis" data-archive-registration>
        {#each info.registration as note (note)}<li>{note}</li>{/each}
      </ul>
    {/if}
    {#if info && selectedAvailability?.retryInspection}
      <Button size="sm" variant="outline" class="self-start" disabled={!!status}
        onclick={() => inspect(record)}>Retry product check</Button>
    {/if}
    <div class="acquisition-actions">
      <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" disabled={!canView} onclick={() => loadedSelection?.exposure?.previewImage
        ? inspectObservationPhoto(loadedSelection) : showPhoto(record, info ?? undefined)}>View photo</Button>
      <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" disabled={!!status || !canLocate || !info}
        aria-label={hasLocation ? 'Go to location' : `Go to ${target}`} title="Move the main camera without changing the clock"
        onclick={() => hasLocation && info ? act(record, info, 'fly') : flyToBody(target)}>Locate</Button>
      <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" disabled={!!status || !canReplay || !info}
        aria-label="Replay acquisition" title={selectedAvailability?.replayReason ?? (canReplay ? 'Set clock to acquisition and open the live instrument' : 'Replay unavailable')}
        onclick={() => info && act(record, info, 'replay')}>Replay</Button>
    </div>
    {#if info && !selectedAvailability && !selectedRow}
      <Button size="sm" variant="outline" class="self-start" disabled={!!status} onclick={() => act(record, info, 'keep')}>Add to scene</Button>
    {/if}
  </section>
{/snippet}

{#snippet productDetails(record: ArchiveObservation, info: ArchiveDetails | null)}
  {@const epoch = seekEpoch(record)}
  <div class="grid min-w-0 gap-2">
  <ObservationProductId value={record.id} />
  <p>{record.target ?? 'Target unavailable'} · Start {formatArchiveTime(record.startTime, record.timeSystem)}</p>
  {#if record.stopTime && record.stopTime !== record.startTime}<p>End {formatArchiveTime(record.stopTime, record.timeSystem)}</p>{/if}
  {#if record.resolutionKm !== undefined}<p>{formatObservationResolution(record.resolutionKm)} {provider?.resolutionLabel ?? ''}</p>{/if}
  {#if selectedAvailability?.message}<p>{selectedAvailability.message}</p>{/if}
  {#if info?.sourceUrl}<a class="block underline" href={info.sourceUrl} target="_blank" rel="noreferrer">Archive product</a>{/if}
  {#if info?.calibratedUrl}<a class="block underline" href={info.calibratedUrl} target="_blank" rel="noreferrer">Calibrated science product</a>{/if}
  {#if record.illumination}
    <p>{[['Incidence', record.illumination.incidenceDeg], ['Emission', record.illumination.emissionDeg],
      ['Phase', record.illumination.phaseDeg]].filter(([, angle]) => angle !== undefined)
      .map(([label, angle]) => `${label} ${angle}°`).join(' · ')}</p>
  {/if}
  {#if selectedRow}<Button size="sm" variant="ghost" disabled={!!status} onclick={() => changeDisplay('remove')}>Remove from scene</Button>{/if}
  {#if imageStatus?.message}<p>{imageStatus.message}</p>{/if}
  {#if selectedAvailability}<p>{selectedAvailability.replayReason ?? replayLabel[selectedAvailability.replay]}</p>{/if}
  {#if epoch !== undefined}
    <Button size="sm" variant="ghost" class="justify-self-start" onclick={() => setTime(epoch)}>Seek clock to start</Button>
  {:else}
    <p class="ui-helper text-text-secondary">Archive start is outside the scene clock range or could not be resolved.</p>
  {/if}
  {#if imageStatus}
    {@const image = imageStatus}
    <label class="ui-body flex items-center gap-2">
      <input type="checkbox" checked={useAuthoredImageTiming(image)}
        onchange={event => { setPersistentImage(image.id, !event.currentTarget.checked); displayRevision++; }} />
      Follow observation time
    </label>
    {#if useAuthoredImageTiming(image)}<p class="ui-helper text-text-secondary">{imageWindowLabel(image)}</p>{/if}
    {#if image.visible && imageDisplayAction(image) !== 'Hide image'}
      <Button size="sm" variant="ghost" class="justify-self-start" onclick={() => {
        observationProjectionControl.setObservationProjection(image.id, { visible: false });
        displayRevision++;
      }}>Hide image</Button>
    {/if}
  {/if}
  </div>
{/snippet}

<style>
  .field { display: block; width: 100%; min-width: 0; color: var(--color-text-primary); border: 1px solid var(--color-border); }
  .archive-results { flex: 1; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; display: flex; flex-direction: column; gap: 4px; }
  .archive-results > * { flex-shrink: 0; }
  .archive-selection { display: grid; flex: none; min-width: 0; gap: var(--space-ui-2); border-top: 1px solid var(--color-border-strong); padding-top: var(--space-ui-2); }
  .selection-header { display: flex; align-items: center; gap: var(--space-ui-2); padding-inline: var(--space-ui-2); }
  .projection { display: flex; align-items: center; justify-content: space-between; gap: var(--space-ui-2); min-height: 50px; padding: var(--space-ui-2); border-radius: var(--radius-sm); background: var(--color-surface-2); }
  .acquisition-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-top: 1px solid var(--color-border); padding-top: var(--space-ui-1); }
  .result-meta { flex: none; max-width: 36%; }
  .result { display: flex; align-items: center; gap: 8px; text-align: left; width: 100%; padding: 4px; border-radius: 4px; }
  .result:hover, .result[aria-pressed='true'] { background: var(--color-surface-3); }
  @container observations (max-height: 400px) {
    .archive-results { flex: none; overflow: visible; }
  }
</style>
