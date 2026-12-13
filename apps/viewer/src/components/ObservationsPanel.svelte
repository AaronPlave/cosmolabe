<script lang="ts">
  import { CircleAlert, Clock3, Ellipsis, Eye, EyeOff, Focus, Info, LoaderCircle, Play, Scan } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import Button from '$lib/components/ui/button/button.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import ObservationArchiveSearch from './ObservationArchiveSearch.svelte';
  import ObservationPhoto from './ObservationPhoto.svelte';
  import ObservationRecordList from './ObservationRecordList.svelte';
  import { defaultObservationProviders } from '../lib/observation-archives/builtins';
  import { workspace } from '../lib/workspace.svelte';
  import {
    loadedObservations, matchesObservation, observationControl as control, observationReplayLabel, observationUtc, type LoadedObservation,
  } from '../lib/observation-control.svelte';
  import {
    compareObservationExposure, comparisonExposure, getRenderer, previewObservationSelection, vs,
  } from '../lib/viewer-state.svelte';
  import { observationProjectionControl as projections } from '../lib/observation-projection-control';
  import { formatObservationResolution } from '../lib/observation-format';
  import { imageDisplayAction, imageDisplayLabel, imageProjectionId, toggleSurfaceImage } from '../lib/observation-image-display';
  import { shell, toolDef } from '../lib/shell.svelte';

  let { onClose }: { onClose: () => void } = $props();
  const renderer = $derived.by(() => { void vs.observationRevision; return getRenderer(); });
  const providers = $derived(workspace.embedded ? workspace.observationArchives : defaultObservationProviders(renderer));
  const count = $derived(loadedObservations().length);
  let archive = $state(false);
  let revision = $state(0);
  let error = $state('');
  let replaying = $state(false);
  const images = $derived.by(() => {
    void tick; void revision;
    return new Map(renderer?.observationProjections.statuses().map(image => [image.id, image]));
  });
  const tick = $derived((void vs.frameTick, Math.floor(performance.now() / 200)));
  const pinned = $derived.by(() => {
    void tick; void revision;
    const selection = vs.selectedObservation;
    return !!selection?.exposure && !!renderer?.getObservationsVisualizer().isPinned(selection.name, selection.exposure.groupIndex);
  });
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
        <Button size="sm" variant={archive ? 'ghost' : 'secondary'} aria-pressed={!archive} onclick={() => { archive = false; error = ''; }}>
          In scene ({count})
        </Button>
        <Button size="sm" variant={archive ? 'secondary' : 'ghost'} aria-pressed={archive} onclick={() => { archive = true; error = ''; }}>
          Discover
        </Button>
      </div>
      <div class="observation-view discover" class:hidden={!archive}>
        {#key renderer}<ObservationArchiveSearch active={archive} {providers} />{/key}
      </div>
    {/if}
    <div class="observation-view scene" class:hidden={archive && providers.length > 0}>
      {#if error}<p class="ui-helper text-warning" role="alert">{error}</p>{/if}
      <ObservationRecordList initialTarget={shell.observationTarget ?? ''} onChoose={choose}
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
            <button class="icon-action" class:drawn={state === 'Visible'} class:text-warning={state === 'Image failed' || state === 'Image unavailable'}
              aria-label={imageActionLabel(action)} title={`${imageActionLabel(action)} · ${state}`} data-surface-image-state={state}
              onclick={() => act(() => toggleSurfaceImage(selection.name, productId, id))}>
              {#if state === 'Visible'}<Eye size={16} />
              {:else if state === 'Image failed' || state === 'Image unavailable'}<CircleAlert size={16} />
              {:else if state === 'Outside time window'}<Clock3 size={16} />
              {:else if state === 'Loading image' || state === 'Preparing surface image'}<LoaderCircle size={16} />
              {:else}<EyeOff size={16} />{/if}
              <span class="sr-only">{state}</span>
            </button>
          {:else if row.record.previewUrl}
            {#key row.record.previewUrl}
              <ObservationPhoto url={row.record.previewUrl} label={row.record.label} source={row.record.sourceUrl} iconOnly />
            {/key}
          {:else}
            <span class="icon-action" title={row.record.components.some(part => part.coverage !== 'unavailable') ? 'Footprint only' : 'No surface image'}><Scan size={15} /></span>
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
          <section class="selected-observation" aria-label="Selected observation">
            <div class="flex items-center gap-1">
              <h3 class="ui-body min-w-0 flex-1 truncate font-medium" title={record.label}>{record.label}</h3>
              <Popover.Root>
                <Popover.Trigger class="icon-action" title="Product details and options" aria-label="Product details and options"><Info size={16} /></Popover.Trigger>
                <Popover.Content role="dialog" side="right" align="end" aria-label="Product details and options" class="ui-body max-h-[min(65vh,22rem)] max-w-[calc(100cqw-24px)] overflow-y-auto">
                  <div class="flex flex-col items-start gap-1 pt-1">
                    <p>{[record.instrument, record.campaign, record.productId === record.label ? null : record.productId].filter(Boolean).join(' · ')}</p>
                    <p>{record.acquisitionEt === null ? 'Window starts' : 'Exposure'} {observationUtc(record.acquisitionEt ?? record.startEt)}</p>
                    {#if record.acquisitionEt === null && record.endEt !== record.startEt}<p>Window ends {observationUtc(record.endEt)}</p>{/if}
                    {#if record.resolutionKm !== null}<p>{formatObservationResolution(record.resolutionKm)}{record.source === 'OPUS' ? ' at body center' : ''}</p>{/if}
                    {#if record.illumination?.emissionDeg !== undefined}<p>Boresight emission {record.illumination.emissionDeg.toFixed(1)}°</p>{/if}
                    {#if record.sourceUrl}<a class="underline" href={record.sourceUrl} target="_blank" rel="noreferrer">{record.source ?? 'Source product'}</a>{/if}
                    {#if record.provenance}<p>Provenance · {record.provenance}</p>{/if}
                    {#if record.projectionNote}<p>{record.projectionNote}</p>{/if}
                    {#if coverage}<p>{coverage}</p>{/if}
                    {#if image}
                      <p>{image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined
                        ? 'Image stays on across clock changes.' : 'Image follows a time window.'}</p>
                      {#if image.message}<p>{image.message}</p>{/if}
                      <Button size="sm" variant="ghost" onclick={() => act(() => {
                        const always = image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined;
                        projections.setObservationProjection(image.id, { timeDisplay: always ? 'declared-window' : 'always' });
                      })}>{image.displayWindow.startEt === undefined && image.displayWindow.endEt === undefined ? 'Use observation window' : 'Show across clock changes'}</Button>
                      {#if !image.visible && imagePart && row.record.components[row.selections.indexOf(imagePart)].projectionId}
                        <Button size="sm" variant="ghost" onclick={() => act(() => { projections.removeObservationProjection(image.id); })}>Unload image resources</Button>
                      {/if}
                    {/if}
                    {#if replayLabel !== 'Replay available'}<p>{replayLabel}</p>{/if}
                    <div class="flex flex-wrap gap-1">
                      <Button size="sm" variant="ghost" onclick={() => choose(row, 'seek', component)}>Seek clock</Button>
                      {#if compare}
                        <Button size="sm" variant="ghost" onclick={() => act(() => compareObservationExposure(selection))}>Compare with reconstruction</Button>
                      {/if}
                      {#if record.runtimeSource?.startsWith('archive:')}
                        {@const source = record.runtimeSource}
                        <Button size="sm" variant="ghost" onclick={() => renderer?.replaceObservationSource(source, [])}>Remove from scene</Button>
                      {/if}
                    </div>
                  </div>
                </Popover.Content>
              </Popover.Root>
            </div>
            {#if imageId && imagePart?.exposure?.recordId}
              {@const productId = imagePart.exposure.recordId}
              {@const action = imageDisplayAction(image)}
              {@const state = imageDisplayLabel(image, true)}
              <div class="projection">
                <div class="flex flex-wrap items-center justify-between gap-x-1">
                  <span class="ui-body">Surface projection <span class="ui-helper" class:drawn={state === 'Visible'} class:text-text-secondary={state !== 'Visible'}>· {state}</span></span>
                  <Button size="sm" variant="outline" onclick={() => act(() => toggleSurfaceImage(imagePart.name, productId, imageId))}>{action}</Button>
                </div>
                {#if image}
                  <label class="ui-helper flex items-center gap-2 text-text-secondary">Opacity
                    <input class="min-w-0 flex-1" type="range" min="0" max="1" step="0.05" value={image.opacity} aria-label="Image opacity"
                      oninput={e => act(() => { projections.setObservationProjection(image.id, { opacity: e.currentTarget.valueAsNumber }); })} />
                    <span class="ui-readout">{Math.round(image.opacity * 100)}%</span>
                  </label>
                {/if}
              </div>
            {/if}
            <div class="flex flex-wrap items-center gap-x-2">
              {#if details.coverage !== 'unavailable'}
                <label class="ui-helper flex items-center gap-1.5 text-text-secondary" title="Keep this outline across clock changes. Selected and time-active outlines can still appear.">
                  <input type="checkbox" checked={pinned} onchange={e => act(() => showFootprint(row, component, e.currentTarget.checked))} />
                  Persistent footprint
                </label>
              {/if}
              {#if record.components.length > 1}
                <label class="ui-helper text-text-secondary">Surface
                  <select class="mode" value={component} onchange={e => choose(row, 'select', Number(e.currentTarget.value))}>
                    {#each record.components as part, i (i)}<option value={i}>{part.target}</option>{/each}
                  </select>
                </label>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-x-1">
              {#if record.previewUrl}
                {#key record.previewUrl}<ObservationPhoto url={record.previewUrl} label={record.label} source={record.sourceUrl} />{/key}
              {/if}
              {#if replayLabel !== 'Replay unavailable'}
                <Button size="sm" variant="ghost" disabled={replaying} aria-label="Replay acquisition" onclick={() => choose(row, 'instrument', component)}>
                  <Play size={14} />{replaying ? 'Preparing replay…' : 'Replay'}
                </Button>
              {/if}
              <Button size="sm" variant="ghost" title={details.canFlyToFootprint ? 'Go to footprint' : `Go to ${details.target}`} onclick={() => choose(row, 'fly', component)}>
                <Focus size={14} />Go to location
              </Button>
            </div>
          </section>
        {/snippet}
      </ObservationRecordList>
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
    gap: 4px;
    padding: var(--space-ui-2) var(--space-ui-3);
  }
  .observation-view {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    gap: 4px;
  }
  .observation-view.hidden { display: none; }
  .selected-observation { flex: none; padding: 3px 2px 0; border-top: 1px solid var(--color-border-strong); }
  .projection { display: grid; gap: 3px; background: var(--color-surface-2); border-radius: 4px; padding: 4px 6px; margin-bottom: 4px; }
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
