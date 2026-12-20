<script lang="ts">
  import { vs, closeBodyInfo, getRenderer, flyToBody, comparisonExposure, compareObservationExposure } from '../lib/viewer-state.svelte';
  import { getUniverse } from '../lib/loader';
  import { ReadoutTerrain, type InfoRow } from '@cosmolabe/three';
  import { CompositeTrajectory, type StateAvailability } from '@cosmolabe/core';
  import { buildInspector, classificationLabel, inspectorMotionFacts, surfaceMotionState, type InspectorContext, type Readout } from '../lib/body-inspector';
  import { Navigation } from 'lucide-svelte';
  import { Button } from '$lib/components/ui/button';
  import ObservationPhoto from './ObservationPhoto.svelte';
  import ObservationProductId from './ObservationProductId.svelte';
  import { resolveObservationPhoto } from '../lib/observation-photos';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import SurfaceAppearanceControls from './SurfaceAppearanceControls.svelte';
  import ImageryLayersSection from './ImageryLayersSection.svelte';
  import TrajectorySection from './TrajectorySection.svelte';
  import { isToolAvailable, openTool, shell } from '../lib/shell.svelte';
  import { observationProjectionControl } from '../lib/observation-projection-control';
  import { loadedObservations, matchesObservation, observationUtc } from '../lib/observation-control.svelte';
  import { formatObservationResolution } from '../lib/observation-format';

  const cameraTerrain = new ReadoutTerrain();
  const parentTerrain = new ReadoutTerrain();

  const observationRecord = $derived(loadedObservations().find(row =>
    row.selections.some(component => matchesObservation(vs.selectedObservation, component)))?.record);
  const observationTitle = $derived(vs.observationPhoto?.label ?? (vs.selectedObservation
    ? observationRecord?.label ?? vs.selectedObservation.exposure?.recordId ??
      getRenderer()?.runtimeObservationLabel(vs.selectedObservation.name) ?? vs.selectedObservation.name
    : undefined));

  const observationImages = $derived.by(() => {
    void vs.frameTick;
    return observationProjectionControl.listObservationProjections().filter(p => p.target === vs.selectedBodyName);
  });

  const observationCoverage = $derived.by(() => {
    void vs.frameTick;
    return vs.selectedObservation ? getRenderer()?.getObservationCoverageStatus(vs.selectedObservation) : null;
  });
  let resolvedPhoto = $state<string>();
  let photoStatus = $state('');
  let photoRetry = $state(0);
  $effect(() => {
    void photoRetry;
    const inspection = vs.observationPhoto;
    resolvedPhoto = undefined;
    photoStatus = '';
    if (!inspection?.photo || !inspection.productId || inspection.url) return;
    const request = new AbortController();
    photoStatus = 'Loading archived photograph…';
    void resolveObservationPhoto(inspection.photo, inspection.productId, 'browse', request.signal).then(url => {
      if (request.signal.aborted) return;
      resolvedPhoto = url;
      photoStatus = url ? '' : 'The archive has no browse photograph for this product.';
    }).catch(() => { if (!request.signal.aborted) photoStatus = 'The archive photograph could not be retrieved.'; });
    return () => request.abort();
  });
  const observationPreview = $derived.by(() => {
    const path = vs.observationPhoto?.url ?? resolvedPhoto ??
      (vs.observationPhoto?.label ? undefined : vs.selectedObservation?.exposure?.previewImage);
    if (!path) return;
    try {
      const url = new URL(path, document.baseURI);
      if (['http:', 'https:', 'blob:'].includes(url.protocol) || /^data:image\//i.test(url.href)) return url.href;
    } catch { /* The record did not supply a usable photo URL. */ }
  });
  const comparable = $derived(comparisonExposure(vs.selectedObservation));
  const comparing = $derived.by(() => {
    void vs.frameTick;
    return comparable != null && getRenderer()?.getInstrumentViewInfo()?.comparisonProductId ===
      (comparable.image?.productId ?? comparable.recordId);
  });
  let comparisonError = $state<string | null>(null);
  $effect(() => { void vs.selectedObservation; comparisonError = null; });

  function compareExposure(): void {
    if (!vs.selectedObservation) return;
    try {
      compareObservationExposure(vs.selectedObservation);
      comparisonError = null;
    } catch (error) {
      comparisonError = error instanceof Error ? error.message : 'This exposure comparison is unavailable.';
    }
  }
  let bodyEntry = $derived(vs.bodies.find(b => b.name === vs.selectedBodyName));
  let description = $derived(vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName)?.body.description : undefined);
  const arcDescription = $derived.by(() => {
    const et = vs.et;
    const body = vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName)?.body : undefined;
    return body?.existsAt(et) && body.trajectory instanceof CompositeTrajectory
      ? body.trajectory.arcAt(et).description
      : undefined;
  });
  let surfaceProvenance = $derived.by(() => {
    void vs.frameTick;
    const et = vs.et, name = vs.selectedBodyName, u = getUniverse(), r = getRenderer();
    if (!name || !u || !r) return null;
    const body = u.getBody(name), provenance = body?.surfaceTrajectory;
    if (!body || !provenance) return null;
    const parent = body.activeParentAt(et), bm = parent ? r.getBodyMesh(parent) : undefined;
    if (!bm?.terrainDatum) return { provenance, messages: ['Current terrain datum is unavailable; no terrain adjustment is applied.'] };
    const status = u.surfaceTrajectoryStatus(name, et, { frame: u.frames.bodyFixedFrameFor(parent!),
      datum: bm.terrainDatum, terrainRevision: bm.terrainSourceRevision });
    return { provenance, messages: status?.diagnostics.map(d => d.message) ?? [] };
  });

  let terrainFrameStatus = $derived.by(() => {
    void vs.frameTick;
    return vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName)?.terrainFrameAvailability : null;
  });
  const attitudeUnavailable = $derived.by(() => {
    void vs.frameTick;
    const mesh = vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName) : undefined;
    if (!mesh?.present) return null;
    switch (mesh.attitudeUnavailableReason) {
      case 'coverage': return 'Outside pointing coverage';
      case 'pending': return 'Waiting for pointing data';
      case 'unavailable': return 'Pointing unavailable';
      case 'error': return 'Pointing could not be resolved';
      default: return null;
    }
  });

  // Camera and mesh positions can change while the clock is paused.
  let distance = $derived.by(() => {
    void vs.frameTick;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return null;
    const bm = r.getBodyMesh(vs.selectedBodyName);
    // A body with no position now keeps its last mesh position; that is not a range.
    if (!bm || !bm.present) return null;
    return r.camera.position.distanceTo(bm.position) / r.scaleFactor;
  });

  // Altitude above the body's surface at the lat under the camera. Uses the
  // body's IAU oblate radius — `displayRadius` is the equatorial value, and
  // would give wildly wrong altitudes near the poles of a flattened body
  // (Mars: ~20 km gap, Earth: ~21 km gap).
  let altitude = $derived.by((): { value: number; sampled: boolean } | null => {
    void vs.et;
    void vs.frameTick;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName || distance == null) return null;
    const bm = r.getBodyMesh(vs.selectedBodyName);
    if (!bm) return null;
    // Convert camera position into the body's body-fixed frame to find the
    // subpoint latitude.
    const toCam = r.camera.position.clone().sub(bm.position);
    const bf = toCam.divideScalar(r.scaleFactor).applyQuaternion(bm.mesh.quaternion.clone().invert());
    const len = bf.length();
    if (len < 1e-10) return null;
    const bodyFixedPoint = { xKm: bf.x, yKm: -bf.z, zKm: bf.y };
    const terrainPosition = bm.terrainBodyFixedToGeodetic(bodyFixedPoint);
    // This latitude is intentionally planetocentric: surfaceRadiusAtLat()
    // intersects the ellipsoid along the camera's radial direction.
    const radialLatDeg = Math.asin(Math.max(-1, Math.min(1, bf.y / len))) * (180 / Math.PI);
    const terrainAltitude = terrainPosition?.heightKm != null
      ? cameraTerrain.altitude(bm, { ...terrainPosition, heightKm: terrainPosition.heightKm }, undefined, 'camera') : null;
    const referenceAltitude = distance - bm.surfaceRadiusAtLat(radialLatDeg);
    const sampled = terrainAltitude != null;
    return {
      // Both public heights use the terrain datum's normal coordinate. Adding
      // that height to a directional radius mixes geodetic and radial values.
      value: terrainAltitude ?? referenceAltitude,
      sampled,
    };
  });

  // Body's height above the active parent's rendered terrain: a bounded-refresh
  // readout at the body's sampled lat/lon. Null if the parent has no terrain,
  // or no tile yet has decoded CPU coverage for that lat/lon. Height above the
  // reference surface comes from the inspector's own geodetic facts, never as
  // a silent stand-in for this.
  let bodyAltitudes = $derived.by((): { aboveTerrain: number | null; parentBmName: string | null } => {
    void vs.et;
    void vs.frameTick;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return { aboveTerrain: null, parentBmName: null };
    const bm = r.getBodyMesh(vs.selectedBodyName);
    // The active arc's centre: a lander's height is over the Moon, not the Earth it cruised from.
    const activeParent = bm?.body.activeParentAt(vs.et);
    if (!bm || !activeParent) return { aboveTerrain: null, parentBmName: null };
    const parentBm = r.getBodyMesh(activeParent);
    if (!parentBm) return { aboveTerrain: null, parentBmName: null };
    // The mesh keeps its last drawn position when state is missing, so
    // measuring it would report a height the body does not have now.
    const parentBmName = activeParent;
    const u = getUniverse();
    if (u && (!u.stateAvailability(vs.selectedBodyName, vs.et).position.available
      || !u.stateAvailability(parentBmName, vs.et).position.available)) {
      return { aboveTerrain: null, parentBmName };
    }
    const toBody = bm.position.clone().sub(parentBm.position);
    const invQ = parentBm.mesh.quaternion.clone().invert();
    const bf = toBody.clone().divideScalar(r.scaleFactor).applyQuaternion(invQ);
    const ecefX = bf.x, ecefY = -bf.z, ecefZ = bf.y;
    const rr = Math.sqrt(ecefX * ecefX + ecefY * ecefY + ecefZ * ecefZ);
    // Terrain tiles are indexed by geodetic latitude.
    const bodyFixedPoint = { xKm: ecefX, yKm: ecefY, zKm: ecefZ };
    const terrainPosition = parentBm.terrainBodyFixedToGeodetic(bodyFixedPoint);

    let aboveTerrain: number | null = null;
    if (parentBm.hasTerrain && rr > 1e-10 && terrainPosition?.heightKm != null) {
      // Keyed by the selected body: two bodies over the same parent never
      // share a held or in-flight reading.
      aboveTerrain = parentTerrain.altitude(parentBm, { ...terrainPosition, heightKm: terrainPosition.heightKm }, undefined, bm);
    }
    return { aboveTerrain, parentBmName };
  });

  let selectedStateAvailability = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    const u = getUniverse();
    const name = vs.selectedBodyName;
    return name && u?.getBody(name) ? u.stateAvailability(name, vs.et) : null;
  });

  /**
   * Position and attitude availability for bodies whose state can be missing
   * (host mission-state sources, #43's structured reasons): the same answer
   * the scene draws from, so the panel says why the model or marker is absent.
   */
  let stateStatus = $derived.by(() => {
    const s = selectedStateAvailability;
    const u = getUniverse();
    const name = vs.selectedBodyName;
    const body = name ? u?.getBody(name) : undefined;
    if (!s || !body) return null;
    const aware = !!body.trajectory.availabilityAt || !!body.rotation?.availabilityAt;
    if (!aware && s.position.available && s.attitude?.available !== false) return null;
    return s;
  });

  function availabilityText(a: StateAvailability): string {
    if (!a.available) return a.message ?? 'Unavailable';
    const kind = a.classification === 'planned' ? 'Predicted' : a.classification ? a.classification[0].toUpperCase() + a.classification.slice(1) : 'Available';
    return a.authority === 'exploratory' ? `${kind} · exploratory` : kind;
  }

  // SPE angle (Sun-Probe-Earth) — comm geometry, independent of target body
  let speAngle = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return null;
    try {
      const universe = r.getContext().universe;
      const probePos = universe.absolutePositionOf(vs.selectedBodyName, vs.et);
      const sunPos = universe.absolutePositionOf('Sun', vs.et);
      const earthPos = universe.absolutePositionOf('Earth', vs.et);
      if (isNaN(probePos[0]) || isNaN(sunPos[0]) || isNaN(earthPos[0])) return null;
      // Don't show SPE if the selected body IS Earth or Sun
      if (vs.selectedBodyName === 'Earth' || vs.selectedBodyName === 'Sun') return null;
      const psX = sunPos[0] - probePos[0], psY = sunPos[1] - probePos[1], psZ = sunPos[2] - probePos[2];
      const peX = earthPos[0] - probePos[0], peY = earthPos[1] - probePos[1], peZ = earthPos[2] - probePos[2];
      const dot = psX * peX + psY * peY + psZ * peZ;
      const magPS = Math.sqrt(psX * psX + psY * psY + psZ * psZ);
      const magPE = Math.sqrt(peX * peX + peY * peY + peZ * peZ);
      if (magPS <= 0 || magPE <= 0) return null;
      return Math.acos(Math.max(-1, Math.min(1, dot / (magPS * magPE)))) * (180 / Math.PI);
    } catch { return null; }
  });

  interface ResolvedSection {
    id: string;
    label: string;
    rows?: InfoRow[];
    html?: string;
  }

  // Collect plugin info sections for the selected body
  let pluginSections = $derived.by((): ResolvedSection[] => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return [];
    const bm = r.getBodyMesh(vs.selectedBodyName);
    if (!bm) return [];
    const ctx = r.getContext();
    const sections: ResolvedSection[] = [];
    for (const plugin of r.getPlugins()) {
      if (!plugin.ui?.infoSections) continue;
      for (const sec of plugin.ui.infoSections) {
        const result = sec.render(bm.body, vs.et, ctx);
        if (result == null) continue;
        if (typeof result === 'object' && 'rows' in result) {
          sections.push({ id: sec.id, label: sec.label, rows: result.rows });
        } else if (typeof result === 'string') {
          sections.push({ id: sec.id, label: sec.label, html: result });
        } else {
          sections.push({ id: sec.id, label: sec.label, html: result.outerHTML });
        }
      }
    }
    return sections;
  });

  /**
   * Universe-derived facts for the inspector (#349): ground-relative motion in
   * the active parent's body-fixed frame, inertial motion about its centre,
   * the osculating conic and heliocentric geometry, all from `Universe.stateIn`
   * so they agree with host reads, measurements and the Event Finder.
   */
  const motionFacts = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    const et = vs.et, name = vs.selectedBodyName, u = getUniverse(), r = getRenderer();
    if (!name || !u || !r) return null;
    const parentName = u.getBody(name)?.activeParentAt(et);
    return inspectorMotionFacts(u, name, et, {
      positionAvailable: !!selectedStateAvailability?.position.available,
      parentTerrainDatum: parentName ? r.getBodyMesh(parentName)?.terrainDatum ?? undefined : undefined,
    });
  });

  // The context last shown for this object: the latch that stops layout flips.
  let shownContext: { name: string; context: InspectorContext } | undefined;
  const inspector = $derived.by(() => {
    const f = motionFacts;
    if (!f) return null;
    const terrainParent = bodyAltitudes.parentBmName ? getRenderer()?.getBodyMesh(bodyAltitudes.parentBmName) : undefined;
    const terrain = {
      clearanceKm: bodyAltitudes.aboveTerrain,
      status: !terrainParent?.hasTerrain ? 'no-terrain' as const : bodyAltitudes.aboveTerrain != null ? 'sampled' as const : 'loading' as const,
    };
    const model = buildInspector({
      ...f,
      terrain,
      surfaceState: f.windowSamples ? surfaceMotionState(f.windowSamples, terrain.clearanceKm) : undefined,
      speAngleDeg: speAngle,
      camera: { rangeKm: distance, height: altitude ? { valueKm: altitude.value, sampled: altitude.sampled } : null },
    }, shownContext?.name === f.name ? shownContext.context : undefined);
    shownContext = { name: f.name, context: model.context };
    return model;
  });

  // The stock orbital-elements section moves into the advanced trajectory details.
  const orbitalElements = $derived(pluginSections.find(section => section.id === 'orbital-elements'));
  const otherPluginSections = $derived(pluginSections.filter(section => section.id !== 'orbital-elements'));

  // Where the selected object's state comes from, per channel (#349, #43).
  function sourceText(a: StateAvailability | undefined, missing: string): string {
    if (!a) return missing;
    if (!a.available) return a.message ?? 'Unavailable';
    const kind = a.classification === 'planned' ? 'Predicted' : a.classification === 'synthetic' ? 'Simulated'
      : a.classification ? a.classification[0].toUpperCase() + a.classification.slice(1) : 'Not stated by the source';
    return [kind, a.authority === 'exploratory' ? 'exploratory' : null, a.sourceId ?? a.provenance?.source ?? null].filter(Boolean).join(' · ');
  }
  const terrainSource = $derived.by(() => {
    void vs.frameTick;
    const parent = bodyAltitudes.parentBmName ? getRenderer()?.getBodyMesh(bodyAltitudes.parentBmName) : undefined;
    if (!parent?.hasTerrain) return null;
    return [parent.terrainSourceId, parent.terrainSourceRevision].filter(Boolean).join(' · ') || 'Loaded terrain (unversioned)';
  });

  function flyTo() {
    if (vs.selectedBodyName) flyToBody(vs.selectedBodyName);
  }

</script>

{#snippet archivedPhoto(source?: string | null)}
  {#if observationPreview}
    {#key observationPreview}
      <ObservationPhoto url={observationPreview} label={observationTitle ?? 'Archived photograph'} {source} />
    {/key}
  {:else if photoStatus}
    <p class="ui-body" role="status">{photoStatus}</p>
    {#if photoStatus === 'The archive photograph could not be retrieved.'}
      <Button size="sm" variant="outline" class="self-start" onclick={() => photoRetry++}>Retry photo</Button>
    {/if}
  {/if}
{/snippet}

{#snippet readoutRows(list: readonly Readout[])}
  {#each list as r (r.id)}
    <div class="ui-data-row" data-readout={r.id} data-readout-kind={r.height ? 'height' : undefined} data-status={r.status}>
      <span class="ui-label" title={r.help}>{r.label}</span>
      <span class="readout-value">
        <span class="ui-readout" data-readout-value>{r.value ?? '—'}</span>
        {#if r.qualifier && (r.value == null || r.id === 'spe')}<span class="readout-qualifier">{r.qualifier}</span>{/if}
      </span>
    </div>
  {/each}
{/snippet}

{#if vs.bodyInfoOpen}
  <InstrumentPanel key="info" title={observationTitle ?? vs.selectedBodyName ?? "Body Info"} width={observationTitle ? 380 : 340} onClose={closeBodyInfo}>
    {#snippet actions()}
      {#if vs.selectedBodyName && !observationTitle}
      <button
        class="flex h-7 w-7 items-center justify-center rounded text-text-muted transition-colors hover:text-text-primary"
        onclick={flyTo}
        title="Fly to"
        aria-label="Fly to {vs.selectedBodyName}"
      >
        <Navigation size={13} />
      </button>
      {/if}
    {/snippet}

    {#if vs.observationPhoto?.label}
      {@const photo = vs.observationPhoto}
      <section class="flex min-w-0 flex-col gap-2" aria-label="Archive observation">
        <h3 class="ui-body font-medium [overflow-wrap:anywhere]">{photo.label}</h3>
        {#if photo.subtitle}<p class="ui-helper text-text-secondary [overflow-wrap:anywhere]">{photo.subtitle}</p>{/if}
        {@render archivedPhoto(photo.sourceUrl)}
        {#if photo.productId}
          <details class="ui-body text-text-secondary">
            <summary>Product details</summary>
            <ObservationProductId value={photo.productId} />
          </details>
        {/if}
      </section>
    {:else if !vs.selectedBodyName}
      <p class="text-xs text-text-muted">Select a body</p>
    {:else}
    {#if inspector && !vs.selectedObservation}
      <p class="inspector-subtitle" data-inspector-context={inspector.context}>{inspector.subtitle}</p>
    {:else if bodyEntry?.classification}
      <div class="body-kind">{classificationLabel(bodyEntry.classification)}</div>
    {/if}
    {#if terrainFrameStatus?.kind === 'unavailable'}
      <p class="ui-helper mb-2">Terrain unavailable: {terrainFrameStatus.reason}</p>
    {/if}
    {#if attitudeUnavailable}
      <div class="ui-data-row"><span class="ui-label">Attitude</span><span class="ui-readout">{attitudeUnavailable}</span></div>
    {/if}
    <!-- State availability (#43): visible whenever a channel can go missing, so the panel says why a model or marker is absent. -->
    {#if stateStatus && !vs.selectedObservation}
      <div class="inspector-state" data-state-status>
        {#each [['Position', stateStatus.position], ['Attitude', stateStatus.attitude]] as const as [label, a] (label)}
          {#if a}
            <div class="ui-data-row" data-availability={a.available ? 'available' : a.reason ?? 'unavailable'}>
              <span class="ui-label">{label}</span>
              <span class="ui-readout {a.available ? '' : 'text-warning'}" title={a.sourceId ? `Source ${a.sourceId}` : undefined}>{#if !a.available}<span aria-hidden="true">⚠ </span>{/if}{availabilityText(a)}</span>
            </div>
          {/if}
        {/each}
      </div>
    {/if}

    {#if vs.selectedObservation}
      {@const observation = vs.selectedObservation}
      {@const productId = observationRecord?.productId ?? comparable?.image?.productId ?? observation.exposure?.recordId}
      {@const instrument = observationRecord?.instrument ?? observation.sensor}
      {@const intendedTarget = observation.exposure?.intendedTarget}
      <section class="flex flex-col gap-2" aria-label="Surface observation">
        <h3 class="ui-body font-medium [overflow-wrap:anywhere]">{observationTitle}</h3>
        <p class="ui-helper text-text-secondary">{observation.target}{instrument ? ` · ${instrument}` : ''}</p>
        {@render archivedPhoto(observationRecord?.sourceUrl)}
        {#if observationRecord?.acquisitionEt != null}
          <p class="ui-body">Exposure <time class="ui-readout">{observationUtc(observationRecord.acquisitionEt)}</time></p>
        {:else if observationRecord}
          <p class="ui-body">Window starts <time class="ui-readout">{observationUtc(observationRecord.startEt)}</time></p>
          {#if observationRecord.endEt !== observationRecord.startEt}
            <p class="ui-body">Window ends <time class="ui-readout">{observationUtc(observationRecord.endEt)}</time></p>
          {/if}
        {:else if observation.exposure}
          <p class="ui-body">Selected sample <time class="ui-readout">{observationUtc(observation.exposure.et)}</time></p>
        {/if}
        {#if observationRecord?.resolutionKm != null}
          <p class="ui-body">{formatObservationResolution(observationRecord.resolutionKm)}{observationRecord.source === 'OPUS' ? ' at body center' : ''}</p>
        {/if}
        {#if intendedTarget && intendedTarget !== observation.target || observationCoverage || observationRecord?.registration || observationRecord?.source || observationRecord?.provenance || description || productId}
          <details class="ui-body text-text-secondary [overflow-wrap:anywhere]">
            <summary>Geometry and provenance</summary>
            {#if productId}<ObservationProductId value={productId} />{/if}
            {#if description}<p>{description}</p>{/if}
            {#if intendedTarget && intendedTarget !== observation.target}<p>Intended target · {intendedTarget}</p>{/if}
            {#if observationCoverage}<p>Coverage · {observationCoverage}</p>{/if}
            {#if observationRecord?.sourceUrl}
              <a class="underline" href={observationRecord.sourceUrl} target="_blank" rel="noreferrer">{observationRecord.source ?? 'Source product'}</a>
            {:else if observationRecord?.source}<p>Source · {observationRecord.source}</p>{/if}
            {#if observationRecord?.provenance}<p>Provenance · {observationRecord.provenance}</p>{/if}
            {#if observationRecord?.projectionNote}<p>{observationRecord.projectionNote}</p>{/if}
            {#if observationRecord?.registration}
              <ul class="grid gap-1" aria-label="Registration basis">{#each observationRecord.registration as line (line)}<li>{line}</li>{/each}</ul>
            {/if}
          </details>
        {/if}
        {#if observationPreview}
          {#if comparable && !comparing}
            <Button size="sm" class="self-start" onclick={compareExposure}>Compare with reconstruction</Button>
          {/if}
          {#if comparisonError}<p class="ui-helper text-warning" role="alert">{comparisonError}</p>{/if}
        {/if}
      </section>
    {:else}
    {#if inspector}
      {@const model = inspector}
      {#if model.primary.length}
        <section class="inspector-primary" aria-label="Key measurements">
          {#each model.primary as r (r.id)}
            <div class="primary-readout" data-readout={r.id} data-readout-kind={r.height ? 'height' : undefined} data-status={r.status}>
              <span class="ui-label" title={r.help}>{r.label}</span>
              <span class="primary-value" data-readout-value>{r.value ?? '—'}</span>
              {#if r.qualifier}<span class="primary-qualifier">{r.qualifier}</span>{/if}
            </div>
          {/each}
        </section>
      {/if}

      {#if model.motion.length}
        <section class="inspector-section" aria-labelledby="inspector-motion">
          <h3 id="inspector-motion" class="ui-section-label">Position &amp; motion</h3>
          {@render readoutRows(model.motion)}
        </section>
      {/if}

      <section class="inspector-section inspector-view" aria-labelledby="inspector-view">
        <h3 id="inspector-view" class="ui-section-label">View</h3>
        {@render readoutRows(model.view)}
      </section>

      {#if model.trajectory.length || orbitalElements || arcDescription}
        <details class="inspector-details" data-inspector-details="trajectory">
          <summary class="ui-section-label">Trajectory &amp; orbital data</summary>
          <div class="inspector-details-body">
            {@render readoutRows(model.trajectory)}
            {#if orbitalElements?.rows}
              {#if model.elementsNote}<p class="ui-helper">{model.elementsNote}</p>{/if}
              {#each orbitalElements.rows as row (row.label)}
                <div class="ui-data-row">
                  <span class="ui-label">{row.label}</span>
                  <span class="ui-readout">{row.value}{#if row.unit}<span class="text-text-muted">{row.unit}</span>{/if}</span>
                </div>
              {/each}
            {/if}
            {#if arcDescription}
              <div class="ui-data-row"><span class="ui-label">Trajectory source</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{arcDescription}</span></div>
            {/if}
          </div>
        </details>
      {/if}

      <details class="inspector-details" data-inspector-details="source">
        <summary class="ui-section-label">Reference, source &amp; quality</summary>
        <div class="inspector-details-body">
          <div class="ui-data-row" data-source="position"><span class="ui-label">Position source</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{sourceText(selectedStateAvailability?.position, 'Unknown')}</span></div>
          <div class="ui-data-row" data-source="attitude"><span class="ui-label">Attitude source</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{sourceText(selectedStateAvailability?.attitude, 'No attitude model')}</span></div>
          {#if motionFacts?.frame}
            <div class="ui-data-row"><span class="ui-label">Trajectory frame</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{motionFacts.frame}</span></div>
          {/if}
          {#if terrainSource}
            <div class="ui-data-row"><span class="ui-label">Terrain for clearance</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{terrainSource}</span></div>
          {/if}
          {#if surfaceProvenance}
            <div class="ui-data-row"><span class="ui-label">Supplied positions</span><span class="ui-readout text-right [overflow-wrap:anywhere]">{surfaceProvenance.provenance.frame} · km{surfaceProvenance.provenance.purpose === 'synthetic-demo' ? ' · Synthetic demo' : ''}</span></div>
            {#each surfaceProvenance.messages as message (message)}
              <p class="ui-helper">{message}</p>
            {/each}
          {/if}
          {#if description}
            <p class="ui-helper">{description}</p>
          {/if}
        </div>
      </details>
    {/if}

    {#key vs.selectedBodyName}
      <TrajectorySection bodyName={vs.selectedBodyName} />
    {/key}

    <ImageryLayersSection />
    {#if observationImages.length}
      <div class="ui-meta flex flex-wrap items-center gap-2 mt-2 border-t border-border pt-2">
        <span data-observation-image-summary>Observation images · {observationImages.filter(p => p.display === 'drawn').length} displayed ·
          {observationImages.filter(p => p.visible).length} enabled</span>
        {#if isToolAvailable('observations')}
          <button class="underline" onclick={() => { shell.observationTarget = vs.selectedBodyName; openTool('observations'); }}>Manage</button>
        {/if}
      </div>
    {/if}

    {#key vs.selectedBodyName}
      <SurfaceAppearanceControls bodyName={vs.selectedBodyName} />
    {/key}
    {/if}
    <!-- Plugin-contributed info sections -->
    {#each otherPluginSections as section (section.id)}
      <div class="mt-2 pt-2 border-t border-border">
        <div class="ui-section-label mb-1">{section.label}</div>
        {#if section.rows}
          <div class="flex flex-col gap-0.5">
            {#each section.rows as row}
              <div class="ui-data-row">
                <span class="ui-label">{row.label}</span>
                <span class="ui-readout">{row.value}{#if row.unit}<span class="text-text-muted">{row.unit}</span>{/if}</span>
              </div>
            {/each}
          </div>
        {:else if section.html}
          <!-- eslint-disable-next-line svelte/no-at-html-tags -- plugin HTML is a documented escape hatch (PluginUI.ts), and plugins already run with full page access -->
          <div class="text-text-primary">{@html section.html}</div>
        {/if}
      </div>
    {/each}
    {/if}
  </InstrumentPanel>
{/if}

<style>
  /* Selected Body inspector (#349): identity, a lead pair of physical
   * readouts, then quieter grouped rows. Shared tokens from app.css; the
   * lead values are the only enlarged type. */
  .inspector-subtitle {
    margin: 0 0 var(--space-ui-3);
    color: var(--color-text-secondary);
    font-family: var(--font-sans);
    font-size: var(--text-label);
    line-height: var(--leading-interface);
    overflow-wrap: anywhere;
  }
  .inspector-state { margin-bottom: var(--space-ui-3); }
  .inspector-primary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
    gap: var(--space-ui-3) var(--space-ui-4);
    margin-bottom: var(--space-ui-4);
  }
  .primary-readout {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 2px;
  }
  .primary-value {
    color: var(--color-text-primary);
    font-family: var(--font-mono);
    font-size: 16px;
    font-variant-numeric: tabular-nums slashed-zero;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .primary-readout[data-status='unavailable'] .primary-value,
  .primary-readout[data-status='pending'] .primary-value { color: var(--color-text-muted); }
  .primary-qualifier,
  .readout-qualifier {
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-metadata);
    line-height: var(--leading-interface);
  }
  .primary-readout[data-status='pending'] .primary-qualifier { font-style: italic; }
  .readout-value {
    display: flex;
    min-width: 0;
    flex-direction: column;
    align-items: flex-end;
    text-align: right;
  }
  .inspector-section {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin-bottom: var(--space-ui-4);
  }
  .inspector-section h3 { margin: 0 0 var(--space-ui-1); }
  .inspector-view .ui-readout { color: var(--color-text-secondary); }
  .inspector-details {
    border-top: 1px solid var(--color-border);
    padding-block: var(--space-ui-2);
  }
  .inspector-details > summary {
    display: flex;
    align-items: center;
    gap: var(--space-ui-1);
    min-height: 1.5rem;
    list-style: none;
    cursor: pointer;
  }
  .inspector-details > summary::-webkit-details-marker { display: none; }
  .inspector-details > summary::before {
    content: '▸';
    transition: transform 120ms ease;
  }
  .inspector-details[open] > summary::before { transform: rotate(90deg); }
  .inspector-details > summary:hover { color: var(--color-text-primary); }
  .inspector-details > summary:focus-visible {
    outline: none;
    box-shadow: 0 0 0 1px var(--color-primary-accent);
  }
  .inspector-details-body {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding-top: var(--space-ui-1);
  }
  .inspector-details-body .ui-helper { margin: var(--space-ui-1) 0; }
  .body-kind {
    width: fit-content;
    margin-bottom: var(--space-ui-3);
    border-radius: 3px;
    background: var(--color-control);
    padding: 2px 6px;
    color: var(--color-text-secondary);
    font-family: var(--font-sans);
    font-size: var(--text-metadata);
    font-weight: 550;
    line-height: 1.2;
  }
</style>
