<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import { ImageryCompatibilityError } from '@cosmolabe/control';
  import type { ImageryBounds, ImageryDiscovery, ImageryDiscoveryPage, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration } from '@cosmolabe/control';
  import { Button } from '$lib/components/ui/button/index.js';
  import { classifyImageryCoverage } from '@cosmolabe/three';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import ImagerySourceDetails, { formatBounds } from './ImagerySourceDetails.svelte';
  import { Info, Pencil, RefreshCw } from 'lucide-svelte';
  import { addImagery, discoverImagery, imageryViewFilter, listImageryProviders } from '../lib/appearance-control';
  import { sceneId } from '../lib/viewer-state.svelte';

  let { body, frame, onadd }: { body: string; frame: string; onadd: () => void } = $props();
  const providers = $derived(listImageryProviders(body));
  let kind = $state('wmts');
  let url = $state('');
  let search = $state('');
  let products = $state<ImageryProduct[]>([]);
  let nextOffset = $state<number | null>(null);
  let offset = $state(0);
  let previousOffsets = $state<number[]>([]);
  let total = $state<number | null>(null);
  let soleProduct = $state(false);
  let pending = $state(false);
  let viewFilter = $state<ReturnType<typeof imageryViewFilter>>(null);
  const PAGE_SIZE = 40;
  const MAX_VIEW_SEARCH_PAGES = 128;
  let viewMatches: ImageryProduct[] = [];
  let viewCatalog: { key: string; products: ImageryProduct[] } | undefined;
  let viewScanned = $state(0);
  let viewIncomplete = $state(false);
  type Check = { status: 'checking' } | { status: 'checked'; product: ImageryProduct } | { status: 'failed'; message: string };
  const checks = new SvelteMap<string, Check>();
  let checksQueue: { controller: AbortController; waiting: string[]; active: number } | undefined;
  let searchRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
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
  const cancel = new AbortController();
  $effect(() => () => {
    cancel.abort();
    stopSearch();
  });

  let custom = $derived(kind === 'xyz' || kind === 'tms');
  let planetary = $derived(kind === 'wmts' && body.toLowerCase() !== 'earth');
  let bounds = $derived<ImageryBounds | undefined>(west !== undefined && south !== undefined && east !== undefined && north !== undefined
    ? [west, south, east, north] : undefined);
  let incompleteBounds = $derived(!bounds && [west, south, east, north].some(value => value !== undefined));
  let selected = $derived(productWithCheck(products.find(p => p.id === productId)));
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

  function stopSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    checksQueue = undefined;
    checks.clear();
    viewScanned = 0;
    pending = false;
  }

  function clearResults() {
    stopSearch();
    west = south = east = north = undefined;
    search = '';
    viewFilter = null;
    viewMatches = [];
    viewCatalog = undefined;
    viewIncomplete = false;
    products = [];
    productId = '';
    choice = 0;
    searched = false;
    message = '';
    registered = false;
    nextOffset = null;
    offset = 0;
    previousOffsets = [];
    total = null;
    soleProduct = false;
  }

  async function find(refresh: boolean, pageOffset = 0, previous: number[] = []) {
    stopSearch();
    const controller = new AbortController();
    searchRequest = controller;
    const source: ImageryDiscovery = kind === 'wmts' ? { kind, url: url.trim() } : { kind: 'provider', provider: kind };
    pending = true;
    message = '';
    try {
      const scene = sceneId();
      const query = search;
      const filter = viewFilter;
      if (refresh) viewCatalog = undefined;
      let result: ImageryDiscoveryPage;
      if (filter) {
        const key = JSON.stringify([scene, body, source, query]);
        const scanned = viewCatalog?.key === key ? viewCatalog.products : [];
        let cursor: number | null = viewCatalog?.key === key ? null : 0;
        viewScanned = scanned.length;
        viewIncomplete = false;
        for (let page = 0; cursor !== null && page < MAX_VIEW_SEARCH_PAGES; page++) {
          const received: ImageryDiscoveryPage = await discoverImagery(body, source,
            { query, offset: cursor, limit: PAGE_SIZE, refresh: refresh && page === 0, scene, signal: controller.signal });
          if (controller.signal.aborted) return;
          scanned.push(...received.products);
          viewScanned = scanned.length;
          cursor = received.nextOffset;
        }
        if (cursor === null) viewCatalog = { key, products: scanned };
        viewIncomplete = cursor !== null;
        const unique = new Map<string, ImageryProduct>();
        for (const product of scanned) {
          const bounds = product.bounds;
          if ((bounds && filter(bounds)) || product.wmtsGrids?.some(grid => !grid.unavailable && grid.bounds && filter(grid.bounds))) {
            unique.set(product.id, product);
          }
        }
        viewMatches = [...unique.values()];
        const following = PAGE_SIZE < viewMatches.length ? PAGE_SIZE : null;
        result = { products: viewMatches.slice(0, PAGE_SIZE), total: viewMatches.length, nextOffset: following, more: following !== null };
      } else {
        result = await discoverImagery(body, source, { query, offset: pageOffset, limit: PAGE_SIZE, refresh, scene, signal: controller.signal });
        if (controller.signal.aborted) return;
      }
      soleProduct = !query && !filter && pageOffset === 0 && result.products.length === 1 && !result.more;
      showResults(result, filter ? 0 : pageOffset, previous, controller);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (viewFilter) {
          viewMatches = [];
          viewIncomplete = true;
          showResults({ products: [], total: null, nextOffset: null, more: false }, 0, [], controller);
        }
        message = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (searchRequest === controller) pending = false;
    }
  }

  function showResults(result: ImageryDiscoveryPage, start: number, previous: number[], controller: AbortController) {
    checksQueue = { controller, waiting: [], active: 0 };
    products = result.products;
    resultsList?.scrollTo(0, 0);
    if (soleProduct) choose(products[0].id);
    else if (!products.some(product => product.id === productId)) productId = '';
    else choose(productId);
    nextOffset = result.nextOffset;
    offset = start;
    previousOffsets = previous;
    total = result.total;
    searched = true;
  }

  function changePage(start: number, previous: number[]) {
    if (!viewFilter) {
      void find(false, start, previous);
      return;
    }
    stopSearch();
    const controller = new AbortController();
    searchRequest = controller;
    const following = start + PAGE_SIZE < viewMatches.length ? start + PAGE_SIZE : null;
    showResults({
      products: viewMatches.slice(start, start + PAGE_SIZE), total: viewMatches.length, nextOffset: following, more: following !== null,
    }, start, previous, controller);
  }

  function queueSearch() {
    stopSearch();
    productId = '';
    pending = true;
    searchTimer = setTimeout(() => void find(false), kind === 'wmts' ? 0 : 250);
  }

  function navigateResults(event: KeyboardEvent) {
    if (!resultsList || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(resultsList.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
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
    const product = productWithCheck(products.find(p => p.id === id));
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
    productId = '';
    void find(false);
  }

  function watchCompatibility(node: HTMLButtonElement, product: ImageryProduct) {
    if (!product.requiresInspection) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      queueCheck(product.id);
      observer.disconnect();
    }, { root: node.closest('ul') });
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }

  function queueCheck(id: string, priority = false) {
    const queue = checksQueue;
    if (!queue || checks.get(id)?.status === 'checked') return;
    const position = queue.waiting.indexOf(id);
    if (checks.get(id)?.status === 'checking' && position < 0) return;
    if (position >= 0) queue.waiting.splice(position, 1);
    checks.set(id, { status: 'checking' });
    if (priority) queue.waiting.unshift(id);
    else queue.waiting.push(id);
    pumpChecks(queue);
  }

  function pumpChecks(queue: NonNullable<typeof checksQueue>) {
    if (queue.controller.signal.aborted) return;
    while (queue.active < 2 && queue.waiting.length) {
      const id = queue.waiting.shift()!;
      const original = products.find(product => product.id === id);
      if (!original) continue;
      queue.active++;
      const source = { kind: 'provider', provider: kind, product: id } as const;
      const signal = queue.controller.signal;
      void discoverImagery(body, source, { scene: sceneId(), signal }).then(({ products: [product] }) => {
        if (signal.aborted || !product) return;
        checks.set(id, { status: 'checked', product });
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
        queue.active--;
        pumpChecks(queue);
      });
    }
  }

  async function add() {
    if (busy || pending) return;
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
    try {
      const layer = await addImagery(body, request, { scene: sceneId(), signal: cancel.signal });
      message = layer.visible ? `Added ${layer.name}` : `Added ${layer.name} with visibility off because the active imagery limit was reached.`;
      onadd();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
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

<form onsubmit={(event) => { event.preventDefault(); void (custom || searched ? add() : find(false)); }}>
  <fieldset disabled={busy} class="flex flex-col gap-4">
    {#if searched && !custom}
      <div class="flex items-center gap-1">
        <span class="min-w-0 flex-1 truncate text-text-secondary" title={kind === 'wmts' ? url : undefined}>{kind === 'wmts' ? new URL(url).hostname : providers.find(p => p.id === kind)?.label}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Edit source" title="Edit source" onclick={clearResults}><Pencil /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Refresh source" title="Refresh source" onclick={() => find(true)} disabled={pending}><RefreshCw /></Button>
      </div>
    {:else}
      <label>
        Source
        <select bind:value={kind} onchange={clearResults}>
          <option value="wmts">WMTS GetCapabilities</option>
          <option value="xyz">XYZ tile template</option>
          <option value="tms">TMS tile template</option>
          {#each providers as provider (provider.id)}
            <option value={provider.id}>{provider.label}</option>
          {/each}
        </select>
      </label>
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
      {#if searched && !soleProduct}
        <label>
          Search layers
          <input type="search" bind:value={search} oninput={queueSearch} maxlength="128" placeholder="Name or description" />
        </label>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <label class="flex items-center gap-2" title="Matches advertised bounds against the approximate visible reference surface. Layers without geographic bounds are omitted.">
            <input type="checkbox" checked={!!viewFilter} disabled={pending && !viewFilter}
              onchange={event => { scopeToView(event.currentTarget.checked); event.currentTarget.checked = !!viewFilter; }} />
            In current view
          </label>
          {#if viewFilter}
            <Button variant="ghost" size="sm" disabled={pending} onclick={() => scopeToView(true)}>Update view</Button>
          {/if}
        </div>
        <div class="text-xs" aria-live="polite">
          {#if pending}
            {viewFilter && viewScanned ? `Searching current view… ${viewScanned} layers checked` : 'Searching…'}
          {:else if viewFilter}
            {#if products.length}
              {offset + 1}–{offset + products.length} of {total} layers in view
            {:else if !viewIncomplete}
              No layers with matching coverage in the current view.
            {/if}
            {#if viewIncomplete}Search incomplete.{/if}
          {:else if products.length}{offset + 1}–{offset + products.length}{total !== null ? ` of ${total}` : ''} matches
          {:else}No matching layers.
          {/if}
        </div>
        {#if products.length}
          {#key products}
            <ul class="results" bind:this={resultsList} aria-label="Matching imagery layers" aria-busy={pending}>
              {#each products as product (product.id)}
                {@const checked = productWithCheck(product) ?? product}
                {@const check = checks.get(product.id)}
                <li><button type="button" aria-pressed={product.id === productId} disabled={pending} use:watchCompatibility={product}
                  onkeydown={navigateResults} onclick={() => choose(product.id)}>
                  {#if product.thumbnailUrl}
                    <img src={product.thumbnailUrl} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"
                      onerror={event => { event.currentTarget.setAttribute('hidden', ''); }} />
                  {/if}
                  <span class="result-content">
                    <span>{product.title}</span>
                    {#if checked.unavailable}
                      <small class={planetary && checked.wmtsGrids?.some(grid => !grid.unavailable && grid.formats.length) ? 'text-text-secondary' : 'text-warning'}>{checked.unavailable}</small>
                    {:else if check?.status === 'failed'}
                      <small class="text-text-secondary">Compatibility check unavailable</small>
                    {:else if checked.requiresInspection}
                      <small class="text-text-secondary">{check?.status === 'checking' ? 'Checking compatibility…' : 'Compatibility pending'}</small>
                    {:else}
                      <small class="text-text-secondary">Compatible</small>
                    {/if}
                  </span>
                </button></li>
              {/each}
            </ul>
          {/key}
        {/if}
        {#if offset || nextOffset !== null}
          <div class="flex gap-2">
            <Button variant="outline" size="sm" disabled={pending || !offset} onclick={() => changePage(previousOffsets.at(-1) ?? 0, previousOffsets.slice(0, -1))}>Previous</Button>
            <Button variant="outline" size="sm" disabled={pending || nextOffset === null} onclick={() => changePage(nextOffset ?? 0, [...previousOffsets, offset])}>Next</Button>
          </div>
        {/if}
      {/if}
      {#if selected}
        {#if soleProduct}
          <div class="flex items-center gap-3">
            {#if selected.thumbnailUrl}
              <img class="sole-preview" src={selected.thumbnailUrl} alt="" decoding="async" referrerpolicy="no-referrer"
                onerror={event => { event.currentTarget.setAttribute('hidden', ''); }} />
            {/if}
            <h3 class="wrap-anywhere text-base leading-snug font-semibold">{selected.title}</h3>
          </div>
        {/if}
        {#if planetary && grid && !frame}
          <p role="status">This surface has no fixed frame for source registration.</p>
        {:else if planetary && grid && !grid.registration}
          <p role="status" class="text-warning">This grid requires an explicit coordinate registration.</p>
        {:else if selected.unavailable}
          <p role="status" class="text-warning">{selected.unavailable}</p>
        {/if}
        <ImagerySourceDetails>
          {#if selected.id !== selected.title}<dt>Product ID</dt><dd>{selected.id}</dd>{/if}
          {#if selected.description}<dt>Description</dt><dd>{selected.description}</dd>{/if}
          {#if kind === 'wmts'}<dt>Service URL</dt><dd>{url}</dd>{/if}
          {#if selected.attribution}<dt>Attribution</dt><dd>{selected.attribution}</dd>{/if}
          {#if selected.license}<dt>License</dt><dd>{selected.license}</dd>{/if}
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
  {#if custom || !searched || selected}
    <Dialog.Footer class="mt-4 flex-row items-center justify-end border-border">
      {#if needsInspection}
        {#if selectedCheck?.status === 'failed'}
          <Button type="button" onclick={() => queueCheck(productId, true)}>Retry compatibility check</Button>
        {:else}
          <Button type="button" disabled>Checking compatibility…</Button>
        {/if}
      {:else if custom || selected}
        <Button type="submit" disabled={busy || pending || (custom ? !registered : !canAdd)}>Add layer</Button>
      {:else}
        <Button type="submit" disabled={pending}>Find layers</Button>
      {/if}
    </Dialog.Footer>
  {/if}
</form>

<style>
  fieldset { min-width: 0; }
  label:not(.flex) { display: grid; gap: 0.25rem; min-width: 0; }
  input:not([type="checkbox"]), select {
    width: 100%; min-width: 0; padding: 0.35rem 0.5rem;
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-control);
    color: var(--color-text-primary);
  }
  .results { max-height: min(36dvh, 24rem); overflow: auto; border-block: 1px solid var(--color-border); }
  .results button { display: flex; align-items: center; gap: 0.65rem; text-align: left; width: 100%; padding: 0.4rem 0.5rem; }
  .result-content { min-width: 0; display: grid; gap: 0.15rem; overflow-wrap: anywhere; }
  .results img, .sole-preview { width: 4.25rem; height: 2.75rem; flex: none; object-fit: contain; border-radius: 0.25rem; background: var(--color-control); }
  .results li + li { border-top: 1px solid var(--color-border); }
  .results button:hover, .results button[aria-pressed="true"] { background: var(--color-control); }
  .results button[aria-pressed="true"] { border-inline-start: 2px solid currentColor; font-weight: 600; }
</style>
