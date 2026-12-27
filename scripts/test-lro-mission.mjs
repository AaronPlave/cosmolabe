#!/usr/bin/env node
// Run against the Vite LRO catalog and its local prepared publication.
// CL_LRO_PARTIAL=1 checks the 2009 fixture while the full archive is building.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { createSpiceBindings } from 'cspice-wasm';
import { encodeViewState } from '@cosmolabe/control';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const url = new URL('?catalog=test-catalogs/lro-mission&test=1', process.env.CL_VIEWER_URL ?? 'http://localhost:5240/');
const product = process.env.CL_LRO_PUBLICATION ?? 'apps/viewer/.naif-publication/lro-mission';
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/lro-mission';
const manifest = JSON.parse(await readFile(join(product, 'coverage.json'), 'utf8'));
assert.ok(!manifest.partial || process.env.CL_LRO_PARTIAL === '1', 'Use a complete publication for mission acceptance');
const frames = ['LRO_SC_BUS', 'LRO_SA', 'LRO_HGA', 'LRO_LROCNACL', 'LRO_DLRE_FP_A'];
const parts = ['LRO solar array', 'LRO high-gain antenna'];
const articulationIds = [-85030, -85020];
const timeout = { timeout: 120_000 };
const covers = (kernel, et) => kernel.coverage?.some(([lo, hi]) => lo <= et && et <= hi);
const basename = (kernel) => kernel.url.split('/').at(-1);
const gzip = (bytes) => bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes) : bytes;

const eager = await createSpiceBindings();
async function furnish(kernel) {
  eager.furnsh(kernel.name, gzip(await readFile(join(product, kernel.url))));
}
for (const kernel of manifest.kernels.filter(k => k.residency === 'baseline')) await furnish(kernel);

const start = eager.str2et('2009-10-20T00:06:45.108');
const end = eager.str2et('2009-10-20T00:07:07.295');
const nac = (start + end) / 2;
const startup = manifest.partial ? nac : eager.str2et('2025-01-15T00:00:00Z');
if (manifest.partial) {
  url.searchParams.set('view', encodeViewState({ version: 1, catalog: { catalog: 'test-catalogs/lro-mission' },
    time: { kind: 'fixed', source: 'ET', et: startup }, view: { kind: 'named', name: 'Track LRO', fov: 45 },
    navigation: { selected: null, tracked: 'LRO', lookAt: null, mode: 'free-orbit' },
    playback: { playing: false, rate: 1 }, display: {},
  }));
}
const initialBus = manifest.kernels.find(k => k.family === 'bus' && covers(k, nac));
assert.ok(initialBus, 'The NAC demonstration requires its bus CK');
const seam = Math.max(...initialBus.coverage.map(([, hi]) => hi));
const gap = eager.str2et('2009-06-18T22:25:00Z');
const heldEt = eager.str2et('2009-06-23T09:45:00Z');
const additional = manifest.partial ? [] : ['2014-06-01T12:00:00Z', '2026-06-01T12:00:00Z'].map(t => eager.str2et(t));
const epochs = [nac, nac + 600, seam - 2, seam + 2, ...additional];
const references = new Map();
for (const et of new Set([startup, gap, heldEt, ...epochs])) {
  const kernels = manifest.kernels.filter(k => k.residency === 'temporal' && covers(k, et));
  for (const kernel of kernels) await furnish(kernel);
  const { position, velocity } = eager.spkezr('-85', et, 'J2000', 'NONE', '301');
  references.set(et, {
    state: [...Object.values(position), ...Object.values(velocity)],
    rotations: et === gap || et === heldEt ? [] : frames.map(frame => [...eager.pxform(frame, 'J2000', et)]),
    gimbal: et === gap || et === heldEt ? [] : [...eager.pxform('LRO_DLRE_FP_A', 'LRO_SC_BUS', et)],
  });
  for (const kernel of kernels) eager.unload(kernel.name);
}
assert.ok(!manifest.kernels.some(k => k.family === 'bus' && covers(k, gap)));
const arcsec = (a, b) => 2 * Math.asin(Math.min(1, Math.hypot(...a.map((v, i) => v - b[i])) / (2 * Math.SQRT2))) * 648000 / Math.PI;

await mkdir(output, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
let release;
let stage = 'cold load';
try {
  const cdp = await browser.newBrowserCDPSession();
  const { gpu } = await cdp.send('SystemInfo.getInfo');
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
  await page.addInitScript(() => performance.setResourceTimingBufferSize(20_000));
  const now = () => page.evaluate(() => performance.now());
  const metrics = (since) => page.evaluate(since => {
    const { kernelStreaming: stream } = window;
    const loaded = stream.residency.loaded;
    const kernels = stream.manifest.kernels.filter(k => loaded.includes(k.name));
    const network = performance.getEntriesByType('resource').filter(r => r.startTime >= since);
    const totals = (match) => network.filter(r => match.test(r.name)).reduce((sum, r) => sum + r.transferSize, 0);
    return {
      residentKernelCount: loaded.length,
      residentTemporalBytes: stream.residency.residentTemporalBytes,
      residentKernelBytes: kernels.reduce((sum, k) => sum + k.bytes, 0),
      articulationBytes: kernels.filter(k => ['solar-array', 'hga'].includes(k.family))
        .reduce((sum, k) => sum + k.transferBytes, 0),
      kernelPayloadBytes: stream.stats.transferredBytes,
      kernelNetworkBytes: totals(/\/naif-publication\//),
      nativeTransferBytes: totals(/\/naif\/pub\/naif\//),
      jsHeapBytes: performance.memory?.usedJSHeapSize,
    };
  }, since);
  const goto = () => page.goto(url.href, { waitUntil: 'commit' });
  const sceneReady = () => page.waitForFunction(() =>
    window.cosmo?.getScene()?.ready && window.kernelStreaming, null, timeout);
  const seek = (et) => page.evaluate(et => window.renderer.timeController.setTime(et), et);
  const position = (et) => page.waitForFunction(et =>
    window.renderer.timeController.et === et && window.kernelStreaming.isReady(et), et, timeout);
  const pointing = (et) => page.waitForFunction(({ et, frames }) =>
    window.kernelStreaming.attitudeReadiness(et, frames) === 'ready', { et, frames }, timeout);

  const compare = async (et, attitude = true) => {
    const actual = await page.evaluate(({ et, frames, attitude }) => {
      const spice = window.renderer.universe.spiceInstance;
      return {
        state: [...spice.spkezr('-85', et, 'J2000', 'NONE', '301').state],
        rotations: attitude ? frames.map(frame => [...spice.pxform(frame, 'J2000', et)]) : [],
      };
    }, { et, frames, attitude });
    const expected = references.get(et);
    const delta = actual.state.map((v, i) => v - expected.state[i]);
    assert.ok(Math.hypot(...delta.slice(0, 3)) < 1e-8, 'position (km)');
    assert.ok(Math.hypot(...delta.slice(3)) < 1e-11, 'velocity (km/s)');
    const angles = actual.rotations.map((r, i) => arcsec(r, expected.rotations[i]));
    angles.forEach((angle, i) => assert.ok(angle < 0.005, `${frames[i]} at ET ${et}: ${angle}″`));
    return { et, positionDeltaKm: Math.hypot(...delta.slice(0, 3)), orientationDeltaArcsec: angles };
  };

  const coldStart = performance.now();
  await goto();
  await sceneReady();
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const sceneMs = performance.now() - coldStart;
  await seek(startup);
  await position(startup);
  await pointing(startup);
  const cold = { sceneMs, pointingMs: performance.now() - coldStart, ...await metrics(0) };
  const comparisons = [await compare(startup)];
  console.log('Cold load', cold);
  await page.evaluate(() => window.cosmo.viewpoint('Moon overview'));
  await page.screenshot({ path: join(output, 'overview.png') });

  stage = 'warm load';
  const warmStart = performance.now();
  await goto();
  await sceneReady();
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await seek(startup);
  await position(startup);
  await pointing(startup);
  const warm = { ms: performance.now() - warmStart, ...await metrics(0) };
  console.log('Warm load', warm);

  const target = manifest.kernels.find(k => k.family === 'bus' && covers(k, heldEt));
  assert.ok(target, 'Expected a bus CK for the held seek');
  stage = 'positions-first seek';
  assert.notEqual(await page.evaluate(name => window.kernelStreaming.residency.state(name), target.name), 'resident');
  const pattern = '**/' + basename(target);
  const held = new Promise(resolve => { release = resolve; });
  await page.route(pattern, async route => {
    await held;
    await route.continue().catch(() => {}); // The test intentionally aborts this request.
  });
  const requested = page.waitForRequest(pattern, timeout);
  const seekSince = await now();
  const beforeInterrupt = await metrics(0);
  const seekStart = performance.now();
  await seek(heldEt);
  await position(heldEt);
  await requested;
  assert.equal(await page.evaluate(et => window.kernelStreaming.attitudeReadiness(et, ['LRO_SC_BUS']), heldEt), 'pending');
  comparisons.push(await compare(heldEt, false));
  const positionsFirstMs = performance.now() - seekStart;
  // Supersede the held request. Wait for residency to drop it before releasing the route.
  await seek(gap);
  await position(gap);
  await page.waitForFunction(name => window.kernelStreaming.residency.state(name) === 'absent', target.name, timeout);
  release();
  await page.unroute(pattern);
  comparisons.push(await compare(gap, false));
  await page.waitForFunction(parts => {
    const r = window.renderer;
    const bus = r.getBodyMesh('LRO');
    return bus.present && bus.attitudeUnavailableReason === 'coverage' && !bus.isModelVisible
      && r.getPositionGlyphReadout().some(g => g.name === 'LRO' && g.glyphWeight > 0)
      && parts.every(name => !r.getBodyMesh(name).isModelVisible);
  }, parts, timeout);
  const interrupted = await metrics(seekSince);
  const interruptedSeek = { positionsFirstMs, ...interrupted,
    kernelPayloadBytes: interrupted.kernelPayloadBytes - beforeInterrupt.kernelPayloadBytes };
  console.log('Position-first seek, cancellation and gap', interruptedSeek);

  // A fresh page, so no consumer has asked for the NAC's attitude yet: the
  // boresight viewpoint must request its own frame chain (#486 review), with no
  // attitudeReadiness call from the harness for the camera's frames.
  stage = 'cold NAC boresight viewpoint';
  await goto();
  await sceneReady();
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await seek(nac);
  await position(nac);
  const nacCks = await page.evaluate(et => {
    const stream = window.kernelStreaming;
    const ids = stream.structuresFor(['LRO_LROCNACL']);
    return stream.manifest.kernels.filter(k => k.kind === 'CK' && k.residency === 'temporal'
      && k.coverage?.some(([lo, hi]) => lo <= et && et <= hi) && (!ids || k.ck?.some(c => ids.has(c.id))))
      .map(k => ({ name: k.name, url: k.url }));
  }, nac);
  assert.ok(nacCks.length, 'The NAC frame chain needs CKs at the demonstration epoch');
  // Hold the camera's CKs while playback runs, so the view must wait through
  // ordinary clock ticks rather than being abandoned by them.
  const heldCamera = new Promise(resolve => { release = resolve; });
  const cameraPatterns = nacCks.map(k => '**/' + basename(k));
  for (const pattern of cameraPatterns) {
    await page.route(pattern, async route => {
      await heldCamera;
      await route.continue().catch(() => {});
    });
  }
  // The camera's offset from LRO and its up vector, against the NAC frame's
  // -Z and -Y axes in the scene's ecliptic frame at the displayed epoch (degrees).
  const boresightError = () => page.evaluate(() => {
    const r = window.renderer;
    r.renderFrame();
    const spice = r.universe.spiceInstance;
    const m = spice.pxform('LRO_LROCNACL', 'ECLIPJ2000', r.timeController.et);
    const offset = r.camera.position.clone().sub(r.getBodyMesh('LRO').position).normalize();
    const up = r.camera.up.clone().set(0, 1, 0).applyQuaternion(r.camera.quaternion);
    const angle = (v, w) => Math.acos(Math.max(-1, Math.min(1, v.x * w[0] + v.y * w[1] + v.z * w[2]))) * 180 / Math.PI;
    return { offset: angle(offset, [-m[2], -m[5], -m[8]]), up: angle(up, [-m[1], -m[4], -m[7]]) };
  }).catch(() => ({ offset: Infinity, up: Infinity }));
  // Real time, so the attitude moves little between the view applying and the check.
  await page.evaluate(() => window.renderer.timeController.setRate(1));
  await page.evaluate(() => window.cosmo.setPlaying(true));
  const cameraRequested = Promise.all(cameraPatterns.map(pattern => page.waitForRequest(pattern, timeout)));
  await page.evaluate(() => window.cosmo.viewpoint('LROC NAC: along the boresight'));
  await cameraRequested;
  const heldFrom = await page.evaluate(() => window.renderer.timeController.et);
  await page.waitForFunction(from => window.renderer.timeController.et > from + 1, heldFrom, timeout);
  assert.ok((await boresightError()).offset > 1, 'The boresight view must not apply before its camera CK is resident');
  release();
  await page.waitForFunction(names => names.every(name => window.kernelStreaming.residency.state(name) === 'resident'),
    nacCks.map(k => k.name), timeout);
  for (const pattern of cameraPatterns) await page.unroute(pattern);
  // Applied during playback: the camera sits on the NAC's -Z axis with its -Y up.
  let boresight;
  const deadline = Date.now() + timeout.timeout;
  while (Date.now() < deadline) {
    boresight = await boresightError();
    if (boresight.offset < 0.5 && boresight.up < 0.5) break;
    await page.waitForTimeout(250);
  }
  assert.ok(boresight.offset < 0.5 && boresight.up < 0.5, `Boresight view pose after playback: ${JSON.stringify(boresight)}`);
  assert.equal(await page.evaluate(() => window.cosmo.isPlaying?.() ?? window.renderer.timeController.playing), true, 'Playback kept running');
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await page.screenshot({ path: join(output, 'nac-boresight-cold.png') });

  stage = 'eager geometry and Diviner';
  const seeks = [];
  const diviner = [];
  for (const et of epochs) {
    const before = await metrics(0);
    const since = await now();
    const started = performance.now();
    await seek(et);
    await position(et);
    await pointing(et);
    comparisons.push(await compare(et));
    const after = await metrics(since);
    seeks.push({ et, ms: performance.now() - started, ...after,
      kernelPayloadBytes: after.kernelPayloadBytes - before.kernelPayloadBytes });
    if (et === nac || et === nac + 600) {
      await page.evaluate(() => window.renderer.setSensorFrustumOverride('Diviner', 'show'));
      const sensor = await page.waitForFunction(() => {
        window.renderer.renderFrame();
        const sf = window.renderer.sensorFrustums.get('Diviner');
        if (sf?.visible && !sf.pointingUnavailable && sf._perimeter.length) {
          const Vector = sf.position.constructor;
          return { frame: sf.spiceFovFrame, inertial: sf.spiceInertialFrame,
            boresight: new Vector(0, -1, 0).applyQuaternion(sf.frameQuat).toArray() };
        }
      }, null, timeout).then(handle => handle.jsonValue());
      assert.equal(sensor.frame, 'LRO_DLRE_FP_A');
      // The renderer's mesh-local -Y axis is the SPICE instrument's +Z.
      for (const kernel of manifest.kernels.filter(k => k.residency === 'temporal' && covers(k, et))) await furnish(kernel);
      const r = eager.pxform(sensor.frame, sensor.inertial, et);
      for (const kernel of manifest.kernels.filter(k => k.residency === 'temporal' && covers(k, et))) eager.unload(kernel.name);
      const expected = [r[2], r[5], r[8]];
      assert.ok(Math.hypot(...sensor.boresight.map((v, i) => v - expected[i])) < 1e-7,
        `Diviner at ET ${et}: drawn ${sensor.boresight}, eager ${expected}`);
      diviner.push(sensor.boresight);
    }
  }
  assert.ok(arcsec(references.get(nac).gimbal, references.get(nac + 600).gimbal) > 1, 'Diviner articulated relative to the bus');
  assert.ok(Math.hypot(...diviner[0].map((v, i) => v - diviner[1][i])) > 1e-5, 'Drawn Diviner frustum moved');
  console.log('Eager comparisons', comparisons);

  await seek(nac);
  await position(nac);
  await pointing(nac);
  await page.evaluate(() => window.cosmo.viewpoint('LRO close-up'));
  await page.waitForFunction(parts => parts.every(name => {
    const mesh = window.renderer.getBodyMesh(name);
    return mesh.visible && mesh.isModelVisible;
  }), parts, timeout);
  await page.evaluate(() => {
    const r = window.renderer;
    const bus = r.getBodyMesh('LRO');
    const direction = r.getBodyMesh('Sun').position.clone().sub(bus.position).normalize();
    const target = direction.clone().setScalar(0);
    const up = direction.clone().set(0, 1, 0);
    // View the illuminated side with the original close-up distance.
    const position = direction.addScaledVector(up, 0.4).normalize().multiplyScalar(0.02 * r.scaleFactor);
    r.setSensorFrustumMode('off');
    r.cameraController.establishView({ position, target, up }, { origin: bus });
    r.renderFrame();
  });
  await page.screenshot({ path: join(output, 'articulation.png') });
  stage = 'articulation residency expiry';
  const beforeHide = await metrics(0);
  await page.evaluate(parts => parts.forEach(name => window.cosmo.setObjectVisible(name, false)), parts);
  await page.waitForFunction(ids => {
    const s = window.kernelStreaming;
    const active = s?.activeStructures();
    return active && ids.every(id => !active.has(id))
      && !s.residency.current.wanted.some(name => /^lro(sa|hg)_/.test(name));
  }, articulationIds, { timeout: 45_000 });
  await page.evaluate(parts => parts.forEach(name => window.cosmo.setObjectVisible(name, true)), parts);
  // Shown again with their CKs expired and evicted, the parts must ask for
  // their own pointing and come back, paused, with nothing from the harness
  // warming the demand (no attitudeReadiness or pxform for their frames):
  // the renderer's own evaluation asks (#344 Dec 27).
  stage = 'articulation recovers after expiry';
  await page.waitForFunction(({ parts, ids }) => {
    const r = window.renderer, s = window.kernelStreaming;
    const active = s?.activeStructures();
    return (!active || ids.every(id => active.has(id)))
      && parts.every(name => { const m = r.getBodyMesh(name); return m.visible && m.isModelVisible && m.attitudeAvailable; });
  }, { parts, ids: articulationIds }, timeout);

  stage = 'forward and reverse playback';
  const playback = [];
  for (const rate of [100, -100]) {
    const entry = seam - Math.sign(rate) * 20;
    await seek(entry);
    await position(entry);
    const started = await page.evaluate(rate => {
      const et = window.cosmo.getTime();
      window.cosmo.setTimeRate(rate);
      window.cosmo.setPlaying(true);
      return et;
    }, rate);
    const wall = performance.now();
    const endEt = await page.waitForFunction(({ started, rate, seam }) => {
      const et = window.cosmo.getTime();
      const direction = Math.sign(rate);
      return (et - started) * direction >= 60 && (et - seam) * direction > 0 ? et : false;
    }, { started, rate, seam }, timeout).then(value => value.jsonValue());
    await page.evaluate(() => window.cosmo.setPlaying(false));
    playback.push({ rate, ms: performance.now() - wall, startEt: started, endEt });
  }

  stage = 'historical profile and closest approaches';
  const profileStart = eager.str2et('2010-03-01T12:00:00Z');
  const searchWindow = { start: profileStart, end: profileStart + 4 * 3600 };
  const analysisPage = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  analysisPage.on('pageerror', error => errors.push(error.stack ?? error.message));
  const analysisUrl = new URL(url);
  // The visual test mode disables timeline profile sampling.
  analysisUrl.searchParams.delete('test');
  await analysisPage.goto(analysisUrl.href, { waitUntil: 'commit' });
  await analysisPage.waitForFunction(() => globalThis.cosmo?.getScene()?.ready && globalThis.kernelStreaming, null, timeout);
  await analysisPage.evaluate(et => {
    globalThis.cosmo.setPlaying(false);
    globalThis.renderer.timeController.setTime(et);
  }, startup);
  await analysisPage.waitForFunction(et => globalThis.cosmo?.getTime() === et && !globalThis.cosmo.isPlaying(), startup, timeout);
  const parkedForSearch = await analysisPage.evaluate(window => {
    const c = globalThis.cosmo;
    const bodies = { observer: 'LRO', target: 'Moon' };
    c.setTimelineWindow({ kind: 'et', et: window.start }, { kind: 'et', et: window.end });
    c.upsertProfile({ id: 'lro-range', label: 'LRO range to Moon', enabled: true, visible: true,
      profile: { quantity: 'range', bodies, window } });
    c.upsertEventQuery({ id: 'lro-periapses', label: 'LRO periapses', enabled: true, visible: true,
      query: { id: 'lro-periapses', kind: 'closest-approach', bodies, window, step: 60, abcorr: 'NONE' } });
    return c.getTime();
  }, searchWindow);
  await analysisPage.waitForFunction(() => globalThis.cosmo.getProfile('lro-range').timeline.traceVisible, null, { timeout: 30_000 })
    .catch(async error => {
      console.error(await analysisPage.evaluate(() => globalThis.cosmo.getProfile('lro-range')));
      throw error;
    });
  const analysis = await analysisPage.evaluate(async clock => {
    const c = globalThis.cosmo;
    const profile = c.getProfile('lro-range').timeline;
    const receipt = await c.runEventQuery('lro-periapses', { timeoutMs: 45_000 });
    const minima = c.getEventResultPage('lro-periapses').items.map(({ event }) => event.et);
    const timeUnchanged = c.getTime() === clock;
    return { profile, receipt, minima, timeUnchanged };
  }, parkedForSearch);
  await analysisPage.close();
  assert.equal(analysis.receipt.status, 'complete', JSON.stringify(analysis.receipt.error));
  assert.equal(analysis.profile.missing, 0);
  assert.ok(analysis.timeUnchanged);
  for (const kernel of manifest.kernels.filter(k => k.kind === 'SPK' && k.residency === 'temporal' &&
    k.coverage?.some(([lo, hi]) => lo <= searchWindow.end && hi >= searchWindow.start))) await furnish(kernel);
  const eagerMinima = eager.gfdist('301', 'NONE', '-85', 'LOCMIN', 0, 60, searchWindow.start, searchWindow.end);
  assert.ok(eagerMinima.length > 0 && analysis.minima.length === eagerMinima.length);
  const eventDeltaSec = Math.max(...analysis.minima.map((et, i) => Math.abs(et - eagerMinima[i][0])));
  assert.ok(eventDeltaSec < 1e-5);

  stage = 'NAC discovery and native inspection';
  const distantEpoch = manifest.partial ? heldEt : startup;
  await seek(distantEpoch);
  await position(distantEpoch);
  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Discover', exact: true }).click();
  await page.getByLabel('Product ID', { exact: true }).fill('nac.m110636472lc');
  await page.getByRole('button', { name: 'Find observations', exact: true }).click();
  const details = page.getByRole('region', { name: 'Archive observation details' });
  const inspectionSince = await now();
  const inspectionStart = performance.now();
  const parked = await page.evaluate(() => window.cosmo.getTime());
  // Replay must not wait for the optional precision checks: hold the native
  // archive route and require Replay to become usable meanwhile.
  const heldNative = new Promise(resolve => { release = resolve; });
  const nativeRoute = '**/naif/pub/naif/**';
  await page.route(nativeRoute, async route => {
    await heldNative;
    await route.continue().catch(() => {});
  });
  await page.getByRole('list', { name: 'Archive results' }).getByRole('button', { name: /m110636472lc/i }).click(timeout);
  await page.waitForFunction(() => {
    const button = document.querySelector('[aria-label="Replay acquisition"]');
    return button && !button.disabled;
  }, null, timeout);
  const replayReadyMs = performance.now() - inspectionStart;
  release();
  await details.getByText(/Native archive attitude:.*segment.*sha256/).waitFor(timeout);
  await page.unroute(nativeRoute);
  const notes = await details.innerText();
  assert.match(notes, /Pose resolved at 5 sampled epochs over 22\.19 s/);
  await details.getByRole('button', { name: 'Product details' }).click();
  const productDetails = page.getByRole('dialog', { name: 'Product details' });
  const interval = await productDetails.innerText();
  assert.match(interval, /Start.*00:06:45/);
  assert.match(interval, /End.*00:07:07/);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), parked, 'Native inspection must leave the clock alone');
  const acquisition = { replayReadyMs, ms: performance.now() - inspectionStart, notes, interval, ...await metrics(inspectionSince) };
  stage = 'NAC replay';
  await details.getByRole('button', { name: 'Replay acquisition' }).click(timeout);
  await page.waitForFunction(({ start, end }) => {
    const { cosmo, renderer } = window;
    const et = cosmo?.getTime();
    const view = renderer?.getInstrumentViewInfo();
    return et >= start - 0.01 && et <= end + 0.01 && view?.sensor === 'LROC NAC Left' && view.fresh && view.imageRect;
  }, { start, end }, { timeout: 25_000 }).catch(async error => {
    console.error(await page.locator('body').innerText({ timeout: 3000 }));
    console.error(await page.evaluate(() => ({ et: window.cosmo?.getTime(),
      ready: window.kernelStreaming?.summary(), instrument: window.renderer?.instrumentView?.active })));
    throw error;
  });
  await page.screenshot({ path: join(output, 'nac-replay.png') });

  assert.deepEqual(errors, []);
  const report = { partial: !!manifest.partial, gpu: gpu.auxAttributes?.glRenderer, cold, warm, interruptedSeek,
    seeks, comparisons, playback, articulation: { transferBytes: beforeHide.articulationBytes }, acquisition,
    historicalGeometry: { profile: analysis.profile, minima: analysis.minima, eventDeltaSec } };
  await writeFile(join(output, 'browser-results.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('LRO acceptance passed', output);
} catch (error) {
  console.error('LRO acceptance stopped during', stage);
  throw error;
} finally {
  release?.();
  await browser.close();
}
