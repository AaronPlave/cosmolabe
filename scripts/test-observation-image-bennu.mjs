#!/usr/bin/env node
/**
 * Observation images on Bennu's actual streamed surface (#150 on #429's renderer).
 *
 * `test-catalogs/bennu-observations.json` reuses the Solar System Bennu (deferred OLA v20 DSK,
 * OLA v21 streamed visual tiles, PolyCam/albedo cube imagery) and declares a deterministic simulated
 * checkerboard acquisition. Nothing but the record is passed: `showObservationImage(observation, recordId)`.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/test-observation-image-bennu.mjs
 *   (hosted Bennu products are used when the local ones are absent; CL_GPU=software for SwiftShader)
 *
 * Checks:
 *  1. Placeholder: while only the deferred DSK's visual proxy is resident, nothing is drawn
 *     (`display: placeholder-surface`, `surface: dsk-proxy`).
 *  2. Registration at every cut: from far, mid, near and an oblique close view, and back out (zoom
 *     reversal), each drawn pixel is ray-cast against the selected visual meshes and re-projected
 *     through the acquisition camera; its checker cell must match, with a one-cell-shift control.
 *     Receivers are the selected tiles (not the hidden coarse DSK) and occlusion is `resident-geometry`.
 *  3. Coarse fallback: with the refinement suspended (its out-of-view path, forced at a measurable view)
 *     the coarse DSK draws; the drape uses it (`occlusion: depth-map`) and stays registered.
 *  4. Depth-cache invalidation: a settled view and an imagery-only basemap switch render no depth
 *     maps; a cut change does.
 *     Control: selecting the authoritative plates (hidden under the tiles) reports missing-surface.
 *  5. Time display: `timeDisplay: 'always'` keeps the image a day later, unpinned; `observation` drops it.
 *  6. Remove releases its GPU texture and depth map.
 * Captures and results.json go to CL_CAPTURE_DIR.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-bennu';
mkdirSync(output, { recursive: true });
const SIZE = 768;
const record = { observation: 'Simulated camera → Bennu', recordId: 'sim-bennu-checker' };

const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
try {
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
  page.setDefaultTimeout(300000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${viewer}/?catalog=test-catalogs/bennu-observations&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });

  // In-page helpers, installed once.
  await page.evaluate(() => {
    const r = window.renderer, cosmo = window.cosmo;
    const frame = () => new Promise(res => requestAnimationFrame(() => setTimeout(res, 0)));
    const settle = async (n = 30) => { for (let i = 0; i < n; i++) await frame(); };
    const bennu = () => r.getBodyMesh('Bennu');
    const tilesIdle = () => {
      const t = bennu()?.dskTiles?.tiles;
      return !t || (!t.stats.queued && !t.stats.downloading && !t.stats.parsing);
    };
    /** Frames until the streamed cut is idle (or the timeout), then a few more for imagery. */
    const waitTiles = async (timeoutMs = 60000) => {
      const t0 = performance.now();
      while (performance.now() - t0 < timeoutMs) { await settle(4); if (tilesIdle()) break; }
      await settle(20);
    };
    const status = () => cosmo.listObservationProjections()[0];
    const view = (position) => { cosmo.setCamera(position, [0, 0, 0], [0, 0, 1]); };
    /**
     * Ray-cast a grid of screen pixels against the selected visual meshes; return each hit's
     * acquisition-camera image coordinates. Pixels are canvas pixels (top-left origin).
     */
    const samples = (projection, step = 6) => {
      const bm = bennu();
      const meshes = bm.getDskDepthMeshes();
      const V = r.camera.position.constructor;
      const caster = new (r._surfaceRaycaster.constructor)();
      const canvas = r.renderer.domElement;
      const W = canvas.width, H = canvas.height;
      const q = bm.bodyToWorldQuaternion(bm.mesh.quaternion.clone()).invert();
      const m = projection.cameraToTargetMatrix, [px, py, pz] = projection.pose.positionKm;
      const { focalLengthPx: [fx, fy], principalPointPx: [cx, cy], widthPx, heightPx } = projection.camera;
      const out = [];
      for (let y = step / 2; y < H; y += step) for (let x = step / 2; x < W; x += step) {
        caster.setFromCamera({ x: (x / W) * 2 - 1, y: 1 - (y / H) * 2 }, r.camera);
        const hit = caster.intersectObjects(meshes, false)[0];
        if (!hit) continue;
        const b = hit.point.clone().sub(bm.position).applyQuaternion(q).divideScalar(r.scaleFactor);
        const d = new V(b.x - px, b.y - py, b.z - pz);
        // camera = (camera→body)ᵀ · d; m is row-major camera → body.
        const cxv = m[0] * d.x + m[3] * d.y + m[6] * d.z, cyv = m[1] * d.x + m[4] * d.y + m[7] * d.z, czv = m[2] * d.x + m[5] * d.y + m[8] * d.z;
        if (czv <= 0) continue;
        const s = cx + fx * cxv / czv, l = cy + fy * cyv / czv;
        if (s < 0 || l < 0 || s >= widthPx || l >= heightPx) continue;
        out.push([x, y, s, l, hit.object.userData.dskSurface ? 1 : 0]);
      }
      return { W, H, out };
    };
    window.__bennuHarness = { frame, settle, bennu, waitTiles, status, view, samples };
  });

  const save = (name, dataUrl) => writeFileSync(join(output, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
  const decode = (url) => PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));

  // ── 1. Placeholder while only the proxy is resident ──────────────────────────────────────────
  const placeholder = await page.evaluate(async (record) => {
    const r = window.renderer, cosmo = window.cosmo, h = window.__bennuHarness;
    r.timeController.pause();
    window.__cosmolabe.seek('2019-04-25T12:00:00Z');
    r.setLabelsVisible(false);
    cosmo.setLayer('trajectories', false);
    const declared = cosmo.listObservationImages();
    cosmo.showObservationImage(record.observation, record.recordId);
    cosmo.jumpTo('Bennu'); cosmo.select('Bennu'); cosmo.setFrame('body-fixed', 'Bennu');
    h.view([2.0, 0.2, 0.4]);
    const seen = new Map();
    const t0 = performance.now();
    let drawnOnProxy = 0;
    while (performance.now() - t0 < 60000) {
      await h.frame();
      const bm = h.bennu(), s = h.status();
      if (!s || s.state !== 'ready') continue;
      const key = `${s.surface}/${s.display}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (bm.visibleDskProxy && s.display === 'drawn') drawnOnProxy++;
      if (s.display === 'drawn' && s.surface === 'dsk') break;
    }
    return { declared, seen: Object.fromEntries(seen), drawnOnProxy };
  }, record);
  console.log('placeholder phase:', JSON.stringify(placeholder.seen));
  const mine = placeholder.declared.find(d => d.recordId === record.recordId);
  assert.ok(mine, 'the record declares its image');
  assert.equal(mine.provenance, 'simulated');
  assert.equal(placeholder.drawnOnProxy, 0, 'never drawn while the visual proxy is the selected surface');
  assert.ok(placeholder.seen['dsk-proxy/placeholder-surface'] > 0, 'the proxy phase reports placeholder-surface');

  // ── 2/3. Registration across cuts, zoom reversal and coarse fallback ─────────────────────────
  const views = [
    ['far', [2.0, 0.2, 0.4]],
    ['mid', [0.9, 0.09, 0.18]],
    ['near', [0.45, 0.05, 0.09]],
    ['oblique', [0.32, 0.2, 0.12]],
    ['far-again', [2.0, 0.2, 0.4]],
    // The refinement suspended (its real out-of-view path, forced so the view stays measurable).
    ['fallback', [0.9, 0.09, 0.18]],
  ];
  const registration = {};
  for (const [name, position] of views) {
    const shot = await page.evaluate(async ({ position, name }) => {
      const cosmo = window.cosmo, h = window.__bennuHarness, r = window.renderer;
      const bm0 = h.bennu();
      if (name === 'fallback' && !bm0.__suspend) {
        const update = bm0.updateDskRefinement;
        bm0.__suspend = () => { bm0.updateDskRefinement = update; };
        bm0.updateDskRefinement = function (camera, renderer, _inView, ...rest) { return update.call(this, camera, renderer, false, ...rest); };
      }
      h.view(position);
      await h.waitTiles();
      const before = r.observationProjections.metrics.depthRendersTotal;
      await h.settle(20);
      const settledRenders = r.observationProjections.metrics.depthRendersTotal - before;
      const status = h.status();
      const id = status.id;
      const p = r.observationProjections.residency.get(id).projection;
      const bm = h.bennu();
      const stats = bm.dskRefinementStats;
      const tilesShown = !!bm.dskTiles?.tiles.group.visible;
      const coarseMaterial = bm.modelContainer?.children[0]?.material?.visible ?? null;
      const shown = window.__cosmolabe.capture();
      const grid = h.samples(p);
      cosmo.setObservationProjection(id, { visible: false });
      await h.settle(4);
      const bare = window.__cosmolabe.capture();
      cosmo.setObservationProjection(id, { visible: true });
      await h.settle(4);
      if (bm.__suspend) { bm.__suspend(); delete bm.__suspend; }
      return { name, status, shown, bare, grid, tilesShown, coarseMaterial, visibleTiles: stats?.visibleTiles ?? 0, settledRenders, metrics: r.observationProjections.metrics };
    }, { position, name });
    save(`bennu-${name}.png`, shot.shown);
    const img = decode(shot.shown), bare = decode(shot.bare);
    assert.equal(img.width, shot.grid.W, 'capture is the drawing buffer');
    const covered = (i) => Math.abs(img.data[i] - bare.data[i]) + Math.abs(img.data[i + 1] - bare.data[i + 1]) + Math.abs(img.data[i + 2] - bare.data[i + 2]) > 24;
    const agreement = (shift) => {
      let agree = 0, n = 0, eligible = 0;
      for (const [x, y, s0, l] of shot.grid.out) {
        const s = s0 + shift;
        const fx = s % 64, fy = l % 64;
        if (Math.min(fx, 64 - fx, fy, 64 - fy) < 3 || s < 6 || l < 6 || s > 506 || l > 506) continue;
        eligible++;
        const i = 4 * (Math.floor(y) * img.width + Math.floor(x));
        if (!covered(i)) continue;
        const on = ((((s | 0) >> 6) + ((l | 0) >> 6)) & 1) === 1;
        n++; if ((img.data[i + 2] > 170) === on && (img.data[i] > 135) === on) agree++;
      }
      return { agree: n ? agree / n : 0, n, coverage: eligible ? n / eligible : 0 };
    };
    const physicalHits = shot.grid.out.filter(s => s[4]).length;
    registration[name] = { status: { display: shot.status.display, surface: shot.status.surface, occlusion: shot.status.occlusion },
      tilesShown: shot.tilesShown, coarseMaterialVisible: shot.coarseMaterial, visibleTiles: shot.visibleTiles, physicalHits, samples: shot.grid.out.length,
      aligned: agreement(0), oneCellControl: agreement(64), settledDepthRenders: shot.settledRenders, metrics: shot.metrics };
    console.log(name, JSON.stringify(registration[name]));
    const v = registration[name];
    assert.equal(v.status.display, 'drawn', `${name}: drawn`);
    assert.equal(v.status.surface, 'dsk', `${name}: on the DSK`);
    assert.ok(v.aligned.n > 300 && v.aligned.agree > 0.95, `${name}: checker lands on its cells (${JSON.stringify(v.aligned)})`);
    assert.ok(v.oneCellControl.agree < 0.2, `${name}: a one-cell shift is detected`);
    assert.equal(v.settledDepthRenders, 0, `${name}: a settled view renders no depth maps`);
    if (name === 'fallback') {
      assert.equal(v.tilesShown, false, 'fallback: the streamed cut is suspended');
      assert.equal(v.status.occlusion, 'depth-map', 'fallback: occlusion from the authoritative plates');
      assert.equal(v.physicalHits, v.samples, 'fallback: receivers are the coarse DSK');
    } else {
      assert.equal(v.tilesShown, true, `${name}: streamed tiles are the selected surface`);
      assert.notEqual(v.coarseMaterialVisible, true, `${name}: the coarse DSK is hidden under the tiles`);
      assert.equal(v.status.occlusion, 'resident-geometry', `${name}: occlusion honestly marked resident`);
      assert.equal(v.physicalHits, 0, `${name}: receivers are the selected tiles, not the hidden coarse DSK`);
    }
  }
  assert.ok(registration.near.visibleTiles > registration.far.visibleTiles, 'the near view uses a finer cut');

  // ── 4. Depth-cache invalidation: imagery-only refinement vs a cut change ─────────────────────
  const invalidation = await page.evaluate(async () => {
    const cosmo = window.cosmo, h = window.__bennuHarness, r = window.renderer;
    h.view([0.45, 0.05, 0.09]);
    await h.waitTiles();
    const total = () => r.observationProjections.metrics.depthRendersTotal;
    const a = total();
    const basemaps = cosmo.getSurfaceBasemaps('Bennu');
    const other = basemaps.choices.map(c => c.id).find(id => id !== basemaps.selected) ?? 'dsk-basemap';
    cosmo.setSurfaceBasemap('Bennu', other);
    await h.settle(60);
    const imageryOnly = total() - a;
    cosmo.setSurfaceBasemap("Bennu", basemaps.selected);
    await h.settle(30);
    const b = total();
    h.view([0.9, 0.09, 0.18]);
    await h.waitTiles();
    return { imageryOnly, cutChange: total() - b, basemaps: { from: basemaps.selected, to: other }, status: h.status().display };
  });
  console.log('invalidation:', JSON.stringify(invalidation));
  assert.equal(invalidation.imageryOnly, 0, 'an imagery-only switch does not refresh the acquisition map');
  assert.ok(invalidation.cutChange > 0, 'a geometry-cut change refreshes it');

  // Control: the pre-integration selection (authoritative plates, hidden under the tiles) is not the
  // displayed surface; the projection must not claim to be drawn on it.
  const control = await page.evaluate(async () => {
    const h = window.__bennuHarness, bm = h.bennu();
    h.view([0.45, 0.05, 0.09]);
    await h.waitTiles();
    const select = bm.getDskDepthMeshes;
    bm.getDskDepthMeshes = bm.getDskMeshes;
    await h.settle(10);
    const status = h.status();
    bm.getDskDepthMeshes = select;
    await h.settle(10);
    return { physicalSelection: { display: status.display, surface: status.surface }, restored: h.status().display };
  });
  console.log('control:', JSON.stringify(control));
  assert.equal(control.physicalSelection.display, 'missing-surface', 'the hidden coarse DSK is not a receiver');
  assert.equal(control.restored, 'drawn');

  // ── 5/6. Time display independent of pinning; removal ──────────────────────────────────────
  const time = await page.evaluate(async () => {
    const cosmo = window.cosmo, h = window.__bennuHarness, r = window.renderer;
    const id = h.status().id;
    window.__cosmolabe.seek('2019-04-26T12:00:00Z');
    await h.settle(10);
    const later = h.status().display;
    cosmo.setObservationProjection(id, { timeDisplay: 'always' });
    await h.settle(20);
    const always = h.status();
    cosmo.setObservationProjection(id, { timeDisplay: 'observation' });
    await h.settle(10);
    const back = h.status().display;
    cosmo.setObservationProjection(id, { timeDisplay: 'always' });
    await h.settle(10);
    const removed = cosmo.removeObservationProjection(id);
    await h.settle(4);
    return { later, always: { display: always.display, pinned: always.pinned, timeDisplay: always.timeDisplay }, back, removed, metrics: r.observationProjections.metrics };
  });
  console.log('time display:', JSON.stringify(time));
  assert.equal(time.later, 'outside-display-window');
  assert.deepEqual(time.always, { display: 'drawn', pinned: false, timeDisplay: 'always' });
  assert.equal(time.back, 'outside-display-window');
  assert.equal(time.removed, true);
  assert.equal(time.metrics.textureBytes + time.metrics.depthBytes, 0, 'removal releases GPU resources');

  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback|favicon/i.test(e)), [], 'no console errors');
  writeFileSync(join(output, 'results.json'), JSON.stringify({ placeholder: placeholder.seen, registration, invalidation, control, time }, null, 2));
  console.log(`\nBennu streamed-surface observation image check passed; captures in ${output}`);
} finally {
  await browser.close();
}
