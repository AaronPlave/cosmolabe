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
  import { ARCHIVE_PAGE_SIZE, archiveEpoch, archiveSceneRow, https, surfaceRecord, materializeArchiveObservation, validateArchiveQuery, type ArchiveDetails } from '../lib/observation-archives';
  import { loadedObservations, observationControl, observationLocationLabel, observationUtc, parseObservationUtc } from '../lib/observation-control.svelte';
  import { removeArchiveObservation } from '../lib/observation-auto.svelte';
  import { observationProjectionControl } from '../lib/observation-projection-control';
  import { cornerRegion, pointRegion, surfaceLonLat, surfaceSearchRegion, validRegion, type SurfaceLonLat } from '../lib/observation-search-region';
  import { observationRegion, type RegionOverlay } from '../lib/observation-region-overlay.svelte';
  import { edits, setDrawTool } from '../lib/geographic-editing.svelte';
  import { cancelMeasurementPick } from '../lib/spatial-measurements.svelte';
  import { cancelAppearancePick } from '../lib/surface-appearance-pick.svelte';
  import { cancelSitePick } from '../lib/site-picking.svelte';
  import { claimRegionPick, releaseRegionPick, type RegionPickMode } from '../lib/observation-region-pick';
  import { flyToBody, getRenderer, inspectObservationPhoto, setProbeActive, setTime, vs } from '../lib/viewer-state.svelte';

  let { active, providers }: { active: boolean; providers: readonly ObservationArchiveProvider[] } = $props();
  let target = $state('');
  let archive = $state('');
  let detector = $state('');
  /** The target option that searches every archive target (providers with `supportsAllTargets`). */
  const ALL_TARGETS = '*';
  const targets = $derived([...new Set(providers.flatMap(p => p.targets))]);
  const allTargetsAvailable = $derived(providers.some(p => p.supportsAllTargets));
  const selectedTarget = $derived(target === ALL_TARGETS && !allTargetsAvailable ? targets[0] ?? ''
    : target || targets.find(name => name === vs.trackedBodyName) || providers[0]?.defaults.target || targets[0] || '');
  const allTargets = $derived(selectedTarget === ALL_TARGETS);
  const compatible = $derived(providers.filter(p => allTargets ? p.supportsAllTargets : p.targets.includes(selectedTarget)));
  const provider = $derived(compatible.find(p => p.id === archive) ?? compatible[0]);
  let time = $state('');
  // Searching every target is bounded by time: near the clock unless a UTC range is chosen.
  const timeMode = $derived(allTargets ? time === 'custom' ? 'custom' : 'near'
    : time || (provider?.supportsReplay && (provider.defaultReplayOnly?.(selectedTarget) ?? true) ? 'replay' : 'all'));
  const regionAvailable = $derived(!allTargets && !!(provider?.supportsRegionBounds || provider?.needsRegion));
  let start = $state('');
  let end = $state('');
  let product = $state('');
  let regionMode = $state<'anywhere' | 'view' | 'point' | 'draw' | 'bounds'>('anywhere');
  let pickedRegion = $state<ObservationArchiveQuery['region']>();
  /** The body the picks were made on; a pick never carries over to another target. */
  let pickedBody = '';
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
  /** What the checks of this page's records found, so each keeps matching its scene record by the verified body. */
  let checked = $state.raw<ReadonlyMap<string, ArchiveDetails>>(new Map());
  // Provenance from a provider's optional checks, which run beside (never ahead of) the details' actions.
  let refinedNote = $state<string | null>(null);
  let refining: AbortController | null = null;
  function stopRefining() {
    refining?.abort();
    refining = null;
    refinedNote = null;
  }
  let status = $state('');
  let error = $state('');
  let notice = $state('');
  let pending: AbortController | null = null;
  let stopPicking: (() => void) | undefined;
  let picking = $state(false);
  /** Body-fixed picks: the committed region's, and the corner placed while picking. */
  let regionPicks = $state<SurfaceLonLat[]>([]);
  let pickDraft = $state<SurfaceLonLat[]>([]);
  let pickHover = $state<SurfaceLonLat | null>(null);
  let pickMessage = $state('');
  const sceneRows = $derived(new Map(loadedObservations().filter(row => row.record.runtimeSource)
    .map(row => [row.record.runtimeSource, row.record])));
  const selectedRow = $derived(provider && selected ? archiveSceneRow(sceneRows, provider, selected, details ?? undefined) : undefined);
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
    try { renderer.setArchiveFootprintPreview(record && footprintOf(record, info)); }
    catch { renderer.setArchiveFootprintPreview(null); }
  }

  /** A provider's footprint for a record, or none when it cannot place one. Rendering reads this, so it never throws. */
  function footprintOf(record: ArchiveObservation, info?: ArchiveDetails) {
    try { return provider?.previewFootprint?.(record, info) ?? null; } catch { return null; }
  }

  const boundRenderer = untrack(getRenderer);
  onDestroy(() => { cancel(); stopRefining(); observationRegion.overlay = null; if (getRenderer() === boundRenderer) preview(null); });
  $effect(() => { if (!active) { cancel(); stopRefining(); preview(null); } });

  /** The search region on its target while Discover is open: the one being edited, else the one searched. */
  const regionOverlay = $derived.by((): RegionOverlay | null => {
    if (!active || !provider) return null;
    if (!editingSearch) {
      return query?.region && !query.allTargets ? { body: query.target, region: query.region,
        points: query.region === pickedRegion ? regionPicks : [], preview: null, hover: null } : null;
    }
    if (!regionAvailable) return null;
    const draft = picking && regionMode === 'draw' && pickDraft[0] && pickHover ? cornerRegion(pickDraft[0], pickHover) : null;
    const region = regionMode === 'point' || regionMode === 'draw' ? pickedRegion ?? null
      : regionMode === 'bounds' ? enteredRegion() : null;
    if (!region && !picking) return null;
    return { body: selectedTarget, region, preview: draft, hover: picking ? pickHover : null,
      points: picking ? pickDraft : regionMode === 'point' || regionMode === 'draw' ? regionPicks : [] };
  });
  $effect(() => { observationRegion.overlay = regionOverlay; });

  function enteredRegion() {
    const bounds = { west, east, south, north };
    return validRegion(bounds) ? bounds : null;
  }

  /** Forget the spatial filter's picks: on a target, region mode or scene change. */
  function clearRegionPicks() {
    stopPicking?.();
    pickedRegion = undefined;
    pickedBody = '';
    regionPicks = [];
    pickMessage = '';
  }

  // The effective target can change without a provider reset (it follows the
  // tracked body until one is chosen): drop picks made on the previous body.
  $effect(() => {
    const body = selectedTarget;
    untrack(() => { if (body !== pickedBody && (pickedBody || picking)) clearRegionPicks(); });
  });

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
      clearRegionPicks();
      reset();
    });
  });

  function reset() {
    cancel();
    stopRefining();
    preview(null);
    editingSearch = true;
    page = null; query = null; selected = null; details = null; checked = new Map(); error = ''; notice = '';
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
      page = null; selected = null; details = null; checked = new Map();
      stopRefining();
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
    if (!regionAvailable) region = undefined;
    else if (regionMode === 'view') region = surfaceSearchRegion(renderer, selectedTarget);
    else if (regionMode === 'point' || regionMode === 'draw') region = pickedBody === selectedTarget ? pickedRegion : undefined;
    else if (regionMode === 'bounds') region = { west: west ?? NaN, east: east ?? NaN, south: south ?? NaN, north: north ?? NaN };
    if (regionAvailable && regionMode !== 'anywhere' && !region) {
      error = regionMode === 'view' ? `Put ${selectedTarget} in view to search the visible surface.`
        : regionMode === 'bounds' ? 'Enter valid longitude and latitude bounds.'
          : `Pick ${regionMode === 'draw' ? 'two corners' : 'a point'} on ${selectedTarget} first.`;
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
    // An exact product ID is found wherever it is in the mission; only a UTC
    // range the user chose narrows it, not the implicit near-clock window.
    const productId = product.trim();
    if (timeMode === 'near' && !productId && Number.isFinite(vs.et)) {
      try { from = format(vs.et - 12 * 3600); to = format(vs.et + 12 * 3600); }
      catch { error = 'The current clock could not be converted to UTC.'; return; }
    }
    const replayOnly = timeMode === 'replay' && p.supportsReplay;
    target = selectedTarget;
    previous = [];
    search(p, { target: allTargets ? '' : selectedTarget, ...(allTargets ? { allTargets: true } : {}), start: timeMode === 'custom' || timeMode === 'near' ? from || undefined : undefined,
      end: timeMode === 'custom' || timeMode === 'near' ? to || undefined : undefined,
      detector: detector || undefined, product: productId || undefined, offset: 0,
      region, spatialMatch: p.supportsContainment && region ? spatialMatch : undefined,
      sort: p.supportsResolutionSort && !allTargets ? sort : undefined,
      maxResolutionM: p.supportsResolutionFilter && !allTargets ? maxResolutionM : undefined,
      illumination: p.illuminationFilters?.length ? $state.snapshot(illumination) : undefined, replayOnly });
  }

  /**
   * Pick the spatial filter on the target's surface with the scene's surface
   * pointer tool: clicks pick (drags still move the camera), and the picks are
   * body-fixed, so they stay put as the camera or clock moves. A click off the
   * target keeps picking. Esc drops a placed first corner, then stops picking.
   */
  function pickRegion() {
    const renderer = getRenderer();
    if (!renderer) return;
    stopPicking?.();
    if (edits.tool) setDrawTool(null);
    cancelAppearancePick();
    cancelSitePick();
    setProbeActive(false);
    cancelMeasurementPick();
    const body = selectedTarget;
    const mode = regionMode;
    pickDraft = []; pickHover = null; pickMessage = '';
    pickedBody = body;
    renderer.setSurfacePointerTool({
      pick(x, y) {
        const at = surfaceLonLat(renderer, body, x, y);
        if (!at) { pickMessage = `Missed ${body}. Click on its surface.`; return; }
        pickMessage = '';
        if (mode === 'draw' && !pickDraft.length) { pickDraft = [at]; return; }
        const points = [...pickDraft, at];
        pickedRegion = mode === 'draw' ? cornerRegion(points[0]!, at) : pointRegion(at);
        regionPicks = points;
        error = '';
        stopPicking?.();
      },
      preview(x, y) {
        pickHover = surfaceLonLat(renderer, body, x, y);
        renderer.setHoveredBody(null);
      },
    });
    const pickMode: RegionPickMode = {
      escape() {
        pickMessage = '';
        if (pickDraft.length) pickDraft = [];
        else stopPicking?.();
        return true;
      },
      stop: () => stopPicking?.(),
    };
    claimRegionPick(pickMode);
    picking = true;
    stopPicking = () => {
      stopPicking = undefined;
      releaseRegionPick(pickMode);
      if (getRenderer() === renderer) renderer.setSurfacePointerTool(null);
      picking = false;
      pickDraft = []; pickHover = null;
      // A pick stopped before it committed leaves no body behind.
      if (!pickedRegion) pickedBody = '';
    };
  }

  function inspect(record: ArchiveObservation) {
    selected = record;
    details = null;
    stopRefining();
    preview(record);
    const p = provider;
    if (!p) return;
    void run('Checking product and geometry…', async signal => {
      const result = await p.inspect(record, signal);
      signal.throwIfAborted();
      details = result;
      checked = new Map(checked).set(record.id, result);
      preview(record, result);
      if (result.refine) {
        const request = new AbortController();
        refining = request;
        result.refine(request.signal).then(note => {
          if (refining === request && details === result) refinedNote = note;
        }, () => {});
      }
    });
  }

  function act(record: ArchiveObservation, info: ArchiveDetails, action: 'surface' | 'footprint' | 'fly' | 'replay' | 'keep') {
    const p = provider;
    const renderer = getRenderer();
    if (!renderer || !p) return;
    void run(action === 'replay' ? 'Preparing replay geometry…' : 'Preparing observation…', async signal => {
      const existing = archiveSceneRow(sceneRows, p, record, info);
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
      removeArchiveObservation(renderer, row.runtimeSource);
      preview(null);
    }
    displayRevision++;
  }

  function regionLabel(r: NonNullable<ObservationArchiveQuery['region']>) {
    const deg = (v: number) => `${Number(v.toFixed(2))}°`;
    const lon = r.west === 0 && r.east === 360 ? 'all longitudes' : `${deg(r.west)}–${deg(r.east)}E`;
    return `${lon}, ${deg(r.south)} to ${deg(r.north)}`;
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
      <select class="field" aria-label="Target" value={selectedTarget} onchange={e => { target = e.currentTarget.value; detector = ''; clearRegionPicks(); reset(); }}>
        {#if allTargetsAvailable}<option value={ALL_TARGETS}>All targets</option>{/if}
        {#each targets as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    </label>
    {#if provider.detectors?.length}
      <label class="ui-helper text-text-secondary">Instrument
        <select class="field" aria-label="Instrument" bind:value={detector}>
          <option value="">All {provider.name}</option>
          {#each provider.detectors ?? [] as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      </label>
    {/if}
    <label class="ui-helper text-text-secondary">Time
      <select class="field" aria-label="Archive time" value={timeMode} onchange={e => time = e.currentTarget.value}>
        {#if provider.supportsReplay && !allTargets}<option value="replay">Replay coverage</option>{/if}
        {#if !allTargets}<option value="all">Entire archive</option>{/if}
        <option value="near">Within 12 hours of the clock</option>
        <option value="custom">Custom UTC range</option>
      </select>
    </label>
    {#if regionAvailable}
      <label class="ui-helper text-text-secondary">Region
        <select class="field" aria-label="Region" bind:value={regionMode} onchange={clearRegionPicks}>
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
    {#if allTargets}
      <p class="col-span-2 ui-helper text-text-secondary" data-all-targets-note>Rows show each exposure’s archive target. Region and resolution filters need a single target.</p>
    {/if}
    {#if regionAvailable && (regionMode === 'point' || regionMode === 'draw')}
      <div class="col-span-2 flex flex-wrap items-center gap-1" data-region-pick>
        {#if picking}
          <Button size="sm" variant="outline" onclick={() => stopPicking?.()}>Cancel picking</Button>
        {:else}
          <Button size="sm" variant="outline" onclick={pickRegion}>{pickedRegion ? regionMode === 'draw' ? 'Redraw region' : 'Pick a different location'
            : regionMode === 'draw' ? 'Choose region corners' : 'Pick on surface'}</Button>
          {#if pickedRegion}<Button size="sm" variant="ghost" onclick={clearRegionPicks}>Clear</Button>{/if}
        {/if}
        <span class="ui-helper min-w-0 text-text-secondary" role="status">{pickMessage || (picking
          ? `${regionMode === 'draw' ? pickDraft.length ? 'Click the opposite corner.' : 'Click the first corner.' : `Click on ${selectedTarget}.`} Drag to move the camera. Esc to ${pickDraft.length ? 'drop the corner' : 'stop'}.`
          : pickedRegion ? regionLabel(pickedRegion) : '')}</span>
      </div>
    {/if}
    {#if regionAvailable && regionMode === 'bounds'}
      <label class="ui-helper text-text-secondary">West (°E)<input class="field" type="number" step="any" bind:value={west} /></label>
      <label class="ui-helper text-text-secondary">East (°E)<input class="field" type="number" step="any" bind:value={east} /></label>
      <label class="ui-helper text-text-secondary">South (°)<input class="field" type="number" step="any" bind:value={south} /></label>
      <label class="ui-helper text-text-secondary">North (°)<input class="field" type="number" step="any" bind:value={north} /></label>
    {/if}
    <div class="col-span-2 flex items-end gap-1">
      <label class="ui-helper min-w-0 flex-1 text-text-secondary">Product ID<input class="field" placeholder="Exact archive ID" bind:value={product} /></label>
      <Button size="sm" variant="secondary" type="submit">Find observations</Button>
      {#if compatible.length > 1 || !allTargets && (provider.supportsResolutionSort || provider.supportsResolutionFilter) ||
        provider.illuminationFilters?.length || provider.supportsContainment && regionAvailable && regionMode !== 'anywhere'}
        <Popover.Root>
          <Popover.Trigger class="grid size-8 shrink-0 place-items-center rounded text-text-secondary hover:bg-surface-3"
            aria-label="Search options" title="Search options"><SlidersHorizontal size={16} /></Popover.Trigger>
          <Popover.Content role="dialog" aria-label="Search options" align="end" class="ui-body max-h-[min(60vh,24rem)] max-w-[calc(100cqw-24px)] overflow-y-auto">
            {#if compatible.length > 1}
              <label>Archive <select class="field" bind:value={archive} onchange={() => { detector = ''; reset(); }}>
                {#each compatible as p (p.id)}<option value={p.id}>{p.name}{p.archiveName ? ` · ${p.archiveName}` : ''}</option>{/each}
              </select></label>
            {/if}
            {#if provider.supportsResolutionSort && !allTargets}
              <label>Sort archive results<select class="field" bind:value={sort}>
                <option value="time">Acquisition time</option><option value="resolution">Finest published resolution</option>
              </select></label>
            {/if}
            {#if provider.supportsResolutionFilter && !allTargets}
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
            {#if provider.supportsContainment && regionAvailable && regionMode !== 'anywhere'}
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
  {@const summary = [query.allTargets ? 'All targets' : query.target, query.detector, query.product,
      query.region ? regionLabel(query.region) : ''].filter(Boolean).join(' · ')}
  <div class="flex items-center justify-between gap-1">
    <span class="ui-helper min-w-0 truncate text-text-secondary" title={summary}>{summary}</span>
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
      {@const scene = archiveSceneRow(sceneRows, p, record, checked.get(record.id))}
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
        <button class="result ui-body" aria-pressed={selectedNow} title={`${record.id} · ${[q.allTargets ? record.target : '', resolution, display,
          availability ? replayLabel[availability.replay] : '', availability?.projectionReason].filter(Boolean).join(' · ')}`}
          onclick={() => inspect(record)}
          onpointerenter={() => preview(record, selectedNow ? details ?? undefined : undefined)}
          onpointerleave={() => preview(selected, details ?? undefined)}>
          <ObservationThumbnail url={thumbnail} photo={active ? photoFor(record) : undefined} productId={record.id} />
          <span class="min-w-0 flex-1">
            <span class="block truncate font-medium">{record.id}</span>
            <span class="block truncate ui-helper text-text-secondary">
              {[q.allTargets ? record.target ?? 'Target unavailable' : '', formatArchiveTime(record.startTime, record.timeSystem).slice(0, 10),
                record.detector ?? record.instrument ?? p.name].filter(Boolean).join(' · ')}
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
  {@const target = loadedSelection?.target ?? surfaceRecord(record, info ?? {}).target ?? (allTargets ? '' : selectedTarget)}
  {@const hasLocation = loadedSelection ? observationLocationLabel(loadedSelection) === 'Go to location'
    : provider?.previewFootprint ? !!footprintOf(record, info ?? undefined) : !!record.footprint?.length}
  {@const canLocate = surface === 'image' || surface === 'footprint'}
  {@const canReplay = !!provider?.replay && (selectedAvailability?.replay === 'resident' || selectedAvailability?.replay === 'on-demand')}
  {@const canView = !!(loadedSelection?.exposure?.previewImage || info?.previewUrl || record.browseUrl || photoFor(record))}
  <section class="archive-selection" aria-label="Archive observation details">
    <div class="selection-header">
      <div class="min-w-0 flex-1">
        <h3 class="ui-body truncate font-medium" title={record.id}>{record.id}</h3>
        <p class="ui-helper truncate text-text-secondary">{[surfaceRecord(record, info ?? {}).target, record.detector ?? record.instrument ?? provider?.name,
          formatArchiveTime(record.startTime, record.timeSystem).slice(0, 10)].filter(Boolean).join(' · ')}</p>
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
    {#if (refinedNote ?? selectedAvailability?.projectionReason) && surface !== 'image'}
      <p class="ui-helper text-text-secondary">{refinedNote ?? selectedAvailability?.projectionReason}</p>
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
  {@const on = surfaceRecord(record, info ?? {})}
  <div class="grid min-w-0 gap-2">
  <ObservationProductId value={record.id} />
  {#if on.archiveTarget}<p>Intended target · {on.archiveTarget}</p>{/if}
  <p>{on.target ?? 'Target unavailable'} · Start {formatArchiveTime(record.startTime, record.timeSystem)}</p>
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
