/**
 * Radial clearance of a subject above a body's physical surface (#349): the
 * height above the outermost surface straight below, along the line to the
 * body's centre. Tiled terrain goes through the shared bounded `ReadoutTerrain`;
 * shape models (DSK) through the body's own physical queries, resident or
 * streamed, independent of camera distance and visual level of detail. No
 * mean-radius stand-in: without a surface reading the answer is unavailable.
 */
import type { BodyMesh, IrregularQueryResult, ReadoutTerrain, SurfaceIntersection } from '@cosmolabe/three';
import type { ClearanceFact } from './body-inspector';

type Vec3 = readonly [number, number, number];

/** Surface provenance for the source details, alongside the clearance itself. */
export interface ClearanceReading extends ClearanceFact {
  /** Product id and version (a terrain checksum, a DSK file). */
  readonly sourceId?: string;
  readonly sourceVersion?: string;
}

/** A held shape reading stays valid within this great-circle angle; beyond it, the subject has moved on. */
const SHAPE_HOLD_DEG = 0.1;
const REFRESH_MS = 200;

const angleDeg = (a: Vec3, b: Vec3) => {
  const dot = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b));
  return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
};

/** Clearance above a DSK shape model, with one radial query in flight at a time. */
export class ShapeClearance {
  private held: { key: string; direction: Vec3; surfaceKm: number; deviationKm: number | null; sourceId: string; sourceVersion?: string; at: number } | null = null;
  private miss: { key: string; direction: Vec3 } | null = null;
  private inflight: { key: string; controller: AbortController } | null = null;

  /** `onSettle` is called when an asynchronous query completes, so the caller can re-read. */
  constructor(private readonly onSettle: () => void) {}

  dispose(): void {
    this.inflight?.controller.abort();
    this.inflight = null;
  }

  read(bm: BodyMesh, position: Vec3, subject: string, now = performance.now()): ClearanceReading {
    const key = `${bm.body.name}\u0000${subject}`;
    const r = Math.hypot(...position);
    if (!(r > 0)) return { surface: 'shape', valueKm: null, status: 'unavailable' };
    // Resident source plates answer synchronously and exactly.
    const ray = bm.dskRadialRay([position[0], position[1], position[2]]);
    const native = ray ? bm.intersectDskRay(ray, { maxMeshErrorKm: 0.001 }) : null;
    if (native && native.kind !== 'unavailable') return this.fromNative(native, r);
    if (!bm.hasCanonicalDskQuery) return { surface: 'shape', valueKm: null, status: 'unavailable' };

    const held = this.held?.key === key ? this.held : null;
    const separation = held ? angleDeg(held.direction, position) : Infinity;
    // Refresh a nearby reading at most every REFRESH_MS; a jump (seek, new selection) asks at once.
    const stale = !held || separation > SHAPE_HOLD_DEG || (separation > 0 && now - held.at >= REFRESH_MS);
    if (stale && this.inflight?.key !== key) this.request(bm, position, key, now);
    if (this.miss?.key === key && angleDeg(this.miss.direction, position) === 0) return { surface: 'shape', valueKm: null, status: 'uncovered' };
    if (held && separation <= SHAPE_HOLD_DEG) {
      return { surface: 'shape', valueKm: r - held.surfaceKm, status: separation === 0 ? 'current' : 'held',
        uncertaintyKm: held.deviationKm, sourceId: held.sourceId, sourceVersion: held.sourceVersion };
    }
    return { surface: 'shape', valueKm: null, status: 'pending' };
  }

  private fromNative(hit: Exclude<SurfaceIntersection, { kind: 'unavailable' }>, r: number): ClearanceReading {
    const source = hit.metadata.source;
    if (hit.kind === 'miss') return { surface: 'shape', valueKm: null, status: 'uncovered', sourceId: source.id, sourceVersion: source.version };
    const surfaceKm = Math.hypot(hit.position.xKm, hit.position.yKm, hit.position.zKm);
    return { surface: 'shape', valueKm: r - surfaceKm, status: 'current', uncertaintyKm: hit.accuracy.meshDeviationBoundKm,
      sourceId: source.id, sourceVersion: source.version };
  }

  private request(bm: BodyMesh, position: Vec3, key: string, now: number): void {
    this.inflight?.controller.abort();
    const controller = new AbortController();
    this.inflight = { key, controller };
    const direction: Vec3 = [position[0], position[1], position[2]];
    void bm.requestDskRadialSurface([...direction], 'canonical', controller.signal).then((result: SurfaceIntersection | IrregularQueryResult | null) => {
      if (controller.signal.aborted) return;
      this.inflight = null;
      if (result && result.kind === 'hits' && result.hits[0]) {
        const p = result.hits[0].position;
        this.held = { key, direction, surfaceKm: Math.hypot(p.xKm, p.yKm, p.zKm), deviationKm: result.meshDeviationBoundKm,
          sourceId: result.metadata.source.id, sourceVersion: result.metadata.source.version, at: now };
        this.miss = null;
      } else if (result && (result.kind === 'miss' || (result.kind === 'hits' && !result.hits[0]))) {
        this.miss = { key, direction };
      }
      this.onSettle();
    }).catch(() => {
      if (!controller.signal.aborted) { this.inflight = null; this.onSettle(); }
    });
  }
}

/** Clearance above tiled terrain through the shared bounded readout. */
export function terrainClearance(readout: ReadoutTerrain, bm: BodyMesh, position: Vec3, subject: unknown): ClearanceReading {
  const geodetic = bm.terrainBodyFixedToGeodetic({ xKm: position[0], yKm: position[1], zKm: position[2] });
  if (!geodetic || geodetic.heightKm == null) return { surface: 'terrain', valueKm: null, status: 'unavailable' };
  const r = readout.read(bm, { ...geodetic, heightKm: geodetic.heightKm }, undefined, subject);
  return {
    surface: 'terrain', valueKm: r.altitudeKm, status: r.status,
    uncertaintyKm: r.sample?.uncertaintyKm ?? r.sample?.source.uncertaintyKm ?? null,
    sourceId: r.sample?.source.id ?? bm.terrainSourceId ?? undefined,
    sourceVersion: r.sample?.source.version ?? bm.terrainSourceRevision,
  };
}
