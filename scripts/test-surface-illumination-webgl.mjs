/** Actual terrain-tile shader hook (#204) under real WebGL: neutral-albedo sloped
 * planes against analytic cos(incidence), illumination-baked imagery against
 * double-lighting, flood against slope shading, program/variant counts, and night
 * (emitted-light) layers through the overlay and cube compositors.
 * CL_CHROMIUM=/usr/bin/chromium node scripts/test-surface-illumination-webgl.mjs
 * CL_ILLUM_OUTPUT=/tmp/surface-illumination selects the JSON/screenshot directory.
 * Software WebGL is repeatable acceptance evidence, not a hardware benchmark:
 * its timings are reported but carry no GPU or mobile claim.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = process.env.CL_ILLUM_OUTPUT ?? '/tmp/surface-illumination';
await mkdir(output, { recursive: true });
const server = await createServer({ configFile: false, root, cacheDir: `${root}/node_modules/.vite-illumination`, logLevel: 'warn',
  server: { host: '127.0.0.1', port: 0 }, appType: 'custom' });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="64" height="64"></canvas><script type="module">
    import * as THREE from 'three';
    import { injectAsIsDisplayIntoShader, injectOverlayAsIsIntoShader, declareSurfaceAsIs, createSurfaceAsIsUniforms, LIGHTING_MODES, applyLightingMode } from '/packages/three/src/SurfaceIllumination.ts';
    import { injectMatteSurfaceIntoShader, MATTE_SURFACE_CACHE_KEY } from '/packages/three/src/SurfaceMaterial.ts';
    import { CubeImageryLayer } from '/packages/three/src/CubeImageryLayer.ts';
    import { directionToTexel, imageryTileRect } from '/packages/three/src/surface/CubeImagery.ts';
    import { cubeFaceToDirection, cubeTileId } from '/packages/three/src/surface/CubeSphere.ts';
    window.cubeTest = { CubeImageryLayer, directionToTexel, imageryTileRect, cubeFaceToDirection, cubeTileId };
    // The installed library's own overlay compositor (an internal module, loaded from the package source).
    import { wrapOverlaysMaterial } from '/node_modules/3d-tiles-renderer/src/three/plugins/images/overlays/wrapOverlaysMaterial.js';
    window.illumTest = { THREE, injectAsIsDisplayIntoShader, injectOverlayAsIsIntoShader, wrapOverlaysMaterial, declareSurfaceAsIs, createSurfaceAsIsUniforms, LIGHTING_MODES, applyLightingMode, injectMatteSurfaceIntoShader, MATTE_SURFACE_CACHE_KEY };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.illumTest);
  const result = await page.evaluate(() => {
    const { THREE, injectAsIsDisplayIntoShader, injectOverlayAsIsIntoShader, wrapOverlaysMaterial, declareSurfaceAsIs, createSurfaceAsIsUniforms, applyLightingMode, injectMatteSurfaceIntoShader, MATTE_SURFACE_CACHE_KEY } = window.illumTest;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // linear readback
    renderer.toneMapping = THREE.NoToneMapping;
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Float readback unavailable');
    const target = new THREE.WebGLRenderTarget(64, 64, { type: THREE.FloatType });
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.set(0, 0, 3);
    const deg = d => d * Math.PI / 180;
    const asIsUniforms = createSurfaceAsIsUniforms('flood'); // flood: terminator gate off

    /** The production material: lit Standard material + the as-is hook. */
    function tileMaterial(albedo, matte = false) {
      const map = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      map.needsUpdate = true;
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(albedo, albedo, albedo), map, roughness: 1, metalness: 0 });
      m.onBeforeCompile = shader => {
        if (matte) injectMatteSurfaceIntoShader(shader);
        injectAsIsDisplayIntoShader(shader, asIsUniforms);
      };
      m.customProgramCacheKey = () => '_illum_v1' + (matte ? MATTE_SURFACE_CACHE_KEY : '');
      return m;
    }
    /** Mean linear red of the centre of a plane tilted `slope` toward +X, Sun at `elevation` above +X. */
    function shade({ albedo = 0.5, slope, elevation, mode = 'natural', asIs = 0, material, viewAngle = slope }) {
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight();
      const sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target);
      applyLightingMode(mode, ambient, sun);
      // Surface frame: up=+Z, tilt about Y so the normal leans toward +X.
      sun.position.set(Math.cos(deg(elevation)), 0, Math.sin(deg(elevation))).multiplyScalar(5);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material ?? tileMaterial(albedo));
      mesh.rotation.y = deg(slope);
      scene.add(mesh);
      // Default to a view along the plane's own normal.
      camera.position.set(Math.sin(deg(viewAngle)), 0, Math.cos(deg(viewAngle))).multiplyScalar(3);
      camera.lookAt(0, 0, 0);
      asIsUniforms.surfaceAsIs.value = asIs;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px);
      renderer.setRenderTarget(null);
      let sum = 0, n = 0;
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) { sum += px[(y * 64 + x) * 4]; n++; }
      return sum / n;
    }

    const out = { gpu, cases: [], baked: {}, flood: {}, programs: {}, timing: {}, perPixel: {}, overlayPlugin: {}, terminator: {} };
    // 1. Neutral-albedo sloped planes vs analytic cos(incidence), normalised to normal incidence.
    const reference = shade({ slope: 0, elevation: 90 });
    for (const slope of [-40, 0, 25, 60]) for (const elevation of [10, 35, 70]) {
      const value = shade({ slope, elevation });
      // The diffuse term is the whole signal at roughness 1 plus a small specular floor.
      const analytic = Math.max(0, Math.cos(deg(90 - elevation - slope)));
      out.cases.push({ slope, elevation, measured: value / reference, analytic });
    }
    // 2. Illumination-baked: identical with the Sun on or off, whatever the slope; relit is not.
    const backFacing = { slope: -60, elevation: 10 };
    out.baked.relitBackFacing = shade({ ...backFacing, asIs: 0 }) ;
    out.baked.asIsBackFacing = shade({ ...backFacing, asIs: 1 });
    out.baked.asIsFacing = shade({ slope: 25, elevation: 70, asIs: 1 });
    out.baked.asIsFlood = shade({ slope: 25, elevation: 70, asIs: 1, mode: 'flood' });
    out.baked.albedoRadiance = 0.5; // linear albedo of the fixture
    // 3. Flood: no direct term, so slope and Sun elevation cannot change the image.
    out.flood.values = [[-40, 10], [0, 90], [60, 35]].map(([slope, elevation]) => shade({ slope, elevation, mode: 'flood' }));
    // 4. Program variants: relit and baked tiles share one program.
    // Every shade() above used a fresh tile material in all modes, relit and as-is.
    const a = tileMaterial(0.5), b = tileMaterial(0.3);
    shade({ slope: 0, elevation: 45, material: a, asIs: 0 });
    shade({ slope: 0, elevation: 45, material: b, asIs: 1 });
    out.programs.total = renderer.info.programs.length;
    const matte = tileMaterial(0.12, true);
    const standard = tileMaterial(0.12);
    matte.roughness = standard.roughness = 0.85;
    const cameraSweep = material => [-45, 45].map(viewAngle => shade({ slope: 0, elevation: 45, viewAngle, material }));
    out.matte = {
      cameraSweep: cameraSweep(matte),
      standardSweep: cameraSweep(standard),
      sunSweep: [15, 65].map(elevation => shade({ slope: 15, elevation, material: matte })),
      bakedSunSweep: [15, 65].map(elevation => shade({ slope: 15, elevation, material: matte, asIs: 1 })),
    };
    out.programs.withMatte = renderer.info.programs.length;
    // 6. Per-pixel provenance (#204): one plane, left half a relit layer, right half a baked layer, blended by
    // the same `surfaceAsIs = mix(surfaceAsIs, layerWeight, alpha)` the cube and overlay compositors emit.
    const halfMaterial = (rightAlpha) => {
      const map = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      map.needsUpdate = true;
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), map, roughness: 1, metalness: 0 });
      m.onBeforeCompile = shader => {
        declareSurfaceAsIs(shader);
        shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>',
          `#include <map_fragment>\n{ float a = step(0.5, vMapUv.x) * ${rightAlpha.toFixed(2)}; surfaceAsIsLayer(diffuseColor.rgb, diffuseColor.rgb * a, 1.0, a); }`);
        injectAsIsDisplayIntoShader(shader, createSurfaceAsIsUniforms('flood'));
      };
      m.customProgramCacheKey = () => '_illum_half_' + rightAlpha;
      return m;
    };
    const readHalves = (material) => {
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target);
      applyLightingMode('natural', ambient, sun);
      sun.position.set(Math.cos(deg(10)), 0, Math.sin(deg(10))).multiplyScalar(5); // grazing: relit is dim
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
      camera.position.set(0, 0, 3); camera.lookAt(0, 0, 0);
      renderer.setRenderTarget(target); renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      const mean = (x0, x1) => { let sum = 0, n = 0; for (let y = 24; y < 40; y++) for (let x = x0; x < x1; x++) { sum += px[(y * 64 + x) * 4]; n++; } return sum / n; };
      return { left: mean(10, 22), right: mean(42, 54) };
    };
    out.perPixel = { opaque: readHalves(halfMaterial(1)), half: readHalves(halfMaterial(0.5)) };
    // 6b. The real ImageOverlayPlugin compositor (3d-tiles-renderer's own wrapOverlaysMaterial and LayerInfo
    // struct), with real layerMaps textures and layerInfo objects, as the plugin supplies them: a relit layer
    // covering the plane and a baked layer covering its right half. The per-layer `asIs` is uploaded by member
    // name from the overlay object, so this fails if the struct patch or the upload does not work on a GPU.
    const overlayMaterial = (bakedWeight, bakedOpacity) => {
      const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
      const params = wrapOverlaysMaterial(m, undefined);
      const wrapped = m.onBeforeCompile;
      const uniforms = createSurfaceAsIsUniforms('flood');
      m.onBeforeCompile = shader => { wrapped(shader); injectOverlayAsIsIntoShader(shader); injectAsIsDisplayIntoShader(shader, uniforms); };
      m.defines.LAYER_COUNT = 2;
      m.customProgramCacheKey = () => '_overlay_gl_' + bakedWeight + '_' + bakedOpacity;
      const full = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1); full.needsUpdate = true;
      const right = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0, 128, 128, 128, 255]), 2, 1); right.magFilter = THREE.NearestFilter; right.needsUpdate = true;
      params.layerMaps.value = [full, right];
      params.layerInfo.value = [
        { color: new THREE.Color(1, 1, 1), opacity: 1, alphaMask: 0, alphaInvert: 0, asIs: 0 },
        { color: new THREE.Color(1, 1, 1), opacity: bakedOpacity, alphaMask: 0, alphaInvert: 0, asIs: bakedWeight },
      ];
      return m;
    };
    const overlayGeometry = new THREE.PlaneGeometry(2, 2);
    for (const name of ['layer_uv_0', 'layer_uv_1']) {
      const uv = overlayGeometry.getAttribute('uv'), a = new Float32Array(uv.count * 3);
      for (let i = 0; i < uv.count; i++) { a[3 * i] = uv.getX(i); a[3 * i + 1] = uv.getY(i); a[3 * i + 2] = 0.5; }
      overlayGeometry.setAttribute(name, new THREE.BufferAttribute(a, 3));
    }
    const readOverlay = (material) => {
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target, new THREE.Mesh(overlayGeometry, material));
      applyLightingMode('natural', ambient, sun);
      sun.position.set(Math.cos(deg(10)), 0, Math.sin(deg(10))).multiplyScalar(5);
      camera.position.set(0, 0, 3); camera.lookAt(0, 0, 0);
      renderer.setRenderTarget(target); renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      const mean = (x0, x1) => { let sum = 0, n = 0; for (let y = 24; y < 40; y++) for (let x = x0; x < x1; x++) { sum += px[(y * 64 + x) * 4]; n++; } return sum / n; };
      return { left: mean(10, 22), right: mean(42, 54) };
    };
    out.overlayPlugin = { baked: readOverlay(overlayMaterial(1, 1)), relit: readOverlay(overlayMaterial(0, 1)), half: readOverlay(overlayMaterial(1, 0.5)) };
    // 6c. Partial-opacity compositing against a quantitative reference (the library's real overlay compositor,
    // the real hooks). Blending the layers' own renderings is the truth: each layer is rendered ALONE at full
    // opacity (a baked one as-is, a relit one Sun-lit), then folded bottom to top with the same alphas as the
    // stack. The stack rendered in one pass must match; so must 0 %, 50 % and 100 % opacity, different layer
    // colours and several Sun angles. The earlier formulation (blend the colours, then one baked weight) is
    // evaluated from the same renders to show it differs.
    const stackGeometry = new THREE.PlaneGeometry(2, 2);
    for (let k = 0; k < 4; k++) {
      const uv = stackGeometry.getAttribute('uv'), a = new Float32Array(uv.count * 3);
      for (let i = 0; i < uv.count; i++) { a[3 * i] = uv.getX(i); a[3 * i + 1] = uv.getY(i); a[3 * i + 2] = 0.5; }
      stackGeometry.setAttribute('layer_uv_' + k, new THREE.BufferAttribute(a, 3));
    }
    const rgbOf = (px, x0, x1) => { const m = [0, 0, 0]; let n = 0; for (let y = 24; y < 40; y++) for (let x = x0; x < x1; x++) { for (let c = 0; c < 3; c++) m[c] += px[(y * 64 + x) * 4 + c]; n++; } return m.map(v => v / n); };
    /** base: {color,asIs}; layers: [{color,asIs,alpha}]; one plane, Sun at `elevation` (deg). Returns mean linear RGB. */
    const renderStack = (base, layers, elevation) => {
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(...base.color), roughness: 1, metalness: 0 });
      const params = wrapOverlaysMaterial(m, undefined);
      const wrapped = m.onBeforeCompile;
      const uniforms = createSurfaceAsIsUniforms('flood'); // flood: gate off, so the compositing alone is measured
      uniforms.surfaceAsIs.value = base.asIs;
      m.onBeforeCompile = shader => { wrapped(shader); injectOverlayAsIsIntoShader(shader); injectAsIsDisplayIntoShader(shader, uniforms); };
      m.defines.LAYER_COUNT = layers.length;
      m.customProgramCacheKey = () => '_stack_gl_' + layers.length;
      // Coverage is the texture's alpha channel (as for a real tile with partial coverage), opacity stays 1: the
      // library scales a layer's colour by its opacity twice (see 'libraryOpacity'), which is its own and applies to
      // relit-only stacks alike.
      params.layerMaps.value = layers.map(l => { const t = new THREE.DataTexture(new Uint8Array([...l.color.map(v => Math.round(v * 255)), Math.round(l.alpha * 255)]), 1, 1); t.needsUpdate = true; return t; });
      params.layerInfo.value = layers.map(l => ({ color: new THREE.Color(1, 1, 1), opacity: l.opacity ?? 1, alphaMask: 0, alphaInvert: 0, asIs: l.asIs }));
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target, new THREE.Mesh(stackGeometry, m));
      applyLightingMode('natural', ambient, sun);
      sun.position.set(Math.cos(deg(elevation)), 0, Math.sin(deg(elevation))).multiplyScalar(5);
      camera.position.set(0, 0, 3); camera.lookAt(0, 0, 0);
      renderer.setRenderTarget(target); renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      return rgbOf(px, 24, 40);
    };
    const mix3 = (a, b, t) => a.map((v, i) => v * (1 - t) + b[i] * t);
    const baseGrey = [0.55, 0.5, 0.45];
    const stackSpecs = [
      { name: 'relit over relit base, baked colour A', base: { color: baseGrey, asIs: 0 }, layers: [{ color: [0.2, 0.6, 0.9], asIs: 1 }] },
      { name: 'baked over baked base, relit colour B', base: { color: baseGrey, asIs: 1 }, layers: [{ color: [0.9, 0.35, 0.1], asIs: 0 }] },
      { name: 'three layers: baked / relit / baked', base: { color: baseGrey, asIs: 0 }, layers: [{ color: [0.8, 0.2, 0.2], asIs: 1 }, { color: [0.1, 0.7, 0.3], asIs: 0 }, { color: [0.3, 0.3, 0.95], asIs: 1 }] },
      { name: 'three layers: relit / baked / relit, baked base', base: { color: baseGrey, asIs: 1 }, layers: [{ color: [0.9, 0.9, 0.2], asIs: 0 }, { color: [0.1, 0.4, 0.8], asIs: 1 }, { color: [0.7, 0.1, 0.6], asIs: 0 }] },
    ];
    const alphaSets = [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.3, 0.6, 0.5], [0.2, 0, 0.8], [1, 0, 1]];
    out.stacking = { worst: 0, oldWorst: 0, cases: [] };
    for (const spec of stackSpecs) for (const alphas of alphaSets) for (const elevation of [10, 45, 80]) {
      const layers = spec.layers.map((l, i) => ({ ...l, alpha: Math.round(alphas[i] * 255) / 255 })); // what an 8-bit alpha holds
      const stacked = renderStack(spec.base, layers, elevation);
      // The truth: each layer rendered alone, folded with the stack's alphas.
      let ref = renderStack(spec.base, [], elevation);
      layers.forEach(l => { ref = mix3(ref, renderStack(spec.base, [{ ...l, alpha: 1 }], elevation), l.alpha); });
      // The earlier formulation: blended colour lit as one, then mixed by the blended baked weight.
      let D = spec.base.color, W = spec.base.asIs;
      layers.forEach(l => { D = mix3(D, l.color, l.alpha); W = W * (1 - l.alpha) + l.asIs * l.alpha; });
      const lit = renderStack({ color: D, asIs: 0 }, [], elevation);
      const old = lit.map((v, i) => v * (1 - W) + D[i] * W);
      const err = Math.max(...stacked.map((v, i) => Math.abs(v - ref[i])));
      const oldErr = Math.max(...old.map((v, i) => Math.abs(v - ref[i])));
      out.stacking.worst = Math.max(out.stacking.worst, err);
      out.stacking.oldWorst = Math.max(out.stacking.oldWorst, oldErr);
      out.stacking.cases.push({ stacked, ref, old, spec: spec.name, alphas: alphas.slice(0, layers.length), elevation, err, oldErr });
    }
    // Informational: the library's own opacity (not coverage) is applied to a layer's colour twice, whatever the
    // provenance: a relit-only layer at opacity 0.5 over a relit base is not the 50 % blend of the two renderings.
    {
      const lay = { color: [0.2, 0.6, 0.9], asIs: 0 };
      const half = renderStack({ color: baseGrey, asIs: 0 }, [{ ...lay, alpha: 1, opacity: 0.5 }], 45);
      const want = mix3(renderStack({ color: baseGrey, asIs: 0 }, [], 45), renderStack({ color: baseGrey, asIs: 0 }, [{ ...lay, alpha: 1 }], 45), 0.5);
      out.libraryOpacity = { got: half, fiftyPercentBlend: want, maxDiff: Math.max(...half.map((v, i) => Math.abs(v - want[i]))) };
    }
    // 7. Terminator gate: baked pixels go to the mode's night floor when the Sun is below the body's local horizon.
    const gated = (elevationDeg, mode, lunarHorizon = false, tiltDeg = 0, matte = lunarHorizon) => {
      const uniforms = createSurfaceAsIsUniforms(mode);
      uniforms.surfaceAsIs.value = !lunarHorizon || mode === 'flood' ? 1 : 0;
      const map = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      map.needsUpdate = true;
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), map, roughness: 1, metalness: 0 });
      m.onBeforeCompile = shader => {
        if (matte) injectMatteSurfaceIntoShader(shader);
        injectAsIsDisplayIntoShader(shader, uniforms, lunarHorizon);
      };
      m.customProgramCacheKey = () => '_illum_gate' + (lunarHorizon ? '_lunar' : '') + (matte ? MATTE_SURFACE_CACHE_KEY : '');
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target);
      applyLightingMode(mode, ambient, sun);
      // Body centre at the origin, surface point at +Z (local up = +Z); the Sun at `elevationDeg` above the +X horizon.
      sun.position.set(Math.cos(deg(elevationDeg)), 0, Math.sin(deg(elevationDeg))).multiplyScalar(5);
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m);
      plane.position.set(0, 0, 100);
      plane.rotation.y = deg(tiltDeg);
      scene.add(plane);
      camera.position.set(0, 0, 103); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
      uniforms.centerView.value.set(0, 0, 0).applyMatrix4(camera.matrixWorldInverse);
      renderer.setRenderTarget(target); renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      let sum = 0, n = 0;
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) { sum += px[(y * 64 + x) * 4]; n++; }
      return sum / n;
    };
    out.terminator = { dayNatural: gated(30, 'natural'), nightNatural: gated(-20, 'natural'), nightShadow: gated(-20, 'shadow'), nightFlood: gated(-20, 'flood'), grazing: gated(0.2, 'natural') };
    // The tilted normal faces a Sun below the reference horizon.
    out.lunarTerminator = {
      day: gated(20, 'natural', true, 50),
      night: gated(-20, 'natural', true, 50),
      nightStandard: gated(-20, 'natural', true, 50, false),
      nightShadow: gated(-20, 'shadow', true, 50),
      nightFlood: gated(-20, 'flood', true, 50),
    };
    // 8. Night layers (city lights) through the real overlay compositor: emitted light added, in linear colour, to the
    // surface beneath it, never covering it. Plane on a body (centre at the origin, local up +Z) so the reference-
    // sphere terminator is geometric; the Sun at `elevation` above the +X horizon. Layers bottom to top.
    const nightStack = ({ layers, elevation, mode = 'natural', baseAsIs = 0 }) => {
      const uniforms = createSurfaceAsIsUniforms(mode);
      uniforms.surfaceAsIs.value = baseAsIs;
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0 });
      const params = wrapOverlaysMaterial(m, undefined);
      const wrapped = m.onBeforeCompile;
      m.onBeforeCompile = shader => { wrapped(shader); injectOverlayAsIsIntoShader(shader); injectAsIsDisplayIntoShader(shader, uniforms); };
      m.defines.LAYER_COUNT = layers.length;
      m.customProgramCacheKey = () => '_night_gl_' + layers.length;
      params.layerMaps.value = layers.map(l => {
        const t = new THREE.DataTexture(new Uint8Array([...l.color.map(v => Math.round(v * 255)), Math.round((l.alpha ?? 1) * 255)]), 1, 1);
        t.needsUpdate = true; return t;
      });
      params.layerInfo.value = layers.map(l => ({ color: new THREE.Color(1, 1, 1), opacity: l.opacity ?? 1, alphaMask: 0, alphaInvert: 0, asIs: l.asIs }));
      const scene = new THREE.Scene();
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target);
      applyLightingMode(mode, ambient, sun);
      sun.position.set(Math.cos(deg(elevation)), 0, Math.sin(deg(elevation))).multiplyScalar(5);
      const plane = new THREE.Mesh(stackGeometry, m);
      plane.position.set(0, 0, 100);
      scene.add(plane);
      camera.position.set(0, 0, 103); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
      uniforms.centerView.value.set(0, 0, 0).applyMatrix4(camera.matrixWorldInverse);
      renderer.setRenderTarget(target); renderer.render(scene, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      return rgbOf(px, 24, 40);
    };
    const LIGHTS = [1, 0.8, 0.4], NIGHT = 2;
    const lights = (extra = {}) => ({ color: LIGHTS, asIs: NIGHT, ...extra });
    const cloud = (alpha) => ({ color: [0.9, 0.9, 0.95], asIs: 0, alpha });
    const sub = (a, b) => a.map((v, i) => v - b[i]);
    out.night = { sweep: [], cases: {} };
    // Time scrubbing through sunset and sunrise: the added light, per mode (Flood's Sun has no intensity, only a direction).
    for (const mode of ['natural', 'shadow', 'flood']) for (let elevation = 14; elevation >= -14; elevation -= 2) {
      const base = nightStack({ layers: [], elevation, mode });
      out.night.sweep.push({ mode, elevation, base, added: sub(nightStack({ layers: [lights()], elevation, mode }), base) });
    }
    const c = out.night.cases;
    for (const mode of ['natural', 'shadow', 'flood']) {
      const base = nightStack({ layers: [], elevation: -20, mode });
      c[mode] = {
        base,
        // An opaque black emission pixel (an opaque tile where nothing glows) adds nothing and erases nothing.
        black: sub(nightStack({ layers: [{ color: [0, 0, 0], asIs: NIGHT }], elevation: -20, mode }), base),
        // Translucent emission: by coverage (texture alpha) and by layer opacity.
        halfAlpha: sub(nightStack({ layers: [lights({ alpha: 0.5 })], elevation: -20, mode }), base),
        halfOpacity: sub(nightStack({ layers: [lights({ opacity: 0.5 })], elevation: -20, mode }), base),
        // Order with partially transparent ordinary imagery: a layer above covers the light by its alpha, one below does not.
        cloudAbove: sub(nightStack({ layers: [lights(), cloud(0.5)], elevation: -20, mode }), nightStack({ layers: [cloud(0.5)], elevation: -20, mode })),
        cloudBelow: sub(nightStack({ layers: [cloud(0.5), lights()], elevation: -20, mode }), nightStack({ layers: [cloud(0.5)], elevation: -20, mode })),
        // Over a baked base the light is added whole, not weighted by the relit coverage.
        bakedBase: sub(nightStack({ layers: [lights()], elevation: -20, mode, baseAsIs: 1 }), nightStack({ layers: [], elevation: -20, mode, baseAsIs: 1 })),
        day: sub(nightStack({ layers: [lights()], elevation: 30, mode }), nightStack({ layers: [], elevation: 30, mode })),
      };
    }
        // 5. Software-GL timing, unrepresentative of any GPU: hook vs plain Standard material.
    const plain = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
    const time = (material) => {
      shade({ slope: 10, elevation: 40, material }); // warm / compile
      const t = performance.now();
      for (let i = 0; i < 40; i++) shade({ slope: 10, elevation: 40, material });
      return (performance.now() - t) / 40;
    };
    out.timing = { plainMs: time(plain), hookMs: time(a), note: 'software WebGL; no GPU/mobile claim' };
    return out;
  });
  // 9. The cube compositor (CubeImageryLayer, real page uploads and its own shader) with the same night rules: a
  // relit base, an ordinary layer and a night layer of the cube stack on a geometry tile at the south pole.
  result.cubeNight = await page.evaluate(async () => {
    const { THREE, injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms, applyLightingMode, LIGHTING_MODES } = window.illumTest;
    const { CubeImageryLayer, directionToTexel, imageryTileRect, cubeFaceToDirection, cubeTileId } = window.cubeTest;
    const R = 1737.4e3, southPole = [0, 0, -1];
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
    const target = new THREE.WebGLRenderTarget(64, 64, { type: THREE.FloatType });
    const root = directionToTexel(southPole, 3, 256, 4).address;
    const tiles = [];
    for (const face of ['px', 'nx', 'py', 'ny', 'pz', 'nz']) for (let level = 0; level <= 1; level++) for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) tiles.push(cubeTileId({ face, level, x, y }));
    for (let level = 2; level <= 3; level++) { const k = level - 3; tiles.push(cubeTileId({ face: 'nz', level, x: k >= 0 ? root.x : root.x >> -k, y: k >= 0 ? root.y : root.y >> -k })); }
    const manifest = { format: 'cosmolabe-cube-imagery-1', source: { id: 'test', kind: 'imagery', version: 'v1' }, bodyId: 'Moon',
      registration: { crsId: 'cosmolabe:cube-gnomonic-1/IAU_MOON', pixelConvention: 'corner', registrationErrorKm: 0, resampling: 'test', footprint: 'test' },
      tileSize: 256, gutter: 4, encoding: 'png', colorSpace: 'linear', minLevel: 0, maxLevel: 3, uri: 'tiles/{face}/{level}/{x}/{y}.png', tiles };
    const colours = { base: [128, 128, 128, 255], cloud: [230, 230, 242, 128], lights: [255, 204, 102, 255], black: [0, 0, 0, 255] };
    const loadTexture = async (url) => {
      const rgba = colours[new URL(url).hostname], span = 264, data = new Uint8Array(span * span * 4);
      for (let i = 0; i < span * span; i++) data.set(rgba, i * 4);
      const texture = new THREE.DataTexture(data, span, span);
      texture.generateMipmaps = true; texture.minFilter = THREE.LinearMipmapLinearFilter; texture.needsUpdate = true; // the page copy reads every level
      return { texture, bytes: data.length, downloadBytes: data.length };
    };
    const layers = [
      { type: 'cube', id: 'base', url: 'http://base/imagery.json', illumination: 'reflectance' },
      { type: 'cube', id: 'black', url: 'http://black/imagery.json', illumination: 'night', visible: false },
      { type: 'cube', id: 'lights', url: 'http://lights/imagery.json', illumination: 'night' },
      { type: 'cube', id: 'cloud', url: 'http://cloud/imagery.json', illumination: 'reflectance', visible: false },
    ];
    const l = new CubeImageryLayer({ url: layers[0].url, layers, residentLevel: 0, maxTextureBytes: 4 * 1024 * 1024 }, { fetchManifest: async () => manifest, loadTexture });
    await l.ready;
    // A geometry tile like the cube product's: a lattice about its centre, the centre as the mesh translation.
    const { u0, v0, size } = imageryTileRect(root), n = 17, abs = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) abs.push([...cubeFaceToDirection(root.face, u0 + size * i / (n - 1), v0 + size * j / (n - 1))].map(c => c * R));
    const centre = [0, 1, 2].map(c => abs.reduce((sum, p) => sum + p[c], 0) / abs.length);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(abs.flatMap(p => p.map((c, k) => c - centre[k]))), 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(abs.flatMap(p => p.map(c => c / R))), 3));
    const index = [];
    for (let j = 0; j + 1 < n; j++) for (let i = 0; i + 1 < n; i++) { const k = j * n + i; index.push(k, k + 1, k + n + 1, k, k + n + 1, k + n); }
    geometry.setIndex(index);
    const uniforms = createSurfaceAsIsUniforms('natural');
    const material = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
    material.onBeforeCompile = shader => injectAsIsDisplayIntoShader(shader, uniforms); // as TerrainManager chains it
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...centre);
    const tileScene = new THREE.Group(); tileScene.add(mesh);
    const world = new THREE.Scene(); world.add(tileScene);
    l.addTile(tileScene, tileScene, root);
    const camera = new THREE.PerspectiveCamera(10, 1, 1, 1e8);
    // The tile's own centre (the south pole is one of its corners): local up there, and a horizontal direction.
    const up = new THREE.Vector3(...centre).normalize();
    const horizontal = new THREE.Vector3(1, 0, 0).addScaledVector(up, -up.x).normalize();
    camera.position.copy(up).multiplyScalar(R + 5000); camera.up.copy(horizontal); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
    const pixelAngle = 2 * Math.tan(Math.PI / 6) / 800;
    const settle = async () => { for (let i = 0; i < 30; i++) { l.update(camera, world.matrixWorld, pixelAngle, renderer); await new Promise(r => setTimeout(r, 0)); } };
    await settle();
    const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
    world.add(ambient, sun, sun.target);
    const shade = (elevation, mode) => {
      applyLightingMode(mode, ambient, sun);
      l.lightingMode = mode;
      // The Sun `elevation` above the tile centre's horizon; the gates use the reference sphere about the origin.
      const e = elevation * Math.PI / 180;
      sun.position.copy(horizontal).multiplyScalar(Math.cos(e)).addScaledVector(up, Math.sin(e)).multiplyScalar(1e7);
      uniforms.nightFloor.value = LIGHTING_MODES[mode].bakedNightFloor;
      uniforms.centerView.value.set(0, 0, 0).applyMatrix4(camera.matrixWorldInverse);
      l.update(camera, world.matrixWorld, pixelAngle, renderer);
      renderer.setRenderTarget(target); renderer.render(world, camera);
      const px = new Float32Array(64 * 64 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 64, 64, px); renderer.setRenderTarget(null);
      const m = [0, 0, 0]; let count = 0;
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) { for (let c = 0; c < 3; c++) m[c] += px[(y * 64 + x) * 4 + c]; count++; }
      return m.map(v => v / count);
    };
    const set = async (visible) => { for (const [id, v] of Object.entries(visible)) l.setLayerVisible(id, v); await settle(); };
    const sub = (a, b) => a.map((v, i) => v - b[i]);
    const out = { stats: l.stats, cases: {} };
    for (const mode of ['natural', 'shadow', 'flood']) {
      const c = out.cases[mode] = {};
      await set({ lights: false, black: false, cloud: false });
      const base = { day: shade(30, mode), dusk: shade(0, mode), night: shade(-20, mode) };
      await set({ lights: true });
      c.added = { day: sub(shade(30, mode), base.day), dusk: sub(shade(0, mode), base.dusk), night: sub(shade(-20, mode), base.night) };
      await set({ lights: false, black: true });
      c.black = sub(shade(-20, mode), base.night);
      await set({ black: false, cloud: true });
      const clouded = shade(-20, mode);
      await set({ lights: true });
      c.cloudAbove = sub(shade(-20, mode), clouded);
      c.base = base;
    }
    // The imagery debug views show the source mosaic by coverage, lighting aside: an opaque
    // night layer reads there as its own texels and level, in daylight as at night.
    await set({ lights: true, black: false, cloud: false });
    l.debug = 'unlit';
    out.debug = { unlit: { day: shade(30, 'natural'), night: shade(-20, 'natural') } };
    await set({ lights: false });
    out.debug.unlitBase = shade(30, 'natural');
    l.debug = 'none';
    l.dispose();
    renderer.dispose();
    return out;
  });
  assert.deepEqual(errors, [], 'no page or console errors');
  await writeFile(`${output}/result.json`, JSON.stringify(result, null, 2));
  {
    const LIGHTS_LINEAR = [1, 0.8, 0.4];
    const near = (got, want, tol, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < tol), `${what}: ${got.map(v => v.toFixed(4))} vs ${want.map(v => v.toFixed(4))}`);
    for (const [mode, c] of Object.entries(result.cubeNight.cases)) {
      near(c.added.night, LIGHTS_LINEAR, 0.01, `cube ${mode}: night light added whole past the terminator`);
      near(c.added.dusk, LIGHTS_LINEAR.map(v => v / 2), 0.01, `cube ${mode}: half the light at the terminator`);
      near(c.added.day, [0, 0, 0], 2e-3, `cube ${mode}: no light by day`);
      near(c.black, [0, 0, 0], 2e-3, `cube ${mode}: a black emission pixel leaves the surface beneath unchanged`);
      near(c.cloudAbove, LIGHTS_LINEAR.map(v => v * (1 - 128 / 255)), 0.01, `cube ${mode}: a half-transparent layer above covers its share of the light`);
    }
    const { debug } = result.cubeNight;
    near(debug.unlit.day, LIGHTS_LINEAR, 0.01, 'cube unlit debug view: a night layer shows its own texels by day');
    near(debug.unlit.night, LIGHTS_LINEAR, 0.01, 'cube unlit debug view: and by night, lighting aside');
    near(debug.unlitBase, [128 / 255, 128 / 255, 128 / 255], 0.01, 'cube unlit debug view: the base shows once the night layer is hidden');
  }

  // 8. Night layers add their light, faded across the terminator, and never cover the surface beneath them.
  const near = (got, want, tol, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < tol), `${what}: ${got.map(v => v.toFixed(4))} vs ${want.map(v => v.toFixed(4))}`);
  const LIGHTS = [1, 0.8, 0.4];
  const fade = el => { const x = Math.min(1, Math.max(0, (Math.sin(el * Math.PI / 180) + 0.1) / 0.2)); return 1 - x * x * (3 - 2 * x); };
  for (const mode of ['natural', 'shadow', 'flood']) {
    const sweep = result.night.sweep.filter(r => r.mode === mode);
    for (const r of sweep) near(r.added, LIGHTS.map(v => v * fade(r.elevation)), 0.01, `${mode} light added at Sun elevation ${r.elevation}`);
    for (let i = 1; i < sweep.length; i++) assert.ok(sweep[i].added[0] >= sweep[i - 1].added[0] - 1e-4, `${mode}: the light grows monotonically through sunset`);
    const c = result.night.cases[mode];
    near(c.black, [0, 0, 0], 2e-3, `${mode}: a black emission pixel leaves the surface beneath unchanged`);
    near(c.halfAlpha, LIGHTS.map(v => v / 2), 0.01, `${mode}: half coverage emits half`);
    near(c.halfOpacity, LIGHTS.map(v => v / 2), 0.01, `${mode}: half opacity emits half`);
    near(c.cloudAbove, LIGHTS.map(v => v / 2), 0.01, `${mode}: a half-transparent layer above covers half the light`);
    near(c.cloudBelow, LIGHTS, 0.01, `${mode}: a layer beneath does not dim the light`);
    near(c.bakedBase, LIGHTS, 0.01, `${mode}: light over a baked base is added whole`);
    near(c.day, [0, 0, 0], 2e-3, `${mode}: no light by day`);
  }
  // Natural keeps its dark unlit surface; Shadow keeps the dark-side detail it exists to show.
  const { natural: nn, shadow: ns } = result.night.cases;
  assert.ok(nn.base[0] < 2e-3, `natural night surface stays dark: ${nn.base}`);
  assert.ok(ns.base[0] > 10 * nn.base[0], `shadow mode's brighter night surface stays beneath the lights: ${ns.base} vs ${nn.base}`);

  // 1. Analytic incidence. Tolerance covers the roughness-1 specular floor.
  for (const c of result.cases) {
    assert.ok(Math.abs(c.measured - c.analytic) < 0.04, `incidence slope ${c.slope} elev ${c.elevation}: measured ${c.measured.toFixed(4)} vs ${c.analytic.toFixed(4)}`);
  }
  const facing = result.cases.find(c => c.slope === 25 && c.elevation === 35).measured;
  const flat = result.cases.find(c => c.slope === 0 && c.elevation === 35).measured;
  const away = result.cases.find(c => c.slope === -40 && c.elevation === 35).measured;
  assert.ok(facing > flat && flat > away, 'facing slope brighter than flat brighter than back-facing');
  assert.ok(result.cases.find(c => c.slope === -40 && c.elevation === 10).measured < 0.04, 'past the terminator is dark');
  // 2. Baked.
  const { relitBackFacing, asIsBackFacing, asIsFacing, asIsFlood } = result.baked;
  assert.ok(relitBackFacing < 0.03, `relit back-facing slope is dark: ${relitBackFacing}`);
  assert.ok(Math.abs(asIsBackFacing - 0.5) < 1e-3 && Math.abs(asIsFacing - 0.5) < 1e-3 && Math.abs(asIsFlood - 0.5) < 1e-3,
    `baked imagery shows its own pixels regardless of slope, Sun and mode: ${asIsBackFacing}, ${asIsFacing}, ${asIsFlood}`);
  // 3. Flood is slope independent but visibly not physical (uniform, bright).
  const [f0, f1, f2] = result.flood.values;
  assert.ok(Math.abs(f0 - f1) < 1e-4 && Math.abs(f1 - f2) < 1e-4, `flood is slope independent: ${result.flood.values}`);
  // 5. Per-pixel provenance: the baked half shows its own albedo exactly, the relit half is lit by the grazing Sun.
  const { opaque, half } = result.perPixel;
  assert.ok(Math.abs(opaque.right - 0.5) < 1e-3, `a baked layer is shown as-is inside its footprint: ${opaque.right}`);
  assert.ok(opaque.left < 0.1 && opaque.left < opaque.right * 0.25, `the relit layer beside it stays Sun-lit (dim at 10 deg): ${opaque.left}`);
  assert.ok(half.right > opaque.left && half.right < opaque.right, `a half-opaque baked layer is half as-is: ${half.right}`);
  // 5b. The real overlay compositor: the baked layer is as-is on its half, the relit layer is lit on the other,
  // an all-relit stack is lit everywhere, and a half-opaque baked layer lands between.
  const o = result.overlayPlugin;
  assert.ok(Math.abs(o.baked.right - 128 / 255) < 1e-3, `baked overlay half shows its own texel (128/255): ${o.baked.right}`);
  assert.ok(o.baked.left < 0.1 && o.baked.left < o.baked.right * 0.25, `the relit layer beside it stays Sun-lit: ${o.baked.left}`);
  assert.ok(Math.abs(o.relit.left - o.baked.left) < 1e-4 && Math.abs(o.relit.right - o.baked.left) < 1e-4, `an all-relit stack is lit everywhere: ${o.relit.left}, ${o.relit.right}`);
  assert.ok(o.half.right > o.baked.left && o.half.right < o.baked.right, `a half-opaque baked layer is half as-is: ${o.half.right}`);
  // 5c. Partial opacity matches the blend of the individually rendered layers.
  const st = result.stacking;
  assert.ok(st.worst < 2e-3, `stacked compositing matches the blend of individually rendered layers: worst error ${st.worst}`);
  assert.ok(st.oldWorst > 0.03, `the colour-then-weight formulation would have differed (sanity): ${st.oldWorst}`);
  // 6. Terminator gate: Sun up = as-is; Sun below the local horizon = the mode's floor; flood never gates.
  const t = result.terminator;
  assert.ok(Math.abs(t.dayNatural - 0.5) < 1e-3, `Sun up: baked shown as-is: ${t.dayNatural}`);
  assert.ok(Math.abs(t.nightNatural - 0.5 * 8 / 255) < 1e-3, `natural night floor: ${t.nightNatural}`);
  assert.ok(Math.abs(t.nightShadow - 0.5 * 0x55 / 255) < 1e-3, `shadow night floor: ${t.nightShadow}`);
  assert.ok(Math.abs(t.nightFlood - 0.5) < 1e-3, `flood is uniform: ${t.nightFlood}`);
  assert.ok(t.grazing > t.nightNatural && t.grazing < t.dayNatural, `the terminator is a short ramp, not a step: ${t.grazing}`);
  const lunar = result.lunarTerminator;
  assert.ok(lunar.day > .2 && lunar.night < .001 && lunar.nightStandard < .001 && lunar.nightShadow > .1);
  assert.ok(Math.abs(lunar.nightFlood - .5) < 1e-3);
  // 4. One program.
  assert.equal(result.programs.total, 1, 'relit, baked and flood tiles all share one program');
  assert.equal(result.programs.withMatte, 2, 'matte and standard use distinct programs');
  const [matteA, matteB] = result.matte.cameraSweep;
  const [standardA, standardB] = result.matte.standardSweep;
  assert.ok(Math.abs(matteA - matteB) < 1e-5 && Math.abs(standardA - standardB) > 0.0003,
    `only the standard material varies with camera angle: ${JSON.stringify(result.matte)}`);
  assert.ok(result.matte.sunSweep[1] > result.matte.sunSweep[0] * 1.5);
  assert.ok(Math.abs(result.matte.bakedSunSweep[1] - result.matte.bakedSunSweep[0]) < 1e-5);
  console.log(JSON.stringify({ gpu: result.gpu, cases: result.cases.length, programs: result.programs.total, timing: result.timing }, null, 2));
  // Evidence sheet: synthetic ridge, real shaders, software WebGL. Rows are lighting
  // paths, columns are Sun elevations at azimuth 90 deg (east). No mission epoch applies.
  const sheet = await page.evaluate(() => {
    const { THREE, injectAsIsDisplayIntoShader, createSurfaceAsIsUniforms, applyLightingMode } = window.illumTest;
    const W = 230, H = 150, cols = [8, 25, 60];
    const rows = [
      { label: 'BEFORE: ambient-only', mode: 'flood', asIs: 0, ambientOnly: true, prov: 'legacy tile pass' },
      { label: 'natural, reflectance (relit)', mode: 'natural', asIs: 0, prov: 'reflectance' },
      { label: 'natural, unknown (legacy relit)', mode: 'natural', asIs: 0, prov: 'unknown' },
      { label: 'natural, baked (as-is, not relit)', mode: 'natural', asIs: 1, prov: 'baked' },
      { label: 'shadow (nonphysical aid)', mode: 'shadow', asIs: 0, prov: 'reflectance' },
      { label: 'flood (nonphysical aid)', mode: 'flood', asIs: 0, prov: 'reflectance' },
    ];
    const out = document.createElement('canvas');
    out.width = W * cols.length + 190; out.height = H * rows.length + 56;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, out.width, out.height);
    ctx.fillStyle = '#ddd'; ctx.font = '12px sans-serif';
    ctx.fillText('Synthetic neutral-albedo ridge fixture (no mission epoch). Sun azimuth 90 deg (east); software WebGL, shader hook from SurfaceIllumination.ts', 8, 16);
    ctx.fillText('Ridge crest runs N-S; east flank faces the Sun, west flank faces away. Unlit baked texture is a checker of fixed albedo.', 8, 32);
    const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.toneMapping = THREE.NoToneMapping;
    const geometry = new THREE.PlaneGeometry(4, 3, 96, 72);
    const pos = geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i);
      pos.setZ(i, Math.max(0, 0.9 - Math.abs(x) * 0.75) + 0.05 * Math.sin(y * 4) * Math.cos(x * 5));
    }
    geometry.computeVertexNormals();
    const tex = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { g.fillStyle = (x + y) % 2 ? '#b9b3a6' : '#8d887d'; g.fillRect(x * 8, y * 8, 8, 8); }
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t; })();
    const asIs = createSurfaceAsIsUniforms('flood');
    const material = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85, metalness: 0 });
    material.onBeforeCompile = sh => injectAsIsDisplayIntoShader(sh, asIs);
    material.customProgramCacheKey = () => '_illum_v1';
    const camera = new THREE.PerspectiveCamera(40, W / H, 0.1, 50);
    camera.up.set(0, 0, 1); camera.position.set(0, -4.2, 3); camera.lookAt(0, 0, 0.3);
    rows.forEach((row, r) => cols.forEach((elevation, c) => {
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x000000);
      const ambient = new THREE.AmbientLight(), sun = new THREE.DirectionalLight();
      scene.add(ambient, sun, sun.target, new THREE.Mesh(geometry, material));
      applyLightingMode(row.mode, ambient, sun);
      if (row.ambientOnly) sun.intensity = 0;
      const e = elevation * Math.PI / 180;
      sun.position.set(Math.cos(e), 0, Math.sin(e)).multiplyScalar(6);
      asIs.surfaceAsIs.value = row.asIs;
      renderer.render(scene, camera);
      ctx.drawImage(canvas, 190 + c * W, 44 + r * H);
      ctx.fillStyle = '#fff'; ctx.fillText(`Sun el ${elevation}\u00b0 az 90\u00b0`, 196 + c * W, 58 + r * H);
    }));
    rows.forEach((row, r) => {
      ctx.fillStyle = '#fff'; ctx.fillText(row.label, 6, 64 + r * H);
      ctx.fillStyle = '#9ad'; ctx.fillText(`mode: ${row.mode}`, 6, 80 + r * H);
      ctx.fillText(`provenance: ${row.prov}`, 6, 96 + r * H);
    });
    return out.toDataURL('image/png');
  });
  await writeFile(`${output}/ridge-lighting-sheet.png`, Buffer.from(sheet.split(',')[1], 'base64'));
  await page.screenshot({ path: `${output}/last-frame.png` });
} finally {
  await browser?.close();
  await server.close();
}
