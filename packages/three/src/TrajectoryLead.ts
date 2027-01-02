import * as THREE from "three";
import type { TrajectoryCache } from "./TrajectoryCache.js";

/**
 * The future half of a trajectory: the path ahead of the current simulation
 * time, drawn by the {@link TrajectoryLine} that owns it.
 *
 * "Future" is relative to the playhead, not the wall clock, and it is not a
 * prediction: it is whatever the loaded trajectory data says happens after the
 * current simulation time. So the lead never extrapolates — it is clipped to
 * the trajectory's coverage and ends where the data ends.
 *
 * Nothing draws a long lead by default. A lead is the union of *requests*,
 * each under its own key so independent consumers do not overwrite each other:
 * a catalog's plot `lead`, a hovered event previewing where it happens, a
 * selected event keeping that context, a "show the future path" mode on a
 * focused body. The {@link resolveLeadWindows} policy turns the requests into
 * the time windows actually drawn — continuous from the playhead when the
 * target is near, an excerpt around the target when it is far — so a
 * multi-year gap between now and a distant event is not drawn at every scale.
 *
 * Event and analysis features ask for lead geometry through requests and read
 * it back through {@link TrajectoryLead.drawnLead}; they never sample or draw
 * trajectories of their own.
 */

/** A span in ET seconds. Instants have `start === end`. */
export interface LeadSpan {
  start: number;
  end: number;
}

/** One consumer's ask for future trajectory. */
export interface LeadRequest {
  /** At least this many seconds of continuous path ahead of the playhead. */
  duration?: number;
  /**
   * A span the lead should reach, or show context around when it is too far
   * ahead to reach. Also drawn at full strength, rather than faded, so an
   * event on the lead reads as the part of the path it is about.
   */
  target?: LeadSpan;
  /** Consumer-specific context limits, independent of the catalog's lead. */
  policy?: LeadPolicy;
}

/** How requests become windows. Exact values are tunable per line. */
export interface LeadPolicy {
  /**
   * Longest continuous lead drawn from the playhead, seconds. A target that
   * ends within this reach extends the lead to it; one further out gets a
   * context excerpt instead of every intervening segment.
   */
  maxContinuous: number;
  /** Context drawn either side of a target, seconds. */
  contextPad: number;
  /** Short path at the current position when the target needs an excerpt. */
  stubDuration?: number;
  /** Maximum bridge length in viewport heights before using an excerpt. */
  maxScreenLength?: number;
  /** Maximum accumulated change in bridge direction, radians. */
  maxTurn?: number;
}

export type LeadWindowKind = "continuous" | "context";

/** A time window of the lead, as drawn. */
export interface LeadWindow extends LeadSpan {
  /**
   * `continuous` starts at the playhead and joins the trail; `context` is an
   * excerpt around a distant target, tapered at both ends so it reads as one.
   */
  kind: LeadWindowKind;
}

/**
 * Resolve lead requests into the windows to draw.
 *
 * Pure: the only inputs are the playhead, the requests, the coverage the lead
 * may not leave, and the policy. Windows are clipped to `[et, coverage.end]`
 * (the future, within data), sorted, and merged where they overlap.
 */
export function resolveLeadWindows(
  et: number,
  requests: Iterable<LeadRequest>,
  coverage: LeadSpan,
  policy: LeadPolicy,
): LeadWindow[] {
  const floor = Math.max(et, coverage.start);
  const ceil = coverage.end;
  if (!(ceil > floor)) return [];

  let continuousEnd = et;
  const context: LeadSpan[] = [];

  for (const req of requests) {
    const limits = req.policy ?? policy;
    const reach = Math.max(0, limits.maxContinuous);
    if (req.duration != null && req.duration > 0) {
      continuousEnd = Math.max(continuousEnd, et + req.duration);
    }
    const target = req.target;
    if (!target || !(target.end >= target.start)) continue;
    // Already on the trail: nothing ahead to show.
    if (target.end <= et) continue;

    const pad = req.policy
      ? Math.max(0, limits.contextPad)
      : Math.max(limits.contextPad, 0.25 * (target.end - target.start));
    const want = target.end + pad;
    if (want - et <= reach) {
      // Near: draw the path from here all the way through it.
      continuousEnd = Math.max(continuousEnd, want);
    } else if (req.policy) {
      // Event context preserves the actual interval, with a small fixed pad.
      // It never truncates a long interval at an unrelated connection limit.
      continuousEnd = Math.max(continuousEnd, et + (limits.stubDuration ?? 0));
      context.push({ start: target.start - pad, end: want });
    } else if (target.start - et <= reach) {
      // It starts within reach but runs long: reach as far as the policy
      // allows rather than drawing an arbitrarily long lead.
      continuousEnd = Math.max(continuousEnd, et + reach);
    } else {
      // Far: an excerpt around the target, no longer than a continuous lead.
      const start = target.start - pad;
      context.push({ start, end: Math.min(want, start + Math.max(reach, 2 * pad)) });
    }
  }

  const windows: LeadWindow[] = [];
  const push = (start: number, end: number, kind: LeadWindowKind) => {
    const s = Math.max(start, floor);
    const e = Math.min(end, ceil);
    if (e > s) windows.push({ start: s, end: e, kind });
  };
  if (continuousEnd > et) push(et, continuousEnd, "continuous");
  for (const c of context) push(c.start, c.end, "context");

  windows.sort((a, b) => a.start - b.start);
  const merged: LeadWindow[] = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w.start <= last.end) {
      last.end = Math.max(last.end, w.end);
      if (w.kind === "continuous") last.kind = "continuous";
    } else {
      merged.push({ ...w });
    }
  }
  return merged;
}

/**
 * Brightness of a lead vertex, 0–1, before emphasis and color segments.
 *
 * A continuous lead dims away from the playhead, so the near future reads
 * first and the transition from the solid trail is a change of line treatment
 * rather than a jump in brightness. A context excerpt tapers at both ends.
 * Anything inside a request's target is drawn at full strength.
 */
export function leadFade(
  t: number,
  window: LeadWindow,
  targets: readonly LeadSpan[],
): number {
  for (const target of targets) {
    if (t >= target.start && t <= target.end) return 1;
  }
  const span = window.end - window.start;
  if (!(span > 0)) return 1;
  const u = Math.min(1, Math.max(0, (t - window.start) / span));
  if (window.kind === "continuous") return 1 - u;
  const TAPER = 0.2;
  return Math.min(1, u / TAPER, (1 - u) / TAPER);
}

/** Read-only view of the lead geometry drawn this frame. */
export interface DrawnLead {
  /** Local-space xyz, as segment pairs: vertices 2k and 2k+1 form a segment. */
  readonly positions: Float32Array;
  /** Epoch (ET seconds) of each vertex, parallel to `positions`. */
  readonly times: Float64Array;
  /** Number of valid vertices (twice the number of segments). */
  readonly count: number;
  /** The windows those segments were drawn for. */
  readonly windows: readonly LeadWindow[];
}

/**
 * One unbroken run of the lead as a time-ascending polyline, in the same shape
 * as the trail's drawn polyline, so annotation code can treat trail and lead
 * as one time-tagged path. Views into buffers reused every frame.
 */
export interface DrawnLeadRun {
  readonly positions: Float32Array;
  readonly times: Float64Array;
  readonly count: number;
}

/** What the owning line hands the lead each frame. */
export interface LeadFrame {
  et: number;
  scaleFactor: number;
  offset: [number, number, number];
  /** Resolve a raw (pre-offset) position in km; NaN outside coverage. */
  resolve: (t: number) => [number, number, number];
  /** The owning line's cache, when it has one. */
  cache: TrajectoryCache | null;
  sampleAvailable?: (et: number) => boolean;
  /**
   * Whether two available epochs lie in one run of data, from the
   * trajectory's coverage report. Catches gaps shorter than the sampling.
   */
  connected?: (t0: number, t1: number) => boolean;
  /** The trail's head sample at `et`, so lead and trail meet exactly. */
  head: { t: number; x: number; y: number; z: number } | null;
  /** Coverage the lead must stay inside. */
  coverage: LeadSpan;
  duration?: number;
  /** Current trail color (base or hover-emphasised). */
  color: THREE.Color;
  /** The owning line's time-ranged color overrides. */
  colorSegments: ReadonlyArray<{ startEt: number; endEt: number; color: THREE.Color }>;
  /** Live-sampled vertices per window; cheap resolvers can afford more. */
  liveSamples: number;
  /** Current scene camera, used only to budget a requested connection. */
  camera?: THREE.Camera;
}

interface SampledWindow extends LeadSpan {
  /** Ascending times, and raw positions in km (3 per time; NaN = no data). */
  times: number[];
  xyz: number[];
}

/** Lead windows are sampled a little past their end so steady playback does
 *  not resample every frame. */
const SAMPLE_SLACK = 0.1;
/** A second at most, so an exact window boundary never misses by rounding. */
const EPS = 1e-3;
const PERSISTENT_OPACITY = 0.72;
const CONTEXT_OPACITY = 0.22;

function vertexFade(t: number, window: LeadWindow, targets: readonly LeadSpan[], et: number, duration: number): number {
  if (duration > 0 && t <= et + duration) {
    return targets.some(({ start, end }) => t >= start && t <= end) ? 1 : 1 - 0.1 * (t - et) / duration;
  }
  return leadFade(t, window, targets);
}

export class TrajectoryLead {
  readonly object: THREE.LineSegments;
  private positions: Float32Array;
  private colors: Float32Array;
  private times: Float64Array;
  private capacity = 0;
  private count = 0;
  // The same vertices as polyline runs (no duplicated segment endpoints).
  private runPositions: Float32Array = new Float32Array(0);
  private runTimes: Float64Array = new Float64Array(0);
  private runs: DrawnLeadRun[] = [];

  private readonly requests = new Map<string, LeadRequest>();
  private policy: LeadPolicy;
  private windows: LeadWindow[] = [];
  private sampled: SampledWindow[] = [];
  private dirty = true;

  private readonly material: THREE.LineBasicMaterial;
  private baseOpacity: number;

  constructor(policy: LeadPolicy, opacity: number, persistent = false) {
    this.policy = { ...policy };
    this.baseOpacity = opacity * (persistent ? PERSISTENT_OPACITY : CONTEXT_OPACITY);
    this.positions = new Float32Array(0);
    this.colors = new Float32Array(0);
    this.times = new Float64Array(0);
    const geometry = new THREE.BufferGeometry();
    this.material = new THREE.LineBasicMaterial({
      toneMapped: false,
      vertexColors: true,
      transparent: true,
      opacity: this.baseOpacity,
      depthWrite: false,
      // Same blending as the trail, so the two read as one path whose future
      // half changes treatment, not hue.
      blending: THREE.AdditiveBlending,
    });
    this.object = new THREE.LineSegments(geometry, this.material);
    this.object.name = "lead";
    this.object.frustumCulled = false;
    this.object.renderOrder = -1;
    this.object.visible = false;
    this.ensureCapacity(256);
  }

  /** Add, replace, or (with null) remove one consumer's request. */
  setRequest(key: string, request: LeadRequest | null): void {
    if (request) this.requests.set(key, {
      ...request,
      target: request.target && { ...request.target },
      policy: request.policy && { ...request.policy },
    });
    else if (!this.requests.delete(key)) return;
    this.dirty = true;
  }

  getRequest(key: string): LeadRequest | undefined {
    return this.requests.get(key);
  }

  clearRequests(): void {
    if (this.requests.size === 0) return;
    this.requests.clear();
    this.dirty = true;
  }

  setPolicy(policy: Partial<LeadPolicy>): void {
    this.policy = { ...this.policy, ...policy };
    this.dirty = true;
  }

  /** Whether anything could be drawn: some request is active. */
  get hasRequests(): boolean {
    return this.requests.size > 0;
  }

  /** The windows the last `update` drew. */
  currentWindows(): readonly LeadWindow[] {
    return this.windows;
  }

  /** Drop all samples (the trajectory or its cache changed). */
  invalidate(): void {
    this.sampled = [];
    this.dirty = true;
  }

  /** Emphasis mirrors the trail's: an opacity multiplier over the base. */
  setOpacityScale(scale: number): void {
    this.material.opacity = Math.min(1, this.baseOpacity * scale);
  }

  hide(): void {
    this.windows = [];
    this.object.visible = false;
    this.count = 0;
    this.runs = [];
    this.object.geometry.setDrawRange(0, 0);
  }

  /** The lead drawn this frame as unbroken, time-ascending runs. */
  drawnRuns(): readonly DrawnLeadRun[] {
    return this.object.visible ? this.runs : [];
  }

  /**
   * Brightness the lead is drawn with at `t` (0 where it draws nothing), so
   * an annotation on the future path can match it the way trail annotations
   * match the trail's fade.
   */
  alphaAt(t: number, et: number, duration: number): number {
    if (!this.object.visible) return 0;
    const w = this.windows.find((win) => t >= win.start - EPS && t <= win.end + EPS);
    if (!w) return 0;
    const targets: LeadSpan[] = [];
    for (const r of this.requests.values()) if (r.target) targets.push(r.target);
    return vertexFade(t, w, targets, et, duration);
  }

  drawnLead(): DrawnLead {
    return {
      positions: this.positions,
      times: this.times,
      count: this.object.visible ? this.count : 0,
      windows: this.windows,
    };
  }

  update(frame: LeadFrame): void {
    if (this.requests.size === 0) {
      this.windows = [];
      this.hide();
      return;
    }
    const [ox, oy, oz] = frame.offset;
    if (isNaN(ox) || isNaN(oy) || isNaN(oz)) {
      this.hide();
      return;
    }

    this.windows = resolveLeadWindows(
      frame.et,
      this.requests.values(),
      frame.coverage,
      this.policy,
    );
    if (this.windows.length === 0) {
      this.hide();
      return;
    }

    this.ensureSamples(frame);

    // A nearby epoch can still require a tangled or very long connection.
    // Inspect the owning renderer's samples, then replace only that consumer's
    // bridge with a stub and a local excerpt. Explicit duration requests retain
    // their windows, and the event interval itself is never clipped by this LOD.
    const requests = [...this.requests.values()].map((request) => {
      if (!request.target || !request.policy || this.connectionFits(frame, request)) return request;
      return { ...request, policy: { ...request.policy, maxContinuous: 0 } };
    });
    this.windows = resolveLeadWindows(frame.et, requests, frame.coverage, this.policy);
    this.ensureSamples(frame);

    const targets: LeadSpan[] = [];
    for (const r of this.requests.values()) if (r.target) targets.push(r.target);

    const s = frame.scaleFactor;
    let n = 0;
    // Polyline form of the same vertices: `rn` vertices, split into runs.
    let rn = 0;
    const runStarts: number[] = [];
    let runOpen = false;
    for (const w of this.windows) {
      const src = this.sampled.find(
        (sw) => sw.start <= w.start + EPS && sw.end >= w.end - EPS,
      );
      if (!src) continue;

      // Walk the window's vertices: start, interior samples, end. The start
      // of a continuous window is the trail's own head, so the two meet.
      let prevT = NaN,
        px = 0,
        py = 0,
        pz = 0;
      const emit = (t: number, x: number, y: number, z: number) => {
        if (isNaN(x)) {
          // Coverage gap: end the run, never bridge it.
          prevT = NaN;
          runOpen = false;
          return;
        }
        if (!isNaN(prevT) && t > prevT) {
          this.ensureCapacity(n + 2);
          this.writeVertex(n++, prevT, px, py, pz, frame, w, targets, s);
          this.writeVertex(n++, t, x, y, z, frame, w, targets, s);
          if (!runOpen) {
            runStarts.push(rn);
            this.copyRunVertex(rn++, n - 2);
            runOpen = true;
          }
          this.copyRunVertex(rn++, n - 1);
        }
        prevT = t;
        px = x;
        py = y;
        pz = z;
      };

      const head =
        w.kind === "continuous" && frame.head && Math.abs(frame.head.t - w.start) <= EPS
          ? frame.head
          : null;
      if (head && Number.isFinite(interpolate(src, head.t)[0])) emit(head.t, head.x, head.y, head.z);
      else {
        const p = interpolate(src, w.start);
        emit(w.start, p[0], p[1], p[2]);
      }
      const times = src.times;
      const xyz = src.xyz;
      for (let i = lowerBoundArr(times, w.start + EPS); i < times.length; i++) {
        const t = times[i];
        if (t >= w.end - EPS) break;
        emit(t, xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]);
      }
      const p = interpolate(src, w.end);
      emit(w.end, p[0], p[1], p[2]);
      runOpen = false;
    }

    this.count = n;
    this.runs = runStarts.map((start, i) => {
      const end = i + 1 < runStarts.length ? runStarts[i + 1] : rn;
      return {
        positions: this.runPositions.subarray(start * 3, end * 3),
        times: this.runTimes.subarray(start, end),
        count: end - start,
      };
    });
    const geometry = this.object.geometry;
    geometry.setDrawRange(0, n);
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.color.needsUpdate = true;
    this.object.visible = n > 0;
  }

  dispose(): void {
    this.object.geometry.dispose();
    this.material.dispose();
  }

  // ── internals ──

  private writeVertex(
    i: number,
    t: number,
    x: number,
    y: number,
    z: number,
    frame: LeadFrame,
    w: LeadWindow,
    targets: readonly LeadSpan[],
    s: number,
  ): void {
    const [ox, oy, oz] = frame.offset;
    this.positions[i * 3] = (x + ox) * s;
    this.positions[i * 3 + 1] = (y + oy) * s;
    this.positions[i * 3 + 2] = (z + oz) * s;
    this.times[i] = t;
    let c = frame.color;
    for (const seg of frame.colorSegments) {
      if (t >= seg.startEt && t <= seg.endEt) {
        c = seg.color;
        break;
      }
    }
    const duration = frame.duration ?? 0;
    const contextScale = duration > 0 && t > frame.et + duration ? CONTEXT_OPACITY / PERSISTENT_OPACITY : 1;
    const f = vertexFade(t, w, targets, frame.et, duration) * contextScale;
    this.colors[i * 3] = c.r * f;
    this.colors[i * 3 + 1] = c.g * f;
    this.colors[i * 3 + 2] = c.b * f;
  }

  /** Budget the bridge using sampled curvature and the current projection. */
  private connectionFits(frame: LeadFrame, request: LeadRequest): boolean {
    const { target, policy } = request;
    if (!target || !policy) return true;
    const end = target.end + policy.contextPad;
    if (end <= frame.et || end - frame.et > policy.maxContinuous) return true;
    const start = Math.max(frame.et, frame.coverage.start);
    const stop = Math.min(end, frame.coverage.end);
    const src = this.sampled.find((sample) => sample.start <= start + EPS && sample.end >= stop - EPS);
    if (!src) return false;
    const camera = frame.camera;
    const aspect = camera ? Math.abs(camera.projectionMatrix.elements[5] / camera.projectionMatrix.elements[0]) : 1;
    const previous = new THREE.Vector3();
    const point = new THREE.Vector3();
    const direction = new THREE.Vector3();
    const previousDirection = new THREE.Vector3();
    const screen = new THREE.Vector3();
    const previousScreen = new THREE.Vector3();
    const offset = new THREE.Vector3(...frame.offset);
    let havePrevious = false;
    let haveDirection = false;
    let length = 0;
    let turn = 0;
    const visit = (t: number): boolean => {
      const p = interpolate(src, t);
      if (!p.every(Number.isFinite)) return false;
      point.set(p[0], p[1], p[2]);
      if (camera) {
        screen.copy(point).add(offset).multiplyScalar(frame.scaleFactor).project(camera);
        // Connections through the camera plane are not useful scene context.
        if (!Number.isFinite(screen.x + screen.y + screen.z) || screen.z < -1 || screen.z > 1) return false;
      }
      if (havePrevious) {
        direction.subVectors(point, previous);
        if (direction.lengthSq() > 0) {
          direction.normalize();
          if (haveDirection) turn += Math.acos(THREE.MathUtils.clamp(direction.dot(previousDirection), -1, 1));
          previousDirection.copy(direction);
          haveDirection = true;
        }
        if (camera) length += Math.hypot((screen.x - previousScreen.x) * aspect / 2, (screen.y - previousScreen.y) / 2);
        if (turn > (policy.maxTurn ?? Infinity) || length > (policy.maxScreenLength ?? Infinity)) return false;
      }
      previous.copy(point);
      previousScreen.copy(screen);
      havePrevious = true;
      return true;
    };
    if (!visit(start)) return false;
    for (let i = lowerBoundArr(src.times, start + EPS); i < src.times.length && src.times[i] < stop - EPS; i++) {
      if (!visit(src.times[i])) return false;
    }
    return visit(stop);
  }

  /** (Re)sample any window not already covered by a sampled one. */
  private ensureSamples(frame: LeadFrame): void {
    const covered = (w: LeadWindow) =>
      this.sampled.some((sw) => sw.start <= w.start + EPS && sw.end >= w.end - EPS);
    if (!this.dirty && this.windows.every(covered)) return;
    this.dirty = false;

    const next: SampledWindow[] = [];
    for (const w of this.windows) {
      const keep = this.sampled.find(
        (sw) => sw.start <= w.start + EPS && sw.end >= w.end - EPS,
      );
      if (keep) {
        if (!next.includes(keep)) next.push(keep);
        continue;
      }
      const slack = (w.end - w.start) * SAMPLE_SLACK;
      const end = Math.min(w.end + slack, frame.coverage.end);
      next.push(this.sampleWindow(w.start, end, frame));
    }
    this.sampled = next;
  }

  private sampleWindow(start: number, end: number, frame: LeadFrame): SampledWindow {
    const times: number[] = [];
    const xyz: number[] = [];
    let lastT = NaN;
    // A gap between two available samples is stored as an unavailable sample
    // between them, so drawing and interpolation both break there.
    const push = (t: number, p: [number, number, number], gap = false) => {
      if (frame.sampleAvailable && !frame.sampleAvailable(t)) p = [NaN, NaN, NaN];
      const valid = !isNaN(p[0]);
      if (valid && !isNaN(lastT) && (gap || (frame.connected && !frame.connected(lastT, t)))) {
        times.push((lastT + t) / 2);
        xyz.push(NaN, NaN, NaN);
      }
      times.push(t);
      xyz.push(p[0], p[1], p[2]);
      lastT = valid ? t : NaN;
    };

    const cache = frame.cache;
    if (cache && cache.count > 0) {
      const [lo, hi] = cache.getWindowIndices(start, end);
      if (start <= cache.times[cache.count - 1] && end >= cache.times[0]) {
        // Exact endpoints are safe only inside a sampled, connected segment.
        // Outside it, interpolation must stop at the last sampled vertex.
        if (lo < hi && cache.times[lo] > start && lo > 0 && cache.connects(lo)) {
          push(start, frame.resolve(start));
        }
        for (let i = lo; i < hi; i++) {
          push(cache.times[i], [
            cache.positions[i * 3],
            cache.positions[i * 3 + 1],
            cache.positions[i * 3 + 2],
          ], i > 0 && !cache.connects(i));
        }
        if (lo < hi && cache.times[hi - 1] < end && hi < cache.count && cache.connects(hi)) {
          push(end, frame.resolve(end));
        }
        if (lo === hi && lo > 0 && lo < cache.count && cache.connects(lo)) {
          push(start, frame.resolve(start));
          push(end, frame.resolve(end));
        }
        return { start, end, times, xyz };
      }
    }

    // Live sampling. NaN positions (outside kernel coverage) are kept as
    // NaN so the drawn lead breaks there instead of bridging the gap.
    const n = Math.max(2, frame.liveSamples);
    const dt = (end - start) / (n - 1);
    for (let i = 0; i < n; i++) {
      const t = i === n - 1 ? end : start + i * dt;
      push(t, frame.resolve(t));
    }
    return { start, end, times, xyz };
  }

  /** Append segment vertex `from` to the polyline-run buffers at `to`. */
  private copyRunVertex(to: number, from: number): void {
    this.runPositions[to * 3] = this.positions[from * 3];
    this.runPositions[to * 3 + 1] = this.positions[from * 3 + 1];
    this.runPositions[to * 3 + 2] = this.positions[from * 3 + 2];
    this.runTimes[to] = this.times[from];
  }

  private ensureCapacity(vertices: number): void {
    if (vertices <= this.capacity) return;
    const cap = Math.max(vertices, this.capacity * 2);
    const positions = new Float32Array(cap * 3);
    const colors = new Float32Array(cap * 3);
    const times = new Float64Array(cap);
    positions.set(this.positions);
    colors.set(this.colors);
    times.set(this.times);
    // Runs never hold more vertices than segments do.
    const runPositions = new Float32Array(cap * 3);
    const runTimes = new Float64Array(cap);
    runPositions.set(this.runPositions);
    runTimes.set(this.runTimes);
    this.runPositions = runPositions;
    this.runTimes = runTimes;
    this.positions = positions;
    this.colors = colors;
    this.times = times;
    this.capacity = cap;
    // A new geometry rather than new attributes on the old one: three.js keys
    // its GPU buffers on the attribute, and a resized attribute on a live
    // geometry is not re-uploaded.
    const old = this.object.geometry;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setDrawRange(0, 0);
    this.object.geometry = geometry;
    old.dispose();
  }
}

/** First index with `arr[i] >= t`. */
function lowerBoundArr(arr: readonly number[], t: number): number {
  let lo = 0,
    hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Linear position at `t` from a sampled window; NaN if either neighbor is. */
function interpolate(src: SampledWindow, t: number): [number, number, number] {
  const { times, xyz } = src;
  if (times.length === 0) return [NaN, NaN, NaN];
  const i = lowerBoundArr(times, t);
  if (i < times.length && Math.abs(times[i] - t) <= EPS) {
    return [xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]];
  }
  if (i === 0 || i >= times.length) return [NaN, NaN, NaN];
  const t0 = times[i - 1],
    t1 = times[i];
  const u = (t - t0) / (t1 - t0);
  const a = (i - 1) * 3,
    b = i * 3;
  return [
    xyz[a] + (xyz[b] - xyz[a]) * u,
    xyz[a + 1] + (xyz[b + 1] - xyz[a + 1]) * u,
    xyz[a + 2] + (xyz[b + 2] - xyz[a + 2]) * u,
  ];
}
