/**
 * Content model for the Selected Body inspector (#349): which readouts lead,
 * which follow, and what each one means, from facts the panel gathers from
 * the universe and renderer. Pure, so the hierarchy is testable without a
 * scene; the panel only renders what this returns.
 *
 * One inspector, contextual content. The context comes from catalog
 * semantics (a natural body, a surface asset, the vehicle's own activities)
 * and from slowly changing state (the osculating conic about the reference
 * body), never from an altitude threshold, a camera distance or terrain
 * level of detail. Inferred contexts are latched so the layout does not flip
 * near a boundary.
 */
import {
  BODY_FIXED, CompositeTrajectory, FixedPointTrajectory, WaypointTrajectory, bodyFixedToGeodetic, continuousState, etToDate, isSupportedGeodeticDatum, relativeMotion,
  type BodyFixedCartesian, type MissionActivity, type TerrainDatum, type Universe, type VelocitySource,
} from '@cosmolabe/core';
import { conicElements, gravitationalParameter } from '@cosmolabe/three';
import { formatCoordinates, formatKm } from './event-query';
import { formatSpeed } from './profile-sampling';

export type InspectorContext = 'surface' | 'site' | 'orbit' | 'flyby' | 'deep-space' | 'natural' | 'general';
/**
 * What a surface asset is doing. `flight`, `driving` and `landed` need
 * evidence (an activity, or a stated landing); `moving` and `stationary` are
 * what its motion alone shows.
 */
export type SurfaceState = 'flight' | 'driving' | 'landed' | 'moving' | 'stationary' | 'unknown';
export type ReadoutStatus = 'ok' | 'approximate' | 'unavailable' | 'pending';

export interface Readout {
  /** Stable quantity id, independent of the label (`data-readout`). */
  readonly id: string;
  readonly label: string;
  /** Formatted value, or null for an intentional unavailable value. */
  readonly value: string | null;
  readonly status: ReadoutStatus;
  /** The reference a value is measured against ("above reference sphere"), or why it is missing. Always shown. */
  readonly qualifier?: string;
  /** Plain-language definition: what is measured, from what, in which frame. */
  readonly help: string;
  /** A height of the selected object (not the camera). */
  readonly height?: boolean;
  /** Needs the full panel width in the lead grid (coordinates). */
  readonly wide?: boolean;
  /**
   * For a surface reading, the reading behind the value (`data-reading`):
   * taken here now, or the latest one taken nearby. Not shown; it lets checks
   * and diagnostics tell a settled reading from one still being refreshed.
   */
  readonly reading?: SurfaceReadingStatus;
}

/** Clearance to the reference body's physical surface, straight down. */
export interface ClearanceFact {
  readonly surface: 'terrain' | 'shape' | 'none';
  readonly valueKm: number | null;
  /** current: measured here; held: last nearby reading during motion; pending: in flight; uncovered: no data here. */
  readonly status: SurfaceReadingStatus;
  /** Validated mesh deviation or sample uncertainty, km. */
  readonly uncertaintyKm?: number | null;
  /**
   * How the height is measured: `radial` along the line to the body's centre
   * (a shape model, or terrain on a spherical datum), `datum-normal` along
   * the reference ellipsoid's normal at the subject's latitude and longitude.
   */
  readonly convention?: 'radial' | 'datum-normal';
  /** Why there is no value, in a few words. */
  readonly reason?: string;
  /** Wall-clock age of the reading behind the value, ms: how fresh a held reading is. */
  readonly ageMs?: number | null;
  /** Held from an earlier terrain revision while the same place is sampled again. */
  readonly refining?: boolean;
  /** The reader's own delayed state, with hysteresis; when absent, the age decides. */
  readonly delayed?: boolean;
}

/**
 * A surface reading (clearance, camera height) is re-sampled continuously
 * while its subject moves, one query at a time, so the value shown is the
 * latest completed reading, taken a moment ago nearby. That is ordinary
 * sampling and reads as a plain value. Only when no newer reading has landed
 * for this long (tiles loading, a slow shape query, a failure being retried)
 * is it marked delayed, and it stays marked until a new reading lands.
 */
export const SURFACE_DELAY_MS = 1500;

export type SurfaceReadingStatus = 'current' | 'held' | 'pending' | 'uncovered' | 'unavailable';

/** How a surface reading is presented: a plain value, a delayed one, still sampling, or none. */
export type SurfaceFreshness = 'ok' | 'delayed' | 'pending' | 'none';
export function surfaceFreshness(status: SurfaceReadingStatus, ageMs: number | null | undefined, hasValue: boolean, delayed?: boolean): SurfaceFreshness {
  if (status === 'pending') return hasValue ? 'delayed' : 'pending';
  if (!hasValue || status === 'uncovered' || status === 'unavailable') return 'none';
  if (status === 'current') return 'ok';
  if (delayed != null) return delayed ? 'delayed' : 'ok';
  return ageMs != null && ageMs >= SURFACE_DELAY_MS ? 'delayed' : 'ok';
}
/** When a delayed reading was taken, for its help text. */
const readingAge = (ageMs: number | null | undefined) => ageMs == null ? '' : ` The value shown was read ${ageMs < 10_000 ? (ageMs / 1000).toFixed(1) : Math.round(ageMs / 1000)} s ago, close to here.`;

export interface Conic {
  readonly a: number | null;
  readonly ecc: number;
  readonly inc: number;
  readonly periapsisKm: number;
  readonly apoapsisKm: number | null;
  readonly periodS: number | null;
  /** Frame the elements are expressed in, and the epoch they osculate at. */
  readonly frame: string;
  readonly et: number;
}

export interface InspectorFacts {
  readonly name: string;
  readonly classification?: string;
  /**
   * The body this object is measured against: its active parent, or a small
   * body whose gravitational sphere it is inside (OSIRIS-REx at Bennu while
   * its trajectory is heliocentric).
   */
  readonly reference?: {
    readonly name: string;
    readonly classification?: string;
    readonly meanRadiusKm?: number;
    /** Equatorial radius, for apsis altitudes; null for a triaxial or irregular shape. */
    readonly equatorialRadiusKm?: number | null;
    /** The reference figure used for heights. */
    readonly datumLabel?: string;
    /** `parent`: the trajectory's own centre. `inferred`: chosen by the heuristic in {@link referenceBodyFor}. */
    readonly basis?: ReferenceBasis;
    /** Kept from an earlier epoch because the positions to decide it are missing now. */
    readonly held?: boolean;
  };
  /** The trajectory's own centre, when it differs from the reference body. */
  readonly parentName?: string;
  /** Catalog says this is a surface asset: what kind, if its activities say. */
  readonly surfaceAsset: null | 'ground' | 'flyer' | 'unknown';
  readonly surfaceState?: SurfaceState;
  /** The trajectory holds a fixed surface position now (a parked arc), as the catalog states it. */
  readonly parked?: boolean;
  /**
   * A fixed geographic point on the reference body (a sampling site, a
   * landmark): not a vehicle, never moving, with no activities of its own.
   */
  readonly site?: boolean;
  /** How `surfaceState` was established, and what it rests on. */
  readonly stateBasis?: SurfaceStateBasis;
  readonly stateEvidence?: string;
  /** The selected object's position (and its placement chain) can be evaluated now. */
  readonly positionAvailable: boolean;
  readonly surface?: SurfaceKinematics | null;
  readonly clearance: ClearanceFact;
  /** Range and speed relative to the reference body's centre, inertial. */
  readonly relative?: { readonly rangeKm: number; readonly speedKmS: number | null; readonly velocitySource: VelocitySource | null } | null;
  readonly conic?: Conic | null;
  readonly heliocentric?: { readonly rangeKm: number; readonly speedKmS: number | null } | null;
  readonly earthRangeKm?: number | null;
  readonly speAngleDeg?: number | null;
  readonly radiiKm?: readonly [number, number, number];
  /**
   * `height` is above a named body's surface (the selected natural body, or
   * the reference body), never above the selected spacecraft's own geometry.
   */
  readonly camera: { readonly rangeKm: number | null; readonly height: CameraHeightFact | null };
  /** The selected body has a shape model: its catalog radius is a nominal reference, not a measured mean radius. */
  readonly ownShapeModel?: boolean;
  /** UTC formatter for element epochs; defaults to ISO. */
  readonly utc?: (et: number) => string;
}

/**
 * The camera's height above a named surface. The surface is fixed by the
 * body (its shape model, its terrain, or else its reference figure) and never
 * changes with whether a reading exists: without one the value is null, with
 * the status and reason.
 */
export interface CameraHeightFact {
  readonly valueKm: number | null;
  readonly surface: 'shape' | 'terrain' | 'reference';
  readonly status: SurfaceReadingStatus;
  readonly bodyName?: string;
  readonly ageMs?: number | null;
  readonly reason?: string;
  readonly delayed?: boolean;
}

export interface SurfaceKinematics {
  readonly latDeg: number;
  readonly lonDeg: number;
  /** Height above `datumLabel`, km. */
  readonly heightKm: number;
  readonly datumLabel: string;
  readonly groundSpeedKmS: number | null;
  readonly verticalSpeedKmS: number | null;
  /** Direction of travel over the ground, degrees clockwise from north; null without horizontal motion. */
  readonly headingDeg: number | null;
  readonly velocitySource: VelocitySource | null;
}

export interface InspectorModel {
  readonly context: InspectorContext;
  /** One natural phrase: "Flying over Mars", "Spacecraft in lunar orbit", "Planet". */
  readonly subtitle: string;
  readonly primary: readonly Readout[];
  readonly motion: readonly Readout[];
  readonly view: readonly Readout[];
  /** Advanced: osculating elements and inertial motion about the reference centre. */
  readonly elements: readonly Readout[];
  /** What the elements describe, in plain words: a title, the epoch and frame on their own line, and the precise definition for help. */
  readonly elementsSummary: { readonly title: string; readonly detail: string | null; readonly help: string } | null;
  /** The figure every height and altitude shown is measured above, stated once. */
  readonly heightReference: string | null;
  /** Where the height note belongs: with the lead pair, or in Position & motion. */
  readonly heightReferenceAt: 'primary' | 'motion' | null;
  /** One note for the periapsis and apoapsis altitude pair, on an oblate body. */
  readonly apsisNote: string | null;
  /** Reference details (distance from the center, a nominal-sphere height) for the source details. */
  readonly reference: readonly Readout[];
}

const NATURAL = new Set(['planet', 'moon', 'dwarfplanet', 'dwarf-planet', 'asteroid', 'comet', 'star', 'minorplanet']);
const HELIOCENTRIC_CENTERS = new Set(['Sun', 'SSB', 'Solar System Barycenter']);
const MOTION_KINDS = new Set(['flight', 'hop', 'descent', 'drive']);
/** Classifications that are vehicles or parts of one, never a geographic site. */
const VEHICLES = new Set(['spacecraft', 'instrument', 'lander', 'rover', 'probe', 'helicopter', 'vehicle']);
const FLIGHT_KINDS = new Set(['flight', 'hop', 'descent']);
/** Horizontal speed below this has no direction of travel. 0.1 m/s. */
const MIN_HEADING_SPEED_KMS = 1e-4;
/** Hysteresis on the bound/unbound and surface-grazing tests. */
const ECC_BAND = 0.01;
const PERIAPSIS_BAND = 0.01;
/** km³/(kg·s²). */
const G = 6.6743e-20;

export function isNaturalBody(classification?: string): boolean {
  return classification != null && NATURAL.has(classification.toLowerCase());
}

/**
 * The inspector's context. `previous` is the context last shown for the same
 * object: inside the hysteresis bands, or while state is missing, it is kept
 * so the layout does not flip on a single sample.
 */
export function classifyContext(facts: Pick<InspectorFacts, 'classification' | 'surfaceAsset' | 'reference' | 'positionAvailable' | 'conic' | 'site'>, previous?: InspectorContext): InspectorContext {
  if (isNaturalBody(facts.classification)) return 'natural';
  if (facts.site) return 'site';
  if (facts.surfaceAsset) return 'surface';
  const reference = facts.reference;
  if (!reference) return 'general';
  if (HELIOCENTRIC_CENTERS.has(reference.name) || reference.classification === 'star' || reference.classification === 'barycenter')
    return facts.classification === 'spacecraft' ? 'deep-space' : 'general';
  if (!facts.positionAvailable || !facts.conic) return previous && previous !== 'natural' && previous !== 'surface' ? previous : 'general';
  const { ecc, periapsisKm } = facts.conic;
  const radius = reference.meanRadiusKm;
  const latchable = previous === 'orbit' || previous === 'flyby' || previous === 'general';
  // Clear of the surface: bound is an orbit, unbound a flyby. A conic that
  // meets the surface (a descent, a hop, TAG, an impact) is neither.
  const bound = latchable && Math.abs(ecc - 1) < ECC_BAND ? previous !== 'flyby' : ecc < 1;
  const clear = radius == null ? true
    : latchable && Math.abs(periapsisKm / radius - 1) < PERIAPSIS_BAND ? previous === 'orbit' || previous === 'flyby' : periapsisKm > radius;
  if (!clear) return 'general';
  return bound ? 'orbit' : 'flyby';
}

/**
 * Whether body-fixed positions sampled across a window around now (middle
 * sample is now) show motion. Deterministic in time: a camera move, terrain
 * refinement or level of detail cannot change it.
 */
export function windowMotion(samples: readonly (BodyFixedCartesian | null)[], stillKm = 5e-5): 'moving' | 'still' | 'unknown' {
  if (samples.length < 2 || samples.some(s => s == null)) return 'unknown';
  const mid = samples[Math.floor(samples.length / 2)]!;
  const moved = Math.max(...samples.map(s => Math.hypot(s!.xKm - mid.xKm, s!.yKm - mid.yKm, s!.zKm - mid.zKm)));
  return moved > stillKm ? 'moving' : 'still';
}

/**
 * How a surface state was established. `activity`: stated by the vehicle's
 * own activity records (an interval with exact or estimated timing, a
 * landing, a completed outcome). `inferred`: motion seen in the trajectory,
 * with its kind taken from a bounded activity or the vehicle type. `motion`:
 * only what the trajectory shows (moving or stationary). `none`: no state.
 */
export type SurfaceStateBasis = 'activity' | 'inferred' | 'motion' | 'none';

export interface SurfaceStateResult {
  readonly state: SurfaceState;
  readonly basis: SurfaceStateBasis;
  /** One plain sentence on what the state rests on, for the source details. */
  readonly evidence: string;
}

const failed = (a: MissionActivity) => a.outcome?.status === 'failed';
const timed = (a: MissionActivity) => a.provenance.timing !== 'bounded';

/**
 * What a surface asset is doing at `et`, from its own activities first and
 * its motion second (#349). An enabled, not failed motion interval with
 * exact or estimated timing states flight or driving. Landed needs a stated
 * landing: a landing activity, or a flight, hop or descent recorded as
 * completed, with no motion interval begun since. A flight that merely ended,
 * or failed, followed by stillness is stationary, not landed. Bounded
 * activities only say which kind of motion it is when motion is seen.
 * Without a position nothing is asserted. Clearance and the camera play no
 * part.
 */
export function surfaceState(activities: readonly MissionActivity[], et: number, motion: 'moving' | 'still' | 'unknown', asset: 'ground' | 'flyer' | 'unknown', positionAvailable = true, parked = false): SurfaceStateResult {
  const own = activities.filter(a => a.enabled !== false);
  const containing = own.filter(a => a.temporality === 'interval' && MOTION_KINDS.has(a.kind) && a.start <= et && et <= a.end && !failed(a));
  const asserted = containing.find(timed);
  if (!positionAvailable) {
    return { state: 'unknown', basis: 'none', evidence: asserted
      ? `No position now, so “${asserted.name}” is not shown as under way.` : 'No position now.' };
  }
  if (asserted) return { state: asserted.kind === 'drive' ? 'driving' : 'flight', basis: 'activity',
    evidence: `During “${asserted.name}” (${asserted.provenance.timing} timing).` };
  if (motion === 'unknown') return { state: 'unknown', basis: 'none', evidence: 'Motion could not be sampled around this time.' };
  if (motion === 'moving') {
    const hint = containing[0]?.kind ?? (asset === 'ground' ? 'drive' : asset === 'flyer' ? 'flight' : undefined);
    const state: SurfaceState = hint === 'drive' ? 'driving' : hint && FLIGHT_KINDS.has(hint) ? 'flight' : 'moving';
    if (state === 'moving') return { state, basis: 'motion', evidence: 'Moving in the trajectory; no activity says how.' };
    return { state, basis: 'inferred', evidence: containing[0]
      ? `Moving in the trajectory, within “${containing[0].name}” (bounded timing).`
      : `Moving in the trajectory; ${state === 'driving' ? 'driving' : 'flight'} assumed from the vehicle's activities.` };
  }
  // Still: landed only on a stated landing that no later motion has undone.
  const landings = own.filter(a => !failed(a) && timed(a) && (
    (a.kind === 'landing' && a.start <= et)
    || (a.temporality === 'interval' && FLIGHT_KINDS.has(a.kind) && a.outcome?.status === 'completed' && a.end <= et)));
  const last = landings.reduce<MissionActivity | undefined>((best, a) => (!best || landedAt(a) > landedAt(best)
    || (landedAt(a) === landedAt(best) && a.kind === 'landing') ? a : best), undefined);
  if (last && !own.some(a => a.temporality === 'interval' && MOTION_KINDS.has(a.kind) && a.start > landedAt(last) && a.start <= et))
    return { state: 'landed', basis: 'activity', evidence: last.kind === 'landing' ? `Landed at “${last.name}”; still since.` : `“${last.name}” is recorded as completed; still since.` };
  const ended = own.filter(a => a.temporality === 'interval' && FLIGHT_KINDS.has(a.kind) && a.end <= et)
    .reduce<MissionActivity | undefined>((best, a) => (!best || a.end > best.end ? a : best), undefined);
  if (parked) return { state: 'stationary', basis: 'motion', evidence: ended
    ? `Parked: the trajectory holds a fixed surface position here, after “${ended.name}”${failed(ended) ? ', which is recorded as failed' : ''}. No landing is recorded.`
    : 'Parked: the trajectory holds a fixed surface position here. No landing is recorded.' };
  return { state: 'stationary', basis: 'motion', evidence: ended
    ? `Still in the trajectory since “${ended.name}”${failed(ended) ? ', which is recorded as failed' : ''}; no landing is recorded.`
    : 'Still in the trajectory; no landing is recorded.' };
}
const landedAt = (a: MissionActivity) => (a.kind === 'landing' ? a.start : a.end);

/**
 * The parent's reference surface for geodetic heights: its terrain datum
 * where the converters support it, else an oblate ellipsoid or sphere from
 * its radii, else (triaxial) a sphere of mean radius. Never a display radius.
 */
export function referenceDatum(terrainDatum: TerrainDatum | undefined, radii: readonly [number, number, number] | undefined): { datum: TerrainDatum; label: string; equatorialRadiusKm: number | null } | null {
  if (terrainDatum && isSupportedGeodeticDatum(terrainDatum)) {
    const shape = terrainDatum.referenceShape;
    return shape.kind === 'sphere'
      ? { datum: terrainDatum, label: `${formatRadius(shape.radiusKm)} reference sphere`, equatorialRadiusKm: shape.radiusKm }
      : { datum: terrainDatum, label: 'reference ellipsoid', equatorialRadiusKm: shape.radiiKm[0] };
  }
  if (!radii || !radii.every(r => Number.isFinite(r) && r > 0)) return null;
  const [a, b, c] = radii;
  if (a === b && b === c) return { datum: sphere(a), label: `${formatRadius(a)} reference sphere`, equatorialRadiusKm: a };
  if (a === b) return { datum: { referenceShape: { kind: 'ellipsoid', radiiKm: [a, b, c] }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' }, label: 'reference ellipsoid', equatorialRadiusKm: a };
  const mean = (a + b + c) / 3;
  return { datum: sphere(mean), label: `${formatRadius(mean)} mean-radius sphere`, equatorialRadiusKm: null };
}

function sphere(radiusKm: number): TerrainDatum {
  return { referenceShape: { kind: 'sphere', radiusKm }, verticalDatum: 'reference-sphere', heightConvention: 'radial' };
}
const formatRadius = (km: number) => formatKmPrecise(km);

/**
 * Geodetic position, ground speed, vertical speed and direction of travel
 * from a body-fixed position (km) and its rate of change in that rotating
 * frame (km/s), in the local east-north-up frame of the datum's normal.
 */
export function surfaceKinematics(position: readonly number[], velocity: readonly number[] | null, reference: { datum: TerrainDatum; label: string }, velocitySource: VelocitySource | null = velocity ? 'state' : null): SurfaceKinematics | null {
  if (!position.every(Number.isFinite)) return null;
  const g = bodyFixedToGeodetic({ xKm: position[0], yKm: position[1], zKm: position[2] }, reference.datum);
  if (g.heightKm == null || !Number.isFinite(g.latDeg)) return null;
  const base = { latDeg: g.latDeg, lonDeg: g.lonDeg, heightKm: g.heightKm, datumLabel: reference.label };
  if (!velocity || !velocity.every(Number.isFinite)) return { ...base, groundSpeedKmS: null, verticalSpeedKmS: null, headingDeg: null, velocitySource: null };
  const lat = g.latDeg * Math.PI / 180, lon = g.lonDeg * Math.PI / 180;
  const up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const east = [-Math.sin(lon), Math.cos(lon), 0];
  const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
  const dot = (a: number[]) => a[0] * velocity[0] + a[1] * velocity[1] + a[2] * velocity[2];
  const ve = dot(east), vn = dot(north), vu = dot(up);
  const ground = Math.hypot(ve, vn);
  const heading = ground >= MIN_HEADING_SPEED_KMS ? (Math.atan2(ve, vn) * 180 / Math.PI + 360) % 360 : null;
  return { ...base, groundSpeedKmS: ground, verticalSpeedKmS: vu, headingDeg: heading, velocitySource };
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export function formatHeading(deg: number): string {
  const whole = ((Math.round(deg) % 360) + 360) % 360;
  return `${whole}° ${COMPASS[Math.round(whole / 45) % 8]}`;
}

/** Speeds below 1 mm/s read as stopped, not as false sub-millimetre precision. */
export function formatSpeedReadout(kms: number): string {
  return Math.abs(kms) < 1e-6 ? '0 m/s' : formatSpeed(kms);
}

/**
 * Vertical speed, signed. Below 1 m/s it is given to the centimetre per
 * second: reconstructed surface paths (Ingenuity's estimated 3D playback)
 * carry vertical noise of a few centimetres per second between samples, and
 * millimetre digits would only show that noise flickering. Below 5 mm/s it
 * reads 0 m/s.
 */
export function formatVerticalSpeed(kms: number): string {
  const ms = kms * 1000;
  if (Math.abs(ms) < 0.005) return '0 m/s';
  if (Math.abs(ms) < 1) return `${ms > 0 ? '+' : '−'}${Math.abs(ms).toFixed(2)} m/s`;
  return `${kms > 0 ? '+' : '−'}${formatSpeed(Math.abs(kms))}`;
}

/** Distances where a few km matter (orbital radii, apsides): grouped digits, never "1.8K km". */
export function formatKmPrecise(km: number): string {
  if (Math.abs(km) < 5e-5) km = 0; // a rounded −0.0 m reads 0.0 m
  const abs = Math.abs(km);
  if (abs < 1) return `${(km * 1000).toFixed(1)} m`;
  if (abs < 1e6) return `${km.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
  return formatKm(km);
}

/**
 * Distances meant to be compared (an orbit's apsides, its radii), all in the
 * unit the largest needs, so a pair never mixes m, km, M km and AU. Small
 * members keep enough decimals to stay non-zero.
 */
export function formatKmSet(values: readonly number[]): string[] {
  const max = Math.max(...values.map(Math.abs));
  if (max < 1) return values.map(v => `${(v * 1000).toFixed(1)} m`);
  if (max < 1e6) return values.map(v => `${v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`);
  const min = Math.min(...values.map(v => Math.abs(v)).filter(v => v > 0));
  // A small value in millions of km reads badly ("0.020M km"): when the set
  // spans that far, every value stays in whole, grouped km.
  if (min < 1e5) return values.map(v => `${Math.round(v).toLocaleString('en-US')} km`);
  const [scale, unit] = max >= 1.496e8 && min >= 1.496e6 ? [1.496e8, ' AU'] : [1e6, 'M km'];
  const decimals = Math.min(5, Math.max(2, Math.ceil(-Math.log10(min / scale)) + 1));
  return values.map(v => `${(v / scale).toFixed(decimals)}${unit}`);
}

function formatPeriod(seconds: number): string {
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)} min`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(2)} h`;
  if (seconds < 86400 * 365.25) return `${(seconds / 86400).toFixed(2)} d`;
  return `${(seconds / (86400 * 365.25)).toFixed(3)} yr`;
}

export function classificationLabel(classification: string): string {
  if (classification === 'dwarfplanet') return 'Dwarf planet';
  return classification.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());
}

/** "the Moon", "the Sun"; other bodies by name. */
const the = (name: string) => (name === 'Moon' || name === 'Sun' ? `the ${name}` : name);

/** One concise phrase for who and where the object is. */
export function inspectorSubtitle(context: InspectorContext, facts: Pick<InspectorFacts, 'classification' | 'reference' | 'surfaceState' | 'surfaceAsset' | 'parked'>): string {
  const kind = facts.classification ? classificationLabel(facts.classification) : 'Object';
  const ref = facts.reference?.name;
  switch (context) {
    case 'natural':
      return facts.classification?.toLowerCase() === 'moon' && ref ? `Moon of ${ref}` : kind;
    case 'surface': {
      if (!ref) return kind;
      switch (facts.surfaceState) {
        case 'flight': return `Flying over ${the(ref)}`;
        case 'driving': return `Driving on ${the(ref)}`;
        case 'landed': return `Landed on ${the(ref)}`;
        case 'moving': return `Moving near ${the(ref)}`;
        case 'stationary': return facts.surfaceAsset === 'ground' || facts.parked ? `Parked on ${the(ref)}` : `Stationary near ${the(ref)}`;
        default: return `Near ${the(ref)}`;
      }
    }
    // The name above already says what the object is; the phrase says what it is doing.
    case 'site': return ref ? `Site on ${the(ref)}` : 'Surface site';
    case 'orbit': return ref ? `Orbiting ${the(ref)}` : kind;
    case 'flyby': return ref ? `Flying past ${the(ref)}` : kind;
    case 'deep-space': return 'In solar orbit';
    default: return ref ? `Near ${the(ref)}` : kind;
  }
}

function readout(id: string, label: string, value: string | null, help: string, extra: Partial<Readout> = {}): Readout {
  return { id, label, value, status: value == null ? 'unavailable' : 'ok', help, ...extra };
}

/** Build the inspector's content for one object at one epoch. */
export function buildInspector(facts: InspectorFacts, previous?: InspectorContext): InspectorModel {
  const context = classifyContext(facts, previous);
  const ref = facts.reference;
  const refName = ref?.name;
  const live = facts.positionAvailable;
  const s = live ? facts.surface ?? null : null;
  const rel = live ? facts.relative ?? null : null;
  const conic = live ? facts.conic ?? null : null;
  const spacecraft = facts.classification === 'spacecraft';
  const state = facts.surfaceState ?? 'unknown';
  const subtitle = inspectorSubtitle(context, facts);
  const noPosition = live ? undefined : 'No position now';
  const estimated = (source: VelocitySource | null | undefined) => (source === 'one-sided' ? 'Estimated from one side of a data gap' : undefined);

  const clearance = (): Readout => {
    const c = facts.clearance;
    const body = refName ?? 'the body';
    const helpBody = c.surface === 'shape'
      ? `Height above ${body}'s shape model, measured radially: to the outermost surface straight below, along the line to ${body}'s center. Not the closest distance to the surface.`
      : c.convention === 'radial'
        ? `Height above the loaded ${body} terrain at this latitude and longitude, both measured radially from ${body}'s center. Not the closest distance to the surface.`
        : `Height above the loaded ${body} terrain at this latitude and longitude, both measured along the reference ellipsoid's normal. Not the closest distance to the surface.`;
    const freshness = surfaceFreshness(c.status, c.ageMs, c.valueKm != null, c.delayed);
    const help = `${helpBody} A ± is the surface model's own error where it was sampled, not uncertainty in this object's position. `
      + `While the object moves the surface is re-read continuously, so the value is the latest completed reading, taken a moment ago nearby, and the ± is not a total bound. `
      + `"Delayed" means no newer reading has landed for over ${SURFACE_DELAY_MS / 1000} s.` + (freshness === 'delayed' ? readingAge(c.ageMs) : '');
    const label = c.surface === 'shape' ? 'Shape clearance' : 'Terrain clearance';
    const base = { height: true as const, reading: c.status };
    if (!live) return readout('clearance', label, null, help, { ...base, qualifier: noPosition });
    // The ± is the surface model's own error here, not the object's navigation
    // uncertainty; below a decimetre it is stated as a bound, never ±0.0 m.
    const bound = c.uncertaintyKm != null && c.uncertaintyKm > 0
      ? (c.uncertaintyKm < 5e-5 ? '±<0.1 m' : `±${formatKm(c.uncertaintyKm)}`) : undefined;
    // Ordinary sampling reads as a plain value with its ±; only a lasting delay
    // is marked, and it stays marked until a newer reading lands.
    if (freshness === 'ok') return readout('clearance', label, formatKm(c.valueKm!), help, { ...base, status: 'ok', qualifier: bound });
    if (freshness === 'delayed') return readout('clearance', label, formatKm(c.valueKm!), help, { ...base, status: 'approximate', qualifier: [bound, 'delayed'].filter(Boolean).join(' · ') });
    if (c.status === 'pending') return readout('clearance', label, null, help, { ...base, status: 'pending', qualifier: c.reason ?? (c.surface === 'shape' ? 'Querying shape model' : 'Sampling terrain') });
    if (c.status === 'uncovered') return readout('clearance', label, null, help, { ...base, qualifier: c.reason ?? 'No surface data here' });
    return readout('clearance', label, null, help, { ...base, qualifier: c.surface === 'none' ? 'No surface model loaded' : c.reason ?? 'Unavailable' });
  };
  // A body with a surface model keeps its clearance row, with the reason when
  // there is no value, so the metric shown never silently changes.
  const hasClearance = facts.clearance.surface !== 'none';
  const groundSpeed = () => readout('ground-speed', 'Ground speed', s?.groundSpeedKmS != null ? formatSpeedReadout(s.groundSpeedKmS) : null,
    `Horizontal speed over the rotating ${refName ?? 'surface'}, measured in its body-fixed frame. Not inertial speed.`,
    { qualifier: noPosition ?? estimated(s?.velocitySource) ?? (s && s.groundSpeedKmS == null ? 'No velocity at this time' : undefined) });
  const latLon = (label = 'Latitude / longitude') => readout('lat-lon', label, s ? formatCoordinates(s.latDeg, s.lonDeg) : null,
    `Geodetic latitude and longitude on ${refName ?? 'the body'}'s ${s?.datumLabel ?? 'reference surface'}.`, { qualifier: noPosition, wide: true });
  const height = (label: string) => readout('height', label, s ? formatKm(s.heightKm) : null,
    `Height above ${refName ?? 'the body'}'s ${s?.datumLabel ?? 'reference surface'} along its normal. Not height above the actual surface.`,
    { qualifier: noPosition, height: true });
  const verticalSpeed = () => readout('vertical-speed', 'Vertical speed', s?.verticalSpeedKmS != null ? formatVerticalSpeed(s.verticalSpeedKmS) : null,
    'Rate of change of height along the local vertical. Positive is climbing.', { qualifier: estimated(s?.velocitySource) });
  const heading = () => readout('heading', 'Heading', s?.headingDeg != null ? formatHeading(s.headingDeg) : null,
    'Direction of travel over the ground, clockwise from north. This is not where the vehicle points.',
    { qualifier: s && s.groundSpeedKmS != null && s.headingDeg == null ? 'No horizontal motion' : undefined });
  const centerDistance = () => readout('center-distance', `${refName}-center distance`, rel ? formatKmPrecise(rel.rangeKm) : null,
    `Straight-line distance to ${refName}'s center, not altitude.`, { qualifier: noPosition });
  const relativeSpeed = (label: string) => readout('relative-speed', label, rel?.speedKmS != null ? formatSpeedReadout(rel.speedKmS) : null,
    `Speed relative to ${refName}'s center in a non-rotating (inertial) frame.`,
    { qualifier: noPosition ?? estimated(rel?.velocitySource) ?? (rel && rel.speedKmS == null ? 'No velocity at this time' : undefined) });
  const spe = () => readout('spe', 'Sun–probe–Earth angle', live && facts.speAngleDeg != null ? `${facts.speAngleDeg.toFixed(1)}°` : null,
    'Angle at the spacecraft between the Sun and Earth. It describes the geometry at the spacecraft, not conjunction as seen from Earth.',
    { qualifier: noPosition });
  const sunDistance = () => readout('heliocentric-distance', 'Sun distance', live && facts.heliocentric ? formatKm(facts.heliocentric.rangeKm) : null,
    "Distance to the Sun's center.", { qualifier: noPosition });
  const sunSpeed = () => readout('heliocentric-speed', 'Speed relative to the Sun', live && facts.heliocentric?.speedKmS != null ? formatSpeedReadout(facts.heliocentric.speedKmS) : null,
    "Speed relative to the Sun's center in an inertial frame.", { qualifier: noPosition });
  const earthDistance = () => readout('earth-distance', 'Earth distance', live && facts.earthRangeKm != null ? formatKm(facts.earthRangeKm) : null, "Distance to Earth's center.");
  const meanRadius = () => {
    const r = facts.radiiKm;
    // With a shape model, the catalog radius only sizes a nominal reference sphere.
    return facts.ownShapeModel
      ? readout('mean-radius', 'Nominal reference radius', r ? formatKmPrecise((r[0] + r[1] + r[2]) / 3) : null,
        'The catalog radius used for this body\'s reference sphere. Its actual shape comes from its shape model; this is not a measured mean radius.')
      : readout('mean-radius', 'Mean radius', r ? formatKmPrecise((r[0] + r[1] + r[2]) / 3) : null, 'Mean of the three radii of its reference shape.');
  };
  // Apsis altitudes only where a single reference radius is meaningful (sphere or oblate equator).
  const apsisRadius = ref?.equatorialRadiusKm ?? null;
  const ellipsoidal = !!ref?.datumLabel?.includes('ellipsoid');
  // On a sphere the apsis altitudes share the heights' reference, stated once
  // for the panel; on an ellipsoid they are above its equatorial radius.
  // The pair is stated once, after both rows, in one unit (see apsisNote).
  const apsisAltitudes = conic && apsisRadius != null
    ? formatKmSet([conic.periapsisKm - apsisRadius, ...(conic.apoapsisKm != null ? [conic.apoapsisKm - apsisRadius] : [])]) : [];
  const apsis = (id: 'periapsis-altitude' | 'apoapsis-altitude', label: string) =>
    readout(id, label, apsisAltitudes[id === 'periapsis-altitude' ? 0 : 1] ?? null,
      `Closest (or farthest) point of the instantaneous two-body orbit about ${refName}, as height above ${ellipsoidal ? 'its equatorial radius' : 'its reference figure'}. Not a terrain clearance.`);

  // An irregular body (a shape model, no regular figure): heights above its
  // nominal reference sphere say little, so shape clearance and distance from
  // the center lead, and the sphere height moves to the details, named there.
  const irregular = facts.clearance.surface === 'shape' && !ellipsoidal;
  const sphereHeight = () => readout('height', 'Height above reference sphere', s ? formatKm(s.heightKm) : null,
    `Height above ${refName ?? 'the body'}'s ${s?.datumLabel ?? 'reference sphere'}, a nominal figure from the catalog rather than its actual shape.`,
    { qualifier: s ? `above ${s.datumLabel}` : noPosition });

  let primary: Readout[] = [], motion: Readout[] = [];
  switch (context) {
    case 'site':
      primary = [latLon('Location'), centerDistance()];
      motion = irregular ? [] : [height('Elevation')];
      break;
    case 'surface':
      if (state === 'landed' || state === 'stationary') {
        primary = [latLon('Location'), irregular ? centerDistance() : height('Elevation')];
        motion = [...(facts.surfaceAsset !== 'ground' ? [clearance()] : []), groundSpeed(), verticalSpeed()];
      } else if (state === 'driving') {
        primary = [groundSpeed(), latLon('Location')];
        motion = [irregular ? centerDistance() : height('Elevation'), heading()];
      } else {
        primary = [clearance(), groundSpeed()];
        motion = [latLon(), irregular ? centerDistance() : height('Height above reference'), verticalSpeed(), heading()];
      }
      break;
    case 'orbit':
    case 'flyby':
      primary = [irregular ? clearance() : height('Altitude'), relativeSpeed(context === 'orbit' ? 'Orbital speed' : `Speed relative to ${refName}`)];
      motion = [
        ...(context === 'orbit' && !irregular ? [apsis('periapsis-altitude', 'Periapsis altitude'), apsis('apoapsis-altitude', 'Apoapsis altitude')] : []),
        ...(irregular ? [centerDistance()] : hasClearance ? [clearance()] : []),
        latLon('Point below'),
        ...(spacecraft ? [spe()] : []),
      ];
      break;
    case 'deep-space':
      primary = [sunDistance(), sunSpeed()];
      motion = [...(facts.earthRangeKm != null ? [earthDistance()] : []), spe()];
      break;
    case 'natural':
      primary = [meanRadius(), ...(refName ? [centerDistance()] : [])];
      motion = refName ? [relativeSpeed(`${refName}-relative speed`), ...(HELIOCENTRIC_CENTERS.has(refName) || !facts.heliocentric ? [] : [sunDistance()])] : [];
      break;
    default:
      // Near a body without a clear orbit (a descent, TAG): the physical surface leads.
      primary = refName ? [hasClearance ? clearance() : height('Altitude'), relativeSpeed(`${refName}-relative speed`)] : [];
      motion = refName ? [hasClearance && !irregular ? height('Altitude') : centerDistance(), latLon('Point below'), ...(spacecraft ? [spe()] : [])] : (spacecraft ? [spe()] : []);
  }
  // Missing values stay as dashes in the lead pair; elsewhere a row with no
  // value and nothing to explain it is noise.
  motion = live ? motion.filter(r => r.value != null || (r.qualifier != null && r.status !== 'unavailable') || r.id === 'clearance') : [];

  const shown = new Set([...primary, ...motion].map(r => r.id));
  // Surface vehicles and sites get no orbital elements: a two-body conic says
  // nothing about a landed, driving or flying vehicle, or a point on the ground.
  const onSurface = context === 'surface' || context === 'site';
  const surfaceLike = onSurface;
  const shownConic = onSurface ? null : conic;
  const elements: Readout[] = live && refName ? [
    ...(!shown.has('center-distance') && rel ? [centerDistance()] : []),
    ...(irregular && s && !shown.has('height') ? [sphereHeight()] : []),
    ...(!onSurface && !shown.has('relative-speed') && rel?.speedKmS != null ? [relativeSpeed(`Inertial speed about ${refName} center`)] : []),
    ...(shownConic ? (() => {
      const [aText, rpText, raText] = formatKmSet([shownConic.a ?? shownConic.periapsisKm, shownConic.periapsisKm, shownConic.apoapsisKm ?? shownConic.periapsisKm]);
      return [
      ...(shownConic.a != null ? [readout('semi-major-axis', 'Semi-major axis', aText, 'Half the long axis of the instantaneous two-body orbit, from the center.')] : []),
      readout('eccentricity', 'Eccentricity', shownConic.ecc.toFixed(shownConic.ecc < 0.01 ? 5 : 4), '0 is circular, below 1 is bound, 1 or more is escaping.'),
      readout('inclination', 'Inclination', `${shownConic.inc.toFixed(2)}°`, `Tilt of the orbit plane against the ${shownConic.frame} equator.`),
      readout('periapsis-radius', 'Periapsis radius', rpText, 'Closest approach to the center on the instantaneous orbit. A radius, not an altitude.'),
      ...(!surfaceLike && shownConic.apoapsisKm != null ? [readout('apoapsis-radius', 'Apoapsis radius', raText, 'Farthest point from the center on the instantaneous orbit. A radius, not an altitude.')] : []),
      ...(!surfaceLike && shownConic.periodS != null ? [readout('period', 'Period', formatPeriod(shownConic.periodS), 'Time for one revolution of the instantaneous two-body orbit.')] : []),
      // The evaluated frame (and epoch, which is the clock's own) in the details, not as a heading.
      readout('elements-frame', 'Frame', shownConic.frame, `The elements are evaluated in ${shownConic.frame} at the time on the clock.`),
      ];
    })() : []),
    ...(spacecraft && !shown.has('spe') && facts.speAngleDeg != null && context !== 'surface' ? [spe()] : []),
  ] : [];

  // A height only above a named surface; one measured from the selected
  // object's own geometry would only repeat the camera distance.
  // Over an irregular body the reference figure is not its surface: a height
  // above it would not be height above the asteroid, so only a sampled one is shown.
  const irregularSurface = facts.clearance.surface === 'shape' && !ref?.datumLabel?.includes('ellipsoid');
  const cameraHeight = facts.camera.height && (facts.camera.height.bodyName == null || facts.camera.height.bodyName === facts.name
    || facts.camera.height.bodyName === refName) && !(irregularSurface && facts.camera.height.surface === 'reference') ? facts.camera.height : null;
  const cameraHeightRow = (h: CameraHeightFact): Readout => {
    const body = h.bodyName ?? 'the body';
    const freshness = surfaceFreshness(h.status, h.ageMs, h.valueKm != null, h.delayed);
    // The surface is named the same way whether or not there is a value, so the
    // metric and its datum never change while the camera moves.
    const datum = h.surface === 'shape' ? 'above shape model' : h.surface === 'terrain' ? 'above terrain' : 'above reference figure';
    const help = (h.surface === 'shape' ? `Height of the camera above ${body}'s shape model, measured radially toward its center.`
      : h.surface === 'terrain' ? `Height of the camera above the sampled terrain of ${body} below it. Never the reference figure in its place.`
        : `Height of the camera above ${body}'s reference figure. Negative values place the camera inside that figure.`)
      + (h.surface === 'reference' ? '' : ` While the camera moves the surface is re-read continuously; "delayed" means no newer reading has landed for over ${SURFACE_DELAY_MS / 1000} s.`)
      + (freshness === 'delayed' ? readingAge(h.ageMs) : '');
    const label = h.bodyName && h.bodyName !== facts.name ? `Camera height above ${the(h.bodyName)}` : 'Camera height';
    const presentation = freshness === 'ok' ? { status: 'ok' as const, qualifier: datum }
      : freshness === 'delayed' ? { status: 'approximate' as const, qualifier: `${datum} · delayed` }
        : freshness === 'pending' ? { status: 'pending' as const, qualifier: h.surface === 'shape' ? 'querying shape model' : 'sampling terrain' }
          : { status: 'unavailable' as const, qualifier: h.reason ?? (h.surface === 'terrain' ? 'no terrain data here' : 'unavailable') };
    return readout('camera-height', label, freshness === 'ok' || freshness === 'delayed' ? formatKm(h.valueKm!) : null, help, { ...presentation, reading: h.status });
  };
  const view: Readout[] = [
    readout('camera-distance', 'Camera distance', facts.camera.rangeKm != null ? formatKm(facts.camera.rangeKm) : null, 'Distance from the camera to this object. A view setting, not the object\'s state.'),
    ...(cameraHeight ? [cameraHeightRow(cameraHeight)] : []),
  ];

  const utc = facts.utc ?? ((et: number) => `${etToDate(et).toISOString().slice(0, 19).replace('T', ' ')} UTC`);
  const about = refName ? the(refName) : '';
  // A surface vehicle's or site's remaining reference measurements (distance
  // from the center, a nominal-sphere height) are reference details, not
  // orbital elements and not lead rows: they go with the source details, and
  // the elements section is not shown.
  const reference: Readout[] = onSurface ? elements.splice(0) : [];
  const elementsSummary = !refName || onSurface ? null
    : !conic ? (rel?.velocitySource === 'one-sided'
      ? { title: 'Orbital elements not computed', detail: 'The velocity here is only estimated from one side of a break in the data.', help: 'Orbital elements need a velocity that is the source\'s own or measured within continuous data.' }
      : null)
    : {
      // Near a body without a clear orbit (a descent, TAG) the conic is only
      // an estimate, and it predicts nothing about meeting the surface.
      title: context === 'general' ? 'Two-body orbit estimate' : 'Orbital elements',
      detail: `${utc(conic.et)} · ${conic.frame}`,
      help: context === 'general'
        ? `The orbit ${refName}'s gravity alone would give from this instant's position and velocity. It is not the actual trajectory and does not predict contact with the surface.`
        : `Osculating two-body elements: the orbit ${refName}'s gravity alone would give from this instant's position and inertial velocity, in ${conic.frame}. Radii are from the center.`,
    };
  // On an irregular body a height row names its own nominal sphere.
  const showsHeight = !irregular && [...primary, ...motion].some(r => r.id === 'height' || r.id === 'periapsis-altitude' || r.id === 'apoapsis-altitude');
  const datum = s?.datumLabel ?? ref?.datumLabel;
  const heightReference = live && showsHeight && datum && refName ? `Heights above ${about}'s ${datum}` : null;
  // Stated with the rows it qualifies: under the lead pair when a height leads, else in Position & motion.
  const heightReferenceAt: InspectorModel['heightReferenceAt'] = !heightReference ? null : primary.some(r => r.id === 'height') ? 'primary' : 'motion';
  const apsisNote = motion.some(r => r.id === 'periapsis-altitude' && r.value != null) && ellipsoidal && apsisRadius != null && refName
    ? `Apsides above ${about}'s ${formatKmPrecise(apsisRadius)} equatorial radius` : null;

  // The camera's height above the reference figure needs no note of its own
  // where the line above the readouts already names that figure.
  // Only when the camera's height is above that same body's figure.
  const sameFigure = !!heightReference && cameraHeight?.surface === 'reference' && (cameraHeight?.bodyName ?? refName) === refName;
  const viewRows = sameFigure
    ? view.map(r => r.id === 'camera-height' && r.qualifier === 'above reference figure' ? { ...r, qualifier: undefined } : r)
    : view;

  return { context, subtitle, primary, motion, view: viewRows, elements, elementsSummary, heightReference, heightReferenceAt, apsisNote, reference };
}

/** Universe-derived facts, before terrain, camera and comm geometry are added. */
export type MotionFacts = Omit<InspectorFacts, 'clearance' | 'surfaceState' | 'stateBasis' | 'stateEvidence' | 'speAngleDeg' | 'camera'> & {
  /** Body-fixed positions at now −5 s, now and now +5 s, for a surface asset. */
  readonly windowSamples: readonly (BodyFixedCartesian | null)[] | null;
  /** The reference body's body-fixed frame and the object's position in it. */
  readonly bodyFixed: { readonly frame: string; readonly position: readonly [number, number, number] } | null;
  /** The frame the trajectory is stated in now. */
  readonly frame: string;
  readonly activities: readonly MissionActivity[];
};

/** GM of a body (km³/s²): its own `mu`, its mass, or the shared table. */
export function gmOf(u: Universe, name: string): number | null {
  const body = u.getBody(name);
  return body?.mu ?? (body?.mass ? G * body.mass : null) ?? gravitationalParameter(name);
}

export type ReferenceBasis = 'parent' | 'inferred';
export interface ReferenceChoice { readonly name: string; readonly basis: ReferenceBasis; readonly held?: boolean }
/** A probe just past a Hill-sphere boundary keeps its inferred reference within this margin. */
const HILL_BAND = 0.02;

/**
 * The body to measure `name` against at `et`: its active parent, unless it
 * is inside the Hill sphere (a two-body estimate) of a natural body named by
 * one of its own enabled activities. That is how OSIRIS-REx, on a
 * heliocentric trajectory, is measured against Bennu at TAG and in orbit,
 * but against the Sun in cruise. The choice is a heuristic for a sensible
 * frame of reference, not a proof of gravitational dominance, and it is
 * marked `inferred`.
 *
 * `previous` is the choice last shown for the same object. While the
 * positions needed to decide are missing (data pending, a gap), it is kept
 * and marked `held`, so the coordinate system does not change as kernels
 * arrive; near the boundary it is kept within a small margin.
 */
export function referenceBodyFor(u: Universe, name: string, et: number, previous?: ReferenceChoice): ReferenceChoice | undefined {
  const body = u.getBody(name);
  const parent = body?.activeParentAt(et);
  const fallback = parent ? { name: parent, basis: 'parent' as const } : undefined;
  if (!body) return fallback;
  const named = new Set(u.activities.list({ vehicle: name }).filter(a => a.enabled !== false)
    .map(a => a.body).filter((b): b is string => !!b && b !== parent && b !== name));
  if (!named.size) return fallback;
  const hold = previous ? { ...previous, held: true } : fallback;
  const at = (n: string) => u.absolutePositionOf(n, et);
  const p = at(name);
  if (!p.every(Number.isFinite)) return hold;
  let best: { name: string; distance: number } | undefined;
  for (const candidate of named) {
    const c = u.getBody(candidate);
    if (!c || !isNaturalBody(c.classification)) continue;
    const primary = c.activeParentAt(et);
    const mu = gmOf(u, candidate), muPrimary = primary ? gmOf(u, primary) : null;
    if (!mu || !muPrimary || !primary) continue;
    const q = at(candidate), r = at(primary);
    if (!q.every(Number.isFinite) || !r.every(Number.isFinite)) {
      // Cannot decide this candidate now: keep it if it was the reference shown.
      if (previous?.basis === 'inferred' && previous.name === candidate) return { ...previous, held: true };
      continue;
    }
    const hill = Math.hypot(q[0] - r[0], q[1] - r[1], q[2] - r[2]) * Math.cbrt(mu / (3 * muPrimary));
    const limit = previous?.basis === 'inferred' && previous.name === candidate ? hill * (1 + HILL_BAND) : hill;
    const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    if (d < limit && (!best || d < best.distance)) best = { name: candidate, distance: d };
  }
  return best ? { name: best.name, basis: 'inferred' } : fallback;
}

/**
 * Gather the inspector's motion facts for `name` at `et` (#349): motion over
 * the ground in the reference body's body-fixed frame, inertial motion about
 * its centre, the osculating conic and heliocentric geometry. All come from
 * `Universe.stateIn`, so they agree with host reads, measurements and the
 * Event Finder.
 */
export function inspectorMotionFacts(u: Universe, name: string, et: number, opts: {
  positionAvailable: boolean;
  /** The reference body's terrain datum and body-fixed frame, as its mesh has them. */
  referenceSurface?: (reference: string) => { datum?: TerrainDatum; frame?: string } | undefined;
  /** The reference last shown for this object, kept while it cannot be decided. */
  previousReference?: ReferenceChoice;
}): MotionFacts | null {
  const body = u.getBody(name);
  if (!body) return null;
  const { positionAvailable } = opts;
  const parentName = body.activeParentAt(et);
  const choice = positionAvailable ? referenceBodyFor(u, name, et, opts.previousReference)
    : opts.previousReference ? { ...opts.previousReference, held: true } : parentName ? { name: parentName, basis: 'parent' as const } : undefined;
  const refName = choice?.name;
  const refBody = refName ? u.getBody(refName) : undefined;
  const frames = u.frames, frame = body.frameAt(et);
  const activities = u.activities.list({ vehicle: name });
  const radii = refBody?.radii;
  const surfaceInfo = refName ? opts.referenceSurface?.(refName) : undefined;
  const reference = refBody ? referenceDatum(surfaceInfo?.datum, radii) : null;
  const norm = (v: readonly number[]) => Math.hypot(v[0], v[1], v[2]);

  let surface: SurfaceKinematics | null = null;
  let relative: InspectorFacts['relative'] = null, conic: Conic | null = null, heliocentric: InspectorFacts['heliocentric'] = null;
  let earthRangeKm: number | null = null, bodyFixed: MotionFacts['bodyFixed'] = null;
  if (positionAvailable && refBody && refName) {
    const bodyFixedFrame = surfaceInfo?.frame ?? frames.bodyFixedFrameFor(refName);
    const ground = relativeMotion(u, name, et, { frame: bodyFixedFrame, center: refName });
    if (ground) {
      bodyFixed = { frame: bodyFixedFrame, position: [ground.position[0], ground.position[1], ground.position[2]] };
      if (reference) surface = surfaceKinematics(ground.position, ground.velocity, reference, ground.velocitySource);
    }
    const inertialFrame = refBody.rotation?.sourceFrame ?? 'ECLIPJ2000';
    const inertial = relativeMotion(u, name, et, { frame: inertialFrame, center: refName });
    if (inertial) {
      relative = { rangeKm: norm(inertial.position), speedKmS: inertial.velocity ? norm(inertial.velocity) : null, velocitySource: inertial.velocitySource };
      const mu = gmOf(u, refName);
      // Elements only from a velocity that is the source's own or a difference
      // within continuous data: never from a one-sided estimate at a seam.
      const c = mu && inertial.velocity && inertial.velocitySource !== 'one-sided' ? conicElements(inertial.position, inertial.velocity, mu, refName) : null;
      conic = c ? { a: c.a, ecc: c.ecc, inc: c.inc, periapsisKm: c.periapsis, apoapsisKm: c.apoapsis, periodS: c.period, frame: inertialFrame, et } : null;
    }
  }
  // Catalog semantics for a surface asset, never an altitude threshold: a
  // surface trajectory, waypoints, a surface-locked model, or a trajectory
  // stated in the body's rotating frame whose conic meets the surface.
  const activeTrajectory = body.trajectory instanceof CompositeTrajectory && body.existsAt(et) ? body.trajectory.arcAt(et).trajectory : body.trajectory;
  const rotating = frames.canonicalName(frame) === BODY_FIXED || frames.get(frame)?.kind === 'body-fixed';
  const meanRadiusKm = radii ? (radii[0] + radii[1] + radii[2]) / 3 : undefined;
  const declared = !!body.surfaceTrajectory || activeTrajectory instanceof WaypointTrajectory || !!body.geometryData?.surfaceLock;
  // A site: the whole trajectory (not one arc) is a fixed point in the
  // body's rotating frame, the object is not a vehicle, and it has no
  // motion activities. Sampling sites and landmarks, not parked vehicles.
  const site = !!refBody && !isNaturalBody(body.classification) && refName === parentName && rotating
    && body.trajectory instanceof FixedPointTrajectory && !VEHICLES.has((body.classification ?? '').toLowerCase())
    && !activities.some(a => MOTION_KINDS.has(a.kind));
  const isSurface = !site && !!refBody && !isNaturalBody(body.classification) && refName === parentName
    && (declared || (rotating && (!conic || meanRadiusKm == null || conic.periapsisKm < meanRadiusKm)));
  // A parked arc: the catalog's trajectory holds a fixed point on the surface now.
  const parked = isSurface && rotating && activeTrajectory instanceof FixedPointTrajectory;
  const kinds = new Set(activities.map(a => a.kind));
  const surfaceAsset: MotionFacts['surfaceAsset'] = !isSurface ? null
    : kinds.has('drive') ? 'ground' : kinds.has('flight') || kinds.has('hop') || kinds.has('descent') ? 'flyer' : 'unknown';

  let windowSamples: (BodyFixedCartesian | null)[] | null = null;
  if (positionAvailable && surfaceAsset && refName && bodyFixed) {
    // Motion across ±5 s, only within data that continues this sample (same
    // arc, coverage interval and product, for the object and its reference):
    // a seam between arcs or products is not motion.
    windowSamples = [et - 5, et, et + 5].map(t => {
      if (!continuousState(u, [name, refName], et, t, bodyFixed!.frame)) return null;
      const p = u.stateIn(name, t, { frame: bodyFixed!.frame, center: refName }).position;
      return p ? { xKm: p[0], yKm: p[1], zKm: p[2] } : null;
    });
    // At an arc boundary only one side exists: compare now with that side.
    if (windowSamples[0] == null && windowSamples[2] != null) windowSamples = [windowSamples[1], windowSamples[2]];
    else if (windowSamples[2] == null && windowSamples[0] != null) windowSamples = [windowSamples[0], windowSamples[1]];
  }
  if (positionAvailable && refName === 'Sun') heliocentric = relative;
  else if (positionAvailable && name !== 'Sun' && u.getBody('Sun')) {
    const sun = relativeMotion(u, name, et, { frame: 'ECLIPJ2000', center: 'Sun' });
    if (sun) heliocentric = { rangeKm: norm(sun.position), speedKmS: sun.velocity ? norm(sun.velocity) : null };
  }
  if (positionAvailable && name !== 'Earth' && u.getBody('Earth')) {
    const p = u.stateIn(name, et, { center: 'Earth' }).position;
    earthRangeKm = p ? norm(p) : null;
  }
  return {
    name, classification: body.classification, surfaceAsset, positionAvailable,
    reference: refBody && refName ? {
      name: refName, classification: refBody.classification, meanRadiusKm,
      equatorialRadiusKm: reference?.equatorialRadiusKm ?? null, datumLabel: reference?.label,
      basis: choice?.basis, held: choice?.held,
    } : undefined,
    parentName: parentName !== refName ? parentName : undefined,
    surface, relative, conic, heliocentric, earthRangeKm, windowSamples, bodyFixed, activities, parked, site,
    radiiKm: body.radii, frame,
  };
}
