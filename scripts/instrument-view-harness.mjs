/** The page, helpers and image comparisons shared by the instrument view checks (`test-instrument-*.mjs`). */
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
/** TDB seconds past J2000; leap seconds for the mission years used here. */
export const et = utc => { const t = Date.parse(utc); return (t - Date.UTC(2000, 0, 1, 12)) / 1000 + 32.184 + (t >= Date.UTC(2017, 0, 1) ? 37 : t >= Date.UTC(2015, 6, 1) ? 36 : 35); };

/** Runs in the page: `H` reads pixels and places the main camera independently of the instrument. */
export function helpers(bodyName) {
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
    /** Let the shadow maps build at once. For checks of the settled image only: never for how soon it gets there. */
    unbudget() { for (const s of H.shadows()) for (const map of [s.near, s.next, s.orbital]) if (map) map.budgetMs = 400; },
    /**
     * Everything the views asked for is in place. An instrument that draws terrain shadows must hold them for the
     * whole ground in its image: `partial`, `building` and `out-of-range` are not settled.
     */
    settled() {
      const t = terrain();
      if (!t) {
        const i = body().dskTiles?.imagery?.stats;
        const shown = body().imageryLayers.some(layer => layer.visible && layer.opacity > 0);
        return !body().surfaceRefining && (!shown || (!!i?.ready && i.inFlight + i.queued === 0));
      }
      const n = t.metrics.network, i = t.cubeImageryStats;
      const [main, instrument] = r.terrainShadowViews(bodyName);
      return n.queued + n.downloading + n.parsing === 0 && i.inFlight === 0 && (i.queued === 0 || i.budgetLimited)
        && main?.state !== 'building' && (!instrument || (['ready', 'source-limited', 'off'].includes(instrument.state) && !instrument.replacing));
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

export const compare = (a, b) => {
  assert.ok(a && b && a.data.length === b.data.length, 'image size changed');
  let sum = 0, changed = 0;
  a.data.forEach((v, i) => { const d = Math.abs(v - b.data[i]); sum += d; if (d > 16) changed++; });
  return { mean: +(sum / a.data.length).toFixed(3), changed: +(changed / a.data.length).toFixed(4) };
};
export const summary = image => image && { mean: +(image.data.reduce((s, v) => s + v, 0) / image.data.length).toFixed(1), dark: +(image.data.filter(v => v < 4).length / image.data.length).toFixed(3) };

/** `json`: a catalog made up for a test, served under `catalog`. */
export async function open({ base, out, name, catalog, bodyName, json, check }) {
  const browser = await chromium.launch({ headless: true, ...(process.env.CL_CHROMIUM && { executablePath: process.env.CL_CHROMIUM }),
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', process.platform === 'darwin' ? '--use-angle=metal' : '--use-angle=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (/Instrument view .* error|update failed/.test(m.text())) errors.push(m.text()); });
  if (json) await page.route(`**/${catalog}.json`, route => route.fulfill({ json }));
  await page.goto(`${base}/?catalog=test-catalogs/${catalog}&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(b => { const m = window.renderer?.getBodyMesh(b); return window.cosmo && (m?.terrainManager?.cubeImageryStats?.ready || m?.hasViewDependentDsk); }, bodyName, { timeout: 120000 });
  await page.evaluate(helpers, bodyName);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const run = {
    page, errors, close: () => browser.close(),
    save: (image, file) => writeFile(`${out}/${name}-${file}.png`, Buffer.from(image.url.split(',')[1], 'base64')),
    /** `built`: at the shipped shadow budget, not all at once. */
    async settle(ms = 30000, built = false) { const end = Date.now() + ms; let quiet = 0; while (Date.now() < end) { quiet = await page.evaluate(b => { if (!b) H.unbudget(); return H.settled(); }, built) ? quiet + 1 : 0; if (quiet >= 4) return true; await wait(250); } return false; },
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

/** Run sections on a cold browser each; writes one JSON per section and exits with the outcome. */
export async function runSections(sections, RUN, { base, out, scene }) {
  let failed = false;
  for (const name of sections) {
    const failures = [], start = Date.now(), check = (ok, message) => { if (!ok) failures.push(message); };
    const run = await open({ base, out, name, check, ...scene(name) });
    let result;
    try { result = await RUN[name](run, check); if (!result.memory) result.memory = await run.page.evaluate(() => H.memory()); }
    catch (error) { failures.push(String(error.stack ?? error)); }
    finally { await run.close(); }
    failures.push(...run.errors); failed ||= failures.length > 0;
    const seconds = Math.round((Date.now() - start) / 1000);
    await writeFile(`${out}/${name}.json`, JSON.stringify({ passed: !failures.length, seconds, failures, result }, null, 2) + '\n');
    console.log(name, failures.length ? 'FAILED' : 'passed', `${seconds}s`, JSON.stringify(result), failures.join('\n'));
  }
  process.exit(failed ? 1 : 0);
}
