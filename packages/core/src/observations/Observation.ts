/**
 * The observation model (issue #28, Phase 2).
 *
 *   observation = { time windows, instrument, target, coverage, illumination }
 *
 * One shape for four things that are the same thing: a Cosmographia
 * `"Observations"` geometry, a sensor's ROADMAP `active: [{start, end}]`
 * window, an archived product from a planetary archive, and (later) an Aerie
 * simulation result. Nothing here is mission-specific, and nothing should
 * become so: a source that needs its own schema means this type is wrong.
 *
 * Cosmographia's schema is the native form (User's Guide v8 §4), and its
 * fields are kept under their own names. Two of them are easy to misread:
 *
 *  - `fillInObservations` is **filled vs outlined**. It is not accumulation.
 *  - Accumulation is `obsRate`, per group: seconds between drawn footprints,
 *    with `0` meaning a continuous swath sampled `alongTrackDivisions` times.
 *
 * What a source supplies differs only in `coverage`: a sensor whose footprint
 * is *computed* (Cosmographia, ROADMAP, Aerie), a footprint polygon that is
 * *given* (ODE), or disk geometry that is given (OPUS).
 */

import { etFromCalendarString } from '../time.js';

/** `[longitude east, latitude]`, planetocentric degrees. */
export type LonLat = readonly [number, number];

/** One observation window. Times are ET seconds past J2000 TDB. */
export interface ObservationGroup {
  readonly startEt: number;
  readonly endEt: number;
  /** Seconds between drawn footprints; `0` draws a continuous swath. */
  readonly obsRate: number;
  /** Source identifier for a recorded exposure, shared by its coverage targets. */
  readonly recordId?: string;
  /** Catalog-relative or absolute browse image for this recorded exposure. */
  readonly previewImage?: string;
  readonly exposureEt?: number;
  /** Provenance of the acquisition or window, whether or not it includes imagery. */
  readonly provenance?: 'observed' | 'planned' | 'simulated';
  readonly intendedTarget?: string | null;
  readonly archiveTarget?: string;
  readonly geometryReferences?: readonly string[];
  /** Preferred component when opening an acquisition from its timeline entry. */
  readonly primary?: boolean;
  readonly shutterEnabled?: boolean;
  /**
   * The exposure's image product, when the data declares one (cosmolabe extension, #150): where its
   * pixels are, the calibrated camera and how to obtain the acquisition geometry. Projected with
   * `imageProjectionForObservation`; identity, target and epoch stay the record's.
   */
  readonly image?: ObservationImageProduct;
}

/** Scalar-first unit quaternion `[w, x, y, z]`. */
type Quat = readonly [number, number, number, number];

/** A calibrated framing detector (pixel units; see `PinholeCamera`). */
export interface ObservationImageCamera {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly focalLengthPx: readonly [number, number];
  readonly principalPointPx: readonly [number, number];
  readonly radialK1?: number;
  /** Where the calibration came from (an IK, a calibration report). */
  readonly calibrationSource: string;
}

/**
 * How the acquisition pose is obtained, evaluated at the exposure's shutter epoch:
 *  - `spice`: observer and instrument frame through loaded kernels;
 *  - `mission-state`: an observer entity's own state (SPICE or external MissionState) plus the
 *    camera's mounting on it; geometric only;
 *  - `explicit`: a resolved pose in the target's body-fixed frame, needing no kernels or entity. It may
 *    declare the frame it is expressed in (refused unless it is the target's drawn body-fixed frame),
 *    the registration convention it was derived with (default `NONE`, geometric), the target epoch
 *    for `LT`/`LT+S` (shutter − one-way light time; required for those), and how it was derived.
 */
export type ObservationAcquisitionGeometry =
  | { readonly source: 'spice'; readonly observer: string; readonly instrumentFrame: string;
      readonly cameraToInstrument?: Quat; readonly abcorr?: 'NONE' | 'LT' | 'LT+S' }
  | { readonly source: 'mission-state'; readonly observer: string; readonly cameraToObserver: Quat }
  | { readonly source: 'explicit'; readonly positionKm: readonly [number, number, number]; readonly cameraToTarget: Quat;
      readonly frame?: string; readonly correction?: 'NONE' | 'LT' | 'LT+S'; readonly targetEpochEt?: number; readonly derivation?: string };

export interface ObservationImageProduct {
  /** Image URL, relative to the catalog or absolute. Rows in detector order (line 0 first). */
  readonly url: string;
  /** Archive product ID: identity of the pixels, not of the acquisition. */
  readonly productId?: string;
  readonly camera: ObservationImageCamera;
  readonly acquisition: ObservationAcquisitionGeometry;
  /** `observed` for a recorded exposure unless stated; required otherwise. */
  readonly provenance?: 'observed' | 'planned' | 'simulated';
  /** Short credit or license line for the pixels. */
  readonly credit?: string;
  /** What the image's registration rests on (detector, pointing, surface) and its known limits. Not an accuracy claim. */
  readonly registration?: readonly string[];
  /**
   * Project it when the scene loads. `observation` follows this exposure, `campaign` spans
   * the exposure windows of this observation item, and `always` ignores simulation time.
   * If omitted, list the product and project it on request.
   */
  readonly show?: 'observation' | 'campaign' | 'always';
}

/** How the observed area is known. */
export type ObservationCoverage =
  /** Metadata can be inspected even when no coverage geometry was supplied. */
  | { readonly kind: 'unavailable' }
  /** Computed: the named sensor body's FOV intersected with the target. */
  | { readonly kind: 'sensor'; readonly sensor: string }
  /** Given: footprint polygons, lon east / lat degrees. `polygonLonLat[i]` is
   *  polygon i's exterior ring and `holesLonLat?.[i]` its interior rings —
   *  areas inside the outline the product does not cover. */
  | {
      readonly kind: 'footprint';
      /** Body-fixed frame named by the source, when available. */
      readonly frame?: string;
      /** Source-supplied surface intercept and suggested view range for navigation. */
      readonly focus?: { readonly lonLat: LonLat; readonly rangeKm: number };
      readonly polygonLonLat: readonly (readonly LonLat[])[];
      readonly holesLonLat?: readonly (readonly (readonly LonLat[])[])[];
    }
  /** Given: the archive's disk geometry for the target. */
  | {
      readonly kind: 'disk';
      /** Sub-observer `[latitude, longitude east]`, planetocentric degrees. */
      readonly subObsLatLon: readonly [number, number];
      readonly distanceKm: number;
      /** Boresight J2000 `[RA, Dec]`, degrees. */
      readonly boresightRaDec?: readonly [number, number];
    };

export interface ObservationIllumination {
  readonly phaseDeg?: number;
  readonly incidenceDeg?: number;
  readonly emissionDeg?: number;
}

export interface Observation {
  /** Display name: the catalog item, or the archive's product ID. */
  readonly name: string;
  /** The observed body. Footprints are pinned to its body-fixed frame. */
  readonly target: string;
  readonly groups: readonly ObservationGroup[];
  readonly coverage: ObservationCoverage;

  // ── Cosmographia display fields, verbatim ──
  /** Sensor body name (Cosmographia's `sensor`); set iff `coverage.kind === 'sensor'`. */
  readonly sensor?: string;
  /** Linear RGB, 0–1. */
  readonly footprintColor?: readonly [number, number, number];
  readonly footprintOpacity?: number;
  readonly showResWithColor?: boolean;
  /** Samples across a group when `obsRate` is 0. */
  readonly alongTrackDivisions?: number;
  /** FOV boundary points per side of the field of view. */
  readonly sideDivisions?: number;
  readonly shadowVolumeScaleFactor?: number;
  /** Filled footprints when true, outlines when false. */
  readonly fillInObservations?: boolean;

  // ── Given by an archive ──
  readonly instrument?: string;
  readonly illumination?: ObservationIllumination;
  /** Ground resolution, km per pixel. `showResWithColor` is its consumer. */
  readonly resolutionKm?: number;
  /** Opaque grouping key from the archive (OPUS `CASSINIobsname`, an ODE
   *  orbit number). Grouped by, never decoded, here. */
  readonly campaign?: string;
  /** Which archive, when it came from one. */
  readonly archive?: string;
  /** Canonical archive or provider page for the acquisition. */
  readonly sourceUrl?: string;
  /** Why an optional image or acquisition-geometry preparation failed. */
  readonly projectionNote?: string;
  /** sincpt/ilumin shape method for computed coverage (cosmolabe extension):
   *  `ELLIPSOID`, or `DSK/UNPRIORITIZED` for an irregular body. Usually left
   *  unset and resolved from the target (`resolveSurfaceMethod`). */
  readonly surfaceMethod?: string;
}

export class ObservationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObservationError';
  }
}

/** Reads a catalog time value to ET. `CatalogLoader.parseEpochValue`, or
 *  `spice.str2et`, both fit. */
export type ParseTime = (value: string | number) => number;

/**
 * The `ParseTime` a catalog's own epochs get: strings through `str2et` when an
 * engine is loaded (falling back to the SPICE-free calendar reader), numbers as
 * ET seconds or Julian Date by magnitude — `CatalogLoader.parseEpochValue`'s
 * rules, so an observation window reads the same as the item around it.
 */
export function catalogTimeParser(str2et?: (s: string) => number): ParseTime {
  return (v) => {
    if (typeof v === 'number') return Math.abs(v) >= 5e7 ? v : (v - 2451545.0) * 86400;
    if (str2et) {
      try {
        return str2et(v);
      } catch { /* fall through to the calendar reader */ }
    }
    return etFromCalendarString(v);
  };
}

/** Cosmographia's `"Observations"` geometry, as a catalog carries it. */
export interface CosmographiaObservationGeometry {
  type: 'Observations';
  sensor: string;
  groups: (Omit<ObservationGroup, 'startEt' | 'endEt' | 'exposureEt' | 'obsRate'> & {
    startTime: string | number; endTime: string | number; exposureTime?: string | number; obsRate?: number;
  })[];
  projectionNote?: string;
  footprintColor?: number[];
  footprintOpacity?: number;
  showResWithColor?: boolean;
  alongTrackDivisions?: number;
  sideDivisions?: number;
  shadowVolumeScaleFactor?: number;
  fillInObservations?: boolean;
}

const OPTIONAL_NUMBERS = ['footprintOpacity', 'alongTrackDivisions', 'sideDivisions', 'shadowVolumeScaleFactor'] as const;
const OPTIONAL_BOOLEANS = ['showResWithColor', 'fillInObservations'] as const;
/** Most samples one group is ever split into. A longer or denser group is
 *  thinned to this many, evenly spaced, rather than allocated in full. */
export const MAX_GROUP_SAMPLES = 10_000;

/** Bounds on the division counts: each is a loop of CSPICE calls per frame. */
const DIVISION_RANGE = {
  alongTrackDivisions: [1, MAX_GROUP_SAMPLES - 1],
  sideDivisions: [1, 256],
} as const;

function parseGroups(
  raw: unknown,
  parseTime: ParseTime,
  where: string,
  key = 'groups',
  fields: { start: string; end: string } = { start: 'startTime', end: 'endTime' },
): ObservationGroup[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ObservationError(`${where}: \`${key}\` must be a non-empty array of {${fields.start}, ${fields.end}}`);
  }
  return raw.map((g, i) => {
    const at = `${where}: ${key}[${i}]`;
    const o = g as Record<string, unknown>;
    const read = (field: string) => {
      const v = o?.[field];
      if (typeof v !== 'string' && typeof v !== 'number') throw new ObservationError(`${at}.${field} is missing`);
      const et = parseTime(v);
      if (!Number.isFinite(et)) throw new ObservationError(`${at}.${field} ${JSON.stringify(v)} is not a readable time`);
      return et;
    };
    const startEt = read(fields.start);
    const endEt = read(fields.end);
    if (endEt < startEt) throw new ObservationError(`${at} ends before it starts`);
    const obsRate = o.obsRate ?? 0;
    if (typeof obsRate !== 'number' || !Number.isFinite(obsRate) || obsRate < 0) {
      throw new ObservationError(`${at}.obsRate must be a number of seconds ≥ 0, got ${JSON.stringify(o.obsRate)}`);
    }
    const exposureEt = o.exposureTime === undefined ? undefined : read('exposureTime');
    if (exposureEt !== undefined && (exposureEt < startEt || exposureEt > endEt)) {
      throw new ObservationError(`${at}.exposureTime is outside the group`);
    }
    const geometryReferences = o.geometryReferences;
    return {
      startEt, endEt, obsRate, exposureEt,
      ...(o.provenance === 'observed' || o.provenance === 'planned' || o.provenance === 'simulated' ? { provenance: o.provenance } : {}),
      ...(typeof o.recordId === 'string' && o.recordId ? { recordId: o.recordId } : {}),
      ...(typeof o.previewImage === 'string' && o.previewImage ? { previewImage: o.previewImage } : {}),
      ...(typeof o.intendedTarget === 'string' || o.intendedTarget === null ? { intendedTarget: o.intendedTarget } : {}),
      ...(typeof o.archiveTarget === 'string' ? { archiveTarget: o.archiveTarget } : {}),
      ...(Array.isArray(geometryReferences) && geometryReferences.every(v => typeof v === 'string') ? { geometryReferences } : {}),
      ...(typeof o.primary === 'boolean' ? { primary: o.primary } : {}),
      ...(typeof o.shutterEnabled === 'boolean' ? { shutterEnabled: o.shutterEnabled } : {}),
      ...(o.image === undefined ? {} : { image: parseImageProduct(o.image, `${at}.image`, parseTime) }),
    };
  });
}

const isNumbers = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every(x => typeof x === 'number' && Number.isFinite(x));
const isUnitQuat = (v: unknown): v is [number, number, number, number] =>
  isNumbers(v, 4) && Math.abs(Math.hypot(...v) - 1) < 1e-6;

/** A group's declared image product; every field checked, nothing defaulted silently. */
function parseImageProduct(raw: unknown, at: string, parseTime: ParseTime): ObservationImageProduct {
  const o = raw as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new ObservationError(`${at} must be an object`);
  if (typeof o.url !== 'string' || !o.url) throw new ObservationError(`${at}.url is missing`);
  const c = o.camera as Record<string, unknown> | undefined;
  const positive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  if (!c || !positive(c.widthPx) || !positive(c.heightPx) || !isNumbers(c.focalLengthPx, 2) || !c.focalLengthPx.every(positive)
    || !isNumbers(c.principalPointPx, 2) || typeof c.calibrationSource !== 'string' || !c.calibrationSource) {
    throw new ObservationError(`${at}.camera needs widthPx, heightPx, focalLengthPx [fx, fy], principalPointPx [cx, cy] and calibrationSource`);
  }
  if (c.radialK1 !== undefined && c.radialK1 !== 0 && !positive(c.radialK1)) {
    throw new ObservationError(`${at}.camera.radialK1 must be finite and nonnegative`);
  }
  const a = o.acquisition as Record<string, unknown> | undefined;
  let acquisition: ObservationAcquisitionGeometry;
  if (a?.source === 'spice') {
    if (typeof a.observer !== 'string' || typeof a.instrumentFrame !== 'string') throw new ObservationError(`${at}.acquisition (spice) needs observer and instrumentFrame`);
    if (a.cameraToInstrument !== undefined && !isUnitQuat(a.cameraToInstrument)) throw new ObservationError(`${at}.acquisition.cameraToInstrument must be a unit [w, x, y, z]`);
    if (a.abcorr !== undefined && a.abcorr !== 'NONE' && a.abcorr !== 'LT' && a.abcorr !== 'LT+S') throw new ObservationError(`${at}.acquisition.abcorr must be NONE, LT or LT+S`);
    acquisition = { source: 'spice', observer: a.observer, instrumentFrame: a.instrumentFrame,
      ...(a.cameraToInstrument ? { cameraToInstrument: a.cameraToInstrument as unknown as Quat } : {}),
      ...(a.abcorr ? { abcorr: a.abcorr as 'NONE' | 'LT' | 'LT+S' } : {}) };
  } else if (a?.source === 'mission-state') {
    if (typeof a.observer !== 'string' || !isUnitQuat(a.cameraToObserver)) throw new ObservationError(`${at}.acquisition (mission-state) needs observer and a unit cameraToObserver [w, x, y, z]`);
    acquisition = { source: 'mission-state', observer: a.observer, cameraToObserver: a.cameraToObserver as unknown as Quat };
  } else if (a?.source === 'explicit') {
    if (!isNumbers(a.positionKm, 3) || !isUnitQuat(a.cameraToTarget)) throw new ObservationError(`${at}.acquisition (explicit) needs positionKm [x, y, z] and a unit cameraToTarget [w, x, y, z]`);
    if (a.frame !== undefined && (typeof a.frame !== 'string' || !a.frame)) throw new ObservationError(`${at}.acquisition.frame must name a body-fixed frame`);
    if (a.correction !== undefined && a.correction !== 'NONE' && a.correction !== 'LT' && a.correction !== 'LT+S') throw new ObservationError(`${at}.acquisition.correction must be NONE, LT or LT+S`);
    if (a.derivation !== undefined && (typeof a.derivation !== 'string' || !a.derivation)) throw new ObservationError(`${at}.acquisition.derivation must be a non-empty string`);
    let targetEpochEt: number | undefined;
    if (a.targetEpoch !== undefined) {
      targetEpochEt = typeof a.targetEpoch === 'string' || typeof a.targetEpoch === 'number' ? parseTime(a.targetEpoch) : NaN;
      if (!Number.isFinite(targetEpochEt)) throw new ObservationError(`${at}.acquisition.targetEpoch ${JSON.stringify(a.targetEpoch)} is not a readable time`);
    }
    acquisition = { source: 'explicit', positionKm: a.positionKm as unknown as [number, number, number], cameraToTarget: a.cameraToTarget as unknown as Quat,
      ...(a.frame ? { frame: a.frame as string } : {}), ...(a.correction ? { correction: a.correction as 'NONE' | 'LT' | 'LT+S' } : {}),
      ...(targetEpochEt !== undefined ? { targetEpochEt } : {}), ...(a.derivation ? { derivation: a.derivation as string } : {}) };
  } else {
    throw new ObservationError(`${at}.acquisition.source must be spice, mission-state or explicit`);
  }
  if (o.provenance !== undefined && o.provenance !== 'observed' && o.provenance !== 'planned' && o.provenance !== 'simulated') {
    throw new ObservationError(`${at}.provenance must be observed, planned or simulated`);
  }
  if (o.registration !== undefined && (!Array.isArray(o.registration) || !o.registration.every(line => typeof line === 'string' && line))) {
    throw new ObservationError(`${at}.registration must be an array of non-empty strings`);
  }
  if (o.show !== undefined && o.show !== 'observation' && o.show !== 'campaign' && o.show !== 'always') {
    throw new ObservationError(`${at}.show must be observation, campaign or always`);
  }
  return {
    url: o.url,
    ...(o.show ? { show: o.show as ObservationImageProduct['show'] } : {}),
    ...(typeof o.productId === 'string' ? { productId: o.productId } : {}),
    camera: { widthPx: c.widthPx as number, heightPx: c.heightPx as number, focalLengthPx: [c.focalLengthPx[0], c.focalLengthPx[1]],
      principalPointPx: [c.principalPointPx[0], c.principalPointPx[1]], calibrationSource: c.calibrationSource,
      ...(typeof c.radialK1 === 'number' ? { radialK1: c.radialK1 } : {}) },
    acquisition,
    ...(o.provenance ? { provenance: o.provenance as 'observed' | 'planned' | 'simulated' } : {}),
    ...(typeof o.credit === 'string' ? { credit: o.credit } : {}),
    ...(o.registration ? { registration: [...o.registration as string[]] } : {}),
  };
}

/**
 * A Cosmographia `"Observations"` geometry → Observation. The target is the
 * observation item's `center` — the item is a body on the target, which is how
 * its footprints pin to the surface.
 *
 * One cosmolabe extension, so a *given* footprint (ODE) or disk (OPUS) renders
 * through the same item and visualizer: a `coverage` object of kind
 * `footprint` or `disk` in place of `sensor`. A file using it does not open in
 * Cosmographia, which has no such thing; `observationToCosmographia` refuses
 * to write one.
 */
export function observationFromCosmographia(
  name: string,
  target: string,
  geometry: Record<string, unknown>,
  parseTime: ParseTime,
): Observation {
  const where = `observation "${name}"`;
  if (!target) throw new ObservationError(`${where}: no target (set the item's \`center\` to the observed body)`);
  const sensor = geometry.sensor;
  const given = geometry.coverage as { kind?: unknown } | undefined;
  let coverage: ObservationCoverage;
  if (typeof sensor === 'string' && sensor) {
    coverage = { kind: 'sensor', sensor };
  } else if (given && (given.kind === 'footprint' || given.kind === 'disk')) {
    coverage = parseGivenCoverage(given as Record<string, unknown>, where);
  } else {
    throw new ObservationError(`${where}: \`sensor\` must name a Sensor body (or \`coverage\` give a footprint or disk)`);
  }
  const out: Record<string, unknown> = {
    name,
    target,
    ...(coverage.kind === 'sensor' ? { sensor: coverage.sensor } : {}),
    coverage,
    groups: parseGroups(geometry.groups, parseTime, where),
  };
  for (const k of ['campaign', 'instrument', 'archive', 'surfaceMethod', 'projectionNote'] as const) {
    if (typeof geometry[k] === 'string') out[k] = geometry[k];
  }
  const color = geometry.footprintColor;
  if (color !== undefined) {
    if (!Array.isArray(color) || color.length < 3 || !color.slice(0, 3).every((c) => typeof c === 'number')) {
      throw new ObservationError(`${where}: footprintColor must be [r, g, b]`);
    }
    out.footprintColor = [color[0], color[1], color[2]];
  }
  for (const k of OPTIONAL_NUMBERS) {
    if (geometry[k] === undefined) continue;
    const v = geometry[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new ObservationError(`${where}: ${k} must be a finite number`);
    const range = DIVISION_RANGE[k as keyof typeof DIVISION_RANGE];
    if (range && !(Number.isInteger(v) && v >= range[0] && v <= range[1])) {
      throw new ObservationError(`${where}: ${k} must be a whole number from ${range[0]} to ${range[1]}, got ${v}`);
    }
    out[k] = v;
  }
  for (const k of OPTIONAL_BOOLEANS) {
    if (geometry[k] === undefined) continue;
    if (typeof geometry[k] !== 'boolean') throw new ObservationError(`${where}: ${k} must be true or false`);
    out[k] = geometry[k];
  }
  return out as unknown as Observation;
}

function isLonLat(v: unknown): v is LonLat {
  return Array.isArray(v) && v.length >= 2 && typeof v[0] === 'number' && typeof v[1] === 'number';
}

function parseGivenCoverage(c: Record<string, unknown>, where: string): ObservationCoverage {
  if (c.kind === 'footprint') {
    const polys = c.polygonLonLat;
    if (!Array.isArray(polys) || !polys.every((ring) => Array.isArray(ring) && ring.length >= 3 && ring.every(isLonLat))) {
      throw new ObservationError(`${where}: coverage.polygonLonLat must be rings of [lon, lat] (at least 3 vertices each)`);
    }
    const ring = (r: LonLat[]) => r.map((p) => [p[0], p[1]] as const);
    const holes = c.holesLonLat;
    if (holes !== undefined) {
      const ok = Array.isArray(holes) && holes.length === polys.length && holes.every(
        (hs) => Array.isArray(hs) && hs.every((h) => Array.isArray(h) && h.length >= 3 && h.every(isLonLat)),
      );
      if (!ok) throw new ObservationError(`${where}: coverage.holesLonLat must give one list of [lon, lat] rings per polygon`);
    }
    return {
      kind: 'footprint',
      polygonLonLat: polys.map(ring),
      ...(holes ? { holesLonLat: (holes as LonLat[][][]).map((hs) => hs.map(ring)) } : {}),
    };
  }
  if (!isLonLat(c.subObsLatLon) || typeof c.distanceKm !== 'number') {
    throw new ObservationError(`${where}: disk coverage needs subObsLatLon [lat, lon] and distanceKm`);
  }
  return {
    kind: 'disk',
    subObsLatLon: [c.subObsLatLon[0], c.subObsLatLon[1]],
    distanceKm: c.distanceKm,
    ...(isLonLat(c.boresightRaDec) ? { boresightRaDec: [c.boresightRaDec[0], c.boresightRaDec[1]] as const } : {}),
  };
}

/**
 * A Sensor's ROADMAP `active: [{ start, end }]` window list → Observation on
 * the sensor's own target: a continuous swath, so the footprint paints only
 * inside the windows. Undefined when the sensor declares no windows.
 */
export function observationFromSensorActive(
  sensorName: string,
  sensorGeometry: Record<string, unknown>,
  parseTime: ParseTime,
): Observation | undefined {
  if (sensorGeometry.active === undefined) return undefined;
  const where = `sensor "${sensorName}"`;
  const target = sensorGeometry.target;
  if (typeof target !== 'string' || !target) throw new ObservationError(`${where}: \`active\` windows need a \`target\``);
  return {
    name: sensorName,
    target,
    sensor: sensorName,
    coverage: { kind: 'sensor', sensor: sensorName },
    groups: parseGroups(sensorGeometry.active, parseTime, where, 'active', { start: 'start', end: 'end' }),
  };
}

/**
 * Observation → Cosmographia `"Observations"` geometry, so an adapter's output
 * opens unmodified in Cosmographia. Only sensor coverage has a Cosmographia
 * form: a given footprint or disk is refused rather than dropped.
 */
export function observationToCosmographia(
  obs: Observation,
  formatTime: (et: number) => string,
): CosmographiaObservationGeometry {
  if (obs.coverage.kind !== 'sensor') {
    throw new ObservationError(
      `observation "${obs.name}": ${obs.coverage.kind} coverage has no Cosmographia form (only a sensor does)`,
    );
  }
  const g: CosmographiaObservationGeometry = {
    type: 'Observations',
    sensor: obs.coverage.sensor,
    groups: obs.groups.map(({ startEt, endEt, exposureEt, ...group }) => ({
      ...group,
      startTime: formatTime(startEt),
      endTime: formatTime(endEt),
      ...(exposureEt === undefined ? {} : { exposureTime: formatTime(exposureEt) }),
    })),
  };
  if (obs.projectionNote) g.projectionNote = obs.projectionNote;
  if (obs.footprintColor) g.footprintColor = [...obs.footprintColor];
  for (const k of OPTIONAL_NUMBERS) if (obs[k] !== undefined) g[k] = obs[k];
  for (const k of OPTIONAL_BOOLEANS) if (obs[k] !== undefined) g[k] = obs[k];
  return g;
}

/**
 * The instants at which one group's footprints are drawn, as an O(1) index
 * rather than an array: `count` samples, `at(i)` the i-th, and `reached(et)`
 * how many the clock has passed. Nothing here allocates per sample, so a
 * year-long group at `obsRate: 1` costs the same as a single frame.
 *
 *  - `obsRate > 0`: every `obsRate` seconds from the start, and the end.
 *  - `obsRate` 0 (a continuous swath): `alongTrackDivisions` equal steps.
 *  - A zero-length group: one instant.
 *
 * Past `maxSamples` the group is thinned to that many evenly spaced instants
 * and `thinned` says so, so the caller can tell the viewer.
 */
export interface GroupSampling {
  readonly count: number;
  at(i: number): number;
  /** Samples with `at(i) <= et`: indices `[0, reached(et))`. */
  reached(et: number): number;
  readonly thinned: boolean;
}

export function groupSampling(
  group: ObservationGroup,
  alongTrackDivisions = 100,
  maxSamples = MAX_GROUP_SAMPLES,
): GroupSampling {
  const { startEt, endEt, obsRate } = group;
  if (![startEt, endEt, obsRate].every(Number.isFinite) || endEt < startEt || obsRate < 0) {
    throw new ObservationError(`group [${startEt}, ${endEt}] obsRate ${obsRate} is not a finite, ordered window`);
  }
  const max = Math.max(2, Math.floor(maxSamples));
  const span = endEt - startEt;
  if (span === 0) return { count: 1, at: () => startEt, reached: (et) => (et >= startEt ? 1 : 0), thinned: false };

  // Natural sample count, computed rather than enumerated.
  let natural: number;
  if (obsRate > 0) {
    const steps = Math.floor(span / obsRate);
    natural = steps + 1 + (steps * obsRate < span ? 1 : 0);
  } else {
    const n = Number.isFinite(alongTrackDivisions) ? Math.max(1, Math.floor(alongTrackDivisions)) : 1;
    natural = n + 1;
  }

  if (obsRate > 0 && natural <= max) {
    const last = natural - 1;
    return {
      count: natural,
      at: (i) => (i >= last ? endEt : startEt + i * obsRate),
      reached: (et) => (et < startEt ? 0 : et >= endEt ? natural : Math.min(last, Math.floor((et - startEt) / obsRate) + 1)),
      thinned: false,
    };
  }
  const count = Math.min(natural, max);
  const step = span / (count - 1);
  return {
    count,
    at: (i) => (i >= count - 1 ? endEt : startEt + i * step),
    reached: (et) => (et < startEt ? 0 : et >= endEt ? count : Math.min(count - 1, Math.floor((et - startEt) / step) + 1)),
    thinned: natural > max,
  };
}

/**
 * Every sample instant of a group, up to `until`. A convenience over
 * `groupSampling` for small groups and tests; bounded by `maxSamples`.
 */
export function observationSampleTimes(
  group: ObservationGroup,
  alongTrackDivisions = 100,
  until = Infinity,
  maxSamples = MAX_GROUP_SAMPLES,
): number[] {
  const s = groupSampling(group, alongTrackDivisions, maxSamples);
  const n = s.reached(until);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(s.at(i));
  return out;
}

/** Whether `et` falls inside any of an observation's groups. */
export function observationActiveAt(obs: Observation, et: number): boolean {
  return obs.groups.some((g) => et >= g.startEt && et <= g.endEt);
}
