<script lang="ts">
  import { Ellipsis, Eye, EyeOff, Image, Scan, RotateCw } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import Button from '$lib/components/ui/button/button.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import ObservationProductId from './ObservationProductId.svelte';
  import ObservationArchiveSearch from './ObservationArchiveSearch.svelte';
  import ObservationRecordList from './ObservationRecordList.svelte';
  import ObservationAutoDiscovery from './ObservationAutoDiscovery.svelte';
  import { autoDiscovery, autoDiscoveryProviders, dismissAutoObservation, keepAutoObservation, removeArchiveObservation } from '../lib/observation-auto.svelte';
  import { isAutomaticSource } from '../lib/observation-archives';
  import { defaultObservationProviders } from '../lib/observation-archives/builtins';
  import { workspace } from '../lib/workspace.svelte';
  import {
    loadedObservations, matchesObservation, observationControl as control, observationLocationLabel, observationReplayLabel, observationUtc, type LoadedObservation,
  } from '../lib/observation-control.svelte';
  import {
    compareObservationExposure, comparisonExposure, getRenderer, inspectObservationPhoto, previewObservationSelection, vs,
  } from '../lib/viewer-state.svelte';
  import { observationProjectionControl as projections } from '../lib/observation-projection-control';
  import { formatObservationResolution } from '../lib/observation-format';
  import { imageDisplayAction, imageDisplayLabel, imageProjectionId, imageWindowLabel, setPersistentImage, toggleSurfaceImage, useAuthoredImageTiming } from '../lib/observation-image-display';
  import { shell, toolDef } from '../lib/shell.svelte';

  let { onClose }: { onClose: () => void } = $props();
  const renderer = $derived.by(() => { void vs.observationRevision; return getRenderer(); });
  const providers = $derived(workspace.embedded ? workspace.observationArchives : defaultObservationProviders(renderer));
  const count = $derived(loadedObservations().filter(row => !isAutomaticSource(row.record.runtimeSource)).length);
  const autoProviders = $derived(autoDiscoveryProviders(providers));
  let mode = $state<'scene' | 'discover' | 'auto'>('scene');
  const archive = $derived(mode === 'discover');
  let revision = $state(0);
  let error = $state('');
  let replaying = $state(false);
  let scene = $state.raw<ReturnType<typeof getRenderer>>();
  $effect(() => {
    const current = renderer;
    if (current !== scene) {
      scene = current;
      mode = 'scene';
      error = '';
    }
  });

  function photoProvider(id: string | null) {
    return id ? providers.find(provider => provider.photo?.matches(id))?.photo : undefined;
  }

  function viewPhoto(row: LoadedObservation, component: number) {
    const { productId, sourceUrl } = row.record;
    const selection = row.selections[component];
    const photo = photoProvider(productId);
    inspectObservationPhoto(selection, photo && productId && !selection.exposure?.previewImage
      ? { photo, productId, sourceUrl: sourceUrl ?? undefined } : undefined);
  }

  function isPinned(row: LoadedObservation, component: number) {
    void tick; void revision;
    const selection = row.selections[component];
    return !!selection.exposure && !!renderer?.getObservationsVisualizer().isPinned(selection.name, selection.exposure.groupIndex);
  }
  const images = $derived.by(() => {
    void tick; void revision;
    return new Map(renderer?.observationProjections.statuses().map(image => [image.id, image]));
  });
  const tick = $derived((void vs.frameTick, Math.floor(performance.now() / 200)));
  $effect(() => {
    const bound = renderer;
    return () => { if (getRenderer() === bound) previewObservationSelection(null); };
  });

  function act(action: () => void) {
    try { action(); revision++; error = ''; }
    catch (e) { error = e instanceof Error ? e.message : String(e); }
  }

  async function choose(row: LoadedObservation, action: 'select' | 'seek' | 'fly' | 'instrument' = 'select', part = 0) {
    if (action === 'instrument') replaying = true;
    try {
      const opts = { component: part };
      const ok = action === 'instrument' ? await control.replayObservation(row.record.ref, opts)
        : control.selectObservation(row.record.ref, { ...opts, action });
      if (!ok) throw new Error('This action is unavailable in the current scene.');
      revision++; error = '';
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
    finally { if (action === 'instrument') replaying = false; }
  }

  function locationLabel(selection: LoadedObservation['selections'][number]) {
    void tick;
    return observationLocationLabel(selection);
  }

  function rowImageComponent(row: LoadedObservation) {
    const selected = row.selections.findIndex(part => matchesObservation(vs.selectedObservation, part));
    const hasImage = (index: number) => {
      const id = imageProjectionId(row.selections[index]);
      return !!(row.record.components[index]?.projectionId || (id && images.has(id)));
    };
    return hasImage(selected) ? selected : row.selections.findIndex((_, index) => hasImage(index));
  }

  function imageActionLabel(action: string): string {
    if (action === 'Show on surface') return 'Show image on surface';
    if (action === 'Hide image') return 'Hide surface image';
    return action;
  }

  function showFootprint(row: LoadedObservation, component: number, show: boolean) {
    if (control.setObservationFootprintPinned(row.record.ref, show, { component }) && show && !vs.showObservations) {
      control.setObservationDisplayMode('footprint', 'auto');
    }
  }
</script>

<InstrumentPanel key="observations" title="Observations" width={toolDef('observations').width} initialHeightVh={55} fill {onClose}>
  <div class="observation-browser" class:compact-workspace={shell.layout === 'compact'}>
    {#if providers.length}
      <div class="flex shrink-0 gap-1" role="group" aria-label="Observation browser mode">
        <Button size="sm" variant={mode === 'scene' ? 'secondary' : 'ghost'} aria-pressed={mode === 'scene'} onclick={() => { mode = 'scene'; error = ''; }}>
          In scene ({count})
        </Button>
        <Button size="sm" variant={archive ? 'secondary' : 'ghost'} aria-pressed={archive} onclick={() => { mode = 'discover'; error = ''; }}>
          Discover
        </Button>
        {#if autoProviders.length}
          <Button size="sm" variant={mode === 'auto' ? 'secondary' : 'ghost'} aria-pressed={mode === 'auto'} onclick={() => { mode = 'auto'; error = ''; }}>
            {autoDiscovery.enabled ? 'Automatic (on)' : 'Automatic'}
          </Button>
        {/if}
      </div>
      <div class="observation-view discover" class:hidden={!archive}>
        {#key renderer}<ObservationArchiveSearch active={archive} {providers} />{/key}
      </div>
      {#if mode === 'auto' && autoProviders.length}
        <div class="observation-view"><ObservationAutoDiscovery providers={autoProviders} /></div>
      {/if}
    {/if}
    <div class="observation-view scene" class:hidden={mode !== 'scene' && providers.length > 0}>
      {#if error}<p class="ui-helper text-warning" role="alert">{error}</p>{/if}
      {#key renderer}
      <ObservationRecordList initialTarget={shell.observationTarget ?? ''} onChoose={choose} active={mode === 'scene'} {photoProvider}
        onPreview={row => previewObservationSelection(row?.selections[0] ?? null)}>
        {#snippet listActions()}
          {#if count}
            <Popover.Root>
              <Popover.Trigger class="icon-action" aria-label="Scene actions" title="Scene actions"><Ellipsis size={16} /></Popover.Trigger>
              <Popover.Content role="dialog" aria-label="Scene actions" align="end" class="w-auto max-w-[calc(100cqw-24px)]">
                <Popover.Close class="ui-control rounded px-2 hover:bg-surface-3" title="Time-active and selected footprints can still appear"
                  onclick={() => act(() => control.clearObservationFootprintPins())}>Clear persistent footprints</Popover.Close>
              </Popover.Content>
            </Popover.Root>
          {/if}
        {/snippet}
        {#snippet rowControls(row)}
          {@const selection = row.selections[rowImageComponent(row)]}
          {@const id = imageProjectionId(selection)}
          {@const image = id ? images.get(id) : undefined}
          {#if selection?.exposure?.recordId && id}
            {@const productId = selection.exposure.recordId}
            {@const action = imageDisplayAction(image)}
            {@const state = imageDisplayLabel(image, true)}
            <button class="icon-action" class:drawn={state === 'Visible'} class:text-warning={action === 'Retry image'}
              aria-label={imageActionLabel(action)} title={`${imageActionLabel(action)} · ${state}`} data-surface-image-state={state}
              data-image-enabled={image?.visible ?? false}
              onclick={() => act(() => toggleSurfaceImage(selection.name, productId, id))}>
              {#if action === 'Retry image'}<RotateCw size={16} />
              {:else if action === 'Hide image'}<Eye size={16} />
              {:else}<EyeOff size={16} />{/if}
              <span class="sr-only">{state}</span>
            </button>
          {:else if row.record.previewUrl || photoProvider(row.record.productId)}
            <button class="icon-action" aria-label={`View photo of ${row.record.label}`} title="View recorded photo"
              onclick={() => viewPhoto(row, 0)}><Image size={16} /></button>
          {:else if row.record.components[0]?.coverage === 'footprint'}
            {@const pinned = isPinned(row, 0)}
            <button class="icon-action" class:drawn={pinned} aria-pressed={pinned}
              aria-label="Persistent footprint" title={pinned ? 'Release persistent footprint' : 'Keep footprint across clock changes'}
              onclick={() => act(() => showFootprint(row, 0, !pinned))}><Scan size={16} /></button>
          {:else}
            <span class="empty-action"></span>
          {/if}
        {/snippet}
        {#snippet rowDetails(row)}
          {@const record = row.record}
          {@const component = Math.max(0, row.selections.findIndex(part => matchesObservation(vs.selectedObservation, part)))}
          {@const selection = row.selections[component]}
          {@const imagePart = row.selections[rowImageComponent(row)]}
          {@const imageId = imageProjectionId(imagePart)}
          {@const image = imageId ? images.get(imageId) : undefined}
          {@const details = record.components[component]}
          {@const coverage = renderer?.getObservationCoverageStatus(selection)}
          {@const compare = comparisonExposure(selection)}
          {@const replayLabel = observationReplayLabel(row, component)}
          {@const location = locationLabel(selection)}
          {@const hasPhoto = !!record.previewUrl || !!photoProvider(record.productId)}
          {@const pinned = isPinned(row, component)}
          <section class="selected-observation" aria-label="Selected observation">
            <div class="selection-header">
              <div class="min-w-0 flex-1">
                <h3 class="ui-body truncate font-medium" title={record.label}>{record.label}</h3>
                <p class="ui-helper truncate text-text-secondary">{record.target} · {observationUtc(record.acquisitionEt ?? record.startEt).slice(0, 10)}{record.instrument ? ` · ${record.instrument}` : ''}</p>
              </div>
              <Popover.Root>
                <Popover.Trigger class="icon-action" title="Product details and options" aria-label="Product details and options"><Ellipsis size={16} /></Popover.Trigger>
                <Popover.Content role="dialog" side="right" align="end" aria-label="Product details and options" class="ui-body w-[min(24rem,calc(100vw-2rem))] max-h-[min(65vh,25rem)] overflow-y-auto overflow-x-hidden [overflow-wrap:anywhere]">
                  <div class="grid min-w-0 gap-2">
                    {#if record.productId}<ObservationProductId value={record.productId} />{/if}
                    {#if record.campaign}<p>{record.campaign}</p>{/if}
                    <p>{record.acquisitionEt === null ? 'Window starts' : 'Exposure'} {observationUtc(record.acquisitionEt ?? record.startEt)}</p>
                    {#if record.acquisitionEt === null && record.endEt !== record.startEt}<p>Window ends {observationUtc(record.endEt)}</p>{/if}
                    {#if record.resolutionKm !== null}<p>{formatObservationResolution(record.resolutionKm)}{record.source === 'OPUS' ? ' at body center' : ''}</p>{/if}
                    {#if record.illumination?.emissionDeg !== undefined}<p>Boresight emission {record.illumination.emissionDeg.toFixed(1)}°</p>{/if}
                    {#if record.sourceUrl}<a class="underline" href={record.sourceUrl} target="_blank" rel="noreferrer">{record.source ?? 'Source product'}</a>{/if}
                    {#if record.provenance}<p>Provenance · {record.provenance}</p>{/if}
                    {#if record.intendedTarget}<p>Intended target · {record.intendedTarget}</p>{/if}
                    {#if record.projectionNote}<p>{record.projectionNote}</p>{/if}
                    {#if record.registration}
                      <ul class="grid gap-1" aria-label="Registration basis">{#each record.registration as line (line)}<li>{line}</li>{/each}</ul>
                    {/if}
                    {#if coverage}<p>{coverage}</p>{/if}
                    {#if image}
                      {#if image.message}<p>{image.message}</p>{/if}
                      {#if image.visible && imageDisplayAction(image) !== 'Hide image'}
                        <Button size="sm" variant="ghost" class="justify-self-start"
                          onclick={() => act(() => { projections.setObservationProjection(image.id, { visible: false }); })}>Hide image</Button>
                      {/if}
                      {#if !image.visible && imagePart && row.record.components[row.selections.indexOf(imagePart)].projectionId}
                        <Button size="sm" variant="ghost" onclick={() => act(() => { projections.removeObservationProjection(image.id); })}>Unload image resources</Button>
                      {/if}
                    {/if}
                    {#if details.coverage !== 'unavailable'}
                      <label class="ui-body flex items-center gap-2" title="Selected and time-active outlines can still appear">
                        <input type="checkbox" checked={pinned} onchange={e => act(() => showFootprint(row, component, e.currentTarget.checked))} />
                        Persistent footprint
                      </label>
                    {/if}
                    {#if record.components.length > 1}
                      <label class="ui-body">Surface
                        <select class="mode max-w-full" value={component} onchange={e => choose(row, 'select', Number(e.currentTarget.value))}>
                          {#each record.components as part, i (i)}<option value={i}>{part.target}</option>{/each}
                        </select>
                      </label>
                    {/if}
                    {#if image}
                      <label class="ui-body flex items-center gap-2">
                        <input type="checkbox" checked={useAuthoredImageTiming(image)}
                          onchange={e => act(() => setPersistentImage(image.id, !e.currentTarget.checked))} />
                        Follow observation time
                      </label>
                      {#if useAuthoredImageTiming(image)}<p class="ui-helper text-text-secondary">{imageWindowLabel(image)}</p>{/if}
                    {/if}
                    {#if replayLabel !== 'Replay available'}<p>{replayLabel}</p>{/if}
                    <div class="flex flex-wrap gap-1">
                      <Button size="sm" variant="ghost" onclick={() => choose(row, 'seek', component)}>Seek clock</Button>
                      {#if compare}
                        <Button size="sm" variant="ghost" onclick={() => act(() => compareObservationExposure(selection))}>Compare with reconstruction</Button>
                      {/if}
                      {#if isAutomaticSource(record.runtimeSource) && record.productId}
                        {@const id = record.productId}
                        <Button size="sm" variant="ghost" title="Automatic discovery placed this and will release it" onclick={() => keepAutoObservation(id)}>Keep in scene</Button>
                        <Button size="sm" variant="ghost" onclick={() => dismissAutoObservation(id)}>Hide</Button>
                      {/if}
                      {#if record.runtimeSource?.startsWith('archive:')}
                        {@const source = record.runtimeSource}
                        <Button size="sm" variant="ghost" onclick={() => { if (renderer) removeArchiveObservation(renderer, source); }}>Remove from scene</Button>
                      {/if}
                    </div>
                  </div>
                </Popover.Content>
              </Popover.Root>
            </div>
            <div class="projection">
              {#if imageId && imagePart?.exposure?.recordId}
                {@const productId = imagePart.exposure.recordId}
                {@const action = imageDisplayAction(image)}
                {@const state = imageDisplayLabel(image, true)}
                <div class="projection-heading">
                  <div class="min-w-0">
                    <p class="ui-body font-medium truncate">Surface projection</p>
                    <p class="ui-helper truncate" class:drawn={state === 'Visible'} class:text-text-secondary={state !== 'Visible'} title={state}>{state}</p>
                  </div>
                  <Button size="sm" class="min-h-[var(--size-control)]" variant={action === 'Show on surface' ? 'default' : 'outline'}
                    onclick={() => act(() => toggleSurfaceImage(imagePart.name, productId, imageId))}>{action}</Button>
                </div>
                <label class="ui-helper flex min-w-0 items-center gap-2 text-text-secondary">Opacity
                  <input class="min-w-0 flex-1" type="range" min="0" max="1" step="0.05" value={image?.opacity ?? 1}
                    disabled={!image} aria-label="Image opacity"
                    oninput={e => act(() => { projections.setObservationProjection(imageId, { opacity: e.currentTarget.valueAsNumber }); })} />
                  <span class="ui-readout">{Math.round((image?.opacity ?? 1) * 100)}%</span>
                </label>
              {:else}
                <div class="projection-heading">
                  <div class="min-w-0">
                    <p class="ui-body font-medium">Surface projection</p>
                    <p class="ui-helper text-text-secondary">
                      {details.coverage !== 'unavailable' ? (hasPhoto ? 'Photo and footprint' : 'Footprint only') : hasPhoto ? 'Photo only' : 'No image supplied'}
                    </p>
                  </div>
                </div>
                <p class="ui-helper truncate text-text-secondary" title={record.projectionNote ?? 'No registered image supplied'}>
                  {record.projectionNote ?? 'No registered image supplied'}
                </p>
              {/if}
            </div>
            <div class="acquisition-actions">
              <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" disabled={!hasPhoto} title={hasPhoto ? 'View recorded photo' : 'No archive photo is supplied'}
                onclick={() => viewPhoto(row, component)}>View photo</Button>
              <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" aria-label={location} title={`${location} without changing the clock`}
                onclick={() => choose(row, 'fly', component)}>Locate</Button>
              <Button size="sm" class="min-h-[var(--size-control)]" variant="ghost" disabled={replaying || replayLabel === 'Replay unavailable'}
                aria-label="Replay acquisition" title={replayLabel === 'Replay unavailable' ? replayLabel : 'Set clock to acquisition and open the live instrument'}
                onclick={() => choose(row, 'instrument', component)}>{replaying ? 'Preparing…' : 'Replay'}</Button>
            </div>
          </section>
        {/snippet}
      </ObservationRecordList>
      {/key}
    </div>
  </div>
</InstrumentPanel>

<style>
  .observation-browser {
    container: observations / size;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    gap: 4px;
    padding: var(--space-ui-2) var(--space-ui-3);
  }
  .observation-view {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    gap: 4px;
  }
  .observation-view.hidden { display: none; }
  .selected-observation { flex: none; min-width: 0; display: grid; gap: var(--space-ui-2); padding-top: var(--space-ui-2); border-top: 1px solid var(--color-border-strong); }
  .selection-header { display: flex; align-items: center; gap: var(--space-ui-2); padding-inline: var(--space-ui-2); }
  .projection { display: grid; grid-template-rows: 36px 20px; gap: var(--space-ui-1); min-width: 0; background: var(--color-surface-2); border-radius: var(--radius-sm); padding: var(--space-ui-2); }
  .projection-heading { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: var(--space-ui-2); }
  .acquisition-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-top: 1px solid var(--color-border); padding-top: var(--space-ui-1); }
  .empty-action { flex: none; width: 32px; }
  .icon-action {
    display: grid;
    flex: none;
    width: 32px;
    height: 32px;
    place-items: center;
    border-radius: 4px;
    color: var(--color-text-secondary);
  }
  button.icon-action:hover, .icon-action:focus-visible { background: var(--color-surface-2); color: var(--color-text-primary); }
  .drawn, .icon-action.drawn { color: var(--color-accent); }
  .icon-action.text-warning { color: var(--color-warning); }
  .mode { color: var(--color-text-primary); border: 1px solid var(--color-border); }
  .compact-workspace { min-height: min(52cqh, 420px); }
  @container observations (max-height: 400px) {
    .discover { overflow-y: auto; scrollbar-gutter: stable; }
  }
  @container observations (max-height: 265px) {
    .scene { overflow-y: auto; scrollbar-gutter: stable; }
  }
</style>
