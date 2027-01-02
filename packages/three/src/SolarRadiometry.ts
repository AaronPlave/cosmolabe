import { DISPLAY_RESPONSE_NAME } from './DisplayResponse.js';

/** Relative radiance units: the photosphere center is the reference white.
 * Irradiance is its disk integral, not another independently tuned light source.
 */
export const SOLAR_CENTER_RADIANCE = [3.2, 3.08, 2.88] as const;
export const SOLAR_RADIUS_KM = 695000;
export const SOLAR_REFERENCE_DISTANCE_KM = 149597870;
// Integral of (0.4 + 0.6 mu) over projected disk area is 0.8.
export const SOLAR_MEAN_LIMB = 0.8;
export function solarIrradiance(distanceKm: number, radiusKm = SOLAR_RADIUS_KM): [number, number, number] {
  const projectedSolidAngle = Math.PI * (radiusKm / Math.max(radiusKm, distanceKm)) ** 2;
  return SOLAR_CENTER_RADIANCE.map(c => c * SOLAR_MEAN_LIMB * projectedSolidAngle) as [number, number, number];
}

/** Intensity of the Sun DirectionalLight: the irradiance a surface receives, in scene-linear units. */
export const SCENE_SOLAR_IRRADIANCE = 2;

/**
 * Presentation exposure for everything the scene lights or emits: surfaces,
 * models, rings, sky, haze, the Sun and stars.
 *
 * - `automatic` (default): lit as in `normalized`, and exposed as a camera on the
 *   spot would be, from the sunlight and skylight that reach it (`ExposureMeter`):
 *   more as the Sun sinks or haze thickens, as `normalized` in open space beside
 *   anything sunlit, and wide open for the stars with nothing sunlit near the picture.
 *   It follows from the camera, the Sun and the bodies of that frame alone.
 *   `compensation` stops are added to what is metered, like a camera's +/- dial.
 * - `normalized`: each body and its atmosphere are lit as at their own
 *   distance from the Sun, so Titan and Earth are equally bright. Nothing
 *   depends on where the camera is. The multiplier is 1.
 * - `fixed-reference`: one multiplier for the whole scene. Surfaces, sky and the
 *   Sun keep their physical ratios (surfaces dim by (1 AU / d)²). The effective multiplier is `multiplier * 2^stops`; 1
 *   shows a body at 1 AU exactly as `normalized` does.
 *
 * `legacy-observer-adapted` is accepted as an alias of `normalized`. The old
 * policy adapted to the camera's Sun distance, which brightened distant
 * atmospheres by up to (d_camera / d_body)²; that behaviour is gone.
 *
 * `exposure` is the old fixed-mode number, in relative-solar-centre units
 * (`FIXED_REFERENCE_SOLAR_EXPOSURE` = multiplier 1). It is accepted for old
 * callers and cannot be combined with `multiplier` or `stops`.
 */
export type SolarExposurePolicy =
  | { mode: 'automatic'; compensation?: number }
  | { mode: 'normalized' }
  | { mode: 'legacy-observer-adapted' }
  | { mode: 'fixed-reference'; multiplier?: number; stops?: number; /** @deprecated Use `multiplier` or `stops`. */ exposure?: number };

/** Largest `compensation` of `automatic`, either way, in stops. */
export const MAX_EXPOSURE_COMPENSATION = 10;

export const DEFAULT_SOLAR_EXPOSURE_POLICY: SolarExposurePolicy = { mode: 'automatic' };

/** The deprecated fixed-mode `exposure` value that equals a multiplier of 1. */
export const FIXED_REFERENCE_SOLAR_EXPOSURE = 1 / solarIrradiance(SOLAR_REFERENCE_DISTANCE_KM)[0];

export interface ResolvedSolarExposure {
  policy: 'automatic' | 'normalized' | 'fixed-reference';
  /** Factor applied to scene-linear light before the display response. */
  multiplier: number;
  /** The same factor as photographic stops, log2(multiplier). */
  stops: number;
  /** Stops the user adds to the metered ones in `automatic`; 0 in the other policies. */
  compensation: number;
}

/** Validate a policy and reduce it to one multiplier. Throws rather than letting a bad number reach a shader. */
export function resolveSolarExposure(policy: SolarExposurePolicy): ResolvedSolarExposure {
  // The renderer meters each view; until then, and in open space, there is nothing to add.
  if (policy.mode === 'automatic') {
    const { compensation = 0 } = policy;
    if (!Number.isFinite(compensation) || Math.abs(compensation) > MAX_EXPOSURE_COMPENSATION) {
      throw new Error(`Exposure compensation must be between -${MAX_EXPOSURE_COMPENSATION} and ${MAX_EXPOSURE_COMPENSATION} stops`);
    }
    return { policy: 'automatic', multiplier: 2 ** compensation, stops: compensation, compensation };
  }
  if (policy.mode === 'normalized' || policy.mode === 'legacy-observer-adapted') {
    return { policy: 'normalized', multiplier: 1, stops: 0, compensation: 0 };
  }
  if (policy.mode !== 'fixed-reference') throw new Error('Unknown solar exposure policy');
  const { multiplier, stops, exposure } = policy;
  if (exposure !== undefined && (multiplier !== undefined || stops !== undefined)) {
    throw new Error('Fixed solar exposure: the deprecated `exposure` cannot be combined with `multiplier` or `stops`');
  }
  const effective = exposure !== undefined
    ? exposure / FIXED_REFERENCE_SOLAR_EXPOSURE
    : (multiplier ?? 1) * 2 ** (stops ?? 0);
  if (!Number.isFinite(effective) || effective <= 0) {
    throw new Error('Fixed solar exposure must be finite and greater than zero');
  }
  return { policy: 'fixed-reference', multiplier: effective, stops: Math.log2(effective), compensation: 0 };
}

/**
 * Sunlight on a body relative to 1 AU, as the scene draws it: 1 for every body
 * in `automatic` and `normalized`, (1 AU / d)² in `fixed-reference`.
 */
export function solarIlluminance(policy: ResolvedSolarExposure['policy'], distanceKm: number): number {
  return policy === 'fixed-reference'
    ? (SOLAR_REFERENCE_DISTANCE_KM / Math.max(SOLAR_RADIUS_KM, distanceKm)) ** 2 : 1;
}

/**
 * Factor from relative-solar-centre radiance to scene-linear radiance, per
 * channel, for light seen from a body at this distance: 2 / E. In
 * `fixed-reference` the distance is always 1 AU, since radiance does not fall
 * off with distance.
 */
export function solarRadianceToScene(distanceKm = SOLAR_REFERENCE_DISTANCE_KM, radiusKm = SOLAR_RADIUS_KM): [number, number, number] {
  return solarIrradiance(distanceKm, radiusKm).map(e => SCENE_SOLAR_IRRADIANCE / e) as [number, number, number];
}

/** Apparent V magnitude of the Sun at 1 AU, the zero point of the physical star flux. */
export const SOLAR_V_MAGNITUDE = -26.74;

/** Scene-linear irradiance of a star of apparent magnitude `v` (2 at the Sun's -26.74). */
export function stellarIrradiance(v: number): number {
  return SCENE_SOLAR_IRRADIANCE * 10 ** (-0.4 * (v - SOLAR_V_MAGNITUDE));
}

export interface SolarExposureMetadata {
  /** Effective policy. The `legacy-observer-adapted` alias reads `normalized`. */
  mode: 'automatic' | 'normalized' | 'fixed-reference';
  policy: 'automatic' | 'normalized' | 'fixed-reference';
  /** What the view was shown with. In `automatic`, the metered stops plus `compensation`. */
  multiplier: number;
  stops: number;
  /** Stops the user added in `automatic`; 0 in the other policies. */
  compensation: number;
  response: typeof DISPLAY_RESPONSE_NAME;
  /** Scene-linear unit the multiplier applies to. */
  unit: 'white-lambertian-normal-incidence=2/pi';
  /** `physical-flux` (default): V magnitudes against the Sun, times the multiplier. `display-boost`: enhanced stars, legible at any exposure and not physical. */
  starPolicy: 'display-boost' | 'physical-flux';
  /** The multiplier in the old relative-solar-centre units; null outside `fixed-reference`. */
  exposure: number | null;
  referenceDistanceKm: number;
  /** Always `display`: pixels are a rendering for the eye, not simulated sensor counts, in every view. */
  rendering: 'display';
}

/** Data to attach to a screenshot or export. Only `automatic` depends on the camera and the time: `shown` is its stops there, compensation included. `boostedStars`: the view draws `display-boost` stars, as `normalized` always does. */
export function solarExposureMetadata(policy: SolarExposurePolicy, shown?: number, boostedStars = policy.mode !== 'automatic' && policy.mode !== 'fixed-reference'): SolarExposureMetadata {
  let resolved = resolveSolarExposure(policy);
  if (resolved.policy === 'automatic' && shown !== undefined) resolved = { ...resolved, multiplier: 2 ** shown, stops: shown };
  const fixed = resolved.policy === 'fixed-reference';
  return {
    mode: resolved.policy,
    ...resolved,
    response: DISPLAY_RESPONSE_NAME,
    unit: 'white-lambertian-normal-incidence=2/pi',
    starPolicy: boostedStars ? 'display-boost' : 'physical-flux',
    exposure: fixed ? resolved.multiplier * FIXED_REFERENCE_SOLAR_EXPOSURE : null,
    referenceDistanceKm: SOLAR_REFERENCE_DISTANCE_KM,
    rendering: 'display',
  };
}
