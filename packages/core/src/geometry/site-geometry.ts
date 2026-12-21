/**
 * Scalars measured from a fixed surface site to a target at one epoch (#217
 * phase 2): geometric elevation (center or limb) and the range metrics the
 * site Event Finder kinds search over.
 *
 * Everything is derived from {@link surfacePointTargetGeometry}, so a search
 * uses exactly the site position, frame, orientation provenance, local up and
 * availability rules of the Point Probe readout.
 */
import type { Universe } from '../Universe.js';
import type { Vec3 } from '../spice-injection.js';
import type { Body } from '../Body.js';
import { bodyFixedToGeodetic, type TerrainDatum } from '../geographic/coordinates.js';
import { geodesicDistanceKm } from '../geographic/geodesy.js';
import { bodySurfaceCoordinates, surfacePositionToBodyFixed } from '../surface-coordinates.js';
import { parseSurfacePointEndpoint, surfacePointEndpoint, type SurfaceDatum, type SurfacePointEndpoint } from './surface-point.js';
import { BUILTIN_FRAMES, bodyFixedFrameName, normalizeFrameKey } from '../frames/FrameRegistry.js';
import { siteFrameProblem, surfacePointTargetGeometry, type SurfaceTargetGeometry, type SurfaceTargetResult } from './surface-target.js';
import type { ScalarValue } from './scalar-search.js';

/** Which part of the target's disc an elevation refers to. */
export type ElevationReference = 'center' | 'upper-limb' | 'lower-limb';

/**
 * Range metric from a site.
 * - `slant-range`: 3D distance from the physical site to the target center.
 * - `ground-track`: reference-surface geodesic distance from the site's foot
 *   point to the target's geodetic (nearest-point) subpoint on the site body's
 *   reference shape — SPICE `SUBPNT` "NEAR POINT/ELLIPSOID". Sphere or oblate
 *   spheroid only.
 */
export type SiteRangeMetric = 'slant-range' | 'ground-track';

const INERTIAL_FRAMES = new Set(BUILTIN_FRAMES.filter(f => f.kind === 'inertial').flatMap(f => [f.name, ...(f.aliases ?? [])]).map(normalizeFrameKey));

/**
 * A surface site from an untrusted value (a shared link, a control-API
 * argument, an event query parameter): the shared surface-point endpoint
 * contract ({@link parseSurfacePointEndpoint}), plus what a site needs — a
 * declared frame that is not one of the built-in inertial frames, a nonzero
 * body-fixed position, and a reference datum whenever a height is given.
 */
export function parseSurfaceSite(value: unknown): { ok: true; site: SurfacePointEndpoint } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: false, error: 'Choose a surface site (a pinned Point Probe point or coordinates).' };
  const parsed = parseSurfacePointEndpoint(value);
  if (!parsed.ok) return { ok: false, error: `Invalid surface site: ${parsed.error}` };
  const p = parsed.endpoint.point;
  if (!p.frame) return { ok: false, error: 'Invalid surface site: it has no declared body-fixed frame.' };
  if (INERTIAL_FRAMES.has(normalizeFrameKey(p.frame))) return { ok: false, error: `Invalid surface site: ${p.frame} is an inertial frame, not ${p.bodyName}'s body-fixed frame.` };
  if (Math.hypot(...p.bodyFixedPositionKm) === 0) return { ok: false, error: 'Invalid surface site: it has no body-fixed position.' };
  return { ok: true, site: parsed.endpoint };
}

/** Why a value is not a usable surface site, or undefined when it is. See {@link parseSurfaceSite}. */
export function validateSurfaceSite(value: unknown): string | undefined {
  const parsed = parseSurfaceSite(value);
  return parsed.ok ? undefined : parsed.error;
}

/**
 * A site from precise coordinates on a body's reference shape, through the
 * same coordinate contract as coordinate entry (#176): geodetic latitude on a
 * sphere or spheroid, planetocentric on a triaxial shape; longitude degrees
 * east; height above the reference shape. Null when the body has no physical
 * reference shape.
 */
export function surfaceSiteFromCoordinates(body: Pick<Body, 'name' | 'radii' | 'classification' | 'rotation'>, latDeg: number, lonDeg: number, heightKm = 0, label?: string): SurfacePointEndpoint | null {
  const coordinates = bodySurfaceCoordinates(body);
  if (!coordinates || ![latDeg, lonDeg, heightKm].every(Number.isFinite) || Math.abs(latDeg) > 90) return null;
  const p = surfacePositionToBodyFixed({ latDeg, lonDeg, heightKm }, coordinates);
  const datum: SurfaceDatum = { ...coordinates.datum, origin: 'body-shape' };
  const frame = body.rotation?.bodyFixedFrame ?? bodyFixedFrameName(body.name);
  return surfacePointEndpoint({
    placement: 'semantic', bodyName: body.name, frame, bodyFixedPositionKm: [p.xKm, p.yKm, p.zKm], source: 'ellipsoid',
    latDeg, lonDeg, latitudeKind: coordinates.latitudeType, hit: { heightKm, datum },
  }, label);
}

/** The geometric elevation (deg) of the target's center or limb from the site. */
export function siteElevation(g: SurfaceTargetGeometry, reference: ElevationReference): ScalarValue {
  if (reference === 'center') return g.elevationDeg;
  if (g.angularRadiusDeg === undefined) return { unavailable: `${g.targetName} has no radii, so its limb is undefined.` };
  return reference === 'upper-limb' ? g.elevationDeg + g.angularRadiusDeg : g.elevationDeg - g.angularRadiusDeg;
}

function siteDatum(site: SurfacePointEndpoint): SurfaceDatum | null {
  return site.point.hit?.datum ?? null;
}

/** Why a site's ground-track distance cannot be defined, or undefined when it can. */
export function groundTrackUnsupported(site: SurfacePointEndpoint): string | undefined {
  const datum = siteDatum(site);
  if (!datum) return 'The site has no reference shape (e.g. a DSK plate surface), so ground-track distance is undefined.';
  const shape = datum.referenceShape;
  if (shape.kind === 'ellipsoid' && shape.radiiKm[0] !== shape.radiiKm[1]) return 'Ground-track distance is supported on a sphere or oblate spheroid; this reference shape is triaxial.';
  return undefined;
}

/** Target position relative to the site body's center, body-fixed. */
function targetBodyFixed(site: SurfacePointEndpoint, g: SurfaceTargetGeometry): Vec3 {
  const p = site.point.bodyFixedPositionKm;
  return [p[0] + g.siteToTargetBodyFixedKm[0], p[1] + g.siteToTargetBodyFixedKm[1], p[2] + g.siteToTargetBodyFixedKm[2]];
}

/** Reference-surface geodesic from the site's foot point to the target's subpoint, km. */
export function groundTrackDistanceKm(site: SurfacePointEndpoint, g: SurfaceTargetGeometry): ScalarValue {
  const unsupported = groundTrackUnsupported(site);
  if (unsupported) return { unavailable: unsupported };
  const datum = siteDatum(site)! as TerrainDatum;
  const p = site.point.bodyFixedPositionKm;
  const t = targetBodyFixed(site, g);
  if (Math.hypot(...t) === 0) return { unavailable: 'The target is at the body center; its subpoint is undefined.' };
  const from = bodyFixedToGeodetic({ xKm: p[0], yKm: p[1], zKm: p[2] }, datum);
  const to = bodyFixedToGeodetic({ xKm: t[0], yKm: t[1], zKm: t[2] }, datum);
  // Vincenty's inverse does not converge near the antipode, and its fallback
  // there is a different (mean-sphere) quantity: refuse rather than substitute.
  const cosAngle = (p[0] * t[0] + p[1] * t[1] + p[2] * t[2]) / (Math.hypot(...p) * Math.hypot(...t));
  if (cosAngle < Math.cos(179.5 * Math.PI / 180) && datum.referenceShape.kind === 'ellipsoid') {
    return { unavailable: 'The subpoint is within 0.5° of the antipode, where the ellipsoidal geodesic is not resolved.' };
  }
  return geodesicDistanceKm(from, to, datum);
}

/** Target height above the site body's reference shape (geodetic), km. */
export function targetHeightKm(site: SurfacePointEndpoint, g: SurfaceTargetGeometry): number | undefined {
  if (groundTrackUnsupported(site)) return undefined;
  const t = targetBodyFixed(site, g);
  return bodyFixedToGeodetic({ xKm: t[0], yKm: t[1], zKm: t[2] }, siteDatum(site)! as TerrainDatum).heightKm;
}

export function siteRange(site: SurfacePointEndpoint, g: SurfaceTargetGeometry, metric: SiteRangeMetric): ScalarValue {
  return metric === 'slant-range' ? g.rangeKm : groundTrackDistanceKm(site, g);
}

/**
 * What the site kinds need from the host: the Point Probe geometry at one
 * epoch, and optionally at many epochs at once. A scene host answers from its
 * Universe; a streamed catalog's host answers from the kernel manifest's own
 * working sets in a worker ({@link sampledSiteAnalysis}), so results never
 * depend on what playback happens to have resident.
 */
export interface SiteAnalysisHost {
  geometry(site: SurfacePointEndpoint, target: string, et: number): SurfaceTargetResult | Promise<SurfaceTargetResult>;
  /** The same geometry at many epochs, in order (one worker round trip). */
  geometries?(site: SurfacePointEndpoint, target: string, ets: readonly number[]): Promise<readonly SurfaceTargetResult[]>;
  /**
   * A reason the site cannot be placed on its body over `window` (its frame
   * does not turn with the body), or undefined. Coverage gaps are not reasons.
   */
  checkSiteFrame?(site: SurfacePointEndpoint, window: { start: number; end: number }): Promise<string | undefined>;
  /** Set by the host per search. */
  signal?: { readonly aborted: boolean };
  onProgress?: (fraction: number) => void;
}

/** A host evaluating against a scene's {@link Universe}. */
export function universeSiteAnalysis(universe: Universe): SiteAnalysisHost {
  return {
    geometry: (site, target, et) => surfacePointTargetGeometry(universe, site, target, et),
    checkSiteFrame: async (site, window) => siteFrameProblem(universe, site, window),
  };
}

/** A scalar function of ET from the site geometry, carrying unavailability through. */
export function siteScalar(host: SiteAnalysisHost, site: SurfacePointEndpoint, target: string, pick: (g: SurfaceTargetGeometry) => ScalarValue): (et: number) => ScalarValue | Promise<ScalarValue> {
  const of = (g: SurfaceTargetResult): ScalarValue => g.available ? pick(g) : { unavailable: g.message };
  return et => {
    const g = host.geometry(site, target, et);
    return g instanceof Promise ? g.then(of) : of(g);
  };
}

/** The same scalar at many epochs, when the host can batch them. */
export function siteScalarBatch(host: SiteAnalysisHost, site: SurfacePointEndpoint, target: string, pick: (g: SurfaceTargetGeometry) => ScalarValue): ((ets: readonly number[]) => Promise<ScalarValue[]>) | undefined {
  if (!host.geometries) return undefined;
  return async ets => (await host.geometries!(site, target, ets)).map(g => g.available ? pick(g) : { unavailable: g.message });
}
