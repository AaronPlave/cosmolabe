/**
 * Footprints on the target surface for Cosmographia `"Observations"` items
 * (issue #28, Phase 2).
 *
 * The observation item is a body on its **target** (`center`, with body-fixed
 * trajectory and body frames), which is how its footprints pin to the surface:
 * everything here is drawn in the target's body-fixed frame and carried by the
 * target's orientation, so a footprint stays on the ground it was taken of as
 * the planet turns.
 *
 * `loadItem` spreads `item.geometry` into `Body.geometryData` verbatim, the
 * path SensorFrustum reads, and this parses it with core's
 * `observationFromCosmographia` — the same model an archive record or a sensor
 * `active` window becomes (the renderer draws those through
 * `createVisualForObservation`). Coverage decides what is drawn:
 *
 *  - `sensor` — computed: CSPICE intersects the IK field of view with the
 *    target's ellipsoid or DSK surface (`resolveSurfaceMethod`), at the instants `groupSampling`
 *    indexes from each group's `obsRate`. A group with `obsRate: 0` is a
 *    continuous swath: adjacent footprints are joined edge to edge, and a
 *    sample that could not be computed (no CK, off the body) is a gap in it.
 *    Each group advances a cursor under a shared per-frame budget (count and
 *    time), so a gap is tried once and stepped over, and a long window is
 *    never enumerated. Geometry has a budget too (`MAX_FILL_VERTICES`,
 *    `MAX_LINE_VERTICES`): fills are subdivided only as far as the surface
 *    needs, a swath is filled by its strips with fans only at run ends, and a
 *    swath still over budget is drawn at a stride. The leading edge between
 *    grid samples is its own small mesh, cached by ET, so a paused clock does
 *    no work and a moving one rebuilds only that.
 *  - `footprint` — given (ODE): the archive's lon/lat polygons, holes kept,
 *    on the target's reference ellipsoid.
 *  - `disk` — given (OPUS): a marker at the archive's sub-observer point.
 *
 * Contextual by default: an observation is drawn while the clock is inside one
 * of its groups (`observationActiveAt` — not the gaps between disjoint groups),
 * showing everything it has taken so far, and hidden otherwise unless focused
 * (`setFocus`, the selection) or `setShowAll` is on. A catalog item that
 * declares its own `startTime`/`endTime` is the one explicit exception: it is
 * shown through that window, gaps included — how a campaign of instantaneous
 * frames (the Cassini demo) stays visible between frames.
 *
 * `fillInObservations` is filled *or* outlined, as in Cosmographia. Not yet
 * honoured: `showResWithColor` (needs per-footprint resolution colouring) and
 * `shadowVolumeScaleFactor` (Cosmographia's occlusion volume).
 */

import * as THREE from 'three';
import {
  bodyFixedFrameName,
  catalogTimeParser,
  footprintStepsFromFov,
  footprintGeometryProviderOf,
  groupSampling,
  lonLatToBodyFixed,
  observationActiveAt,
  observationFromCosmographia,
  resolveSurfaceMethod,
  SpiceTrajectory,
  type Body,
  type Footprint,
  type FootprintGeometryProvider,
  type GroupSampling,
  type LonLat,
  type Observation,
  type ObservationGroup,
  type Vec3,
} from '@cosmolabe/core';
import type { BodyVisualizer } from './BodyVisualizer.js';
import type { RendererContext } from './RendererContext.js';

/** Most new footprints computed per frame, across every observation, so a long
 *  swath fills in over a few frames instead of stalling one... */
const FOOTPRINTS_PER_FRAME = 24;
/** ...and at most this much wall-clock time per frame spent computing them,
 *  whichever comes first (a footprint is dozens of CSPICE calls). */
const FOOTPRINT_MS_PER_FRAME = 4;
/**
 * Geometry budget per observation, in vertices (position triples, Float32):
 * ~18 MB of fill and ~5 MB of outline at most, however many samples a group
 * has. A build that would exceed it is redone with every k-th sample drawn
 * (`stride`) — a coarser but still gap-honest swath — rather than allocated.
 */
export const MAX_FILL_VERTICES = 1_500_000;
export const MAX_LINE_VERTICES = 400_000;
/** While footprints are still arriving, rebuild the settled mesh at most this
 *  often — or, for a big swath, at most every 10× its last build time, so
 *  rebuilding stays a small share of the work. A finished set is rebuilt at
 *  once. */
const REBUILD_INTERVAL_MS = 200;

type Fov = ReturnType<FootprintGeometryProvider['getfov']>;

interface SensorSource {
  provider: FootprintGeometryProvider;
  fov: Fov;
  instrumentId: number;
  observer: string;
  fixref: string;
  method: string;
  radii?: Vec3;
}

/**
 * One group's progress through its samples. `prints[i]` is sample i's
 * footprint, `null` when it could not be computed (no CK, no intercept) —
 * cached like a success, so a gap is tried once and then stepped over rather
 * than retried every frame. `cursor` is the next sample to compute: it only
 * moves forward, so the per-frame budget is always spent on new samples.
 */
export interface ObservationExposure extends Pick<ObservationGroup, 'recordId' | 'previewImage' | 'intendedTarget' | 'archiveTarget' | 'geometryReferences' | 'shutterEnabled'> {
  groupIndex: number;
  sampleIndex: number;
  et: number;
}

export function observationExposure(group: ObservationGroup, groupIndex: number, sampleIndex = 0, et?: number): ObservationExposure {
  const { recordId, image, intendedTarget, archiveTarget, geometryReferences, shutterEnabled } = group;
  const previewImage = group.previewImage ??
    (group.exposureEt !== undefined && (image?.provenance ?? 'observed') === 'observed' ? image?.url : undefined);
  return {
    groupIndex, sampleIndex, et: et ?? group.exposureEt ?? group.startEt + (group.endEt - group.startEt) / 2,
    ...(recordId === undefined ? {} : { recordId }),
    ...(previewImage === undefined ? {} : { previewImage }),
    ...(intendedTarget === undefined ? {} : { intendedTarget }),
    ...(archiveTarget === undefined ? {} : { archiveTarget }),
    ...(geometryReferences === undefined ? {} : { geometryReferences }),
    ...(shutterEnabled === undefined ? {} : { shutterEnabled }),
  };
}

export interface ObservationSelection {
  name: string;
  target: string;
  campaign?: string;
  sensor?: string;
  exposure?: ObservationExposure;
}

interface GroupProgress {
  sampling: GroupSampling;
  swath: boolean;
  prints: (Footprint | null)[];
  cursor: number;
  unavailable?: Map<number, string>;
  task?: Generator<void, Footprint | null>;
}

interface ObservationState {
  reference?: Vec3;
  footprintFrameMismatch?: string;
  obs: Observation | null;
  authoredOpacity: number;
  sensor: SensorSource | null;
  groups: GroupProgress[];
  /** First start over the groups: nothing is drawn before it. */
  firstStart: number;
  /** The catalog item declares its own existence window (`startTime` /
   *  `endTime`): it stays drawn through it, between groups included — the
   *  catalog saying how long the observation is shown. Without one, it is
   *  drawn only while a group is in progress. */
  persists: boolean;
  /** What the settled mesh was built from, to skip rebuilding an unchanged one. */
  signature: string;
  /** Sample stride the settled mesh is drawn at; grows past the budget. */
  stride: number;
  /** Wall clock (ms) of the last settled rebuild, and how long it took, for
   *  throttling. */
  builtAt: number;
  buildMs: number;
  /** The swath's leading edge: the footprint at the clock between grid
   *  samples, cached by ET so a paused clock costs no SPICE calls. */
  leading: { gi: number; et: number; fp: Footprint | null } | null;
  leadingTask: { gi: number; et: number; steps: Generator<void, Footprint | null> } | null;
  /** What the leading mesh was built from. */
  leadingSignature: string;
  /** What a click can hit: the settled footprints and swath segments, and the
   *  live leading edge, as surface shapes (see `PickShape`). */
  pickShapes: PickShape[];
  exposureShapes: { shape: PickShape; exposure: ObservationExposure }[];
  highlight: THREE.LineSegments;
  highlightKey: string;
  leadPickShapes: PickShape[];
  fill: THREE.Mesh;
  outline: THREE.LineSegments;
  /** The leading edge's own small meshes, rebuilt per clock step without
   *  touching the settled swath. */
  leadFill: THREE.Mesh;
  leadOutline: THREE.LineSegments;
}

function strToEt(ctx: RendererContext): ((s: string) => number) | undefined {
  const spice = ctx.universe.spiceInstance;
  return spice ? (s) => spice.str2et(s) : undefined;
}

/** A body's name as SPICE should read it: its NAIF ID when the catalog knows one. */
function spiceName(body: Body | undefined, fallback: string): string {
  return body?.naifId != null ? String(body.naifId) : fallback;
}

export interface ObservationsVisualizerOptions {
  /** Fill vertices per observation before it is drawn at a stride. */
  maxFillVertices?: number;
  /** Outline vertices per observation before it is drawn at a stride. */
  maxLineVertices?: number;
}

export class ObservationsVisualizer implements BodyVisualizer {
  readonly geometryType = 'Observations';
  private readonly maxFill: number;
  private readonly maxLine: number;
  private deadline = Infinity;

  constructor(options: ObservationsVisualizerOptions = {}) {
    this.maxFill = options.maxFillVertices ?? MAX_FILL_VERTICES;
    this.maxLine = options.maxLineVertices ?? MAX_LINE_VERTICES;
  }

  private readonly warned = new Set<string>();
  private readonly focus = new Set<string>();
  private readonly pins = new Map<string, Set<number>>();
  private readonly transientWindows = new Map<string, { startEt: number; endEt: number }>();
  private showAll = false;
  private showAllTimes = false;
  private visible = true;
  private opacityScale = 1;
  private selection: ObservationSelection | null = null;

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  setOpacityScale(scale: number): void {
    this.opacityScale = Math.max(0, Math.min(1, scale));
  }

  setSelection(selection: ObservationSelection | null): void {
    this.selection = selection;
  }

  isPinned(name: string, groupIndex: number): boolean {
    return this.pins.get(name)?.has(groupIndex) ?? false;
  }

  setPinned(name: string, groupIndex: number, pinned: boolean): void {
    const groups = this.pins.get(name) ?? new Set<number>();
    if (pinned && !groups.has(groupIndex)) {
      const count = [...this.pins.values()].reduce((total, set) => total + set.size, 0);
      if (count >= 32) throw new Error('Release a footprint before pinning another (limit: 32).');
      groups.add(groupIndex);
      this.pins.set(name, groups);
    } else if (!pinned) {
      groups.delete(groupIndex);
      if (!groups.size) this.pins.delete(name);
    }
  }

  clearPins(name?: string): void {
    if (name === undefined) this.pins.clear();
    else this.pins.delete(name);
  }

  /**
   * Show this record's coverage exactly while the clock is in this window, in every display mode,
   * unless it is pinned or focused: for records shown on the host's initiative rather than the
   * user's. Null returns it to the ordinary rules.
   */
  setTransientWindow(name: string, window: { startEt: number; endEt: number } | null): void {
    if (window) this.transientWindows.set(name, { ...window });
    else this.transientWindows.delete(name);
  }

  private hover: {
    object: THREE.Object3D;
    key: string;
    outline: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  } | null = null;

  setHover(object?: THREE.Object3D, selection?: ObservationSelection): void {
    const exposure = selection?.exposure;
    const state = object?.userData.observation as ObservationState | undefined;
    const key = `${state?.signature ?? ''}|${exposure?.groupIndex ?? ''}:${exposure?.sampleIndex ?? ''}`;
    const selected = this.selection?.name === selection?.name &&
      (this.selection?.exposure?.groupIndex === exposure?.groupIndex) &&
      (this.selection?.exposure?.sampleIndex === exposure?.sampleIndex);
    if (!object?.visible || !state || !selection || selected || !this.visible || this.opacityScale <= 0) {
      this.clearHover();
      return;
    }
    if (this.hover?.object === object && this.hover.key === key) return;
    this.clearHover();
    const position = state.outline.geometry.getAttribute('position');
    const fp = exposure && state.exposureShapes.some(hit =>
      hit.exposure.groupIndex === exposure.groupIndex && hit.exposure.sampleIndex === exposure.sampleIndex)
      ? state.groups[exposure.groupIndex]?.prints[exposure.sampleIndex] : null;
    const geometry = new THREE.BufferGeometry();
    if (fp) {
      const lines = new VertexBuffer(Math.min(this.maxLine, 8192));
      addFootprint(fp, lines, null, state.sensor?.radii);
      if (lines.overflowed || lines.count === 0) return;
      lines.writeTo(geometry);
    } else if (!exposure && position && position.count && position.count <= 8192) {
      geometry.setAttribute('position', position.clone());
    } else return;
    const material = new THREE.LineBasicMaterial({ color: 0xadeaff, transparent: true, opacity: 0.73, depthWrite: false });
    applyFootprintDepth(material, state.reference);
    const outline = new THREE.LineSegments(geometry, material);
    outline.layers.set(2);
    outline.renderOrder = state.outline.renderOrder + 1;
    object.add(outline);
    this.hover = { object, key, outline };
  }

  private clearHover(): void {
    if (!this.hover) return;
    const { outline } = this.hover;
    outline.removeFromParent();
    outline.geometry.dispose();
    outline.material.dispose();
    this.hover = null;
  }

  coverageStatus(object: THREE.Object3D, exposure: ObservationExposure): string {
    const state = object.userData.observation as ObservationState | undefined;
    if (exposure.shutterEnabled === false) return 'Shutter disabled';
    if (state?.footprintFrameMismatch) return state.footprintFrameMismatch;
    if (state?.obs?.coverage.kind === 'footprint') return 'Supplied footprint on the reference surface';
    if (state?.obs?.coverage.kind === 'disk') return 'Supplied reference disk geometry';
    if (!state?.sensor) return 'Coverage unavailable';
    const group = state.groups[exposure.groupIndex];
    if (!group || group.cursor <= exposure.sampleIndex) return 'Coverage not yet computed';
    const footprint = group.prints[exposure.sampleIndex];
    if (!footprint) return group.unavailable?.get(exposure.sampleIndex) ?? 'Field of view misses the reference surface';
    if (!footprint.complete && !footprint.contour) return 'Partial coverage (sampled edges)';
    return 'Computed surface intersection';
  }

  /** Acquisition-time intercepts already computed for this exact exposure. */
  exposureFootprint(object: THREE.Object3D, exposure: ObservationExposure, frame: string): { footprint: Footprint; source: 'dsk' | 'ellipsoid' } | null {
    const state = object.userData.observation as ObservationState | undefined;
    if (exposure.shutterEnabled === false || state?.sensor?.fixref.toUpperCase() !== frame.toUpperCase()) return null;
    const footprint = state.groups[exposure.groupIndex]?.prints[exposure.sampleIndex];
    if (footprint?.et !== exposure.et) return null;
    return { footprint, source: state.sensor.method.trim().toUpperCase().startsWith('DSK') ? 'dsk' : 'ellipsoid' };
  }

  /** The observation record a visual draws, if any. */
  observation(object: THREE.Object3D): Observation | null {
    return (object.userData.observation as ObservationState | undefined)?.obs ?? null;
  }

  describe(object: THREE.Object3D): ObservationSelection | null {
    const obs = (object.userData.observation as ObservationState | undefined)?.obs;
    return obs ? { name: obs.name, target: obs.target, sensor: obs.sensor, campaign: obs.campaign } : null;
  }
  intervals(object: THREE.Object3D, startEt: number, endEt: number): import('./PluginUI.js').TimeInterval[] {
    const state = object.userData.observation as ObservationState | undefined;
    const observation = this.describe(object);
    if (!state?.obs || !observation) return [];
    return state.obs.groups.flatMap((group, groupIndex) => {
      if (group.endEt < startEt || group.startEt > endEt) return [];
      const exposure = observationExposure(group, groupIndex);
      return [{ startEt: group.startEt, endEt: group.endEt, label: group.recordId ?? observation.name,
        observation: { ...observation, exposure } }];
    });
  }

  /** Shared across every observation this visualizer draws, per frame. A
   *  frame is detected by an object coming round again — not by the clock
   *  moving, which with the clock paused would never refill it. */
  private budget = FOOTPRINTS_PER_FRAME;
  private readonly updatedThisFrame = new Set<THREE.Object3D>();

  /**
   * Observations shown regardless of the clock — the selected ones. By default
   * an observation is contextual: drawn while the clock is inside its own
   * window (accumulating as it goes), and gone outside it, so a scene with
   * hundreds of observations shows the ones that are happening rather than
   * every footprint ever taken.
   */
  setFocus(names: Iterable<string>): void {
    this.focus.clear();
    for (const n of names) this.focus.add(n);
  }

  /** Show every observation's footprints up to the clock, not just the
   *  active and focused ones. */
  setShowAll(on: boolean): void {
    this.showAll = on;
  }

  setShowAllTimes(on: boolean): void {
    this.showAllTimes = on;
  }

  get showingAll(): boolean {
    return this.showAll;
  }

  createVisual(body: Body, ctx: RendererContext): THREE.Object3D {
    const geo = (body.geometryData ?? {}) as Record<string, unknown>;
    let obs: Observation | null = null;
    try {
      obs = observationFromCosmographia(body.name, body.parentName ?? '', geo, catalogTimeParser(strToEt(ctx)));
    } catch (err) {
      this.warnOnce(body.name, (err as Error).message);
    }
    const visual = this.createVisualForObservation(obs, ctx, body.name);
    (visual.userData.observation as ObservationState).persists =
      body.existsFrom !== undefined || body.existsUntil !== undefined;
    return visual;
  }

  /**
   * The visual for an Observation that did not come from an `Observations`
   * item — a sensor's `active` windows — through exactly the same path.
   */
  createVisualForObservation(obs: Observation | null, ctx: RendererContext, name = obs?.name ?? 'observation'): THREE.Object3D {
    const group = new THREE.Group();
    group.name = `${name}_observations`;

    const color = obs?.footprintColor
      ? new THREE.Color(obs.footprintColor[0], obs.footprintColor[1], obs.footprintColor[2])
      : new THREE.Color(1, 0.6, 0.1);
    const opacity = obs?.footprintOpacity ?? 0.5;
    const filled = obs?.fillInObservations === true;
    const sensor = obs?.coverage.kind === 'sensor' ? this.resolveSensor(obs, obs.coverage.sensor, ctx) : null;
    const reference = obs && (obs.coverage.kind !== 'sensor' || sensor?.radii)
      ? ctx.universe.getBody(obs.target)?.radii : undefined;
    // Filled or outlined, as in Cosmographia. Picking uses surface containment.
    const fill = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false, visible: filled }),
    );
    const outline = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: Math.min(1, opacity * 1.6), depthWrite: false }),
    );
    applyFootprintDepth(fill.material, reference);
    applyFootprintDepth(outline.material, reference);
    outline.visible = !filled;
    const leadFill = new THREE.Mesh(new THREE.BufferGeometry(), fill.material);
    const leadOutline = new THREE.LineSegments(new THREE.BufferGeometry(), outline.material);
    leadOutline.visible = !filled;
    const highlight = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffe8a6, depthWrite: false, transparent: true }),
    );
    highlight.renderOrder = 1;
    applyFootprintDepth(highlight.material, reference);
    for (const m of [fill, outline, leadFill, leadOutline, highlight]) {
      m.frustumCulled = false;
      m.layers.set(2); // Analytical overlay: main camera only.
    }
    group.add(fill, outline, leadFill, leadOutline, highlight);

    let groups: GroupProgress[] = [];
    if (obs && sensor) {
      try {
        groups = obs.groups.map((g) => {
          const midpoint = g.exposureEt ?? g.startEt + (g.endEt - g.startEt) / 2;
          const sampleWindow = g.recordId ? { ...g, startEt: midpoint, endEt: midpoint } : g;
          const sampling = groupSampling(sampleWindow, obs.alongTrackDivisions ?? 100);
          if (sampling.thinned) {
            this.warnOnce(obs.name, `a group of ${g.endEt - g.startEt} s at obsRate ${g.obsRate} is drawn as ${sampling.count} evenly spaced footprints.`, 'thinned');
          }
          return { sampling, swath: g.obsRate === 0 && g.endEt > g.startEt && !g.recordId, prints: [], cursor: 0 };
        });
      } catch (err) {
        this.warnOnce(obs.name, (err as Error).message);
      }
    }
    const state: ObservationState = {
      obs,
      authoredOpacity: opacity,
      reference,
      sensor,
      groups,
      firstStart: obs?.groups.length ? Math.min(...obs.groups.map((g) => g.startEt)) : Infinity,
      persists: false,
      signature: '',
      stride: 1,
      builtAt: -Infinity,
      buildMs: 0,
      leading: null,
      leadingTask: null,
      leadingSignature: '',
      pickShapes: [],
      exposureShapes: [],
      highlight,
      highlightKey: '',
      leadPickShapes: [],
      fill,
      outline,
      leadFill,
      leadOutline,
    };
    group.userData.observation = state;
    group.userData.observationName = name;
    return group;
  }

  updateVisual(object: THREE.Object3D, _body: Body, et: number, _pos: [number, number, number], ctx: RendererContext): void {
    this.updateObservation(object, et, ctx);
  }

  /** Per-frame update for any visual this visualizer created. */
  updateObservation(object: THREE.Object3D, et: number, ctx: RendererContext): void {
    const state = object.userData.observation as ObservationState | undefined;
    const obs = state?.obs;
    if (!state || !obs) return;
    if (this.updatedThisFrame.has(object) || this.updatedThisFrame.size === 0) {
      this.updatedThisFrame.clear();
      this.budget = FOOTPRINTS_PER_FRAME;
      this.deadline = performance.now() + FOOTPRINT_MS_PER_FRAME;
    }
    this.updatedThisFrame.add(object);

    const name = object.userData.observationName as string;
    // Contextual: drawn while one of its own groups is in progress — not in
    // the gaps between disjoint groups — unless its catalog item declares how
    // long it is shown (`persists`; the renderer hides it outside that window).
    // Once begun, focus or show-all keep it too. What is drawn is everything
    // it has taken up to the clock.
    const active = observationActiveAt(obs, et);
    const begun = et >= state.firstStart;
    const present = ctx.universe.getBody(name)?.existsAt(et) ?? false;
    const campaign = state.persists && present;
    const recordedFocus = this.selection?.name === name && !!this.selection.exposure?.recordId;
    const window = this.transientWindows.get(name);
    const own = window && !this.pins.has(name) && !this.focus.has(name) ? et >= window.startEt && et <= window.endEt : undefined;
    const drawThroughClock = own ?? (this.showAllTimes || active || begun && (this.showAll || campaign || (this.focus.has(name) && !recordedFocus)));
    const contextual = own ?? (drawThroughClock || this.pins.has(name) || this.focus.has(name));
    // Pin to the target: its scene position and its body-fixed orientation.
    const targetMesh = ctx.getBodyMesh(obs.target);
    const frame = obs.coverage.kind === 'footprint' ? obs.coverage.frame : undefined;
    const targetFrame = targetMesh?.bodyFixedFrame;
    state.footprintFrameMismatch = frame && targetFrame && frame.toUpperCase() !== targetFrame.toUpperCase()
      ? `Footprint frame ${frame} differs from the drawn frame ${targetFrame}` : undefined;
    const q = contextual ? ctx.universe.bodyToWorldQuat(obs.target, et) : undefined;
    if (!this.visible || state.footprintFrameMismatch || obs.coverage.kind === 'unavailable' || !contextual || !targetMesh || targetMesh.visible === false || !q) {
      object.visible = false;
      if (this.hover?.object === object) this.clearHover();
      return;
    }
    (state.fill.material as THREE.MeshBasicMaterial).opacity = state.authoredOpacity * this.opacityScale;
    (state.outline.material as THREE.LineBasicMaterial).opacity = Math.min(1, state.authoredOpacity * 1.6) * this.opacityScale;
    object.position.copy(targetMesh.position);
    object.quaternion.set(q[1], q[2], q[3], q[0]);
    object.scale.setScalar(ctx.scaleFactor);

    if (obs.coverage.kind === 'sensor') {
      object.visible = this.updateSensorGeometry(state, obs, et, drawThroughClock);
      this.updateHighlight(state);
      return;
    }
    object.visible = true;
    if (state.signature === 'given') {
      this.updateHighlight(state);
      return;
    }
    state.signature = 'given';
    const lines = new VertexBuffer(this.maxLine);
    const tris = new VertexBuffer(this.maxFill);
    this.givenGeometry(state, obs, ctx, lines, tris);
    lines.writeTo(state.outline.geometry);
    tris.writeTo(state.fill.geometry);
    this.updateHighlight(state);
  }

  /** A focused (selected) observation, or every one under show-all, stays
   *  drawn past its catalog item's existence window. */
  showsWhenAbsent(object: THREE.Object3D): boolean {
    const name = object.userData.observationName as string | undefined;
    return this.showAllTimes || this.showAll || (name !== undefined && (this.focus.has(name) || this.pins.has(name)));
  }

  /**
   * Whether a click that landed on `bodyName` at `worldPoint` is on one of
   * this observation's drawn footprints — settled or the live leading edge.
   * A containment test of the surface point against the footprint shapes
   * (each rejected first by its bounding cap), so a click costs a few dot
   * products per drawn sample however finely the fill is drawn.
   */
  pickOnSurface(object: THREE.Object3D, bodyName: string, worldPoint: THREE.Vector3): boolean {
    return this.selectionAt(object, bodyName, worldPoint) !== null;
  }

  selectionAt(object: THREE.Object3D, bodyName: string, worldPoint: THREE.Vector3): ObservationSelection | null {
    const state = object.userData.observation as ObservationState | undefined;
    if (!this.visible || !state?.obs || !object.visible || state.obs.target.toUpperCase() !== bodyName.toUpperCase()) return null;
    if (!(state.authoredOpacity * this.opacityScale > 0) && !state.highlight.visible) return null;
    object.updateMatrixWorld();
    const local = object.worldToLocal(worldPoint.clone());
    const p = unit3([local.x, local.y, local.z]);
    let exposure: ObservationExposure | undefined;
    for (const hit of state.exposureShapes) {
      if ((!exposure || hit.exposure.et >= exposure.et) && shapeContains(hit.shape, p)) exposure = hit.exposure;
    }
    if (exposure) return { ...this.describe(object)!, exposure };
    return state.pickShapes.some(sh => shapeContains(sh, p)) || state.leadPickShapes.some(sh => shapeContains(sh, p))
      ? { ...this.describe(object)!, ...(state.obs.groups.length === 1
        ? { exposure: observationExposure(state.obs.groups[0]!, 0) } : {}) } : null;
  }

  private updateHighlight(state: ObservationState): void {
    const selected = this.focus.has(state.obs!.name);
    state.highlight.visible = selected && this.opacityScale > 0;
    if (!state.highlight.visible) return;
    const exposure = this.selection?.name === state.obs!.name ? this.selection.exposure : undefined;
    if (!exposure || state.obs!.coverage.kind !== 'sensor') {
      const outline = state.outline.geometry.getAttribute('position');
      if (outline && state.highlightKey !== state.signature) {
        state.highlight.geometry.dispose();
        state.highlight.geometry.setAttribute('position', outline.clone());
        state.highlightKey = state.signature;
      }
      return;
    }
    const group = state.groups[exposure.groupIndex];
    const fp = group?.prints[exposure.sampleIndex];
    const key = `${exposure.groupIndex}:${exposure.sampleIndex}`;
    if (key === state.highlightKey) return;
    const lines = new VertexBuffer(this.maxLine);
    if (fp) addFootprint(fp, lines, null, state.sensor?.radii);
    lines.writeTo(state.highlight.geometry);
    state.highlight.visible = lines.count > 0 && !lines.overflowed;
    if (fp && !lines.overflowed) state.highlightKey = key;
  }

  dispose(object: THREE.Object3D): void {
    this.updatedThisFrame.delete(object);
    if (this.hover?.object === object) this.clearHover();
    const state = object.userData.observation as ObservationState | undefined;
    if (!state) return;
    for (const m of [state.fill, state.outline, state.leadFill, state.leadOutline, state.highlight]) m.geometry.dispose();
    for (const m of [state.fill, state.outline, state.highlight]) (m.material as THREE.Material).dispose();
  }

  // ── sensor coverage ──────────────────────────────────────────────────────

  private resolveSensor(obs: Observation, sensorName: string, ctx: RendererContext): SensorSource | null {
    const sensor = ctx.universe.getBody(sensorName);
    const spiceId = sensor?.geometryData?.spiceId;
    if (!sensor || typeof spiceId !== 'number') {
      this.warnOnce(obs.name, `sensor "${sensorName}" is not a Sensor body with a spiceId; no footprints are computed.`);
      return null;
    }
    const provider = footprintGeometryProviderOf(ctx.universe.spiceInstance);
    if (!provider) {
      this.warnOnce(obs.name, 'footprints need a SPICE engine with getfov/sincpt/ilumin; none is loaded.');
      return null;
    }
    let fov: Fov;
    try {
      fov = provider.getfov(spiceId);
    } catch (err) {
      this.warnOnce(obs.name, `no FOV for instrument ${spiceId} (is its IK furnished?): ${(err as Error).message}`);
      return null;
    }
    // A sensor with its own SPICE trajectory supplies the aperture position.
    // Use the spacecraft center for catalogs that only define pointing.
    const craftName = sensor.parentName ?? sensorName;
    const observer = sensor.trajectory instanceof SpiceTrajectory
      ? sensor.trajectory.spiceTarget
      : spiceName(ctx.universe.getBody(craftName), craftName);
    const target = ctx.universe.getBody(obs.target);
    const method = resolveSurfaceMethod(obs, target?.geometryData);
    let radii: Vec3 | undefined;
    if (method.trim().toUpperCase() === 'ELLIPSOID') {
      radii = target?.radii;
      const spice = ctx.universe.spiceInstance;
      try {
        // Tessellate on the physical reference used by sincpt. A catalog can
        // supply different radii for the displayed model.
        const id = target?.naifId ?? spice?.bodn2c(obs.target);
        const shape = id != null ? spice?.bodvcd(id, 'RADII') : undefined;
        if (shape?.length === 3 && shape.every(r => Number.isFinite(r) && r > 0)) radii = [shape[0]!, shape[1]!, shape[2]!];
      } catch { /* Use the catalog reference if the radii are unavailable. */ }
    }
    return {
      provider,
      fov,
      instrumentId: spiceId,
      observer,
      // The frame the target is drawn in: its SPICE rotation's own frame when
      // it has one, else the IAU frame by name.
      fixref: (target?.rotation as { bodyFixedFrame?: string } | undefined)?.bodyFixedFrame ?? bodyFixedFrameName(obs.target),
      // An irregular target (a DSK) is a declaration on the target or the
      // observation, resolved here for every observation alike.
      method,
      radii,
    };
  }

  /**
   * Sensor footprints up to `et`: advance each group's cursor under the frame
   * budget, rebuild the settled mesh when what is drawn changed (throttled
   * while samples are still arriving), and the leading edge's small mesh when
   * the clock moved. Returns whether there is anything to draw.
   */
  private updateSensorGeometry(state: ObservationState, obs: Observation, et: number, drawThroughClock: boolean): boolean {
    const src = state.sensor;
    if (!src) return false;
    const counts: number[] = [];
    let pending = false;
    for (const [gi, progress] of state.groups.entries()) {
      const group = obs.groups[gi]!;
      const selected = this.selection?.name === obs.name && this.selection.exposure?.groupIndex === gi;
      const pinned = this.isPinned(obs.name, gi);
      const atClock = drawThroughClock ? progress.sampling.reached(et) : 0;
      // Inside a transient window the whole exposure shows, on either side of its shutter.
      const whole = pinned || this.showAllTimes || drawThroughClock && this.transientWindows.has(obs.name);
      const reached = whole ? progress.sampling.count
        : selected && group.recordId ? Math.max(atClock, 1) : atClock;
      // Advance the cursor through reached samples; failures are stored as
      // gaps and never retried.
      while (progress.cursor < reached && this.canCompute()) {
        if (obs.groups[gi]!.shutterEnabled === false) {
          progress.prints[progress.cursor++] = null;
          this.budget--;
          continue;
        }
        progress.task ??= this.footprintAt(src, obs, progress.sampling.at(progress.cursor), message => {
          (progress.unavailable ??= new Map()).set(progress.cursor, message);
        });
        const step = this.advanceFootprint(progress.task);
        if (!step?.done) break;
        progress.prints[progress.cursor++] = step.value;
        progress.task = undefined;
      }
      if (progress.cursor < reached) pending = true;
      counts.push(Math.min(progress.cursor, reached));
    }

    const signature = counts.join(',');
    const now = performance.now();
    const shrank = signature !== state.signature && counts.some((n, i) => n < (Number(state.signature.split(',')[i]) || 0));
    const interval = Math.max(REBUILD_INTERVAL_MS, 10 * state.buildMs);
    if (signature !== state.signature && (!pending || shrank || now - state.builtAt >= interval)) {
      this.buildSettled(state, counts);
      state.signature = signature;
      state.builtAt = performance.now();
      state.buildMs = state.builtAt - now;
    }
    this.updateLeading(state, obs, et, counts);
    return counts.some((n) => n > 0);
  }

  /** Whether this frame's footprint budget (count and time) has room. */
  private canCompute(): boolean {
    return this.budget > 0 && performance.now() < this.deadline;
  }

  private advanceFootprint(steps: Generator<void, Footprint | null>): IteratorResult<void, Footprint | null> | undefined {
    this.budget--;
    while (performance.now() < this.deadline) {
      const step = steps.next();
      if (step.done) return step;
    }
    return undefined;
  }

  /** The settled swath, at the smallest stride that fits the budget. */
  private buildSettled(state: ObservationState, counts: number[]): void {
    const maxStride = counts.reduce((largest, n) => Math.max(largest, n - 1), 1);
    for (;;) {
      const lines = new VertexBuffer(this.maxLine);
      const tris = new VertexBuffer(this.maxFill);
      const total = counts.reduce((sum, n) => sum + drawnCount(n, state.stride), 0);
      let done = 0;
      const accepted: number[] = [];
      for (let gi = 0; gi < state.groups.length && !lines.overflowed && !tris.overflowed; gi++) {
        const samples = addGroup(state.groups[gi]!, counts[gi]!, state.stride, lines, tris, state.sensor?.radii);
        accepted.push(samples);
        done += samples;
      }
      if ((!lines.overflowed && !tris.overflowed) || state.stride >= maxStride) {
        lines.writeTo(state.outline.geometry);
        tris.writeTo(state.fill.geometry);
        state.pickShapes = [];
        state.exposureShapes = [];
        for (const [gi, count] of accepted.entries()) {
          const group = state.groups[gi]!;
          for (const { shape, index } of groupPickShapes(group, counts[gi]!, state.stride, count, state.sensor?.radii)) {
            if (group.swath) state.pickShapes.push(shape);
            else state.exposureShapes.push({
              shape, exposure: observationExposure(state.obs!.groups[gi]!, gi, index, group.sampling.at(index)),
            });
          }
        }
        if (lines.overflowed || tris.overflowed) {
          this.warnOnce(state.obs!.name, 'its remaining footprints exceed the geometry budget; some samples are omitted.', 'budget');
        }
        return;
      }
      // Over budget, found partway through: the build stopped there, and the
      // share of samples it reached says how much coarser to draw. Every k-th
      // sample then, and say so once.
      const over = total / Math.max(1, done);
      state.stride = Math.min(maxStride, Math.max(state.stride + 1, Math.ceil(state.stride * over * 1.1)));
      this.warnOnce(
        state.obs!.name,
        `its footprints exceed the geometry budget; drawing every ${state.stride}th sample.`,
        'stride',
      );
    }
  }

  /** The leading edge of each in-progress swath group, cached by ET. */
  private updateLeading(state: ObservationState, obs: Observation, et: number, counts: number[]): void {
    const src = state.sensor!;
    let key = '';
    let lead: { gi: number; fp: Footprint; from: Footprint } | null = null;
    for (let gi = 0; gi < state.groups.length && !lead; gi++) {
      const progress = state.groups[gi]!;
      const group = obs.groups[gi]!;
      const n = counts[gi]!;
      const last = n > 0 ? progress.prints[n - 1] : null;
      // Only once every reached sample is in, and only from an existing last
      // sample — never across a gap.
      if (!progress.swath || !last || n !== progress.sampling.reached(et) || !(et > group.startEt && et < group.endEt)) continue;
      if (et <= progress.sampling.at(n - 1)) continue;
      if (!(state.leading && state.leading.gi === gi && state.leading.et === et)) {
        if (!this.canCompute()) continue;
        let task = state.leadingTask;
        // Finish a started forward step while playing. A seek backwards or
        // into a different group must discard it.
        if (!task || task.gi !== gi || task.et > et || task.et <= progress.sampling.at(n - 1)) {
          task = state.leadingTask = { gi, et, steps: this.footprintAt(src, obs, et) };
        }
        const step = this.advanceFootprint(task.steps);
        if (step?.done) {
          state.leadingTask = null;
          state.leading = { gi, et: task.et, fp: step.value };
        }
      }
      if (state.leading?.fp && state.leading.gi === gi && state.leading.et <= et && state.leading.et > progress.sampling.at(n - 1)) {
        lead = { gi, fp: state.leading.fp, from: last };
        key = `${gi}:${state.leading.et}:${n}`;
      }
    }
    if (key === state.leadingSignature) return;
    state.leadingSignature = key;
    const lines = new VertexBuffer(this.maxLine);
    const tris = new VertexBuffer(this.maxFill);
    state.leadPickShapes = [];
    if (lead) {
      addFootprint(lead.fp, lines, tris, src.radii);
      const joins = !lead.from.contour && !lead.fp.contour;
      if (joins) addSwathStrip(lead.from, lead.fp, tris, src.radii);
      const shape = joins ? hullShape([...hitsOf(lead.from), ...hitsOf(lead.fp)]) : null;
      if (!lines.overflowed && !tris.overflowed) {
        state.leadPickShapes.push(...(shape ? [shape] : footprintPickShapes(lead.fp, src.radii)));
      }
      else { lines.count = 0; tris.count = 0; }
    }
    lines.writeTo(state.leadOutline.geometry);
    tris.writeTo(state.leadFill.geometry);
  }

  private *footprintAt(src: SensorSource, obs: Observation, et: number,
    unavailable?: (message: string) => void): Generator<void, Footprint | null> {
    try {
      const fp = yield* footprintStepsFromFov(src.provider, src.fov, {
        instrumentId: src.instrumentId,
        target: obs.target,
        observer: src.observer,
        fixref: src.fixref,
        et,
        abcorr: 'LT+S',
        sideDivisions: obs.sideDivisions ?? 8,
        method: src.method,
        radii: src.radii,
      });
      // A frame that misses the target altogether is a gap too.
      return fp.contour || fp.complete || (!src.provider.spkpos || src.method.trim().toUpperCase() !== 'ELLIPSOID') &&
        (fp.boundary.some((p) => p !== null) || fp.boresight) ? fp : null;
    } catch (err) {
      const reason = (err as Error).message;
      const detail = /NOFRAMECONNECT|CKINSUFFDATA|NOTDISJOINT|NOAVDATA/i.test(reason) ? 'Acquisition-time pointing or frame unavailable'
        : /SPKINSUFFDATA|SPKNOTFOUND/i.test(reason) ? 'Acquisition-time ephemeris unavailable' : 'Unable to compute coverage';
      unavailable?.(detail);
      this.warnOnce(obs.name, `no footprint at ET ${et.toFixed(1)} (and possibly others): ${(err as Error).message}`, 'gap');
      return null;
    }
  }

  // ── given coverage ───────────────────────────────────────────────────────

  private givenGeometry(state: ObservationState, obs: Observation, ctx: RendererContext, lines: VertexBuffer, tris: VertexBuffer): void {
    const radii = ctx.universe.getBody(obs.target)?.radii;
    if (!radii) {
      this.warnOnce(obs.name, `target "${obs.target}" has no radii; a given footprint has no surface to sit on.`);
      return;
    }
    const cov = obs.coverage;
    state.pickShapes = [];
    if (cov.kind === 'footprint') {
      cov.polygonLonLat.forEach((outer, i) => {
        const holes = cov.holesLonLat?.[i] ?? [];
        if (lines.overflowed || tris.overflowed) return;
        const lineStart = lines.count;
        const fillStart = tris.count;
        const shape = addPolygon(outer, holes, radii, lines, tris);
        if (lines.overflowed || tris.overflowed) {
          lines.count = lineStart;
          tris.count = fillStart;
        } else if (shape && (lines.count > lineStart || tris.count > fillStart)) state.pickShapes.push(shape);
      });
    } else if (cov.kind === 'disk') {
      // A small ring around the sub-observer point: where the camera looked
      // from, which is all disk geometry says about the surface.
      const [lat, lon] = cov.subObsLatLon;
      const r = Math.min(...radii) * 0.02;
      const ring: LonLat[] = [];
      for (let i = 0; i < 24; i++) {
        const a = (2 * Math.PI * i) / 24;
        const dLat = ((r * Math.sin(a)) / radii[2]) * (180 / Math.PI);
        const dLon = ((r * Math.cos(a)) / (radii[0] * Math.max(0.05, Math.cos((lat * Math.PI) / 180)))) * (180 / Math.PI);
        ring.push([lon + dLon, lat + dLat]);
      }
      const shape = addPolygon(ring, [], radii, lines, tris);
      if (lines.overflowed || tris.overflowed) { lines.count = 0; tris.count = 0; }
      else if (shape) state.pickShapes.push(shape);
    }
  }

  /** Warn once per observation and `kind` (the message itself by default). */
  private warnOnce(name: string, message: string, kind: string = message): void {
    const key = `${name}\u0000${kind}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`[Cosmolabe] observation "${name}": ${message}`);
  }
}

// ── geometry helpers (body-fixed km) ───────────────────────────────────────

/** Replace the depth of a reference-surface chord with the depth of the
 * same view ray on the display ellipsoid. Keep the physical vertex positions
 * and screen coverage. DSK footprints keep their rasterized intercept depth.
 */
function applyFootprintDepth(material: THREE.Material, reference?: Vec3): void {
  const radii = { value: new THREE.Vector3(...(reference ?? [1, 1, 1])) };
  const eye = { value: new THREE.Vector3() };
  const perspective = { value: false };
  const projectionZ = { value: 0 };
  material.onBeforeRender = (_renderer, _scene, camera, _geometry, object) => {
    perspective.value = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    projectionZ.value = camera.projectionMatrix.elements[14] * 0.5;
    if (reference && perspective.value) object.worldToLocal(camera.getWorldPosition(eye.value)).divide(radii.value);
  };
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, { observationRadii: radii, observationEye: eye,
      observationPerspective: perspective, observationProjectionZ: projectionZ });
    if (reference) {
      shader.vertexShader = `uniform vec3 observationRadii; varying vec3 observationPoint;\n${shader.vertexShader}`
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nobservationPoint = position / observationRadii;');
    }
    shader.fragmentShader = `uniform bool observationPerspective; uniform float observationProjectionZ;
      ${reference ? 'uniform vec3 observationEye; varying vec3 observationPoint;' : ''}\n${shader.fragmentShader}`
      .replace('#include <logdepthbuf_fragment>', `
        float observationDepth = gl_FragCoord.z;
        if (observationPerspective) {
          float viewDepth = 1.0 / gl_FragCoord.w;
          ${reference ? `
          vec3 toEye = observationEye - observationPoint;
          float eyeDistance = length(toEye);
          vec3 ray = toEye / max(eyeDistance, 1e-20);
          float b = dot(observationPoint, ray);
          float c = dot(observationPoint, observationPoint) - 1.0;
          float discriminant = b * b - c;
          if (dot(observationEye, observationEye) > 1.0 && discriminant >= 0.0) {
            // Use the near-facing intersection only. The rational form avoids
            // cancellation for a short correction on a nearly tangent chord.
            if (b <= 0.0) discard;
            float advance = max(0.0, -c / (b + sqrt(discriminant)));
            viewDepth *= 1.0 - min(advance / eyeDistance, 0.999999);
          }
          ` : ''}
          #if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
            observationDepth = log2(1.0 + viewDepth) * logDepthBufFC * 0.5;
          #else
            observationDepth += observationProjectionZ * (1.0 / viewDepth - gl_FragCoord.w);
          #endif
        }
        // Two units of a 24-bit depth buffer for coplanar raster rounding.
        gl_FragDepth = max(0.0, observationDepth - 2.0 / 16777216.0);
      `);
  };
  material.customProgramCacheKey = () => reference ? 'observation-ellipsoid-depth' : 'observation-intercept-depth';
}

/**
 * A growable Float32 position buffer with a hard cap. Past the cap it stops
 * storing and only counts (`demand`), so an over-budget build costs a count,
 * not an allocation, and the caller can pick a stride that fits.
 */
class VertexBuffer {
  private data = new Float32Array(3 * 1024);
  count = 0;
  demand = 0;
  constructor(private readonly cap: number) {}
  get overflowed(): boolean {
    return this.demand > this.cap;
  }
  push(x: number, y: number, z: number): void {
    this.demand++;
    if (this.demand > this.cap) return;
    if (3 * this.count + 3 > this.data.length) {
      const next = new Float32Array(Math.min(this.data.length * 2, 3 * this.cap));
      next.set(this.data);
      this.data = next;
    }
    this.data[3 * this.count] = x;
    this.data[3 * this.count + 1] = y;
    this.data[3 * this.count + 2] = z;
    this.count++;
  }
  writeTo(geometry: THREE.BufferGeometry): void {
    geometry.dispose();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.data.slice(0, 3 * this.count), 3));
    geometry.computeBoundingSphere();
  }
}

function push(out: VertexBuffer, ...pts: Vec3[]): void {
  for (const p of pts) out.push(p[0], p[1], p[2]);
}

/** Most steps per edge when a fill triangle is laid on the surface. */
const FILL_STEPS = 24;
/** Longest edge as a fraction of the smallest reference radius. Subdivision
 * limits errors in the projected boundary before the depth correction. */
const FLAT_EDGE = 0.05;

function onReference(p: Vec3, radii: Vec3): Vec3 {
  const r = Math.hypot(p[0] / radii[0], p[1] / radii[1], p[2] / radii[2]);
  return r > 0 ? [p[0] / r, p[1] / r, p[2] / r] : p;
}

function edgeSteps(edge: number, radii: Vec3): number {
  return Math.min(FILL_STEPS, Math.max(1, Math.ceil(edge / (FLAT_EDGE * Math.min(...radii)))));
}

function pushSurfaceLine(out: VertexBuffer, a: Vec3, b: Vec3, radii?: Vec3, steps?: number): void {
  const n = steps ?? (radii ? edgeSteps(dist(a, b), radii) : 1);
  let start = a;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const end = i === n ? b : onReference([
      (1 - t) * a[0] + t * b[0], (1 - t) * a[1] + t * b[1], (1 - t) * a[2] + t * b[2],
    ], radii!);
    push(out, start, end);
    start = end;
  }
}

function pushSurfaceTri(out: VertexBuffer, a: Vec3, b: Vec3, c: Vec3, radii?: Vec3, steps?: number): void {
  if (!radii) {
    // An irregular body has no reference ellipsoid to place additional
    // vertices on. Preserve the known intercepts and let terrain occlude it.
    push(out, a, b, c);
    return;
  }
  const n = steps ?? edgeSteps(Math.max(dist(a, b), dist(b, c), dist(c, a)), radii);
  const at = (i: number, j: number): Vec3 => {
    if (i === n) return b;
    if (j === n) return c;
    if (i === 0 && j === 0) return a;
    const wb = i / n;
    const wc = j / n;
    const wa = 1 - wb - wc;
    const p: Vec3 = [
      wa * a[0] + wb * b[0] + wc * c[0],
      wa * a[1] + wb * b[1] + wc * c[1],
      wa * a[2] + wb * b[2] + wc * c[2],
    ];
    return onReference(p, radii);
  };
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n - i; j++) {
      push(out, at(i, j), at(i + 1, j), at(i, j + 1));
      if (j < n - i - 1) push(out, at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
    }
  }
}

const dist = (p: Vec3, q: Vec3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/**
 * One group's settled geometry, every `stride`-th sample (and the last).
 * Discrete footprints are each outlined and filled. A swath is outlined per
 * drawn sample and filled as strips between consecutive drawn samples, with a
 * fan only at each end of a contiguous run — the strips already sweep
 * everything between. Two drawn samples are joined only if every sample
 * between them exists: a gap is never bridged, at any stride.
 */
/** How many of a group's first `n` samples are drawn at `stride`. */
function drawnCount(n: number, stride: number): number {
  return n === 0 ? 0 : Math.ceil(n / stride) + ((n - 1) % stride === 0 ? 0 : 1);
}

/**
 * One group's settled geometry, every `stride`-th sample (and the last).
 * Discrete footprints are each outlined and filled. A swath is outlined per
 * drawn sample and filled as strips between consecutive drawn samples, with a
 * fan only at each end of a contiguous run — the strips already sweep
 * everything between. Two drawn samples are joined only if every sample
 * between them exists: a gap is never bridged, at any stride. Stops as soon
 * as either buffer overflows, and returns how many samples it drew.
 */
function addGroup(progress: GroupProgress, n: number, stride: number, lines: VertexBuffer, tris: VertexBuffer, radii?: Vec3): number {
  const prints = progress.prints;
  const drawn: number[] = [];
  for (let i = 0; i < n; i += stride) drawn.push(i);
  if (n > 0 && drawn[drawn.length - 1] !== n - 1) drawn.push(n - 1);
  const joined = (a: number, b: number) => {
    for (let k = a; k <= b; k++) if (!prints[k] || prints[k]?.contour) return false;
    return true;
  };
  for (let d = 0; d < drawn.length; d++) {
    if (lines.overflowed || tris.overflowed) return d;
    const i = drawn[d]!;
    const fp = prints[i];
    if (!fp) continue;
    const lineStart = lines.count;
    const fillStart = tris.count;
    if (!progress.swath) {
      addFootprint(fp, lines, tris, radii);
    } else {
      const prev = d > 0 && joined(drawn[d - 1]!, i) ? prints[drawn[d - 1]!]! : null;
      const next = d < drawn.length - 1 && joined(i, drawn[d + 1]!);
      addFootprint(fp, lines, prev && next ? null : tris, radii);
      if (prev) addSwathStrip(prev, fp, tris, radii);
    }
    if (lines.overflowed || tris.overflowed) {
      lines.count = lineStart;
      tris.count = fillStart;
      return d;
    }
  }
  return drawn.length;
}

/** Outline and optional fan fill share the closed contour when available.
 *  In the sampled DSK path, a missing ray still breaks the outline. */
function addFootprint(fp: Footprint, lines: VertexBuffer, tris: VertexBuffer | null, radii?: Vec3): void {
  const b = fp.contour ?? fp.boundary;
  const hits = b.filter((p): p is Vec3 => p !== null);
  if (hits.length < 2) return;
  for (let i = 0; i < b.length; i++) {
    const p = b[i];
    const q = b[(i + 1) % b.length];
    if (p && q) pushSurfaceLine(lines, p, q, radii);
  }
  if (!tris) return;
  const centre = footprintCenter(fp, hits, radii);
  for (let i = 0; i < b.length; i++) {
    const p = b[i];
    const q = b[(i + 1) % b.length];
    if (p && q) pushSurfaceTri(tris, centre, p, q, radii);
  }
}

/** The ground swept between two consecutive footprints: each boundary edge
 *  joined to its successor, so a continuous group fills in as a swath. */
function addSwathStrip(a: Footprint, b: Footprint, tris: VertexBuffer, radii?: Vec3): void {
  const n = Math.min(a.boundary.length, b.boundary.length);
  for (let i = 0; i < n; i++) {
    const a0 = a.boundary[i];
    const a1 = a.boundary[(i + 1) % n];
    const b0 = b.boundary[i];
    const b1 = b.boundary[(i + 1) % n];
    if (a0 && a1 && b0 && b1) {
      pushSurfaceTri(tris, a0, a1, b1, radii);
      pushSurfaceTri(tris, a0, b1, b0, radii);
    }
  }
}

/** Drop WKT's repeated closing vertex. */
function openRing(ring: readonly LonLat[]): LonLat[] {
  const r = [...ring];
  if (r.length > 1 && r[0]![0] === r[r.length - 1]![0] && r[0]![1] === r[r.length - 1]![1]) r.pop();
  return r;
}

/**
 * A given lon/lat polygon with its holes: every ring outlined, and the area
 * between them filled — triangulated in a plane tangent at the polygon's
 * centre (longitudes unwrapped about it), then laid on the surface. A hole
 * stays a hole.
 */
function addPolygon(
  outerRing: readonly LonLat[],
  holeRings: readonly (readonly LonLat[])[],
  radii: Vec3,
  lines: VertexBuffer,
  tris: VertexBuffer,
): PickShape | null {
  const surface = (ring: readonly LonLat[]) => openRing(ring).map(([lon, lat]) => lonLatToBodyFixed(lon, lat, radii));
  const outer = surface(outerRing);
  const holes = holeRings.map(surface).filter(ring => ring.length >= 3);
  const frame = frameFor(outer);
  if (!frame) return null;
  // Use the same tangent plane for triangulation and containment. A ring of
  // constant latitude can enclose a pole while being collinear in lon/lat.
  const flatten = (ring: Vec3[]) => ring.map(point => new THREE.Vector2(...project(frame, point)));
  const projectedOuter = flatten(outer);
  const projectedHoles = holes.map(flatten);
  const faces = THREE.ShapeUtils.triangulateShape(projectedOuter, projectedHoles);
  const all = [outer, ...holes].flat();
  // Neighboring triangles and outline strokes must use the same samples
  // along shared edges. Independent subdivision can leave visible seams.
  const longest = faces.reduce((edge, [a, b, c]) =>
    Math.max(edge, dist(all[a]!, all[b]!), dist(all[b]!, all[c]!), dist(all[c]!, all[a]!)), 0);
  const steps = edgeSteps(longest, radii);
  for (const ring of [outer, ...holes]) {
    for (let i = 0; i < ring.length && !lines.overflowed; i++) {
      pushSurfaceLine(lines, ring[i]!, ring[(i + 1) % ring.length]!, radii, steps);
    }
  }
  for (const [a, b, c] of faces) {
    if (lines.overflowed || tris.overflowed) break;
    pushSurfaceTri(tris, all[a]!, all[b]!, all[c]!, radii, steps);
  }
  const coords = (ring: THREE.Vector2[]) => ring.flatMap(p => [p.x, p.y]);
  return { ...frame, outer: coords(projectedOuter), holes: projectedHoles.map(coords) };
}

function centroid(pts: Vec3[]): Vec3 {
  const c: Vec3 = [0, 0, 0];
  for (const p of pts) {
    c[0] += p[0] / pts.length;
    c[1] += p[1] / pts.length;
    c[2] += p[2] / pts.length;
  }
  return c;
}

// ── picking: footprints as surface shapes ───────────────────────────────────

/**
 * A footprint (or a swath segment) as something a surface point can be tested
 * against: a bounding cap (centre direction, cosine of its angular radius) for
 * a cheap reject, then a polygon in the plane tangent at the centre (gnomonic,
 * so great-circle edges stay straight), with holes.
 */
interface PickCap {
  c: Vec3;
  cosRadius: number;
}

interface TangentPickShape extends PickCap {
  u: Vec3;
  v: Vec3;
  outer: number[];
  holes: number[][];
}

type PickShape = TangentPickShape | (PickCap & { sectors: [Vec3, Vec3, Vec3][] });

const unit3 = (p: Vec3): Vec3 => {
  const l = Math.hypot(p[0], p[1], p[2]);
  return [p[0] / l, p[1] / l, p[2] / l];
};
const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

const signed = (p: Vec3, sign: number): Vec3 => [sign * p[0], sign * p[1], sign * p[2]];

function hitsOf(fp: Footprint): Vec3[] {
  return fp.contour ?? fp.boundary.filter((p): p is Vec3 => p !== null);
}

function footprintCenter(fp: Footprint, hits: Vec3[], radii?: Vec3): Vec3 {
  if (fp.interior) return fp.interior;
  if (fp.boresight) return fp.boresight;
  const center = centroid(hits);
  return radii ? onReference(center, radii) : center;
}

function footprintPickShapes(fp: Footprint, radii?: Vec3): PickShape[] {
  const hits = hitsOf(fp);
  if (hits.length < 2) return [];
  if (fp.contour) {
    // A distant full disk reaches almost a hemisphere. Test the same spherical
    // fan as the fill, without depending on a well-conditioned tangent plane.
    const c = unit3(footprintCenter(fp, hits, radii));
    const directions = hits.map(unit3);
    const spokes = directions.map(p => cross3(c, p));
    const sectors: [Vec3, Vec3, Vec3][] = [];
    let cosRadius = 1;
    for (let i = 0; i < directions.length; i++) {
      const p = directions[i]!;
      const j = (i + 1) % directions.length;
      const edge = cross3(p, directions[j]!);
      const sign = Math.sign(dot3(edge, c));
      if (!sign) continue;
      sectors.push([signed(spokes[i]!, sign), signed(edge, sign), signed(spokes[j]!, -sign)]);
      cosRadius = Math.min(cosRadius, dot3(c, p));
    }
    return sectors.length ? [{ c, cosRadius: cosRadius < 0 ? -1 : cosRadius, sectors }] : [];
  }
  if (fp.complete) {
    const shape = hullShape(hits);
    return shape ? [shape] : [];
  }
  const center = footprintCenter(fp, hits, radii);
  return fp.boundary.flatMap((p, i) => {
    const q = fp.boundary[(i + 1) % fp.boundary.length];
    const sector = p && q ? hullShape([center, p, q]) : null;
    return sector ? [sector] : [];
  });
}

/** A tangent frame at the mean direction of `pts`, and the cap that bounds them. */
function frameFor(pts: Vec3[]): Pick<TangentPickShape, 'c' | 'cosRadius' | 'u' | 'v'> | null {
  if (pts.length < 3) return null;
  const sum: Vec3 = [0, 0, 0];
  for (const p of pts) {
    const d = unit3(p);
    sum[0] += d[0]; sum[1] += d[1]; sum[2] += d[2];
  }
  const c = unit3(sum);
  const ref: Vec3 = Math.abs(c[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = unit3(cross3(ref, c));
  const v = cross3(c, u);
  let cosRadius = 1;
  for (const p of pts) cosRadius = Math.min(cosRadius, dot3(unit3(p), c));
  if (!(cosRadius > 0)) return null; // wider than a hemisphere: no tangent plane holds it
  return { c, cosRadius, u, v };
}

function project(f: Pick<TangentPickShape, 'c' | 'u' | 'v'>, p: Vec3): [number, number] {
  const k = dot3(p, f.c);
  return [dot3(p, f.u) / k, dot3(p, f.v) / k];
}

/** The convex hull of footprint points: one footprint, or the sweep between two. */
function hullShape(pts: Vec3[]): PickShape | null {
  const f = frameFor(pts);
  if (!f) return null;
  const q = pts.map((p) => project(f, p)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o: number[], a: number[], b: number[]) => (a[0]! - o[0]!) * (b[1]! - o[1]!) - (a[1]! - o[1]!) * (b[0]! - o[0]!);
  const lower: [number, number][] = [];
  for (const p of q) {
    while (lower.length >= 2 && turn(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = q.length - 1; i >= 0; i--) {
    const p = q[i]!;
    while (upper.length >= 2 && turn(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  return hull.length >= 3 ? { ...f, outer: hull.flat(), holes: [] } : null;
}

/** Even-odd point-in-polygon on a flat [x0, y0, x1, y1, …] ring. */
function inRing(ring: number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i]!, yi = ring[i + 1]!, xj = ring[j]!, yj = ring[j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function shapeContains(sh: PickShape, p: Vec3): boolean {
  if (dot3(p, sh.c) < sh.cosRadius) return false;
  if ('sectors' in sh) return sh.sectors.some(sector => sector.every(normal => dot3(p, normal) >= -1e-12));
  const [x, y] = project(sh, p);
  return inRing(sh.outer, x, y) && !sh.holes.some((h) => inRing(h, x, y));
}

/**
 * A group's pick shapes, for exactly what `addGroup` draws at `stride`: each
 * drawn discrete footprint; for a swath, the hull of each joined pair of drawn
 * samples (the sweep between them), or the lone footprint of an isolated one.
 * Never across a gap.
 */
function groupPickShapes(progress: GroupProgress, n: number, stride: number, accepted: number, radii?: Vec3): { shape: PickShape; index: number }[] {
  const prints = progress.prints;
  const drawn: number[] = [];
  for (let i = 0; i < n; i += stride) drawn.push(i);
  if (n > 0 && drawn[drawn.length - 1] !== n - 1) drawn.push(n - 1);
  const joined = (a: number, b: number) => {
    for (let k = a; k <= b; k++) if (!prints[k] || prints[k]?.contour) return false;
    return true;
  };
  const shapes: { shape: PickShape; index: number }[] = [];
  for (let d = 0; d < accepted; d++) {
    const fp = prints[drawn[d]!];
    if (!fp) continue;
    const prevJoined = progress.swath && d > 0 && joined(drawn[d - 1]!, drawn[d]!);
    const nextJoined = progress.swath && d < drawn.length - 1 && joined(drawn[d]!, drawn[d + 1]!);
    const index = drawn[d]!;
    if (prevJoined) {
      const shape = hullShape([...hitsOf(prints[drawn[d - 1]!]!), ...hitsOf(fp)]);
      if (shape) shapes.push({ shape, index });
    } else if (!nextJoined) {
      for (const shape of footprintPickShapes(fp, radii)) shapes.push({ shape, index });
    }
  }
  return shapes;
}
