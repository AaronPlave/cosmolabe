import { usableSpans, type CoverageInventory } from './coverage-inventory.js';
import type { SurfaceRasterDefinition } from './catalog/SurfaceRaster.js';
import { MissionActivityStore } from './MissionActivity.js';
import { StateUnavailableError, type StateAvailability, type StateDependency, type UnavailableReason } from './availability.js';
import { surfaceTrajectoryAvailability, type SurfaceTrajectoryAvailability } from './geometry/surface-trajectory.js';
import type { TerrainDatum } from './geographic/coordinates.js';
import type { SpiceInstance } from './spice-injection.js';
import { invalidateSpiceCoverage, invalidateSpiceFrames } from './trajectories/SpiceTrajectory.js';
import type { CartesianState } from './trajectories/Trajectory.js';
import { Body } from './Body.js';
import { timelineExtent, type TimelineExtent } from './timeline-extent.js';
import { CatalogLoader } from './catalog/CatalogLoader.js';
import type { CatalogJson, CatalogLoaderOptions, ViewpointDefinition, TrajectoryFactory, RotationFactory } from './catalog/CatalogLoader.js';
import type { CosmolabePlugin } from './plugins/Plugin.js';
import type { Vec3 } from './kinematics.js';
import type { Quaternion, RotationModel } from './rotations/RotationModel.js';
import { composeBodyToWorldQuat } from './kinematics.js';
import {
  BODY_FIXED,
  FrameRegistry,
  WORLD_FRAME,
  normalizeFrameKey,
} from './frames/FrameRegistry.js';
import { EventBus } from './events/EventBus.js';
import { mat3Mul, mat3ToQuat, mat3Transpose, mat3Vec, quatToMat3 } from './frames/mat3.js';
import type { UniverseEventMap } from './events/EventTypes.js';
import { StateStore } from './state/StateStore.js';
import type { UniverseState } from './state/StateTypes.js';
import { DEFAULT_UNIVERSE_STATE } from './state/StateTypes.js';
import { GeographicLayerStore, geographicLayersFromFiles } from './geographic/loading.js';
import type { GeographicLayerLoad } from './geographic/model.js';

export interface UniverseOptions {
  /** Resolve trajectory data files (e.g. .xyzv). Return file text content or undefined. */
  resolveFile?: (source: string) => string | undefined;
  /** Resolve binary data files (e.g. .cheb). Return raw bytes or undefined. */
  resolveFileBinary?: (source: string) => ArrayBuffer | undefined;
  /** Custom trajectory factories keyed by type string. */
  trajectoryFactories?: Record<string, TrajectoryFactory>;
  /** Custom rotation factories keyed by type string. */
  rotationFactories?: Record<string, RotationFactory>;
}

export class Universe {
  readonly activities = new MissionActivityStore();
  readonly geographicLayers = new GeographicLayerStore();
  private readonly missionExtents = new Map<string, readonly [number, number]>();
  private readonly rasterCatalogs = new Map<string, SurfaceRasterDefinition[]>();
  get surfaceRasters(): readonly SurfaceRasterDefinition[] { return [...this.rasterCatalogs.values()].flat(); }
  private geographicCatalogOwners = new WeakMap<CatalogJson, string>();
  private nextGeographicCatalogOwner = 0;
  private bodies = new Map<string, Body>();
  private _viewpoints: ViewpointDefinition[] = [];
  private _defaultViewpoint?: string;
  private currentEt = 0;
  private plugins: CosmolabePlugin[] = [];
  private readonly spice?: SpiceInstance;
  private readonly resolveFile?: (source: string) => string | undefined;
  private readonly resolveFileBinary?: (source: string) => ArrayBuffer | undefined;
  private readonly trajectoryFactories?: Record<string, TrajectoryFactory>;
  private readonly rotationFactories?: Record<string, RotationFactory>;

  readonly events = new EventBus<UniverseEventMap>();
  readonly state: StateStore<UniverseState>;
  /** Named frames and the rotations between them, wired to this universe's
   *  SPICE instance and to its bodies' rotation models (`IAU_<BODY>`).
   *  Register app-defined frames here. */
  readonly frames: FrameRegistry;
  /** Normalized body name → body, for `IAU_<BODY>` lookups; rebuilt lazily. */
  private frameKeyIndex?: Map<string, Body>;
  /** Exact rotation-target frame names, rebuilt with the body index. */
  private bodyFixedFrameKeys?: Set<string>;

  constructor(spice?: SpiceInstance, options?: UniverseOptions) {
    this.spice = spice;
    this.resolveFile = options?.resolveFile;
    this.resolveFileBinary = options?.resolveFileBinary;
    this.trajectoryFactories = options?.trajectoryFactories;
    this.rotationFactories = options?.rotationFactories;
    this.state = new StateStore<UniverseState>({ ...DEFAULT_UNIVERSE_STATE });
    this.frames = new FrameRegistry({
      spice,
      bodyRotation: (key) => this.bodyRotationByFrameKey(key),
      isBodyFixedFrame: (name) => this.isDeclaredBodyFixedFrame(name),
    });
  }

  private bodyRotationByFrameKey(key: string): RotationModel | undefined {
    if (!this.frameKeyIndex) {
      this.frameKeyIndex = new Map();
      for (const b of this.bodies.values()) {
        const k = normalizeFrameKey(b.name);
        if (!this.frameKeyIndex.has(k)) this.frameKeyIndex.set(k, b);
      }
    }
    return this.frameKeyIndex.get(key)?.rotation;
  }

  private isDeclaredBodyFixedFrame(name: string): boolean {
    if (!this.bodyFixedFrameKeys) {
      this.bodyFixedFrameKeys = new Set();
      for (const body of this.bodies.values()) {
        if (body.rotation?.bodyFixedFrame) this.bodyFixedFrameKeys.add(normalizeFrameKey(body.rotation.bodyFixedFrame));
      }
    }
    return this.bodyFixedFrameKeys.has(normalizeFrameKey(name));
  }

  private invalidateBodyFrameTargets(): void {
    this.frameKeyIndex = undefined;
    this.bodyFixedFrameKeys = undefined;
    this.frames.invalidateBodyFrameClassification();
  }

  loadCatalog(json: CatalogJson, options?: { source?: string; geographicLayers?: readonly GeographicLayerLoad[] }): void {
    const loaderOpts: CatalogLoaderOptions = {
      spice: this.spice,
      resolveFile: this.resolveFile,
      resolveFileBinary: this.resolveFileBinary,
      trajectoryFactories: this.trajectoryFactories,
      rotationFactories: this.rotationFactories,
      frames: this.frames,
    };
    const loader = new CatalogLoader(loaderOpts);
    const result = loader.load(json);

    let geographicOwner = options?.source ?? json.name ?? this.geographicCatalogOwners.get(json);
    if (geographicOwner === undefined) {
      geographicOwner = `anonymous-catalog:${++this.nextGeographicCatalogOwner}`;
      this.geographicCatalogOwners.set(json, geographicOwner);
    }
    this.activities.replace(geographicOwner, result.activities, json.activities !== undefined);
    if (result.missionExtent) this.missionExtents.set(geographicOwner, result.missionExtent);
    else this.missionExtents.delete(geographicOwner);
    const definitions = Array.isArray(json.surfaceRasters) ? json.surfaceRasters : [];
    const rasters = definitions.flatMap(definition => {
      if (!definition || typeof definition.id !== 'string' || typeof definition.source !== 'string' ||
        !Array.isArray(definition.colorScale) || definition.colorScale.length < 2) return [];
      try {
        const source = new URL(definition.source, options?.source);
        if (source.protocol === 'https:' || source.protocol === 'http:') return [{ ...definition, source: source.href }];
      } catch { /* Relative URLs require a URL-backed catalog. */ }
      console.warn(`[Cosmolabe] surface raster "${definition.id}": unresolved HTTP source`);
      return [];
    });
    this.rasterCatalogs.set(geographicOwner, rasters);

    for (const body of result.bodies) {
      // If a body with this name already exists (e.g. brought in by a `require`d
      // catalog and now being overridden), splice it out of its previous parent's
      // children before installing the replacement — otherwise the old reference
      // lingers and consumers see two bodies with the same name in the tree.
      const existing = this.bodies.get(body.name);
      if (existing && existing.parentName) {
        const oldParent = this.bodies.get(existing.parentName);
        if (oldParent) {
          const idx = oldParent.children.indexOf(existing);
          if (idx >= 0) oldParent.children.splice(idx, 1);
        }
      }

      this.bodies.set(body.name, body);
      this.wireBodyChangeCallback(body);
      if (body.parentName) {
        const parent = this.bodies.get(body.parentName);
        if (parent) parent.children.push(body);
      }
    }
    this.invalidateBodyFrameTargets();

    for (const vp of result.viewpoints) {
      this._viewpoints.push(vp);
    }

    if (result.defaultViewpoint) {
      this._defaultViewpoint = result.defaultViewpoint;
    }

    const geographicLoads = options?.geographicLayers ?? geographicLayersFromFiles(json, this.resolveFile, options?.source, geographicOwner);
    this.geographicLayers.replaceCatalog(geographicOwner, geographicLoads);
    for (const load of geographicLoads) {
      for (const diagnostic of load.diagnostics.slice(0, 5)) {
        console.warn(`[Cosmolabe] geographic layer "${load.id}": ${diagnostic.message}`);
      }
      if (load.diagnostics.length > 5) console.warn(`[Cosmolabe] geographic layer "${load.id}": ${load.diagnostics.length} diagnostics in geographicLayers.loads`);
    }
    this.events.emit('geographic:changed', {});
    this.events.emit('catalog:loaded', { name: json.name });

    for (const plugin of this.plugins) {
      plugin.onUniverseLoaded?.(this);
    }
  }

  addBody(body: Body): void {
    this.bodies.set(body.name, body);
    this.invalidateBodyFrameTargets();
    this.wireBodyChangeCallback(body);
    if (body.parentName) {
      const parent = this.bodies.get(body.parentName);
      if (parent) parent.children.push(body);
    }
    this.events.emit('body:added', { body });
  }

  private wireBodyChangeCallback(body: Body): void {
    body.onChange = (b, field) => {
      if (field === 'trajectory') {
        this.events.emit('body:trajectoryChanged', { body: b });
      } else if (field === 'rotation') {
        this.invalidateBodyFrameTargets();
        this.events.emit('body:rotationChanged', { body: b });
      }
    };
  }

  removeBody(name: string): boolean {
    const body = this.bodies.get(name);
    if (!body) return false;
    this.bodies.delete(name);
    this.invalidateBodyFrameTargets();
    this.events.emit('body:removed', { bodyName: name });
    return true;
  }

  getBody(name: string): Body | undefined {
    return this.bodies.get(name);
  }

  getAllBodies(): Body[] {
    return Array.from(this.bodies.values());
  }

  getRootBodies(): Body[] {
    return this.getAllBodies().filter(b => !b.parentName || !this.bodies.has(b.parentName));
  }

  get viewpoints(): readonly ViewpointDefinition[] { return this._viewpoints; }
  /** Name of the viewpoint to apply as the initial camera view (from catalog `defaultViewpoint`) */
  get defaultViewpoint(): string | undefined { return this._defaultViewpoint; }

  get time(): number { return this.currentEt; }
  get spiceInstance(): SpiceInstance | undefined { return this.spice; }

  /**
   * Frame or C-kernels changed and SPKs did not (a CK-only commit in a
   * streamed scene): re-read frame definitions, CK structures and CK coverage,
   * without touching SPK coverage or anything built from it.
   */
  invalidateFrameKernels(): void {
    if (this.spice) invalidateSpiceFrames(this.spice);
    this.frames.invalidate();
  }

  /** Notify the scene after furnishing or unloading kernels in its live SPICE pool. */
  invalidateKernelPool(): void {
    if (this.spice) invalidateSpiceCoverage(this.spice);
    this.frames.invalidate();
    this.events.emit('kernels:changed', {});
  }

  setTime(et: number): void {
    this.currentEt = et;
    this.events.emit('time:change', { et });
    for (const plugin of this.plugins) {
      plugin.onTimeChange?.(et, this);
    }
  }

  use(plugin: CosmolabePlugin): void {
    this.plugins.push(plugin);
    if (this.bodies.size > 0) {
      plugin.onUniverseLoaded?.(this);
    }
  }

  /** Forget a plugin without disposing it (its owner disposes it). Unknown plugins are ignored. */
  unuse(plugin: CosmolabePlugin): void {
    const index = this.plugins.indexOf(plugin);
    if (index >= 0) this.plugins.splice(index, 1);
  }

  /**
   * The span to offer as the whole timeline: the mission's, where the scene has
   * one, not everything a kernel happens to cover. See {@link TimelineExtent}.
   */
  getTimelineExtent(): TimelineExtent | undefined {
    return timelineExtent(this.bodies.values(), this.activities.list(), [...this.missionExtents.values()], this.getTimeRange(), this.spice);
  }

  /** Compute the time range covered by all loaded body trajectories.
   *  Returns [minEt, maxEt] or undefined if no bodies have finite time bounds.
   *  Prefers narrow mission-specific ranges over broad planetary ephemeris coverage.
   *  This is about data; a timeline wants {@link getTimelineExtent}. */
  getTimeRange(): [number, number] | undefined {
    // Collect per-body time spans
    const spans: [number, number][] = [];
    for (const body of this.bodies.values()) {
      const s = body.trajectory.startTime;
      const e = body.trajectory.endTime;
      if (s !== undefined && e !== undefined) {
        spans.push([s, e]);
      }
    }
    for (const activity of this.activities.list()) spans.push([activity.start, activity.end]);
    if (spans.length === 0) return undefined;

    // Separate narrow (mission-specific) from wide (planetary ephemeris) spans.
    // Planetary kernels like de440s.bsp cover centuries via spkcov; mission SPKs
    // and catalog-declared time bounds cover the actual window of interest.
    const WIDE_THRESHOLD = 100 * 365.25 * 86400; // 100 years in seconds
    const narrow = spans.filter(([s, e]) => (e - s) < WIDE_THRESHOLD);
    const active = narrow.length > 0 ? narrow : spans;

    let min = Infinity;
    let max = -Infinity;
    for (const [s, e] of active) {
      if (s < min) min = s;
      if (e > max) max = e;
    }
    return [min, max];
  }

  /** The frame a body's `stateAt(et)` position is in, resolved for `et`:
   *  `BODY_FIXED` becomes the active parent's `IAU_<PARENT>` frame. */
  frameOf(body: Body | string, et: number): string {
    const b = typeof body === 'string' ? this.getBody(body) : body;
    if (!b) return WORLD_FRAME;
    return this.resolveFrame(b.frameAt(et), b.activeParentAt(et));
  }

  /** Resolve a frame name relative to a center: `BODY_FIXED` means the
   *  center's body-fixed frame; every other name is returned canonicalized. */
  resolveFrame(frame: string, centerName: string | undefined): string {
    const canonical = this.frames.canonicalName(frame);
    if (canonical !== BODY_FIXED) return canonical;
    return centerName ? this.frames.bodyFixedFrameFor(centerName) : BODY_FIXED;
  }

  /** Placement diagnostics for absolute surface inputs; never modifies samples. */
  surfaceTrajectoryStatus(bodyName: string, et: number, surface: { frame: string; datum: TerrainDatum; terrainRevision?: string }): SurfaceTrajectoryAvailability | undefined {
    const body = this.getBody(bodyName);
    const provenance = body?.surfaceTrajectory;
    if (!body || !provenance) return undefined;
    const result = surfaceTrajectoryAvailability(provenance, surface, this.frames, et);
    if (!this.surfaceTrajectoryFrameAgrees(body, et)) {
      result.kind = 'unavailable';
      result.diagnostics.push({ code: 'frame-disagreement', message: `Trajectory frame declarations (${this.frameOf(body, et)}, ${body.declaredFrame ?? 'intrinsic'}) disagree with provenance ${provenance.frame}. Placement withheld.` });
    }
    return result;
  }

  /** Shared marker/path gate. Explicit arc context must be used when sampling
   * an inactive composite arc, rather than the body's active arc at that epoch. */
  trajectoryPlacementAvailable(body: Body | string, et: number, sample?: { frame: string; centerName?: string }): boolean {
    const b = typeof body === 'string' ? this.getBody(body) : body;
    if (!b) return false;
    if (!b.surfaceTrajectory) return true;
    try {
      return this.surfaceTrajectoryFrameAgrees(b, et, sample) && this.frames.isResolvable(b.surfaceTrajectory.frame, et);
    } catch { return false; }
  }

  private surfaceTrajectoryFrameAgrees(body: Body, et: number, sample?: { frame: string; centerName?: string }): boolean {
    const provenance = body.surfaceTrajectory;
    const center = sample ? sample.centerName : body.activeParentAt(et);
    const frame = sample ? this.resolveFrame(sample.frame, center) : this.frameOf(body, et);
    return !provenance || (this.frames.sameFrame(frame, provenance.frame) &&
      (!body.declaredFrame || this.frames.sameFrame(this.resolveFrame(body.declaredFrame, center), provenance.frame)));
  }

  private transformPosition(position: Vec3, from: string, to: string, et: number): Vec3 {
    // Explicit lunar realizations need an FK and binary PCK. Missing coverage
    // cannot turn a rotating surface location into an inertial position.
    return /^(MOON_ME|MOON_PA)(_|$)/i.test(from) || /^(MOON_ME|MOON_PA)(_|$)/i.test(to)
      ? this.frames.transformRequired(position, from, to, et)
      : this.frames.transform(position, from, to, et);
  }

  /** Re-express a center-relative position given in `frame` in the scene frame
   *  (ECLIPJ2000). This is the per-leg step of `absolutePositionOf` with the
   *  sum left out — what a trail sampler needs to draw a body's offset from
   *  its center in the same frame the marker is placed in. */
  toWorldFrame(position: Vec3, frame: string, centerName: string | undefined, et: number): Vec3 {
    return this.transformPosition(position, this.resolveFrame(frame, centerName), WORLD_FRAME, et);
  }

  /** A body's body → world (ECLIPJ2000) orientation quaternion `[w, x, y, z]`
   *  at `et`, composed through this universe's frame registry — so a rotation
   *  stated in a catalog-declared or SPICE frame orients the mesh exactly as
   *  `absolutePositionOf` positions it. Undefined when the body has no
   *  rotation model or it cannot be evaluated at `et`. */
  bodyToWorldQuat(body: Body | string, et: number): Quaternion | undefined {
    const b = typeof body === 'string' ? this.getBody(body) : body;
    const rotation = b?.rotation;
    if (!rotation) return undefined;
    let q: Quaternion;
    try {
      q = rotation.rotationAt(et);
    } catch (err) {
      if (err instanceof StateUnavailableError) return undefined;
      throw err;
    }
    return composeBodyToWorldQuat(q, rotation.sourceFrame, WORLD_FRAME, et, this.frames);
  }

  /**
   * A body's state as an external system states it: position relative to
   * `center` (default: its active parent) and attitude, both in `frame`
   * (default ECLIPJ2000). `attitude` is the scalar-first quaternion that
   * transforms vector coordinates from `frame` to the body frame
   * (v_body = q ⊗ v_frame ⊗ q*), the convention `RotationModel` uses. A part
   * that cannot be evaluated is null, with the reason in `availability`.
   */
  stateIn(bodyName: string, et: number, opts: { frame?: string; center?: string } = {}): {
    position: Vec3 | null;
    attitude: Quaternion | null;
    availability: { position: StateAvailability; attitude?: StateAvailability };
  } {
    const frame = opts.frame ?? WORLD_FRAME;
    const own = this.stateAvailability(bodyName, et);
    const body = this.getBody(bodyName);
    const center = opts.center ?? body?.activeParentAt(et);
    // A requested frame or centre that cannot be evaluated is reported as the
    // reason, never as available-but-null.
    const refused = (a: StateAvailability, reason: UnavailableReason, message: string): StateAvailability =>
      ({ ...a, available: false, reason, message });
    let worldToFrame: ReturnType<FrameRegistry['rotation']>;
    try { worldToFrame = this.frames.rotation(WORLD_FRAME, frame, et); } catch { worldToFrame = undefined; }
    const noFrame = `Frame ${frame} cannot be resolved at this epoch.`;
    let position: Vec3 | null = null;
    let positionAvailability = own.position;
    if (own.position.available) {
      const p = this.absolutePositionOf(bodyName, et);
      const c = center ? this.absolutePositionOf(center, et) : [0, 0, 0];
      if (center && !this.getBody(center)) positionAvailability = refused(own.position, 'unbound', `No body named ${center} to measure from.`);
      else if (!c.every(Number.isFinite)) positionAvailability = refused(own.position, 'dependency', `The position of ${center} is unavailable at this epoch.`);
      else if (!worldToFrame) positionAvailability = refused(own.position, 'error', noFrame);
      else {
        const v = mat3Vec(worldToFrame, [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);
        if (v.every(Number.isFinite)) position = v;
        else positionAvailability = refused(own.position, 'error', 'The position is not finite in the requested frame.');
      }
    }
    let attitude: Quaternion | null = null;
    let attitudeAvailability = own.attitude;
    if (own.attitude?.available) {
      const bodyToWorld = this.bodyToWorldQuat(bodyName, et);
      if (!bodyToWorld) attitudeAvailability = refused(own.attitude, 'dependency', `The frame ${body?.rotation?.sourceFrame ?? 'of this attitude'} cannot be related to the scene at this epoch.`);
      else if (!worldToFrame) attitudeAvailability = refused(own.attitude, 'error', noFrame);
      else {
        // v_frame = M · R_bw · v_body, so frame → body is its transpose.
        attitude = mat3ToQuat(mat3Transpose(mat3Mul(worldToFrame, quatToMat3(bodyToWorld))));
      }
    }
    return { position, attitude, availability: { position: positionAvailability, attitude: attitudeAvailability } };
  }

  /**
   * Whether a body's position and attitude can be evaluated at `et`, and why
   * not — the one answer the renderer, inspector and host reads share.
   * Coverage-aware models (`availabilityAt`) give their own reasons; for the
   * rest, a NaN position or a throwing rotation is reported as unavailable.
   * A body whose own state is fine but whose parent chain is not reports
   * `dependency`. `attitude` is undefined for a body with no rotation model.
   */
  stateAvailability(bodyName: string, et: number): { position: StateAvailability; attitude?: StateAvailability } {
    const body = this.getBody(bodyName);
    if (!body) return { position: { available: false, reason: 'unbound', message: `No body named ${bodyName}.`, epoch: et } };
    const evaluated = body.trajectory.stateWithAvailabilityAt?.(et);
    let position = evaluated?.availability ?? body.trajectory.availabilityAt?.(et)
      ?? (isNaN(body.stateAt(et).position[0]) ? { available: false, message: 'Ephemeris unavailable at this epoch.' } : { available: true });
    if (position.available) {
      const absolute = evaluated?.state
        ? this.resolveAbsolutePosition(bodyName, et, 'scientific', evaluated.state)
        : this.absolutePositionOf(bodyName, et);
      if (isNaN(absolute[0])) {
        // Name the body in the placement chain that fails, with its own
        // structured answer (not loaded, loading, failed, outside coverage),
        // so a dependency never reads as a bare "unavailable" (#344).
        const blocker = this.placementBlocker(body, et);
        position = blocker
          ? {
            ...position, available: false, reason: 'dependency',
            message: `${body.name}'s own state is available, but ${blocker.body}, which it is placed relative to, is not${blocker.availability.message ? `: ${blocker.availability.message}` : '.'}`,
            dependencies: [blocker],
          }
          : { ...position, available: false, reason: 'dependency', message: `${body.name}'s own state is available, but a body or frame it is placed relative to is not.` };
      }
    }
    const rotation = body.rotation;
    let attitude: StateAvailability | undefined;
    if (rotation) {
      attitude = rotation.availabilityAt?.(et);
      if (!attitude) {
        try {
          const q = rotation.rotationAt(et);
          attitude = q.every(Number.isFinite) ? { available: true } : { available: false, message: 'Rotation model returned a non-finite attitude.' };
        } catch (err) {
          attitude = { available: false, reason: err instanceof StateUnavailableError ? err.availability.reason : 'error', message: err instanceof Error ? err.message : String(err) };
        }
      }
    }
    // Every answer names the epoch it is about (#43), so a fault read later
    // (an inspector, a host, a bug report) still says when it was true.
    const stamp = (a: StateAvailability): StateAvailability => a.epoch === undefined ? { ...a, epoch: et } : a;
    return { position: stamp(position), attitude: attitude && stamp(attitude) };
  }

  /** The first body up `body`'s placement chain at `et` whose own position is unavailable, with its answer. */
  private placementBlocker(body: Body, et: number): StateDependency | null {
    const seen = new Set<string>([body.name]);
    let name = body.activeParentAt(et);
    while (name && !seen.has(name)) {
      seen.add(name);
      const parent = this.getBody(name);
      if (!parent) return { body: name, channel: 'position', availability: { available: false, reason: 'unbound', message: `No body named ${name}.`, epoch: et } };
      const t = parent.trajectory;
      const own = t.stateWithAvailabilityAt?.(et).availability ?? t.availabilityAt?.(et);
      const answer = own ?? (isNaN(parent.stateAt(et).position[0]) ? { available: false, message: 'Ephemeris unavailable at this epoch.' } : { available: true });
      if (!answer.available) return { body: parent.name, channel: 'position', availability: answer.epoch === undefined ? { ...answer, epoch: et } : answer };
      name = parent.activeParentAt(et);
    }
    return null;
  }

  /**
   * Where a body's position and attitude have data, as metadata only (#344):
   * each model's declared or held coverage, with no state evaluated, for
   * timelines. Models without an inventory: a known start and end is
   * `bounds`; none is an analytic model, `continuous`. `attitude` is
   * undefined for a body with no rotation model. A parent chain's coverage is
   * not folded in; exact-time reads (`stateAvailability`) still check it.
   */
  coverageInventory(bodyName: string): {
    position: CoverageInventory | null;
    attitude?: CoverageInventory;
    /** The body's own existence window (catalog startTime/endTime), when declared. */
    existence?: { start?: number; end?: number };
    /** The body its position is expressed relative to (static parent), when known. */
    center?: string;
  } {
    const body = this.getBody(bodyName);
    if (!body) return { position: null };
    const t = body.trajectory;
    // A trajectory with no inventory but declared bounds: data is declared
    // there, not shown to be resident. With neither, coverage is not
    // established (never assumed continuous and usable).
    const position = t.coverageInventory?.() ?? (t.startTime != null && t.endTime != null && t.endTime >= t.startTime
      ? { basis: 'bounds' as const, revision: `bounds:${t.startTime}:${t.endTime}`, spans: usableSpans([{ start: t.startTime, end: t.endTime }]) }
      : { basis: 'continuous' as const, revision: 'continuous', spans: [] });
    const r = body.rotation;
    const attitude = r ? r.coverageInventory?.() ?? { basis: 'continuous' as const, revision: 'continuous', spans: [] } : undefined;
    const existence = body.existsFrom != null || body.existsUntil != null
      ? { ...(body.existsFrom != null ? { start: body.existsFrom } : {}), ...(body.existsUntil != null ? { end: body.existsUntil } : {}) }
      : undefined;
    return { position, attitude, ...(existence ? { existence } : {}), ...(body.parentName ? { center: body.parentName } : {}) };
  }

  /** A body's position relative to its active parent, in the scene frame. */
  relativePositionInWorld(bodyName: string, et: number): Vec3 {
    const body = this.getBody(bodyName);
    if (!body || !this.trajectoryPlacementAvailable(body, et)) return [NaN, NaN, NaN];
    const p = body.stateAt(et).position;
    return this.transformPosition([p[0], p[1], p[2]], this.frameOf(body, et), WORLD_FRAME, et);
  }

  /**
   * Whether a body is in the scene at `et`: inside its own existence window
   * (catalog `startTime` / `endTime`) and so is every body it is placed
   * relative to, following the active arc's centre the way
   * `absolutePositionOf` does. An instrument does not outlive its spacecraft.
   *
   * Existence is separate from data coverage on purpose. A body inside its
   * window whose ephemeris has a gap is still meant to be there; that shows up
   * as a NaN position, which a renderer treats the same way.
   */
  isPresentAt(bodyName: string, et: number): boolean {
    let name: string | undefined = bodyName;
    for (let depth = 0; name && depth < 64; depth++) {
      const body = this.getBody(name);
      if (!body) return depth > 0; // an unknown ancestor ends the chain, as in absolutePositionOf
      if (!body.existsAt(et)) return false;
      name = body.activeParentAt(et);
    }
    return true;
  }

  /**
   * Compute a body's absolute position in km by walking up the parent chain.
   * Trajectories give positions relative to their center body, so Moon's position
   * is relative to Earth, Earth's is relative to Sun, etc. The result is in the
   * scene frame, ECLIPJ2000. Scientific reads are coverage-bound by default;
   * the renderer may explicitly request display-only endpoint pose holding.
   *
   * Every leg is one frame-registry transform: the accumulated offset is
   * re-expressed from the child's frame into the parent's before the parent's
   * own offset is added. That covers the inertial cases (EME2000 ↔ ECLIPJ2000
   * obliquity, TEME precession-nutation, …) and the body-fixed one: a
   * `BODY_FIXED` child's frame resolves to its parent's `IAU_<PARENT>`, whose
   * rotation to ICRF comes from the parent's rotation model, so a ground
   * station turns with its planet with no special case.
   */
  absolutePositionOf(bodyName: string, et: number, purpose: 'scientific' | 'display' = 'scientific'): Vec3 {
    return this.resolveAbsolutePosition(bodyName, et, purpose);
  }

  private placementStateAt(body: Body, et: number, purpose: 'scientific' | 'display'): CartesianState | null {
    const trajectory = body.trajectory;
    if (purpose === 'display') return trajectory.displayStateAt?.(et) ?? body.stateAt(et);
    if (trajectory.stateWithAvailabilityAt) return trajectory.stateWithAvailabilityAt(et).state;
    if (trajectory.availabilityAt?.(et).available === false) return null;
    return body.stateAt(et);
  }

  private resolveAbsolutePosition(bodyName: string, et: number, purpose: 'scientific' | 'display', ownState?: CartesianState): Vec3 {
    try {
      const body = this.getBody(bodyName);
      if (!body) return [NaN, NaN, NaN];

      if (!this.trajectoryPlacementAvailable(body, et)) return [NaN, NaN, NaN];
      const state = ownState ?? this.placementStateAt(body, et, purpose);
      if (!state || isNaN(state.position[0])) return [NaN, NaN, NaN];
      let pos: Vec3 = [state.position[0], state.position[1], state.position[2]];

      // For composite trajectories the ARC's centerName is the authoritative
      // parent for the body's current state — the arc's positions are
      // expressed relative to that body, regardless of any static parentName.
      // This matches what UniverseRenderer's trajectory-line code does (arc
      // center first, parentName as fallback); without it a multi-phase
      // mission that switches Earth → Moon for a lunar segment would have its
      // marker added to Earth's position while the line anchored to the Moon.
      let currentParent = body.activeParentAt(et);
      let frame = this.resolveFrame(body.frameAt(et), currentParent);

      while (currentParent) {
        const parent = this.getBody(currentParent);
        if (!parent) break;
        if (!this.trajectoryPlacementAvailable(parent, et)) return [NaN, NaN, NaN];
        const ps = this.placementStateAt(parent, et, purpose);
        if (!ps || isNaN(ps.position[0])) return [NaN, NaN, NaN];

        // Same rule at every level: a composite ancestor's active arc center
        // wins over its static parentName, so an instrument on a multi-phase
        // spacecraft follows the spacecraft's current center.
        const nextParent = parent.activeParentAt(et);
        const parentFrame = this.resolveFrame(parent.frameAt(et), nextParent);

        pos = this.transformPosition(pos, frame, parentFrame, et);
        pos = [pos[0] + ps.position[0], pos[1] + ps.position[1], pos[2] + ps.position[2]];
        frame = parentFrame;
        currentParent = nextParent;
      }

      pos = this.transformPosition(pos, frame, WORLD_FRAME, et);
      return [pos[0], pos[1], pos[2]];
    } catch {
      // SPICE throws "insufficient ephemeris" when a body's position can't be
      // computed at this epoch. Return NaN so callers — body-mesh placement,
      // trajectory-line offsets, close-approach finders — can detect this and
      // skip rather than silently treating the body as if it were at the origin.
      return [NaN, NaN, NaN];
    }
  }

  dispose(): void {
    for (const plugin of this.plugins) {
      plugin.dispose?.();
    }
    this.plugins = [];
    this.activities.clear();
    this.bodies.clear();
    this.geographicLayers.clear();
    this.rasterCatalogs.clear();
    this.missionExtents.clear();
    this.geographicCatalogOwners = new WeakMap();
    this.nextGeographicCatalogOwner = 0;
    this._viewpoints = [];
    this._defaultViewpoint = undefined;
    this.events.dispose();
    this.state.dispose();
  }
}
