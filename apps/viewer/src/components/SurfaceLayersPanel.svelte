<script lang="ts">
  /**
   * Surface layers (#198): one panel with three views, chosen by the selection
   * (docs/design/surface-layers-ux.md). *Layers* lists each body's vector
   * layers and imagery, with a search across every layer; *Layer* shows one
   * layer's features, with its information behind a disclosure; *Feature*
   * shows the selected feature. Rare actions live in each row's "…" menu.
   */
  import { ChevronLeft, ChevronRight, Ellipsis, Eye, EyeOff, Images } from 'lucide-svelte';
  import type { GeographicLayer, GeographicLayerLoad, SurfaceRasterDefinition } from '@cosmolabe/core';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { Input } from '$lib/components/ui/input';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import SurfaceRasterRow from './SurfaceRasterRow.svelte';
  import { rasterDefinitions } from '../lib/surface-rasters.svelte';
  import ImageryLayersSection from './ImageryLayersSection.svelte';
  import AddImagery from './AddImagery.svelte';
  import GeographicLayerView from './GeographicLayerView.svelte';
  import GeographicFeatureDetails from './GeographicFeatureDetails.svelte';
  import GeographicLayerMenuItems from './GeographicLayerMenuItems.svelte';
  import GeographicLayerForm from './GeographicLayerForm.svelte';
  import { edits, startDrawing, drawBody, importNeedsConventions, importLayerText, undoDelete } from '../lib/geographic-editing.svelte';
  import { PenLine } from 'lucide-svelte';
  import { panelView, getRenderer, sceneId } from '../lib/viewer-state.svelte';
  import {
    geo, geographicLoads, layerVisible, setLayerVisible, showAllLayers, hoverFeature,
    surfacePanelView, openLayer, openImagery, showLayerList, searchAllFeatures, selectFeature, featureRef,
    GLOBAL_SEARCH_LIMIT, isPlannerDisplayLayer, showDeferredLayer,
  } from '../lib/geographic-layers.svelte';
  import { tick as tickDom } from 'svelte';
  import { workspaceNode } from '../lib/workspace.svelte';
  import { layerSwatch, layerIssue } from '../lib/geographic-layer-labels';
  import { geoStyles, openStyleEditor } from '../lib/geographic-styles.svelte';

  const vs = panelView('layers');

  interface Props { onClose: () => void; }
  let { onClose }: Props = $props();

  interface Group { body: string; imagery: number; canAddImagery: boolean; layers: GeographicLayer[]; deferred: GeographicLayerLoad[]; rasters: SurfaceRasterDefinition[] }
  let requests = $state<Record<string, string>>({});

  async function enableLayer(load: GeographicLayerLoad, browse = false) {
    if (requests[load.id] === 'loading') return;
    requests[load.id] = 'loading';
    try {
      if (await showDeferredLayer(load) && browse) openLayer(load.id);
      delete requests[load.id];
    } catch (error) {
      requests[load.id] = error instanceof Error ? error.message : String(error);
    }
  }

  /** Imagery is polled the way its own section polls it; vector layers follow `geo.revision`. */
  let tick = $derived((void vs.frameTick, Math.floor(performance.now() / 1000)));

  let groups = $derived.by((): Group[] => {
    void tick;
    const r = getRenderer();
    const byBody = new Map<string, Group>();
    const group = (body: string) => {
      let g = byBody.get(body);
      if (!g) { g = { body, imagery: 0, canAddImagery: false, layers: [], deferred: [], rasters: [] }; byBody.set(body, g); }
      return g;
    };
    for (const load of geographicLoads()) {
      if (isPlannerDisplayLayer(load.id)) continue;
      if (load.layer) group(load.layer.body).layers.push(load.layer);
      if (load.deferred) group(load.deferred.definition.body).deferred.push(load);
    }
    for (const definition of rasterDefinitions()) group(definition.body).rasters.push(definition);
    for (const { name } of vs.bodies) {
      const mesh = r?.getBodyMesh(name);
      const n = mesh?.imageryLayers.length ?? 0;
      if (n > 0) group(name).imagery = n;
      if (name === vs.selectedBodyName && mesh?.canAddRuntimeImagery) group(name).canAddImagery = true;
    }
    return [...byBody.values()].sort((a, b) => a.body.localeCompare(b.body));
  });
  let failures = $derived(geographicLoads().filter((load) => load.status === 'error'));
  let view = $derived(surfacePanelView());
  let lastBrowserBody = $state<string>();
  $effect(() => {
    if ((view.kind === 'imagery' || view.kind === 'imagery-browser')
      && geo.imagerySelection && vs.selectedBodyName !== geo.imagerySelection) {
      showLayerList();
      return;
    }
    if (view.kind === 'imagery-browser') lastBrowserBody = view.body;
    else if (view.kind !== 'imagery' || view.body !== lastBrowserBody) lastBrowserBody = undefined;
  });
  let search = $derived(searchAllFeatures(geo.globalQuery));

  // Opened from a body, the list starts at that body's layers.
  $effect(() => {
    const body = geo.revealBody;
    if (!body || view.kind !== 'layers' || !vs.assetsReady) return;
    geo.revealBody = null;
    void tickDom().then(() => workspaceNode().querySelector(`[data-layer-body="${CSS.escape(body)}"]`)?.scrollIntoView({ block: 'start' }));
  });

  function close() {
    hoverFeature(null);
    onClose();
  }

  let fileInput = $state<HTMLInputElement | null>(null);
  async function importFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { edits.message = 'GeoJSON over 2 MiB cannot be imported for editing.'; return; }
    const text = await file.text();
    // Plain GeoJSON would mean Earth WGS84: ask which body and convention it is in, never guess.
    if (importNeedsConventions(text)) { edits.form = { mode: 'import', text, fileName: file.name }; return; }
    const id = importLayerText(text);
    if (id) openLayer(id);
  }

  const failureLabel = (load: GeographicLayerLoad) => load.id || load.source.identity || 'Unnamed layer';
</script>

<InstrumentPanel key="layers" title="Surface layers" width={340} fill={view.kind === 'imagery-browser' && !edits.form && vs.assetsReady} onClose={close}>
  {#if edits.deleted}
    <div class="deleted ui-meta" role="status">
      <span>Deleted “{edits.deleted.name}”.</span>
      <button class="undo" onclick={undoDelete}>Undo</button>
    </div>
  {/if}
  {#if !vs.assetsReady}
    <p class="ui-helper text-text-muted">Loading the scene…</p>
  {:else if edits.form}
    <GeographicLayerForm />
  {:else if view.kind === 'feature'}
    <GeographicFeatureDetails layer={view.layer} feature={view.feature} />
  {:else if view.kind === 'layer'}
    <GeographicLayerView layer={view.layer} />
  {:else if view.kind === 'imagery' || view.kind === 'imagery-browser'}
    {@const body = view.body}
    {#key JSON.stringify([sceneId(), body])}
      {#if view.kind === 'imagery'}
        <nav class="crumb"><button class="back" onclick={showLayerList}><ChevronLeft size={13} /> Layers</button></nav>
        <ImageryLayersSection bodyName={body} startOpen />
      {/if}
      {#if view.kind === 'imagery-browser' || lastBrowserBody === body}
        <div class="imagery-browser-slot" hidden={view.kind !== 'imagery-browser'}>
          <AddImagery {body} frame={getRenderer()?.getBodyMesh(body)?.bodyFixedFrame ?? ''}
            active={view.kind === 'imagery-browser'} onback={() => openImagery(body, false, geo.imagerySelection)} />
        </div>
      {/if}
    {/key}
  {:else if groups.length === 0 && failures.length === 0}
    <p class="ui-helper text-text-muted">
      No imagery or geographic layers in this scene. Catalogs add vector data with
      <code>geographicLayers</code>; see docs/geographic-layers.md.
    </p>
  {:else}
    <div class="top-row">
      {#if groups.some((g) => g.layers.length)}
        <Input
          type="search"
          class="ui-control h-7 min-w-0 flex-1"
          placeholder="Search all features"
          aria-label="Search all features"
          value={geo.globalQuery}
          oninput={(e) => (geo.globalQuery = (e.target as HTMLInputElement).value)}
        />
      {/if}
      <button class="draw-button" onclick={() => startDrawing()} disabled={!drawBody()} title="Draw on {drawBody() ?? 'a globe'}"><PenLine size={13} /> Draw</button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger class="icon-action" aria-label="More layer actions" title="More"><Ellipsis size={14} /></DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item onSelect={() => (edits.form = { mode: 'new' })}>New layer…</DropdownMenu.Item>
          <DropdownMenu.Item onSelect={() => fileInput?.click()}>Import GeoJSON…</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <input bind:this={fileInput} type="file" accept=".geojson,.json,application/geo+json,application/json" class="hidden" onchange={importFile} />
    </div>
    {#if edits.message && !edits.tool}<p class="ui-helper message" role="status">{edits.message}</p>{/if}

    {#if geo.globalQuery.trim()}
      <ul class="results" aria-label="Search results">
        {#each search.matches as { layer, entry } (`${layer.id}/${entry.feature.id}`)}
          {@const ref = featureRef(layer, entry.feature)}
          <li>
            <button class="result" onclick={() => selectFeature(ref)}
              onmouseenter={() => hoverFeature(ref)} onmouseleave={() => hoverFeature(null)}>
              <span class="name">{entry.name}</span>
              <span class="ui-meta where">{layer.name} · {layer.body}</span>
            </button>
          </li>
        {:else}
          <li class="ui-helper text-text-muted">No features match.</li>
        {/each}
      </ul>
      {#if search.total > GLOBAL_SEARCH_LIMIT}
        <p class="ui-helper text-text-muted">{search.total.toLocaleString()} matches; the first {GLOBAL_SEARCH_LIMIT} are listed. Open a layer to see all of its matches.</p>
      {/if}
    {:else}
      {#each groups as group (group.body)}
        <section class="body-group" data-layer-body={group.body} aria-label="{group.body} surface layers">
          <div class="body-header">
            <span class="ui-section-label">{group.body}</span>
            {#if group.deferred.length || group.layers.some((l) => !layerVisible(l.id))}
              <button class="text-link ui-meta" onclick={() => {
                showAllLayers(group.body);
                for (const load of group.deferred) void enableLayer(load);
              }}>Show all</button>
            {/if}
          </div>
          <ul class="flex flex-col" aria-label="{group.body} layers">
            {#each group.layers as layer (layer.id)}
              {@const visible = layerVisible(layer.id)}
              {@const issue = layerIssue(layer)}
              <li class="layer" class:off={!visible}>
                <button class="icon-action" onclick={() => setLayerVisible(layer.id, !visible)} aria-pressed={visible}
                  aria-label="{visible ? 'Hide' : 'Show'} {layer.name}" title={visible ? 'Hide layer' : 'Show layer'}>
                  {#if visible}<Eye size={14} />{:else}<EyeOff size={14} />{/if}
                </button>
                <span class="swatch" style:background={(void geoStyles.byLayer, layerSwatch(layer))} aria-hidden="true"></span>
                <button class="layer-name" onclick={() => { openLayer(layer.id); openStyleEditor(null); }} aria-label="Open {layer.name}" title="Features, appearance and information">
                  <span class="label">{layer.name}</span>
                  {#if issue}<span class="dot" data-tone={issue.tone} title={issue.title}></span>{/if}
                  <span class="ui-meta count">{layer.features.length.toLocaleString()}</span>
                </button>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger class="icon-action" aria-label="More for {layer.name}" title="More"><Ellipsis size={14} /></DropdownMenu.Trigger>
                  <DropdownMenu.Content align="end">
                    <GeographicLayerMenuItems {layer} />
                  </DropdownMenu.Content>
                </DropdownMenu.Root>
              </li>
            {/each}
            {#each group.deferred as load (load.id)}
              {@const definition = load.deferred!.definition}
              {@const request = requests[load.id]}
              <li class="layer off">
                <button class="icon-action" onclick={() => enableLayer(load)} disabled={request === 'loading'}
                  aria-label="Show {definition.name}" title="Show layer"><EyeOff size={14} /></button>
                <span class="swatch" style:background={definition.display?.color} aria-hidden="true"></span>
                <button class="layer-name" onclick={() => enableLayer(load, true)} disabled={request === 'loading'}
                  aria-label="Open {definition.name}">
                  <span class="label">{definition.name}</span>
                  {#if request === 'loading'}<span class="ui-meta" role="status">Loading…</span>{/if}
                </button>
              </li>
              {#if request && request !== 'loading'}<li class="ui-meta failure" role="status">{request}</li>{/if}
            {/each}
            {#each group.rasters as definition (definition.id)}
              <li><SurfaceRasterRow {definition} /></li>
            {/each}
            {#if group.imagery || group.canAddImagery}
              <li class="layer">
                <span class="icon-action static" aria-hidden="true"><Images size={14} /></span>
                <button class="layer-name" onclick={() => openImagery(group.body)} aria-label="{group.body} imagery">
                  <span class="label">Imagery</span>
                  {#if group.imagery}<span class="ui-meta count">{group.imagery}</span>{/if}
                  <ChevronRight size={13} />
                </button>
              </li>
            {/if}
          </ul>
        </section>
      {/each}

      {#if failures.length}
        <details class="body-group">
          <summary class="ui-meta failed-summary">{failures.length} {failures.length === 1 ? 'layer' : 'layers'} failed to load</summary>
          <ul class="flex flex-col gap-1" aria-label="Layers that failed to load">
            {#each failures as load, i (i)}
              <li class="ui-meta failure">
                <span class="text-text-primary">{failureLabel(load)}</span>
                {#each load.diagnostics as d, j (j)}<div>{d.message}</div>{/each}
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    {/if}
  {/if}
  {#if geo.notice}<p class="ui-helper notice" role="status">{geo.notice}</p>{/if}
</InstrumentPanel>

<style>
  .imagery-browser-slot:not([hidden]) { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; }

  .deleted { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; padding: 4px 8px;
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-surface-2); color: var(--color-text-secondary); }
  .undo { border: none; background: none; padding: 0; color: var(--color-text-primary); text-decoration: underline; cursor: pointer; }
  .body-group {
    margin-top: 10px;
  }
  .top-row { display: flex; align-items: center; gap: 4px; }
  .draw-button {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 10px;
    border: none;
    border-radius: 4px;
    background: var(--color-text-primary);
    color: var(--color-surface-1, #0d1117);
    font-size: var(--text-metadata);
    font-weight: 600;
    cursor: pointer;
  }
  .draw-button:disabled { opacity: 0.4; cursor: default; }
  .hidden { display: none; }
  .message { margin-top: 6px; color: var(--color-text-secondary); }
  .body-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .text-link {
    border: none;
    background: none;
    padding: 0;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .text-link:hover { color: var(--color-text-primary); }
  .layer {
    display: flex;
    align-items: center;
    gap: 2px;
    min-height: 28px;
    border-radius: 4px;
  }
  .layer:hover { background: var(--color-surface-3); }
  .layer.off .label, .layer.off .swatch { opacity: 0.45; }
  .swatch {
    flex: none;
    width: 9px;
    height: 9px;
    margin: 0 4px 0 2px;
    border-radius: 2px;
  }
  .layer-name {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 6px;
    min-width: 0;
    min-height: 28px;
    border: none;
    background: none;
    padding: 0 2px;
    color: var(--color-text-primary);
    text-align: left;
    cursor: pointer;
  }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count { flex: none; font-variant-numeric: tabular-nums; }
  .dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-warning);
  }
  .dot[data-tone='error'] { background: var(--color-error); }
  :global(.icon-action) {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  :global(.icon-action:hover) { color: var(--color-text-primary); background: var(--color-control-hover, var(--color-surface-2)); }
  .static { cursor: default; }
  .static:hover { background: none; }
  .results {
    display: flex;
    flex-direction: column;
    margin-top: 6px;
  }
  .result {
    display: flex;
    width: 100%;
    flex-direction: column;
    align-items: flex-start;
    border: none;
    border-radius: 4px;
    background: none;
    padding: 4px 6px;
    color: var(--color-text-primary);
    text-align: left;
    cursor: pointer;
  }
  .result:hover { background: var(--color-surface-3); }
  .result .name { overflow-wrap: anywhere; }
  .where { color: var(--color-text-secondary); }
  .crumb { margin-bottom: 6px; }
  :global(.surface-crumb-back), .back {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    border: none;
    background: none;
    padding: 2px 0;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .back:hover { color: var(--color-text-primary); }
  .failed-summary { color: var(--color-error); cursor: pointer; }
  .failure {
    color: var(--color-error);
    overflow-wrap: anywhere;
  }
  .notice {
    margin-top: 6px;
    color: var(--color-warning);
  }
</style>
