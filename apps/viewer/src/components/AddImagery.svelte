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
  let more = $state(false);
  let productId = $state('');
  let choice = $state(0);
  let policy = $state<'fixed' | 'follow-simulation' | 'latest'>('latest');
  let date = $state('');
  let projection = $state<'geographic' | 'web-mercator'>('geographic');
  let latitudeConvention = $state<'geodetic' | 'planetocentric'>('geodetic');
  let crs = $state('');
  let matrixSet = $state('');
  let radiusMeters = $state<number>();
  let matrixProjection = $state<PlanetaryWmtsRegistration['projection']>('geographic');
  let axisOrder = $state<PlanetaryWmtsRegistration['axisOrder']>('east-north');
  let originLongitude = $state(0);
  let originLatitude = $state(0);
  let standardParallel = $state(0);
  let confirmed = $state(false);
  let discoveredRegistration = $state.raw<PlanetaryWmtsRegistration>();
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
  $effect(() => () => cancel.abort());

  let custom = $derived(kind === 'xyz' || kind === 'tms');
  let planetary = $derived(kind === 'wmts' && body.toLowerCase() !== 'earth');
  let bounds = $derived<ImageryBounds | undefined>(west !== undefined && south !== undefined && east !== undefined && north !== undefined
    ? [west, south, east, north] : undefined);
  let incompleteBounds = $derived(!bounds && [west, south, east, north].some(value => value !== undefined));
  let selected = $derived(products.find(p => p.id === productId));

  function clearResults() {
    products = [];
    productId = '';
    choice = 0;
    searched = false;
    message = '';
    registered = false;
    confirmed = false;
    discoveredRegistration = undefined;
  }

  async function find(refresh: boolean) {
    if (busy) return;
    if (planetary && (!confirmed || radiusMeters === undefined)) return;
    if (planetary && incompleteBounds) {
      message = 'Enter all four coverage bounds or leave them all blank.';
      return;
    }
    const registration: PlanetaryWmtsRegistration | undefined = planetary && radiusMeters !== undefined ? {
      body, frame, crs: crs.trim(), matrixSet: matrixSet.trim(), radiusMeters, projection: matrixProjection,
      units: matrixProjection === 'geographic' ? 'degrees' : 'metres',
      axisOrder, longitudeConvention: 'east-positive-180', latitudeConvention, bounds,
      ...(matrixProjection === 'equirectangular' ? { origin: [originLongitude, originLatitude], standardParallel } : {}),
    } : undefined;
    const source: ImageryDiscovery = kind === 'wmts' ? { kind, url: url.trim(), registration } : { kind: 'provider', provider: kind };
    products = [];
    productId = '';
    searched = false;
    message = '';
    busy = true;
    try {
      const result = await discoverImagery(body, source, { query: search, refresh, scene: sceneId(), signal: cancel.signal });
      products = result.products;
      discoveredRegistration = registration;
      more = result.more;
      searched = true;
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
    }
  }

  function choose(id: string) {
    productId = id;
    choice = 0;
    const time = products.find(p => p.id === id)?.time;
    date = time?.defaultDate ?? time?.end ?? '';
  }

  async function add() {
    if (busy) return;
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
      const option = selected?.choices[choice];
      if (!selected || !option) return;
      request = { kind, url: url.trim(), layer: selected.id, matrixSet: option.matrixSet, format: option.format,
        ...(discoveredRegistration ? { registration: discoveredRegistration } : {}),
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
      {#if planetary}
        <fieldset class="registration grid grid-cols-2 gap-2" oninput={clearResults}>
          <legend>Planetary grid registration</legend>
          <label>Source CRS <input type="text" bind:value={crs} maxlength="128" required /></label>
          <label>Tile matrix set <input type="text" bind:value={matrixSet} maxlength="128" required /></label>
          <label>Reference radius (m) <input type="number" min="1" step="any" bind:value={radiusMeters} required /></label>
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
            <label>Origin longitude <input type="number" min="-180" max="180" step="any" bind:value={originLongitude} required /></label>
            <label>Origin latitude <input type="number" min="-90" max="90" step="any" bind:value={originLatitude} required /></label>
            <label>Standard parallel <input type="number" min="-90" max="90" step="any" bind:value={standardParallel} required /></label>
          {/if}
          <div class="col-span-2">{@render coverageFields()}</div>
        </fieldset>
        <label class="flex items-start gap-2">
          <input type="checkbox" bind:checked={confirmed} onchange={(event) => {
            if (!event.currentTarget.checked) clearResults();
          }} />
          <span>The source matches {body}’s {frame} frame with east-positive longitude from −180° to 180°, north-origin rows, and zero false easting and northing.</span>
        </label>
      {/if}
      <label>
        Search layers
        <input type="search" bind:value={search} maxlength="128" placeholder="Name or description" />
      </label>
      <div class="flex gap-2">
        <button type="submit" disabled={planetary && !confirmed}>Find layers</button>
        {#if searched}<button type="button" onclick={() => find(true)}>Refresh service</button>{/if}
      </div>
      {#if searched}
        {#if more}<div>Showing the first {products.length} matches. Narrow your search for more specific results.</div>{/if}
        {#if products.length}
          <ul class="results" aria-label="Matching imagery layers">
            {#each products as product (product.id)}
              <li><button type="button" aria-pressed={product.id === productId} onclick={() => choose(product.id)}>
                {product.title}{product.unavailable ? ' (unavailable)' : ''}
              </button></li>
            {/each}
          </ul>
        {:else}
          <div>No matching layers.</div>
        {/if}
      {/if}
      {#if selected}
        {#if selected.description}<p>{selected.description}</p>{/if}
        <div>{selected.attribution ?? 'Attribution unspecified'}{selected.license ? ` · ${selected.license}` : ''}</div>
        {#if selected.bounds}
          <div>Advertised bounds {selected.bounds.map(value => `${value.toFixed(2)}°`).join(', ')} (W, S, E, N)</div>
        {:else}
          <div>Coverage unspecified</div>
        {/if}
        {#if selected.resolutionMeters}<div>Source resolution {selected.resolutionMeters} m/px</div>{/if}
        {#each selected.dimensions as dimension (dimension.id)}
          <div>{dimension.id} default {dimension.defaultValue}</div>
        {/each}
        {#if selected.unavailable}
          <div role="status">{selected.unavailable}</div>
        {:else}
          {#if selected.choices.length}
            <label>
              Tile matrix set and format
              <select bind:value={choice}>
                {#each selected.choices as option, i (`${option.matrixSet}/${option.format}`)}
                  <option value={i}>{option.matrixSet} · {option.format} · {option.crs}</option>
                {/each}
              </select>
            </label>
            <div>Finest advertised grid spacing {selected.choices[choice]?.finestGridMeters.toPrecision(3)} m/px</div>
          {/if}
          {#if selected.time}
            <div>Service dates {selected.time.start} to {selected.time.end}</div>
            <label>
              Date policy
              <select bind:value={policy}>
                <option value="latest">Latest available</option>
                <option value="follow-simulation">Follow simulation</option>
                <option value="fixed">Fixed date</option>
              </select>
            </label>
            {#if policy === 'fixed'}<label>UTC date <input type="date" bind:value={date} min={selected.time.start} max={selected.time.end} /></label>{/if}
          {/if}
          <button type="button" onclick={add}>Add layer</button>
        {/if}
      {/if}
    {/if}
  </fieldset>
  {#if busy || message}<p role="status" class="mt-2">{busy ? 'Checking imagery service…' : message}</p>{/if}
</form>

<style>
  fieldset { min-width: 0; }
  .registration { border-top: 1px solid var(--color-border); padding-top: 0.3rem; }
  input:not([type="checkbox"]), select, button {
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-bg-secondary);
    color: var(--color-text-primary); padding: 0.22rem 0.35rem;
  }
  input:not([type="checkbox"]), select { display: block; width: 100%; margin-top: 0.15rem; }
  button { width: fit-content; }
  button:disabled { opacity: 0.5; }
  .results { max-height: 12rem; overflow: auto; border-block: 1px solid var(--color-border); }
  .results button { text-align: left; width: 100%; border: 0; border-radius: 0; overflow-wrap: anywhere; }
  .results button:hover, .results button[aria-pressed="true"] { background: var(--color-control); }
  p { overflow-wrap: anywhere; }
</style>
