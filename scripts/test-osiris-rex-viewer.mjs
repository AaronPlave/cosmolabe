#!/usr/bin/env node
/** Browser acceptance and a short frame-cost sample for the OSIRIS-REx catalog. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { navigateTrack } from './lib/timeline-navigator.mjs';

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
    panels: panelNames.map(name => {
      const panel = r.getBodyMesh(name);
      return panel.visible && panel.isModelVisible;
    }),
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
  await page.waitForFunction(name => window.cosmo?.getScene()?.ready && window.renderer?.getBodyMesh('Bennu') &&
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
  const shadow = await page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskRefinementStats.shadows);
  assert.equal(shadow.modelSize, 512, 'visible spacecraft casts into a bounded model depth map');
  assert.ok(shadow.modelCasters > 0);
  const declaredImages = await page.evaluate(() => window.cosmo.listObservationImages());
  const recon = declaredImages.find(i => i.productId === '20200303T210640S377_pol_iofL2pan');
  assert.equal(recon?.exposureEt, 636541669.56343);
  assert.equal(recon.projected, false, 'the pre-TAG image is opt-in');
  const images = declaredImages.filter(i => i !== recon);
  assert.deepEqual(images.map(i => i.exposureEt), [606468295.138612, 606468523.276612, 606468638.998613]);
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

  // The transport's exposures chip is gone (#344): expand the timeline itself.
  // Exposure stepping is on the timeline navigator; a step selects the
  // exposure and moves the clock to its acquisition.
  await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
  await navigateTrack(page, 'exposure');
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

  assert.ok(await waypoint('Nightingale Recon C'));
  await page.evaluate(() => window.cosmo.select('Bennu'));
  await page.getByRole('button', { name: 'Next exposure', exact: true }).click();
  assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Nightingale Recon C · PolyCam');
  const reconArchive = page.getByRole('img', { name: 'Nightingale Recon C · PolyCam' });
  await reconArchive.waitFor();
  assert.deepEqual(await reconArchive.evaluate(async img => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }), [1024, 1024]);
  const collapseTimeline = page.getByRole('button', { name: 'Collapse timeline', exact: true }).first();
  if (await collapseTimeline.isVisible()) await collapseTimeline.click();
  const observationsTool = page.getByRole('button', { name: 'Observations', exact: true }).first();
  await observationsTool.click();
  const selectedRecord = page.getByRole('region', { name: 'Selected observation' });
  const sceneList = page.getByRole('list', { name: 'Observations in scene' });
  const reconRow = sceneList.locator('li').filter({ has: page.getByRole('button', { name: /Nightingale Recon C · PolyCam/ }) });
  const cameraAndClock = () => page.evaluate(() => {
    const { position, target, up, fov } = window.cosmo.getCamera();
    return [window.cosmo.getTime(), ...[...position, ...target, ...up, fov].map(n => +n.toPrecision(12))];
  });
  await page.getByLabel('Search observations in scene').fill('Nightingale Recon C');
  await reconRow.getByText('Image available', { exact: true }).waitFor();
  const beforeReconImage = await cameraAndClock();
  await reconRow.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  assert.deepEqual(await cameraAndClock(), beforeReconImage);
  await selectedRecord.getByRole('button', { name: 'View photo', exact: true }).click();
  const photo = page.getByRole('region', { name: 'Surface observation' });
  assert.deepEqual(await photo.getByRole('img', { name: 'Nightingale Recon C · PolyCam' }).evaluate(async img => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }), [1024, 1024]);
  assert.equal(await page.getByRole('img', { name: 'Nightingale Recon C · PolyCam', exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Close Nightingale Recon C · PolyCam', exact: true }).click();
  assert.deepEqual(await cameraAndClock(), beforeReconImage);
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
    p.id === id && p.display === 'drawn' && p.occlusion === 'resident-geometry'), recon.projectionId, { timeout: 45_000 });
  const contactWithRecon = await snapshot();
  assert.equal(contactWithRecon.et, touch.et);
  assert.equal(contactWithRecon.samplerVisible, true);
  assert.equal(contactWithRecon.tracked, touch.tracked);
  await reconRow.getByText('Visible', { exact: true }).waitFor();
  const atContact = await cameraAndClock();
  await page.evaluate(() => window.cosmo.setObservationDisplayMode('image', 'off'));
  await reconRow.getByText('Images off for scene', { exact: true }).waitFor();
  await reconRow.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  await reconRow.getByText('Visible', { exact: true }).waitFor();
  assert.equal(await page.evaluate(id => window.cosmo.listObservationProjections().find(p => p.id === id).visible,
    recon.projectionId), true);
  await reconRow.getByRole('button', { name: 'Hide surface image', exact: true }).click();
  await reconRow.getByText('Hidden', { exact: true }).waitFor();
  await reconRow.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  await reconRow.getByText('Visible', { exact: true }).waitFor();
  await reconRow.getByRole('button', { name: /Nightingale Recon C · PolyCam/ }).click();
  const opacity = selectedRecord.getByRole('slider', { name: 'Image opacity' });
  await opacity.focus();
  await opacity.press('ArrowLeft');
  await selectedRecord.getByText('95%', { exact: true }).waitFor();
  assert.equal(await page.evaluate(id => window.cosmo.listObservationProjections().find(p => p.id === id).opacity,
    recon.projectionId), 0.95);
  const selectionOptions = selectedRecord.getByRole('button', { name: 'Product details and options' });
  const options = page.getByRole('dialog', { name: 'Product details and options' });
  await selectionOptions.click();
  const persistent = options.getByRole('checkbox', { name: 'Persistent footprint' });
  await persistent.check();
  assert.equal(await page.evaluate(id => {
    const row = window.cosmo.listObservations().find(record => record.components.some(part => part.projectionId === id));
    return window.renderer.getObservationsVisualizer().isPinned(row.ref.observation, row.ref.groupIndex);
  }, recon.projectionId), true);
  await persistent.uncheck();
  await page.keyboard.press('Escape');
  assert.deepEqual(await cameraAndClock(), atContact);
  await page.getByLabel('Search observations in scene').fill('');
  await page.getByRole('button', { name: 'Float Observations', exact: true }).click();
  const browserGrip = page.locator('[data-scene-occluder]').filter({ has: sceneList }).getByTitle('Resize', { exact: true });
  const grip = await browserGrip.boundingBox();
  const dragWidth = async (from, offset) => {
    await page.mouse.move(from, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(from + offset, grip.y + grip.height / 2, { steps: 7 });
    await page.mouse.up();
  };
  const gripX = grip.x + grip.width / 2;
  await dragWidth(gripX, -110);
  const narrow = await sceneList.evaluate(list => {
    const panel = list.closest('[data-scene-occluder]');
    return [panel.clientWidth, ...[list, ...panel.querySelectorAll('.selected-observation, .projection, .acquisition-actions')]
      .map(element => element.scrollWidth - element.clientWidth)];
  });
  assert.ok(narrow[0] <= 300 && narrow.slice(1).every(overflow => overflow <= 0), JSON.stringify(narrow));
  if (process.env.CL_RECON_NARROW_CAPTURE) await page.screenshot({ path: process.env.CL_RECON_NARROW_CAPTURE });
  await page.getByRole('button', { name: 'Return Observations to dock', exact: true }).click();
  if (process.env.CL_RECON_CAPTURE) {
    await page.mouse.move(1250, 670);
    await page.screenshot({ path: process.env.CL_RECON_CAPTURE });
  }
  const tagLabel = 'TAG descent · MapCam';
  const tagRow = sceneList.getByRole('listitem').filter({ hasText: tagLabel });
  const layout = () => sceneList.evaluate(list => ({
    scrollTop: list.scrollTop, scrollWidth: list.scrollWidth, clientWidth: list.clientWidth,
    height: list.getBoundingClientRect().height, top: list.getBoundingClientRect().top,
  }));
  const originalLayout = await layout();
  assert.equal(originalLayout.scrollWidth, originalLayout.clientWidth);
  await tagRow.getByRole('button', { name: /TAG descent · MapCam.*20 Oct/ }).click();
  assert.deepEqual(await layout(), originalLayout);
  await reconRow.getByRole('button', { name: /Nightingale Recon C · PolyCam/ }).click();
  assert.deepEqual(await layout(), originalLayout);
  assert.equal(await page.getByRole('button', { name: 'Discover', exact: true }).count(), 0);
  assert.equal(await tagRow.getByRole('button', { name: 'Show image on surface' }).count(), 0);
  await tagRow.getByRole('button', { name: `View photo of ${tagLabel}` }).click();
  const tagPhoto = page.getByRole('region', { name: 'Surface observation' });
  const tagImage = tagPhoto.getByRole('img', { name: tagLabel });
  assert.ok(await tagImage.evaluate(async img => { await img.decode(); return img.naturalWidth; }));
  const rotate = tagPhoto.getByRole('button', { name: 'Rotate photo' });
  await rotate.evaluate(async button => {
    const panel = button.closest('[data-scene-occluder]');
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
  });
  const rotateBox = await rotate.boundingBox();
  for (const angle of [90, 180, 270, 0]) {
    await page.mouse.click(rotateBox.x + rotateBox.width / 2, rotateBox.y + rotateBox.height / 2);
    assert.ok((await tagImage.evaluate(img => img.style.transform)).endsWith(`rotate(${angle}deg)`));
    const currentBox = await rotate.boundingBox();
    assert.ok(Math.abs(currentBox.x - rotateBox.x) < 0.1 && Math.abs(currentBox.y - rotateBox.y) < 0.1);
  }
  await page.getByRole('button', { name: `Close ${tagLabel}`, exact: true }).click();
  assert.deepEqual(await cameraAndClock(), atContact);
  await tagRow.getByRole('button', { name: /TAG descent · MapCam.*20 Oct/ }).click();
  await selectedRecord.getByRole('button', { name: 'Replay acquisition' }).click();
  await coverageReady();
  assert.notEqual((await cameraAndClock())[0], atContact[0]);
  await page.getByLabel('Search observations in scene').fill('Nightingale Recon C');
  await reconRow.getByRole('button', { name: /Nightingale Recon C · PolyCam/ }).click();
  const afterTagReplay = await page.evaluate(() => window.cosmo.getTime());
  await selectedRecord.getByRole('button', { name: 'Go to location', exact: true }).click();
  await page.waitForFunction(() => window.cosmo.getTracked() === 'Bennu' &&
    !!window.renderer.cameraController.surfacePivot && !window.renderer.cameraController.flight);
  const location = await page.evaluate(exposure => {
    const r = window.renderer, body = r.getBodyMesh('Bennu');
    const selection = r.getObservationIntervals(exposure.exposureEt - 1, exposure.exposureEt + 1, new Set())
      .find(interval => interval.observation?.name === exposure.observation && interval.observation.exposure)?.observation;
    const focus = r.getObservationSurfaceFocus(selection);
    const center = body.position.clone().fromArray(focus.positionKm).multiplyScalar(r.scaleFactor)
      .applyQuaternion(body.bodyToWorldQuaternion(body.mesh.quaternion.clone())).add(body.position);
    const aim = r.cameraController.controls.target;
    return { rangeKm: r.camera.position.distanceTo(aim) / r.scaleFactor,
      aimErrorKm: center.distanceTo(aim) / r.scaleFactor };
  }, recon);
  assert.ok(location.rangeKm > 0 && location.rangeKm < 0.05, JSON.stringify(location));
  assert.ok(location.aimErrorKm < 0.00001, JSON.stringify(location));
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), afterTagReplay);
  if (process.env.CL_RECON_LOCATION_CAPTURE) {
    await page.getByRole('button', { name: /^Close .*OCAMS MapCam$/ }).click();
    await page.getByLabel('Search observations in scene').fill('');
    await page.mouse.move(1300, 550);
    await page.waitForFunction(id => {
      const r = window.renderer;
      const tiles = r.getBodyMesh('Bennu').dskRefinementStats.imagery;
      return r.observationProjections.status(id)?.display === 'drawn' && tiles.baseUncoveredBlocks === 0 && tiles.maxDisplayedLevel >= 2;
    }, recon.projectionId, { timeout: 30_000 });
    await page.screenshot({ path: process.env.CL_RECON_LOCATION_CAPTURE });
  }
  await observationsTool.click();
  await page.evaluate(id => window.cosmo.removeObservationProjection(id), recon.projectionId);

  assert.ok(await waypoint('Benben Saxum: three PolyCam frames'));
  await page.waitForFunction(() => window.cosmo.listObservationProjections().every(p =>
    p.display === 'drawn' && p.occlusion === 'resident-geometry'), null, { timeout: 45_000 });
  const replayProjection = images[1];
  const projectionStatus = () => page.evaluate(id => window.cosmo.listObservationProjections().find(p => p.id === id),
    replayProjection.projectionId);
  const campaignWindow = (await projectionStatus()).displayWindow;
  assert.ok(campaignWindow.endEt - campaignWindow.startEt > 300);
  await page.evaluate(image => {
    const row = window.cosmo.listObservations().find(row => row.components.some(part => part.projectionId === image.projectionId));
    if (!row || !window.cosmo.selectObservation(row.ref)) throw new Error('Could not select the replay projection');
  }, replayProjection);
  await observationsTool.click();
  const followTiming = options.getByRole('checkbox', { name: 'Follow observation time' });
  await selectionOptions.click();
  await options.getByText(/UTC to .* UTC/).waitFor();
  await followTiming.uncheck();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(image => window.cosmo.listObservationProjections().find(p =>
    p.id === image.projectionId).timeDisplay, replayProjection), 'always');
  await page.evaluate(image => {
    const c = window.cosmo, r = window.renderer;
    c.setTime({ kind: 'et', et: image.exposureEt });
    c.setObservationProjection(image.projectionId, { opacity: 0.5 });
    r.setInstrumentView('OCAMS PolyCam');
  }, replayProjection);
  await page.waitForFunction(() => {
    const info = window.renderer.getInstrumentViewInfo();
    return info?.fresh && info.imageCenterBody === 'Bennu';
  }, null, { timeout: 45_000 });
  await page.evaluate(() => {
    window.renderer.cameraController.setMode('instrument', { sensorName: 'OCAMS PolyCam' });
  });
  await page.waitForFunction(() => window.renderer.instrumentView?.fullScreen &&
    window.cosmo.listObservationProjections().every(p => p.display === 'drawn'));
  await page.waitForFunction(() => window.renderer.observationProjections.metrics.depthRenders === 0);
  await page.evaluate(() => window.renderer.setInstrumentView(null));
  await selectionOptions.click();
  await followTiming.check();
  await options.getByText(/UTC to .* UTC/).waitFor();
  await page.keyboard.press('Escape');
  const restored = await projectionStatus();
  assert.deepEqual(restored.displayWindow, campaignWindow);
  assert.equal(restored.opacity, 0.5);
  assert.equal(restored.visible, true);
  const surveyRow = sceneList.locator('li').filter({ has: page.locator('button[aria-pressed=true]') });
  await surveyRow.getByRole('button', { name: 'Hide surface image', exact: true }).click();
  assert.equal((await projectionStatus()).opacity, 0.5);
  await surveyRow.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  assert.equal((await projectionStatus()).timeDisplay, 'always');
  await selectionOptions.click();
  await followTiming.check();
  await page.keyboard.press('Escape');
  const surveyIds = [images[0], replayProjection].map(image => image.projectionId);
  await page.evaluate(et => window.cosmo.setTime({ kind: 'et', et }), atContact[0]);
  await page.getByLabel('Search observations in scene').fill('Benben Saxum');
  const surveyRows = await page.evaluate(ids => ids.map(id => window.cosmo.listObservations()
    .find(record => record.components.some(part => part.projectionId === id)).label), surveyIds);
  const surveyItems = surveyRows.map(label => sceneList.getByRole('listitem').filter({ has: page.getByText(label, { exact: true }) }));
  for (const item of surveyItems) await item.getByText('Outside time window', { exact: true }).waitFor();
  await selectedRecord.getByRole('button', { name: 'Go to location', exact: true }).click();
  await page.waitForFunction(() => !!window.renderer.cameraController.surfacePivot && !window.renderer.cameraController.flight);
  const beforeSurveyShow = await cameraAndClock();
  assert.equal(beforeSurveyShow[0], atContact[0]);
  for (const item of surveyItems) await item.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  await page.waitForFunction(ids => ids.every(id =>
    window.renderer.observationProjections.status(id)?.display === 'drawn'), surveyIds, { timeout: 30_000 });
  assert.deepEqual(await cameraAndClock(), beforeSurveyShow);
  await surveyRow.getByRole('button', { name: 'Hide surface image', exact: true }).click();
  await surveyRow.getByText('Hidden', { exact: true }).waitFor();
  await surveyRow.getByRole('button', { name: 'Show image on surface', exact: true }).click();
  await surveyRow.getByText('Visible', { exact: true }).waitFor();
  assert.equal((await projectionStatus()).timeDisplay, 'always');
  assert.equal((await projectionStatus()).opacity, 0.5);
  await selectedRecord.getByRole('slider', { name: 'Image opacity' }).press('ArrowRight');
  assert.equal((await projectionStatus()).opacity, 0.55);
  await page.evaluate(et => window.cosmo.setTime({ kind: 'et', et }), atContact[0] + 1);
  await page.waitForFunction(ids => ids.every(id =>
    window.renderer.observationProjections.status(id)?.display === 'drawn'), surveyIds);
  if (process.env.CL_SURVEY_CAPTURE) await page.screenshot({ path: process.env.CL_SURVEY_CAPTURE });
  for (const item of surveyItems) {
    await item.locator('button.record').click();
    await selectionOptions.click();
    await followTiming.check();
    await options.getByText(/UTC to .* UTC/).waitFor();
    await page.keyboard.press('Escape');
    await item.getByText('Outside time window', { exact: true }).waitFor();
  }
  assert.deepEqual((await projectionStatus()).displayWindow, campaignWindow);
  await observationsTool.click();
  await page.evaluate(() => window.cosmo.select('Bennu'));

  assert.ok(await waypoint('Benben Saxum: PolyCam shutter comparison'));
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), replayProjection.exposureEt);
  await page.evaluate(() => window.renderer.setInstrumentView('OCAMS PolyCam'));
  await page.evaluate(() => {
    const layer = window.renderer.observationProjections;
    const render = layer.renderInstrument;
    layer.renderInstrument = function (...args) {
      if (window.renderer.getInstrumentViewInfo()?.comparisonProductId) throw new Error('Archive drape drawn into detector comparison');
      window.liveProjectionPasses = (window.liveProjectionPasses ?? 0) + 1;
      return render.apply(this, args);
    };
  });
  const sensor = page.getByRole('combobox', { name: 'Instrument', exact: true });
  const instrumentPanel = page.locator('[data-scene-occluder]').filter({ has: sensor });
  const compare = instrumentPanel.getByRole('button', { name: 'Compare exposure', exact: true });
  const live = instrumentPanel.getByRole('status').filter({ hasText: 'Live instrument' });
  const archive = page.getByRole('region', { name: 'Surface observation' }).getByRole('img');
  const waitForComparison = async image => {
    assert.match(await archive.getAttribute('src'), new RegExp(image.productId.split('_')[0]));
    assert.equal(await archive.evaluate(async img => { await img.decode(); return img.naturalWidth; }), 1024);
    await page.getByText('Archived photograph', { exact: true }).waitFor();
    await instrumentPanel.getByText('Rendered terrain', { exact: true }).waitFor();
    await instrumentPanel.getByText('Paused at acquisition · Image projections disabled in this view').waitFor();
    await page.waitForFunction(id => {
      const view = window.cosmo.getInstrument();
      return view?.fresh && view.comparisonProductId === id && view.pointing === 'acquisition'
        && view.imageCenterBody === 'Bennu' && view.fov.every(deg => Math.abs(deg - 0.793834) < 1e-5);
    }, image.productId, { timeout: 45_000 });
    assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.renderer.timeController.playing]),
      [image.exposureEt, false]);
  };
  const startComparison = async image => {
    await page.evaluate(et => window.cosmo.setTime({ kind: 'et', et }), image.exposureEt);
    await compare.click();
    await waitForComparison(image);
  };
  assert.ok(await page.evaluate(() => {
    const flyover = window.cosmo.listActivities().find(activity => activity.name === 'Post-TAG Nightingale flyover');
    return flyover && window.cosmo.selectActivity(flyover.id);
  }));
  const activityCard = page.getByRole('region', { name: 'Selected event', exact: true });
  await activityCard.waitFor();
  await page.evaluate(et => window.cosmo.setTime({ kind: 'et', et }), images[0].exposureEt);
  await compare.press('Enter');
  await waitForComparison(images[0]);
  await activityCard.waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Unknown', { exact: true }).count(), 0);
  const expand = page.getByRole('button', { name: 'Expand timeline', exact: true });
  if (await expand.count()) await expand.first().click();
  await navigateTrack(page, 'exposure');
  await page.getByRole('button', { name: 'Next exposure', exact: true }).click();
  await live.waitFor();
  const infoPanel = page.locator('[data-scene-occluder]').filter({ has: archive });
  await infoPanel.getByRole('button', { name: 'Compare with reconstruction', exact: true }).click();
  await waitForComparison(images[1]);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await live.waitFor();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await infoPanel.getByText('Exposure', { exact: false }).first().waitFor();

  await startComparison(images[2]);
  await page.getByRole('slider', { name: /Time scrubber/ }).press('ArrowLeft');
  await live.waitFor();
  await startComparison(images[1]);
  const liveProjectionPasses = await page.evaluate(() => window.liveProjectionPasses ?? 0);
  await instrumentPanel.getByRole('button', { name: 'Live instrument', exact: true }).click();
  await live.waitFor();
  await page.waitForFunction(before => (window.liveProjectionPasses ?? 0) > before, liveProjectionPasses);
  await compare.click();
  await sensor.selectOption('OCAMS MapCam');
  await live.waitFor();
  assert.equal(await page.evaluate(() => window.cosmo.getInstrument()?.comparisonProductId), null);
  await sensor.selectOption('OCAMS PolyCam');
  await compare.click();
  await instrumentPanel.getByRole('button', { name: /Close .*OCAMS PolyCam/ }).click();
  await sensor.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.renderer.setInstrumentView('OCAMS PolyCam'));
  await live.waitFor();
  await compare.click();
  const comparison = await page.evaluate(() => window.cosmo.getInstrument()?.comparisonProductId);
  await infoPanel.getByRole('button', { name: /^Close / }).click();
  await archive.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.cosmo.getInstrument()?.comparisonProductId), comparison);
  await observationsTool.click();
  const atComparison = await cameraAndClock();
  await selectedRecord.getByRole('button', { name: 'Replay acquisition' }).click();
  await live.waitFor();
  assert.equal(await page.evaluate(() => window.cosmo.getInstrument()?.comparisonProductId), null);
  assert.deepEqual(await cameraAndClock(), atComparison);
  await observationsTool.click();
  await page.evaluate(et => {
    window.cosmo.setTime({ kind: 'et', et: et + 20 });
    window.cosmo.select('Bennu');
    window.renderer.setInstrumentView(null);
  }, replayProjection.exposureEt);
  const bodyInfo = page.getByRole('button', { name: 'Body info', exact: true });
  if (await bodyInfo.getAttribute('aria-pressed') !== 'true') await bodyInfo.click();
  await page.waitForFunction(() => window.cosmo.listObservationProjections().every(p => p.display === 'drawn') &&
    window.renderer.observationProjections.metrics.depthRenders === 0);
  const depthRenders = () => page.evaluate(() => window.renderer.observationProjections.metrics.depthRendersTotal);
  const summary = page.locator('[data-observation-image-summary]');
  await summary.waitFor();
  const bodyImages = await page.evaluate(() => window.cosmo.listObservationProjections().filter(p => p.target === 'Bennu'));
  assert.match((await summary.textContent()).replace(/\s+/g, ' '),
    new RegExp(`${bodyImages.filter(p => p.display === 'drawn').length} displayed · ${bodyImages.filter(p => p.visible).length} enabled`));
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await page.evaluate(image => {
    const row = window.cosmo.listObservations().find(row => row.components.some(part => part.projectionId === image.projectionId));
    if (!row || !window.cosmo.selectObservation(row.ref)) throw new Error('Could not select the replay projection');
  }, replayProjection);
  await selectionOptions.click();
  await followTiming.waitFor();
  await page.waitForFunction(() => window.cosmo.listObservationProjections().every(p => p.display === 'drawn') &&
    window.renderer.observationProjections.metrics.depthRenders === 0);
  const depthBeforeToggle = await depthRenders();
  await followTiming.uncheck();
  await followTiming.check();
  assert.deepEqual((await projectionStatus()).displayWindow, campaignWindow);
  assert.equal(await depthRenders(), depthBeforeToggle, 'changing only the time window does not refresh projected depth');
  await page.keyboard.press('Escape');
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  assert.equal(await page.evaluate(image => window.cosmo.listObservationProjections().find(p =>
    p.id === image.projectionId).opacity, replayProjection), 0.55);

  assert.ok(await waypoint('First archived outbound state'));
  const outbound = await snapshot();
  assert.deepEqual(outbound.panels, [true, true]);
  assert.equal(outbound.samplerVisible, false);
  assert.ok(await waypoint('TAG · Contact at Nightingale'));
  const afterSeek = await snapshot();
  assert.deepEqual(afterSeek.panelAttitudes, touch.panelAttitudes);
  assert.ok(await waypoint('Capsule separation'));
  const returned = await snapshot();
  assert.equal(returned.bus.attitude, true);
  assert.deepEqual(returned.panels, [false, false]);
  assert.ok(await waypoint('First archived outbound state'));
  assert.deepEqual((await snapshot()).panelAttitudes, outbound.panelAttitudes);

  assert.ok(await waypoint('Post-TAG Nightingale flyover'));
  await page.evaluate(() => {
    const c = window.cosmo, r = window.renderer;
    c.setCamera([2, 0, 22], [2, 0, 23], [0, 1, 0]);
    r.setSensorFrustumMode('off');
    r.setInstrumentView('OCAMS PolyCam');
  });
  const optics = [];
  for (const mode of ['inset', 'fullscreen', 'main']) {
    if (mode === 'fullscreen') await page.evaluate(() => {
      window.renderer.cameraController.setMode('instrument', { sensorName: 'OCAMS PolyCam' });
    });
    if (mode === 'main') await page.evaluate(() => {
      const c = window.cosmo, r = window.renderer, view = r.instrumentView.camera;
      const eye = view.position.clone();
      const direction = view.getWorldDirection(eye.clone());
      const up = view.up.clone();
      const size = r.renderer.domElement;
      const verticalFov = 2 * Math.atan(Math.tan(view.fov * Math.PI / 360) *
        size.clientHeight / Math.min(size.clientHeight, size.clientWidth / view.aspect)) * 180 / Math.PI;
      r.cameraController.establishView({ position: eye, target: eye.clone().addScaledVector(direction, 3.735 * r.scaleFactor), up },
        { origin: r.cameraController.originBody });
      r.setInstrumentView(null);
      c.setFov(verticalFov);
    });
    await page.waitForFunction(mode => {
      const r = window.renderer, b = r.getBodyMesh('Bennu');
      const stats = b?.dskRefinementStats, info = r.getInstrumentViewInfo();
      return stats?.visibleTiles > 0 && stats?.imagery?.maxDisplayedLevel >= 1 &&
        stats?.shadows?.globalSize >= 1 && (mode === 'main' ||
          (info?.fresh && info.imageCenterBody === 'Bennu' && r.instrumentView.fullScreen === (mode === 'fullscreen')));
    }, mode, { timeout: 45_000 });
    const result = await page.evaluate(mode => {
      const r = window.renderer, b = r.getBodyMesh('Bennu');
      const camera = mode === 'main' ? r.camera : r.instrumentView.camera;
      const direction = camera.getWorldDirection(camera.position.clone());
      const ray = new r._surfaceRaycaster.constructor(camera.position, direction);
      const hit = ray.intersectObjects(b.getDskDepthMeshes(), false)[0];
      return { rangeKm: hit?.distance / r.scaleFactor, stats: b.dskRefinementStats };
    }, mode);
    assert.ok(result.rangeKm > 3.72 && result.rangeKm < 3.75, JSON.stringify({ mode, ...result }));
    optics.push({ mode, ...result });
  }

  await page.evaluate(() => window.cosmo.setFov(50));
  assert.ok(await waypoint('First archived outbound state'));
  const attached = await page.evaluate(() => {
    const c = window.cosmo, r = window.renderer;
    const name = 'OSIRIS-REx';
    // Check the tracked spacecraft's glyph with no other object selected.
    c.deselect();
    const pose = c.getCamera();
    const state = () => {
      r.renderFrame();
      const glyphs = r.getPositionGlyphReadout();
      const bus = r.getBodyMesh(name);
      const wings = [...r.bodyMeshes.values()].filter(body => body.body.attached && body.body.parentName === name);
      return {
        busModel: bus.visible && bus.isModelVisible,
        busGlyph: glyphs.some(g => g.name === name),
        wings: wings.map(wing => wing.visible && wing.isModelVisible),
        wingGlyphs: glyphs.filter(g => wings.some(wing => wing.body.name === g.name)).length,
      };
    };
    c.setObjectVisible(name, false);
    const hidden = state();
    c.setObjectVisible(name, true);
    const restored = state();
    c.setCamera([100, 0, 0], [0, 0, 0], [0, 0, 1]);
    const distant = state();
    c.setCamera(pose.position, pose.target, pose.up);
    return { hidden, restored, distant };
  });
  assert.deepEqual(attached.hidden, { busModel: false, busGlyph: false, wings: [false, false], wingGlyphs: 0 });
  assert.deepEqual(attached.restored.wings, [true, true]);
  assert.deepEqual(attached.distant, { busModel: false, busGlyph: true, wings: [false, false], wingGlyphs: 0 });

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
      const glyphs = r.getPositionGlyphReadout();
      const marker = glyphs.find(glyph => glyph.name === bus.body.name);
      const wingDrawn = [...r.bodyMeshes.values()].filter(b => b.body.attached && b.body.parentName === bus.body.name)
        .some(b => (b.visible && b.isModelVisible) || glyphs.some(g => g.name === b.body.name));
      return { range, reason: bus.attitudeUnavailableReason, sphere: bus.mesh.visible,
        model: bus.isModelVisible, wingDrawn, weight: marker?.glyphWeight, footprint: marker?.footprintPx };
    });
    r.setPositionGlyphsEnabled(true);
    return states;
  });
  for (const zoom of gapZooms) {
    assert.equal(zoom.reason, 'coverage');
    assert.equal(zoom.sphere, false);
    assert.equal(zoom.model, false);
    assert.equal(zoom.wingDrawn, false);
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
  for (const time of ['2016-09-16T15:03:49Z', '2018-10-26T02:17:38Z', '2019-03-17T23:06:50Z',
    '2020-10-24T11:17:21Z', '2021-05-15T13:29:34Z', '2023-09-14T10:08:59Z']) {
    await page.evaluate(time => window.cosmo.setTime({ kind: 'calendar', text: time }), time);
    assert.ok((await snapshot()).bus.attitude, time);
  }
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
    assert.ok(await waypoint('Benben Saxum: PolyCam shutter comparison'));
    await page.evaluate(() => window.renderer.setInstrumentView('OCAMS PolyCam'));
    await compare.click();
    await waitForComparison(replayProjection);
    const solarMs = await switchCatalog('base/solarsys');
    assert.equal(await page.evaluate(() => window.cosmo.getInstrument()?.comparisonProductId ?? null), null);
    assert.equal(await page.getByText('Archived photograph', { exact: true }).count(), 0);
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
  console.log(JSON.stringify({ coldReadyMs, texturedReadyMs, trajectoryCacheMs, terrain, instrument, interactive, optics, switches, ...profile }, null, 2));
} finally {
  await browser.close();
}
