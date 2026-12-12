<script lang="ts">
  import Button from '$lib/components/ui/button/button.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import ObservationArchiveSearch from './ObservationArchiveSearch.svelte';
  import { defaultObservationProviders } from '../lib/observation-archives';
  import { workspace } from '../lib/workspace.svelte';
  import ObservationRecordList from './ObservationRecordList.svelte';
  import {
    loadedObservations, matchesObservation, observationControl as control, observationUtc, type LoadedObservation,
  } from '../lib/observation-control.svelte';
  import {
    compareObservationExposure, comparisonExposure, getRenderer, previewObservationSelection, setSensorFrustumMode, vs,
  } from '../lib/viewer-state.svelte';
  import { observationProjectionControl as projections } from '../lib/observation-projection-control';
  import { shell, toolDef } from '../lib/shell.svelte';

  let { onClose }: { onClose: () => void } = $props();
  const selected = $derived(loadedObservations().find(row => row.selections.some(component =>
    matchesObservation(vs.selectedObservation, component))));
  const component = $derived(selected?.selections.findIndex(part => matchesObservation(vs.selectedObservation, part)) ?? 0);
  const details = $derived(selected?.record.components[component]);
  const renderer = $derived.by(() => { void vs.observationRevision; return getRenderer(); });
  const providers = $derived(workspace.embedded ? workspace.observationArchives : defaultObservationProviders(renderer));
  let archive = $state(false);
  let revision = $state(0);
  let error = $state('');
  let preview = $state(false);
  let previewRotation = $state(0);
  const tick = $derived((void vs.frameTick, Math.floor(performance.now() / 250)));
  const projection = $derived.by(() => {
    void tick; void revision;
    const active = vs.selectedObservation;
    return active?.exposure?.recordId ? projections.listObservationProjections().find(p =>
      p.observation === active.name && p.recordId === active.exposure?.recordId) : undefined;
  });
  const coverage = $derived.by(() => {
    void tick;
    return vs.selectedObservation ? renderer?.getObservationCoverageStatus(vs.selectedObservation) : null;
  });
  const pinned = $derived.by(() => {
    void revision;
    const selection = vs.selectedObservation;
    return !!selection?.exposure && renderer?.getObservationsVisualizer().isPinned(selection.name, selection.exposure.groupIndex);
  });
  $effect(() => {
    void vs.selectedObservation;
    error = '';
    preview = false;
    previewRotation = 0;
  });
  $effect(() => {
    const bound = renderer;
    return () => { if (getRenderer() === bound) previewObservationSelection(null); };
  });

  function act(action: () => void) {
    try { action(); revision++; error = ''; }
    catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  function choose(row: LoadedObservation, action: 'select' | 'seek' | 'fly' | 'instrument' = 'select', part = 0) {
    act(() => {
      if (!control.selectObservation(row.record.ref, { action, component: part })) throw new Error('This action is unavailable in the loaded scene.');
    });
  }
  function outline(row: LoadedObservation | null) {
    previewObservationSelection(row?.selections[0] ?? null);
  }
  function project() {
    const selection = vs.selectedObservation;
    if (!selection?.exposure?.recordId) return;
    const p = projections.showObservationImage(selection.name, selection.exposure.recordId);
    if (!projection) projections.setObservationProjection(p.id, { timeDisplay: 'declared-window' });
  }
  const displayNotes: Record<string, string> = {
    drawn: 'Displayed', hidden: 'Hidden', 'outside-display-window': 'Outside its display window',
    'outside-view': 'Outside the view', 'occlusion-pending': 'Preparing surface visibility',
    'placeholder-surface': 'Waiting for the surface', 'missing-surface': 'Surface unavailable',
    'draw-budget': 'Draw limit reached', 'frame-mismatch': 'Surface frame differs',
    'no-target-body': 'Target surface hidden or unavailable', 'unsupported-surface': 'Surface combination unsupported',
  };
</script>

<InstrumentPanel key="observations" title="Observations" width={toolDef('observations').width} {onClose}>
  <div class="flex flex-col gap-2 px-2 pb-2">
    {#if providers.length}
      <div class="flex gap-1" role="group" aria-label="Observation browser mode">
        <Button size="sm" variant={archive ? 'ghost' : 'secondary'} aria-pressed={!archive} onclick={() => archive = false}>Loaded</Button>
        <Button size="sm" variant={archive ? 'secondary' : 'ghost'} aria-pressed={archive} onclick={() => archive = true}>Archive search</Button>
      </div>
    {/if}
    {#if providers.length}
      <div class="flex flex-col gap-2" class:hidden={!archive}>
        {#key renderer}<ObservationArchiveSearch active={archive} {providers} onLoaded={() => archive = false} />{/key}
      </div>
    {/if}
    <div class="flex flex-col gap-2" class:hidden={archive && providers.length > 0}>
      <div class="grid grid-cols-3 gap-1">
        <label class="ui-meta flex flex-col">Footprints
          <select aria-label="Footprint display" class="mode"
            value={!vs.showObservations ? 'off' : vs.showAllObservationTimes ? 'all' : vs.accumulateObservations ? 'accumulate' : 'auto'}
            onchange={e => e.currentTarget.value !== 'accumulate' && control.setObservationDisplayMode('footprint', e.currentTarget.value as 'off' | 'auto' | 'all')}>
            <option value="off">Off</option><option value="auto">Auto</option><option value="all">All</option>
            {#if vs.accumulateObservations}<option value="accumulate">Through playhead</option>{/if}
          </select>
        </label>
        <label class="ui-meta flex flex-col">Images
          <select aria-label="Projected image display" class="mode" value={vs.observationImageMode}
            onchange={e => { control.setObservationDisplayMode('image', e.currentTarget.value as 'off' | 'auto' | 'all'); revision++; }}>
            <option value="off">Off</option><option value="auto">Auto</option><option value="all">All enabled</option>
          </select>
        </label>
        <label class="ui-meta flex flex-col">Frustums
          <select aria-label="Instrument frustum display" class="mode" value={vs.sensorFrustumMode}
            onchange={e => setSensorFrustumMode(e.currentTarget.value as typeof vs.sensorFrustumMode)}>
            <option value="off">Off</option><option value="auto">Auto</option><option value="all">All</option>
          </select>
        </label>
      </div>
      <ObservationRecordList initialTarget={shell.observationTarget ?? ''} onChoose={choose} onPreview={outline} />
      {#if selected && details}
        {@const record = selected.record}
        <section class="flex flex-col gap-1 border-t border-border pt-2" aria-label="Selected observation">
          <p class="ui-label break-words">{record.label}</p>
          <p class="ui-meta">{record.target}{#if record.instrument} · {record.instrument}{/if}{#if record.campaign} · {record.campaign}{/if}</p>
          <p class="ui-meta">{record.acquisitionEt === null ? 'Window starts' : 'Exposure epoch'} {observationUtc(record.acquisitionEt ?? record.startEt)}
            {#if record.endEt !== record.startEt && record.acquisitionEt === null} – {observationUtc(record.endEt)}{/if}
          </p>
          {#if record.resolutionKm !== null}<p class="ui-meta">{(record.resolutionKm * 1000).toPrecision(3)} m/px {record.source === 'OPUS' ? 'at body center' : '(archive)'}</p>{/if}
          {#if record.illumination?.emissionDeg !== undefined}<p class="ui-meta">Boresight emission {record.illumination.emissionDeg.toFixed(1)}°</p>{/if}
          {#if record.productId && record.productId !== record.label}
            <details class="ui-meta">
              <summary>Product ID</summary>
              <span class="break-all">{record.productId}</span>
            </details>
          {/if}
          {#if record.sourceUrl}<a class="ui-meta underline" href={record.sourceUrl} target="_blank" rel="noreferrer">{record.source ?? 'Source product'}</a>
          {:else if record.source || record.provenance}<p class="ui-meta">{[record.source, record.provenance].filter(Boolean).join(' · ')}</p>{/if}
          {#if record.components.length > 1}
            <label class="ui-meta">Coverage component
              <select class="mode" value={component} onchange={e => choose(selected, 'select', Number(e.currentTarget.value))}>
                {#each record.components as part, i (i)}<option value={i}>{part.target}</option>{/each}
              </select>
            </label>
          {/if}
          {#if coverage}<p class="ui-meta">{coverage}</p>{/if}
          {#if record.projectionNote}<p class="ui-meta text-warning">{record.projectionNote}</p>{/if}
          <div class="flex flex-wrap gap-1">
            <Button variant="outline" size="sm" onclick={() => choose(selected, 'seek', component)}>Seek</Button>
            <Button variant="outline" size="sm" onclick={() => choose(selected, 'fly', component)}>
              {details.canFlyToFootprint ? 'Fly to footprint' : `Fly to ${details.target}`}
            </Button>
            {#if vs.selectedObservation?.sensor && renderer?.getSensorNames().includes(vs.selectedObservation.sensor)}
              <Button variant="outline" size="sm" onclick={() => choose(selected, 'instrument', component)}>Instrument</Button>
            {/if}
            {#if details.coverage !== 'unavailable'}
              <Button variant="outline" size="sm" onclick={() => act(() => {
                control.setObservationFootprintPinned(record.ref, !pinned, { component });
              })}>{pinned ? 'Release footprint' : 'Pin footprint'}</Button>
            {/if}
            {#if record.previewUrl}
              <Button variant="outline" size="sm" onclick={() => preview = !preview}>{preview ? 'Hide preview' : 'Preview'}</Button>
            {/if}
            {#if comparisonExposure(vs.selectedObservation)}
              <Button variant="outline" size="sm" onclick={() => act(() => compareObservationExposure(vs.selectedObservation!))}>Compare</Button>
            {/if}
          </div>
          {#if preview && record.previewUrl}
            <div class="grid place-items-center h-48 overflow-hidden">
              <img class="max-w-48 max-h-48 object-contain" src={record.previewUrl} alt={record.label} referrerpolicy="no-referrer"
                style:transform={`rotate(${previewRotation}deg)`} onerror={() => { preview = false; error = 'Preview image could not be loaded.'; }} />
            </div>
            <div class="flex gap-1">
              <Button variant="ghost" size="sm" onclick={() => previewRotation = (previewRotation + 90) % 360}>Rotate preview</Button>
              {#if previewRotation}<Button variant="ghost" size="sm" onclick={() => previewRotation = 0}>Reset rotation</Button>{/if}
            </div>
          {/if}
          {#if record.runtimeSource?.startsWith('archive:')}
            {@const source = record.runtimeSource}
            <Button size="sm" variant="ghost" onclick={() => renderer?.replaceObservationSource(source, [])}>Remove from scene</Button>
            {#if !details.projectionId && !projection}<p class="ui-meta">No supported calibrated detector product for projection.</p>{/if}
          {/if}
          {#if details.projectionId || projection}
            <div class="flex flex-wrap items-center gap-1">
              <Button variant="outline" size="sm" onclick={() => act(() => {
                if (projection?.visible) projections.setObservationProjection(projection.id, { visible: false });
                else if (projection) projections.setObservationProjection(projection.id, { visible: true });
                else project();
              })}>{projection?.visible ? 'Hide projected image' : 'Project image'}</Button>
              {#if projection}
                {@const p = projection}
                <Button variant="outline" size="sm" onclick={() => act(() => {
                  const pin = p.timeDisplay !== 'always';
                  projections.setObservationProjection(p.id, { pinned: pin, timeDisplay: pin ? 'always' : 'declared-window' });
                })}>{p.timeDisplay === 'always' ? 'Release image' : 'Pin image'}</Button>
                <Button variant="ghost" size="sm" onclick={() => act(() => { projections.removeObservationProjection(p.id); })}>Remove image</Button>
                <label class="ui-meta w-full flex items-center gap-2">Opacity
                  <input type="range" min="0" max="1" step="0.05" value={p.opacity} aria-label="Projected image opacity"
                    oninput={e => act(() => { projections.setObservationProjection(p.id, { opacity: Number(e.currentTarget.value) }); })} />
                </label>
                <span class="ui-meta">{p.visible ? 'Enabled' : 'Disabled'} · {p.message ?? displayNotes[p.display] ?? p.reason ?? p.state}</span>
              {/if}
            </div>
          {/if}
        </section>
      {/if}
      <button class="ui-meta self-start underline" onclick={() => act(() => control.clearObservationFootprintPins())}>Clear footprint pins</button>
      {#if error}<p class="ui-meta text-warning" role="status">{error}</p>{/if}
    </div>
  </div>
</InstrumentPanel>

<style>
  .mode { color: var(--color-text-primary); background: var(--color-surface-2); border: 1px solid var(--color-border); border-radius: 4px; padding: 3px; font-size: 12px; }
</style>
