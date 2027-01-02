<script lang="ts">
  import { ANGULAR_GRID_STEPS } from '@cosmolabe/control';
  import { vs, setGridSettings, setDisplayOption, setSensorFrustumMode, setObservationDisplay, setImageryLighting, setLighting, setExposure, setEnhancedStars, setTerrainShadowMode } from '../lib/viewer-state.svelte';

  import { observationControl } from '../lib/observation-control.svelte';
  import { getRenderer } from '../lib/viewer-state.svelte';
  import { takeScreenshot, isRecordingVideo, toggleVideoRecording } from '../lib/capture';
  import type { SensorFrustumMode, SensorFrustumOverride } from '@cosmolabe/three';
  import { Camera, Video, Square } from 'lucide-svelte';
  import { toolDef, openTool, closeTool, isToolOpen } from '../lib/shell.svelte';
  import GeographicNames from './GeographicNames.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import Checkbox from '$lib/components/ui/checkbox/checkbox.svelte';
  import Separator from '$lib/components/ui/separator/separator.svelte';
  import { shortcutFor } from '../lib/keymap';

  interface Props {
    onClose: () => void;
    debugActive: boolean;
    onToggleDebug: () => void;
  }
  let { onClose, debugActive, onToggleDebug }: Props = $props();

  let recording = $state(false);

  $effect(() => {
    const r = getRenderer();
    if (r) recording = isRecordingVideo(r);
  });

  // Followed per frame like the Instrument view window, so a scene bound after
  // this panel opened still lists its sensors. Joined so a quiet frame changes
  // nothing downstream.
  const sensorList = $derived.by(() => {
    void vs.frameTick;
    return getRenderer()?.getSensorNames().join('\n') ?? '';
  });
  const sensors = $derived(sensorList ? sensorList.split('\n') : []);
  const sensorGroups = $derived.by(() => {
    const groups = new Map<string, string[]>();
    for (const name of sensors) {
      const body = vs.bodies.find(body => body.name === name);
      const group = body?.role === 'instrument' ? body.parentName ?? 'Other instruments' : name;
      const members = groups.get(group);
      if (members) members.push(name);
      else groups.set(group, [name]);
    }
    return [...groups];
  });
  let sensorPreferenceRevision = $state(0);

  function sensorOverride(name: string, _revision: number): SensorFrustumOverride {
    return getRenderer()?.getSensorFrustumOverride(name) ?? 'auto';
  }
  const hasAcquiredImagery = $derived.by(() => {
    void vs.frameTick;
    return getRenderer()?.hasAcquiredImagery ?? false;
  });

  // Terrain shadows (#205): shown whenever a loaded body has terrain with heights a shadow can be built from. The select
  // is the viewer's choice when it has made one, else what the catalog configured (Off unless it sets `solarShadows`).
  // Followed per frame: the terrain, and its clipmap, are created and filled after the scene loads.
  const shadowSummary = $derived.by(() => {
    void vs.frameTick;
    const s = getRenderer()?.terrainShadowSummary() ?? null;
    return s && JSON.stringify({ mode: s.mode, state: s.state, unknown: Math.round(s.unknownFraction * 100), coarse: Math.round(s.coarseFraction * 100), baked: s.bakedOnly, limited: s.limited });
  });
  const shadow = $derived(shadowSummary ? JSON.parse(shadowSummary) as { mode: 'off' | 'low' | 'medium' | 'high'; state: string | null; unknown: number; coarse: number; baked: boolean; limited: { body: string; limit: 'texture-units' | 'base-over-budget' | 'texture-size' }[] } : null);
  // Bodies whose shadows, though chosen, this device cannot draw (#428), said beside the control whatever the others do.
  const shadowLimitText = $derived.by(() => {
    if (!shadow?.limited.length) return '';
    const names = (limit: string) => shadow.limited.filter(l => l.limit === limit).map(l => l.body).join(', ');
    const lines = [];
    if (names('texture-units')) lines.push(`Terrain shadows are off on ${names('texture-units')}: this device has no texture units left for them there.`);
    if (names('texture-size')) lines.push(`Terrain shadows are off on ${names('texture-size')}: their height maps are larger than this device's textures.`);
    if (names('base-over-budget')) lines.push(`${names('base-over-budget')} terrain needs more texture units than this device has, so the body keeps its static map.`);
    return lines.join(' ');
  });
  // What the light buffer had to give up on this device (#212): kept visible, because the picture is then not the usual one.
  const sceneBufferText = $derived.by(() => {
    void vs.frameTick;
    const renderer = getRenderer(), limited = renderer?.getSceneBufferInfo()?.limited ?? [], effects = renderer?.opticalEffects;
    if (limited.includes('memory')) return 'The picture has stopped: this device has no graphics memory left for it. It comes back by itself when there is. Closing other tabs or making the window smaller helps.';
    const lines = [];
    if (limited.includes('effects')) lines.push('Atmospheres, glare and bloom are off: this device cannot draw high dynamic range light.');
    else if (limited.includes('format')) lines.push('This device has no memory for high dynamic range light: overlapping light is approximate, and dark gradients may show steps.');
    if (limited.includes('resolution')) lines.push('The picture is drawn at a lower resolution to fit this device’s graphics memory.');
    if (effects?.sun === 'memory') lines.push('Glare is off and a distant Sun is a plain dot: there is no graphics memory left for them.');
    else if (effects?.bloom === 'memory' || effects?.glare === 'memory') lines.push('Glare and bloom are off for now: there is no graphics memory left for them at this size.');
    return lines.join(' ');
  });
  // Read from the renderer, so a view link or a script that set it shows here too.
  const exposureKey = $derived.by(() => {
    void vs.frameTick;
    const e = getRenderer()?.getSolarExposureMetadata();
    return e ? `${e.mode}|${Math.round(e.stops * 10) / 10}|${e.compensation}` : '';
  });
  const exposure = $derived({ mode: exposureKey.split('|')[0] as 'automatic' | 'normalized' | 'fixed-reference', stops: Number(exposureKey.split('|')[1]), compensation: Number(exposureKey.split('|')[2]) });
  const enhancedStars = $derived.by(() => {
    void vs.frameTick;
    return getRenderer()?.enhancedStars ?? false;
  });
  const starsArePhysical = $derived.by(() => {
    void vs.frameTick;
    return getRenderer()?.starsArePhysical ?? true;
  });
  const starsText = $derived(enhancedStars ? 'Brighter than real, at any exposure, and also in a daytime sky.'
    : !starsArePhysical ? 'Nothing adjusts to a dark sky here, so stars are drawn brighter than real, and not by day.'
      : exposure.mode === 'fixed-reference' ? 'Stars have their real brightness. They need about 10 stops or more to show.'
        : 'Stars have their real brightness, so they show only in the dark.');
  const stopsText = (stops: number) => `${stops > 0 ? '+' : stops < 0 ? '−' : ''}${Math.abs(stops).toFixed(1)} ${Math.abs(stops) === 1 ? 'stop' : 'stops'}`;
  const exposureText = $derived(exposure.mode === 'automatic'
    ? vs.lightingMode === 'natural' ? `Adjusts to the light in view, like a camera. Now ${stopsText(exposure.stops)}.` : 'Adjusts only with Natural lighting.'
    : exposure.mode === 'normalized' ? 'Every world is lit as brightly as Earth, and nothing adjusts.'
      : 'One exposure for everything, with true differences in sunlight. Distant worlds need more stops.');
  const shadowStatusText = $derived.by(() => {
    if (!shadow) return '';
    if (vs.lightingMode === 'flood') return 'Flood shows the imagery without simulated sunlight or terrain shadows.';
    void vs.frameTick;
    const selected = vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName) : null;
    const irregular = selected?.irregularShadowReady;
    if (irregular != null) {
      if (selected?.solarShadowSupport?.bakedOnly) return 'Original photography keeps its acquisition shadows.';
      if (shadow.mode === 'off') return '';
      return irregular ? 'On, from the body’s loaded terrain triangles.' : 'Starts when the body’s terrain loads.';
    }
    const original = shadow.baked && vs.imageryLightingMode === 'original';
    if (shadow.mode === 'off') {
      if (!original) return '';
      return vs.lightingMode === 'shadow'
        ? 'The simulated night side is brighter. Photographic shadows remain.'
        : 'The simulated Sun moves the day/night boundary. Photographic shadows remain.';
    }
    // The finest clipmap level, around the view's centre.
    if (shadow.coarse > 0 && (shadow.state === 'ready' || shadow.state === 'partial')) {
      return `Terrain heights here are farther apart than the shadow detail${shadow.coarse < 100 ? ` (${shadow.coarse} %)` : ''}: shadows there are only as sharp as the heights support.`;
    }
    switch (shadow.state) {
      case 'building': return 'Building terrain data…';
      case 'partial': return original
        ? 'Terrain shadows use loaded heights. Gaps use the reference-sphere horizon.'
        : `Some terrain not loaded (${shadow.unknown} %). Simulated shadows may be incomplete.`;
      case 'ready': return original
        ? 'Simulated terrain shadows are layered over the photograph.'
        : 'On, from the loaded terrain heights.';
      case 'out-of-range': return original
        ? 'Terrain shadows are out of range. Using the reference-sphere horizon.'
        : 'Terrain shadows are out of range.';
      // Every shadow asked for was turned down (#428): the limit line says why, so no promise that they start.
      default: return shadow.limited.length ? '' : 'Starts when the camera is near the surface.';
    }
  });
</script>

<InstrumentPanel key="display" title="Display" width={toolDef('display').width} {onClose}>

    <!-- Toggle rows -->
    {#each [
      { key: 'trajectories' as const, label: 'Trajectories', shortcut: shortcutFor('disp:traj'), value: vs.showTrajectories },
      { key: 'grid' as const, label: 'Grid', shortcut: shortcutFor('disp:grid'), value: vs.showGrid },
      { key: 'axes' as const, label: 'Axes', shortcut: shortcutFor('disp:axes'), value: vs.showAxes },
      { key: 'debug' as const, label: 'Debug stats', shortcut: '', value: debugActive },
    ] as opt}
      <label class="option-row ui-body flex items-center gap-2 px-3 py-1 cursor-pointer hover:bg-surface-3 transition-colors">
        <Checkbox checked={opt.value} onCheckedChange={() => opt.key === 'debug' ? onToggleDebug() : setDisplayOption(opt.key, !opt.value)} class="h-3.5 w-3.5" />
        <span class="flex-1 text-text-primary">{opt.label}</span>
        {#if opt.shortcut}
          <span class="ui-meta bg-surface-3 px-1 py-px rounded">{opt.shortcut}</span>
        {/if}
      </label>
    {/each}

    {#if sensors.length}
      <label class="ui-body flex items-center justify-between gap-2 px-3 py-1">
        Live sensor frustums
        <select class="ui-control bg-surface-3 rounded" value={vs.sensorFrustumMode} aria-label="Live sensor frustums"
          onchange={e => setSensorFrustumMode(e.currentTarget.value as SensorFrustumMode)}>
          <option value="off">Off</option><option value="auto">Auto</option><option value="all">All</option>
        </select>
      </label>
      <details class="px-3 py-1">
        <summary class="ui-body cursor-pointer">Instrument visibility</summary>
        {#each sensorGroups as [craft, instruments] (craft)}
          {#if instruments.length !== 1 || instruments[0] !== craft}
            <div class="ui-section-label mt-2">{craft}</div>
          {/if}
          {#each instruments as name (name)}
            <label class="ui-body flex items-center justify-between gap-2 py-0.5">
              {name}
              <select class="ui-control bg-surface-3 rounded" aria-label={`${name} frustum visibility`}
                value={sensorOverride(name, sensorPreferenceRevision)} onchange={e => {
                  getRenderer()?.setSensorFrustumOverride(name, e.currentTarget.value as SensorFrustumOverride);
                  sensorPreferenceRevision++;
                }}>
                <option value="auto">Auto</option><option value="show">Show</option><option value="hide">Hide</option>
              </select>
            </label>
          {/each}
        {/each}
      </details>
    {/if}

    {#if vs.sceneLoaded && getRenderer()?.hasObservations}
      <label class="option-row ui-body flex items-center gap-2 px-3 py-1">
        <Checkbox checked={vs.showObservations} onCheckedChange={() => setObservationDisplay({ visible: !vs.showObservations })} class="h-3.5 w-3.5" />
        <span>Observation footprints</span>
      </label>
      <label class="option-row ui-body flex items-center gap-2 px-3 py-1">
        <Checkbox checked={vs.accumulateObservations} disabled={!vs.showObservations}
          onCheckedChange={() => setObservationDisplay({ accumulate: !vs.accumulateObservations })} class="h-3.5 w-3.5" />
        <span>Accumulate past coverage</span>
      </label>
      <label class="ui-body flex items-center justify-between gap-2 px-3 py-1">All observation times
        <Checkbox checked={vs.showAllObservationTimes} disabled={!vs.showObservations}
          onCheckedChange={() => setObservationDisplay({ allTimes: !vs.showAllObservationTimes })} class="h-3.5 w-3.5" />
      </label>
      <label class="ui-body flex items-center justify-between gap-2 px-3 py-1">Projected images
        <select value={vs.observationImageMode} aria-label="Projected image display"
          onchange={e => observationControl.setObservationDisplayMode('image', e.currentTarget.value as 'off' | 'auto' | 'all')}>
          <option value="off">Off</option><option value="auto">Auto</option><option value="all">All enabled</option>
        </select>
      </label>
      <label class="ui-body flex items-center justify-between gap-2 px-3 py-1">
        Footprint opacity
        <input type="range" min="0" max="1" step="0.05" value={vs.observationOpacity} disabled={!vs.showObservations}
          oninput={e => setObservationDisplay({ opacity: e.currentTarget.valueAsNumber })} />
      </label>
    {/if}

    <Separator class="my-1" />
    <div class="ui-section-label px-3 py-1">Labels</div>
    {#each [
      { key: 'labels' as const, label: 'Body labels', shortcut: shortcutFor('disp:labels'), value: vs.showLabels },
      { key: 'sensorLabels' as const, label: 'Sensor labels', shortcut: undefined, value: vs.showSensorLabels },
    ] as opt}
      <label class="option-row ui-body flex items-center gap-2 px-3 py-1 cursor-pointer hover:bg-surface-3 transition-colors">
        <Checkbox checked={opt.value} onCheckedChange={() => setDisplayOption(opt.key, !opt.value)} class="h-3.5 w-3.5" />
        <span class="flex-1 text-text-primary">{opt.label}</span>
        {#if opt.shortcut}<span class="ui-meta bg-surface-3 px-1 py-px rounded">{opt.shortcut}</span>{/if}
      </label>
    {/each}
    <GeographicNames />

    <Separator class="my-1" />

    <div class="px-3 py-1 space-y-2">
      <div class="ui-section-label">Surface grid</div>
      <label class="ui-body flex items-center gap-2">
        <Checkbox checked={vs.grid.labels} onCheckedChange={() => setGridSettings({ labels: !vs.grid.labels })} class="h-3.5 w-3.5" />
        <span>Coordinate labels</span>
      </label>
      <label class="ui-body flex items-center gap-2">
        <span>Opacity</span>
        <input aria-label="Grid opacity" aria-describedby="grid-opacity-help" type="range" class="appearance-slider flex-1 min-w-0" style:--slider-fill={`${vs.grid.opacity * 100}%`}
          min="0" max="100" step="1" value={Math.round(vs.grid.opacity * 100)}
          oninput={e => setGridSettings({ opacity: Number(e.currentTarget.value) / 100 })} />
        <span class="ui-readout min-w-8 text-right">{Math.round(vs.grid.opacity * 100)}%</span>
      </label>
      <p id="grid-opacity-help" class="ui-meta text-text-secondary">Fades grid lines and coordinate labels together.</p>
      <label class="ui-body flex items-center justify-between gap-2">
        <span>Target</span>
        <select aria-label="Grid target" class="ui-control bg-surface-3 rounded" value={vs.grid.scope}
          onchange={e => setGridSettings({ scope: e.currentTarget.value as 'tracked' | 'bodies' | 'all', perBody: {} })}>
          <option value="tracked">Tracked body</option><option value="bodies">Chosen bodies</option><option value="all">All eligible bodies</option>
        </select>
      </label>
      {#if vs.grid.scope === 'bodies'}
        <label class="ui-body block">Body names
          <input class="ui-control w-full bg-surface-3 rounded px-1" aria-label="Grid body names" placeholder="Earth, Moon"
            value={vs.grid.bodies.join(', ')} onchange={e => setGridSettings({ bodies: e.currentTarget.value.split(',').map(s => s.trim()).filter(Boolean) })} />
        </label>
      {/if}
      <label class="ui-body flex items-center justify-between gap-2">
        <span>Density</span>
        <select aria-label="Grid density" class="ui-control bg-surface-3 rounded" value={vs.grid.density}
          onchange={e => setGridSettings({ density: e.currentTarget.value as 'auto' | 'manual' })}>
          <option value="auto">Auto</option><option value="manual">Manual</option>
        </select>
      </label>
      {#if vs.grid.density === 'manual'}
        <label class="ui-body flex items-center justify-between gap-2">Spacing (degrees)
          <select aria-label="Grid angular spacing" class="ui-control w-18 bg-surface-3 rounded"
            value={vs.grid.spacingDeg} onchange={e => setGridSettings({ spacingDeg: Number(e.currentTarget.value) })}>
            {#each ANGULAR_GRID_STEPS as step}<option value={step}>{step}°</option>{/each}
          </select>
        </label>
      {/if}
      {#if vs.grid.density === 'manual'}
        <label class="ui-body flex items-center gap-2">
          <Checkbox checked={vs.grid.minorLines} onCheckedChange={() => setGridSettings({ minorLines: !vs.grid.minorLines })} class="h-3.5 w-3.5" />
          <span>Minor lines</span>
        </label>
      {:else}
        <p class="ui-meta text-text-secondary">Major lines carry labels; lighter lines divide each cell.</p>
      {/if}
      <label class="ui-body flex items-center gap-2">
        <Checkbox checked={vs.grid.coordinateFrame} onCheckedChange={() => setGridSettings({ coordinateFrame: !vs.grid.coordinateFrame })} class="h-3.5 w-3.5" />
        <span>Labels at viewport border</span>
      </label>
      <p class="ui-meta text-text-secondary">In close overhead views, labels move to ticks where grid lines cross the screen border. Turn off for labels at fixed geographic sites on the surface. Zoomed-out views keep surface labels.</p>
      <details class="ui-meta text-text-secondary"><summary>Coordinates and surface</summary>
        <p>East-positive longitude (E/W), geodetic latitude on spheres and rotational ellipsoids. Triaxial bodies use planetocentric latitude. Lines follow the rendered surface and its current level of detail. Triaxial globes use a planetocentric reference surface. Mesh-body grids and DSK draping are unavailable.</p>
      </details>
    </div>
    <Separator class="my-1" />

    <!-- Lighting -->
    <div class="ui-body flex items-center gap-2 px-3 py-1">
      <span class="flex-1 text-text-primary">Lighting</span>
      <select
        class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1.5 py-0.5 cursor-pointer outline-none"
        aria-label="Lighting"
        value={vs.lightingMode}
        onchange={(e) => setLighting((e.target as HTMLSelectElement).value as 'natural' | 'shadow' | 'flood')}
      >
        <option value="natural">Natural</option>
        <option value="shadow">Shadow</option>
        <option value="flood">Flood</option>
      </select>
    </div>

    {#if exposureKey}
      <div class="ui-body flex items-center gap-2 px-3 py-1">
        <span class="flex-1 text-text-primary">Exposure</span>
        <select
          class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1.5 py-0.5 cursor-pointer outline-none"
          aria-label="Exposure"
          aria-describedby="exposure-help"
          value={exposure.mode}
          onchange={(e) => setExposure(e.currentTarget.value as typeof exposure.mode)}
        >
          <option value="automatic">Automatic</option>
          <option value="normalized">Constant</option>
          <option value="fixed-reference">Fixed</option>
        </select>
      </div>
      {#if exposure.mode === 'fixed-reference'}
        <label class="ui-body flex items-center gap-2 px-3 py-1">
          <span>Stops</span>
          <input aria-label="Exposure stops" type="range" class="appearance-slider flex-1 min-w-0" min="-5" max="20" step="0.5"
            style:--slider-fill={`${Math.min(100, Math.max(0, (exposure.stops + 5) * 4))}%`}
            value={exposure.stops} oninput={e => setExposure('fixed-reference', e.currentTarget.valueAsNumber)} />
          <span class="ui-readout min-w-8 text-right whitespace-nowrap">{stopsText(exposure.stops)}</span>
        </label>
      {/if}
      {#if exposure.mode === 'automatic' && vs.lightingMode === 'natural'}
        <label class="ui-body flex flex-wrap items-center justify-between gap-x-2 px-3 py-1">
          <span title="Brighter or darker than what Automatic picks">Compensation</span>
          <input aria-label="Exposure compensation" type="range" class="appearance-slider order-last basis-full min-w-0" min="-5" max="5" step="0.5"
            style:--slider-fill={`${Math.min(100, Math.max(0, (exposure.compensation + 5) * 10))}%`}
            value={exposure.compensation} oninput={e => setExposure('automatic', e.currentTarget.valueAsNumber)} />
          <button class="ui-readout min-w-8 text-right whitespace-nowrap enabled:underline enabled:cursor-pointer" aria-label="Reset exposure compensation" title="Reset to 0"
            disabled={!exposure.compensation} onclick={e => { e.preventDefault(); setExposure('automatic'); }}>{stopsText(exposure.compensation)}</button>
        </label>
      {/if}
      <p class="ui-meta text-text-secondary px-3 pb-1" id="exposure-help" data-testid="exposure-status">{exposureText}
        {#if exposure.mode !== 'automatic'}<button class="ui-meta underline cursor-pointer text-text-primary" onclick={() => setExposure('automatic')}>Back to automatic</button>{/if}</p>
      <label class="option-row ui-body flex items-center gap-2 px-3 py-1 cursor-pointer hover:bg-surface-3 transition-colors">
        <Checkbox checked={enhancedStars} aria-describedby="enhanced-stars-help" onCheckedChange={() => setEnhancedStars(!enhancedStars)} class="h-3.5 w-3.5" />
        <span class="flex-1 text-text-primary">Enhanced stars</span>
      </label>
      <p class="ui-meta text-text-secondary px-3 pb-1" id="enhanced-stars-help">{starsText}</p>
    {/if}

    {#if hasAcquiredImagery}
      <label class="ui-body flex flex-wrap items-center gap-2 px-3 py-1">
        <span class="flex-1 text-text-primary" title="Simulated lighting adds slope shading to photography that already contains acquisition lighting. Flood always shows the source imagery.">Imagery lighting</span>
        <select
          class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1.5 py-0.5 cursor-pointer outline-none max-w-full"
          value={vs.imageryLightingMode}
          disabled={vs.lightingMode === 'flood'}
          onchange={(e) => setImageryLighting(e.currentTarget.value === 'simulated' ? 'simulated' : 'original')}
        >
          <option value="original">Original photography</option>
          <option value="simulated">Simulated (approximate)</option>
        </select>
      </label>
    {/if}

    {#if shadow}
      <div class="ui-body flex items-center gap-2 px-3 py-1">
        <span class="flex-1 text-text-primary" title="Uses loaded terrain to estimate current Sun visibility. Higher quality costs more GPU time.">Terrain shadows</span>
        <select
          class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1.5 py-0.5 cursor-pointer outline-none"
          aria-label="Terrain shadows"
          aria-describedby={[shadowStatusText ? 'terrain-shadow-status' : '', shadowLimitText ? 'terrain-shadow-limit' : ''].filter(Boolean).join(' ') || undefined}
          data-testid="terrain-shadow-mode"
          value={shadow.mode}
          onchange={(e) => setTerrainShadowMode((e.target as HTMLSelectElement).value as 'off' | 'low' | 'medium' | 'high')}
        >
          <option value="off">Off</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </div>
      {#if shadowStatusText}<p class="ui-meta text-text-secondary px-3 pb-1" id="terrain-shadow-status" data-testid="terrain-shadow-status">{shadowStatusText}</p>{/if}
      {#if shadowLimitText}<p class="ui-meta text-text-secondary px-3 pb-1" id="terrain-shadow-limit" role="status" data-testid="terrain-shadow-limit">{shadowLimitText}</p>{/if}
    {/if}

    {#if sceneBufferText}<p class="ui-meta text-text-secondary px-3 pb-1" role="status" data-testid="scene-buffer-limit">{sceneBufferText}</p>{/if}

    <!-- Capture -->
    <Separator class="my-1" />
    <div class="px-3 py-1">
      <div class="flex items-center gap-2 mb-1">
        <span class="ui-section-label flex-1">Capture</span>
        {#if recording}<span class="ui-meta flex items-center gap-1 text-red-400"><span class="inline-block w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse"></span>REC</span>{/if}
      </div>
      <div class="grid grid-cols-2 gap-1">
        <button class="ui-control flex items-center justify-center gap-1 h-6 text-text-secondary bg-surface-3 border border-border rounded cursor-pointer hover:bg-border-active hover:text-text-primary transition-colors" title="Save screenshot (PNG)" onclick={() => {
          const r = getRenderer();
          if (r) takeScreenshot(r);
        }}><Camera size={12} /> Screenshot</button>
        <button class="ui-control flex items-center justify-center gap-1 h-6 border rounded cursor-pointer transition-colors {recording ? 'text-red-300 bg-red-900/30 border-red-700 hover:bg-red-900/50' : 'text-text-secondary bg-surface-3 border-border hover:bg-border-active hover:text-text-primary'}" title={recording ? 'Stop recording (download webm)' : 'Start recording video'} onclick={() => {
          const r = getRenderer();
          if (r) recording = toggleVideoRecording(r);
        }}>{#if recording}<Square size={11} /> Stop{:else}<Video size={12} /> Record{/if}</button>
      </div>
    </div>

    <!-- Instruments -->
    {#if sensors.length > 0}
      <Separator class="my-1" />
      <div class="ui-body flex items-center gap-2 px-3 py-1">
        <span class="flex-1 text-text-primary">Instrument</span>
        <select
          class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1.5 py-0.5 cursor-pointer outline-none max-w-28"
          value={isToolOpen('instrument') ? (vs.instrumentSensor ?? '') : ''}
          onchange={(e) => {
            // The same window the `I` key opens; Off closes it.
            const name = (e.target as HTMLSelectElement).value;
            if (!name) { closeTool('instrument'); return; }
            vs.instrumentSensor = name;
            openTool('instrument');
          }}
        >
          <option value="">Off</option>
          {#each sensors as name}<option value={name}>{name}</option>{/each}
        </select>
        <span class="ui-meta bg-surface-3 px-1 py-px rounded">I</span>
      </div>
    {/if}
</InstrumentPanel>

<style>
  .option-row:focus-within {
    background: var(--color-selected);
  }
</style>
