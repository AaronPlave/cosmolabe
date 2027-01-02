import * as THREE from 'three';
import type { AtmosphereModel } from './AtmosphereModel.js';

/** Rows of the transmittance table, from the ground (row 0) to the edge of the shell. */
export const TRANSMITTANCE_ROWS = 64;

/** Shared profile and direct-Sun equations for shell, multi-scatter, and terrain shaders. */
export const ATMOSPHERE_PROFILES_GLSL = /* glsl */ `
uniform float uAtmPlanetR;
uniform float uAtmShellR;
uniform vec3 uAtmRayleighScattering;
uniform vec3 uAtmMieScattering;
uniform vec3 uAtmMieExtinction;
uniform vec3 uAtmAbsorptionExtinction;
uniform float uAtmRayleighInvH;
uniform float uAtmMieInvH;
uniform float uAtmAbsorptionInvH;
uniform float uAtmAbsorptionType;
uniform float uAtmAbsorptionPeak;
uniform float uAtmAbsorptionHalfWidth;
#ifdef COSMOLABE_ATM_ATLAS
// The three static tables in one texture (#428, AtmosphereLUTAtlas.ts), for
// programs where texture units are scarce. Each rect is (x, y, width, height)
// in atlas UV; reads clamp half a texel inside the table, which matches its own
// texture's clamp-to-edge and keeps filtering off the neighbouring table.
uniform sampler2D uAtmAtlas;
uniform vec2 uAtmAtlasSize;
uniform vec4 uAtmAtlasTransmittance, uAtmAtlasMultiScatter, uAtmAtlasSkyIrradiance;
vec2 atmAtlasUv(vec4 rect, vec2 uv) {
  vec2 n = rect.zw * uAtmAtlasSize;
  return rect.xy + clamp(uv, 0.5 / n, 1.0 - 0.5 / n) * rect.zw;
}
#else
uniform sampler2D uAtmTransmittanceLUT;
#endif
uniform bool uAtmHasTransmittanceLUT;

vec3 atmDensities(float altitude) {
  float h = max(0.0, altitude);
  float absorption = uAtmAbsorptionType > 0.5
    ? max(0.0, 1.0 - abs(h - uAtmAbsorptionPeak) / max(1e-6, uAtmAbsorptionHalfWidth))
    : exp(-h * uAtmAbsorptionInvH);
  return vec3(exp(-h * uAtmRayleighInvH), exp(-h * uAtmMieInvH), absorption);
}

vec3 atmExtinction(vec3 density) {
  return uAtmRayleighScattering * density.x +
    uAtmMieExtinction * density.y + uAtmAbsorptionExtinction * density.z;
}

vec3 atmScattering(vec3 density, float rayleighPhase, float miePhase) {
  // Phase shapes integrate to 4π; convert them to probability per steradian.
  return (rayleighPhase * uAtmRayleighScattering * density.x +
    miePhase * uAtmMieScattering * density.y) / (4.0 * 3.14159265358979);
}

vec3 atmScatteringSum(vec3 density) {
  return uAtmRayleighScattering * density.x + uAtmMieScattering * density.y;
}

// Exact attenuation integral for a segment with constant sampled density.
vec3 atmSegmentWeight(vec3 extinction, float distance) {
  vec3 depth = extinction * distance;
  vec3 weight = vec3(distance);
  // Avoid cancellation in 1-exp(-depth) for nearly transparent segments.
  if (depth.r > 0.001) weight.r = (1.0 - exp(-depth.r)) / extinction.r;
  if (depth.g > 0.001) weight.g = (1.0 - exp(-depth.g)) / extinction.g;
  if (depth.b > 0.001) weight.b = (1.0 - exp(-depth.b)) / extinction.b;
  return weight;
}

bool atmSunBlocked(vec3 point, vec3 sunDir) {
  float b = dot(point, sunDir);
  float c = dot(point, point) - uAtmPlanetR * uAtmPlanetR;
  return b < 0.0 && b * b > c;
}

// Parameterize the lit side relative to its altitude-dependent planet horizon.
// Squaring U gives grazing rays the resolution needed for twilight, while
// squaring V resolves the dense lower atmosphere without enlarging the texture.
float atmSunHorizonMu(float radius) {
  float ratio = clamp(uAtmPlanetR / max(radius, 1e-6), 0.0, 1.0);
  return -sqrt(max(0.0, 1.0 - ratio * ratio));
}
float atmSunMuFromU(float u, float radius) {
  float horizon = atmSunHorizonMu(radius);
  return horizon + (1.0 - horizon) * u * u;
}
float atmSunUFromMu(float mu, float radius) {
  float horizon = atmSunHorizonMu(radius);
  return sqrt(clamp((mu - horizon) / (1.0 - horizon), 0.0, 1.0));
}

// Extinction only. Direct solar visibility belongs to rendered body depth,
// not this model's reference sphere. The LUT covers rays above its horizon;
// integrate below-horizon rays rather than introducing a binary shadow.
vec3 atmRayTransmittance(vec3 point, vec3 sunDir) {
  // Elevated child geometry can lie outside the shell. Clip its solar ray
  // to the atmosphere instead of clamping an outside point onto the LUT edge.
  if (length(point) > uAtmShellR) {
    float b = dot(point, sunDir);
    float c = dot(point, point) - uAtmShellR * uAtmShellR;
    float disc = b * b - c;
    if (b >= 0.0 || disc <= 0.0) return vec3(1.0);
    point += sunDir * max(0.0, -b - sqrt(disc));
  }
  if (!uAtmHasTransmittanceLUT || atmSunBlocked(point, sunDir)) {
    // Renderer-optional meshes integrate direct sunlight numerically.
    float b = dot(point, sunDir);
    float c = dot(point, point) - uAtmShellR * uAtmShellR;
    float distance = max(0.0, -b + sqrt(max(0.0, b * b - c)));
    vec3 depth = vec3(0.0);
    for (int i = 0; i < 32; i++) {
      float h = length(point + sunDir * distance * (float(i) + 0.5) / 32.0) - uAtmPlanetR;
      depth += atmExtinction(atmDensities(h)) * (distance / 32.0);
    }
    return exp(-depth);
  }
  // Nothing is stored under the middle of the lowest row, 6 m up on Earth. Read there, and against the horizon
  // there: against the one at the ground, a ray at 1 degree would come out as one at 0.97, and 10% too dim.
  float lowest = 0.5 / ${TRANSMITTANCE_ROWS}.0;
  float altitude = clamp((length(point) - uAtmPlanetR) /
    max(1e-6, uAtmShellR - uAtmPlanetR), lowest * lowest, 1.0);
  float radius = mix(uAtmPlanetR, uAtmShellR, altitude);
  float mu = dot(normalize(point), sunDir);
#ifdef COSMOLABE_ATM_ATLAS
  return texture2D(uAtmAtlas, atmAtlasUv(uAtmAtlasTransmittance, vec2(
    atmSunUFromMu(mu, radius), sqrt(altitude)))).rgb;
#else
  return texture2D(uAtmTransmittanceLUT, vec2(
    atmSunUFromMu(mu, radius), sqrt(altitude))).rgb;
#endif
}

// Scattering samples still need the physical planet's solar shadow.
vec3 atmSunTransmittance(vec3 point, vec3 sunDir) {
  if (atmSunBlocked(point, sunDir)) return vec3(0.0);
  return atmRayTransmittance(point, sunDir);
}
`;

export function makeAtmosphereProfileUniforms(
  model: AtmosphereModel,
  kmPerUnit: number,
  planetRadius: number,
  shellRadius: number,
  transmittanceLUT: THREE.Texture | null,
) {
  const vec = (rgb: [number, number, number]) =>
    new THREE.Vector3(rgb[0], rgb[1], rgb[2]).multiplyScalar(kmPerUnit);
  const profile = model.absorption.profile;
  return {
    uAtmPlanetR: { value: planetRadius },
    uAtmShellR: { value: shellRadius },
    uAtmRayleighScattering: { value: vec(model.rayleigh.scattering) },
    uAtmMieScattering: { value: vec(model.mie.scattering) },
    uAtmMieExtinction: { value: vec(model.mie.extinction) },
    uAtmAbsorptionExtinction: { value: vec(model.absorption.extinction) },
    uAtmRayleighInvH: { value: kmPerUnit / model.rayleigh.scaleHeightKm },
    uAtmMieInvH: { value: kmPerUnit / model.mie.scaleHeightKm },
    uAtmAbsorptionInvH: { value: profile.type === 'exponential' ? kmPerUnit / profile.scaleHeightKm : 0 },
    uAtmAbsorptionType: { value: profile.type === 'tent' ? 1 : 0 },
    uAtmAbsorptionPeak: { value: profile.type === 'tent' ? profile.peakKm / kmPerUnit : 0 },
    uAtmAbsorptionHalfWidth: { value: profile.type === 'tent' ? profile.halfWidthKm / kmPerUnit : 1 },
    uAtmTransmittanceLUT: { value: transmittanceLUT },
    uAtmHasTransmittanceLUT: { value: transmittanceLUT !== null },
  };
}

export type AtmosphereProfileUniforms = ReturnType<typeof makeAtmosphereProfileUniforms>;
