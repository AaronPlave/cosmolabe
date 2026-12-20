/**
 * Content model for the Selected Body inspector (#349): which readouts lead,
 * which follow, and what each one means, from facts the panel gathers from
 * the universe and renderer. Pure, so the hierarchy is testable without a
 * scene; the panel only renders what this returns.
 *
 * One inspector, contextual content: the context comes from catalog
 * semantics (a natural body, a surface-relative asset) and from slowly
 * changing state (the osculating conic about the active parent), never from
 * an altitude threshold, and it is latched so the layout does not flip near
 * a boundary.
 */
import {
  BODY_FIXED, CompositeTrajectory, WaypointTrajectory, bodyFixedToGeodetic, isSupportedGeodeticDatum, relativeMotion,
  type BodyFixedCartesian, type TerrainDatum, type Universe,
} from '@cosmolabe/core';
import { conicElements, gravitationalParameter } from '@cosmolabe/three';
import { formatCoordinates, formatKm } from './event-query';
import { formatSpeed } from './profile-sampling';

export type InspectorContext = 'surface' | 'orbit' | 'flyby' | 'deep-space' | 'natural' | 'general';
/** What a surface-relative asset is doing, from its motion over the ground. */
export type SurfaceState = 'flight' | 'landed' | 'hovering' | 'stationary' | 'unknown';
export type ReadoutStatus = 'ok' | 'unavailable' | 'pending';

export interface Readout {
  /** Stable quantity id, independent of the label (`data-readout`). */
  readonly id: string;
  readonly label: string;
  /** Formatted value, or null for an intentional unavailable value. */
  readonly value: string | null;
  readonly status: ReadoutStatus;
  /** A short reference under a primary value ("above reference sphere"), or why it is unavailable. */
  readonly qualifier?: string;
  /** Plain-language definition: what is measured, from what, in which frame. */
  readonly help: string;
  /** A height of the selected object (not the camera). */
  readonly height?: boolean;
}

export interface InspectorFacts {
  readonly name: string;
  readonly classification?: string;
  readonly parent?: { readonly name: string; readonly classification?: string; readonly meanRadiusKm?: number };
  /** Catalog says the trajectory is stated relative to the parent's surface. */
  readonly surfaceRelative: boolean;
  /** The selected object's position (and its placement chain) can be evaluated now. */
  readonly positionAvailable: boolean;
  /** Geodetic position and ground-relative motion over the active parent. */
  readonly surface?: SurfaceKinematics | null;
  readonly surfaceState?: SurfaceState;
  /** Height above the parent's loaded physical terrain. */
  readonly terrain: { readonly clearanceKm: number | null; readonly status: 'sampled' | 'loading' | 'no-terrain' };
  /** Range and speed relative to the parent's centre, inertial. */
  readonly relative?: { readonly rangeKm: number; readonly speedKmS: number } | null;
  /** Osculating conic about the parent, for context only. */
  readonly conic?: { readonly ecc: number; readonly periapsisKm: number } | null;
  readonly heliocentric?: { readonly rangeKm: number; readonly speedKmS: number } | null;
  readonly earthRangeKm?: number | null;
  readonly speAngleDeg?: number | null;
  readonly radiiKm?: readonly [number, number, number];
  readonly camera: { readonly rangeKm: number | null; readonly height: { readonly valueKm: number; readonly sampled: boolean } | null };
}

export interface SurfaceKinematics {
  readonly latDeg: number;
  readonly lonDeg: number;
  /** Height above `datumLabel`, km. */
  readonly heightKm: number;
  readonly datumLabel: string;
  readonly groundSpeedKmS: number | null;
  readonly verticalSpeedKmS: number | null;
  /** Direction of travel over the ground, degrees clockwise from north; null when not moving. */
  readonly headingDeg: number | null;
}

export interface InspectorModel {
  readonly context: InspectorContext;
  /** Identity line under the name: kind · centre · operational context. */
  readonly subtitle: string;
  readonly primary: readonly Readout[];
  readonly motion: readonly Readout[];
  readonly view: readonly Readout[];
  /** Advanced: centre distance, inertial speed, comm geometry not shown above. */
  readonly trajectory: readonly Readout[];
  /** What the orbital elements in the advanced section mean here. */
  readonly elementsNote: string | null;
}

const NATURAL = new Set(['planet', 'moon', 'dwarfplanet', 'dwarf-planet', 'asteroid', 'comet', 'star', 'minorplanet']);
const HELIOCENTRIC_CENTERS = new Set(['Sun', 'SSB', 'Solar System Barycenter']);
/** Ground speed below this is not moving: no heading. 0.1 m/s. */
const MIN_HEADING_SPEED_KMS = 1e-4;
/** Hysteresis on the bound/unbound and surface-grazing tests. */
const ECC_BAND = 0.01;
const PERIAPSIS_BAND = 0.01;

export function isNaturalBody(classification?: string): boolean {
  return classification != null && NATURAL.has(classification.toLowerCase());
}

/**
 * The inspector's context. `previous` is the context last shown for the same
 * object: inside the hysteresis bands, or while state is missing, it is kept
 * so the layout does not flip on a single sample.
 */
export function classifyContext(facts: InspectorFacts, previous?: InspectorContext): InspectorContext {
  if (isNaturalBody(facts.classification)) return 'natural';
  if (facts.surfaceRelative) return 'surface';
  const parent = facts.parent;
  if (!parent) return 'general';
  if (HELIOCENTRIC_CENTERS.has(parent.name) || parent.classification === 'star' || parent.classification === 'barycenter')
    return facts.classification === 'spacecraft' ? 'deep-space' : 'general';
  if (!facts.positionAvailable || !facts.conic) return previous && previous !== 'natural' ? previous : 'general';
  const { ecc, periapsisKm } = facts.conic;
  const radius = parent.meanRadiusKm;
  const latchable = previous === 'orbit' || previous === 'flyby' || previous === 'general';
  // Bound and clear of the surface is an orbit; unbound is a flyby; a bound
  // conic that dips under the surface (a descent, a suborbital hop) is neither.
  const bound = latchable && Math.abs(ecc - 1) < ECC_BAND ? previous !== 'flyby' : ecc < 1;
  if (!bound) return 'flyby';
  if (radius == null) return 'orbit';
  const clear = latchable && Math.abs(periapsisKm / radius - 1) < PERIAPSIS_BAND ? previous === 'orbit' : periapsisKm > radius;
  return clear ? 'orbit' : 'general';
}

/**
 * Landed, hovering or flying, from body-fixed positions sampled across a
 * window around now (the middle sample is now). Motion over the window, not
 * instantaneous speed, so a single sample cannot flip the label; clearance
 * only separates landed from hovering once the asset is still.
 */
export function surfaceMotionState(samples: readonly (BodyFixedCartesian | null)[], clearanceKm: number | null, stillKm = 5e-4): SurfaceState {
  if (samples.length < 2 || samples.some(s => s == null)) return 'unknown';
  const mid = samples[Math.floor(samples.length / 2)]!;
  const moved = Math.max(...samples.map(s => Math.hypot(s!.xKm - mid.xKm, s!.yKm - mid.yKm, s!.zKm - mid.zKm)));
  if (moved > stillKm) return 'flight';
  if (clearanceKm == null) return 'stationary';
  return clearanceKm <= 1e-3 ? 'landed' : 'hovering';
}

/**
 * The parent's reference surface for geodetic heights: its terrain datum
 * where the converters support it, else an oblate ellipsoid or sphere from
 * its radii, else (triaxial) a sphere of mean radius. Never a display radius.
 */
export function referenceDatum(terrainDatum: TerrainDatum | undefined, radii: readonly [number, number, number] | undefined): { datum: TerrainDatum; label: string } | null {
  if (terrainDatum && isSupportedGeodeticDatum(terrainDatum))
    return { datum: terrainDatum, label: terrainDatum.referenceShape.kind === 'sphere' ? 'reference sphere' : 'reference ellipsoid' };
  if (!radii || !radii.every(r => Number.isFinite(r) && r > 0)) return null;
  const [a, b, c] = radii;
  if (a === b && b === c) return { datum: sphere(a), label: 'reference sphere' };
  if (a === b) return { datum: { referenceShape: { kind: 'ellipsoid', radiiKm: [a, b, c] }, verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' }, label: 'reference ellipsoid' };
  return { datum: sphere((a + b + c) / 3), label: 'mean-radius sphere' };
}

function sphere(radiusKm: number): TerrainDatum {
  return { referenceShape: { kind: 'sphere', radiusKm }, verticalDatum: 'reference-sphere', heightConvention: 'radial' };
}

/**
 * Geodetic position, ground speed, vertical speed and direction of travel
 * from a body-fixed position (km) and its rate of change in that rotating
 * frame (km/s), in the local east-north-up frame of the datum's normal.
 */
export function surfaceKinematics(position: readonly number[], velocity: readonly number[] | null, reference: { datum: TerrainDatum; label: string }): SurfaceKinematics | null {
  if (!position.every(Number.isFinite)) return null;
  const g = bodyFixedToGeodetic({ xKm: position[0], yKm: position[1], zKm: position[2] }, reference.datum);
  if (g.heightKm == null || !Number.isFinite(g.latDeg)) return null;
  const base = { latDeg: g.latDeg, lonDeg: g.lonDeg, heightKm: g.heightKm, datumLabel: reference.label };
  if (!velocity || !velocity.every(Number.isFinite)) return { ...base, groundSpeedKmS: null, verticalSpeedKmS: null, headingDeg: null };
  const lat = g.latDeg * Math.PI / 180, lon = g.lonDeg * Math.PI / 180;
  const up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const east = [-Math.sin(lon), Math.cos(lon), 0];
  const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
  const dot = (a: number[]) => a[0] * velocity[0] + a[1] * velocity[1] + a[2] * velocity[2];
  const ve = dot(east), vn = dot(north), vu = dot(up);
  const ground = Math.hypot(ve, vn);
  const heading = ground >= MIN_HEADING_SPEED_KMS ? (Math.atan2(ve, vn) * 180 / Math.PI + 360) % 360 : null;
  return { ...base, groundSpeedKmS: ground, verticalSpeedKmS: vu, headingDeg: heading };
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export function formatHeading(deg: number): string {
  const whole = ((Math.round(deg) % 360) + 360) % 360;
  return `${whole}° ${COMPASS[Math.round(whole / 45) % 8]}`;
}

function formatSigned(kms: number): string {
  if (Math.abs(kms) < 5e-5) return formatSpeed(0);
  return `${kms > 0 ? '+' : '−'}${formatSpeed(Math.abs(kms))}`;
}

export function classificationLabel(classification: string): string {
  if (classification === 'dwarfplanet') return 'Dwarf planet';
  return classification.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());
}

const CONTEXT_LABEL: Partial<Record<InspectorContext, string>> = { orbit: 'Orbiting', flyby: 'Flyby', 'deep-space': 'Deep space' };
const SURFACE_LABEL: Record<SurfaceState, string> = { flight: 'Surface flight', landed: 'Landed', hovering: 'Hovering', stationary: 'Stationary', unknown: 'On the surface' };

function readout(id: string, label: string, value: string | null, help: string, extra: Partial<Readout> = {}): Readout {
  return { id, label, value, status: value == null ? 'unavailable' : 'ok', help, ...extra };
}

/** Build the inspector's content for one object at one epoch. */
export function buildInspector(facts: InspectorFacts, previous?: InspectorContext): InspectorModel {
  const context = classifyContext(facts, previous);
  const parent = facts.parent?.name;
  const live = facts.positionAvailable;
  const s = live ? facts.surface ?? null : null;
  const rel = live ? facts.relative ?? null : null;
  const spacecraft = facts.classification === 'spacecraft';
  const state = facts.surfaceState ?? 'unknown';

  const contextLabel = context === 'surface' ? SURFACE_LABEL[state] : CONTEXT_LABEL[context];
  const subtitle = [facts.classification ? classificationLabel(facts.classification) : null, parent, contextLabel]
    .filter((part): part is string => !!part).join(' · ');

  const unavailableWhy = live ? undefined : 'No position now';
  const clearance = (): Readout => {
    const t = facts.terrain;
    const help = `Height above the loaded ${parent ?? 'surface'} terrain directly below, along the local vertical.`;
    if (!live) return readout('clearance', 'Terrain clearance', null, help, { qualifier: unavailableWhy, height: true });
    if (t.status === 'sampled' && t.clearanceKm != null) return readout('clearance', 'Terrain clearance', formatKm(t.clearanceKm), help, { height: true });
    if (t.status === 'loading') return readout('clearance', 'Terrain clearance', null, help, { status: 'pending', qualifier: 'Sampling terrain', height: true });
    return readout('clearance', 'Terrain clearance', null, help, { qualifier: 'No terrain loaded here', height: true });
  };
  const groundSpeed = () => readout('ground-speed', 'Ground speed', s?.groundSpeedKmS != null ? formatSpeed(s.groundSpeedKmS) : null,
    `Horizontal speed over the rotating ${parent ?? 'surface'}, measured in its body-fixed frame. Not inertial speed.`, { qualifier: unavailableWhy });
  const latLon = (label = 'Latitude / longitude') => readout('lat-lon', label, s ? formatCoordinates(s.latDeg, s.lonDeg) : null,
    `Geodetic latitude and longitude on ${parent ?? 'the parent'}'s ${s?.datumLabel ?? 'reference surface'}.`, { qualifier: unavailableWhy });
  const height = (label: string) => readout('height', label, s ? formatKm(s.heightKm) : null,
    `Height above ${parent ?? 'the parent'}'s ${s?.datumLabel ?? 'reference surface'} along its normal. Not height above terrain.`,
    { qualifier: s ? `above ${s.datumLabel}` : unavailableWhy, height: true });
  const verticalSpeed = () => readout('vertical-speed', 'Vertical speed', s?.verticalSpeedKmS != null ? formatSigned(s.verticalSpeedKmS) : null,
    'Rate of change of height along the local vertical. Positive is climbing.');
  const heading = () => readout('heading', 'Heading', s?.headingDeg != null ? formatHeading(s.headingDeg) : null,
    'Direction of travel over the ground, clockwise from north. This is not where the vehicle points.',
    { qualifier: s && s.groundSpeedKmS != null && s.headingDeg == null ? 'Not moving' : undefined });
  const centerDistance = () => readout('center-distance', `Distance from ${parent} center`, rel ? formatKm(rel.rangeKm) : null,
    `Straight-line distance to ${parent}'s center, not altitude.`, { qualifier: unavailableWhy });
  const relativeSpeed = (label: string) => readout('relative-speed', label, rel ? formatSpeed(rel.speedKmS) : null,
    `Speed relative to ${parent}'s center in a non-rotating (inertial) frame.`, { qualifier: unavailableWhy });
  const spe = () => readout('spe', 'Sun–probe–Earth angle', live && facts.speAngleDeg != null ? `${facts.speAngleDeg.toFixed(1)}°` : null,
    'Angle at the spacecraft between the Sun and Earth. Small angles mean solar interference with communications.',
    { qualifier: facts.speAngleDeg != null && facts.speAngleDeg < 5 ? 'Near solar conjunction' : unavailableWhy });
  const sunDistance = () => readout('heliocentric-distance', 'Sun distance', live && facts.heliocentric ? formatKm(facts.heliocentric.rangeKm) : null,
    "Distance to the Sun's center.", { qualifier: unavailableWhy });
  const sunSpeed = () => readout('heliocentric-speed', 'Speed relative to the Sun', live && facts.heliocentric ? formatSpeed(facts.heliocentric.speedKmS) : null,
    "Speed relative to the Sun's center in an inertial frame.", { qualifier: unavailableWhy });
  const earthDistance = () => readout('earth-distance', 'Earth distance', live && facts.earthRangeKm != null ? formatKm(facts.earthRangeKm) : null,
    "Distance to Earth's center.");
  const meanRadius = () => {
    const r = facts.radiiKm;
    return readout('mean-radius', 'Mean radius', r ? formatKm((r[0] + r[1] + r[2]) / 3) : null, 'Mean of the three radii of its reference shape.');
  };

  let primary: Readout[] = [], motion: Readout[] = [];
  switch (context) {
    case 'surface':
      if (state === 'landed') {
        primary = [latLon('Location'), height('Elevation')];
        motion = [clearance(), groundSpeed(), verticalSpeed()];
      } else {
        primary = [clearance(), groundSpeed()];
        motion = [latLon(), height('Height above reference'), verticalSpeed(), heading()];
      }
      break;
    case 'orbit':
    case 'flyby':
      primary = [height('Altitude'), relativeSpeed(context === 'orbit' ? 'Orbital speed' : `Speed relative to ${parent}`)];
      motion = [centerDistance(), latLon(`Point below on ${parent}`), ...(spacecraft ? [spe()] : [])];
      break;
    case 'deep-space':
      primary = [sunDistance(), sunSpeed()];
      motion = [...(facts.earthRangeKm != null ? [earthDistance()] : []), spe()];
      if (parent && !HELIOCENTRIC_CENTERS.has(parent)) motion.unshift(centerDistance());
      break;
    case 'natural':
      primary = [meanRadius(), ...(parent ? [centerDistance()] : [])];
      motion = parent ? [relativeSpeed(`Speed relative to ${parent}`), ...(HELIOCENTRIC_CENTERS.has(parent) || !facts.heliocentric ? [] : [sunDistance()])] : [];
      break;
    default:
      primary = parent ? [centerDistance(), relativeSpeed(`Speed relative to ${parent}`)] : [];
      motion = spacecraft ? [spe()] : [];
  }
  // Missing values stay as dashes in the lead pair; elsewhere a row with no
  // value and nothing to explain it is noise.
  if (!live) motion = [];
  else motion = motion.filter(r => r.value != null || r.qualifier != null);

  const shown = new Set([...primary, ...motion].map(r => r.id));
  const trajectory: Readout[] = live ? [
    ...(parent && !shown.has('center-distance') && rel ? [centerDistance()] : []),
    ...(parent && !shown.has('relative-speed') && rel ? [relativeSpeed(`Inertial speed relative to ${parent}`)] : []),
    ...(spacecraft && !shown.has('spe') && facts.speAngleDeg != null ? [spe()] : []),
  ] : [];

  const view: Readout[] = [
    readout('camera-distance', 'Camera distance', facts.camera.rangeKm != null ? formatKm(facts.camera.rangeKm) : null, 'Distance from the camera to this object. A view setting, not the object\'s state.'),
    ...(facts.camera.height ? [readout('camera-height', facts.camera.height.sampled ? 'Camera height above terrain' : 'Camera height above reference',
      formatKm(facts.camera.height.valueKm),
      facts.camera.height.sampled ? 'Height of the camera above the sampled terrain below it.' : 'Height of the camera above the reference figure. Negative values place the camera inside that figure.')] : []),
  ];

  const elementsNote = !parent || context === 'natural' && !rel ? null
    : context === 'surface' ? `Instantaneous two-body values about ${parent}'s center. They do not describe a surface flight.`
      : context === 'general' ? `Instantaneous two-body values about ${parent}'s center; this path does not stay clear of the surface.`
        : `Osculating elements: the instantaneous two-body orbit about ${parent}'s center.`;

  return { context, subtitle, primary, motion, view, trajectory, elementsNote };
}

/** Universe-derived facts, before terrain, camera and comm geometry are added. */
export type MotionFacts = Omit<InspectorFacts, 'terrain' | 'surfaceState' | 'speAngleDeg' | 'camera'> & {
  /** Body-fixed positions at now −5 s, now and now +5 s, for a surface-relative asset. */
  readonly windowSamples: readonly (BodyFixedCartesian | null)[] | null;
  /** The frame the trajectory is stated in now. */
  readonly frame: string;
};

/**
 * Gather the inspector's motion facts for `name` at `et` (#349): motion over
 * the ground in the active parent's body-fixed frame, inertial motion about
 * its centre, the osculating conic and heliocentric geometry. All come from
 * `Universe.stateIn`, so they agree with host reads, measurements and the
 * Event Finder.
 */
export function inspectorMotionFacts(u: Universe, name: string, et: number, opts: { positionAvailable: boolean; parentTerrainDatum?: TerrainDatum }): MotionFacts | null {
  const body = u.getBody(name);
  if (!body) return null;
  const parentName = body.activeParentAt(et);
  const parent = parentName ? u.getBody(parentName) : undefined;
  const { positionAvailable } = opts;
  const frames = u.frames, frame = body.frameAt(et);
  const activeTrajectory = body.trajectory instanceof CompositeTrajectory && body.existsAt(et) ? body.trajectory.arcAt(et).trajectory : body.trajectory;
  // Catalog semantics, never an altitude threshold.
  const surfaceRelative = !!parent && !isNaturalBody(body.classification) && (!!body.surfaceTrajectory
    || activeTrajectory instanceof WaypointTrajectory
    || frames.canonicalName(frame) === BODY_FIXED || frames.get(frame)?.kind === 'body-fixed');
  const radii = parent?.radii;
  const reference = parent ? referenceDatum(opts.parentTerrainDatum, radii) : null;
  const norm = (v: readonly number[]) => Math.hypot(v[0], v[1], v[2]);
  let surface: SurfaceKinematics | null = null;
  let relative: InspectorFacts['relative'] = null, conic: InspectorFacts['conic'] = null, heliocentric: InspectorFacts['heliocentric'] = null;
  let earthRangeKm: number | null = null;
  let windowSamples: (BodyFixedCartesian | null)[] | null = null;
  if (positionAvailable && parent && parentName) {
    const bodyFixed = frames.bodyFixedFrameFor(parentName);
    const ground = relativeMotion(u, name, et, { frame: bodyFixed, center: parentName });
    if (ground && reference) surface = surfaceKinematics(ground.position, ground.velocity, reference);
    if (surfaceRelative) {
      // Motion across ±5 s decides landed or flying, so one sample cannot flip it.
      windowSamples = [et - 5, et, et + 5].map(t => {
        const p = u.stateIn(name, t, { frame: bodyFixed, center: parentName }).position;
        return p ? { xKm: p[0], yKm: p[1], zKm: p[2] } : null;
      });
    }
    const inertial = relativeMotion(u, name, et, { frame: parent.rotation?.sourceFrame ?? 'ECLIPJ2000', center: parentName });
    if (inertial) {
      relative = { rangeKm: norm(inertial.position), speedKmS: norm(inertial.velocity) };
      const mu = parent.mu ?? gravitationalParameter(parentName);
      const c = mu ? conicElements(inertial.position, inertial.velocity, mu, parentName) : null;
      conic = c ? { ecc: c.ecc, periapsisKm: c.periapsis } : null;
    }
  }
  if (positionAvailable && parentName === 'Sun') heliocentric = relative;
  else if (positionAvailable && name !== 'Sun' && u.getBody('Sun')) {
    const sun = relativeMotion(u, name, et, { frame: 'ECLIPJ2000', center: 'Sun' });
    if (sun) heliocentric = { rangeKm: norm(sun.position), speedKmS: norm(sun.velocity) };
  }
  if (positionAvailable && name !== 'Earth' && u.getBody('Earth')) {
    const p = u.stateIn(name, et, { center: 'Earth' }).position;
    earthRangeKm = p ? norm(p) : null;
  }
  return {
    name, classification: body.classification, surfaceRelative, positionAvailable,
    parent: parent && parentName ? { name: parentName, classification: parent.classification, meanRadiusKm: radii ? (radii[0] + radii[1] + radii[2]) / 3 : undefined } : undefined,
    surface, relative, conic, heliocentric, earthRangeKm, windowSamples,
    radiiKm: body.radii, frame,
  };
}
