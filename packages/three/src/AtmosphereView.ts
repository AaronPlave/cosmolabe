/**
 * The one view integral through an atmosphere, shared by everything that draws air: the shell
 * seen from outside, the sky table seen from inside, and the haze in front of the globe, terrain,
 * models and rings. They differ only in where the ray ends, so they meet without a step.
 *
 * Space is planet-fixed with the ellipsoid scaled to a sphere, in the caller's length unit (the
 * unit of the `uAtm*` uniforms). A ray is described from its own nearest point to the planet's
 * centre, never from the eye: at 1 AU the eye is about 10^4 to 10^5 radii away, and differences
 * of its squared distance have no correct digits left in 32 bits.
 *
 * The including shader defines `atmMultiScatter(vec2 uv)` and `atmSampleVisibility(vec3 point)`
 * (eclipses and rings, 0 to 1) first.
 */
export const ATMOSPHERE_RAY_GLSL = /* glsl */ `
/** Nearest point to the centre on the line through \`on\` along unit \`dir\`. Give a point near the planet. */
vec3 atmNearest(vec3 on, vec3 dir) {
  vec3 nearest = on - dir * dot(on, dir);
  return nearest - dir * dot(nearest, dir);
}
/** Half the chord a sphere cuts from the line, or a negative number when the line misses it. */
float atmHalfChord(vec3 nearest, float radius) {
  float m = length(nearest);
  float square = (radius - m) * (radius + m);
  return square > 0.0 ? sqrt(square) : -1.0;
}
/** Whichever of the eye and a point near the planet describes the ray better in 32 bits. */
bool atmEyeIsNear(vec3 eye, float shellR) { return dot(eye, eye) < 4.0 * shellR * shellR; }
vec3 atmRayAnchor(vec3 eye, vec3 point, float shellR) { return atmEyeIsNear(eye, shellR) ? eye : point; }
/**
 * Half the chord through the reference surface. \`eyeAbove\` is |eye|^2 - planetR^2 from double precision: half a
 * metre is all that 32 bits resolve at Earth's radius, a quarter of the height of a standing eye.
 */
float atmPlanetHalfChord(vec3 nearest, float eye, float planetR, float eyeAbove, bool eyeIsNear) {
  if (!eyeIsNear) return atmHalfChord(nearest, planetR);
  float square = eye * eye - eyeAbove;
  return square > 0.0 ? sqrt(square) : -1.0;
}
/**
 * Where a sight line from \`eye\` meets the ground, or far away when it does not. A line is only blocked
 * below \`solidR\` (see \`setSurfaceDepth\`), but it ends on the reference surface, like the ground drawn there.
 */
float atmGroundDistance(vec3 nearest, float eye, float planetR, float solidR, float eyeAbove, bool eyeIsNear) {
  float solid = atmHalfChord(nearest, solidR);
  if (solid < 0.0 || eye >= -solid) return 1e30;
  float surface = -atmPlanetHalfChord(nearest, eye, planetR, eyeAbove, eyeIsNear);
  // From below the reference surface, in a basin, only the drawn ground's own depth is left to end at.
  return surface <= 0.0 && eye < surface ? surface : -solid;
}
`;

/** |eye|^2 - radius^2 without losing a small height above a large radius. */
export function aboveSurface(eye: { length(): number }, radius: number): number {
  const r = eye.length();
  return (r - radius) * (r + radius);
}

/** Steps along a grazing path. A steep one takes half as many. */
export const VIEW_STEPS = 16;

export const ATMOSPHERE_VIEW_GLSL = /* glsl */ `
${ATMOSPHERE_RAY_GLSL}
#ifndef ATM_STEEP_SAVING
#define ATM_STEEP_SAVING 0.5
#endif
/**
 * Scattered light per unit solar irradiance towards the eye, and what is left of the light behind,
 * between \`from\` and \`to\`: distances along \`dir\` from \`nearest\`. Steps shrink towards the lowest
 * point of the path, where the air is densest and changes fastest. Their number depends only on how the
 * line passes the planet, so sky, ground and models on one line agree, and it is a real number, so that
 * it leaves no contour: the last step shrinks to nothing before it goes.
 */
void atmViewIntegral(vec3 nearest, vec3 dir, float from, float to, vec3 sunDir, float mieK,
    out vec3 radiance, out vec3 transmittance) {
  radiance = vec3(0.0);
  transmittance = vec3(1.0);
  if (to <= from) return;
  float cosTheta = dot(-dir, sunDir);
  float miePhase = (1.0 - mieK * mieK) / ((1.0 - mieK * cosTheta) * (1.0 - mieK * cosTheta));
  float rayleighPhase = 0.75 * (1.0 + cosTheta * cosTheta);
  float lowest = clamp(0.0, from, to);
  float a = -sqrt(lowest - from), b = sqrt(to - lowest);
  // Zero for a path level at its lowest point, one where it descends through the whole shell steeply.
  float steep = smoothstep(0.0, 1.0, abs(lowest) / sqrt(2.0 * uAtmPlanetR * (uAtmShellR - uAtmPlanetR)));
  float steps = float(ATM_VIEW_STEPS) * (1.0 - ATM_STEEP_SAVING * steep);
  vec3 depth = vec3(0.0);
  float t0 = from;
  for (int i = 0; i < ATM_VIEW_STEPS; i++) {
    if (float(i) >= steps) break;
    float s = mix(a, b, min(1.0, float(i + 1) / steps));
    float t1 = float(i + 1) >= steps ? to : lowest + s * abs(s);
    float stepLen = max(0.0, t1 - t0);
    vec3 point = nearest + dir * (0.5 * (t0 + t1));
    t0 = t1;
    float r = length(point);
    float altitude = max(0.0, r - uAtmPlanetR);
    vec3 density = atmDensities(altitude);
    vec3 extinction = atmExtinction(density);
    float cosSun = r > 1e-6 ? dot(point / r, sunDir) : 1.0;
    vec3 multi = atmMultiScatter(vec2(cosSun * 0.5 + 0.5, altitude / max(1e-6, uAtmShellR - uAtmPlanetR)));
    vec3 source = atmSunTransmittance(point, sunDir) * atmScattering(density, rayleighPhase, miePhase)
      + multi * atmScatteringSum(density);
    // Shadow belongs to each parcel of air. Dark air still absorbs.
    radiance += exp(-depth) * source * atmSegmentWeight(extinction, stepLen) * atmSampleVisibility(point);
    depth += extinction * stepLen;
  }
  transmittance = exp(-depth);
}
`;
