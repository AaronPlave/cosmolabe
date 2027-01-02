import * as THREE from 'three';

// ---- Ring-on-body shadow GLSL injection ----
// Cast a ray from the fragment toward the sun, intersect the ring plane,
// and if the intersection lies within the ring annulus, sample the ring
// texture's alpha at that radial position and use it to darken the body.
//
// Reuses uSunWorldPos / uSunRadius / vShadowWorldPos declared by SHADOW_FRAG_PARS, so
// eclipse-shadow inject must be applied first.

export const RING_VISIBILITY_GLSL = /* glsl */`
#ifndef COSMOLABE_RING_VISIBILITY
#define COSMOLABE_RING_VISIBILITY
#ifdef COSMOLABE_NO_RING_MAP
// A ringless body: no lookup, and no texture unit (#209 hit the 16-unit limit).
float computeRingVisibility(vec3 worldPos) { return 1.0; }
float computeRingVisibilityInAir(vec3 worldPos) { return 1.0; }
#else
uniform sampler2D uRingMap;
uniform vec3      uRingCenterWorld;
uniform vec3      uRingNormalWorld;
uniform float     uRingInnerRadius;
uniform float     uRingOuterRadius;

/** Where the line to the Sun meets the ring plane: distance from the centre, distance along the line, the line's slope, and whether it does. */
vec4 ringCrossing(vec3 worldPos) {
  vec3 toSun = uSunWorldPos - worldPos;
  float distToSun = length(toSun);
  vec3 L = toSun / max(distToSun, 1e-20);

  float denom = dot(L, uRingNormalWorld);
  // Keep the intersection finite even for rays rejected below. Derivatives
  // and the filtered texture lookup must run before any divergent returns.
  float safeDenom = denom < 0.0 ? min(denom, -1e-6) : max(denom, 1e-6);
  float t = dot(uRingCenterWorld - worldPos, uRingNormalWorld) / safeDenom;
  // Ray nearly parallel to the ring plane, or no intersection toward the sun.
  bool crosses = distToSun >= 1e-20 && abs(denom) >= 1e-6 && t > 0.0 && t <= distToSun;
  return vec4(length(worldPos + L * t - uRingCenterWorld), t / max(distToSun, 1e-20), abs(safeDenom), crosses ? 1.0 : 0.0);
}
/** Only the annulus cutoff is softened, by \`soft\` either side; texture-defined gaps and bands stay intact. */
float ringCoverage(float r, float soft) {
  return smoothstep(uRingInnerRadius - soft, uRingInnerRadius + soft, r)
    * (1.0 - smoothstep(uRingOuterRadius - soft, uRingOuterRadius + soft, r));
}
vec2 ringMapAt(float r) {
  return vec2(clamp((r - uRingInnerRadius) / (uRingOuterRadius - uRingInnerRadius), 0.0, 1.0), 0.5);
}

/** For a surface: each edge transitions over one pixel's radial footprint. */
float computeRingVisibility(vec3 worldPos) {
  if (uRingOuterRadius <= uRingInnerRadius) return 1.0;
  vec4 ring = ringCrossing(worldPos);
  float coverage = ringCoverage(ring.x, max(0.5 * fwidth(ring.x), 1e-20));
  float a = texture2D(uRingMap, ringMapAt(ring.x)).a;
  return ring.w > 0.0 ? 1.0 - a * coverage : 1.0;
}
/**
 * For a point in the air along a sight line. The pixel beside it may have no air, and at the limb one in the
 * middle of the shadow came out lit. So nothing is asked of neighbours: the edge is as soft as the Sun is wide.
 */
float computeRingVisibilityInAir(vec3 worldPos) {
  if (uRingOuterRadius <= uRingInnerRadius) return 1.0;
  vec4 ring = ringCrossing(worldPos);
  float a = textureLod(uRingMap, ringMapAt(ring.x), 0.0).a;
  return ring.w > 0.0 ? 1.0 - a * ringCoverage(ring.x, max(uSunRadius * ring.y / ring.z, 1e-20)) : 1.0;
}
#endif
#endif
`;

export const RING_SHADOW_FRAG_PARS = /* glsl */`
${RING_VISIBILITY_GLSL}
float computeRingShadow() { return computeRingVisibility(vShadowWorldPos); }
`;

export type RingShadowUniforms = {
  uRingMap:         { value: THREE.Texture | null };
  uRingCenterWorld: { value: THREE.Vector3 };
  uRingNormalWorld: { value: THREE.Vector3 };
  uRingInnerRadius: { value: number };
  uRingOuterRadius: { value: number };
};

/** The ring uniforms among others that hold them, by reference. */
export function ringShadowOf(u: RingShadowUniforms): RingShadowUniforms {
  const { uRingMap, uRingCenterWorld, uRingNormalWorld, uRingInnerRadius, uRingOuterRadius } = u;
  return { uRingMap, uRingCenterWorld, uRingNormalWorld, uRingInnerRadius, uRingOuterRadius };
}

/** Fully transparent ring: receivers compile the ring variant before the real texture loads (or if it fails). */
export const RING_TEXTURE_PENDING = new THREE.DataTexture(new Uint8Array(4), 1, 1);
RING_TEXTURE_PENDING.needsUpdate = true;

export function makeRingShadowUniforms(): RingShadowUniforms {
  return {
    uRingMap:         { value: null },
    uRingCenterWorld: { value: new THREE.Vector3() },
    uRingNormalWorld: { value: new THREE.Vector3(0, 1, 0) },
    uRingInnerRadius: { value: 0 },
    uRingOuterRadius: { value: 0 },
  };
}

export function injectRingShadowIntoShader(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  ringShadowUniforms: Record<string, { value: unknown }>,
): void {
  Object.assign(shader.uniforms, ringShadowUniforms);
  // Insert ring-shadow declarations + function ahead of computeEclipseShadow
  // so the new function sees uSunWorldPos / vShadowWorldPos from SHADOW_FRAG_PARS.
  shader.fragmentShader = shader.fragmentShader
    .replace(
      'float computeEclipseShadow()',
      RING_SHADOW_FRAG_PARS + '\nfloat computeEclipseShadow()',
    )
    .replace(
      'float surfaceSunVisibility = computeEclipseShadow();',
      'float surfaceSunVisibility = computeEclipseShadow() * computeRingShadow();',
    );
}
