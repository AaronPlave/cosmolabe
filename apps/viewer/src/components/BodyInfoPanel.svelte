<script lang="ts">
  import { vs, selectBody, getRenderer, flyToBody } from '../lib/viewer-state.svelte';
  import { getUniverse } from '../lib/loader';
  import type { InfoRow } from '@cosmolabe/three';
  import type { StateAvailability } from '@cosmolabe/core';
  import { Navigation } from 'lucide-svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import { bodyInspected } from '../lib/inspection.svelte';
  import SurfaceAppearanceControls from './SurfaceAppearanceControls.svelte';
  import ImageryLayersSection from './ImageryLayersSection.svelte';

  let bodyEntry = $derived(vs.bodies.find(b => b.name === vs.selectedBodyName));
  let description = $derived(vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName)?.body.description : undefined);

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

  // A sensor is an instrument on its host, not an orbiting body: it gets its
  // own section (host, pointing, mounting, FOV, slant range) instead of the
  // body/orbit rows, which describe its offset from the host and nothing else.
  let sensor = $derived.by(() => {
    void vs.frameTick;
    const name = vs.selectedBodyName;
    const body = name ? getRenderer()?.getBodyMesh(name)?.body : undefined;
    if (!name || body?.geometryType !== 'Sensor' || body.classification !== 'instrument') return null;
    return getRenderer()?.getSensorInspection(name) ?? null;
  });
  const ACTIVITY_TEXT = { acquiring: 'Acquiring', standby: 'Powered, not acquiring', off: 'Off', unknown: 'Unknown (no host state at this time)' } as const;
  const POINTING_TEXT = { spice: 'SPICE attitude (CK)', attitude: 'Host attitude × mounting', target: 'Aimed at target (no attitude)' } as const;
  const SURFACE_TEXT: Record<string, string> = { terrain: 'terrain', reference: 'reference shape', mesh: 'shape model' };
  const vec = (v: number[]) => `[${v.map((x) => +x.toFixed(3)).join(', ')}]`;

  // Compute live distance from camera (re-derives each frame via vs.et)
  let distance = $derived.by(() => {
    void vs.et; // trigger reactivity each frame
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
    const terrainSample = bm.sampleTerrainBodyFixed(bodyFixedPoint);
    const referenceAltitude = distance - bm.surfaceRadiusAtLat(radialLatDeg);
    const sampled = terrainSample != null && terrainPosition?.heightKm != null;
    return {
      // Both public heights use the terrain datum's normal coordinate. Adding
      // that height to a directional radius mixes geodetic and radial values.
      value: sampled
        ? terrainPosition!.heightKm! - terrainSample!.elevationKm
        : referenceAltitude,
      sampled,
    };
  });

  // Body's altitude above the parent body's surface in two flavors:
  // - aboveTerrain: sampled at the body's CURRENT lat/lon on the parent's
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
    if (parentBm.hasTerrain && rr > 1e-10) {
      const sample = parentBm.sampleTerrainBodyFixed(bodyFixedPoint);
      if (sample && terrainPosition?.heightKm != null) {
        aboveTerrain = terrainPosition.heightKm - sample.elevationKm;
      }
    }
    return { aboveTerrain, aboveRef, parentBmName: bm.body.parentName };
  });

  // Compute live state vector
  let stateInfo = $derived.by(() => {
    void vs.et;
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
  let stateStatus = $derived.by(() => {
    void vs.et;
    const u = getUniverse();
    const name = vs.selectedBodyName;
    const body = name ? u?.getBody(name) : undefined;
    if (!u || !name || !body) return null;
    const s = u.stateAvailability(name, vs.et);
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
    void vs.et;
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
    void vs.et;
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

{#if vs.selectedBodyName && bodyInspected(vs.selectedBodyName)}
  <InstrumentPanel key="info" title={vs.selectedBodyName} width={320} onClose={() => selectBody(null)}>
    {#snippet actions()}
      <button
        class="flex h-7 w-7 items-center justify-center rounded text-text-muted transition-colors hover:text-text-primary"
        onclick={flyTo}
        title="Fly to"
        aria-label="Fly to {vs.selectedBodyName}"
      >
        <Navigation size={13} />
      </button>
    {/snippet}

    {#if bodyEntry?.classification}
      <div class="body-kind">{classificationLabel(bodyEntry.classification)}</div>
    {/if}
    {#if terrainFrameStatus?.kind === 'unavailable'}
      <p class="text-xs text-text-muted mb-2">Terrain unavailable: {terrainFrameStatus.reason}</p>
    {/if}
    {#if surfaceProvenance}
      <p class="text-xs text-text-muted mb-2">Absolute positions · {surfaceProvenance.provenance.frame} · km{surfaceProvenance.provenance.purpose === 'synthetic-demo' ? ' · Synthetic demo' : ''}</p>
      {#each surfaceProvenance.messages as message}
        <p class="text-xs text-text-muted mb-2">{message}</p>
      {/each}
    {/if}
    {#if description}
      <p class="text-xs text-text-muted mb-3">{description}</p>
    {/if}

    <!-- CAMERA: camera-relative -->
    <div class="ui-section-label mb-1">Camera</div>
    <div class="flex flex-col gap-0.5">
      <div class="ui-data-row">
        <span class="ui-label">Range</span>
        <span class="ui-readout">{formatDist(distance)}</span>
      </div>
      {#if altitude != null}
        <div class="ui-data-row">
          <span class="ui-label">{altitude.sampled ? 'Camera alt terrain' : 'Camera alt ref'}</span>
          <span class="ui-readout">{formatDist(altitude.value)}</span>
        </div>
      {/if}
    </div>

    {#if sensor}
      <div class="ui-section-label mt-2 mb-1 pt-2 border-t border-border">Instrument</div>
      <div class="flex flex-col gap-0.5" data-sensor-inspection>
        <div class="ui-data-row"><span class="ui-label">Host</span><span class="ui-readout">{sensor.host ?? '—'}</span></div>
        {#if sensor.activity}
          <div class="ui-data-row" data-sensor-activity={sensor.activity}>
            <span class="ui-label">Activity (host)</span>
            <span class="ui-readout {sensor.activity === 'unknown' ? 'text-warning' : ''}" title="Reported by the host's simulation. The FOV is drawn while acquiring, while inspected, or with Show FOV.">
              {ACTIVITY_TEXT[sensor.activity]}{sensor.drawn && sensor.activity !== 'acquiring' ? ' · FOV shown for inspection' : ''}
            </span>
          </div>
        {/if}
        <div class="ui-data-row" data-pointing={sensor.pointing ?? 'none'}>
          <span class="ui-label">Pointing</span>
          <span class="ui-readout {sensor.pointing === 'spice' || sensor.pointing === 'attitude' ? '' : 'text-warning'}" title={sensor.pointingUnavailable ?? undefined}>
            {sensor.pointing ? POINTING_TEXT[sensor.pointing] : sensor.pointingUnavailable ? 'Unavailable' : 'Not drawn'}
          </span>
        </div>
        {#if sensor.hostAttitudeAvailable != null}
          <div class="ui-data-row"><span class="ui-label">Host attitude now</span><span class="ui-readout {sensor.hostAttitudeAvailable ? '' : 'text-warning'}">{sensor.hostAttitudeAvailable ? 'Available' : 'None at this time'}</span></div>
        {/if}
        <div class="ui-data-row">
          <span class="ui-label">Mounting</span>
          <span class="ui-readout {sensor.mountingError ? 'text-warning' : ''}" title={sensor.mountingError ?? undefined}>
            {sensor.mounting ? `boresight ${vec(sensor.mounting.boresight)} · up ${vec(sensor.mounting.up)}` : sensor.mountingError ? 'Invalid' : 'None declared'}
          </span>
        </div>
        <div class="ui-data-row"><span class="ui-label">FOV</span><span class="ui-readout">{sensor.fovFromKernel ? 'From instrument kernel' : `${sensor.fovDeg[0].toFixed(1)}° × ${sensor.fovDeg[1].toFixed(1)}°`}</span></div>
        <div class="ui-data-row"><span class="ui-label">Slant range</span><span class="ui-readout">{sensor.slantRangeKm != null ? formatDist(sensor.slantRangeKm) : '—'}</span></div>
        <div class="ui-data-row" data-surface={sensor.surface?.source ?? 'none'}>
          <span class="ui-label">Boresight meets</span>
          <span class="ui-readout {sensor.surface && (sensor.surface.source !== 'terrain' || sensor.surface.coarse || sensor.surface.fallback) ? 'text-warning' : ''}">
            {#if sensor.surface}
              {sensor.surface.body} {SURFACE_TEXT[sensor.surface.source] ?? sensor.surface.source}{sensor.surface.fallback ? ' (terrain not loaded: fallback)' : sensor.surface.coarse ? ' (coarse terrain)' : ''}
            {:else}
              {sensor.clipped ? 'No surface within range' : 'Not evaluated'}
            {/if}
          </span>
        </div>
      </div>
    {/if}

    <!-- BODY: this body's height above its parent's surface (terrain primary, ref fallback) -->
    {#if !sensor && (bodyAltitudes.aboveTerrain != null || bodyAltitudes.aboveRef != null)}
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

    {#if stateStatus}
      <div class="ui-section-label mt-2 mb-1 pt-2 border-t border-border">State</div>
      <div class="flex flex-col gap-0.5" data-state-status>
        {#each [['Position', stateStatus.position], ['Attitude', stateStatus.attitude]] as const as [label, a] (label)}
          {#if a}
            <div class="ui-data-row" data-availability={a.available ? 'available' : a.reason ?? 'unavailable'}>
              <span class="ui-label">{label}</span>
              <span class="ui-readout {a.available ? '' : 'text-warning'}" title={a.sourceId ? `Source ${a.sourceId}` : undefined}>{availabilityText(a)}</span>
            </div>
          {/if}
        {/each}
      </div>
    {/if}

    <!-- ORBIT: this body's motion relative to its parent -->
    {#if !sensor && stateInfo && bodyAltitudes.parentBmName}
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

    {#if !sensor && speAngle != null}
      <div class="ui-data-row mt-2 pt-2 border-t border-border">
        <span class="ui-label">SPE angle</span>
        <span class="ui-readout {speAngle < 5 ? 'text-warning' : 'text-text-primary'}">{speAngle.toFixed(1)}&deg;</span>
      </div>
    {/if}

    <ImageryLayersSection />

    <!-- Plugin-contributed info sections -->
    {#key vs.selectedBodyName}
      <SurfaceAppearanceControls bodyName={vs.selectedBodyName} />
    {/key}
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
  </InstrumentPanel>
{/if}

<style>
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
