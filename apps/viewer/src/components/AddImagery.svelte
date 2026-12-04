<script lang="ts">
  import type { ImageryBounds, ImageryDiscovery, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration } from '@cosmolabe/control';
  import { Button } from '$lib/components/ui/button/index.js';
  import { classifyImageryCoverage } from '@cosmolabe/three';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import ImagerySourceDetails, { formatBounds } from './ImagerySourceDetails.svelte';
  import { Info, Pencil, RefreshCw } from 'lucide-svelte';
  import { addImagery, discoverImagery, listImageryProviders } from '../lib/appearance-control';
  import { sceneId } from '../lib/viewer-state.svelte';

  let { body, frame, onadd }: { body: string; frame: string; onadd: () => void } = $props();
  const providers = listImageryProviders();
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
  let selected = $derived(products.find(p => p.id === productId));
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
    : !!selected && !selected.unavailable);

  function stopSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    pending = false;
  }

  function clearResults() {
    stopSearch();
    west = south = east = north = undefined;
    search = '';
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
      const result = await discoverImagery(body, source, { query: search, offset: pageOffset, refresh, scene: sceneId(), signal: controller.signal });
      if (controller.signal.aborted) return;
      products = result.products;
      resultsList?.scrollTo(0, 0);
      if (!search && pageOffset === 0) soleProduct = products.length === 1 && !result.more && (result.total === 1 || result.total === null);
      if (soleProduct) choose(products[0].id);
      else if (!products.some(p => p.id === productId)) productId = '';
      nextOffset = result.nextOffset;
      offset = pageOffset;
      previousOffsets = previous;
      total = result.total;
      searched = true;
    } catch (error) {
      if (!controller.signal.aborted) message = error instanceof Error ? error.message : String(error);
    } finally {
      if (searchRequest === controller) pending = false;
    }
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
    const product = products.find(p => p.id === id);
    const time = product?.time;
    date = time?.defaultDate ?? time?.end ?? '';
    west = south = east = north = undefined;
    if (!planetary) return;
    const grids = product?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? [];
    chooseGrid(Math.max(0, grids.findIndex(grid => grid.registration)), grids);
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
      if (!selected || selected.unavailable) return;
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
        <div class="text-xs" aria-live="polite">
          {#if pending}Searching…
          {:else if products.length}{offset + 1}–{offset + products.length}{total !== null ? ` of ${total}` : ''} matches
          {:else}No matching layers.
          {/if}
        </div>
        {#if products.length}
          <ul class="results" bind:this={resultsList} aria-label="Matching imagery layers" aria-busy={pending}>
            {#each products as product (product.id)}
              <li><button type="button" aria-pressed={product.id === productId} disabled={pending} onkeydown={navigateResults} onclick={() => choose(product.id)}>
                {product.title}
              </button></li>
            {/each}
          </ul>
        {/if}
        {#if offset || nextOffset !== null}
          <div class="flex gap-2">
            <Button variant="outline" size="sm" disabled={pending || !offset} onclick={() => find(false, previousOffsets.at(-1), previousOffsets.slice(0, -1))}>Previous</Button>
            <Button variant="outline" size="sm" disabled={pending || nextOffset === null} onclick={() => find(false, nextOffset ?? 0, [...previousOffsets, offset])}>Next</Button>
          </div>
        {/if}
      {/if}
      {#if selected}
        {#if soleProduct}<h3 class="wrap-anywhere text-base leading-snug font-semibold">{selected.title}</h3>{/if}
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
  {#if busy || (pending && !searched) || message}<p role="status" class="mt-3 wrap-anywhere">{busy || pending ? 'Checking imagery service…' : message}</p>{/if}
  {#if custom || !searched || selected}
    <Dialog.Footer class="mt-4 flex-row items-center justify-end border-border">
      {#if custom || selected}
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
  .results button { text-align: left; width: 100%; padding: 0.4rem 0.5rem; overflow-wrap: anywhere; }
  .results button:hover, .results button[aria-pressed="true"] { background: var(--color-control); }
  .results button[aria-pressed="true"] { border-inline-start: 2px solid currentColor; font-weight: 600; }
</style>
