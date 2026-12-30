/** Automatic exposure on real frames (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-automatic-exposure-webgl.mjs [OUTPUT]
 *
 *   1. A level 18% gray card on Earth, Mars, Titan and the Moon with the Sun at
 *      60 to -6 degrees, read back from the canvas, next to `normalized`. It dims
 *      towards night, and the whole picture is darker at sunset than at noon.
 *   2. The way from noon to night, from the ground to orbit and into an eclipse has
 *      no steps: with four times as many frames, the largest change between two is under half.
 *   3. Seeking, replaying and a new viewer give the same pixels.
 *   4. Fill light, city lights, stars and photographs shown as-is stay as they are.
 *   5. An instrument view is exposed for its own place.
 *   6. Every way a camera can look, with a high, low and set Sun: the picture closes toward the
 *      glow around a low Sun, the ground stays visible, and a turn of the head has no steps.
 *
 * Software WebGL is repeatable acceptance evidence, not a GPU benchmark.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = process.argv[2];
const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  export { showAsIs } from './packages/three/dist/DisplayResponse.js';
  export { createSurfaceAsIsUniforms, injectAsIsDisplayIntoShader } from './packages/three/dist/SurfaceIllumination.js';` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: process.platform === 'darwin' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });

function helpers() {
  const S = window.S = 128, k = 1e-3;
  window.WORLDS = { Earth: [6378.1, 1], Mars: [3396.2, 1.524], Titan: [2575, 9.58], Moon: [1737.4, 1] };
  window.makeViewer = (T, items, options = {}) => {
    const box = document.createElement('div'), canvas = document.createElement('canvas');
    box.style.cssText = `position:relative;width:${S}px;height:${S}px`; canvas.style.cssText = `width:${S}px;height:${S}px;display:block`;
    box.append(canvas); document.body.append(box);
    const universe = new T.Universe(); universe.loadCatalog({ name: 'exposure', items });
    const v = new T.UniverseRenderer(canvas, universe, { scaleFactor: k, minBodyPixels: 0, showStars: false, showLabels: false, showTrajectories: false, antialias: false, bloom: { enabled: false }, modelResolver: url => url, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    return v;
  };
  window.world = (name, extra = {}, more = []) => {
    const [radius, au] = WORLDS[name];
    return [{ name, class: name === 'Moon' || name === 'Titan' ? 'moon' : 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius, ...(name !== 'Moon' && { atmosphere: name }), ...extra } },
      { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, au * 149597870] }, geometry: { type: 'Globe', radius: 695000 } }, ...more];
  };
  /** Where the Sun stands `elevation` degrees up, `height` km over the ground. */
  window.standAt = (name, elevation, height) => {
    const a = elevation * Math.PI / 180, r = WORLDS[name][0] + height;
    return { up: [Math.cos(a), 0, Math.sin(a)], eye: [r * Math.cos(a), 0, r * Math.sin(a)], sunward: [-Math.sin(a), 0, Math.cos(a)] };
  };
  window.look = (v, eye, target, up, fov = 50) => {
    const c = v.camera;
    c.fov = fov; c.up.set(...up); c.position.set(...eye.map(x => x * k)); c.near = 1e-6; c.updateProjectionMatrix();
    v.cameraController.controls.target.set(...target.map(x => x * k)); c.lookAt(...target.map(x => x * k)); c.updateMatrixWorld(true);
  };
  window.grab = v => {
    const gl = v.renderer.getContext(), p = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    v.renderFrame(); gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, p); return p;
  };
  /** Mean brightness, as an sRGB level, of a square around (x, y), from the lower left. */
  window.level = (p, x, y, half = 8) => {
    let sum = 0, n = 0;
    for (let j = y - half; j < y + half; j++) for (let i = x - half; i < x + half; i++) for (const [c, w] of [[0, 0.2126], [1, 0.7152], [2, 0.0722]]) {
      const s = p[(j * S + i) * 4 + c] / 255; sum += w * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4); if (!c) n++;
    }
    const l = sum / n; return +(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)).toFixed(1);
  };
  window.stopsOf = v => v.getSolarExposureMetadata().stops;
}

async function inPage(run, argument) {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || /GL_INVALID|THREE.WebGLProgram/i.test(m.text())) errors.push(m.text()); });
  await page.route('http://exposure.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/three.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (path === '/stars.bin') return route.fulfill({ contentType: 'application/octet-stream', body: readFileSync('apps/viewer/public/stars.bin') });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0;background:black}</style>' });
  });
  await page.goto('http://exposure.test/');
  await page.addScriptTag({ content: `(${helpers})();` });
  try { const result = await page.evaluate(run, argument); assert.deepEqual(errors, []); return result; } finally { await page.close(); }
}

const sections = {
  1: async () => {
    const elevations = [60, 30, 10, 0, -6];
    const perWorld = await Promise.all(['Earth', 'Mars', 'Titan', 'Moon'].map(name => inPage(async ({ name, elevations }) => {
      const T = await import('/three.js'), v = makeViewer(T, world(name)), rows = [];
      v.getBodyMesh(name).mesh.material.color.setRGB(0.18, 0.18, 0.18);
      for (const elevation of elevations) {
        const row = { world: name, sun: elevation }, { eye, up, sunward } = standAt(name, elevation, 0.05), near = eye.map((x, i) => x - up[i] * 0.05);
        for (const mode of ['normalized', 'automatic']) {
          v.setSolarExposurePolicy({ mode });
          look(v, eye, near, sunward);
          row[mode] = level(grab(v), 64, 64);
          // Across the Sun, so neither half looks into it: sky above, the ground below.
          const across = [up[1] * sunward[2] - up[2] * sunward[1], up[2] * sunward[0] - up[0] * sunward[2], up[0] * sunward[1] - up[1] * sunward[0]];
          look(v, eye, eye.map((x, i) => x + across[i]), up);
          const p = grab(v);
          look(v, eye.map((x, i) => x + up[i] * 0.25), eye.map((x, i) => x + up[i] * 0.25 - sunward[i]), up);
          row[`${mode}Picture`] = level(grab(v), 64, 64, 60);
          row[`${mode}Sky`] = level(p, 64, 100); row[`${mode}Ground`] = level(p, 64, 28);
        }
        row.stops = +stopsOf(v).toFixed(2);
        rows.push(row);
      }
      return rows;
    }, { name, elevations })));
    console.table(perWorld.flat());
    for (const rows of perWorld) {
      const at = Object.fromEntries(rows.map(r => [r.sun, r]));
      for (const sun of [60, 30]) assert.ok(at[sun].automatic >= 88 && at[sun].automatic <= 125, `${at[sun].world}, Sun ${sun}: the card reads ${at[sun].automatic}`);
      assert.ok(at[60].automatic >= at[30].automatic && at[30].automatic > at[10].automatic && at[10].automatic > at[0].automatic && at[0].automatic >= at[-6].automatic, `${at[60].world}: noon must be brighter than dusk`);
      // Facing away from the Sun, so its glow does not count. A picture, not only the card, darkens towards night.
      const seen = rows.map(r => r.automaticPicture);
      assert.ok(at[0].automaticPicture < at[60].automaticPicture && at[-6].automaticPicture <= at[0].automaticPicture, `${at[60].world}: dusk looks brighter than noon: ${seen}`);
      for (const r of rows) assert.ok(r.stops >= 0 && r.stops <= 10 && r.automatic >= r.normalized, JSON.stringify(r));
    }
    return perWorld.flat();
  },

  2: async () => {
    const walk = await inPage(async () => {
      const T = await import('/three.js'), result = {};
      const sweep = (v, place, frames) => { let last = null, step = 0; const stops = []; for (let i = 0; i <= frames; i++) { place(i / frames); v.renderFrame(); const s = stopsOf(v); if (last !== null) step = Math.max(step, Math.abs(s - last)); last = s; stops.push(s); } return { step, from: stops[0], to: last, most: Math.max(...stops) }; };
      // The meter reads no pixels, so only the first sweep needs to be drawn. The finer two run the same frames without it.
      const both = (v, place) => { const gl = v.renderer, render = gl.render, drawn = sweep(v, place, 60), again = [60, 120, 240].map(n => { gl.render = () => {}; try { return sweep(v, place, n); } finally { gl.render = render; } });
        if (again[0].step !== drawn.step || again[0].to !== drawn.to) throw new Error('drawing changes the exposure'); return again; };
      const small = { minBodyPixels: 0 };
      for (const name of Object.keys(WORLDS)) {
        const v = makeViewer(T, world(name), small);
        result[`${name} sunset`] = both(v, t => { const { eye, up, sunward } = standAt(name, 8 - 16 * t, 0.05); look(v, eye, eye.map((x, i) => x + sunward[i]), up); });
        for (const sun of [40, -5]) result[`${name} climb, Sun ${sun}`] = both(v, t => { const { eye, up, sunward } = standAt(name, sun, 0.01 * 10 ** (5 * t)); look(v, eye, eye.map((x, i) => x + sunward[i] - up[i]), up); });
        v.dispose();
      }
      // The Moon's shadow over Earth, from first contact to the middle, and a moon of the same size over Mars without a total phase.
      for (const [name, size] of [['Earth', 1737.4], ['Mars', 700]]) {
        const r = WORLDS[name][0] + 0.05, x = r * Math.cos(0.7);
        const v = makeViewer(T, world(name, {}, [{ name: 'Shade', class: 'moon', trajectory: { type: 'FixedPoint', position: [x, 0, 360000] }, geometry: { type: 'Globe', radius: size } }]), small);
        // The camera walks into the shadow, from 3500 km beside its axis.
        result[`${name} eclipse`] = both(v, t => { const y = 3500 * (1 - t) * r / 6378, eye = [x, y, Math.sqrt(r * r - x * x - y * y)]; look(v, eye, eye.map((e, i) => e + [0.1, 0.9, 0.2][i]), eye.map(e => e / r)); });
        v.dispose();
      }
      return result;
    });
    const rows = Object.entries(walk).map(([walk, [a, b, c]]) => ({ walk, from: +a.from.toFixed(2), to: +a.to.toFixed(2), most: +c.most.toFixed(2), 'step of 60': +a.step.toFixed(3), 'of 120': +b.step.toFixed(3), 'of 240': +c.step.toFixed(3) }));
    console.table(rows);
    // A jump keeps its size however short the steps are. A slope does not.
    for (const r of rows) assert.ok(r['of 240'] < 0.05 || r['of 240'] < 0.5 * r['step of 60'], `${r.walk} has a step: ${JSON.stringify(r)}`);
    assert.ok(walk['Earth eclipse'][2].to > walk['Earth eclipse'][2].from + 3, 'the eclipse did not darken the camera');
    return rows;
  },

  3: async () => {
    const result = await inPage(async () => {
      const T = await import('/three.js');
      const open = () => { const v = makeViewer(T, world('Earth', {}, [{ name: 'Shade', class: 'moon', trajectory: { type: 'Keplerian', semiMajorAxis: 380000, eccentricity: 0, period: '27.3 d', inclination: 90.91, ascendingNode: 90, argOfPeriapsis: 0, meanAnomaly: 90, epoch: '2000-01-01T12:00:00Z' }, geometry: { type: 'Globe', radius: 1737.4 } }]));
        const { eye, up, sunward } = standAt('Earth', 20, 0.05); v.at = t => { look(v, eye, eye.map((x, i) => x + sunward[i] + up[i] * 0.3), up, 70); v.timeController.setTime(t); return [...grab(v)]; }; return v; };
      const hash = p => p.reduce((h, x) => Math.imul(h ^ x, 16777619) >>> 0, 2166136261);
      const times = Array.from({ length: 12 }, (_, i) => (i - 6) * 900), order = [7, 0, 11, 3, 5, 9, 1, 10, 2, 8, 4, 6], v = open();
      const play = [], stops = [];
      times.forEach(t => { play.push(hash(v.at(t))); stops.push(stopsOf(v)); });
      const seek = []; order.forEach(i => { seek[i] = hash(v.at(times[i])); });
      const back = []; [...times.keys()].reverse().forEach(i => { back[i] = hash(v.at(times[i])); });
      const fresh = open(), again = []; order.forEach(i => { again[i] = hash(fresh.at(times[i])); });
      return { play, seek, back, again, stops };
    });
    console.log(`stops while the Moon passes: ${result.stops.map(s => s.toFixed(2)).join(' ')}`);
    assert.ok(new Set(result.stops.map(s => s.toFixed(3))).size > 2, 'nothing changed over time');
    for (const how of ['seek', 'back', 'again']) assert.deepEqual(result[how], result.play, `${how} differs from playing`);
    return result.stops;
  },

  4: async () => {
    const result = await inPage(async () => {
      const T = await import('/three.js'), shown = {}, change = (a, b) => { let most = 0; for (let i = 0; i < a.length; i++) most = Math.max(most, Math.abs(a[i] - b[i])); return most; };
      const pair = v => ['normalized', 'automatic'].map(mode => { v.setSolarExposurePolicy({ mode }); return grab(v); });
      const sum = p => p.reduce((s, x, i) => s + (i % 4 < 3 ? x : 0), 0);
      const add = (key, v, stops) => { const [a, b] = pair(v); shown[key] = { most: change(a, b), lit: sum(a), stops: +stopsOf(v).toFixed(2), least: stops }; };
      // The night side of the Moon has the fill light and nothing else.
      let v = makeViewer(T, world('Moon')), p = standAt('Moon', -40, 0.05);
      look(v, p.eye, p.eye.map((x, i) => x - p.up[i]), p.sunward); add('fill light', v, 2);
      v.dispose();
      // City lights, by the production shader on a patch of the night side of Earth.
      v = makeViewer(T, world('Earth')); p = standAt('Earth', -40, 0.05);
      const city = new T.THREE.MeshStandardMaterial({ color: 0, roughness: 1 }), uniforms = T.createSurfaceAsIsUniforms();
      city.onBeforeCompile = shader => {
        T.injectAsIsDisplayIntoShader(shader, uniforms);
        shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\nsurfaceEmissionLayer(vec3(0.3, 0.2, 0.1));');
      };
      const patch = new T.THREE.Mesh(new T.THREE.PlaneGeometry(1e-4, 1e-4), city);
      patch.onBeforeRender = (_r, _s, camera) => uniforms.centerView.value.set(0, 0, 0).applyMatrix4(camera.matrixWorldInverse);
      const place = mesh => { mesh.position.copy(v.camera.position).addScaledVector(new T.THREE.Vector3(...p.up), -2e-5); mesh.quaternion.copy(v.camera.quaternion); v.scene.add(mesh); };
      look(v, p.eye, p.eye.map((x, i) => x - p.up[i]), p.sunward); place(patch);
      add('city lights', v, 9);
      v.dispose();
      v = makeViewer(T, world('Earth'), { showStars: true, starFieldOptions: { catalogUrl: 'http://exposure.test/stars.bin' } });
      look(v, p.eye, p.eye.map((x, i) => x + p.up[i]), p.sunward);
      for (let i = 0; i < 80 && sum(grab(v)) < 1000; i++) await new Promise(r => setTimeout(r, 25));
      add('stars', v, 9);
      v.dispose();
      // A photograph on the ground at dusk.
      v = makeViewer(T, world('Earth')); p = standAt('Earth', -3, 0.05);
      const material = new T.THREE.MeshBasicMaterial({ color: 0x8c6e50 }), photo = new T.THREE.Mesh(new T.THREE.PlaneGeometry(1e-4, 1e-4), material);
      T.showAsIs(material); look(v, p.eye, p.eye.map((x, i) => x - p.up[i]), p.sunward);
      place(photo);
      add('photograph', v, 5);
      return shown;
    });
    console.table(result);
    for (const [name, r] of Object.entries(result)) assert.ok(r.lit > 1000 && r.stops >= r.least && r.most <= 1, `${name} changed with the exposure: ${JSON.stringify(r)}`);
    return result;
  },

  5: async () => {
    const result = await inPage(async () => {
      const T = await import('/three.js');
      const v = makeViewer(T, world('Earth', {}, [{ name: 'Orbiter', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [3000, 0, 9000] }, geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 60, verticalFov: 60 } }]));
      const feed = document.createElement('canvas'); feed.style.cssText = `position:absolute;left:0;top:0;width:${S}px;height:${S}px`; v.renderer.domElement.parentElement.append(feed); v.setSensorsVisible(false); v.getBodyMesh('Orbiter').mesh.visible = false;
      const { eye, up, sunward } = standAt('Earth', -4, 0.05); look(v, eye, eye.map((x, i) => x + sunward[i]), up);
      const alone = grab(v); v.setInstrumentView('Orbiter', { surface: feed });
      const read = () => { grab(v); return [...feed.getContext('2d').getImageData(0, 0, feed.width, feed.height).data]; };
      read(); const auto = read(), main = grab(v), stops = [stopsOf(v), v.getSolarExposureMetadata('instrument').stops];
      v.setSolarExposurePolicy({ mode: 'normalized' }); const plain = read();
      const most = (a, b) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);
      return { stops, feed: most(auto, plain), lit: auto.filter((x, i) => i % 4 < 3 && x > 20).length, main: most([...main], alone) };
    });
    console.log(JSON.stringify(result));
    assert.ok(result.stops[0] > 5 && result.stops[1] < 0.1 && result.lit > 1000 && result.feed <= 2, `the orbiter saw the ground's exposure: ${JSON.stringify(result)}`);
    assert.equal(result.main, 0, "the instrument view changed the main one");
    return result;
  },

  6: async () => {
    const rows = (await Promise.all(['Earth', 'Mars', 'Titan'].map(name => inPage(async name => {
      const T = await import('/three.js'), v = makeViewer(T, world(name)), rows = [];
      v.getBodyMesh(name).mesh.material.color.setRGB(0.18, 0.18, 0.18);
      const white = p => { let n = 0; for (let i = 0; i < p.length; i += 4) n += Math.min(p[i], p[i + 1], p[i + 2]) >= 250; return +(400 * n / p.length).toFixed(1); };
      for (const sun of [60, 14, 3, -3]) {
        const { eye, up, sunward } = standAt(name, sun, 0.05), across = [up[1] * sunward[2] - up[2] * sunward[1], up[2] * sunward[0] - up[0] * sunward[2], up[0] * sunward[1] - up[1] * sunward[0]];
        const level_ = (yaw, pitch = -0.09) => sunward.map((s, i) => Math.cos(yaw) * s + Math.sin(yaw) * across[i] + pitch * up[i]);
        for (const [view, to, over, fov] of [['sunward', level_(0), up, 50], ['across', level_(Math.PI / 2), up, 50], ['away', level_(Math.PI), up, 50], ['zenith', up, sunward, 50], ['nadir', up.map(x => -x), sunward, 50], ['sunward 5°', level_(0, 0.05), up, 5]]) {
          const row = { world: name, sun, view };
          look(v, eye, eye.map((x, i) => x + to[i]), over, fov);
          for (const mode of ['normalized', 'automatic']) { v.setSolarExposurePolicy({ mode }); const p = grab(v); row[`${mode} upper`] = level(p, 64, 100); row[`${mode} lower`] = level(p, 64, 28); row[`${mode} white %`] = white(p); }
          rows.push({ ...row, stops: +stopsOf(v).toFixed(2) });
        }
        let last = null, step = 0; const draw = v.renderer.render; v.renderer.render = () => {};
        for (let a = 0; a <= 360; a++) { look(v, eye, eye.map((x, i) => x + level_(a * Math.PI / 180)[i]), up); v.renderFrame(); const s = stopsOf(v); if (last !== null) step = Math.max(step, Math.abs(s - last)); last = s; }
        v.renderer.render = draw; rows.at(-1).turn = +step.toFixed(3);
      }
      return rows;
    }, name)))).flat();
    console.table(rows);
    for (const name of ['Earth', 'Mars', 'Titan']) for (const sun of [14, 3, -3]) {
      const at = Object.fromEntries(rows.filter(r => r.world === name && r.sun === sun).map(r => [r.view, r]));
      assert.ok(at.sunward.stops < at.across.stops && at.across.stops < at.nadir.stops, `${name}, Sun ${sun}: ${JSON.stringify(at)}`);
      assert.ok(at.sunward['automatic lower'] > at.sunward['normalized lower'], `${name}, Sun ${sun}: the ground got no brighter`);
      assert.ok(at['sunward 5°'].stops < at.sunward.stops, `${name}, Sun ${sun}: a close view of the glow`);
    }
    for (const r of rows) { assert.ok(r['automatic white %'] <= 5, `burnt out: ${JSON.stringify(r)}`); if (r.turn !== undefined) assert.ok(r.turn < 0.06, `a turn has a step: ${JSON.stringify(r)}`); }
    return rows;
  },
};

const only = process.env.CL_SECTIONS?.split(',').map(Number), report = {};
try {
  for (const [n, run] of Object.entries(sections)) if (!only || only.includes(Number(n))) { report[n] = await run(); console.log(`section ${n} passes`); }
  if (out) { await mkdir(out, { recursive: true }); await writeFile(`${out}/automatic-exposure.json`, JSON.stringify(report, null, 1)); }
} finally { await browser.close(); }
