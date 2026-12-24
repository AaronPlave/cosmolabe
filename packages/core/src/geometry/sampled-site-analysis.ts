/**
 * Surface-site geometry from sampled states and orientations (#471): the
 * host the site Event Finder kinds and site elevation profiles use in a
 * streamed mission catalog, where the scene's own Universe holds only the
 * kernels playback has resident.
 *
 * The samples come from a {@link SiteSampleSource} — in the viewer, a SPICE
 * worker furnished with the mission manifest's own working set for the
 * window, never the playback pool — and are composed into exactly the
 * geometry the Point Probe readout computes
 * ({@link siteTargetGeometryFromSample}): the same site, frame, local up,
 * geometric (NONE) target center and unavailability rules.
 *
 * Orientation follows the readout's strict path. A SPICE-driven frame (the
 * body's SPICE rotation, or any frame SPICE names) comes from the source; a
 * declared coverage gap or an epoch the source cannot orient is unavailable,
 * never filled. A catalog rotation model, a built-in analytic model or a
 * declared non-SPICE frame needs no kernels, so it is evaluated here, the
 * same at every epoch whatever is resident.
 */
import type { Universe } from '../Universe.js';
import type { Vec3 } from '../spice-injection.js';
import { WORLD_FRAME, bodyFixedFrameName, normalizeFrameKey } from '../frames/FrameRegistry.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import type { SurfacePointEndpoint } from './surface-point.js';
import type { FrameRegistry } from '../frames/FrameRegistry.js';
import {
  checkSiteFrameTurnsWithBody, resolveSiteOrientation, siteTargetGeometryFromSample, spiceFreeFrames, type FrameMatrices,
  type OrientationSource, type SurfaceTargetResult, type SurfaceTargetUnavailable,
} from './surface-target.js';
import type { SiteAnalysisHost } from './site-geometry.js';

/** Sampled inputs for site geometry, batched (one worker round trip per call). */
export interface SiteSampleSource {
  /**
   * Geometric (NONE) J2000 positions of `target`'s center relative to
   * `observer`'s center, km, three numbers per epoch; NaN where the source
   * has no state. Names are scene body names; the source maps them.
   */
  positions(target: string, observer: string, ets: readonly number[]): Promise<Float64Array>;
  /** Row-major J2000 → `frame` rotations (SPICE `pxform`), nine numbers per epoch; NaN where unavailable. */
  rotations(frame: string, ets: readonly number[]): Promise<Float64Array>;
  /** What supplies the samples, for messages (e.g. "the mission kernel manifest"). */
  readonly label: string;
  /** Which working set serves an epoch (e.g. a manifest chunk), if the source has several. */
  locality?(et: number): number;
}

type OrientationPath =
  | { kind: 'spice'; spiceFrame: string; coverage?: readonly { start: number; end: number }[]; fallback: boolean }
  | { kind: 'local' }
  | { kind: 'none'; message: string };

const ANALYTIC = new Set(['ITRF']);

/** Which path orients `frame` for `bodyName`, mirroring {@link resolveSiteOrientation}'s precedence. */
function orientationPath(universe: Universe, bodyName: string, frame: string, frames: FrameRegistry): OrientationPath {
  const key = normalizeFrameKey(frame);
  const rotation = universe.getBody(bodyName)?.rotation;
  if (rotation && normalizeFrameKey(rotation.bodyFixedFrame ?? bodyFixedFrameName(bodyName)) === key) {
    return rotation instanceof SpiceRotation
      ? { kind: 'spice', spiceFrame: rotation.bodyFixedFrame, coverage: rotation.coverage, fallback: false }
      : { kind: 'local' };
  }
  // Classified from the scene's declarations alone, never from what playback SPICE happens to know.
  const def = frames.get(frame);
  const local = !!def && (ANALYTIC.has(normalizeFrameKey(def.name)) || !def.spiceName);
  const spiceName = frames.spiceName(frame);
  if (spiceName) return { kind: 'spice', spiceFrame: spiceName, fallback: local };
  if (local) return { kind: 'local' };
  return { kind: 'none', message: `${bodyName}'s body-fixed frame ${frame} cannot be oriented: no SPICE frame or catalog rotation model defines it.` };
}

/**
 * The SPICE frame whose J2000 rotation a site's geometry needs from the
 * samples, or null when its orientation needs no kernels (a catalog rotation
 * model, an analytic or declared frame), or a reason it cannot be oriented.
 */
export function siteSampleFrame(universe: Universe, endpoint: SurfacePointEndpoint): { spiceFrame: string | null } | { unavailable: string } {
  const bodyName = endpoint.point.bodyName;
  if (!universe.getBody(bodyName)) return { unavailable: `No body named ${bodyName}.` };
  const frame = endpoint.point.frame ?? universe.frames.bodyFixedFrameFor(bodyName);
  const path = orientationPath(universe, bodyName, frame, spiceFreeFrames(universe));
  return path.kind === 'none' ? { unavailable: path.message } : { spiceFrame: path.kind === 'spice' ? path.spiceFrame : null };
}

/**
 * The site → target geometry at `et` from one sample: the target's geometric
 * J2000 position relative to the site body's center, and (for a SPICE-driven
 * frame) the row-major J2000 → frame rotation; NaN in either is a gap.
 * `label` names what supplied them, for messages.
 */
export function sampledSiteGeometry(
  universe: Universe, endpoint: SurfacePointEndpoint, targetName: string, et: number,
  positionJ2000: ArrayLike<number>, rotation: ArrayLike<number> | null, label: string,
  /** The scene's frames without SPICE ({@link spiceFreeFrames}); pass one per batch to avoid rebuilding it. */
  frames: FrameRegistry = spiceFreeFrames(universe),
): SurfaceTargetResult {
  const site = endpoint.point;
  const bodyName = site.bodyName;
  const fail = (reason: SurfaceTargetUnavailable['reason'], message: string): SurfaceTargetUnavailable =>
    ({ available: false, et, bodyName, targetName, reason, message });
  const body = universe.getBody(bodyName);
  const target = universe.getBody(targetName);
  if (!body || !target) return fail('unbound', `No body named ${!body ? bodyName : targetName}.`);
  const frame = site.frame ?? universe.frames.bodyFixedFrameFor(body.name);
  const path = orientationPath(universe, body.name, frame, frames);
  if (path.kind === 'none') return fail('no-orientation', path.message);
  const r: Vec3 = [positionJ2000[0], positionJ2000[1], positionJ2000[2]];
  if (!r.every(Number.isFinite)) return fail('gap', `${target.name} relative to ${body.name}: no state in ${label} at this epoch.`);
  let fixed: Vec3 | null = null;
  let orientation: OrientationSource = { frame, kind: 'spice' };
  let why = '';
  if (path.kind === 'spice') {
    if (path.coverage && !path.coverage.some(({ start, end }) => et >= start && et <= end)) {
      return fail('no-orientation', `${body.name}'s body-fixed frame ${frame} cannot be oriented at this epoch: outside the declared orientation coverage.`);
    }
    const m = rotation;
    if (m && m.length >= 9 && Array.from({ length: 9 }, (_, k) => m[k]).every(Number.isFinite)) {
      fixed = [m[0] * r[0] + m[1] * r[1] + m[2] * r[2], m[3] * r[0] + m[4] * r[1] + m[5] * r[2], m[6] * r[0] + m[7] * r[1] + m[8] * r[2]];
    } else why = `${body.name}'s body-fixed frame ${frame} cannot be oriented at this epoch: ${label} has no orientation for it.`;
  }
  if (!fixed && (path.kind === 'local' || (path.kind === 'spice' && path.fallback))) {
    // Never the scene's SPICE: that holds only what playback has resident.
    const o = resolveSiteOrientation(universe, body.name, frame, et, { frames });
    // Catalog/analytic orientations are world (ECLIPJ2000) → fixed; the samples are J2000.
    const toWorld = frames.rotation('J2000', WORLD_FRAME, et);
    if (o.ok && o.source.kind !== 'spice' && toWorld) {
      const w: Vec3 = [toWorld[0] * r[0] + toWorld[1] * r[1] + toWorld[2] * r[2], toWorld[3] * r[0] + toWorld[4] * r[1] + toWorld[5] * r[2], toWorld[6] * r[0] + toWorld[7] * r[1] + toWorld[8] * r[2]];
      fixed = o.toFixed(w);
      orientation = o.source;
    } else if (!why) why = o.ok ? `${frame} needs SPICE, which ${label} could not supply.` : o.message;
  }
  if (!fixed) return fail('no-orientation', why);
  return siteTargetGeometryFromSample(endpoint, target, body.name, et, { targetFixedKm: fixed, orientation });
}

/**
 * A {@link SiteAnalysisHost} over sampled positions and orientations. Every
 * call reads the source for exactly the epochs asked, so a result never
 * depends on any other state of the scene.
 */
export function sampledSiteAnalysis(universe: Universe, source: SiteSampleSource): SiteAnalysisHost {
  const geometries = async (endpoint: SurfacePointEndpoint, targetName: string, ets: readonly number[]): Promise<SurfaceTargetResult[]> => {
    const frame = siteSampleFrame(universe, endpoint);
    if (!universe.getBody(targetName) || 'unavailable' in frame) {
      return ets.map(et => sampledSiteGeometry(universe, endpoint, targetName, et, [NaN, NaN, NaN], null, source.label, spiceFreeFrames(universe)));
    }
    const positions = await source.positions(targetName, endpoint.point.bodyName, ets);
    const rotations = frame.spiceFrame ? await source.rotations(frame.spiceFrame, ets) : null;
    const frames = spiceFreeFrames(universe);
    return ets.map((et, i) => sampledSiteGeometry(universe, endpoint, targetName, et,
      positions.subarray(3 * i, 3 * i + 3), rotations ? rotations.subarray(9 * i, 9 * i + 9) : null, source.label, frames));
  };
  return {
    geometries,
    ...(source.locality ? { locality: (et: number) => source.locality!(et) } : {}),
    geometry: async (site, target, et) => (await geometries(site, target, [et]))[0],
    checkSiteFrame: async (site, window, structurallyFixed) => {
      const body = site.point.bodyName;
      if (!universe.getBody(body)) return undefined;
      const r = await checkSiteFrameTurnsWithBody(sampledFrameMatrices(universe, body, source), body, site.point.frame, universe.frames.bodyFixedFrameFor(body), window, undefined, structurallyFixed);
      return r.ok ? undefined : r.reason;
    },
  };
}

/**
 * J2000 → frame rotations for `bodyName`'s frames from the samples, or from a
 * kernel-free model where the frame needs none: the same paths as
 * {@link sampledSiteGeometry}, never the scene's playback SPICE.
 */
export function sampledFrameMatrices(universe: Universe, bodyName: string, source: SiteSampleSource): FrameMatrices {
  return async (frame, ets) => {
    const frames = spiceFreeFrames(universe);
    const path = orientationPath(universe, bodyName, frame, frames);
    if (path.kind === 'none') return ets.map(() => null);
    const sampled = path.kind === 'spice' ? await source.rotations(path.spiceFrame, ets) : null;
    return ets.map((et, i) => {
      if (path.kind === 'spice') {
        const covered = !path.coverage || path.coverage.some(({ start, end }) => et >= start && et <= end);
        const m = sampled ? Array.from(sampled.subarray(9 * i, 9 * i + 9)) : [];
        if (covered && m.length === 9 && m.every(Number.isFinite)) return m;
        if (!path.fallback || !covered) return null;
      }
      const o = resolveSiteOrientation(universe, bodyName, frame, et, { frames });
      const toWorld = frames.rotation('J2000', WORLD_FRAME, et);
      if (!o.ok || o.source.kind === 'spice' || !toWorld) return null;
      // (J2000 → fixed) = (world → fixed) · (J2000 → world)
      const c = [o.toFixed([toWorld[0], toWorld[3], toWorld[6]]), o.toFixed([toWorld[1], toWorld[4], toWorld[7]]), o.toFixed([toWorld[2], toWorld[5], toWorld[8]])];
      return [c[0][0], c[1][0], c[2][0], c[0][1], c[1][1], c[2][1], c[0][2], c[1][2], c[2][2]];
    });
  };
}
