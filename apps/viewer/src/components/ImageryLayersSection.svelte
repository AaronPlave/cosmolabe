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
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { vs, getRenderer, flyToRegion, sceneId } from '../lib/viewer-state.svelte';
  import type { BodyMesh, ImageryLayerInfo, ImageryLayerTime, ImageryTimePolicy, SurfaceTransitionState } from '@cosmolabe/three';
  import { ArrowDown, ArrowUp, ChevronRight, Crosshair, Lock, Plus, X } from 'lucide-svelte';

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
  let dialogOpen = $state(false);
  let opener: HTMLButtonElement | undefined;
  let dragging = $state<string | null>(null);
  let swap = $state<{ layer: string; opacity?: number } | null>(null);
  function openDialog(button: HTMLButtonElement, layer?: string) {
    opener = button;
    view = { key: context, layer };
    dialogOpen = true;
  }

  function restoreDialogFocus(event: Event) {
    if (!opener?.isConnected) return;
    event.preventDefault();
    opener.focus({ preventScroll: true });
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
    activeLimit: number | null;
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
      activeLimit: bm.activeImageryLayerLimit,
      canAdd: !!bm.runtimeImageryTarget,
    };
  });

  let context = $derived(JSON.stringify([sceneId(), bodyName ?? vs.selectedBodyName, surface?.body]));
  let active = $derived(view?.key === context ? view : null);
  let selectedLayer = $derived(surface?.layers.find(layer => layer.id === active?.layer));

  $effect(() => {
    if (view && (view.key !== context || (view.layer && !selectedLayer))) {
      dialogOpen = false;
      view = null;
    }
  });

  /** Top of the stack first, as layer lists usually read. */
  let topFirst = $derived(surface ? [...surface.layers].reverse() : []);
  let enabledCount = $derived(surface ? surface.layers.filter(l => l.visible).length : 0);
  let activeOverlays = $derived(topFirst.filter(l => l.optional && l.visible && l.opacity > 0));
  let activeCount = $derived(activeOverlays.length + (surface?.layers.some(l => !l.optional) ? 1 : 0));
  let full = $derived(surface?.activeLimit != null && activeCount >= surface.activeLimit);
  $effect(() => { void context; swap = null; });

  function bodyMesh() {
    return surface ? getRenderer()?.getBodyMesh(surface.body) ?? null : null;
  }

  function setVisible(layer: ImageryLayerInfo, input: HTMLInputElement) {
    if (!surface) return;
    if (!setImageryVisible(surface.body, layer.id, input.checked)) {
      if (input.checked && full) swap = { layer: layer.id };
      input.checked = layer.visible;
    } else swap = null;
    rev++;
  }

  function setOpacity(layer: ImageryLayerInfo, input: HTMLInputElement) {
    if (!surface) return;
    const opacity = Number(input.value);
    if (!setImageryOpacity(surface.body, layer.id, opacity)) {
      if (layer.visible && opacity > 0 && full) swap = { layer: layer.id, opacity };
      input.value = String(layer.opacity);
    } else swap = null;
    rev++;
  }

  function replaceOverlay(id: string) {
    if (!id || !surface || !swap) return;
    const target = swap;
    const body = surface.body;
    // The limit may have changed while the user chose an overlay to hide.
    const show = () => target.opacity === undefined
      ? setImageryVisible(body, target.layer, true)
      : setImageryOpacity(body, target.layer, target.opacity);
    if (!show() && setImageryVisible(body, id, false) && !show()) setImageryVisible(body, id, true);
    swap = null;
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

  interface Badge { text: string; tone: 'muted' | 'warn' | 'error'; title: string }

  /** Why an enabled layer is not showing, or showing worse than it can; null when it is fine. */
  function badge(layer: ImageryLayerInfo, s: Surface): Badge | null {
    if (!layer.visible || layer.opacity === 0) return null;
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
    if (s.state !== 'streamed') return null;
    const v = layer.view;
    if (!v) return layer.role === 'overlay' ? { text: 'Loading', tone: 'muted', title: 'Waiting for tiles' } : null;
    if (!v.inCoverage) {
      if (layer.status === 'idle' && !layer.requests) return { text: 'Loading', tone: 'muted', title: 'Waiting for imagery tiles' };
      // A global layer is out of view only when the globe is, which needs no badge.
      return layer.bounds ? { text: 'Out of view', tone: 'muted', title: `Covers ${formatBounds(layer.bounds)}; none of it is in view` } : null;
    }
    if (v.zoomLevel !== null && v.zoomLevel < layer.minZoom) {
      if (v.cacheFull) {
        return { text: 'Cache full', tone: 'warn', title: 'The tile cache is full, so finer tiles cannot load here' };
      }
      return { text: 'Zoom in', tone: 'muted', title: 'Too far out for this layer’s data; zoom closer to see it' };
    }
    if (v.missingTiles > 0) {
      return { text: 'Gaps', tone: 'warn', title: `${plural(v.missingTiles, 'tile')} in view could not load this layer; the layers beneath show through` };
    }
    if (v.degradedTiles > 0) {
      return { text: 'Lower res', tone: 'warn', title: `${plural(v.degradedTiles, 'tile')} in view could not load (or read) at full detail; coarser tiles stand in` };
    }
    if (v.cacheFull && v.refiningTiles) return { text: 'Cache full', tone: 'warn', title: 'The imagery cache is full; coarser tiles remain in view' };
    if (v.refiningTiles || v.zoomLevel === null) return { text: 'Loading', tone: 'muted', title: 'Waiting for imagery tiles at the current view detail' };
    if (v.atSourceLimit) return { text: 'Max detail', tone: 'muted', title: 'Showing the finest tile detail this source offers here' };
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

  function regionalBounds(bounds: ImageryLayerInfo['bounds']): ImageryLayerInfo['bounds'] {
    if (!bounds) return null;
    const [west, south, east, north] = bounds;
    return west === -180 && south === -90 && east === 180 && north === 90 ? null : bounds;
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

{#snippet swapControl()}
  {#if swap}
    <div class="flex items-center gap-1">
      <select class="time-select min-w-0 flex-1" aria-label="Choose an overlay to hide" onchange={e => replaceOverlay(e.currentTarget.value)}>
        <option value="">Choose an overlay to hide</option>
        {#each activeOverlays as overlay (overlay.id)}
          <option value={overlay.id}>{overlay.name}</option>
        {/each}
      </select>
      <button type="button" class="row-action" title="Cancel layer change" aria-label="Cancel layer change" onclick={() => swap = null}><X size={14} /></button>
    </div>
  {/if}
{/snippet}

{#if surface}
  <div class="relative mt-2 border-t border-border pt-2">
    <details bind:open>
      <summary class="ui-section-label imagery-summary">
        <ChevronRight class="imagery-chevron shrink-0" size={13} aria-hidden="true" />
        Imagery{#if surface.body !== (bodyName ?? vs.selectedBodyName)}&nbsp;&middot; {surface.body}{/if}
        <span class="ui-meta normal-case tracking-normal font-normal">{enabledCount} enabled</span>
      </summary>
      <ul class="flex flex-col" aria-label="Imagery layers, top first">
        {#each topFirst as layer (layer.id)}
          {@const b = badge(layer, surface)}
          {@const bounds = regionalBounds(layer.bounds)}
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
                  aria-label="Show {layer.name}" onchange={(event) => setVisible(layer, event.currentTarget)} />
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
                onclick={event => { highlight(null); openDialog(event.currentTarget, layer.id); }}>{layer.name}</button>
              {#if b}
                <span class="badge" data-tone={b.tone} title={b.title}>{b.text}</span>
              {/if}
              {#if bounds}
                <button type="button" class="row-action" title="Fly to layer" aria-label="Fly to {layer.name}"
                  onclick={() => flyToRegion(surface.body, bounds, layer.latitudeConvention)}><Crosshair size={14} /></button>
              {/if}
            </div>
            {#if swap?.layer === layer.id && !dialogOpen}
              <div class="layer-indent">{@render swapControl()}</div>
            {/if}
            {#if layer.temporal && layer.visible}
              <div class="ui-meta layer-indent layer-day" class:muted={layer.temporal.date === null}>{timeSummary(layer.temporal)}</div>
            {/if}
          </li>
        {/each}
      </ul>
    </details>
    {#if surface.canAdd}
      <button type="button" class="row-action add-action" aria-haspopup="dialog" aria-label="Add imagery" title="Add imagery"
        onclick={event => openDialog(event.currentTarget)}><Plus size={15} /></button>
    {/if}
  </div>

  {#if active && (!active.layer || selectedLayer)}
    {#key active}
      <Dialog.Root bind:open={dialogOpen}>
        <Dialog.Content class="max-h-[calc(100cqh-2rem)] overflow-y-auto sm:max-w-[36rem]" onCloseAutoFocus={restoreDialogFocus}>
          <Dialog.Header class="min-w-0 pr-8">
            <Dialog.Title class="wrap-anywhere">{selectedLayer?.name ?? `Add imagery for ${surface.body}`}</Dialog.Title>
          </Dialog.Header>
          {#if !active.layer}
            <div class="text-sm text-text-primary"><AddImagery body={surface.body} frame={surface.frame} onadd={() => rev++} /></div>
          {:else if selectedLayer}
            {@const layer = selectedLayer}
            {@const stackIndex = surface.layers.findIndex(item => item.id === layer.id)}
            <div class="layer-details text-sm text-text-primary">
              {#if layer.optional}
                <label class="flex items-center gap-2">
                  <input type="checkbox" checked={layer.visible} onchange={(event) => setVisible(layer, event.currentTarget)} />
                  Visible
                </label>
              {/if}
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
                    oninput={(e) => setOpacity(layer, e.currentTarget)}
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
              {#if swap?.layer === layer.id}{@render swapControl()}{/if}
              {#if layer.runtime}
                <button class="order-button" onclick={() => { removeImagery(surface.body, layer.id); rev++; dialogOpen = false; }} aria-label="Remove {layer.name}">Remove layer</button>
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
              {#if layer.source.frameRegistration === 'assumed'}
                <div class="text-xs text-text-secondary">Assumed frame · {layer.source.frame}</div>
              {/if}
              <details>
                <summary class="cursor-pointer">Source details and advanced options</summary>
                <dl class="layer-facts">
                  {#if layer.description}<dt>Description</dt><dd>{layer.description}</dd>{/if}
                  {#if layer.temporal}
                    <dt>Cadence</dt><dd>{layer.temporal.cadence === 'day' ? 'Daily (UTC)' : layer.temporal.cadence}</dd>
                    <dt>Available</dt><dd>{layer.temporal.range.start ?? 'unknown'} – {layer.temporal.range.end ?? 'present'}{#if layer.temporal.range.source === 'provider'} (from provider){/if}</dd>
                  {/if}
                  {#if layer.attribution || layer.source.endpoint}
                    <dt>Source</dt><dd>{layer.attribution || layer.source.endpoint}</dd>
                  {/if}
                  {#if layer.source.layer}<dt>Product</dt><dd>{layer.source.layer}</dd>{/if}
                  {#if layer.source.crs}<dt>Source CRS</dt><dd>{layer.source.crs}</dd>{/if}
                  {#if layer.source.frame}<dt>Fixed frame</dt><dd>{layer.source.frame}{layer.source.frameRegistration ? ` (${layer.source.frameRegistration})` : ''}</dd>{/if}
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
        </Dialog.Content>
      </Dialog.Root>
    {/key}
  {/if}
{/if}

<style>
  .imagery-summary {
    display: flex;
    align-items: center;
    gap: 5px;
    min-height: 22px;
    padding-right: 26px;
    cursor: pointer;
    list-style: none;
  }
  .imagery-summary::-webkit-details-marker { display: none; }
  details[open] > .imagery-summary :global(.imagery-chevron) { transform: rotate(90deg); }
  .row-action {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    color: var(--color-text-secondary);
    border-radius: 4px;
    cursor: pointer;
  }
  .row-action:hover { background: var(--color-surface-3); color: var(--color-text-primary); }
  .add-action { position: absolute; right: 0; top: 8px; }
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
  .layer-facts dd { overflow-wrap: anywhere; }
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
