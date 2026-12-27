<script lang="ts">
  import { vs, closeBodyInfo, getRenderer, flyToBody, comparisonExposure, compareObservationExposure, etToUtcString } from '../lib/viewer-state.svelte';
  import { stateNotices, provenanceNotes } from '../lib/state-fault';
  import { getUniverse } from '../lib/loader';
  import { ReadoutTerrain, type InfoRow } from '@cosmolabe/three';
  import { CompositeTrajectory } from '@cosmolabe/core';
  import { ChevronRight, CircleAlert, Loader2, TriangleAlert } from 'lucide-svelte';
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
  // The renderer's own attitude fault, for rotations with no structured answer.
  const renderedAttitudeFault = $derived.by(() => {
    void vs.frameTick;
    const mesh = vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName) : undefined;
    return mesh?.present ? mesh.attitudeUnavailableReason : null;
  });

  // Attached parts (a solar array, an antenna) that are hidden because their
  // own attitude is not available here: say so on the spacecraft, so a
  // missing part reads as missing data, not a broken model (#344 Dec 27).
  const hiddenParts = $derived.by(() => {
    void vs.frameTick;
    const u = getUniverse(), r = getRenderer(), name = vs.selectedBodyName;
    if (!u || !r || !name) return [];
    return u.getAllBodies()
      .filter(b => b.attached && b.parentName === name)
      .map(b => ({ name: b.name, mesh: r.getBodyMesh(b.name) }))
      // An attached part's `present` is false whenever it is hidden for want
      // of attitude (the renderer's attachment pass), so test the attitude
      // and the user's own visibility, not `present`.
      .filter(p => !!p.mesh && p.mesh.userVisible !== false && !p.mesh.attitudeAvailable && p.mesh.attitudeUnavailableReason != null)
      .map(p => ({ name: p.name, why: partWhy(p.mesh!.attitudeUnavailableReason) }));
  });
  const partWhy = (r: string | null | undefined) => r === 'pending' ? 'pointing is loading'
    : r === 'not-loaded' ? 'pointing for this time is not loaded'
    : r === 'failed' ? 'pointing failed to load'
    : r === 'coverage' ? 'no pointing data at this time'
    : 'pointing unavailable';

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

  // Body's altitude above the parent body's surface in two flavors:
  // - aboveTerrain: bounded-refresh readout at the body's sampled lat/lon on the parent's
  //   rendered terrain. Null if the parent has no terrain, or no tile yet
  //   has decoded CPU coverage for that lat/lon.
  // - aboveRef: distance from parent's center minus parent's reference
  //   radius (IAU mean). Always defined when a parent exists. Less useful
  //   visually (negative numbers below sea level) but a deterministic fallback.
  let bodyAltitudes = $derived.by((): { aboveTerrain: number | null; aboveRef: number | null; parentBmName: string | null } => {
    void vs.et;
    void vs.frameTick;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return { aboveTerrain: null, aboveRef: null, parentBmName: null };
    const bm = r.getBodyMesh(vs.selectedBodyName);
    if (!bm || !bm.body.parentName) return { aboveTerrain: null, aboveRef: null, parentBmName: null };
    const parentBm = r.getBodyMesh(bm.body.parentName);
    if (!parentBm) return { aboveTerrain: null, aboveRef: null, parentBmName: null };
    // The mesh keeps its last drawn position when state is missing, so
    // measuring it would report a height the body does not have now.
    const parentBmName = bm.body.parentName;
    const u = getUniverse();
    if (u && (!u.stateAvailability(vs.selectedBodyName, vs.et).position.available
      || !u.stateAvailability(parentBmName, vs.et).position.available)) {
      return { aboveTerrain: null, aboveRef: null, parentBmName };
    }
    const dist = bm.position.distanceTo(parentBm.position) / r.scaleFactor;
    // Compute the subpoint latitude on the parent body so radii (sphere or
    // oblate) work correctly for both readouts.
    const toBody = bm.position.clone().sub(parentBm.position);
    const invQ = parentBm.mesh.quaternion.clone().invert();
    const bf = toBody.clone().divideScalar(r.scaleFactor).applyQuaternion(invQ);
    const ecefX = bf.x, ecefY = -bf.z, ecefZ = bf.y;
    const rr = Math.sqrt(ecefX * ecefX + ecefY * ecefY + ecefZ * ecefZ);
    // The radial latitude is retained only for the reference-ellipsoid
    // intersection fallback. Terrain tiles are indexed by geodetic latitude.
    const radialLatDeg = rr > 1e-10
      ? Math.asin(Math.max(-1, Math.min(1, ecefZ / rr))) * (180 / Math.PI)
      : 0;
    const bodyFixedPoint = { xKm: ecefX, yKm: ecefY, zKm: ecefZ };
    const terrainPosition = parentBm.terrainBodyFixedToGeodetic(bodyFixedPoint);
    const refRadius = parentBm.surfaceRadiusAtLat(radialLatDeg);
    const aboveRef = dist - refRadius;

    let aboveTerrain: number | null = null;
    if (parentBm.hasTerrain && rr > 1e-10 && terrainPosition?.heightKm != null) {
      // Keyed by the selected body: two bodies over the same parent never
      // share a held or in-flight reading.
      aboveTerrain = parentTerrain.altitude(parentBm, { ...terrainPosition, heightKm: terrainPosition.heightKm }, undefined, bm);
    }
    return { aboveTerrain, aboveRef, parentBmName };
  });

  let selectedStateAvailability = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    // A streamed pool's residency moves without the SPK set changing (a CK-only
    // commit, a failed fetch): a paused inspector re-reads on those too.
    void vs.kernelBufferRevision;
    const u = getUniverse();
    const name = vs.selectedBodyName;
    return name && u?.getBody(name) ? u.stateAvailability(name, vs.et) : null;
  });

  // Compute live state vector
  let stateInfo = $derived.by(() => {
    if (!selectedStateAvailability?.position.available) return null;
    const r = getRenderer();
    if (!r || !vs.selectedBodyName) return null;
    const bm = r.getBodyMesh(vs.selectedBodyName);
    if (!bm) return null;
    const state = bm.body.stateAt(vs.et);
    if (!state) return null;
    const [x, y, z] = state.position;
    const [vx, vy, vz] = state.velocity;
    // No state at this epoch: say nothing rather than NaN km.
    if (![x, y, z, vx, vy, vz].every(Number.isFinite)) return null;
    const range = Math.sqrt(x * x + y * y + z * z);
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    return { range, speed };
  });

  /**
   * Position and attitude availability for bodies whose state can be missing
   * (host mission-state sources, #43's structured reasons): the same answer
   * the scene draws from, so the panel says why the model or marker is absent.
   */
  // One compact line per missing state product (#43), details collapsed;
  // nothing while state is healthy.
  let notices = $derived(stateNotices(selectedStateAvailability, renderedAttitudeFault, (et) => etToUtcString(et)));
  // A quiet line only for a healthy answer that carries a real distinction,
  // and never beside a fault shown for the same product.
  let stateProvenance = $derived(provenanceNotes(selectedStateAvailability, renderedAttitudeFault));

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

  function formatDist(km: number | null): string {
    if (km == null) return '--';
    if (km < 1) return `${(km * 1000).toFixed(0)} m`;
    if (km < 1000) return `${km.toFixed(1)} km`;
    if (km < 1e6) return `${(km / 1000).toFixed(1)}K km`;
    if (km < 1e9) return `${(km / 1e6).toFixed(2)}M km`;
    return `${(km / 1.496e8).toFixed(3)} AU`;
  }

  function formatSpeed(kms: number): string {
    if (kms < 1) return `${(kms * 1000).toFixed(1)} m/s`;
    return `${kms.toFixed(2)} km/s`;
  }

  function flyTo() {
    if (vs.selectedBodyName) flyToBody(vs.selectedBodyName);
  }

  function classificationLabel(classification: string): string {
    if (classification === 'dwarfplanet') return 'Dwarf planet';
    return classification.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());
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

{#if vs.bodyInfoOpen}
  <InstrumentPanel key="info" title={observationTitle ?? vs.selectedBodyName ?? "Body Info"} width={observationTitle ? 380 : 320} onClose={closeBodyInfo}>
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
    {#if bodyEntry?.classification}
      <div class="body-kind">{classificationLabel(bodyEntry.classification)}</div>
    {/if}
    {#if terrainFrameStatus?.kind === 'unavailable'}
      <p class="text-xs text-text-muted mb-2">Terrain unavailable: {terrainFrameStatus.reason}</p>
    {/if}
    {#if notices.length || stateProvenance.length}
      <div class="state-status" data-state-status>
        {#each notices as n (n.channel)}
          {@const Icon = n.tone === 'loading' ? Loader2 : n.tone === 'failed' ? CircleAlert : TriangleAlert}
          {#if n.details.length}
            <details class="state-notice" data-state-notice={n.channel} data-availability={n.reason} data-tone={n.tone}>
              <summary class="state-notice-summary">
                <Icon size={13} class="state-notice-icon {n.tone === 'loading' ? 'animate-spin' : ''}" aria-hidden="true" />
                <span class="state-notice-title">{n.title}</span>
                {#if n.headline}<span class="state-notice-why">{n.headline}</span>{/if}
                <ChevronRight size={12} class="state-notice-chevron" aria-hidden="true" />
              </summary>
              <dl class="state-notice-details">
                {#each n.details as d (d.label)}
                  <div class={d.stack ? 'state-notice-stacked' : 'ui-data-row'} data-fault-detail={d.label}>
                    <dt class="ui-label">{d.label}</dt>
                    <dd class={d.mono ? 'ui-readout' : 'ui-helper text-text-secondary'}>{d.value}</dd>
                  </div>
                {/each}
              </dl>
            </details>
          {:else}
            <div class="state-notice" data-state-notice={n.channel} data-availability={n.reason} data-tone={n.tone}>
              <div class="state-notice-summary">
                <Icon size={13} class="state-notice-icon {n.tone === 'loading' ? 'animate-spin' : ''}" aria-hidden="true" />
                <span class="state-notice-title">{n.title}</span>
                {#if n.headline}<span class="state-notice-why">{n.headline}</span>{/if}
              </div>
            </div>
          {/if}
        {/each}
        {#each stateProvenance as { label, note } (label)}
          <div class="ui-data-row" data-state-provenance={label} data-availability="available"><span class="ui-label">{label}</span><span class="ui-body">{note}</span></div>
        {/each}
      </div>
    {/if}
    {#if hiddenParts.length}
      <div class="state-status" data-hidden-parts>
        {#each hiddenParts as p (p.name)}
          <div class="ui-data-row" data-hidden-part={p.name}><span class="ui-label">{p.name}</span><span class="ui-body">Not shown: {p.why}</span></div>
        {/each}
      </div>
    {/if}
    {#if surfaceProvenance}
      <p class="text-xs text-text-muted mb-2">Absolute positions · {surfaceProvenance.provenance.frame} · km{surfaceProvenance.provenance.purpose === 'synthetic-demo' ? ' · Synthetic demo' : ''}</p>
      {#each surfaceProvenance.messages as message}
        <p class="text-xs text-text-muted mb-2">{message}</p>
      {/each}
    {/if}
    {#if description && !vs.selectedObservation}
      <p class="text-xs text-text-muted mb-3">{description}</p>
    {/if}
    {#if arcDescription}
      <div class="ui-data-row"><span class="ui-label">Trajectory source</span><span class="ui-readout">{arcDescription}</span></div>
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
    <!-- CAMERA: camera-relative -->
    <div class="ui-section-label mb-1">Camera</div>
    <div class="flex flex-col gap-0.5">
      <div class="ui-data-row">
        <span class="ui-label">Range</span>
        <span class="ui-readout">{formatDist(distance)}</span>
      </div>
      {#if altitude != null}
        <div class="ui-data-row">
          <span class="ui-label" title={altitude.sampled ? 'Height above the sampled terrain at the camera subpoint' : 'Height relative to the reference figure. Negative values place the camera inside that figure.'}>
            {altitude.sampled ? 'Camera alt terrain' : 'Camera alt ref'}
          </span>
          <span class="ui-readout">{formatDist(altitude.value)}</span>
        </div>
      {/if}
    </div>

    <!-- BODY: this body's height above its parent's surface (terrain primary, ref fallback) -->
    {#if bodyAltitudes.aboveTerrain != null || bodyAltitudes.aboveRef != null}
      <div class="ui-section-label mt-2 mb-1 pt-2 border-t border-border">Body</div>
      <div class="flex flex-col gap-0.5">
        {#if bodyAltitudes.aboveTerrain != null}
          <div class="ui-data-row">
            <span class="ui-label">Above {bodyAltitudes.parentBmName} terrain</span>
            <span class="ui-readout">{formatDist(bodyAltitudes.aboveTerrain)}</span>
          </div>
        {:else if bodyAltitudes.aboveRef != null}
          <div class="ui-data-row">
            <span class="ui-label">Above {bodyAltitudes.parentBmName} ref</span>
            <span class="ui-readout">{formatDist(bodyAltitudes.aboveRef)}</span>
          </div>
        {/if}
      </div>
    {/if}

    <!-- ORBIT: this body's motion relative to its parent -->
    {#if stateInfo && bodyAltitudes.parentBmName}
      <div class="ui-section-label mt-2 mb-1 pt-2 border-t border-border">Orbit</div>
      <div class="flex flex-col gap-0.5">
        <div class="ui-data-row">
          <span class="ui-label">{bodyAltitudes.parentBmName} distance</span>
          <span class="ui-readout">{formatDist(stateInfo.range)}</span>
        </div>
        <div class="ui-data-row">
          <span class="ui-label">Speed</span>
          <span class="ui-readout">{formatSpeed(stateInfo.speed)}</span>
        </div>
      </div>
    {/if}

    {#if speAngle != null}
      <div class="ui-data-row mt-2 pt-2 border-t border-border">
        <span class="ui-label">SPE angle</span>
        <span class="ui-readout {speAngle < 5 ? 'text-warning' : 'text-text-primary'}">{speAngle.toFixed(1)}&deg;</span>
      </div>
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
    {#each pluginSections as section (section.id)}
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
  /* A missing state product: one compact, exceptional notice (#43). */
  .state-status {
    display: flex;
    flex-direction: column;
    gap: var(--space-ui-1);
    margin: 0 0 var(--space-ui-4);
  }
  .state-notice {
    --notice-tone: var(--color-warning);
    border: 1px solid color-mix(in srgb, var(--notice-tone) 35%, transparent);
    background: color-mix(in srgb, var(--notice-tone) 8%, transparent);
    border-radius: var(--radius-control);
  }
  .state-notice[data-tone='failed'] { --notice-tone: var(--color-error); }
  /* Data on its way: quieter, no fill. */
  .state-notice[data-tone='loading'] {
    border-color: var(--color-border-default);
    background: transparent;
  }
  .state-notice-summary {
    display: flex;
    align-items: center;
    gap: var(--space-ui-2);
    width: 100%;
    padding: var(--space-ui-1) var(--space-ui-2);
    font-family: var(--font-sans);
    font-size: var(--text-interface);
    line-height: var(--leading-interface);
    color: var(--color-text-primary);
  }
  details.state-notice > summary {
    list-style: none;
    cursor: pointer;
  }
  details.state-notice > summary::-webkit-details-marker { display: none; }
  details.state-notice > summary:focus-visible {
    outline: none;
    box-shadow: var(--focus-chrome);
    border-radius: var(--radius-control);
  }
  .state-notice :global(.state-notice-icon) { flex: none; color: var(--notice-tone); }
  .state-notice[data-tone='loading'] :global(.state-notice-icon) { color: var(--color-text-muted); }
  .state-notice[data-tone='loading'] .state-notice-title { color: var(--color-text-secondary); }
  .state-notice-title { min-width: 0; }
  .state-notice-why {
    min-width: 0;
    color: var(--color-text-muted);
    overflow-wrap: anywhere;
  }
  .state-notice :global(.state-notice-chevron) {
    flex: none;
    margin-left: auto;
    color: var(--color-text-muted);
    transition: transform 120ms ease;
  }
  .state-notice[open] :global(.state-notice-chevron) { transform: rotate(90deg); }
  .state-notice-details {
    margin: 0;
    padding: 0 var(--space-ui-2) var(--space-ui-2) calc(var(--space-ui-2) + 13px + var(--space-ui-2));
  }
  .state-notice-details dt, .state-notice-details dd { margin: 0; }
  .state-notice-details dd { overflow-wrap: anywhere; min-width: 0; }
  .state-notice-details .ui-data-row dd { text-align: right; }
  .state-notice-stacked {
    display: flex;
    flex-direction: column;
    padding: 2px 0;
  }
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
