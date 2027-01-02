#!/usr/bin/env node
/**
 * Real viewer scenes in `normalized` and `automatic` exposure at the same poses
 * and times, with the camera, time, stops and resident terrain of each (#212).
 *
 *   npm run dev -w apps/viewer &
 *   node scripts/capture-exposure-scenes.mjs SITE [URL] [--out DIR]
 *
 * SITE: gale, jezero, earth, earth-streamed, titan, moon, moon-terrain, saturn, space, nadir (an instrument looking
 * straight down at streamed terrain), bennu, or one of the real mission scenes: earth-ground, titan-cassini,
 * lro and bennu-mission. earth-ground stands on the flat east of Dante's View, Death Valley, on real elevation and imagery, which no catalog
 * here ships: build them once with scripts/build-earth-ground.sh and pass the folder with --earth. VIEWS picks others at the two Mars sites, as JSON:
 * [["low", ["sunward", "away"]]], of noon, low, three, dusk, six, twelve and night (Sun 14, 3, -3, -6, -12 and -30 degrees up). ONLY=name,name picks views elsewhere.
 * POLICY=default leaves the page's own policy, for a build from before `automatic`.
 *
 * --cameras FILE takes the time and camera of each view from the JSON of an earlier run, so that two builds are
 * shot from exactly the same place. A view that file does not have is an error.
 *
 * saturn is atmosphere-saturn-shadow, whose Sun lights the rings from one side: the limb, the rings in front of
 * and behind it, and the shadow of the rings on the clouds and the air. space is earth-moon seen from open space:
 * beside the sunlit Earth, turned away from it, and its night side.
 *
 * The scenes are drawn as a user sees them: stars, antialiasing and bloom are on. `--test-mode` opens
 * the page with `?test=1`, which has none of the three, and marks every file `-testmode`.
 *
 * A view is `complete` when the viewer's own capture checks (docs/capture.md) miss nothing in it. When only
 * finer imagery is still arriving it is `finer-imagery-pending`; anything else after `--wait` seconds is
 * `incomplete`. The state is in the JSON, and in the file name unless complete. Incomplete views fail the
 * run. So does a pair whose level of detail changed between the two exposures.
 * MOTION=1 also pans, zooms and plays at normal speeds, 60 steps a second, and records how the exposure moves.
 * SEQUENCE=dusk,three draws, at those times, a tilt, a pan, a zoom and a sunset toward the Sun, 30 pictures a second, and measures them: a strip of each,
 * its numbers in a JSON, and a film where ffmpeg is installed. SEQUENCE_MOVES=tilt,sunset-600x picks some, SEQUENCE_RATE=10 draws fewer a second.
 * Set CL_GPU=software to use SwiftShader on a Mac.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { installHelpers } from './lib/ground-view-page.mjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { galeCatalog, galeView, jezeroCatalog, placeJezeroCamera } from './lib/mars-ground-poses.mjs';
import { parseArgs } from 'node:util';

const { values, positionals: [site, base = 'http://127.0.0.1:5173'] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string', default: '/tmp/exposure-scenes' }, wait: { type: 'string', default: '45' }, 'test-mode': { type: 'boolean', default: false }, cameras: { type: 'string' }, earth: { type: 'string' } } });
const tag = process.env.POLICY ?? '', out = values.out, testMode = values['test-mode'], problems = [];
await mkdir(out, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 960, height: 540 } }), errors = [];
page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && /shader|GL_INVALID|WebGLProgram/i.test(m.text())) errors.push(m.text()); });
// The same decoder as the hosted one the viewer asks for, for a machine that cannot reach it.
const draco = join(createRequire(import.meta.url).resolve('three/examples/jsm/libs/draco/gltf/draco_decoder.js'), '..');
await page.route('https://www.gstatic.com/draco/**', async route => route.fulfill({ body: await readFile(join(draco, new URL(route.request().url()).pathname.split('/').at(-1))), headers: { 'access-control-allow-origin': '*' } }));
const saved = values.cameras ? JSON.parse(await readFile(values.cameras, 'utf8')) : null;
const rows = [], motions = [], drawn = [], t0 = Date.now();
async function open(catalog, view) {
  const u = new URL(base); u.searchParams.set('catalog', catalog); if (testMode) u.searchParams.set('test', '1'); if (view) u.searchParams.set('view', JSON.stringify(view));
  await page.goto(u.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer && window.cosmo, null, { timeout: 120000 });
  // The modules the page itself runs, from the dev server.
  await page.evaluate(async () => { const { viewGaps } = await import('/src/capture/view-readiness.ts'); window.gaps = mode => viewGaps(window.renderer, mode); });
  await page.waitForFunction(() => !window.gaps('scene').some(g => g.kind === 'assets' && g.settledAfterMs === null), null, { timeout: 120000 });
  await page.evaluate(installHelpers); await page.evaluate(() => window.skyCap.freeze());
}
/**
 * Tiles are asked for, decoded and swapped in once per frame, and in software one frame can take seconds. So while
 * something is still missing, leave out the draws that fill the picture. All else runs, small lookup tables included.
 */
await page.addInitScript(() => {
  const p = WebGL2RenderingContext.prototype, viewport = p.viewport, wide = new WeakMap();
  p.viewport = function (x, y, w, h) { wide.set(this, w >= 512 && h >= 256); return viewport.call(this, x, y, w, h); };
  for (const name of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
    const draw = p[name]; p[name] = function (...a) { if (!(window.skipWideDraws && wide.get(this))) draw.apply(this, a); };
  }
});
/** Wait until nothing is missing from the view, and say what still is. The last frames are always drawn in full. */
async function settle(mode = 'scene', seconds = +values.wait) {
  const skip = on => page.evaluate(on => { window.skipWideDraws = on; }, on);
  await skip(true); const first = await settled(mode, seconds); await skip(false);
  return first.state === 'complete' ? settled(mode, seconds) : first;
}
async function settled(mode, seconds) {
  const until = Date.now() + seconds * 1000; let gaps = [], quiet = 0, since = 0, last = '', changed = Date.now();
  while (Date.now() < until) {
    gaps = await page.evaluate(async mode => { window.renderer.renderFrame(); await new Promise(r => setTimeout(r, 60)); return window.gaps(mode).map(({ kind, name, message, settledAfterMs }) => ({ kind, name, message, settled: settledAfterMs })); }, mode);
    if (!gaps.length) { if (++quiet >= 4) return { state: 'complete', missing: [] }; } else quiet = 0;
    // Nor is a gap that has not moved for a minute, but that one keeps its name.
    const now = JSON.stringify(gaps); if (now !== last) { last = now; changed = Date.now(); } else if (gaps.length && Date.now() - changed > 60000) break;
    // What has failed for good is not worth the rest of the time.
    if (gaps.length && gaps.every(g => g.settled !== null)) { since ||= Date.now(); if (Date.now() - since > Math.max(...gaps.map(g => g.settled))) break; } else since = 0;
    await page.waitForTimeout(150);
  }
  const finer = gaps.every(g => g.kind === 'imagery' && /coarser than the view needs/.test(g.message));
  return { state: gaps.length ? finer ? 'finer-imagery-pending' : 'incomplete' : 'complete', missing: gaps.map(g => `${g.name}: ${g.message}`) };
}
const luminance = v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
async function shoot(body, name, instrument) {
  if (saved) {
    const row = saved.find(r => r.name === name); if (!row) throw new Error(`${values.cameras} has no view ${name}`);
    await page.evaluate(([b, { et, camera }]) => { const c = window.renderer.camera; if (c.fov !== camera.fov) { c.fov = camera.fov; c.updateProjectionMatrix(); } window.skyCap.setEt(b, camera, et); }, [body, row.info ?? row]);
  }
  const ready = await settle(instrument ? 'instrument' : 'scene'); if (ready.state === 'incomplete') problems.push(`${site} ${name}: ${ready.missing.join(' ')}`);
  const modes = tag ? [tag] : process.env.MODES ? process.env.MODES.split(',') : ['titan', 'earth', 'earth-streamed'].includes(site) ? ['normalized', 'automatic', 'fixed-reference'] : ['normalized', 'automatic'];
  // All of them in one task with the surfaces held as the first frame left them, so that no finer tile can appear
  // between two. The first is taken again at the end, and has to be the same picture.
  const take = () => page.evaluate(([b, modes, tag, instrument]) => {
    const r = window.renderer, detail = () => { const m = r.getBodyMesh(b), t = m?.terrainManager; return JSON.stringify([m?.surfaceTransitionState ?? null, m?.terrainViewCoverage ?? null, t?.cubeImageryStats ?? null, (m?.imageryLayers ?? []).map(l => [l.id, l.view])]); };
    const shot = mode => { if (!tag) r.setSolarExposurePolicy(mode === 'fixed-reference' ? { mode, stops: b === 'Titan' ? 6.5 : 1 } : { mode }); r.renderFrame();
      const canvas = instrument ? window.feed : r.renderer.domElement; return { url: canvas.toDataURL('image/png'), exposure: r.getSolarExposureMetadata(instrument ? 'instrument' : 'main') }; };
    if (instrument) r.setInstrumentView(instrument, { surface: window.feed }); // The viewer's own window may have taken it.
    r.renderFrame();
    const held = ['updateTerrain', 'updateSurfaceTiles', 'updateSolarShadow', 'updateDskRefinement'], bodies = r.getContext().universe.getAllBodies().flatMap(b => r.getBodyMesh(b.name) ?? []);
    for (const body of bodies) for (const name of held) body[name] = () => {};
    let before, shots, again, after;
    try { before = detail(); shots = modes.map(shot); again = shot(modes[0]); after = detail(); } finally { for (const body of bodies) for (const name of held) delete body[name]; }
    const st = window.skyCap.state(b);
    return { shots, before, after, repeats: again.url === shots[0].url, info: { et: st.et, sun: st.sunElevationDeg, camera: { ...st.camera, fov: r.camera.fov, aspect: r.camera.aspect }, canvas: st.canvas, gpu: st.gpu, terrain: st.terrain,
      settings: { stars: !!r.starField, bloom: !!r.bloomEffect, antialiasSamples: r.getSceneBufferInfo?.()?.samples ?? 0, lighting: r._lightingMode, pixelRatio: r.renderer.getPixelRatio(), instrument: instrument ?? null } } };
  }, [body, modes, tag, instrument]);
  let taken, steady = false;
  for (let i = 0; i < 4 && !steady; i++) { taken = await take(); steady = taken.before === taken.after && taken.repeats; if (!steady) await page.waitForTimeout(1500); }
  const { shots, info } = taken; if (!steady) problems.push(`${site} ${name}: the level of detail changed between the exposures`);
  for (const [i, mode] of modes.entries()) {
    const file = `${site}-${name}-${mode}${testMode ? '-testmode' : ''}${!steady ? '-unmatched' : ready.state === 'complete' ? '' : `-${ready.state}`}.png`;
    const png = Buffer.from(shots[i].url.split(',')[1], 'base64'); await writeFile(join(out, file), png);
    const { data, info: size } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const lum = (y0, y1) => { let s = 0, n = 0; for (let y = Math.floor(y0 * size.height); y < y1 * size.height; y++) for (let x = 0; x < size.width; x += 2) { const i = (y * size.width + x) * 3; for (const [c, w] of [[0, .2126], [1, .7152], [2, .0722]]) s += w * luminance(data[i + c] / 255); n++; } const l = s / n; return Math.round(255 * (l <= .0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - .055)); };
    let white = 0; for (let i = 0; i < data.length; i += 3) white += Math.min(data[i], data[i + 1], data[i + 2]) >= 250;
    const { exposure } = shots[i];
    const row = { file, name, mode, ...ready, steady, testMode, top: lum(0, .35), bottom: lum(.65, 1), white: +(300 * white / data.length).toFixed(1), exposure, ...info };
    rows.push(row); console.log(`${Math.round((Date.now() - t0) / 1000)}s`, name, mode, 'sun', info.sun.toFixed(1), 'stops', (exposure.stops ?? 0).toFixed(2), 'top', row.top, 'bottom', row.bottom, 'white', row.white, ready.state, steady ? '' : 'UNMATCHED', ready.missing.join(' '));
  }
}
/** An instrument 60 km over the Moon that looks straight down at streamed terrain, from where the main camera looks down too: detail follows that one. */
async function nadir() {
  const catalog = 'test-catalogs/experiments/moon-terrain-cube';
  // Where the Sun is comes from the catalog's own epoch: open it, find a place, and open it again with an orbiter there.
  await open(catalog);
  for (const [name, el] of [['noon', 60], ['low', 10]]) {
    const pose = await page.evaluate(el => {
      const h = window.skyCap, p = h.eyeLevel('Moon', el, 'across', 60, -75); h.applyCamera('Moon', p);
      const r = window.renderer; return { pose: p, offset: r.camera.position.clone().sub(r.getBodyMesh('Moon').position).divideScalar(r.scaleFactor).toArray() };
    }, el);
    const pattern = `**/${catalog}.json*`;
    await page.route(pattern, async route => { const json = await (await route.fetch()).json(); json.items.push({ name: 'Mapper', class: 'spacecraft', center: 'Moon', trajectory: { type: 'FixedPoint', position: pose.offset }, geometry: { type: 'Sensor', target: 'Moon', shape: 'rectangular', horizontalFov: 40, verticalFov: 40 } }); await route.fulfill({ json }); });
    await open(catalog); await page.unroute(pattern);
    await page.evaluate(p => { const r = window.renderer; r.setSensorsVisible(false); window.skyCap.applyCamera('Moon', p); window.feed = Object.assign(document.createElement('canvas'), { width: 540, height: 540 }); window.feed.style.cssText = 'position:fixed;left:0;top:0;width:540px;height:540px'; document.body.append(window.feed); r.setInstrumentView('Mapper', { surface: window.feed }); r.renderFrame(); }, pose.pose);
    await shoot('Moon', `${name}-main`); await shoot('Moon', `${name}-instrument`, 'Mapper');
  }
}
/** First later time the Sun sinks to each elevation at a body-fixed pose. */
const epochs = (body, pose, et0, wanted, period) => page.evaluate(([b, p, e0, w, T]) => {
  const h = window.skyCap, at = t => h.setEt(b, p, t).sun, r = window.renderer, render = r.renderer.render; r.renderer.render = () => {};
  try { let best = [-99, 0]; const N = 48, s = []; for (let i = 0; i <= 2 * N; i++) { const v = at(e0 + i * T / N); s.push(v); if (i < N && v > best[0]) best = [v, i]; }
    const o = { noon: e0 + best[1] * T / N };
    for (const [n, el] of Object.entries(w)) { let i = best[1]; while (s[i + 1] > el) i++; let a = e0 + i * T / N, z = a + T / N; for (let k = 0; k < 16; k++) { const m = (a + z) / 2; if (at(m) > el) a = m; else z = m; } o[n] = (a + z) / 2; } return o;
  } finally { r.renderer.render = render; } }, [body, pose, et0, wanted, period]);
const turned = (body, pose, look) => page.evaluate(([b, p, look]) => {
  const r = window.renderer, V = a => r.camera.position.clone().fromArray(a), eye = V(p.eye), up = p.vertical ? V(p.vertical) : eye.clone().normalize();
  const c = r.getBodyMesh(b), q = c.bodyToWorldQuaternion(c.quaternion.clone()).invert();
  const sun = r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(c.getWorldPosition(V([0, 0, 0]))).normalize().applyQuaternion(q);
  const s = sun.addScaledVector(up, -sun.dot(up)).normalize(), x = up.clone().cross(s);
  const dir = { sunward: s, away: s.clone().negate(), cross: x, across: x.clone().negate() }[look] ?? up;
  return { eye: p.eye, target: eye.clone().add(look === 'zenith' ? dir : dir.clone().addScaledVector(up, -0.08)).toArray(), up: (look === 'zenith' ? s : up).toArray(), vertical: up.toArray() };
}, [body, pose, look]);
/** Eye `heightKm` over the streamed ground at a place, with the local vertical of the ellipsoid. */
const standAt = (body, lat, lon, heightKm, polarRatio = 1) => page.evaluate(async ([b, lat, lon, h, k]) => {
  const r = window.renderer, m = r.getBodyMesh(b), V = a => r.camera.position.clone().fromArray(a), a = lat * Math.PI / 180, o = lon * Math.PI / 180;
  const up = V([Math.cos(a) * Math.cos(o), Math.cos(a) * Math.sin(o), Math.sin(a)]), c = Math.atan(k * k * Math.tan(a)), out = V([Math.cos(c) * Math.cos(o), Math.cos(c) * Math.sin(o), Math.sin(c)]), R = m.displayRadius + 30;
  const ray = { origin: { xKm: out.x * R, yKm: out.y * R, zKm: out.z * R }, direction: out.clone().negate().toArray(), nearKm: 0, farKm: 200 }, options = { maxMeshErrorKm: 0 };
  await m.terrainManager.cube.surface.ensureRayCoverage(ray, options, AbortSignal.timeout(60_000));
  const hit = m.intersectTerrainRay(ray, options); if (hit?.kind !== 'hit') throw new Error('No ground there');
  const eye = V([hit.position.xKm, hit.position.yKm, hit.position.zKm]).addScaledVector(up, h);
  return { eye: eye.toArray(), target: eye.clone().add(V([0, 0, 1])).toArray(), up: up.toArray(), vertical: up.toArray() };
}, [body, lat, lon, heightKm, polarRatio]);
/** Pan, zoom and play as a user would, 60 steps a second, with nothing drawn: the exposure is a function of the scene alone. */
async function motion(body, name, pose) {
  if (!process.env.MOTION || tag) return;
  const found = await page.evaluate(([b, pose]) => {
    const h = window.skyCap, r = window.renderer, c = r.camera, ctl = r.cameraController.controls, render = r.renderer.render, V = c.position.constructor, et0 = r.timeController.et, fov0 = c.fov, out = {};
    const stops = () => r.getSolarExposureMetadata().stops ?? 0;
    const run = (seconds, step) => { const s = []; for (let i = 0; i <= seconds * 60; i++) { step(i / 60); r.renderFrame(); s.push(stops()); }
      let fastest = 0, turns = 0, last = 0, from = s[0]; for (let i = 1; i < s.length; i++) { fastest = Math.max(fastest, Math.abs(s[i] - s[i - 1]) * 60); }
      for (const v of s) if (Math.abs(v - from) > .1) { const d = Math.sign(v - from); if (last && d !== last) turns++; last = d; from = v; }
      return { from: s[0], to: s.at(-1), least: Math.min(...s), most: Math.max(...s), fastestStopsPerSecond: fastest, reversals: turns }; };
    const at = p => h.applyCamera(b, p), up = new V().fromArray(pose.up), eye = new V().fromArray(pose.eye), dir = new V().fromArray(pose.target).sub(eye);
    r.renderer.render = () => {};
    try {
      out.panHorizon = run(12, t => at({ ...pose, target: eye.clone().add(dir.clone().applyAxisAngle(up, t * Math.PI / 6)).toArray() }));
      const side = dir.clone().cross(up).normalize();
      out.tiltToZenith = run(3, t => at({ ...pose, target: eye.clone().add(dir.clone().applyAxisAngle(side, t * Math.PI / 6)).toArray() })); at(pose);
      out.zoomIn = run(4, t => { c.fov = fov0 * 2 ** -t; c.updateProjectionMatrix(); }); c.fov = fov0; c.updateProjectionMatrix();
      for (const rate of [1, 60, 600]) { out[`play${rate}x`] = run(10, t => { r.timeController.setTime(et0 + t * rate); r.renderFrame(); at(pose); }); r.timeController.setTime(et0); r.renderFrame(); at(pose); }
    } finally { r.renderer.render = render; c.fov = fov0; c.updateProjectionMatrix(); r.timeController.setTime(et0); r.renderFrame(); at(pose); }
    return out;
  }, [body, pose]);
  motions.push({ name, ...found }); for (const [k, v] of Object.entries(found)) console.log('motion', name, k, `${v.least.toFixed(2)}..${v.most.toFixed(2)} stops, fastest ${v.fastestStopsPerSecond.toFixed(2)}/s, reversals ${v.reversals}`);
}
/** The same movements, drawn: what the next picture really looks like. Ground that is still loading is held. */
async function sequences(body, name, pose) {
  if (!process.env.SEQUENCE?.split(',').includes(name) || tag) return;
  const rate = +(process.env.SEQUENCE_RATE ?? 30), only = process.env.SEQUENCE_MOVES?.split(',');
  for (const [move, seconds] of [['tilt', 3], ['pan', 3], ['zoom', 3], ['sunset-600x', 4]].filter(([move]) => !only || only.includes(move))) {
    const frames = [], count = seconds * rate;
    for (let i = 0; i <= count; i++) {
      const { url, stops, sun } = await page.evaluate(([b, pose, move, t]) => {
        const h = window.skyCap, r = window.renderer, c = r.camera, V = c.position.constructor, s = window.sequence ??= { et: r.timeController.et, fov: c.fov };
        const eye = new V().fromArray(pose.eye), up = new V().fromArray(pose.up), dir = new V().fromArray(pose.target).sub(eye), side = dir.clone().cross(up).normalize();
        const turn = (axis, angle) => h.applyCamera(b, { ...pose, target: eye.clone().add(dir.clone().applyAxisAngle(axis, angle)).toArray() });
        if (move === 'tilt') turn(side, t * Math.PI / 6); else if (move === 'pan') turn(up, t * Math.PI / 6);
        else if (move === 'zoom') { c.fov = s.fov * 2 ** -t; c.updateProjectionMatrix(); } else { r.timeController.setTime(s.et + t * 600); r.renderFrame(); h.applyCamera(b, pose); }
        r.renderFrame(); return { url: r.renderer.domElement.toDataURL('image/jpeg', .9), stops: r.getSolarExposureMetadata().stops, sun: h.state(b).sunElevationDeg };
      }, [body, pose, move, i / rate]);
      const jpg = Buffer.from(url.split(',')[1], 'base64'), { data } = await sharp(jpg).resize(32, 18, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
      frames.push({ jpg, stops, sun, level: data.reduce((a, v) => a + v, 0) / data.length });
    }
    await page.evaluate(([b, pose]) => { const r = window.renderer, s = window.sequence; r.camera.fov = s.fov; r.camera.updateProjectionMatrix(); r.timeController.setTime(s.et); r.renderFrame(); window.skyCap.applyCamera(b, pose); r.renderFrame(); delete window.sequence; }, [body, pose]);
    const of = (key, least) => { const v = frames.map(f => f[key]); let fastest = 0, turns = 0, last = 0, from = v[0]; v.forEach((x, i) => { if (i) fastest = Math.max(fastest, rate * Math.abs(x - v[i - 1])); if (Math.abs(x - from) > least) { const d = Math.sign(x - from); if (last && d !== last) turns++; last = d; from = x; } }); return { from: v[0], to: v.at(-1), fastestPerSecond: fastest, reversals: turns }; };
    const found = { name, move, rate, sun: [frames[0].sun, frames.at(-1).sun], stops: of('stops', .1), level: of('level', 2), levels: frames.map(f => +f.level.toFixed(1)), exposures: frames.map(f => +f.stops.toFixed(3)) }; drawn.push(found);
    const file = join(out, `${site}-${name}-${move}`), at = Array.from({ length: 8 }, (_, i) => Math.round(i * count / 7));
    await sharp({ create: { width: 4 * 320 + 12, height: 2 * 180 + 4, channels: 3, background: '#fff' } }).composite(await Promise.all(at.map(async (n, i) => ({ input: await sharp(frames[n].jpg).resize(320, 180).toBuffer(), left: i % 4 * 324, top: Math.floor(i / 4) * 184 })))).png().toFile(`${file}.png`);
    const film = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(rate), '-i', '-', '-vf', 'scale=960:540', '-pix_fmt', 'yuv420p', '-crf', '20', `${file}.mp4`], { input: Buffer.concat(frames.map(f => f.jpg)), maxBuffer: 1e9 });
    console.log('drawn', name, move, `stops ${found.stops.from.toFixed(2)}..${found.stops.to.toFixed(2)}, fastest ${found.stops.fastestPerSecond.toFixed(2)}/s, reversals ${found.stops.reversals}; level ${found.level.from.toFixed(0)}..${found.level.to.toFixed(0)}, fastest ${found.level.fastestPerSecond.toFixed(0)}/s, reversals ${found.level.reversals}`, film.status === 0 ? '' : 'no film');
  }
}
const apply = (body, pose, et) => page.evaluate(([b, p, t]) => window.skyCap.setEt(b, p, t), [body, pose, et]);
if (site === 'gale' || site === 'jezero') {
  if (site === 'gale') await open(galeCatalog, galeView);
  else { await open(jezeroCatalog); await page.evaluate(() => window.cosmo.viewpoint('Wright Brothers Field')); await page.evaluate(() => window.skyCap.freeze()); }
  await settle('scene', 30);
  // The ground under the pose can still be a coarse tile, hundreds of metres off: place it again until it stays.
  if (site === 'jezero') for (let i = 0, last = null; i < 8; i++) {
    await page.evaluate(placeJezeroCamera); const { eye } = await page.evaluate(() => window.skyCap.saveCamera('Mars'));
    if (last && Math.hypot(...eye.map((v, k) => v - last[k])) < .001) break;
    if (i === 7) throw new Error('the ground at Jezero never settled'); last = eye; await settle('scene', 60);
  }
  const pose = await page.evaluate(() => window.skyCap.saveCamera('Mars')), e = await epochs('Mars', pose, await page.evaluate(() => window.renderer.timeController.et), { low: 14, three: 3, dusk: -3, six: -6, twelve: -12, night: -30 }, 88775);
  for (const [time, views] of JSON.parse(process.env.VIEWS ?? '[["low",["sunward","away"]],["three",["sunward","away"]],["dusk",["sunward","away"]],["six",["sunward"]],["twelve",["sunward"]],["night",["sunward"]],["noon",["sunward"]]]'))
    for (const look of views) { await apply('Mars', pose, e[time]); await apply('Mars', look === 'pose' ? pose : await turned('Mars', pose, look), e[time]); await shoot('Mars', `${time}-${look}`); if (look === 'sunward') { await motion('Mars', time, await turned('Mars', pose, look)); await sequences('Mars', time, await turned('Mars', pose, look)); } }
} else if (site === 'nadir') await nadir();
else if (site === 'earth-ground') {
  if (!values.earth) throw new Error('earth-ground needs --earth DIR (scripts/build-earth-ground.sh)');
  const noPicture = await sharp({ create: { width: 256, height: 256, channels: 4, background: '#0000' } }).png().toBuffer();
  const files = createServer(async (q, a) => { try { const body = await readFile(join(values.earth, decodeURIComponent(new URL(q.url, 'http://x').pathname).replace(/\.\./g, ''))); a.writeHead(200, { 'access-control-allow-origin': '*' }).end(body); } catch {
    // No picture there: transparent, so the base map shows. A 404 would leave the tiles beside it waiting for good.
    const blank = q.url.startsWith('/s2tiles/'); a.writeHead(blank ? 200 : 404, { 'access-control-allow-origin': '*' }).end(blank ? noPicture : undefined); } });
  await new Promise(done => files.listen(0, '127.0.0.1', done)); const local = `http://127.0.0.1:${files.address().port}`;
  // earth-gibs-daily, as shipped, over real relief: Copernicus GLO-30 elevation and the Sentinel-2 pictures of the morning of 14 October 2024.
  const catalog = 'test-catalogs/earth-gibs-daily';
  await page.route(`**/${catalog}.json*`, async route => { const json = await (await route.fetch()).json(), g = json.items.find(i => i.name === 'Earth').geometry;
    json.defaultTime = '2024-10-14T18:30:00Z'; json.items = json.items.filter(i => i.name !== 'ISS' && i.center !== 'ISS'); json.defaultViewpoint = 'Regional close-up';
    g.radii = [6378.137, 6378.137, 6356.752314245];
    g.imagery = [g.imagery.find(l => l.id === 'blue-marble'), { id: 'sentinel-2', name: 'Sentinel-2', attribution: 'Contains modified Copernicus Sentinel data 2024', url: `${local}/s2tiles/{z}/{x}/{y}.png`, levels: 15, minZoom: 8, projection: 'EPSG:3857', bounds: [-118.12, 36.06, -115.78, 37.04], resolutionMeters: 10 }];
    g.terrain = { type: '3dtiles', url: `${local}/cube/tileset-measured.json`, datum: { verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' }, errorTarget: 3, fadeDurationMs: 0, cubeSphere: { cpuGrids: `${local}/cube/cpu-grids.json`, residentLevel: 1, imagery: { maxTextureBytes: 536870912, maxConcurrentRequests: 16 } } };
    await route.fulfill({ json }); });
  await open(catalog);
  await page.waitForFunction(() => { window.renderer.renderFrame(); return window.renderer.getBodyMesh('Earth').terrainManager?.cube; }, null, { timeout: 120000 });
  const place = [36.23, -116.62], ratio = 6356.752314245 / 6378.137, stand = await standAt('Earth', ...place, .002, ratio), et0 = await page.evaluate(() => window.renderer.timeController.et);
  const e = await epochs('Earth', stand, et0 - 43200, { low: 14, three: 3, dusk: -3, six: -6, twelve: -12, night: -30 }, 86400);
  for (const [time, views] of JSON.parse(process.env.VIEWS ?? '[["noon",["sunward","across","away","zenith"]],["low",["sunward","away"]],["three",["sunward","away"]],["dusk",["sunward","away"]]]'))
    for (const look of views) { await apply('Earth', stand, e[time]);
      // Over ground still coarse the viewer lifts the camera, by 133 m once: stand again when the ground is there.
      if (!rows.length) { await settle('scene'); await apply('Earth', stand, e[time]); }
      const pose = await turned('Earth', stand, look); await apply('Earth', pose, e[time]); await shoot('Earth', `${time}-${look}`); if (look === 'sunward') { await motion('Earth', time, pose); await sequences('Earth', time, pose); } }
  // One climb at one time, looking the same way.
  for (const km of (process.env.CLIMB ?? '1,12,100,400').split(',').filter(Boolean).map(Number)) {
    await apply('Earth', stand, e.low); const up = stand.vertical, eye = stand.eye.map((v, i) => v + up[i] * km), pose = await turned('Earth', { eye, vertical: up }, 'cross');
    const dip = Math.acos(6371 / (6373.7 + km)), d = pose.target.map((v, i) => v - eye[i] - up[i] * Math.tan(dip)); await apply('Earth', { ...pose, target: eye.map((v, i) => v + d[i]) }, e.low); await shoot('Earth', `climb-${km}km`);
  }
  files.close(); files.closeAllConnections();
} else if (site === 'lro' || site === 'bennu-mission') {
  // Real instruments on their real pointing: the main camera beside the spacecraft and over the imaged ground, then what the instrument sees.
  const lro = site === 'lro', body = lro ? 'Moon' : 'Bennu', craft = lro ? 'LRO' : 'OSIRIS-REx';
  const { et: seconds } = await import('./instrument-view-harness.mjs');
  await open(lro ? 'test-catalogs/lro-mission' : 'test-catalogs/osiris-rex');
  await page.evaluate(() => { window.feed = Object.assign(document.createElement('canvas'), { width: 540, height: 540 }); window.feed.style.cssText = 'position:fixed;left:0;top:0;width:540px;height:540px'; document.body.append(window.feed); window.renderer.setSensorsVisible(false); });
  for (const [name, utc, sensors] of lro ? [['day', '2025-01-15T00:00:00Z', ['LROC WAC', 'LROC NAC Left']], ['terminator', '2018-04-07T05:26:00Z', ['LROC WAC']]] : [['survey', '2019-03-21T19:27:34.091Z', ['OCAMS PolyCam', 'OCAMS MapCam']]]) {
    await page.evaluate(([t, s]) => { window.renderer.timeController.setTime(t); window.renderer.setInstrumentView(s, { surface: window.feed }); }, [seconds(utc), sensors[0]]);
    // Streamed pointing of the time asked for.
    const pointed = () => page.waitForFunction(() => { const r = window.renderer; r.renderFrame(); const i = r.getInstrumentViewInfo(); return i?.fresh && i.pointing === 'spice' && !r.timeController.holding; }, null, { timeout: 120000, polling: 300 });
    await pointed();
    for (const view of ['spacecraft', 'ground']) {
      await page.evaluate(([b, craft, ground, near]) => { const r = window.renderer, h = window.skyCap, V = r.camera.position.constructor, m = r.getBodyMesh(b), q = m.bodyToWorldQuaternion(m.quaternion.clone()).invert(), c = m.getWorldPosition(new V()), l = r.getBodyMesh(craft).getWorldPosition(new V()).sub(c).divideScalar(r.scaleFactor).applyQuaternion(q);
        const up = l.clone().normalize(), north = new V(0, 0, 1).addScaledVector(up, -up.z).normalize(), eye = (ground && b === 'Bennu' ? up.clone().multiplyScalar(1) : l.clone()).addScaledVector(up, ground ? -near : near * .5).addScaledVector(north, ground ? 0 : near);
        h.applyCamera(b, { eye: eye.toArray(), target: ground ? eye.clone().sub(up).toArray() : l.toArray(), up: (ground ? north : up).toArray() }); }, [body, craft, view === 'ground', lro ? .012 : .014]);
      await shoot(body, `${name}-${view}`);
    }
    for (const sensor of sensors) { await page.evaluate(s => window.renderer.setInstrumentView(s, { surface: window.feed }), sensor); await pointed(); await shoot(body, `${name}-${sensor.replaceAll(' ', '-')}`, sensor); }
  }
}

else {
  const [catalog, body, views] = { earth: ['test-catalogs/atmosphere-earth-textured', 'Earth', [['noon-sunward', 60, 'sunward', .002], ['noon-away', 60, 'anti-sun', .002], ['noon-zenith', 60, 'zenith', .002], ['low-sunward', 14, 'sunward', .002], ['low-away', 14, 'anti-sun', .002], ['three-sunward', 3, 'sunward', .002], ['three-away', 3, 'anti-sun', .002], ['dusk-sunward', -3, 'sunward', .002], ['dusk-away', -3, 'anti-sun', .002], ['climb-30km', 20, 'across', 30], ['orbit-400km', 30, 'across', 400, -8]]],
    'earth-streamed': ['test-catalogs/earth-gibs-daily', 'Earth', [['noon-sunward-3km', 60, 'sunward', 3, -12], ['low-sunward-3km', 14, 'sunward', 3, -8], ['three-sunward-3km', 3, 'sunward', 3, -5], ['down-10km', 40, 'across', 10, -80], ['orbit-400km', 30, 'across', 400, -8]]],
    'titan-cassini': ['test-catalogs/cassini-soi', 'Titan', [['noon-sunward', 60, 'sunward', .002], ['noon-away', 60, 'anti-sun', .002], ['three-sunward', 3, 'sunward', .002], ['dusk-sunward', -3, 'sunward', .002], ['six-sunward', -6, 'sunward', .002], ['twelve-sunward', -12, 'sunward', .002], ['night-sunward', -30, 'sunward', .002], ['orbit-1500km', 30, 'across', 1500, -8], ['disc', 40, 'across', 9000, -10]]],
    titan: ['test-catalogs/atmosphere-titan', 'Titan', [['noon-sunward', 60, 'sunward', .002], ['low-sunward', 14, 'sunward', .002], ['three-away', 3, 'anti-sun', .002], ['dusk-sunward', -3, 'sunward', .002], ['orbit-1500km', 30, 'across', 1500, -8]]],
    // Saturn's equatorial radius is 60268 km, the rings reach from 74660 to 140220.
    saturn: ['test-catalogs/atmosphere-saturn-shadow', 'Saturn', [['rings-and-shadow', { eye: [135000, 15000, 65000], target: [0, 0, 0] }], ['limb', { eye: [90000, 60000, 30000], target: [14900, 9800, 51700], fov: 12 }], ['limb-behind-rings', { eye: [-60000, 190000, -24000], target: [-8000, 20000, 40000], fov: 30 }],
      ['ring-shadow', { eye: [110000, 30000, 30000], target: [57000, 17000, -14000], fov: 25 }], ['dark-side', { eye: [-170000, 50000, 60000], target: [0, 0, 0] }], ['clouds-noon', 60, 'across', 300, -8], ['clouds-dusk', -3, 'sunward', 300]]],
    space: ['test-catalogs/earth-moon', 'Earth', [['beside-the-day-side', 60, 'across', 20000, 25], ['away-from-the-day-side', 60, 'anti-sun', 20000, 76], ['night-side', -60, 'across', 20000, 0], ['crescent', -30, 'sunward', 20000, 0]]],
    moon: ['test-catalogs/earth-moon', 'Moon', [['noon', 60, 'across', 2], ['low-sunward', 10, 'sunward', 2], ['low-away', 10, 'anti-sun', 2], ['night', -10, 'across', 2], ['orbit-300km', 5, 'across', 300, -8]]],
    'moon-terrain': ['test-catalogs/experiments/moon-terrain-cube', 'Moon', [['noon', 60, 'across', 8], ['low-sunward', 8, 'sunward', 8], ['low-away', 8, 'anti-sun', 8]]],
    bennu: ['test-catalogs/osiris-rex', 'Bennu', [['noon', 60, 'across', 0.12, -25], ['low-sunward', 12, 'sunward', 0.12, -20], ['low-away', 12, 'anti-sun', 0.12, -20], ['away-3km', 40, 'across', 3, -5]]] }[site];
  await open(catalog);
  const fov = await page.evaluate(() => window.renderer.camera.fov);
  for (const [name, el, look, alt, pitch] of views) if (!process.env.ONLY || process.env.ONLY.split(',').includes(name)) {
    await page.evaluate(([b, pose, fov, ...a]) => { const h = window.skyCap, c = window.renderer.camera; c.fov = pose?.fov ?? fov; c.updateProjectionMatrix(); h.applyCamera(b, pose ? { up: [0, 0, 1], ...pose } : h.eyeLevel(b, ...a)); }, [body, typeof el === 'object' ? el : null, fov, el, look, alt, pitch ?? -5]);
    await shoot(body, name);
  }
}
await writeFile(join(out, `${site}${tag && '-' + tag}.json`), JSON.stringify(rows, null, 1)); if (motions.length) await writeFile(join(out, `${site}-motion.json`), JSON.stringify(motions, null, 1)); if (drawn.length) await writeFile(join(out, `${site}-drawn.json`), JSON.stringify(drawn)); await browser.close();
if (errors.length) throw new Error(errors.slice(0, 3).join('\n'));
if (problems.length) { console.error(`Not usable as evidence:\n${problems.join('\n')}`); process.exitCode = 1; }
