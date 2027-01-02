<script lang="ts">
  import { vs, closeBodyInfo, getRenderer, flyToBody, comparisonExposure, compareObservationExposure, etToUtcString } from '../lib/viewer-state.svelte';
  import { stateNotices, provenanceNotes } from '../lib/state-fault';
  import { getUniverse } from '../lib/loader';
  import { ReadoutTerrain, type InfoRow } from '@cosmolabe/three';
  import * as THREE from 'three';
  import { CompositeTrajectory, type StateAvailability } from '@cosmolabe/core';
  import { formatKm } from '../lib/event-query';
  import { stateSources, type ChannelSource } from '../lib/state-sources';
  import { buildInspector, classificationLabel, inspectorMotionFacts, isNaturalBody, surfaceState, windowMotion, type CameraHeightFact, type InspectorContext, type Readout, type ReferenceChoice } from '../lib/body-inspector';
  import { ShapeClearance, clearanceSurface, clearanceWithoutPosition, terrainClearance, type ClearanceReading } from '../lib/surface-clearance';
  import CollapsibleSection from './shell/CollapsibleSection.svelte';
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

  // Clearance to the reference body's physical surface, from the same
  // body-fixed position as every other readout: tiled terrain through the
  // shared bounded readout, a shape model through its own resident or
  // streamed queries. Re-read when an asynchronous shape query lands.
  let shapeSettled = $state(0);
  /** A lead label longer than this (about what fits half of a phone-width panel) takes the full width rather than wrapping beside its neighbour. */
  const LEAD_LABEL_CHARS = 18;
  const shapeClearance = new ShapeClearance(() => shapeSettled++);
  // The camera's own height above a shape model, kept apart from the subject's.
  const cameraShape = new ShapeClearance(() => shapeSettled++);
  $effect(() => () => { shapeClearance.dispose(); cameraShape.dispose(); });

  // The camera's height above a named surface: the selected natural body
  // itself, or the body the inspector measures the selected object against.
  // A spacecraft's own geometry is not a surface to be above, so with no
  // such body the metric is omitted rather than repeating camera distance.
  // Uses the body's IAU oblate radius — `displayRadius` is the equatorial
  // value, and would give wildly wrong altitudes near the poles of a
  // flattened body (Mars: ~20 km gap, Earth: ~21 km gap).
  const cameraSurfaceBody = $derived.by((): string | null => {
    const name = vs.selectedBodyName;
    if (!name) return null;
    if (isNaturalBody(bodyEntry?.classification)) return name;
    return motionFacts?.reference?.name ?? null;
  });
  let altitude = $derived.by((): CameraHeightFact | null => {
    void vs.et;
    void vs.frameTick;
    const r = getRenderer();
    const surfaceBody = cameraSurfaceBody;
    if (!r || !surfaceBody) return null;
    const bm = r.getBodyMesh(surfaceBody);
    if (!bm || !bm.present) return null;
    const distance = r.camera.position.distanceTo(bm.position) / r.scaleFactor;
    const surface = clearanceSurface(bm);
    // A shape model (an asteroid): the height above the shape itself, radially,
    // from the same camera-independent product as the subject's clearance.
    // Its body-fixed frame is the body's own orientation with no axis swap, as
    // the renderer's own shape picking uses (the terrain convention swaps Y
    // and Z, and applied to a shape model it points at the wrong surface).
    // The render proxy's radius is never a physical datum.
    if (surface === 'shape') {
      void shapeSettled;
      const p = r.camera.position.clone().sub(bm.position).divideScalar(r.scaleFactor)
        .applyQuaternion(bm.bodyToWorldQuaternion(new THREE.Quaternion()).invert());
      if (p.lengthSq() === 0) return null;
      const c = cameraShape.read(bm, [p.x, p.y, p.z], 'camera');
      return { valueKm: c.valueKm, surface: 'shape', status: c.status, bodyName: surfaceBody, ageMs: c.ageMs, reason: c.reason, delayed: c.delayed };
    }
    // Convert camera position into the body's body-fixed frame (terrain convention).
    const toCam = r.camera.position.clone().sub(bm.position);
    const bf = toCam.divideScalar(r.scaleFactor).applyQuaternion(bm.mesh.quaternion.clone().invert());
    const len = bf.length();
    if (len < 1e-10) return null;
    const bodyFixedPoint = { xKm: bf.x, yKm: -bf.z, zKm: bf.y };
    // Tiled terrain: always the terrain, never the reference figure in its
    // place. The camera moves without the clock, so its readings carry no
    // epoch; while it moves, the latest completed reading nearby is shown, and
    // without one the row says it is sampling, with the metric unchanged.
    if (surface === 'terrain') {
      const terrainPosition = bm.terrainBodyFixedToGeodetic(bodyFixedPoint);
      if (terrainPosition?.heightKm == null) return { valueKm: null, surface: 'terrain', status: 'unavailable', bodyName: surfaceBody, reason: 'terrain cannot be queried here' };
      const t = cameraTerrain.read(bm, { ...terrainPosition, heightKm: terrainPosition.heightKm }, undefined, 'camera');
      return { valueKm: t.altitudeKm, surface: 'terrain', status: t.status, bodyName: surfaceBody, ageMs: t.ageMs, delayed: t.delayed,
        reason: t.status === 'uncovered' ? 'no terrain data here' : undefined };
    }
    // Otherwise above the body's catalog radii (its ellipsoid or sphere); a
    // body with none has no physical reference figure, so no height. This
    // latitude is intentionally planetocentric: surfaceRadiusAtLat()
    // intersects the ellipsoid along the camera's radial direction.
    if (!bm.body.radii) return null;
    const radialLatDeg = Math.asin(Math.max(-1, Math.min(1, bf.y / len))) * (180 / Math.PI);
    return { valueKm: distance - bm.surfaceRadiusAtLat(radialLatDeg), surface: 'reference', status: 'current', bodyName: surfaceBody };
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

  /**
   * Universe-derived facts for the inspector (#349): ground-relative motion in
   * the active parent's body-fixed frame, inertial motion about its centre,
   * the osculating conic and heliocentric geometry, all from `Universe.stateIn`
   * so they agree with host reads, measurements and the Event Finder.
   */
  // The reference last shown for the selected object: kept while the
  // positions needed to decide it are missing, so readouts do not switch
  // coordinate systems as data arrives.
  let shownReference: { name: string; reference: ReferenceChoice } | undefined;
  const motionFacts = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    void vs.kernelBufferRevision;
    // Host activity replacement or removal at a paused time re-reads the state.
    void vs.activities;
    const et = vs.et, name = vs.selectedBodyName, u = getUniverse(), r = getRenderer();
    if (!name || !u || !r) return null;
    const facts = inspectorMotionFacts(u, name, et, {
      positionAvailable: !!selectedStateAvailability?.position.available,
      referenceSurface: (reference) => {
        const mesh = r.getBodyMesh(reference);
        return mesh ? { datum: mesh.terrainDatum ?? undefined, frame: mesh.bodyFixedFrame } : undefined;
      },
      previousReference: shownReference?.name === name ? shownReference.reference : undefined,
    });
    const ref = facts?.reference;
    if (ref?.basis) shownReference = { name, reference: { name: ref.name, basis: ref.basis } };
    return facts;
  });

  const clearance = $derived.by((): ClearanceReading => {
    void vs.frameTick;
    void shapeSettled;
    const f = motionFacts, r = getRenderer();
    const ref = f?.reference?.name;
    const mesh = ref ? r?.getBodyMesh(ref) : undefined;
    // The surface kind comes from the reference body, not from whether the
    // subject's position is known: during a gap the metric stays, with why.
    const surface = clearanceSurface(mesh);
    if (!f?.bodyFixed || surface === 'none') return clearanceWithoutPosition(mesh, f?.positionAvailable === false ? 'No position now' : 'Position not resolved here');
    if (surface === 'shape') return shapeClearance.read(mesh!, f.bodyFixed.position, f.name);
    // Keyed by the selected body: two bodies over the same parent never share a reading.
    return terrainClearance(parentTerrain, mesh!, f.bodyFixed.position, f.name, { et: vs.et, rate: vs.playing ? vs.rate : 0 });
  });

  // Operational state is a function of time, activities and motion only:
  // a camera move or terrain refinement at a fixed time cannot change it.
  const operational = $derived.by(() => {
    const f = motionFacts;
    if (!f?.surfaceAsset) return null;
    return surfaceState(f.activities, vs.et, f.windowSamples ? windowMotion(f.windowSamples) : 'unknown', f.surfaceAsset, f.positionAvailable, f.parked);
  });

  // The context last shown for this object: the latch that stops layout flips.
  let shownContext: { name: string; context: InspectorContext } | undefined;
  const inspector = $derived.by(() => {
    const f = motionFacts;
    if (!f) return null;
    const model = buildInspector({
      ...f,
      // While the clock runs the subject moves, and each reading trails it.
      clearance,
      surfaceState: operational?.state,
      stateBasis: operational?.basis,
      stateEvidence: operational?.evidence,
      speAngleDeg: speAngle,
      camera: { rangeKm: distance, height: altitude },
      // The selected body's own radius is a nominal reference when a shape model carries its real figure.
      ownShapeModel: clearanceSurface(vs.selectedBodyName ? getRenderer()?.getBodyMesh(vs.selectedBodyName) : undefined) === 'shape',
      utc: (et) => etToUtcString(et),
    }, shownContext?.name === f.name ? shownContext.context : undefined);
    shownContext = { name: f.name, context: model.context };
    return model;
  });
  // The lead keeps a line for qualifiers only where one can come and go (a
  // surface reading's delay or reason), so plain lead pairs carry no blank line.
  const reserveLeadQualifier = $derived(!!inspector?.primary.some(r => r.qualifier != null || r.id === 'clearance'));

  // The stock orbital-elements rows are replaced by the inspector's own, which
  // name their centre, frame and epoch.
  const otherPluginSections = $derived(pluginSections.filter(section => section.id !== 'orbital-elements'));

  /**
   * Where the selected object's state comes from, per channel (#349, #43):
   * classification and authority apart from availability, the product and
   * its version when the source states them, and an explicit unknown.
   */
  function sourceRows(a: StateAvailability | undefined, missing: string, model: ChannelSource | null): { value: string; detail: string | null; title: string | null } {
    if (!a) return { value: model?.kind ?? missing, detail: null, title: null };
    if (!a.available) return { value: 'Unavailable now', detail: null, title: null };
    // What the source states (classification, product, version), else the
    // model actually evaluated and its covering kernels; never a description.
    const kind = a.classification === 'planned' ? 'Predicted' : a.classification === 'synthetic' ? 'Simulated'
      : a.classification ? a.classification[0].toUpperCase() + a.classification.slice(1) : null;
    const product = a.provenance?.source ?? a.sourceId ?? null;
    const files = model?.files ?? [];
    const filesLine = files.length ? (files.length === 1 ? shortId(files[0]!) : `${shortId(files[0]!)} and ${files.length - 1} more`) : null;
    const detail = [kind && model ? model.kind : null, product ? shortId(product) : filesLine, a.provenance?.version ? `version ${a.provenance.version}` : null,
      a.authority === 'exploratory' ? 'exploratory data' : a.authority === 'host' ? 'supplied by the host' : null].filter(Boolean).join(' · ') || null;
    const value = kind ?? model?.kind ?? (detail ? 'Kind not stated' : 'Source not stated');
    return { value, detail, title: files.length ? files.join('\n') : null };
  }
  const selectedSources = $derived.by(() => {
    void vs.kernelRevision;
    void vs.kernelBufferRevision;
    void vs.missionStateRevision;
    const u = getUniverse();
    const name = vs.selectedBodyName;
    return u && name ? stateSources(u, name, vs.et) : null;
  });
  /** The coverage interval holding now, or where it ends and resumes around a gap, in UTC. */
  const positionCoverage = $derived.by((): { from: string | null; to: string | null; note: string | null } | null => {
    const a = selectedStateAvailability?.position, et = vs.et;
    const intervals = a?.coverage;
    if (!intervals?.length) return null;
    const here = intervals.find(c => c.start <= et && et <= c.end);
    if (here) return { from: etToUtcString(here.start), to: etToUtcString(here.end), note: intervals.length > 1 ? `Interval ${intervals.indexOf(here) + 1} of ${intervals.length}` : null };
    const before = intervals.filter(c => c.end < et).at(-1), after = intervals.find(c => c.start > et);
    return { from: after ? etToUtcString(after.start) : null, to: before ? etToUtcString(before.end) : null, note: 'Now is in a gap: data ended and resumes at these times' };
  });
  /**
   * A product id for people: a URL or path is shown by its file name, any
   * other id as written; long ones are shortened in the middle. The full id
   * is on demand (title).
   */
  function shortId(id: string): string {
    const pathLike = /^[a-z][a-z0-9+.-]*:\/\/|^[./~]|^[^\s()]+\/[^\s()]+$/i.test(id) && !/\s/.test(id);
    // A path keeps its last part; a named product drops a trailing note in brackets.
    const name = pathLike ? (id.split(/[?#]/)[0]!.replace(/\/+$/, '').split('/').pop() || id) : (id.replace(/\s*\([^()]*\)\s*$/, '') || id);
    return name.length > 32 ? `${name.slice(0, 14)}…${name.slice(-12)}` : name;
  }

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

<!-- A value that may wrap breaks only between its parts: latitude and
     longitude each stay whole with their hemisphere letter. -->
{#snippet readoutValue(r: Readout)}
  {#if r.value != null && r.id === 'lat-lon'}
    {#each r.value.split(', ') as part, i (i)}{#if i > 0}<wbr />{/if}<span class="value-part">{part}{i === 0 ? ',' : ''}</span>{/each}
  {:else}{r.value ?? '—'}{/if}
{/snippet}

{#snippet readoutRows(list: readonly Readout[])}
  {#each list as r (r.id)}
    <div class="ui-data-row" data-readout={r.id} data-readout-kind={r.height ? 'height' : undefined} data-status={r.status} data-reading={r.reading} data-wide={r.wide ? '' : undefined}>
      <span class="ui-label" title={r.help}>{r.label}</span>
      <span class="readout-value">
        <span class="ui-readout" data-readout-value>{@render readoutValue(r)}</span>
        {#if r.qualifier}<span class="readout-qualifier" title={r.qualifier}>{r.qualifier}</span>{/if}
      </span>
    </div>
  {/each}
{/snippet}

{#if vs.bodyInfoOpen}
  <!-- The name, and under it what the object is doing, in the shared header. -->
  <InstrumentPanel key="info" title={observationTitle ?? vs.selectedBodyName ?? "Body Info"} width={observationTitle ? 380 : 340} onClose={closeBodyInfo}
    subtitle={inspector && !vs.selectedObservation && vs.selectedBodyName && !vs.observationPhoto?.label ? inspector.subtitle : null}
    subtitleTitle={operational?.evidence ?? null} flush>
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

    <!-- Blocks pad themselves (the panel body is flush), so lead areas and
         section boundaries can run edge to edge. -->
    <div class="body-inspector" data-inspector>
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
    {#if !inspector || vs.selectedObservation}
      {#if bodyEntry?.classification}<div class="body-kind">{classificationLabel(bodyEntry.classification)}</div>{/if}
    {/if}
    {#if terrainFrameStatus?.kind === 'unavailable'}
      <p class="ui-helper mb-2">Terrain unavailable: {terrainFrameStatus.reason}</p>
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
        <!-- The lead measurements: a full-width area, labels above values. -->
        <section class="inspector-primary" aria-label="Key measurements">
          <div class="primary-grid">
            {#each model.primary as r (r.id)}
              <div class="primary-readout" class:wide={r.wide || r.label.length > LEAD_LABEL_CHARS} data-readout={r.id} data-readout-kind={r.height ? 'height' : undefined} data-status={r.status} data-reading={r.reading}>
                <span class="ui-label" title={r.help}>{r.label}</span>
                <span class="primary-value" data-readout-value>{@render readoutValue(r)}</span>
                {#if reserveLeadQualifier}<span class="primary-qualifier" title={r.qualifier}>{r.qualifier ?? '\u00a0'}</span>{/if}
              </div>
            {/each}
          </div>
          {#if model.heightReferenceAt === 'primary'}<p class="height-reference" data-height-reference>{model.heightReference}</p>{/if}
        </section>
      {/if}

      {#if model.motion.length}
        <section class="inspector-section" aria-labelledby="inspector-motion">
          <h3 id="inspector-motion" class="ui-section-label">Position &amp; motion</h3>
          {@render readoutRows(model.motion)}
          {#if model.apsisNote}<p class="section-note" data-apsis-note>{model.apsisNote}</p>{/if}
          {#if model.heightReferenceAt === 'motion'}<p class="section-note" data-height-reference>{model.heightReference}</p>{/if}
        </section>
      {/if}

      <section class="inspector-section inspector-view" aria-labelledby="inspector-view">
        <h3 id="inspector-view" class="ui-section-label">View</h3>
        {@render readoutRows(model.view)}
      </section>

      {#if model.elements.length || model.elementsSummary}
        <!-- What the elements are is in the summary's help, not a second heading. -->
        <CollapsibleSection data-inspector-details="elements" title={model.elementsSummary?.help}>
          {#snippet summary()}{model.elementsSummary?.title ?? 'Orbital elements'}{/snippet}
          <div class="inspector-details-body">
            {#if model.elementsSummary && !model.elements.length}<p class="detail-note">{model.elementsSummary.detail}</p>{/if}
            {@render readoutRows(model.elements)}
          </div>
        </CollapsibleSection>
      {/if}

      {@const position = sourceRows(selectedStateAvailability?.position, 'Unknown', selectedSources?.position ?? null)}
      {@const pointing = sourceRows(selectedStateAvailability?.attitude, 'No attitude model', selectedSources?.attitude ?? null)}
      <CollapsibleSection data-inspector-details="source">
        {#snippet summary()}Reference, source &amp; quality{/snippet}
        {#if model.reference.length}
          <!-- Reference measurements that need not lead: center distance, a nominal-sphere height. -->
          <div class="inspector-details-body reference-rows">{@render readoutRows(model.reference)}</div>
        {/if}
        <!-- Long product names and coverage read best stacked: label above value. -->
        <div class="inspector-details-body source-stack">
          <div class="ui-data-row" data-source="position"><span class="ui-label">Position data</span>
            <span class="readout-value"><span class="ui-readout">{position.value}</span>{#if position.detail}<span class="readout-qualifier" title={position.title}>{position.detail}</span>{/if}</span></div>
          <div class="ui-data-row" data-source="attitude"><span class="ui-label">Pointing data</span>
            <span class="readout-value"><span class="ui-readout">{pointing.value}</span>{#if pointing.detail}<span class="readout-qualifier" title={pointing.title}>{pointing.detail}</span>{/if}</span></div>
          {#if positionCoverage}
            {#if positionCoverage.from}<div class="ui-data-row" data-source="coverage-from"><span class="ui-label">{positionCoverage.to && positionCoverage.note?.startsWith('Now is in a gap') ? 'Resumes' : 'Covered from'}</span><span class="readout-value"><span class="ui-readout">{positionCoverage.from}</span></span></div>{/if}
            {#if positionCoverage.to}<div class="ui-data-row" data-source="coverage-to"><span class="ui-label">{positionCoverage.note?.startsWith('Now is in a gap') ? 'Ended' : 'Covered to'}</span><span class="readout-value"><span class="ui-readout">{positionCoverage.to}</span></span></div>{/if}
            {#if positionCoverage.note}<p class="ui-helper detail-note" data-source="coverage">{positionCoverage.note}</p>{/if}
          {/if}
          {#if motionFacts?.reference}
            {@const ref = motionFacts.reference}
            <div class="ui-data-row" data-source="reference"><span class="ui-label">Measured from</span>
              <span class="readout-value"><span class="ui-readout">{ref.name}</span>
                <span class="readout-qualifier">{ref.basis === 'inferred' ? 'Inferred' : 'Trajectory center'}{ref.held ? ' · kept while data is missing' : ''}</span></span></div>
            {#if ref.basis === 'inferred' && motionFacts.parentName}
              <p class="ui-helper detail-note">Inside {ref.name}'s Hill sphere, a two-body estimate, and named by this vehicle's activities. The trajectory itself is stated about {motionFacts.parentName}.</p>
            {/if}
          {/if}
          {#if motionFacts?.frame}
            <div class="ui-data-row"><span class="ui-label">Trajectory frame</span><span class="readout-value"><span class="ui-readout">{motionFacts.frame}</span></span></div>
          {/if}
          {#if operational}
            <div class="ui-data-row" data-source="operational-state"><span class="ui-label">Surface state</span>
              <span class="readout-value"><span class="ui-readout">{operational.basis === 'activity' ? 'From activity records' : operational.basis === 'inferred' ? 'Inferred' : operational.basis === 'motion' ? 'From motion only' : 'Unknown'}</span>
                <span class="readout-qualifier">{operational.evidence}</span></span></div>
          {/if}
          {#if clearance.sourceId}
            <div class="ui-data-row" data-source="surface"><span class="ui-label">{clearance.surface === 'shape' ? 'Shape model' : 'Terrain'}</span>
              <span class="readout-value"><span class="ui-readout" title={[clearance.sourceId, clearance.sourceVersion].filter(Boolean).join(' · ')}>{shortId(clearance.sourceId)}</span>
                <span class="readout-qualifier">{[clearance.convention === 'radial' ? 'clearance measured radially' : 'clearance along the datum normal',
                  clearance.uncertaintyKm != null ? (clearance.uncertaintyKm < 5e-5 ? '±<0.1 m model error' : `±${formatKm(clearance.uncertaintyKm)} model error`) : null].filter(Boolean).join(' · ')}</span></span></div>
          {/if}
          {#if surfaceProvenance}
            <div class="ui-data-row"><span class="ui-label">Supplied positions</span><span class="readout-value"><span class="ui-readout">{surfaceProvenance.provenance.frame} · km{surfaceProvenance.provenance.purpose === 'synthetic-demo' ? ' · synthetic demo' : ''}</span></span></div>
            {#each surfaceProvenance.messages.filter(m => m !== terrainFrameStatus?.reason) as message (message)}
              <p class="ui-helper detail-note">{message}</p>
            {/each}
          {/if}
          {#if description || arcDescription}
            <!-- The catalog's own words, kept apart from what is evaluated above. -->
            <CollapsibleSection class="catalog-notes" data-source="catalog-notes">
              {#snippet summary()}Catalog notes{/snippet}
              <div class="inspector-details-body">
                {#if arcDescription}<p class="detail-note" data-source="trajectory">{arcDescription}</p>{/if}
                {#if description}<p class="detail-note">{description}</p>{/if}
              </div>
            </CollapsibleSection>
          {/if}
        </div>
      </CollapsibleSection>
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
    </div>
  </InstrumentPanel>
{/if}

<style>
  /* Selected Body inspector (#349): the status phrase in the shared header,
   * a full-width lead area, then sections divided edge to edge. The panel
   * body is flush, so every block pads itself with the panel's own inset.
   * Shared tokens from app.css; the lead values are the only enlarged type. */
  .body-inspector { display: flex; flex-direction: column; container-type: inline-size; }
  /* Rows keep a clear gap between label and value; coordinates never wrap
   * mid-value, and in a narrow panel they move under their label instead. */
  .body-inspector :global(.ui-data-row) { column-gap: var(--space-ui-4); }
  .body-inspector :global(.ui-data-row[data-wide] .ui-readout) { white-space: nowrap; }
  @container (max-width: 300px) {
    .body-inspector :global(.ui-data-row[data-wide]) { flex-direction: column; align-items: stretch; gap: 1px; }
    .body-inspector :global(.ui-data-row[data-wide] .readout-value) { align-items: flex-start; text-align: left; }
    .primary-grid { grid-template-columns: 1fr; }
  }
  .body-inspector > :global(*) { padding-inline: var(--space-ui-4); }
  .body-inspector > :global(:first-child) { padding-top: var(--space-ui-3); }
  .body-inspector > :global(:last-child) { padding-bottom: var(--space-ui-3); }
  /* Edge-to-edge section boundaries, and the shared disclosures with them. */
  .body-inspector > :global(.collapsible-section.collapsible-section),
  .body-inspector > .inspector-section {
    margin: 0;
    padding-block: var(--space-ui-3);
    border-top: 1px solid var(--color-border-default);
  }
  /* Shared sections drawn with a top rule (surface appearance, plugin
   * sections) take the same boundary and spacing. */
  .body-inspector > :global(.border-t) {
    margin-top: 0;
    padding-block: var(--space-ui-3);
    border-color: var(--color-border-default);
  }
  .inspector-primary {
    padding-block: var(--space-ui-3) var(--space-ui-3);
    border-bottom: 1px solid var(--color-border-default);
    background: var(--color-surface-1);
  }
  .body-inspector > .inspector-primary:first-child { padding-top: var(--space-ui-3); }
  .inspector-primary + .inspector-section { border-top: 0; }
  .primary-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
    gap: var(--space-ui-3) var(--space-ui-4);
  }
  .primary-readout {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 2px;
  }
  /* Coordinates need the whole width; narrow panels never wrap them mid-value. */
  .primary-readout.wide { grid-column: 1 / -1; }
  .primary-readout .ui-label { color: var(--color-text-secondary); }
  .primary-value {
    color: var(--color-text-primary);
    font-family: var(--font-mono);
    font-size: 17px;
    font-variant-numeric: tabular-nums slashed-zero;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .primary-readout[data-status='unavailable'] .primary-value,
  .primary-readout[data-status='pending'] .primary-value { color: var(--color-text-muted); }
  /* Qualifiers carry meaning (a reference, an uncertainty, a reason): readable
   * size and contrast, on one line so a change in playback never resizes the
   * panel; the whole text is the tooltip. */
  .primary-qualifier,
  .readout-qualifier {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-secondary);
    font-family: var(--font-sans);
    font-size: var(--text-label);
    line-height: var(--leading-helper);
  }
  .primary-readout[data-status='pending'] .primary-qualifier { font-style: italic; }
  .height-reference,
  .section-note {
    margin: var(--space-ui-2) 0 0;
    color: var(--color-text-secondary);
    font-size: var(--text-label);
    line-height: var(--leading-helper);
  }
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
  }
  /* Section headings are the shared section label, exactly as the
   * collapsible sections' summaries; only spacing is set here. */
  .inspector-section h3.ui-section-label { margin: 0 0 var(--space-ui-2); }
  /* Rows: the shared data row, with room to pair each label with its value
   * when either wraps. No hover wash and no per-row borders. */
  .inspector-section :global(.ui-data-row),
  .inspector-details-body :global(.ui-data-row) {
    align-items: flex-start;
    padding-block: 3px;
  }
  .inspector-section :global(.ui-data-row .ui-label),
  .inspector-details-body :global(.ui-data-row .ui-label) { color: var(--color-text-secondary); }
  .inspector-section :global(.ui-readout),
  .inspector-details-body :global(.ui-readout) { font-size: var(--text-interface); overflow-wrap: anywhere; }
  .value-part { white-space: nowrap; }
  .value-part + .value-part { margin-inline-start: 0.35em; }
  .inspector-details-body {
    display: flex;
    flex-direction: column;
    padding: var(--space-ui-2) 0 var(--space-ui-1);
  }
  /* Source details stacked: label above value, for long product names. */
  .source-stack :global(.ui-data-row) { flex-direction: column; align-items: stretch; gap: 1px; padding-block: 4px; }
  .source-stack :global(.readout-value) { align-items: flex-start; text-align: left; }
  .reference-rows { padding-bottom: 0; }
  /* Explanatory notes read at the qualifiers' size and contrast. */
  .inspector-details-body .detail-note {
    margin: 0 0 var(--space-ui-2);
    color: var(--color-text-secondary);
    font-size: var(--text-helper);
    line-height: var(--leading-helper);
  }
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
