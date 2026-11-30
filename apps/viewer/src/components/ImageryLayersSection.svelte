<script lang="ts" module>
  /** Open state survives selecting another body, for this page session only. */
  let rememberedOpen = false;
</script>

<script lang="ts">
  import { setImageryVisible, setImageryOpacity, moveImageryLayer, setImageryTime, removeImagery } from '../lib/appearance-control';
  /**
   * The selected body's streamed imagery stack (#123): which sources it has,
   * which are on, their opacity and order. The settings are transient, scoped
   * to the body in this catalog session; the catalog sets the defaults.
   *
   * The stack and the dialogs share the same live layer state.
   *
   * A selected rover or spacecraft shows its parent's imagery, since that is
   * the surface it sits on. The Surface layers panel passes `bodyName` to show
   * one body's stack under the same controls.
   */
  import AddImagery from './AddImagery.svelte';
  import { vs, getRenderer, flyToRegion, sceneId } from '../lib/viewer-state.svelte';
  import type { BodyMesh, ImageryLayerInfo, ImageryLayerTime, ImageryTimePolicy, SurfaceTransitionState } from '@cosmolabe/three';
  import { ArrowDown, ArrowUp, Crosshair, Lock, X } from 'lucide-svelte';

  interface Props {
    /** A specific body, instead of following the selection. */
    bodyName?: string;
    /** Open regardless of the remembered state (the Surface layers imagery view). */
    startOpen?: boolean;
  }
  let { bodyName, startOpen = false }: Props = $props();

  // svelte-ignore state_referenced_locally
  let open = $state(startOpen || rememberedOpen);
  $effect(() => { rememberedOpen = open; });

  let view = $state<{ key: string; layer?: string } | null>(null);
  let dialog = $state<HTMLDialogElement>();
  let dragging = $state<string | null>(null);
  function close() {
    dialog?.close();
    view = null;
  }

  function drop(event: DragEvent, layer: ImageryLayerInfo) {
    event.preventDefault();
    if (!surface || !dragging || layer.role === 'base') return;
    const index = surface.layers.findIndex(item => item.id === layer.id);
    moveImageryLayer(surface.body, dragging, index);
    dragging = null;
    rev++;
  }

  /** Bumped by every change made here, so the list refreshes without waiting for the poll. */
  let rev = $state(0);
  /** The list refreshes four times a second, whatever the frame rate. */
  let tick = $derived((void vs.frameTick, Math.floor(performance.now() / 250)));

  interface Surface {
    body: string;
    frame: string;
    layers: ImageryLayerInfo[];
    state: SurfaceTransitionState | null;
    imageryOnly: boolean;
    canAdd: boolean;
  }

  let surface = $derived.by((): Surface | null => {
    void tick;
    void rev;
    const r = getRenderer();
    const target = bodyName ?? vs.selectedBodyName;
    if (!r || !target) return null;
    let bm = r.getBodyMesh(target);
    if (!bodyName && bm && bm.imageryLayers.length === 0 && !bm.runtimeImageryTarget && bm.body.parentName) bm = r.getBodyMesh(bm.body.parentName);
    if (!bm || (!bm.runtimeImageryTarget && bm.imageryLayers.length === 0)) return null;
    return {
      body: bm.body.name,
      frame: bm.bodyFixedFrame,
      layers: bm.imageryLayers,
      state: bm.surfaceTransitionState,
      imageryOnly: bm.isImageryOnlySurface,
      canAdd: !!bm.runtimeImageryTarget,
    };
  });

  let context = $derived(JSON.stringify([sceneId(), bodyName ?? vs.selectedBodyName, surface?.body]));
  let active = $derived(view?.key === context ? view : null);
  let selectedLayer = $derived(surface?.layers.find(layer => layer.id === active?.layer));

  $effect(() => { if (view && view.key !== context) view = null; });

  $effect(() => {
    if (dialog && !dialog.open && active && (!active.layer || selectedLayer)) dialog.showModal();
  });

  /** Top of the stack first, as layer lists usually read. */
  let topFirst = $derived(surface ? [...surface.layers].reverse() : []);
  let enabledCount = $derived(surface ? surface.layers.filter((l) => l.visible).length : 0);

  function bodyMesh() {
    return surface ? getRenderer()?.getBodyMesh(surface.body) ?? null : null;
  }

  function setVisible(layer: ImageryLayerInfo, visible: boolean) {
    if (surface) setImageryVisible(surface.body, layer.id, visible);
    rev++;
  }

  function setOpacity(layer: ImageryLayerInfo, value: number) {
    if (surface) setImageryOpacity(surface.body, layer.id, value);
    rev++;
  }

  function setPolicy(layer: ImageryLayerInfo, policy: ImageryTimePolicy) {
    if (surface) setImageryTime(surface.body, layer.id, { policy });
    rev++;
  }

  function setDate(layer: ImageryLayerInfo, date: string) {
    // A cleared or half-typed date input is not a choice.
    if (surface && date) setImageryTime(surface.body, layer.id, { date });
    rev++;
  }

  /** `up` moves toward the top of the stack (drawn over more layers). */
  function move(layer: ImageryLayerInfo, up: boolean) {
    if (!surface) return;
    const index = surface.layers.findIndex((l) => l.id === layer.id);
    moveImageryLayer(surface.body, layer.id, index + (up ? 1 : -1));
    rev++;
  }

  /** The body the hover footprint is drawn on, so it is cleared there even after the selection moves. */
  let footprintOwner: BodyMesh | null = null;

  /** Outline a regional layer's footprint on the globe while its row is hovered. */
  function highlight(layer: ImageryLayerInfo | null) {
    footprintOwner?.showImageryFootprint(null);
    footprintOwner = layer?.bounds ? bodyMesh() : null;
    footprintOwner?.showImageryFootprint(layer!.bounds, layer!.latitudeConvention);
  }
  let surfaceBody = $derived(surface?.body);
  $effect(() => { void surfaceBody; return () => highlight(null); });

  const STATE_LABEL: Record<SurfaceTransitionState, string> = {
    static: 'Static map',
    preloading: 'Static map · preloading',
    waiting: 'Loading imagery',
    streamed: 'Streaming',
    fallback: 'Static map · stream failed',
  };

  interface Badge { text: string; tone: 'muted' | 'warn' | 'error'; title: string }

  /** Why an enabled layer is not showing, or showing worse than it can; null when it is fine. */
  function badge(layer: ImageryLayerInfo, s: Surface): Badge | null {
    if (!layer.visible) return null;
    const t = layer.temporal;
    if (t && t.date === null) return timeBadge(t);
    if (t?.state === 'nearest') {
      return { text: 'Nearest day', tone: 'warn', title: `No imagery for ${t.requestedDate}; showing ${t.date}, ${plural(Math.abs(t.offsetDays), 'day')} ${t.offsetDays < 0 ? 'earlier' : 'later'}` };
    }
    if (t && layer.status === 'failed' && layer.requests > 0) {
      return { text: 'No imagery', tone: 'error', title: `Tiles for ${t.date} could not load. The layers beneath are shown.` };
    }
    if (layer.status === 'failed' || (layer.role === 'base' && s.state === 'fallback')) {
      const why = layer.setupError ? ` (${layer.setupError})` : '';
      return { text: 'Unavailable', tone: 'error', title: `This source could not be loaded${why}; the layers beneath it are shown` };
    }
    // Off the streamed surface the header already says why nothing streams.
    if (s.state !== 'streamed') return null;
    const v = layer.view;
    if (!v) return layer.role === 'overlay' ? { text: 'Loading', tone: 'muted', title: 'Waiting for tiles' } : null;
    if (!v.inCoverage) {
      // A global layer is out of view only when the globe is, which needs no badge.
      return layer.bounds ? { text: 'Out of view', tone: 'muted', title: `Covers ${formatBounds(layer.bounds)}; none of it is in view` } : null;
    }
    if (v.zoomLevel !== null && v.zoomLevel < layer.minZoom) {
      if (v.cacheFull) {
        return { text: 'Cache full', tone: 'warn', title: 'The tile cache is full, so finer tiles cannot load here; raise maxCacheBytes in the catalog’s terrain block' };
      }
      return { text: 'Zoom in', tone: 'muted', title: 'Too far out for this layer’s data; zoom closer to see it' };
    }
    if (v.missingTiles > 0) {
      return { text: 'Gaps', tone: 'warn', title: `${plural(v.missingTiles, 'tile')} in view could not load this layer; the layers beneath show through` };
    }
    if (v.degradedTiles > 0) {
      return { text: 'Lower res', tone: 'warn', title: `${plural(v.degradedTiles, 'tile')} in view could not load (or read) at full detail; coarser tiles stand in` };
    }
    return null;
  }

  /** Why a time-indexed layer shows nothing at all. */
  function timeBadge(t: ImageryLayerTime): Badge | null {
    switch (t.state) {
      case 'before-range':
        return { text: 'Before data', tone: 'muted', title: `${t.requestedDate} is before this source’s first day (${t.range.start}); the layers beneath are shown` };
      case 'after-range':
        return { text: 'After data', tone: 'muted', title: `${t.requestedDate} is after this source’s last day (${t.range.end}); the layers beneath are shown` };
      case 'no-data':
        return { text: 'No data', tone: 'muted', title: `The source has no imagery for ${t.requestedDate}; the layers beneath are shown` };
      case 'not-yet-published':
        return { text: 'Not published', tone: 'muted', title: `${t.requestedDate} is later than this source can have published; the layers beneath are shown` };
      case 'invalid':
        return t.policy === 'follow-simulation' ? null
          : { text: 'No date', tone: 'warn', title: t.policy === 'latest' ? 'The provider has not said which day is newest' : 'The date is not a valid UTC day' };
      default:
        return null;
    }
  }

  const POLICY_LABEL: Record<ImageryTimePolicy, string> = {
    fixed: 'Fixed date',
    'follow-simulation': 'Follow simulation',
    latest: 'Latest available',
  };

  /** The acquisition day under the name, kept short: what is on screen and how it was chosen. */
  function timeSummary(t: ImageryLayerTime): string {
    const how = t.policy === 'fixed' ? 'fixed' : t.policy === 'latest' ? 'latest' : 'follows time';
    if (t.date) return `${t.semantics === 'acquisition' ? 'Acquired' : t.semantics === 'valid' ? 'Valid' : 'Service date'} ${t.date} · ${how}${t.state === 'nearest' ? ' · nearest day' : ''}`;
    return t.requestedDate ? `No imagery for ${t.requestedDate} · ${how}` : `No date yet · ${how}`;
  }

  function plural(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
  }

  function formatBounds([w, s, e, n]: [number, number, number, number]): string {
    const lon = (v: number) => `${Math.abs(v).toFixed(2)}°${v < 0 ? 'W' : 'E'}`;
    const lat = (v: number) => `${Math.abs(v).toFixed(2)}°${v < 0 ? 'S' : 'N'}`;
    return `${lon(w)}–${lon(e)}, ${lat(s)}–${lat(n)}`;
  }

  function formatResolution(m: number): string {
    if (m < 1) return `${(m * 100).toFixed(0)} cm/px`;
    if (m < 1000) return `${m.toFixed(m < 10 ? 1 : 0)} m/px`;
    return `${(m / 1000).toFixed(1)} km/px`;
  }

</script>

{#if surface}
  <details class="mt-2 pt-2 border-t border-border" bind:open>
    <summary class="ui-section-label imagery-summary">
      Imagery{#if surface.body !== (bodyName ?? vs.selectedBodyName)}&nbsp;&middot; {surface.body}{/if}
      <span class="ui-meta normal-case tracking-normal font-normal">{enabledCount} of {surface.layers.length} enabled</span>
    </summary>
    <div class="ui-meta mt-1 mb-1">
      {surface.imageryOnly ? 'Surface imagery' : 'Draped on terrain'}{#if surface.state}&nbsp;&middot; {STATE_LABEL[surface.state]}{/if}
    </div>
    {#if surface.canAdd}
      <button type="button" class="order-button" onclick={() => view = { key: context }}>Add imagery</button>
    {/if}
    <ul class="flex flex-col" aria-label="Imagery layers, top first">
      {#each topFirst as layer (layer.id)}
        {@const b = badge(layer, surface)}
        <li
          class="layer"
          class:off={!layer.visible}
          onmouseenter={() => layer.bounds && highlight(layer)}
          onmouseleave={() => highlight(null)}
          ondragover={(event) => {
            if (!dragging || layer.role === 'base') return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          }}
          ondrop={(event) => drop(event, layer)}
        >
          <div class="flex items-center gap-1">
            {#if layer.optional}
              <input type="checkbox" class="layer-toggle" checked={layer.visible}
                aria-label="Show {layer.name}" onchange={(event) => setVisible(layer, event.currentTarget.checked)} />
            {:else}
              <span class="layer-lock" title="Base layer, always shown" aria-label="Base layer, always shown" role="img">
                <Lock size={11} />
              </span>
            {/if}
            <button type="button" class="layer-name ui-body text-text-primary" title={layer.name}
              aria-label="{layer.name} details" aria-haspopup="dialog"
              draggable={layer.role === 'overlay'}
              ondragstart={(event) => {
                dragging = layer.id;
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', layer.id);
                }
              }}
              ondragend={() => dragging = null}
              onclick={() => { highlight(null); view = { key: context, layer: layer.id }; }}>{layer.name}</button>
            {#if b}
              <span class="badge" data-tone={b.tone} title={b.title}>{b.text}</span>
            {/if}
          </div>
          {#if layer.temporal && layer.visible}
            <div class="ui-meta layer-indent layer-day" class:muted={layer.temporal.date === null}>{timeSummary(layer.temporal)}</div>
          {/if}
        </li>
      {/each}
    </ul>
  </details>

  {#if active && (!active.layer || selectedLayer)}
    {#key active}
      <dialog bind:this={dialog} aria-label={selectedLayer ? 'Imagery layer properties' : 'Add imagery'} onclose={() => view = null}>
        <header class="dialog-heading">
          <h2>{selectedLayer?.name ?? `Add imagery for ${surface.body}`}</h2>
          <button class="layer-action" type="button" onclick={close} aria-label={selectedLayer ? 'Close layer properties' : 'Close imagery browser'}>
            <X size={16} />
          </button>
        </header>
        {#if !active.layer}
          <div class="ui-meta"><AddImagery body={surface.body} frame={surface.frame} onadd={() => rev++} /></div>
        {:else if selectedLayer}
          {@const layer = selectedLayer}
          {@const stackIndex = surface.layers.findIndex(item => item.id === layer.id)}
          <div class="layer-details ui-meta">
            {#if layer.optional}
              <label class="flex items-center gap-2">
                <input type="checkbox" checked={layer.visible} onchange={(event) => setVisible(layer, event.currentTarget.checked)} />
                Visible
              </label>
            {/if}
            {#if layer.description}<div class="text-text-secondary">{layer.description}</div>{/if}
            {#if layer.role === 'overlay'}
              <label class="flex items-center gap-2">
                <span class="w-12">Opacity</span>
                <input
                  type="range"
                  class="opacity-slider flex-1 min-w-0"
                  min="0"
                  max="1"
                  step="0.05"
                  value={layer.opacity}
                  disabled={!layer.visible}
                  aria-label="{layer.name} opacity"
                  oninput={(e) => setOpacity(layer, Number((e.target as HTMLInputElement).value))}
                />
                <span class="ui-readout text-text-secondary w-10 text-right">{Math.round(layer.opacity * 100)}%</span>
              </label>
              <div class="flex items-center gap-2" role="group" aria-label="Reorder {layer.name}">
                <span class="w-12">Order</span>
                <button class="order-button" disabled={stackIndex >= surface.layers.length - 1} onclick={() => move(layer, true)} aria-label="Move {layer.name} up">
                  <ArrowUp size={12} /> Raise
                </button>
                <button class="order-button" disabled={stackIndex <= (surface.layers[0]?.role === 'base' ? 1 : 0)} onclick={() => move(layer, false)} aria-label="Move {layer.name} down">
                  <ArrowDown size={12} /> Lower
                </button>
              </div>
            {/if}
            {#if layer.runtime}
              <button class="order-button" onclick={() => { removeImagery(surface.body, layer.id); rev++; close(); }} aria-label="Remove {layer.name}">Remove layer</button>
            {/if}
            {#if layer.temporal}
              {@const t = layer.temporal}
              <div class="layer-time flex flex-col gap-1" role="group" aria-label="{layer.name} observation date">
                <label class="flex items-center gap-2">
                  <span class="w-12">Date</span>
                  <select
                    class="time-select flex-1 min-w-0"
                    value={t.policy}
                    disabled={t.policies.length < 2}
                    aria-label="{layer.name} date mode"
                    onchange={(e) => setPolicy(layer, (e.target as HTMLSelectElement).value as ImageryTimePolicy)}
                  >
                    {#each t.policies as p (p)}<option value={p}>{POLICY_LABEL[p]}</option>{/each}
                  </select>
                </label>
                {#if t.policy === 'fixed' && layer.role === 'overlay'}
                  <label class="flex items-center gap-2">
                    <span class="w-12">Day</span>
                    <input
                      type="date"
                      class="time-select flex-1 min-w-0"
                      value={t.date ?? t.requestedDate ?? ''}
                      min={t.range.start ?? undefined}
                      max={t.range.end ?? undefined}
                      aria-label="{layer.name} observation date, UTC"
                      onchange={(e) => setDate(layer, (e.target as HTMLInputElement).value)}
                    />
                  </label>
                {/if}
                <div class="text-text-secondary">
                  {#if !layer.visible}Layer is off; it does not follow time{:else if t.date}Selected service day {t.date} (UTC){:else}Showing no imagery{/if}{#if t.pending}; {t.pendingDate ? `loading ${t.pendingDate}` : 'about to show nothing'}…{/if}
                </div>
                {#if t.policy === 'follow-simulation' && t.requestedDate && t.requestedDate !== t.date}
                  <div class="text-text-secondary">Simulation day {t.requestedDate}{#if t.date}; nearest available day shown{/if}</div>
                {/if}
                <div class="text-text-secondary">
                  {t.semantics === 'unspecified' ? 'The source did not specify what the date represents.' : t.semantics === 'acquisition' ? 'Acquisition date in UTC.' : 'Validity date in UTC.'}
                </div>
              </div>
            {/if}
            <dl class="layer-facts">
              {#if layer.temporal}
                <dt>Cadence</dt><dd>{layer.temporal.cadence === 'day' ? 'Daily (UTC)' : layer.temporal.cadence}</dd>
                <dt>Available</dt><dd>{layer.temporal.range.start ?? 'unknown'} – {layer.temporal.range.end ?? 'present'}{#if layer.temporal.range.source === 'provider'} (from provider){/if}</dd>
              {/if}
              {#if layer.attribution || layer.source.endpoint}
                <dt>Source</dt><dd>{layer.attribution || layer.source.endpoint}</dd>
              {/if}
              {#if layer.source.layer}<dt>Product</dt><dd>{layer.source.layer}</dd>{/if}
              {#if layer.source.crs}<dt>Source CRS</dt><dd>{layer.source.crs}</dd>{/if}
              {#if layer.source.frame}<dt>Fixed frame</dt><dd>{layer.source.frame}</dd>{/if}
              <dt>Coverage</dt><dd>{layer.bounds ? formatBounds(layer.bounds) : layer.runtime ? 'Unspecified' : 'Global'}</dd>
              {#if layer.runtime?.license}<dt>License</dt><dd>{layer.runtime.license}</dd>{/if}
              {#if layer.resolutionMeters != null}
                <dt>Source resolution</dt><dd>{formatResolution(layer.resolutionMeters)}</dd>
              {/if}
              {#if layer.illumination}
                <dt>Illumination</dt><dd>{layer.illumination === 'reflectance' ? 'Reflectance: lit by the simulated Sun' : layer.illumination === 'baked' ? 'Shading baked in: shown as-is where this layer draws, never lit by the Sun a second time (only the night side darkens)' : 'Not declared: lit by the simulated Sun (legacy), not asserted physical'}</dd>
              {/if}
              {#if layer.metersPerPixel != null}
                <dt>Available tile resolution</dt><dd>~{formatResolution(layer.metersPerPixel)} at zoom {layer.maxLevel}{#if layer.minZoom > 0}, from zoom {layer.minZoom}{/if}</dd>
              {/if}
            </dl>
            {#if layer.bounds}
              {@const bounds = layer.bounds}
              <button class="order-button" onclick={() => { flyToRegion(surface.body, bounds, layer.latitudeConvention); close(); }}>
                <Crosshair size={13} /> Fly to layer
              </button>
            {/if}
            <details>
              <summary>Advanced</summary>
              <dl class="layer-facts">
                {#if layer.temporal?.switches}<dt>Date changes</dt><dd>{layer.temporal.switches}</dd>{/if}
              {#if layer.view?.zoomLevel != null}
                <dt>In view</dt><dd>zoom {layer.view.zoomLevel}{#if layer.view.degradedTiles}, {plural(layer.view.degradedTiles, 'tile')} from coarser data{/if}{#if layer.view.missingTiles}, {plural(layer.view.missingTiles, 'tile')} missing{/if}</dd>
              {/if}
              {#if layer.requests > 0}
                <dt>Session</dt><dd>{plural(layer.requests, 'request')}{#if layer.failedTiles}, {layer.failedTiles} failed{/if}</dd>
              {/if}
              </dl>
            </details>
          </div>
        {/if}
      </dialog>
    {/key}
  {/if}
{/if}

<style>
  .imagery-summary {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    cursor: pointer;
    list-style: none;
  }
  .imagery-summary::-webkit-details-marker {
    display: none;
  }
  .imagery-summary::before {
    content: '▸';
    margin-right: 4px;
  }
  details[open] > .imagery-summary::before {
    content: '▾';
  }
  .layer.off .layer-name {
    color: var(--color-text-muted);
  }
  .layer-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
    cursor: pointer;
  }
  .layer-name:hover { text-decoration: underline; }
  .layer-name[draggable='true'] { cursor: grab; }
  .layer {
    padding: 3px 0;
  }
  .layer-toggle {
    width: 14px;
    height: 14px;
    margin: 0 3px;
    cursor: pointer;
  }
  .layer-lock {
    display: inline-flex;
    justify-content: center;
    width: 20px;
    color: var(--color-text-muted);
  }
  .layer-indent {
    padding-left: 24px;
  }
  .layer-day {
    color: var(--color-text-secondary);
  }
  .layer-day.muted {
    color: var(--color-text-muted);
  }
  dialog {
    width: min(28rem, calc(100vw - 2rem));
    max-height: calc(100dvh - 2rem);
    padding: 0.85rem;
    margin: auto;
    overflow: auto;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: var(--color-bg-secondary);
    color: var(--color-text-primary);
  }
  dialog::backdrop { background: rgb(0 0 0 / 28%); }
  .dialog-heading { display: flex; align-items: start; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.5rem; }
  .dialog-heading h2, .layer-facts dd { overflow-wrap: anywhere; }
  .layer-details {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0 6px;
  }
  .layer-facts {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 2px 8px;
    margin: 0;
    padding-top: 6px;
    border-top: 1px solid var(--color-border);
  }
  .layer-facts dt {
    color: var(--color-text-secondary);
  }
  .layer-facts dd {
    margin: 0;
    color: var(--color-text-primary);
  }
  .order-button {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 3px 8px;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    background: none;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .order-button:hover:not(:disabled) {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }
  .order-button:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .badge {
    flex: none;
    border-radius: 3px;
    padding: 0 5px;
    background: var(--color-control);
    font-size: var(--text-metadata);
    line-height: 1.5;
    color: var(--color-text-secondary);
  }
  .badge[data-tone='warn'] { color: var(--color-warning); }
  .badge[data-tone='error'] { color: var(--color-error); }
  .layer-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    min-height: 24px;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .layer-action:hover:not(:disabled) {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }
  .layer-action:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .time-select {
    padding: 2px 4px;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    background: var(--color-control);
    color: var(--color-text-primary);
    font: inherit;
  }
  .opacity-slider {
    height: 16px;
    appearance: none;
    background: transparent;
    cursor: pointer;
  }
  .opacity-slider::-webkit-slider-runnable-track {
    height: 3px;
    border-radius: 2px;
    background: var(--color-border-strong);
  }
  .opacity-slider::-webkit-slider-thumb {
    width: 10px;
    height: 10px;
    margin-top: -3.5px;
    appearance: none;
    border: 1px solid var(--color-border-strong);
    border-radius: 50%;
    background: var(--color-text-secondary);
  }
  .opacity-slider::-moz-range-track {
    height: 3px;
    border-radius: 2px;
    background: var(--color-border-strong);
  }
  .opacity-slider::-moz-range-thumb {
    width: 10px;
    height: 10px;
    border: 1px solid var(--color-border-strong);
    border-radius: 50%;
    background: var(--color-text-secondary);
  }
</style>
