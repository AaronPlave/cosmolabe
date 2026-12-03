<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { ImageryCompatibilityError } from '@cosmolabe/control';
  import type { ImageryBounds, ImageryDiscovery, ImageryDiscoveryPage, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration } from '@cosmolabe/control';
  import { Button } from '$lib/components/ui/button/index.js';
  import { classifyImageryCoverage } from '@cosmolabe/three';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import ImagerySourceDetails, { formatBounds } from './ImagerySourceDetails.svelte';
  import { ChevronLeft, ChevronRight, Crosshair, Info, Plus, RefreshCw } from 'lucide-svelte';
  import { addImagery, discoverImagery, imageryViewFilter, listImageryProviders } from '../lib/appearance-control';
  import { flyToRegion, getRenderer, sceneId, vs } from '../lib/viewer-state.svelte';

  let { body, frame, active, onback }: { body: string; frame: string; active: boolean; onback: () => void } = $props();
  const providers = $derived((void active, listImageryProviders(body)));
  let kind = $state(untrack(() => providers[0]?.id ?? 'wmts'));
  let url = $state('');
  let search = $state('');
  let rows = $state.raw<ImageryProduct[]>([]);
  let offset = $state(0);
  let pending = $state(false);
  let details = $state(false);
  let hovered = $state('');
  let focused = $state('');
  let showIncompatible = $state(false);
  let coverageFilter = $state('all');
  let categoryFilter = $state('all');
  let viewFilter = $state<ReturnType<typeof imageryViewFilter>>(null);
  let snapshot = $state<ImageryDiscoveryPage['catalog']>();
  const PAGE_SIZE = 40;
  const MAX_SEARCH_PAGES = 128;
  const MAX_AUTOMATIC_CHECKS = 16;
  let cached: { key: string; products: Map<string, ImageryProduct>; cursor: number | null; catalog?: ImageryDiscoveryPage['catalog']; pages: number } | undefined;
  let incomplete = $state(false);
  let browserRoot = $state<HTMLElement>();
  let listScroll = 0;
  let addRequest: AbortController | undefined;
  type Check = { status: 'checking' } | { status: 'checked'; product: ImageryProduct } | { status: 'failed'; message: string };
  const checks = new SvelteMap<string, Check>();
  let checksQueue: { controller: AbortController; waiting: string[]; automatic: number } | undefined;
  let checksInFlight = 0;
  let searchRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchDeferred = false;
  let resultsList = $state<HTMLUListElement>();
  let productId = $state('');
  let choice = $state(0);
  let policy = $state<'fixed' | 'follow-simulation' | 'latest'>('latest');
  let date = $state('');
  let projection = $state<'geographic' | 'web-mercator'>('geographic');
  let latitudeConvention = $state<'geodetic' | 'planetocentric'>('geodetic');
  let manual = $state(false);
  let radiusMeters = $state<number>();
  let scaleReferenceRadiusMeters = $state<number>();
  let matrixProjection = $state<PlanetaryWmtsRegistration['projection'] | ''>('');
  let axisOrder = $state<PlanetaryWmtsRegistration['axisOrder'] | ''>('');
  let matrixLatitude = $state<PlanetaryWmtsRegistration['latitudeConvention'] | ''>('');
  let originLongitude = $state<number>();
  let originLatitude = $state<number>();
  let standardParallel = $state<number>();
  let levels = $state(8);
  let minZoom = $state(0);
  let tileSize = $state(256);
  let west = $state<number>();
  let south = $state<number>();
  let east = $state<number>();
  let north = $state<number>();
  let registered = $state(false);
  let message = $state('');
  let busy = $state(false);
  let searched = $state(false);
  $effect(() => {
    if (!active) return;
    untrack(() => {
      startChecks();
      if (searchDeferred || (!searched && kind !== 'wmts' && !custom) || (cached?.cursor != null && !incomplete)) void find(false);
      else if (productId && selected?.requiresInspection && !checks.has(productId)) queueCheck(productId, true);
    });
    return () => {
      stopSearch();
      stopChecks();
      addRequest?.abort();
    };
  });

  let custom = $derived(kind === 'xyz' || kind === 'tms');
  let planetary = $derived(kind === 'wmts' && body.toLowerCase() !== 'earth');
  let bounds = $derived<ImageryBounds | undefined>(west !== undefined && south !== undefined && east !== undefined && north !== undefined
    ? [west, south, east, north] : undefined);
  let incompleteBounds = $derived(!bounds && [west, south, east, north].some(value => value !== undefined));
  let selected = $derived(productWithCheck(rows.find(p => p.id === productId)));
  let selectedCheck = $derived(checks.get(productId));
  let needsInspection = $derived(!!selected?.requiresInspection);
  let availableGrids = $derived(selected?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? []);
  let gridIndex = $state(0);
  let grid = $derived(availableGrids[gridIndex]);
  let format = $state('');
  let selectedChoice = $derived(selected?.choices[choice]);
  let advertisedCoverage = $derived(grid?.bounds ?? selected?.bounds);
  let sourceCoverage = $derived(classifyImageryCoverage(advertisedCoverage));
  let registrationRequired = $derived(planetary && !!grid && !grid.registration);
  let assumedFrame = $derived(planetary && !!grid?.registration && !manual && !!frame);
  let manualGrid = $derived.by((): PlanetaryWmtsRegistration | undefined => {
    if ((!manual && !registrationRequired) || !grid || !frame || !matrixProjection || !axisOrder || !matrixLatitude || radiusMeters === undefined || radiusMeters <= 0) return;
    const isAngular = matrixProjection === 'geographic';
    if (!isAngular && (originLongitude === undefined || originLatitude === undefined || standardParallel === undefined)) return;
    return {
      body, frame, crs: grid.crs, matrixSet: grid.matrixSet, radiusMeters, projection: matrixProjection,
      units: isAngular ? 'degrees' : 'metres',
      axisOrder, longitudeConvention: 'east-positive-180', latitudeConvention: matrixLatitude,
      ...(isAngular && scaleReferenceRadiusMeters !== undefined ? { scaleReferenceRadiusMeters } : {}),
      ...(!isAngular ? { origin: [originLongitude!, originLatitude!] as [number, number], standardParallel: standardParallel! } : {}),
    };
  });
  let canAdd = $derived(kind === 'wmts' && planetary
    ? !!grid && !!frame && !!format && (manual || registrationRequired ? !!manualGrid : !!grid.registration)
    : !!selected && !selected.unavailable && !needsInspection);

  function productWithCheck(product?: ImageryProduct) {
    const check = product && checks.get(product.id);
    return check?.status === 'checked' ? check.product : product;
  }

  function productBounds(product: ImageryProduct) {
    return product.bounds ?? product.wmtsGrids?.find(grid => !grid.unavailable && grid.bounds)?.bounds ?? null;
  }

  function coverageKind(bounds: ImageryBounds | null) {
    const coverage = classifyImageryCoverage(bounds);
    if (!coverage) return 'unknown';
    return coverage.nearGlobal ? 'global' : 'regional';
  }

  const categoryLabels = {
    optical: 'Optical', radar: 'Radar', thermal: 'Thermal', 'rendered-relief': 'Rendered relief', other: 'Other / unknown',
  };

  function rowSummary(product: ImageryProduct) {
    const coverage = coverageKind(productBounds(product));
    return [
      coverage === 'global' ? 'Global / near-global' : coverage === 'regional' ? 'Regional' : 'Coverage unknown',
      product.details?.category ? categoryLabels[product.details.category] : product.details?.productType,
      product.resolutionMeters ? `${Number(product.resolutionMeters.toPrecision(3))} m/px` : '',
    ].filter(Boolean).join(' · ');
  }

  // Keep a row in place while the user is interacting with it, even if its
  // background check just found an incompatibility.
  const spatialMatches = $derived(rows.filter(product => {
    const bounds = productBounds(product);
    if (viewFilter && !((bounds && viewFilter(bounds))
      || product.wmtsGrids?.some(grid => !grid.unavailable && grid.bounds && viewFilter?.(grid.bounds)))) return false;
    if (coverageFilter !== 'all' && coverageKind(bounds) !== coverageFilter) return false;
    if (categoryFilter !== 'all' && (product.details?.category ?? 'other') !== categoryFilter) return false;
    return true;
  }));
  const matches = $derived(spatialMatches.filter(product => {
    // A planetary grid that needs manual registration is still configurable.
    return showIncompatible || (planetary && product.wmtsGrids?.some(grid => !grid.unavailable && grid.formats.length))
      || product.id === focused || product.id === hovered || !productWithCheck(product)?.unavailable;
  }));
  const pageStart = $derived(Math.min(offset, Math.max(0, Math.floor((matches.length - 1) / PAGE_SIZE) * PAGE_SIZE)));
  const products = $derived(matches.slice(pageStart, pageStart + PAGE_SIZE));

  function stopSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    pending = false;
  }

  function stopChecks() {
    checksQueue?.controller.abort();
    checksQueue = undefined;
    for (const [id, check] of checks) if (check.status === 'checking') checks.delete(id);
  }

  function startChecks() {
    if (!checksQueue) checksQueue = { controller: new AbortController(), waiting: [], automatic: 0 };
  }

  function clearResults() {
    stopSearch();
    searchDeferred = false;
    stopChecks();
    startChecks();
    checks.clear();
    west = south = east = north = undefined;
    search = '';
    cached = undefined;
    snapshot = undefined;
    incomplete = false;
    rows = [];
    details = false;
    productId = hovered = focused = '';
    choice = 0;
    searched = false;
    message = '';
    registered = false;
    offset = 0;
  }

  async function find(refresh: boolean) {
    stopSearch();
    searchDeferred = false;
    const controller = new AbortController();
    searchRequest = controller;
    const source: ImageryDiscovery = kind === 'wmts' ? { kind, url: url.trim() } : { kind: 'provider', provider: kind };
    const scene = sceneId();
    const query = search;
    const key = JSON.stringify([scene, body, source, query]);
    if (refresh || cached?.key !== key) {
      stopChecks();
      startChecks();
      if (refresh) checks.clear();
      cached = { key, products: new Map(), cursor: 0, pages: 0 };
      rows = [];
      productId = '';
      offset = 0;
    }
    const scan = cached;
    pending = true;
    incomplete = false;
    message = '';
    try {
      while (scan.cursor !== null && scan.pages < MAX_SEARCH_PAGES) {
        const result = await discoverImagery(body, source, {
          query, offset: scan.cursor, limit: PAGE_SIZE, refresh: refresh && scan.pages === 0, scene, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        scan.pages++;
        scan.catalog = result.catalog ?? scan.catalog;
        snapshot = scan.catalog;
        for (const product of result.products) scan.products.set(product.id, product);
        scan.cursor = result.nextOffset;
        rows = [...scan.products.values()];
        searched = true;
        // Give the panel and input a chance to update even when every page is cached.
        if (scan.cursor !== null) await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (controller.signal.aborted) return;
      }
      incomplete = scan.cursor !== null;
      if (kind === 'wmts' && !query && rows.length === 1 && matches.length === 1 && !incomplete && !productId) openDetails(rows[0].id);
    } catch (error) {
      if (!controller.signal.aborted) {
        incomplete = true;
        searched = true;
        if (!selected) { details = false; productId = ''; }
        message = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (searchRequest === controller) pending = false;
    }
  }

  function changePage(start: number) {
    if (checksQueue) checksQueue.automatic = 0;
    offset = start;
    focused = hovered = '';
    resultsList?.scrollTo(0, 0);
  }

  function queueSearch() {
    stopSearch();
    searchDeferred = true;
    details = false;
    productId = focused = hovered = '';
    rows = [];
    offset = 0;
    pending = true;
    searchTimer = setTimeout(() => void find(false), kind === 'wmts' ? 0 : 250);
  }

  function switchSource() {
    clearResults();
    if (kind !== 'wmts' && !custom) void find(false);
  }

  function navigateResults(event: KeyboardEvent) {
    if (!resultsList || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(resultsList.querySelectorAll<HTMLButtonElement>('.product-row'));
    const current = buttons.findIndex(button => button === event.currentTarget);
    const last = buttons.length - 1;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : Math.max(0, Math.min(last, current + (event.key === 'ArrowDown' ? 1 : -1)));
    event.preventDefault();
    buttons[index]?.focus();
  }

  function chooseGrid(index: number, grids = availableGrids) {
    gridIndex = index;
    const current = grids[index];
    format = current?.formats[0] ?? '';
    const known = current?.registration;
    radiusMeters = known?.radiusMeters;
    scaleReferenceRadiusMeters = known?.scaleReferenceRadiusMeters;
    matrixProjection = known?.projection ?? '';
    axisOrder = known?.axisOrder ?? '';
    matrixLatitude = known?.latitudeConvention ?? '';
    originLongitude = known?.origin?.[0];
    originLatitude = known?.origin?.[1];
    standardParallel = known?.standardParallel;
    manual = false;
  }

  function choose(id: string) {
    productId = id;
    choice = 0;
    message = '';
    const product = productWithCheck(rows.find(p => p.id === id));
    if (product?.requiresInspection && !checks.has(id)) queueCheck(id, true);
    const time = product?.time;
    date = time?.defaultDate ?? time?.end ?? '';
    west = south = east = north = undefined;
    if (!planetary) return;
    const grids = product?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? [];
    chooseGrid(Math.max(0, grids.findIndex(grid => grid.registration)), grids);
  }

  function scopeToView(on: boolean) {
    const filter = on ? imageryViewFilter(body) : null;
    if (on && !filter) {
      message = `Bring ${body} into view and try again.`;
      return;
    }
    viewFilter = filter;
    changePage(0);
  }

  function preview(id: string) {
    const product = productWithCheck(rows.find(row => row.id === id));
    return product ? productBounds(product) : null;
  }

  let latitude = $derived(selected?.details?.latitudeConvention ?? grid?.registration?.latitudeConvention ?? 'geodetic');
  $effect(() => {
    if (!active) return;
    const mesh = getRenderer()?.getBodyMesh(body);
    const id = hovered || focused || productId;
    const bounds = preview(id);
    const convention = id === productId ? latitude : rows.find(row => row.id === id)?.details?.latitudeConvention ?? 'geodetic';
    if (bounds && coverageKind(bounds) === 'regional') {
      mesh?.showImageryFootprint(bounds, convention);
      return () => mesh?.showImageryFootprint(null);
    }
  });

  function watchCompatibility(node: HTMLLIElement, product: ImageryProduct) {
    if (!product.requiresInspection) return;
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(entry => entry.isIntersecting) && !checks.has(product.id)) queueCheck(product.id);
    });
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }

  function openDetails(id: string) {
    listScroll = resultsList?.scrollTop ?? 0;
    choose(id);
    hovered = focused = '';
    details = true;
    void tick().then(() => browserRoot?.querySelector<HTMLButtonElement>('.details-back')?.focus());
  }

  async function backToResults() {
    details = false;
    await tick();
    resultsList?.scrollTo(0, listScroll);
    Array.from(resultsList?.querySelectorAll<HTMLButtonElement>('.product-row') ?? [])
      .find(node => node.dataset.product === productId)?.focus({ preventScroll: true });
  }

  function queueCheck(id: string, priority = false) {
    const queue = checksQueue;
    if (!queue || checks.get(id)?.status === 'checked' || !rows.some(row => row.id === id && row.requiresInspection)) return;
    const position = queue.waiting.indexOf(id);
    if (checks.get(id)?.status === 'checking' && position < 0) return;
    // Hiding rejected rows can expose more rows without any user action. Keep
    // that chain bounded and always allow an explicit inspection.
    if (!priority) {
      if (position >= 0 || queue.automatic >= MAX_AUTOMATIC_CHECKS) return;
      queue.automatic++;
    }
    if (position >= 0) queue.waiting.splice(position, 1);
    checks.set(id, { status: 'checking' });
    if (priority) queue.waiting.unshift(id);
    else queue.waiting.push(id);
    pumpChecks(queue);
  }

  function pumpChecks(queue: NonNullable<typeof checksQueue>) {
    if (queue.controller.signal.aborted) return;
    // A canceled inspection may still be waiting for a shared capabilities
    // request. Count that work until it settles, even across searches.
    while (checksInFlight < 2 && queue.waiting.length) {
      const id = queue.waiting.shift()!;
      const original = rows.find(product => product.id === id);
      if (!original) { checks.delete(id); continue; }
      checksInFlight++;
      const source = { kind: 'provider', provider: kind, product: id } as const;
      const signal = queue.controller.signal;
      void discoverImagery(body, source, { scene: sceneId(), signal }).then(({ products: [product] }) => {
        if (signal.aborted || !product) return;
        checks.set(id, { status: 'checked', product: { ...product, thumbnailUrl: product.thumbnailUrl ?? original.thumbnailUrl,
          bounds: product.bounds ?? original.bounds, details: { ...original.details, ...product.details } } });
        if (id === productId) {
          choice = 0;
          date = product.time?.defaultDate ?? product.time?.end ?? '';
        }
      }, error => {
        if (signal.aborted) return;
        const reason = error instanceof Error ? error.message : String(error);
        checks.set(id, error instanceof ImageryCompatibilityError
          ? { status: 'checked', product: { ...original, requiresInspection: false, unavailable: reason } }
          : { status: 'failed', message: reason });
      }).finally(() => {
        checksInFlight--;
        if (checksQueue) pumpChecks(checksQueue);
      });
    }
  }

  let addedRevision = $state(0);
  let layerTick = $derived((void vs.frameTick, Math.floor(performance.now() / 250)));
  let addedLayers = $derived.by(() => {
    void layerTick;
    void addedRevision;
    return getRenderer()?.getBodyMesh(body)?.imageryLayers ?? [];
  });
  function alreadyAdded(id: string) {
    return addedLayers.some(layer => layer.runtime?.provider === (kind === 'wmts' ? null : kind)
      && layer.runtime?.product === id && (kind !== 'wmts' || layer.source.endpoint === url.trim()));
  }

  async function add() {
    if (busy || (productId && alreadyAdded(productId))) return;
    let request: ImagerySelection;
    if (kind === 'xyz' || kind === 'tms') {
      if (!registered) return;
      if (incompleteBounds) {
        message = 'Enter all four coverage bounds or leave them all blank.';
        return;
      }
      request = { kind, template: url.trim(), body, projection, latitudeConvention, levels, minZoom, tileSize,
        ...(bounds ? { bounds } : {}) };
    } else if (kind === 'wmts') {
      if (!selected || !canAdd) return;
      if (incompleteBounds) {
        message = 'Enter all four coverage bounds or leave them all blank.';
        return;
      }
      const option = planetary && grid ? { matrixSet: grid.matrixSet, format } : selected.choices[choice];
      if (!option) return;
      request = { kind, url: url.trim(), layer: selected.id, matrixSet: option.matrixSet, format: option.format,
        ...(planetary && manualGrid ? { registration: manualGrid } : {}),
        ...(bounds ? { bounds } : {}),
        ...(selected.time ? { time: { policy, ...(policy === 'fixed' ? { date } : {}) } } : {}) };
    } else {
      if (!selected || !canAdd) return;
      const option = selected.choices[choice];
      request = { kind: 'provider', provider: kind, product: selected.id,
        ...(option ? { choice: { matrixSet: option.matrixSet, format: option.format } } : {}),
        ...(selected.time ? { time: { policy, ...(policy === 'fixed' ? { date } : {}) } } : {}) };
    }
    busy = true;
    message = '';
    const controller = new AbortController();
    addRequest = controller;
    try {
      const layer = await addImagery(body, request, { scene: sceneId(), signal: controller.signal });
      message = layer.visible ? `Added ${layer.name}` : `Added ${layer.name} with visibility off because the active imagery limit was reached.`;
      if (!controller.signal.aborted) addedRevision++;
    } catch (error) {
      if (!controller.signal.aborted) message = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet coverageFields(override: boolean)}
  <details class="rounded-md border border-border p-3">
    <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">{override ? 'Override coverage' : 'Regional coverage'}</summary>
    <div class="mt-3 grid grid-cols-2 gap-3">
      <label>West longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={west} /></label>
      <label>East longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={east} /></label>
      <label>South latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={south} /></label>
      <label>North latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={north} /></label>
    </div>
  </details>
{/snippet}

<section aria-label="Browse imagery for {body}" bind:this={browserRoot}>
  <nav class="mb-2">
    {#if details}
      <button class="surface-crumb-back details-back" onclick={backToResults}><ChevronLeft size={13} /> Browse imagery</button>
    {:else}
      <button class="surface-crumb-back" onclick={onback}><ChevronLeft size={13} /> {body} imagery</button>
    {/if}
  </nav>
<form onsubmit={(event) => { event.preventDefault(); if (custom || (details && selected)) void add(); else if (kind === 'wmts' && !searched) void find(false); }}>
  <fieldset disabled={busy} class="flex flex-col gap-3">
    {#if !details}
      <div class="flex items-end gap-1">
        <label class="min-w-0 flex-1">
          Source
          <select aria-label="Source" bind:value={kind} onchange={switchSource}>
            {#each providers as provider (provider.id)}
              <option value={provider.id}>{provider.label}</option>
            {/each}
            <option value="wmts">WMTS GetCapabilities</option>
            <option value="xyz">XYZ tile template</option>
            <option value="tms">TMS tile template</option>
          </select>
        </label>
        {#if !custom && (kind !== 'wmts' || searched)}
          <Button variant="ghost" size="icon-sm" aria-label="Refresh source" title="Refresh source" onclick={() => find(true)} disabled={pending}><RefreshCw /></Button>
        {/if}
      </div>
      {#if kind === 'wmts' || custom}
        <label>
          {kind === 'wmts' ? 'GetCapabilities URL' : 'Tile template'}
          <input type="text" required bind:value={url} oninput={clearResults} maxlength="4096"
            placeholder={kind === 'wmts' ? 'https://…/WMTSCapabilities.xml' : 'https://…/{z}/{x}/{y}.png'} />
        </label>
      {/if}
    {/if}

    {#if custom}
      <div class="grid grid-cols-2 gap-3">
        <label>
          Projection
          <select bind:value={projection}>
            <option value="geographic">Geographic</option>
            {#if body.toLowerCase() === 'earth'}<option value="web-mercator">Web Mercator</option>{/if}
          </select>
        </label>
        <label>
          Latitude
          <select bind:value={latitudeConvention}>
            <option value="geodetic">Geodetic</option>
            <option value="planetocentric">Planetocentric</option>
          </select>
        </label>
        <label>Levels <input type="number" min="1" max="23" step="1" required bind:value={levels} /></label>
        <label>Minimum zoom <input type="number" min="0" max={Math.max(0, levels - 1)} step="1" required bind:value={minZoom} /></label>
        <label>
          Tile size
          <select bind:value={tileSize}>
            {#each [128, 256, 512, 1024] as size (size)}<option value={size}>{size} px</option>{/each}
          </select>
        </label>
      </div>
      {@render coverageFields(false)}
      <label class="flex items-start gap-2">
        <input type="checkbox" bind:checked={registered} />
        <span>This raster uses {body}’s body-fixed coordinates, east-positive longitude from −180° to 180°, and {kind === 'tms' ? 'south' : 'north'}-origin tile rows.</span>
      </label>
    {:else}
      {#if !details && (kind !== 'wmts' || searched)}
        <label>
          Search layers
          <input type="search" bind:value={search} oninput={queueSearch} maxlength="128" placeholder="Name or description" />
        </label>
        <div class="grid grid-cols-2 gap-2">
          <label>Coverage
            <select aria-label="Coverage" bind:value={coverageFilter} onchange={() => changePage(0)}>
              <option value="all">All coverage</option>
              <option value="global">Global / near-global</option>
              <option value="regional">Regional</option>
              <option value="unknown">Unknown</option>
            </select>
          </label>
          <label>Product type
            <select aria-label="Product type" bind:value={categoryFilter} onchange={() => changePage(0)}>
              <option value="all">All types</option>
              {#each Object.entries(categoryLabels) as [value, label] (value)}
                <option {value}>{label}</option>
              {/each}
            </select>
          </label>
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <label class="flex items-center gap-2" title="Matches advertised bounds against the approximate visible reference surface.">
            <input type="checkbox" checked={!!viewFilter}
              onchange={event => { scopeToView(event.currentTarget.checked); event.currentTarget.checked = !!viewFilter; }} />
            In current view
          </label>
          {#if viewFilter}
            <Button variant="ghost" size="sm" onclick={() => scopeToView(true)}>Update view</Button>
          {/if}
        </div>
        <label class="flex items-center gap-2">
          <input type="checkbox" bind:checked={showIncompatible} onchange={() => changePage(0)} /> Show incompatible layers
        </label>
        <div class="text-xs text-text-secondary" aria-live="polite">
          {#if snapshot}<div>Dated subset · {snapshot.date} · {snapshot.indexedProducts} indexed layers</div>{/if}
          {#if products.length}
            {pageStart + 1}–{pageStart + products.length} of {matches.length} {pending || incomplete ? 'matches found' : viewFilter ? 'layers in view' : 'matches'}
          {:else if !pending && !incomplete}
            {snapshot ? 'No matches in the dated subset.' : viewFilter ? 'No layers with matching coverage in the current view.' : 'No matching layers.'}
          {/if}
          {#if pending}<div>Searching… {rows.length ? `${rows.length} layers checked` : ''}</div>{/if}
          {#if incomplete}<div>Search incomplete.</div>{/if}
        </div>
        {#if products.length}
          <ul class="results" bind:this={resultsList} aria-label="Matching imagery layers">
            {#each products as product (product.id)}
              {@const checked = productWithCheck(product) ?? product}
              {@const check = checks.get(product.id)}
              {@const added = alreadyAdded(product.id)}
              {@const simple = kind !== 'wmts' && !checked.unavailable && !checked.requiresInspection && !checked.time && checked.choices.length <= 1}
              <li use:watchCompatibility={product} onpointerenter={() => hovered = product.id}
                onpointerleave={() => hovered = ''} onfocusin={() => focused = product.id}
                onfocusout={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) focused = ''; }}>
                <button class="product-row" type="button" data-product={product.id} aria-pressed={product.id === productId}
                  onclick={() => openDetails(product.id)} onkeydown={navigateResults}>
                  <span class="thumbnail" aria-hidden="true">
                    {#if product.thumbnailUrl}
                      <img src={product.thumbnailUrl} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"
                        onerror={event => { event.currentTarget.setAttribute('hidden', ''); }} />
                    {/if}
                  </span>
                  <span class="result-content">
                    <span>{product.title}</span>
                    <small>{rowSummary(product)}</small>
                    {#if checked.unavailable}
                      <small class="row-reason text-warning" title={checked.unavailable}>{checked.unavailable}</small>
                    {:else if check?.status === 'failed'}
                      <small class="text-text-secondary">Compatibility check unavailable</small>
                    {:else if check?.status === 'checking'}
                      <small class="text-text-secondary">Checking…</small>
                    {/if}
                  </span>
                  <ChevronRight size={13} class="shrink-0" />
                </button>
                <span class="row-action-slot">
                  {#if added}
                    <span class="text-xs text-text-secondary">Added</span>
                  {:else if simple}
                    <Button variant="ghost" size="icon-sm" type="button" aria-label="Add {product.title}" title="Add layer"
                      onclick={() => { choose(product.id); void add(); }}><Plus /></Button>
                  {/if}
                </span>
              </li>
            {/each}
          </ul>
          {#if pageStart || matches.length > PAGE_SIZE}
            <div class="flex gap-2">
              <Button variant="outline" size="sm" disabled={!pageStart} onclick={() => changePage(pageStart - PAGE_SIZE)}>Previous</Button>
              <Button variant="outline" size="sm" disabled={pageStart + PAGE_SIZE >= matches.length} onclick={() => changePage(pageStart + PAGE_SIZE)}>Next</Button>
            </div>
          {/if}
        {/if}
      {/if}
      {#if details && selected}
        <h3 class="wrap-anywhere text-base leading-snug font-semibold">{selected.title}</h3>
        {#if advertisedCoverage && coverageKind(advertisedCoverage) === 'regional'}
          <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
            <span>Advertised coverage</span>
            {#if sourceCoverage?.localized}
              <Button type="button" variant="outline" size="sm" onclick={() => flyToRegion(body, advertisedCoverage!, latitude)}><Crosshair /> Go to coverage</Button>
            {/if}
          </div>
        {/if}
        {#if planetary && grid && !frame}
          <p role="status">This surface has no fixed frame for source registration.</p>
        {:else if planetary && grid && !grid.registration}
          <p role="status" class="text-warning">This grid requires an explicit coordinate registration.</p>
        {:else if selected.unavailable}
          <p role="status" class="text-warning">{selected.unavailable}</p>
        {/if}
        <div class="flex flex-wrap items-center gap-2">
          {#if alreadyAdded(selected.id)}
            <span class="text-xs text-text-secondary">Added</span>
          {:else if needsInspection}
            {#if selectedCheck?.status === 'failed'}
              <Button type="button" size="sm" onclick={() => queueCheck(productId, true)}>Retry compatibility check</Button>
            {:else}
              <span role="status" class="text-xs">Checking compatibility…</span>
            {/if}
          {:else if !selected.unavailable || canAdd || registrationRequired}
            <Button type="button" size="sm" disabled={busy || !canAdd} onclick={add}>Add layer</Button>
          {/if}
        </div>
        <ImagerySourceDetails>
          {#if selected.id !== selected.title}<dt>Product ID</dt><dd>{selected.id}</dd>{/if}
          {#if selected.description}<dt>Description</dt><dd>{selected.description}</dd>{/if}
          {#if kind === 'wmts'}<dt>Service URL</dt><dd>{url}</dd>{/if}
          {#if selected.attribution}<dt>Attribution</dt><dd>{selected.attribution}</dd>{/if}
          {#if selected.license}<dt>License</dt><dd>{selected.license}</dd>{/if}
          {#if selected.details?.mission}<dt>Mission</dt><dd>{selected.details.mission}</dd>{/if}
          {#if selected.details?.instrument}<dt>Instrument</dt><dd>{selected.details.instrument}</dd>{/if}
          {#if selected.details?.productType}<dt>Product type</dt><dd>{selected.details.productType}</dd>{/if}
          {#if selected.details?.projection}<dt>Projection</dt><dd>{selected.details.projection}</dd>{/if}
          {#if selected.details?.registration}<dt>Registration</dt><dd>{selected.details.registration}</dd>{/if}
          {#if selected.details?.index}<dt>Discovery</dt><dd>{selected.details.index}</dd>{/if}
          {#if grid || selectedChoice}
            <dt>Matrix set</dt><dd>{grid?.matrixSet ?? selectedChoice?.matrixSet}</dd>
            <dt>Image format</dt><dd>{grid ? format : selectedChoice?.format}</dd>
            <dt>Source CRS</dt><dd>{grid?.crs ?? selectedChoice?.crs}</dd>
          {/if}
          {#if assumedFrame}
            <dt>Fixed frame</dt>
            <dd class="flex items-baseline gap-1">
              <span class="min-w-0">{frame} (assumed)</span>
              <Popover.Root>
                <Popover.Trigger type="button" class="shrink-0 self-center rounded-sm p-1 text-text-secondary hover:text-text-primary focus-visible:outline-ring" aria-label="About the assumed frame">
                  <Info size={14} />
                </Popover.Trigger>
                <Popover.Content portalProps={{ disabled: true }} side="bottom" align="end" sideOffset={4} class="w-56 p-3 text-xs">
                  The service does not specify its exact body-fixed frame. Display assumes {frame}.
                </Popover.Content>
              </Popover.Root>
            </dd>
          {/if}
          {#if advertisedCoverage}
            <dt>Advertised coverage</dt>
            <dd title={`${advertisedCoverage.join(', ')} (W, S, E, N)`}>{sourceCoverage?.global ? 'Global' : formatBounds(advertisedCoverage)}</dd>
          {:else if selected.advertisedBounds?.length && planetary}
            <dt>Advertised bounds</dt>
            <dd>{#each selected.advertisedBounds as box}<div>{box.crs ?? 'CRS unspecified'} · {box.lower.join(', ')} to {box.upper.join(', ')}</div>{/each}</dd>
          {/if}
          {#if selectedChoice && !planetary}<dt>Finest grid spacing</dt><dd>{selectedChoice.finestGridMeters.toPrecision(3)} m/px</dd>{/if}
          {#if selected.resolutionMeters}<dt>Source resolution</dt><dd>{selected.resolutionMeters} m/px</dd>{/if}
          {#each selected.dimensions as dimension (dimension.id)}
            <dt>{dimension.id} default</dt><dd>{dimension.defaultValue}</dd>
          {/each}
        </ImagerySourceDetails>
        {#if kind === 'wmts' || selected.choices.length > 1}
          <details class="border-t border-border pt-2" open={registrationRequired}>
            <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">Advanced configuration</summary>
            <div class="mt-3 grid gap-3">
              {#if planetary && grid}
                {#if availableGrids.length > 1}<label>Tile matrix set
                  <select value={gridIndex} onchange={event => chooseGrid(Number(event.currentTarget.value))}>
                    {#each availableGrids as option, i (option.matrixSet)}
                      <option value={i}>{option.matrixSet} · {option.crs}</option>
                    {/each}
                  </select>
                </label>{/if}
                {#if grid.formats.length > 1}<label>Image format
                  <select bind:value={format}>
                    {#each grid.formats as type (type)}<option value={type}>{type}</option>{/each}
                  </select>
                </label>{/if}
                <details class="rounded-md border border-border p-3" open={registrationRequired}>
                  <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">{registrationRequired ? 'Required registration' : 'Override registration'}</summary>
                  <div class="mt-3 grid gap-3">
                    {#if !registrationRequired}
                      <label class="flex items-center gap-2 text-sm">
                        <input type="checkbox" bind:checked={manual} /> Use custom registration
                      </label>
                    {/if}
                    {#if manual || registrationRequired}
                      <fieldset aria-label="Planetary grid registration" class="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2">
                        <label>Reference radius (m) <input type="number" min="1" step="any" bind:value={radiusMeters} /></label>
                        <label>Projection
                          <select bind:value={matrixProjection}>
                            <option value="" disabled>Choose projection</option>
                            <option value="geographic">Geographic degrees</option>
                            <option value="equirectangular">Equirectangular metres</option>
                          </select>
                        </label>
                        <label>Origin axis order
                          <select bind:value={axisOrder}>
                            <option value="" disabled>Choose axis order</option>
                            <option value="east-north">East, north</option>
                            <option value="north-east">North, east</option>
                          </select>
                        </label>
                        <label>Latitude convention
                          <select bind:value={matrixLatitude}>
                            <option value="" disabled>Choose latitude convention</option>
                            <option value="geodetic">Geodetic</option>
                            <option value="planetocentric">Planetocentric</option>
                          </select>
                        </label>
                        {#if matrixProjection === 'equirectangular'}
                          <label>Origin longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={originLongitude} /></label>
                          <label>Origin latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={originLatitude} /></label>
                          <label>Standard parallel (°) <input type="number" min="-90" max="90" step="any" bind:value={standardParallel} /></label>
                        {:else if matrixProjection === 'geographic'}
                          <label>Scale reference radius (m) <input type="number" min="1" step="any" bind:value={scaleReferenceRadiusMeters} placeholder="Same as CRS radius" /></label>
                        {/if}
                      </fieldset>
                      <p class="text-xs text-text-secondary">Frame {frame} · east-positive longitude · north-origin rows · zero false easting and northing</p>
                    {/if}
                  </div>
                </details>
              {:else if selected.choices.length > 1}
                <label>Tile matrix set and format
                  <select bind:value={choice}>
                    {#each selected.choices as option, i (`${option.matrixSet}/${option.format}`)}
                      <option value={i}>{option.matrixSet} · {option.format} · {option.crs}</option>
                    {/each}
                  </select>
                </label>
              {/if}
              {#if kind === 'wmts'}{@render coverageFields(true)}{/if}
            </div>
          </details>
        {/if}
        {#if selected.time && (!selected.unavailable || grid)}
          <div class="text-xs">Service dates {selected.time.start} to {selected.time.end}</div>
          <label>Date policy
            <select bind:value={policy}>
              <option value="latest">Latest available</option>
              <option value="follow-simulation">Follow simulation</option>
              <option value="fixed">Fixed date</option>
            </select>
          </label>
          {#if policy === 'fixed'}<label>UTC date <input type="date" bind:value={date} min={selected.time.start} max={selected.time.end} /></label>{/if}
        {/if}
      {/if}
    {/if}
  </fieldset>
  {#if busy || (!searched && pending) || message || selectedCheck?.status === 'failed'}
    <p role="status" class="mt-3 wrap-anywhere">{busy || pending ? 'Checking imagery service…' : selectedCheck?.status === 'failed' ? selectedCheck.message : message}</p>
  {/if}
  {#if custom || (kind === 'wmts' && !searched)}
    <div class="mt-3 flex flex-wrap justify-end gap-2">
      {#if custom}
        <Button type="submit" disabled={busy || !registered}>Add layer</Button>
      {:else}
        <Button type="submit" disabled={pending}>Find layers</Button>
      {/if}
    </div>
  {/if}
</form>
</section>

<style>
  fieldset { min-width: 0; }
  label:not(.flex) { display: grid; gap: 0.25rem; min-width: 0; }
  input:not([type="checkbox"]), select {
    width: 100%; min-width: 0; padding: 0.35rem 0.5rem;
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-control);
    color: var(--color-text-primary);
  }
  .results { max-height: min(36dvh, 24rem); overflow: auto; border-block: 1px solid var(--color-border); }
  .results li { display: flex; align-items: center; min-width: 0; }
  .product-row { flex: 1; min-width: 0; display: flex; align-items: center; gap: 0.5rem; text-align: left; padding: 0.4rem 0.35rem; }
  .result-content { flex: 1; min-width: 0; display: grid; overflow-wrap: anywhere; }
  .result-content small { color: var(--color-text-secondary); }
  .result-content .row-reason { color: var(--color-warning); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .thumbnail { width: 2.75rem; height: 1.9rem; flex: none; border-radius: 0.25rem; background: var(--color-control); overflow: hidden; }
  .row-action-slot { width: 2.5rem; flex: none; display: flex; align-items: center; justify-content: center; }
  .thumbnail img { width: 100%; height: 100%; object-fit: contain; }
  .results li + li { border-top: 1px solid var(--color-border); }
  .product-row:hover, .product-row[aria-pressed="true"] { background: var(--color-control); }
</style>
