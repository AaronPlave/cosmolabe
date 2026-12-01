<script lang="ts">
  import type { ImageryBounds, ImageryDiscovery, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration } from '@cosmolabe/control';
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
  let matrixProjection = $state<PlanetaryWmtsRegistration['projection']>('geographic');
  let axisOrder = $state<PlanetaryWmtsRegistration['axisOrder']>('east-north');
  let originLongitude = $state(0);
  let originLatitude = $state(0);
  let standardParallel = $state(0);
  let confirmed = $state(false);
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
  let advertisedCoverage = $derived(grid?.bounds ?? selected?.bounds);
  let canAdd = $derived(kind === 'wmts' && planetary
    ? !!grid && confirmed && (!manual ? !!grid.registration : radiusMeters !== undefined)
    : !!selected && !selected.unavailable);

  function stopSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    pending = false;
  }

  function clearResults() {
    stopSearch();
    search = '';
    products = [];
    productId = '';
    choice = 0;
    searched = false;
    message = '';
    registered = false;
    confirmed = false;
    nextOffset = null;
    offset = 0;
    previousOffsets = [];
    total = null;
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
      if (!products.some(p => p.id === productId)) productId = '';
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
    matrixProjection = known?.projection ?? 'geographic';
    axisOrder = known?.axisOrder ?? 'east-north';
    latitudeConvention = known?.latitudeConvention ?? 'planetocentric';
    originLongitude = known?.origin?.[0] ?? 0;
    originLatitude = known?.origin?.[1] ?? 0;
    standardParallel = known?.standardParallel ?? 0;
    confirmed = false;
    manual = false;
  }

  function choose(id: string) {
    productId = id;
    choice = 0;
    const product = products.find(p => p.id === id);
    const time = product?.time;
    date = time?.defaultDate ?? time?.end ?? '';
    if (!planetary) return;
    const grids = product?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? [];
    chooseGrid(Math.max(0, grids.findIndex(grid => grid.registration)), grids);
    west = south = east = north = undefined;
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
      const registration: PlanetaryWmtsRegistration | undefined = planetary && grid && manual && radiusMeters !== undefined ? {
        body, frame, crs: grid.crs, matrixSet: grid.matrixSet, radiusMeters, projection: matrixProjection,
        units: matrixProjection === 'geographic' ? 'degrees' : 'metres',
        axisOrder, longitudeConvention: 'east-positive-180', latitudeConvention,
        ...(matrixProjection === 'equirectangular' ? { origin: [originLongitude, originLatitude], standardParallel } : {}),
        ...(matrixProjection === 'geographic' && scaleReferenceRadiusMeters !== undefined ? { scaleReferenceRadiusMeters } : {}),
      } : undefined;
      request = { kind, url: url.trim(), layer: selected.id, matrixSet: option.matrixSet, format: option.format,
        ...(registration ? { registration } : planetary ? { confirmFrame: frame } : {}),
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
      message = `Added ${layer.name}`;
      onadd();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet coverageFields()}
  <details>
    <summary>Regional coverage</summary>
    <div class="grid grid-cols-2 gap-2">
      <label>West longitude <input type="number" min="-180" max="180" step="any" bind:value={west} /></label>
      <label>East longitude <input type="number" min="-180" max="180" step="any" bind:value={east} /></label>
      <label>South latitude <input type="number" min="-90" max="90" step="any" bind:value={south} /></label>
      <label>North latitude <input type="number" min="-90" max="90" step="any" bind:value={north} /></label>
    </div>
  </details>
{/snippet}

<form onsubmit={(event) => { event.preventDefault(); void (custom ? add() : find(false)); }}>
  <fieldset disabled={busy} class="flex flex-col gap-2">
    {#if searched && !custom}
      <div class="flex items-center gap-2">
        <span class="min-w-0 truncate" title={kind === 'wmts' ? url : undefined}>{kind === 'wmts' ? new URL(url).hostname : providers.find(p => p.id === kind)?.label}</span>
        <button type="button" onclick={clearResults}>Edit source</button>
        <button type="button" onclick={() => find(true)} disabled={pending}>Refresh</button>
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
      <div class="grid grid-cols-2 gap-2">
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
      {@render coverageFields()}
      <label class="flex items-start gap-2">
        <input type="checkbox" bind:checked={registered} />
        <span>This raster uses {body}’s body-fixed coordinates, east-positive longitude from −180° to 180°, and {kind === 'tms' ? 'south' : 'north'}-origin tile rows.</span>
      </label>
      <button type="submit" disabled={!registered}>Add layer</button>
    {:else}
      {#if searched}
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
            <button type="button" disabled={pending || !offset} onclick={() => find(false, previousOffsets.at(-1), previousOffsets.slice(0, -1))}>Previous</button>
            <button type="button" disabled={pending || nextOffset === null} onclick={() => find(false, nextOffset ?? 0, [...previousOffsets, offset])}>Next</button>
          </div>
        {/if}
      {:else}
        <button type="submit" disabled={pending}>Find layers</button>
      {/if}
      {#if selected}
        {#if selected.description}<p class="text-xs">{selected.description}</p>{/if}
        <div class="text-xs">{selected.attribution ?? 'Attribution unspecified'}{selected.license ? ` · ${selected.license}` : ''}</div>
        {#if planetary && grid}
          <p>{grid.registration ? 'Grid coordinates recognized. The service does not identify the exact source frame.' : 'This grid requires an explicit coordinate registration.'}</p>
          <label class="flex items-start gap-2">
            <input type="checkbox" bind:checked={confirmed} />
            <span>I verified that the source uses {body}’s {frame} frame.</span>
          </label>
        {:else if selected.unavailable}
          <div role="status">{selected.unavailable}</div>
        {/if}
        <details open={planetary && !!grid && !grid.registration}>
          <summary>Advanced</summary>
          {#if planetary && grid}
            <label>Tile matrix set
              <select value={gridIndex} onchange={event => chooseGrid(Number(event.currentTarget.value))}>
                {#each availableGrids as option, i (option.matrixSet)}
                  <option value={i}>{option.matrixSet} · {option.crs}</option>
                {/each}
              </select>
            </label>
            <label>Image format
              <select bind:value={format}>
                {#each grid.formats as type (type)}<option value={type}>{type}</option>{/each}
              </select>
            </label>
            <label class="flex items-start gap-2">
              <input type="checkbox" bind:checked={manual} /> Enter registration parameters
            </label>
            {#if manual}
              <fieldset class="registration grid grid-cols-2 gap-2">
                <legend>Planetary grid registration</legend>
                <label>Reference radius (m) <input type="number" min="1" step="any" bind:value={radiusMeters} /></label>
                <label>Projection
                  <select bind:value={matrixProjection}>
                    <option value="geographic">Geographic degrees</option>
                    <option value="equirectangular">Equirectangular metres</option>
                  </select>
                </label>
                <label>Origin axis order
                  <select bind:value={axisOrder}>
                    <option value="east-north">East, north</option>
                    <option value="north-east">North, east</option>
                  </select>
                </label>
                <label>Latitude
                  <select bind:value={latitudeConvention}>
                    <option value="geodetic">Geodetic</option>
                    <option value="planetocentric">Planetocentric</option>
                  </select>
                </label>
                {#if matrixProjection === 'equirectangular'}
                  <label>Origin longitude <input type="number" min="-180" max="180" step="any" bind:value={originLongitude} /></label>
                  <label>Origin latitude <input type="number" min="-90" max="90" step="any" bind:value={originLatitude} /></label>
                  <label>Standard parallel <input type="number" min="-90" max="90" step="any" bind:value={standardParallel} /></label>
                {:else}
                  <label>Scale reference radius (m) <input type="number" min="1" step="any" bind:value={scaleReferenceRadiusMeters} placeholder="Same as CRS radius" /></label>
                {/if}
              </fieldset>
              <p class="text-xs">Use east-positive longitude from −180° to 180°, north-origin rows, and zero false easting and northing.</p>
            {/if}
          {:else if selected.choices.length}
            <label>Tile matrix set and format
              <select bind:value={choice}>
                {#each selected.choices as option, i (`${option.matrixSet}/${option.format}`)}
                  <option value={i}>{option.matrixSet} · {option.format} · {option.crs}</option>
                {/each}
              </select>
            </label>
            <div>Finest advertised grid spacing {selected.choices[choice]?.finestGridMeters.toPrecision(3)} m/px</div>
          {/if}
          {#if advertisedCoverage}
            <div>Advertised bounds {advertisedCoverage.map(value => `${value.toFixed(2)}°`).join(', ')} (W, S, E, N)</div>
          {:else if selected.advertisedBounds?.length && planetary}
            <div>Source bounds require grid registration.</div>
            {#each selected.advertisedBounds as box}
              <div class="text-xs">{box.crs ?? 'CRS unspecified'} · {box.lower.join(', ')} to {box.upper.join(', ')}</div>
            {/each}
          {:else}
            <div>Coverage unspecified</div>
          {/if}
          {#if kind === 'wmts'}{@render coverageFields()}{/if}
          {#if selected.resolutionMeters}<div>Source resolution {selected.resolutionMeters} m/px</div>{/if}
          {#each selected.dimensions as dimension (dimension.id)}
            <div>{dimension.id} default {dimension.defaultValue}</div>
          {/each}
        </details>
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
        <button type="button" disabled={pending || !canAdd} onclick={add}>Add layer</button>
      {/if}
    {/if}
  </fieldset>
  {#if busy || (pending && !searched) || message}<p role="status" class="mt-2">{busy || pending ? 'Checking imagery service…' : message}</p>{/if}
</form>

<style>
  fieldset { min-width: 0; }
  .registration { border-top: 1px solid var(--color-border); padding-top: 0.3rem; }
  input:not([type="checkbox"]), select, button {
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-control);
    color: var(--color-text-primary); padding: 0.22rem 0.35rem;
  }
  input:not([type="checkbox"]), select { display: block; width: 100%; margin-top: 0.15rem; }
  button { width: fit-content; }
  button:disabled { opacity: 0.5; }
  .results { max-height: min(44dvh, 30rem); overflow: auto; border-block: 1px solid var(--color-border); }
  .results button { text-align: left; width: 100%; border: 0; border-radius: 0; overflow-wrap: anywhere; }
  .results button { background: transparent; padding-block: 0.4rem; }
  .results button:hover, .results button[aria-pressed="true"] { background: var(--color-control); }
  .results button[aria-pressed="true"] { border-inline-start: 2px solid currentColor; font-weight: 600; }
  p { overflow-wrap: anywhere; }
</style>
