#!/usr/bin/env node
/**
 * A real recorded frame in the real viewer (#150): Cassini ISS NAC
 * N1467453843_2 draped on Titan through the observation (#28) record
 * `ISS_000TI_SPOLEB001_PRIME (ISS NAC → Titan)` / `co-iss-n1467453843`, from
 * the `image` block that record declares in the catalog, via ViewerControl
 * (`window.cosmo.showObservationImage`) — the path the data-driven palette action takes.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/test-observation-image-viewer.mjs
 *   (start the viewer first: npm --workspace apps/viewer run dev; Cassini kernels from scripts/fetch-cassini-kernels.sh)
 *
 * Checks:
 *  1. Seen from the acquisition camera itself (the frozen pose and the IK camera), the draped image must
 *     reproduce the recorded frame pixel for pixel: the drawn view is resampled to detector pixels and its
 *     best-matching shift against the recorded frame is measured (sub-pixel, by cross-correlation).
 *  2. The control API reports the record's identity and why the image is or is not drawn; show/hide/remove
 *     behave; the display window follows the record's span.
 *  3. Context captures from the catalog viewpoint, written to CL_CAPTURE_DIR.
 * CL_PROJECTION_GPU=hardware runs on the machine's GPU and reports frame time.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-viewer';
mkdirSync(output, { recursive: true });
const hardware = process.env.CL_PROJECTION_GPU === 'hardware';
const SIZE = 512; // capture viewport; the 1024² detector is compared at half resolution
// The exposure record whose catalog `image` block declares the frame: nothing else is passed to the viewer.
const record = { observation: 'ISS_000TI_SPOLEB001_PRIME (ISS NAC → Titan)', recordId: 'co-iss-n1467453843', productId: 'N1467453843_2', exposureMidUtc: '2004-07-02T09:39:24.630Z' };
const recorded = PNG.sync.read(readFileSync(new URL('../apps/viewer/test-catalogs/observations/N1467453843_2.png', import.meta.url)));

const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM || undefined, headless: !hardware,
  args: hardware ? ['--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${viewer}/?catalog=test-catalogs/cassini-observations&test=1`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });
  const save = (name, dataUrl) => writeFileSync(join(output, name), Buffer.from(dataUrl.split(',')[1], 'base64'));

  // ── Project the record's declared image through the control API, as the palette action does ──
  const projected = await page.evaluate(async (record) => {
    const r = window.renderer;
    r.timeController.pause();
    window.__cosmolabe.seek(record.exposureMidUtc);
    const declared = window.cosmo.listObservationImages();
    const status = window.cosmo.showObservationImage(record.observation, record.recordId);
    for (let i = 0; i < 200 && window.cosmo.listObservationProjections()[0]?.state !== 'ready'; i++) await new Promise(res => setTimeout(res, 50));
    return { declared, status, list: window.cosmo.listObservationProjections() };
  }, record);
  console.log('declared:', JSON.stringify(projected.declared));
  assert.deepEqual(projected.declared.map(d => [d.observation, d.recordId, d.acquisition, d.provenance, d.projected]),
    [[record.observation, record.recordId, 'spice', 'observed', false]]);
  console.log('projected:', JSON.stringify(projected.list[0]));
  assert.equal(projected.list.length, 1);
  assert.equal(projected.list[0].observation, record.observation);
  assert.equal(projected.list[0].recordId, record.recordId);
  assert.equal(projected.list[0].productId, record.productId);
  assert.equal(projected.list[0].provenance, 'observed');
  assert.equal(projected.list[0].state, 'ready');

  // ── 1. Look through the acquisition camera: the drape must reproduce the frame ──
  const through = await page.evaluate(async ({ id, size }) => {
    const r = window.renderer;
    const layer = r.observationProjections;
    const p = layer.residency.get(id).projection;
    const bm = r.bodyMeshes.get(p.pose.target);
    const THREE = r.camera.position.constructor; // Vector3
    const q = bm.bodyToWorldQuaternion(bm.mesh.quaternion.clone());
    const m = p.cameraToTargetMatrix;
    const col = (i) => new THREE(m[i], m[3 + i], m[6 + i]);
    const toScene = (v) => v.clone().applyQuaternion(q);
    const pos = toScene(new THREE(...p.pose.positionKm)).multiplyScalar(r.scaleFactor);
    const boresight = toScene(col(2));
    const up = toScene(col(1)).negate(); // detector lines increase downward
    const range = Math.hypot(...p.pose.positionKm) * r.scaleFactor;
    r.cameraController.establishView({ position: pos, target: pos.clone().add(boresight.multiplyScalar(range)), up }, { origin: bm });
    // Vertical field of the detector: 2·atan(H/2 / f).
    r.camera.fov = 2 * Math.atan(p.camera.heightPx / 2 / p.camera.focalLengthPx[1]) * 180 / Math.PI;
    r.camera.aspect = 1;
    r.camera.updateProjectionMatrix();
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(res => requestAnimationFrame(() => setTimeout(res, 25))); };
    await settle();
    const frames = [];
    for (let i = 0; i < 3; i++) frames.push(window.__cosmolabe.capture());
    const status = window.cosmo.listObservationProjections()[0];
    const metrics = { ...layer.metrics };
    // The same view without the image: where the two differ is where the drape is drawn.
    window.cosmo.setObservationProjection(id, { visible: false });
    await settle();
    const bare = window.__cosmolabe.capture();
    window.cosmo.setObservationProjection(id, { visible: true });
    return { png: frames.at(-1), bare, status, metrics, fov: r.camera.fov, size };
  }, { id: projected.list[0].id, size: SIZE });
  save('through-acquisition-camera.png', through.png);
  console.log('through the acquisition camera:', JSON.stringify(through.status), JSON.stringify(through.metrics));
  assert.equal(through.status.display, 'drawn');
  assert.equal(through.status.surface, 'globe');

  // Resample the recorded frame to the capture (2×2 mean) and find the best sub-pixel shift.
  const shot = PNG.sync.read(Buffer.from(through.png.split(',')[1], 'base64'));
  const bare = PNG.sync.read(Buffer.from(through.bare.split(',')[1], 'base64'));
  const W = shot.width, H = shot.height;
  const drawn = new Float64Array(W * H), truth = new Float64Array(W * H);
  const k = recorded.width / W;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = 4 * (y * W + x);
    drawn[y * W + x] = (shot.data[i] + shot.data[i + 1] + shot.data[i + 2]) / 3;
    let t = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) t += recorded.data[4 * ((y * k + dy) * recorded.width + x * k + dx)];
    truth[y * W + x] = t / (k * k);
  }
  // Compare only where the drape is drawn, kept MARGIN capture px clear of its edge: the recorded frame
  // also shows Titan's haze ~190 km beyond the solid-surface limb (see image-projection-cassini-pixels
  // test), which by construction has no surface to land on.
  const MARGIN = 12;
  const covered = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const d = Math.abs(shot.data[4 * i] - bare.data[4 * i]) + Math.abs(shot.data[4 * i + 1] - bare.data[4 * i + 1]) + Math.abs(shot.data[4 * i + 2] - bare.data[4 * i + 2]);
    covered[i] = d > 6 ? 1 : 0;
  }
  const mask = new Uint8Array(W * H);
  for (let y = MARGIN; y < H - MARGIN; y++) for (let x = MARGIN; x < W - MARGIN; x++) {
    let ok = 1;
    for (let d = -MARGIN; d <= MARGIN && ok; d += 3) ok = covered[(y + d) * W + x] & covered[y * W + x + d] & covered[(y + d) * W + x + d] & covered[(y + d) * W + x - d];
    mask[y * W + x] = ok;
  }
  const maskedFraction = mask.reduce((t, v) => t + v, 0) / (W * H);
  console.log(`compared pixels: ${(100 * maskedFraction).toFixed(1)}% of the view`);
  assert.ok(maskedFraction > 0.4, 'most of the view is draped surface');
  // Normalized cross-correlation over the masked pixels, shifts of ±6 capture px.
  const ncc = (sx, sy) => {
    let a = 0, b = 0, ab = 0, aa = 0, bb = 0, n = 0;
    for (let y = 16; y < H - 16; y++) for (let x = 16; x < W - 16; x++) {
      if (!mask[y * W + x]) continue;
      const u = drawn[y * W + x], v = truth[(y + sy) * W + x + sx];
      a += u; b += v; ab += u * v; aa += u * u; bb += v * v; n++;
    }
    const cov = ab / n - (a / n) * (b / n);
    return cov / Math.sqrt((aa / n - (a / n) ** 2) * (bb / n - (b / n) ** 2));
  };
  let best = { sx: 0, sy: 0, r: -2 };
  for (let sy = -6; sy <= 6; sy++) for (let sx = -6; sx <= 6; sx++) { const r = ncc(sx, sy); if (r > best.r) best = { sx, sy, r }; }
  // Sub-pixel: parabola through the neighbours on each axis.
  const peak = (m, c, p) => (m - p) / (2 * (m - 2 * c + p));
  assert.ok(Math.abs(best.sx) < 6 && Math.abs(best.sy) < 6, `correlation peak inside the search window: ${JSON.stringify(best)}`);
  const subX = best.sx + peak(ncc(best.sx - 1, best.sy), best.r, ncc(best.sx + 1, best.sy));
  const subY = best.sy + peak(ncc(best.sx, best.sy - 1), best.r, ncc(best.sx, best.sy + 1));
  const detectorShift = { sample: subX * k, line: subY * k, correlation: best.r };
  console.log('drawn vs recorded frame:', JSON.stringify(detectorShift), 'detector px');
  // Control: the same comparison against the frame turned 180° (the IK orientation error the pose would hide).
  let flipped = 0, a = 0, b = 0, ab = 0, aa = 0, bb = 0, n = 0;
  for (let y = 16; y < H - 16; y++) for (let x = 16; x < W - 16; x++) {
    if (!mask[y * W + x]) continue;
    const u = drawn[y * W + x], v = truth[(H - 1 - y) * W + (W - 1 - x)];
    a += u; b += v; ab += u * v; aa += u * u; bb += v * v; n++;
  }
  flipped = (ab / n - (a / n) * (b / n)) / Math.sqrt((aa / n - (a / n) ** 2) * (bb / n - (b / n) ** 2));
  console.log('control, frame turned 180°: correlation', flipped.toFixed(3));
  assert.ok(best.r > 0.98, `drawn view reproduces the recorded frame (r = ${best.r})`);
  assert.ok(Math.hypot(detectorShift.sample, detectorShift.line) < 2, `registration within 2 detector px: ${JSON.stringify(detectorShift)}`);
  assert.ok(flipped < best.r - 0.2, 'the comparison distinguishes a turned frame');

  // ── 2. Context and control: catalog viewpoint, hide/show, display window, removal ──
  const context = await page.evaluate(async (record) => {
    const cosmo = window.cosmo, id = cosmo.listObservationProjections()[0].id;
    const out = {};
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(res => requestAnimationFrame(() => setTimeout(res, 25))); };
    // Context: Titan's whole disk from behind the acquisition camera, labels off, so the footprint is
    // seen in place on the globe at the exposure time.
    const r = window.renderer;
    r.timeController.pause();
    window.__cosmolabe.seek(record.exposureMidUtc);
    r.setLabelsVisible(false);
    const p = r.observationProjections.residency.get(id).projection;
    const bm = r.bodyMeshes.get(p.pose.target);
    const V = r.camera.position.constructor;
    const q = bm.bodyToWorldQuaternion(bm.mesh.quaternion.clone());
    const toScene = (v) => v.clone().applyQuaternion(q);
    const m = p.cameraToTargetMatrix;
    const dir = toScene(new V(...p.pose.positionKm)).normalize();
    const radius = bm.displayRadius;
    const center = bm.mesh.getWorldPosition(new V());
    r.cameraController.establishView({ position: center.clone().add(dir.multiplyScalar(4 * radius * r.scaleFactor)), target: center, up: toScene(new V(m[1], m[4], m[7])).negate() }, { origin: bm });
    r.camera.fov = 40; r.camera.updateProjectionMatrix();
    await settle();
    out.withImage = window.__cosmolabe.capture();
    out.atViewpoint = cosmo.listObservationProjections()[0];
    cosmo.setObservationProjection(id, { visible: false });
    await settle();
    out.without = window.__cosmolabe.capture();
    out.hidden = cosmo.listObservationProjections()[0].display;
    cosmo.setObservationProjection(id, { opacity: 0.6 });
    // Show means show: the palette/agent path re-shows a hidden image and keeps its opacity.
    cosmo.showObservationImage(record.observation, record.recordId);
    window.__cosmolabe.capture();
    const again = cosmo.listObservationProjections()[0];
    out.shownAgain = { display: again.display, visible: again.visible, opacity: again.opacity, timeDisplay: again.timeDisplay };
    // A day later: outside the observation's span, so not shown (and not held for display).
    window.__cosmolabe.seek('2004-07-03T09:39:24Z');
    window.__cosmolabe.capture();
    out.dayLater = cosmo.listObservationProjections()[0].display;
    // Retained for comparison without moving the clock back; pinning is untouched.
    cosmo.setObservationProjection(id, { timeDisplay: 'always' });
    await settle();
    const kept = cosmo.listObservationProjections()[0];
    out.always = { display: kept.display, timeDisplay: kept.timeDisplay, displayWindow: kept.displayWindow, pinned: kept.pinned, state: kept.state };
    cosmo.setObservationProjection(id, { timeDisplay: 'observation' });
    window.__cosmolabe.capture();
    const back = cosmo.listObservationProjections()[0];
    out.followAgain = { display: back.display, timeDisplay: back.timeDisplay };
    window.__cosmolabe.seek(record.exposureMidUtc);
    out.removed = cosmo.removeObservationProjection(id);
    out.after = cosmo.listObservationProjections().length;
    out.metrics = window.renderer.observationProjections.metrics;
    return out;
  }, record);
  save('titan-context-with-image.png', context.withImage);
  save('titan-context-without-image.png', context.without);
  console.log('in context:', JSON.stringify(context.atViewpoint));
  assert.equal(context.hidden, 'hidden');
  assert.deepEqual(context.shownAgain, { display: 'drawn', visible: true, opacity: 0.6, timeDisplay: 'observation' });
  assert.equal(context.dayLater, 'outside-display-window');
  console.log('retained a day later:', JSON.stringify(context.always), JSON.stringify(context.followAgain));
  // Not 'outside-display-window': it is evaluated for drawing (whether it lands on screen depends on the view).
  assert.notEqual(context.always.display, 'outside-display-window');
  assert.equal(context.always.state, 'ready');
  assert.equal(context.always.pinned, false);
  assert.deepEqual([context.always.timeDisplay, context.always.displayWindow], ['always', { startEt: null, endEt: null }]);
  assert.deepEqual(context.followAgain, { display: 'outside-display-window', timeDisplay: 'observation' });
  assert.equal(context.removed, true);
  assert.equal(context.after, 0);
  assert.equal(context.metrics.textureBytes + context.metrics.depthBytes + context.metrics.residentImageBytes, 0);
  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback|favicon/i.test(e)), [], 'no console errors');
  writeFileSync(join(output, 'results.json'), JSON.stringify({ projected: projected.list[0], through: { status: through.status, metrics: through.metrics }, detectorShift, flippedCorrelation: flipped, context: { atViewpoint: context.atViewpoint, hidden: context.hidden, shownAgain: context.shownAgain, dayLater: context.dayLater, always: context.always, followAgain: context.followAgain } }, null, 2));
  console.log(`\nobservation image viewer check passed; captures in ${output}`);
} finally {
  await browser.close();
}
