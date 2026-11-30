<script lang="ts">
  import type { ImageryDiscovery, ImageryProduct, ImagerySelection } from '@cosmolabe/control';
  import { addImagery, discoverImagery, listImageryProviders } from '../lib/appearance-control';
  import { sceneId } from '../lib/viewer-state.svelte';

  let { body, onadd }: { body: string; onadd: () => void } = $props();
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
  let levels = $state(8);
  let tileSize = $state(256);
  let registered = $state(false);
  let message = $state('');
  let busy = $state(false);
  let searched = $state(false);
  const cancel = new AbortController();
  $effect(() => () => cancel.abort());

  let custom = $derived(kind === 'xyz' || kind === 'tms');
  let selected = $derived(products.find(p => p.id === productId));

  function clearResults() {
    products = [];
    productId = '';
    choice = 0;
    searched = false;
    message = '';
  }

  async function find(refresh: boolean) {
    if (busy) return;
    const source: ImageryDiscovery = kind === 'wmts' ? { kind, url: url.trim() } : { kind: 'provider', provider: kind };
    clearResults();
    busy = true;
    try {
      const result = await discoverImagery(body, source, { query: search, refresh, scene: sceneId(), signal: cancel.signal });
      products = result.products;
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
      request = { kind, template: url.trim(), body, projection, latitudeConvention, levels, tileSize };
    } else if (kind === 'wmts') {
      const option = selected?.choices[choice];
      if (!selected || !option) return;
      request = { kind, url: url.trim(), layer: selected.id, matrixSet: option.matrixSet, format: option.format,
        ...(selected.time ? { time: { policy, ...(policy === 'fixed' ? { date } : {}) } } : {}) };
    } else {
      if (!selected || selected.unavailable) return;
      request = { kind: 'provider', provider: kind, product: selected.id };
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
        <label>
          Tile size
          <select bind:value={tileSize}>
            {#each [128, 256, 512, 1024] as size (size)}<option value={size}>{size} px</option>{/each}
          </select>
        </label>
      </div>
      <label class="flex items-start gap-2">
        <input type="checkbox" bind:checked={registered} />
        <span>This raster uses {body}’s body-fixed coordinates, east-positive longitude from −180° to 180°, and {kind === 'tms' ? 'south' : 'north'}-origin tile rows.</span>
      </label>
      <button type="submit" disabled={!registered}>Add layer</button>
    {:else}
      <label>
        Search layers
        <input type="search" bind:value={search} maxlength="128" placeholder="Name or description" />
      </label>
      <div class="flex gap-2">
        <button type="submit">Find layers</button>
        {#if searched}<button type="button" onclick={() => find(true)}>Refresh service</button>{/if}
      </div>
      {#if searched}
        {#if more}<div>Showing the first {products.length} matches. Narrow your search for more specific results.</div>{/if}
        {#if products.length}
          <label>
            Layer
            <select value={productId} onchange={event => choose(event.currentTarget.value)}>
              <option value="">Choose a layer</option>
              {#each products as product (product.id)}
                <option value={product.id}>{product.title}{product.unavailable ? ' (unavailable)' : ''}</option>
              {/each}
            </select>
          </label>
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
            <div>Finest advertised grid spacing {selected.choices[choice]?.finestGridMeters.toPrecision(3)} m/px at the equator</div>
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
  form { margin: 0.4rem 0 0.6rem; padding: 0.55rem; border: 1px solid var(--color-border); border-radius: 4px; }
  fieldset { min-width: 0; }
  input:not([type="checkbox"]), select, button {
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-bg-secondary);
    color: var(--color-text-primary); padding: 0.22rem 0.35rem;
  }
  input:not([type="checkbox"]), select { display: block; width: 100%; margin-top: 0.15rem; }
  button { width: fit-content; }
  button:disabled { opacity: 0.5; }
  p { overflow-wrap: anywhere; }
</style>
