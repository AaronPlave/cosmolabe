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
import { surfacePointEndpoint, type SurfaceDatum, type SurfacePointEndpoint } from './surface-point.js';
import { bodyFixedFrameName } from '../frames/FrameRegistry.js';
import { surfacePointTargetGeometry, type SurfaceTargetGeometry, type SurfaceTargetResult } from './surface-target.js';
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

/** A site check for an event query parameter: a portable surface-point endpoint. */
export function validateSurfaceSite(value: unknown): string | undefined {
  const v = value as Partial<SurfacePointEndpoint> | undefined;
  if (!v || typeof v !== 'object' || v.kind !== 'surface-point' || v.version !== 1 || !v.point) return 'Choose a surface site (a pinned Point Probe point or coordinates).';
  const p = v.point;
  if (typeof p.bodyName !== 'string' || !p.bodyName) return 'The surface site has no body.';
  if (!Array.isArray(p.bodyFixedPositionKm) || p.bodyFixedPositionKm.length !== 3 || !p.bodyFixedPositionKm.every(Number.isFinite) || Math.hypot(...p.bodyFixedPositionKm) === 0)
    return 'The surface site has no body-fixed position.';
  if (!Number.isFinite(p.latDeg) || !Number.isFinite(p.lonDeg)) return 'The surface site has no latitude/longitude.';
  return undefined;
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

/** What the site kinds need from the host: the Point Probe geometry at one epoch. */
export interface SiteAnalysisHost {
  geometry(site: SurfacePointEndpoint, target: string, et: number): SurfaceTargetResult;
  /** Set by the host per search. */
  signal?: { readonly aborted: boolean };
  onProgress?: (fraction: number) => void;
}

/** A host evaluating against a scene's {@link Universe}. */
export function universeSiteAnalysis(universe: Universe): SiteAnalysisHost {
  return { geometry: (site, target, et) => surfacePointTargetGeometry(universe, site, target, et) };
}

/** A scalar function of ET from the site geometry, carrying unavailability through. */
export function siteScalar(host: SiteAnalysisHost, site: SurfacePointEndpoint, target: string, pick: (g: SurfaceTargetGeometry) => ScalarValue): (et: number) => ScalarValue {
  return et => {
    const g = host.geometry(site, target, et);
    return g.available ? pick(g) : { unavailable: g.message };
  };
}
