<script lang="ts">
  /**
   * The pinned Point Probe point (#127). The scene callout carries the
   * essentials; this is the reusable record: coordinates to copy, and what the
   * numbers are measured from.
   */
  import {
    coordinateDecimals, describeDatum, describeSource, formatHeight, formatLatitude, formatLongitude, surfacePointToText,
  } from '@cosmolabe/three';
  import { Copy, Check, Ruler, Navigation, Maximize, MoveUpRight } from 'lucide-svelte';
  import { formatLocalSolarTime, formatSpatialDistance, surfacePointEndpoint, surfacePointTargetGeometry, type SurfaceTargetResult } from '@cosmolabe/core';
  import { Button } from '$lib/components/ui/button';
  import { panelView, getRenderer, clearProbePin, navigateToSurfacePoint, bodyChoices } from '../lib/viewer-state.svelte';
  import { getUniverse } from '../lib/loader';
  import { probeTarget, probeTargetChoices, effectiveProbeTarget, formatSignedDegrees, formatAzimuth, poleNote, probeStateKey } from '../lib/probe-target.svelte';
  import SurfaceScienceReadings from './SurfaceScienceReadings.svelte';
  import { measureFromHere, showReference } from '../lib/spatial-measurements.svelte';
  import { profileControl } from '../lib/profile-control';
  import { siteAnalysisUnsupported, siteProfileId, siteProfileLabel } from '../lib/site-analysis-support';
  import { TrendingUp } from 'lucide-svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';

  const vs = panelView('probe');

  interface Props {
    width?: number;
  }
  let { width }: Props = $props();

  const point = $derived(vs.probePin);
  // To the pixel the point was probed at: one more digit up close, fewer from orbit.
  const decimals = $derived(point ? coordinateDecimals(point) : { lat: 4, lon: 4 });
  let copied = $state(false);
  let copiedTimer = 0;
  let querySource = $state<'canonical' | 'native'>('canonical');
  let radial = $state('Pending');
  const canonicalAvailable = $derived(point ? getRenderer()?.getBodyMesh(point.bodyName)?.hasCanonicalDskQuery === true : false);
  $effect(() => {
    const source = querySource;
    const mesh = point && getRenderer()?.getBodyMesh(point.bodyName);
    if (!point || !canonicalAvailable || !mesh) return;
    const request = new AbortController();
    radial = 'Pending';
    void mesh.requestDskRadialSurface(point.bodyFixedPositionKm, source, request.signal).then(result => {
      if (request.signal.aborted) return;
      const hit = result?.kind === 'hits' ? result.hits[0] : result?.kind === 'hit' ? result : null;
      if (hit) {
        const { xKm, yKm, zKm } = hit.position;
        radial = `${fmtRange(Math.hypot(xKm, yKm, zKm))} · ${hit.metadata.source.id}`;
      } else {
        radial = result?.kind === 'miss' ? 'No intercept' : 'Surface unavailable';
      }
    }).catch(() => { if (!request.signal.aborted) radial = 'Surface unavailable'; });
    return () => request.abort();
  });

  /** Camera-to-point slant range, live: it changes as the camera moves, the point does not. */
  const slantRangeKm = $derived.by(() => {
    void vs.et;
    void vs.frameTick;
    const r = getRenderer();
    if (!r || !point) return null;
    const world = r.surfacePointScenePosition(point);
    return world ? world.distanceTo(r.camera.position) / r.scaleFactor : null;
  });

  // Point → target geometry (#217): one coherent epoch, from the physical
  // site, never from the camera; recomputed as mission time moves.
  const targetChoices = $derived(point ? probeTargetChoices(bodyChoices(), point.bodyName) : []);
  const targetName = $derived(effectiveProbeTarget(targetChoices, probeTarget.name));
  const target = $derived.by((): SurfaceTargetResult | null => {
    // Kernels, mission state and streamed residency can change at a paused
    // epoch; getUniverse() is not reactive, so key on their revisions.
    void probeStateKey(vs);
    const universe = getUniverse();
    if (!point || !targetName || !universe) return null;
    return surfacePointTargetGeometry(universe, point, targetName, vs.et);
  });
  const solar = $derived(target?.available && target.solar && 'localSolarTimeHours' in target.solar ? target.solar : null);
  const solarUnavailable = $derived(target?.available && target.solar && 'unavailable' in target.solar ? target.solar.unavailable : null);
  const pole = $derived(target?.available ? poleNote(target) : null);
  const upLabels = { 'ellipsoid-normal': 'Ellipsoid normal (planetodetic)', 'sphere-radial': 'Sphere normal (radial)', 'radial-no-datum': 'Radial (no reference shape)' } as const;

  /** Adds the point → target elevation profile to the analysis timeline (#217). */
  let profileError = $state<string | null>(null);
  // Streamed catalogs plot from the mission kernel manifest (#471); a body it cannot read is refused with the reason.
  const siteStreamed = $derived(point && targetName ? siteAnalysisUnsupported([point.bodyName, targetName]) : null);
  function plotElevation() {
    if (!point || !targetName) return;
    const site = surfacePointEndpoint(point, `${point.bodyName} probe point`);
    try {
      profileControl.upsertProfile({ id: siteProfileId(site, targetName), label: siteProfileLabel(site, targetName), enabled: true, visible: true,
        profile: { quantity: 'site-elevation', bodies: { observer: point.bodyName, target: targetName }, site } });
      profileError = null;
    } catch (e) { profileError = e instanceof Error ? e.message : String(e); }
  }

  function showTargetDirection() {
    if (!point || !targetName) return;
    showReference({ kind: 'direction', from: surfacePointEndpoint(point, `${point.bodyName} probe point`), to: targetName });
  }

  const datumShape = $derived.by(() => {
    if (!point?.altitude.datum) return 'No defined altitude datum';
    const shape = point.altitude.datum.referenceShape;
    return shape.kind === 'sphere'
      ? `sphere ${shape.radiusKm.toFixed(3)} km`
      : `ellipsoid ${shape.radiiKm.map((r) => r.toFixed(3)).join(' × ')} km`;
  });

  async function copyCoordinates() {
    if (!point) return;
    try {
      await navigator.clipboard.writeText(surfacePointToText(point));
      copied = true;
      clearTimeout(copiedTimer);
      copiedTimer = window.setTimeout(() => (copied = false), 1500);
    } catch (err) {
      console.warn('[Cosmolabe] Copy failed:', err);
    }
  }

  function fmtRange(km: number) {
    if (km < 0.001) return `${(km * 1e5).toFixed(1)} cm`;
    return km < 1 ? `${(km * 1000).toFixed(1)} m` : `${km.toFixed(3)} km`;
  }
</script>

{#if point}
  <InstrumentPanel key="probe" title="Point probe" {width} onClose={clearProbePin}>
    {#snippet actions()}
      <button
        class="flex h-7 w-7 items-center justify-center rounded text-text-muted transition-colors hover:text-text-primary"
        onclick={copyCoordinates}
        title="Copy coordinates"
        aria-label="Copy coordinates"
      >
        {#if copied}<Check size={13} />{:else}<Copy size={13} />{/if}
      </button>
    {/snippet}

    <div class="font-semibold text-text-primary mb-1.5">{point.bodyName}</div>
    <div class="row"><span class="k">Lat</span><span class="v">{formatLatitude(point.latDeg, decimals.lat)}</span></div>
    <div class="row"><span class="k">Lon</span><span class="v">{formatLongitude(point.lonDeg, decimals.lon)}</span></div>
    {#if point.altitude.km !== null && point.altitude.datum}
      <div class="row">
        <span class="k" title={point.altitude.from === 'terrain-sample' ? 'Sampled from the terrain product that was hit' : 'Height of the surface that was hit'}>
          {point.altitude.from === 'terrain-sample' ? 'Elevation' : 'Height'}
        </span>
        <span class="v">{formatHeight(point.altitude.km)}</span>
      </div>
      <div class="row"><span class="k">Datum</span><span class="v">{describeDatum(point.altitude.datum)}</span></div>

    {:else}
      <div class="row"><span class="k">Radial distance</span><span class="v">{fmtRange(Math.hypot(...point.bodyFixedPositionKm))}</span></div>
      <div class="row"><span class="k">Altitude</span><span class="v">Unavailable (no defined datum)</span></div>
    {/if}
    {#if canonicalAvailable}
      <div class="row">
        <label for="probe-mesh-source" class="k">Surface query source</label>
        <select id="probe-mesh-source" class="ui-control bg-surface-2 text-text-primary" bind:value={querySource}>
          <option value="canonical">Detailed mesh</option>
          <option value="native">Mission DSK</option>
        </select>
      </div>
      <div class="row" title="Distance from the body's center to the outermost mesh intercept along this body's radial direction">
        <span class="k">Mesh radial intercept</span><span class="v">{radial}</span>
      </div>
    {/if}

    {#if targetChoices.length}
      <div class="mt-2 border-t border-border pt-1.5" data-testid="probe-target">
        <div class="row">
          <label for="probe-target" class="k">Target</label>
          <select id="probe-target" class="ui-control bg-surface-2 text-text-primary" value={targetName} onchange={(e) => (probeTarget.name = e.currentTarget.value)}>
            {#each targetChoices as choice (choice.name)}<option value={choice.name}>{choice.name}</option>{/each}
          </select>
        </div>
        {#if target?.available}
          <div class="row">
            <span class="k" title="Geometric elevation of the target's center above this point's reference tangent plane. 0° is the reference horizon, not visibility: no terrain, refraction or disc size.">Center elevation</span>
            <span class="v">{formatSignedDegrees(target.elevationDeg)}</span>
          </div>
          <div class="row">
            <span class="k" title="Degrees clockwise from local north toward east">Azimuth</span>
            <span class="v">{target.azimuthDeg === null ? 'Undefined (zenith/nadir)' : `${formatAzimuth(target.azimuthDeg)}${target.azimuth === 'unstable' ? ' · unstable' : ''}`}</span>
          </div>
          <div class="row"><span class="k" title="Slant range from this physical point to the target's center">Range</span><span class="v">{formatSpatialDistance(target.rangeKm)}</span></div>
          {#if solar}
            <div class="row"><span class="k" title="Local true solar time: 12:00 when the Sun's center crosses the local meridian, 24 local hours per solar day">Local solar time</span><span class="v">{formatLocalSolarTime(solar.localSolarTimeHours)}</span></div>
            <div class="row"><span class="k" title="Sun hour angle: 0° at local noon, positive in the afternoon">Hour angle</span><span class="v">{formatSignedDegrees(solar.hourAngleDeg)}</span></div>
          {:else if solarUnavailable}
            <div class="row"><span class="k">Local solar time</span><span class="v">Undefined</span></div>
            <p class="ui-meta" role="status">{solarUnavailable}</p>
          {/if}
          <p class="ui-meta mt-0.5">
            Geometric center vs. reference horizon — not visibility.{#if target.discStraddlesHorizon} {target.targetName}'s disc straddles the reference horizon{target.angularRadiusApproximate ? ' (approximate: mean-radius disc of a nonspherical body)' : ''}.{/if}{#if pole} {pole}{/if}
          </p>
          <Button variant="secondary" size="sm" class="ui-control w-full mt-1.5" onclick={showTargetDirection} title="Adds a saved direction measurement from this point to the target and opens Measure, where it can be removed. Not a visibility test.">
            <MoveUpRight size={13} /> Save direction to {target.targetName}
          </Button>
          <Button variant="secondary" size="sm" class="ui-control w-full mt-1.5" onclick={plotElevation} data-testid="probe-plot-elevation" disabled={!!siteStreamed} title={siteStreamed ?? "Add this point's geometric center elevation of the target versus time to the analysis timeline"}>
            <TrendingUp size={13} /> Plot elevation on timeline
          </Button>
          {#if profileError}<p class="ui-meta mt-0.5" role="alert">{profileError}</p>{/if}
        {:else if target}
          <div class="row"><span class="k">{target.targetName}</span><span class="v">Unavailable</span></div>
          <p class="ui-meta mt-0.5" role="status">{target.message}</p>
        {/if}
      </div>
    {/if}

    <SurfaceScienceReadings {point} />

    <!-- Camera navigation to the pinned point (#190): the same surface point,
         not re-entered coordinates. Separate from measuring. -->
    <div class="mt-3 flex gap-1.5">
      <Button variant="secondary" size="sm" class="ui-control flex-1" onclick={() => navigateToSurfacePoint(point, { animate: true, from: 'pin', verb: 'frame' })} title="Fly to a local view of this point and orbit about it">
        <Navigation size={13} /> Fly to here
      </Button>
      <Button variant="secondary" size="sm" class="ui-control flex-1" onclick={() => navigateToSurfacePoint(point, { animate: false, from: 'pin', verb: 'frame' })} title="Cut to a local view of this point and orbit about it">
        <Maximize size={13} /> Frame here
      </Button>
    </div>
    <Button variant="secondary" size="sm" class="ui-control w-full mt-1.5" onclick={() => measureFromHere(point)}>
      <Ruler size={13} /> Measure from here
    </Button>

    <details class="mt-1.5">
      <summary class="cursor-pointer select-none text-text-muted hover:text-text-secondary">Details</summary>
      <div class="mt-1">
        <div class="row"><span class="k">Surface</span><span class="v">{describeSource(point.source)}</span></div>
        <div class="row"><span class="k">Latitude</span><span class="v">{point.latitudeKind}</span></div>
        <div class="row"><span class="k" title="Most ground one screen pixel could span along the surface when the point was probed, allowing for the viewing angle">Pointer resolution</span><span class="v">{fmtRange(point.resolution.surfaceKm)}</span></div>
        <div class="row"><span class="k">Height from</span><span class="v">{point.altitude.from === 'unavailable' ? 'Unavailable' : point.altitude.from === 'terrain-sample' ? 'terrain sample' : 'rendered hit'}</span></div>
        <div class="row"><span class="k">Hit height</span><span class="v">{point.hit.heightKm === null ? 'Unavailable' : formatHeight(point.hit.heightKm)}</span></div>
        <div class="row"><span class="k">Reference</span><span class="v">{datumShape}</span></div>
        {#if point.terrainSample}
          <!-- A sample of a different surface at the same place (an overlay
               over the global terrain) is shown as such, never as this point's
               elevation. -->
          <div class="row">
            <span class="k" title={point.terrainSample.describesHit ? 'The terrain product that was hit' : 'Global terrain product under the surface that was hit — a different surface'}>
              {point.terrainSample.describesHit ? 'Terrain' : 'Terrain below'}
            </span>
            <span class="v">{formatHeight(point.terrainSample.elevationKm)} · {describeDatum(point.terrainSample.datum)}</span>
          </div>
          <div class="row"><span class="k">Terrain source</span><span class="v truncate" title={point.terrainSample.tileId ?? point.terrainSample.sourceId}>{point.terrainSample.sourceId}</span></div>
        {/if}
        {#each ['X', 'Y', 'Z'] as axis, i (axis)}
          <div class="row"><span class="k">{axis} body-fixed</span><span class="v">{point.bodyFixedPositionKm[i].toFixed(4)} km</span></div>
        {/each}
        {#if target?.available}
          <div class="row"><span class="k" title="Local up defines the reference tangent plane; rendered terrain normals never do">Local up</span><span class="v">{upLabels[target.up]}</span></div>
          <div class="row"><span class="k">Orientation</span><span class="v truncate" title={target.orientation.model ?? target.orientation.kind}>{target.orientation.frame} · {target.orientation.kind === 'spice' ? 'SPICE' : target.orientation.kind === 'catalog-model' ? `catalog ${target.orientation.model ?? 'model'}` : target.orientation.kind === 'analytic-model' ? `analytic ${target.orientation.model ?? 'model'} (no SPICE)` : 'declared frame'}</span></div>
          <div class="row"><span class="k" title="No light-time or stellar aberration correction is applied">Correction</span><span class="v">Geometric (none)</span></div>
          <div class="row"><span class="k">Light time</span><span class="v">{target.lightTimeS.toFixed(3)} s</span></div>
          {#if target.angularRadiusDeg !== undefined}
            <div class="row"><span class="k" title="Apparent angular radius of the target's mean sphere from this point">Angular radius</span><span class="v">{target.angularRadiusApproximate ? '≈' : ''}{target.angularRadiusDeg.toFixed(4)}°</span></div>
          {/if}
        {/if}
        {#if slantRangeKm != null}
          <div class="row"><span class="k">Camera range</span><span class="v">{fmtRange(slantRangeKm)}</span></div>
        {/if}
      </div>
    </details>
  </InstrumentPanel>
{/if}

<style>
  .row {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    line-height: 1.625;
  }
  .k {
    color: var(--color-text-secondary);
    white-space: nowrap;
  }
  .v {
    font-family: var(--font-mono, ui-monospace, monospace);
    color: var(--color-text-primary);
    min-width: 0;
    text-align: right;
  }
</style>
