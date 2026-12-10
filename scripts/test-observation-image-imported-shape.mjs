#!/usr/bin/env node
/**
 * An observation image on an imported shape model in the real viewer (#150): the fixture catalog
 * `test-catalogs/observation-image-imported-shape.json` declares a simulated coded image on an
 * observation record of Phoebe (models/phoebe.cmod, drawn in the viewer's model pass with standard
 * depth after the surface pass), with an explicit body-fixed acquisition pose. Nothing is passed to the
 * viewer but the record: `window.cosmo.showObservationImage(observation, recordId)`.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/test-observation-image-imported-shape.mjs
 *   (start the viewer first: npm --workspace apps/viewer run dev; Cassini kernels from scripts/fetch-cassini-kernels.sh)
 *
 * Checks:
 *  1. listObservationImages reports the declared product: explicit acquisition, simulated provenance.
 *  2. Seen from the acquisition camera, the checkerboard lands on its own cells over the model
 *     (the model pass must not paint over the drape), with a one-cell-shift control.
 *  3. Seen obliquely, the drape is still drawn on the model and differs from the bare model.
 * Captures go to CL_CAPTURE_DIR.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-imported-shape';
mkdirSync(output, { recursive: true });
const SIZE = 512;
const record = { observation: 'Simulated camera → Phoebe', recordId: 'sim-phoebe-checker' };

const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM || undefined,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${viewer}/?catalog=test-catalogs/observation-image-imported-shape&test=1`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });
  const save = (name, dataUrl) => writeFileSync(join(output, name), Buffer.from(dataUrl.split(',')[1], 'base64'));

  const result = await page.evaluate(async (record) => {
    const r = window.renderer, cosmo = window.cosmo;
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(res => requestAnimationFrame(() => setTimeout(res, 25))); };
    r.timeController.pause();
    window.__cosmolabe.seek('2004-07-02T10:00:00Z');
    r.setLabelsVisible(false);
    const out = { declared: cosmo.listObservationImages() };
    cosmo.showObservationImage(record.observation, record.recordId);
    for (let i = 0; i < 200 && cosmo.listObservationProjections()[0]?.state !== 'ready'; i++) await new Promise(res => setTimeout(res, 50));
    const id = cosmo.listObservationProjections()[0].id;
    const p = r.observationProjections.residency.get(id).projection;
    const bm = r.bodyMeshes.get(p.pose.target);
    out.modelLayer1 = !!bm.modelContainer && (() => { let l1 = false; bm.modelContainer.traverse(o => { if (o.isMesh && o.layers.isEnabled(1) && !o.layers.isEnabled(0)) l1 = true; }); return l1; })();
    const V = r.camera.position.constructor;
    const q = bm.bodyToWorldQuaternion(bm.mesh.quaternion.clone());
    const toScene = (v) => v.clone().applyQuaternion(q);
    const m = p.cameraToTargetMatrix;
    const col = (i) => new V(m[i], m[3 + i], m[6 + i]);
    const look = async (positionKm, boresight, up, fovDeg) => {
      const pos = toScene(new V(...positionKm)).multiplyScalar(r.scaleFactor);
      const range = Math.hypot(...positionKm) * r.scaleFactor;
      r.cameraController.establishView({ position: pos, target: pos.clone().add(toScene(boresight).multiplyScalar(range)), up: toScene(up) }, { origin: bm });
      r.camera.fov = fovDeg; r.camera.aspect = 1; r.camera.updateProjectionMatrix();
      await settle();
      const shown = window.__cosmolabe.capture();
      const status = cosmo.listObservationProjections()[0];
      cosmo.setObservationProjection(id, { visible: false });
      await settle();
      const bare = window.__cosmolabe.capture();
      cosmo.setObservationProjection(id, { visible: true });
      await settle();
      return { shown, bare, status };
    };
    // 1. Through the acquisition camera.
    out.through = await look(p.pose.positionKm, col(2), col(1).negate(), 2 * Math.atan(p.camera.heightPx / 2 / p.camera.focalLengthPx[1]) * 180 / Math.PI);
    out.imagePxPerScreenPx = p.camera.focalLengthPx[1] / (0.5 * r.renderer.domElement.height / Math.tan((0.5 * r.camera.fov * Math.PI) / 180));
    out.principal = p.camera.principalPointPx;
    // 2. Oblique: 45° off the acquisition direction, same range.
    const d = Math.hypot(...p.pose.positionKm);
    const oblique = [d * Math.SQRT1_2, d * Math.SQRT1_2, 0];
    out.oblique = await look(oblique, new V(-Math.SQRT1_2, -Math.SQRT1_2, 0), new V(0, 0, 1), 40);
    out.removed = cosmo.removeObservationProjection(id);
    return out;
  }, record);

  save('phoebe-through-acquisition-camera.png', result.through.shown);
  save('phoebe-through-acquisition-camera-bare.png', result.through.bare);
  save('phoebe-oblique.png', result.oblique.shown);
  save('phoebe-oblique-bare.png', result.oblique.bare);
  console.log('declared:', JSON.stringify(result.declared));
  console.log('through:', JSON.stringify(result.through.status));
  console.log('oblique:', JSON.stringify(result.oblique.status));
  const mine = result.declared.find(d => d.recordId === record.recordId);
  assert.ok(mine, 'the record declares its image');
  assert.equal(mine.acquisition, 'explicit');
  assert.equal(mine.provenance, 'simulated');
  assert.ok(result.modelLayer1, 'Phoebe is an imported model drawn in the model pass (layer 1 only)');
  for (const v of [result.through, result.oblique]) {
    assert.equal(v.status.display, 'drawn');
    assert.equal(v.status.surface, 'mesh');
    assert.equal(v.status.provenance, 'simulated');
    assert.equal(v.status.poseSource, 'explicit');
  }

  // Registration at the acquisition viewpoint: image pixel (s, l) lands at screen
  // (W/2 + (s − cx)/k, H/2 + (l − cy)/k). The drape is opaque, so the blue channel separates the cells.
  const decode = (url) => PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  const shot = decode(result.through.shown), bare = decode(result.through.bare);
  const k = result.imagePxPerScreenPx, [cx, cy] = result.principal;
  const covered = (img, b, i) => Math.abs(img.data[i] - b.data[i]) + Math.abs(img.data[i + 1] - b.data[i + 1]) + Math.abs(img.data[i + 2] - b.data[i + 2]) > 24;
  const agreement = (shift) => {
    let agree = 0, n = 0;
    for (let y = 0; y < shot.height; y += 2) for (let x = 0; x < shot.width; x += 2) {
      const i = 4 * (y * shot.width + x);
      if (!covered(shot, bare, i)) continue; // only where the drape is drawn (the acquisition sees Phoebe's night side)
      const sx = cx + (x + 0.5 - shot.width / 2) * k + shift, sy = cy + (y + 0.5 - shot.height / 2) * k;
      if (sx < 12 || sy < 12 || sx > 500 || sy > 500) continue;
      const fx = sx % 64, fy = sy % 64;
      if (Math.min(fx, 64 - fx, fy, 64 - fy) < 4) continue;
      const on = ((((sx | 0) >> 6) + ((sy | 0) >> 6)) & 1) === 1;
      n++; if ((shot.data[i + 2] > 170) === on && (shot.data[i] > 135) === on) agree++;
    }
    return { agree: agree / n, n };
  };
  const registration = { aligned: agreement(0), oneCellControl: agreement(64) };
  console.log('checker registration on the model:', JSON.stringify(registration));
  assert.ok(registration.aligned.n > 10000 && registration.aligned.agree > 0.95, `checker lands on its cells over the model: ${JSON.stringify(registration.aligned)}`);
  assert.ok(registration.oneCellControl.agree < 0.2, 'the comparison detects a one-cell shift');

  // Coverage through the acquisition camera: the drape fills the model's silhouette (no model-pass overdraw).
  let throughDraped = 0;
  for (let i = 0; i < shot.data.length; i += 4) if (covered(shot, bare, i)) throughDraped++;
  // Oblique: the drape is still drawn on the model, over the half the acquisition saw.
  const oShot = decode(result.oblique.shown), oBare = decode(result.oblique.bare);
  let draped = 0;
  for (let i = 0; i < oShot.data.length; i += 4) if (covered(oShot, oBare, i)) draped++;
  const model = throughDraped;
  console.log(`draped pixels: through ${throughDraped}, oblique ${draped}`);
  assert.ok(throughDraped > 0.25 * shot.width * shot.height, 'the drape covers the model seen from the acquisition camera');
  assert.ok(draped > 0.05 * oShot.width * oShot.height, 'the drape is drawn on the model from an oblique view');
  assert.equal(result.removed, true);
  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback|favicon/i.test(e)), [], 'no console errors');
  writeFileSync(join(output, 'results.json'), JSON.stringify({ declared: mine, through: result.through.status, oblique: result.oblique.status, registration, oblique_coverage: { model, draped } }, null, 2));
  console.log(`\nimported-shape observation image check passed; captures in ${output}`);
} finally {
  await browser.close();
}
