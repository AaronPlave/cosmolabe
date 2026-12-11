#!/usr/bin/env node
/**
 * Observation images on Bennu's actual streamed surface (#150 on #429's renderer).
 *
 * `test-catalogs/bennu-observations.json` reuses the Solar System Bennu (deferred OLA v20 DSK,
 * OLA v21 streamed visual tiles, PolyCam/albedo cube imagery) and declares three real PolyCam acquisitions
 * plus a deterministic simulated checkerboard acquisition. Nothing but the record is passed: `showObservationImage(observation, recordId)`.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/test-observation-image-bennu.mjs
 *   (hosted Bennu products are used when the local ones are absent; CL_GPU=software for SwiftShader)
 *
 * Checks:
 *  1. Placeholder: while only the deferred DSK's visual proxy is resident, nothing is drawn
 *     (`display: placeholder-surface`, `surface: dsk-proxy`). The real surfaces' requests are held until
 *     the proxy phase has been observed, then released, so the phase does not depend on network timing.
 *  2. Registration at every cut: from far, mid, near and an oblique close view, and back out (zoom
 *     reversal), each drawn pixel is ray-cast against the selected visual meshes and re-projected (receivers
 *     within the grazing gate and its fade band, by their triangle normal, are skipped)
 *     through the acquisition camera; its checker cell must match, with a one-cell-shift control.
 *     Receivers are the selected tiles (not the hidden coarse DSK) and occlusion is `resident-geometry`.
 *  3. Coarse fallback: with the refinement suspended (its out-of-view path, forced at a measurable view)
 *     the coarse DSK draws; the drape uses it (`occlusion: depth-map`) and stays registered.
 *  4. Depth-cache invalidation: a settled view and an imagery-only basemap switch render no depth
 *     maps; a cut change does.
 *     Control: selecting the authoritative plates (hidden under the tiles) reports missing-surface.
 *  5. Time display: `timeDisplay: 'always'` keeps the image a day later, unpinned; `observation` drops it.
 *  6. Remove releases its GPU texture and depth map.
 *  7. Real acquisitions: three OCAMS PolyCam frames of Benben Saxum (scripts/generate-bennu-polycam-fixtures.mjs)
 *     are declared with `show: always` and shown on load. Through each acquisition camera, the drape is
 *     cross-correlated (band-passed NCC) against (a) the viewer's own Bennu photography basemap, the
 *     independently registered PolyCam mosaic of #429, and (b) each overlapping frame inside the area both
 *     detectors cover (sub-sample NCC peak). Reported in image pixels and metres; asserted: a distinct match within 2 m of the
 *     mosaic, overlapping frames within 0.5 m. Independent visibility/opacity, and still drawn a day later.
 *  8. Hover: outlining each real frame changes only outline pixels, not the composed images (order,
 *     opacity) or any projection's display/admission; unhovering restores the identical image.
 *  9. Time display: `observation` follows the exposure's own group window: hidden at the other
 *     exposures and in the gap between them, shown at its own.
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
  // Hold Bennu's real surfaces (the deferred DSK and the streamed tiles) until the placeholder phase has
  // observed the proxy, so that phase does not depend on network timing.
  const held = [];
  let holding = true;
  await page.route(url => /bennu-surface-v21\/|irregular-surface\/bennu\/|bennu_g_03250mm_alt_obj_0000n00000_v020\.bds/.test(url.href), route => (holding ? held.push(route) : route.continue()));
  const release = () => { holding = false; for (const route of held.splice(0)) route.continue(); };
  await page.goto(`${viewer}/?catalog=test-catalogs/bennu-observations&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });

  // In-page helpers, installed once. CL_MIN_FACING overrides the layer's grazing gate (a control).
  await page.evaluate((minFacing) => {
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
    const status = () => cosmo.listObservationProjections().find(p => p.recordId === 'sim-bennu-checker');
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
        // Emission cosine of the hit triangle from the acquisition camera (the drape's grazing gate).
        const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).applyQuaternion(q);
        const facing = Math.abs(-(n.x * d.x + n.y * d.y + n.z * d.z) / d.length());
        out.push([x, y, s, l, hit.object.userData.dskSurface ? 1 : 0, facing]);
      }
      return { W, H, out, gate: r.observationProjections.minAcquisitionFacing };
    };
    window.__bennuHarness = { frame, settle, bennu, waitTiles, status, view, samples };
    if (minFacing !== null) r.observationProjections.minAcquisitionFacing = minFacing;
  }, process.env.CL_MIN_FACING === undefined ? null : Number(process.env.CL_MIN_FACING));

  const save = (name, dataUrl) => writeFileSync(join(output, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
  const decode = (url) => PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));

  // ── 1. Placeholder while only the proxy is resident ──────────────────────────────────────────
  // (a) Surfaces held: the projection must report the placeholder and draw nothing.
  const proxyPhase = await page.evaluate(async (record) => {
    const r = window.renderer, cosmo = window.cosmo, h = window.__bennuHarness;
    r.timeController.pause();
    window.__cosmolabe.seek('2019-03-21T18:00:00Z');
    r.setLabelsVisible(false);
    cosmo.setLayer('trajectories', false);
    const declared = cosmo.listObservationImages();
    cosmo.showObservationImage(record.observation, record.recordId);
    cosmo.jumpTo('Bennu'); cosmo.select('Bennu'); cosmo.setFrame('body-fixed', 'Bennu');
    h.view([2.0, 0.2, 0.4]);
    const seen = new Map();
    const t0 = performance.now();
    let drawnOnProxy = 0;
    while (performance.now() - t0 < 60000 && !((seen.get('dsk-proxy/placeholder-surface') ?? 0) >= 20)) {
      await h.frame();
      const bm = h.bennu(), s = h.status();
      if (!s || s.state !== 'ready') continue;
      const key = `${s.surface}/${s.display}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (bm.visibleDskProxy && s.display === 'drawn') drawnOnProxy++;
    }
    window.__proxyPhase = { seen, drawnOnProxy };
    return { declared };
  }, record);
  console.log(`held ${held.length} surface requests during the proxy phase`);
  release();
  // (b) Released: the real surface arrives and the image is drawn on it, never on the proxy.
  const placeholder = await page.evaluate(async () => {
    const h = window.__bennuHarness, { seen } = window.__proxyPhase;
    const t0 = performance.now();
    while (performance.now() - t0 < 120000) {
      await h.frame();
      const bm = h.bennu(), s = h.status();
      if (!s || s.state !== 'ready') continue;
      const key = `${s.surface}/${s.display}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (bm.visibleDskProxy && s.display === 'drawn') window.__proxyPhase.drawnOnProxy++;
      if (s.display === 'drawn' && s.surface === 'dsk') break;
    }
    return { seen: Object.fromEntries(seen), drawnOnProxy: window.__proxyPhase.drawnOnProxy };
  });
  placeholder.declared = proxyPhase.declared;
  console.log('placeholder phase:', JSON.stringify(placeholder.seen));
  const mine = placeholder.declared.find(d => d.recordId === record.recordId);
  assert.ok(mine, 'the record declares its image');
  assert.equal(mine.provenance, 'simulated');
  assert.equal(placeholder.drawnOnProxy, 0, 'never drawn while the visual proxy is the selected surface');
  assert.ok(placeholder.seen['dsk-proxy/placeholder-surface'] >= 20, 'the proxy phase reports placeholder-surface');
  assert.ok(placeholder.seen['dsk/drawn'] > 0, 'drawn once the real surface arrives');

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
      for (const [x, y, s0, l, , facing] of shot.grid.out) {
        // Grazing receivers are gated or faded by design (minAcquisitionFacing), not registration.
        if (facing < shot.grid.gate + 0.12) continue;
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
    window.__cosmolabe.seek('2019-03-22T18:00:00Z');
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
    const own = r.observationProjections.status(id);
    const before = r.observationProjections.metrics;
    const removed = cosmo.removeObservationProjection(id);
    await h.settle(4);
    const after = r.observationProjections.metrics;
    return { later, always: { display: always.display, pinned: always.pinned, timeDisplay: always.timeDisplay }, back, removed,
      released: (before.textureBytes + before.depthBytes) - (after.textureBytes + after.depthBytes), held: own.textureBytes + own.depthBytes, gone: !r.observationProjections.status(id) };
  });
  console.log('time display:', JSON.stringify(time));
  assert.equal(time.later, 'outside-display-window');
  assert.deepEqual(time.always, { display: 'drawn', pinned: false, timeDisplay: 'always' });
  assert.equal(time.back, 'outside-display-window');
  assert.equal(time.removed, true);
  assert.ok(time.gone && time.held > 0 && time.released === time.held, 'removal releases its GPU texture and depth map');

  // ── 7. Real PolyCam acquisitions: declared, shown on load, registered against independent data ──
  const real = await page.evaluate(async () => {
    const r = window.renderer, cosmo = window.cosmo, h = window.__bennuHarness, layer = r.observationProjections;
    const declared = cosmo.listObservationImages().filter(d => d.observation === 'OCAMS PolyCam → Bennu');
    const shown = cosmo.listObservationProjections().filter(p => p.observation === 'OCAMS PolyCam → Bennu');
    const bm = h.bennu();
    const V = r.camera.position.constructor;
    // Compare at the acquisition epoch (the mosaic's photography lighting is closest there).
    window.__cosmolabe.seek('2019-03-21T19:27:34Z');
    await h.settle(5);
    const q = bm.bodyToWorldQuaternion(bm.mesh.quaternion.clone());
    const through = async (projection) => {
      const m = projection.cameraToTargetMatrix, col = i => new V(m[i], m[3 + i], m[6 + i]).applyQuaternion(q);
      const pos = new V(...projection.pose.positionKm).applyQuaternion(q).multiplyScalar(r.scaleFactor);
      r.cameraController.establishView({ position: pos, target: pos.clone().add(col(2).multiplyScalar(3.6 * r.scaleFactor)), up: col(1).negate() }, { origin: bm });
      r.camera.fov = 2 * Math.atan(projection.camera.heightPx / 2 / projection.camera.focalLengthPx[1]) * 180 / Math.PI;
      r.camera.aspect = 1; r.camera.updateProjectionMatrix();
      await h.waitTiles();
      const caster = new (r._surfaceRaycaster.constructor)();
      caster.setFromCamera({ x: 0, y: 0 }, r.camera);
      const hit = caster.intersectObjects(bm.getDskDepthMeshes(), false)[0];
      return hit ? hit.distance / r.scaleFactor : null;
    };
    const only = (id) => { for (const p of shown) layer.setVisible(p.id, p.id === id); };
    const frames = [];
    for (const p of shown) {
      const projection = layer.residency.get(p.id).projection;
      only(null);
      const rangeKm = await through(projection);
      const bare = window.__cosmolabe.capture();
      only(p.id);
      await h.settle(10);
      const status = layer.status(p.id);
      const drape = window.__cosmolabe.capture();
      // The other frames through this camera, one at a time (overlap consistency), with where each one's
      // detector covers this view (4×4-pixel cells, ray-cast against the selected surface; occlusion ignored).
      const others = {}, coverage = {};
      const canvas = r.renderer.domElement, W = canvas.width, Hh = canvas.height, cells = [];
      const caster = new (r._surfaceRaycaster.constructor)();
      const inv = q.clone().invert();
      for (let y = 0; y < Hh / 4; y++) for (let x = 0; x < W / 4; x++) {
        caster.setFromCamera({ x: ((4 * x + 2) / W) * 2 - 1, y: 1 - ((4 * y + 2) / Hh) * 2 }, r.camera);
        const hit = caster.intersectObjects(bm.getDskDepthMeshes(), false)[0];
        cells.push(hit ? hit.point.clone().sub(bm.position).applyQuaternion(inv).divideScalar(r.scaleFactor) : null);
      }
      for (const o of shown) if (o.id !== p.id) {
        only(o.id); await h.settle(10); others[o.recordId] = window.__cosmolabe.capture();
        const op = layer.residency.get(o.id).projection, m = op.cameraToTargetMatrix, [px, py, pz] = op.pose.positionKm;
        const { focalLengthPx: [fx, fy], principalPointPx: [cx, cy], widthPx, heightPx } = op.camera;
        coverage[o.recordId] = cells.map(b => {
          if (!b) return 0;
          const d = [b.x - px, b.y - py, b.z - pz];
          const X = m[0] * d[0] + m[3] * d[1] + m[6] * d[2], Y = m[1] * d[0] + m[4] * d[1] + m[7] * d[2], Z = m[2] * d[0] + m[5] * d[1] + m[8] * d[2];
          const u = cx + fx * X / Z, v = cy + fy * Y / Z;
          return Z > 0 && u >= 0 && v >= 0 && u < widthPx && v < heightPx ? 1 : 0;
        });
      }
      frames.push({ id: p.id, recordId: p.recordId, rangeKm, focalPx: projection.camera.focalLengthPx[1], widthPx: projection.camera.widthPx,
        status: { display: status.display, surface: status.surface, occlusion: status.occlusion, pinned: status.pinned }, timeDisplay: p.timeDisplay, bare, drape, others, coverage });
    }
    for (const p of shown) layer.setVisible(p.id, true);
    // A day later from the close viewpoint: `show: always` keeps them, unpinned.
    window.__cosmolabe.seek('2019-03-22T19:27:34Z');
    cosmo.viewpoint('Benben Saxum: close-up at image resolution');
    window.__cosmolabe.seek('2019-03-22T19:27:34Z');
    await h.settle(30); await h.waitTiles();
    const dayLater = layer.statuses().filter(s => shown.some(p => p.id === s.id)).map(s => ({ display: s.display, pinned: s.pinned }));
    window.__dayLater = window.__cosmolabe.capture();
    // Independent visibility and opacity through the public controls.
    cosmo.setObservationProjection(shown[0].id, { opacity: 0.5 });
    cosmo.setObservationProjection(shown[1].id, { visible: false });
    await h.settle(5);
    const controls = cosmo.listObservationProjections().filter(p => p.observation === 'OCAMS PolyCam → Bennu').map(p => ({ recordId: p.recordId, visible: p.visible, opacity: p.opacity, display: p.display }));
    cosmo.setObservationProjection(shown[0].id, { opacity: 1 });
    cosmo.setObservationProjection(shown[1].id, { visible: true });
    return { dayLater, dayLaterShot: window.__dayLater, declared, shown: shown.map(p => ({ recordId: p.recordId, timeDisplay: p.timeDisplay, provenance: p.provenance, poseSource: p.poseSource })), frames, controls };
  });

  // Normalised cross-correlation of band-passed images over integer shifts (screen px).
  const gray = (url) => { const p = decode(url); const g = new Float64Array(p.width * p.height); for (let i = 0; i < g.length; i++) g[i] = p.data[4 * i] + p.data[4 * i + 1] + p.data[4 * i + 2]; return { w: p.width, h: p.height, g }; };
  const down = (im, k) => { const w = im.w / k | 0, h = im.h / k | 0, g = new Float64Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let t = 0; for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) t += im.g[(y * k + j) * im.w + x * k + i]; g[y * w + x] = t; } return { w, h, g }; };
  const box = (im, r) => { const { w, h } = im; let a = im.g; for (const horizontal of [true, false]) { const b = new Float64Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let t = 0, n = 0; for (let d = -r; d <= r; d++) { const xx = horizontal ? x + d : x, yy = horizontal ? y : y + d; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; t += a[yy * w + xx]; n++; } b[y * w + x] = t / n; } a = b; } return { w, h, g: a }; };
  const band = (im) => { const a = box(im, 1), b = box(im, 8); return { w: im.w, h: im.h, g: a.g.map((v, i) => v - b.g[i]) }; };
  const ncc = (A, B, dx, dy, margin, mask) => { let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0; const { w, h } = A;
    for (let y = margin; y < h - margin; y++) for (let x = margin; x < w - margin; x++) { if (mask && !mask[y * w + x]) continue; const a = A.g[y * w + x], b = B.g[(y + dy) * w + x + dx]; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++; }
    return (sab - sa * sb / n) / Math.sqrt((saa - sa * sa / n) * (sbb - sb * sb / n)); };
  /** Shift of `b` relative to `a` (screen px, at 1/4 resolution, refined at 1/2 with a sub-sample peak), with peak and zero-shift correlation. */
  const offset = (aUrl, bUrl, cover) => {
    const A = gray(aUrl), B = gray(bUrl);
    // Optional: only where `b`'s detector covers the view (4-px cells), eroded past the search range.
    let m4 = null, m2 = null;
    if (cover) {
      const w4 = A.w / 4 | 0, h4 = A.h / 4 | 0;
      const eroded = box({ w: w4, h: h4, g: Float64Array.from(cover) }, 13).g.map(v => v > 0.999);
      m4 = eroded;
      m2 = new Array((A.w / 2 | 0) * (A.h / 2 | 0)).fill(false).map((_, i) => eroded[((i / (A.w / 2 | 0) | 0) >> 1) * w4 + ((i % (A.w / 2 | 0)) >> 1)]);
    }
    let best = { r: -2, dx: 0, dy: 0 };
    const a4 = band(down(A, 4)), b4 = band(down(B, 4));
    for (let dy = -12; dy <= 12; dy++) for (let dx = -12; dx <= 12; dx++) { const r = ncc(a4, b4, dx, dy, 14, m4); if (r > best.r) best = { r, dx, dy }; }
    const a2 = band(down(A, 2)), b2 = band(down(B, 2));
    let fine = { r: -2, dx: 0, dy: 0 };
    for (let dy = 2 * best.dy - 3; dy <= 2 * best.dy + 3; dy++) for (let dx = 2 * best.dx - 3; dx <= 2 * best.dx + 3; dx++) { const r = ncc(a2, b2, dx, dy, 32, m2); if (r > fine.r) fine = { r, dx, dy }; }
    // Second-best peak outside ±3 of the best: how distinct the match is.
    let second = -2;
    for (let dy = -12; dy <= 12; dy++) for (let dx = -12; dx <= 12; dx++) if (Math.max(Math.abs(dx - best.dx), Math.abs(dy - best.dy)) > 3) second = Math.max(second, ncc(a4, b4, dx, dy, 14, m4));
    // Sub-sample peak: a parabola through the neighbours along each axis (half-resolution samples).
    const vertex = (m, z, p) => { const d = m - 2 * z + p; return d < 0 ? Math.max(-0.5, Math.min(0.5, (m - p) / (2 * d))) : 0; };
    const sx = vertex(ncc(a2, b2, fine.dx - 1, fine.dy, 32, m2), fine.r, ncc(a2, b2, fine.dx + 1, fine.dy, 32, m2));
    const sy = vertex(ncc(a2, b2, fine.dx, fine.dy - 1, 32, m2), fine.r, ncc(a2, b2, fine.dx, fine.dy + 1, 32, m2));
    return { dxScreen: +((fine.dx + sx) * 2).toFixed(2), dyScreen: +((fine.dy + sy) * 2).toFixed(2), r: +fine.r.toFixed(3), secondPeak: +second.toFixed(3), zeroShiftR: +ncc(a2, b2, 0, 0, 32, m2).toFixed(3), comparedFraction: m2 ? +(m2.filter(Boolean).length / m2.length).toFixed(3) : 1 };
  };
  const realResults = real.frames.map(f => {
    const W = decode(f.drape).width;
    const imagePxPerScreenPx = f.widthPx / W, metresPerImagePx = (f.rangeKm * 1000) / f.focalPx;
    const toPhysical = (o) => ({ ...o, imagePx: [+(o.dxScreen * imagePxPerScreenPx).toFixed(1), +(o.dyScreen * imagePxPerScreenPx).toFixed(1)],
      metres: +(Math.hypot(o.dxScreen, o.dyScreen) * imagePxPerScreenPx * metresPerImagePx).toFixed(2) });
    save(`polycam-${f.recordId}-drape.png`, f.drape);
    save(`polycam-${f.recordId}-mosaic.png`, f.bare);
    return { recordId: f.recordId, status: f.status, timeDisplay: f.timeDisplay, slantRangeKm: +f.rangeKm.toFixed(4), metresPerImagePx: +metresPerImagePx.toFixed(4),
      vsMosaic: toPhysical(offset(f.drape, f.bare)),
      vsOverlapping: Object.fromEntries(Object.entries(f.others).map(([id, url]) => [id, toPhysical(offset(f.drape, url, f.coverage[id]))])) };
  });
  console.log('real acquisitions:', JSON.stringify(realResults, null, 1));
  console.log('controls:', JSON.stringify(real.controls));
  assert.equal(real.declared.length, 3, 'three real PolyCam acquisitions are declared');
  assert.ok(real.shown.every(p => p.timeDisplay === 'always' && p.provenance === 'observed' && p.poseSource === 'explicit'), 'shown on load, observed, always');
  save('polycam-day-later.png', real.dayLaterShot);
  assert.deepEqual(real.dayLater, real.shown.map(() => ({ display: 'drawn', pinned: false })), 'a day later all three are still drawn, unpinned');
  for (const f of realResults) {
    assert.deepEqual(f.status, { display: 'drawn', surface: 'dsk', occlusion: 'resident-geometry', pinned: false }, `${f.recordId}: drawn through its own camera`);
    assert.ok(f.vsMosaic.r > 0.2 && f.vsMosaic.r > f.vsMosaic.secondPeak + 0.05, `${f.recordId}: a distinct match with the independent mosaic (${JSON.stringify(f.vsMosaic)})`);
    assert.ok(f.vsMosaic.metres < 2, `${f.recordId}: within 2 m of the independently registered mosaic`);
    // Pairs whose common area holds a distinct match must agree closely; weak overlaps are reported, not asserted.
    for (const [id, o] of Object.entries(f.vsOverlapping)) if (o.r > 0.3 && o.r > o.secondPeak + 0.1) assert.ok(o.metres < 0.5, `${f.recordId} vs ${id}: overlapping acquisitions agree (${JSON.stringify(o)})`);
  }
  const byId = Object.fromEntries(real.controls.map(c => [c.recordId, c]));
  assert.equal(byId[real.shown[0].recordId].opacity, 0.5);
  assert.equal(byId[real.shown[1].recordId].display, 'hidden');
  assert.equal(byId[real.shown[2].recordId].display !== 'hidden', true);

  // ── 8. Hover outline: identifies an image without changing the composed images or admission ──
  const hover = await page.evaluate(async () => {
    const r = window.renderer, cosmo = window.cosmo, h = window.__bennuHarness, layer = r.observationProjections;
    const shown = cosmo.listObservationProjections().filter(p => p.observation === 'OCAMS PolyCam → Bennu');
    cosmo.viewpoint('Benben Saxum: three PolyCam frames');
    // Overlapping images at different opacities: the order between them is visible.
    cosmo.setObservationProjection(shown[1].id, { opacity: 0.6 });
    await h.settle(30); await h.waitTiles();
    const state = () => Object.fromEntries(layer.statuses().map(s => [s.id, s.display]));
    const before = { shot: window.__cosmolabe.capture(), state: state() };
    const hovered = [];
    for (const p of shown) {
      layer.highlighted = p.id;
      await h.settle(4);
      hovered.push({ id: p.id, shot: window.__cosmolabe.capture(), state: state() });
    }
    layer.highlighted = null;
    await h.settle(4);
    const after = { shot: window.__cosmolabe.capture(), state: state() };
    cosmo.setObservationProjection(shown[1].id, { opacity: 1 });
    return { before, hovered, after, color: layer.highlightColor.getHexString() };
  });
  {
    const A = decode(hover.before.shot), n = A.width * A.height;
    const hc = [0, 2, 4].map(i => parseInt(hover.color.slice(i, i + 2), 16));
    const changed = (B) => { const out = []; for (let i = 0; i < n; i++) if ([0, 1, 2].some(c => A.data[4 * i + c] !== B.data[4 * i + c])) out.push(i); return out; };
    const outlined = (B, i) => [0, 1, 2].every(c => Math.abs(B.data[4 * i + c] - hc[c]) <= 6);
    for (const v of hover.hovered) {
      const B = decode(v.shot), diff = changed(B);
      // Every changed pixel is the outline, or an anti-aliased pixel within 2 px of it.
      const near = (i) => { const x = i % A.width, y = i / A.width | 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const j = (y + dy) * A.width + x + dx; if (j >= 0 && j < n && outlined(B, j)) return true; } return false; };
      const stray = diff.filter(i => !near(i));
      console.log(`hover ${v.id.slice(-10)}: ${diff.length} pixels changed, ${diff.filter(i => outlined(B, i)).length} outline-coloured, ${stray.length} elsewhere`);
      save(`hover-${v.id.slice(-10)}.png`, v.shot);
      assert.ok(diff.length > 500, 'the hovered image is outlined');
      assert.equal(stray.length, 0, 'hovering changes no pixel away from the outline (order and interiors unchanged)');
      assert.deepEqual(v.state, hover.before.state, 'hovering changes no projection\'s display or admission');
    }
    assert.equal(changed(decode(hover.after.shot)).length, 0, 'unhovering restores the identical image');
    assert.deepEqual(hover.after.state, hover.before.state);
  }

  // ── 9. Time display follows each exposure, not the observation's span ─────────────────────────
  const perExposure = await page.evaluate(async () => {
    const r = window.renderer, cosmo = window.cosmo, h = window.__bennuHarness;
    const images = cosmo.listObservationImages().filter(i => i.observation === 'OCAMS PolyCam → Bennu').sort((a, b) => a.exposureEt - b.exposureEt);
    const [a, b, c] = images;
    const status = () => cosmo.listObservationProjections().find(p => p.id === b.projectionId);
    cosmo.setObservationProjection(b.projectionId, { timeDisplay: 'observation' });
    const readback = { timeDisplay: status().timeDisplay, displayWindow: status().displayWindow };
    const at = {};
    for (const [name, et] of [['first', a.exposureEt], ['gap', (a.exposureEt + b.exposureEt) / 2], ['own', b.exposureEt], ['third', c.exposureEt]]) {
      r.timeController.setTime(et);
      await h.settle(3);
      at[name] = status().display;
    }
    cosmo.setObservationProjection(b.projectionId, { timeDisplay: 'always' });
    await h.settle(3);
    return { readback, at, exposureEt: b.exposureEt, restored: status().timeDisplay };
  });
  console.log('per-exposure time display:', JSON.stringify(perExposure));
  assert.equal(perExposure.readback.timeDisplay, 'observation');
  assert.ok(Math.abs(perExposure.readback.displayWindow.startEt - (perExposure.exposureEt - 1)) < 0.01
    && Math.abs(perExposure.readback.displayWindow.endEt - (perExposure.exposureEt + 1)) < 0.01, 'the window is the exposure group\'s, not the campaign\'s');
  assert.deepEqual([perExposure.at.first, perExposure.at.gap, perExposure.at.third], Array(3).fill('outside-display-window'), 'hidden at the other exposures and in the gap');
  assert.notEqual(perExposure.at.own, 'outside-display-window', 'shown at its own exposure');
  assert.equal(perExposure.restored, 'always');

  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback|favicon/i.test(e)), [], 'no console errors');
  writeFileSync(join(output, 'results.json'), JSON.stringify({ placeholder: placeholder.seen, registration, invalidation, control, time, real: realResults, realControls: real.controls, dayLater: real.dayLater, perExposure }, null, 2));
  console.log(`\nBennu streamed-surface observation image check passed; captures in ${output}`);
} finally {
  await browser.close();
}
