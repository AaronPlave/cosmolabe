/** One display path for Sun, sky, haze, ground, stars and instrument views (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-display-path-webgl.mjs [OUTPUT]
 *
 * Real UniverseRenderer frames read back from the canvas:
 *   1. The GLSL response equals its CPU twin; dither stays within half a level,
 *      averages out, leaves black at zero and does not stack across the shell.
 *   2. A body's pixels do not depend on the camera's distance from the Sun, and
 *      seeking away and back returns the identical frame.
 *   3. `fixed-reference` dims ground and sky together by (1 AU/d)^2, and one
 *      exposure sweep moves both together.
 *   4. Umbra and empty sky are exactly zero.
 *   5. Annotations and photographs shown as-is keep their colours at any exposure.
 *   6. The main and instrument cameras at one pose draw the same pixels.
 *
 * CL_DISPLAY_BASELINE=/path/to/built/checkout also draws the airless Moon,
 * annotations and photograph with that checkout and compares them.
 * Software WebGL is repeatable acceptance evidence, not a GPU benchmark.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const out = process.argv[2];
const baselineRoot = process.env.CL_DISPLAY_BASELINE;
const AU = 149597870;
const bundle = async (root, extra = '') => (await build({ stdin: { resolveDir: resolve(root), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  ${extra}` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const bundles = { '/current.js': await bundle('.', "export * from './packages/three/dist/DisplayResponse.js';") };
if (baselineRoot) bundles['/baseline.js'] = await bundle(baselineRoot);

// A neutral-to-coloured ramp: every brightness, some hue.
const ramp = new PNG({ width: 512, height: 256 });
for (let y = 0; y < 256; y++) for (let x = 0; x < 512; x++) ramp.data.set([x >> 1, Math.max(0, (x >> 1) - (y >> 3)), 255 - y, 255], 4 * (y * 512 + x));
const rampPng = PNG.sync.write(ramp);

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: process.platform === 'darwin' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const errors = [];
async function inPage(script, run, argument) {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || /GL_INVALID|THREE.WebGLProgram/i.test(m.text())) errors.push(m.text()); });
  await page.route('http://display.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (bundles[path]) return route.fulfill({ contentType: 'text/javascript', body: bundles[path] });
    if (path === '/ramp.png') return route.fulfill({ contentType: 'image/png', body: rampPng });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0;background:black}</style>' });
  });
  await page.goto('http://display.test/');
  await page.addScriptTag({ content: `window.S = 256; (${helpers})();` });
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
      showLabels: false, showTrajectories: false, antialias: false, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    return v;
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
    const loaded = async v => { for (let i = 0; i < 200 && !v.getBodyMesh('Moon').mesh.material.map?.image; i++) await new Promise(r => setTimeout(r, 25)); };
    const stops = v => T.DISPLAY_KNEE ? [0, 2].map(s => () => v.setSolarExposurePolicy({ mode: s ? 'fixed-reference' : 'normalized', stops: s || undefined })) : [() => {}];
    // Airless textured Moon, half lit, Sun 60 degrees off the view axis.
    const texture = { baseMap: 'http://display.test/ramp.png' };
    let v = window.makeViewer(T, window.globe('Moon', 1737.4, texture));
    await loaded(v);
    result.moon = [window.shoot(v, [5000, 0, 2900], [0, 0, 0], 40)];
    // The same photograph as-is.
    v.setLightingMode('flood');
    result.photo = stops(v).map(set => { set(); return window.shoot(v, [5000, 0, 2900], [0, 0, 0], 40); });
    v.dispose();
    // Annotations on a black body: grid, axes, trajectory, labels, sensor frustum.
    const items = window.globe('Moon', 1737.4);
    items[0].items = [{ name: 'Orbiter', class: 'spacecraft', center: 'Moon',
      trajectory: { type: 'Keplerian', semiMajorAxis: 2600, eccentricity: 0.1, inclination: 70, ascendingNode: 20, argOfPeriapsis: 0, meanAnomaly: 40, epoch: '2000-01-01T12:00:00Z' },
      geometry: { type: 'Sensor', target: 'Moon', shape: 'rectangular', horizontalFov: 24, verticalFov: 16, frustumColor: [0.2, 0.8, 1.0], frustumOpacity: 0.4 },
      trajectoryPlot: { color: [1, 0.6, 0.2], duration: '5 h' }, label: { color: [0.4, 0.9, 0.5] } }];
    v = window.makeViewer(T, items, { showTrajectories: true, showLabels: true });
    v.getBodyMesh('Moon').mesh.material.color.set(0);
    v.getBodyMesh('Orbiter').mesh.visible = false;
    v.showBodyGrid?.(true, 'Moon'); v.showBodyAxes?.(true, 'Moon');
    v.timeController.setTime(0);
    window.shoot(v, [5000, 3000, 7000], [0, 0, 0], 50);
    for (let i = 0; i < 80; i++) { v.renderFrame(); await new Promise(r => setTimeout(r, 5)); } // labels fade in
    result.annotations = stops(v).map(set => { set(); return window.shoot(v, [5000, 3000, 7000], [0, 0, 0], 50); });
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
      const { THREE, applyDisplayResponse, displayResponse, displayDitherPattern, DISPLAY_RESPONSE_GLSL } = await import(script);
      const S = window.S, renderer = new THREE.WebGLRenderer();
      renderer.setSize(S, S); applyDisplayResponse(renderer);
      const gl = renderer.getContext(), scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
      const quad = (fragment, options) => new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
        vertexShader: 'varying vec2 p; void main(){ p = uv; gl_Position = vec4(position, 1.0); }', fragmentShader: `varying vec2 p;\n${fragment}`, ...options }));
      // A smooth ramp in brightness (exponential, black at the left edge) and hue.
      const RAMP = 'vec3 ramp() { float v = p.x < 0.05 ? 0.0 : exp2(p.x * 16.0 - 10.0); return v * vec3(1.0, 1.0 - 0.8 * p.y, 0.2 + 0.8 * p.y); }';
      const ramp = (x, y) => { const u = (x + 0.5) / S, w = (y + 0.5) / S, v = u < 0.05 ? 0 : 2 ** (u * 16 - 10); return [v, v * (1 - 0.8 * w), v * (0.2 + 0.8 * w)]; };
      const target = new THREE.WebGLRenderTarget(S, S, { type: THREE.FloatType });
      const twin = quad(`${DISPLAY_RESPONSE_GLSL}\n${RAMP}\nvoid main(){ gl_FragColor = vec4(cosmolabeDisplayResponse(ramp()), 1.0); }`, { toneMapped: false });
      scene.add(twin); renderer.setRenderTarget(target); renderer.render(scene, camera);
      const float = new Float32Array(S * S * 4); renderer.readRenderTargetPixels(target, 0, 0, S, S, float); renderer.setRenderTarget(null);
      let twinError = 0;
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) displayResponse(ramp(x, y)).forEach((v, c) => { twinError = Math.max(twinError, Math.abs(v - float[4 * (y * S + x) + c])); });
      scene.remove(twin);
      const level = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
      const pixels = () => { renderer.render(scene, camera); const p = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p); return p; };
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
      const single = measure(pixels(), (x, y) => displayResponse(ramp(x, y)));
      // The shell's own blend over that background: two dithered passes in one pixel.
      scene.add(quad(`${RAMP}\nvoid main(){ gl_FragColor = vec4(0.25 * ramp().bgr, 0.5); ${OUTPUT} }`, { transparent: true, depthTest: false,
        defines: { COSMOLABE_DITHER_SIGN: '-1.0' }, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.SrcAlphaFactor, blendEquation: THREE.AddEquation }));
      const encode = v => level(v) / 255, stack = pixels();
      let shellWorst = 0;
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const c = ramp(x, y), below = displayResponse(c), above = displayResponse([c[2] / 4, c[1] / 4, c[0] / 4]);
        for (let k = 0; k < 3; k++) shellWorst = Math.max(shellWorst, Math.abs(stack[4 * (y * S + x) + k] - Math.min(255, 255 * (encode(above[k]) + 0.5 * encode(below[k])))));
      }
      const pattern = Array.from({ length: 4096 }, (_, i) => displayDitherPattern(i & 63, i >> 6));
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      return { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), twinError, single, shellWorst,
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
      for (let i = 0; i < 200 && !v.getBodyMesh('Earth').mesh.material.map?.image; i++) await new Promise(r => setTimeout(r, 25));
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
  const report = { response, views, instrument, annotations: compare(current.annotations[0], current.annotations[1]), photo: compare(current.photo[0], current.photo[1]) };
  if (baseline) {
    report.baseline = { annotations: compare(baseline.annotations[0], current.annotations[0]), photo: compare(baseline.photo[0], current.photo[0]) };
    const knee = 231; // sRGB level of the 0.8 knee
    let below = 0, above = 0, aboveCount = 0; const histogram = {};
    const a = baseline.moon[0], b = current.moon[0];
    for (let i = 0; i < a.length; i += 4) {
      const peak = Math.max(a[i], a[i + 1], a[i + 2]);
      for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); if (peak < knee) { below = Math.max(below, d); histogram[d] = (histogram[d] ?? 0) + 1; } else { above = Math.max(above, d); aboveCount++; } }
    }
    report.baseline.moon = { below, histogram, above, aboveCount };
  }
  console.log(JSON.stringify({ annotations: report.annotations, photo: report.photo, baseline: report.baseline }, null, 1));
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
  assert.ok(response.single.worst <= 1 && Math.abs(response.single.bias) < 0.02 && response.single.black === 0, `dither: ${JSON.stringify(response.single)}`);
  assert.ok(response.shellWorst <= 1.01, `dither stacks across the shell: ${response.shellWorst}`);
  for (const [name, row] of Object.entries(views.bodies)) {
    assert.ok(row.nearMean > 0.01 && row.cameraDistance <= 1 && row.sameLight, `${name}: camera distance from the Sun moved a pixel by ${row.cameraDistance}`);
    const [normal, matched, down] = row.sweep;
    for (const key of ['sky', 'ground']) {
      assert.ok(Math.abs(matched[key] / normal[key] - 1) < 0.02, `${name} ${key}: fixed exposure at the body's distance must match normalized`);
      assert.ok(Math.abs(down[key] / matched[key] - 0.5) < 0.02, `${name} ${key}: one stop down must halve it`);
    }
  }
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
  assert.ok(report.photo.lit > 10000 && report.photo.max === 0, 'photographs shown as-is must ignore exposure');
  if (baseline) {
    assert.equal(report.baseline.annotations.max, 0, 'annotations must match the baseline');
    assert.equal(report.baseline.photo.max, 0, 'photograph must match the baseline');
    assert.ok(report.baseline.moon.below <= 1, `Moon below the knee moved ${report.baseline.moon.below} levels`);
  }
  for (const row of instrument) assert.ok(Math.max(...Object.keys(row.histogram).map(Number)) <= 1, `instrument and main views differ: ${JSON.stringify(row.histogram)}`);
  console.log(`Display path: ${response.gpu}\nAll checks pass.`);
} finally {
  await browser.close();
}
