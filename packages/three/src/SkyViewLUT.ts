import * as THREE from 'three';
import { ATMOSPHERE_PROFILES_GLSL } from './AtmosphereProfiles.js';
import { aboveSurface, ATMOSPHERE_VIEW_GLSL, VIEW_STEPS } from './AtmosphereView.js';
import { SHELL_AIR_GLSL } from './ShellAir.js';

const WIDTH = 192;
const HEIGHT = 108;

/**
 * What the table's radiance is multiplied by, and divided by on read. A half float has no steps finer than 6e-8:
 * unscaled, the last light of dusk, opened up by 15 stops, would show in bands of 13 levels. Sky radiance stays
 * far below the 16 this leaves room for.
 */
export const SKY_VIEW_SCALE = 4096;

/** Camera-up and sun-azimuth coordinates shared by the LUT writer and shell reader. */
export const SKY_VIEW_BASIS_GLSL = /* glsl */ `
void skyBasis(vec3 eye, vec3 sun, out vec3 up, out vec3 towardSun, out vec3 side) {
  up = normalize(eye);
  towardSun = sun - up * dot(sun, up);
  if (dot(towardSun, towardSun) < 1e-8) {
    towardSun = cross(up, abs(up.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0));
  }
  towardSun = normalize(towardSun);
  side = normalize(cross(up, towardSun));
}
// Put the tangent to the reference surface, the horizon, at the boundary between two texel rows.
// Squared elevation offsets spend most rows near the limb, where optical depth
// changes fastest. Clamp reads to their own half so filtering never crosses it.
float skyHorizonTheta(vec3 eye, float capR) {
  return 3.14159265358979 - asin(clamp(capR / max(length(eye), 1e-6), 0.0, 1.0));
}
float skyThetaFromV(float v, float horizon) {
  if (v < 0.5) {
    float offset = 1.0 - 2.0 * v;
    return horizon * (1.0 - offset * offset);
  }
  float offset = 2.0 * v - 1.0;
  return horizon + (3.14159265358979 - horizon) * offset * offset;
}
float skyVFromTheta(float theta, float horizon) {
  if (theta < horizon) {
    float v = 0.5 * (1.0 - sqrt(max(0.0, 1.0 - theta / horizon)));
    return clamp(v, 0.5 / ${HEIGHT}.0, 0.5 - 0.5 / ${HEIGHT}.0);
  }
  float v = 0.5 + 0.5 * sqrt(max(0.0,
    (theta - horizon) / (3.14159265358979 - horizon)));
  return clamp(v, 0.5 + 0.5 / ${HEIGHT}.0, 1.0 - 0.5 / ${HEIGHT}.0);
}
`;

/** Rebuilds a view radiance/transmittance table while the camera is in the shell. */
export class SkyViewLUT {
  readonly target = new THREE.WebGLRenderTarget(WIDTH, HEIGHT, {
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
  });

  private readonly quad = new THREE.PlaneGeometry(2, 2);
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  private readonly material: THREE.ShaderMaterial;

  /**
   * @param uniforms The shell's own uniform objects, shared.
   * @param defines The shell's own defines, shared, so both compile the same air.
   * @param steps View-ray samples per texel. Regression scripts build a high-sample reference with the same equations.
   */
  constructor(uniforms: Record<string, THREE.IUniform>, defines: Record<string, unknown> = { COSMOLABE_NO_RING_MAP: '' }, steps = VIEW_STEPS) {
    this.material = new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uSkyEye: { value: new THREE.Vector3() }, uSkyEyeAbove: { value: 0 } },
      defines,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        uniform vec3 uSkyEye;
        uniform float uSkyEyeAbove;
        uniform vec3 lightDir;
        uniform float uSolidR;
        uniform float mieK;
        ${ATMOSPHERE_PROFILES_GLSL}
        ${SHELL_AIR_GLSL}
        #define ATM_VIEW_STEPS ${steps}
        // Few enough texels to spend every step: looking up, a path ends in the air, where eight are 3% off.
        #define ATM_STEEP_SAVING 0.0
        ${ATMOSPHERE_VIEW_GLSL}
        ${SKY_VIEW_BASIS_GLSL}

        void main() {
          vec3 up, towardSun, side;
          skyBasis(uSkyEye, lightDir, up, towardSun, side);
          float theta = skyThetaFromV(vUv.y, skyHorizonTheta(uSkyEye, uAtmPlanetR));
          float azimuth = (vUv.x * 2.0 - 1.0) * 3.14159265358979;
          // GPUs may return sines 2^-11 off, and a direction that long misses the ground a few metres below the eye.
          vec3 viewDir = normalize(up * cos(theta) +
            sin(theta) * (towardSun * cos(azimuth) + side * sin(azimuth)));
          vec3 nearest = atmNearest(uSkyEye, viewDir);
          float halfShell = atmHalfChord(nearest, uAtmShellR);
          float eye = dot(uSkyEye, viewDir);
          vec3 radiance, transmission;
          atmViewIntegral(nearest, viewDir, max(eye, -halfShell),
            min(halfShell, atmGroundDistance(nearest, eye, uAtmPlanetR, uSolidR, uSkyEyeAbove, true)), lightDir, mieK, radiance, transmission);
          // Store radiance per unit solar irradiance; the shell applies
          // lightColor on read. Absolute outer-system radiance (~1e-6) falls
          // in the half-float subnormal range and posterizes into bands.
          gl_FragColor = vec4(min(radiance * ${SKY_VIEW_SCALE}.0, vec3(65000.0)), dot(transmission, vec3(0.3333333)));
        }
      `,
      depthTest: false,
      depthWrite: false,
    });
    this.scene.add(new THREE.Mesh(this.quad, this.material));
  }

  update(renderer: THREE.WebGLRenderer, eye: THREE.Vector3): void {
    this.material.uniforms.uSkyEye.value.copy(eye);
    this.material.uniforms.uSkyEyeAbove.value = aboveSurface(eye, this.material.uniforms.uAtmPlanetR.value);
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    renderer.autoClear = true;
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(this.scene, this.camera);
    } finally {
      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = previousAutoClear;
    }
  }

  dispose(): void {
    this.target.dispose();
    this.quad.dispose();
    this.material.dispose();
  }
}
