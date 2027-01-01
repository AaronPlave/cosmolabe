/** Stars on real frames: dimmed once by the air, gone by day, back by night (#212, #219).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-star-visibility-webgl.mjs [OUTPUT]
 *
 *   1. The light of a star through the air of Earth and Mars, per channel, against an integral along the
 *      ray, from the zenith to the horizon and from the ground to orbit. Within 5%, and no step at the shell.
 *   2. With the Sun up on Earth and Mars no star is more than 1 level over the sky, wherever the camera looks.
 *   3. Stars come and go gradually on a tilt, a climb and through sunset: finer frames make smaller changes.
 *   4. A total eclipse, the Moon by day and night, and open space beside and away from a sunlit world.
 *   5. An instrument view has the stars of its own exposure, and leaves those of the main view alone.
 *   6. The Sun over the ground of Earth and Mars: its true width, no darker than the sky at its edge, redder
 *      than the noon Sun where the air reddens it, and glare that takes the same colour.
 *
 * `CL_SECTIONS=1,2` picks sections, `CL_GPU=software` software drawing where the default is a real GPU.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = process.argv[2], software = process.platform !== 'darwin' || process.env.CL_GPU === 'software';
const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  export { transmittanceToSpace } from './packages/three/dist/AtmosphereModel.js';` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH ?? process.env.CL_CHROMIUM,
  args: software ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] : ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu'] });

function helpers() {
  const k = 1e-3;
  window.rad = Math.PI / 180;
  window.WORLDS = { Earth: [6378.1, 1], Mars: [3396.2, 1.524], Moon: [1737.4, 1] };
  /** Stars as [direction in scene axes, V magnitude], all of the Sun's colour index. */
  window.makeViewer = async (T, items, stars, { size = 256, ...options } = {}) => {
    const buffer = new ArrayBuffer(8 + 20 * stars.length), view = new DataView(buffer);
    for (let i = 0; i < 4; i++) view.setUint8(i, 'STAR'.charCodeAt(i));
    view.setUint32(4, stars.length, true);
    stars.forEach(([d, mag], i) => { [...d, mag, 0.65].forEach((x, j) => view.setFloat32(8 + 20 * i + 4 * j, x, true)); });
    const canvas = document.createElement('canvas'), box = document.createElement('div');
    box.style.cssText = canvas.style.cssText = `display:block;width:${size}px;height:${size}px`; box.append(canvas); document.body.append(box);
    const universe = new T.Universe(); universe.loadCatalog({ name: 'stars', items });
    const v = new T.UniverseRenderer(canvas, universe, { scaleFactor: k, minBodyPixels: 0, showStars: true, starFieldOptions: { catalogUrl: URL.createObjectURL(new Blob([buffer])) }, showLabels: false, showTrajectories: false, antialias: false, bloom: { enabled: false }, modelResolver: url => url, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    while (v.starField.getCatalogStatus().state !== 'ready') { if (v.starField.getCatalogStatus().state === 'error') throw new Error('star catalog'); await new Promise(r => setTimeout(r, 5)); }
    return v;
  };
  window.world = (name, more = []) => {
    const [radius, au] = WORLDS[name];
    return [{ name, class: name === 'Moon' ? 'moon' : 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius, ...(name !== 'Moon' && { atmosphere: name }) } },
      { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, au * 149597870] }, geometry: { type: 'Globe', radius: 695000 } }, ...more];
  };
  /** Where the Sun, in +z, stands `elevation` degrees up, `height` km over the ground. */
  window.standAt = (name, elevation, height) => {
    const a = elevation * rad, r = WORLDS[name][0] + height;
    return { up: [Math.cos(a), 0, Math.sin(a)], eye: [r * Math.cos(a), 0, r * Math.sin(a)], sunward: [-Math.sin(a), 0, Math.cos(a)] };
  };
  window.look = (v, eye, dir, up, fov = 60) => {
    const c = v.camera, target = eye.map((x, i) => x + dir[i]);
    c.fov = fov; c.up.set(...up); c.position.set(...eye.map(x => x * k)); c.near = 1e-6; c.updateProjectionMatrix();
    v.cameraController.controls.target.set(...target.map(x => x * k)); c.up.set(...up); c.quaternion.setFromRotationMatrix(new T_.THREE.Matrix4().lookAt(new T_.THREE.Vector3(), new T_.THREE.Vector3(...dir), c.up)); c.updateMatrixWorld(true);
  };
  window.grab = v => {
    const gl = v.renderer.getContext(), p = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    v.renderFrame(); gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, p); return p;
  };
  window.stopsOf = v => v.getSolarExposureMetadata().stops;
  /** How far stars stand over the sky, in levels: the most of any channel and pixel, and the pixels over 1. */
  window.starLevels = v => {
    v.starField.visible = true; const on = grab(v); v.starField.visible = false; const off = grab(v); v.starField.visible = true;
    let most = 0, over = 0; for (let i = 0; i < on.length; i++) { if (i % 4 === 3) continue; const d = on[i] - off[i]; if (d > most) most = d; if (d > 1) over++; }
    return { most, over, stops: +stopsOf(v).toFixed(2) };
  };
  /** Directions spread evenly over the sky. */
  window.evenly = n => Array.from({ length: n }, (_, i) => { const z = 1 - (2 * i + 1) / n, r = Math.sqrt(1 - z * z), a = i * 2.399963229728653; return [r * Math.cos(a), r * Math.sin(a), z]; });
  window.mix = (a, b, t) => a.map((x, i) => Math.cos(t) * x + Math.sin(t) * b[i]);
}

const errors = [];
async function inPage(run, arg) {
  const page = await browser.newPage();
  try {
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://stars.test/**', route => {
      const { pathname } = new URL(route.request().url());
      return pathname === '/three.js' ? route.fulfill({ contentType: 'text/javascript', body: bundle }) : route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><body>' });
    });
    await page.goto('http://stars.test/');
    await page.evaluate(`window.__name = f => f; (${helpers})();`);
    await page.evaluate(async () => { window.T_ = await import('/three.js'); });
    return await page.evaluate(run, arg);
  } finally { await page.close(); }
}

const sections = {
  1: async () => {
    const rows = (await Promise.all(['Earth', 'Mars'].map(name => inPage(async name => {
      const T = T_, size = 64, rows = [], D = [0, 0, -1];
      // Opposite the Sun, and far brighter than any sky, so nothing else is in the numbers.
      const v = await makeViewer(T, world(name), [[D, 0]], { size, enhancedStars: true });
      v.setSolarExposurePolicy({ mode: 'fixed-reference' }); v.starField.setLinearFluxScale(3e4);
      const { atm } = v.atmosphereMeshes.get(name), R = WORLDS[name][0], shell = atm.model.heightKm;
      const light = () => {
        let sum; const buffer = v.sceneBuffer, present = buffer.present;
        buffer.present = function () {
          const raw = new Float32Array(size * size * 4), gl = v.renderer.getContext(); v.renderer.setRenderTarget(this.drawing); gl.readPixels(0, 0, size, size, gl.RGBA, gl.FLOAT, raw);
          sum = [0, 0, 0]; for (let i = 0; i < raw.length; i++) if (i % 4 < 3) sum[i % 4] += raw[i];
          return present.call(this);
        };
        try { v.renderFrame(); } finally { delete buffer.present; }
        return sum;
      };
      const measure = (h, elevation) => {
        // The star `elevation` degrees over the level at the eye.
        const a = -elevation * rad, r = R + h, up = [Math.cos(a), 0, Math.sin(a)], eye = up.map(x => r * x);
        // So narrow that the star's own spread covers no more than some 100 m of the limb.
        look(v, eye, D, [0, 1, 0], h > 1000 ? 0.01 : elevation < 0 ? 0.1 : 0.5);
        const through = light(); v.starField.visible = false; const sky = light(); v.starField.visible = true;
        atm.transmittance.visible = false; const clear = light(); v.starField.visible = false; const clearSky = light(); v.starField.visible = true; atm.transmittance.visible = true;
        const e = elevation * rad, got = through.map((x, i) => (clear[i] > clearSky[i] ? (x - sky[i]) / (clear[i] - clearSky[i]) : 0));
        return { got, want: T.transmittanceToSpace(atm.model, R, [0, r, 0], [Math.cos(e), Math.sin(e), 0], 4096) };
      };
      const row = (h, e, where) => { const { got, want } = measure(h, e); rows.push({ world: name, where, km: h, elevation: +e.toFixed(3), got, want, off: Math.max(...got.map((x, i) => Math.abs(x / want[i] - 1))) }); };
      for (const h of [0.002, 2, 10, 0.5 * shell, shell - 0.5]) for (const e of [90, 60, 30, 15, 8, 4, 2, 1]) row(h, e, 'up');
      // Down past the level, and from orbit, through the limb `low` km over the ground.
      for (const h of [0.5 * shell, shell - 0.5, shell + 0.5, 400, 20000]) for (const low of [2, 5, 10, 20, 40]) if (low < h && low < shell) row(h, -Math.acos((R + low) / (R + h)) / rad, 'limb');
      // Behind the ground there is nothing.
      const behind = [0.5 * shell, 400].map(h => Math.max(...measure(h, -Math.acos((R - 5) / (R + h)) / rad).got));
      // Across the shell on one ray: level, and down through the limb at 10 km.
      const steps = ['level', 'limb'].map(way => { const at = h => measure(h, way === 'level' ? 0 : -Math.acos((R + 10) / (R + h)) / rad).got; const a = at(shell - 0.05), b = at(shell + 0.05); return Math.max(...a.map((x, i) => Math.abs(x / b[i] - 1))); });
      v.dispose(); return { rows, behind, steps, name };
    }, name))));
    for (const { rows: all, name, behind, steps } of rows) {
      console.table(all.map(r => ({ world: r.world, where: r.where, km: r.km, elevation: r.elevation, got: r.got.map(x => x.toPrecision(3)).join(' '), want: r.want.map(x => x.toPrecision(3)).join(' '), 'off %': +(100 * r.off).toFixed(2) })));
      console.log(name, 'behind the ground', behind, 'step at the shell', steps);
    }
    for (const { rows: all, name, behind, steps } of rows) {
      // 2^-24 is the smallest light a half-float table holds: a star dimmed by 18 magnitudes.
      for (const r of all) r.got.forEach((x, i) => assert.ok(Math.abs(x - r.want[i]) <= 0.05 * r.want[i] + 2 ** -24, `star through air: ${JSON.stringify(r)}`));
      assert.ok(Math.max(...behind) < 1e-6, `${name}: a star through the ground`);
      assert.ok(Math.max(...steps) < 0.01, `${name}: a step at the shell, ${steps}`);
    }
    return rows;
  },

  2: async () => {
    const rows = (await Promise.all(['Earth', 'Mars'].map(name => inPage(async ({ name, size }) => {
      // As many stars as Sirius as fill every part of the sky: the real one is the worst there is.
      const v = await makeViewer(T_, world(name), evenly(4000).map(d => [d, -1.46]), { size }), rows = [];
      for (const sun of [60, 20, 5, 1, 0]) for (const h of [0.002, 10]) {
        const { eye, up, sunward } = standAt(name, sun, h), side = [0, 1, 0], out = { world: name, sun, km: h, most: 0, view: '' };
        for (const [view, d] of [['sunward', mix(sunward, up, 0.3)], ['across', mix(side, up, 0.3)], ['away', mix(sunward.map(x => -x), up, 0.3)], ['zenith', up]]) {
          look(v, eye, d, view === 'zenith' ? sunward : up); const s = starLevels(v); if (s.most >= out.most) Object.assign(out, s, { view });
        }
        rows.push(out);
      }
      v.dispose(); return rows;
    }, { name, size: software ? 540 : 1080 })))).flat();
    console.table(rows);
    // Half the rows makes each pixel four times as wide, and a star in it a quarter as bright: for 1080 rows use the GPU.
    for (const r of rows) assert.ok(r.most <= 1, `a star by day: ${JSON.stringify(r)}`);
    return rows;
  },

  3: async () => {
    const rows = (await Promise.all(['Earth', 'Mars'].map(name => inPage(async name => {
      const T = T_, size = 128, out = [];
      // The star the camera looks at, in the middle of the picture, and its height over the sky beside it, in levels.
      const walk = async (label, place) => {
        const runs = [];
        for (const frames of [60, 240]) {
          const v = await makeViewer(T, world(name), [[[0, -1, 0], -1.46], [[1, 0, 0], -1.46], [[0, 0, -1], -1.46]], { size });
          const at = []; let last = null, step = 0;
          for (let i = 0; i <= frames; i++) { place(v, i / frames); const s = starLevels(v); at.push(s.most); if (last !== null) step = Math.max(step, Math.abs(s.most - last)); last = s.most; }
          runs.push({ step, from: at[0], to: last, most: Math.max(...at) }); v.dispose();
        }
        out.push({ world: name, walk: label, from: runs[1].from, to: runs[1].to, most: runs[1].most, 'step of 60': runs[0].step, 'of 240': runs[1].step });
      };
      const X = [1, 0, 0], fov = 13.5; // The pixels of 60 degrees over 569 rows at 128.
      // Sunset with the star overhead, from the Sun 3 degrees up to deep night.
      await walk('sunset', (v, t) => { const { eye, up } = standAt(name, 3 - (name === 'Mars' ? 45 : 23) * t, 0.002); look(v, eye, up, [0, 1, 0], fov); v.starField.quaternion.setFromUnitVectors(new T.THREE.Vector3(...X), new T.THREE.Vector3(...up)); });
      // Tilting up from the horizon to the zenith in late dusk, following the star there.
      await walk('tilt', (v, t) => { const { eye, up, sunward } = standAt(name, name === 'Mars' ? -18 : -9, 0.002), d = mix(sunward, up, (8 + 82 * t) * rad); look(v, eye, d, [0, 1, 0], fov); v.starField.quaternion.setFromUnitVectors(new T.THREE.Vector3(...X), new T.THREE.Vector3(...d)); });
      // Climbing out of a sunlit sky, looking straight up.
      await walk('climb', (v, t) => { const { eye, up } = standAt(name, 30, 0.01 * 10 ** (4.5 * t)); look(v, eye, up, [0, 1, 0], fov); v.starField.quaternion.setFromUnitVectors(new T.THREE.Vector3(...X), new T.THREE.Vector3(...up)); });
      return out;
    }, name)))).flat();
    console.table(rows);
    for (const r of rows) {
      // The tilt begins in the last glow over the horizon, the others in daylight.
      assert.ok(r.walk === 'tilt' ? r.from < 8 && r.to > 20 : r.from <= 1 && r.to > 30, `${r.world} ${r.walk}: no stars at the end, or some at the start: ${JSON.stringify(r)}`);
      // Whole levels: a change of one is the least there is.
      assert.ok(r['of 240'] <= Math.max(2, 0.5 * r['step of 60']), `${r.world} ${r.walk} has a jump: ${JSON.stringify(r)}`);
    }
    return rows;
  },

  4: async () => {
    const rows = await inPage(async () => {
      const T = T_, sky = evenly(4000).map(d => [d, 0]), rows = {}, size = 540;
      { // A total eclipse over Earth, the camera walking into the shadow. Looking away from the Sun.
        const r = WORLDS.Earth[0] + 0.05, x = r * Math.cos(0.7);
        const v = await makeViewer(T, world('Earth', [{ name: 'Shade', class: 'moon', trajectory: { type: 'FixedPoint', position: [x, 0, 360000] }, geometry: { type: 'Globe', radius: 1737.4 } }]), sky, { size });
        for (const [label, y] of [['eclipse, outside', 3500], ['eclipse, partial', 1200], ['eclipse, total', 0]]) { const eye = [x, y, Math.sqrt(r * r - x * x - y * y)], up = eye.map(e => e / r); look(v, eye, mix(up, [0, 0, 1], -0.6), [0, 1, 0]); rows[label] = starLevels(v); }
        v.dispose();
      }
      { const v = await makeViewer(T, world('Moon'), sky, { size });
        for (const [label, sun, tilt] of [['Moon, day, ground in view', 20, 10], ['Moon, day, only sky', 10, 90], ['Moon, night, ground in view', -40, 10]]) { const { eye, up, sunward } = standAt('Moon', sun, 0.002); look(v, eye, mix(sunward.map(c => -c), up, tilt * rad), tilt > 80 ? sunward : up); rows[label] = starLevels(v); }
        v.dispose(); }
      for (const name of ['Earth', 'Mars', 'Moon']) { const v = await makeViewer(T, world(name), sky, { size }), R = WORLDS[name][0], eye = [6 * R, 0, 0];
        for (const [label, d] of [['sunlit world in view', [-1, 0, 0]], ['looking away', [1, 0, 0]]]) { look(v, eye, d, [0, 1, 0]); rows[`${name}, orbit, ${label}`] = starLevels(v); }
        v.dispose(); }
      return rows;
    });
    console.table(rows);
    for (const [label, r] of Object.entries(rows)) {
      const open = /total|only sky|night|away/.test(label);
      // In totality the glow all around the horizon is left, so the sky does not open as far as by night.
      assert.ok(open ? r.most >= (label.includes('total') ? 10 : 20) : r.most <= 1, `${label}: ${JSON.stringify(r)}`);
    }
    return rows;
  },

  5: async () => {
    const result = await inPage(async () => {
      const T = T_, sky = evenly(4000).map(d => [d, 0]), size = 256, { THREE } = T;
      const orbiter = { name: 'Orbiter', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [40000, 0, 0] }, geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 20, verticalFov: 20 } };
      const v = await makeViewer(T, world('Earth', [orbiter]), sky, { size });
      const feed = document.createElement('canvas'); feed.style.cssText = `position:absolute;left:0;top:0;width:${size}px;height:${size}px`; v.renderer.domElement.parentElement.append(feed);
      v.setSensorsVisible(false); v.getBodyMesh('Orbiter').mesh.visible = false;
      const read = () => { grab(v); return feed.getContext('2d').getImageData(0, 0, feed.width, feed.height).data; };
      const levels = () => { v.starField.visible = true; read(); const on = read().slice(); v.starField.visible = false; const off = read().slice(); v.starField.visible = true; return on.reduce((m, x, i) => Math.max(m, x - off[i]), 0); };
      const change = (a, b) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);
      // The main view in deep night, the instrument on sunlit Earth.
      const night = standAt('Earth', -40, 0.05); look(v, night.eye, night.up, [0, 1, 0]);
      const alone = grab(v); v.setInstrumentView('Orbiter', { surface: feed }); read();
      const a = { main: starLevels(v).most, feed: levels(), stops: [stopsOf(v), v.getSolarExposureMetadata('instrument').stops], kept: change(alone, grab(v)) };
      v.setInstrumentView(null);
      // The other way round: the main view on sunlit Earth, and the instrument past it, into the dark.
      look(v, [30000, 0, 20000], [-30000, 0, -20000], [0, 1, 0]); const day = grab(v); v.setInstrumentView('Orbiter', { surface: feed }); read();
      const camera = v.instrumentView.camera, aim = v.instrumentView.update?.bind(v.instrumentView);
      const turned = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, -1), new THREE.Vector3(1, 0, 0));
      const exposeFor = v.updateAtmospheres; v.updateAtmospheres = function (c, draw) { if (c === camera) { c.quaternion.copy(turned); c.updateMatrixWorld(true); } return exposeFor.call(this, c, draw); };
      const b = { main: starLevels(v).most, feed: levels(), stops: [stopsOf(v), v.getSolarExposureMetadata('instrument').stops], kept: change(day, grab(v)), aim: !!aim };
      return { a, b };
    });
    console.log(JSON.stringify(result));
    const { a, b } = result;
    assert.ok(a.main > 20 && a.feed <= 1 && b.main <= 1 && b.feed > 20, `an instrument view without its own stars: ${JSON.stringify(result)}`);
    assert.ok(a.kept === 0 && b.kept === 0, 'the instrument view changed the main one');
    return result;
  },

  6: async () => {
    const rows = (await Promise.all(['Earth', 'Mars'].map(name => inPage(async name => {
      const T = T_, size = 360, rows = [], v = await makeViewer(T, world(name), [[[1, 0, 0], 6]], { size, bloom: { enabled: true } }), n = size * size;
      v.getBodyMesh(name).mesh.material.color.setRGB(0.18, 0.18, 0.18);
      const R = WORLDS[name][0] + 0.002, wide = 2 * Math.asin(695000 / (WORLDS[name][1] * 149597870 - R)) / rad;
      // The canvas in linear light, with the Sun and without it.
      const linear = p => Float32Array.from(p, b => { const s = b / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      for (const sun of [60, 10, 3, 1, 0.3]) for (const fov of [3, 20]) {
        v.setBloom({ enabled: true });
        const { eye, up } = standAt(name, sun, 0.002), body = v.getBodyMesh('Sun');
        look(v, eye, [0, 0, 1], up, fov); grab(v); const on = grab(v), lit = linear(on); body.mesh.visible = false; grab(v); const off = linear(grab(v)); body.mesh.visible = true;
        v.setBloom({ enabled: false }); grab(v); const bare = linear(grab(v)); // Without glare, for the width.
        const focal = size / 2 / Math.tan(fov * rad / 2), radius = Math.tan(wide * rad / 2) * focal, d = (i, c) => lit[4 * i + c] - off[4 * i + c];
        const at = (x, y) => (size / 2 - 1 - y) * size + size / 2 + x; let area = 0, least = 1; const glare = [0, 0, 0];
        for (let i = 0; i < n; i++) { const x = i % size + 0.5 - size / 2, y = Math.floor(i / size) + 0.5 - size / 2, r = Math.hypot(x, y); if (bare[4 * i] - off[4 * i] > 0.01 || bare[4 * i + 1] - off[4 * i + 1] > 0.01) area++; if (r < radius - 1) least = Math.min(least, 0.2126 * d(i, 0) + 0.7152 * d(i, 1) + 0.0722 * d(i, 2)); if (r > radius + 1.5 && r < radius + 6) for (let c = 0; c < 3; c++) glare[c] += d(i, c); }
        const centre = [0, 1, 2].map(c => on[4 * at(0, 0) + c]);
        rows.push({ world: name, sun, fov, 'true width px': +(2 * radius).toFixed(1), 'drawn px': +(2 * Math.sqrt(area / Math.PI)).toFixed(1), 'least over the sky': +least.toFixed(3), centre: centre.join(' '), glare: glare.map(x => +x.toFixed(2)).join(' '), stops: +stopsOf(v).toFixed(2) });
      }
      v.dispose(); return rows;
    }, name)))).flat();
    console.table(rows);
    const numbers = text => text.split(' ').map(Number), at = (world, sun, fov) => rows.find(r => r.world === world && r.sun === sun && r.fov === fov);
    for (const r of rows) {
      if (r.fov === 3) assert.ok(Math.abs(r['drawn px'] / r['true width px'] - 1) < 0.05, `the Sun's width: ${JSON.stringify(r)}`);
      assert.ok(r['least over the sky'] >= 0, `the Sun's edge is darker than the sky: ${JSON.stringify(r)}`);
      assert.ok(numbers(r.glare)[0] > 0, `no glare: ${JSON.stringify(r)}`);
    }
    const blue = text => { const [red, , b] = numbers(text); return b / red; };
    // On Earth a setting Sun is yellow to orange, and its glare with it. Dust on Mars lets blue through best.
    assert.ok(blue(at('Earth', 0.3, 3).centre) < 0.8 && blue(at('Earth', 60, 3).centre) > 0.97, 'the disk does not redden');
    assert.ok(blue(at('Earth', 1, 20).glare) < 0.3 * blue(at('Earth', 60, 20).glare), 'the glare does not redden');
    assert.ok(blue(at('Mars', 0.3, 3).centre) >= 1 && blue(at('Mars', 1, 20).glare) > blue(at('Mars', 60, 20).glare), 'a low Sun on Mars is not bluer');
    return rows;
  },
};

const only = process.env.CL_SECTIONS?.split(',').map(Number), report = {};
try {
  report.gpu = await inPage(() => { const gl = document.createElement('canvas').getContext('webgl2'); return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL); });
  console.log(report.gpu);
  for (const [n, run] of Object.entries(sections)) if (!only || only.includes(Number(n))) { report[n] = await run(); assert.deepEqual(errors, []); console.log(`section ${n} passes`); }
  if (out) { await mkdir(out, { recursive: true }); await writeFile(`${out}/star-visibility.json`, JSON.stringify(report, null, 1)); }
} finally { await browser.close(); }
