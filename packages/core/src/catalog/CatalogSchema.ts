/**
 * Which keys each kind of catalog node may carry, and a check that reports
 * any other key.
 *
 * A catalog key the loader does not read is not an error to JSON, so before
 * this check it was silently dropped and the scene still rendered, just
 * without what the key asked for. A rotation written with `axes` instead of
 * `sequence` loaded with no attitude at all; a viewpoint `time` the loader did
 * not read left the clock decades away from the flyby the viewpoint was named
 * for. Each one looked like a plausible scene.
 *
 * The tables below list what the code actually reads, per node type: the
 * loader's fields, and the geometry fields the renderers read from
 * `Body.geometryData`. Any other key is reported at the node that owns it,
 * with the nearest valid key, or the node it belongs in when it is valid
 * somewhere nearby (`visible` inside `trajectory` belongs in `trajectoryPlot`).
 *
 * A node whose `type` this module does not know (a custom trajectory or
 * rotation factory, a plugin geometry) is not checked field by field, since
 * its fields belong to code this module cannot see. An unknown trajectory or
 * rotation `type` is itself reported unless a custom factory handles it,
 * because the loader turns one into a body fixed at its parent's origin, or
 * into no rotation at all.
 */

/** One unknown key or type, at the node that owns it. */
export interface CatalogDiagnostic {
  /** JSON path to the offending key, e.g. `$.items[2].rotationModel.axes`. */
  path: string;
  /** What the owning node is, e.g. `FixedEuler rotationModel of "Cassini"`. */
  node: string;
  /** The key (or, for an unknown `type`, the type value) that was not recognized. */
  key: string;
  /** The valid key or type it most likely meant, when one is close. */
  suggestion?: string;
  /** A ready-to-print sentence naming all of the above. */
  message: string;
}

export interface CatalogValidationOptions {
  /** Trajectory `type`s a custom factory handles; their fields are not checked. */
  trajectoryTypes?: readonly string[];
  /** Rotation `type`s a custom factory handles; their fields are not checked. */
  rotationTypes?: readonly string[];
  /** Geometry `type`s a renderer plugin draws. Their fields are never checked,
   *  and naming one here also stops it being reported as a misspelling of a
   *  built-in type (a plugin's `"Globes"` next to the built-in `"Globe"`). */
  geometryTypes?: readonly string[];
}

import { VIEWPOINT_FIELDS, VIEW_DIRECTION_FIELDS } from '../viewpoint.js';

type KeySet = ReadonlySet<string>;
const keys = (...k: string[]): KeySet => new Set(k);

// ── Catalog and item level ──────────────────────────────────────────────────

const CATALOG_KEYS = keys(
  'name', 'version', 'require', 'items', 'spiceKernels', 'spkImport', 'displayNote',
  'activities', 'missionExtent', 'defaultTime', 'defaultViewpoint', 'defaultGeographicNames', 'observationArchives', 'frames', 'geographicLayers', 'geographicCoordinates', 'surfaceRasters',
  // Experimental (#440): read by the viewer's loader, which streams the
  // listed kernels by epoch instead of furnishing them all up front.
  'kernelStreaming',
  // Free text for whoever reads the file; no code interprets it.
  'description',
);

const ITEM_KEYS = keys(
  'description', 'visible',
  'name', 'type', 'class', 'center', 'attached', 'trajectoryFrame', 'trajectory', 'trajectoryPlot',
  'rotationModel', 'bodyFrame', 'geometry', 'label', 'naifId', 'mass', 'radii', 'surfaceTrajectory',
  'startTime', 'endTime', 'items', 'arcs', 'spiceKernels', 'trajectoryOverview',
);

/** From the viewpoint parser itself (viewpoint.ts), so the two cannot drift. */
const VIEWPOINT_KEYS = keys(...VIEWPOINT_FIELDS);

/** Item types the loader skips without building a body: their content is
 *  overlay metadata it never reads, so it is not checked either. */
const SKIPPED_ITEM_TYPES = new Set(['Visualizer', 'FeatureLabels']);

const ARC_KEYS = keys(
  'description', 'center', 'trajectoryFrame', 'trajectory', 'rotationModel', 'trajectoryPlot',
  'startTime', 'endTime', 'showLine', 'numKeySamples',
);

const TRAJECTORY_PLOT_KEYS = keys(
  'duration', 'lead', 'fade', 'color', 'opacity', 'visible', 'sampleCount',
  'frame', 'sampleInterval', 'cacheToleranceKm', 'cacheMaxDeviationKm', 'timelineLabel',
);

const LABEL_KEYS = keys('color', 'visible');

const WAYPOINT_KEYS = keys('t', 'lat', 'latitude', 'lon', 'longitude', 'alt', 'altitude');

const FRAME_SPEC_KEYS = keys('name', 'base', 'quaternion', 'matrix');

const SPK_IMPORT_KEYS = keys('kernel', 'center', 'naifIdRange', 'defaults', 'nameTemplate');

const STRUCTURED_FRAME_KEYS = keys('type', 'body');

/** The object form of a `spiceKernels` entry (a bare string is the other). */
const KERNEL_REF_KEYS = keys('url', 'size', 'label');

/** Inline records: `InterpolatedStates.samples[]` and `Interpolated.records[]`. */
const STATE_RECORD_KEYS = keys('et', 'position', 'velocity');
const ORIENTATION_RECORD_KEYS = keys('et', 'q');

// ── Trajectories ────────────────────────────────────────────────────────────

/** `distanceUnits` scales FixedPoint, Keplerian and FixedSpherical positions,
 *  and is harmless anywhere else, so every trajectory may carry it. */
const TRAJECTORY_COMMON = ['type', 'distanceUnits'];

const TRAJECTORY_KEYS: Record<string, KeySet> = {
  FixedPoint: keys(...TRAJECTORY_COMMON, 'position'),
  FixedSpherical: keys(...TRAJECTORY_COMMON, 'latitude', 'longitude', 'radius'),
  Keplerian: keys(
    ...TRAJECTORY_COMMON, 'semiMajorAxis', 'eccentricity', 'inclination', 'ascendingNode',
    'argOfPeriapsis', 'argumentOfPeriapsis', 'meanAnomaly', 'epoch', 'period',
  ),
  Builtin: keys(...TRAJECTORY_COMMON, 'name'),
  Spice: keys(...TRAJECTORY_COMMON, 'target', 'center', 'classification'),
  InterpolatedStates: keys(...TRAJECTORY_COMMON, 'source', 'samples'),
  OEM: keys(...TRAJECTORY_COMMON, 'source'),
  ChebyshevPoly: keys(...TRAJECTORY_COMMON, 'source', 'period'),
  TLE: keys(...TRAJECTORY_COMMON, 'line1', 'line2', 'windowDays'),
  LinearCombination: keys(...TRAJECTORY_COMMON, 'trajectories', 'weights', 'period'),
  Composite: keys(...TRAJECTORY_COMMON, 'arcs', 'segments'),
  Waypoints: keys(...TRAJECTORY_COMMON, 'referenceRadius', 'epoch', 'waypoints', 'useAbsoluteAlt'),
  TASS17: keys(...TRAJECTORY_COMMON, 'satellite', 'name'),
  L1: keys(...TRAJECTORY_COMMON, 'satellite', 'name'),
  Gust86: keys(...TRAJECTORY_COMMON, 'satellite', 'name'),
  MarsSat: keys(...TRAJECTORY_COMMON, 'satellite', 'name'),
};

// ── Rotation models ─────────────────────────────────────────────────────────

const ROTATION_KEYS: Record<string, KeySet> = {
  Builtin: keys('type', 'name'),
  Uniform: keys(
    'type', 'period', 'epoch', 'meridianAngle', 'inclination', 'ascendingNode',
    'ascension', 'declination', 'inertialFrame',
  ),
  Fixed: keys('type', 'quaternion', 'inclination', 'ascendingNode', 'meridianAngle', 'inertialFrame', 'bodyFixedFrame'),
  FixedEuler: keys('type', 'sequence', 'angles', 'inertialFrame'),
  Interpolated: keys('type', 'source', 'records', 'inertialFrame'),
  Spice: keys('type', 'bodyFrame', 'inertialFrame', 'fallbackFrame', 'coverage', 'ckId', 'classification'),
  Nadir: keys('type', 'target', 'center', 'inertialFrame'),
  SurfaceUp: keys('type'),
};

// ── Geometry (read by the renderers from Body.geometryData) ─────────────────

/** Keys any geometry may carry: the loader reads `radius`/`radii`; the three
 *  renderer reads `emissive`, `castShadow` and `surfaceLock` on any body; the
 *  Cesium renderer draws any geometry with `lat`/`lon` as a surface point. */
const GEOMETRY_COMMON = [
  'type', 'radius', 'radii', 'emissive', 'castShadow', 'surfaceLock',
  'lat', 'lon', 'alt', 'group', 'surfaceBasemaps',
];

/**
 * Field-checked geometry types. Types that no renderer draws (`Axes`,
 * `KeplerianSwarm`, `ParticleSystem`, `TimeSwitched`, …) are left out, and so
 * are plugin types: every field of the former is equally unread, so naming
 * one of them would be noise, and the latter's fields belong to the plugin.
 */
const GEOMETRY_KEYS: Record<string, KeySet> = {
  Globe: keys(
    ...GEOMETRY_COMMON, 'baseMap', 'normalMap', 'displacementMap', 'displacementScale',
    'displacementBias', 'bumpMap', 'bumpScale', 'atmosphere', 'imagery', 'terrain', 'surfaceTiles', 'surfaceMaterial',
    'textureVariants',
  ),
  Mesh: keys(...GEOMETRY_COMMON, 'source', 'size', 'scale', 'meshRotation', 'meshOffset', 'bumpMapType', 'requireAttitude'),
  Sensor: keys(
    ...GEOMETRY_COMMON, 'target', 'spiceId', 'shape', 'horizontalFov', 'verticalFov', 'range',
    'orientation', 'frustumColor', 'frustumOpacity', 'mounting', 'displayLength', 'spiceFrame',
  ),
  Rings: keys(...GEOMETRY_COMMON, 'innerRadius', 'outerRadius', 'texture'),
  // A position with no physical extent (a ground station, a waypoint), drawn as its glyph.
  Point: keys('type', 'surfaceLock', 'group'),
  // `kernel` is Cosmographia's name for `source`; the loader renames it.
  Dsk: keys(...GEOMETRY_COMMON, 'source', 'kernel', 'color', 'baseMap', 'baseMapDetails', 'solarShadows', 'deferLoad', 'visualProxy', 'refinement', 'surfaceMethod'),
  // `color` is the fallback colour of Dsk entries.
  TimeSwitched: keys(...GEOMETRY_COMMON, 'sequence', 'color', 'requireAttitude'),
};

/** A `TimeSwitched.sequence[]` entry, and the geometry each entry may hold:
 *  only Mesh and Dsk shapes are drawn per entry, and only these fields of
 *  them (`emissive`, `castShadow` and `scale` are read at the top level). */
const TIME_SWITCHED_ENTRY_KEYS = keys('startTime', 'endTime', 'geometry');
const TIME_SWITCHED_GEOMETRY_KEYS: Record<string, KeySet> = {
  Mesh: keys('type', 'source', 'size', 'meshRotation', 'meshOffset', 'bumpMapType'),
  Dsk: keys('type', 'source', 'kernel', 'color'),
};

/** The loader's own spelling of a geometry type: it accepts Cosmographia's
 *  `"DSK"` in any case as `Dsk`, and nothing else case-insensitively. */
const canonicalGeometryType = (type: string): string => (type.toUpperCase() === 'DSK' ? 'Dsk' : type);

/** Every geometry type a renderer here draws or loads, field-checked or not:
 *  an unknown type near one of these is reported as its misspelling. */
const BUILTIN_GEOMETRY_TYPES: readonly string[] = [
  'Globe', 'Mesh', 'Sensor', 'Rings', 'Dsk', 'TimeSwitched', 'Point',
  'Axes', 'KeplerianSwarm', 'ParticleSystem', 'Ellipsoid',
];

/** A nested object's allowed keys, and its own nested objects. An array value
 *  is checked element by element; a string or boolean value is not checked. */
interface NestedSpec {
  keys: KeySet;
  children?: Record<string, NestedSpec>;
}

const IMAGERY: NestedSpec = {
  keys: keys(
    'id', 'name', 'type', 'url', 'levels', 'dimension', 'projection', 'layer', 'tileMatrixSet',
    'crs', 'format', 'styles', 'version', 'transparent',
    'bounds', 'minZoom', 'endCaps', 'opacity', 'color', 'time', 'interpolation',
    'attribution', 'description', 'resolutionMeters', 'visible', 'temporal', 'illumination', 'latitudeConvention',
  ),
  children: {
    temporal: {
      keys: keys('semantics', 'cadence', 'policy', 'date', 'start', 'end', 'latencyDays', 'outOfRange', 'illumination'),
    },
  },
};

const SURFACE_LOCK: NestedSpec = { keys: keys('mode') };
const TEXTURE_VARIANT: NestedSpec = { keys: keys('source', 'width', 'height') };

const GEOMETRY_NESTED: Record<string, Record<string, NestedSpec>> = {
  Globe: {
    baseMap: { keys: keys('type', 'template', 'topLayer') },
    // Lower-resolution copies of the maps, for devices with a texture budget (#88).
    textureVariants: {
      keys: keys('baseMap', 'normalMap', 'displacementMap', 'bumpMap'),
      children: {
        baseMap: TEXTURE_VARIANT,
        normalMap: TEXTURE_VARIANT,
        displacementMap: TEXTURE_VARIANT,
        bumpMap: TEXTURE_VARIANT,
      },
    },
    atmosphere: {
      keys: keys(
        'mieCoeff', 'mieScaleHeight', 'rayleighCoeff', 'heightKm', 'rayleighScaleHeightKm',
        'mieExtinctionCoeff', 'groundAlbedo', 'miePhaseAsymmetry', 'absorptionCoeff',
        'planetCapBias', 'absorptionProfile',
      ),
      children: {
        absorptionProfile: { keys: keys('type', 'peakKm', 'halfWidthKm', 'scaleHeightKm') },
      },
    },
    terrain: {
      keys: keys(
        'type', 'url', 'cesiumIonAssetId', 'cesiumIonToken', 'imagery', 'errorTarget',
        'maxCacheBytes', 'normalMapUrl', 'normalMapStrength', 'preloadAtPixels', 'showAtPixels',
        'referenceRadiusOffsetKm', 'samplerMaxTiles', 'skirtLength', 'skirtScale',
        'fadeDurationMs', 'overlayResolution', 'datum', 'sourceMetadata', 'drawCulling', 'cubeSphere', 'frame', 'bodyId',
        'illumination', 'solarShadows', 'orbitalSolarShadows', 'surfaceMaterial',
      ),
      children: {
        solarShadows: { keys: keys('levels', 'budgetMs', 'biasKm', 'maxAltitudeKm', 'quality', 'unknownReliefKm'), children: { levels: { keys: keys('halfKm', 'size') } } },
        orbitalSolarShadows: { keys: keys('halfKm', 'size', 'maxAltitudeKm') },
        imagery: IMAGERY,
        cubeSphere: {
          keys: keys(
            'cpuGrids', 'residentLevel', 'maxDetailTiles', 'imagery', 'skirts', 'nearSurface',
            // Spread into the CPU grid source's options (CubeSphereGrids.ts).
            'maxConcurrentRequests', 'retryFailedMs', 'retryBaseMs',
          ),
          children: {
            nearSurface: { keys: keys('radiusM', 'maxErrorM', 'altitudeM') },
            // A cube-face imagery config (CubeImageryLayer), not a layer like the others.
            imagery: {
              keys: keys(
                'maxScreenTexelError', 'maxTextureBytes', 'maxConcurrentRequests',
                'residentLevel', 'maxBlocksPerTile', 'retryFailedMs', 'maxLevel',
              ),
            },
          },
        },
        datum: { keys: keys('verticalDatum', 'heightConvention') },
        sourceMetadata: { keys: keys('id', 'kind', 'url', 'uncertaintyKm', 'version') },
      },
    },
    imagery: IMAGERY,
    surfaceTiles: {
      keys: keys('name', 'url', 'sourceVersion', 'registration', 'coverage',
        'physicalQueryPolicy', 'overlapPolicy', 'priority', 'errorTarget', 'maxCacheBytes'),
      children: {
        registration: { keys: keys('version', 'bodyFixedFrame', 'bodyFixedKmFromLocalMeters', 'status', 'provenance', 'uncertaintyKm') },
        coverage: { keys: keys('min', 'max') },
      },
    },
    surfaceLock: SURFACE_LOCK,
  },
  Mesh: { surfaceLock: SURFACE_LOCK },
  // Read by SensorFrustum's parseSensorMounting.
  Sensor: { surfaceLock: SURFACE_LOCK, mounting: { keys: keys('boresight', 'up') } },
  Rings: { surfaceLock: SURFACE_LOCK },
  Point: { surfaceLock: SURFACE_LOCK },
};

// ── Geographic layers (core/geographic) ─────────────────────────────────────

const GEOGRAPHIC_COORDINATES: NestedSpec = {
  keys: keys('latitude', 'longitudeDirection', 'longitudeDomain', 'referenceShape', 'height', 'frame'),
  children: {
    referenceShape: { keys: keys('kind', 'radiusKm', 'radiiKm') },
    height: { keys: keys('unit', 'datum', 'convention') },
  },
};

const SURFACE_RASTER: NestedSpec = {
  keys: keys('id', 'name', 'body', 'source', 'description', 'quantity', 'unit', 'opacity', 'colorScale', 'observation'),
  children: { colorScale: { keys: keys('value', 'color') }, observation: { keys: keys('latDeg', 'lonDeg') } },
};

/** `geographicLayers[]` entries. `provenance` is free-form by design and is
 *  not checked. */
const GEOGRAPHIC_LAYER: NestedSpec = {
  keys: keys('id', 'name', 'body', 'source', 'coordinates', 'display', 'provenance', 'loadOnDemand'),
  children: {
    coordinates: GEOGRAPHIC_COORDINATES,
    display: { keys: keys('visible', 'color', 'opacity', 'fillOpacity') },
  },
};

// ── Known wrong names ───────────────────────────────────────────────────────

/**
 * Names that have been written in good faith and silently dropped, mapped to
 * what the loader reads. Edit distance cannot find most of these (`axes` is
 * nowhere near `sequence`), so they are named outright. Keyed by node kind:
 * `trajectory:<type>`, `rotation:<type>`, `item`, `viewpoint`, `arc`, or `*`.
 */
const KNOWN_ALIASES: Record<string, Record<string, Fix>> = {
  'trajectory:Keplerian': {
    longitudeOfAscendingNode: { key: 'ascendingNode' },
    raan: { key: 'ascendingNode' },
    argumentOfPerihelion: { key: 'argumentOfPeriapsis' },
  },
  'trajectory:Spice': {
    frame: { key: 'trajectoryFrame', where: 'on the item' },
  },
  'trajectory:Composite': {
    startEt: { key: 'startTime', where: 'on each arc' },
    endEt: { key: 'endTime', where: 'on each arc' },
    startTime: { key: 'startTime', where: 'on each arc' },
    endTime: { key: 'endTime', where: 'on each arc' },
  },
  'trajectory:LinearCombination': {
    terms: { key: 'trajectories', note: 'with a parallel "weights" array' },
  },
  'trajectory:ChebyshevPoly': {
    coefficients: { key: 'source', note: 'coefficients are read from a .cheb file' },
    interval: { key: 'source', note: 'coefficients are read from a .cheb file' },
  },
  'rotation:FixedEuler': {
    axes: { key: 'sequence' },
  },
  'rotation:Interpolated': {
    samples: { key: 'records', note: 'or "source", a .q file' },
  },
  'rotation:Spice': {
    frame: { key: 'bodyFrame' },
  },
  arc: {
    startEt: { key: 'startTime' },
    endEt: { key: 'endTime' },
  },
};

/** What to write instead: a key, optionally in another node, with a note. */
interface Fix {
  key: string;
  where?: string;
  note?: string;
}

const describeFix = (fix: Fix): string =>
  `Did you mean "${fix.key}"${fix.where ? ` ${fix.where}` : ''}?${fix.note ? ` (${fix.note})` : ''}`;

// ── The check ───────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** `table[key]` for the table's own entries only. A catalog `type` is
 *  arbitrary text, and a plain lookup of `"constructor"` or `"__proto__"`
 *  finds Object.prototype's instead of nothing. */
const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

/**
 * Report every key in `json` that no node of its kind accepts. Returns the
 * diagnostics rather than printing them, so a caller can decide; the loader
 * prints each once.
 */
export function validateCatalog(json: unknown, options: CatalogValidationOptions = {}): CatalogDiagnostic[] {
  const out: CatalogDiagnostic[] = [];
  if (!isObject(json)) return out;
  const customTrajectories = new Set(options.trajectoryTypes ?? []);
  const customRotations = new Set(options.rotationTypes ?? []);
  const customGeometries = new Set(options.geometryTypes ?? []);

  const report = (path: string, node: string, key: string, fix: Fix | undefined) => {
    out.push({
      path: `${path}.${key}`,
      node,
      key,
      suggestion: fix?.key,
      message: `unknown key "${key}" on ${node} (${path}) is not read and has no effect.` +
        (fix ? ` ${describeFix(fix)}` : ''),
    });
  };

  /** Check `obj`'s own keys against `allowed`, suggesting a fix for each miss.
   *  `siblings` are the nodes a misplaced key most likely belongs in. */
  const checkKeys = (
    obj: Json,
    allowed: KeySet,
    path: string,
    node: string,
    aliasKind: string,
    siblings: Array<[string, KeySet]> = [],
  ) => {
    for (const key of Object.keys(obj)) {
      if (allowed.has(key)) continue;
      report(path, node, key, suggest(key, allowed, aliasKind, siblings));
    }
  };

  /**
   * A `type` that is missing or not a string. Without one the loader cannot
   * pick a model and falls back silently, so the node's other fields cannot be
   * checked either; this is reported instead. A key a letter or two from
   * `type` (`tyep`) is named as the misspelling.
   */
  const checkTypePresent = (spec: Json, path: string, node: string, consequence: string): string | undefined => {
    if (typeof spec.type === 'string') return spec.type;
    if (spec.type !== undefined) {
      out.push({
        path: `${path}.type`,
        node,
        key: 'type',
        message: `"type" on ${node} (${path}) must be a string, not ${JSON.stringify(spec.type)}; ${consequence}.`,
      });
      return undefined;
    }
    const misspelled = Object.keys(spec).find((k) => nearest(k, ['type']) === 'type');
    out.push({
      path: `${path}.${misspelled ?? 'type'}`,
      node,
      key: misspelled ?? 'type',
      suggestion: misspelled ? 'type' : undefined,
      message: misspelled
        ? `unknown key "${misspelled}" on ${node} (${path}) leaves it with no "type"; ${consequence}. Did you mean "type"?`
        : `${node} (${path}) has no "type"; ${consequence}.`,
    });
    return undefined;
  };

  const checkTrajectory = (spec: unknown, path: string, owner: string) => {
    if (!isObject(spec)) return;
    const type = checkTypePresent(spec, path, `trajectory of ${owner}`, 'the body is fixed at its parent\'s origin');
    if (type === undefined) return;
    if (customTrajectories.has(type)) return;
    const allowed = own(TRAJECTORY_KEYS, type);
    if (!allowed) {
      const near = nearest(type, Object.keys(TRAJECTORY_KEYS));
      out.push({
        path: `${path}.type`,
        node: `trajectory of ${owner}`,
        key: type,
        suggestion: near,
        message:
          `unknown trajectory type "${type}" on ${owner} (${path}); the body is fixed at its parent's origin.` +
          (near ? ` Did you mean "${near}"?` : ` Known types: ${Object.keys(TRAJECTORY_KEYS).join(', ')}.`),
      });
      return;
    }
    const node = `${type} trajectory of ${owner}`;
    checkKeys(spec, allowed, path, node, `trajectory:${type}`, [
      ['trajectoryPlot', TRAJECTORY_PLOT_KEYS],
      ['the item', ITEM_KEYS],
    ]);
    for (const listKey of ['arcs', 'segments'] as const) {
      const arcs = spec[listKey];
      if (Array.isArray(arcs)) arcs.forEach((a, i) => checkArc(a, `${path}.${listKey}[${i}]`, owner, i));
    }
    if (Array.isArray(spec.trajectories)) {
      spec.trajectories.forEach((t, i) => checkTrajectory(t, `${path}.trajectories[${i}]`, owner));
    }
    if (type === 'InterpolatedStates') {
      checkRecords(spec.samples, STATE_RECORD_KEYS, `${path}.samples`, `sample`, owner);
    }
    if (Array.isArray(spec.waypoints)) {
      spec.waypoints.forEach((w, i) => {
        if (isObject(w)) checkKeys(w, WAYPOINT_KEYS, `${path}.waypoints[${i}]`, `waypoint ${i} of ${owner}`, 'waypoint');
      });
    }
  };

  const checkArc = (arc: unknown, path: string, owner: string, index: number) => {
    if (!isObject(arc)) return;
    checkKeys(arc, ARC_KEYS, path, `arc ${index} of ${owner}`, 'arc', [['the item', ITEM_KEYS]]);
    checkTrajectory(arc.trajectory, `${path}.trajectory`, `${owner} (arc ${index})`);
    checkRotation(arc.rotationModel, `${path}.rotationModel`, `${owner} (arc ${index})`);
    if (isObject(arc.trajectoryPlot)) {
      checkKeys(arc.trajectoryPlot, TRAJECTORY_PLOT_KEYS, `${path}.trajectoryPlot`, `trajectoryPlot of ${owner} (arc ${index})`, 'trajectoryPlot');
    }
    checkFrameRef(arc.trajectoryFrame, `${path}.trajectoryFrame`, `${owner} (arc ${index})`);
  };

  const checkFrameRef = (frame: unknown, path: string, owner: string) => {
    if (isObject(frame)) checkKeys(frame, STRUCTURED_FRAME_KEYS, path, `trajectoryFrame of ${owner}`, 'frame');
  };

  const checkRotation = (spec: unknown, path: string, owner: string) => {
    if (!isObject(spec)) return;
    const type = checkTypePresent(spec, path, `rotationModel of ${owner}`, 'the body has no orientation');
    if (type === undefined) return;
    if (customRotations.has(type)) return;
    const allowed = own(ROTATION_KEYS, type);
    if (!allowed) {
      const near = nearest(type, Object.keys(ROTATION_KEYS));
      out.push({
        path: `${path}.type`,
        node: `rotationModel of ${owner}`,
        key: type,
        suggestion: near,
        message:
          `unknown rotationModel type "${type}" on ${owner} (${path}); the body has no orientation.` +
          (near ? ` Did you mean "${near}"?` : ` Known types: ${Object.keys(ROTATION_KEYS).join(', ')}.`),
      });
      return;
    }
    checkKeys(spec, allowed, path, `${type} rotationModel of ${owner}`, `rotation:${type}`, [['the item', ITEM_KEYS]]);
    if (type === 'Interpolated') {
      checkRecords(spec.records, ORIENTATION_RECORD_KEYS, `${path}.records`, 'record', owner);
    }
  };

  /** Inline records can run to thousands; one typo is usually repeated in
   *  every one, so a key is reported at its first record only. */
  const checkRecords = (records: unknown, allowed: KeySet, path: string, what: string, owner: string) => {
    if (!Array.isArray(records)) return;
    const seen = new Set<string>();
    records.forEach((r, i) => {
      if (!isObject(r)) return;
      for (const key of Object.keys(r)) {
        if (allowed.has(key) || seen.has(key)) continue;
        seen.add(key);
        report(`${path}[${i}]`, `${what} ${i} of ${owner}`, key, suggest(key, allowed, what, []));
      }
    });
  };

  const checkKernelRefs = (refs: unknown, path: string, owner: string) => {
    if (!Array.isArray(refs)) return;
    refs.forEach((r, i) => {
      if (isObject(r)) checkKeys(r, KERNEL_REF_KEYS, `${path}[${i}]`, `spiceKernels[${i}] of ${owner}`, 'spiceKernels');
    });
  };

  /** A viewpoint's `from`, or `up` in its object form, checked by `kind`. A
   *  missing or unknown kind is the viewpoint parser's to report. */
  const checkDirection = (dir: unknown, path: string, owner: string) => {
    if (!isObject(dir) || typeof dir.kind !== 'string') return;
    const fields = own(VIEW_DIRECTION_FIELDS, dir.kind);
    if (fields) checkKeys(dir, keys(...fields), path, `${dir.kind} direction of ${owner}`, 'direction');
  };

  const checkGeometry = (spec: unknown, path: string, owner: string) => {
    if (!isObject(spec)) return;
    const authored = checkTypePresent(spec, path, `geometry of ${owner}`, 'no renderer draws it, so the body gets a placeholder');
    if (authored === undefined || customGeometries.has(authored)) return;
    const type = canonicalGeometryType(authored);
    const allowed = own(GEOMETRY_KEYS, type);
    if (!allowed) {
      // An unknown geometry type may be a plugin's, whose fields are not ours
      // to judge. One a letter or two from a built-in type is far more likely
      // a typo, and renders as a placeholder sphere, so that much is said.
      if (BUILTIN_GEOMETRY_TYPES.includes(type)) return;
      const near = nearest(type, BUILTIN_GEOMETRY_TYPES);
      if (near) {
        out.push({
          path: `${path}.type`,
          node: `geometry of ${owner}`,
          key: type,
          suggestion: near,
          message:
            `unknown geometry type "${type}" on ${owner} (${path}); no renderer draws it, so the body ` +
            `gets a placeholder. Did you mean "${near}"? (If a renderer plugin draws "${type}", pass it ` +
            `in the loader's geometryTypes option.)`,
        });
      }
      return;
    }
    const node = `${type} geometry of ${owner}`;
    checkKeys(spec, allowed, path, node, `geometry:${type}`);
    checkNested(spec, own(GEOMETRY_NESTED, type) ?? {}, path, node, `geometry:${type}`);
    if (type === 'Globe') checkNightImagery(spec, path, node);
    if (type === 'TimeSwitched' && Array.isArray(spec.sequence)) {
      spec.sequence.forEach((entry, i) => {
        if (!isObject(entry)) return;
        const entryPath = `${path}.sequence[${i}]`;
        checkKeys(entry, TIME_SWITCHED_ENTRY_KEYS, entryPath, `sequence[${i}] of ${node}`, 'timeSwitched');
        const g = entry.geometry;
        if (!isObject(g)) return;
        const geometryPath = `${entryPath}.geometry`;
        const entryNode = `geometry of sequence[${i}] of ${node}`;
        const authoredEntryType = checkTypePresent(g, geometryPath, entryNode, 'the entry draws nothing');
        if (authoredEntryType === undefined) return;
        const entryType = canonicalGeometryType(authoredEntryType);
        const allowedHere = own(TIME_SWITCHED_GEOMETRY_KEYS, entryType);
        if (!allowedHere) {
          // Entries are drawn by the TimeSwitched renderer itself, which
          // takes only these types, so any other is reported, typo or not.
          const kinds = Object.keys(TIME_SWITCHED_GEOMETRY_KEYS);
          const near = nearest(authoredEntryType, kinds);
          out.push({
            path: `${geometryPath}.type`,
            node: entryNode,
            key: authoredEntryType,
            suggestion: near,
            message:
              `geometry type "${authoredEntryType}" on ${entryNode} (${geometryPath}) cannot be drawn in a ` +
              `TimeSwitched entry, which takes only ${kinds.join(' or ')}.` + (near ? ` Did you mean "${near}"?` : ''),
          });
          return;
        }
        checkKeys(g, allowedHere, geometryPath, `${entryType} ${entryNode}`, `geometry:${entryType}`);
      });
    }
  };

  /**
   * `illumination: "night"` is emitted light added over the layers beneath it.
   * At the bottom of a stack, or on terrain's own texture, there is nothing
   * beneath, and the renderer refuses the surface; as acquisition lighting
   * (`temporal.illumination`) it means nothing. Reported here so the author
   * sees it before the surface fails to load.
   */
  const checkNightImagery = (globe: Json, path: string, node: string) => {
    const night = (p: string, key: string, message: string) => out.push({ path: `${p}.${key}`, node, key, message });
    const stack = (list: unknown, p: string) => {
      if (!Array.isArray(list)) return;
      if (isObject(list[0]) && list[0].illumination === 'night') {
        night(`${p}[0]`, 'illumination', `"illumination": "night" on the base imagery layer of ${node} (${p}[0]) is refused: emitted light is drawn over the layers beneath it, and a base has none. Put a day base map first and the night layer above it.`);
      }
      list.forEach((layer, i) => {
        if (isObject(layer) && isObject(layer.temporal) && layer.temporal.illumination === 'night') {
          night(`${p}[${i}].temporal`, 'illumination', `"temporal.illumination": "night" on ${node} (${p}[${i}]) is not an acquisition lighting; declare "illumination": "night" on the layer itself.`);
        }
      });
    };
    stack(globe.imagery, `${path}.imagery`);
    if (isObject(globe.terrain)) {
      stack(globe.terrain.imagery, `${path}.terrain.imagery`);
      if (globe.terrain.illumination === 'night') {
        night(`${path}.terrain`, 'illumination', `"illumination": "night" on the terrain of ${node} (${path}.terrain) is refused: emitted light is drawn over a surface, so declare it on an imagery overlay.`);
      }
    }
  };

  const checkNested = (parent: Json, children: Record<string, NestedSpec>, path: string, node: string, kind: string) => {
    for (const [key, nested] of Object.entries(children)) {
      const value = parent[key];
      const visit = (v: unknown, p: string, n: string) => {
        if (!isObject(v)) return;
        checkKeys(v, nested.keys, p, n, `${kind}.${key}`);
        if (nested.children) checkNested(v, nested.children, p, n, `${kind}.${key}`);
      };
      if (Array.isArray(value)) value.forEach((v, i) => visit(v, `${path}.${key}[${i}]`, `${key}[${i}] of ${node}`));
      else visit(value, `${path}.${key}`, `${key} of ${node}`);
    }
  };

  const checkItem = (item: unknown, path: string) => {
    if (!isObject(item)) return;
    const name = typeof item.name === 'string' ? item.name : '(unnamed)';
    const owner = `"${name}"`;
    if (item.type === 'Viewpoint') {
      checkKeys(item, VIEWPOINT_KEYS, path, `viewpoint ${owner}`, 'viewpoint');
      checkDirection(item.from, `${path}.from`, `viewpoint ${owner}`);
      checkDirection(item.up, `${path}.up`, `viewpoint ${owner}`);
      return;
    }
    if (typeof item.type === 'string' && SKIPPED_ITEM_TYPES.has(item.type)) return;
    checkKeys(item, ITEM_KEYS, path, `item ${owner}`, 'item', [['a Viewpoint', VIEWPOINT_KEYS]]);
    checkNested(item, { surfaceTrajectory: {
      keys: keys('frame', 'positionUnits', 'datum', 'purpose', 'terrainRevision'),
      children: { datum: { keys: keys('referenceShape', 'verticalDatum', 'heightConvention'), children: {
        referenceShape: { keys: keys('kind', 'radiusKm', 'radiiKm') },
      } } },
    } }, path, `item ${owner}`, 'item');
    checkTrajectory(item.trajectory, `${path}.trajectory`, owner);
    checkRotation(item.rotationModel, `${path}.rotationModel`, owner);
    checkGeometry(item.geometry, `${path}.geometry`, owner);
    checkFrameRef(item.trajectoryFrame, `${path}.trajectoryFrame`, owner);
    if (isObject(item.trajectoryPlot)) {
      checkKeys(item.trajectoryPlot, TRAJECTORY_PLOT_KEYS, `${path}.trajectoryPlot`, `trajectoryPlot of ${owner}`, 'trajectoryPlot');
    }
    if (isObject(item.label)) {
      checkKeys(item.label, LABEL_KEYS, `${path}.label`, `label of ${owner}`, 'label');
    }
    if (Array.isArray(item.arcs)) item.arcs.forEach((a, i) => checkArc(a, `${path}.arcs[${i}]`, owner, i));
    checkKernelRefs(item.spiceKernels, `${path}.spiceKernels`, owner);
    if (Array.isArray(item.items)) item.items.forEach((c, i) => checkItem(c, `${path}.items[${i}]`));
  };

  checkKeys(json, CATALOG_KEYS, '$', 'the catalog', 'catalog');
  checkKernelRefs(json.spiceKernels, '$.spiceKernels', 'the catalog');
  checkNested(json, { geographicLayers: GEOGRAPHIC_LAYER, geographicCoordinates: GEOGRAPHIC_COORDINATES, surfaceRasters: SURFACE_RASTER }, '$', 'the catalog', 'catalog');
  if (Array.isArray(json.items)) json.items.forEach((item, i) => checkItem(item, `$.items[${i}]`));
  if (Array.isArray(json.frames)) {
    json.frames.forEach((f, i) => {
      if (isObject(f)) checkKeys(f, FRAME_SPEC_KEYS, `$.frames[${i}]`, `declared frame ${i}`, 'frames');
    });
  }
  if (Array.isArray(json.spkImport)) {
    json.spkImport.forEach((s, i) => {
      if (!isObject(s)) return;
      checkKeys(s, SPK_IMPORT_KEYS, `$.spkImport[${i}]`, `spkImport ${i}`, 'spkImport');
      // `defaults` is a partial item, checked as one (a name is supplied per import).
      if (isObject(s.defaults)) checkItem({ name: `spkImport ${i} defaults`, ...s.defaults }, `$.spkImport[${i}].defaults`);
    });
  }
  return out;
}

/** The fix to suggest for `key`: a known alias first, then a near spelling
 *  among the valid keys, then the same key in a node it plausibly belongs in. */
function suggest(key: string, allowed: KeySet, aliasKind: string, siblings: Array<[string, KeySet]>): Fix | undefined {
  const aliases = own(KNOWN_ALIASES, aliasKind);
  const alias = aliases && own(aliases, key);
  if (alias) return alias;
  const near = nearest(key, [...allowed]);
  if (near) return { key: near };
  for (const [where, siblingKeys] of siblings) {
    if (siblingKeys.has(key)) return { key, where: `in ${where}` };
  }
  return undefined;
}

/** The closest candidate by case-insensitive edit distance, if it is close
 *  enough to be the same word misspelled: at most 2 edits, or a third of the
 *  word for longer keys. A case-only difference always qualifies. */
function nearest(word: string, candidates: readonly string[]): string | undefined {
  const w = word.toLowerCase();
  const limit = Math.max(2, Math.floor(word.length / 3));
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const c of candidates) {
    const d = editDistance(w, c.toLowerCase());
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return bestDistance <= limit ? best : undefined;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}
