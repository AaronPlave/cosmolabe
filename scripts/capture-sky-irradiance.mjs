#!/usr/bin/env node
/**
 * Ground-level atmospheric lighting A/B (#209) in the viewer, on the local GPU.
 *
 * Each row holds the camera, epoch, exposure, terrain and imagery fixed and
 * renders three lighting variants by recompiling the same materials:
 *   main        - the sky irradiance line removed (direct Sun only, as on main)
 *   isotropic   - horizontal sky irradiance x (1 + cos tilt)/2
 *   directional - this branch: order-2 directional sky irradiance
 *
 * Mars uses the #417 Gale (Dingo Gap) and Jezero ground poses from
 * scripts/lib/mars-ground-poses.mjs. Gale is held body-fixed while the epoch
 * moves through midday, low Sun, sunset, twilight and night; the Curiosity
 * rover is seen from 7 m across the Sun's azimuth: sunward and shaded faces. Earth eye-level views
 * look at the zenith and the horizon towards, across and away from the Sun,
 * then climb through the atmosphere. Titan and the airless Moon are controls:
 * the Moon must not change at all.
 *
 * Playback is frozen, viewpoints are applied once, streamed terrain is waited
 * for by coverage, and each capture records its epoch, Sun elevation, eye
 * position and exposure. Frame time per variant is synchronized throughput at
 * the capture resolution (timer queries are unreliable on ANGLE Metal).
 *
 *   npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
 *   node scripts/capture-sky-irradiance.mjs http://127.0.0.1:5296 /tmp/sky-irradiance-captures
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { galeCatalog, galeView, jezeroCatalog, placeJezeroCamera } from './lib/mars-ground-poses.mjs';

const [base = 'http://127.0.0.1:5296', out = '/tmp/sky-irradiance-captures'] = process.argv.slice(2);
const VARIANTS = ['main', 'isotropic', 'directional'];
const WIDTH = 1920, HEIGHT = 1080, TILE_W = 480, TILE_H = 270;
await mkdir(out, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());

/** Installed in the page once the renderer exists. */
function installHelpers() {
  const r = window.renderer, V = (a) => r.camera.position.clone().fromArray(a);
  const frame = (name) => {
    const b = r.getBodyMesh(name);
    const q = b.bodyToWorldQuaternion(b.quaternion.clone()), qi = q.clone().invert();
    const center = b.getWorldPosition(r.camera.position.clone());
    return {
      toFixed: p => p.clone().sub(center).divideScalar(r.scaleFactor).applyQuaternion(qi),
      dirToFixed: v => v.clone().applyQuaternion(qi),
      toWorld: p => p.clone().applyQuaternion(q).multiplyScalar(r.scaleFactor).add(center),
      dirToWorld: v => v.clone().applyQuaternion(q),
      center,
    };
  };
  const ctl = () => r.cameraController.controls;
  const helpers = {
    freeze() {
      window.cosmo.setPlaying(false);
      r.timeController.pause();
      window.cosmo.untrack();
      r.cameraController.cancelAnimation(); // e.g. the catalog's default-viewpoint flight
      ctl().enableDamping = false;
      r.setLabelsVisible(false);
      r.setTrajectoriesVisible(false);
      r.renderFrame();
    },
    saveCamera(name) {
      const f = frame(name);
      return { eye: f.toFixed(r.camera.position).toArray(), target: f.toFixed(ctl().target).toArray(), up: f.dirToFixed(r.camera.up).toArray() };
    },
    applyCamera(name, pose) {
      const f = frame(name);
      r.camera.position.copy(f.toWorld(V(pose.eye)));
      ctl().target.copy(f.toWorld(V(pose.target)));
      r.camera.up.copy(f.dirToWorld(V(pose.up)).normalize());
      r.camera.lookAt(ctl().target);
      r.renderFrame();
    },
    sunElevation(name) {
      const f = frame(name), eye = r.camera.position;
      const up = eye.clone().sub(f.center).normalize();
      const sun = r.getBodyMesh('Sun').getWorldPosition(eye.clone()).sub(eye).normalize();
      return Math.asin(up.dot(sun)) * 180 / Math.PI;
    },
    setEt(name, pose, et) {
      r.timeController.setTime(et);
      r.renderFrame();
      helpers.applyCamera(name, pose);
      return { et: r.timeController.et, sun: helpers.sunElevation(name) };
    },
    /** Eye-level pose at Sun elevation `el`, looking at the zenith or along a horizon azimuth. */
    eyeLevel(name, el, look, altitudeKm = 0.002, pitchDeg = -5) {
      const f = frame(name), b = r.getBodyMesh(name), R = b.body.radii?.[0] ?? b.displayRadius;
      const s = f.dirToFixed(r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(f.center)).normalize();
      const p = s.clone().cross(Math.abs(s.z) < 0.9 ? V([0, 0, 1]) : V([0, 1, 0])).normalize();
      const e = el * Math.PI / 180;
      const up = s.clone().multiplyScalar(Math.sin(e)).addScaledVector(p, Math.cos(e)).normalize();
      const sunward = s.clone().addScaledVector(up, -Math.sin(e)).normalize();
      const across = up.clone().cross(sunward).normalize();
      const eye = up.clone().multiplyScalar(R + altitudeKm);
      if (look === 'zenith') return { eye: eye.toArray(), target: eye.clone().add(up).toArray(), up: sunward.toArray() };
      const h = { sunward, across, 'anti-sun': sunward.clone().negate() }[look];
      // Look below the local horizontal by the horizon dip plus `pitchDeg`, so ground fills the lower frame.
      const pitch = pitchDeg * Math.PI / 180 - Math.acos(R / (R + altitudeKm));
      const dir = h.clone().multiplyScalar(Math.cos(pitch)).addScaledVector(up, Math.sin(pitch));
      return { eye: eye.toArray(), target: eye.clone().add(dir).toArray(), up: up.toArray() };
    },
    /** Camera `rangeKm` from a model on the surface, 1.5 m up, looking across the Sun's azimuth at it. */
    roverPose(name, model, rangeKm = 0.007) {
      const f = frame(name), rover = f.toFixed(r.getBodyMesh(model).getWorldPosition(V([0, 0, 0])));
      const up = rover.clone().normalize();
      const sun = f.dirToFixed(r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(f.center)).normalize();
      const sunward = sun.clone().addScaledVector(up, -sun.dot(up)).normalize();
      const across = up.clone().cross(sunward).normalize();
      const target = rover.clone().addScaledVector(up, 0.001);
      const eye = rover.clone().addScaledVector(across, rangeKm).addScaledVector(sunward, -0.3 * rangeKm).addScaledVector(up, 0.0015);
      return { eye: eye.toArray(), target: target.toArray(), up: up.toArray() };
    },
    /**
     * Recompile every drawn material for a lighting variant. Returns how many
     * drawn programs carry the sky line and the isotropic define, read back
     * from the linked shaders (programs are cached across rows).
     */
    setVariant(variant) {
      const webgl = r.getContext().webglRenderer, render = webgl.renderBufferDirect, mats = new Set();
      const drawn = () => {
        mats.clear();
        webgl.renderBufferDirect = function (cam, scene, geometry, material) { mats.add(material); return render.apply(this, arguments); };
        try { r.renderFrame(); } finally { webgl.renderBufferDirect = render; }
      };
      drawn();
      window.skyCapPatched ??= new Map();
      for (const m of mats) {
        if (!window.skyCapPatched.has(m)) window.skyCapPatched.set(m, { compile: m.onBeforeCompile, key: m.customProgramCacheKey });
        const { compile, key } = window.skyCapPatched.get(m);
        m.customProgramCacheKey = function () { return key.call(this) + '_skycap_' + variant; };
        m.onBeforeCompile = function (shader, renderer) {
          compile.call(this, shader, renderer);
          if (!shader.fragmentShader.includes('computeSkyIrradiance(vAPWorldPos')) return;
          if (variant === 'main') shader.fragmentShader = shader.fragmentShader.replace(/irradiance \+= computeSkyIrradiance\([^;]*;/, ';');
          if (variant === 'isotropic') shader.fragmentShader = '#define COSMOLABE_SKY_ISOTROPIC\n' + shader.fragmentShader;
          // Profiling only: the sky term evaluated four times (distinct inputs, so not merged), or without its LUT fetches.
          if (variant === 'x4') shader.fragmentShader = shader.fragmentShader.replace(/irradiance \+= (computeSkyIrradiance\(vAPWorldPos)([^;]*);/,
            (_, call, rest) => `irradiance += 0.25 * (${[0, 1, 2, 3].map(k => `${call} + vec3(${k}e-9)${rest}`).join(' + ')});`);
          if (variant === 'nofetch') shader.fragmentShader = 'vec4 skyNoFetch(sampler2D s, vec2 p) { return vec4(p * 1e-3, 1e-3, 1.0); }\n'
            + shader.fragmentShader.replace(/texture2D\(lut, /g, 'skyNoFetch(lut, ');
          // The frame-constant Sun and camera transformed on the CPU. Exact only while the
          // frame is frozen (values taken at compile time), which is all profiling needs.
          if (variant === 'pretransformed') {
            const u = shader.uniforms, toPlanet = u.uAPWorldToPlanet.value;
            u.uAPSunPlanetPos = { value: u.uAPSunWorldPos.value.clone().applyMatrix4(toPlanet) };
            u.uAPCameraPlanetPos = { value: u.uAPCameraWorldPos.value.clone().applyMatrix4(toPlanet) };
            shader.fragmentShader = 'uniform vec3 uAPSunPlanetPos;\nuniform vec3 uAPCameraPlanetPos;\n' + shader.fragmentShader
              .replace(/\(uAPWorldToPlanet \* vec4\(uAPSunWorldPos, 1\.0\)\)\.xyz/g, 'uAPSunPlanetPos')
              .replace(/\(uAPWorldToPlanet \* vec4\(uAPCameraWorldPos, 1\.0\)\)\.xyz/g, 'uAPCameraPlanetPos');
          }
        };
        m.needsUpdate = true;
      }
      r.renderFrame();
      drawn();
      const gl = webgl.getContext(), programs = new Set();
      for (const m of mats) { const p = webgl.properties.get(m).currentProgram; if (p) programs.add(p.program); }
      let sky = 0, isotropic = 0;
      for (const program of programs) {
        const fragment = gl.getAttachedShaders(program).map(sh => gl.getShaderSource(sh)).join('\n');
        if (/irradiance \+= computeSkyIrradiance\(/.test(fragment)) sky++;
        if (fragment.includes('#define COSMOLABE_SKY_ISOTROPIC')) isotropic++;
      }
      return { programs: programs.size, sky, isotropic };
    },
    /**
     * Synchronized wall time per whole frame over 30 back-to-back
     * frames. Timer queries on this Metal/ANGLE stack swing by 3-10x between
     * identical batches, so throughput is the steadier measure here; the CPU
     * share is identical across shader variants.
     */
    frameMs() {
      const gl = r.getContext().webglRenderer.getContext(), px = new Uint8Array(4);
      const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      for (let i = 0; i < 10; i++) r.renderFrame();
      sync();
      const t0 = performance.now();
      for (let i = 0; i < 30; i++) r.renderFrame();
      sync();
      return (performance.now() - t0) / 30;
    },
    state(name) {
      const gl = r.getContext().webglRenderer.getContext(), debug = gl.getExtension('WEBGL_debug_renderer_info');
      const b = r.getBodyMesh(name), m = b.terrainManager;
      return {
        et: r.timeController.et, sunElevationDeg: helpers.sunElevation(name), camera: helpers.saveCamera(name),
        exposure: window.__cosmolabe.getExposureMetadata(), canvas: [gl.drawingBufferWidth, gl.drawingBufferHeight],
        gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
        terrain: m ? { visible: m.group.visible, transition: b.surfaceTransitionState, baseUncoveredBlocks: m.cubeImageryStats?.baseUncoveredBlocks } : null,
        draws: { calls: r.getContext().webglRenderer.info.render.calls, triangles: r.getContext().webglRenderer.info.render.triangles },
      };
    },
  };
  window.skyCap = helpers;
}

/** Streamed Mars terrain and imagery fully covered and idle; static globes need nothing. */
async function settle(page, body) {
  await page.waitForFunction(body => {
    const b = window.renderer.getBodyMesh(body), m = b?.terrainManager;
    window.renderer.renderFrame();
    if (body !== 'Mars') return !m || !m.group.visible;
    if (!m?.group.visible) return false;
    const s = m.cubeImageryStats, network = m.metrics.network;
    return b.surfaceTransitionState === 'streamed' && (s?.baseUncoveredBlocks ?? 0) === 0
      && !s?.inFlight && !s?.queued && !network.downloading && !network.parsing;
  }, body, { timeout: 180_000, polling: 250 });
}

async function openPage(catalog, view) {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /shader|GL_INVALID|WebGLProgram/i.test(message.text())) errors.push(message.text());
  });
  const url = new URL(base);
  url.searchParams.set('catalog', catalog);
  url.searchParams.set('test', '1');
  if (view) url.searchParams.set('view', JSON.stringify(view));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 180_000 });
  await page.evaluate(installHelpers);
  await page.evaluate(() => window.skyCap.freeze());
  return { page, errors };
}

function stats(png) {
  return sharp(png).raw().toBuffer({ resolveWithObject: true }).then(({ data, info }) => {
    const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const half = (from, to) => {
      const lum = [], rgb = [0, 0, 0];
      for (let y = from; y < to; y++) for (let x = 0; x < info.width; x++) {
        const i = (y * info.width + x) * info.channels, c = [lin(data[i]), lin(data[i + 1]), lin(data[i + 2])];
        rgb[0] += c[0]; rgb[1] += c[1]; rgb[2] += c[2];
        lum.push(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]);
      }
      lum.sort((a, b) => a - b);
      const n = lum.length;
      return { meanLinearRgb: rgb.map(v => +(v / n).toFixed(5)), p10: +lum[Math.floor(n * 0.1)].toFixed(5), median: +lum[n >> 1].toFixed(5) };
    };
    const center = (() => { const i = ((info.height >> 1) * info.width + (info.width >> 1)) * info.channels; return [data[i], data[i + 1], data[i + 2]]; })();
    return { upper: half(0, info.height >> 1), lower: half(info.height >> 1, info.height), centerSrgb8: center };
  });
}

const rows = [];
const report = { variants: VARIANTS, rows: [], timing: {} };

/** Capture the three variants at the current pose. `timing` also measures GPU frame time. */
async function captureRow(page, body, label, { timing = false } = {}) {
  await settle(page, body);
  const state = await page.evaluate(body => window.skyCap.state(body), body);
  if (body === 'Mars') { // the #417 poses must show streamed terrain, fully covered
    assert.deepEqual(state.terrain, { visible: true, transition: 'streamed', baseUncoveredBlocks: 0 }, `${label}: terrain not streamed`);
  }
  const shots = {}, hits = {}, frameMs = {};
  const check = async variant => {
    const after = await page.evaluate(body => window.skyCap.state(body), body);
    assert.equal(after.et, state.et, `${label}: epoch moved (${variant})`);
    assert.deepEqual(after.camera, state.camera, `${label}: camera moved (${variant})`);
    assert.deepEqual(after.exposure, state.exposure, `${label}: exposure changed (${variant})`);
  };
  for (const variant of VARIANTS) {
    hits[variant] = await page.evaluate(v => window.skyCap.setVariant(v), variant);
    shots[variant] = Buffer.from((await page.evaluate(() => window.__cosmolabe.capture())).split(',')[1], 'base64');
    await check(variant);
  }
  assert.equal(hits.main.sky, 0, `${label}: main variant still carries sky light`);
  assert.equal(hits.directional.isotropic, 0, `${label}: directional variant is isotropic`);
  assert.equal(hits.isotropic.isotropic, hits.directional.sky, `${label}: isotropic variant missed programs`);
  if (timing) { // interleaved rounds, so drift and warm-up hit every variant alike
    for (const v of VARIANTS) frameMs[v] = [];
    for (let round = 0; round < 5; round++) for (const variant of VARIANTS) {
      await page.evaluate(v => window.skyCap.setVariant(v), variant);
      frameMs[variant].push(await page.evaluate(() => window.skyCap.frameMs()));
    }
    for (const v of VARIANTS) frameMs[v] = frameMs[v].sort((a, b) => a - b)[2];
    await check('timing');
  }
  const file = label.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const measured = {};
  for (const variant of VARIANTS) {
    await writeFile(join(out, `${file}-${variant}.png`), shots[variant]);
    measured[variant] = await stats(shots[variant]);
  }
  const identical = shots.main.equals(shots.directional) && shots.main.equals(shots.isotropic);
  rows.push({ label: `${label} · Sun ${state.sunElevationDeg.toFixed(1)}°`, shots });
  const row = { label, body, ...state, skyPrograms: hits.directional.sky, drawnPrograms: hits.directional.programs, identicalAcrossVariants: identical, measured, frameMs: timing ? frameMs : undefined };
  report.rows.push(row);
  console.log(label, `Sun ${state.sunElevationDeg.toFixed(1)}°`, 'sky programs', hits.directional.sky, identical ? 'identical' : '',
    VARIANTS.map(v => `${v} ground ${measured[v].lower.median} p10 ${measured[v].lower.p10} sky ${measured[v].upper.median}`).join(' | '),
    timing ? JSON.stringify(frameMs) : '');
  return row;
}

/** Epochs at which the Sun stands at each elevation at the held pose, on one afternoon. */
async function findEpochs(page, body, pose, baseEt, targets) {
  const samples = [];
  for (let et = baseEt - 44000; et <= baseEt + 44400; et += 600) {
    samples.push({ et, sun: (await page.evaluate(([b, p, t]) => window.skyCap.setEt(b, p, t), [body, pose, et])).sun });
  }
  const noon = samples.reduce((a, b) => (b.sun > a.sun ? b : a));
  const found = { midday: noon.et };
  for (const [name, el] of Object.entries(targets)) {
    const i = samples.findIndex((s, k) => s.et > noon.et && k > 0 && samples[k - 1].sun >= el && s.sun < el);
    if (i < 0) { // the Sun does not get that low (or high) after this noon
      found[name] = samples.filter(s => s.et > noon.et).reduce((a, b) => (Math.abs(b.sun - el) < Math.abs(a.sun - el) ? b : a)).et;
      continue;
    }
    const a = samples[i - 1], b = samples[i];
    found[name] = a.et + (b.et - a.et) * (a.sun - el) / (a.sun - b.sun);
  }
  return found;
}

/**
 * SKY_PROFILE=1: incremental GPU cost of the sky term at fixed resident
 * terrain, camera and epoch, at two resolutions. Variants: main (no sky line),
 * directional, directional with the sky weight zeroed at run time (uniform
 * early-out), x4 (four evaluations: the per-evaluation slope), nofetch (LUT
 * fetches replaced by arithmetic), pretransformed (upper bound of moving the
 * frame-constant Sun/camera transforms to the CPU). Rounds rotate the order.
 */
async function profile() {
  const PROFILE_VARIANTS = ['main', 'directional', 'sky-weight-0', 'x4', 'nofetch', 'pretransformed'];
  const result = [];
  const measure = async (page, body, label) => {
    for (const [w, h] of [[1920, 1080], [1280, 720]]) {
      await page.setViewportSize({ width: w, height: h });
      await settle(page, body);
      const samples = Object.fromEntries(PROFILE_VARIANTS.map(v => [v, []]));
      for (let round = 0; round < 9; round++) {
        for (let i = 0; i < PROFILE_VARIANTS.length; i++) {
          const v = PROFILE_VARIANTS[(i + round) % PROFILE_VARIANTS.length];
          await page.evaluate(v => {
            window.renderer.setAtmosphereLightingTerms(v === 'sky-weight-0' ? 'direct' : 'total');
            window.skyCap.setVariant(v === 'sky-weight-0' ? 'directional' : v);
          }, v);
          samples[v].push(await page.evaluate(() => window.skyCap.frameMs()));
        }
      }
      await page.evaluate(() => window.renderer.setAtmosphereLightingTerms('total'));
      const state = await page.evaluate(body => window.skyCap.state(body), body);
      const summary = Object.fromEntries(Object.entries(samples).map(([v, a]) => {
        a.sort((x, y) => x - y);
        return [v, { median: +a[4].toFixed(3), min: +a[0].toFixed(3), max: +a[8].toFixed(3) }];
      }));
      const row = { label, resolution: [w, h], gpu: state.gpu, draws: state.draws, terrain: state.terrain, frameMs: summary };
      result.push(row);
      console.log(label, `${w}x${h}`, JSON.stringify(state.draws), PROFILE_VARIANTS.map(v => `${v} ${summary[v].median} [${summary[v].min}-${summary[v].max}]`).join(' | '));
    }
  };
  {
    const { page } = await openPage(galeCatalog, galeView);
    await settle(page, 'Mars');
    await measure(page, 'Mars', 'Gale #417 pose (catalog epoch)');
    await page.close();
  }
  {
    const { page } = await openPage(jezeroCatalog);
    await page.evaluate(() => window.cosmo.viewpoint('Wright Brothers Field'));
    await page.evaluate(() => window.skyCap.freeze());
    await settle(page, 'Mars');
    await page.evaluate(placeJezeroCamera);
    await measure(page, 'Mars', 'Jezero #417 pose (catalog epoch)');
    await page.close();
  }
  {
    const { page } = await openPage('test-catalogs/atmosphere-earth-textured');
    const pose = await page.evaluate(() => window.skyCap.eyeLevel('Earth', 30, 'sunward', 0.002));
    await page.evaluate(p => window.skyCap.applyCamera('Earth', p), pose);
    await measure(page, 'Earth', 'Earth eye level, sunward');
    await page.close();
  }
  await writeFile(join(out, 'profile.json'), JSON.stringify(result, null, 2) + '\n');
}

const errorsBySite = {};
if (process.env.SKY_PROFILE) {
  try { await profile(); } finally { await browser.close(); }
  process.exit(0);
}
try {
  // ---- Gale: #417 pose, body-fixed, through one afternoon; then the rover ----
  if (!process.env.SKY_SKIP_MARS) {
    const { page, errors } = await openPage(galeCatalog, galeView);
    errorsBySite.gale = errors;
    await settle(page, 'Mars');
    const pose = await page.evaluate(() => window.skyCap.saveCamera('Mars'));
    const epochs = await findEpochs(page, 'Mars', pose, galeView.time.et, { 'low Sun': 15, sunset: 0, twilight: -4, night: -25 });
    console.log('Gale epochs', epochs);
    for (const [name, et] of Object.entries(epochs)) {
      await page.evaluate(([p, t]) => window.skyCap.setEt('Mars', p, t), [pose, et]);
      await captureRow(page, 'Mars', `Gale #417 pose, ${name}`, { timing: name === 'midday' });
    }
    // Rover faces: 7 m across the afternoon Sun's azimuth, so one side faces it and the other is shaded.
    await page.evaluate(([p, t]) => window.skyCap.setEt('Mars', p, t), [pose, epochs['low Sun']]);
    const rover = await page.evaluate(() => window.skyCap.roverPose('Mars', 'Curiosity'));
    for (const name of ['midday', 'low Sun']) {
      await page.evaluate(([p, t]) => window.skyCap.setEt('Mars', p, t), [rover, epochs[name]]);
      await captureRow(page, 'Mars', `Curiosity at 7 m, ${name}`);
    }
    await page.close();
  }
  // ---- Jezero: #417 pose at its catalog epoch, and later that afternoon ----
  if (!process.env.SKY_SKIP_MARS) {
    const { page, errors } = await openPage(jezeroCatalog);
    errorsBySite.jezero = errors;
    await page.evaluate(() => window.cosmo.viewpoint('Wright Brothers Field'));
    await page.evaluate(() => window.skyCap.freeze());
    await settle(page, 'Mars');
    await page.evaluate(placeJezeroCamera);
    const pose = await page.evaluate(() => window.skyCap.saveCamera('Mars'));
    const baseEt = await page.evaluate(() => window.renderer.timeController.et);
    const epochs = await findEpochs(page, 'Mars', pose, baseEt, { 'low Sun': 15 });
    for (const name of ['midday', 'low Sun']) {
      await page.evaluate(([p, t]) => window.skyCap.setEt('Mars', p, t), [pose, epochs[name]]);
      await captureRow(page, 'Mars', `Jezero #417 pose, ${name}`, { timing: name === 'midday' });
    }
    await page.close();
  }
  // ---- Earth eye level, then a climb through the atmosphere; Titan and Moon controls ----
  const eyeLevel = async (catalog, body, views) => {
    const { page, errors } = await openPage(catalog);
    errorsBySite[body] = errors;
    for (const [label, el, look, alt, timing] of views) {
      const pose = await page.evaluate(([b, e, l, a]) => window.skyCap.eyeLevel(b, e, l, a), [body, el, look, alt]);
      await page.evaluate(([b, p]) => window.skyCap.applyCamera(b, p), [body, pose]);
      await captureRow(page, body, label, { timing });
    }
    await page.close();
  };
  await eyeLevel('test-catalogs/atmosphere-earth-textured', 'Earth', [
    ['Earth eye level, zenith', 30, 'zenith', 0.002],
    ['Earth eye level, sunward horizon', 30, 'sunward', 0.002, true],
    ['Earth eye level, cross-Sun horizon', 30, 'across', 0.002],
    ['Earth eye level, anti-Sun horizon', 30, 'anti-sun', 0.002],
    ['Earth eye level, low Sun, sunward', 5, 'sunward', 0.002],
    ['Earth climb, 10 km', 30, 'across', 10],
    ['Earth climb, 50 km', 30, 'across', 50],
    ['Earth climb, 400 km (above the shell)', 30, 'across', 400],
  ]);
  await eyeLevel('test-catalogs/atmosphere-titan', 'Titan', [['Titan control, eye level, cross-Sun', 30, 'across', 0.002]]);
  await eyeLevel('test-catalogs/earth-moon', 'Moon', [['Moon control, eye level, cross-Sun', 30, 'across', 0.002]]);

  for (const [site, errors] of Object.entries(errorsBySite)) assert.deepEqual(errors, [], `${site} page errors`);
  const row = label => report.rows.find(r => r.label === label);
  assert.ok(row('Moon control, eye level, cross-Sun').identicalAcrossVariants, 'airless Moon unchanged by sky lighting');
  assert.equal(row('Moon control, eye level, cross-Sun').skyPrograms, 0, 'no sky term compiled for the Moon');
  for (const label of ['Earth eye level, sunward horizon', ...(process.env.SKY_SKIP_MARS ? [] : ['Gale #417 pose, midday'])]) {
    assert.ok(row(label).skyPrograms > 0 && !row(label).identicalAcrossVariants, `${label}: sky light compiled and visible`);
  }
  await writeFile(join(out, 'results.json'), JSON.stringify(report, null, 2) + '\n');

  // ---- Contact sheets ----
  const header = (text, w) => Buffer.from(`<svg width="${w}" height="26"><rect width="${w}" height="26" fill="#1b1b1b"/><text x="8" y="18" fill="#eee" font-family="Helvetica, Arial, sans-serif" font-size="13">${text}</text></svg>`);
  const sheet = async (name, labels) => {
    const picked = rows.filter(r => labels.some(l => r.label.startsWith(l)));
    const tiles = [];
    VARIANTS.forEach((v, c) => tiles.push({ input: header({ main: 'main: no sky light', isotropic: 'isotropic sky dome', directional: 'this PR: directional sky light' }[v], TILE_W), left: c * TILE_W, top: 0 }));
    for (const [i, r] of picked.entries()) {
      const top = 26 + i * (TILE_H + 24);
      tiles.push({ input: Buffer.from(`<svg width="${TILE_W * 3}" height="24"><rect width="${TILE_W * 3}" height="24" fill="#000"/><text x="8" y="17" fill="#ddd" font-family="Helvetica, Arial, sans-serif" font-size="13">${r.label}</text></svg>`), left: 0, top });
      for (const [c, v] of VARIANTS.entries()) tiles.push({ input: await sharp(r.shots[v]).resize(TILE_W, TILE_H).png().toBuffer(), left: c * TILE_W, top: top + 24 });
    }
    await sharp({ create: { width: TILE_W * 3, height: 26 + picked.length * (TILE_H + 24), channels: 3, background: '#000' } })
      .composite(tiles).jpeg({ quality: 82 }).toFile(join(out, name));
    console.log(join(out, name));
  };
  await sheet('sky-lighting-mars.jpg', ['Gale', 'Jezero', 'Curiosity']);
  await sheet('sky-lighting-earth-controls.jpg', ['Earth', 'Titan', 'Moon']);
} finally {
  await browser.close();
}
