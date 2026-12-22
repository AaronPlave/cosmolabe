/** Rendered-pixel checks that an instrument feed and the main view do not affect
 * each other (#486), on streamed terrain (LRO) and an irregular shape (Bennu).
 *
 *   node scripts/test-instrument-views.mjs URL OUTPUT [SECTION...]
 *
 * Sections, each on a cold browser, and independent so they can run in parallel:
 *   wac wac-shadows nac-left nac-right  fixed time, main camera moved around
 *   seek      jumps to uncached epochs, sampled while they load
 *   play      playback while the main camera moves
 *   modes     instrument open / closed / switched / full-screen, main view intact
 *   bennu     the same fixed-time check on DSK terrain
 *
 * Software GL works (a few frames per second). CL_CHROMIUM names another browser.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = (process.argv[2] ?? 'http://localhost:5173').replace(/\/$/, '');
const out = process.argv[3] ?? 'work/instrument-views';
const sections = process.argv.length > 4 ? process.argv.slice(4)
  : ['wac', 'wac-shadows', 'nac-left', 'nac-right', 'seek', 'play', 'modes', 'bennu'];
const LIT = '2025-01-15T00:00:00Z', NIGHT = '2012-09-16T00:00:00Z', TERMINATOR = '2018-04-07T05:26:00Z';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
/** TDB seconds past J2000; leap seconds for the mission years used here. */
const et = utc => { const t = Date.parse(utc); return (t - Date.UTC(2000, 0, 1, 12)) / 1000 + 32.184 + (t >= Date.UTC(2017, 0, 1) ? 37 : t >= Date.UTC(2015, 6, 1) ? 36 : 35); };
await mkdir(out, { recursive: true });

/** Runs in the page: `H` reads pixels and places the main camera independently of the instrument. */
function helpers(bodyName) {
  const r = window.renderer, body = () => r.getBodyMesh(bodyName), terrain = () => body().terrainManager;
  const gray = (c, x, y, w, h) => {
    const copy = document.createElement('canvas'); copy.width = c.width; copy.height = c.height;
    const g = copy.getContext('2d', { willReadFrequently: true }); g.drawImage(c, 0, 0);
    const d = g.getImageData(x, y, w, h).data, o = new Uint8Array(w * h);
    for (let i = 0; i < o.length; i++) o[i] = (d[4 * i] + d[4 * i + 1] + d[4 * i + 2]) / 3;
    return { w, h, data: Array.from(o), url: copy.toDataURL('image/png') };
  };
  window.H = {
    body, terrain,
    shadows() { const t = terrain(); return !t?.mainShadow ? [] : [t.mainShadow, ...[...t.viewShadows.values()].map(e => e.shadow)]; },
    settled() {
      const t = terrain();
      if (!t) {
        const i = body().dskTiles?.imagery?.stats;
        return !body().surfaceRefining && !!i?.ready && i.inFlight + i.queued === 0;
      }
      const n = t.metrics.network, i = t.cubeImageryStats;
      // Software GL renders a few frames a second, so allow each one more shadow building.
      for (const s of H.shadows()) for (const map of [s.near, s.orbital]) if (map) map.budgetMs = 400;
      return n.queued + n.downloading + n.parsing === 0 && i.inFlight === 0 && (i.queued === 0 || i.budgetLimited)
        && H.shadows().every(s => s.status.state !== 'building');
    },
    /** The feed inside its image rectangle. */
    feed() {
      r.renderFrame();
      const iv = r.instrumentView, c = iv.surface ?? iv.defaultSurface, f = iv.layout?.fit, s = devicePixelRatio;
      return f && iv.pointing !== 'unavailable' ? gray(c, Math.ceil(f.x * s) + 2, Math.ceil(f.y * s) + 2, Math.floor(f.w * s) - 4, Math.floor(f.h * s) - 4) : null;
    },
    /** The main view left of the instrument window. */
    main() { r.renderFrame(); const c = r.getContext().webglRenderer.domElement; return gray(c, 0, 0, Math.floor(c.width * 0.52), c.height); },
    /** Rays from the instrument that meet the body's sphere but no drawn tile. */
    holes(n = 11) {
      const t = terrain(), camera = r.instrumentView.camera, caster = r._surfaceRaycaster, { near, far } = caster, V = camera.position.constructor;
      // Below the lowest real terrain, so the limb never counts as a hole.
      const reach = ((body().displayRadius - 12) * r.scaleFactor) ** 2;
      let miss = 0, hit = 0;
      t.beginViewPass(camera);
      const scenes = [...t.tiles.visibleTiles].map(tile => tile.engineData.scene).filter(s => s?.visible && s.parent);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const d = new V(-0.96 + 1.92 * i / (n - 1), -0.96 + 1.92 * j / (n - 1), 0.5).unproject(camera).sub(camera.position).normalize();
        const to = body().position.clone().sub(camera.position), along = to.dot(d);
        if (along <= 0 || to.lengthSq() - along * along > reach) continue;
        caster.set(camera.position, d); caster.near = 0; caster.far = Infinity;
        if (caster.intersectObjects(scenes, true).length) hit++; else miss++;
      }
      Object.assign(caster, { near, far }); t.endViewPass();
      return { hit, miss };
    },
    pose(kind) {
      const cc = r.cameraController, iv = r.instrumentView, V = r.camera.position.constructor, R = body().displayRadius * r.scaleFactor;
      cc.cancelAnimation?.(); window.cosmo.untrack(); cc.controls.enableDamping = false;
      const c = body().position.clone(), eye = iv.camera.position.clone(), up = eye.clone().sub(c).normalize(), side = new V(0.3, 1, 0.2).cross(up).normalize();
      const at = (u, s) => c.clone().addScaledVector(up, u * R).addScaledVector(side, s * R);
      const [position, target] = {
        beside: [at(1.25, 0.25), at(1, 0)], far: [at(2, 6.6), c], opposite: [at(-2.9, 0), c], close: [at(0.02, 1.25), at(0.4, 0.8)],
        away: [at(3.3, 0), at(5.6, 0)], mid: [at(1.24, 0.93), c], limb: [at(0.72, -1.22), c],
      }[kind];
      r.camera.position.copy(position); cc.controls.target.copy(target); r.camera.up.copy(side); r.camera.lookAt(target); r.camera.updateMatrixWorld(true);
    },
    memory() {
      const t = terrain(), i = t?.cubeImageryStats, info = r.getContext().webglRenderer.info;
      return { geometries: info.memory.geometries, textures: info.memory.textures,
        ...(i && { imageryBytes: i.textureBytes, imageryLimit: i.maxTextureBytes, imageryRequests: i.requests, terrainBytes: t.tiles.lruCache.cachedBytes, terrainLimit: t.tiles.lruCache.maxBytesSize, shadowSets: H.shadows().length }) };
    },
  };
}

const compare = (a, b) => {
  assert.ok(a && b && a.data.length === b.data.length, 'image size changed');
  let sum = 0, changed = 0;
  a.data.forEach((v, i) => { const d = Math.abs(v - b.data[i]); sum += d; if (d > 16) changed++; });
  return { mean: +(sum / a.data.length).toFixed(3), changed: +(changed / a.data.length).toFixed(4) };
};
const summary = image => image && { mean: +(image.data.reduce((s, v) => s + v, 0) / image.data.length).toFixed(1), dark: +(image.data.filter(v => v < 4).length / image.data.length).toFixed(3) };

async function open(name, catalog, bodyName) {
  const browser = await chromium.launch({ headless: true, ...(process.env.CL_CHROMIUM && { executablePath: process.env.CL_CHROMIUM }),
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', process.platform === 'darwin' ? '--use-angle=metal' : '--use-angle=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (/Instrument view .* error|update failed/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${base}/?catalog=test-catalogs/${catalog}&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(b => { const m = window.renderer?.getBodyMesh(b); return m?.terrainManager?.cubeImageryStats?.ready || m?.hasViewDependentDsk; }, bodyName, { timeout: 120000 });
  await page.evaluate(helpers, bodyName);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const run = {
    page, errors, close: () => browser.close(),
    save: (image, file) => writeFile(`${out}/${name}-${file}.png`, Buffer.from(image.url.split(',')[1], 'base64')),
    async settle(ms = 30000) { const end = Date.now() + ms; let quiet = 0; while (Date.now() < end) { quiet = await page.evaluate(() => H.settled()) ? quiet + 1 : 0; if (quiet >= 4) return true; await wait(250); } return false; },
    seek: utc => page.evaluate(t => window.renderer.timeController.setTime(t), et(utc)),
    info: () => page.evaluate(() => { const r = window.renderer, i = r.getInstrumentViewInfo(); return i && { ...i, holding: r.timeController.holding }; }),
    async pointed(ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { const i = await run.info(); if (i?.fresh && !i.holding && i.pointing === 'spice') return i; await wait(250); } throw new Error('No pointing'); },
    /** An image once loading has finished and two in a row are equal. */
    async still(read) {
      let last = null;
      for (const end = Date.now() + 300000; ;) {
        const settled = await run.settle(20000), image = await page.evaluate(k => H[k](), read);
        if (last && settled && compare(last, image).mean === 0) return image;
        if (Date.now() > end) { check(false, `${read} never settled`); return image; }
        last = settled ? image : null; await wait(300);
      }
    },
    feed: () => run.still('feed'),
    main: () => run.still('main'),
    pose: async kind => { await page.evaluate(k => H.pose(k), kind); await wait(400); },
    sensor: sensor => page.evaluate(s => window.renderer.setInstrumentView(s), sensor),
    shadows: mode => page.evaluate(m => window.renderer.setTerrainShadowMode(m), mode),
  };
  return run;
}

/** At a fixed time the feed must not follow the main camera. */
async function fixedTime(run, utc, poses, tolerance) {
  await run.seek(utc); await run.pointed();
  await run.pose(poses[0]); const reference = await run.feed(); await run.save(reference, poses[0]);
  assert.ok(summary(reference).dark < 0.95, 'the feed is black over a lit surface');
  const result = { reference: summary(reference), poses: {} };
  for (const pose of poses.slice(1)) {
    await run.pose(pose); const image = await run.feed(); await run.save(image, pose);
    result.poses[pose] = compare(reference, image);
  }
  for (const [pose, d] of Object.entries(result.poses)) check(d.changed <= tolerance, `${pose}: main camera changed ${(100 * d.changed).toFixed(1)}% of the feed`);
  return result;
}

let failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const POSES = ['beside', 'far', 'opposite', 'close', 'away', 'beside'];

const RUN = {
  async 'wac'(run) { await run.sensor('LROC WAC'); await run.shadows('off'); return fixedTime(run, LIT, POSES, 0.002); },
  async 'wac-shadows'(run) { await run.sensor('LROC WAC'); await run.shadows('high'); return fixedTime(run, TERMINATOR, POSES, 0.002); },
  async 'nac-left'(run) { await run.sensor('LROC NAC Left'); return fixedTime(run, LIT, POSES, 0.002); },
  async 'nac-right'(run) { await run.sensor('LROC NAC Right'); return fixedTime(run, LIT, POSES, 0.002); },
  // The whole-body mesh cut is shared, so a closer main camera may add detail, never remove it.
  async 'bennu'(run) { await run.sensor('OCAMS PolyCam'); return fixedTime(run, '2019-03-21T19:27:34.091Z', POSES, 0.01); },

  async seek(run) {
    const result = {}; await run.sensor('LROC WAC'); await run.pointed(); await run.pose('away');
    for (const [label, utc] of [['2025', LIT], ['2012', NIGHT], ['2018', TERMINATOR], ['2012-warm', NIGHT], ['2025-warm', LIT]]) {
      await run.seek(utc); const samples = [], start = Date.now();
      for (;;) {
        const { image, info } = await run.page.evaluate(() => { const image = H.feed(), i = window.renderer.getInstrumentViewInfo(); return { image, info: { ...i, holding: window.renderer.timeController.holding } }; });
        const s = summary(image);
        samples.push({ s: +((Date.now() - start) / 1000).toFixed(1), ...s, pointing: info.pointing, sun: info.sunElevationDeg, refining: info.surfaceRefining });
        // A black feed with valid pointing must say why.
        check(!(s && s.dark > 0.97 && !info.holding && info.fresh) || info.sunElevationDeg < 0 || info.surfaceRefining, `${label}: unexplained black feed`);
        if (info.pointing === 'spice' && !info.holding && await run.page.evaluate(() => H.settled()) && samples.length > 3) break;
        if (Date.now() - start > 45000) break;
        await wait(200);
      }
      const image = await run.feed(), info = await run.info(); await run.save(image, label);
      const holes = await run.page.evaluate(() => H.holes());
      check(holes.hit > 0 && holes.miss === 0, `${label}: ${holes.miss} instrument rays found no terrain`);
      result[label] = { ...summary(image), sunElevationDeg: +info.sunElevationDeg.toFixed(1), holes, samples: samples.length, unavailable: samples.filter(s => s.pointing !== 'spice').length, memory: await run.page.evaluate(() => H.memory()) };
      result[label].image = image;
    }
    for (const y of ['2012', '2025']) { const d = compare(result[y].image, result[`${y}-warm`].image); result[`${y}-warm`].versusCold = d; check(d.changed <= 0.002, `${y}: warm feed differs from cold`); }
    for (const r of Object.values(result)) { check(!r.memory.imageryLimit || r.memory.imageryBytes <= r.memory.imageryLimit, 'imagery over budget'); delete r.image; }
    return result;
  },

  async play(run) {
    await run.sensor('LROC WAC'); await run.seek(LIT); await run.pointed(); await run.pose('beside'); await run.feed();
    await run.page.evaluate(() => { window.renderer.timeController.setRate(10); window.cosmo.setPlaying(true); });
    const frames = []; let i = 0;
    for (const end = Date.now() + 30000; Date.now() < end; i++) {
      if (i % 6 === 0) await run.page.evaluate(k => H.pose(k), POSES[(i / 6) % 5]);
      const f = await run.page.evaluate(() => { const image = H.feed(), n = window.renderer.getInstrumentViewInfo(); return { image, sun: n.sunElevationDeg, pointing: n.pointing }; });
      frames.push({ ...summary(f.image), sun: f.sun, pointing: f.pointing }); if (i === 20) await run.save(f.image, 'playing'); await wait(120);
    }
    await run.page.evaluate(() => window.cosmo.setPlaying(false));
    const jumps = frames.slice(1).map((f, k) => Math.abs(f.mean - frames[k].mean));
    check(frames.every(f => !(f.sun > 5) || f.dark < 0.5), 'the lit feed went dark while playing');
    check(Math.max(...jumps) < 8, `brightness jumped by ${Math.max(...jumps).toFixed(1)} between frames`);
    return { frames: frames.length, darkest: Math.max(...frames.map(f => f.dark)), largestJump: +Math.max(...jumps).toFixed(1), elapsedSun: [frames[0].sun, frames.at(-1).sun] };
  },

  async modes(run) {
    const result = {}; await run.shadows('high'); await run.seek(TERMINATOR); await run.sensor('LROC WAC'); await run.pointed();
    for (const pose of ['mid', 'limb']) {
      await run.pose(pose); await run.main(); // warm: the last imagery level can arrive after the view looks still
      const opened = await run.main(); await run.save(opened, `main-${pose}-open`);
      await run.sensor(null); const closed = await run.main(); await run.save(closed, `main-${pose}-closed`);
      result[`main-${pose}`] = compare(opened, closed); 
      // The tile tree is shared, so an open instrument may give the main view finer terrain where both look.
      check(result[`main-${pose}`].changed <= 0.01, `${pose}: the instrument changed ${(100 * result[`main-${pose}`].changed).toFixed(1)}% of the main view`);
      await run.sensor('LROC WAC'); await run.pointed();
    }
    const before = await run.feed(); await run.save(before, 'inset');
    await run.sensor('LROC NAC Left'); await run.pointed(); await run.sensor('LROC NAC Right'); await run.pointed();
    await run.sensor('LROC WAC'); await run.pointed();
    result.switched = compare(before, await run.feed()); check(result.switched.changed <= 0.002, 'the feed changed after switching instruments');
    const main = await run.main();
    await run.page.evaluate(() => window.renderer.cameraController.setMode('instrument', { sensorName: 'LROC WAC' })); await run.settle();
    const full = await run.page.evaluate(() => { const r = window.renderer; r.renderFrame(); return { on: r.instrumentView.fullScreen, sets: H.shadows().length, url: r.getContext().webglRenderer.domElement.toDataURL('image/png') }; });
    assert.ok(full.on, 'full-screen instrument mode'); await run.save(full, 'fullscreen');
    // Compare inside the letterboxed image: the main canvas is left as rendered.
    const fullImage = summary(await run.page.evaluate(() => { const r = window.renderer; r.renderFrame(); const c = r.getContext().webglRenderer.domElement, q = r.instrumentView.layout.image, s = devicePixelRatio, d = document.createElement('canvas'); d.width = 200; d.height = 200; const g = d.getContext('2d'); g.drawImage(c, q.x * s, q.y * s, q.w * s, q.h * s, 0, 0, 200, 200); const p = g.getImageData(0, 0, 200, 200).data; return { data: Array.from({ length: 40000 }, (_, i) => (p[4 * i] + p[4 * i + 1] + p[4 * i + 2]) / 3) }; }));
    result.fullscreen = { ...fullImage, inset: summary(before) }; check(Math.abs(fullImage.mean - result.fullscreen.inset.mean) < 4, 'full-screen and inset lighting differ');
    await run.page.evaluate(() => window.renderer.cameraController.setMode('free-orbit')); await run.sensor('LROC WAC'); await run.pointed(); await run.pose('limb');
    result.afterFullscreen = compare(main, await run.main()); check(result.afterFullscreen.changed <= 0.002, 'the main view changed after full-screen');
    await run.sensor(null); await wait(6500); await run.settle();
    result.closed = await run.page.evaluate(() => H.memory()); check(result.closed.shadowSets === 1, 'a closed instrument kept its shadow maps');
    return result;
  },
};

let failed = false;
for (const name of sections) {
  const bennu = name === 'bennu', start = Date.now(); failures = [];
  const run = await open(name, bennu ? 'osiris-rex' : 'lro-mission', bennu ? 'Bennu' : 'Moon');
  let result;
  try { result = await RUN[name](run); if (!result.memory) result.memory = await run.page.evaluate(() => H.memory()); }
  catch (error) { failures.push(String(error.stack ?? error)); }
  finally { await run.close(); }
  failures.push(...run.errors); failed ||= failures.length > 0;
  await writeFile(`${out}/${name}.json`, JSON.stringify({ passed: !failures.length, seconds: Math.round((Date.now() - start) / 1000), failures, result }, null, 2) + '\n');
  console.log(name, failures.length ? 'FAILED' : 'passed', `${Math.round((Date.now() - start) / 1000)}s`, JSON.stringify(result), failures.join('\n'));
}
process.exit(failed ? 1 : 0);
