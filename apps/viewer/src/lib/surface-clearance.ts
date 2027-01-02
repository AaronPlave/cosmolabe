/**
 * Clearance of a subject above a body's physical surface (#349). Two
 * conventions, each named in the readout: a shape model (DSK) is measured
 * radially, to the outermost surface along the line to the body's centre;
 * tiled terrain is a datum-defined height, the subject's height above the
 * terrain at its latitude and longitude, both along the datum's normal
 * (radial only for a spherical datum). Tiled terrain goes through the shared
 * bounded `ReadoutTerrain`; shape models through the body's canonical
 * product. No mean-radius stand-in: without a surface reading the answer is
 * unavailable, with the reason.
 */
import type { BodyMesh, IrregularQueryResult, ReadoutClock, ReadoutTerrain, SurfaceIntersection } from '@cosmolabe/three';
import { SURFACE_DELAY_MS, type ClearanceFact } from './body-inspector';

type Vec3 = readonly [number, number, number];

/** Surface provenance for the source details, alongside the clearance itself. */
export interface ClearanceReading extends ClearanceFact {
  /** Product id and version (a terrain checksum, a DSK file). */
  readonly sourceId?: string;
  readonly sourceVersion?: string;
}

/**
 * A reading taken elsewhere is shown while the subject stays within this
 * fraction of that reading's clearance of where it was taken (a camera 30 km
 * up may drift farther between answers than one 20 m up), and never beyond
 * the hold time. It is shown as measured there, the subject's radius then
 * against the surface then, never a new radius against an old direction.
 */
const SHAPE_REACH_FRACTION = 0.25;
/** The smallest such reach, km: close to the surface the clearance itself is not a useful scale. */
const SHAPE_MIN_REACH_KM = 0.01;
const SHAPE_HOLD_MAX_MS = 30_000;
/** A moving subject's reading is refreshed at most this often. */
const REFRESH_MS = 50;
/**
 * Queries in flight at once. A second is sent only when the subject has left
 * the reach of the first's position, so a camera moving faster than a query
 * answers is not left waiting for an answer it can no longer use. The older
 * query still completes (its tiles stay loaded, and its answer is kept).
 */
const MAX_INFLIGHT = 2;
/** Transient query failures in a row before the reading settles as unavailable; waits between tries. */
const RETRY_DELAYS_MS = [500, 2000, 8000];
const RECENT_ANSWERS = 8;

/**
 * Directions this close are the same direction: a paused subject re-read
 * each frame, whose position can differ in the last bits. 1e-6° is about
 * 4 µm at Bennu's surface, far below any motion worth a new query.
 */
const SAME_DEG = 1e-6;

/** Angle between two directions, accurate near zero (atan2 of |a×b| and a·b, not acos). */
const angleDeg = (a: Vec3, b: Vec3) => {
  const cx = a[1] * b[2] - a[2] * b[1], cy = a[2] * b[0] - a[0] * b[2], cz = a[0] * b[1] - a[1] * b[0];
  return Math.atan2(Math.hypot(cx, cy, cz), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * 180 / Math.PI;
};

let nextMeshId = 1;
const meshIds = new WeakMap<object, number>();
const meshId = (bm: object) => {
  let id = meshIds.get(bm);
  if (id == null) meshIds.set(bm, id = nextMeshId++);
  return id;
};

interface ShapeAnswer {
  /** The subject's body-fixed position when asked (its direction is the ray's). */
  readonly direction: Vec3;
  readonly at: number;
  /** Radius of the outermost surface along `direction`, or null where the product has no surface (a miss). */
  readonly surfaceKm: number | null;
  readonly deviationKm: number | null;
}

/**
 * Clearance above a DSK shape model (#349). The canonical packed product is
 * the one source whenever the body has it, so camera distance, residency and
 * level of detail cannot change which surface is measured; resident source
 * plates answer only for a shape with no canonical product.
 *
 * Answers, hits and misses alike, are held per surface identity (the mesh,
 * the product's id, version and revision, and the subject): a paused epoch
 * asks once, a miss is not asked again, a new catalog or product starts
 * afresh. Transient failures are retried a bounded number of times, then the
 * reading settles as unavailable until the surface or selection changes.
 */
export class ShapeClearance {
  private key: string | null = null;
  private answers: ShapeAnswer[] = [];
  private inflight: { controller: AbortController; direction: Vec3 }[] = [];
  private failures = 0;
  private retryAt = 0;
  private source: { id: string; version: string } | null = null;
  private delayed = false;

  /** `onSettle` is called when an asynchronous query completes, so the caller can re-read. */
  constructor(private readonly onSettle: () => void) {}

  dispose(): void {
    this.reset(null);
  }

  /** Queries issued for the current surface identity (for tests and diagnostics). */
  requests = 0;

  read(bm: BodyMesh, position: Vec3, subject: string, now = performance.now()): ClearanceReading {
    const canonical = bm.dskCanonicalSource;
    const key = `${meshId(bm)}\u0000${canonical ? `${canonical.id}\u0000${canonical.version}\u0000${canonical.revision}` : 'native'}\u0000${subject}`;
    if (key !== this.key) this.reset(key, canonical);
    const r = Math.hypot(...position);
    if (!(r > 0)) return { surface: 'shape', convention: 'radial', valueKm: null, status: 'unavailable', reason: 'No position' };

    if (!canonical) {
      // No camera-independent product: the resident source plates, or nothing.
      const ray = bm.dskRadialRay([position[0], position[1], position[2]]);
      const native = ray ? bm.intersectDskRay(ray, { maxMeshErrorKm: 0.001 }) : null;
      if (native && native.kind !== 'unavailable') return this.fromNative(native, r);
      return { surface: 'shape', convention: 'radial', valueKm: null, status: 'unavailable', reason: 'Shape model not loaded' };
    }

    const near = this.nearest(position, now);
    const separation = near ? angleDeg(near.direction, position) : Infinity;
    const exhausted = this.failures >= RETRY_DELAYS_MS.length;
    // Ask when there is no answer here, or a moving subject's answer is old.
    const wanted = !near || (separation > SAME_DEG && now - near.at >= REFRESH_MS);
    if (wanted && !exhausted && now >= this.retryAt && this.inflight.length < MAX_INFLIGHT
      && (this.inflight.length === 0 || this.outOfReach(this.inflight[this.inflight.length - 1].direction, position))) this.request(bm, position, now);
    const provenance = { sourceId: this.source?.id, sourceVersion: this.source?.version };
    if (near) {
      const status = separation <= SAME_DEG ? 'current' : 'held';
      if (near.surfaceKm == null) return { surface: 'shape', convention: 'radial', valueKm: null, status: 'uncovered', reason: 'No shape-model surface below', ...provenance };
      // Along the same direction the radius is the subject's own, now; elsewhere
      // the reading is the one taken there, radius and surface together.
      const radiusKm = status === 'current' ? r : Math.hypot(...near.direction);
      // Delayed from SURFACE_DELAY_MS, until a reading a third as old (or one
      // along this direction) lands: answers that come about that often read
      // steadily as delayed instead of flipping.
      const ageMs = now - near.at;
      this.delayed = status === 'current' ? false : ageMs >= SURFACE_DELAY_MS ? true : ageMs < SURFACE_DELAY_MS / 3 ? false : this.delayed;
      return { surface: 'shape', convention: 'radial', valueKm: radiusKm - near.surfaceKm, status, uncertaintyKm: near.deviationKm, ageMs, delayed: this.delayed, ...provenance };
    }
    if (exhausted) return { surface: 'shape', convention: 'radial', valueKm: null, status: 'unavailable', reason: 'Shape model query failed', ...provenance };
    return { surface: 'shape', convention: 'radial', valueKm: null, status: 'pending', reason: this.failures ? 'Retrying shape model query' : 'Querying shape model', ...provenance };
  }

  private reset(key: string | null, canonical?: { id: string; version: string } | null): void {
    for (const q of this.inflight) q.controller.abort();
    this.inflight = [];
    this.key = key;
    this.answers = [];
    this.failures = 0;
    this.retryAt = 0;
    this.requests = 0;
    this.delayed = false;
    this.source = canonical ? { id: canonical.id, version: canonical.version } : null;
  }

  /** A position `position` is out of reach of one asked at `asked`, judged by the latest answer's clearance. */
  private outOfReach(asked: Vec3, position: Vec3): boolean {
    const last = this.answers.filter(a => a.surfaceKm != null).at(-1);
    if (!last) return false;
    const reach = Math.max(SHAPE_MIN_REACH_KM, SHAPE_REACH_FRACTION * Math.abs(Math.hypot(...last.direction) - last.surfaceKm!));
    return Math.hypot(position[0] - asked[0], position[1] - asked[1], position[2] - asked[2]) > reach;
  }

  /** The answer along this direction, or else the closest one still within reach of where it was taken. */
  private nearest(position: Vec3, now: number): ShapeAnswer | null {
    let best: ShapeAnswer | null = null, bestDistance = Infinity;
    for (const a of this.answers) {
      if (angleDeg(a.direction, position) <= SAME_DEG) return a;
      if (a.surfaceKm == null || now - a.at > SHAPE_HOLD_MAX_MS) continue;
      const distance = Math.hypot(position[0] - a.direction[0], position[1] - a.direction[1], position[2] - a.direction[2]);
      const reach = Math.max(SHAPE_MIN_REACH_KM, SHAPE_REACH_FRACTION * Math.abs(Math.hypot(...a.direction) - a.surfaceKm));
      if (distance <= reach && (distance < bestDistance || (distance === bestDistance && best && a.at > best.at))) { best = a; bestDistance = distance; }
    }
    return best;
  }

  private fromNative(hit: Exclude<SurfaceIntersection, { kind: 'unavailable' }>, r: number): ClearanceReading {
    const source = hit.metadata.source;
    if (hit.kind === 'miss') return { surface: 'shape', convention: 'radial', valueKm: null, status: 'uncovered', reason: 'No shape-model surface below', sourceId: source.id, sourceVersion: source.version };
    const surfaceKm = Math.hypot(hit.position.xKm, hit.position.yKm, hit.position.zKm);
    return { surface: 'shape', convention: 'radial', valueKm: r - surfaceKm, status: 'current', uncertaintyKm: hit.accuracy.meshDeviationBoundKm,
      sourceId: source.id, sourceVersion: source.version };
  }

  private request(bm: BodyMesh, position: Vec3, now: number): void {
    const controller = new AbortController();
    const direction: Vec3 = [position[0], position[1], position[2]];
    this.inflight.push({ controller, direction });
    this.requests++;
    const key = this.key;
    const settle = (answer: ShapeAnswer | null) => {
      if (controller.signal.aborted || key !== this.key) return;
      this.inflight = this.inflight.filter(q => q.controller !== controller);
      if (answer) {
        this.answers = [...this.answers.filter(a => angleDeg(a.direction, direction) > SAME_DEG), answer].slice(-RECENT_ANSWERS);
        this.failures = 0;
      } else {
        this.failures++;
        this.retryAt = performance.now() + (RETRY_DELAYS_MS[this.failures - 1] ?? Infinity);
      }
      this.onSettle();
    };
    void bm.requestDskRadialSurface([...direction], 'canonical', controller.signal).then((result: SurfaceIntersection | IrregularQueryResult | null) => {
      if (result && result.kind === 'hits' && result.hits[0]) {
        const p = result.hits[0].position;
        settle({ direction, at: now, surfaceKm: Math.hypot(p.xKm, p.yKm, p.zKm), deviationKm: result.meshDeviationBoundKm });
      } else if (result && (result.kind === 'miss' || result.kind === 'hits')) {
        // A miss is an answer: no surface below here in this product. It is held like a hit.
        settle({ direction, at: now, surfaceKm: null, deviationKm: null });
      } else {
        settle(null);
      }
    }).catch(() => settle(null));
  }
}

/**
 * Which kind of surface `bm` offers for clearance, independent of whether
 * the subject's position is known: a shape model, tiled terrain, or none.
 */
export function clearanceSurface(bm: Pick<BodyMesh, 'body' | 'hasTerrain'> | undefined): ClearanceFact['surface'] {
  if (!bm) return 'none';
  if (bm.body.geometryType === 'Dsk') return 'shape';
  return bm.hasTerrain ? 'terrain' : 'none';
}

/**
 * Clearance when the subject's position is missing: the surface kind, its
 * convention and product stay, so the readout keeps its metric and says why
 * there is no value.
 */
export function clearanceWithoutPosition(bm: BodyMesh | undefined, reason = 'No position now'): ClearanceReading {
  const surface = clearanceSurface(bm);
  if (!bm || surface === 'none') return { surface: 'none', valueKm: null, status: 'unavailable' };
  if (surface === 'shape') {
    const canonical = bm.dskCanonicalSource;
    return { surface, convention: 'radial', valueKm: null, status: 'unavailable', reason, sourceId: canonical?.id, sourceVersion: canonical?.version };
  }
  return { surface, convention: bm.terrainDatum?.heightConvention === 'radial' ? 'radial' : 'datum-normal', valueKm: null, status: 'unavailable', reason,
    sourceId: bm.terrainSourceId ?? undefined, sourceVersion: bm.terrainSourceRevision };
}

/** Clearance above tiled terrain through the shared bounded readout. */
export function terrainClearance(readout: ReadoutTerrain, bm: BodyMesh, position: Vec3, subject: unknown, clock: ReadoutClock | number | null = null): ClearanceReading {
  const convention = bm.terrainDatum?.heightConvention === 'radial' ? 'radial' as const : 'datum-normal' as const;
  const geodetic = bm.terrainBodyFixedToGeodetic({ xKm: position[0], yKm: position[1], zKm: position[2] });
  if (!geodetic || geodetic.heightKm == null) return { surface: 'terrain', valueKm: null, status: 'unavailable', convention, reason: 'Terrain cannot be queried here' };
  // The clock bounds how long, and through which steps, a reading from another subpoint may be held.
  const r = readout.read(bm, { ...geodetic, heightKm: geodetic.heightKm }, undefined, subject, clock);
  return {
    surface: 'terrain', valueKm: r.altitudeKm, status: r.status, convention, ageMs: r.ageMs, refining: r.refining, delayed: r.delayed,
    reason: r.status === 'uncovered' ? 'No terrain data here' : r.status === 'pending' ? 'Sampling terrain' : undefined,
    uncertaintyKm: r.sample?.uncertaintyKm ?? r.sample?.source.uncertaintyKm ?? null,
    sourceId: r.sample?.source.id ?? bm.terrainSourceId ?? undefined,
    sourceVersion: r.sample?.source.version ?? bm.terrainSourceRevision,
  };
}
