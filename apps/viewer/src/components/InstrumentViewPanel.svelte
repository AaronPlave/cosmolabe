<script lang="ts">
  /**
   * Instrument View (#192): the scene as a physical instrument sees it, in a
   * window of its own. Live viewing leaves the camera and timeline in place.
   * Exposure comparison pauses the clock at the shutter.
   *
   * The window is the shared `InstrumentPanel`, so it docks, floats, resizes,
   * minimizes and stacks like every other tool. The feed is a 2D canvas the
   * renderer copies its instrument pass into each frame (see
   * `InstrumentView.render`), which is what lets it take part in panel z-order
   * rather than being a hole cut through the UI to the scene canvas.
   *
   * The instrument's FOV and aspect are physical: resizing the window changes
   * how large the image is drawn, never what it covers. The renderer fits it
   * inside the canvas with bars.
   */
  import { resolvePluginTracks } from '../lib/plugin-tracks';
  import { presentationControl } from '../lib/presentation-control';
  import { CameraModeName } from '@cosmolabe/three';
  import { vs, getRenderer, inspectObservationPhoto, comparisonExposure, compareObservationExposure, etToUtcString } from '../lib/viewer-state.svelte';
  import { shell, toolDef, isFloating, isExpanded } from '../lib/shell.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import { Button } from '$lib/components/ui/button';

  let { onClose }: { onClose: () => void } = $props();

  let surface = $state<HTMLCanvasElement | null>(null);

  // The renderer is not reactive, so follow it per frame rather than trusting
  // any one load signal to fire after it binds. Both deriveds settle to equal
  // values between scenes, so nothing downstream re-runs on a quiet frame.
  const renderer = $derived.by(() => {
    void vs.frameTick;
    return getRenderer();
  });
  const sensorList = $derived(renderer?.getSensorNames().join('\n') ?? '');
  const sensors = $derived(sensorList ? sensorList.split('\n') : []);
  const sensor = $derived(vs.instrumentSensor != null && sensors.includes(vs.instrumentSensor) ? vs.instrumentSensor : null);

  // Opening with nothing chosen shows the first instrument, not an empty window.
  $effect(() => {
    if (vs.instrumentSensor == null && sensors.length > 0) presentationControl.selectInstrument(sensors[0]);
  });

  // Which sensor and where it is shown are separate renderer calls, so a
  // script switching sensors (`setInstrumentView`) never takes the feed out of
  // this window; its choice comes back through `vs.instrumentSensor`.
  $effect(() => {
    if (renderer && sensor) renderer.setInstrumentView(sensor);
  });

  // Hand the renderer this window's canvas. Out of sight the canvas has no size,
  // so nothing renders into it, rather than the feed falling back to the corner
  // inset.
  $effect(() => {
    if (renderer && surface) renderer.setInstrumentViewSurface(surface);
  });

  // No teardown here: this component also unmounts for a layout switch or a
  // scene load, which must not end the feed. Closing the tool does (App.svelte).

  const records = $derived.by(() => {
    // Discover adds records while the same sensor stays selected.
    void vs.observationRevision;
    return vs.sceneLoaded && sensor
      ? resolvePluginTracks(renderer, -Infinity, Infinity).flatMap(track =>
        track.intervals.filter(iv => iv.observation?.sensor === sensor && (iv.observation.exposure || track.track.id === 'observation-windows')))
      : [];
  });
  const currentRecord = $derived(records.find(iv => iv.startEt <= vs.et && vs.et <= iv.endEt));
  const comparable = $derived(comparisonExposure(currentRecord?.observation));
  let comparisonError = $state<string | null>(null);
  $effect(() => { void currentRecord; comparisonError = null; });

  function compareExposure(): void {
    if (!currentRecord?.observation) return;
    try {
      compareObservationExposure(currentRecord.observation);
      comparisonError = null;
    } catch (error) {
      comparisonError = error instanceof Error ? error.message : 'This exposure comparison is unavailable.';
    }
  }

  const info = $derived.by(() => {
    void vs.frameTick;
    return sensor ? renderer?.getInstrumentViewInfo() ?? null : null;
  });
  // From the scene graph rather than the live feed, so a minimized window
  // (which renders nothing) keeps its full name.
  const spacecraft = $derived(vs.bodies.find(b => b.name === sensor && b.role === 'instrument')?.parentName);
  const title = $derived(sensor ? (spacecraft ? `${spacecraft} · ${sensor}` : sensor) : 'Instrument view');
  // The legacy Instrument camera mode draws this same feed over the whole
  // canvas; the window says so rather than showing a second, stale copy.
  const fullCanvas = $derived(vs.cameraMode === CameraModeName.INSTRUMENT);

  // A docked or sheet window has no height of its own; give the feed one at
  // roughly the instrument's aspect, within reason for very wide or tall FOVs.
  const sized = $derived(shell.layout === 'compact' || !isFloating('instrument'));
  const feedAspect = $derived(info ? Math.min(Math.max(info.viewFov[0] / info.viewFov[1], 1), 2.5) : 4 / 3);

  // The renderer draws a square around a sensor that images a single line (LROC NAC).
  const lineSensor = $derived(!!info?.fov && !info.comparisonProductId
    && Math.max(info.viewFov[0] / info.fov[0], info.viewFov[1] / info.fov[1]) > 2);

  const deg = (d: number) => (d >= 10 ? d.toFixed(1) : d >= 1 ? d.toFixed(2) : d.toPrecision(3));
  const POINTING = {
    spice: { text: 'SPICE attitude', title: 'Pointed by the instrument frame\'s SPICE attitude (CK) at this time' },
    attitude: { text: 'Host attitude', title: 'Pointed by the host-supplied spacecraft attitude and the catalog mounting' },
    acquisition: { text: 'Acquisition pose', title: 'Reconstructed aperture and calibrated detector at the archived exposure time' },
    unavailable: { text: 'No pointing', title: 'This instrument cannot be pointed truthfully at this time' },
    target: { text: 'Approx. pointing', title: 'No attitude at this time: the boresight is aimed at the target, roll unknown' },
    none: { text: 'Unpointed', title: 'No attitude and no target: the view direction is not meaningful' },
  } as const;
</script>

<InstrumentPanel key="instrument" {title} width={toolDef('instrument').width} {onClose} expandable fill>
  <div class="meta ui-meta flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5">
    {#if sensors.length > 0}
      <select
        class="ui-control text-text-primary"
        aria-label="Instrument"
        value={sensor ?? ''}
        onchange={(e) => { presentationControl.selectInstrument((e.target as HTMLSelectElement).value || null); }}
      >
        {#if !sensor}<option value="" disabled>Choose…</option>{/if}
        {#each sensors as name (name)}<option value={name}>{name}</option>{/each}
      </select>
    {/if}
    {#if info && !info.comparisonProductId}
      {#if currentRecord?.observation?.exposure?.recordId}
        <span>Intended · {currentRecord.observation.exposure.intendedTarget ?? 'Unknown'}</span>
      {:else if currentRecord}
        <span title={currentRecord.label}>Catalog observation window</span>
      {:else if records.length}
        <span title="No exposure in the loaded records at this time">Between recorded exposures</span>
      {/if}
      {#if info.fresh && (info.pointing === 'spice' || info.pointing === 'attitude')}
        <span title="Physical surface intercepted at the center of the rendered instrument frame">Image center · {info.imageCenterBody ?? (info.imageCenterSurfaceUnavailable ? 'Surface geometry unavailable' : 'No surface hit')}</span>
      {/if}
      {#if info.target && info.pointing === 'target'}
        <span title="Catalog target used for approximate pointing">Configured · {info.target}</span>
      {/if}
      <span>{vs.timeText}</span>
      {#if info.fov}
        <span title="The image includes a margin to show the full sensor boundary.">FOV {deg(info.fov[0])}° × {deg(info.fov[1])}°</span>
        {#if lineSensor}
          <span title="This sensor sees one line at a time, too narrow to draw. The image shows the {deg(info.viewFov[0])}° around it; the outline marks the line itself.">Line sensor · surroundings shown</span>
        {/if}
      {:else}
        <span class="warn" title="Neither the catalog nor a loaded instrument kernel gives this sensor's field of view; the image shows a nominal {deg(info.viewFov[0])}° × {deg(info.viewFov[1])}°">FOV unknown</span>
      {/if}
      <span title={info.pointingUnavailable ?? POINTING[info.pointing].title}
        class:warn={info.pointing !== 'spice' && info.pointing !== 'attitude'}>{POINTING[info.pointing].text}</span>
    {/if}
  </div>

  {#if info}
    <div class="meta border-b px-3 py-2">
      <p class="ui-body font-medium text-text-primary" role="status">
        {info.comparisonProductId ? 'Compare exposure' : 'Live instrument'}
      </p>
      {#if info.comparisonProductId}
        <p class="ui-body font-medium text-text-primary">Rendered terrain</p>
        <p class="ui-meta break-all">{info.comparisonProductId} · {etToUtcString(vs.et, true)}</p>
        <p class="ui-meta">Paused at acquisition · Image projections disabled in this view</p>
        <Button size="sm" variant="outline" class="mt-1" onclick={() => renderer?.endInstrumentImageComparison()}>Live instrument</Button>
      {:else}
        <!-- One line that is always present, so a changing status never resizes the feed. -->
        <p class="ui-meta truncate">
          {#if info.fresh && info.sunElevationDeg != null && info.sunElevationDeg < 0}
            <span class="warn" title="The Sun is below the local horizon at the image center, so an unlit surface is expected here">Night side · Sun {Math.abs(info.sunElevationDeg).toFixed(0)}° below horizon</span>
          {:else if info.surfaceRefining}
            <span title="Finer terrain or imagery for the current views is still loading">Loading surface detail…</span>
          {:else if info.terrainShadow === 'building'}
            <span title="Shadows cast by terrain are still being computed for the ground in this image">Building terrain shadows…</span>
          {:else if info.terrainShadow === 'partial'}
            <span class="warn" title="Terrain that could shade the ground in this image is missing or has not loaded, so shadows may be missing">Terrain shadows incomplete</span>
          {:else if info.terrainShadow === 'source-limited'}
            <span title="The terrain's height samples are too far apart to hold relief inside this image, so its shadows are missing too. Shadows visible in the imagery were there when it was taken.">Terrain too coarse for shadows here</span>
          {:else}Follows the viewer clock{/if}
        </p>
        {#if comparable}
          <Button size="sm" class="mt-1" onclick={compareExposure}>Compare exposure</Button>
        {:else if currentRecord?.observation?.exposure?.previewImage}
          <Button size="sm" variant="outline" class="mt-1" onclick={() => inspectObservationPhoto(currentRecord.observation!)}>View archived photograph</Button>
        {/if}
      {/if}
      {#if comparisonError}<p class="ui-meta text-warning" role="alert">{comparisonError}</p>{/if}
    </div>
  {/if}

  {#if sensors.length === 0}
    <p class="state">This scene has no instruments.</p>
  {:else if !sensor}
    <p class="state">
      {vs.instrumentSensor ? `${vs.instrumentSensor} isn't in this scene.` : 'No instrument selected.'}
      Choose one above.
    </p>
  {:else}
    <div
      class="feed"
      class:sized={sized && !isExpanded('instrument')}
      style:--feed-aspect={feedAspect}
    >
      <canvas bind:this={surface} aria-label={info?.comparisonProductId ? 'Rendered terrain' : `Live view from ${sensor}`}></canvas>
      {#if info?.renderError}
        <p class="state overlay">{info.renderError}</p>
      {:else if info && !info.fresh && !vs.playing}
        <p class="state overlay">Updating instrument view…</p>
      {:else if info?.pointingUnavailable}
        <p class="state overlay opaque">{info.pointingUnavailable}</p>
      {:else if fullCanvas}
        <p class="state overlay">Showing full-canvas in Instrument camera mode.</p>
      {/if}
    </div>
  {/if}
</InstrumentPanel>

<style>
  .meta {
    border-color: var(--color-chrome-divider);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .meta select {
    max-width: 12rem;
  }
  .warn {
    color: var(--color-text-primary);
  }
  .feed {
    position: relative;
    flex: 1;
    min-height: 0;
    background: #000;
  }
  .feed.sized {
    flex: 0 1 auto;
    aspect-ratio: var(--feed-aspect);
    max-height: 60cqh;
  }
  @media (max-width: 767px), (pointer: coarse) and (max-height: 600px) {
    .feed.sized { max-height: 30cqh; }
  }
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
  }
  .state {
    padding: var(--space-ui-3) var(--space-ui-4);
    color: var(--color-text-secondary);
  }
  .state.overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    background: rgba(0, 0, 0, 0.6);
  }
  .state.overlay.opaque {
    background: #000;
  }
</style>
