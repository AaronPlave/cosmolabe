/** Automatic exposure while the view moves, on drawn frames (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-exposure-motion-webgl.mjs [OUTPUT]
 *
 * Moves at the speeds of the viewer's own controls, 60 frames a second, in shipped catalogs with the real stars: past Earth's
 * limb and back, a flight to a spacecraft and away, across Saturn's rings, a zoom, the Sun setting behind Earth from orbit, and a
 * total, a partial and an annular eclipse, looking at the Sun. Of each: the exposure, the brightness of the picture and the
 * largest change of both in one frame. Then the same move with four times the frames: what moves evenly changes by less
 * per frame, and a jump stays as large. With OUTPUT, nine pictures of each move and its numbers.
 *
 * `still`: one spacecraft in the main view and in an instrument view, on its way to being drawn: as a marker, before its model has
 * loaded, as it fades in, in an eclipse and hidden. The exposure closes for what is drawn and for nothing else.
 *
 * `CL_MOVES=approach,rings` picks moves, `CL_GPU=software` software drawing where the default is a real GPU: smaller, and every fourth frame.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const out = process.argv[2], software = process.platform !== 'darwin' || process.env.CL_GPU === 'software', only = process.env.CL_MOVES?.split(',');
const [width, height] = software ? [320, 180] : [1920, 1080], app = new URL('../apps/viewer/', import.meta.url);
const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const options = viewerBrowserOptions(), browser = await chromium.launch({ headless: true, ...options, executablePath: process.env.CHROMIUM_PATH ?? options.executablePath, args: [...options.args, ...(software ? ['--no-sandbox'] : [])] });
const errors = [];

function helpers() {
  const AU = 149597870.7, k = 1e-6, rad = Math.PI / 180;
  // The viewer's flights follow the clock. This one moves by frames, so every run sees the same ones.
  const clock = { now: performance.now() }; performance.now = () => clock.now;
  const catalog = name => fetch(`/catalog/${name}.json`).then(r => r.json());
  const point = position => ({ type: 'FixedPoint', position });
  const sun = (d, au = 1) => ({ name: 'Sun', class: 'star', trajectory: point(d.map(x => x * au * AU)), geometry: { type: 'Globe', radius: 695700 } });
  async function open(json, options) {
    const canvas = document.createElement('canvas'), box = document.createElement('div');
    box.style.cssText = canvas.style.cssText = `display:block;width:${innerWidth}px;height:${innerHeight}px`; box.append(canvas); document.body.replaceChildren(box);
    const universe = new T.Universe(); universe.loadCatalog(json);
    const v = new T.UniverseRenderer(canvas, universe, { scaleFactor: k, minBodyPixels: 0, showStars: true, starFieldOptions: { catalogUrl: '/stars.bin' }, showLabels: false, showTrajectories: false, antialias: true, bloom: { enabled: true }, modelResolver: path => `/catalog/${path}`, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    const wait = async done => { for (let i = 0; !done(); i++) { if (i > 3000) throw new Error('nothing loaded'); v.renderFrame(); await new Promise(r => setTimeout(r, 10)); } };
    await wait(() => v.starField.getCatalogStatus().state === 'ready'); v.ready = wait; return v;
  }
  const look = (v, eye, dir, up, fov = 60) => {
    const c = v.camera, V = T.THREE.Vector3; c.fov = fov; c.near = 1e-12; c.position.set(...eye).multiplyScalar(k); c.up.set(...up); c.updateProjectionMatrix();
    v.cameraController.controls.target.set(...eye.map((x, i) => x + dir[i])).multiplyScalar(k); c.quaternion.setFromRotationMatrix(new T.THREE.Matrix4().lookAt(new V(), new V(...dir), c.up)); c.updateMatrixWorld(true);
  };
  // The world the view is about, as the viewer always has one: sunlight is aimed at it.
  const about = (v, name) => { v.cameraController.setOriginBody(v.getBodyMesh(name)); v.renderFrame(); };
  const at = (v, name) => v.getBodyMesh(name).position.clone().divideScalar(k).toArray();
  const turn = (a, b, t) => a.map((x, i) => Math.cos(t) * x + Math.sin(t) * b[i]);
  const unit = a => { const l = Math.hypot(...a); return a.map(x => x / l); }, minus = (a, b) => a.map((x, i) => x - b[i]), plus = (a, b, s = 1) => a.map((x, i) => x + s * b[i]);
  /** Each move: seconds, and a function that puts the view where it is after `t` seconds. */
  const moves = {
    // 20,000 km over the day side, turning 60 degrees a second: from dark sky to Earth and back.
    limb: async () => { const v = await open(await catalog('earth-moon')); about(v, 'Earth'); const e = at(v, 'Earth'), s = unit(minus(at(v, 'Sun'), e)), eye = plus(e, s, 25000);
      const toEarth = s.map(x => -x), across = unit([-toEarth[1], toEarth[0], 0]); return { v, seconds: 3, place: t => look(v, eye, turn(toEarth, across, (-90 + 60 * Math.min(t, 3 - t)) * rad), [0, 0, 1]) }; },
    // The viewer's flight to a selected body, a second long, from 50 km. And back out the same way.
    approach: async () => craft(false), departure: async () => craft(true),
    // From dark sky across the rings to the planet and back, 50 degrees a second.
    rings: async () => { const v = await open(await catalog('atmosphere-saturn-shadow')), eye = [-90000, 90000, 330000];
      const toward = unit(minus([-100000, 0, 0], eye)), across = unit([toward[2], 0, -toward[0]]); return { v, seconds: 4, place: t => look(v, eye, turn(toward, across, (100 - 50 * Math.min(t, 4 - t)) * rad), [0, 1, 0]) }; },
    // On the Moon, a point of light from 3.6 million km, and out again: the lens 4 times longer each second.
    zoom: async () => { const v = await open(await catalog('earth-moon')); about(v, 'Moon'); const m = at(v, 'Moon'), s = unit(minus(at(v, 'Sun'), m)), eye = plus(m, s, 3.6e6), dir = unit(minus(m, eye)), side = unit([-dir[1], dir[0], 0]);
      return { v, seconds: 4, place: t => look(v, eye, turn(dir, side, 0.6 * rad), [0, 0, 1], 60 * 4 ** -Math.min(t, 4 - t)) }; },
    // 400 km up, looking at the Sun as it sets behind Earth, a minute each second.
    'orbital sunset': async () => { const v = await open(await catalog('atmosphere-earth-eclipse')); v.getBodyMesh('Eclipse moon').visible = false;
      return { v, seconds: 5, place: t => { const a = (104 + 60 * t / 92.5 / 60 * 360) * rad, r = 6778; look(v, [r * Math.cos(a), r * Math.sin(a), 0], [1, 0, 0], [0, 0, 1], 40); } }; },
    // The Moon over the Sun from the distance of Earth, its shadow moving 1 km/s, ten minutes each second.
    'total eclipse': async () => eclipse(360000, 0), 'partial eclipse': async () => eclipse(360000, 0.5), 'annular eclipse': async () => eclipse(405000, 0),
  };
  async function craft(away) {
    const v = await open({ name: 'craft', items: [sun([0.5, 0.4, 0.75]), { name: 'OSIRIS-REx', class: 'spacecraft', trajectory: point([0, 0, 0]), geometry: { type: 'Mesh', source: 'models/osiris-rex/bus.gltf', size: 0.006 } }] }), bm = v.getBodyMesh('OSIRIS-REx');
    await v.ready(() => bm.hasModel); const far = [0, 0, 50]; let started = false, path = [];
    const fly = () => { look(v, far, [0, 0, -1], [0, 1, 0]); v.renderFrame(); v.cameraController.flyTo(bm); started = true; };
    return { v, seconds: 1.2, restart: () => { started = false; path = []; }, place: (t, dt) => {
      if (!started) { fly(); if (away) { const frames = Math.round(1.2 / dt); for (let i = 0; i <= frames; i++) { clock.now += 1000 * dt; v.cameraController.update(dt); path.push(v.camera.position.clone().divideScalar(k).toArray()); } } }
      if (away) look(v, path[path.length - 1 - Math.round(t / dt)], [0, 0, -1], [0, 1, 0]); else clock.now += 1000 * dt; } };
  }
  async function eclipse(distance, off) {
    const v = await open({ name: 'eclipse', items: [sun([1, 0, 0]), { name: 'Moon', class: 'moon', trajectory: point([distance, 0, 0]), geometry: { type: 'Globe', radius: 1737.4 } }] });
    // `off` of the Sun's radius to the side of the middle. First contact is some 3400 km out.
    return { v, seconds: 12, place: t => look(v, [0, 600 * (t - 6), off * 0.2666 * rad * distance], [1, 0, 0], [0, 0, 1], 5) };
  }
  /** A spacecraft standing still, in every state of being drawn. */
  window.still = async () => {
    const rows = [], bus = { type: 'Mesh', source: 'models/osiris-rex/bus.gltf', size: 0.006 }, from = [0.5, 0.4, 0.75];
    const scene = (more = [], sunward = from) => ({ name: 'craft', items: [sun(sunward), { name: 'Craft', class: 'spacecraft', trajectory: point([0, 0, 0]), geometry: bus }, ...more] });
    const shoot = (v, label, px, { feed, view = 'main' } = {}) => {
      const bm = v.getBodyMesh('Craft'); if (px) look(v, [0, 0, bm.displayRadius * innerHeight / 2 / Math.tan(30 * rad) / px], [0, 0, -1], [0, 1, 0]);
      v.renderFrame(); let lit;
      if (feed) { const d = feed.getContext('2d').getImageData(0, 0, feed.width, feed.height).data; lit = d.filter((x, i) => i % 4 < 3 && x > 60).length; }
      rows.push({ label, px, drawn: bm.isModelVisible ? 'model' : bm.mesh.visible ? 'placeholder' : 'nothing', opacity: +bm.modelOpacity.toFixed(3), stops: +v.getSolarExposureMetadata(view).stops.toFixed(3), ...(feed && { lit }) });
    };
    for (const [label, options] of [['bare', {}], ['marker', { minBodyPixels: 4, positionGlyphs: true }], ['least size', { minBodyPixels: 4, positionGlyphs: false }]]) {
      let allow; const wait = new Promise(r => { allow = r; }), load = window.fetch; // The model is held back.
      window.fetch = async (...a) => { if (/gltf|glb/.test(String(a[0].url ?? a[0]))) await wait; return load(...a); };
      const v = await open(scene(), options), bm = v.getBodyMesh('Craft');
      for (const px of [0.01, 1, 3]) shoot(v, `${label}, loading`, px);
      allow(); await v.ready(() => bm.hasModel); window.fetch = load;
      for (const px of [0.01, 1, 1.999, 2.001, 2.3, 3, 4, 5, 30]) shoot(v, label, px);
      bm.visible = false; shoot(v, `${label}, hidden`, 30); v.dispose();
    }
    // In the shadow of a world that is out of the picture, and half out of it.
    for (const [label, y] of [['eclipse', 0], ['half an eclipse', 1000], ['sunlight', 1100]]) {
      const v = await open(scene([{ name: 'Shade', class: 'moon', trajectory: point([2e5, y, 0]), geometry: { type: 'Globe', radius: 1000 } }], [1, 0, 0])); await v.ready(() => v.getBodyMesh('Craft').hasModel); shoot(v, label, 30); v.dispose();
    }
    // An instrument 2 km away, in a carrier of its own, looking at it. The main view is far, and beside either one.
    const v = await open(scene([{ name: 'Carrier', class: 'spacecraft', trajectory: point([0, 0, 2]), geometry: bus }, { name: 'Camera', class: 'spacecraft', center: 'Carrier', trajectory: point([0, 0, 0]), geometry: { type: 'Sensor', target: 'Craft', shape: 'rectangular', horizontalFov: 1, verticalFov: 1 } }]));
    await v.ready(() => v.getBodyMesh('Craft').hasModel && v.getBodyMesh('Carrier').hasModel); v.setSensorsVisible(false);
    const feed = document.createElement('canvas'), size = Math.min(innerHeight, 540); feed.style.cssText = `position:absolute;left:0;top:0;width:${size}px;height:${size}px`; document.body.append(feed); v.setInstrumentView('Camera', { surface: feed });
    for (const [label, eye] of [['far', [0, 0, 3000]], ['beside the carrier', [0.05, 0, 2.02]], ['beside the craft', [0.02, 0, 0.02]]]) { look(v, eye, [0, 0, 1], [0, 1, 0]); v.renderFrame(); shoot(v, `instrument, main view ${label}`, 0, { feed, view: 'instrument' }); }
    v.dispose(); return rows;
  };
  window.moves = moves;
  window.run = async (name, every) => {
    const { v, seconds, place, restart } = await moves[name](), gl = v.renderer.getContext(), pictures = [], rows = [], count = Math.round(seconds * 60);
    const render = v.renderer.render, quietly = draw => { v.renderer.render = () => {}; try { draw(); } finally { v.renderer.render = render; } };
    const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    const level = () => { gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels); let sum = 0, white = 0; for (let i = 0; i < pixels.length; i += 4) { const p = Math.max(pixels[i], pixels[i + 1], pixels[i + 2]); sum += p; white += p >= 250; } return [sum / pixels.length * 4, 100 * white / pixels.length * 4]; };
    for (let i = 0; i <= count; i++) {
      place(i / 60, 1 / 60);
      if (i % every) { quietly(() => v.renderFrame()); rows.push({ stops: v.getSolarExposureMetadata().stops }); continue; }
      v.renderFrame(); const [mean, white] = level(); rows.push({ stops: v.getSolarExposureMetadata().stops, mean, white });
      if (Array.from({ length: 9 }, (_, n) => Math.round(n * count / 8 / every) * every).includes(i)) pictures.push(v.renderer.domElement.toDataURL('image/jpeg', 0.9));
    }
    // The same way again with four times the frames, for the exposure alone: nothing is drawn.
    restart?.(); const fine = [];
    quietly(() => { for (let i = 0; i <= 4 * count; i++) { place(i / 240, 1 / 240); v.renderFrame(); fine.push(v.getSolarExposureMetadata().stops); } });
    v.dispose(); return { rows, fine, pictures };
  };
}

const names = ['still', 'limb', 'approach', 'departure', 'rings', 'zoom', 'orbital sunset', 'total eclipse', 'partial eclipse', 'annular eclipse'].filter(n => !only || only.includes(n.replaceAll(' ', '-')));
const largest = v => v.reduce((m, x, i) => (i ? Math.max(m, Math.abs(x - v[i - 1])) : 0), 0);
/** Changes of direction, leaving out wobbles of less than `least`. */
const turns = (v, least) => { let n = 0, last = 0, from = v[0]; for (const x of v) if (Math.abs(x - from) > least) { const d = Math.sign(x - from); if (last && d !== last) n++; last = d; from = x; } return n; };
const report = [];
async function openPage(name) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on('pageerror', e => errors.push(`${name}: ${e.message}`)); page.on('console', m => { if (/GL_INVALID|WebGLProgram/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
  await page.route(url => url.hostname === 'motion.test', route => {
    const path = new URL(route.request().url()).pathname, file = path === '/stars.bin' ? new URL('public/stars.bin', app) : path.startsWith('/catalog/') ? new URL(`test-catalogs/${path.slice(9)}`, app) : null;
    if (path === '/three.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (file) return existsSync(file) ? route.fulfill({ body: readFileSync(file) }) : route.fulfill({ status: 404 });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0}</style><body>' });
  });
  await page.goto('http://motion.test/'); await page.evaluate(async () => { window.T = await import('/three.js'); }); await page.evaluate(`window.__name = f => f; (${helpers})();`);
  return page;
}
async function one(name) {
  const page = await openPage(name), { rows, fine, pictures } = await page.evaluate(([n, every]) => window.run(n, every), [name, software ? 4 : 1]); await page.close();
  const stops = rows.map(r => r.stops), drawn = rows.filter(r => r.mean !== undefined), mean = drawn.map(r => r.mean);
  const row = { move: name, from: stops[0], least: Math.min(...stops), most: Math.max(...stops), to: stops.at(-1), 'stops a frame': largest(stops), 'of 240 a second': largest(fine), turns: turns(stops, 0.1), 'level a frame': largest(mean), 'most white %': Math.max(...drawn.map(r => r.white)) };
  report.push({ ...row, stops, mean });
  if (out) {
    await mkdir(out, { recursive: true }); const w = 480, h = 270;
    await sharp({ create: { width: 3 * w + 8, height: 3 * h + 8, channels: 3, background: '#fff' } }).composite(await Promise.all(pictures.map(async (p, i) => ({ input: await sharp(Buffer.from(p.split(',')[1], 'base64')).resize(w, h).toBuffer(), left: i % 3 * (w + 4), top: Math.floor(i / 3) * (h + 4) })))).png().toFile(`${out}/${name.replaceAll(' ', '-')}.png`);
  }
}
try {
  if (names[0] === 'still') {
    names.shift(); const page = await openPage('still'), rows = await page.evaluate(() => window.still()); await page.close(); console.table(rows); assert.deepEqual(errors, []);
    const before = rows.filter(r => r.px === 1.999);
    for (const r of before) { const next = rows[rows.indexOf(r) + 1]; assert.ok(Math.abs(next.stops - r.stops) < 0.1, `a jump as the model takes over: ${JSON.stringify([r, next])}`); }
    for (const r of rows) {
      const text = JSON.stringify(r);
      if (r.label.startsWith('instrument')) { assert.ok(r.stops < 0.5 && r.lit > 20 && r.lit === rows.at(-1).lit && r.stops === rows.at(-1).stops, `the instrument view follows the main one: ${text}`); continue; }
      if (r.label === 'eclipse') assert.ok(r.stops > 14.9, text); else if (r.label === 'half an eclipse') assert.ok(r.stops < 10, text); else if (r.label === 'sunlight') assert.ok(r.stops < 0.5, text);
      else if (r.drawn === 'placeholder' && !r.label.endsWith('loading')) assert.ok(r.stops > 14.9, `closed for a dot that marks a position: ${text}`);
      else if (r.drawn === 'nothing' || r.label.endsWith('hidden') || r.px < 0.5) assert.ok(r.stops > 14.9, `closed for what is not drawn: ${text}`);
      else if (r.drawn === 'model') assert.ok(Math.abs(r.stops - 15 * (1 - r.opacity)) < 0.6, `the exposure does not follow the fade: ${text}`);
    }
  }
  for (const name of names) await one(name);
  const round = r => Object.fromEntries(Object.entries(r).filter(([, v]) => !Array.isArray(v)).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(3) : v]));
  if (report.length) console.table(report.map(round)); if (out) await writeFile(`${out}/exposure-motion.json`, JSON.stringify(report));
  assert.deepEqual(errors, []);
  // Where each move begins, its least, its most and its end: open in the dark, closed for what is sunlit, back the way it came.
  const open = s => s > 14.9, shut = s => s < 0.5, some = s => s > 10, any = () => true;
  const expected = { limb: [open, shut, open, open, 1], approach: [open, shut, open, shut, 0], departure: [shut, shut, open, open, 0], rings: [open, shut, open, open, 1], zoom: [s => s > 5, shut, any, s => s > 5, 1],
    'orbital sunset': [shut, shut, some, some, 0], 'total eclipse': [shut, shut, some, shut, 1], 'partial eclipse': [shut, shut, shut, shut, 0], 'annular eclipse': [shut, shut, shut, shut, 0] };
  for (const r of report) {
    const [from, least, most, to, back] = expected[r.move], text = JSON.stringify(round(r));
    assert.ok(from(r.from) && least(r.least) && most(r.most) && to(r.to), `exposure of ${text}`);
    assert.equal(r.turns, back, `the exposure goes back and forth: ${text}`);
    assert.ok(r['of 240 a second'] <= 0.5 * r['stops a frame'] + 0.05, `a jump of the exposure: ${text}`);
  }
  console.log('exposure in motion: pass');
} finally { await browser.close(); }
