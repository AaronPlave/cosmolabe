import type { Body } from "@cosmolabe/core";
import * as THREE from "three";
import type { TrajectoryCache } from "./TrajectoryCache.js";
import { EmphasisClock, stepEmphasis } from "./emphasisFade.js";
import {
  TrajectoryLead,
  type DrawnLead,
  type LeadPolicy,
  type LeadRequest,
  type LeadWindow,
} from "./TrajectoryLead.js";

/** Scratch color for emphasis lerp (avoids per-call allocation). */
const _emphTmp = /* @__PURE__ */ new THREE.Color();
/** Brightness of trail vertices where the trajectory reports predicted (planned) state. */
const PLANNED_TRAIL_BRIGHTNESS = 0.4;

/** Read-only view of a polyline a TrajectoryLine drew this frame. */
export interface DrawnTrail {
  /** Local-space xyz per vertex; only the first `count` vertices are valid. */
  readonly positions: Float32Array;
  /** Ascending epoch (ET seconds) per vertex; the last is the live head sample. */
  readonly times: Float64Array;
  readonly count: number;
}

/** A color segment overrides the trail color for a time range. */
export interface ColorSegment {
  startEt: number;
  endEt: number;
  color: THREE.ColorRepresentation;
  /**
   * Multiplier on the segment color. Values above 1 lift a span over the
   * trail's rest opacity without changing line width. Default 1.
   */
  intensity?: number;
  /** Whether this override also colors the future lead. Default true. */
  future?: boolean;
}

export interface TrajectoryLineOptions {
  /** Placement provenance/coverage gate, also applied to cached paths and events. */
  sampleAvailable?: (et: number) => boolean;
  sampleConnected?: (start: number, end: number) => boolean;
  /** Streamed inertial arcs can draw resident runs even without a current sample. */
  drawAroundGaps?: boolean;
  /** Max number of rendered vertices. Default 32000. */
  maxPoints?: number;
  /**
   * Total plotted span in seconds (Cosmographia's plot `duration`): the trail
   * behind current time covers `trailDuration - leadDuration` of it.
   */
  trailDuration?: number;
  /**
   * Persistent future lead ahead of current time (seconds), drawn by
   * the line's {@link TrajectoryLead}. Default 0: no future path unless a
   * consumer requests one (see {@link TrajectoryLine.setLeadRequest}).
   */
  leadDuration?: number;
  /**
   * Longest continuous lead drawn from current time; targets further out get
   * a context excerpt instead. Default: the trail duration, at least a day.
   */
  leadMaxContinuous?: number;
  /** Context drawn either side of a lead target (seconds). Default: 5% of the trail, 10 min – 2 days. */
  leadContextPad?: number;
  /** Line color */
  color?: number;
  /** Line opacity (0-1) */
  opacity?: number;
  /** Orbital period in seconds — if set, draws a faint full-orbit ring */
  orbitPeriod?: number;
  /** Opacity for the full orbit ring (default 0.15) */
  orbitOpacity?: number;
  /** Minimum time — hide and don't draw before this time */
  minTime?: number;
  /** Maximum time — freeze trail at this time (for completed arcs) */
  maxTime?: number;
  /** Re-read the configured and ephemeris-derived bounds after kernel changes. */
  timeBounds?: () => { minTime?: number; maxTime?: number };
  /** Surface-flight trails stop at landing; explicit event leads still work. */
  activeOnly?: boolean;
  /** Fixed position resolver that overrides the one passed to update() */
  fixedResolver?: PositionResolver;
  /** Fraction of trail (from oldest end) that fades to transparent (0-1, default 1.0 = full fade) */
  fadeFraction?: number;
  /** Screen-space error threshold in pixels for subdivision. Default 1. */
  subdivisionPixels?: number;
  /** Initial coarse sample count. Default 100. */
  numKeySamples?: number;
  /** @deprecated Use maxPoints instead */
  numPoints?: number;
  /** Pre-computed trajectory cache. When provided, samples are extracted from cache
   *  via binary search instead of live SPICE calls. */
  cache?: TrajectoryCache;
  /** Cache-window refresh interval in trajectory seconds. Default 300;
   * short surface flights can request their declared plot sampling interval. */
  cacheResampleInterval?: number;
  /**
   * Treat the trajectory as a closed periodic orbit whose spatial extent doesn't change.
   * Sample once at first update; never resample. Skip per-frame tail too — the body's
   * own mesh already marks current position. Cuts resample cost from O(N) per frame
   * (at fast playback) to O(1) at scene load.
   */
  staticOrbit?: boolean;
}

/** Resolves a body's absolute position (km) at a given time */
export type PositionResolver = (
  bodyName: string,
  et: number,
) => [number, number, number];

interface Sample {
  t: number;
  x: number;
  y: number;
  z: number;
  /** Starts a new run: no data was found between this sample and the previous one. */
  brk?: boolean;
}

export class TrajectoryLine extends THREE.Object3D {
  readonly body: Body;

  private readonly trailLine: THREE.Line;
  private readonly trailMaterial: THREE.LineBasicMaterial;
  /**
   * First vertex of each unbroken run in the drawn trail. A gap in the data
   * ends a run; each run is its own geometry group (its own line strip), so
   * nothing is drawn across the gap.
   */
  private trailRunStarts: number[] = [];
  // Run starts among the window's cache vertices, relative to cacheWindowLo.
  private cacheRunStarts: number[] = [];
  // The trajectory's evaluable run last reported to `connected`.
  private _run: { start: number; end: number } | null = null;
  // Runs whose classification is known, and the classification of a trajectory without runs.
  private _classRuns: { start: number; end: number; planned: boolean }[] = [];
  private _classification: boolean | undefined;
  private trailPositions: Float32Array;
  private trailColors: Float32Array;
  // Epoch of each drawn vertex, parallel to trailPositions (kept in Float64).
  private trailTimes: Float64Array;
  private maxPoints: number;
  private readonly numCoarse: number;
  private readonly trailDuration: number;
  private readonly leadDuration: number;
  private readonly baseColor: THREE.Color;
  private readonly defaultFutureColor: THREE.Color;
  private readonly futureColor = new THREE.Color();
  private colors: Partial<Record<'past' | 'future', string>> = {};
  // Color the trail vertices are written with — equals baseColor at rest, lerped
  // toward white when this line is hover-highlighted (so a faint additive trail
  // reads clearly brighter, not just slightly more opaque).
  private readonly _activeColor = new THREE.Color();
  private readonly fadeFraction: number;
  private readonly subdivisionPixels: number;
  private readonly staticOrbit: boolean;

  // Full orbit ring (faint)
  private orbitLine: THREE.Line | null = null;
  private orbitPositions: Float32Array | null = null;
  private readonly orbitPeriod: number;
  private readonly orbitNumPoints: number;

  // Hover emphasis via opacity. Base opacities are captured at construction; the
  // "rest" state sits slightly below them and "highlight" bumps bright.
  private _baseTrailOpacity = 0.8;
  private _baseOrbitOpacity = 0.35;
  private _eventContextActive = false;
  private _measurementContextActive = false;
  /** Opacity all lines rest at, so a hovered one stands out by brightening
   *  (mirrors the label baseline). */
  private static readonly REST_OPACITY_SCALE = 0.85;
  private static readonly _white = /* @__PURE__ */ new THREE.Color(0xffffff);
  private _emphasis = 0;
  private _emphasisTarget = 0;
  private _emphasisApplied = false;
  private readonly _emphasisClock = new EmphasisClock();

  // Cache: separate expensive sample computation from cheap offset application
  private lastComputedEt = -Infinity;
  private cachedSamples: Sample[] = [];
  private cachedStartEt = 0;
  private cachedTotalDuration = 0;
  /** Current ET set at the top of each `update()` — used at draw time to clip
   * vertices whose times are in the future relative to current et. Without this,
   * scrubbing backwards across the resample interval would leave stale "future"
   * vertices visible until the next resample fires. */
  private _currentEt = 0;

  // Set to true when the body's trajectory changes, forcing a full resample
  private _needsResample = false;
  // Dirty flag: true when buffer needs rewriting (resample or offset changed)
  private _bufferDirty = true;
  // Last vertex offset applied (for change detection)
  private _lastOffX = NaN;
  private _lastOffY = NaN;
  private _lastOffZ = NaN;
  // Camera distance to the nearest cached vertex at the last full write, and
  // the camera position it was measured from (see applyOffset).
  private _nearestVertexDist = 0;
  private readonly _nearestFrom = new THREE.Vector3();
  // Color segments: override base color for time ranges
  private _colorSegments: Array<{
    startEt: number;
    endEt: number;
    color: THREE.Color;
    future: boolean;
  }> = [];

  // Pre-computed trajectory cache (null = live sampling)
  private cache: TrajectoryCache | null = null;
  private readonly cacheResampleInterval: number;
  // Window indices into cache (set by recomputeSamples when cache is used)
  private cacheWindowLo = 0;
  private cacheWindowHi = 0;
  private writtenCacheCount = 0;
  // Live "tail" sample at current time — closes the gap between the last
  // sampled point (cache or legacy) and the actual current position.
  // Updated every frame, costs 1 SPICE call (~5µs).
  private _tailSample: Sample | null = null;
  // Live "bridge" samples: fill the gap between the last cache point and
  // current time with a short adaptive-sampled segment. Without this, a
  // single tail sample draws a visible straight line at periapsis.
  private _bridgeSamples: Sample[] = [];

  // Future path ahead of current time. Owns its own geometry; the trail ends
  // at current time and the lead starts there.
  private readonly lead: TrajectoryLead;

  // Time bounds
  private minTime?: number;
  private maxTime?: number;
  private readonly resolveTimeBounds?: TrajectoryLineOptions['timeBounds'];
  private cachePending = false;
  private readonly activeOnly: boolean;
  private readonly fixedResolver?: PositionResolver;
  private userVisible = true;
  private readonly sampleAvailable?: (et: number) => boolean;
  private readonly sampleConnected?: (start: number, end: number) => boolean;
  private readonly drawAroundGaps: boolean;

  constructor(body: Body, options: TrajectoryLineOptions = {}) {
    super();
    this.body = body;
    this.sampleAvailable = options.sampleAvailable;
    this.sampleConnected = options.sampleConnected;
    this.drawAroundGaps = options.drawAroundGaps ?? false;
    this.name = `${body.name}_trajectory`;
    this.cache = options.cache ?? null;
    this.cacheResampleInterval = Math.max(0, options.cacheResampleInterval ?? 300);
    // When a cache is provided, default buffer size to cache count (ensures the
    // full pre-computed dataset can be displayed). Explicit maxPoints still overrides.
    this.maxPoints =
      options.maxPoints ??
      (this.cache ? this.cache.count : (options.numPoints ?? 32000));
    this.trailDuration = options.trailDuration ?? 86400;
    // Scale coarse count with duration. Cap depends on whether a cheap
    // fixedResolver is set: SPICE-backed live sampling stays at the
    // classic 500-vertex cap (per-frame call cost matters), pre-baked
    // resolvers (InterpolatedStates, composite arcs) get up to 10k
    // vertices to keep long elliptical orbits looking smooth.
    const coarseCap = options.fixedResolver ? 10000 : 500;
    const defaultCoarse = Math.max(
      100,
      Math.min(coarseCap, Math.round(this.trailDuration / 43200)),
    );
    this.numCoarse = options.numKeySamples ?? defaultCoarse;
    this.leadDuration = options.leadDuration ?? 0;
    this.orbitPeriod = options.orbitPeriod ?? 0;
    this.orbitNumPoints = 300;
    this.resolveTimeBounds = options.timeBounds;
    const bounds = this.resolveTimeBounds?.() ?? options;
    this.minTime = bounds.minTime;
    this.maxTime = bounds.maxTime;
    this.activeOnly = options.activeOnly ?? false;
    this.fixedResolver = options.fixedResolver;
    this.fadeFraction = options.fadeFraction ?? 1.0;
    this.subdivisionPixels = options.subdivisionPixels ?? 1;

    this.baseColor =
      options.color != null
        ? new THREE.Color(options.color)
        : body.labelColor
          ? new THREE.Color(
              body.labelColor[0],
              body.labelColor[1],
              body.labelColor[2],
            )
          : new THREE.Color(0x4488ff);
    this.defaultFutureColor = this.baseColor.clone().lerp(new THREE.Color('#79bfff'), 0.55);
    this._activeColor.copy(this.baseColor);
    const colorHex = this.baseColor.getHex();
    this.staticOrbit = options.staticOrbit ?? false;

    // Trail line with per-vertex color fade
    this.trailPositions = new Float32Array(this.maxPoints * 3);
    this.trailColors = new Float32Array(this.maxPoints * 3);
    this.trailTimes = new Float64Array(this.maxPoints);
    const trailGeometry = new THREE.BufferGeometry();
    trailGeometry.setAttribute(
      "position",
      new THREE.BufferAttribute(this.trailPositions, 3),
    );
    trailGeometry.setAttribute(
      "color",
      new THREE.BufferAttribute(this.trailColors, 3),
    );
    trailGeometry.setDrawRange(0, 0);

    const trailMaterial = this.trailMaterial = new THREE.LineBasicMaterial({
      toneMapped: false,
      vertexColors: true,
      transparent: true,
      opacity: options.opacity ?? 0.8,
      depthWrite: false,
      // Additive so the line stays the same hue as it crosses backgrounds
      // of different brightness (dark sky → bright atmosphere limb glow).
      // Alpha blending shifted the perceived color mid-stroke at the limb;
      // additive contributes constant brightness on top.
      blending: THREE.AdditiveBlending,
    });
    // A material array makes three.js draw each geometry group (one per run)
    // as its own strip.
    this.trailLine = new THREE.Line(trailGeometry, [trailMaterial]);
    this.trailLine.frustumCulled = false;
    this.trailLine.renderOrder = -1;
    this.add(this.trailLine);
    this._baseTrailOpacity = trailMaterial.opacity;

    // Full orbit ring (faint)
    if (this.orbitPeriod > 0) {
      this.orbitPositions = new Float32Array(this.orbitNumPoints * 3);
      const orbitGeometry = new THREE.BufferGeometry();
      orbitGeometry.setAttribute(
        "position",
        new THREE.BufferAttribute(this.orbitPositions, 3),
      );

      const orbitMaterial = new THREE.LineBasicMaterial({
        toneMapped: false,
        color: colorHex,
        transparent: true,
        opacity: options.orbitOpacity ?? 0.35,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      this.orbitLine = new THREE.LineLoop(orbitGeometry, orbitMaterial);
      this.orbitLine.frustumCulled = false;
      this.orbitLine.renderOrder = -1;
      this.add(this.orbitLine);
      this._baseOrbitOpacity = orbitMaterial.opacity;
    }

    const lead: LeadPolicy = {
      maxContinuous:
        options.leadMaxContinuous ?? Math.max(this.trailDuration, 86400),
      contextPad:
        options.leadContextPad ??
        Math.min(Math.max(this.trailDuration * 0.05, 600), 2 * 86400),
    };
    this.lead = new TrajectoryLead(lead, this._baseTrailOpacity, this.leadDuration > 0);
    if (this.leadDuration > 0) {
      this.lead.setRequest(TrajectoryLine.BASE_LEAD, { duration: this.leadDuration });
    }
    this.add(this.lead.object);

    // Start at the slightly-reduced rest opacity so a hovered line stands out.
    this.applyEmphasis(0);
  }

  /** Largest offset drift (scene units) left unwritten, however far the camera. */
  static readonly OFFSET_TOLERANCE = 1e-7;
  /**
   * Offset drift tolerance per scene unit of camera distance: 1e-4 rad,
   * about a tenth of a pixel at a typical field of view and canvas height.
   */
  static readonly OFFSET_TOLERANCE_PER_DISTANCE = 1e-4;

  /** The span this line draws around the current time: `past` behind it, `future` (the base lead) ahead. */
  get durations(): { past: number; future: number } {
    return { past: Math.max(0, this.trailDuration - this.leadDuration), future: this.leadDuration };
  }

  /** Request key for the persistent `leadDuration` option. */
  static readonly BASE_LEAD = "base";

  /**
   * Add, replace, or (with null) remove a consumer's future-lead request. Keys
   * keep consumers independent: an event hover preview and a selected event
   * can both ask without undoing each other. The drawn lead is their union,
   * windowed by the line's lead policy and clipped to trajectory coverage.
   */
  setLeadRequest(key: string, request: LeadRequest | null): void {
    this.lead.setRequest(key, request);
  }

  getLeadRequest(key: string): LeadRequest | undefined {
    return this.lead.getRequest(key);
  }

  /** Tune the continuous reach / context padding of this line's lead. */
  setLeadPolicy(policy: Partial<LeadPolicy>): void {
    this.lead.setPolicy(policy);
  }

  /** Windows the lead drew on the last update (empty when it drew none). */
  leadWindows(): readonly LeadWindow[] {
    return this.lead.currentWindows();
  }

  /**
   * The lead geometry drawn this frame, in this object's local space, with
   * per-vertex epochs — for markers and highlights that sit on the future
   * path. Read-only; do not mutate.
   */
  drawnLead(): DrawnLead {
    return this.lead.drawnLead();
  }

  /**
   * Coverage the trajectory data supports for this line: the arc bounds and
   * the trajectory's own start/end. The lead never leaves it.
   */
  private coverage(): { start: number; end: number } {
    const traj = this.body.trajectory;
    return {
      start: Math.max(this.minTime ?? -Infinity, traj.startTime ?? -Infinity),
      end: Math.min(this.maxTime ?? Infinity, traj.endTime ?? Infinity),
    };
  }

  get catalogColors(): { past: string; future: string } {
    return {
      past: `#${this.baseColor.getHexString()}`,
      future: `#${this.defaultFutureColor.getHexString()}`,
    };
  }

  get trajectoryColors(): { past: string; future: string } {
    return { ...this.catalogColors, ...this.colors };
  }

  setTrajectoryColors(colors: Partial<Record<'past' | 'future', string>>): void {
    this.colors = colors;
    this.applyEmphasis(this._emphasis);
  }

  /** The show/hide choice `setUserVisible` last made. */
  get isUserVisible(): boolean { return this.userVisible; }

  setUserVisible(visible: boolean): void {
    this.userVisible = visible;
    this.visible = visible && !this.cachePending;
  }

  setCachePending(pending: boolean): void {
    this.cachePending = pending;
    if (pending) this.visible = false;
  }

  invalidateEphemeris(): void {
    if (this.resolveTimeBounds) {
      const { minTime, maxTime } = this.resolveTimeBounds();
      this.minTime = minTime;
      this.maxTime = maxTime;
    }
    this.cache = null;
    this.cachePending = false;
    this.hideUnavailable();
    this.invalidate();
  }

  /** Whether this rendered line owns the supplied trajectory epoch. */
  containsTime(et: number): boolean {
    return (this.minTime == null || et >= this.minTime) &&
      (this.maxTime == null || et <= this.maxTime);
  }

  /** Epochs this line can draw: its arc bounds, unbounded for plain trails. */
  timeBounds(): [number, number] {
    return [this.minTime ?? -Infinity, this.maxTime ?? Infinity];
  }

  /**
   * Epochs represented by the moving trail at the current simulation time.
   * The trail ends at current time; what is ahead belongs to the lead (see
   * {@link drawnTimeRange} for both).
   */
  visibleTimeRange(et: number): [number, number] | null {
    if (!this.userVisible || !this.visible || !this.trailLine.visible) return null;
    const end = Math.min(et, this.maxTime ?? Infinity, this.body.trajectory.endTime ?? Infinity);
    const start = Math.max(
      Math.min(et + this.leadDuration - this.trailDuration, end),
      this.minTime ?? -Infinity,
      this.body.trajectory.startTime ?? -Infinity,
    );
    return start <= end ? [start, end] : null;
  }

  /** Whether any epoch in [start, end] is inside this line's time bounds (its arc, its body's existence). */
  boundsOverlap(start: number, end: number): boolean {
    const lo = Math.max(this.minTime ?? -Infinity, this.body.trajectory.startTime ?? -Infinity);
    const hi = Math.min(this.maxTime ?? Infinity, this.body.trajectory.endTime ?? Infinity);
    return start <= hi && end >= lo;
  }

  /**
   * Envelope of every epoch this line draws right now: its trail and its
   * lead windows. The lead can be disjoint (an excerpt around a distant
   * event), so use {@link pathAlphaAt} to ask whether an epoch is drawn.
   */
  drawnTimeRange(et: number): [number, number] | null {
    let range = this.visibleTimeRange(et);
    if (!this.userVisible || !this.visible) return range;
    for (const w of this.lead.currentWindows()) {
      range = range ? [Math.min(range[0], w.start), Math.max(range[1], w.end)] : [w.start, w.end];
    }
    return range;
  }

  /**
   * Brightness this line draws `sampleEt` with — trail fade behind current
   * time, lead fade ahead — or 0 where it draws nothing.
   */
  pathAlphaAt(sampleEt: number, et: number): number {
    const trail = this.trailAlphaAt(sampleEt, et);
    if (trail > 0 || sampleEt <= et) return trail;
    return this.lead.alphaAt(sampleEt, et, this.leadDuration);
  }

  /**
   * Everything this line drew this frame, as time-tagged polylines in local
   * space: each unbroken run of the trail, then each of the lead. A gap in
   * the trajectory's data separates runs, so nothing that retraces them
   * crosses it. The first lead run starts at the trail's head. The single
   * source for annotations that sit on the path, past or future. Read-only;
   * do not mutate.
   */
  drawnPath(): readonly DrawnTrail[] {
    if (!this.userVisible || !this.visible) return [];
    const { positions, times, count } = this.drawnTrail();
    const trail: DrawnTrail[] = [];
    const starts = this.trailRunStarts;
    for (let r = 0; r < starts.length && starts[r] < count; r++) {
      const start = starts[r];
      const end = Math.min(starts[r + 1] ?? count, count);
      trail.push({ positions: positions.subarray(start * 3, end * 3), times: times.subarray(start, end), count: end - start });
    }
    return [...trail, ...this.lead.drawnRuns()];
  }

  /** Match the trail's per-vertex fade for an annotation at this epoch. */
  trailAlphaAt(sampleEt: number, et: number): number {
    const range = this.visibleTimeRange(et);
    if (!range || sampleEt < range[0] || sampleEt > range[1]) return 0;
    const duration = range[1] - range[0];
    if (duration <= 0 || this.fadeFraction <= 0) return 1;
    return Math.min(1, Math.max(0, (sampleEt - range[0]) / duration / this.fadeFraction));
  }

  /**
   * Every trail vertex drawn this frame, in this object's local space. Where
   * the data has gaps these are several runs, not one polyline: use
   * {@link drawnPath} to follow the path. Read-only; do not mutate.
   */
  drawnTrail(): DrawnTrail {
    const count = this.visible && this.trailLine.visible ? this.trailLine.geometry.drawRange.count : 0;
    return {
      positions: this.trailPositions,
      times: this.trailTimes,
      count: Number.isFinite(count) ? count : 0,
    };
  }

  /** Independent of cached vertices: recheck placement before displaying them. */
  sampleAvailableAt(et: number): boolean {
    try { return this.sampleAvailable?.(et) ?? true; } catch { return false; }
  }

  /**
   * Whether samples at `t0` and `t1` lie in one run of available data, by the
   * trajectory's own coverage report (mission-state runs, SPK windows, state
   * coverage). Without one, only the samples themselves can reveal a gap.
   */
  private connected(t0: number, t1: number): boolean {
    const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
    if (this.sampleConnected && !this.sampleConnected(lo, hi)) return false;
    if (this.drawAroundGaps) return true; // The renderer supplied this arc's own coverage.
    const run = this._run;
    if (run && lo >= run.start && hi <= run.end) return true;
    const availability = this.body.trajectory.availabilityAt?.(lo);
    if (!availability) return true;
    if (!availability.available) return false;
    const found = availability.coverage?.find((c) => lo >= c.start && lo <= c.end);
    if (!found) return true;
    this._run = found;
    return hi <= found.end;
  }

  /**
   * Vertex `i`'s colour at epoch `t`: the colour segment or active colour,
   * faded, and dimmed where the trajectory reports predicted (`planned`)
   * state, so a prediction never reads as a measured path.
   */
  private writeTrailColor(i: number, t: number, fade: number): void {
    let c = this._activeColor;
    for (const seg of this._colorSegments) {
      if (t >= seg.startEt && t <= seg.endEt) { c = seg.color; break; }
    }
    const k = this.plannedAt(t) ? fade * PLANNED_TRAIL_BRIGHTNESS : fade;
    this.trailColors[i * 3] = c.r * k;
    this.trailColors[i * 3 + 1] = c.g * k;
    this.trailColors[i * 3 + 2] = c.b * k;
  }

  /**
   * Whether the trajectory reports predicted state at `t`, by its own
   * availability. A run has one classification (sources and classifications
   * are never blended within one), so each run is asked about once.
   */
  plannedAt(t: number): boolean {
    if (this._classification !== undefined) return this._classification;
    for (const run of this._classRuns) if (t >= run.start && t <= run.end) return run.planned;
    let availability;
    try { availability = this.body.trajectory.availabilityAt?.(t); } catch { return false; }
    if (!availability) { this._classification = false; return false; }
    if (!availability.available) return false;
    const planned = availability.classification === 'planned';
    const run = availability.coverage?.find((c) => t >= c.start && t <= c.end);
    // Without runs the classification cannot vary by run: one answer for the whole trajectory.
    if (!run) this._classification = planned;
    else this._classRuns.push({ start: run.start, end: run.end, planned });
    return planned;
  }

  /** Rebuild the trail's geometry groups: one line strip per run. */
  private setTrailRuns(starts: number[], count: number): void {
    this.trailRunStarts = starts;
    const geometry = this.trailLine.geometry;
    geometry.clearGroups();
    for (let r = 0; r < starts.length && starts[r] < count; r++) {
      const end = Math.min(starts[r + 1] ?? count, count);
      geometry.addGroup(starts[r], end - starts[r], 0);
    }
    geometry.setDrawRange(0, count);
  }

  private hideUnavailable(): void {
    this.visible = false;
    this.trailLine.geometry.setDrawRange(0, 0);
    this.lead.hide();
    this.lead.invalidate();
    this._needsResample = true;
  }

  /** Resolve through the exact fixed/fallback resolver used to draw this line. */
  positionAt(et: number, resolver?: PositionResolver): [number, number, number] {
    return this.resolveAt(et, this.fixedResolver ?? resolver);
  }

  /**
   * Hot-swap a pre-computed trajectory cache. Used when an async Web Worker
   * completes a cache build after the line was created with legacy sampling.
   * Reallocates GPU buffers if the cache is larger than the current allocation.
   */
  setCache(cache: TrajectoryCache): void {
    this.cache = cache;
    const requiredPoints = cache.count + 1; // +1 for tail sample
    if (requiredPoints > this.maxPoints) {
      this.maxPoints = requiredPoints;
      this.trailPositions = new Float32Array(requiredPoints * 3);
      this.trailColors = new Float32Array(requiredPoints * 3);
      this.trailTimes = new Float64Array(requiredPoints);
      const geometry = this.trailLine.geometry;
      geometry.setAttribute(
        "position",
        new THREE.BufferAttribute(this.trailPositions, 3),
      );
      geometry.setAttribute(
        "color",
        new THREE.BufferAttribute(this.trailColors, 3),
      );
    }
    this.invalidate();
  }

  /**
   * @param vertexOffset - km offset added to all vertex positions (in Float64) before Float32 conversion.
   *   Keeps vertices near origin for GPU precision. Typically (arcCenter - sceneOrigin) in km.
   */
  update(
    et: number,
    scaleFactor: number,
    resolvePos?: PositionResolver,
    camera?: THREE.Camera,
    _canvasHeight?: number,
    vertexOffset?: [number, number, number],
  ): void {
    const sampleEt = Math.max(this.minTime ?? -Infinity, Math.min(et, this.maxTime ?? Infinity));
    const sampleReady = this.sampleAvailableAt(sampleEt);
    if (!this.drawAroundGaps && !sampleReady) {
      this.hideUnavailable();
      return;
    }
    if (!this.userVisible || this.cachePending) {
      this.visible = false;
      this.lead.hide();
      return;
    }

    this._currentEt = et;
    const resolver = this.fixedResolver ?? resolvePos;

    // The trail is hidden before its arc starts and once its window has moved
    // entirely past the arc's end (or at landing for activeOnly paths). The
    // lead is not: an event can request it before the playhead reaches the arc.
    const trailActive =
      !(this.minTime != null && et < this.minTime) &&
      !(this.maxTime != null && (this.activeOnly ? et : et + this.leadDuration - this.trailDuration) > this.maxTime);
    this.trailLine.visible = trailActive;
    if (this.orbitLine) this.orbitLine.visible = trailActive;
    if (!trailActive) {
      if (!this.lead.hasRequests) {
        this.lead.hide();
        this.visible = false;
        return;
      }
      this.visible = true;
      this._tailSample = null;
      this.stepEmphasis();
      this.updateLead(et, scaleFactor, resolver, vertexOffset, camera);
      return;
    }
    this.visible = true;
    this.stepEmphasis();

    // Rewindow immediately when the head crosses a coverage boundary, even
    // if the normal resample interval hasn't elapsed.
    if (this.drawAroundGaps && Number.isFinite(this.lastComputedEt)) {
      const last = Math.max(this.minTime ?? -Infinity, Math.min(this.lastComputedEt, this.maxTime ?? Infinity));
      const lastReady = this.sampleAvailableAt(last);
      if (sampleReady !== lastReady || sampleReady && !this.connected(last, sampleEt)) this._needsResample = true;
    }

    if (this.cache) {
      // ── Cache path: throttled resample (binary search) + bridge + tail ──
      const needsResample =
        this._needsResample ||
        this.lastComputedEt === -Infinity ||
        Math.abs(et - this.lastComputedEt) >= this.cacheResampleInterval;
      if (needsResample) {
        this._needsResample = false;
        this.lastComputedEt = et;
        this.recomputeSamples(et, resolver);
        this._bufferDirty = true;
      }
      // Tail sample: 1 SPICE call per frame to reach exact current position
      let tailEt = et;
      if (this.maxTime != null && tailEt > this.maxTime) tailEt = this.maxTime;
      const pos = this.resolveAt(tailEt, resolver);
      this._tailSample = !isNaN(pos[0])
        ? { t: tailEt, x: pos[0], y: pos[1], z: pos[2] }
        : null;
    } else {
      // ── Legacy path: throttled resample + tail ──
      // Resample when enough ET has elapsed (~1% of trail duration), not every frame.
      // A per-frame tail sample (1 SPICE call) keeps the head position exact.
      // Cap at 3600s so long-period orbits (Jupiter, Saturn) don't accumulate
      // visible straight-line chords between the last sample and the tail.
      // staticOrbit bodies (closed periodic orbits) sample once and never resample —
      // the spatial extent of the orbit doesn't change with time, and the body's
      // own mesh already marks the current position so no tail line is needed.
      const LEGACY_RESAMPLE = Math.min(
        Math.max(this.trailDuration * 0.01, 60),
        3600,
      );
      const needsResample =
        this._needsResample ||
        this.lastComputedEt === -Infinity ||
        (!this.staticOrbit &&
          Math.abs(et - this.lastComputedEt) >= LEGACY_RESAMPLE);
      if (needsResample) {
        this._needsResample = false;
        this.lastComputedEt = et;
        this.recomputeSamples(et, resolver);
        this._bufferDirty = true;
      }
      if (this.staticOrbit) {
        this._tailSample = null;
      } else {
        // Tail sample: 1 SPICE call per frame to reach exact current position
        let tailEt = et;
        if (this.maxTime != null && tailEt > this.maxTime)
          tailEt = this.maxTime;
        const pos = this.resolveAt(tailEt, resolver);
        this._tailSample = !isNaN(pos[0])
          ? { t: tailEt, x: pos[0], y: pos[1], z: pos[2] }
          : null;
      }
      this._bridgeSamples = [];
    }

    // Phase 2: Apply offset and write to Float32 buffers
    this.applyOffset(scaleFactor, vertexOffset, camera);
    if (!this.visible) return;
    this.updateLead(et, scaleFactor, resolver, vertexOffset, camera);
  }

  /** Draw the future lead from the same resolver, cache and offset as the trail. */
  private updateLead(
    et: number,
    scaleFactor: number,
    resolver: PositionResolver | undefined,
    vertexOffset?: [number, number, number],
    camera?: THREE.Camera,
  ): void {
    if (!this.lead.hasRequests) {
      this.lead.hide();
      return;
    }
    const tail = this._tailSample;
    this.lead.update({
      et,
      scaleFactor,
      offset: vertexOffset ?? [0, 0, 0],
      resolve: (t) => this.resolveAt(t, resolver),
      cache: this.cache,
      sampleAvailable: this.sampleAvailable ? t => this.sampleAvailableAt(t) : undefined,
      connected: (t0, t1) => this.connected(t0, t1),
      head: tail && tail.t === et ? tail : null,
      coverage: this.coverage(),
      color: this.leadDuration > 0 || this.colors.future ? this.futureColor : this._activeColor,
      duration: this.leadDuration,
      colorSegments: this._colorSegments.filter((segment) => segment.future),
      // Same budget split as the trail: a pre-baked resolver is cheap.
      liveSamples: this.fixedResolver ? 2000 : 300,
      camera,
    });
  }

  /** Recompute trajectory samples — only called when et changes */
  private recomputeSamples(et: number, resolver?: PositionResolver): void {
    // The trail ends at current time; anything ahead is the lead's. It starts
    // where a Cosmographia plot of `trailDuration` with `leadDuration` ahead
    // would, so the total plotted span is unchanged.
    let endEt = et;
    if (this.maxTime != null && endEt > this.maxTime) endEt = this.maxTime;

    let startEt = et + this.leadDuration - this.trailDuration;
    if (startEt > endEt) startEt = endEt;
    if (this.minTime != null && startEt < this.minTime) startEt = this.minTime;
    const trajStart = this.body.trajectory.startTime;
    if (trajStart != null && startEt < trajStart) startEt = trajStart;

    const totalDuration = endEt - startEt;
    this.cachedStartEt = startEt;
    this.cachedTotalDuration = totalDuration;

    if (totalDuration <= 0) {
      this.cachedSamples = [];
      this.cacheWindowLo = 0;
      this.cacheWindowHi = 0;
      this.cacheRunStarts = [];
      return;
    }

    // ── Fast path: extract from pre-computed cache ──
    if (this.cache && this.cache.count > 0) {
      const [lo, hi] = this.cache.getWindowIndices(startEt, endEt);
      const windowCount = Math.min(hi, lo + this.maxPoints) - lo;
      if (windowCount > 0) {
        this.cacheWindowLo = lo;
        this.cacheWindowHi = lo + windowCount;
        this.cachedSamples = [];
        // Runs from the cache's own gaps. A vertex with no position (placement
        // unavailable) is a run of its own, which a line strip never draws.
        const cache = this.cache;
        const p = cache.positions;
        this.cacheRunStarts = [0];
        for (let i = lo + 1; i < lo + windowCount; i++) {
          if (!cache.connects(i) || isNaN(p[i * 3]) || isNaN(p[(i - 1) * 3])) this.cacheRunStarts.push(i - lo);
        }

        // Fill the gap between the last cache point and endEt with a short
        // live-sampled bridge. Without this, a single tail sample draws a
        // visible straight-line chord at periapsis (~30 km/s × 1 hour gap).
        const lastCacheTime = this.cache.times[lo + windowCount - 1];
        const gap = endEt - lastCacheTime;
        this._bridgeSamples = [];
        if (gap > 60 && resolver) {
          // > 1 minute gap
          const BRIDGE_STEP = Math.max(gap / 50, 30); // ~50 points, min 30s apart
          let missed = false;
          for (
            let t = lastCacheTime + BRIDGE_STEP;
            t < endEt;
            t += BRIDGE_STEP
          ) {
            const pos = this.resolveAt(t, resolver);
            if (isNaN(pos[0])) {
              missed = true;
              continue;
            }
            this._bridgeSamples.push({ t, x: pos[0], y: pos[1], z: pos[2], brk: missed });
            missed = false;
          }
        }
        return;
      }
      // Cache has no points in this window — fall through to legacy live sampling.
      // This handles Builtin/analytical trajectories whose cache was built for a
      // limited time range, or SPICE trajectories when the user scrubs past coverage.
      this.cacheWindowLo = 0;
      this.cacheWindowHi = 0;
      this.cacheRunStarts = [];
    }

    // ── Legacy path: live sampling with adaptive subdivision ──
    // Curvature threshold: 0.5% deviation ratio for smooth curves
    const curvatureThreshold =
      this.subdivisionPixels > 0 ? 0.005 / this.subdivisionPixels : 0;

    // Coarse samples anchored to fixed time grid.
    // NaN positions (no data: outside kernel coverage, a telemetry outage) are
    // dropped and the next sample starts a new run, so the trail breaks there
    // instead of drawing a chord across the gap.
    const dt = totalDuration / (Math.min(this.numCoarse, this.maxPoints) - 1);
    const gridStart = Math.ceil(startEt / dt) * dt;
    const coarseSamples: Sample[] = [];
    let missed = false;
    const coarse = (t: number) => {
      const pos = this.resolveAt(t, resolver);
      if (isNaN(pos[0])) {
        missed = true;
        return;
      }
      coarseSamples.push({ t, x: pos[0], y: pos[1], z: pos[2], brk: missed });
      missed = false;
    };
    coarse(startEt);
    for (let t = gridStart; t < endEt; t += dt) {
      if (t <= startEt) continue;
      coarse(t);
    }
    coarse(endEt);

    // Recursive subdivision with per-pair budget cap.
    // Cap live sampling to keep per-frame SPICE calls manageable. The legacy
    // path resamples every frame — with 9 moons × ~500 calls each = ~4500 SPICE
    // calls/frame. Original main branch had numPoints:300 (~300 calls/trajectory).
    //
    // When a `fixedResolver` was supplied, the caller is signaling "my
    // resolver doesn't hit SPICE" (typical for InterpolatedStates,
    // composite-arc resolvers, or any pre-baked sample array). In that
    // case the per-frame cost is just a binary search + lerp — plenty of
    // headroom to raise the cap, which lets long-duration / high-
    // eccentricity arcs render with the resolution they actually have
    // available instead of being capped to a faceted 500-vertex polygon.
    const MAX_LIVE_SAMPLES = this.fixedResolver ? 10000 : 500;
    const liveBudget = Math.min(this.maxPoints, MAX_LIVE_SAMPLES);
    const maxDepth = 12;
    const numPairs = Math.max(coarseSamples.length - 1, 1);
    const maxPerPair = Math.max(Math.floor(liveBudget / numPairs), 16);
    const finalSamples: Sample[] = [];
    let pairBudget = 0;

    const subdivide = (s0: Sample, s1: Sample, depth: number): void => {
      if (s1.brk) {
        // A gap between the two: nothing to refine across.
        finalSamples.push(s0);
        return;
      }
      if (pairBudget >= maxPerPair || finalSamples.length >= liveBudget - 1) {
        finalSamples.push(s0);
        return;
      }

      if (curvatureThreshold > 0 && depth < maxDepth) {
        const midT = (s0.t + s1.t) * 0.5;
        const midPos = this.resolveAt(midT, resolver);
        if (isNaN(midPos[0])) {
          // No data at the midpoint: a gap, so s1 starts a new run.
          finalSamples.push(s0);
          s1.brk = true;
          return;
        }
        const linMx = (s0.x + s1.x) * 0.5,
          linMy = (s0.y + s1.y) * 0.5,
          linMz = (s0.z + s1.z) * 0.5;
        const devX = midPos[0] - linMx,
          devY = midPos[1] - linMy,
          devZ = midPos[2] - linMz;
        const deviation = Math.sqrt(devX * devX + devY * devY + devZ * devZ);

        const chordX = s1.x - s0.x,
          chordY = s1.y - s0.y,
          chordZ = s1.z - s0.z;
        const chordLen = Math.sqrt(
          chordX * chordX + chordY * chordY + chordZ * chordZ,
        );

        if (chordLen > 0 && deviation / chordLen > curvatureThreshold) {
          const mid: Sample = {
            t: midT,
            x: midPos[0],
            y: midPos[1],
            z: midPos[2],
          };
          subdivide(s0, mid, depth + 1);
          subdivide(mid, s1, depth + 1);
          return;
        }
      }

      finalSamples.push(s0);
      pairBudget++;
    };

    if (coarseSamples.length >= 2) {
      // Reserve 1 slot for the endpoint so the trail always reaches current time
      let i = 0;
      for (
        ;
        i < coarseSamples.length - 1 && finalSamples.length < liveBudget - 1;
        i++
      ) {
        pairBudget = 0;
        subdivide(coarseSamples[i], coarseSamples[i + 1], 0);
      }
      const last = coarseSamples[coarseSamples.length - 1];
      // Out of budget early: the endpoint must not join across a skipped gap.
      if (coarseSamples.slice(i + 1).some((c) => c.brk)) last.brk = true;
      finalSamples.push(last);
    } else if (coarseSamples.length === 1) {
      finalSamples.push(coarseSamples[0]);
    }
    // A gap shorter than the sample spacing still shows in the trajectory's
    // coverage report.
    for (let i = 1; i < finalSamples.length; i++) {
      const s = finalSamples[i];
      if (!s.brk && !this.connected(finalSamples[i - 1].t, s.t)) s.brk = true;
    }

    this.cachedSamples = finalSamples;

    // Orbit ring samples (stored separately as they use different time range)
    if (this.orbitLine && this.orbitPositions && this.orbitPeriod > 0) {
      const orbitDt = this.orbitPeriod / this.orbitNumPoints;
      // Store orbit samples in _orbitSamples for offset application
      if (!this._orbitSamples) this._orbitSamples = [];
      this._orbitSamples.length = this.orbitNumPoints;
      let orbitCount = 0;
      for (let i = 0; i < this.orbitNumPoints; i++) {
        const t = this.lastComputedEt + i * orbitDt;
        const pos = this.resolveAt(t);
        if (!isNaN(pos[0])) {
          this._orbitSamples[orbitCount++] = {
            t,
            x: pos[0],
            y: pos[1],
            z: pos[2],
          };
        }
      }
      this._orbitSamples.length = orbitCount;
    }
  }

  private _orbitSamples?: Sample[];

  /**
   * Note the camera's distance to the nearest of the first `count` freshly
   * written trail vertices, for the offset-skip tolerance in applyOffset.
   * Without a camera there is nothing to scale by; 0 keeps a later
   * camera-aware frame conservative.
   */
  private recordNearestVertex(count: number, camera?: THREE.Camera): void {
    if (!camera) {
      this._nearestVertexDist = 0;
      return;
    }
    const { x, y, z } = camera.position;
    const p = this.trailPositions;
    let nearestSq = Infinity;
    for (let i = 0; i < count; i++) {
      const dx = p[i * 3] - x, dy = p[i * 3 + 1] - y, dz = p[i * 3 + 2] - z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < nearestSq) nearestSq = d;
    }
    // Nothing measurable (no vertices, a NaN camera): 0 rewrites next frame.
    this._nearestVertexDist = Number.isFinite(nearestSq) ? Math.sqrt(nearestSq) : 0;
    this._nearestFrom.copy(camera.position);
  }

  /** Apply vertex offset and write to Float32 buffers — called every frame */
  private applyOffset(
    scaleFactor: number,
    vertexOffset?: [number, number, number],
    camera?: THREE.Camera,
  ): void {
    const offX = vertexOffset?.[0] ?? 0,
      offY = vertexOffset?.[1] ?? 0,
      offZ = vertexOffset?.[2] ?? 0;
    // Guard: if offset is NaN (e.g. SPICE kernel out of coverage), hide the line
    if (isNaN(offX) || isNaN(offY) || isNaN(offZ)) {
      this.trailLine.geometry.setDrawRange(0, 0);
      this._bufferDirty = true;
      return;
    }

    // Skip full buffer writes while the offset has not moved enough to show —
    // turns a 100K-write loop into a no-op. "Enough to show" depends on how
    // close the camera is to the path: every skipped frame leaves the cached
    // vertices behind by the accumulated drift, while the head sample is
    // rewritten each frame. A fixed 1e-7 scene units (100 m at the default
    // scale) was invisible from afar but, with the camera a few km from a
    // tracked spacecraft at slow playback, let the drawn path lag tens of
    // metres and snap back every few frames: a visible flicker, worst on the
    // selected event span that retraces these vertices. Scale the tolerance
    // with the camera's distance to the path itself, not to the scene origin:
    // the origin can stay on a body far from the path being viewed (after
    // untracking, or a restored view). The bound is the nearest cached vertex
    // at the last full write less how far the camera has moved since, and
    // the live head; 1e-7 remains the ceiling.
    const offDx = Math.abs(offX - this._lastOffX);
    const offDy = Math.abs(offY - this._lastOffY);
    const offDz = Math.abs(offZ - this._lastOffZ);
    let tolerance = TrajectoryLine.OFFSET_TOLERANCE;
    if (camera) {
      const cam = camera.position;
      let pathDist = Math.max(0, this._nearestVertexDist - cam.distanceTo(this._nearestFrom));
      const head = this._tailSample;
      if (head) {
        pathDist = Math.min(
          pathDist,
          Math.hypot(
            (head.x + offX) * scaleFactor - cam.x,
            (head.y + offY) * scaleFactor - cam.y,
            (head.z + offZ) * scaleFactor - cam.z,
          ),
        );
      }
      // An unusable bound (NaN camera, nothing measured) must force a write,
      // which measures afresh, rather than stick at the ceiling.
      tolerance = pathDist >= 0
        ? Math.min(tolerance, pathDist * TrajectoryLine.OFFSET_TOLERANCE_PER_DISTANCE)
        : 0;
    }
    const offsetChanged = (offDx + offDy + offDz) * scaleFactor > tolerance;
    const needsFullWrite = this._bufferDirty || offsetChanged;

    if (needsFullWrite) {
      this._lastOffX = offX;
      this._lastOffY = offY;
      this._lastOffZ = offZ;
      this._bufferDirty = false;
    }

    const startEt = this.cachedStartEt;
    const totalDuration = this.cachedTotalDuration;

    // ── Fast path: read directly from pre-computed cache arrays ──
    // Only use cache path when the window actually has points; otherwise fall
    // through to legacy path (handles cache-miss for Builtin trajectories, etc.)
    if (this.cache && this.cacheWindowHi > this.cacheWindowLo) {
      const lo = this.cacheWindowLo;
      let hi = this.cacheWindowHi;
      // Clip future vertices when scrubbing backwards across the resample interval
      // (the cached window's right edge can be ahead of current et). Cache times
      // are ascending — walk back from hi until we're at or before the cutoff.
      const cutoffT = this._currentEt;
      const cTimesArr = this.cache.times;
      while (hi > lo && cTimesArr[hi - 1] > cutoffT) hi--;
      const count = hi - lo;
      if (count <= 0) {
        this.trailLine.geometry.setDrawRange(0, 0);
        if (needsFullWrite) this.writtenCacheCount = 0;
        return;
      }

      // When reversing, appended bridge/head vertices may overwrite cache
      // slots that are temporarily out of view. Refill them as they reappear.
      const writeFrom = needsFullWrite ? 0 : this.writtenCacheCount;
      if (writeFrom < count) {
        const cTimes = this.cache.times;
        const cPositions = this.cache.positions;
        for (let i = writeFrom; i < count; i++) {
          if (!this.sampleAvailableAt(this.cache.times[lo + i])) {
            this.hideUnavailable();
            return;
          }
          const ci = (lo + i) * 3;
          this.trailPositions[i * 3] = (cPositions[ci] + offX) * scaleFactor;
          this.trailPositions[i * 3 + 1] =
            (cPositions[ci + 1] + offY) * scaleFactor;
          this.trailPositions[i * 3 + 2] =
            (cPositions[ci + 2] + offZ) * scaleFactor;

          const t = cTimes[lo + i];
          this.trailTimes[i] = t;
          const fadeT = (t - startEt) / totalDuration;
          const fade =
            this.fadeFraction > 0 ? Math.min(fadeT / this.fadeFraction, 1) : 1;
          this.writeTrailColor(i, t, fade);
        }
        if (needsFullWrite) this.recordNearestVertex(count, camera);
      }
      this.writtenCacheCount = count;

      // Append bridge samples + tail — fills the gap to current time with
      // a smooth curve instead of a single straight-line chord.
      let drawCount = count;
      const runStarts = this.cacheRunStarts.filter((start) => start < count);
      let prevT = cTimesArr[lo + count - 1];
      let prevValid = !isNaN(this.cache.positions[(lo + count - 1) * 3]);
      // Bridge samples were generated against the previous resample's endEt and
      // can sit beyond cutoffT after a backward scrub — drop those before drawing.
      const bridgeAndTail = this._bridgeSamples.filter((s) => s.t <= cutoffT);
      if (this._tailSample) bridgeAndTail.push(this._tailSample);
      for (const s of bridgeAndTail) {
        if (drawCount >= this.maxPoints) break;
        const i = drawCount;
        if (s.brk || !prevValid || !this.connected(prevT, s.t)) runStarts.push(i);
        prevT = s.t;
        prevValid = true;
        this.trailPositions[i * 3] = (s.x + offX) * scaleFactor;
        this.trailPositions[i * 3 + 1] = (s.y + offY) * scaleFactor;
        this.trailPositions[i * 3 + 2] = (s.z + offZ) * scaleFactor;
        this.trailTimes[i] = s.t;
        const fadeT = (s.t - startEt) / totalDuration;
        const fade =
          this.fadeFraction > 0 ? Math.min(fadeT / this.fadeFraction, 1) : 1;
        this.writeTrailColor(i, s.t, fade);
        drawCount++;
      }

      this.setTrailRuns(runStarts, drawCount);
      // Only flag GPU upload when buffer contents actually changed
      if (writeFrom < count || bridgeAndTail.length > 0) {
        this.trailLine.geometry.attributes.position.needsUpdate = true;
        this.trailLine.geometry.attributes.color.needsUpdate = true;
      }
      return;
    }

    // ── Legacy path: read from cachedSamples array ──
    const samples = this.cachedSamples;
    if (samples.length === 0) {
      this.trailLine.geometry.setDrawRange(0, 0);
      return;
    }

    // Clip future vertices when scrubbing backwards across the resample interval.
    // cachedSamples are ascending in t — find the first index where t > cutoff.
    const legacyCutoffT = this._currentEt;
    let visibleSampleCount = samples.length;
    while (
      visibleSampleCount > 0 &&
      samples[visibleSampleCount - 1].t > legacyCutoffT
    ) {
      visibleSampleCount--;
    }
    if (visibleSampleCount === 0 && !this._tailSample) {
      this.trailLine.geometry.setDrawRange(0, 0);
      return;
    }

    if (needsFullWrite) {
      for (let i = 0; i < visibleSampleCount; i++) {
        const s = samples[i];
        this.trailPositions[i * 3] = (s.x + offX) * scaleFactor;
        this.trailPositions[i * 3 + 1] = (s.y + offY) * scaleFactor;
        this.trailPositions[i * 3 + 2] = (s.z + offZ) * scaleFactor;
        this.trailTimes[i] = s.t;

        const fadeT = (s.t - startEt) / totalDuration;
        const fade =
          this.fadeFraction > 0 ? Math.min(fadeT / this.fadeFraction, 1) : 1;
        this.writeTrailColor(i, s.t, fade);
      }
      this.recordNearestVertex(visibleSampleCount, camera);
    }

    const legacyRunStarts: number[] = [];
    for (let i = 0; i < visibleSampleCount; i++) {
      if (i === 0 || samples[i].brk) legacyRunStarts.push(i);
    }

    // Append live tail sample — always updated (6 writes, trivial)
    let legacyDrawCount = visibleSampleCount;
    if (this._tailSample && legacyDrawCount < this.maxPoints) {
      const s = this._tailSample;
      const i = legacyDrawCount;
      if (i === 0 || !this.connected(samples[i - 1].t, s.t)) legacyRunStarts.push(i);
      this.trailPositions[i * 3] = (s.x + offX) * scaleFactor;
      this.trailPositions[i * 3 + 1] = (s.y + offY) * scaleFactor;
      this.trailPositions[i * 3 + 2] = (s.z + offZ) * scaleFactor;
      this.trailTimes[i] = s.t;
      const fadeT = (s.t - startEt) / totalDuration;
      const fade =
        this.fadeFraction > 0 ? Math.min(fadeT / this.fadeFraction, 1) : 1;
      this.writeTrailColor(i, s.t, fade);
      legacyDrawCount++;
    }

    this.setTrailRuns(legacyRunStarts, legacyDrawCount);
    if (needsFullWrite || this._tailSample) {
      this.trailLine.geometry.attributes.position.needsUpdate = true;
      this.trailLine.geometry.attributes.color.needsUpdate = true;
    }

    // Orbit ring
    if (this.orbitLine && this.orbitPositions && this._orbitSamples) {
      for (let i = 0; i < this._orbitSamples.length; i++) {
        const s = this._orbitSamples[i];
        this.orbitPositions[i * 3] = (s.x + offX) * scaleFactor;
        this.orbitPositions[i * 3 + 1] = (s.y + offY) * scaleFactor;
        this.orbitPositions[i * 3 + 2] = (s.z + offZ) * scaleFactor;
      }
      this.orbitLine.geometry.attributes.position.needsUpdate = true;
      this.orbitLine.geometry.computeBoundingSphere();
    }
  }

  private resolveAt(
    t: number,
    resolver?: PositionResolver,
  ): [number, number, number] {
    if (!this.sampleAvailableAt(t)) return [NaN, NaN, NaN];
    if (resolver) {
      return resolver(this.body.name, t);
    }
    const state = this.body.stateAt(t);
    return state.position as [number, number, number];
  }

  /** Set color segments that override the base trail color for specific time ranges. */
  setColorSegments(segments: ColorSegment[]): void {
    this._colorSegments = segments.map((s) => ({
      startEt: s.startEt,
      endEt: s.endEt,
      color: new THREE.Color(s.color).multiplyScalar(s.intensity ?? 1),
      future: s.future !== false,
    }));
    this._bufferDirty = true;
  }

  /** Clear all color segments, reverting to the base color. */
  clearColorSegments(): void {
    this._colorSegments = [];
    this._bufferDirty = true;
  }

  /**
   * Hover emphasis via opacity (mirrors the label highlight). Every line sits at
   * a slightly reduced "rest" opacity; the hovered body's line is bumped bright
   * (and its orbit ring tinted toward white) so it stands out — no thickness
   * change, just opacity/color on the normal `LineBasicMaterial` lines, so depth
   * and occlusion stay exactly as the un-highlighted lines. The change eases
   * over `EMPHASIS_FADE_MS` in `update()`; persists until changed.
   */
  setEmphasis(state: 'highlight' | 'rest'): void {
    this._emphasisTarget = state === 'highlight' ? 1 : 0;
  }

  /** Keep historical context beneath the active event's separate stroke. */
  setEventContext(active: boolean): void {
    if (active === this._eventContextActive) return;
    this._eventContextActive = active;
    this.applyEmphasis(this._emphasis);
  }

  /** Keep trajectories as context beneath an explicitly selected measurement. */
  setMeasurementContext(active: boolean): void {
    if (active === this._measurementContextActive) return;
    this._measurementContextActive = active;
    this.applyEmphasis(this._emphasis);
  }

  /** Advance the hover ease one frame; recolors only while it moves. */
  private stepEmphasis(): void {
    // The first frame, and any after a gap (a hidden line), snap.
    const next = stepEmphasis(this._emphasis, this._emphasisTarget, this._emphasisClock.tick());
    if (next !== this._emphasis || !this._emphasisApplied) this.applyEmphasis(next);
  }

  private applyEmphasis(amount: number): void {
    this._emphasis = amount;
    this._emphasisApplied = true;
    // Brighten the trail's vertex color toward white (faint additive trails need
    // a color bump, not just opacity, to read as highlighted). Force a recolor on
    // the next buffer write.
    const nextColor = _emphTmp.copy(this.baseColor);
    if (this.colors.past) nextColor.set(this.colors.past);
    nextColor.lerp(TrajectoryLine._white, 0.55 * amount);
    this.futureColor.copy(this.defaultFutureColor);
    if (this.colors.future) this.futureColor.set(this.colors.future);
    this.futureColor.lerp(TrajectoryLine._white, 0.55 * amount);
    if (!this._activeColor.equals(nextColor)) {
      this._activeColor.copy(nextColor);
      this._bufferDirty = true;
    }

    const rest = TrajectoryLine.REST_OPACITY_SCALE;
    const measurement = this._measurementContextActive ? 0.65 : 1;
    const context = (this._eventContextActive ? 0.35 : 1) * measurement;
    const trailMat = this.trailMaterial;
    trailMat.opacity = THREE.MathUtils.lerp(
      this._baseTrailOpacity * rest, Math.min(1, this._baseTrailOpacity * 1.4), amount) * context;
    this.lead.setOpacityScale(rest * measurement);
    if (this.orbitLine) {
      const orbitMat = this.orbitLine.material as THREE.LineBasicMaterial;
      orbitMat.opacity = THREE.MathUtils.lerp(
        this._baseOrbitOpacity * rest, Math.min(1, this._baseOrbitOpacity * 2.5), amount) * context;
      orbitMat.color.copy(this._activeColor);
    }
  }

  /** Force a full resample on the next update (e.g. when the body's trajectory changes). */
  invalidate(): void {
    this._needsResample = true;
    this.cachedSamples = [];
    this.cacheWindowLo = 0;
    this.cacheWindowHi = 0;
    this.writtenCacheCount = 0;
    this.cacheRunStarts = [];
    this._run = null;
    this._classRuns = [];
    this._classification = undefined;
    this._tailSample = null;
    this._bridgeSamples = [];
    this._orbitSamples = undefined;
    this.lead.invalidate();
  }

  dispose(): void {
    this.trailLine.geometry.dispose();
    this.trailMaterial.dispose();
    this.lead.dispose();
    if (this.orbitLine) {
      this.orbitLine.geometry.dispose();
      (this.orbitLine.material as THREE.Material).dispose();
    }
  }
}
