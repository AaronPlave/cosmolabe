import * as THREE from 'three';
import type { AtmosphereModel } from './AtmosphereModel.js';
import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms } from './AtmosphereProfiles.js';

/**
 * Diffuse sky irradiance LUT (#209). Indexed by (cos Sun zenith, altitude),
 * it holds the irradiance the sky delivers to a horizontal surface, per unit
 * top-of-atmosphere solar irradiance: the same "relative to the Sun" units the
 * surface's directional Sun light is in, so the shader multiplies it by that
 * light's colour and the sky/Sun ratio of a fragment is the atmosphere's.
 *
 * Each texel integrates the sky radiance over the upper hemisphere, cosine
 * weighted: single scattering of transmitted sunlight (same phase functions
 * as the shell and aerial perspective) plus the shared multiple-scattering LUT,
 * so ground light is the light of the sky the viewer draws. Built once per
 * atmosphere; per-fragment cost is one texture lookup.
 *
 * Not included, by design: eclipse and ring shadows on the atmosphere (the
 * receiving material applies the fragment's own visibility to all of its
 * light, which bounds sky fill in umbra) and light reflected by surrounding
 * ground (a tilted receiver sees less sky, never extra ground).
 */

export const SKY_IRRADIANCE_LUT_WIDTH = 64;
export const SKY_IRRADIANCE_LUT_HEIGHT = 16;
const DIRS = 64;
const STEPS = 24;

export function buildSkyIrradianceLUT(
  renderer: THREE.WebGLRenderer,
  model: AtmosphereModel,
  planetRadiusKm: number,
  transmittanceLUT: THREE.Texture,
  multiScatterLUT: THREE.Texture,
): THREE.WebGLRenderTarget {
  const shellRadiusKm = planetRadiusKm + model.heightKm;
  const rt = new THREE.WebGLRenderTarget(SKY_IRRADIANCE_LUT_WIDTH, SKY_IRRADIANCE_LUT_HEIGHT, {
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
  });
  const g = model.mie.g;
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...makeAtmosphereProfileUniforms(model, shellRadiusKm, planetRadiusKm / shellRadiusKm, 1, transmittanceLUT),
      uMultiScatterLUT: { value: multiScatterLUT },
      uMieK: { value: 1.55 * g - 0.55 * g * g * g },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying vec2 vUv;
      ${ATMOSPHERE_PROFILES_GLSL}
      uniform sampler2D uMultiScatterLUT;
      uniform float uMieK;
      const float PI = 3.14159265358979;

      void main() {
        float mu = vUv.x * 2.0 - 1.0;
        float radius = uAtmPlanetR + vUv.y * vUv.y * (1.0 - uAtmPlanetR);
        vec3 p = vec3(0.0, radius, 0.0);
        vec3 sunDir = vec3(sqrt(max(0.0, 1.0 - mu * mu)), mu, 0.0);
        vec3 irradiance = vec3(0.0);
        for (int d = 0; d < ${DIRS}; d++) {
          // Cosine-weighted upper hemisphere: E = PI * mean(L).
          float t = (float(d) + 0.5) / float(${DIRS});
          float cosZ = sqrt(1.0 - t);
          float sinZ = sqrt(t);
          float phi = float(d) * 2.39996322973;
          vec3 dir = vec3(sinZ * cos(phi), cosZ, sinZ * sin(phi));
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
            vec3 viewT = exp(-opticalDepth);
            float altNorm = clamp((r - uAtmPlanetR) / (1.0 - uAtmPlanetR), 0.0, 1.0);
            vec3 psi = texture2D(uMultiScatterLUT, vec2(dot(s / r, sunDir) * 0.5 + 0.5, altNorm)).rgb;
            radiance += viewT * weight * (atmSunTransmittance(s, sunDir) * atmScattering(density, phRayleigh, phMie)
              + psi * atmScatteringSum(density));
            opticalDepth += extinction * stepLen;
          }
          irradiance += radiance;
        }
        gl_FragColor = vec4(irradiance * (PI / float(${DIRS})), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.PlaneGeometry(2, 2);
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(quad, material));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  const previousTarget = renderer.getRenderTarget();
  const previousAutoClear = renderer.autoClear;
  renderer.autoClear = true;
  try {
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
  } finally {
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = previousAutoClear;
    quad.dispose();
    material.dispose();
  }
  return rt;
}
