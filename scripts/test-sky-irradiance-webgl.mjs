/** Atmospheric sky irradiance (#209) under real WebGL.
 *
 * 1. Builds the production transmittance, multi-scatter and sky-irradiance LUTs
 *    for Earth, Mars and Titan and tabulates ground-level direct vs sky
 *    irradiance on a horizontal surface from midday through sunset to night.
 *    The airless Moon has no preset, so no LUT and no sky term.
 * 2. Renders a lit plane through the production surface injection and checks
 *    that the direct/sky/total debug decomposition is additive, that the sky
 *    term matches the LUT, falls with tilt as (1 + cos)/2, and never reaches an
 *    illumination-baked pixel, and that the model injection compiles.
 * 3. Reports LUT build time and per-frame cost of the sky lookup.
 *
 * CL_CHROMIUM=/usr/bin/chromium node scripts/test-sky-irradiance-webgl.mjs
 * CL_SKY_OUTPUT=/tmp/sky-irradiance selects the JSON directory.
 * Default software WebGL is repeatable acceptance evidence, not a benchmark;
 * CL_SKY_GPU=1 runs on the local GPU for timings.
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
    import { getAtmospherePreset } from '/packages/three/src/AtmosphereMesh.ts';
    import { buildTransmittanceLUT } from '/packages/three/src/TransmittanceLUT.ts';
    import { buildMultiScatterLUT } from '/packages/three/src/MultiScatterLUT.ts';
    import { buildSkyIrradianceLUT, SKY_IRRADIANCE_LUT_WIDTH as W, SKY_IRRADIANCE_LUT_HEIGHT as H } from '/packages/three/src/SkyIrradianceLUT.ts';
    import { makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, setAtmosphereLightingTerms } from '/packages/three/src/AerialPerspective.ts';
    import { injectShadowIntoShader, makeShadowUniforms } from '/packages/three/src/EclipseShadow.ts';
    import { injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms } from '/packages/three/src/SurfaceIllumination.ts';
    window.skyTest = { THREE, normalizeAtmosphere, transmittanceToSpace, getAtmospherePreset, buildTransmittanceLUT, buildMultiScatterLUT,
      buildSkyIrradianceLUT, W, H, makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader,
      setAtmosphereLightingTerms, injectShadowIntoShader, makeShadowUniforms, injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});

const ELEVATIONS = [90, 60, 30, 10, 3, 0, -3, -6, -12, -30];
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
  const result = await page.evaluate((ELEVATIONS) => {
    const T = window.skyTest, { THREE } = T;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const out = { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), bodies: {}, render: {}, timing: {} };
    const RADII = { Earth: 6378.1, Mars: 3389.5, Titan: 2574.7 };
    const luts = {};

    for (const [name, radius] of Object.entries(RADII)) {
      const model = T.normalizeAtmosphere(T.getAtmospherePreset(name));
      const t0 = performance.now();
      const trans = T.buildTransmittanceLUT(renderer, model, radius);
      const ms = T.buildMultiScatterLUT(renderer, model, radius, radius + model.heightKm, trans.texture);
      const sky = T.buildSkyIrradianceLUT(renderer, model, radius, trans.texture, ms);
      const px = new Uint16Array(T.W * T.H * 4);
      renderer.readRenderTargetPixels(sky, 0, 0, T.W, T.H, px);
      const buildMs = performance.now() - t0;
      const row = Array.from({ length: T.W }, (_, i) => [0, 1, 2].map(c => THREE.DataUtils.fromHalfFloat(px[i * 4 + c])));
      const skyAt = mu => { // ground row, linear in u like the GPU filter
        const x = Math.min(T.W - 1, Math.max(0, (mu * 0.5 + 0.5) * T.W - 0.5));
        const i = Math.floor(x), f = x - i, j = Math.min(T.W - 1, i + 1);
        return [0, 1, 2].map(c => row[i][c] * (1 - f) + row[j][c] * f);
      };
      const altitude = (0.5 / T.H) ** 2 * model.heightKm; // ground-row texel centre
      const cases = ELEVATIONS.map(el => {
        const mu = Math.sin(el * Math.PI / 180);
        const t = T.transmittanceToSpace(model, radius, [0, radius + altitude, 0], [Math.cos(el * Math.PI / 180), mu, 0]);
        const direct = t.map(v => v * Math.max(0, mu));
        const s = skyAt(mu);
        return { elevation: el, direct, sky: s, total: direct.map((d, c) => d + s[c]) };
      });
      // Optically thin estimate of zenith-Sun sky light: half the scattered column goes down.
      const tauHalf = [0, 1, 2].map(c => (model.rayleigh.scattering[c] * model.rayleigh.scaleHeightKm
        + model.mie.scattering[c] * model.mie.scaleHeightKm) / 2);
      out.bodies[name] = { buildMs, cases, tauHalf };
      luts[name] = { model, radius, trans, ms, sky, skyAt };
    }
    out.bodies.Moon = { preset: T.getAtmospherePreset('Moon') };

    // ---- Surface render through the production injection (Earth) ----
    const { model, radius, trans, ms, sky, skyAt } = luts.Earth;
    const apu = T.makeAerialPerspectiveUniforms(model, radius, 1, trans.texture);
    apu.uAPMultiScatterLUT.value = ms;
    apu.uAPSkyIrradianceLUT.value = sky.texture;
    apu.uAPHasSkyIrradiance.value = true;
    apu.uAPPlanetRadius.value = radius;
    apu.uAPShellRadius.value = radius + model.heightKm;
    apu.uAPStrength.value = 1;
    const g = model.mie.g; apu.uAPMieK.value = 1.55 * g - 0.55 * g ** 3;
    const target = new THREE.WebGLRenderTarget(64, 64, { type: THREE.FloatType });
    const ground = new THREE.Vector3(0, radius + 0.02, 0);
    const read = () => {
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px);
      let sum = 0, n = 0;
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) { sum += px[(y * 64 + x) * 4 + 2]; n++; }
      return sum / n; // blue channel: the sky's strongest
    };
    const asIs = T.createSurfaceAsIsUniforms('flood');
    function shade({ elevation, tilt = 0, terms = 'total', baked = 0, kind = 'surface' }) {
      const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0 });
      material.onBeforeCompile = shader => {
        if (kind === 'model') {
          T.injectShadowIntoShader(shader, T.makeShadowUniforms());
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
      sun.position.set(Math.cos(e), Math.sin(e), 0).multiplyScalar(1e5).add(ground);
      sun.target.position.copy(ground);
      apu.uAPSunWorldPos.value.copy(sun.position);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      mesh.position.copy(ground);
      mesh.rotation.x = -Math.PI / 2;           // normal +Y = local up
      mesh.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), tilt * Math.PI / 180);
      mesh.updateMatrixWorld();
      scene.add(sun, sun.target, mesh);
      const n = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
      const camera = new THREE.PerspectiveCamera(40, 1, 1e-3, 10);
      camera.position.copy(ground).addScaledVector(n, 0.6);
      camera.up.set(0, 0, 1);
      camera.lookAt(ground);
      apu.uAPCameraWorldPos.value.copy(camera.position);
      if (terms === 'none') apu.uAPLightingTerms.value.set(0, 0);
      else T.setAtmosphereLightingTerms(apu, terms);
      asIs.surfaceAsIs.value = baked;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      material.dispose();
      return read();
    }
    const el = 30, albedoOverPi = 0.5 / Math.PI, sunColor = 2;
    const parts = Object.fromEntries(['total', 'direct', 'sky', 'none'].map(t => [t, shade({ elevation: el, terms: t })]));
    out.render.decomposition = parts;
    out.render.skyExpected = albedoOverPi * sunColor * skyAt(Math.sin(el * Math.PI / 180))[2];
    out.render.skyTilted90 = shade({ elevation: el, tilt: 90, terms: 'sky' }) - shade({ elevation: el, tilt: 90, terms: 'none' });
    out.render.bakedTotal = shade({ elevation: el, baked: 1, terms: 'total' });
    out.render.bakedDirect = shade({ elevation: el, baked: 1, terms: 'direct' });
    out.render.modelSky = shade({ elevation: el, terms: 'sky', kind: 'model' });
    out.render.night = shade({ elevation: -30, terms: 'sky' });

    // ---- Cost: a full-target globe-like quad with and without the sky lookup ----
    const big = new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType });
    const material = new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 1 });
    material.onBeforeCompile = shader => T.injectAerialPerspectiveIntoShader(shader, apu);
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(1e5, 1e5, 0).add(ground); sun.target.position.copy(ground);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.position.copy(ground); mesh.rotation.x = -Math.PI / 2; mesh.updateMatrixWorld();
    scene.add(sun, sun.target, mesh);
    const camera = new THREE.PerspectiveCamera(60, 1, 1e-3, 10);
    camera.position.copy(ground).add(new THREE.Vector3(0, 0.4, 0)); camera.up.set(0, 0, 1); camera.lookAt(ground);
    T.setAtmosphereLightingTerms(apu, 'total');
    const frame = (hasSky) => {
      apu.uAPHasSkyIrradiance.value = hasSky;
      renderer.setRenderTarget(big);
      const t0 = performance.now();
      for (let i = 0; i < 20; i++) renderer.render(scene, camera);
      renderer.readRenderTargetPixels(big, 0, 0, 1, 1, new Uint16Array(4)); // forces completion
      renderer.setRenderTarget(null);
      return (performance.now() - t0) / 20;
    };
    frame(true); frame(false); // compile + warm
    const samples = { withSky: [], withoutSky: [] };
    for (let k = 0; k < 5; k++) { samples.withSky.push(frame(true)); samples.withoutSky.push(frame(false)); }
    const median = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
    out.timing = { frameMsWithSky: median(samples.withSky), frameMsWithoutSky: median(samples.withoutSky), pixels: 512 * 512,
      lutBuildMs: Object.fromEntries(Object.entries(out.bodies).filter(([, b]) => b.buildMs).map(([n, b]) => [n, b.buildMs])) };
    return out;
  }, ELEVATIONS);

  await writeFile(`${output}/sky-irradiance.json`, JSON.stringify(result, null, 2));
  assert.deepEqual(errors, []);

  const fmt = v => v.map(x => x.toFixed(4)).join(' ');
  for (const [name, body] of Object.entries(result.bodies)) {
    if (!body.cases) continue;
    console.log(`${name} (LUT ${body.buildMs.toFixed(0)} ms)   elev   direct RGB               sky RGB                  sky/total (G)`);
    for (const c of body.cases) {
      console.log(`  ${String(c.elevation).padStart(4)}°   ${fmt(c.direct)}   ${fmt(c.sky)}   ${(c.sky[1] / Math.max(1e-9, c.total[1])).toFixed(3)}`);
    }
  }
  console.log('render', JSON.stringify(result.render));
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
  }
  const earthNoon = at('Earth', 90);
  // Earth's preset is optically thin: zenith-Sun sky light is close to half its scattering depth.
  // (Its absolute level follows the #134 calibration of the preset, not this lighting model.)
  const earthFraction = earthNoon.sky[1] / earthNoon.total[1];
  for (let c = 0; c < 3; c++) {
    const ratio = earthNoon.sky[c] / result.bodies.Earth.tauHalf[c];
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
  assert.ok(Math.abs((d.total - d.none) - ((d.direct - d.none) + (d.sky - d.none))) < 1e-3 * d.total, 'direct + sky = total');
  const skyRendered = d.sky - d.none;
  assert.ok(Math.abs(skyRendered / r.skyExpected - 1) < 0.05, `rendered sky ${skyRendered} vs LUT ${r.skyExpected}`);
  assert.ok(Math.abs(r.skyTilted90 / skyRendered - 0.5) < 0.05, `vertical wall sees half the dome: ${r.skyTilted90 / skyRendered}`);
  assert.ok(Math.abs(r.bakedTotal - r.bakedDirect) < 1e-5, 'no sky light on illumination-baked pixels');
  assert.ok(Math.abs(r.modelSky / skyRendered - 1) < 0.05, 'models get the same sky light as terrain');
  assert.ok(r.night < 1e-4, 'no sky light at night');
  console.log(`OK — JSON in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
