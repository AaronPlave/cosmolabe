/** The atmosphere LUT atlas (#428) under real WebGL.
 *
 * Aerial perspective injected into terrain, body and model shaders samples the
 * transmittance, multiple-scattering and sky-irradiance tables. With the atlas
 * those programs read all three through one sampler. For Earth and Mars, with
 * the production AtmosphereMesh tables:
 *
 * 1. The atlas holds each table texel for texel: every half float read back
 *    from its rect equals the table's own.
 * 2. The same scenes rendered through the production injections with the
 *    separate tables (legacy uniforms) and with the atlas (its uniforms, the
 *    separate tables unset) give the same float pixels: a globe from orbit
 *    across the terminator (injectAerialPerspectiveIntoShader, globe
 *    endpoints), a curved terrain patch with relief seen from 1.5 km at a low
 *    and a high Sun, and a model near the ground (eclipse injection, then
 *    injectAtmosphericLightingIntoShader, as BodyMesh does). Each scene's
 *    aerial perspective or atmospheric lighting changes the picture, so the
 *    lookups are exercised.
 * 3. The linked atlas programs use two fewer sampler units than the legacy ones
 *    (one fewer for models, which have no multiple-scattering lookup), and the
 *    two variants link as separate programs (the cache key includes the choice).
 *
 * Building the atlas leaves the renderer's target and autoClear as they were.
 *
 *   node scripts/test-atmosphere-lut-atlas-webgl.mjs     (CL_CHROMIUM=/path to override the browser)
 *   CL_ATLAS_OUTPUT=/tmp/atmosphere-lut-atlas selects the JSON directory.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = process.env.CL_ATLAS_OUTPUT ?? '/tmp/atmosphere-lut-atlas';
await mkdir(output, { recursive: true });
const server = await createServer({ configFile: false, root, cacheDir: `${root}/node_modules/.vite-lut-atlas`, logLevel: 'warn', server: { host: '127.0.0.1', port: 0 }, appType: 'custom' });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="64" height="64"></canvas><script type="module">
    import * as THREE from 'three';
    import { AtmosphereMesh, getAtmospherePreset } from '/packages/three/src/AtmosphereMesh.ts';
    import { makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader,
      aerialPerspectiveCacheKey, atmosphereLUTAtlasCacheKey } from '/packages/three/src/AerialPerspective.ts';
    import { injectShadowIntoShader, makeShadowUniforms } from '/packages/three/src/EclipseShadow.ts';
    window.atlasTest = { THREE, AtmosphereMesh, getAtmospherePreset, makeAerialPerspectiveUniforms, injectAerialPerspectiveIntoShader,
      injectAtmosphericLightingIntoShader, aerialPerspectiveCacheKey, atmosphereLUTAtlasCacheKey, injectShadowIntoShader, makeShadowUniforms };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});

const BODIES = [['Earth', 6378.1], ['Mars', 3389.5]];
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.atlasTest);
  const result = await page.evaluate((BODIES) => {
    const T = window.atlasTest, { THREE } = T;
    const DEG = Math.PI / 180;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    const gl = renderer.getContext();
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Float readback unavailable');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const out = { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), bodies: {} };

    const samplerTypes = new Set([gl.SAMPLER_2D, gl.SAMPLER_CUBE, gl.SAMPLER_3D, gl.SAMPLER_2D_ARRAY,
      gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_CUBE_SHADOW, gl.INT_SAMPLER_2D,
      gl.UNSIGNED_INT_SAMPLER_2D, gl.INT_SAMPLER_2D_ARRAY, gl.UNSIGNED_INT_SAMPLER_2D_ARRAY]);
    /** Active sampler units of a material's linked program (arrays count per element), and their names. */
    const samplers = material => {
      const program = renderer.properties.get(material).currentProgram?.program;
      if (!program) return null;
      const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS), names = [];
      let units = 0;
      for (let i = 0; i < n; i++) {
        const u = gl.getActiveUniform(program, i);
        if (samplerTypes.has(u.type)) { units += u.size; names.push(u.size > 1 ? `${u.name}×${u.size}` : u.name); }
      }
      return { units, names: names.sort(), linked: !!gl.getProgramParameter(program, gl.LINK_STATUS) };
    };

    // ---- Texel-for-texel readback of any texture region into a float target ----
    const quadScene = new THREE.Scene(), quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    const dumpMaterial = new THREE.ShaderMaterial({
      uniforms: { uTex: { value: null }, uOrigin: { value: new THREE.Vector2() } },
      vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `precision highp float; precision highp sampler2D;
        uniform sampler2D uTex; uniform vec2 uOrigin;
        void main() { gl_FragColor = texelFetch(uTex, ivec2(gl_FragCoord.xy + uOrigin), 0); }`,
      blending: THREE.NoBlending, depthTest: false, depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), dumpMaterial);
    quad.frustumCulled = false;
    quadScene.add(quad);
    const dump = (texture, x, y, w, h) => {
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: false });
      dumpMaterial.uniforms.uTex.value = texture;
      dumpMaterial.uniforms.uOrigin.value.set(x, y);
      renderer.setRenderTarget(rt);
      renderer.render(quadScene, quadCamera);
      const px = new Float32Array(w * h * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
      renderer.setRenderTarget(null);
      rt.dispose();
      return px;
    };

    const W = 96, H = 64;
    const target = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
    const read = (scene, camera) => {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, camera);
      const px = new Float32Array(W * H * 4);
      renderer.readRenderTargetPixels(target, 0, 0, W, H, px);
      renderer.setRenderTarget(null);
      return px;
    };
    /** Largest RGB difference of two frames, absolute and relative to each lit pixel, against the reference's peak. */
    const compare = (ref, test) => {
      let peak = 0, maxAbs = 0, maxRel = 0, lit = 0, finite = true, sumAbs = 0;
      for (let i = 0; i < ref.length; i++) if (i % 4 !== 3) peak = Math.max(peak, Math.abs(ref[i]));
      for (let p = 0; p < ref.length / 4; p++) {
        let litPixel = false;
        for (let c = 0; c < 3; c++) {
          const a = ref[p * 4 + c], b = test[p * 4 + c];
          if (!Number.isFinite(a) || !Number.isFinite(b)) finite = false;
          const d = Math.abs(a - b);
          maxAbs = Math.max(maxAbs, d);
          sumAbs += d;
          const m = Math.max(Math.abs(a), Math.abs(b));
          if (m > 1e-2 * peak) { maxRel = Math.max(maxRel, d / m); litPixel = true; }
        }
        if (litPixel) lit++;
      }
      return { peak, maxAbs, maxAbsOfPeak: peak > 0 ? maxAbs / peak : 0, maxRel, meanAbsOfPeak: peak > 0 ? sumAbs / (ref.length * 0.75) / peak : 0,
        litFraction: lit / (ref.length / 4), finite };
    };

    for (const [name, radius] of BODIES) {
      const body = out.bodies[name] = { cases: {} };
      const previousTarget = new THREE.WebGLRenderTarget(1, 1);
      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = true;
      const atm = new T.AtmosphereMesh(radius, T.getAtmospherePreset(name), renderer);
      body.rendererStateKept = renderer.getRenderTarget() === previousTarget && renderer.autoClear === true;
      renderer.setRenderTarget(null);
      previousTarget.dispose();
      const atlas = atm.lutAtlas;
      if (!atlas) throw new Error(`${name}: no LUT atlas`);
      body.atlasSize = [atlas.size.x, atlas.size.y];
      body.layout = atlas.layout;
      body.rects = { transmittance: atlas.transmittance.toArray(), multiScatter: atlas.multiScatter.toArray(), skyIrradiance: atlas.skyIrradiance.toArray() };

      // ---- 1. Atlas contents, texel for texel ----
      const sources = { transmittance: atm.transmittanceLUT, multiScatter: atm.multiScatterLUT, skyIrradiance: atm.skyIrradianceLUT };
      body.copy = {};
      for (const [table, texture] of Object.entries(sources)) {
        const { x, y, width, height } = atlas.layout[table];
        const own = dump(texture, 0, 0, width, height), packed = dump(atlas.texture, x, y, width, height);
        let mismatches = 0, nonZero = 0;
        for (let i = 0; i < own.length; i++) {
          if (!Object.is(own[i], packed[i])) mismatches++;
          if (i % 4 !== 3 && own[i] !== 0) nonZero++;
        }
        body.copy[table] = { size: [texture.image.width, texture.image.height], texels: width * height, mismatches, nonZero };
      }

      // ---- 2. Rendered parity: separate tables vs the atlas ----
      const model = atm.model, g = model.mie.g;
      const makeUniforms = useAtlas => {
        const u = T.makeAerialPerspectiveUniforms(model, radius, 1, atm.transmittanceLUT);
        u.uAPMultiScatterLUT.value = atm.multiScatterLUT;
        u.uAPSkyIrradianceLUT.value = atm.skyIrradianceLUT;
        u.uAPHasSkyIrradiance.value = true;
        u.uAPPlanetRadius.value = radius;
        u.uAPShellRadius.value = atm.shellRadius;
        u.uAPStrength.value = 1;
        u.uAPMieK.value = 1.55 * g - 0.55 * g ** 3;
        if (useAtlas) {
          atlas.bindUniforms(u);
          // The atlas variant must not depend on the separate tables at all.
          u.uAtmTransmittanceLUT.value = null;
          u.uAPMultiScatterLUT.value = null;
          u.uAPSkyIrradianceLUT.value = null;
        }
        return u;
      };
      const legacyU = makeUniforms(false), atlasU = makeUniforms(true);
      const keys = { legacy: T.aerialPerspectiveCacheKey(legacyU), atlas: T.aerialPerspectiveCacheKey(atlasU) };
      body.cacheKeys = keys;

      const surfaceMaterial = (u, projectGlobe) => {
        const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.45, 0.4, 0.35), roughness: 0.9, metalness: 0 });
        m.onBeforeCompile = shader => T.injectAerialPerspectiveIntoShader(shader, u, projectGlobe);
        m.customProgramCacheKey = () => `atlas-test-surface-${projectGlobe}` + T.aerialPerspectiveCacheKey(u);
        return m;
      };
      const modelMaterial = u => {
        const shadow = T.makeShadowUniforms();
        const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.6, 0.6, 0.6), roughness: 0.5, metalness: 0.2 });
        m.onBeforeCompile = shader => {
          T.injectShadowIntoShader(shader, shadow);
          T.injectAtmosphericLightingIntoShader(shader, u, true);
        };
        m.customProgramCacheKey = () => 'atlas-test-model' + T.atmosphereLUTAtlasCacheKey(u);
        return { material: m, shadow };
      };

      const sunAt = (scene, light, dir, site) => {
        light.position.copy(dir).multiplyScalar(1e5).add(site);
        light.target.position.copy(site);
        const sunPos = dir.clone().multiplyScalar(1.5e8);
        for (const u of [legacyU, atlasU]) u.uAPSunWorldPos.value.copy(sunPos);
        return sunPos;
      };
      const setCamera = camera => {
        camera.updateMatrixWorld(true);
        for (const u of [legacyU, atlasU]) u.uAPEye.value.copy(camera.position).applyMatrix4(u.uAPWorldToPlanet.value).multiplyScalar(u.uAPModelUnitScale.value);
      };
      /** Render one scene with each variant (and the legacy one without the atmosphere), compare, count samplers. */
      const runCase = (label, mesh, scene, camera, legacyMat, atlasMat, extra = {}) => {
        mesh.material = legacyMat;
        for (const u of [legacyU, atlasU]) u.uAPStrength.value = 0;
        const bare = read(scene, camera);
        for (const u of [legacyU, atlasU]) u.uAPStrength.value = 1;
        const legacy = read(scene, camera);
        mesh.material = atlasMat;
        const packed = read(scene, camera);
        const parity = compare(legacy, packed), effect = compare(legacy, bare);
        const legacySamplers = samplers(legacyMat), atlasSamplers = samplers(atlasMat);
        const separatePrograms = renderer.properties.get(legacyMat).currentProgram !== renderer.properties.get(atlasMat).currentProgram;
        body.cases[label] = { parity, atmosphereEffect: effect.maxAbsOfPeak, legacySamplers, atlasSamplers, separatePrograms, ...extra };
      };

      // Globe from orbit across the terminator (BodyMesh's globe: endpoints projected onto the reference sphere).
      {
        const scene = new THREE.Scene();
        const sun = new THREE.DirectionalLight(0xffffff, 2);
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 192, 96));
        scene.add(sun, sun.target, mesh);
        const camera = new THREE.PerspectiveCamera(30, W / H, radius * 0.05, radius * 10);
        camera.position.set(0, radius * 0.4, radius * 3);
        camera.lookAt(0, 0, 0);
        setCamera(camera);
        sunAt(scene, sun, new THREE.Vector3(Math.sin(100 * DEG), 0.15, Math.cos(100 * DEG)).normalize(), new THREE.Vector3());
        const legacyMat = surfaceMaterial(legacyU, true), atlasMat = surfaceMaterial(atlasU, true);
        runCase('globe from orbit, terminator', mesh, scene, camera, legacyMat, atlasMat);
        legacyMat.dispose(); atlasMat.dispose(); mesh.geometry.dispose();
      }

      // Curved terrain patch with relief, seen from 1.5 km towards the horizon.
      const relief = (x, y) => 0.6 * Math.sin(x * 0.15) * Math.cos(y * 0.11) + 0.3 * Math.sin(x * 0.5 + y * 0.3);
      const patch = new THREE.PlaneGeometry(320, 320, 128, 128);
      {
        const p = patch.attributes.position, v = new THREE.Vector3();
        for (let i = 0; i < p.count; i++) {
          const x = p.getX(i), y = p.getY(i);
          v.set(x, radius, -y).normalize().multiplyScalar(radius + relief(x, y));
          p.setXYZ(i, v.x, v.y, v.z);
        }
        patch.computeVertexNormals();
      }
      const site = new THREE.Vector3(0, radius + relief(0, 0), 0);
      for (const [label, elevation, azimuth] of [['terrain from 1.5 km, Sun 4°', 4, 20], ['terrain from 1.5 km, Sun 40°', 40, 150]]) {
        const scene = new THREE.Scene();
        const sun = new THREE.DirectionalLight(0xffffff, 2);
        const mesh = new THREE.Mesh(patch);
        scene.add(sun, sun.target, mesh);
        const camera = new THREE.PerspectiveCamera(60, W / H, 0.01, 2000);
        camera.position.copy(site).add(new THREE.Vector3(0, 1.5, 0));
        camera.up.set(0, 1, 0);
        camera.lookAt(camera.position.clone().add(new THREE.Vector3(Math.cos(-6 * DEG), Math.sin(-6 * DEG), 0)));
        setCamera(camera);
        const e = elevation * DEG, a = azimuth * DEG;
        sunAt(scene, sun, new THREE.Vector3(Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)), site);
        const legacyMat = surfaceMaterial(legacyU, false), atlasMat = surfaceMaterial(atlasU, false);
        runCase(label, mesh, scene, camera, legacyMat, atlasMat);
        legacyMat.dispose(); atlasMat.dispose();
      }

      // A model near the ground: incident light only, after the eclipse injection (BodyMesh's model path).
      {
        const scene = new THREE.Scene();
        const sun = new THREE.DirectionalLight(0xffffff, 2);
        const at = site.clone().add(new THREE.Vector3(0, 0.05, 0));
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.02, 48, 24));
        mesh.position.copy(at);
        scene.add(sun, sun.target, mesh);
        const camera = new THREE.PerspectiveCamera(40, W / H, 1e-3, 10);
        camera.position.copy(at).add(new THREE.Vector3(0.03, 0.015, 0.06));
        camera.up.set(0, 1, 0);
        camera.lookAt(at);
        setCamera(camera);
        const sunPos = sunAt(scene, sun, new THREE.Vector3(Math.cos(8 * DEG), Math.sin(8 * DEG), 0.2).normalize(), at);
        const legacy = modelMaterial(legacyU), packed = modelMaterial(atlasU);
        for (const s of [legacy.shadow, packed.shadow]) { s.uSunWorldPos.value.copy(sunPos); s.uSunRadius.value = 695700; }
        runCase('model near the ground, Sun 8°', mesh, scene, camera, legacy.material, packed.material, { model: true });
        legacy.material.dispose(); packed.material.dispose(); mesh.geometry.dispose();
      }
      patch.dispose();
      atm.dispose();
    }
    target.dispose();
    dumpMaterial.dispose();
    quad.geometry.dispose();
    renderer.dispose();
    return out;
  }, BODIES);

  await writeFile(`${output}/atmosphere-lut-atlas.json`, JSON.stringify(result, null, 2));
  console.log('GPU:', result.gpu);
  assert.deepEqual(errors, [], 'WebGL errors');
  const fmt = x => x.toExponential(2);
  for (const [name, body] of Object.entries(result.bodies)) {
    console.log(`${name}: atlas ${body.atlasSize.join('×')}`, JSON.stringify(body.layout));
    assert.ok(body.rendererStateKept, `${name}: building the atlas restores the render target and autoClear`);
    assert.deepEqual(body.atlasSize, [384, 80], `${name}: the production tables pack into 384×80`);
    for (const [table, c] of Object.entries(body.copy)) {
      console.log(`  ${table} ${c.size.join('×')}: ${c.mismatches} of ${c.texels * 4} values differ (${c.nonZero} non-zero RGB)`);
      assert.equal(c.mismatches, 0, `${name} ${table}: the atlas holds the table texel for texel`);
      assert.ok(c.nonZero > 0, `${name} ${table}: the table is not empty`);
    }
    assert.equal(body.cacheKeys.legacy, '', `${name}: legacy cache key`);
    assert.equal(body.cacheKeys.atlas, '_atlas', `${name}: atlas cache key`);
    for (const [label, c] of Object.entries(body.cases)) {
      const p = c.parity;
      console.log(`  ${label}: lit ${(p.litFraction * 100).toFixed(0)}%, peak ${fmt(p.peak)}, atlas vs separate tables max |Δ| ${fmt(p.maxAbs)}`
        + ` (${fmt(p.maxAbsOfPeak)} of peak, mean ${fmt(p.meanAbsOfPeak)}), max relative ${fmt(p.maxRel)}; atmosphere changes the frame by ${fmt(c.atmosphereEffect)} of peak;`
        + ` samplers ${c.legacySamplers?.units} → ${c.atlasSamplers?.units} (${c.legacySamplers?.names.join(' ')} → ${c.atlasSamplers?.names.join(' ')})`);
      assert.ok(p.finite, `${name} ${label}: finite pixels`);
      assert.ok(p.litFraction > 0.05, `${name} ${label}: the scene draws (${p.litFraction})`);
      assert.ok(c.atmosphereEffect > 0.01, `${name} ${label}: the atmosphere lookups change the frame (${c.atmosphereEffect})`);
      // Same tables, same texels: only filter coordinates rounded differently in the last bits can differ.
      assert.ok(p.maxAbsOfPeak < 1e-3, `${name} ${label}: atlas matches the separate tables (max |Δ| ${p.maxAbsOfPeak} of peak)`);
      assert.ok(p.maxRel < 5e-3, `${name} ${label}: atlas matches the separate tables per pixel (relative ${p.maxRel})`);
      assert.ok(c.legacySamplers?.linked && c.atlasSamplers?.linked, `${name} ${label}: both programs link`);
      assert.ok(c.separatePrograms, `${name} ${label}: the variants compile as separate programs`);
      // Models show the haze in front of them too, so all three programs sample every table.
      const tables = ['uAPMultiScatterLUT', 'uAPSkyIrradianceLUT', 'uAtmTransmittanceLUT'];
      for (const t of tables) {
        assert.ok(c.legacySamplers.names.includes(t), `${name} ${label}: legacy program samples ${t}`);
        assert.ok(!c.atlasSamplers.names.includes(t), `${name} ${label}: atlas program does not sample ${t}`);
      }
      assert.ok(c.atlasSamplers.names.includes('uAtmAtlas') && !c.legacySamplers.names.includes('uAtmAtlas'), `${name} ${label}: only the atlas program samples uAtmAtlas`);
      assert.equal(c.legacySamplers.units - c.atlasSamplers.units, tables.length - 1,
        `${name} ${label}: atlas program saves ${tables.length - 1} texture units`);
    }
  }
  console.log(`OK — JSON in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
