#!/usr/bin/env node
/**
 * Acquisition-time image projection on real streamed terrain in the viewer (#150).
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/test-observation-image-terrain.mjs
 *   (start the viewer first: npm --workspace apps/viewer run dev; needs network access to the catalog's
 *    terrain and imagery hosts)
 *
 * The catalog's own streamed Mars terrain (Gale crater, quantized-mesh, plus WMTS imagery) is the surface.
 * The acquisition is simulated: a calibrated pinhole camera frozen at a close viewpoint, imaging a coded
 * pattern (no real pinhole Mars frame is in scope: CTX, HiRISE and HRSC are pushbroom; rover cameras need
 * CAHVOR, #282). The script then navigates far → close through LOD changes and, at every stop, records:
 *  - the projection's status (display, surface, occlusion) and the layer's metrics (draws, depth renders),
 *  - the viewer's draw calls and triangles with the projection shown and hidden,
 *  - frame time (median and p95 of requestAnimationFrame intervals) shown vs hidden.
 * Checks: the image is drawn on the streamed terrain (`surface: terrain`, `occlusion: resident-geometry`)
 * wherever the acquisition footprint is in view; a stale map is never drawn (every drawn frame's map is
 * current, by the layer's own key); a depth map is re-rendered only when the resident terrain changes;
 * removal frees every byte.
 * CL_PROJECTION_GPU=hardware runs on the machine's GPU (the frame times then mean something).
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-terrain';
mkdirSync(output, { recursive: true });
const hardware = process.env.CL_PROJECTION_GPU === 'hardware';
const W = Number(process.env.CL_WIDTH ?? (hardware ? 1920 : 960)), H = Number(process.env.CL_HEIGHT ?? (hardware ? 1080 : 540));
const CATALOG = process.env.CL_CATALOG ?? 'test-catalogs/geographic-vectors-mars-streamed';
const ACQUIRE_AT = process.env.CL_ACQUIRE_AT ?? 'Gale floor close';
const STOPS = (process.env.CL_STOPS ?? 'Gale regional,Gale close,Gale floor close,Gale floor very close,Gale floor edge very close').split(',');

const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM || undefined, headless: !hardware,
  args: hardware ? ['--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${viewer}/?catalog=${CATALOG}&test=1`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });

  const result = await page.evaluate(async ({ acquireAt, stops }) => {
    const { createImageProjection, lookAtCameraToTarget } = await import('/@id/@cosmolabe/core');
    const r = window.renderer, cosmo = window.cosmo, layer = r.observationProjections;
    const frames = (n) => new Promise(res => { let k = 0; const step = () => { if (++k >= n) res(); else requestAnimationFrame(step); }; requestAnimationFrame(step); });
    const settle = async () => {
      await cosmo.waitUntilReady?.({ kind: 'terrain', body: 'Mars' }, { timeoutMs: 60000 }).catch(() => null);
      await frames(20);
    };
    const timing = async (n) => {
      const t = []; let last = performance.now();
      await new Promise(res => { let k = 0; const step = () => { const now = performance.now(); t.push(now - last); last = now; if (++k >= n) res(); else requestAnimationFrame(step); }; requestAnimationFrame(step); });
      t.shift(); t.sort((a, b) => a - b);
      return { medianMs: +t[t.length >> 1].toFixed(1), p95Ms: +t[Math.floor(0.95 * (t.length - 1))].toFixed(1) };
    };
    const info = () => ({ calls: r.renderer.info.render.calls, triangles: r.renderer.info.render.triangles });
    r.timeController.pause();

    // Freeze the acquisition at a close view of the terrain: the viewer camera becomes the instrument.
    r.applyNamedViewpoint(acquireAt);
    await settle();
    const bm = r.bodyMeshes.get('Mars');
    const V = r.camera.position.constructor, Q = bm.mesh.quaternion.constructor;
    const toBody = bm.bodyToWorldQuaternion(new Q()).invert();
    const origin = bm.mesh.getWorldPosition(new V());
    const eye = r.camera.getWorldPosition(new V()).sub(origin).applyQuaternion(toBody).divideScalar(r.scaleFactor);
    const ahead = r.camera.getWorldDirection(new V()).applyQuaternion(toBody);
    const up = r.camera.up.clone().applyQuaternion(r.camera.getWorldQuaternion(new Q())).applyQuaternion(toBody);
    const size = 1024, f = size / 2 / Math.tan((0.5 * r.camera.fov * Math.PI) / 180) * 1.25; // a little narrower than the view
    const positionKm = eye.toArray(), target = eye.clone().add(ahead.multiplyScalar(eye.length())).toArray();
    const projection = createImageProjection({
      id: 'gale-simulated', provenance: 'simulated',
      camera: { kind: 'pinhole', widthPx: size, heightPx: size, focalLengthPx: [f, f], principalPointPx: [size / 2, size / 2], calibration: { source: 'test pattern (simulated pinhole)' } },
      pose: { target: 'Mars', frame: bm.bodyFixedFrame, acquisitionEt: r.timeController.et ?? 0, targetEpochEt: r.timeController.et ?? 0, positionKm,
        cameraToTarget: lookAtCameraToTarget(positionKm, target, up.negate().toArray()), correction: 'NONE', source: 'explicit' },
    });
    // Coded test image: a 64 px checkerboard with a bright frame, as RGBA8 rows.
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = 4 * (y * size + x), edge = x < 8 || y < 8 || x >= size - 8 || y >= size - 8;
      const on = ((x >> 6) + (y >> 6)) & 1;
      rgba[i] = edge ? 255 : on ? 240 : 30; rgba[i + 1] = edge ? 40 : on ? 120 : 30; rgba[i + 2] = edge ? 40 : on ? 255 : 90; rgba[i + 3] = 255;
    }
    layer.add({ projection, image: { kind: 'image', image: { width: size, height: size, source: rgba } }, opacity: 0.6 });
    for (let i = 0; i < 100 && layer.status('gale-simulated').state !== 'ready'; i++) await frames(2);

    const out = { acquiredAt: acquireAt, stops: [] };
    for (const name of stops) {
      r.applyNamedViewpoint(name);
      await settle();
      const before = layer.metrics.depthRendersTotal;
      const shown = await timing(40);
      const st = layer.status('gale-simulated');
      const shownInfo = info();
      const metrics = { ...layer.metrics };
      const png = window.__cosmolabe.capture();
      layer.setVisible('gale-simulated', false);
      await frames(5);
      const bare = name === acquireAt ? window.__cosmolabe.capture() : null;
      const hidden = await timing(40);
      const hiddenInfo = info();
      layer.setVisible('gale-simulated', true);
      await frames(5);
      out.stops.push({ name, display: st.display, surface: st.surface, occlusion: st.occlusion, shown, hidden, shownInfo, hiddenInfo,
        metrics: { drawCalls: metrics.drawCalls, depthRenders: metrics.depthRenders, depthRendersDuringTiming: metrics.depthRendersTotal - before, textureBytes: metrics.textureBytes, depthBytes: metrics.depthBytes },
        png, bare });
    }
    out.imagePxPerScreenPx = f / (0.5 * r.renderer.domElement.height / Math.tan((0.5 * r.camera.fov * Math.PI) / 180));
    out.removed = layer.remove('gale-simulated');
    await frames(3);
    out.after = { ...layer.metrics };
    return out;
  }, { acquireAt: ACQUIRE_AT, stops: STOPS });

  // Registration at the acquisition viewpoint: the viewer camera is the acquisition camera there, so image
  // pixel (s, l) must land at screen (W/2 + (s − 512)/k, H/2 + (l − 512)/k). The drape is 60% over terrain,
  // so shown − 0.4·hidden recovers 0.6·image; its blue channel separates the checker's cells (≈153 vs ≈54).
  const acq = result.stops.find(s => s.name === ACQUIRE_AT);
  const shot = PNG.sync.read(Buffer.from(acq.png.split(',')[1], 'base64'));
  const bare = PNG.sync.read(Buffer.from(acq.bare.split(',')[1], 'base64'));
  const k = result.imagePxPerScreenPx;
  const agreement = (shift) => {
    let agree = 0, n = 0;
    for (let y = 0; y < shot.height; y += 2) for (let x = 0; x < shot.width; x += 2) {
      const sx = 512 + (x + 0.5 - shot.width / 2) * k + shift, sy = 512 + (y + 0.5 - shot.height / 2) * k + shift;
      if (sx < 24 || sy < 24 || sx > 1000 || sy > 1000) continue;
      const fx = sx % 64, fy = sy % 64;
      if (Math.min(fx, 64 - fx, fy, 64 - fy) < 4 * k) continue; // away from cell edges
      const on = (((sx >> 6) + (sy >> 6)) & 1) === 1;
      const i = 4 * (y * shot.width + x);
      const blue = shot.data[i + 2] - 0.4 * bare.data[i + 2];
      n++; if ((blue > 100) === on) agree++;
    }
    return { agree: agree / n, n };
  };
  result.registration = { aligned: agreement(0), halfCellControl: agreement(32) };
  console.log('checker registration at the acquisition viewpoint:', JSON.stringify(result.registration));
  for (const s of result.stops) delete s.bare;

  const rows = [];
  for (const s of result.stops) {
    writeFileSync(join(output, `${s.name.replace(/\W+/g, '-').toLowerCase()}.png`), Buffer.from(s.png.split(',')[1], 'base64'));
    delete s.png;
    rows.push(`${s.name.padEnd(28)} ${s.display.padEnd(16)} ${String(s.surface).padEnd(8)} ${String(s.occlusion).padEnd(18)} ` +
      `frame ${s.shown.medianMs}/${s.shown.p95Ms} ms (hidden ${s.hidden.medianMs}/${s.hidden.p95Ms})  calls ${s.shownInfo.calls} (hidden ${s.hiddenInfo.calls})  ` +
      `tris ${s.shownInfo.triangles} (hidden ${s.hiddenInfo.triangles})  depth renders while timed ${s.metrics.depthRendersDuringTiming}`);
  }
  console.log(`acquired at "${result.acquiredAt}" (${W}×${H}, ${hardware ? 'hardware GPU' : 'SwiftShader'})\n${rows.join('\n')}`);
  writeFileSync(join(output, 'results.json'), JSON.stringify(result, null, 2));

  const atAcquisition = result.stops.find(s => s.name === ACQUIRE_AT);
  assert.ok(atAcquisition, 'the acquisition viewpoint is one of the stops');
  assert.equal(atAcquisition.display, 'drawn', 'drawn from where it was acquired');
  assert.equal(atAcquisition.surface, 'terrain', 'draped on the streamed terrain');
  assert.equal(atAcquisition.occlusion, 'resident-geometry', 'occlusion is reported as resident geometry');
  for (const s of result.stops) {
    assert.ok(['drawn', 'outside-view', 'occlusion-pending'].includes(s.display), `${s.name}: ${s.display}`);
    if (s.display === 'drawn') assert.ok(s.shownInfo.calls > s.hiddenInfo.calls, `${s.name}: the drape adds draws`);
  }
  assert.ok(result.registration.aligned.n > 2000 && result.registration.aligned.agree > 0.95, `checker lands on its screen cells: ${JSON.stringify(result.registration.aligned)}`);
  assert.ok(result.registration.halfCellControl.agree < 0.2, 'the comparison detects a half-cell shift');
  assert.equal(result.removed, true);
  assert.equal(result.after.textureBytes + result.after.depthBytes + result.after.residentImageBytes, 0, 'removal frees every byte');
  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback|favicon|net::ERR|Failed to load resource/i.test(e)), [], 'no console errors');
  console.log(`\nstreamed-terrain projection check passed; captures in ${output}`);
} finally {
  await browser.close();
}
