/**
 * Surface point → target geometry (#217, phase 1).
 *
 * From a fixed physical point on a body, where is another body or spacecraft
 * in the point's local horizon frame at one epoch: geometric elevation of the
 * target's center above the reference tangent plane, azimuth and slant range.
 * The calculation is target-agnostic; the Sun adds a local solar time and hour
 * angle on top of the same result, never a separate code path.
 *
 * Conventions (all explicit in the result):
 * - Observer: the site's stored body-fixed position in its declared frame
 *   (`SurfacePoint.frame`), not the body's center and not the rendered mesh.
 * - Target: the target body's center from the scene's own state (SPICE SPKs
 *   when loaded), evaluated at the same `et` as the site body's center and
 *   orientation. Geometric, no light-time or stellar aberration (SPICE `NONE`).
 * - Local up: the outward normal of the point's declared reference shape at
 *   the foot of the point (ellipsoid normal: planetodetic up; sphere: radial).
 *   A point with no reference shape (a DSK plate surface) uses radial up and
 *   says so. Rendered terrain or mesh normals never define the horizon.
 * - Local frame: east = pole × up, north = up × east (ENU, the #158
 *   convention). At a pole, where pole × up vanishes, east is taken along the
 *   point's longitude meridian (+90° east of it), so "north" points away from
 *   that meridian's antimeridian; the result flags this.
 * - Azimuth: degrees clockwise from local north toward east, [0, 360).
 * - Elevation: of the target's *center* above the local tangent plane. 0° is
 *   the reference horizon, not a visibility test: a finite body's limb can be
 *   above it while its center is below, and terrain is not considered.
 */
import type { Universe } from '../Universe.js';
import type { Vec3 } from '../spice-injection.js';
import type { SurfaceDatum, SurfacePointAnchor, SurfacePointEndpoint } from './surface-point.js';
import type { UnavailableReason } from '../availability.js';
import { FrameRegistry, WORLD_FRAME, bodyFixedFrameName, normalizeFrameKey } from '../frames/FrameRegistry.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { quatToMat3 } from '../frames/mat3.js';

const DEG = 180 / Math.PI;
/** Speed of light, km/s. */
const C_KM_S = 299_792.458;
/** Below this horizontal fraction of the range the azimuth is undefined. */
const AZIMUTH_UNDEFINED = 1e-12;
/** Above this elevation (deg, either sign) the azimuth is flagged unstable. */
const AZIMUTH_UNSTABLE_DEG = 89.99;
/** Within this colatitude (deg) of a pole the point is flagged near-pole. */
const NEAR_POLE_DEG = 0.01;
/** Step (s) used to find the body's sidereal spin sense. */
const ROTATION_SENSE_STEP_S = 60;

/** The site a geometry is computed from: a pinned or saved surface point. */
export type SurfaceTargetSite = Pick<SurfacePointAnchor, 'bodyName' | 'frame' | 'bodyFixedPositionKm' | 'lonDeg'> & {
  hit?: { datum: SurfaceDatum | null };
  altitude?: { datum: SurfaceDatum | null };
};

/** How local up was defined at the site. */
export type LocalUpConvention =
  /** Normal of the declared reference ellipsoid at the point's foot (planetodetic up). */
  | 'ellipsoid-normal'
  /** The declared reference shape is a sphere, so its normal is radial. */
  | 'sphere-radial'
  /** No reference shape is declared (e.g. a DSK plate surface): radial from the body center. */
  | 'radial-no-datum';

/** Where the site body's orientation at `et` came from. */
export interface OrientationSource {
  /** The body-fixed frame the site is stated in. */
  frame: string;
  /**
   * `spice`: SPICE frame kernels (PCK/CK/FK), evaluated directly with no
   * fallback frame. `catalog-model`: the body's catalog rotation model (an
   * IAU-style or custom analytic model the scene declares). `analytic-model`:
   * a built-in analytic approximation used because SPICE could not supply the
   * frame (ITRF from IAU-76/80 theory without an Earth binary PCK).
   * `frame-registry`: a declared non-SPICE frame.
   */
  kind: 'spice' | 'catalog-model' | 'analytic-model' | 'frame-registry';
  /** The model, e.g. `UniformRotation` or `IAU-76/80 Earth orientation`. */
  model?: string;
}

export interface SolarTimeReadout {
  /**
   * Local true solar time in "local hours" (24 per solar day at this body),
   * 12 when the Sun's center is on the local meridian. From planetocentric
   * longitudes, as SPICE ET2LST computes it. The sign follows the body's
   * sidereal spin about its +Z pole, never the instantaneous apparent motion
   * of the Sun: on a prograde body this is exactly ET2LST; on a retrograde
   * one the hour angle is mirrored so local time still runs forward. Apparent
   * solar motion can reverse (Mercury near perihelion) without the
   * convention switching.
   */
  localSolarTimeHours: number;
  /** Sun hour angle, degrees, (-180, 180]: 0 at local noon, positive afternoon. */
  hourAngleDeg: number;
  /** Sidereal spin about the body's +Z axis: `prograde` is counterclockwise seen from +Z. */
  rotationSense: 'prograde' | 'retrograde';
}

export interface SurfaceTargetGeometry {
  available: true;
  et: number;
  bodyName: string;
  targetName: string;
  /** Geometric (`NONE`): no light-time or stellar aberration applied. */
  aberration: 'NONE';
  orientation: OrientationSource;
  up: LocalUpConvention;
  /** Geometric elevation of the target center above the reference tangent plane, degrees. */
  elevationDeg: number;
  /** Degrees clockwise from local north toward east, [0, 360); null when undefined (target at zenith/nadir). */
  azimuthDeg: number | null;
  /** `unstable`: within 0.01° of zenith/nadir, where tiny changes swing the azimuth. */
  azimuth: 'defined' | 'unstable' | 'undefined';
  /** True when east/north at a pole used the point's longitude meridian convention. */
  polarConvention: boolean;
  /** True within 0.01° of a pole: azimuth is very sensitive to the point's location there. */
  nearPole: boolean;
  /** Slant range from the physical site to the target center, km. */
  rangeKm: number;
  /** One-way light time over that range, s (informational; not applied). */
  lightTimeS: number;
  /** Site → target in the site's body-fixed frame, km. */
  siteToTargetBodyFixedKm: Vec3;
  /** Local east, north, up unit vectors in the site's body-fixed frame. */
  enu: { east: Vec3; north: Vec3; up: Vec3 };
  /**
   * Apparent angular radius of the target's mean sphere from the site, deg,
   * when the target has radii. With |elevation| below it, the target's disc
   * straddles the tangent plane even though its center is above or below.
   */
  angularRadiusDeg?: number;
  /** True when the target is not a sphere, so the mean-radius disc is an approximation. */
  angularRadiusApproximate?: boolean;
  /** Center below / above but disc crossing the reference tangent plane. */
  discStraddlesHorizon?: boolean;
  /** Only for the Sun as target; a reason string when it cannot be defined. */
  solar?: SolarTimeReadout | { unavailable: string };
}

export interface SurfaceTargetUnavailable {
  available: false;
  et: number;
  bodyName: string;
  targetName: string;
  reason: UnavailableReason | 'coincident' | 'no-orientation' | 'undefined-up';
  message: string;
}

export type SurfaceTargetResult = SurfaceTargetGeometry | SurfaceTargetUnavailable;

function siteOf(site: SurfaceTargetSite | SurfacePointEndpoint): SurfaceTargetSite {
  return 'kind' in site && site.kind === 'surface-point' ? site.point : site as SurfaceTargetSite;
}

/**
 * The geometry of `targetName` seen from a fixed surface point at `et`.
 * Never falls back to the body center, a held state or a display transform:
 * anything it cannot evaluate is reported as unavailable with the reason.
 */
export function surfacePointTargetGeometry(universe: Universe, input: SurfaceTargetSite | SurfacePointEndpoint, targetName: string, et: number): SurfaceTargetResult {
  const site = siteOf(input);
  const bodyName = site.bodyName;
  const fail = (reason: SurfaceTargetUnavailable['reason'], message: string): SurfaceTargetUnavailable =>
    ({ available: false, et, bodyName, targetName, reason, message });

  const body = universe.getBody(bodyName);
  if (!body) return fail('unbound', `No body named ${bodyName}.`);
  const target = universe.getBody(targetName);
  if (!target) return fail('unbound', `No body named ${targetName}.`);
  const position = site.bodyFixedPositionKm;
  if (!position.every(Number.isFinite) || Math.hypot(...position) === 0) return fail('error', 'The surface point has no body-fixed position.');

  const siteState = universe.stateAvailability(body.name, et);
  if (!siteState.position.available) return fail(siteState.position.reason ?? 'error', `${body.name}: ${siteState.position.message ?? 'position unavailable at this epoch.'}`);
  const targetState = universe.stateAvailability(target.name, et);
  if (!targetState.position.available) return fail(targetState.position.reason ?? 'error', `${target.name}: ${targetState.position.message ?? 'position unavailable at this epoch.'}`);

  const frame = site.frame ?? universe.frames.bodyFixedFrameFor(body.name);
  const center = universe.absolutePositionOf(body.name, et);
  const targetWorld = universe.absolutePositionOf(target.name, et);
  if (!center.every(Number.isFinite)) return fail('dependency', `${body.name}'s position is unavailable at this epoch.`);
  if (!targetWorld.every(Number.isFinite)) return fail('dependency', `${target.name}'s position is unavailable at this epoch.`);

  const oriented = resolveSiteOrientation(universe, body.name, frame, et);
  if (!oriented.ok) return fail('no-orientation', oriented.message);
  const targetFixed = oriented.toFixed(sub(targetWorld, center));
  return siteTargetGeometryFromSample(site, target, body.name, et, { targetFixedKm: targetFixed, orientation: oriented.source },
    () => target.name === body.name
      ? { unavailable: 'The site is on the Sun.' }
      : solarTime(universe, body.name, frame, position, targetFixed, et, oriented.toFixed));
}

/**
 * What a site → target geometry needs at one epoch, however it was obtained:
 * from the scene's Universe ({@link surfacePointTargetGeometry}) or from a
 * mission's kernel manifest in a worker ({@link sampledSiteAnalysis}).
 */
export interface SiteTargetSample {
  /** The target's center relative to the site body's center, in the site's body-fixed frame, km (geometric). */
  targetFixedKm: Vec3;
  /** Where that frame's orientation came from. */
  orientation: OrientationSource;
}

/**
 * The site → target geometry from one {@link SiteTargetSample}: local up,
 * ENU, elevation, azimuth, range, disc and (for the Sun, when `solar` is
 * given) local solar time — the single definition every source shares.
 */
export function siteTargetGeometryFromSample(
  input: SurfaceTargetSite | SurfacePointEndpoint,
  target: { name: string; radii?: readonly number[]; naifId?: number },
  bodyName: string, et: number, sample: SiteTargetSample,
  solar?: () => SolarTimeReadout | { unavailable: string },
): SurfaceTargetResult {
  const site = siteOf(input);
  const fail = (reason: SurfaceTargetUnavailable['reason'], message: string): SurfaceTargetUnavailable =>
    ({ available: false, et, bodyName, targetName: target.name, reason, message });
  const position = site.bodyFixedPositionKm;
  if (!position.every(Number.isFinite) || Math.hypot(...position) === 0) return fail('error', 'The surface point has no body-fixed position.');
  const targetFixed = sample.targetFixedKm;
  if (!targetFixed.every(Number.isFinite)) return fail('dependency', `${target.name}'s position is unavailable at this epoch.`);
  const rel = sub(targetFixed, [position[0], position[1], position[2]]);
  const rangeKm = Math.hypot(...rel);
  if (!(rangeKm > 1e-9)) return fail('coincident', `The site and ${target.name}'s center coincide; direction is undefined.`);

  const local = localUp(site, position);
  if (!local) return fail('undefined-up', 'Local up is undefined here: the point lies deep inside its reference ellipsoid on the plane of its shortest axis, where the nearest surface point is not unique.');
  const { up, convention } = local;
  const pole: Vec3 = [0, 0, 1];
  let east = cross(pole, up);
  const eastLength = Math.hypot(...east);
  const polarConvention = eastLength < 1e-12;
  if (polarConvention) {
    // At a pole every horizontal direction is "south" (or "north"); take east
    // along the point's own longitude meridian so azimuths stay stable.
    const lon = (Number.isFinite(site.lonDeg) ? site.lonDeg : 0) / DEG;
    east = [-Math.sin(lon), Math.cos(lon), 0];
  } else {
    east = scale(east, 1 / eastLength);
  }
  const north = cross(up, east);
  const e = dot(rel, east), n = dot(rel, north), u = dot(rel, up);
  // atan2 keeps full precision near the zenith, where asin(u/r) does not.
  const elevationDeg = Math.atan2(u, Math.hypot(e, n)) * DEG;
  const horizontal = Math.hypot(e, n) / rangeKm;
  const azimuthDeg = horizontal < AZIMUTH_UNDEFINED ? null : (Math.atan2(e, n) * DEG + 360) % 360;
  const azimuth = azimuthDeg === null ? 'undefined' : Math.abs(elevationDeg) > AZIMUTH_UNSTABLE_DEG ? 'unstable' : 'defined';
  const colatitude = Math.acos(clamp(Math.abs(up[2]))) * DEG;

  const result: SurfaceTargetGeometry = {
    available: true, et, bodyName, targetName: target.name, aberration: 'NONE',
    orientation: sample.orientation, up: convention,
    elevationDeg, azimuthDeg: azimuthDeg === null ? null : azimuthDeg >= 360 ? 0 : azimuthDeg, azimuth,
    polarConvention, nearPole: colatitude < NEAR_POLE_DEG,
    rangeKm, lightTimeS: rangeKm / C_KM_S, siteToTargetBodyFixedKm: rel, enu: { east, north, up },
  };
  const radii = target.radii;
  if (radii && radii.length === 3 && radii.every(r => Number.isFinite(r) && r > 0)) {
    const mean = (radii[0] + radii[1] + radii[2]) / 3;
    const angularRadiusDeg = mean >= rangeKm ? 90 : Math.asin(mean / rangeKm) * DEG;
    result.angularRadiusDeg = angularRadiusDeg;
    result.angularRadiusApproximate = !(radii[0] === radii[1] && radii[1] === radii[2]);
    result.discStraddlesHorizon = Math.abs(elevationDeg) < angularRadiusDeg;
  }
  if (solar && isSun(target.name, target.naifId)) result.solar = solar();
  return result;
}

type Orientation =
  | { ok: true; toFixed: (v: Vec3) => Vec3; source: OrientationSource }
  | { ok: false; message: string };

const ANALYTIC_FRAMES: Record<string, string> = { ITRF: 'IAU-76/80 Earth orientation' };

/**
 * World (ECLIPJ2000) → the site's body-fixed frame at `et`, through the path
 * that actually produced it, and that path's provenance.
 *
 * Stricter than the display registry on purpose:
 * - A SPICE-driven body (`SpiceRotation`) is evaluated with `pxform` directly.
 *   Its display fallback frame (a rest pose through a CK gap) is never used,
 *   and a declared coverage gap is unavailable rather than held.
 * - A catalog rotation model the scene declares for the frame is used and
 *   labelled as such.
 * - Any other frame is asked of SPICE first; only when SPICE cannot supply it
 *   does a built-in analytic model (ITRF) or a declared frame answer, each
 *   labelled distinctly. A SPICE-only frame SPICE cannot orient is unavailable.
 */
export function resolveSiteOrientation(universe: Universe, bodyName: string, frame: string, et: number,
  /**
   * `frames` without SPICE: orient only from kernel-free models (a catalog
   * rotation model, an analytic or declared frame), resolved through this
   * registry, never through the scene's SPICE. A SPICE frame is then
   * unavailable. Streamed analysis uses this so a result never depends on
   * what playback has resident (#471).
   */
  noSpice?: { frames: FrameRegistry },
): Orientation {
  const key = normalizeFrameKey(frame);
  const unavailable = (why: string): Orientation => ({ ok: false, message: `${bodyName}'s body-fixed frame ${frame} cannot be oriented at this epoch: ${why}` });
  const rotation = universe.getBody(bodyName)?.rotation;
  const spice = noSpice ? undefined : universe.spiceInstance;
  const frames = noSpice?.frames ?? universe.frames;
  if (rotation && normalizeFrameKey(rotation.bodyFixedFrame ?? bodyFixedFrameName(bodyName)) === key) {
    if (rotation instanceof SpiceRotation) {
      if (noSpice) return unavailable('it is a SPICE frame.');
      if (rotation.coverage && !rotation.coverage.some(({ start, end }) => et >= start && et <= end)) return unavailable('outside the declared orientation coverage.');
      if (!spice) return unavailable('no SPICE instance is loaded.');
      try {
        return withMatrix(spice.pxform(WORLD_FRAME, rotation.bodyFixedFrame, et), { frame, kind: 'spice' }) ?? unavailable('SPICE returned no rotation.');
      } catch (e) { return unavailable(messageOf(e)); }
    }
    let q;
    try { q = rotation.rotationAt(et); } catch (e) { return unavailable(messageOf(e)); }
    const sourceToWorld = frames.rotation(rotation.sourceFrame, WORLD_FRAME, et);
    if (!sourceToWorld) return unavailable(`its rotation's source frame ${rotation.sourceFrame} is not resolvable.`);
    // rotationAt is source → body-fixed; compose world → source → body-fixed.
    const m = mul(quatToMat3(q), transpose(sourceToWorld));
    return withMatrix(m, { frame, kind: 'catalog-model', model: rotation.constructor.name }) ?? unavailable('the catalog model returned no rotation.');
  }
  const spiceName = frames.spiceName(frame);
  let spiceError = '';
  if (spice && spiceName) {
    try {
      const m = withMatrix(spice.pxform(WORLD_FRAME, spiceName, et), { frame, kind: 'spice' });
      if (m) return m;
    } catch (e) { spiceError = messageOf(e); }
  }
  const def = frames.get(frame);
  const analytic = def ? ANALYTIC_FRAMES[normalizeFrameKey(def.name)] : undefined;
  const declared = def && !def.spiceName;
  if (analytic || declared) {
    let m;
    try { m = frames.rotation(WORLD_FRAME, frame, et); } catch { m = undefined; }
    const source: OrientationSource = analytic ? { frame, kind: 'analytic-model', model: analytic } : { frame, kind: 'frame-registry' };
    if (m) return withMatrix(m, source) ?? unavailable('the frame returned no rotation.');
  }
  return unavailable(spiceError || (spice ? 'SPICE has no orientation for it.' : 'no SPICE kernels or catalog rotation model define it.'));
}

/**
 * Maps vectors stated in a site's declared body-fixed frame into another
 * body-fixed frame of the same body (e.g. the rendered mesh's), for drawing
 * the site where its analysis puts it (#471 review).
 *
 * Equal frames map unchanged. Otherwise both frames are oriented through the
 * same strict path the analysis uses ({@link resolveSiteOrientation}), and the
 * site's frame must turn with the body: its rotation relative to `bodyFrame`
 * has to stay the same an hour apart (a fixed offset such as MOON_PA ↔
 * MOON_ME passes; another body's frame or an inertial one does not). A frame
 * that cannot be oriented or does not turn with the body is unavailable, with
 * the reason, rather than drawn somewhere misleading.
 */
export function siteFrameToBodyFrame(universe: Universe, bodyName: string, siteFrame: string | undefined, bodyFrame: string, et: number):
  { ok: true; map: (v: readonly [number, number, number]) => Vec3 } | { ok: false; reason: string } {
  if (!siteFrame || normalizeFrameKey(siteFrame) === normalizeFrameKey(bodyFrame)) return { ok: true, map: v => [v[0], v[1], v[2]] };
  const relative = (t: number): Mat3 | string => {
    const from = resolveSiteOrientation(universe, bodyName, siteFrame, t);
    if (!from.ok) return from.message;
    const to = resolveSiteOrientation(universe, bodyName, bodyFrame, t);
    if (!to.ok) return to.message;
    // world → site frame has rows r_i; its transpose takes site-frame vectors to world.
    const r = [from.toFixed([1, 0, 0]), from.toFixed([0, 1, 0]), from.toFixed([0, 0, 1])];
    const columns = [0, 1, 2].map(i => to.toFixed([r[0][i], r[1][i], r[2][i]]));
    return [columns[0], columns[1], columns[2]];
  };
  const now = relative(et);
  if (typeof now === 'string') return { ok: false, reason: now };
  const later = [et + 3600, et - 3600].map(relative).find((m): m is Mat3 => typeof m !== 'string');
  if (!later) return { ok: false, reason: `Whether ${siteFrame} turns with ${bodyName} cannot be checked: its orientation is unavailable an hour either side of this epoch.` };
  let drift = 0;
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) drift = Math.max(drift, Math.abs(now[i][k] - later[i][k]));
  if (drift > 1e-6) return { ok: false, reason: `${siteFrame} does not turn with ${bodyName}'s ${bodyFrame}, so the site cannot be placed on ${bodyName}.` };
  return { ok: true, map: v => [0, 1, 2].map(k => now[0][k] * v[0] + now[1][k] * v[1] + now[2][k] * v[2]) as unknown as Vec3 };
}
type Mat3 = [Vec3, Vec3, Vec3];

/** Row-major rotation from a common inertial frame into a body-fixed frame, or null where it cannot be oriented. */
export type FrameMatrices = (frame: string, ets: readonly number[]) => Promise<(readonly number[] | null)[]> | (readonly number[] | null)[];

/** How far apart epochs are when testing whether a frame turns with its body. */
const TURN_CHECK_S = 3600;
const TURN_TOLERANCE = 1e-6;
/**
 * Epochs, evenly spaced over the window, at which an alternate site frame is
 * compared with the body's frame. Dense enough to meet a frame covered for a
 * small part of the window (about 1/64 of it); a frame met at none of them is
 * refused as unknown, never passed.
 */
export const SITE_FRAME_CHECK_EPOCHS = 65;

/**
 * Whether a site's frame turns with its body over a window (#471 review): the
 * rotation from the site's frame to the body's own body-fixed frame must stay
 * the same an hour apart, as it does for any frame fixed on that body (a
 * topocentric or principal-axes frame) and does not for another body's frame
 * or an inertial one.
 *
 * Checked at a few epochs across the window. An epoch where either frame
 * cannot be oriented (coverage) is skipped, not counted against the site: a
 * site is refused only on a measured mismatch, so a genuine coverage gap never
 * invalidates an otherwise valid search. `checked` is 0 when no epoch could be
 * compared.
 */
export async function checkSiteFrameTurnsWithBody(
  matrices: FrameMatrices, bodyName: string, siteFrame: string | undefined, bodyFrame: string,
  window: { start: number; end: number }, epochs = SITE_FRAME_CHECK_EPOCHS,
  /** The frame definitions alone establish a fixed rotation from the site frame to the body frame (a TK chain). */
  structurallyFixed = false,
): Promise<{ ok: true; checked: number } | { ok: false; reason: string }> {
  if (!siteFrame || normalizeFrameKey(siteFrame) === normalizeFrameKey(bodyFrame) || structurallyFixed) return { ok: true, checked: 0 };
  const ets = turnCheckEpochs(window, epochs);
  const [site, body] = await Promise.all([matrices(siteFrame, ets), matrices(bodyFrame, ets)]);
  return turnVerdict(site, body, bodyName, siteFrame, bodyFrame);
}

/**
 * {@link checkSiteFrameTurnsWithBody} against the scene itself, synchronously:
 * the reason the site cannot be placed on its body over `window`, or undefined.
 */
export function siteFrameProblem(universe: Universe, site: SurfacePointEndpoint, window: { start: number; end: number }): string | undefined {
  const body = site.point.bodyName;
  if (!universe.getBody(body)) return undefined;
  const bodyFrame = universe.frames.bodyFixedFrameFor(body);
  const siteFrame = site.point.frame;
  if (!siteFrame || normalizeFrameKey(siteFrame) === normalizeFrameKey(bodyFrame)) return undefined;
  const ets = turnCheckEpochs(window, SITE_FRAME_CHECK_EPOCHS);
  const m = universeFrameMatrices(universe, body) as (frame: string, ets: readonly number[]) => (readonly number[] | null)[];
  const r = turnVerdict(m(siteFrame, ets), m(bodyFrame, ets), body, siteFrame, bodyFrame);
  return r.ok ? undefined : r.reason;
}

function turnCheckEpochs(window: { start: number; end: number }, epochs: number): number[] {
  const span = Math.max(0, window.end - window.start);
  const base = Array.from({ length: epochs }, (_, i) => window.start + (epochs > 1 ? span * i / (epochs - 1) : 0));
  return base.flatMap(t => [t, t + TURN_CHECK_S, t - TURN_CHECK_S]);
}

function turnVerdict(site: readonly (readonly number[] | null)[], body: readonly (readonly number[] | null)[], bodyName: string, siteFrame: string, bodyFrame: string):
  { ok: true; checked: number } | { ok: false; reason: string } {
  const ok = (m: readonly number[] | null | undefined): m is readonly number[] => !!m && m.length >= 9 && m.slice(0, 9).every(Number.isFinite);
  // site → body = B · Sᵀ, from the matrices (inertial → frame) at one epoch.
  const relative = (i: number): number[] | null => {
    const S = site[i], B = body[i];
    if (!ok(S) || !ok(B)) return null;
    const r: number[] = [];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) r.push(B[3 * a] * S[3 * b] + B[3 * a + 1] * S[3 * b + 1] + B[3 * a + 2] * S[3 * b + 2]);
    return r;
  };
  let checked = 0;
  let first: number[] | null = null;
  const siteSeen = site.some(ok), bodySeen = body.some(ok);
  const mismatch = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i]))) > TURN_TOLERANCE;
  const turns = { ok: false as const, reason: `The site's frame ${siteFrame} does not turn with ${bodyName}'s ${bodyFrame}, so the site cannot be placed on ${bodyName}. Use ${bodyFrame} or a frame fixed on ${bodyName}.` };
  for (let k = 0; 3 * k < site.length; k++) {
    const now = relative(3 * k);
    const later = relative(3 * k + 1) ?? relative(3 * k + 2);
    if (!now || !later) continue;
    checked++;
    // Fixed an hour apart, and the same fixed rotation wherever it was measured.
    if (mismatch(now, later) || (first && mismatch(now, first))) return turns;
    first ??= now;
  }
  // Nothing compared: an alternate frame's relation to the body is unknown,
  // whatever the reason, so it is refused. Only the body's own frame and a
  // frame fixed to it by definition are accepted without a measurement.
  if (checked === 0) {
    return { ok: false, reason: !siteSeen
      ? `The site's frame ${siteFrame} has no orientation at any of the ${Math.ceil(site.length / 3)} epochs checked in this window, so whether it belongs to ${bodyName} cannot be established. Use ${bodyFrame}, or a window where ${siteFrame} is covered.`
      : bodySeen
        ? `The site's frame ${siteFrame} could not be compared with ${bodyName}'s ${bodyFrame} at any checked epoch in this window, so whether it belongs to ${bodyName} is unknown.`
        : `The site's frame ${siteFrame} cannot be checked against ${bodyName}'s ${bodyFrame}: ${bodyFrame} cannot be oriented anywhere in this window.` };
  }
  return { ok: true, checked };
}

/** {@link FrameMatrices} from the scene, through the same strict path the analysis uses. */
export function universeFrameMatrices(universe: Universe, bodyName: string): FrameMatrices {
  return (frame, ets) => ets.map(et => {
    const o = resolveSiteOrientation(universe, bodyName, frame, et);
    if (!o.ok) return null;
    const c = [o.toFixed([1, 0, 0]), o.toFixed([0, 1, 0]), o.toFixed([0, 0, 1])];
    return [c[0][0], c[1][0], c[2][0], c[0][1], c[1][1], c[2][1], c[0][2], c[1][2], c[2][2]];
  });
}

/**
 * A copy of the scene's frame definitions with no SPICE behind it: catalog
 * rotation models, declared frames and analytic models resolve exactly as in
 * the scene, and anything that needs SPICE does not resolve.
 */
export function spiceFreeFrames(universe: Universe): FrameRegistry {
  const byKey = new Map(universe.getAllBodies().map(b => [normalizeFrameKey(b.name), b.rotation] as const));
  const frames = new FrameRegistry({ bodyRotation: key => byKey.get(key) ?? undefined });
  for (const def of universe.frames.definitions()) frames.register(def);
  return frames;
}

/** Which source orients the site's frame at `et`, or null when none can. */
export function orientationSource(universe: Universe, bodyName: string, frame: string, et = 0): OrientationSource | null {
  const o = resolveSiteOrientation(universe, bodyName, frame, et);
  return o.ok ? o.source : null;
}

function withMatrix(m: readonly number[] | undefined, source: OrientationSource): Orientation | null {
  if (!m || m.length < 9 || !m.every(Number.isFinite)) return null;
  return { ok: true, source, toFixed: v => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]] };
}

function messageOf(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/**
 * Local up from the point's declared reference shape. For an ellipsoid this
 * is the normal at the point's foot on the ellipsoid (the closest surface
 * point), which equals planetodetic up at any height and is exact for
 * triaxial shapes too.
 */
export function localUp(site: SurfaceTargetSite, position: readonly [number, number, number]): { up: Vec3; convention: LocalUpConvention } | null {
  const datum = site.hit?.datum ?? site.altitude?.datum ?? null;
  const p: Vec3 = [position[0], position[1], position[2]];
  const radial = scale(p, 1 / Math.hypot(...p));
  if (!datum) return { up: radial, convention: 'radial-no-datum' };
  const shape = datum.referenceShape;
  if (shape.kind === 'sphere') return { up: radial, convention: 'sphere-radial' };
  const [a, b, c] = shape.radiiKm;
  if (a === b && b === c) return { up: radial, convention: 'sphere-radial' };
  const up = ellipsoidNormal(p, [a, b, c]);
  return up ? { up, convention: 'ellipsoid-normal' } : null;
}

/**
 * Outward unit normal at the point of the ellipsoid closest to `p`, or null
 * where that point is not unique. That happens only for a point deep inside
 * the ellipsoid on the center plane of its shortest axis (e.g. [1, 0, 0] in
 * radii [10, 10, 5]): the nearest surface points are a symmetric pair either
 * side of the plane, and no single "up" exists. Never silently radial.
 */
export function ellipsoidNormal(p: Vec3, radii: readonly [number, number, number]): Vec3 | null {
  const a2 = radii.map(r => r * r);
  const min = Math.min(...a2);
  // The foot point is a²ᵢ pᵢ / (a²ᵢ + t) for the root t > −min a² of
  // f(t) = Σ a²ᵢ pᵢ² / (a²ᵢ + t)² − 1, which decreases monotonically there.
  const f = (t: number) => a2.reduce((s, ai, i) => s + ai * p[i] * p[i] / ((ai + t) * (ai + t)), 0) - 1;
  let lo = -min * (1 - 1e-15), hi = Math.max(...a2);
  while (f(hi) > 0) hi *= 2;
  // No root above the singularity: the foot is the singular, two-sided solution.
  if (!(f(lo) > 0)) return null;
  for (let i = 0; i < 200 && hi - lo > Math.abs(hi) * 1e-16 + 1e-300; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) lo = mid; else hi = mid;
  }
  const t = (lo + hi) / 2;
  const n: Vec3 = [p[0] / (a2[0] + t), p[1] / (a2[1] + t), p[2] / (a2[2] + t)];
  const length = Math.hypot(...n);
  return length > 0 && Number.isFinite(length) ? scale(n, 1 / length) : null;
}

function isSun(name: string, naifId?: number): boolean {
  return naifId === 10 || normalizeFrameKey(name) === 'SUN';
}

/**
 * Sidereal spin sense about the frame's +Z axis, from the frame's own
 * orientation at two nearby epochs (not from the Sun). Tries after `et`, then
 * before it, so a coverage boundary on one side still answers.
 */
function spinSense(universe: Universe, bodyName: string, frame: string, et: number, toFixed: (v: Vec3) => Vec3): 1 | -1 | null | 'still' {
  const x0 = toFixed([1, 0, 0]), y0 = toFixed([0, 1, 0]);
  for (const step of [ROTATION_SENSE_STEP_S, -ROTATION_SENSE_STEP_S]) {
    const other = resolveSiteOrientation(universe, bodyName, frame, et + step);
    if (!other.ok) continue;
    // A world vector fixed in inertial space appears to turn clockwise about
    // +Z in a prograde (counterclockwise) spinning frame.
    const x1 = other.toFixed([1, 0, 0]), y1 = other.toFixed([0, 1, 0]);
    const turn = (angleAboutZ(x0, x1) + angleAboutZ(y0, y1)) / 2 / step;
    if (!(Math.abs(turn) > 1e-14)) return 'still';
    return turn < 0 ? 1 : -1;
  }
  return null;
}

function angleAboutZ(a: Vec3, b: Vec3): number {
  return wrap180((Math.atan2(b[1], b[0]) - Math.atan2(a[1], a[0])) * DEG) / DEG;
}

function solarTime(universe: Universe, bodyName: string, frame: string, site: readonly number[], sunFixed: Vec3, et: number, toFixed: (v: Vec3) => Vec3): SolarTimeReadout | { unavailable: string } {
  if (Math.hypot(sunFixed[0], sunFixed[1]) < 1e-9 * Math.hypot(...sunFixed)) return { unavailable: `The Sun is over ${bodyName}'s pole; the solar meridian is undefined.` };
  if (Math.hypot(site[0], site[1]) < 1e-9 * Math.hypot(site[0], site[1], site[2])) return { unavailable: 'The point is at a pole, where every meridian meets; local solar time is undefined.' };
  const sense = spinSense(universe, bodyName, frame, et, toFixed);
  if (sense === null) return { unavailable: `${bodyName}'s rotation is not available within ${ROTATION_SENSE_STEP_S} s of this epoch, so its spin sense is unknown.` };
  if (sense === 'still') return { unavailable: `${bodyName}'s frame does not rotate; local solar time is undefined.` };
  const sunLon = Math.atan2(sunFixed[1], sunFixed[0]) * DEG;
  const siteLon = Math.atan2(site[1], site[0]) * DEG;
  let hourAngleDeg = wrap180(sense * (siteLon - sunLon));
  if (hourAngleDeg === -180) hourAngleDeg = 180;
  const localSolarTimeHours = ((12 + hourAngleDeg / 15) % 24 + 24) % 24;
  return { localSolarTimeHours, hourAngleDeg, rotationSense: sense > 0 ? 'prograde' : 'retrograde' };
}

/** `13.5` → `13:30:00`. */
export function formatLocalSolarTime(hours: number): string {
  const total = Math.round(hours * 3600) % 86400;
  const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

function wrap180(deg: number): number { return ((deg + 180) % 360 + 360) % 360 - 180; }
function clamp(x: number): number { return Math.max(-1, Math.min(1, x)); }
function sub(a: readonly number[], b: readonly number[]): Vec3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a: Vec3, b: Vec3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function scale(a: Vec3, s: number): Vec3 { return [a[0] * s, a[1] * s, a[2] * s]; }
function transpose(m: readonly number[]): number[] { return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]; }
function mul(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return out;
}
function cross(a: Vec3, b: Vec3): Vec3 { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
