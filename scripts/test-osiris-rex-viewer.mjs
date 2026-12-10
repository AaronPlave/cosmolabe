#!/usr/bin/env node
/** Browser acceptance and a short frame-cost sample for the OSIRIS-REx catalog. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const url = new URL('?catalog=test-catalogs/osiris-rex', process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5426/');
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
await page.addInitScript(() => performance.setResourceTimingBufferSize(20_000));
const errors = [];
const failedAssets = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => {
  if (response.status() >= 400 && /test-catalogs|osiris-rex|bennu|near-earth-surfaces/.test(response.url())) {
    failedAssets.push(`${response.status()} ${response.url()}`);
  }
});
const snapshot = () => page.evaluate(() => {
  const r = window.renderer;
  r.renderFrame();
  const bus = r.getBodyMesh('OSIRIS-REx');
  const panelNames = ['OSIRIS-REx +Y solar array', 'OSIRIS-REx −Y solar array'];
  return {
    tracked: window.cosmo.getTracked(),
    bus: { visible: bus.isModelVisible, attitude: bus.attitudeAvailable },
    panels: panelNames.map(name => r.getBodyMesh(name).isModelVisible),
    capsulePresent: r.getBodyMesh('Sample Return Capsule').present,
    cameraRange: Math.hypot(...window.cosmo.getCamera().position),
    et: window.cosmo.getTime(),
  };
});
const waypoint = (name) => page.evaluate(name => window.cosmo.viewpoint(name), name);
const coverageReady = () => page.waitForFunction(() => {
  const r = window.renderer;
  const et = window.cosmo.getTime();
  const selected = window.cosmo.getSelected();
  const interval = r.getObservationIntervals(et - 1, et + 1, new Set())
    .find(item => item.observation?.name === selected && item.observation.exposure);
  return interval && r.getObservationCoverageStatus(interval.observation) === 'Computed surface intersection';
}, null, { timeout: 45_000 });

try {
  const started = Date.now();
  await page.goto(url.href);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 120_000 });
  const coldReadyMs = Date.now() - started;
  await page.evaluate(() => window.cosmo.setPlaying(false));
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  const touch = await snapshot();
  assert.equal(touch.tracked, 'OSIRIS-REx');
  assert.equal(touch.capsulePresent, false);
  assert.ok(touch.cameraRange < 0.03, JSON.stringify(touch));
  assert.deepEqual(touch.bus, { visible: true, attitude: true });
  assert.deepEqual(touch.panels, [true, true]);
  assert.ok(await page.evaluate(() => ['Nightingale', 'Osprey', 'Kingfisher', 'Sandpiper'].every(name =>
    window.renderer.getBodyMesh(name)?.body.parentName === 'Bennu')));
  await page.waitForFunction(() => {
    const b = window.renderer.getBodyMesh('Bennu');
    const images = b?.dskRefinementStats?.imagery;
    return b?.hasModel && b.dskTiles?.tiles.visibleTiles.size > 0 &&
      images?.maxDisplayedLevel >= 2 && images.baseUncoveredBlocks === 0;
  }, null, { timeout: 120_000 });
  const texturedReadyMs = Date.now() - started;

  const profile = await page.evaluate(async () => {
    const r = window.renderer.getContext().webglRenderer;
    const gl = r.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const frames = [];
    let last = await new Promise(requestAnimationFrame);
    for (let i = 0; i < 40; i++) {
      const now = await new Promise(requestAnimationFrame);
      if (i >= 10) frames.push(now - last);
      last = now;
    }
    frames.sort((a, b) => a - b);
    const missionResources = new Map(performance.getEntriesByType('resource')
      .filter(entry => /\/(?:kernels\/osiris-rex|models\/osiris-rex)/.test(entry.name))
      .map(entry => [entry.name, entry.encodedBodySize]));
    const encodedProducts = [...missionResources.values()].reduce((bytes, size) => bytes + size, 0);
    return { gpu, medianFrameMs: frames[15], p95FrameMs: frames[28],
      jsHeapBytes: performance.memory?.usedJSHeapSize, calls: r.info.render.calls, triangles: r.info.render.triangles,
      geometries: r.info.memory.geometries, textures: r.info.memory.textures, encodedProducts };
  });
  if (process.env.CL_MISSION_CAPTURE) await page.screenshot({ path: process.env.CL_MISSION_CAPTURE });

  await page.getByRole('button', { name: '4 exposures', exact: true }).click();
  await page.getByRole('button', { name: 'Previous exposure', exact: true }).click();
  await coverageReady();
  assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Nightingale before contact · SamCam');
  assert.ok(await page.evaluate(() => {
    const r = window.renderer;
    const epoch = r.universe.spiceInstance.str2et('2020-10-20T21:49:48.852Z');
    const samcam = [...r.sensorFrustums.values()].find(sensor => sensor.body.name === 'OCAMS SamCam');
    return Math.abs(window.cosmo.getTime() - epoch) < 0.05 && samcam?.spiceFovFrame === "ORX_OCAMS_SAMCAM";
  }));
  await page.getByRole('button', { name: 'Next exposure', exact: true }).click();
  await coverageReady();
  assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Nightingale during sampling · SamCam');

  await page.evaluate(() => window.cosmo.setTime({ kind: 'calendar', text: '2017-03-01T00:00:00Z' }));
  const cruise = await snapshot();
  assert.deepEqual(cruise.bus, { visible: false, attitude: false });
  assert.equal(cruise.capsulePresent, false);
  assert.ok(await waypoint('Bennu rendezvous'));
  assert.equal((await snapshot()).tracked, 'Bennu');

  assert.ok(await waypoint('Capsule atmospheric entry'));
  const entry = await snapshot();
  assert.equal(entry.tracked, 'Earth');
  assert.equal(entry.capsulePresent, true);
  assert.ok(await waypoint('Capsule landing in Utah'));
  assert.equal((await snapshot()).capsulePresent, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(failedAssets, []);
  console.log(JSON.stringify({ coldReadyMs, texturedReadyMs, ...profile }, null, 2));
} finally {
  await browser.close();
}
