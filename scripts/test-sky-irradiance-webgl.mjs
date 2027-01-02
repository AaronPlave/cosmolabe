/** Atmospheric sky irradiance (#209) under real WebGL.
 *
 * 1. Builds the production transmittance, multi-scatter and sky-irradiance LUTs
 *    for Earth, Mars and Titan and tabulates ground-level direct vs sky
 *    irradiance on a horizontal surface from midday through sunset to night.
 *    The airless Moon has no preset, so no LUT and no sky term.
 * 2. Directional accuracy: compares the order-2 LUT, and the isotropic
 *    (1 + cos tilt)/2 dome it replaces, with a 4096-direction reference
 *    integral of the same sky radiance for slopes, walls and overhangs facing
 *    towards, across and away from the Sun.
 * 3. Altitude: the sky term fades continuously to zero at the shell top, where
 *    the shader stops evaluating it.
 * 4. Renders lit planes through the production surface and model injections
 *    into a linear float target, with no ambient light and no aerial
 *    perspective between camera and plane, so the decomposition is the true
 *    incident Sun and sky light: additive, equal to the LUT for horizontal and
 *    sunward/anti-sunward walls, absent from illumination-baked pixels. Models:
 *    terrain visibility 0 removes only the direct Sun, eclipse removes both.
 *    A model 10 km up through sunset behind the planet: the direct Sun (eclipse
 *    penumbra × central-ray extinction) falls continuously and monotonically to 0.
 * 5. Displayed ratio (#212): draws the production shell and a lit albedo-0.25
 *    ground to the canvas through the shared response, for bodies at their own
 *    Sun distance, and checks that decoded sky/ground equals the physical ratio.
 * 6. Reports LUT build time (synchronized) and the cost of the sky lookup on a
 *    1920x1080 target.
 *
 * CL_CHROMIUM=/usr/bin/chromium node scripts/test-sky-irradiance-webgl.mjs
 * CL_SKY_OUTPUT=/tmp/sky-irradiance selects the JSON directory.
 * Default software WebGL (SwiftShader) is repeatable acceptance evidence and the
 * constrained configuration; CL_SKY_GPU=1 runs on the local GPU for timings.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = process.env.CL_SKY_OUTPUT ?? '/tmp/sky-irradiance';
await mkdir(output, { recursive: true });
const server = await createServer({ configFile: false, root, logLevel: 'warn',
  server: { host: '127.0.0.1', port: 0 }, appType: 'custom' });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="256" height="256"></canvas><script type="module">
    import * as THREE from 'three';
    import { normalizeAtmosphere, transmittanceToSpace } from '/packages/three/src/AtmosphereModel.ts';
    import { AtmosphereMesh, getAtmospherePreset } from '/packages/three/src/AtmosphereMesh.ts';
    import { applySceneExposure } from '/packages/three/src/DisplayResponse.ts';
    import { SceneBuffer } from '/packages/three/src/SceneBuffer.ts';
    import { buildTransmittanceLUT } from '/packages/three/src/TransmittanceLUT.ts';
    import { buildMultiScatterLUT } from '/packages/three/src/MultiScatterLUT.ts';
    import * as SKY from '/packages/three/src/SkyIrradianceLUT.ts';
    import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms } from '/packages/three/src/AtmosphereProfiles.ts';
    import { makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, setAtmosphereLightingTerms, viewAtmosphereFrom } from '/packages/three/src/AerialPerspective.ts';
    import { injectShadowIntoShader, makeShadowUniforms } from '/packages/three/src/EclipseShadow.ts';
    import { injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms } from '/packages/three/src/SurfaceIllumination.ts';
    window.skyTest = { THREE, AtmosphereMesh, applySceneExposure, SceneBuffer, normalizeAtmosphere, transmittanceToSpace, getAtmospherePreset, buildTransmittanceLUT, buildMultiScatterLUT,
      SKY, ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms, makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader,
      injectAtmosphericLightingIntoShader, setAtmosphereLightingTerms, viewAtmosphereFrom, injectShadowIntoShader, makeShadowUniforms,
      injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});

const ELEVATIONS = [90, 60, 30, 10, 3, 0, -3, -6, -12, -30];
const DIRECTIONAL_ELEVATIONS = [60, 30, 10, 0, -3];
// [label, tilt from up (deg), azimuth from the Sun's (deg)]
const NORMALS = [['up', 0, 0], ['30° sunward', 30, 0], ['30° anti-sun', 30, 180], ['30° cross-sun', 30, 90],
  ['60° sunward', 60, 0], ['60° anti-sun', 60, 180], ['wall sunward', 90, 0], ['wall anti-sun', 90, 180],
  ['wall cross-sun', 90, 90], ['overhang sunward', 120, 0], ['down', 180, 0]];
let browser;
try {
  await server.listen();
  // CL_SKY_GPU=1 uses the machine's GPU (ANGLE default backend) for representative timings.
  browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM,
    args: process.env.CL_SKY_GPU ? ['--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.skyTest);
  const result = await page.evaluate(({ ELEVATIONS, DIRECTIONAL_ELEVATIONS, NORMALS }) => {
    const T = window.skyTest, { THREE, SKY } = T;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const out = { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), bodies: {}, directional: {}, altitude: {}, render: {}, timing: {} };
    const RADII = { Earth: 6378.1, Mars: 3389.5, Titan: 2574.7 };
    const TW = SKY.SKY_IRRADIANCE_LUT_WIDTH, TH = SKY.SKY_IRRADIANCE_LUT_HEIGHT, TILES = SKY.SKY_IRRADIANCE_LUT_TILES;
    const sync = rt => renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, new Uint16Array(4));
    const normalVec = ([, tilt, az]) => {
      const s = tilt * Math.PI / 180, a = az * Math.PI / 180;
      return [Math.sin(s) * Math.cos(a), Math.cos(s), Math.sin(s) * Math.sin(a)];
    };
    const luts = {};

    for (const [name, radius] of Object.entries(RADII)) {
      const model = T.normalizeAtmosphere(T.getAtmospherePreset(name));
      const t0 = performance.now();
      const trans = T.buildTransmittanceLUT(renderer, model, radius);
      const ms = T.buildMultiScatterLUT(renderer, model, radius, radius + model.heightKm, trans.texture);
      sync(trans);
      const t1 = performance.now();
      const sky = SKY.buildSkyIrradianceLUT(renderer, model, radius, trans.texture, ms);
      sync(sky);
      const t2 = performance.now();
      const px = new Uint16Array(TW * TILES * TH * 4);
      renderer.readRenderTargetPixels(sky, 0, 0, TW * TILES, TH, px);
      const texel = (tile, x, y, c) => THREE.DataUtils.fromHalfFloat(px[(y * TW * TILES + tile * TW + x) * 4 + c]);
      // CPU copy of skyIrradianceSH: bilinear like the GPU filter.
      const evalLUT = (mu, altNorm, [nx, ny], isotropic = false) => {
        const fx = Math.min(TW - 1, Math.max(0, (0.5 + 0.5 * Math.sign(mu) * Math.sqrt(Math.abs(mu))) * TW - 0.5));
        const fy = Math.min(TH - 1, Math.max(0, Math.sqrt(altNorm) * (TH - 1)));
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(TW - 1, x0 + 1), y1 = Math.min(TH - 1, y0 + 1);
        const ax = fx - x0, ay = fy - y0;
        const k = Array.from({ length: TILES }, (_, t) => [0, 1, 2].map(c =>
          (texel(t, x0, y0, c) * (1 - ax) + texel(t, x1, y0, c) * ax) * (1 - ay)
          + (texel(t, x0, y1, c) * (1 - ax) + texel(t, x1, y1, c) * ax) * ay));
        if (isotropic) return [0, 1, 2].map(c => (k[0][c] + k[1][c] + 2 * k[3][c]) * (0.5 + 0.5 * ny));
        const zz = Math.max(0, 1 - nx * nx - ny * ny);
        const B = [1, ny, nx, 3 * ny * ny - 1, nx * ny, nx * nx - zz];
        return [0, 1, 2].map(c => Math.max(0, k.reduce((s, kk, i) => s + kk[c] * B[i], 0)));
      };
      const cases = ELEVATIONS.map(el => {
        const mu = Math.sin(el * Math.PI / 180);
        const t = T.transmittanceToSpace(model, radius, [0, radius, 0], [Math.cos(el * Math.PI / 180), mu, 0]);
        const direct = t.map(v => v * Math.max(0, mu));
        const s = evalLUT(mu, 0, [0, 1]);
        return { elevation: el, direct, sky: s, total: direct.map((d, c) => d + s[c]) };
      });
      // Optically thin estimate of zenith-Sun sky light: the part of the scattered column that goes down.
      // Half for molecules; for haze, the forward hemisphere of its Henyey-Greenstein phase function.
      const hg = Math.abs(model.mie.g), forward = hg < 1e-3 ? 0.5 : (1 - hg * hg) / (2 * hg) * (1 / (1 - hg) - 1 / Math.sqrt(1 + hg * hg));
      const tauDown = [0, 1, 2].map(c => model.rayleigh.scattering[c] * model.rayleigh.scaleHeightKm / 2
        + model.mie.scattering[c] * model.mie.scaleHeightKm * forward);
      out.bodies[name] = { buildMs: { transmittanceAndMultiScatter: t1 - t0, skyIrradiance: t2 - t1 }, cases, tauDown, heightKm: model.heightKm };
      luts[name] = { model, radius, trans, ms, sky, evalLUT };

      // ---- Reference: brute-force cosine integral of the same radiance, per normal ----
      const shell = radius + model.heightKm, g = model.mie.g;
      const W = NORMALS.length, H = DIRECTIONAL_ELEVATIONS.length;
      const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
      const material = new THREE.ShaderMaterial({
        uniforms: { ...T.makeAtmosphereProfileUniforms(model, shell, radius / shell, 1, trans.texture),
          uMultiScatterLUT: { value: ms }, uMieK: { value: 1.55 * g - 0.55 * g ** 3 },
          uElev: { value: DIRECTIONAL_ELEVATIONS.map(e => e * Math.PI / 180) },
          uNormals: { value: NORMALS.map(n => new THREE.Vector3(...normalVec(n))) } },
        vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: `precision highp float;
          ${T.ATMOSPHERE_PROFILES_GLSL}
          ${SKY.SKY_RADIANCE_GLSL}
          uniform float uElev[${H}];
          uniform vec3 uNormals[${W}];
          void main() {
            int col = int(gl_FragCoord.x), row = int(gl_FragCoord.y);
            float e = 0.0; for (int i = 0; i < ${H}; i++) if (i == row) e = uElev[i];
            vec3 n = vec3(0.0); for (int i = 0; i < ${W}; i++) if (i == col) n = uNormals[i];
            vec3 sunDir = vec3(cos(e), sin(e), 0.0);
            vec3 p = vec3(0.0, uAtmPlanetR, 0.0);
            vec3 sum = vec3(0.0);
            for (int i = 0; i < 4096; i++) {
              float y = 1.0 - (float(i) + 0.5) / 4096.0, s = sqrt(1.0 - y * y), phi = float(i) * 2.39996322973;
              vec3 d = vec3(s * cos(phi), y, s * sin(phi));
              sum += atmSkyRadiance(p, d, sunDir) * max(0.0, dot(n, d));
            }
            gl_FragColor = vec4(sum * 6.28318530718 / 4096.0, 1.0);
          }` });
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
      renderer.setRenderTarget(rt);
      renderer.render(scene, new THREE.OrthographicCamera());
      const ref = new Float32Array(W * H * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, W, H, ref);
      renderer.setRenderTarget(null);
      rt.dispose();
      out.directional[name] = DIRECTIONAL_ELEVATIONS.map((el, r) => {
        const mu = Math.sin(el * Math.PI / 180);
        const refUp = ref[(r * W) * 4 + 1];
        return { elevation: el, horizontalG: refUp, normals: NORMALS.map((normal, c) => {
          const n = normalVec(normal);
          return { label: normal[0], reference: ref[(r * W + c) * 4 + 1] / refUp,
            directional: evalLUT(mu, 0, n)[1] / refUp, isotropic: evalLUT(mu, 0, n, true)[1] / refUp };
        }) };
      });

      // ---- Diagnostics: linear sky radiance seen from the ground, per unit solar irradiance per sr ----
      // Zenith, and 5° above the horizon towards, across and away from the Sun.
      const LOOKS = [[90, 0], [5, 0], [5, 90], [5, 180]];
      const PR = new THREE.WebGLRenderTarget(LOOKS.length, DIRECTIONAL_ELEVATIONS.length, { type: THREE.FloatType });
      const probe = new THREE.ShaderMaterial({
        uniforms: { ...material.uniforms, uLooks: { value: LOOKS.map(([e, a]) => {
          const el = e * Math.PI / 180, az = a * Math.PI / 180;
          return new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
        }) } },
        vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: `precision highp float;
          ${T.ATMOSPHERE_PROFILES_GLSL}
          ${SKY.SKY_RADIANCE_GLSL}
          uniform float uElev[${H}];
          uniform vec3 uLooks[${LOOKS.length}];
          void main() {
            int col = int(gl_FragCoord.x), row = int(gl_FragCoord.y);
            float e = 0.0; for (int i = 0; i < ${H}; i++) if (i == row) e = uElev[i];
            vec3 d = vec3(0.0); for (int i = 0; i < ${LOOKS.length}; i++) if (i == col) d = uLooks[i];
            gl_FragColor = vec4(atmSkyRadiance(vec3(0.0, uAtmPlanetR, 0.0), d, vec3(cos(e), sin(e), 0.0)), 1.0);
          }` });
      scene.children[0].material = probe;
      renderer.setRenderTarget(PR);
      renderer.render(scene, new THREE.OrthographicCamera());
      const rad = new Float32Array(LOOKS.length * H * 4);
      renderer.readRenderTargetPixels(PR, 0, 0, LOOKS.length, H, rad);
      renderer.setRenderTarget(null);
      probe.dispose(); PR.dispose(); material.dispose();
      out.radiance = out.radiance ?? {};
      out.radiance[name] = DIRECTIONAL_ELEVATIONS.map((el, r) => {
        const look = c => [0, 1, 2].map(k => rad[(r * LOOKS.length + c) * 4 + k]);
        const c = cases.find(x => x.elevation === el) ?? (() => {
          const mu = Math.sin(el * Math.PI / 180);
          const t = T.transmittanceToSpace(model, radius, [0, radius, 0], [Math.cos(el * Math.PI / 180), mu, 0]);
          const direct = t.map(v => v * Math.max(0, mu)), s = evalLUT(mu, 0, [0, 1]);
          return { direct, sky: s };
        })();
        return { elevation: el, zenith: look(0), horizonSunward: look(1), horizonCross: look(2), horizonAntiSun: look(3),
          directHorizontal: c.direct, skyHorizontal: c.sky };
      });

      // ---- Altitude: horizontal and sunward-wall sky light from the ground to the shell top ----
      out.altitude[name] = Array.from({ length: 2001 }, (_, i) => {
        const a = i / 2000, mu = Math.sin(30 * Math.PI / 180);
        return { altitudeKm: a * model.heightKm, horizontal: evalLUT(mu, a, [0, 1])[1], wall: evalLUT(mu, a, [1, 0])[1] };
      });
    }
    out.bodies.Moon = { preset: T.getAtmospherePreset('Moon') };

    // ---- Surface and model renders through the production injections (Earth) ----
    const { model, radius, trans, ms, sky, evalLUT } = luts.Earth;
    const apu = T.makeAerialPerspectiveUniforms(model, radius, 1, trans.texture);
    apu.uAPMultiScatterLUT.value = ms;
    apu.uAPSkyIrradianceLUT.value = sky.texture;
    apu.uAPHasSkyIrradiance.value = true;
    apu.uAPPlanetRadius.value = radius;
    apu.uAPShellRadius.value = radius + model.heightKm;
    apu.uAPStrength.value = 1;
    const g = model.mie.g; apu.uAPMieK.value = 1.55 * g - 0.55 * g ** 3;
    const target = new THREE.WebGLRenderTarget(64, 64, { type: THREE.FloatType });
    const ground = new THREE.Vector3(0, radius + 0.002, 0);
    const read = () => {
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px);
      let sum = 0, n = 0;
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) { sum += px[(y * 64 + x) * 4 + 2]; n++; }
      return sum / n; // blue channel: the sky's strongest
    };
    const asIs = T.createSurfaceAsIsUniforms('flood');
    // Scene units are km. Camera on the plane's normal 0.6 m away: no aerial perspective path to speak of.
    function shade({ elevation, tilt = 0, terms = 'total', baked = 0, kind = 'surface', terrainVisibility = 1, eclipse = false, at = ground, occluder = null }) {
      const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0 });
      const shadow = T.makeShadowUniforms();
      material.onBeforeCompile = shader => {
        if (kind === 'model') {
          T.injectShadowIntoShader(shader, shadow);
          T.injectAtmosphericLightingIntoShader(shader, apu, true);
        } else {
          T.injectAsIsDisplayIntoShader(shader, asIs);
          T.injectAerialPerspectiveIntoShader(shader, apu);
        }
      };
      material.customProgramCacheKey = () => kind;
      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 2);
      const e = elevation * Math.PI / 180;
      const sunDir = new THREE.Vector3(Math.cos(e), Math.sin(e), 0);
      sun.position.copy(sunDir).multiplyScalar(1e5).add(at);
      sun.target.position.copy(at);
      apu.uAPSunWorldPos.value.copy(sun.position);
      shadow.uSunWorldPos.value.copy(sun.position);
      shadow.uSunRadius.value = 400;
      shadow.uTerrainSunVisibility.value = terrainVisibility;
      if (occluder) {
        shadow.uShadowOccluderPos.value[0].copy(occluder.pos);
        shadow.uShadowOccluderRadius.value[0] = occluder.radius;
        shadow.uShadowOccluderCount.value = 1;
      } else if (eclipse) {
        shadow.uShadowOccluderPos.value[0].copy(sunDir).multiplyScalar(10).add(at);
        shadow.uShadowOccluderRadius.value[0] = 1;
        shadow.uShadowOccluderCount.value = 1;
      }
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      mesh.position.copy(at);
      mesh.rotation.x = -Math.PI / 2;           // normal +Y = local up
      mesh.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), tilt * Math.PI / 180); // +tilt leans away from the Sun
      mesh.updateMatrixWorld();
      scene.add(sun, sun.target, mesh);
      const n = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
      const camera = new THREE.PerspectiveCamera(40, 1, 1e-5, 1);
      camera.position.copy(at).addScaledVector(n, 0.0006);
      camera.up.set(0, 0, 1);
      camera.lookAt(at);
      T.viewAtmosphereFrom(apu, camera.position);
      if (terms === 'none') apu.uAPLightingTerms.value.set(0, 0);
      else T.setAtmosphereLightingTerms(apu, terms);
      asIs.surfaceAsIs.value = baked;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      material.dispose();
      return read();
    }
    const el = 30, mu = Math.sin(el * Math.PI / 180), scale = 0.5 / Math.PI * 2; // albedo/π × Sun colour
    const parts = Object.fromEntries(['total', 'direct', 'sky', 'none'].map(t => [t, shade({ elevation: el, terms: t })]));
    const skyOnly = (o) => shade({ ...o, terms: 'sky' }) - shade({ ...o, terms: 'none' });
    out.render.decomposition = parts;
    out.render.sky = { horizontal: skyOnly({ elevation: el }), horizontalExpected: scale * evalLUT(mu, 0, [0, 1])[2],
      sunwardWall: skyOnly({ elevation: el, tilt: -90 }), sunwardWallExpected: scale * evalLUT(mu, 0, [1, 0])[2],
      antiSunWall: skyOnly({ elevation: el, tilt: 90 }), antiSunWallExpected: scale * evalLUT(mu, 0, [-1, 0])[2] };
    out.render.bakedTotal = shade({ elevation: el, baked: 1, terms: 'total' });
    out.render.bakedDirect = shade({ elevation: el, baked: 1, terms: 'direct' });
    out.render.night = shade({ elevation: -30, terms: 'sky' });
    out.render.model = {
      total: shade({ elevation: el, kind: 'model' }),
      sky: shade({ elevation: el, kind: 'model', terms: 'sky' }),
      direct: shade({ elevation: el, kind: 'model', terms: 'direct' }),
      terrainShadowedTotal: shade({ elevation: el, kind: 'model', terrainVisibility: 0 }),
      terrainShadowedDirect: shade({ elevation: el, kind: 'model', terrainVisibility: 0, terms: 'direct' }),
      eclipsedTotal: shade({ elevation: el, kind: 'model', eclipse: true }),
    };
    // A model 10 km up as the Sun sets behind the planet (eclipse occluder = the planet). The
    // direct Sun's extinction follows the ray to the Sun's centre; this sweeps the penumbra
    // across the limb, where that central ray starts passing through the solid planet.
    const high = new THREE.Vector3(0, radius + 10, 0), dip = -Math.acos(radius / (radius + 10)) * 180 / Math.PI;
    // Through a tenth of Earth's air: through all of it, no blue is left well before the limb.
    const tenth = v => v.map(x => x / 10), thin = { ...model, rayleigh: { ...model.rayleigh, scattering: tenth(model.rayleigh.scattering) },
      mie: { ...model.mie, scattering: tenth(model.mie.scattering), extinction: tenth(model.mie.extinction) },
      absorption: model.absorption && { ...model.absorption, extinction: tenth(model.absorption.extinction) } };
    const air = u => Object.entries(u).filter(([key]) => key.startsWith('uAtm')).map(([key, uniform]) => [key, uniform.value]);
    const full = air(apu), setAir = values => { for (const [key, value] of values) apu[key].value = value; };
    setAir(air(T.makeAerialPerspectiveUniforms(thin, radius, 1, T.buildTransmittanceLUT(renderer, thin, radius).texture)));
    out.render.penumbra = Array.from({ length: 41 }, (_, i) => {
      const elevation = dip + 1 - i * 0.05;
      return { elevation, direct: shade({ elevation, kind: 'model', terms: 'direct', tilt: -90, at: high, // a sunward wall
        occluder: { pos: new THREE.Vector3(), radius } }) };
    });
    out.render.penumbraDip = dip;
    setAir(full);

    // ---- Displayed sky against displayed ground, through the canvas (Sun 30 deg) ----
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    T.applySceneExposure(renderer);
    const sceneBuffer = new T.SceneBuffer(renderer, { samples: 0 });
    out.displayed = {};
    for (const [name, au] of [['Earth', 1], ['Mars', 1.52], ['Titan', 9.58]]) {
      const { model, radius, trans, ms, sky } = luts[name];
      const shell = new T.AtmosphereMesh(radius, T.getAtmospherePreset(name), renderer);
      shell.scale.setScalar(shell.shellRadius);
      shell.updateMatrixWorld(true);
      const e = 30 * Math.PI / 180, look5 = 5 * Math.PI / 180;
      const sunAt = new THREE.Vector3(Math.cos(e), Math.sin(e), 0).multiplyScalar(au * 149597870);
      const eye = new THREE.Vector3(0, radius + 0.002, 0);
      const patch = (scene, camera) => {
        sceneBuffer.bind();
        renderer.render(scene, camera);
        sceneBuffer.present();
        const n = 64, px = new Uint8Array(n * n * 4), sum = [0, 0, 0];
        gl.readPixels(96, 96, n, n, gl.RGBA, gl.UNSIGNED_BYTE, px);
        for (let i = 0; i < px.length; i++) if (i % 4 < 3) sum[i % 4] += THREE.MathUtils.clamp(new THREE.Color().setRGB(px[i] / 255, 0, 0, THREE.SRGBColorSpace).r, 0, 1);
        return sum.map(v => v / (n * n));
      };
      const skyScene = new THREE.Scene(); skyScene.add(shell);
      const skyCamera = new THREE.PerspectiveCamera(1, 1, 1e-3, 1e7);
      skyCamera.position.copy(eye);
      skyCamera.lookAt(eye.clone().add(new THREE.Vector3(0, Math.sin(look5), Math.cos(look5)))); // across the Sun's azimuth, 5 deg up
      skyCamera.updateMatrixWorld();
      shell.update(eye, sunAt, [], new THREE.Vector3(), 695000, shell.shellRadius);
      const skyShown = patch(skyScene, skyCamera);

      const u = T.makeAerialPerspectiveUniforms(model, radius, 1, trans.texture);
      u.uAPMultiScatterLUT.value = ms; u.uAPSkyIrradianceLUT.value = sky.texture; u.uAPHasSkyIrradiance.value = true;
      u.uAPPlanetRadius.value = radius; u.uAPShellRadius.value = radius + model.heightKm; u.uAPStrength.value = 1;
      u.uAPSunWorldPos.value.copy(sunAt);
      const material = new THREE.MeshLambertMaterial({ color: new THREE.Color(0.25, 0.25, 0.25) });
      material.onBeforeCompile = shader => T.injectAerialPerspectiveIntoShader(shader, u);
      const groundScene = new THREE.Scene();
      const light = new THREE.DirectionalLight(0xffffff, 2);
      light.position.copy(sunAt); light.target.position.copy(eye);
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      plane.position.copy(eye); plane.rotation.x = -Math.PI / 2;
      groundScene.add(light, light.target, plane);
      const down = new THREE.PerspectiveCamera(40, 1, 1e-5, 1);
      down.position.copy(eye).y += 0.0006; down.up.set(0, 0, 1); down.lookAt(eye);
      T.viewAtmosphereFrom(u, down.position);
      out.displayed[name] = { sky: skyShown, ground: patch(groundScene, down) };
      shell.dispose(); material.dispose();
    }
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    sceneBuffer.dispose();

    // ---- Cost: a 1920x1080 ground-like quad with and without the sky lookup ----
    const big = new THREE.WebGLRenderTarget(1920, 1080, { type: THREE.HalfFloatType });
    const material = new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 1 });
    material.onBeforeCompile = shader => T.injectAerialPerspectiveIntoShader(shader, apu);
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(1e5, 1e5, 0).add(ground); sun.target.position.copy(ground);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.position.copy(ground); mesh.rotation.x = -Math.PI / 2; mesh.updateMatrixWorld();
    scene.add(sun, sun.target, mesh);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 1e-3, 10);
    camera.position.copy(ground).add(new THREE.Vector3(0, 0.3, 0)); camera.up.set(0, 0, 1); camera.lookAt(ground);
    T.setAtmosphereLightingTerms(apu, 'total');
    const frame = (hasSky) => {
      apu.uAPHasSkyIrradiance.value = hasSky;
      renderer.setRenderTarget(big);
      const t0 = performance.now();
      for (let i = 0; i < 10; i++) renderer.render(scene, camera);
      sync(big);
      renderer.setRenderTarget(null);
      return (performance.now() - t0) / 10;
    };
    frame(true); frame(false); // compile + warm
    const samples = { withSky: [], withoutSky: [] };
    for (let k = 0; k < 5; k++) { samples.withSky.push(frame(true)); samples.withoutSky.push(frame(false)); }
    const median = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
    out.timing = { frameMsWithSky: median(samples.withSky), frameMsWithoutSky: median(samples.withoutSky), pixels: 1920 * 1080,
      lutBuildMs: Object.fromEntries(Object.entries(out.bodies).filter(([, b]) => b.buildMs).map(([n, b]) => [n, b.buildMs])) };
    return out;
  }, { ELEVATIONS, DIRECTIONAL_ELEVATIONS, NORMALS });

  await writeFile(`${output}/sky-irradiance.json`, JSON.stringify(result, null, 2));
  assert.deepEqual(errors, []);

  const fmt = v => v.map(x => x.toFixed(4)).join(' ');
  for (const [name, body] of Object.entries(result.bodies)) {
    if (!body.cases) continue;
    console.log(`${name}   elev   direct RGB               sky RGB                  sky/total (G)`);
    for (const c of body.cases) {
      console.log(`  ${String(c.elevation).padStart(4)}°   ${fmt(c.direct)}   ${fmt(c.sky)}   ${(c.sky[1] / Math.max(1e-9, c.total[1])).toFixed(3)}`);
    }
  }
  console.log('\nDirectional sky irradiance relative to horizontal (green): reference / order-2 LUT / isotropic dome');
  for (const [name, rows] of Object.entries(result.directional)) {
    for (const row of rows) {
      console.log(`${name} ${String(row.elevation).padStart(3)}°  ` + row.normals.map(n =>
        `${n.label} ${n.reference.toFixed(2)}/${n.directional.toFixed(2)}/${n.isotropic.toFixed(2)}`).join('  '));
    }
  }
  for (const [name, rows] of Object.entries(result.altitude)) {
    console.log(`${name} altitude (Sun 30°): ` + rows.filter((_, i) => i % 400 === 0 || i === 1999).map(r =>
      `${r.altitudeKm.toFixed(0)} km ${r.horizontal.toExponential(2)}/${r.wall.toExponential(2)}`).join('  '));
  }
  // Lit ground of albedo 0.25 vs sky, physical (radiance per unit solar irradiance) and as displayed:
  // measured on the canvas through the shared response, decoded from sRGB and averaged over the dither.
  console.log('\nGround-level sky radiance vs lit ground (green, sr^-1 per unit solar irradiance)');
  for (const [name, rows] of Object.entries(result.radiance)) for (const row of rows) {
    const ground = 0.25 * (row.directHorizontal[1] + row.skyHorizontal[1]) / Math.PI;
    const sky = row.horizonCross[1];
    const measured = row.elevation === 30 ? result.displayed[name] : null;
    const shown = measured && measured.sky[1] / measured.ground[1];
    console.log(`${name} Sun ${String(row.elevation).padStart(3)}°  zenith ${row.zenith[1].toExponential(2)}  horizon sun/cross/anti ${row.horizonSunward[1].toExponential(2)}/${sky.toExponential(2)}/${row.horizonAntiSun[1].toExponential(2)}`
      + `  ground(0.25) ${ground.toExponential(2)}  cross-horizon sky/ground physical ${(sky / ground).toFixed(2)}${shown ? ` displayed ${shown.toFixed(2)}` : ''}`);
    if (shown) {
      assert.ok(Math.abs(shown / (sky / ground) - 1) < 0.05, `${name}: displayed sky/ground ${shown} equals the physical ${sky / ground}`);
      // Earth's follows its air of continental clean haze; an independent path tracer gives 1.49 (scripts/atmosphere-reference.mjs):
      // near a hazy horizon the isotropic table for further scattering is about an eighth too dark. See docs/atmosphere-presets.md.
      assert.ok(Math.abs(sky / ground / { Earth: 1.30, Mars: 1.23, Titan: 1.42 }[name] - 1) < 0.02, `${name}: physical ratio ${sky / ground} moved`);
    }
  }
  console.log('\nrender', JSON.stringify(result.render));
  console.log('timing', JSON.stringify(result.timing), 'on', result.gpu);

  const at = (name, el) => result.bodies[name].cases.find(c => c.elevation === el);
  for (const name of ['Earth', 'Mars', 'Titan']) {
    const cases = result.bodies[name].cases;
    for (const c of cases) for (const v of c.sky) assert.ok(Number.isFinite(v) && v >= 0, `${name} ${c.elevation}° sky finite`);
    // Smooth and explainable: sky irradiance never rises as the Sun sinks.
    for (let i = 1; i < cases.length; i++) {
      assert.ok(cases[i].sky[1] <= cases[i - 1].sky[1] * 1.02 + 1e-5, `${name} sky monotonic at ${cases[i].elevation}°`);
    }
    // Night: a Sun 30° below the horizon leaves essentially no sky light.
    assert.ok(at(name, -30).sky[1] < 1e-3 * at(name, 90).sky[1] + 1e-5, `${name} night sky`);
    // Sunset: no direct Sun, sky still lit.
    assert.ok(at(name, 0).direct[1] === 0 && at(name, 0).sky[1] > 0, `${name} sunset sky`);

    // Directional fit: within 10% of horizontal irradiance for every receiver,
    // and much closer than the isotropic dome where the sky is anisotropic.
    let worstDirectional = 0, worstIsotropic = 0;
    for (const row of result.directional[name]) for (const n of row.normals) {
      worstDirectional = Math.max(worstDirectional, Math.abs(n.directional - n.reference));
      worstIsotropic = Math.max(worstIsotropic, Math.abs(n.isotropic - n.reference));
    }
    console.log(`${name}: worst error vs reference, fraction of horizontal: order-2 ${worstDirectional.toFixed(3)}, isotropic ${worstIsotropic.toFixed(3)}`);
    assert.ok(worstDirectional < 0.1, `${name} order-2 sky within 10% of horizontal: ${worstDirectional}`);
    assert.ok(worstIsotropic > 2 * worstDirectional, `${name} directional improves on isotropic: ${worstDirectional} vs ${worstIsotropic}`);
    const low = result.directional[name].find(r => r.elevation === 10).normals;
    const sunward = low.find(n => n.label === '30° sunward'), anti = low.find(n => n.label === '30° anti-sun');
    assert.ok((sunward.directional - anti.directional) * (sunward.reference - anti.reference) > 0,
      `${name} sunward/anti-sun ordering follows the reference`);

    // Altitude: continuous, and zero at the shell top where the shader stops evaluating.
    const alt = result.altitude[name];
    assert.ok(alt.at(-1).horizontal < 1e-3 * alt[0].horizontal && alt.at(-1).wall < 1e-3 * alt[0].wall, `${name} sky vanishes at the shell`);
    for (let i = 1; i < alt.length; i++) {
      // No step. Samples are 0.05% of the height apart, well under what the lowest haze (1.2 km on Earth) takes to thin by 10%.
      for (const key of ['horizontal', 'wall']) {
        assert.ok(Math.abs(alt[i][key] - alt[i - 1][key]) < 0.1 * alt[i - 1][key] + 1e-3 * alt[0][key],
          `${name} ${key} sky continuous at ${alt[i].altitudeKm} km`);
      }
    }
  }
  const earthNoon = at('Earth', 90);
  // Earth's preset is optically thin: zenith-Sun sky light is close to what one scattering sends down.
  const earthFraction = earthNoon.sky[1] / earthNoon.total[1];
  for (let c = 0; c < 3; c++) {
    const ratio = earthNoon.sky[c] / result.bodies.Earth.tauDown[c];
    assert.ok(ratio > 0.8 && ratio < 1.25, `Earth noon sky vs thin-atmosphere estimate, channel ${c}: ${ratio}`);
  }
  assert.ok(earthNoon.sky[2] > earthNoon.sky[0], 'Earth sky is blue');
  const marsNoon = at('Mars', 90);
  assert.ok(marsNoon.sky[0] > marsNoon.sky[2], 'Mars dust sky is red');
  // Titan's haze makes diffuse light a much larger share than on Earth.
  const titanNoon = at('Titan', 90);
  assert.ok(titanNoon.sky[1] / titanNoon.total[1] > earthFraction, 'Titan more diffuse than Earth');
  assert.equal(result.bodies.Moon.preset, null, 'Moon has no atmosphere, so no sky term');

  const r = result.render;
  const d = r.decomposition;
  assert.ok(d.none < 1e-6, `no ambient or other light in the linear measurement: ${d.none}`);
  assert.ok(Math.abs(d.total - (d.direct + d.sky)) < 1e-3 * d.total, 'direct + sky = total');
  for (const key of ['horizontal', 'sunwardWall', 'antiSunWall']) {
    assert.ok(Math.abs(r.sky[key] / r.sky[key + 'Expected'] - 1) < 0.05, `rendered ${key} sky ${r.sky[key]} vs LUT ${r.sky[key + 'Expected']}`);
  }
  assert.ok(r.sky.sunwardWall > r.sky.antiSunWall, 'sunward wall gets more sky light');
  assert.ok(Math.abs(r.bakedTotal - r.bakedDirect) < 1e-5, 'no sky light on illumination-baked pixels');
  const m = r.model;
  assert.ok(Math.abs(m.sky / r.sky.horizontal - 1) < 0.05, 'models get the same sky light as terrain');
  assert.ok(m.terrainShadowedDirect < 1e-6 && Math.abs(m.terrainShadowedTotal / m.sky - 1) < 1e-3,
    `terrain shadow removes the model's direct Sun and keeps its sky fill: ${JSON.stringify(m)}`);
  assert.ok(m.eclipsedTotal < 1e-3 * m.total, `eclipse darkens Sun and sky light together: ${m.eclipsedTotal}`);
  assert.ok(r.night < 1e-4, 'no sky light at night');
  const p = r.penumbra, peak = Math.max(...p.map(x => x.direct));
  console.log('model penumbra (Sun elevation from the limb, direct):', p.filter((_, i) => i % 2 === 0)
    .map(x => `${(x.elevation - r.penumbraDip).toFixed(2)}°:${(x.direct / peak).toFixed(3)}`).join(' '));
  for (let i = 1; i < p.length; i++) {
    assert.ok(p[i].direct <= p[i - 1].direct * 1.001 + 1e-7, `penumbra monotonic at ${p[i].elevation}°`);
    assert.ok(p[i - 1].direct - p[i].direct < 0.25 * peak, `penumbra continuous at ${p[i].elevation}°`);
  }
  assert.ok(p.at(-1).direct < 1e-4 * peak, 'umbra is dark');
  console.log(`OK — JSON in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
