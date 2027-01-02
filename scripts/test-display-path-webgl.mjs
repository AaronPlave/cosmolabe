/** One display path for Sun, sky, haze, ground, stars and instrument views (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-display-path-webgl.mjs [OUTPUT]
 *
 * Real UniverseRenderer frames read back from the canvas:
 *   1. The GLSL response and its inverse equal their CPU twins. The scene buffer,
 *      with and without multisampling and with eight bits, shows summed light
 *      within half a level of dither, and black as zero. Photographs shown as-is
 *      return within one level, white included. What is behind an atmosphere is
 *      dimmed per channel as AtmosphereModel integrates it, within 2%.
 *   2. A body's pixels do not depend on the camera's distance from the Sun, and
 *      seeking away and back returns the identical frame.
 *   3. `fixed-reference` dims ground and sky together by (1 AU/d)^2, and one
 *      exposure sweep moves both together.
 *      Every lit draw goes through the scene buffer.
 *   4. Umbra and empty sky are exactly zero.
 *   5. Annotations and photographs shown as-is keep their colours at any exposure.
 *   6. The main and instrument cameras at one pose draw the same pixels.
 *
 * CL_DISPLAY_BASELINE=/path/to/built/checkout also draws the airless Moon,
 * annotations and photograph with that checkout and compares them.
 * Software WebGL is repeatable acceptance evidence, not a GPU benchmark.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { watchLitDraws } from './lib/lit-draws.mjs';

const out = process.argv[2];
const baselineRoot = process.env.CL_DISPLAY_BASELINE;
const AU = 149597870;
const bundle = async (root, extra = '') => (await build({ stdin: { resolveDir: resolve(root), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  ${extra}` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const bundles = { '/current.js': await bundle('.', ['DisplayResponse', 'SceneBuffer', 'AtmosphereMesh', 'AtmosphereModel'].map(m => `export * from './packages/three/dist/${m}.js';`).join('')) };
if (baselineRoot) bundles['/baseline.js'] = await bundle(baselineRoot);

// A neutral-to-coloured ramp: every brightness, some hue.
const ramp = new PNG({ width: 512, height: 256 });
for (let y = 0; y < 256; y++) for (let x = 0; x < 512; x++) ramp.data.set([x >> 1, Math.max(0, (x >> 1) - (y >> 3)), 255 - y, 255], 4 * (y * 512 + x));
const rampPng = PNG.sync.write(ramp);

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: process.platform === 'darwin' && process.env.CL_GPU !== 'software' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const errors = [];
async function inPage(script, run, argument) {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || /GL_INVALID|THREE.WebGLProgram/i.test(m.text())) errors.push(m.text()); });
  await page.route('http://display.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (bundles[path]) return route.fulfill({ contentType: 'text/javascript', body: bundles[path] });
    if (path === '/stars.bin') return route.fulfill({ contentType: 'application/octet-stream', body: readFileSync('apps/viewer/public/stars.bin') });
    if (path === '/ramp.png') return route.fulfill({ contentType: 'image/png', body: rampPng });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0;background:black}</style>' });
  });
  await page.goto('http://display.test/');
  await page.addScriptTag({ content: `window.S = 256; window.watchLitDraws = ${watchLitDraws}; (${helpers})();` });
  try { return await page.evaluate(run, { script, AU, ...argument }); } finally { await page.close(); }
}

/** Runs in the page: scenes shared by the current and the baseline build. */
function helpers() {
  const S = window.S;
  window.makeViewer = (T, items, options = {}) => {
    const box = document.createElement('div');
    box.style.cssText = `position:relative;width:${S}px;height:${S}px`;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = `width:${S}px;height:${S}px;display:block`;
    box.append(canvas); document.body.replaceChildren(box);
    const universe = new T.Universe();
    universe.loadCatalog({ name: 'display path', items });
    const v = new T.UniverseRenderer(canvas, universe, { scaleFactor: 1e-3, minBodyPixels: 0, showStars: false,
      solarExposure: { mode: 'normalized' },
      showLabels: false, showTrajectories: false, antialias: false, modelResolver: url => url, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    return v;
  };
  window.mapLoaded = async (v, name) => {
    for (let i = 0; !v.getBodyMesh(name).mesh.material.map?.image; i++) {
      if (i === 200) throw new Error(`the map of ${name} did not load`);
      await new Promise(r => setTimeout(r, 25));
    }
  };
  /** Camera at `eye` km looking at `target` km; returns bottom-up RGBA bytes. */
  window.shoot = (v, eye, target, fov, up = [0, 1, 0]) => {
    const c = v.camera, k = 1e-3;
    c.fov = fov; c.up.set(...up); c.position.set(...eye.map(x => x * k)); c.updateProjectionMatrix();
    v.cameraController.controls.target.set(...target.map(x => x * k)); c.lookAt(...target.map(x => x * k)); c.updateMatrixWorld(true);
    v.renderFrame(); v.renderFrame();
    return window.grab(v);
  };
  window.grab = v => {
    const gl = v.renderer.getContext(), p = new Uint8Array(S * S * 4);
    gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p);
    return p;
  };
  const sun = d => ({ name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, d] }, geometry: { type: 'Globe', radius: 695000 } });
  window.globe = (name, radius, extra = {}, sunDistance = 149597870) => [
    { name, class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius, ...extra } }, sun(sunDistance)];
  /** Scenes whose pixels must match between builds. Each returns RGBA bytes per exposure. */
  window.parityScenes = async T => {
    const result = {};
    const stops = v => T.DISPLAY_KNEE ? [0, 2].map(s => () => v.setSolarExposurePolicy({ mode: s ? 'fixed-reference' : 'normalized', stops: s || undefined })) : [() => {}];
    // Airless textured Moon, half lit, Sun 60 degrees off the view axis.
    const texture = { baseMap: 'http://display.test/ramp.png' };
    let v = window.makeViewer(T, window.globe('Moon', 1737.4, texture));
    await window.mapLoaded(v, 'Moon');
    result.moon = [window.shoot(v, [5000, 0, 2900], [0, 0, 0], 40)];
    // The same photograph as-is.
    v.setLightingMode('flood');
    result.photo = stops(v).map(set => { set(); return window.shoot(v, [5000, 0, 2900], [0, 0, 0], 40); });
    v.dispose();
    // Annotations around a black body: axes, trajectory, labels, sensor frustum. Then a grid drawn on it.
    const items = window.globe('Moon', 1737.4);
    items[0].items = [{ name: 'Orbiter', class: 'spacecraft', center: 'Moon',
      trajectory: { type: 'Keplerian', semiMajorAxis: 2600, eccentricity: 0.1, inclination: 70, ascendingNode: 20, argOfPeriapsis: 0, meanAnomaly: 40, epoch: '2000-01-01T12:00:00Z' },
      geometry: { type: 'Sensor', target: 'Moon', shape: 'rectangular', horizontalFov: 24, verticalFov: 16, frustumColor: [0.2, 0.8, 1.0], frustumOpacity: 0.4 },
      trajectoryPlot: { color: [1, 0.6, 0.2], duration: '5 h' }, label: { color: [0.4, 0.9, 0.5] } }];
    v = window.makeViewer(T, items, { showTrajectories: true, showLabels: true });
    v.getBodyMesh('Moon').mesh.material.color.set(0);
    v.getBodyMesh('Orbiter').mesh.visible = false;
    v.showBodyAxes?.(true, 'Moon');
    v.timeController.setTime(0);
    window.shoot(v, [5000, 3000, 7000], [0, 0, 0], 50);
    for (let i = 0; i < 80; i++) { v.renderFrame(); await new Promise(r => setTimeout(r, 5)); } // labels fade in
    result.annotations = stops(v).map(set => { set(); return window.shoot(v, [5000, 3000, 7000], [0, 0, 0], 50); });
    v.showBodyAxes?.(false, 'Moon'); v.setTrajectoriesVisible?.(false); v.showBodyGrid?.(true, 'Moon');
    for (let i = 0; i < 40; i++) { v.renderFrame(); await new Promise(r => setTimeout(r, 5)); }
    result.grid = stops(v).map(set => { set(); return window.shoot(v, [5000, 3000, 7000], [0, 0, 0], 50); });
    v.dispose();
    return result;
  };
}
const unpack = scenes => Object.fromEntries(Object.entries(scenes).map(([k, v]) => [k, v.map(b => Buffer.from(b, 'base64'))]));
const parity = script => inPage(script, async ({ script }) => {
  const T = await import(script);
  const scenes = await window.parityScenes(T);
  const encode = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
  return Object.fromEntries(Object.entries(scenes).map(([k, v]) => [k, v.map(encode)]));
}).then(unpack);
const compare = (a, b) => {
  let max = 0, changed = 0, lit = 0;
  for (let i = 0; i < a.length; i++) if (i % 4 !== 3) {
    const d = Math.abs(a[i] - b[i]); max = Math.max(max, d); changed += d > 0; lit += a[i] > 0;
  }
  return { max, changed, lit };
};

try {
  const [response, views, instrument, current, baseline] = await Promise.all([
    inPage('/current.js', async ({ script }) => {
      const { THREE, SceneBuffer, applySceneExposure, showAsIs, displayInverse, displayResponse, displayDitherPattern, DISPLAY_RESPONSE_GLSL,
        AtmosphereMesh, getAtmospherePreset, normalizeAtmosphere, transmittanceToSpace } = await import(script);
      const S = window.S, renderer = new THREE.WebGLRenderer({ antialias: false, logarithmicDepthBuffer: true });
      renderer.setSize(S, S); renderer.autoClear = false; applySceneExposure(renderer);
      const gl = renderer.getContext(), scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
      const quad = (fragment, options) => new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ depthTest: false,
        vertexShader: 'varying vec2 p; void main(){ p = uv; gl_Position = vec4(position, 1.0); }', fragmentShader: `varying vec2 p;\n${fragment}`, ...options }));
      // A smooth ramp in brightness (exponential, black at the left edge) and hue.
      const RAMP = 'vec3 ramp() { float v = p.x < 0.05 ? 0.0 : exp2(p.x * 16.0 - 10.0); return v * vec3(1.0, 1.0 - 0.8 * p.y, 0.2 + 0.8 * p.y); }';
      const ramp = (x, y) => { const u = (x + 0.5) / S, w = (y + 0.5) / S, v = u < 0.05 ? 0 : 2 ** (u * 16 - 10); return [v, v * (1 - 0.8 * w), v * (0.2 + 0.8 * w)]; };
      const target = new THREE.WebGLRenderTarget(S, S, { type: THREE.FloatType });
      const twin = quad(`${DISPLAY_RESPONSE_GLSL}\n${RAMP}\nvoid main(){ vec3 c = ramp(); gl_FragColor = vec4(p.y < 0.5 ? cosmolabeDisplayResponse(c) : cosmolabeDisplayInverse(min(c, 1.0)), 1.0); }`, { toneMapped: false });
      scene.add(twin); renderer.setRenderTarget(target); renderer.clear(); renderer.render(scene, camera);
      const float = new Float32Array(S * S * 4); renderer.readRenderTargetPixels(target, 0, 0, S, S, float); renderer.setRenderTarget(null);
      let twinError = 0, inverseError = 0;
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const c = ramp(x, y);
        const forward = y < S / 2;
        (forward ? displayResponse(c) : displayInverse(c.map(v => Math.min(v, 1)))).forEach((v, k) => {
          const error = Math.abs(v - float[4 * (y * S + x) + k]);
          if (forward) twinError = Math.max(twinError, error); else inverseError = Math.max(inverseError, error / Math.max(1, Math.abs(v)));
        });
      }
      scene.remove(twin);
      const level = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
      const linear = b => b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4;
      // A second context without the extensions that make half floats renderable, as on a device that lacks them.
      const plain = document.createElement('canvas').getContext('webgl2', { antialias: false, stencil: true, depth: true });
      const extension = plain.getExtension.bind(plain);
      plain.getExtension = name => (/color_buffer_(half_)?float/.test(name) ? null : extension(name));
      const eightBitRenderer = new THREE.WebGLRenderer({ canvas: plain.canvas, context: plain, logarithmicDepthBuffer: true });
      eightBitRenderer.setSize(S, S); eightBitRenderer.autoClear = false; applySceneExposure(eightBitRenderer);
      const buffers = { msaa: new SceneBuffer(renderer, { samples: 4 }), single: new SceneBuffer(renderer, { samples: 0 }), eightBit: new SceneBuffer(eightBitRenderer, { samples: 4 }) };
      const pixels = (buffer, view = camera) => {
        const by = buffer === buffers.eightBit ? eightBitRenderer : renderer, gl = by.getContext();
        buffer.bind(); by.setClearColor(0, 1); by.clear(true, true, true); by.render(scene, view); buffer.present();
        if (by.getRenderTarget() !== null) throw new Error('present must leave the canvas bound');
        const p = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p); return p;
      };
      const measure = (bytes, expected) => {
        let worst = 0, black = 0, bias = 0, n = 0;
        for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) expected(x, y).forEach((v, c) => {
          const e = bytes[4 * (y * S + x) + c] - level(v);
          worst = Math.max(worst, Math.abs(e)); bias += e; n++;
          if (v === 0) black = Math.max(black, bytes[4 * (y * S + x) + c]);
        });
        return { worst, black, bias: bias / n };
      };
      const OUTPUT = '\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n';
      scene.add(quad(`${RAMP}\nvoid main(){ gl_FragColor = vec4(ramp(), 1.0); ${OUTPUT} }`));
      const shown = {};
      for (const [name, buffer] of Object.entries(buffers)) {
        shown[name] = { ...measure(pixels(buffer), (x, y) => displayResponse(ramp(x, y))), info: buffer.info };
      }
      // Two lit passes in one pixel are summed as light, then shown and dithered once.
      scene.add(quad(`${RAMP}\nvoid main(){ gl_FragColor = vec4(0.25 * ramp().bgr, 1.0); ${OUTPUT} }`, { transparent: true, premultipliedAlpha: true, blending: THREE.AdditiveBlending }));
      const summed = measure(pixels(buffers.msaa), (x, y) => { const c = ramp(x, y); return displayResponse([c[0] + c[2] / 4, 1.25 * c[1], c[2] + c[0] / 4]); });
      scene.clear();
      // A view with fractional edges covers the pixels it covers when drawn straight to the canvas.
      scene.add(quad('void main(){ gl_FragColor = vec4(1.0); }', { toneMapped: false }));
      const edges = {};
      for (const by of ['canvas', 'buffer']) {
        renderer.setRenderTarget(null); renderer.setClearColor(0, 1); renderer.clear(true, true, true);
        renderer.setViewport(20.6, 30.5, 100.7, 60.6); renderer.setScissor(20.6, 30.5, 100.7, 60.6); renderer.setScissorTest(true);
        if (by === 'buffer') pixels(buffers.msaa); else renderer.render(scene, camera);
        renderer.setScissorTest(false); renderer.setViewport(0, 0, S, S); renderer.setScissor(0, 0, S, S);
        const p = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p);
        let x0 = S, x1 = 0, y0 = S, y1 = 0;
        for (let i = 0; i < S * S; i++) if (p[4 * i]) { x0 = Math.min(x0, i % S); x1 = Math.max(x1, i % S); y0 = Math.min(y0, i / S | 0); y1 = Math.max(y1, i / S | 0); }
        edges[by] = [x0, x1, y0, y1];
      }
      scene.clear();

      // Photographs shown as-is: greys, then strongly coloured pixels, at two exposures.
      const photo = new Uint8Array(S * S * 4), hash = (x, y, k) => (Math.imul(x * 73856093 ^ y * 19349663 ^ k * 83492791, 0x5bd1e995) >>> 13) & 255;
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) for (let k = 0; k < 4; k++) {
        photo[4 * (y * S + x) + k] = k === 3 ? 255 : y < 64 ? x : y < 128 ? (x >> (5 + k) & 1 ? 255 - y % 4 : y % 4) : hash(x, y, k);
      }
      const texture = new THREE.DataTexture(photo, S, S); texture.colorSpace = THREE.SRGBColorSpace; texture.needsUpdate = true;
      const material = new THREE.MeshBasicMaterial({ map: texture, depthTest: false }); showAsIs(material);
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
      const asIs = {};
      for (const [name, buffer] of Object.entries(buffers)) for (const exposure of [1, 4]) {
        renderer.toneMappingExposure = eightBitRenderer.toneMappingExposure = exposure;
        const p = pixels(buffer), histogram = {};
        for (let i = 0; i < p.length; i++) if (i % 4 !== 3) { const d = Math.abs(p[i] - photo[i]); histogram[d] = (histogram[d] ?? 0) + 1; }
        asIs[`${name} x${exposure}`] = histogram;
      }
      renderer.toneMappingExposure = 1; scene.clear();

      // The shell's transmittance, per channel, over a white patch behind it: the exact factor in the
      // buffer against AtmosphereModel's integral, and the ratio left in the shown colour.
      const shell = {};
      for (const [name, radius] of [['Earth', 6378.1], ['Mars', 3389.5], ['Titan', 2574.7]]) {
        const params = getAtmospherePreset(name), model = normalizeAtmosphere(params), atm = new AtmosphereMesh(radius, params, renderer);
        const k = 1 / radius, view = new THREE.PerspectiveCamera(0.01, 1, 1e-4, 1e4), top = radius + model.heightKm;
        atm.scale.setScalar(top * k); atm.updateMatrixWorld(true);
        const patch = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }));
        const rows = [];
        // From the ground at several elevations, and through the limb from orbit at several tangent heights.
        const rays = [[90, 2], [30, 2], [10, 2], [3, 2], [1, 2]].map(([e, alt]) => ({ label: `ground ${e} deg`, eye: [radius + alt, 0, 0], dir: [Math.sin(e * Math.PI / 180), 0, Math.cos(e * Math.PI / 180)] }))
          .concat([5, 15, 30, 60].filter(h => h < model.heightKm).map(h => { const r = radius + model.heightKm + 400, a = Math.asin((radius + h) / r); return { label: `limb ${h} km`, eye: [r, 0, 0], dir: [-Math.cos(a), 0, Math.sin(a)] }; }))
          .concat([[0.6, 0.1], [0.2, 0.15]].map(([from, low]) => { const r = radius + from * model.heightKm, a = Math.asin((radius + low * model.heightKm) / r); return { label: `down from ${from} of the shell`, eye: [r, 0, 0], dir: [-Math.cos(a), 0, Math.sin(a)] }; }));
        for (const { label, eye, dir } of rays) {
          const at = new THREE.Vector3(...eye).multiplyScalar(k), along = new THREE.Vector3(...dir);
          view.position.copy(at); view.up.set(0, 1, 0); view.lookAt(at.clone().add(along)); view.updateMatrixWorld(true);
          patch.position.copy(at).addScaledVector(along, 50); patch.quaternion.copy(view.quaternion); patch.updateMatrixWorld(true);
          // Sun behind the planet: nothing is scattered, so the patch alone is seen.
          atm.update(at, new THREE.Vector3(-23455 * k * 6378 * Math.sign(eye[0]), 0, 0), [{ pos: new THREE.Vector3(-3, 0, 0), radius: 100 }], new THREE.Vector3(), 1e-6, top * k);
          scene.add(patch, atm);
          buffers.single.bind(); renderer.clear(true, true, true); renderer.render(scene, view);
          const half = new Float32Array(4); gl.readPixels(S / 2, S / 2, 1, 1, gl.RGBA, gl.FLOAT, half);
          buffers.single.present();
          const byte = new Uint8Array(4); gl.readPixels(S / 2, S / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, byte);
          scene.clear();
          const expected = transmittanceToSpace(model, radius, eye, dir, 4096);
          rows.push({ label, expected, buffer: [...half].slice(0, 3), shown: [...byte].slice(0, 3), wanted: displayResponse(expected).map(level) });
        }
        atm.dispose(); shell[name] = rows;
      }
      const pattern = Array.from({ length: 4096 }, (_, i) => displayDitherPattern(i & 63, i >> 6));
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      return { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), twinError, inverseError, edges, shown, summed, asIs, shell,
        pattern: [Math.min(...pattern), Math.max(...pattern), pattern.reduce((a, b) => a + b) / 4096] };
    }),
    inPage('/current.js', async ({ script, AU }) => {
      const T = await import(script), result = { bodies: {} };
      const same = (a, b) => { let max = 0; for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i])); return max; };
      const linear = b => { const s = b / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      const mean = (p, c = 1) => { let s = 0; for (let i = c; i < p.length; i += 4) s += linear(p[i]); return s / (p.length / 4); };
      for (const [name, radius, au] of [['Earth', 6378.1, 1], ['Mars', 3396.19, 1.52], ['Titan', 2574.73, 9.58]]) {
        const far = au * AU;
        // The same view (rays within 0.01 px) from 1 AU and from 9.5 AU, side-on to the Sun. The float32
        // ray-sphere tests of the shell and haze lose their geometry past ~0.02 AU at such focal lengths
        // (as before #212), so pixels are compared on an airless twin, and the shell by the light it is given.
        const from = (viewer, d) => window.shoot(viewer, [d, 0, 0], [0, 0, 0], 2 * Math.atan(1.3 * radius / d) * 180 / Math.PI);
        const airless = window.makeViewer(T, window.globe(name, radius, {}, far));
        const near = from(airless, AU), distant = from(airless, 9.5 * AU);
        airless.dispose();
        const v = window.makeViewer(T, window.globe(name, radius, { atmosphere: name }, far));
        const light = d => { from(v, d); return JSON.stringify([[...v.atmosphereMeshes.values()][0].atm.material.uniforms.lightColor.value.toArray(),
          v.renderer.toneMappingExposure, v.getBodyMesh('Sun').sunVisual.uniforms.uSolarExposure.value.toArray()]); };
        const seen = [light(AU), light(9.5 * AU)];
        // Ground and sky at the surface, Sun 30 degrees up, for exposure sweeps.
        const s = Math.sqrt(3) / 2, up = [s, 0, 0.5].map((_, i) => [s, 0, 0.5][i]);
        const eye = up.map(x => x * (radius + 0.05));
        const sky = () => window.shoot(v, eye, [eye[0], eye[1] + 1000, eye[2]].map((x, i) => x + up[i] * 90), 2, up);
        const ground = () => window.shoot(v, up.map(x => x * (radius + 40)), up.map(x => x * radius), 2, [0, 1, 0]);
        const row = { cameraDistance: same(near, distant), sameLight: seen[0] === seen[1], light: seen[0], nearMean: mean(near), sweep: [] };
        for (const stops of [null, 0, -1, 1]) {
          v.setSolarExposurePolicy(stops === null ? { mode: 'normalized' } : { mode: 'fixed-reference', stops: stops + 2 * Math.log2(au) });
          row.sweep.push({ stops, sky: mean(sky()), ground: mean(ground()) });
        }
        v.setSolarExposurePolicy({ mode: 'fixed-reference' });
        row.fixed = { sky: mean(sky()), ground: mean(ground()), metadata: v.getSolarExposureMetadata() };
        v.setSolarExposurePolicy({ mode: 'legacy-observer-adapted' });
        row.metadata = v.getSolarExposureMetadata();
        row.restored = mean(ground());
        result.bodies[name] = row;
        v.dispose();
      }
      // Seek: an eccentric orbit changes the Sun distance; returning restores the frame exactly.
      const items = window.globe('Earth', 6378.1, { atmosphere: 'Earth' });
      items[1].trajectory = { type: 'Keplerian', semiMajorAxis: AU, eccentricity: 0.6, inclination: 3, ascendingNode: 0, argOfPeriapsis: 0, meanAnomaly: 90, epoch: '2000-01-01T12:00:00Z' };
      items[1].center = 'Earth';
      let v = window.makeViewer(T, items, { showStars: true });
      v.timeController.setTime(0);
      const first = window.shoot(v, [0, -20000, 8000], [0, 0, 0], 60);
      v.timeController.setTime(1.2e7); const away = window.shoot(v, [0, -20000, 8000], [0, 0, 0], 60);
      v.timeController.setTime(0); const back = window.shoot(v, [0, -20000, 8000], [0, 0, 0], 60);
      result.seek = { away: same(first, away), back: same(first, back) };
      v.dispose();
      // Every lit draw of a scene with a sky, stars, rings, Sun and annotations goes through the buffer, in both views.
      const mixed = window.globe('Earth', 6378.1, { atmosphere: 'Earth', baseMap: 'http://display.test/ramp.png' });
      mixed.push({ name: 'Rings', class: 'planet', center: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Rings', innerRadius: 8000, outerRadius: 12000 } },
        { name: 'Craft', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [15000, 4000, 9000] }, geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 50, verticalFov: 50 } });
      v = window.makeViewer(T, mixed, { showStars: true, starFieldOptions: { catalogUrl: 'http://display.test/stars.bin' }, showLabels: true, showTrajectories: true, bloom: { enabled: true } });
      v.showBodyGrid(true, 'Earth'); v.showBodyAxes(true, 'Earth');
      await window.mapLoaded(v, 'Earth');
      for (let i = 0; i < 400 && v.starField.getCatalogStatus().state !== 'ready'; i++) await new Promise(r => setTimeout(r, 25));
      const litDraws = window.watchLitDraws(v.renderer);
      window.shoot(v, [15000, 9000, 12000], [0, 0, 0], 60);
      const feed = document.createElement('canvas'); feed.style.cssText = 'position:absolute;width:128px;height:128px';
      v.renderer.domElement.parentElement.append(feed); v.setInstrumentView('Craft', { surface: feed });
      window.shoot(v, [15000, 9000, 12000], [0, 0, 0], 60);
      result.litDraws = litDraws();
      v.dispose();
      // Umbra: Earth wholly inside the shadow of a larger body.
      const dark = window.globe('Earth', 6378.1, { atmosphere: 'Earth' });
      dark.push({ name: 'Blocker', class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 400000] }, geometry: { type: 'Globe', radius: 60000 } });
      v = window.makeViewer(T, dark);
      const lit = window.shoot(v, [15000, 0, 12000], [0, 0, 0], 60);
      result.umbra = { max: lit.reduce((max, value, i) => i % 4 === 3 ? max : Math.max(max, value), 0) };
      v.dispose();
      return result;
    }),
    inPage('/current.js', async ({ script }) => {
      const T = await import(script), S = window.S;
      const items = window.globe('Earth', 6378.1, { atmosphere: 'Earth', baseMap: 'http://display.test/ramp.png' });
      items.push({ name: 'Craft', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [15000, 4000, 9000] },
        geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 50, verticalFov: 50 } });
      const v = window.makeViewer(T, items);
      v.setSensorsVisible(false); v.getBodyMesh('Craft').mesh.visible = false;
      await window.mapLoaded(v, 'Earth');
      const surface = document.createElement('canvas');
      surface.style.cssText = `position:absolute;left:0;top:0;width:${S}px;height:${S}px`;
      v.renderer.domElement.parentElement.append(surface);
      v.setInstrumentView('Craft', { surface });
      v.renderFrame(); v.renderFrame();
      const rows = [];
      for (const policy of [{ mode: 'normalized' }, { mode: 'fixed-reference', stops: 1 }]) {
        v.setSolarExposurePolicy(policy); v.renderFrame();
        const context = surface.getContext('2d'), feed = context.getImageData(0, 0, surface.width, surface.height);
        const rect = v.getInstrumentViewInfo().imageRect, camera = v.instrumentView.camera;
        const eye = camera.position.clone();
        v.setInstrumentView(null);
        const c = v.camera;
        c.near = camera.near; c.far = camera.far; c.fov = camera.fov; c.position.copy(eye); c.up.copy(camera.up);
        v.cameraController.controls.target.set(0, 0, 0); c.lookAt(0, 0, 0); c.updateProjectionMatrix(); c.updateMatrixWorld(true);
        v.renderFrame();
        const main = window.grab(v), histogram = {};
        const { x, y, w, h } = rect;
        if (w !== S || h !== S) throw new Error(`instrument image is ${w}x${h}`);
        for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) for (let k = 0; k < 3; k++) {
          const d = Math.abs(feed.data[4 * ((j + y) * feed.width + i + x) + k] - main[4 * ((S - 1 - j) * S + i) + k]);
          histogram[d] = (histogram[d] ?? 0) + 1;
        }
        rows.push({ policy: policy.mode, pointing: 'target', position: c.position.distanceTo(eye), histogram });
        v.setInstrumentView('Craft', { surface }); v.renderFrame();
      }
      v.dispose();
      return rows;
    }),
    parity('/current.js'),
    baselineRoot ? parity('/baseline.js') : null,
  ]);

  console.log(JSON.stringify({ response, views, instrument }, null, 1));
  const report = { response, views, instrument, annotations: compare(current.annotations[0], current.annotations[1]), grid: compare(current.grid[0], current.grid[1]), photo: compare(current.photo[0], current.photo[1]) };
  if (baseline) {
    report.baseline = { annotations: compare(baseline.annotations[0], current.annotations[0]), grid: compare(baseline.grid[0], current.grid[0]), photo: compare(baseline.photo[0], current.photo[0]) };
    const knee = 231; // sRGB level of the 0.8 knee
    let below = 0, above = 0, aboveCount = 0; const histogram = {};
    const a = baseline.moon[0], b = current.moon[0];
    for (let i = 0; i < a.length; i += 4) {
      const peak = Math.max(a[i], a[i + 1], a[i + 2]);
      for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); if (peak < knee) { below = Math.max(below, d); histogram[d] = (histogram[d] ?? 0) + 1; } else { above = Math.max(above, d); aboveCount++; } }
    }
    report.baseline.moon = { below, histogram, above, aboveCount };
  }
  console.log(JSON.stringify({ annotations: report.annotations, grid: report.grid, photo: report.photo, baseline: report.baseline }, null, 1));
  if (out) {
    await mkdir(out, { recursive: true });
    await writeFile(`${out}/display-path.json`, JSON.stringify(report, null, 2));
    for (const [label, scenes] of [['current', current], ['baseline', baseline]]) for (const [name, frames] of Object.entries(scenes ?? {})) for (const [i, bytes] of frames.entries()) {
      const png = new PNG({ width: 256, height: 256 });
      for (let y = 0; y < 256; y++) bytes.copy(png.data, y * 1024, (255 - y) * 1024, (256 - y) * 1024);
      for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
      await writeFile(`${out}/${name}-${i}-${label}.png`, PNG.sync.write(png));
    }
  }
  assert.deepEqual(errors, []);
  assert.ok(response.twinError < 1e-6, `GLSL response departs from its CPU twin by ${response.twinError}`);
  assert.deepEqual(response.edges.buffer, response.edges.canvas, 'the buffer must not move a view with fractional edges');
  // Near white the inverse divides by 1 - level, which float32 holds to about 1e-5.
  assert.ok(response.inverseError < 1e-4, `GLSL inverse departs from its CPU twin by ${response.inverseError}`);
  for (const [name, row] of Object.entries({ ...response.shown, summed: response.summed })) {
    assert.ok(row.worst <= 1.05 && Math.abs(row.bias) < 0.02 && row.black === 0, `${name}: ${JSON.stringify(row)}`);
  }
  assert.deepEqual([response.shown.msaa.info.samples, response.shown.single.info.samples, response.shown.eightBit.info.format], [4, 0, 'srgb8']);
  for (const [name, histogram] of Object.entries(response.asIs)) {
    assert.ok(Math.max(...Object.keys(histogram).map(Number)) <= 1, `as-is photograph, ${name}: ${JSON.stringify(histogram)}`);
  }
  for (const [name, rows] of Object.entries(response.shell)) for (const { label, expected, buffer, shown, wanted } of rows) for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(buffer[c] - expected[c]) <= Math.max(0.02 * expected[c], 5e-4), `${name} ${label}: channel ${c} transmits ${buffer[c]}, model ${expected[c]}`);
    assert.ok(Math.abs(shown[c] - wanted[c]) <= 2.5, `${name} ${label}: channel ${c} shows ${shown[c]}, wanted ${wanted[c]}`);
  }
  for (const [name, row] of Object.entries(views.bodies)) {
    assert.ok(row.nearMean > 0.01 && row.cameraDistance <= 1 && row.sameLight, `${name}: camera distance from the Sun moved a pixel by ${row.cameraDistance}`);
    const [normal, matched, down] = row.sweep;
    for (const key of ['sky', 'ground']) {
      assert.ok(Math.abs(matched[key] / normal[key] - 1) < 0.02, `${name} ${key}: fixed exposure at the body's distance must match normalized`);
      assert.ok(Math.abs(down[key] / matched[key] - 0.5) < 0.02, `${name} ${key}: one stop down must halve it`);
    }
  }
  assert.ok(views.litDraws.buffer.length >= 4, `lit draws seen: ${JSON.stringify(views.litDraws)}`);
  assert.deepEqual(views.litDraws.canvas, [], 'no lit material may skip the scene buffer');
  const { Earth, Mars, Titan } = views.bodies;
  for (const [row, au] of [[Mars, 1.52], [Titan, 9.58]]) for (const key of ['sky', 'ground']) {
    assert.ok(Math.abs(row.fixed[key] / row.sweep[1][key] * au ** 2 - 1) < 0.1, `fixed ${key} must fall as 1/d^2 (${au} AU)`);
  }
  assert.equal(Earth.metadata.policy, 'normalized');
  assert.equal(Earth.fixed.metadata.policy, 'fixed-reference');
  assert.ok(views.seek.away > 0, 'the seek must change the frame');
  assert.equal(views.seek.back, 0, 'seeking back must restore every pixel');
  assert.equal(views.umbra.max, 0, 'umbra must be black');
  assert.ok(report.annotations.lit > 1000 && report.annotations.max === 0, 'annotations must ignore exposure');
  assert.ok(report.grid.lit > 1000 && report.grid.max === 0, 'a grid drawn on a body must ignore exposure');
  assert.ok(report.photo.lit > 10000 && report.photo.max === 0, 'photographs shown as-is must ignore exposure');
  if (baseline) {
    assert.equal(report.baseline.annotations.max, 0, 'annotations must match the baseline');
    // Drawn into the surface, so it is shown and dithered with it.
    assert.ok(report.baseline.grid.max <= 1, 'a grid drawn on a body must match the baseline within one level');
    assert.ok(report.baseline.photo.max <= 1, 'photograph must match the baseline within one level');
    assert.ok(report.baseline.moon.below <= 1, `Moon below the knee moved ${report.baseline.moon.below} levels`);
  }
  for (const row of instrument) assert.ok(Math.max(...Object.keys(row.histogram).map(Number)) <= 1, `instrument and main views differ: ${JSON.stringify(row.histogram)}`);
  console.log(`Display path: ${response.gpu}\nAll checks pass.`);
} finally {
  await browser.close();
}
