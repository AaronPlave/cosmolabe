import * as THREE from 'three';
import type { AtmosphereModel } from './AtmosphereModel.js';
import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms } from './AtmosphereProfiles.js';

/**
 * Directional sky irradiance LUT (#209). Indexed by (cos Sun zenith, altitude),
 * each texel holds the irradiance the sky delivers to a receiver of any
 * orientation, per unit top-of-atmosphere solar irradiance: the same "relative
 * to the Sun" units the surface's directional Sun light is in, so the shader
 * multiplies it by that light's colour and the sky/Sun ratio of a fragment is
 * the atmosphere's.
 *
 * The sky radiance over the upper hemisphere (single scattering of transmitted
 * sunlight with the shell's phase functions, plus the shared multiple-
 * scattering LUT) is projected onto order-2 spherical harmonics and convolved
 * with the clamped cosine (Ramamoorthi & Hanrahan 2001). In the local frame
 * with y up and the Sun in the x-y plane the sky is mirror-symmetric in z, so
 * six RGB terms remain:
 *
 *   E(n) = k0 + ky*y + kx*x + k20*(3y^2-1) + kxy*x*y + k22*(x^2-z^2)
 *
 * stored as six side-by-side tiles. Against a 4096-direction reference integral
 * the order-2 fit stays within a few percent of horizontal irradiance for
 * slopes, walls and overhangs facing towards, across and away from the Sun;
 * an isotropic (1 + cos tilt)/2 dome misses sunward walls by up to the full
 * horizontal value on Mars (scripts/test-sky-irradiance-webgl.mjs).
 *
 * Not included, by design: eclipse and ring shadows on the atmosphere (the
 * receiving material applies the fragment's own visibility to all of its
 * light, which bounds sky fill in umbra), light from below the receiver's
 * horizontal plane (atmosphere seen below the horizon by elevated receivers and
 * light reflected by the ground: a tilted receiver sees less sky, never extra
 * ground), and anything above the shell, where the upper-hemisphere sky
 * vanishes continuously.
 */

export const SKY_IRRADIANCE_LUT_WIDTH = 64;  // per tile
export const SKY_IRRADIANCE_LUT_HEIGHT = 16;
export const SKY_IRRADIANCE_LUT_TILES = 6;   // k0 ky kx k20 kxy k22
const DIRS = 256;                            // over the z >= 0 half of the upper hemisphere
const STEPS = 24;

/**
 * Sky radiance per unit top-of-atmosphere solar irradiance, per steradian, seen
 * from `p` (shell radius 1) along `dir` to the shell: single scattering of
 * transmitted sunlight plus the multiple-scattering LUT. Needs
 * ATMOSPHERE_PROFILES_GLSL first.
 */
export const SKY_RADIANCE_GLSL = /* glsl */ `
uniform sampler2D uMultiScatterLUT;
uniform float uMieK;
vec3 atmSkyRadiance(vec3 p, vec3 dir, vec3 sunDir) {
  // Same convention as aerial perspective: dir is the look direction.
  float cosTheta = dot(-dir, sunDir);
  float phMie = (1.0 - uMieK * uMieK) / ((1.0 - uMieK * cosTheta) * (1.0 - uMieK * cosTheta));
  float phRayleigh = 0.75 * (1.0 + cosTheta * cosTheta);
  float b = dot(p, dir);
  float tMax = -b + sqrt(max(0.0, b * b - dot(p, p) + 1.0)); // shell radius is 1
  vec3 opticalDepth = vec3(0.0);
  vec3 radiance = vec3(0.0);
  for (int j = 0; j < ${STEPS}; j++) {
    // Quadratic spacing: dense near the receiver, where density peaks.
    float a0 = float(j) / float(${STEPS});
    float a1 = float(j + 1) / float(${STEPS});
    float stepLen = tMax * (a1 * a1 - a0 * a0);
    vec3 s = p + dir * (tMax * 0.5 * (a0 * a0 + a1 * a1));
    float r = length(s);
    vec3 density = atmDensities(r - uAtmPlanetR);
    vec3 extinction = atmExtinction(density);
    vec3 weight = atmSegmentWeight(extinction, stepLen);
    float altNorm = clamp((r - uAtmPlanetR) / (1.0 - uAtmPlanetR), 0.0, 1.0);
    vec3 psi = texture2D(uMultiScatterLUT, vec2(dot(s / r, sunDir) * 0.5 + 0.5, altNorm)).rgb;
    radiance += exp(-opticalDepth) * weight * (atmSunTransmittance(s, sunDir) * atmScattering(density, phRayleigh, phMie)
      + psi * atmScatteringSum(density));
    opticalDepth += extinction * stepLen;
  }
  return radiance;
}
`;

/**
 * Evaluate the LUT for a unit normal (x, y, z) in the local frame, with
 * uv = (cos Sun zenith * 0.5 + 0.5, sqrt(normalized altitude)). Under
 * COSMOLABE_ATM_ATLAS (ATMOSPHERE_PROFILES_GLSL first) lut is the atmosphere
 * atlas and the table is read from its rect there. The
 * COSMOLABE_SKY_ISOTROPIC define instead scales horizontal irradiance by
 * (1 + cos tilt)/2, for A/B validation only.
 */
export const SKY_IRRADIANCE_EVAL_GLSL = /* glsl */ `
vec2 skyIrradianceTexel(vec2 uv) {
  // Columns crowd towards the horizon, where twilight light changes fastest.
  float c = uv.x * 2.0 - 1.0;
  float u = clamp(0.5 + 0.5 * sign(c) * sqrt(abs(c)), ${0.5 / SKY_IRRADIANCE_LUT_WIDTH}, ${1 - 0.5 / SKY_IRRADIANCE_LUT_WIDTH});
  // Rows sit on the ground and on the shell top, where the sky reaches zero.
  return vec2(u / ${SKY_IRRADIANCE_LUT_TILES}.0, (uv.y * ${SKY_IRRADIANCE_LUT_HEIGHT - 1}.0 + 0.5) / ${SKY_IRRADIANCE_LUT_HEIGHT}.0);
}
vec3 skyIrradianceSH(sampler2D lut, vec2 uv, vec3 n) {
  // One atlas coordinate, six tiles side by side.
  vec2 t = skyIrradianceTexel(uv), tileStep = vec2(1.0 / ${SKY_IRRADIANCE_LUT_TILES}.0, 0.0);
#ifdef COSMOLABE_ATM_ATLAS
  // lut is the atmosphere atlas (#428): each tile coordinate maps into the table's rect there.
  vec4 rect = uAtmAtlasSkyIrradiance;
  vec3 k0 = texture2D(lut, atmAtlasUv(rect, t)).rgb, ky = texture2D(lut, atmAtlasUv(rect, t + tileStep)).rgb;
  vec3 kx = texture2D(lut, atmAtlasUv(rect, t + 2.0 * tileStep)).rgb, k20 = texture2D(lut, atmAtlasUv(rect, t + 3.0 * tileStep)).rgb;
  vec3 kxy = texture2D(lut, atmAtlasUv(rect, t + 4.0 * tileStep)).rgb, k22 = texture2D(lut, atmAtlasUv(rect, t + 5.0 * tileStep)).rgb;
#else
  vec3 k0 = texture2D(lut, t).rgb, ky = texture2D(lut, t + tileStep).rgb, kx = texture2D(lut, t + 2.0 * tileStep).rgb;
  vec3 k20 = texture2D(lut, t + 3.0 * tileStep).rgb, kxy = texture2D(lut, t + 4.0 * tileStep).rgb, k22 = texture2D(lut, t + 5.0 * tileStep).rgb;
#endif
#ifdef COSMOLABE_SKY_ISOTROPIC
  return (k0 + ky + 2.0 * k20) * (0.5 + 0.5 * n.y);
#else
  float zz = max(0.0, 1.0 - n.x * n.x - n.y * n.y);
  return max(vec3(0.0), k0 + ky * n.y + kx * n.x + k20 * (3.0 * n.y * n.y - 1.0)
    + kxy * n.x * n.y + k22 * (n.x * n.x - zz));
#endif
}
`;

function lutTarget(width: number, height: number, filter: THREE.MagnificationTextureFilter): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(width, height, {
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: filter,
    magFilter: filter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
  });
}

// Shared by both passes: direction d of the z >= 0 half hemisphere,
// stratified in height, golden-ratio spread in azimuth over [0, PI].
const DIRECTION_GLSL = /* glsl */ `
vec3 skyDirection(float d) {
  float y = 1.0 - (d + 0.5) / float(${DIRS});
  float s = sqrt(max(0.0, 1.0 - y * y));
  float phi = 3.14159265358979 * fract((d + 0.5) * 0.61803398875);
  return vec3(s * cos(phi), y, s * sin(phi));
}
`;

export function buildSkyIrradianceLUT(
  renderer: THREE.WebGLRenderer,
  model: AtmosphereModel,
  planetRadiusKm: number,
  transmittanceLUT: THREE.Texture,
  multiScatterLUT: THREE.Texture,
): THREE.WebGLRenderTarget {
  const shellRadiusKm = planetRadiusKm + model.heightKm;
  const W = SKY_IRRADIANCE_LUT_WIDTH, H = SKY_IRRADIANCE_LUT_HEIGHT;
  const g = model.mie.g;
  const vertexShader = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';
  // Pass 1: radiance, one row per LUT texel, one column per direction.
  const radianceRT = lutTarget(DIRS, W * H, THREE.NearestFilter);
  const radianceMaterial = new THREE.ShaderMaterial({
    uniforms: {
      ...makeAtmosphereProfileUniforms(model, shellRadiusKm, planetRadiusKm / shellRadiusKm, 1, transmittanceLUT),
      uMultiScatterLUT: { value: multiScatterLUT },
      uMieK: { value: 1.55 * g - 0.55 * g * g * g },
    },
    vertexShader,
    fragmentShader: /* glsl */ `
      precision highp float;
      ${ATMOSPHERE_PROFILES_GLSL}
      ${SKY_RADIANCE_GLSL}
      ${DIRECTION_GLSL}
      void main() {
        float texel = floor(gl_FragCoord.y);
        float c = (mod(texel, float(${W})) + 0.5) / float(${W}) * 2.0 - 1.0;
        float mu = sign(c) * c * c;
        float v = floor(texel / float(${W})) / float(${H - 1});
        vec3 p = vec3(0.0, uAtmPlanetR + v * v * (1.0 - uAtmPlanetR), 0.0);
        vec3 sunDir = vec3(sqrt(max(0.0, 1.0 - mu * mu)), mu, 0.0);
        gl_FragColor = vec4(atmSkyRadiance(p, skyDirection(floor(gl_FragCoord.x)), sunDir), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  // Pass 2: project onto the six cosine-convolved SH terms, one tile each.
  // The z >= 0 half stands for both mirror halves: weight 2 * (PI / DIRS).
  const rt = lutTarget(W * SKY_IRRADIANCE_LUT_TILES, H, THREE.LinearFilter);
  const projectMaterial = new THREE.ShaderMaterial({
    uniforms: { uRadiance: { value: radianceRT.texture } },
    vertexShader,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uRadiance;
      ${DIRECTION_GLSL}
      void main() {
        float tile = floor(gl_FragCoord.x / float(${W}));
        float texel = mod(floor(gl_FragCoord.x), float(${W})) + floor(gl_FragCoord.y) * float(${W});
        vec3 sum = vec3(0.0);
        for (int i = 0; i < ${DIRS}; i++) {
          vec3 d = skyDirection(float(i));
          vec3 L = texture2D(uRadiance, vec2((float(i) + 0.5) / float(${DIRS}), (texel + 0.5) / float(${W * H}))).rgb;
          // Y_lm * A_l * Y_lm normalizations folded in (see header).
          float w = tile < 0.5 ? 0.25
            : tile < 1.5 ? 0.5 * d.y
            : tile < 2.5 ? 0.5 * d.x
            : tile < 3.5 ? 5.0 / 64.0 * (3.0 * d.y * d.y - 1.0)
            : tile < 4.5 ? 15.0 / 16.0 * d.x * d.y
            : 15.0 / 64.0 * (d.x * d.x - d.z * d.z);
          sum += L * w;
        }
        gl_FragColor = vec4(sum * (6.28318530718 / float(${DIRS})), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.PlaneGeometry(2, 2);
  const mesh = new THREE.Mesh(quad, radianceMaterial);
  const scene = new THREE.Scene();
  scene.add(mesh);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  const previousTarget = renderer.getRenderTarget();
  const previousAutoClear = renderer.autoClear;
  renderer.autoClear = true;
  try {
    renderer.setRenderTarget(radianceRT);
    renderer.render(scene, camera);
    mesh.material = projectMaterial;
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
  } finally {
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = previousAutoClear;
    quad.dispose();
    radianceMaterial.dispose();
    projectMaterial.dispose();
    radianceRT.dispose();
  }
  return rt;
}
