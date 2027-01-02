import type { DataProvenance } from '../plugins/PluginData.js';
import type { SurfaceRasterDefinition } from './SurfaceRaster.js';
import { parseMissionActivities, type MissionActivity, type MissionActivitySpec } from '../MissionActivity.js';
import { validateSurfaceTrajectoryProvenance, type SurfaceTrajectoryProvenance } from '../geometry/surface-trajectory.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';
import type { GeographicCoordinates, GeographicLayerDefinition } from '../geographic/model.js';
import { Body, type TrajectoryOverviewConfig, type TrajectoryPlotConfig } from '../Body.js';
import type { Trajectory } from '../trajectories/Trajectory.js';
import { FixedPointTrajectory } from '../trajectories/FixedPoint.js';
import { KeplerianTrajectory } from '../trajectories/Keplerian.js';
import { SpiceTrajectory } from '../trajectories/SpiceTrajectory.js';
import { CompositeTrajectory } from '../trajectories/CompositeTrajectory.js';
import { InterpolatedStatesTrajectory, type StateRecord } from '../trajectories/InterpolatedStates.js';
import { parseOem } from '@cosmolabe/interop';
import { oemCoverage, oemToStateRecords, checkOemFrame, oemFrameName, refineOemFrame } from '../trajectories/OemAdapter.js';
import { parseXyzv } from '../trajectories/XyzvParser.js';
import { etFromCalendarString } from '../time.js';
import { parseViewpoint as parseViewpointItem, type ViewpointDefinition } from '../viewpoint.js';
import { TLETrajectory } from '../trajectories/TLETrajectory.js';
import { ChebyshevPolyTrajectory } from '../trajectories/ChebyshevPolyTrajectory.js';
import { LinearCombinationTrajectory } from '../trajectories/LinearCombinationTrajectory.js';
import { WaypointTrajectory, type Waypoint } from '../trajectories/WaypointTrajectory.js';
import { createAnalyticalTrajectory, createAnalyticalTrajectoryByName } from '../trajectories/analytical/AnalyticalTrajectory.js';
import type { RotationModel } from '../rotations/RotationModel.js';
import { UniformRotation } from '../rotations/UniformRotation.js';
import { IauMoonRotation } from '../rotations/IauMoonRotation.js';
import { EarthOrientationRotation } from '../rotations/EarthOrientationRotation.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { NadirRotation } from '../rotations/NadirRotation.js';
import { TrajectoryNadirRotation } from '../rotations/TrajectoryNadirRotation.js';
import { SurfaceUpRotation } from '../rotations/SurfaceUpRotation.js';
import { FixedRotation } from '../rotations/FixedRotation.js';
import { FixedEulerRotation } from '../rotations/FixedEulerRotation.js';
import { InterpolatedRotation, parseQFile } from '../rotations/InterpolatedRotation.js';
import { CompositeRotation, type RotationArc } from '../rotations/CompositeRotation.js';
import {
  BODY_FIXED,
  FrameRegistry,
  WORLD_FRAME,
  bodyFixedFrameName,
  isStateDependentFrameName,
  normalizeFrameKey,
  type FixedFrameSpec,
} from '../frames/FrameRegistry.js';
import { validateCatalog } from './CatalogSchema.js';

/**
 * A SPICE kernel reference inside a catalog. Bare strings are Cosmographia-native;
 * the object form is a cosmolabe extension that adds optional metadata used by the
 * viewer's progress UI (Cosmographia ignores unknown fields).
 */
export type KernelRef = string | { url: string; size?: number; label?: string };

/**
 * Bulk-import body items from the contents of an SPK kernel. The loader walks
 * the kernel via `spkobj_c`, optionally filters by NAIF ID range, and creates
 * one Body per ID with `defaults` applied. Override-by-name still wins, so a
 * subsequent item with the same name replaces the auto-generated one.
 *
 * Cosmolabe-only extension; Cosmographia ignores it.
 */
export interface SpkImportSpec {
  /** Kernel filename — must match a `spiceKernels` entry that's been furnished. */
  kernel: string;
  /** Center body name or NAIF ID for trajectories of imported items. */
  center: string | number;
  /** Optional inclusive [low, high] NAIF ID filter. */
  naifIdRange?: [number, number];
  /** Body field defaults applied to every imported item (geometry, label, plot, etc.). */
  defaults?: Partial<CatalogItem>;
  /**
   * Optional name template. `{naifId}` and `{name}` are substituted; defaults to
   * the SPICE-resolved name (via `bodc2n`) or `Body {naifId}` if no name.
   */
  nameTemplate?: string;
}

// Cosmographia catalog JSON schema types
export interface CatalogJson {
  activities?: MissionActivitySpec[];
  /** Planetary GeoJSON conventions, inherited only by this catalog's layers. */
  geographicCoordinates?: GeographicCoordinates;
  geographicLayers?: GeographicLayerDefinition[];
  surfaceRasters?: SurfaceRasterDefinition[];
  /** Viewer: geographic names initially enabled on these bodies (otherwise opt-in). */
  defaultGeographicNames?: string[];
  /**
   * Archive adapters enabled when this catalog is opened as a scene: an id, or
   * `{ id, refinedPointing }` naming, per target body, catalog-relative source
   * manifests of independently refined pointing the adapter may use.
   */
  observationArchives?: (string | { id: string; refinedPointing?: { target: string; manifest: string }[] })[];
  name?: string;
  /** Viewer caption shown until a script replaces or clears it. */
  displayNote?: string;
  version?: string;
  require?: string[];
  items?: CatalogItem[];
  /**
   * SPICE kernels needed by this catalog. Resolved relative to the catalog's URL.
   * `.tm` meta-kernels are expanded by the viewer pipeline. Cosmographia-native field name.
   */
  spiceKernels?: KernelRef[];
  /**
   * Cosmolabe-only: bulk-import items from one or more SPK kernels. Evaluated
   * after `items` so explicit items take precedence (last-wins by name).
   */
  spkImport?: SpkImportSpec[];
  /**
   * Cosmolabe-only: the span the timeline opens on as the whole mission, for a
   * catalog whose spacecraft and activities do not already say it.
   */
  missionExtent?: { start: string | number; end: string | number };
  /** Default time to set when loading this catalog (UTC string, e.g. "2004-07-01T02:48:00Z") */
  defaultTime?: string;
  /** Name of a Viewpoint item to apply as the initial camera view when this catalog loads */
  defaultViewpoint?: string;
  /**
   * Cosmolabe-only: frames this catalog declares, each a fixed rotation from a
   * base frame (`{ "name": "MY_FRAME", "base": "EME2000", "quaternion": [w, x, y, z] }`
   * or a row-major `"matrix"`). Registered before any item loads, so items'
   * `trajectoryFrame` and rotation `inertialFrame` can name them.
   */
  frames?: FixedFrameSpec[];
}

export interface TrajectoryPlotSpec {
  frame?: string;
  sampleInterval?: string;
  cacheToleranceKm?: number;
  cacheMaxDeviationKm?: number;
  timelineLabel?: string;
  duration?: string;
  lead?: string;
  fade?: number;
  color?: string | number[];
  opacity?: number;
  visible?: string | boolean;
  sampleCount?: number;
}

export interface CatalogItem {
  name: string;
  type?: string;
  center?: string;
  attached?: boolean;
  /** False starts the body out of view until the user shows it. */
  visible?: boolean;
  class?: string;
  /** A frame name, or Cosmographia's structured form
   *  (`{ "type": "BodyFixed", "body": "Mars" }`). Normalized to a name when
   *  the catalog loads. */
  trajectoryFrame?: string | TrajectoryFrameSpec;
  trajectory?: TrajectorySpec;
  surfaceTrajectory?: SurfaceTrajectoryProvenance;
  trajectoryPlot?: TrajectoryPlotSpec;
  rotationModel?: RotationModelSpec;
  bodyFrame?: string | BodyFrameSpec;
  geometry?: GeometrySpec;
  label?: LabelSpec;
  naifId?: number;
  mass?: number | string;
  description?: string;
  radii?: number[];
  startTime?: string;
  endTime?: string | number;
  items?: CatalogItem[];
  // Top-level arcs (Cosmographia uses this for spacecraft with multiple mission phases)
  arcs?: ArcSpec[];
  /** Item-scoped SPICE kernels (accumulate with catalog-level `spiceKernels`). */
  spiceKernels?: KernelRef[];
  /** A display-only whole-mission path drawn with the body's trail. A cosmolabe extension. */
  trajectoryOverview?: TrajectoryOverviewSpec;
}

export interface TrajectoryOverviewSpec {
  frame?: string;
  segments: { center: string; frame?: string; trajectory: TrajectorySpec; fadeNear?: number; showBeyond?: number }[];
  color?: unknown;
  opacity?: number;
  label?: string;
}

export interface ArcSpec {
  description?: string;
  center?: string;
  trajectoryFrame?: string | TrajectoryFrameSpec;
  trajectory: TrajectorySpec;
  bodyFrame?: string | BodyFrameSpec;
  /** The body's rotation model while this arc is active (Cosmographia). An
   *  arc without one uses the item-level `rotationModel`. */
  rotationModel?: RotationModelSpec;
  startTime?: string | number;
  endTime?: string | number;
  /** When false, the composite-trajectory line builder skips drawing a
   *  line for this arc. The arc's samples are still consulted for body
   *  positioning. Default true. */
  showLine?: boolean;
  /** Override default key-sample count for this arc's trajectory line
   *  (long cruise arcs benefit from a higher count to avoid a faceted
   *  appearance at high eccentricity). */
  numKeySamples?: number;
  /** Trail settings for this arc alone, overriding the item's
   *  `trajectoryPlot` field by field. A cosmolabe extension. */
  trajectoryPlot?: TrajectoryPlotSpec;
}

/** Cosmographia's structured frame reference. `BodyFixed` (with an optional
 *  `body`) is the only kind that can hold positions; others are rejected. */
export interface TrajectoryFrameSpec {
  type: string;
  body?: string;
  [key: string]: unknown;
}

/** The frame name of an already-normalized `trajectoryFrame` (a type narrow:
 *  the loader rewrites structured forms to names before anything reads them). */
function frameName(frame: string | TrajectoryFrameSpec | undefined): string | undefined {
  return typeof frame === 'string' ? frame : undefined;
}

export interface BodyFrameSpec {
  type: string;
  primaryAxis?: string;
  secondaryAxis?: string;
  primary?: Record<string, unknown>;
  secondary?: Record<string, unknown>;
  body?: string;
}

export interface TrajectorySpec {
  type: string;
  /** Spice: the product's declared classification, for data coverage (#344). */
  classification?: string;
  // FixedPoint
  position?: number[];
  // Keplerian — elements MUST be referenced to the ecliptic J2000 plane (the scene coordinate system).
  // Satellite elements from databases are typically in the central body's equatorial plane, NOT ecliptic J2000.
  // For planetary moons use Builtin (analytical theory) or Spice instead.
  // Values may be numbers or strings with unit suffixes like "42.99au", "281.9y".
  semiMajorAxis?: number | string;
  eccentricity?: number;
  inclination?: number;
  ascendingNode?: number;
  argOfPeriapsis?: number;
  argumentOfPeriapsis?: number;
  meanAnomaly?: number;
  period?: number | string;
  epoch?: string;
  // Spice
  target?: string;
  center?: string;
  // Builtin
  name?: string;
  // InterpolatedStates
  source?: string;
  /** Inline state records as an alternative to `source` (which fetches a
   *  `.xyzv` file). Useful when the catalog producer already has the samples
   *  in memory — e.g. after parsing an OEM or pulling from a live FDS feed —
   *  and wants to skip the file round-trip. Each record carries an ET (s
   *  past J2000 TDB), a position (km), and a velocity (km/s). If both
   *  `samples` and `source` are present, `samples` wins. */
  samples?: StateRecord[];
  // TLE
  line1?: string;
  line2?: string;
  /** Half-window (days) around TLE epoch over which the trajectory is valid.
   *  Default 30. See TLETrajectoryOptions.windowDays. */
  windowDays?: number;
  // Composite
  arcs?: ArcSpec[];
  /** Cosmographia alias for arcs (used in some catalog files) */
  segments?: ArcSpec[];
  // LinearCombination
  weights?: number[];
  trajectories?: TrajectorySpec[];
  // Analytical theory (TASS17, L1, Gust86, MarsSat)
  satellite?: string;
  // FixedSpherical
  latitude?: number;
  longitude?: number;
  radius?: number;
  // Waypoints
  referenceRadius?: number | string;
  waypoints?: WaypointSpec[];
  /**
   * When true, the waypoint `alt` values are absolute (km above referenceRadius)
   * and surface-lock terrain adjustment will not be applied to this body.
   * Use for long flights where terrain pre-sampling isn't reliable —
   * pre-compute absolute altitudes from an offline DEM and set this flag.
   */
  useAbsoluteAlt?: boolean;
  // Units
  distanceUnits?: string;
}

export interface WaypointSpec {
  /** ISO UTC string, or seconds offset from the trajectory's `epoch`. */
  t: string | number;
  lat?: number;
  /** Cosmographia alias for `lat`. */
  latitude?: number;
  lon?: number;
  /** Cosmographia alias for `lon`. */
  longitude?: number;
  /** Altitude above the trajectory's `referenceRadius`. Bare number = km; string accepts unit suffix (e.g. "3m"). */
  alt?: number | string;
  /** Alias for `alt`. */
  altitude?: number | string;
}

export interface RotationModelSpec {
  type: string;
  /** Spice: the product's declared classification, for data coverage (#344). */
  classification?: string;
  name?: string;
  period?: number;
  epoch?: string;
  meridianAngle?: number;
  inclination?: number;
  ascendingNode?: number;
  ascension?: number;
  declination?: number;
  bodyFrame?: string;
  /** Fixed rotation: explicit destination axes for registered local geometry. */
  bodyFixedFrame?: string;
  inertialFrame?: string;
  /** Spice rotation: frame to use where `bodyFrame` has no data (a CK gap), e.g. an articulated part's zero frame. */
  fallbackFrame?: string;
  /** Inclusive CK coverage, using catalog epochs. */
  coverage?: { start: string | number; end: string | number }[];
  /** Spice rotation: the CK structure whose `ckcov` windows govern this attitude (#43). */
  ckId?: number;
  /** For Nadir type: SPICE target name (e.g. "LRO", "-85") */
  target?: string;
  /** For Nadir type: SPICE center body name (e.g. "MOON") */
  center?: string;
  /** For Fixed type: explicit quaternion [w, x, y, z] */
  quaternion?: number[];
  /** For FixedEuler type: axis sequence string (e.g. "XYZ", "ZXZ") */
  sequence?: string;
  /** For FixedEuler type: angles in degrees (one per axis in sequence) */
  angles?: number[];
  /** For Interpolated type: source data file (e.g. "attitude.q") */
  source?: string;
  /** For Interpolated type: in-memory orientation records, used when the
   *  caller pre-parses the attitude data (e.g. a CCSDS AEM file parsed at
   *  SSR time). Takes precedence over `source`. Quaternion is [w, x, y, z]
   *  scalar-first; interpretation matches `InterpolatedRotation` (body-to-
   *  inertial). */
  records?: Array<{ et: number; q: [number, number, number, number] }>;
}

export interface GeometrySpec {
  type: string;
  radius?: number;
  radii?: number[];
  size?: number;
  source?: string;
  meshRotation?: number[];
  // Everything else is read by the renderers from `Body.geometryData`; the
  // keys each geometry type accepts are listed in CatalogSchema.ts.
  [key: string]: unknown;
}

export interface LabelSpec {
  color?: number[] | string;
  /** If false, no label is created for this body. Defaults to true. */
  visible?: boolean;
}

/** A catalog `Viewpoint` item, parsed. Defined with the resolver in
 *  `viewpoint.ts`; re-exported here where it has always been importable. */
export type { ViewpointDefinition } from '../viewpoint.js';

export interface LoadedCatalog {
  activities: MissionActivity[];
  /** The catalog's `missionExtent`, ET seconds. */
  missionExtent?: [number, number];
  bodies: Body[];
  viewpoints: ViewpointDefinition[];
  name?: string;
  version?: string;
  require?: string[];
  /** Kernel refs collected from catalog-level + items, in declaration order. Unresolved (paths as written). */
  spiceKernels?: KernelRef[];
  /** Name of the viewpoint to apply as the initial camera view */
  defaultViewpoint?: string;
}

/** Walk a catalog JSON and collect all `spiceKernels` entries (catalog-level + every item, recursively). */
export function collectKernelRefs(json: CatalogJson): KernelRef[] {
  const refs: KernelRef[] = [];
  if (json.spiceKernels) refs.push(...json.spiceKernels);
  if (json.items) {
    for (const item of json.items) collectItemKernelRefs(item, refs);
  }
  return refs;
}

function collectItemKernelRefs(item: CatalogItem, out: KernelRef[]): void {
  if (item.spiceKernels) out.push(...item.spiceKernels);
  if (item.items) {
    for (const child of item.items) collectItemKernelRefs(child, out);
  }
}

const DISTANCE_SCALE: Record<string, number> = {
  km: 1, m: 0.001, au: 149597870.7, mm: 1e-6, cm: 1e-5,
};

/** Parse a numeric value that may have a unit suffix (e.g. "42.99au", "281.9y", "1000km") */
function parseValueWithUnit(val: number | string | undefined, defaultVal: number): number {
  if (val == null) return defaultVal;
  if (typeof val === 'number') return val;
  const match = val.match(/^([+-]?[\d.eE+-]+)\s*(\w*)$/);
  if (!match) return defaultVal;
  const num = parseFloat(match[1]);
  if (isNaN(num)) return defaultVal;
  const unit = match[2].toLowerCase();
  switch (unit) {
    case 'au': return num * 149597870.7;
    case 'km': return num;
    case 'm': return num * 0.001;
    case 'cm': return num * 1e-5;
    case 'mm': return num * 1e-6;
    case 'y': case 'yr': case 'yrs': case 'year': case 'years':
      return num * 365.25 * 86400; // years → seconds
    case 'd': case 'day': case 'days':
      return num * 86400;           // days → seconds
    case 'h': case 'hr': case 'hrs': case 'hour': case 'hours':
      return num * 3600;            // hours → seconds
    case 'min': case 'mins': case 'minute': case 'minutes':
      return num * 60;              // minutes → seconds
    case 's': case 'sec': case 'secs': case 'second': case 'seconds':
      return num;                   // seconds
    case '': return num;
    default:
      // Read as the bare number, which is what an unsuffixed value means, but
      // say so: "2000ft" as 2000 km is off by a factor of 3280.
      console.warn(`[Cosmolabe] Unrecognized unit "${match[2]}" in ${JSON.stringify(val)}; reading the number without it.`);
      return num;
  }
}

// Well-known GM values (km³/s²) for Keplerian orbit propagation without SPICE
const BODY_GM: Record<string, number> = {
  Sun: 132712440041.94, Earth: 398600.4418, Moon: 4902.8,
  Mars: 42828.37, Jupiter: 126686534, Saturn: 37931187,
  Uranus: 5793939, Neptune: 6836529, Venus: 324859, Mercury: 22032,
  Pluto: 871,
};

/** The gravitational parameter a Keplerian orbit propagates with. A catalog
 *  `period` wins, as in Cosmographia, and is the only way to orbit a center
 *  with no GM in BODY_GM; otherwise the center's GM. Bare numbers are days. */
function keplerianMu(semiMajorAxisKm: number, period: number | string | undefined, center: string | undefined): number {
  if (period != null) {
    const seconds = typeof period === 'number' || !/[a-zA-Z]/.test(period)
      ? Number(period) * 86400
      : parseValueWithUnit(period, 0);
    if (seconds > 0 && semiMajorAxisKm > 0) {
      return 4 * Math.PI * Math.PI * semiMajorAxisKm ** 3 / (seconds * seconds);
    }
  }
  return BODY_GM[center ?? 'Sun'] ?? 0;
}

// Well-known Builtin body names → SPICE targets
const BUILTIN_BODIES: Record<string, { target: string; center: string }> = {
  Sun: { target: '10', center: 'SOLAR SYSTEM BARYCENTER' },
  Mercury: { target: '199', center: 'SUN' },
  Venus: { target: '299', center: 'SUN' },
  Earth: { target: '399', center: 'SUN' },
  EMB: { target: '3', center: 'SUN' },
  Mars: { target: '499', center: 'SUN' },
  Jupiter: { target: '599', center: 'SUN' },
  Saturn: { target: '699', center: 'SUN' },
  Uranus: { target: '799', center: 'SUN' },
  Neptune: { target: '899', center: 'SUN' },
  Pluto: { target: '999', center: 'SUN' },
  Moon: { target: '301', center: 'EARTH' },
  Phobos: { target: '401', center: 'MARS' },
  Deimos: { target: '402', center: 'MARS' },
  Io: { target: '501', center: 'JUPITER' },
  Europa: { target: '502', center: 'JUPITER' },
  Ganymede: { target: '503', center: 'JUPITER' },
  Callisto: { target: '504', center: 'JUPITER' },
  Mimas: { target: '601', center: 'SATURN' },
  Enceladus: { target: '602', center: 'SATURN' },
  Tethys: { target: '603', center: 'SATURN' },
  Dione: { target: '604', center: 'SATURN' },
  Rhea: { target: '605', center: 'SATURN' },
  Titan: { target: '606', center: 'SATURN' },
  Hyperion: { target: '607', center: 'SATURN' },
  Iapetus: { target: '608', center: 'SATURN' },
  Phoebe: { target: '609', center: 'SATURN' },
  Miranda: { target: '705', center: 'URANUS' },
  Ariel: { target: '701', center: 'URANUS' },
  Umbriel: { target: '702', center: 'URANUS' },
  Titania: { target: '703', center: 'URANUS' },
  Oberon: { target: '704', center: 'URANUS' },
  Triton: { target: '801', center: 'NEPTUNE' },
  Charon: { target: '901', center: 'PLUTO' },
};

// Fallback Keplerian elements for major planets at J2000 epoch (2000-01-01T12:00:00 TDB).
// Semi-major axis in km, angles in radians. Ecliptic J2000 frame, center = Sun.
// Used when SPICE is not available (e.g. pure Cosmographia catalogs without kernel files).
const DEG = Math.PI / 180;
const AU = 149597870.7;
const SUN_MU = 132712440041.94;

interface FallbackOrbit {
  semiMajorAxis: number; eccentricity: number; inclination: number;
  raan: number; argPeriapsis: number; meanAnomalyAtEpoch: number;
  mu: number; center: string;
}

const BUILTIN_KEPLERIAN: Record<string, FallbackOrbit> = {
  Mercury: {
    semiMajorAxis: 0.38710 * AU, eccentricity: 0.20563,
    inclination: 7.005 * DEG, raan: 48.331 * DEG,
    argPeriapsis: 29.124 * DEG, meanAnomalyAtEpoch: 174.796 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Venus: {
    semiMajorAxis: 0.72333 * AU, eccentricity: 0.00677,
    inclination: 3.3946 * DEG, raan: 76.680 * DEG,
    argPeriapsis: 54.884 * DEG, meanAnomalyAtEpoch: 50.115 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Earth: {
    semiMajorAxis: 1.00000 * AU, eccentricity: 0.01671,
    inclination: 0.00005 * DEG, raan: -11.261 * DEG,
    argPeriapsis: 114.198 * DEG, meanAnomalyAtEpoch: 357.529 * DEG, // ω = ϖ 102.937 − Ω
    mu: SUN_MU, center: 'Sun',
  },
  EMB: {
    semiMajorAxis: 1.00000 * AU, eccentricity: 0.01671,
    inclination: 0.00005 * DEG, raan: -11.261 * DEG,
    argPeriapsis: 114.198 * DEG, meanAnomalyAtEpoch: 357.529 * DEG, // ω = ϖ 102.937 − Ω
    mu: SUN_MU, center: 'Sun',
  },
  Mars: {
    semiMajorAxis: 1.52368 * AU, eccentricity: 0.09341,
    inclination: 1.8497 * DEG, raan: 49.558 * DEG,
    argPeriapsis: 286.502 * DEG, meanAnomalyAtEpoch: 19.373 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Jupiter: {
    semiMajorAxis: 5.20260 * AU, eccentricity: 0.04839,
    inclination: 1.3033 * DEG, raan: 100.464 * DEG,
    argPeriapsis: 273.867 * DEG, meanAnomalyAtEpoch: 20.020 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Saturn: {
    semiMajorAxis: 9.55491 * AU, eccentricity: 0.05415,
    inclination: 2.4889 * DEG, raan: 113.666 * DEG,
    argPeriapsis: 339.392 * DEG, meanAnomalyAtEpoch: 317.021 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Uranus: {
    semiMajorAxis: 19.2184 * AU, eccentricity: 0.04717,
    inclination: 0.7732 * DEG, raan: 74.006 * DEG,
    argPeriapsis: 96.999 * DEG, meanAnomalyAtEpoch: 142.239 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Neptune: {
    semiMajorAxis: 30.1104 * AU, eccentricity: 0.00859,
    inclination: 1.7700 * DEG, raan: 131.784 * DEG,
    argPeriapsis: 276.336 * DEG, meanAnomalyAtEpoch: 256.228 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Pluto: {
    semiMajorAxis: 39.4821 * AU, eccentricity: 0.24881,
    inclination: 17.1417 * DEG, raan: 110.299 * DEG,
    argPeriapsis: 113.834 * DEG, meanAnomalyAtEpoch: 14.533 * DEG,
    mu: SUN_MU, center: 'Sun',
  },
  Moon: {
    semiMajorAxis: 384400, eccentricity: 0.0549,
    inclination: 5.145 * DEG, raan: 125.08 * DEG,
    argPeriapsis: 318.15 * DEG, meanAnomalyAtEpoch: 135.27 * DEG,
    mu: 398600.4418, center: 'Earth',
  },
};

/**
 * IAU 2009 / WGCCRE rotational parameters for major bodies — pole RA/Dec at
 * J2000 in EquatorJ2000, prime meridian angle W0 at J2000, and sidereal
 * period in seconds. Used as a fallback when SPICE isn't available, so
 * `rotationModel: { type: 'Builtin' }` still produces a working analytical
 * body-fixed → inertial rotation in SPICE-free demos. SPICE (when loaded)
 * supplies the same nominal model plus libration / nutation / precession
 * corrections; this table is the constant-rate baseline that's good enough
 * for surface viz on multi-day timescales. The Moon is not in it: its
 * periodic terms are its tilt, so it gets the full model (IauMoonRotation).
 *
 * Sources: NASA TRS WGCCRE 2009 report. Sidereal periods from JPL
 * planetary ephemerides documentation.
 */
const BUILTIN_IAU_ROTATIONS: Record<string, { poleRaDeg: number; poleDecDeg: number; W0Deg: number; periodSec: number }> = {
  MERCURY: { poleRaDeg: 281.0097, poleDecDeg:  61.4143, W0Deg: 329.5469, periodSec: 5067031.68 },     // 58.6462 d sidereal
  VENUS:   { poleRaDeg: 272.76,   poleDecDeg:  67.16,   W0Deg: 160.20,   periodSec: -20996817.6 },    // -243.0185 d (retrograde)
  EARTH:   { poleRaDeg:   0.00,   poleDecDeg:  90.00,   W0Deg: 190.147,  periodSec: 86164.0905 },     // 23h56m04.0905s
  MARS:    { poleRaDeg: 317.68143,poleDecDeg:  52.88650,W0Deg: 176.630,  periodSec: 88642.6632 },     // 24h37m22.6632s
  JUPITER: { poleRaDeg: 268.056595,poleDecDeg: 64.495303,W0Deg:284.95,   periodSec: 35729.856 },      // 9h55m29.856s (System III)
  SATURN:  { poleRaDeg:  40.589,  poleDecDeg:  83.537,  W0Deg:  38.90,   periodSec: 38362.4 },        // 10h39m22.4s (System III)
  URANUS:  { poleRaDeg: 257.311,  poleDecDeg: -15.175,  W0Deg: 203.81,   periodSec: -62063.712 },     // -17h14m23.712s (retrograde)
  NEPTUNE: { poleRaDeg: 299.36,   poleDecDeg:  43.46,   W0Deg: 253.18,   periodSec: 57996 },          // 16h6m36s (System II)
  PLUTO:   { poleRaDeg: 132.993,  poleDecDeg:  -6.163,  W0Deg: 302.695,  periodSec: 551856.7 },      // 6.387230 d (IAU positive pole; spin is prograde about it)
  SUN:     { poleRaDeg: 286.13,   poleDecDeg:  63.87,   W0Deg:  84.176,  periodSec: 2192832 },        // ~25.38 d (sidereal at equator)
};

/** Context passed to custom trajectory factories. */
export interface TrajectoryFactoryContext {
  readonly spice?: SpiceInstance;
  readonly item: CatalogItem;
  readonly spec: TrajectorySpec;
  resolveFile?(source: string): string | undefined;
  resolveFileBinary?(source: string): ArrayBuffer | undefined;
}

/** Context passed to custom rotation factories. */
export interface RotationFactoryContext {
  readonly spice?: SpiceInstance;
  readonly item: CatalogItem;
  readonly spec: RotationModelSpec;
  readonly trajectory?: Trajectory;
}

export type TrajectoryFactory = (ctx: TrajectoryFactoryContext) => Trajectory | undefined;
export type RotationFactory = (ctx: RotationFactoryContext) => RotationModel | undefined;

export interface CatalogLoaderOptions {
  spice?: SpiceInstance;
  /** Resolve trajectory data files (e.g. .xyzv). Return file text content or undefined if unavailable. */
  resolveFile?: (source: string) => string | undefined;
  /** Resolve binary data files (e.g. .cheb). Return raw bytes or undefined if unavailable. */
  resolveFileBinary?: (source: string) => ArrayBuffer | undefined;
  /** Custom trajectory factories keyed by type string. Checked before built-in types. */
  trajectoryFactories?: Record<string, TrajectoryFactory>;
  /** Custom rotation factories keyed by type string. Checked before built-in types. */
  rotationFactories?: Record<string, RotationFactory>;
  /** The frame registry catalog `frames` are registered into and frame names
   *  are resolved against. `Universe` passes its own; a standalone loader
   *  makes one. */
  frames?: FrameRegistry;
  /** Geometry types a renderer plugin draws, so the unknown-key check neither
   *  checks their fields nor reports one as a misspelled built-in type. */
  geometryTypes?: readonly string[];
}

export class CatalogLoader {
  private readonly spice?: SpiceInstance;
  private readonly resolveFile?: (source: string) => string | undefined;
  private readonly resolveFileBinary?: (source: string) => ArrayBuffer | undefined;
  private readonly trajectoryFactories?: Record<string, TrajectoryFactory>;
  private readonly rotationFactories?: Record<string, RotationFactory>;
  private readonly geometryTypes?: readonly string[];
  private frames: FrameRegistry;
  /** Epoch (ET) used to probe whether SPICE kernels have coverage. Set from catalog's defaultTime. */
  private probeEpoch = 0;

  constructor(spiceOrOptions?: SpiceInstance | CatalogLoaderOptions) {
    let frames: FrameRegistry | undefined;
    // Distinguish SpiceInstance (has furnish method) from options object
    if (spiceOrOptions && typeof (spiceOrOptions as SpiceInstance).furnish === 'function') {
      this.spice = spiceOrOptions as SpiceInstance;
    } else if (spiceOrOptions) {
      const opts = spiceOrOptions as CatalogLoaderOptions;
      this.spice = opts.spice;
      this.resolveFile = opts.resolveFile;
      this.resolveFileBinary = opts.resolveFileBinary;
      this.trajectoryFactories = opts.trajectoryFactories;
      this.rotationFactories = opts.rotationFactories;
      this.geometryTypes = opts.geometryTypes;
      frames = opts.frames;
    }
    this.frames = frames ?? new FrameRegistry({ spice: this.spice });
  }

  private catalogBodyFrames = new Map<string, string>();
  private frameForBody(name: string): string {
    return this.catalogBodyFrames.get(normalizeFrameKey(name)) ?? this.frames.bodyFixedFrameFor(name);
  }

  /** The frame to ask SPICE for when a catalog names `frame`: its SPICE
   *  spelling (`EclipticJ2000` → `ECLIPJ2000`, `EME2000` → `J2000`), the
   *  center's `IAU_` frame for `BodyFixed`, and J2000 for frames SPICE cannot
   *  know (TEME, declared frames). The trajectory or rotation then reports the
   *  frame it actually used, and the registry does the rest. */
  private spiceFrame(frame: string | undefined, center: string | undefined, fallback = 'ECLIPJ2000'): string {
    if (frame === undefined) return fallback;
    const canonical = this.frames.canonicalName(frame);
    const name = canonical === BODY_FIXED
      ? (center ? this.frameForBody(center) : undefined)
      : this.frames.spiceName(canonical);
    if (!name) return 'J2000';
    // A body-fixed frame of a body SPICE has no PCK or CK frame for
    // (IAU_CASSINI, IAU_MSL) cannot be queried. Fetching in J2000 instead is
    // still exact: the trajectory reports J2000 and the registry rotates it.
    if (this.spice && name !== 'J2000' && name !== 'ECLIPJ2000' && !this.frames.spiceToJ2000(name, this.probeEpoch)) {
      return 'J2000';
    }
    return name;
  }

  /** Rewrite an item's (and its arcs') `trajectoryFrame` to names, checking
   *  each once. */
  private normalizeItemFrames(item: CatalogItem): CatalogItem {
    // Arc frames — top-level `arcs` and a `Composite` trajectory's
    // `arcs`/`segments` alike — are normalized in `buildArcsTrajectory`, the
    // one place both paths meet.
    return { ...item, trajectoryFrame: this.normalizeFrame(item.name, item.trajectoryFrame) };
  }

  /** A catalog frame reference as a name: strings pass through, Cosmographia's
   *  `{ "type": "BodyFixed", "body": "Mars" }` becomes `IAU_MARS` (the named
   *  body's frame, which need not be the center), and a `BodyFixed` with no
   *  body becomes BODY_FIXED (the center's). Anything else cannot hold a
   *  trajectory and is reported. */
  private normalizeFrame(owner: string, frame: string | TrajectoryFrameSpec | undefined): string | undefined {
    if (frame === undefined || frame === null) return undefined;
    if (typeof frame === 'string') {
      this.checkFrameName(owner, frame);
      return frame;
    }
    const type = typeof frame.type === 'string' ? frame.type : '';
    if (/^body[-_ ]?fixed$/i.test(type)) {
      const name = typeof frame.body === 'string' && frame.body ? this.frameForBody(frame.body) : BODY_FIXED;
      this.checkFrameName(owner, name);
      return name;
    }
    console.warn(
      `[Cosmolabe] "${owner}": trajectoryFrame ${JSON.stringify(frame)} is not supported as a trajectory ` +
        `frame (only a frame name or { "type": "BodyFixed", "body": … }); states are used unrotated.`,
    );
    return undefined;
  }

  /** Warn once, at load, about a frame nothing will be able to resolve —
   *  `Universe` passes unresolvable frames through unrotated rather than
   *  failing every frame, so this is the only place the mistake surfaces. */
  private checkFrameName(owner: string, frame: string | undefined): void {
    if (frame === undefined) return;
    if (isStateDependentFrameName(frame)) {
      console.warn(
        `[Cosmolabe] "${owner}": trajectoryFrame "${frame}" is a spacecraft-state-dependent frame ` +
          `(LVLH/RIC family). Those are not supported as a trajectory frame; states are used unrotated. ` +
          `Express the trajectory in an inertial or body-fixed frame.`,
      );
      return;
    }
    const canonical = this.frames.canonicalName(frame);
    const missingBehavior = /^(MOON_ME|MOON_PA)(_|$)/i.test(canonical) ? 'placement is unavailable' : 'states are used unrotated';
    if (canonical === BODY_FIXED) return;
    if (canonical.startsWith('IAU_')) {
      // Its body may be further down this catalog; checked once it has loaded.
      this.pendingBodyFrames.push({ owner, frame: canonical });
      return;
    }
    if (!this.spice) {
      if (!this.frames.get(canonical)) {
        console.warn(
          `[Cosmolabe] "${owner}": unknown frame "${frame}" and no SPICE instance to resolve it; ` +
            `${missingBehavior}. Declare it in the catalog's "frames" or use a registered frame.`,
        );
      }
      return;
    }
    // With SPICE, a name the registry does not define goes to pxform. Probe
    // it now: a name SPICE rejects is a typo or a missing FK, and would
    // otherwise pass every vector through unrotated. A coverage gap at the
    // probe epoch (a CK) is not an error and is not reported.
    const spiceName = this.frames.spiceName(canonical);
    if (!this.frames.isResolvable(canonical, this.probeEpoch) && spiceName && this.frames.spiceRejects(spiceName)) {
      console.warn(
        `[Cosmolabe] "${owner}": frame "${frame}" is not a registry frame and SPICE does not recognize it ` +
          `(missing frame kernel?); ${missingBehavior}.`,
      );
    }
  }

  /** `IAU_<BODY>` references waiting for the catalog to finish loading. */
  private pendingBodyFrames: Array<{ owner: string; frame: string }> = [];

  /** Report `IAU_<BODY>` frames with neither a body in this catalog or the
   *  universe (rotation model) nor a SPICE frame behind them. */
  private checkPendingBodyFrames(bodies: Body[]): void {
    for (const { owner, frame } of this.pendingBodyFrames) {
      const key = frame.slice('IAU_'.length);
      const inCatalog = bodies.some((b) => normalizeFrameKey(b.name) === key && b.rotation);
      if (inCatalog || this.frames.isResolvable(frame, this.probeEpoch)) continue;
      console.warn(
        `[Cosmolabe] "${owner}": body-fixed frame "${frame}" has no body with a rotation model and no ` +
          `SPICE frame behind it; states are used unrotated.`,
      );
    }
    this.pendingBodyFrames = [];
  }

  load(json: CatalogJson): LoadedCatalog {
    // Unknown keys first, before anything is built from what remains: a key
    // the loader does not read leaves a plausible scene missing what it asked
    // for, and this is the only place that mistake can surface.
    const label = json.name ? `catalog "${json.name}"` : 'catalog';
    for (const d of validateCatalog(json, {
      trajectoryTypes: Object.keys(this.trajectoryFactories ?? {}),
      rotationTypes: Object.keys(this.rotationFactories ?? {}),
      geometryTypes: this.geometryTypes,
    })) {
      console.warn(`[Cosmolabe] ${label}: ${d.message}`);
    }

    // If catalog specifies a defaultTime, use it as the probe epoch for SPICE coverage checks.
    // This ensures Builtin bodies use SPICE data when the loaded kernels cover the mission epoch
    // (e.g. a Cassini SCPSE kernel covering 2004 would fail the default J2000 probe at ET=0).
    if (json.defaultTime && this.spice) {
      try {
        this.probeEpoch = this.spice.str2et(json.defaultTime);
      } catch { /* keep default 0 */ }
    }

    for (const spec of json.frames ?? []) {
      try {
        this.frames.defineFixedFrame(spec);
      } catch (err) {
        console.warn(`[Cosmolabe] catalog frame ${JSON.stringify(spec?.name)}:`, err instanceof Error ? err.message : err);
      }
    }

    // Normalize structured references against this catalog's target attitudes,
    // including parents not installed into Universe until this load completes.
    this.catalogBodyFrames.clear();
    const indexFrames = (items: CatalogItem[]) => {
      for (const item of items) {
        if (item.rotationModel?.type === 'Spice' && item.rotationModel.bodyFrame) {
          this.catalogBodyFrames.set(normalizeFrameKey(item.name), item.rotationModel.bodyFrame);
        }
        if (item.items) indexFrames(item.items);
      }
    };
    indexFrames(json.items ?? []);

    const bodies: Body[] = [];
    const viewpoints: ViewpointDefinition[] = [];

    // Bulk SPK import — runs BEFORE explicit items so override-by-name still works
    // (a later loadItem with the same name will replace the auto-generated body).
    if (json.spkImport && this.spice) {
      for (const spec of json.spkImport) {
        try {
          this.evaluateSpkImport(spec, bodies);
        } catch (err) {
          console.warn(`[Cosmolabe] spkImport failed for ${spec.kernel}:`, err);
        }
      }
    }

    if (json.items) {
      for (const item of json.items) {
        if (item.type === 'Viewpoint') {
          viewpoints.push(this.parseViewpoint(item));
        } else {
          this.loadItem(item, bodies, undefined);
        }
      }
    }

    this.checkPendingBodyFrames(bodies);

    const kernels = collectKernelRefs(json);
    return {
      missionExtent: this.missionExtent(json),
      activities: parseMissionActivities(json.activities === undefined ? [] : json.activities, t => this.parseEpoch(t) ?? NaN),
      bodies,
      viewpoints,
      name: json.name,
      version: json.version,
      require: json.require,
      spiceKernels: kernels.length > 0 ? kernels : undefined,
      defaultViewpoint: json.defaultViewpoint,
    };
  }

  private evaluateSpkImport(spec: SpkImportSpec, bodies: Body[]): void {
    if (!this.spice) return;
    const ids = this.spice.spkobj(spec.kernel);
    if (ids.length === 0) {
      console.warn(`[Cosmolabe] spkImport: ${spec.kernel} returned no NAIF IDs (kernel furnished?)`);
      return;
    }

    const [lo, hi] = spec.naifIdRange ?? [-Infinity, Infinity];
    const centerStr = typeof spec.center === 'number' ? String(spec.center) : spec.center;

    for (const naifId of ids) {
      if (naifId < lo || naifId > hi) continue;

      // Resolve a human-readable name via SPICE if available, else fall back to numeric.
      let resolvedName: string;
      try {
        const n = this.spice.bodc2n(naifId);
        resolvedName = n ?? `Body ${naifId}`;
      } catch {
        resolvedName = `Body ${naifId}`;
      }

      const finalName = spec.nameTemplate
        ? spec.nameTemplate.replace('{naifId}', String(naifId)).replace('{name}', resolvedName)
        : resolvedName;

      // Build a synthetic CatalogItem from defaults + per-import fields, then loadItem
      // it through the normal pipeline so trajectories/rotation/etc. are uniform.
      const item: CatalogItem = {
        ...(spec.defaults ?? {}),
        name: finalName,
        naifId,
        center: centerStr,
        trajectory: spec.defaults?.trajectory ?? {
          type: 'Spice',
          target: String(naifId),
          center: centerStr,
        },
      };

      this.loadItem(item, bodies, undefined);
    }
  }

  private parseViewpoint(item: CatalogItem): ViewpointDefinition {
    const vp = parseViewpointItem(item as unknown as Record<string, unknown>, (msg) => {
      console.warn(`[Cosmolabe] Viewpoint "${item.name}": ${msg}`);
    });
    if (vp.time !== undefined) {
      const et = this.tryParseEpochValue(vp.time);
      if (et === undefined) {
        // Warn rather than fall back to 0. A viewpoint named for an epoch that
        // silently resolves to J2000 is the exact failure this field was added
        // to remove — the scene still renders, just at the wrong moment.
        console.warn(`[Cosmolabe] Viewpoint "${item.name}": could not parse time ${JSON.stringify(vp.time)}; leaving the clock alone`);
        delete vp.epoch;
      } else {
        vp.epoch = et;
      }
    }
    return vp;
  }

  private loadItem(rawItem: CatalogItem, bodies: Body[], parentName: string | undefined): void {
    if (rawItem.type === 'Visualizer' || rawItem.type === 'FeatureLabels') {
      return;
    }
    // Structured frame references become names here, once, for the item and
    // every arc; everything below reads names only.
    const item = this.normalizeItemFrames(rawItem);

    // ParticleSystem items without a trajectory get a FixedPoint at origin
    // (they're decorative — comet tails, volcanic plumes — positioned relative to their parent).
    // Other items without trajectory/arcs are kept (e.g. Rings).

    const trajectory = this.buildItemTrajectory(item);
    const parentBody = parentName ? bodies.find(b => b.name === parentName) : (item.center ? bodies.find(b => b.name === item.center) : undefined);
    const rotation = this.buildArcRotations(item, trajectory, bodies, this.buildRotationModel(item, trajectory, parentBody));
    const radii = this.extractRadii(item);

    const trajectoryPlot = this.parseTrajectoryPlot(item.trajectoryPlot);
    const geometry = item.geometry ? this.timeSwitchedWindows(item.name, normalizeGeometry(item.geometry)) : undefined;

    // The body's frame is named, not classified: the catalog's
    // `trajectoryFrame` passes through to Body, which lets a trajectory that
    // knows its own frame override it (TLE → TEME, FixedSpherical and
    // Waypoints → BODY_FIXED, SPICE → the frame it queried, OEM → REF_FRAME).
    const trajectoryFrame = frameName(item.trajectoryFrame);

    if (item.surfaceTrajectory) validateSurfaceTrajectoryProvenance(item.surfaceTrajectory);
    const body = new Body({
      name: item.name,
      naifId: item.naifId,
      description: typeof item.description === 'string' ? item.description : undefined,
      trajectory,
      rotation,
      parentName: parentName ?? item.center,
      attached: item.attached,
      radii,
      mass: typeof item.mass === 'number' ? item.mass : this.parseMass(item.mass),
      classification: item.class,
      labelColor: item.label?.color ? this.parseColor(item.label.color) : undefined,
      labelVisible: item.label?.visible,
      startsHidden: item.visible === false,
      geometryType: geometry?.type as string | undefined,
      geometryData: geometry,
      surfaceTrajectory: item.surfaceTrajectory,
      trajectoryPlot,
      trajectoryOverview: item.trajectoryOverview ? this.buildTrajectoryOverview(item) : undefined,
      trajectoryFrame,
      existsFrom: this.existenceBound(item, 'startTime'),
      existsUntil: this.existenceBound(item, 'endTime'),
    });

    bodies.push(body);

    if (item.items) {
      for (const child of item.items) {
        this.loadItem(child, bodies, item.name);
      }
    }
  }

  /**
   * Give each entry of a `TimeSwitched` geometry its window in ET seconds
   * (`startEt` / `endEt`), which is what the renderer switches on. A missing
   * `endTime` runs to the next entry's start, the last one's to forever; a
   * missing `startTime` reaches back to the beginning. Entries are otherwise
   * left as written.
   */
  private timeSwitchedWindows(owner: string, geometry: Record<string, unknown>): Record<string, unknown> {
    if (geometry.type !== 'TimeSwitched' || !Array.isArray(geometry.sequence)) return geometry;
    const read = (v: unknown, key: string): number | undefined => {
      if (typeof v !== 'string' && typeof v !== 'number') return undefined;
      const et = this.tryParseEpochValue(v);
      if (et === undefined) console.warn(`[Cosmolabe] ${owner}: TimeSwitched ${key} ${JSON.stringify(v)} could not be read`);
      return et;
    };
    const entries = geometry.sequence as Record<string, unknown>[];
    const starts = entries.map((e) => read(e?.startTime, 'startTime'));
    geometry.sequence = entries.map((e, i) => ({
      ...e,
      startEt: starts[i] ?? -Infinity,
      endEt: read(e?.endTime, 'endTime') ?? starts[i + 1] ?? Infinity,
    }));
    return geometry;
  }

  /**
   * An item's `startTime` / `endTime` as an existence bound. Unlike an arc
   * boundary, a bound that cannot be read is dropped (with a warning) rather
   * than read as J2000: a spacecraft whose `endTime` silently became 2000-01-01
   * would vanish for its whole mission.
   */
  private existenceBound(item: CatalogItem, key: 'startTime' | 'endTime'): number | undefined {
    const value = item[key];
    if (value == null) return undefined;
    const et = this.tryParseEpochValue(value);
    if (et === undefined) {
      console.warn(`[Cosmolabe] ${item.name}: could not read ${key} ${JSON.stringify(value)}; the body is not bounded there`);
    }
    return et;
  }

  private missionExtent(json: CatalogJson): [number, number] | undefined {
    const spec = json.missionExtent;
    if (spec === undefined) return undefined;
    const [start, end] = [spec?.start, spec?.end].map((v) => (v == null ? undefined : this.tryParseEpochValue(v)));
    if (start === undefined || end === undefined || !(end > start)) {
      throw new Error(`missionExtent needs a start and a later end, got ${JSON.stringify(spec)}`);
    }
    return [start, end];
  }

  /**
   * Wrap the item rotation in a CompositeRotation when any of its arcs carries
   * its own `rotationModel`. Each arc's rotation is built as if the arc were
   * the item — its centre and frame — over the arc's own time window, which is
   * read back from the composite trajectory so the two can never disagree.
   */
  private buildArcRotations(
    item: CatalogItem,
    trajectory: Trajectory,
    bodies: Body[],
    itemRotation: RotationModel | undefined,
  ): RotationModel | undefined {
    const arcs = item.arcs;
    if (!arcs?.some((a) => a.rotationModel) || !(trajectory instanceof CompositeTrajectory)) return itemRotation;
    const rotationArcs: RotationArc[] = [];
    arcs.forEach((arc, i) => {
      if (!arc.rotationModel) return;
      const window = trajectory.arcs[i];
      if (!window) return;
      const center = arc.center ?? item.center;
      const arcItem: CatalogItem = {
        ...item,
        center,
        // Already normalised when the trajectory arc was built.
        trajectoryFrame: window.frame ?? item.trajectoryFrame,
        rotationModel: arc.rotationModel,
      };
      const rotation = this.buildRotationModel(arcItem, window.trajectory, center ? bodies.find((b) => b.name === center) : undefined);
      if (rotation) rotationArcs.push({ rotation, startTime: window.startTime, endTime: window.endTime });
      else console.warn(`[Cosmolabe] ${item.name} (arc ${i}): rotationModel ${JSON.stringify(arc.rotationModel.type)} could not be built`);
    });
    return rotationArcs.length > 0 ? new CompositeRotation(rotationArcs, itemRotation, this.frames) : itemRotation;
  }

  /**
   * Only precomputed, sampled trajectories qualify: an overview is a picture of
   * samples, and must never become a second position provider.
   */
  private buildTrajectoryOverview(item: CatalogItem): TrajectoryOverviewConfig | undefined {
    const spec = item.trajectoryOverview!;
    const segments: TrajectoryOverviewConfig['segments'][number][] = [];
    for (const seg of spec.segments ?? []) {
      if (seg.trajectory?.type !== 'InterpolatedStates') {
        console.warn(`[Cosmolabe] ${item.name}: trajectoryOverview segments must be InterpolatedStates; skipped one`);
        continue;
      }
      const trajectory = this.buildTrajectory(seg.trajectory, item);
      const epochs = (trajectory as { epochs?: readonly number[] }).epochs;
      if (!epochs || epochs.length < 2) continue;
      segments.push({
        center: seg.center,
        frame: frameName(seg.frame ?? spec.frame) ?? 'J2000',
        trajectory,
        epochs,
        fadeNear: seg.fadeNear ?? 0,
        showBeyond: seg.showBeyond ?? 0,
      });
    }
    if (segments.length === 0) return undefined;
    return {
      segments,
      color: spec.color !== undefined ? this.parseColor(spec.color as never) : undefined,
      opacity: spec.opacity ?? 0.3,
      label: spec.label,
    };
  }

  private buildItemTrajectory(item: CatalogItem): Trajectory {
    // Top-level arcs (Cassini pattern: multiple mission phases at item level)
    if (item.arcs && item.arcs.length > 0) {
      return this.buildArcsTrajectory(item, item.arcs);
    }

    return this.buildTrajectory(item.trajectory, item);
  }

  private buildArcsTrajectory(item: CatalogItem, rawArcs: ArcSpec[]): Trajectory {
    // Structured and invalid arc frames are handled here for top-level `arcs`
    // and nested `Composite` arcs alike.
    const arcs = rawArcs.map((arc, i) => ({
      ...arc,
      trajectoryFrame: this.normalizeFrame(`${item.name} (arc ${i})`, arc.trajectoryFrame),
    }));
    // Always wrap in CompositeTrajectory so centerName is preserved for absolutePositionOf.
    // Even single-arc items (e.g. MSL Cruise Stage with center="MSL") need this.
    const compositeArcs = arcs.map((arc, i) => {
      const startTime = arc.startTime != null
        ? this.parseEpochValue(arc.startTime)
        : (item.startTime ? this.parseEpochValue(item.startTime) : 0);
      const endTime = arc.endTime != null
        ? this.parseEpochValue(arc.endTime)
        : (i < arcs.length - 1 && arcs[i + 1].startTime != null
          ? this.parseEpochValue(arcs[i + 1].startTime!)
          : (i === arcs.length - 1 && item.endTime != null
            ? this.parseEpochValue(item.endTime)
            : startTime + 365.25 * 86400));

      return {
        trajectory: this.buildTrajectory(arc.trajectory, {
          ...item,
          center: arc.center ?? item.center,
          trajectoryFrame: arc.trajectoryFrame ?? item.trajectoryFrame,
        }),
        startTime,
        endTime,
        centerName: arc.center ?? item.center,
        frame: frameName(arc.trajectoryFrame) ?? frameName(item.trajectoryFrame),
        showLine: arc.showLine,
        numKeySamples: arc.numKeySamples,
        plot: arc.trajectoryPlot ? this.parseTrajectoryPlot(arc.trajectoryPlot) : undefined,
        description: arc.description,
      };
    });

    return new CompositeTrajectory(compositeArcs);
  }

  private buildTrajectory(spec: TrajectorySpec | undefined, item: CatalogItem): Trajectory {
    if (!spec) {
      // A Cosmographia observation item names no trajectory: it is a body on
      // its target, at the target's centre, and SPICE has never heard of it.
      if (item.geometry?.type === 'Observations') return new FixedPointTrajectory([0, 0, 0]);
      if (this.spice) {
        return new SpiceTrajectory(this.spice, item.name, item.center ?? 'SUN', this.spiceFrame(frameName(item.trajectoryFrame), item.center ?? 'SUN'));
      }
      return new FixedPointTrajectory([0, 0, 0]);
    }

    // Check custom factories before built-in types (allows overriding built-ins)
    const customFactory = this.trajectoryFactories?.[spec.type];
    if (customFactory) {
      const result = customFactory({
        spice: this.spice,
        item,
        spec,
        resolveFile: this.resolveFile,
        resolveFileBinary: this.resolveFileBinary,
      });
      if (result) return result;
    }

    const distScale = DISTANCE_SCALE[spec.distanceUnits ?? 'km'] ?? 1;

    switch (spec.type) {
      case 'FixedPoint':
        return new FixedPointTrajectory(
          spec.position ? [spec.position[0] * distScale, spec.position[1] * distScale, spec.position[2] * distScale] : [0, 0, 0]
        );

      case 'Keplerian': {
        const sma = parseValueWithUnit(spec.semiMajorAxis, 0) * distScale;
        const argPeri = spec.argOfPeriapsis ?? spec.argumentOfPeriapsis ?? 0;
        return new KeplerianTrajectory({
          semiMajorAxis: sma,
          eccentricity: spec.eccentricity ?? 0,
          inclination: (spec.inclination ?? 0) * Math.PI / 180,
          raan: (spec.ascendingNode ?? 0) * Math.PI / 180,
          argPeriapsis: argPeri * Math.PI / 180,
          meanAnomalyAtEpoch: (spec.meanAnomaly ?? 0) * Math.PI / 180,
          epoch: spec.epoch ? this.parseEpochValue(spec.epoch) : 0,
          mu: keplerianMu(sma, spec.period, item.center),
        });
      }

      case 'Builtin': {
        const bodyName = spec.name ?? item.name;
        const info = BUILTIN_BODIES[bodyName];
        if (this.spice) {
          const target = info?.target ?? bodyName;
          const center = item.center ?? info?.center ?? 'SUN';
          const frame = this.spiceFrame(frameName(item.trajectoryFrame), center);
          const spiceTraj = new SpiceTrajectory(this.spice, target, center, frame);
          // Probe: check if SPICE actually has data for this body at the catalog's epoch
          try {
            spiceTraj.stateAt(this.probeEpoch);
            if (!spiceTraj.failed) return spiceTraj;
          } catch { /* fall through to analytical/Keplerian */ }
        }
        // Fallback: analytical theories for moons, Keplerian for planets
        const fallbackReason = this.spice ? 'no SPICE coverage' : 'no SPICE instance';
        const analytical = createAnalyticalTrajectoryByName(bodyName);
        if (analytical) {
          console.log(`[Cosmolabe] ${bodyName}: using analytical theory (${fallbackReason})`);
          return analytical;
        }
        const kep = BUILTIN_KEPLERIAN[bodyName];
        if (kep) {
          console.log(`[Cosmolabe] ${bodyName}: using Keplerian fallback (${fallbackReason})`);
          return new KeplerianTrajectory({
            semiMajorAxis: kep.semiMajorAxis,
            eccentricity: kep.eccentricity,
            inclination: kep.inclination,
            raan: kep.raan,
            argPeriapsis: kep.argPeriapsis,
            meanAnomalyAtEpoch: kep.meanAnomalyAtEpoch,
            epoch: 0, // J2000
            mu: kep.mu,
          });
        }
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'Spice':
        if (!this.spice) throw new Error(`Spice trajectory for ${item.name} requires SPICE instance`);
        return new SpiceTrajectory(
          this.spice,
          spec.target ?? item.name,
          spec.center ?? item.center ?? 'SUN',
          this.spiceFrame(frameName(item.trajectoryFrame), spec.center ?? item.center ?? 'SUN'),
          productClassification(spec.classification, item.name),
        );

      case 'InterpolatedStates': {
        // Inline `samples` wins over `source` so producers that already have
        // state records in memory (e.g. an OEM parser, a live FDS feed) can
        // skip the file round-trip entirely. Falls through to the `source`
        // path if `samples` is absent or too small to interpolate.
        if (Array.isArray(spec.samples) && spec.samples.length >= 2) {
          return new InterpolatedStatesTrajectory(spec.samples);
        }
        if (spec.source && this.resolveFile) {
          const text = this.resolveFile(spec.source);
          if (text) {
            const records = parseXyzv(text);
            if (records.length >= 2) {
              return new InterpolatedStatesTrajectory(records);
            }
          }
        }
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'OEM': {
        // The astrolabe wire: a catalog points at a CCSDS OEM and gets a
        // renderable arc. Needs SPICE, and says so — OEM epochs are calendar
        // strings in a declared time system, so converting them without leap
        // seconds would offset the whole ephemeris by tens of seconds.
        if (!spec.source || !this.resolveFile) return new FixedPointTrajectory([NaN, NaN, NaN]);
        if (!this.spice) {
          console.warn(
            `OEM trajectory for "${item.name}" needs SPICE for epoch conversion ` +
              `(leap seconds); no instance was supplied, so the body has no available position. Load an LSK and pass a Spice instance to CatalogLoader.`,
          );
          return new FixedPointTrajectory([NaN, NaN, NaN]);
        }
        const text = this.resolveFile(spec.source);
        if (!text) {
          console.warn(`OEM trajectory for "${item.name}": could not resolve ${spec.source}.`);
          return new FixedPointTrajectory([NaN, NaN, NaN]);
        }
        try {
          const oem = parseOem(text);
          // Warn before building, not after: the mismatch this catches renders
          // fine and lands the body ~23.44 degrees off about its parent, which
          // is exactly the class of bug that went unnoticed on Psyche and
          // Voyager. The file declares its own frame, so we can finally check.
          // The file's REF_FRAME is the frame of record: the states are in
          // it, so the trajectory declares it and Universe rotates from it.
          // A catalog trajectoryFrame that disagrees is reported, not used.
          const frameCheck = checkOemFrame(oem, frameName(item.trajectoryFrame), this.frames);
          if (!frameCheck.ok) console.warn(`"${item.name}": ${frameCheck.message}`);
          const oemFrame = refineOemFrame(
            oemFrameName(oem.metadata.refFrame, this.frames),
            frameName(item.trajectoryFrame),
            this.frames,
          );
          // A REF_FRAME the registry does not define (MCI, a mission frame)
          // is kept and resolved through SPICE or a declared frame; report it
          // now if nothing can.
          this.checkFrameName(`${item.name} (OEM REF_FRAME)`, oemFrame);
          const records = oemToStateRecords(oem, (t) => this.spice!.str2et(t));
          if (records.length < 2) {
            console.warn(
              `OEM trajectory for "${item.name}": ${spec.source} has ${records.length} ` +
                `state(s); at least 2 are needed to interpolate.`,
            );
            return new FixedPointTrajectory([NaN, NaN, NaN]);
          }
          return new InterpolatedStatesTrajectory(records, { frame: oemFrame, coverage: oemCoverage(oem, t => this.spice!.str2et(t)) });
        } catch (e) {
          console.warn(
            `OEM trajectory for "${item.name}": ${e instanceof Error ? e.message : String(e)}`,
          );
          return new FixedPointTrajectory([NaN, NaN, NaN]);
        }
      }

      case 'TLE':
        if (spec.line1 && spec.line2) {
          return new TLETrajectory(
            { line1: spec.line1, line2: spec.line2 },
            spec.windowDays !== undefined ? { windowDays: spec.windowDays } : undefined,
          );
        }
        return new FixedPointTrajectory([0, 0, 0]);

      case 'Composite': {
        const arcs = spec.arcs ?? spec.segments;
        if (arcs && arcs.length > 0) {
          return this.buildArcsTrajectory(item, arcs);
        }
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'ChebyshevPoly': {
        if (spec.source && this.resolveFileBinary) {
          const data = this.resolveFileBinary(spec.source);
          if (data) {
            const traj = ChebyshevPolyTrajectory.fromBuffer(data);
            if (traj) {
              if (spec.period) traj.setPeriod(parseValueWithUnit(spec.period, 86400));
              return traj;
            }
          }
        }
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'LinearCombination': {
        if (spec.trajectories && spec.weights && spec.trajectories.length >= 2 && spec.weights.length >= 2) {
          const t0 = this.buildTrajectory(spec.trajectories[0], item);
          const t1 = this.buildTrajectory(spec.trajectories[1], item);
          if (!(t0 instanceof FixedPointTrajectory) && !(t1 instanceof FixedPointTrajectory)) {
            const lc = new LinearCombinationTrajectory(t0, spec.weights[0], t1, spec.weights[1]);
            if (spec.period) lc.setPeriod(parseValueWithUnit(spec.period, 86400));
            return lc;
          }
        }
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'TASS17':
      case 'L1':
      case 'Gust86':
      case 'MarsSat': {
        const satName = spec.satellite ?? spec.name ?? item.name;
        const traj = createAnalyticalTrajectory(spec.type, satName);
        if (traj) return traj;
        return new FixedPointTrajectory([0, 0, 0]);
      }

      case 'FixedSpherical': {
        const latRad = (spec.latitude ?? 0) * Math.PI / 180;
        const lonRad = (spec.longitude ?? 0) * Math.PI / 180;
        const r = (spec.radius ?? 0) * distScale;
        return new FixedPointTrajectory([
          r * Math.cos(latRad) * Math.cos(lonRad),
          r * Math.cos(latRad) * Math.sin(lonRad),
          r * Math.sin(latRad),
        ], { frame: BODY_FIXED });
      }

      case 'Waypoints': {
        const refRadius = parseValueWithUnit(spec.referenceRadius, 0);
        if (!Array.isArray(spec.waypoints) || spec.waypoints.length < 2) {
          return new FixedPointTrajectory([0, 0, 0]);
        }
        const epochEt = spec.epoch != null ? this.parseEpochValue(spec.epoch) : 0;
        const waypoints: Waypoint[] = [];
        for (const w of spec.waypoints) {
          let et: number;
          if (typeof w.t === 'string') {
            et = this.parseEpochValue(w.t);
          } else if (typeof w.t === 'number') {
            et = epochEt + w.t;
          } else {
            continue;
          }
          waypoints.push({
            et,
            latDeg: w.lat ?? w.latitude ?? 0,
            lonDeg: w.lon ?? w.longitude ?? 0,
            altKm: parseValueWithUnit(w.alt ?? w.altitude, 0),
          });
        }
        if (waypoints.length < 2) return new FixedPointTrajectory([0, 0, 0]);
        return new WaypointTrajectory(waypoints, refRadius, {
          useAbsoluteAlt: spec.useAbsoluteAlt === true || !!item.surfaceTrajectory,
          frame: item.surfaceTrajectory?.frame,
        });
      }

      default:
        return new FixedPointTrajectory([0, 0, 0]);
    }
  }

  private buildRotationModel(item: CatalogItem, trajectory?: Trajectory, parentBody?: Body): RotationModel | undefined {
    const spec = item.rotationModel;
    if (!spec) return undefined;
    // Cosmographia's item-level `bodyFrame` names the frame a rotation model
    // is stated in. The rotations whose frame is otherwise a fixed default
    // take it when they do not name one themselves.
    const statedFrame = spec.inertialFrame ?? (typeof item.bodyFrame === 'string' ? item.bodyFrame : undefined);

    // Check custom factories before built-in types
    const customFactory = this.rotationFactories?.[spec.type];
    if (customFactory) {
      const result = customFactory({ spice: this.spice, item, spec, trajectory });
      if (result) return result;
    }

    switch (spec.type) {
      case 'Uniform': {
        // Period in Cosmographia catalogs is in days by default, but may have unit suffix (e.g. "24.6h")
        const periodRaw = spec.period ?? 1;
        // Bare number = days. String with unit suffix (e.g. "10.656h") = parsed.
        // String without unit (e.g. "25.38") = days (Cosmographia convention).
        const periodSec = typeof periodRaw === 'string'
          ? (/[a-zA-Z]/.test(periodRaw) ? parseValueWithUnit(periodRaw, 86400) : parseFloat(periodRaw) * 86400)
          : periodRaw * 86400;

        // Pole direction: ascension/declination are direct pole coords;
        // inclination/ascendingNode use orbital element convention and need conversion.
        // Cosmographia's inclination = tilt of equator from reference plane (0° = pole at ref north).
        let poleRaDeg: number;
        let poleDecDeg: number;
        if (spec.ascension != null || spec.declination != null) {
          poleRaDeg = spec.ascension ?? 0;
          poleDecDeg = spec.declination ?? 90;
        } else {
          const incDeg = spec.inclination ?? 0;
          const nodeDeg = spec.ascendingNode ?? 0;
          poleDecDeg = 90 - incDeg;
          poleRaDeg = nodeDeg - 90;
        }

        // UniformRotation conventionally interprets pole RA/Dec in
        // J2000-equatorial (the IAU 2009 pole-table frame). Honor an
        // explicit catalog frame override; otherwise default the rotation's
        // own 'EquatorJ2000'.
        return new UniformRotation(
          periodSec,
          spec.epoch ? this.parseEpochValue(spec.epoch) : 0,
          (spec.meridianAngle ?? 0) * Math.PI / 180,
          poleRaDeg * Math.PI / 180,
          poleDecDeg * Math.PI / 180,
          statedFrame ?? 'EquatorJ2000',
        );
      }

      case 'Builtin': {
        // "IAU Moon" → "IAU_MOON"; default "Ingenuity Heli" → "IAU_INGENUITY_HELI"
        const normalized = spec.name ? normalizeFrameKey(spec.name) : bodyFixedFrameName(item.name);
        // Use the trajectory's inertial frame so the rotation matches body positions.
        // Without this, a body with trajectoryFrame=J2000 but rotation in ECLIPJ2000
        // creates a ~23.4° offset (ecliptic obliquity).
        //
        // Only take the SPICE path when the loaded kernels can actually orient
        // the frame (a PCK with this body's pole/spin, or a frame kernel for
        // it). An IAU_<BODY> frame is always *known* to CSPICE, but without
        // orientation data every pxform throws — which would leave the body
        // unrotated and break body-fixed children. Probe once here instead.
        if (this.spice) {
          if (this.frames.spiceToJ2000(normalized, this.probeEpoch)) {
            return new SpiceRotation(this.spice, normalized, this.spiceFrame(frameName(item.trajectoryFrame), item.center));
          }
          console.warn(`[Cosmolabe] ${item.name}: SPICE cannot orient ${normalized} (no PCK/frame data loaded) — falling back to analytical IAU rotation`);
        }
        // Fallback: hardcoded IAU pole + spin for major bodies, when SPICE is
        // absent or has no orientation data for this body. This lets
        // SPICE-free demos still get correct body-fixed rotation. Without
        // this, a body-fixed child (lander/heli) gets placed in raw body-fixed
        // coords because Universe.absolutePositionOf can't find a parent
        // rotation to compose. Returns undefined for bodies not in the table
        // — caller already handles undefined.
        if (item.name.toUpperCase() === 'MOON') {
          if (!this.spice) console.log(`[Cosmolabe] ${item.name}: using analytical IAU rotation (no SPICE)`);
          return new IauMoonRotation();
        }
        if (item.name.toUpperCase() === 'EARTH') {
          if (!this.spice) console.log(`[Cosmolabe] ${item.name}: using analytical precession, nutation and GMST (no SPICE)`);
          return new EarthOrientationRotation();
        }
        const builtin = BUILTIN_IAU_ROTATIONS[item.name.toUpperCase()];
        if (builtin) {
          // IAU pole tables are J2000-equatorial (EquatorJ2000), regardless of
          // the catalog's trajectory frame. UniformRotation handles the
          // sourceFrame; BodyMesh + Universe.absolutePositionOf compose the
          // obliquity rotation as needed when sourceFrame != ECLIPJ2000.
          if (!this.spice) console.log(`[Cosmolabe] ${item.name}: using analytical IAU rotation (no SPICE)`);
          return new UniformRotation(
            builtin.periodSec,
            0,                                  // epoch et=0 (J2000)
            builtin.W0Deg * Math.PI / 180,      // prime meridian angle at J2000
            builtin.poleRaDeg * Math.PI / 180,
            builtin.poleDecDeg * Math.PI / 180,
            'EquatorJ2000',
            bodyFixedFrameName(item.name),
          );
        }
        // No constant-rate model is invented for a body outside the table.
        console.log(`[Cosmolabe] ${item.name}: no rotation available. ${normalized} needs a SPICE orientation kernel (PCK) that is not loaded, so the body is drawn unrotated and has no body-fixed coordinates`);
        return undefined;
      }

      case 'Spice': {
        if (!this.spice) {
          const target = spec.bodyFrame ?? bodyFixedFrameName(item.name);
          if (!/^(MOON_ME|MOON_PA)(_|$)/i.test(target)) return undefined;
          return {
            sourceFrame: spec.inertialFrame ?? 'ECLIPJ2000', bodyFixedFrame: target,
            rotationAt: () => { throw new Error(`Orientation unavailable for ${item.name}: SPICE is required`); },
          };
        }
        const coverage = spec.coverage?.map(({ start, end }) => {
          const a = this.tryParseEpochValue(start);
          const b = this.tryParseEpochValue(end);
          if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b) || b < a) {
            throw new Error(`Invalid pointing coverage for "${item.name}": ${start} through ${end}`);
          }
          return { start: a, end: b };
        });
        if (spec.ckId !== undefined && !Number.isInteger(spec.ckId)) {
          throw new Error(`Invalid ckId for "${item.name}": ${String(spec.ckId)} is not a CK structure id`);
        }
        return new SpiceRotation(
          this.spice,
          spec.bodyFrame ?? bodyFixedFrameName(item.name),
          this.spiceFrame(spec.inertialFrame ?? frameName(item.trajectoryFrame), item.center),
          spec.fallbackFrame,
          coverage,
          { ckId: spec.ckId, classification: productClassification(spec.classification, item.name) },
        );
      }

      case 'Nadir': {
        const target = spec.target ?? item.name;
        // A trajectory-driven nadir is stated in the frame the trajectory's
        // states are actually in (TEME for a TLE), not the catalog's claim.
        const trajectoryInertialFrame = spec.inertialFrame ?? trajectory?.frame ?? frameName(item.trajectoryFrame) ?? WORLD_FRAME;
        // Bodies with a non-SPICE trajectory (TLE, Keplerian, FixedPoint) have no
        // SPICE ephemeris — when the catalog asks for the body's own nadir, use
        // its trajectory directly. SpiceTrajectory bodies still get NadirRotation.
        if (
          trajectory
          && target === item.name
          && !(trajectory instanceof SpiceTrajectory)
        ) {
          return new TrajectoryNadirRotation(trajectory, trajectoryInertialFrame);
        }
        if (this.spice) {
          return new NadirRotation(
            this.spice,
            target,
            spec.center ?? item.center ?? 'EARTH',
            this.spiceFrame(spec.inertialFrame ?? frameName(item.trajectoryFrame), spec.center ?? item.center ?? 'EARTH'),
          );
        }
        if (trajectory) {
          return new TrajectoryNadirRotation(trajectory, trajectoryInertialFrame);
        }
        return undefined;
      }

      case 'SurfaceUp': {
        // Body's +X axis points along the local up (radially outward from
        // parent center) at any moment; co-rotates with the parent. Used for
        // aircraft / landers whose model is authored with vertical = local +X.
        // sourceFrame is derived from the parent's rotation (see
        // SurfaceUpRotation) so we don't pass it here.
        if (trajectory && parentBody) {
          return new SurfaceUpRotation(trajectory, parentBody);
        }
        return undefined;
      }

      case 'Fixed': {
        const sourceFrame = statedFrame ?? 'EquatorJ2000';
        if (spec.quaternion && spec.quaternion.length >= 4) {
          return new FixedRotation(
            [spec.quaternion[0], spec.quaternion[1], spec.quaternion[2], spec.quaternion[3]],
            sourceFrame,
            spec.bodyFixedFrame,
          );
        }
        // Pole angles form: inclination/ascendingNode/meridianAngle (degrees)
        return FixedRotation.fromPoleAngles(
          (spec.inclination ?? 0) * Math.PI / 180,
          (spec.ascendingNode ?? 0) * Math.PI / 180,
          (spec.meridianAngle ?? 0) * Math.PI / 180,
          sourceFrame,
          spec.bodyFixedFrame,
        );
      }

      case 'FixedEuler': {
        if (spec.sequence && spec.angles) {
          return new FixedEulerRotation(
            spec.sequence,
            spec.angles,
            statedFrame ?? 'EquatorJ2000',
          );
        }
        return undefined;
      }

      case 'Interpolated': {
        // sourceFrame: catalog declaration wins, then `item.trajectoryFrame`
        // for catalogs that pre-rotated samples into the body's trajectory
        // frame, then cosmolabe's native default. Cosmographia `.q` files
        // don't pin a frame; producers writing AEM-derived data should pass
        // an explicit `inertialFrame` so the catalog boundary is self-
        // describing.
        const sourceFrame = spec.inertialFrame ?? frameName(item.trajectoryFrame) ?? 'EclipticJ2000';
        // Prefer in-memory records when the caller pre-parsed the attitude
        // data (e.g. from a server-side CCSDS AEM parse). Falls through to
        // the `source` path for Cosmographia .q files routed via
        // `resolveFile`.
        if (spec.records && spec.records.length >= 2) {
          return new InterpolatedRotation(
            spec.records.map((r) => ({ et: r.et, q: r.q })),
            sourceFrame,
          );
        }
        if (spec.source && this.resolveFile) {
          const text = this.resolveFile(spec.source);
          if (text) {
            const records = parseQFile(text);
            if (records.length >= 2) {
              return new InterpolatedRotation(records, sourceFrame);
            }
          }
        }
        return undefined;
      }

      default:
        return undefined;
    }
  }

  private extractRadii(item: CatalogItem): Vec3 | undefined {
    // From explicit triaxial radii array in the catalog (highest priority)
    if (item.radii && item.radii.length >= 3) {
      return [item.radii[0], item.radii[1], item.radii[2]];
    }
    if (item.geometry?.radii && item.geometry.radii.length >= 3) {
      return [item.geometry.radii[0], item.geometry.radii[1], item.geometry.radii[2]];
    }

    // From SPICE PCK kernel — try to get triaxial radii.
    // Use bodn2c first (fast name→ID lookup) to avoid expensive bodvrd failures.
    if (this.spice) {
      let naifId = item.naifId ?? null;
      if (naifId == null && item.name) {
        naifId = this.spice.bodn2c(item.name.toUpperCase());
      }
      if (naifId != null && naifId > 0 && naifId < 1000000) {
        try {
          const r = this.spice.bodvcd(naifId, 'RADII');
          if (r && r.length >= 3 && r[0] > 0) return [r[0], r[1], r[2]];
        } catch { /* not in PCK */ }
      }
    }

    // Fallback: scalar radius from catalog → sphere
    if (item.radii) {
      if (item.radii.length === 1) return [item.radii[0], item.radii[0], item.radii[0]];
      if (item.radii.length >= 3) return [item.radii[0], item.radii[1], item.radii[2]];
    }
    if (item.geometry?.radii) {
      const r = item.geometry.radii;
      if (r.length === 1) return [r[0], r[0], r[0]];
      if (r.length >= 3) return [r[0], r[1], r[2]];
    }
    if (item.geometry?.radius != null) {
      const r = item.geometry.radius;
      return [r, r, r];
    }
    return undefined;
  }

  parseEpochValue(timeValue: string | number): number {
    const et = this.tryParseEpochValue(timeValue);
    if (et === undefined) {
      // 0 is J2000, not a neutral value, so an epoch this could not read moves
      // the body to 2000-01-01 and the scene still renders. Kept as a fallback
      // rather than a throw so one bad epoch does not refuse the whole
      // catalog, but it is no longer silent. The forms that land here are
      // SPICE-legal but not JS-legal (day-of-year `2004-183T12:00:00`), which
      // usually means the catalog is right and no LSK was furnished.
      console.warn(
        `[Cosmolabe] Could not parse epoch ${JSON.stringify(timeValue)} without SPICE. ` +
          `Falling back to J2000 (2000-01-01), which is almost certainly not ` +
          `what this catalog means. Furnish a leapseconds kernel (naif0012.tls) ` +
          `so str2et can read it, or write the epoch as ISO 8601 UTC.`,
      );
      return 0;
    }
    return et;
  }

  /**
   * `parseEpochValue` without the silent zero: returns `undefined` when the
   * string cannot be read at all, so a caller that must not move the clock on a
   * bad value can tell that apart from a legitimate epoch of J2000.
   */
  tryParseEpochValue(timeValue: string | number): number | undefined {
    if (typeof timeValue === 'number') {
      // Numeric epochs come in two conventions in the wild:
      //   - Julian Date (Cosmographia / classical astronomy) — values
      //     around 2.45e6 for the modern era; convert to ET via
      //     (jd − 2451545.0) × 86400.
      //   - Ephemeris Time seconds past J2000 (cosmolabe-native, SPICE
      //     convention) — values around 1e9 for the modern era.
      //
      // The two number ranges don't overlap (JD ≲ 1e7 covers ~30000 BC
      // to ~2025; ET ≳ 1e8 covers ~3 AD onward), so we dispatch on
      // magnitude. Programmatically-built catalogs (e.g. is-timeline-three's
      // OEM-to-composite-arc generator) that already work in ET seconds
      // can pass them straight in instead of pre-converting to JD.
      if (Math.abs(timeValue) >= 5e7) {
        // ET seconds past J2000 — large positive (or negative for
        // pre-J2000 epochs).
        return timeValue;
      }
      return (timeValue - 2451545.0) * 86400;
    }
    return this.parseEpoch(timeValue);
  }

  private parseEpoch(timeStr: string): number | undefined {
    if (this.spice) {
      // Verbatim: the time authority owns the ISO-8601 → SPICE translation
      // (issue #8, @cosmolabe/frames iso-epoch.ts), and it is explicit about
      // reading an instant as UTC. Core used to strip a trailing "Z" here
      // first, which the normalisation makes redundant and which was always
      // the wrong layer for the job — it also swallowed the offset and
      // whitespace forms the authority now resolves.
      try { return this.spice.str2et(timeStr); } catch { /* fall through */ }
    }
    // Not Date.parse: it reads an offset-less date-time as LOCAL time, so a
    // naive catalog epoch used to shift by the machine's timezone offset while
    // the str2et path above read the same string as UTC.
    // Returns undefined rather than 0 on failure, and does NOT warn: 0 is
    // J2000, not a neutral value, and only the caller knows what it does with
    // a failure. `parseEpochValue` falls back to J2000 and says so;
    // `parseViewpoint` leaves the clock alone and says that instead. Emitting
    // one message here would be wrong for one of them.
    const et = etFromCalendarString(timeStr);
    if (isNaN(et)) return undefined;
    return et;
  }

  private parseColor(color: number[] | string): [number, number, number] {
    if (Array.isArray(color)) {
      return [color[0] ?? 1, color[1] ?? 1, color[2] ?? 1];
    }
    if (typeof color === 'string' && color.startsWith('#')) {
      const hex = color.slice(1);
      if (hex.length === 6) {
        return [
          parseInt(hex.slice(0, 2), 16) / 255,
          parseInt(hex.slice(2, 4), 16) / 255,
          parseInt(hex.slice(4, 6), 16) / 255,
        ];
      }
    }
    return [1, 1, 1];
  }

  private parseTrajectoryPlot(spec: TrajectoryPlotSpec | undefined): TrajectoryPlotConfig | undefined {
    if (!spec) return undefined;
    const config: TrajectoryPlotConfig = {};
    if (spec.frame != null) config.frame = spec.frame;
    if (spec.timelineLabel != null) config.timelineLabel = spec.timelineLabel;
    if (spec.sampleInterval != null) {
      const interval = parseValueWithUnit(spec.sampleInterval, 0);
      if (!(interval > 0) || !Number.isFinite(interval)) throw new Error('trajectoryPlot.sampleInterval must be finite and positive');
      config.sampleInterval = interval;
    }
    if (spec.cacheToleranceKm != null) {
      const tolerance = spec.cacheToleranceKm;
      if (!(tolerance > 0) || !Number.isFinite(tolerance)) throw new Error('trajectoryPlot.cacheToleranceKm must be finite and positive');
      config.cacheToleranceKm = tolerance;
    }
    if (spec.cacheMaxDeviationKm != null) {
      const limit = spec.cacheMaxDeviationKm;
      if (!(limit > 0) || !Number.isFinite(limit)) throw new Error('trajectoryPlot.cacheMaxDeviationKm must be finite and positive');
      config.cacheMaxDeviationKm = limit;
    }
    if (spec.duration != null) config.duration = parseValueWithUnit(spec.duration, 0);
    if (spec.lead != null) config.lead = parseValueWithUnit(spec.lead, 0);
    if (spec.fade != null) config.fade = Math.max(0, Math.min(1, spec.fade));
    if (spec.color != null) config.color = spec.color;
    if (spec.opacity != null) config.opacity = Math.max(0, Math.min(1, spec.opacity));
    if (spec.sampleCount != null) config.sampleCount = Math.max(100, Math.min(50000, spec.sampleCount));
    if (spec.visible != null) {
      config.visible = spec.visible === true || spec.visible === 'true';
    }
    return config;
  }

  private parseMass(mass: string | undefined): number | undefined {
    if (!mass) return undefined;
    const match = mass.match(/^([\d.eE+-]+)\s*(\w+)?$/);
    if (!match) return undefined;
    const value = parseFloat(match[1]);
    const unit = match[2]?.toLowerCase();
    switch (unit) {
      case 'kg': return value;
      case 'g': return value * 0.001;
      case 'mearth': return value * 5.972e24;
      default: return value;
    }
  }
}

/**
 * A geometry spec as the renderer reads it, copied. Cosmographia spells a DSK
 * `{ "type": "DSK", "kernel": "..." }`; that becomes `{ type: "Dsk", source }`
 * here, once, including inside a `TimeSwitched` sequence, so an ESA or NAIF
 * Cosmographia configuration loads without edits.
 */
export function normalizeGeometry(spec: GeometrySpec): Record<string, unknown> {
  const out: Record<string, unknown> = { ...spec };
  if (typeof out.type === 'string' && out.type.toUpperCase() === 'DSK') {
    out.type = 'Dsk';
    if (out.source === undefined && typeof out.kernel === 'string') out.source = out.kernel;
  }
  if (out.type === 'TimeSwitched' && Array.isArray(out.sequence)) {
    out.sequence = (out.sequence as unknown[]).map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const e = entry as Record<string, unknown>;
      return e.geometry && typeof e.geometry === 'object'
        ? { ...e, geometry: normalizeGeometry(e.geometry as GeometrySpec) }
        : { ...e };
    });
  }
  return out;
}

/**
 * A catalog's declared product classification for a SPICE trajectory or
 * rotation (#344): what the timeline's data coverage reports as its source.
 * Only what the catalog states; never inferred from file names or dates.
 */
function productClassification(value: unknown, name: string): DataProvenance['classification'] | undefined {
  if (value === undefined) return undefined;
  if (value === 'reconstructed' || value === 'planned' || value === 'synthetic' || value === 'authoritative' || value === 'exploratory') return value;
  throw new Error(`Invalid classification for "${name}": ${String(value)}`);
}
