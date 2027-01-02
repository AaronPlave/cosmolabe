import type { BodyMesh } from './BodyMesh.js';
import type { TerrainSample } from './TerrainSampler.js';

interface ReadoutPosition { latDeg: number; lonDeg: number; heightKm: number }
interface Reading {
  body: BodyMesh;
  /** What the altitude describes (the camera, or a selected body over its
   * parent). Two subjects over the same terrain never share a reading. */
  subject: unknown;
  revision: number | null;
  position: ReadoutPosition;
  at: number;
  /** Simulation epoch (ET) of the subject position sampled, when the caller gives one. */
  et: number | null;
  /** The terrain source (product and version) the reading was taken from. */
  source: string | null;
}

/** Wall-clock gap between requests for finer terrain under a coarse reading, ms. */
const DETAIL_REQUEST_MS = 500;

/** The clock as the caller sees it: the epoch now and the playback rate (0 when paused). */
export interface ReadoutClock { et: number; rate: number }

/** Minimum wall-clock age before a moving subject's reading is refreshed. */
const REFRESH_MS = 50;
/**
 * Where the body's radius is unknown, a held or in-flight reading applies
 * only while its subject stays this close (great-circle degrees) to where it
 * was sampled. With a radius, the bound scales with the subject's height
 * instead (READOUT_REACH_FRACTION): a camera 30 km up may drift farther
 * between samples than one 20 m up, and either way a seek, a selection change
 * or a jump clears the reading until a sample at the new location completes.
 */
export const READOUT_JUMP_DEG = 0.1;
/** A held reading applies while the subject stays within this fraction of its sampled height of where it was sampled. */
export const READOUT_REACH_FRACTION = 0.25;
/** The smallest such reach, km: close to the ground the sampled height itself is not a useful scale. */
export const READOUT_MIN_REACH_KM = 0.01;
/** A held reading from another position is never kept longer than this, ms, however close the subject stays. */
export const READOUT_HOLD_MAX_MS = 30_000;
/**
 * A reading not taken here is delayed once it is this old (ms), and stays
 * delayed until a reading a third as old, or one taken here, lands: readings
 * that arrive about this often read steadily as delayed, not flipping.
 */
export const READOUT_DELAY_MS = 1500;
/** Positions this close (great-circle degrees) are the same subpoint: a paused subject re-read each frame differs only in the last bits. */
const SAME_DEG = 1e-6;
/** A reading from another subpoint is held only within this much simulation
 * time of its own epoch (seconds); a time seek farther than this clears it,
 * however close the new subpoint is. Terrain at the same subpoint does not
 * change with time, so a reading there is not bounded by epoch. */
export const READOUT_HOLD_SIM_S = 60;
/** Slack on the expected clock advance, seconds of simulation, before a step counts as a seek. */
const SEEK_SLACK_S = 1;

function separationDeg(a: { latDeg: number; lonDeg: number }, b: { latDeg: number; lonDeg: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.latDeg - a.latDeg) * rad, dLon = (b.lonDeg - a.lonDeg) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latDeg * rad) * Math.cos(b.latDeg * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h))) / rad;
}

/**
 * How far a readout can be trusted where it is asked for:
 * - `current`: a completed sample at exactly this subpoint;
 * - `held`: the last complete reading from a nearby subpoint, shown during
 *   horizontal motion until a refresh lands (approximate over slopes);
 * - `pending`: no reading here yet, work in flight;
 * - `uncovered`: a completed query found no decoded terrain at this subpoint.
 */
export type ReadoutStatus = 'current' | 'held' | 'pending' | 'uncovered';

export interface TerrainReadout {
  altitudeKm: number | null;
  status: ReadoutStatus;
  /** The sample the altitude was measured from, with its source and uncertainty. */
  sample: TerrainSample | null;
  /** Wall-clock age of that sample, ms (how fresh a held reading is); null without one. */
  ageMs: number | null;
  /**
   * The reading is held from an earlier terrain revision (tiles refined or
   * changed under it since) while the same place is sampled again.
   */
  refining: boolean;
  /** No newer reading has landed for a while (with hysteresis; see READOUT_DELAY_MS). */
  delayed: boolean;
}

/** A live altitude readout. Cold preparation/intersection both yield; each
 * call advances at most 64 chunks or 1ms of cooperative work. */
export class ReadoutTerrain {
  private cached: (Reading & { sample: TerrainSample | null; coarse?: boolean }) | null = null;
  private detailRequestedAt = -Infinity;
  private delayed = false;
  private pending: (Reading & { steps: Generator<void, TerrainSample | null> }) | null = null;

  /** Drop held and in-flight readings. */
  reset(): void {
    this.delayed = false;
    this.pending?.steps.return(null);
    this.pending = null;
    this.cached = null;
  }

  /**
   * Altitude of `subject` above `body`'s resident terrain at `position`, or
   * null while no current sample exists. `subject` defaults to the terrain
   * body; pass the object whose altitude is shown when it is not that body.
   */
  altitude(body: BodyMesh, position: ReadoutPosition, now = performance.now(), subject: unknown = body): number | null {
    return this.read(body, position, now, subject).altitudeKm;
  }

  /** `altitude`, with how current the reading is and the sample behind it. */
  read(body: BodyMesh, position: ReadoutPosition, now = performance.now(), subject: unknown = body, clock: ReadoutClock | number | null = null): TerrainReadout {
    const revision = body.terrainRevision;
    const source = terrainSourceKey(body);
    const et = typeof clock === 'number' ? clock : clock?.et ?? null;
    const rate = typeof clock === 'number' || clock == null ? null : clock.rate;
    const same = (r: Reading) => separationDeg(r.position, position) <= SAME_DEG;
    const radiusKm = body.surfaceRadiusAtLat?.(position.latDeg) ?? null;
    const lastAltitudeKm = this.cached?.sample ? Math.abs(this.cached.position.heightKm - this.cached.sample.elevationKm) : null;
    // Within reach of where a reading was taken: a distance proportional to the
    // subject's height above the ground there (3D, horizontal and vertical),
    // or a fixed angle where the body's size is unknown.
    const withinReach = (r: Reading & { sample?: TerrainSample | null }) => {
      if (radiusKm == null) return separationDeg(r.position, position) <= READOUT_JUMP_DEG;
      const altitude = r.sample ? Math.abs(r.position.heightKm - r.sample.elevationKm) : lastAltitudeKm;
      if (altitude == null) return separationDeg(r.position, position) <= READOUT_JUMP_DEG;
      const ground = separationDeg(r.position, position) * Math.PI / 180 * radiusKm;
      const displacement = Math.hypot(ground, position.heightKm - r.position.heightKm);
      return displacement <= Math.max(READOUT_MIN_REACH_KM, READOUT_REACH_FRACTION * altitude);
    };
    // A reading from another subpoint is kept only through ordinary playback:
    // within the hold time, and within the clock advance the rate explains.
    // Paused, any change of epoch beyond the slack is a seek; at a high rate
    // the hold time runs out between samples, and the readout says pending.
    const inTime = (r: Reading) => {
      if (same(r) || et == null || r.et == null) return true;
      const step = Math.abs(et - r.et);
      if (step > READOUT_HOLD_SIM_S) return false;
      return rate == null || step <= Math.abs(rate) * Math.max(0, now - r.at) / 1000 * 2 + SEEK_SLACK_S;
    };
    // A different source (another product or version) is a different surface:
    // its old sample is never held. Refinement of the same source is.
    const sameSource = (r: Reading) => r.source == null || source == null || r.source === source;
    const nearby = (r: Reading & { sample?: TerrainSample | null }): boolean => r.body === body && r.subject === subject
      && (same(r) || (withinReach(r) && now - r.at <= READOUT_HOLD_MAX_MS)) && inTime(r) && sameSource(r);
    const current = (r: Reading): boolean => nearby(r) && r.revision === revision;
    if (this.pending && !current(this.pending)) {
      // Work for another subject, terrain revision or a location left behind by
      // a seek/jump must never publish here.
      this.pending.steps.return(null); this.pending = null;
    }
    // A completed reading survives a terrain revision (tiles refining as the
    // camera moves, a source loading): it is still a measurement of this
    // place, held while the place is sampled again on the new terrain, so a
    // physical readout does not drop out with the view's level of detail.
    // Another subject, body or a seek/jump away still clears it.
    if (this.cached && !nearby(this.cached)) this.cached = null;
    const old = this.cached;
    const stale = !!old && old.revision !== revision;
    if (!this.pending && (stale || !(old && (same(old) || now - old.at < REFRESH_MS)))) {
      this.pending = { body, subject, revision, position: { ...position }, at: now, et, source,
        steps: body.sampleResidentTerrainSteps(position.latDeg, position.lonDeg) };
    }
    if (this.pending) {
      const pending = this.pending, deadline = performance.now() + 1;
      for (let i = 0; i < 64; i++) {
        const step = pending.steps.next();
        if (step.done) {
          // A coarser ancestor grid answering where the product has finer data
          // is a real reading of that grid, but not yet of the product: it is
          // refined (the finer grid is asked for, and its arrival re-samples).
          const coverage = step.value ? body.terrainCubeCoverage?.(pending.position.latDeg, pending.position.lonDeg) : null;
          this.cached = { body, subject, revision, position: pending.position, at: pending.at, et: pending.et, source: pending.source, sample: step.value,
            coarse: coverage?.state === 'parent-fallback' };
          this.pending = null;
          break;
        }
        if (performance.now() >= deadline) break;
      }
    }
    const cached = this.cached;
    if (cached?.coarse && now - this.detailRequestedAt >= DETAIL_REQUEST_MS) {
      this.detailRequestedAt = now;
      body.requestTerrainDetail?.(cached.position.latDeg, cached.position.lonDeg);
    }
    const refining = !!cached && (cached.revision !== revision || !!cached.coarse);
    const here = !!cached && !refining && same(cached);
    if (!cached?.sample) {
      this.delayed = false;
      return { altitudeKm: null, status: this.pending || !here ? 'pending' : 'uncovered', sample: null, ageMs: cached ? now - cached.at : null, refining: false, delayed: false };
    }
    // Vertical motion over the same subpoint needs no terrain query. During
    // horizontal motion hold the last complete reading: mixing a new height
    // with terrain from an old location would invent an altitude over slopes.
    if (here) cached.position.heightKm = position.heightKm;
    // Over the same subpoint the height is the subject's own, now (also while
    // the terrain refines). Elsewhere the held reading is shown as measured
    // there, height and ground together, never mixed; it is bounded by the
    // jump distance and by simulation time, so a seek does not carry it over.
    const sameSubpoint = same(cached);
    const heightKm = sameSubpoint ? position.heightKm : cached.position.heightKm;
    const ageMs = now - cached.at;
    this.delayed = here ? false : ageMs >= READOUT_DELAY_MS ? true : ageMs < READOUT_DELAY_MS / 3 ? false : this.delayed;
    return { altitudeKm: heightKm - cached.sample.elevationKm, status: here ? 'current' : 'held', sample: cached.sample, ageMs, refining, delayed: this.delayed };
  }
}

/** The terrain product and version a body's readings come from, or null where it states none. */
function terrainSourceKey(body: BodyMesh): string | null {
  const b = body as Partial<Pick<BodyMesh, 'terrainSourceId' | 'terrainSourceRevision'>>;
  const id = b.terrainSourceId ?? null, version = b.terrainSourceRevision ?? null;
  return id == null && version == null ? null : `${id ?? ''}\u0000${version ?? ''}`;
}
