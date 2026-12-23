/** Are the shadows in an instrument feed right, and do they arrive in time? (#486)
 *
 *   node scripts/test-instrument-shadows.mjs URL OUTPUT [SECTION...]
 *
 * Every section runs at the shipped shadow build budget. Sections:
 *   shadows-wac shadows-nac-left shadows-nac-right
 *             one low-Sun pass over the lunar south pole, where the terrain product is fine enough to cast shadows:
 *             the feed with shadows off and on, the shadow map's visibility against rays marched through the finest
 *             terrain, inset and full screen, and the main view of the same ground; the main camera is elsewhere
 *   budget-wac budget-nac
 *             frames until the imaged ground is covered after cold seeks, and coverage through playback
 *   site-tiles    mission-site tiles in a feed while the main camera is far away (Dingo Gap)
 *   bennu-shadows  the same shadow checks on an irregular shape, by ray casts against its drawn mesh
 *   memory    repeated seeks, instrument switches and catalog changes
 *
 * Frame counts and build times are CPU-side. Software GL says nothing about frame rates on a GPU.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { helpers, runSections, wait } from './instrument-view-harness.mjs';

const base = (process.argv[2] ?? 'http://localhost:5173').replace(/\/$/, '');
const out = process.argv[3] ?? 'work/instrument-shadows';
const all = ['shadows-wac', 'shadows-nac-left', 'shadows-nac-right', 'budget-wac', 'budget-nac', 'site-tiles', 'bennu-shadows', 'memory'];
const sections = process.argv.length > 4 ? process.argv.slice(4) : all;
const LIT = '2025-01-15T00:00:00Z', NIGHT = '2012-09-16T00:00:00Z', TERMINATOR = '2018-04-07T05:26:00Z';
await mkdir(out, { recursive: true });

/** Page side: images of either view, and which ground points the terrain itself shades. */
function shadowHelpers(bodyName) {
  const r = window.renderer, bm = () => r.getBodyMesh(bodyName);
  /** The drawn image of a view: canvas, its rectangle in device pixels, and its camera. */
  const target = view => {
    const s = devicePixelRatio, gl = r.getContext().webglRenderer.domElement, iv = r.instrumentView;
    if (view === 'main') return { canvas: gl, camera: r.camera, x: 0, y: 0, w: gl.width, h: gl.height };
    const q = iv.fullScreen ? iv.layout.image : iv.layout.fit;
    return { canvas: iv.fullScreen ? gl : iv.surface ?? iv.defaultSurface, camera: iv.camera, x: q.x * s, y: q.y * s, w: q.w * s, h: q.h * s };
  };
  const pixels = view => {
    r.renderFrame();
    const t = target(view), c = document.createElement('canvas'); c.width = Math.floor(t.w); c.height = Math.floor(t.h);
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(t.canvas, t.x, t.y, t.w, t.h, 0, 0, c.width, c.height);
    return { ...t, w: c.width, h: c.height, data: g.getImageData(0, 0, c.width, c.height).data, url: c.toDataURL('image/png') };
  };
  let points = [];
  /** Put the main camera `heightKm` over the ground in the middle of the instrument's image. */
  const hover = heightKm => {
    const cc = r.cameraController, V = r.camera.position.constructor, q = bm().bodyToWorldQuaternion(r.camera.quaternion.clone());
    const ground = new V(...points[points.length >> 1].body), world = km => ground.clone().setLength(ground.length() + km).multiplyScalar(r.scaleFactor).applyQuaternion(q).add(bm().position);
    cc.cancelAnimation?.(); window.cosmo.untrack(); cc.controls.enableDamping = false;
    r.camera.position.copy(world(heightKm)); cc.controls.target.copy(world(0)); r.camera.up.copy(r.instrumentView.camera.up); r.camera.lookAt(cc.controls.target); r.camera.updateMatrixWorld(true);
  };
  window.Q = {
    frames: 0, hover,
    save: view => { const { url } = pixels(view); return { url }; },
    /** Brightness at the checked points. */
    at(view) {
      const p = pixels(view), V = p.camera.position.constructor, q = bm().bodyToWorldQuaternion(p.camera.quaternion.clone());
      return { url: p.url, values: points.map(({ body }) => {
        const n = new V(...body).multiplyScalar(r.scaleFactor).applyQuaternion(q).add(bm().position).project(p.camera);
        const x = Math.floor((n.x + 1) / 2 * p.w), y = Math.floor((1 - n.y) / 2 * p.h), i = 4 * (y * p.w + x);
        return x < 2 || y < 2 || x >= p.w - 2 || y >= p.h - 2 ? null : (p.data[i] + p.data[i + 1] + p.data[i + 2]) / 3;
      }) };
    },
    /**
     * Choose an n × n grid of the instrument's image rays and decide, without the shadow map, whether the Sun reaches
     * the ground there: `margin` is how far the Sun's centre clears the highest terrain toward it, in solar radii.
     */
    async truth(n) {
      const camera = r.instrumentView.camera, V = camera.position.constructor, sf = r.scaleFactor;
      const toBody = bm().bodyToWorldQuaternion(camera.quaternion.clone()).invert(), local = v => v.clone().sub(bm().position).applyQuaternion(toBody).divideScalar(sf);
      const sun = local(r.getBodyMesh('Sun').position), eye = local(camera.position), trace = bm().terrainManager ? terrainTrace(sun, eye) : meshTrace(sun, eye);
      const grid = Array.from({ length: n * n }, (_, k) => [(k % n + 0.5) / n, (Math.floor(k / n) + 0.5) / n]);
      const found = new Map(); let waiting = 1;
      for (let pass = 0; pass < 400 && waiting; pass++) {
        waiting = 0;
        // A few unfinished rays at a time: together they need more tiles than the shared cache holds.
        for (const [k, [u, v]] of grid.entries()) {
          if (found.has(k)) continue;
          if (waiting >= 8) break;
          const d = new V(2 * u - 1, 1 - 2 * v, 0.5).unproject(camera).sub(camera.position).applyQuaternion(toBody).normalize();
          const got = trace(d);
          if (got === 'loading') waiting++; else found.set(k, got);
        }
        // Tiles the rays asked for are still arriving.
        if (waiting) await new Promise(resolve => setTimeout(resolve, 250));
      }
      points = [...found.keys()].sort((a, b) => a - b).map(k => found.get(k)).filter(Boolean);
      return { waiting, margins: points.map(p => p.margin) };
    },
  };
  /** March through the finest level the terrain product has, by its latitude/longitude query. */
  function terrainTrace(sun, eye) {
    const cube = bm().terrainManager.cube.source, R = bm().displayRadius, top = R + 11;
    const radius = P => { const l = P.length(); return cube.radiusAtLevel(Math.asin(P.z / l) * 180 / Math.PI, Math.atan2(P.y, P.x) * 180 / Math.PI, 99); };
    const solarRadius = Math.asin(695700 / sun.length());
    return d => {
      const b = eye.dot(d), q = b * b - eye.lengthSq() + top * top; if (q < 0) return null;
      let P = null;
      for (let s = Math.max(0, -b - Math.sqrt(q)); ;) {
        P = eye.clone().addScaledVector(d, s); if (s > -b && P.length() > top) return null;
        const h = radius(P); if (h === null) return 'loading';
        const above = P.length() - h; if (above <= 0.003) break; s += Math.max(0.004, above / 4);
      }
      const toSun = sun.clone().sub(P).normalize(); let highest = -9, loading = false;
      for (let s = 0.06; s < 450; s += Math.max(0.03, s * 0.004)) {
        const T = P.clone().addScaledVector(toSun, s); if (T.length() > top) break;
        const h = radius(T); if (h === null) { loading = true; continue; }
        highest = Math.max(highest, Math.atan((h - T.length() - 0.002) / s) / solarRadius);
      }
      return loading ? 'loading' : { body: P.toArray(), margin: -highest };
    };
  }
  /** Cast rays at the drawn mesh of an irregular shape. */
  function meshTrace(sun, eye) {
    const caster = r._surfaceRaycaster, meshes = [], q = bm().bodyToWorldQuaternion(r.instrumentView.camera.quaternion.clone());
    const world = v => v.clone().multiplyScalar(r.scaleFactor).applyQuaternion(q).add(bm().position);
    bm().dskTiles.tiles.group.traverseVisible(o => { if (o.isMesh) meshes.push(o); });
    const size = bm().displayRadius, solarRadius = Math.asin(695700 / sun.length());
    const cast = (P, d) => { const { near, far } = caster; caster.set(world(P), d.clone().applyQuaternion(q)); caster.near = 0; caster.far = Infinity; const hit = caster.intersectObjects(meshes, false)[0]; Object.assign(caster, { near, far }); return hit; };
    return d => {
      const hit = cast(eye, d); if (!hit) return null;
      const P = eye.clone().addScaledVector(d, hit.distance / r.scaleFactor), toSun = sun.clone().sub(P).normalize();
      const start = P.clone().addScaledVector(P.clone().normalize(), size * 2e-4);
      // Rays tilted toward and away from the ground: how decisively the Sun is up or hidden.
      const up = P.clone().normalize(), lift = up.addScaledVector(toSun, -up.dot(toSun)).normalize();
      const clear = a => !cast(start, toSun.clone().addScaledVector(lift, Math.tan(a * solarRadius)).normalize());
      const lit = [-3, 0, 3].map(clear);
      return { body: P.toArray(), margin: lit.every(Boolean) ? 9 : lit.some(Boolean) ? 0 : -9 };
    };
  }
  const draw = r.renderFrame.bind(r); r.renderFrame = (...a) => { Q.frames++; return draw(...a); };
}

const median = a => a.length ? +[...a].sort((x, y) => x - y)[a.length >> 1].toFixed(1) : null;
const mean = a => a.length ? +(a.reduce((s, v) => s + v, 0) / a.length).toFixed(1) : null;
/** A visibility image (0-255) against the terrain, at points more than three solar radii from a shadow's edge. */
function score(values, margins) {
  const lit = [], dark = [];
  values.forEach((v, i) => { if (v !== null && Math.abs(margins[i]) > 3) (margins[i] > 0 ? lit : dark).push(v); });
  return { lit: lit.length, litWrong: lit.filter(v => v < 128).length, shaded: dark.length, shadedWrong: dark.filter(v => v >= 128).length };
}
const wrong = s => (s.litWrong + s.shadedWrong) / Math.max(1, s.lit + s.shaded);

/** Same time, same pose: shadows off and on, and the map that made the difference against the terrain. */
async function shadows(run, check, { body, n = 24, sameGround, debugOff }) {
  const { page } = run, result = {};
  const debug = async mode => { await page.evaluate(m => window.renderer.setTerrainShadowDebug(m), mode); await wait(700); };
  const at = async (view, file) => { const image = await page.evaluate(v => Q.at(v), view); await run.save(image, file); return image.values; };
  const states = () => page.evaluate(b => window.renderer.terrainShadowViews(b).map(({ view, state, bound, footprint, unknownFraction }) => ({ view, state, bound, unknownFraction, covered: footprint?.covered, texelKm: footprint?.texelKm, sourceKm: footprint?.sourceKm })), body);
  await wait(500);
  const before = await run.info();
  const { waiting, margins } = await page.evaluate(k => Q.truth(k), n);
  check(waiting === 0, `${waiting} rays never got their terrain`);
  result.views = await states();
  const compareLighting = async name => {
    await debug(0); const on = await at('instrument', `${name}-on`);
    if (debugOff) await debug(6); else { await run.shadows('off'); await wait(700); }
    const off = await at('instrument', `${name}-off`);
    if (!debugOff) { await run.shadows('high'); await run.settle(60000, true); }
    await debug(1); const mask = await at('instrument', `${name}-mask`);
    // Medians: the drawn frame line crosses a few points.
    const pick = (values, test) => median(values.filter((v, i) => v !== null && Math.abs(margins[i]) > 3 && test(margins[i])));
    result[name] = { ...score(mask, margins), brightness: { lit: { off: pick(off, m => m > 0), on: pick(on, m => m > 0) }, shaded: { off: pick(off, m => m < 0), on: pick(on, m => m < 0) } } };
    return mask;
  };
  const mask = await compareLighting('default');
  await page.evaluate(() => window.renderer.setImageryLightingMode('simulated')); await wait(1000); await run.settle(60000, true);
  await compareLighting('simulated');
  const { lit, shaded } = result.default.brightness;
  check(result.default.lit >= 20 && result.default.shaded >= 20, 'too few decisive points to judge');
  for (const name of ['default', 'simulated']) check(wrong(result[name]) <= 0.06, `${name}: the shadow map disagrees with the terrain at ${(100 * wrong(result[name])).toFixed(1)}% of decisive points`);
  check(shaded.on < 0.4 * shaded.off, `shaded ground stays bright (${shaded.off} to ${shaded.on})`);
  check(Math.abs(lit.on - lit.off) < 0.12 * lit.off, `sunlit ground changed (${lit.off} to ${lit.on})`);
  // Full screen: the same shadows at another resolution.
  await page.evaluate(() => window.renderer.cameraController.setMode('instrument', { sensorName: window.renderer.getInstrumentViewInfo().name })); await wait(1500);
  assert.ok(await run.settle(90000, true), 'full screen settles');
  const full = await at('instrument', 'fullscreen-mask'); result.fullscreen = { ...score(full, margins), differsFromInset: disagree(mask, full) };
  await debug(0); await run.save(await page.evaluate(() => Q.save('instrument')), 'fullscreen-on'); await debug(1);
  check(wrong(result.fullscreen) <= 0.06, `full screen: the shadow map disagrees with the terrain at ${(100 * wrong(result.fullscreen)).toFixed(1)}% of decisive points`);
  await page.evaluate(() => window.renderer.cameraController.setMode('free-orbit'));
  if (sameGround) {
    // The main view of the same ground, along the instrument's own line of sight but clear of the spacecraft model.
    await page.evaluate(() => {
      const r = window.renderer, iv = r.instrumentView.camera, cc = r.cameraController, V = iv.position.constructor;
      cc.cancelAnimation?.(); window.cosmo.untrack(); cc.controls.enableDamping = false;
      r.camera.position.copy(iv.position).addScaledVector(iv.getWorldDirection(new V()), 2 * r.scaleFactor); r.camera.up.copy(iv.up); r.camera.quaternion.copy(iv.quaternion); r.camera.fov = 1.1 * iv.fov; r.camera.updateProjectionMatrix();
      cc.controls.target.copy(iv.position).addScaledVector(iv.getWorldDirection(new V()), iv.position.distanceTo(r.getBodyMesh('Moon').position) - r.getBodyMesh('Moon').displayRadius * r.scaleFactor);
      r.camera.updateMatrixWorld(true);
    });
    await page.evaluate(() => window.renderer.setSensorFrustumMode('off'));
    await run.sensor(null); await wait(1500);
    for (const end = Date.now() + 120000; Date.now() < end && !(await run.settle(5000, true) && (await states())[0].state === 'ready');) await wait(500);
    result.mainState = await states();
    const main = await at('main', 'main-mask'); result.main = { ...score(main, margins), differsFromInstrument: disagree(mask, main) };
    await debug(0); await run.save(await page.evaluate(() => Q.save('main')), 'main-on');
    check(result.main.lit + result.main.shaded > 40, 'the main view does not show the same ground');
    check(result.main.differsFromInstrument <= 0.1, 'the main view and the instrument disagree on the same ground');
  }
  assert.equal(before.pointing === 'unavailable', false); result.et = await page.evaluate(() => window.renderer.timeController.et);
  return result;
}
/** Share of points clearly lit in one image and clearly shaded in the other. */
function disagree(a, b) {
  const both = a.flatMap((v, i) => v !== null && b[i] !== null ? [[v, b[i]]] : []);
  return +(both.filter(([v, w]) => Math.min(v, w) < 64 && Math.max(v, w) > 192).length / both.length).toFixed(3);
}

/** South polar pass at 60 km with the Sun 2 degrees up: relief on both sides of the shadow line in every sensor. */
async function polar(run, check, sensor, utc) {
  await run.page.evaluate(shadowHelpers, 'Moon');
  await run.shadows('high'); await run.sensor(sensor); await run.seek(utc); await run.pointed(); await run.pose('opposite');
  assert.ok(await run.settle(150000, true), 'settles at the shipped budget');
  const result = await shadows(run, check, { body: 'Moon', sameGround: true, debugOff: false });
  check(result.views[1].state === 'ready' && result.views[1].covered === 1, 'the instrument is not ready');
  return result;
}

async function budget(run, check, sensor) {
  const { page } = run, result = { seeks: {} };
  await page.evaluate(shadowHelpers, 'Moon'); await run.shadows('high'); await run.sensor(sensor); await run.pointed(); await run.pose('opposite');
  const sample = () => page.evaluate(() => {
    const [main, view] = window.renderer.terrainShadowViews('Moon'), n = H.terrain().metrics.network, f = view?.footprint;
    return { frame: Q.frames, pointing: window.renderer.getInstrumentViewInfo()?.pointing, holding: window.renderer.timeController.holding, clock: Math.round(window.renderer.timeController.et), t: performance.now(), main: main?.state, state: view?.state ?? null, covered: f?.covered ?? 0, resolved: f?.resolved ?? 0, tiles: n.queued + n.downloading + n.parsing,
      cpuMs: view ? view.clipmap.levels.reduce((s, l) => s + l.lastBuildMs, 0) : 0, budgets: H.shadows().flatMap(s => [s.near, s.next].filter(Boolean).map(m => m.budgetMs)) };
  });
  for (const pose of ['opposite', 'mid']) for (const utc of [LIT, NIGHT, TERMINATOR]) {
    // `opposite`: the main view is out of shadow range. `mid`: it builds its own map too.
    await run.pose(pose); await run.seek('2016-06-01T00:00:00Z'); await run.pointed(); await wait(1500);
    await run.seek(utc); await run.pointed();
    const first = await sample(), row = {}; let s = first, waited = 0;
    for (const end = Date.now() + 90000; Date.now() < end; await wait(120)) {
      s = await sample(); if (s.tiles) waited++;
      if (row.covered === undefined && s.covered === 1) row.covered = s.frame - first.frame;
      if (row.ready === undefined && ['ready', 'source-limited'].includes(s.state)) { row.ready = s.frame - first.frame; break; }
    }
    result.seeks[`${pose} ${utc.slice(0, 4)}`] = { coveredAfterFrames: row.covered, settledAfterFrames: row.ready, state: s.state, main: s.main, buildCpuMs: Math.round(s.cpuMs), seconds: +((s.t - first.t) / 1000).toFixed(1), samplesWaitingForTiles: waited };
    check(s.budgets.every(b => b === 3), 'the build budget is not the shipped one');
    check(row.covered !== undefined && row.ready !== undefined, `${pose} ${utc}: never settled (${s.state})`);
  }
  await run.pose('opposite');
  await page.evaluate(() => { window.renderer.timeController.setRate(10); window.cosmo.setPlaying(true); });
  const played = []; for (const end = Date.now() + 40000; Date.now() < end; await wait(150)) played.push(await sample());
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const drawn = played.filter(s => s.state);
  result.playback = { rate: 10, samples: drawn.length, frames: played.at(-1).frame - played[0].frame, lowestCoverage: Math.min(...drawn.map(s => s.covered)), meanCoverage: mean(drawn.map(s => 100 * s.covered)), uncovered: drawn.flatMap((s, i) => s.covered < 0.98 ? [{ sample: i, frame: s.frame - played[0].frame, clock: s.clock - played[0].clock, covered: s.covered, pointing: s.pointing, holding: s.holding, tiles: s.tiles, state: s.state }] : []), intendedDetailPercent: mean(drawn.map(s => 100 * s.resolved)), states: Object.fromEntries([...new Set(drawn.map(s => s.state))].map(k => [k, drawn.filter(s => s.state === k).length])) };
  check(drawn.length > 20 && result.playback.lowestCoverage >= 0.98, `playback left the shadow map: coverage fell to ${result.playback.lowestCoverage}`);
  return result;
}

/** The Dingo Gap site under a made-up camera one kilometre up; the rover's own kernels are not needed. */
const site = JSON.parse(await readFile(new URL('../apps/viewer/test-catalogs/msl-dingo-gap.json', import.meta.url), 'utf8'));
const mars = site.items.find(item => item.name === 'Mars'), origin = mars.geometry.surfaceTiles[0].registration.bodyFixedKmFromLocalMeters.slice(12, 15);
mars.items = [{ name: 'Overflight', class: 'spacecraft', center: 'Mars', trajectoryFrame: { type: 'BodyFixed', body: 'Mars' },
  trajectory: { type: 'FixedPoint', position: origin.map(v => v * (1 + 1 / Math.hypot(...origin))) },
  geometry: { type: 'Sensor', target: 'Mars', shape: 'rectangular', horizontalFov: 16, verticalFov: 16 } }];
const siteCatalog = { name: 'Instrument over a mission site', defaultTime: '2014-02-05T20:00:00Z', require: ['base/naif.json'],
  items: site.items.filter(item => item.class) };

const RUN = {
  'shadows-wac': (run, check) => polar(run, check, 'LROC WAC', '2010-10-15T22:08:40Z'),
  'shadows-nac-left': (run, check) => polar(run, check, 'LROC NAC Left', '2010-10-15T22:08:37Z'),
  'shadows-nac-right': (run, check) => polar(run, check, 'LROC NAC Right', '2010-10-15T22:08:37Z'),
  'budget-wac': (run, check) => budget(run, check, 'LROC WAC'),
  'budget-nac': (run, check) => budget(run, check, 'LROC NAC Left'),

  async 'site-tiles'(run, check) {
    const { page } = run; await page.evaluate(shadowHelpers, 'Mars'); await run.sensor('Overflight');
    const place = altitudeKm => page.evaluate(h => {
      const r = window.renderer, iv = r.instrumentView.camera, body = r.getBodyMesh('Mars'), cc = r.cameraController, V = iv.position.constructor;
      cc.cancelAnimation?.(); window.cosmo.untrack(); cc.controls.enableDamping = false;
      const up = iv.position.clone().sub(body.position), side = new V(0.3, 1, 0.2).cross(up).normalize(), R = up.length(); up.normalize();
      if (h < 0) up.negate();
      r.camera.position.copy(body.position).addScaledVector(up, R + Math.abs(h) * r.scaleFactor).addScaledVector(side, 0.0004 * Math.abs(h) * r.scaleFactor);
      r.camera.up.copy(side); cc.controls.target.copy(body.position).addScaledVector(up, R - r.scaleFactor); r.camera.lookAt(cc.controls.target); r.camera.updateMatrixWorld(true);
    }, altitudeKm);
    const state = () => page.evaluate(() => { const o = H.body().getSurfaceOverlays()[0], s = o.tiles.stats, n = H.terrain().metrics.network, i = H.terrain().cubeImageryStats; return { visible: o.tiles.visibleTiles.size, busy: s.queued + s.downloading + s.parsing + n.queued + n.downloading + n.parsing + i.inFlight + i.fallbackBlocks, shown: o.group.visible, cameras: o.tiles.cameras.length, bytes: o.tiles.lruCache.cachedBytes, limit: o.tiles.lruCache.maxBytesSize }; });
    const quiet = async () => { let calm = 0; for (const end = Date.now() + 90000; Date.now() < end && calm < 6; await wait(400)) calm = (s => s.visible && !s.busy ? calm + 1 : 0)(await state()); await wait(500); };
    const images = {}, result = {};
    for (const [name, altitude] of [['main-far', 20000], ['main-near', 1.5], ['main-other-side', -20000]]) {
      await place(altitude); await wait(1000); await quiet(); images[name] = await page.evaluate(() => { const i = H.feed(); return i; });
      result[name] = await state(); await run.save(images[name], name);
    }
    await page.evaluate(() => { window.renderer.renderSurfaceTiles = () => {}; }); images.without = await page.evaluate(() => H.feed()); await run.save(images.without, 'without');
    await page.evaluate(() => { delete window.renderer.renderSurfaceTiles; });
    const change = (a, b) => +(a.data.filter((v, i) => Math.abs(v - b.data[i]) > 16).length / a.data.length).toFixed(4);
    result.siteShare = change(images['main-far'], images.without);
    result.farVersusNear = change(images['main-far'], images['main-near']); result.farVersusOtherSide = change(images['main-far'], images['main-other-side']);
    check(result.siteShare > 0.5, 'the feed does not show the site tiles');
    check(result.farVersusNear < 0.01 && result.farVersusOtherSide < 0.01, 'the main camera changed the site in the feed');
    // The main view hides the site from the far side, while the feed shows it; and the closed instrument lets go.
    check(!result['main-other-side'].shown && result['main-other-side'].visible > 0, 'the main view drew a site on the far side');
    await run.sensor(null); await wait(1500); result.closed = await state(); check(result.closed.cameras === 0, 'a closed instrument still selects tiles');
    return result;
  },

  async 'bennu-shadows'(run, check) {
    // Bennu's mosaics and the exposure projected at this epoch are photographs, with the shadows they were taken with.
    // Judge computed shadows on the bare shape.
    await run.page.evaluate(() => { window.renderer.observationProjections.renderInstrument = () => {}; for (const layer of H.body().imageryLayers) H.body().setImageryLayerVisible(layer.id, false); });
    await run.page.evaluate(shadowHelpers, 'Bennu'); await run.shadows('high'); await run.sensor('OCAMS PolyCam'); await run.seek('2019-03-21T19:27:34.091Z'); await run.pointed(); await run.pose('away');
    assert.ok(await run.settle(120000, true), 'settles'); await wait(2000);
    const { page } = run, result = await shadows(run, check, { body: 'Bennu', n: 20, debugOff: false });
    // The close-range window follows the finer of the two views. The other keeps the whole-body map.
    await page.evaluate(() => window.renderer.setTerrainShadowDebug(1)); await run.sensor('OCAMS PolyCam'); await run.pointed();
    const { margins } = await page.evaluate(() => Q.truth(20)); result.independence = {}; let first;
    for (const pose of ['away', 'low', 'beside', 'opposite', 'away']) {
      // `low`: just above the imaged ground, where the main view takes the close-range window.
      if (pose === 'low') await page.evaluate(() => Q.hover(0.03)); else await run.pose(pose);
      await run.settle(60000, true); await wait(pose === 'low' ? 15000 : 1500);
      const image = await page.evaluate(() => Q.at('instrument')); await run.save(image, `mask-${pose}`); first ??= image.values;
      const stats = await page.evaluate(() => H.body().dskSolarShadow?.stats);
      result.independence[pose] = { ...score(image.values, margins), differs: disagree(first, image.values), closeWindow: stats?.localReady ?? null };
      check(disagree(first, image.values) <= 0.02, `${pose}: the main camera changed the feed's shadows`);
      check(wrong(result.independence[pose]) <= 0.06, `${pose}: shadows disagree with the shape at ${(100 * wrong(result.independence[pose])).toFixed(1)}% of decisive points`);
    }
    check(result.independence.low.closeWindow === true, 'the main view never took the close-range window');
    return result;
  },

  async memory(run, check) {
    const { page } = run, rounds = [], catalogs = [];
    const heap = async () => { const c = await page.context().newCDPSession(page); await c.send('HeapProfiler.collectGarbage'); const { usedSize } = await c.send('Runtime.getHeapUsage'); await c.detach(); return Math.round(usedSize / 1e6); };
    const read = async () => ({ ...await page.evaluate(() => H.memory()), heapMB: await heap() });
    await run.shadows('high');
    for (let i = 0; i < 6; i++) {
      for (const [sensor, utc] of [['LROC WAC', LIT], ['LROC NAC Left', NIGHT], ['LROC NAC Right', TERMINATOR]]) { await run.sensor(sensor); await run.seek(utc); await run.pointed(); await run.settle(20000, true); }
      await run.sensor(null); await wait(6500); await run.settle(20000, true); rounds.push(await read());
    }
    for (let i = 0; i < 4; i++) {
      const [catalog, body, sensor] = i % 2 ? ['lro-mission', 'Moon', 'LROC WAC'] : ['osiris-rex', 'Bennu', 'OCAMS PolyCam'];
      await page.evaluate(async ([c]) => {
        // The helpers hold the scene they were made for.
        delete window.H; delete window.Q;
        const { loadCatalogUrl } = await import('/src/lib/loader.ts'), old = window.renderer;
        await loadCatalogUrl(old.getContext().webglRenderer.domElement, `/test-catalogs/${c}.json`, c);
        if (window.renderer === old) throw new Error('the catalog did not replace the scene');
      }, [catalog]);
      await page.waitForFunction(b => { const m = window.renderer?.getBodyMesh(b); return m?.terrainManager?.cubeImageryStats?.ready || m?.hasViewDependentDsk; }, body, { timeout: 120000 });
      await page.evaluate(helpers, body);
      await page.evaluate(() => window.cosmo.setPlaying(false)); await run.sensor(sensor); await run.pointed().catch(() => {}); await wait(8000);
      const info = await page.evaluate(() => { const m = window.renderer.getContext().webglRenderer.info.memory; return { geometries: m.geometries, textures: m.textures }; });
      catalogs.push({ catalog, ...info, heapMB: await heap() });
    }
    const [warm, last] = [rounds[2], rounds.at(-1)];
    check(last.shadowSets === 1, 'a closed instrument kept its shadow maps');
    check(last.textures <= warm.textures && last.heapMB <= warm.heapMB * 1.1, 'memory grows with every round');
    check(rounds.every(r => r.imageryBytes <= r.imageryLimit && r.terrainBytes <= r.terrainLimit * 1.05), 'a cache is over its limit');
    // Svelte's development mode remembers every signal's value, old scenes included, so this one needs a server started
    // with `NODE_ENV=production npx vite --mode production`.
    const development = await page.evaluate(async () => (await (await fetch('/src/App.svelte')).text()).includes('add_locations'));
    if (!development) check(catalogs[3].heapMB <= catalogs[1].heapMB * 1.05, 'memory grows with every catalog change');
    else console.log('memory: development server, so growth between catalogs was not checked');
    return { rounds, catalogs };
  },
};

const scene = name => name === 'site-tiles' ? { catalog: 'instrument-over-site', bodyName: 'Mars', json: siteCatalog }
  : name === 'bennu-shadows' ? { catalog: 'osiris-rex', bodyName: 'Bennu' } : { catalog: 'lro-mission', bodyName: 'Moon' };
await runSections(sections, RUN, { base, out, scene });
