<script lang="ts" module>
  /** Open state survives selecting another body, for this page session only. */
  let rememberedOpen = false;
</script>

<script lang="ts">
  import { setSurfaceBasemap, setImageryVisible, setImageryOpacity, setImageryInterpolation, moveImageryLayer, setImageryTime, removeImagery } from '../lib/appearance-control';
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
  import { untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { classifyImageryCoverage } from '@cosmolabe/three';
  import ImagerySourceDetails, { formatBounds } from './ImagerySourceDetails.svelte';
  import { openImagery } from '../lib/geographic-layers.svelte';
  import { imageryToggle } from '../lib/imagery-visibility';
  import * as Select from '$lib/components/ui/select/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { panelView, getRenderer, flyToRegion, sceneId } from '../lib/viewer-state.svelte';
  import type { BodyMesh, ImageryLayerInfo, ImageryLayerTime, ImageryTimePolicy, SurfaceTransitionState } from '@cosmolabe/three';
  import { ArrowDown, ArrowUp, Crosshair, Lock, Plus } from 'lucide-svelte';

  interface Props {
    /** A specific body, instead of following the selection. */
    bodyName?: string;
    /** Open regardless of the remembered state (the Surface layers imagery view). */
    startOpen?: boolean;
  }
  let { bodyName, startOpen = false }: Props = $props();
  // Given a body it is in Surface layers, otherwise in the inspector; it never moves between them.
  const vs = panelView(untrack(() => bodyName) ? 'layers' : 'info');

  // svelte-ignore state_referenced_locally
  let open = $state(startOpen || rememberedOpen);
  $effect(() => { rememberedOpen = open; });

  let view = $state<{ key: string; layer?: string } | null>(null);
  let dialogOpen = $state(false);
  let addButton = $state<HTMLButtonElement>();
  let opener: HTMLButtonElement | undefined;
  let dragging = $state<string | null>(null);
  let limitNotice = $state<string | null>(null);
  function openDialog(button: HTMLButtonElement, layer: string) {
    opener = button;
    limitNotice = null;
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
    basemaps: BodyMesh['surfaceBasemaps'];
  }

  let surface = $derived.by((): Surface | null => {
    void tick;
    void rev;
    const r = getRenderer();
    const target = bodyName ?? vs.selectedBodyName;
    if (!r || !target) return null;
    let bm = r.getBodyMesh(target);
    if (!bodyName && bm?.body.classification === 'spacecraft' && bm.imageryLayers.length === 0 && !bm.canAddRuntimeImagery && bm.body.parentName) bm = r.getBodyMesh(bm.body.parentName);
    if (!bm || (!bm.canAddRuntimeImagery && bm.imageryLayers.length === 0)) return null;
    return {
      body: bm.body.name,
      frame: bm.bodyFixedFrame,
      layers: bm.imageryLayers,
      state: bm.surfaceTransitionState,
      activeLimit: bm.activeImageryLayerLimit,
      canAdd: !!bm.canAddRuntimeImagery,
      basemaps: bm.surfaceBasemaps,
    };
  });

  let unsupportedBody = $derived.by(() => {
    void tick;
    const target = bodyName ?? vs.selectedBodyName;
    const body = target ? getRenderer()?.getBodyMesh(target)?.body : undefined;
    return body && ['planet', 'moon', 'asteroid', 'comet'].includes(body.classification ?? '') ? body.name : null;
  });

  let context = $derived(JSON.stringify([sceneId(), bodyName ?? vs.selectedBodyName, surface?.body]));
  let active = $derived(view?.key === context ? view : null);
  let selectedLayer = $derived(surface?.layers.find(layer => layer.id === active?.layer));

  $effect(() => {
    if (view && view.key !== context) {
      dialogOpen = false;
      view = null;
    } else if (view?.layer && !selectedLayer) {
      dialogOpen = false;
    }
  });

  /** Top of the stack first, as layer lists usually read. */
  let topFirst = $derived(surface ? [...surface.layers].reverse().filter(layer =>
    !surface?.basemaps?.choices.some(choice => choice.id === layer.id)) : []);
  let enabledCount = $derived(surface ? surface.layers.filter(l => l.visible).length : 0);
  let activeCount = $derived(surface?.layers.filter(l => !l.optional || (shown(l) && l.opacity > 0)).length ?? 0);
  let full = $derived(surface?.activeLimit != null && activeCount >= surface.activeLimit);
  $effect(() => { void context; void full; limitNotice = null; });

  /** Asked for but waiting for texture units (#428): the layer stays checked, drawn once there is room. */
  function waiting(layer: ImageryLayerInfo): boolean { return imageryToggle(layer).waiting; }
  /** Drawn: asked for and not waiting for room. */
  function shown(layer: ImageryLayerInfo): boolean { return imageryToggle(layer).shown; }
  /** A waiting layer's checkbox reads as neither on nor off; unchecking it stops the wait. */
  function indeterminate(input: HTMLInputElement, on: boolean) {
    input.indeterminate = on;
    return { update(next: boolean) { input.indeterminate = next; } };
  }

  function bodyMesh() {
    return surface ? getRenderer()?.getBodyMesh(surface.body) ?? null : null;
  }

  function setVisible(layer: ImageryLayerInfo, input: HTMLInputElement) {
    if (!surface) return;
    if (!setImageryVisible(surface.body, layer.id, input.checked)) {
      if (input.checked && full) limitNotice = layer.id;
      input.checked = layer.visible;
    } else limitNotice = null;
    rev++;
  }

  function setOpacity(layer: ImageryLayerInfo, input: HTMLInputElement) {
    if (!surface) return;
    const opacity = Number(input.value);
    if (!setImageryOpacity(surface.body, layer.id, opacity)) {
      if (layer.visible && opacity > 0 && full) limitNotice = layer.id;
      input.value = String(layer.opacity);
    } else limitNotice = null;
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
    const coverage = classifyImageryCoverage(layer?.bounds);
    footprintOwner = coverage && !coverage.nearGlobal ? bodyMesh() : null;
    footprintOwner?.showImageryFootprint(layer!.bounds, layer!.latitudeConvention);
  }
  let surfaceBody = $derived(surface?.body);
  $effect(() => { void surfaceBody; return () => highlight(null); });

  interface Badge { text: string; tone: 'muted' | 'warn' | 'error'; title: string }

  /** Why an enabled layer is not showing, or showing worse than it can; null when it is fine. */
  function badge(layer: ImageryLayerInfo, s: Surface): Badge | null {
    // Waiting for texture units (#428): still checked, drawn by itself once there is room.
    if (waiting(layer)) {
      return { text: 'No room', tone: 'warn', title: 'This device has no texture units left for another imagery layer on this terrain. It shows once there is room: hide another layer or turn terrain shadows off. Uncheck it to stop waiting.' };
    }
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
      return layer.bounds && !classifyImageryCoverage(layer.bounds)?.global ? { text: 'Out of view', tone: 'muted', title: `Covers ${formatBounds(layer.bounds)}; none of it is in view` } : null;
    }
    if (v.gpuUnavailable) return { text: 'GPU upload paused', tone: 'warn', title: 'New imagery uploads are paused after a GPU upload error' };
    if (v.zoomLevel !== null && v.zoomLevel < layer.minZoom) {
      if (v.cacheFull) {
        return { text: 'Detail limited', tone: 'warn', title: 'The shared imagery page budget limits finer tiles for this layer in this view' };
      }
      return { text: 'Zoom in', tone: 'muted', title: 'Too far out for this layer’s data; zoom closer to see it' };
    }
    if (v.missingTiles > 0) {
      return { text: 'Gaps', tone: 'warn', title: `${plural(v.missingTiles, 'tile')} in view could not load this layer; the layers beneath show through` };
    }
    if (v.degradedTiles > 0) {
      const matrices = v.sourceMatrices;
      const causes = [
        matrices?.readBudgetTiles ? `${plural(matrices.readBudgetTiles, 'tile')} limited by the source read budget` : '',
        matrices?.fallbackTiles ? `${plural(matrices.fallbackTiles, 'tile')} using coarser data after a failed read` : '',
      ].filter(Boolean);
      return { text: 'Lower res', tone: 'warn', title: causes.join(' · ') || `${plural(v.degradedTiles, 'tile')} in view use coarser data` };
    }
    if (v.cacheFull && v.refiningTiles) return { text: 'Detail limited', tone: 'warn', title: 'The shared imagery page budget limits finer tiles for this layer; coarser tiles remain in view' };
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

  function formatResolution(m: number): string {
    if (m < 1) return `${(m * 100).toFixed(0)} cm/px`;
    if (m < 1000) return `${m.toFixed(m < 10 ? 1 : 0)} m/px`;
    return `${(m / 1000).toFixed(1)} km/px`;
  }

</script>

{#snippet capacityNotice(limit: number | null)}
  <p role="status" class="text-xs text-text-secondary">The {limit}-layer active imagery limit is reached. Hide a layer before enabling another.</p>
{/snippet}

{#if surface}
  <div class="imagery-section mt-2 border-t border-border pt-2">
    <details bind:open>
      <summary class="ui-section-label cursor-pointer select-none rounded-sm focus-visible:outline-ring">
        Imagery{#if surface.body !== (bodyName ?? vs.selectedBodyName)}&nbsp;&middot; {surface.body}{/if}
        <span class="ui-meta ms-1 normal-case tracking-normal font-normal">{enabledCount} enabled</span>
      </summary>
      {#if surface.basemaps}
        {@const basemaps = surface.basemaps}
        {@const selected = surface.layers.find(layer => layer.id === basemaps.selected)}
        {@const status = selected ? badge(selected, surface) : null}
        <label class="flex items-center justify-between gap-2 py-2">
          <span class="ui-body">Basemap</span>
          <select class="ui-control" value={basemaps.selected ?? ''} onchange={event => {
            if (surface) setSurfaceBasemap(surface.body, event.currentTarget.value || null);
            rev++;
          }}>
            {#each basemaps.choices as choice (choice.id)}
              <option value={choice.id}>{choice.name}</option>
            {/each}
            <option value="">Neutral relief</option>
          </select>
        </label>
        {#if selected}
          <div class="flex items-center gap-2 pb-1">
            <button type="button" class="layer-name ui-meta text-text-primary" aria-haspopup="dialog"
              aria-label="{selected.name} details" onclick={event => openDialog(event.currentTarget, selected.id)}>Source details</button>
            {#if status}
              <span class="badge" data-tone={status.tone} role="status" title={status.title}>{status.text}</span>
            {/if}
          </div>
        {/if}
      {/if}
      <ul class="flex flex-col" aria-label="Imagery layers, top first">
        {#each topFirst as layer (layer.id)}
          {@const b = badge(layer, surface)}
          {@const bounds = classifyImageryCoverage(layer.bounds)?.localized ? layer.bounds : null}
          <li
            class="layer"
            class:off={!shown(layer)}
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
                <input type="checkbox" class="layer-toggle" checked={layer.visible} use:indeterminate={waiting(layer)}
                  aria-label="Show {layer.name}{waiting(layer) ? ' (waiting for room)' : ''}" onchange={(event) => setVisible(layer, event.currentTarget)} />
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
            {#if limitNotice === layer.id && !dialogOpen}
              <div class="layer-indent">{@render capacityNotice(surface.activeLimit)}</div>
            {/if}
            {#if layer.temporal && layer.visible}
              <div class="ui-meta layer-indent layer-day" class:muted={layer.temporal.date === null}>{timeSummary(layer.temporal)}</div>
            {/if}
          </li>
        {/each}
      </ul>
    </details>
    {#if surface.canAdd}
      <button type="button" class="row-action add-action focus-visible:outline-ring" bind:this={addButton} aria-label="Add imagery" title="Add imagery"
        onclick={() => openImagery(surface.body, true, bodyName ? null : vs.selectedBodyName)}><Plus size={15} /></button>
    {/if}
  </div>

  {#if active}
    {#key active}
      <Dialog.Root bind:open={dialogOpen}>
        <Dialog.Content class="max-h-[calc(100cqh-2rem)] overflow-y-auto sm:max-w-[36rem]" onCloseAutoFocus={restoreDialogFocus}>
          <Dialog.Header class="min-w-0 pr-8">
            <Dialog.Title class="wrap-anywhere text-lg leading-snug font-semibold">{selectedLayer?.name}</Dialog.Title>
            {#if selectedLayer}
              <Dialog.Description class="wrap-anywhere">{selectedLayer.source.endpoint ? new URL(selectedLayer.source.endpoint).hostname : selectedLayer.attribution || 'Catalog imagery'}</Dialog.Description>
            {/if}
          </Dialog.Header>
          {#if selectedLayer}
            {@const layer = selectedLayer}
            {@const basemap = surface.basemaps?.choices.some(choice => choice.id === layer.id)}
            {@const stackIndex = surface.layers.findIndex(item => item.id === layer.id)}
            {@const coverage = classifyImageryCoverage(layer.bounds)}
            {@const flyBounds = coverage?.localized ? layer.bounds : null}
            {@const serviceUrl = bodyMesh()?.getImageryLayerServiceUrl(layer.id) ?? layer.source.endpoint}
            <div class="grid gap-4 text-sm text-text-primary">
              <div class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-2">
                {#if layer.optional && !basemap}
                  <label for="imagery-layer-visible">Visible</label>
                  <input id="imagery-layer-visible" type="checkbox" class="size-4 justify-self-end" checked={layer.visible}
                    use:indeterminate={waiting(layer)} onchange={(event) => setVisible(layer, event.currentTarget)} />
                {/if}
                {#if layer.interpolation}
                  <span>Pixel interpolation</span>
                  <Select.Root type="single" value={layer.interpolation} onValueChange={value => {
                    if (value === 'smooth' || value === 'nearest') {
                      if (setImageryInterpolation(surface.body, layer.id, value)) rev++;
                    }
                  }}>
                    <Select.Trigger size="sm" class="ui-control h-7 min-w-0 justify-self-end rounded border-border bg-surface-3 px-2 text-text-primary" aria-label="Pixel interpolation">
                      <Select.Value>{layer.interpolation === 'nearest' ? 'Nearest' : 'Smooth'}</Select.Value>
                    </Select.Trigger>
                    <Select.Content align="end" class="rounded border border-border-strong bg-surface-2 p-1">
                      <Select.Item value="smooth" label="Smooth" />
                      <Select.Item value="nearest" label="Nearest" />
                    </Select.Content>
                  </Select.Root>
                {/if}
                {#if layer.role === 'overlay' && !basemap}
                  <label for="imagery-layer-opacity">Opacity</label>
                  <div class="grid grid-cols-[minmax(0,1fr)_4ch] items-center gap-3">
                    <input
                      id="imagery-layer-opacity"
                      type="range"
                      class="appearance-slider w-full min-w-0"
                      style:--slider-fill={`${layer.opacity * 100}%`}
                      min="0"
                      max="1"
                      step="0.05"
                      value={layer.opacity}
                      disabled={!layer.visible}
                      aria-label="{layer.name} opacity"
                      aria-valuetext="{Math.round(layer.opacity * 100)}%"
                      oninput={(e) => setOpacity(layer, e.currentTarget)}
                    />
                    <span class="ui-readout text-right text-text-secondary">{Math.round(layer.opacity * 100)}%</span>
                  </div>
                  <span>Order</span>
                  <div class="inline-flex justify-self-end divide-x divide-border rounded-md border border-border" role="group" aria-label="Reorder {layer.name}">
                    <Button variant="ghost" size="icon-sm" class="rounded-e-none" disabled={stackIndex >= surface.layers.length - 1}
                      onclick={() => move(layer, true)} title="Move layer up" aria-label="Move {layer.name} up"><ArrowUp /></Button>
                    <Button variant="ghost" size="icon-sm" class="rounded-s-none" disabled={stackIndex <= (surface.layers[0]?.role === 'base' ? 1 : 0)}
                      onclick={() => move(layer, false)} title="Move layer down" aria-label="Move {layer.name} down"><ArrowDown /></Button>
                  </div>
                {/if}
                {#if !layer.optional && !basemap}<span class="col-span-full text-text-secondary">Base layer · always visible</span>{/if}
                {#if limitNotice === layer.id}<div class="col-span-full">{@render capacityNotice(surface.activeLimit)}</div>{/if}
              </div>
              {#if layer.temporal}
                {@const t = layer.temporal}
                <div class="grid gap-2 rounded-md border border-border p-3" role="group" aria-label="{layer.name} observation date">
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
                    {t.semantics === 'acquisition' ? 'Acquisition date (UTC)' : t.semantics === 'valid' ? 'Validity date (UTC)' : 'Service date (UTC)'}
                  </div>
                </div>
              {/if}
              <ImagerySourceDetails>
                {#if layer.description}<dt>Description</dt><dd>{layer.description}</dd>{/if}
                {#if layer.temporal}
                  <dt>Cadence</dt><dd>{layer.temporal.cadence === 'day' ? 'Daily (UTC)' : layer.temporal.cadence}</dd>
                  <dt>Available</dt><dd>{layer.temporal.range.start ?? 'unknown'} – {layer.temporal.range.end ?? 'present'}{#if layer.temporal.range.source === 'provider'} (from provider){/if}</dd>
                {/if}
                {#if layer.attribution}<dt>Attribution</dt><dd>{layer.attribution}</dd>{/if}
                {#if serviceUrl}<dt>Service URL</dt><dd>{serviceUrl}</dd>{/if}
                {#if layer.source.layer}<dt>Product</dt><dd>{layer.source.layer}</dd>{/if}
                {#if layer.source.crs}<dt>Source CRS</dt><dd>{layer.source.crs}</dd>{/if}
                {#if layer.source.frame}<dt>Fixed frame</dt><dd>{layer.source.frame}{layer.source.frameRegistration ? ` (${layer.source.frameRegistration})` : ''}</dd>{/if}
                <dt>Coverage</dt><dd title={layer.bounds ? `${layer.bounds.join(', ')} (W, S, E, N)` : undefined}>{coverage?.global ? 'Global' : layer.bounds ? formatBounds(layer.bounds) : 'Unspecified'}</dd>
                {#if layer.runtime?.license}<dt>License</dt><dd>{layer.runtime.license}</dd>{/if}
                {#if layer.resolutionMeters != null}
                  <dt>Source resolution</dt><dd>{formatResolution(layer.resolutionMeters)}</dd>
                {/if}
                {#if layer.illumination}
                  <dt>Illumination</dt><dd>{layer.illumination === 'reflectance' ? 'Reflectance, lit by the simulated Sun' : layer.illumination === 'baked' ? 'Includes acquisition shading. Original preserves it on the day side. Simulated (approximate) applies current sunlight over it.' : layer.illumination === 'night' ? 'Emitted light such as city lights. Added over the layers beneath where the Sun is down, fading across the terminator, never covering the surface.' : 'Undeclared. Uses simulated illumination.'}</dd>
                {/if}
                {#if layer.metersPerPixel != null}
                  <dt>Finest advertised grid</dt><dd>~{formatResolution(layer.metersPerPixel)}{#if layer.view?.sourceMatrices} · matrix {layer.view.sourceMatrices.finest}{:else} · zoom {layer.maxLevel}{/if}</dd>
                {/if}
                {#if layer.temporal?.switches}<dt>Date changes</dt><dd>{layer.temporal.switches}</dd>{/if}
                {#if layer.view?.sourceMatrices}
                  {@const matrices = layer.view.sourceMatrices}
                  {#if matrices.requested.length}<dt>Target matrices</dt><dd>{matrices.requested.join(', ')}</dd>{/if}
                  {#if matrices.displayed.length}<dt>Displayed matrices</dt><dd>{matrices.displayed.join(', ')}</dd>{/if}
                  {#if matrices.readBudgetTiles}<dt>Source read limit</dt><dd>{plural(matrices.readBudgetTiles, 'tile')} at lower detail</dd>{/if}
                  {#if matrices.fallbackTiles}<dt>Source fallback</dt><dd>{plural(matrices.fallbackTiles, 'tile')} using coarser data after a failed read</dd>{/if}
                {/if}
                {#if !layer.interpolation}<dt>Pixel interpolation</dt><dd>Fixed by this surface renderer</dd>{/if}
                {#if layer.view?.zoomLevel != null}
                  <dt>In view</dt><dd>{layer.view.sourceMatrices ? 'Cube zoom' : 'Zoom'} {layer.view.zoomLevel}{#if layer.view.degradedTiles}, {plural(layer.view.degradedTiles, 'tile')} from coarser data{/if}{#if layer.view.missingTiles}, {plural(layer.view.missingTiles, 'tile')} missing{/if}</dd>
                {/if}
                {#if layer.requests > 0}
                  <dt>Session</dt><dd>{plural(layer.requests, 'request')}{#if layer.failedTiles}, {layer.failedTiles} failed{/if}</dd>
                {/if}
              </ImagerySourceDetails>
            </div>
            {#if flyBounds || layer.runtime}
              <Dialog.Footer class="flex-row items-center justify-end border-border">
                {#if layer.runtime}
                  <Button variant="destructive" size="sm" class="me-auto" onclick={() => {
                    if (removeImagery(surface.body, layer.id)) {
                      opener = addButton ?? opener;
                      rev++;
                      dialogOpen = false;
                    }
                  }} aria-label="Remove {layer.name}">Remove layer</Button>
                {/if}
                {#if flyBounds}
                  <Button variant="outline" size="sm" onclick={() => { flyToRegion(surface.body, flyBounds, layer.latitudeConvention); dialogOpen = false; }}>
                    <Crosshair /> Fly to
                  </Button>
                {/if}
              </Dialog.Footer>
            {/if}
          {/if}
        </Dialog.Content>
      </Dialog.Root>
    {/key}
  {/if}
{:else if unsupportedBody}
  <p class="ui-meta">Imagery is unavailable for {unsupportedBody}’s current surface.</p>
{/if}

<style>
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
  .imagery-section {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: minmax(22px, auto) auto;
  }
  .imagery-section details {
    display: grid;
    grid-area: 1 / 1 / span 2 / -1;
    grid-template-columns: subgrid;
    grid-template-rows: subgrid;
  }
  .imagery-section summary { align-self: center; grid-area: 1 / 1; }
  .imagery-section details::details-content { grid-area: 2 / 1 / auto / -1; }
  .add-action { grid-area: 1 / 2; align-self: center; }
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
</style>
