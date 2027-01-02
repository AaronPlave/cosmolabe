/**
 * Sensor footprints: the `sensor` branch of an observation's coverage
 * (issue #28, Phase 2).
 *
 *   getfov boundary → `sideDivisions` rays per side → sincpt per ray → polygon,
 *   and ilumin at the boresight intercept for phase/incidence/emission.
 *
 * Every number comes from CSPICE; this only chooses the rays. It takes an
 * engine through `FootprintGeometryProvider` — a contract owned here, the
 * GeometryFinderProvider pattern — rather than widening core's SpiceInstance,
 * which carries no FOV or surface-intercept routine and does not grow.
 * `@cosmolabe/frames`' heritage adapter and `@cosmolabe/spice` both satisfy it
 * structurally.
 *
 * The intercept `method` is a parameter, not hard-wired to `ELLIPSOID`, so an
 * irregular DSK-backed target (67P) is the same call with
 * `DSK/UNPRIORITIZED` — no target-specific path.
 */
import type { AberrationCorrection, IlluminationAngles, SpiceInstance, Vec3 } from '../spice-injection.js';
import type { ObservationIllumination } from './Observation.js';

/** The CSPICE surface a footprint needs. */
export interface FootprintGeometryProvider {
  /** Apparent target direction, used to find an interior ray when the target is partly or wholly inside the FOV. */
  spkpos?: SpiceInstance['spkpos'];
  getfov(instId: number, maxBounds?: number): {
    shape: 'POLYGON' | 'RECTANGLE' | 'CIRCLE' | 'ELLIPSE';
    frame: string;
    boresight: Vec3;
    bounds: Vec3[];
  };
  sincpt(
    method: string, target: string, et: number, fixref: string,
    abcorr: AberrationCorrection, observer: string, dref: string, dvec: Vec3,
  ): { point: Vec3; found: boolean; trgepc: number; srfvec: Vec3 };
  ilumin(
    method: string, target: string, et: number, fixref: string,
    abcorr: AberrationCorrection, observer: string, spoint: Vec3,
  ): IlluminationAngles;
}

/** Narrow an injected engine to the footprint capability, or null without it. */
export function footprintGeometryProviderOf(spice: unknown): FootprintGeometryProvider | null {
  const s = spice as Partial<FootprintGeometryProvider> | null | undefined;
  return s != null && typeof s.getfov === 'function' && typeof s.sincpt === 'function' && typeof s.ilumin === 'function'
    ? (s as FootprintGeometryProvider)
    : null;
}

export interface FootprintRequest {
  /** NAIF instrument ID, whose IK defines the FOV. */
  instrumentId: number;
  /** Target body, as SPICE names it. */
  target: string;
  /** Observer (the spacecraft), as SPICE names it. */
  observer: string;
  /** The target's body-fixed frame (`IAU_SATURN`). Footprint points are in it. */
  fixref: string;
  et: number;
  /** Explicit at every call site, as everywhere in core. The PDS oracle
   *  (Phase 1) measured the archives' convention as `LT+S`. */
  abcorr: AberrationCorrection;
  /** Boundary rays per side of the FOV (per quadrant of a circle/ellipse). Default 8. */
  sideDivisions?: number;
  /** sincpt/ilumin shape method. Default `ELLIPSOID`; `DSK/UNPRIORITIZED` for a DSK target. */
  method?: string;
  /** Optional reference radii in km, used to seed the limb search. */
  radii?: Vec3;
}

export interface Footprint {
  et: number;
  /** Body-fixed (km) intercept per boundary ray, in order around the FOV;
   *  `null` where the ray misses the target (off the limb). */
  boundary: (Vec3 | null)[];
  /** Body-fixed boresight intercept, or null when the boresight misses. */
  boresight: Vec3 | null;
  /** At the boresight intercept, when there is one. */
  illumination?: Required<ObservationIllumination>;
  /** True when every boundary ray hit: the polygon is the whole FOV. */
  complete: boolean;
  /** Ordered ellipsoid/FOV contour at acquisition. The closing point is implicit. */
  contour?: Vec3[];
  /** A physical interior intercept: for the clipped contour, or on a shape model that the
   *  boresight and every boundary ray miss. */
  interior?: Vec3;
}

const DEG = 180 / Math.PI;

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (s: number, a: Vec3): Vec3 => [s * a[0], s * a[1], s * a[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => scale(1 / norm(a), a);
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/**
 * The boundary ray directions of an IK field of view, in the instrument frame,
 * ordered around the FOV and not closed (the first ray is not repeated).
 *
 * Polygons and rectangles: each edge between consecutive corner vectors is cut
 * into `sideDivisions` steps (interpolated on the boresight-normal plane, so
 * rays stay on the true edge of the pyramid). Circles and ellipses:
 * `4 × sideDivisions` rays around the cone, from the IK's reference vector
 * (and, for an ellipse, its second semi-axis vector).
 */
export function fovBoundaryRays(
  fov: ReturnType<FootprintGeometryProvider['getfov']>,
  sideDivisions = 8,
): Vec3[] {
  const n = Math.max(1, Math.floor(sideDivisions));
  const b = unit(fov.boresight);
  // Each bound vector, scaled to meet the plane one unit along the boresight.
  const onPlane = (v: Vec3): Vec3 => scale(1 / dot(v, b), v);
  if (fov.shape === 'CIRCLE' || fov.shape === 'ELLIPSE') {
    const a1 = sub(onPlane(fov.bounds[0]!), b);
    let a2: Vec3;
    if (fov.shape === 'ELLIPSE') {
      a2 = sub(onPlane(fov.bounds[1]!), b);
    } else {
      const dir = unit(cross(b, a1));
      a2 = scale(norm(a1), dir);
    }
    const m = 4 * n;
    const rays: Vec3[] = [];
    for (let i = 0; i < m; i++) {
      const th = (2 * Math.PI * i) / m;
      rays.push(add(b, add(scale(Math.cos(th), a1), scale(Math.sin(th), a2))));
    }
    return rays;
  }
  const corners = fov.bounds.map(onPlane);
  const rays: Vec3[] = [];
  for (let c = 0; c < corners.length; c++) {
    const p = corners[c]!;
    const q = corners[(c + 1) % corners.length]!;
    for (let k = 0; k < n; k++) rays.push(add(p, scale(k / n, sub(q, p))));
  }
  return rays;
}

type PlanePoint = [number, number];
const cross2 = (a: PlanePoint, b: PlanePoint) => a[0] * b[1] - a[1] * b[0];
const minus = (a: PlanePoint, b: PlanePoint): PlanePoint => [a[0] - b[0], a[1] - b[1]];
const along = (a: PlanePoint, b: PlanePoint, t: number): PlanePoint => [a[0] + b[0] * t, a[1] + b[1] * t];

/** The FOV in the plane one unit along its boresight. */
function fovPlane(fov: ReturnType<FootprintGeometryProvider['getfov']>) {
  const z = unit(fov.boresight);
  const plane = (v: Vec3): Vec3 => scale(1 / dot(z, v), v);
  const x = unit(sub(plane(fov.bounds[0]!), z));
  const y = cross(z, x);
  const xy = (v: Vec3): PlanePoint => [dot(v, x), dot(v, y)];
  const xyz = (p: PlanePoint): Vec3 => add(z, add(scale(p[0], x), scale(p[1], y)));
  const polygon = fov.bounds.map(p => xy(plane(p)));
  const ellipse = fov.shape === 'CIRCLE' || fov.shape === 'ELLIPSE';
  const axisA = polygon[0]![0];
  const axisB = fov.shape === 'ELLIPSE' ? polygon[1]![1] : axisA;
  const edgeRadius = (p: PlanePoint, d: PlanePoint): number => {
    if (ellipse) {
      const a = (d[0] / axisA) ** 2 + (d[1] / axisB) ** 2;
      const b = p[0] * d[0] / axisA ** 2 + p[1] * d[1] / axisB ** 2;
      const c = (p[0] / axisA) ** 2 + (p[1] / axisB) ** 2 - 1;
      return (-b + Math.sqrt(Math.max(0, b * b - a * c))) / a;
    }
    let nearest = Infinity;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!;
      const edge = minus(polygon[(i + 1) % polygon.length]!, a);
      const from = minus(a, p);
      const den = cross2(d, edge);
      if (Math.abs(den) < 1e-20) continue;
      const t = cross2(from, edge) / den;
      const u = cross2(from, d) / den;
      if (t >= 0 && u >= -1e-10 && u <= 1 + 1e-10) nearest = Math.min(nearest, t);
    }
    return nearest;
  };
  /** Points inside the FOV most likely to be on the target, given its apparent centre: the centre
   *  itself (or where its direction leaves the FOV), then the nearest point of each side. */
  const seeds = (target: Vec3): { towards: PlanePoint[]; sides: PlanePoint[] } => {
    if (!(dot(z, target) > 0)) return { towards: [], sides: [] };
    const center = xy(plane(target));
    const len = Math.hypot(...center);
    let towards = center;
    if (len > 0) {
      const dir: PlanePoint = [center[0] / len, center[1] / len];
      towards = along([0, 0], dir, Math.min(len, edgeRadius([0, 0], dir) * (1 - 1e-10)));
    }
    // A narrow overlap can fall entirely between the original edge samples.
    const sides = ellipse ? [] : polygon.map((from, i): PlanePoint => {
      const edge = minus(polygon[(i + 1) % polygon.length]!, from);
      const offset = minus(center, from);
      const t = (offset[0] * edge[0] + offset[1] * edge[1]) / (edge[0] ** 2 + edge[1] ** 2);
      return along([0, 0], along(from, edge, Math.max(0, Math.min(1, t))), 1 - 1e-10);
    });
    return { towards: [towards], sides };
  };
  return { xy, xyz, edgeRadius, seeds };
}

/**
 * Trace the clipped apparent disk in the IK boresight plane. Each radial ray
 * in this plane starts inside both the FOV and the target disk. Its endpoint
 * is either on the IK boundary or at the last successful CSPICE intercept
 * before the limb. Each stored point therefore uses sincpt's surface-specific
 * light time and stellar aberration, including for a disk away from boresight.
 */
function* clippedContour(
  fov: ReturnType<FootprintGeometryProvider['getfov']>,
  rays: Vec3[],
  boundary: (Vec3 | null)[],
  hit: (ray: Vec3) => Vec3 | null,
  target: Vec3,
  radii?: Vec3,
): Generator<void, Pick<Footprint, 'contour' | 'interior'> | null> {
  type Point = PlanePoint;
  const { xy, xyz, edgeRadius, seeds } = fovPlane(fov);

  const candidates: Point[] = [[0, 0]];
  const edgeHits = rays.filter((_, i) => boundary[i] !== null).map(xy);
  if (edgeHits.length) {
    const mean = edgeHits.reduce<Point>((a, p) => along(a, p, 1 / edgeHits.length), [0, 0]);
    candidates.unshift(along([0, 0], mean, 1 - 1e-7));
  }
  const { towards, sides } = seeds(target);
  candidates.unshift(...towards);
  candidates.push(...sides);

  for (const candidate of candidates) {
    let seed = candidate;
    let interior = hit(xyz(seed));
    if (!interior) continue;
    const length = Math.hypot(...seed);
    if (length > 0) {
      const outward: Point = [seed[0] / length, seed[1] / length];
      if (length > 0.99 * edgeRadius([0, 0], outward)) {
        // Move a seed on the FOV rim into the overlap so the angular samples
        // describe both boundary arcs, even for a narrow limb crossing.
        let good = 0;
        let bad = 1;
        for (let i = 0; i < 14; i++) {
          const mid = (good + bad) / 2;
          if (hit(xyz(along(seed, seed, -mid)))) good = mid;
          else bad = mid;
        }
        const inner = along(seed, seed, -good / 2);
        const innerHit = hit(xyz(inner));
        if (innerHit) { seed = inner; interior = innerHit; }
      }
    }
    yield;
    const angles = Array.from({ length: 48 }, (_, i) => 2 * Math.PI * i / 48);
    for (const ray of edgeHits.length ? rays : []) {
      const [a, b] = minus(xy(ray), seed);
      angles.push((Math.atan2(b, a) + 2 * Math.PI) % (2 * Math.PI));
    }
    angles.sort((a, b) => a - b);
    const contour: Vec3[] = [];
    let previous = -Infinity;
    const angularRadius = radii ? Math.max(...radii) / norm(target) : Infinity;
    const searchDistance = angularRadius > 0 ? 4 * angularRadius : Infinity;
    for (const angle of angles) {
      if (angle - previous < 1e-8) continue;
      previous = angle;
      const dir: Point = [Math.cos(angle), Math.sin(angle)];
      const edge = edgeRadius(seed, dir);
      if (!(edge > 0) || !Number.isFinite(edge)) continue;
      let end = Math.min(edge, searchDistance);
      let point = hit(xyz(along(seed, dir, end)));
      // Don't let a very small disk force a search across the full camera FOV.
      while (point && end < edge) {
        end = Math.min(edge, end * 4);
        point = hit(xyz(along(seed, dir, end)));
      }
      if (!point) {
        let start = 0;
        point = interior;
        for (let i = 0; i < 24; i++) {
          const mid = start + (end - start) / 2;
          const found = hit(xyz(along(seed, dir, mid)));
          if (found) { start = mid; point = found; }
          else end = mid;
        }
      }
      contour.push(point);
      yield;
    }
    if (contour.length < 3) continue;
    // A single tangent ray has no surface area.
    const size = Math.max(...contour.map(p => norm(sub(p, interior))));
    const relativeArea = norm(contour.reduce<Vec3>((sum, p, i) =>
      add(sum, cross(sub(p, interior), sub(contour[(i + 1) % contour.length]!, interior))), [0, 0, 0]));
    if (size > 0 && relativeArea > 1e-10 * size ** 2) return { contour, interior };
  }
  return null;
}

/** One footprint: the FOV intersected with the target at `req.et`. */
export function computeFootprint(provider: FootprintGeometryProvider, req: FootprintRequest): Footprint {
  const fov = provider.getfov(req.instrumentId);
  return footprintFromFov(provider, fov, req);
}

/** `computeFootprint` with the FOV already read — the per-sample path, so a
 *  swath reads the IK once rather than once per instant. */
export function footprintFromFov(
  provider: FootprintGeometryProvider,
  fov: ReturnType<FootprintGeometryProvider['getfov']>,
  req: FootprintRequest,
): Footprint {
  const steps = footprintStepsFromFov(provider, fov, req);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** As above, with a yield between expensive limb samples for frame-budgeted consumers. */
export function* footprintStepsFromFov(
  provider: FootprintGeometryProvider,
  fov: ReturnType<FootprintGeometryProvider['getfov']>,
  req: FootprintRequest,
): Generator<void, Footprint> {
  const method = req.method ?? 'ELLIPSOID';
  const hit = (dir: Vec3): Vec3 | null => {
    const r = provider.sincpt(method, req.target, req.et, req.fixref, req.abcorr, req.observer, fov.frame, dir);
    return r.found ? r.point : null;
  };
  const rays = fovBoundaryRays(fov, req.sideDivisions);
  const boundary = rays.map(hit);
  const boresight = hit(fov.boresight);
  const out: Footprint = {
    et: req.et,
    boundary,
    boresight,
    complete: boundary.every((p) => p !== null),
  };
  if (!out.complete && provider.spkpos) {
    const ellipsoid = method.trim().toUpperCase() === 'ELLIPSOID';
    if (ellipsoid || !boresight && boundary.every(p => p === null)) {
      const apparent = provider.spkpos(req.target, req.et, fov.frame, req.abcorr, req.observer).position;
      if (ellipsoid) {
        const closed = yield* clippedContour(fov, rays, boundary, hit, apparent, req.radii);
        if (closed) Object.assign(out, closed);
      } else {
        // A whole body can sit between the boresight and the edges. Its limb is not traced on a
        // shape model, but one intercept shows that the body is in view.
        const { xyz, seeds } = fovPlane(fov);
        const { towards, sides } = seeds(apparent);
        for (const seed of [...towards, ...sides]) {
          const interior = hit(xyz(seed));
          if (interior) { out.interior = interior; break; }
        }
      }
    }
  }
  if (boresight) {
    const a = provider.ilumin(method, req.target, req.et, req.fixref, req.abcorr, req.observer, boresight);
    out.illumination = {
      phaseDeg: a.phaseAngle * DEG,
      incidenceDeg: a.solarIncidence * DEG,
      emissionDeg: a.emission * DEG,
    };
  }
  return out;
}

/**
 * The sincpt/ilumin shape method for an observation's target, in order:
 * the observation's own `surfaceMethod`; the target body's catalog
 * `geometry.surfaceMethod`; `DSK/UNPRIORITIZED` when the target is drawn as a
 * DSK — Cosmographia's `{ "type": "DSK", "kernel": … }`, which the loader
 * normalises to `type: "Dsk"`, or a `dsk`/`.bds` shape source — else
 * `ELLIPSOID`. One rule for every target, so an irregular body (67P in an
 * official Rosetta catalog) needs no target-specific path.
 */
export function resolveSurfaceMethod(
  observation: { surfaceMethod?: string },
  targetGeometry: Record<string, unknown> | undefined,
): string {
  if (observation.surfaceMethod) return observation.surfaceMethod;
  const g = targetGeometry ?? {};
  if (typeof g.surfaceMethod === 'string' && g.surfaceMethod) return g.surfaceMethod;
  if (typeof g.type === 'string' && g.type.toUpperCase() === 'DSK') return 'DSK/UNPRIORITIZED';
  const names = [g.dsk, g.source, g.kernel, g.shapeModel].filter((v): v is string => typeof v === 'string');
  if (g.dsk !== undefined || names.some((n) => /\.bds$/i.test(n))) return 'DSK/UNPRIORITIZED';
  return 'ELLIPSOID';
}

/** Planetocentric `[longitude east, latitude]` (degrees) of a body-fixed point. */
export function bodyFixedToLonLat(p: Vec3): [number, number] {
  return [Math.atan2(p[1], p[0]) * DEG, Math.atan2(p[2], Math.hypot(p[0], p[1])) * DEG];
}

/**
 * The surface point (body-fixed km) of the reference ellipsoid at a
 * planetocentric longitude east / latitude — where a given (ODE) footprint
 * vertex sits. Planetocentric: the point is along the direction from the
 * centre, not the ellipsoid normal.
 */
export function lonLatToBodyFixed(lonDeg: number, latDeg: number, radii: Vec3): Vec3 {
  const lon = lonDeg / DEG;
  const lat = latDeg / DEG;
  const d: Vec3 = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const r = 1 / Math.sqrt((d[0] / radii[0]) ** 2 + (d[1] / radii[1]) ** 2 + (d[2] / radii[2]) ** 2);
  return scale(r, d);
}
