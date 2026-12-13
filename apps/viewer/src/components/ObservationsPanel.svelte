<script lang="ts">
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

  function showFootprint(row: LoadedObservation, component: number, show: boolean) {
    if (control.setObservationFootprintPinned(row.record.ref, show, { component }) && show && !vs.showObservations) {
      control.setObservationDisplayMode('footprint', 'auto');
    }
  }
</script>

<InstrumentPanel key="observations" title="Observations" width={toolDef('observations').width} {onClose}>
  <div class="flex flex-col gap-2">
    {#if providers.length}
      <div class="sticky top-0 z-10 flex gap-1 rounded bg-surface-1" role="group" aria-label="Observation browser mode">
        <Button size="sm" variant={archive ? 'ghost' : 'secondary'} aria-pressed={!archive} onclick={() => { archive = false; error = ''; }}>
          In scene ({count})
        </Button>
        <Button size="sm" variant={archive ? 'secondary' : 'ghost'} aria-pressed={archive} onclick={() => { archive = true; error = ''; }}>
          Discover
        </Button>
      </div>
      <div class="flex flex-col gap-2" class:hidden={!archive}>
        {#key renderer}<ObservationArchiveSearch active={archive} {providers} />{/key}
      </div>
    {/if}
    <div class="flex flex-col gap-2" class:hidden={archive && providers.length > 0}>
      {#if error}<p class="ui-helper text-warning" role="alert">{error}</p>{/if}
      <ObservationRecordList initialTarget={shell.observationTarget ?? ''} onChoose={choose}
        onPreview={row => previewObservationSelection(row?.selections[0] ?? null)}>
        {#snippet listActions()}
          {#if count}
            <details class="ui-helper text-text-secondary">
              <summary>Scene actions</summary>
              <button class="underline" onclick={() => act(() => control.clearObservationFootprintPins())}>Clear persistent footprints</button>
              <p>Footprints can still appear under the scene’s display settings.</p>
            </details>
          {/if}
        {/snippet}
        {#snippet rowControls(row)}
          {@const selection = row.selections[rowImageComponent(row)]}
          {@const id = imageProjectionId(selection)}
          {@const image = id ? images.get(id) : undefined}
          <div class="flex shrink-0 flex-col items-end gap-0.5 text-right">
            <span class="ui-helper" class:text-text-primary={image?.display === 'drawn'} class:text-text-secondary={image?.display !== 'drawn'} data-surface-image-state>
              {imageDisplayLabel(image, !!id)}
            </span>
            {#if selection?.exposure?.recordId && id}
              {@const productId = selection.exposure.recordId}
              <Button size="sm" variant={imageDisplayAction(image) === 'Hide image' ? 'outline' : 'default'}
                onclick={() => act(() => toggleSurfaceImage(selection.name, productId, id))}>
                {imageDisplayAction(image)}
              </Button>
            {/if}
          </div>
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
          <section class="my-1 flex flex-col gap-2 rounded bg-surface-2 p-2" aria-label="Selected observation">
            {#if image}
              <label class="ui-body flex items-center gap-2">Image opacity
                <input class="min-w-0 flex-1" type="range" min="0" max="1" step="0.05" value={image.opacity} aria-label="Image opacity"
                  oninput={e => act(() => { projections.setObservationProjection(image.id, { opacity: e.currentTarget.valueAsNumber }); })} />
                <span class="ui-readout">{Math.round(image.opacity * 100)}%</span>
              </label>
            {/if}
            {#if record.components.length > 1}
              <label class="ui-label text-text-secondary">Surface
                <select class="mode" value={component} onchange={e => choose(row, 'select', Number(e.currentTarget.value))}>
                  {#each record.components as part, i (i)}<option value={i}>{part.target}</option>{/each}
                </select>
              </label>
            {/if}
            {#if details.coverage !== 'unavailable'}
              <label class="ui-body flex items-center gap-2">
                <input type="checkbox" checked={pinned} onchange={e => act(() => showFootprint(row, component, e.currentTarget.checked))} />
                Show persistent footprint
              </label>
              <p class="ui-helper text-text-secondary">
                {pinned ? vs.showObservations ? 'Keeps the outline across clock changes.' : 'Persistent outline · Footprints are off for the scene.'
                  : 'Footprints can still appear while selected or under the scene’s display settings.'}
              </p>
            {/if}
            <div class="flex flex-wrap gap-1">
              {#if replayLabel !== 'Replay unavailable'}
                <Button size="sm" variant="outline" disabled={replaying} onclick={() => choose(row, 'instrument', component)}>
                  {replaying ? 'Preparing replay…' : 'Replay acquisition'}
                </Button>
              {/if}
              <Button size="sm" variant="ghost" onclick={() => choose(row, 'fly', component)}>
                {details.canFlyToFootprint ? 'Go to footprint' : `Go to ${details.target}`}
              </Button>
            </div>
            {#if record.previewUrl}
              {#key record.previewUrl}<ObservationPhoto url={record.previewUrl} label={record.label} />{/key}
            {/if}
            <details class="ui-helper text-text-secondary">
              <summary>Product details and options</summary>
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
            </details>
          </section>
        {/snippet}
      </ObservationRecordList>
    </div>
  </div>
</InstrumentPanel>

<style>
  .mode { color: var(--color-text-primary); border: 1px solid var(--color-border); }
</style>
