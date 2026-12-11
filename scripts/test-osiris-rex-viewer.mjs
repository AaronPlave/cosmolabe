#!/usr/bin/env node
/** Browser acceptance and a short frame-cost sample for the OSIRIS-REx catalog. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const url = new URL('?catalog=test-catalogs/osiris-rex&profileLoad=1', process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5426/');
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
await page.addInitScript(() => performance.setResourceTimingBufferSize(20_000));
const errors = [];
const failedAssets = [];
const arcCaches = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => {
  const match = /Arc cache built for (.+) arc\d+: (\d+) pts in (\d+)ms/.exec(message.text());
  if (match) arcCaches.push({ body: match[1], points: Number(match[2]), ms: Number(match[3]) });
});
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
    samplerVisible: !!bus.modelContainer.children.find(entry =>
      entry.visible && entry.getObjectByName('TAGSAM_collector_head')),
    panels: panelNames.map(name => r.getBodyMesh(name).isModelVisible),
    panelAttitudes: panelNames.map(name => {
      const panel = r.getBodyMesh(name);
      return panel.present && panel.attitudeAvailable ? panel.modelContainer.quaternion.toArray() : null;
    }),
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
const switchCatalog = async name => {
  const start = Date.now();
  await page.evaluate(name => {
    const url = new URL(location.href);
    url.searchParams.set('catalog', `test-catalogs/${name}`);
    history.pushState(null, '', url);
    dispatchEvent(new PopStateEvent('popstate'));
  }, name);
  await page.waitForFunction(name => window.cosmo.getScene()?.ready && window.renderer?.getBodyMesh('Bennu') &&
    !!window.renderer.getBodyMesh('OSIRIS-REx') === (name === 'osiris-rex'), name, { timeout: 120_000 });
  return Date.now() - start;
};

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
  assert.equal(touch.samplerVisible, true);
  assert.deepEqual(touch.panels, [true, true]);
  assert.ok(await page.evaluate(() => ['PolyCam', 'MapCam', 'SamCam'].every(name =>
    !window.renderer.shouldShowTrajectory(window.renderer.getBodyMesh(`OCAMS ${name}`).body))));
  assert.ok(await page.evaluate(() => ['Nightingale', 'Osprey', 'Kingfisher', 'Sandpiper'].every(name =>
    window.renderer.getBodyMesh(name)?.body.parentName === 'Bennu')));
  await page.waitForFunction(() => {
    const b = window.renderer.getBodyMesh('Bennu');
    const images = b?.dskRefinementStats?.imagery;
    return b?.hasModel && b.dskTiles?.tiles.visibleTiles.size > 0 &&
      images?.maxDisplayedLevel >= 2 && images.baseUncoveredBlocks === 0;
  }, null, { timeout: 120_000 });
  const texturedReadyMs = Date.now() - started;
  const trajectoryCacheMs = arcCaches.reduce((ms, entry) => ms + entry.ms, 0);
  const terrain = await page.evaluate(() => {
    const r = window.renderer;
    const b = r.getBodyMesh('Bennu');
    const et = window.cosmo.getTime();
    const { position } = r.universe.spiceInstance.spkpos('-64', et, 'IAU_BENNU', 'NONE', '2101955');
    const local = b.position.clone().fromArray(position);
    const world = local.applyQuaternion(b.bodyToWorldQuaternion(b.quaternion.clone()));
    const origin = b.position.clone().addScaledVector(world, r.scaleFactor);
    const Raycaster = r._surfaceRaycaster.constructor;
    const ray = new Raycaster(origin, world.negate().normalize());
    const hit = ray.intersectObjects(b.getDskDepthMeshes(), false)[0];
    const errorsMeters = b.dskTiles.committed.map(tile => tile.geometricError);
    return { distanceMeters: hit ? hit.distance * 1000 / r.scaleFactor : null, errorsMeters,
      visibleTiles: b.dskRefinementStats?.visibleTiles, source: b.dskRefinementStats?.sourceVersion };
  });
  assert.equal(terrain.source, 'OLA v21 PTM');
  assert.ok(terrain.distanceMeters > 0 && terrain.distanceMeters < 6, JSON.stringify(terrain));

  await page.requestGC();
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
    const resources = performance.getEntriesByType('resource');
    const missionResources = new Map(resources
      .filter(entry => /\/(?:kernels\/osiris-rex|models\/osiris-rex)/.test(entry.name))
      .map(entry => [entry.name, entry.encodedBodySize]));
    const transferWindow = pattern => {
      const entries = resources.filter(entry => pattern.test(entry.name));
      return entries.length ? Math.max(...entries.map(entry => entry.responseEnd)) -
        Math.min(...entries.map(entry => entry.startTime)) : null;
    };
    const assetTransfersMs = {
      spacecraftModels: transferWindow(/\/models\/osiris-rex\//),
      bennuAnalyticalDsk: transferWindow(/\/bennu_g_03250mm.*\.bds\.gz$/),
      bennuTiles: transferWindow(/\/(?:bennu-surface-v21|irregular-surface\/bennu)\//),
    };
    const encodedProducts = [...missionResources.values()].reduce((bytes, size) => bytes + size, 0);
    const loadPhases = {};
    for (const entry of performance.getEntriesByType('measure').filter(e => e.name.startsWith('Scene load: '))) {
      const key = entry.name.slice('Scene load: '.length);
      loadPhases[key] = (loadPhases[key] ?? 0) + entry.duration;
    }
    return { gpu, loadPhases, assetTransfersMs, medianFrameMs: frames[15], p95FrameMs: frames[28],
      jsHeapBytes: performance.memory?.usedJSHeapSize, calls: r.info.render.calls, triangles: r.info.render.triangles,
      geometries: r.info.memory.geometries, textures: r.info.memory.textures, encodedProducts };
  });
  if (process.env.CL_MISSION_CAPTURE) await page.screenshot({ path: process.env.CL_MISSION_CAPTURE });

  await page.getByRole('button', { name: '4 exposures', exact: true }).click();
  await page.getByRole('button', { name: 'Previous exposure', exact: true }).click();
  await coverageReady();
  assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Nightingale before contact · SamCam');
  const beforeImage = page.getByRole('img', { name: 'Nightingale before contact · SamCam' });
  await beforeImage.waitFor();
  assert.ok(await beforeImage.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  const instrument = await page.evaluate(() => {
    const r = window.renderer;
    r.setInstrumentView('OCAMS SamCam');
    r.renderFrame();
    const camera = r.instrumentView.camera.position;
    const sensor = r.getBodyMesh('OCAMS SamCam').position;
    const bus = r.getBodyMesh('OSIRIS-REx').position;
    const answer = { differenceM: sensor.distanceTo(camera) * 1000 / r.scaleFactor,
      fromBusM: bus.distanceTo(camera) * 1000 / r.scaleFactor, pointing: r.instrumentView.pointing };
    r.setInstrumentView(null);
    return answer;
  });
  assert.ok(instrument.differenceM < 0.001 && instrument.fromBusM > 0.1 && instrument.pointing === 'spice', JSON.stringify(instrument));
  assert.ok(await page.evaluate(() => {
    const r = window.renderer;
    const epoch = r.universe.spiceInstance.str2et('2020-10-20T21:49:48.852Z');
    const samcam = [...r.sensorFrustums.values()].find(sensor => sensor.body.name === 'OCAMS SamCam');
    return Math.abs(window.cosmo.getTime() - epoch) < 0.05 && samcam?.spiceFovFrame === "ORX_OCAMS_SAMCAM";
  }));
  await page.getByRole('button', { name: 'Next exposure', exact: true }).click();
  await coverageReady();
  assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Nightingale during sampling · SamCam');
  const duringImage = page.getByRole('img', { name: 'Nightingale during sampling · SamCam' });
  assert.ok(await duringImage.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  await page.getByRole('button', { name: 'Next exposure', exact: true }).click();
  await coverageReady();
  await page.getByRole('button', { name: 'Previous exposure', exact: true }).click();
  await page.getByRole('button', { name: 'Previous exposure', exact: true }).click();
  await page.getByRole('button', { name: 'Previous exposure', exact: true }).click();
  await coverageReady();

  assert.ok(await waypoint('First archived outbound state'));
  const outbound = await snapshot();
  assert.deepEqual(outbound.panels, [true, true]);
  assert.equal(outbound.samplerVisible, false);
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  const afterSeek = await snapshot();
  assert.deepEqual(afterSeek.panelAttitudes, touch.panelAttitudes);
  assert.ok(await waypoint('Capsule separation'));
  const returned = await snapshot();
  assert.ok(returned.panelAttitudes.every(Boolean));
  assert.ok(await waypoint('First archived outbound state'));
  assert.deepEqual((await snapshot()).panelAttitudes, outbound.panelAttitudes);

  await page.evaluate(() => window.cosmo.setTime({ kind: 'calendar', text: '2017-03-01T00:00:00Z' }));
  const cruise = await snapshot();
  assert.deepEqual(cruise.bus, { visible: false, attitude: false });
  assert.equal(cruise.capsulePresent, false);
  const gapZooms = await page.evaluate(() => {
    const c = window.cosmo, r = window.renderer;
    const bus = r.getBodyMesh('OSIRIS-REx');
    r.setPositionGlyphsEnabled(false);
    const states = [0.01, 1, 100].map(range => {
      c.setCamera([range, 0, 0], [0, 0, 0], [0, 0, 1]);
      r.renderFrame();
      const marker = r.getPositionGlyphReadout().find(glyph => glyph.name === bus.body.name);
      return { range, reason: bus.attitudeUnavailableReason, sphere: bus.mesh.visible,
        model: bus.isModelVisible, weight: marker?.glyphWeight, footprint: marker?.footprintPx };
    });
    r.setPositionGlyphsEnabled(true);
    return states;
  });
  for (const zoom of gapZooms) {
    assert.equal(zoom.reason, 'coverage');
    assert.equal(zoom.sphere, false);
    assert.equal(zoom.model, false);
    assert.equal(zoom.weight, 1);
    assert.ok(zoom.footprint > 0, JSON.stringify(zoom));
  }
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  await page.evaluate(() => window.cosmo.setTime({ kind: 'calendar', text: '2020-10-20T13:43:49Z' }));
  const preTag = await snapshot();
  assert.equal(preTag.bus.attitude, true);
  assert.equal(preTag.samplerVisible, false);
  assert.ok(await waypoint('Bennu rendezvous'));
  assert.equal((await snapshot()).tracked, 'Bennu');
  assert.ok(await waypoint('Nightingale · site context'));
  assert.ok(await waypoint('TAG · Checkpoint'));
  assert.equal((await snapshot()).bus.attitude, true);
  assert.ok(await waypoint('TAG · Matchpoint'));
  assert.equal((await snapshot()).bus.attitude, true);
  assert.ok(await waypoint('TAG · Back-away'));
  assert.equal((await snapshot()).bus.attitude, true);
  const interactive = await page.evaluate(async () => {
    const r = window.renderer;
    window.cosmo.setTimeRate(1);
    window.cosmo.setPlaying(true);
    const startEt = window.cosmo.getTime();
    const pose = window.cosmo.getCamera();
    const frames = [];
    let previous = await new Promise(requestAnimationFrame);
    for (let i = 0; i < 80; i++) {
      const frame = await new Promise(requestAnimationFrame);
      if (i >= 20) frames.push(frame - previous);
      previous = frame;
      const [x, y, z] = pose.position;
      window.cosmo.setCamera([x + 0.003 * Math.sin(i / 15), y, z], pose.target, pose.up);
    }
    window.cosmo.setPlaying(false);
    frames.sort((a, b) => a - b);
    return { advancedSeconds: window.cosmo.getTime() - startEt, medianMs: frames[30], p95Ms: frames[56],
      shaders: r.getBodyMesh('Bennu').dskRefinementStats?.shadows };
  });
  assert.ok(interactive.advancedSeconds > 0);

  assert.ok(await waypoint('Capsule atmospheric entry'));
  const entry = await snapshot();
  assert.equal(entry.tracked, 'Earth');
  assert.equal(entry.capsulePresent, true);
  assert.ok(await waypoint('Capsule landing in Utah'));
  assert.equal((await snapshot()).capsulePresent, true);

  const switches = [];
  for (let i = 0; i < 2; i++) {
    const solarMs = await switchCatalog('base/solarsys');
    const bennu = await page.evaluate(() => {
      const r = window.renderer;
      const b = r.getBodyMesh('Bennu').body;
      const edges = ['2015-01-01T00:00:00Z', '2023-05-30T00:00:00Z'].map(utc => {
        const et = r.universe.spiceInstance.str2et(utc);
        const before = r.universe.absolutePositionOf(b.name, et - 0.001);
        const after = r.universe.absolutePositionOf(b.name, et + 0.001);
        const deltaM = Math.hypot(...before.map((pos, axis) => pos - after[axis])) * 1000;
        return { deltaM, reference: b.trajectory.arcAt(et).trajectory.spiceTarget === '2101955' };
      });
      return { edges, trails: [...r.trajectoryLines.keys()].filter(name => name.startsWith('Bennu__arc')).length };
    });
    assert.equal(bennu.trails, 3);
    for (const edge of bennu.edges) assert.ok(edge.deltaM < 100 && edge.reference, JSON.stringify(edge));
    const missionMs = await switchCatalog('osiris-rex');
    assert.ok(await waypoint('TAG · Contact at Nightingale'));
    assert.deepEqual((await snapshot()).panels, [true, true]);
    await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskRefinementStats?.imagery?.maxDisplayedLevel >= 2);
    await page.requestGC();
    const memory = await page.evaluate(() => ({ heap: performance.memory?.usedJSHeapSize,
      ...window.renderer.renderer.info.memory }));
    switches.push({ solarMs, missionMs, bennu, memory });
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failedAssets, []);
  console.log(JSON.stringify({ coldReadyMs, texturedReadyMs, trajectoryCacheMs, terrain, instrument, interactive, switches, ...profile }, null, 2));
} finally {
  await browser.close();
}
