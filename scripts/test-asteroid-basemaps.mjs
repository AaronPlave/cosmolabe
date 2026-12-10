#!/usr/bin/env node
// Solar System browser acceptance. Run against a viewer with local or hosted products.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Ray, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { loadDatasets } from './data-hosting/lib/datasets.mjs';
import { rewriteCatalog } from './data-hosting/lib/hosted-catalogs.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://localhost:5173';
const captures = process.env.ASTEROID_CAPTURE_DIR;
const small = process.env.ASTEROID_MODEST === '1';
const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
const scene = new URL('?catalog=test-catalogs/base/solarsys&test=1', base).href;
const reportedView = {
  version: 1, catalog: { catalog: 'test-catalogs/base/solarsys' },
  time: { kind: 'fixed', source: 'ET', et: 4.792999999999997 },
  view: { kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Bennu',
    camera: { position: [0.6997839534506056, -0.3642362500499985, 0.4331681235925089], target: [0, 0, 0], up: [0, 1, 0], fov: 60 } },
  navigation: { selected: 'Bennu', tracked: 'Bennu', lookAt: null, mode: 'free-orbit' },
  playback: { playing: true, rate: 1 },
  display: { trajectories: true, labels: true, grid: false, axes: false, sensors: true, sensorLabels: true },
};
const shadowReportedView = {
  ...reportedView,
  time: { kind: 'fixed', source: 'ET', et: 667.6587999999015 },
  view: { ...reportedView.view, camera: {
    position: [0.13491941911125324, 0.22353270636757172, -0.14711686204673693],
    target: [0, 0, 0], up: [-0.1536790855536998, -0.4768363389580083, -0.8654535484429549], fov: 60,
  } },
  navigation: { ...reportedView.navigation, mode: 'sc-fixed' },
  playback: { playing: true, rate: 2 },
};
const network = /\/near-earth-surfaces(?:\/|-[^/]+\/).*\.bds(?:\.gz)?$|\/bennu(?:-surface(?:-v21)?\/|-cube-(?:photo|albedo)\/|-normal-albedo)|\/ryugu-normal-albedo|\/irregular-surface\/bennu\//;
const fromDataUrl = url => Buffer.from(url.split(',')[1], 'base64');

async function makePage() {
  const page = await browser.newPage({ viewport: small ? { width: 800, height: 600 } : { width: 1280, height: 800 },
    deviceScaleFactor: Number(process.env.ASTEROID_DPR ?? 1) });
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => performance.setResourceTimingBufferSize(20000));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /shader|webgl/i.test(message.text())) errors.push(message.text());
  });
  return { page, errors };
}

async function openScene(page) {
  await page.goto(scene, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  return page.evaluate(shadowsOff => {
    const { durationMs } = window.__cosmolabe.assetSummary;
    window.cosmo.setPlaying(false);
    if (!window.__cosmolabe.seek('2000-01-01T11:58:55.816Z')) throw new Error('Could not set the benchmark epoch');
    window.cosmo.setLayer('trajectories', false);
    window.cosmo.setLayer('labels', false);
    if (shadowsOff) window.renderer.setTerrainShadowMode('off');
    const gl = window.renderer.renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return { durationMs, gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
  }, process.env.ASTEROID_SHADOWS_OFF === '1');
}

function waitForBennuTiles(page) {
  return page.waitForFunction(() => {
    const tiles = window.renderer?.getBodyMesh('Bennu')?.dskTiles?.tiles;
    return tiles?.visibleTiles.size > 0 && !tiles.stats.queued && !tiles.stats.downloading && !tiles.stats.parsing;
  });
}

async function pointAt(page, target, lon, lat, range) {
  await page.evaluate(({ target, lon, lat, range }) => {
    if (window.__asteroidName !== target) {
      window.cosmo.jumpTo(target);
      window.cosmo.select(target);
      window.cosmo.setFrame('body-fixed', target);
      window.__asteroidName = target;
    }
    const a = lat * Math.PI / 180, b = lon * Math.PI / 180;
    window.cosmo.setCamera([range * Math.cos(a) * Math.cos(b), range * Math.cos(a) * Math.sin(b), range * Math.sin(a)],
      [0, 0, 0], [0, 0, 1]);
    window.__cosmolabe.capture();
  }, { target, lon, lat, range });
}

async function sample(page, name) {
  return page.evaluate(name => {
    const bm = window.renderer.getBodyMesh(name);
    const result = window.renderer.pickSurface(0, 0);
    const point = result?.point;
    const mesh = bm.getDskMeshes()[0];
    return { lon: point?.lonDeg, lat: point?.latDeg, frame: point?.frame, source: point?.source,
      hitKm: point?.bodyFixedPositionKm, datum: point?.hit.datum, plates: mesh?.geometry.index.count / 3,
      physical: result?.physical, tiles: bm.dskRefinementStats, layers: bm.imageryLayers };
  }, name);
}

async function proxySilhouettes(page, name) {
  const images = await page.evaluate(async name => {
    const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
    const { Scene, Mesh, MeshBasicMaterial, WebGLRenderTarget } = await import(threeUrl);
    const viewer = window.renderer, renderer = viewer.renderer, body = viewer.getBodyMesh(name);
    const size = 320, scene = new Scene(), material = new MeshBasicMaterial({ color: 0xffffff });
    const target = new WebGLRenderTarget(size, size);
    const camera = viewer.camera.clone();
    camera.aspect = 1;
    camera.updateProjectionMatrix();
    const color = renderer.getClearColor(material.color.clone()), alpha = renderer.getClearAlpha();
    const previousTarget = renderer.getRenderTarget();
    const buffer = new Uint8Array(size * size * 4);
    const read = object => {
      scene.clear();
      object.updateWorldMatrix(true, true);
      object.traverse(original => {
        if (!original.isMesh) return;
        const mesh = new Mesh(original.geometry, material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(original.matrixWorld);
        scene.add(mesh);
      });
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, size, size, buffer);
      const mask = new Uint8Array(size * size);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        mask[y * size + x] = buffer[((size - 1 - y) * size + x) * 4 + 3];
      }
      return { size, mask: Array.from(mask) };
    };
    try {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 0);
      const proxy = body.dskProxy;
      // At this pose both objects use the actual renderer's body-fixed transform.
      return [read(proxy), read(body.modelContainer)];
    } finally {
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(color, alpha);
      target.dispose();
      material.dispose();
    }
  }, name);
  const [{ size, mask: proxy }, { mask: dsk }] = images;
  let intersection = 0, union = 0;
  for (let i = 0; i < proxy.length; i++) {
    if (proxy[i] && dsk[i]) intersection++;
    if (proxy[i] || dsk[i]) union++;
  }
  assert.ok(union > 2000 && intersection / union > 0.96, `${name} silhouette overlap ${intersection}/${union}`);
  if (captures) {
    const color = Buffer.alloc(proxy.length * 3);
    for (let i = 0; i < proxy.length; i++) color.set([proxy[i], dsk[i], proxy[i]], i * 3);
    await sharp(color, { raw: { width: size, height: size, channels: 3 } })
      .png().toFile(join(captures, `${name.toLowerCase()}-proxy-silhouette.png`));
  }
  return intersection / union;
}

async function acceptDskProxies(page) {
  const bodies = [
    { name: 'Bennu', lon: 25.36, lat: -23.46, native: /bennu_g_.*\.bds\.gz$/ },
    { name: 'Ryugu', lon: 92.5, lat: -8.3, native: /ryugu_shape_.*\.bds\.gz$/ },
  ];
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  let releaseTiles;
  const tilesReady = new Promise(resolve => { releaseTiles = resolve; });
  await page.route(/(?:bennu-surface-v21|irregular-surface\/bennu\/[^/]+)\/tileset\.json$/, async route => {
    await tilesReady;
    await route.continue();
  });
  try {
    await openScene(page);
    await page.waitForFunction(() => ['Bennu', 'Ryugu'].every(name => window.renderer.getBodyMesh(name).dskProxy));
    assert.equal(requests.filter(url => url.endsWith('-dsk-proxy.glb')).length, 2);
    assert.equal(requests.filter(url => network.test(url)).length, 0, 'opening the scene fetches only the small proxies');
    for (const { name, lon, lat, native } of bodies) {
      const approach = async (pixels, viewLon = lon, viewLat = lat) => {
        const range = await page.evaluate(({ name, pixels }) => {
          const viewer = window.renderer;
          const focalPx = viewer.renderer.domElement.clientHeight / (2 * Math.tan(viewer.camera.fov * Math.PI / 360));
          return viewer.getBodyMesh(name).displayRadius * focalPx / pixels;
        }, { name, pixels });
        await pointAt(page, name, viewLon, viewLat, range);
      };
      const check = (representation, physical) => page.waitForFunction(({ name, representation, physical }) => {
        const viewer = window.renderer, body = viewer.getBodyMesh(name);
        viewer.renderFrame();
        const shown = [body.mesh.visible && 'sphere', body.visibleDskProxy && 'proxy',
          body.isModelVisible && body.dskDisplayMaterial?.visible && 'native',
          body.dskTiles?.tiles.group.visible && 'tiles'].filter(Boolean);
        if (shown.length !== 1) throw new Error(`${name} should draw one surface, got ${shown.join()}`);
        if (shown[0] !== representation) return false;
        const ray = { origin: { xKm: 0, yKm: 0, zKm: 1 }, direction: [0, 0, -1], nearKm: 0, farKm: 2 };
        const hit = body.intersectDskRay(ray, { maxMeshErrorKm: 0.001 });
        if (hit?.kind !== physical) return false;
        if (physical === 'unavailable' && viewer.pickSurface(0, 0)?.bodyName === name) {
          throw new Error('Visual geometry produced a scientific surface pick');
        }
        if (physical === 'unavailable' && viewer._discoverBodyMesh(0, 0) !== name) {
          throw new Error('Proxy is missing from entity picking');
        }
        return true;
      }, { name, representation, physical }, { polling: 100 }).catch(async error => {
        const state = await page.evaluate(name => {
          const viewer = window.renderer, body = viewer.getBodyMesh(name);
          return { rangeKm: viewer.camera.position.distanceTo(body.position) / body.scaleFactor,
            sphere: body.mesh.visible, proxy: !!body.visibleDskProxy, native: body.hasModel,
            tiles: body.dskTiles?.tiles.group.visible, outsideSince: body.dskOutsideSince, now: performance.now() };
        }, name);
        throw new Error(`${name} expected ${representation}/${physical}: ${JSON.stringify(state)}`, { cause: error });
      });
      let releaseNative;
      const nativeReady = new Promise(resolve => { releaseNative = resolve; });
      let attempts = 0;
      await page.route(native, async route => {
        if (++attempts === 1) return route.fulfill({ status: 503 });
        await nativeReady;
        await route.continue();
      });
      try {
        await approach(8);
        await check('proxy', 'unavailable');
        assert.equal(attempts, 0);
        const retryAsset = page.waitForRequest(request => native.test(request.url()) && attempts === 1);
        await approach(150);
        await check('proxy', 'unavailable');
        await retryAsset;
        await capture(page, `${name.toLowerCase()}-proxy-cold`);
        await approach(9); // Reverse below the request threshold, within residency hysteresis.
        await check('proxy', 'unavailable');
        await approach(150);
        await check('proxy', 'unavailable');
        assert.equal(attempts, 2);
        releaseNative();
        await check('native', 'hit');
        const overlap = await proxySilhouettes(page, name);
        await capture(page, `${name.toLowerCase()}-proxy-replacement`);
        await approach(9);
        await check('native', 'hit');
        await approach(150);
        await check('native', 'hit');
        assert.equal(attempts, 2, 'a warm reversal retains the measured DSK');
        await approach(4);
        await check('proxy', 'unavailable');
        if (name === 'Bennu') {
          // The streamed visual cut can replace the proxy independently of the native DSK.
          let resume;
          const revisiting = new Promise(resolve => { resume = resolve; });
          await page.unroute(native);
          await page.route(native, async route => {
            await revisiting;
            await route.continue();
          });
          try {
            releaseTiles();
            await approach(150);
            await check('tiles', 'unavailable');
          } finally {
            resume();
          }
          await check('tiles', 'hit');
          await page.evaluate(() => {
            window.renderer.setLightingMode('natural');
            window.renderer.setImageryLightingMode('original');
            window.cosmo.setSurfaceBasemap('Bennu', 'dsk-photography');
          });
          const [sunLon, sunLat] = await page.evaluate(() => {
            const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
            const sun = viewer.getBodyMesh('Sun').position.clone().sub(body.position)
              .applyQuaternion(body.bodyToWorldQuaternion(body.quaternion.clone()).invert()).normalize();
            return [Math.atan2(sun.y, sun.x) * 180 / Math.PI, Math.asin(sun.z) * 180 / Math.PI];
          });
          await approach(150, sunLon, sunLat);
          await page.waitForFunction(() => {
            const imagery = window.renderer.getBodyMesh('Bennu').dskTiles.imagery;
            return imagery.radialUniforms?.cubeLayers.value.some(layer => layer.enabled && layer.asIs === 1)
              && imagery.stats.baseUncoveredBlocks === 0;
          });
          // Streaming stops at 12 px, but the native DSK remains resident at 9 px.
          await approach(9, sunLon, sunLat);
          await check('native', 'hit');
          const color = await centerColor(page);
          assert.ok(color[0] > 32, `Sun-facing Bennu went dark after tile suspension: ${color}`);
          await approach(4, sunLon, sunLat);
          await check('proxy', 'unavailable');
          await approach(9, sunLon, sunLat);
          await check('proxy', 'unavailable');
          const proxyColor = await centerColor(page);
          assert.ok(proxyColor[0] > 32, `Sun-facing Bennu proxy went dark after eviction: ${proxyColor}`);
          console.log('Bennu sunlight through zoom-out', { nativeCenterRgb: color, proxyCenterRgb: proxyColor });
        } else {
          await approach(150);
          await check('native', 'hit');
          assert.equal(attempts, 3);
        }
        assert.equal(requests.filter(url => url.endsWith(`/${name.toLowerCase()}-dsk-proxy.glb`)).length, 1);
        console.log(name, { proxySilhouetteIoU: overlap, proxyRequests: 1, coldFailure: 503, warmReversal: 'resident', eviction: 'proxy' });
      } finally {
        releaseNative();
        await page.unroute(native);
      }
    }
  } finally {
    releaseTiles();
  }
}

async function ryuguBaseline(page) {
  await openScene(page);
  await pointAt(page, 'Ryugu', 92.5, -8.3, 1.8);
  const ready = () => page.waitForFunction(() => window.renderer.getBodyMesh('Ryugu').imageryLayers[0]?.status === 'ok');
  await ready();
  const ryugu = await sample(page, 'Ryugu');
  assert.equal(ryugu.frame, 'RYUGU_FIXED');
  assert.equal(ryugu.plates, 200000);
  assert.equal(ryugu.source, 'dsk');
  assert.equal(ryugu.physical.kind, 'hit');
  assert.ok(Math.abs(ryugu.lat + 8.3) < 0.002 && Math.abs(ryugu.lon - 92.5) < 0.002);
  assert.equal(ryugu.layers[0].resolutionMeters, 0.78);
  assert.equal(ryugu.layers[0].illumination, 'reflectance');
  await capture(page, 'ryugu-urashima-orbital');

  const display = page.getByRole('button', { name: 'Display', exact: true });
  const quality = page.getByRole('combobox', { name: 'Terrain shadows', exact: true });
  await display.click();
  assert.equal(await quality.inputValue(), 'medium', 'fresh viewer uses the catalog shadow default');
  const pass = await page.evaluate(() => {
    const viewer = window.renderer, body = viewer.getBodyMesh('Ryugu'), shadow = body.dskSolarShadow;
    const renderer = viewer.renderer, gl = renderer.getContext();
    const report = { medium: shadow.stats, casterPlates: body.staticDskCasters[0].geometry.index.count / 3,
      envelope: [shadow.interiorRadiusMeters, shadow.radiusMeters] };
    const epoch = viewer.timeController.et;
    viewer.stop();
    try {
      const move = (position, up) => {
        window.cosmo.setCamera(position.toArray(), [0, 0, 0], up.toArray());
        window.__cosmolabe.capture();
      };
      const sun = body.dskSun.clone();
      const tangent = sun.clone().set(-sun.y, sun.x, 0).normalize();
      const up = sun.clone().cross(tangent).normalize();
      move(tangent.clone().multiplyScalar(1.4), up);
      move(tangent.clone().addScaledVector(sun, 0.05).normalize().multiplyScalar(1.2), up);
      report.fixed = shadow.renders;
      viewer.timeController.setTime(epoch + 15);
      window.__cosmolabe.capture();
      report.advanced = shadow.renders;
      const material = body.getDskMeshes()[0].material;
      const active = renderer.properties.get(material).currentProgram.program;
      report.samplers = Array.from({ length: gl.getProgramParameter(active, gl.ACTIVE_UNIFORMS) }, (_, index) => gl.getActiveUniform(active, index))
        .filter(uniform => [gl.SAMPLER_2D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_CUBE, gl.SAMPLER_2D_ARRAY].includes(uniform.type))
        .map(uniform => uniform.name);
      report.limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
      shadow.setDebug(1);
      report.on = window.__cosmolabe.capture();
      viewer.setTerrainShadowMode('off');
      report.off = window.__cosmolabe.capture();
      viewer.setLightingMode('flood');
      report.silhouette = window.__cosmolabe.capture();
    } finally {
      viewer.setLightingMode('natural');
      viewer.setTerrainShadowMode(null);
      shadow.setDebug(0);
      viewer.timeController.setTime(epoch);
      viewer.start();
    }
    return report;
  });
  const { on, off, silhouette, ...report } = pass;
  const a = await sharp(fromDataUrl(off)).removeAlpha().raw().toBuffer();
  const b = await sharp(fromDataUrl(on)).removeAlpha().raw().toBuffer();
  const surface = await sharp(fromDataUrl(silhouette)).removeAlpha().raw().toBuffer();
  let changed = 0, retainedNight = 0;
  for (let i = 0; i < a.length; i += 3) {
    if (a[i] - b[i] >= 24) changed++;
    if (surface[i] === 255 && a[i] === 0 && b[i] === 0) retainedNight++;
  }
  assert.ok(changed > 1000 && retainedNight > 1000, JSON.stringify({ changed, retainedNight }));
  assert.equal(report.casterPlates, 200000);
  assert.equal(report.medium.bytes, 32 * 2 ** 20);
  assert.equal(report.medium.localSize, 0);
  assert.equal(report.fixed, report.medium.globalRenders, 'moving the camera at fixed Sun leaves the global grid intact');
  assert.equal(report.advanced, report.fixed + 1, 'Sun motion redraws the global map at the displayed epoch');
  assert.deepEqual(report.samplers.filter(name => /irregular/i.test(name)), ['irregularShadowDepth']);
  assert.ok(report.samplers.length <= report.limit);

  const stats = () => page.evaluate(() => window.renderer.getBodyMesh('Ryugu').dskSolarShadow.stats);
  await quality.selectOption('high');
  await page.waitForFunction(() => window.renderer.getBodyMesh('Ryugu').dskSolarShadow.stats.globalSize === 3072);
  assert.equal((await stats()).bytes, 72 * 2 ** 20);
  await quality.selectOption('off');
  const offStats = await stats();
  assert.equal(offStats.bytes, 0);
  await pointAt(page, 'Ryugu', 92.5, -8.3, 1.4);
  assert.equal((await stats()).globalRenders, offStats.globalRenders);

  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Ryugu imagery', exact: true }).click();
  const basemap = page.getByRole('combobox', { name: 'Basemap', exact: true });
  assert.equal(await basemap.inputValue(), 'dsk-basemap');
  await page.getByRole('button', { name: 'Normal albedo details', exact: true }).click();
  const details = page.getByRole('dialog');
  await details.getByText('Source details', { exact: true }).click();
  await details.getByText(/99\.4% of directions/).waitFor();
  await details.getByRole('button', { name: 'Pixel interpolation', exact: true }).click();
  await page.getByRole('option', { name: 'Nearest', exact: true }).click();
  await page.keyboard.press('Escape');
  await basemap.selectOption({ label: 'Neutral relief' });
  assert.equal((await sample(page, 'Ryugu')).layers[0].visible, false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  await page.evaluate(() => { window.__asteroidName = null; window.cosmo.setPlaying(false); });
  await pointAt(page, 'Ryugu', 92.5, -8.3, 1.8);
  await ready();
  const restored = await sample(page, 'Ryugu');
  assert.equal(restored.layers[0].visible, false);
  assert.equal(restored.layers[0].interpolation, 'nearest');
  assert.equal((await stats()).bytes, 0, 'saved Off survives reload without allocating a map');
  assert.equal((await stats()).globalRenders, 0);
  console.log('Ryugu registered mesh and normal albedo', { ...report, changed, retainedNight, ...await cost(page) });

  // The same saved Off setting also suppresses the streamed caster passes.
  await pointAt(page, 'Bennu', 59, -29, 0.34);
  await waitForBennuTiles(page);
  const bennuOff = await page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    const { dskTiles: tiles, dskSolarShadow: shadow } = body;
    return { bytes: shadow.stats.bytes, draws: shadow.renders + shadow.localRenders,
      global: tiles.shadowCut.tiles.length, local: tiles.localShadowCut.tiles.length, loadSiblings: tiles.tiles.loadSiblings };
  });
  assert.deepEqual(bennuOff, { bytes: 0, draws: 0, global: 0, local: 0, loadSiblings: false });
}

// Resource timing alone also counts tiles that never replace a visible parent.
function displayedImageryLevel(layerId) {
  const renderer = window.renderer;
  const body = renderer?.getBodyMesh('Bennu');
  const direction = renderer?.pickSurface(0, 0)?.bodyFixedHitKm;
  if (!direction || !body?.dskTiles?.tiles.group.visible) return -1;
  layerId ??= body.surfaceBasemaps?.selected ?? 'dsk-basemap';
  return body.dskTiles.imagery?.sampleAt(direction).find(layer => layer.id === layerId && layer.enabled)?.level ?? -1;
}

async function cost(page) {
  return page.evaluate(() => {
    const times = [];
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      window.__cosmolabe.capture();
      times.push(performance.now() - start);
    }
    const info = window.renderer.renderer.info;
    return { captureMs: times.sort((a, b) => a - b)[2], geometries: info.memory.geometries, textures: info.memory.textures };
  });
}

async function capture(page, name) {
  const image = fromDataUrl(await page.evaluate(() => window.__cosmolabe.capture()));
  if (captures && name) writeFileSync(join(captures, name + '.png'), image);
  return image;
}

async function centerColor(page) {
  const { data, info } = await sharp(await capture(page)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const offset = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return [...data.subarray(offset, offset + 3)];
}

function syntheticPixel(lon, lat) {
  if (lat > 65) return [255, 0, 255, 0]; // conspicuous RGB under zero coverage
  if (Math.abs(lon) > 165) return [245, 225, 10, 255];
  if (lat < -15) return [10, 15, 245, 255];
  return lon >= 0 ? [245, 15, 10, 255] : [10, 245, 15, 255];
}

async function syntheticRaster(width, height, west, north, dx, dy) {
  const data = Buffer.alloc(width * height * 4);
  const columns = [0, ...[-165, 0, 165].map(lon =>
    Math.max(0, Math.min(width, Math.ceil((lon - west) / dx - 0.5)))), width];
  for (let y = 0; y < height; y++) {
    for (let i = 0; i + 1 < columns.length; i++) {
      const x = columns[i];
      const pixel = Buffer.from(syntheticPixel(west + dx * (x + 0.5), north - dy * (y + 0.5)));
      data.fill(pixel, (y * width + x) * 4, (y * width + columns[i + 1]) * 4);
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

// A page CDP session does not see dedicated worker requests. Attach before
// resuming new workers so their cold requests and canceled attempts count too.
async function networkTrace(page) {
  const session = await page.context().newCDPSession(page);
  const records = new Map();
  let messageId = 0;
  function record(scope, method, params) {
    const key = scope + ':' + params.requestId;
    const row = records.get(key);
    if (method === 'Network.requestWillBeSent') {
      records.set(key, { url: params.request.url, timestamp: params.timestamp, wire: 0, body: 0, failed: false, canceled: false });
    } else if (row && method === 'Network.requestServedFromCache') row.cache = 'memory';
    else if (row && method === 'Network.responseReceived' && params.response.fromDiskCache) row.cache = 'disk';
    else if (row && method === 'Network.dataReceived') {
      row.body += params.dataLength;
      row.wire += params.encodedDataLength;
    } else if (row && method === 'Network.loadingFinished') row.wire = row.cache ? 0 : params.encodedDataLength;
    else if (row && method === 'Network.loadingFailed') {
      row.failed = true;
      row.canceled = !!params.canceled;
    }
  }
  for (const event of ['requestWillBeSent', 'requestServedFromCache', 'responseReceived', 'dataReceived', 'loadingFinished', 'loadingFailed']) {
    session.on('Network.' + event, params => record('page', 'Network.' + event, params));
  }
  session.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const { method, params } = JSON.parse(message);
    if (method?.startsWith('Network.')) record(sessionId, method, params);
  });
  session.on('Target.attachedToTarget', ({ sessionId, waitingForDebugger }) => {
    const send = method => session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: ++messageId, method }) });
    void send('Network.enable').then(() => waitingForDebugger && send('Runtime.runIfWaitingForDebugger')).catch(() => {});
  });
  await session.send('Network.enable');
  await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false,
    filter: [{ type: 'worker' }] });
  const throttle = () => session.send('Network.emulateNetworkConditions', { offline: false, latency: 80,
    downloadThroughput: 20_000_000 / 8, uploadThroughput: 5_000_000 / 8 });
  return { records, throttle };
}

const summary = records => ({
  requests: records.length, unique: new Set(records.map(r => r.url)).size,
  wireBytes: records.reduce((n, r) => n + r.wire, 0),
  responseBytes: records.reduce((n, r) => n + r.body, 0),
  diskHits: records.filter(r => r.cache === 'disk').length,
  memoryHits: records.filter(r => r.cache === 'memory').length,
  failed: records.filter(r => r.failed).length,
  canceled: records.filter(r => r.canceled).length,
});

function categorized(records) {
  const asteroid = records.filter(r => network.test(r.url));
  return {
    mesh: summary(asteroid.filter(r => r.url.endsWith('.glb'))),
    imagery: summary(asteroid.filter(r => /\.(webp|png)$/.test(r.url))),
    otherAsteroid: summary(asteroid.filter(r => !/\.(glb|webp|png)$/.test(r.url))),
    other: summary(records.filter(r => !network.test(r.url))),
  };
}

async function profileOrbit(page, { records, throttle }) {
  const productPath = process.env.ASTEROID_MESH_CONTROL;
  const cubePath = process.env.ASTEROID_CUBE_CONTROL;
  if (cubePath) {
    await page.route(/\/base\/near-earth-asteroids(?:\.json)?$/, async route => {
      const response = await route.fetch();
      const catalog = await response.json();
      const config = catalog.items.find(item => item.name === 'Bennu').geometry.refinement;
      if (cubePath) for (const layer of config.imagery) {
        layer.type = 'cube';
        layer.url = '../data/bennu-surface/' + (layer.id === 'dsk-photography' ? 'cube-photo' : 'cube-albedo') + '/imagery.json';
      }
      await route.fulfill({ response, json: catalog });
    });
  }
  if (productPath) await page.route(/\/bennu-surface(?:-v21)?\/(tileset\.json|mesh\/[^/]+\.glb)$/, route => {
    const path = /\/bennu-surface(?:-v21)?\/(.*)$/.exec(route.request().url())[1];
    return route.fulfill({ path: join(productPath, path), headers: { 'cache-control': 'public, max-age=31536000, immutable' } });
  });
  if (cubePath) await page.route(/\/bennu-surface\/cube-(photo|albedo)\/(.*)$/, route => {
    const [, layer, path] = /\/bennu-surface\/cube-(photo|albedo)\/(.*)$/.exec(route.request().url());
    return route.fulfill({ path: join(cubePath, layer + '-' + (process.env.ASTEROID_CUBE_SIZE ?? '256'), path),
      headers: { 'cache-control': 'public, max-age=31536000, immutable' } });
  });
  console.log('Profile startup', await openScene(page));
  if (process.env.ASTEROID_THROTTLE === '1') await throttle();
  await pointAt(page, 'Bennu', 25.36, -23.46, 0.95);
  if (process.env.ASTEROID_TEXEL_ERROR) {
    await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskTiles?.imagery);
    await page.evaluate(error => window.renderer.getBodyMesh('Bennu').dskTiles.imagery
      .setOptions({ maxScreenTexelError: error }), Number(process.env.ASTEROID_TEXEL_ERROR));
  }
  const legs = [
    ['orbital-arrival', 0.95, 0.95, 0, 0, 3500], ['orbital-cold', 0.95, 0.95, 0, 360, 6000],
    ['orbital-warm', 0.95, 0.95, 0, 360, 6000], ['close-cold', 0.38, 0.38, 0, 360, 6000],
    ['close-warm', 0.38, 0.38, 0, 360, 6000], ['zoom-out', 0.38, 25, 0, 0, 3000],
    ['zoom-return', 25, 0.38, 0, 0, 3000], ['oblique', 0.315, 0.315, 25, 85, 6200],
    ['jump-back', 0.30, 0.30, -100, -100, 3500], ['return', 0.315, 0.315, 85, 85, 3500],
    ['surface-hold', 0, 0, 59.017, 59.017, 6500],
  ];
  const selected = process.env.ASTEROID_PROFILE_LEGS?.split(',');
  const diagnostics = process.env.ASTEROID_QUALITY === '1'
    ? await page.evaluateHandle(prepareFrameReadback, { width: 320, height: 200 }) : null;
  for (let [name, from, to, west, east, span] of legs) {
    if (selected && !selected.includes(name)) continue;
    if (name === 'surface-hold') {
      if (!selected) continue;
      await pointAt(page, 'Bennu', west, -23.46, 0.95);
      await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').hasModel);
      from = to = Math.hypot(...(await sample(page, 'Bennu')).hitKm) + 0.003;
    }
    if (name === 'zoom-out' && process.env.ASTEROID_PRESSURE === '1') {
      await page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskTiles?.imagery?.setOptions({
        maxTextureBytes: 32 * 2 ** 20,
      }));
    }
    const observed = new Set(records.keys());
    const metrics = await page.evaluate(async ({ name, from, to, west, east, span, diagnostics }) => {
      const renderer = window.renderer, body = renderer.getBodyMesh('Bennu');
      const long = [];
      const observer = new PerformanceObserver(list => long.push(...list.getEntries().map(entry => entry.duration)));
      observer.observe({ type: 'longtask' });
      const frames = [], start = performance.now();
      const quality = [], selectionTimes = [];
      let stamp = start, firstCoarseMs = null, maxDraws = 0, maxTriangles = 0;
      let maxQueued = 0, maxUncovered = 0, maxGeometryBytes = 0, last;
      while (stamp - start < span) {
        const t = Math.min(1, (stamp - start) / span);
        const range = from * (to / from) ** t;
        const lon = (west + (east - west) * t) * Math.PI / 180, lat = -23.46 * Math.PI / 180;
        const position = [range * Math.cos(lat) * Math.cos(lon), range * Math.cos(lat) * Math.sin(lon), range * Math.sin(lat)];
        const tangent = name === 'oblique' ? 0.13 * Math.sin(Math.PI * t) : 0;
        window.cosmo.setCamera(position, [-tangent * Math.sin(lon), tangent * Math.cos(lon), tangent * 0.1], [0, 0, 1]);
        const time = await new Promise(resolve => requestAnimationFrame(now => setTimeout(() => resolve(now), 0)));
        frames.push(time - stamp); stamp = time;
        if (diagnostics && (!quality.length || stamp - start - quality.at(-1).ms >= 250)) {
          quality.push({ ms: stamp - start, ...diagnostics.read('detail') });
        }
        const stats = body.dskRefinementStats;
        if (!stats || !body.dskTiles.tiles.group.visible) continue;
        const images = stats.imagery;
        if (images) {
          if (!images.baseUncoveredBlocks && images.maxDisplayedLevel >= 0) firstCoarseMs ??= stamp - start;
          selectionTimes.push(images.updateMs);
          maxQueued = Math.max(maxQueued, images.queued + images.inFlight);
          maxUncovered = Math.max(maxUncovered, images.baseUncoveredBlocks);
        }
        const info = renderer.renderer.info.render;
        maxDraws = Math.max(maxDraws, info.calls);
        maxTriangles = Math.max(maxTriangles, info.triangles);
        maxGeometryBytes = Math.max(maxGeometryBytes, stats.cachedBytes ?? 0);
        last = stats;
      }
      observer.disconnect();
      frames.sort((a, b) => a - b);
      selectionTimes.sort((a, b) => a - b);
      return { p50: frames[Math.floor(frames.length * .50)], p95: frames[Math.floor(frames.length * .95)],
        p99: frames[Math.floor(frames.length * .99)], longTasks: long.length, maxLongTask: Math.max(0, ...long),
        firstCoarseMs, pagerP50Ms: selectionTimes[Math.floor(selectionTimes.length * 0.5)],
        pagerP95Ms: selectionTimes[Math.floor(selectionTimes.length * 0.95)], maxDraws, maxTriangles, maxQueued, maxUncovered, maxGeometryBytes, last,
        geometryCut: {
          tiles: body.dskTiles.committed.length,
          declaredErrorsMeters: body.dskTiles.committed.map(tile => tile.geometricError).sort((a, b) => a - b),
          version: body.dskTiles.tiles.rootTileset.asset.tilesetVersion,
        },
        ...(diagnostics ? { p50: null, p95: null, p99: null, longTasks: null, maxLongTask: null,
          first50PercentMs: quality.find(f => f.referencePixels > 1000 && f.meetingTarget / (f.referencePixels - f.residentTransparent) >= .5)?.ms ?? null,
          first90PercentMs: quality.find(f => f.referencePixels > 1000 && f.meetingTarget / (f.referencePixels - f.residentTransparent) >= .9)?.ms ?? null,
          quality } : {}) };
    }, { name, from, to, west, east, span, diagnostics });
    console.log(JSON.stringify({ name, ...metrics, network: categorized([...records].filter(([k]) => !observed.has(k)).map(([, r]) => r)) }));
  }
  await diagnostics?.evaluate(reader => reader.dispose());
  await diagnostics?.dispose();
  if (process.env.ASTEROID_TRACE) writeFileSync(process.env.ASTEROID_TRACE, JSON.stringify([...records.values()]));
  console.log('Profile total', categorized([...records.values()]));
}

async function exerciseReportedView(page, { records, throttle }) {
  if (process.env.ASTEROID_THROTTLE === '1') await throttle();
  const url = new URL(scene);
  url.searchParams.set('view', JSON.stringify(reportedView));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer?.cameraController.trackedBody?.body.name === 'Bennu', null, { timeout: 120000 });
  const reader = await page.evaluateHandle(prepareFrameReadback, { width: 320, height: 200 });
  const { width, height } = page.viewportSize();
  const x = width / 2, y = height / 2;
  try {
    await page.mouse.move(x, y);
    for (const round of ['cold', 'warm']) {
      const seen = new Set(records.keys()), quality = [];
      for (const [dx, dy, wheel] of [[0, 0, -440], [-.21, .07, 0], [.33, -.15, 0], [-.17, -.14, 0], [0, 0, 330]]) {
        if (wheel) await page.mouse.wheel(0, wheel);
        else {
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + dx * width, y + dy * height, { steps: 12 });
          await page.mouse.up();
        }
        for (let sample = 0; sample < 3; sample++) {
          quality.push(await reader.evaluate(async value => {
            await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
            return value.read('detail');
          }));
        }
      }
      console.log(JSON.stringify({ round, quality, network: categorized([...records].filter(([k]) => !seen.has(k)).map(([, r]) => r)) }));
    }
  } finally {
    await reader.evaluate(value => value.dispose());
    await reader.dispose();
  }
}

async function traceInteractiveBennu(page, { records }) {
  // Keep the session on one build while collecting a long trace from a dev server.
  await page.routeWebSocket('**/*', socket => socket.close());
  await openScene(page);
  const [lon, lat] = [59.017, -29.405];
  await pointAt(page, 'Bennu', lon, lat, 0.9);
  await waitForBennuTiles(page);
  const radius = Math.hypot(...(await sample(page, 'Bennu')).hitKm);
  const mb = Number(process.env.ASTEROID_BUDGET_MB ?? 96);
  await page.evaluate(({ mb, scheduleTrace }) => {
    const body = window.renderer.getBodyMesh('Bennu'), visual = body.dskTiles, pager = visual.imagery;
    pager.setOptions({ maxTextureBytes: mb * 2 ** 20 });
    const events = window.__asteroidEvents = [];
    const trace = (object, method, log) => {
      const original = object[method];
      object[method] = function (...args) {
        log(...args);
        return original.apply(this, args);
      };
    };
    trace(pager, 'request', id => events.push({ at: performance.now(), frame: pager.frame, kind: 'request', id }));
    trace(pager, 'releaseTexture', e => events.push({ at: performance.now(), frame: pager.frame, kind: 'release', id: e.id,
      state: e.state, age: pager.frame - e.lastUsed, capacity: pager.pages.capacity,
      ...(window.__asteroidSchedule && events.length < 6000 ? window.__asteroidSchedule : {}) }));
    if (scheduleTrace) trace(pager, 'schedule', (groups, protectedIds) => {
      window.__asteroidSchedule = { groups, protectedIds: [...protectedIds], reservations: [...pager.reserved],
        selection: [...pager.selectionCache.values()], branches: [...pager.order[0].refinement?.branches ?? []] };
    });
    visual.tiles.addEventListener('load-model', ({ tile }) => events.push({ at: performance.now(), kind: 'mesh-load', id: tile.content?.uri }));
    visual.tiles.addEventListener('dispose-model', ({ tile }) => events.push({ at: performance.now(), kind: 'mesh-release', id: tile.content?.uri }));
  }, { mb, scheduleTrace: process.env.ASTEROID_TRACE_SCHEDULE === '1' });
  await pointAt(page, 'Bennu', lon, lat, radius + 0.003);
  const { width, height } = page.viewportSize();
  const x = width * .56, y = height * .53;
  const reader = await page.evaluateHandle(prepareFrameReadback, { width: 320, height: 200 });
  const snapshot = () => page.evaluate(() => {
    const viewer = window.renderer, body = viewer.getBodyMesh('Bennu'), visual = body.dskTiles, pager = visual.imagery;
    return { at: performance.now(), eyeMeters: visual.eye.toArray(), bodyFromView: visual.bodyFromView.toArray(),
      pivot: viewer.cameraController.surfacePivot?.local.toArray(), moving: visual.movingUntil > performance.now(),
      geometry: { ...visual.tiles.stats, committed: visual.committedTiles },
      targetPages: [...pager.selectionCache.values()].map(cut => cut.length), bias: [...pager.detailBias],
      reservations: pager.reserved.size, imagery: pager.stats };
  });
  const phases = [];
  const phase = async (name, action) => {
    const before = await snapshot(), seen = new Set(records.keys());
    await action();
    const after = await snapshot();
    const quality = await reader.evaluate(reader => reader.read('detail'));
    const requests = [...records].filter(([key]) => !seen.has(key)).map(([, row]) => row);
    const frequencies = new Map();
    for (const row of requests.filter(row => network.test(row.url))) {
      frequencies.set(row.url, 1 + (frequencies.get(row.url) ?? 0));
    }
    const repeats = [...frequencies].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
    phases.push({ name, before, after, quality, requests, repeats });
    if (process.env.ASTEROID_VALIDATE_TRACE === '1' && /^(close held|running hold|final hold|pivot held)$/.test(name)) {
      assert.equal(categorized(requests).mesh.requests, 0, name);
      assert.equal(categorized(requests).imagery.requests, 0, name);
      assert.equal(after.imagery.evicted, before.imagery.evicted, name);
      assert.equal(after.imagery.uploadMs, before.imagery.uploadMs, name);
      assert.equal(after.imagery.nativeDecodeMs, before.imagery.nativeDecodeMs, name);
      assert.equal(after.imagery.protectedOverBudgetBytes, 0, name);
    }
    console.log(JSON.stringify({ name, before, after, quality, network: categorized(requests), repeats: repeats.slice(0, 8) }));
  };
  const wait = ms => page.waitForTimeout(ms);
  const drag = async (dx, dy, steps) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps });
    await page.mouse.up();
  };
  try {
    await page.mouse.move(x, y);
    await phase('close', () => wait(5500));
    await phase('close held', () => wait(8000));
    await phase('scroll in', async () => { await page.mouse.wheel(0, -480); await wait(5000); });
    await phase('drag oblique', async () => { await drag(-95, 43, 16); await wait(5000); });
    await phase('slow drag', async () => {
      for (let i = 0; i < 10; i++) { await drag(i % 2 === 0 ? 2 : -2, 1, 4); await wait(140); }
      await wait(3000);
    });
    await phase('running hold', async () => {
      await page.evaluate(() => { window.cosmo.setTimeRate(60); window.cosmo.setPlaying(true); });
      await wait(10000);
    });
    await phase('zoom reversal', async () => {
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, 480);
      await wait(1200);
      await page.mouse.wheel(0, -480);
      await wait(4500);
    });
    await phase('final hold', () => wait(10000));
    if (process.env.ASTEROID_PIVOT === '1') {
      await phase('surface pivot', async () => {
        await page.evaluate(() => {
          const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
          const target = viewer.pickSurface(0, 0).bodyFixedHitKm;
          const local = body.dskTiles.eye.clone().fromArray(target).multiplyScalar(body.scaleFactor);
          const position = body.dskTiles.eye.clone().multiplyScalar(0.001 * body.scaleFactor);
          viewer.cameraController.jumpToSurface(body, { position, target: local, up: position.clone().normalize() });
        });
        await drag(-26, 18, 12);
        await wait(5500);
      });
      assert.ok((await snapshot()).pivot);
      await phase('pivot held', () => wait(6000));
    }
    const events = await page.evaluate(() => window.__asteroidEvents);
    if (process.env.ASTEROID_TRACE) writeFileSync(process.env.ASTEROID_TRACE, JSON.stringify({ phases, events }));
  } finally {
    await reader.evaluate(reader => reader.dispose());
    await reader.dispose();
  }
}

async function prepareFrameReadback({ width, height }) {
  const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
  const { Scene, Group, Mesh, MeshBasicMaterial, WebGLRenderTarget, Vector2 } = await import(threeUrl);
  const viewer = window.renderer, renderer = viewer.renderer;
  const body = viewer.getBodyMesh('Bennu');
  const target = new WebGLRenderTarget(width, height, { depthBuffer: true });
  const silhouette = new MeshBasicMaterial({ color: 0xffffff });
  const reference = new Uint8Array(width * height * 4), actual = new Uint8Array(reference.length);
  const referenceScene = new Scene(), surface = new Scene(), referenceGroup = new Group();
  referenceGroup.matrixAutoUpdate = false;
  referenceScene.add(referenceGroup);
  referenceScene.overrideMaterial = silhouette;
  const size = renderer.getDrawingBufferSize(new Vector2());
  let referenceRoot;
  function read(mode) {
    const visual = body.dskTiles, tiles = visual?.tiles, camera = viewer.camera;
    const root = visual?.models.get(tiles.root);
    const result = { referencePixels: 0, missingGeometry: 0, missingPages: 0 };
    if (!root || !visual.imagery || !tiles.group.visible) return result;
    if (root !== referenceRoot) {
      referenceRoot = root;
      referenceGroup.clear();
      const referenceMesh = root.clone(true);
      referenceMesh.visible = true;
      referenceGroup.add(referenceMesh);
    }
    const previousColor = renderer.getClearColor(silhouette.color.clone());
    const previousAlpha = renderer.getClearAlpha(), previousTarget = renderer.getRenderTarget();
    const previousDebug = visual.imagery.debug;
    const draw = (scene, data) => {
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, data);
    };
    try {
      visual.imagery.debug = mode;
      visual.imagery.debugDetailPixelScale.set(width / size.x, height / size.y);
      surface.clear();
      for (const original of body.getDskDepthMeshes()) {
        const mesh = new Mesh(original.geometry, original.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(original.matrixWorld);
        mesh.frustumCulled = false;
        surface.add(mesh);
      }
      referenceGroup.matrix.copy(tiles.group.matrixWorld);
      referenceGroup.matrixWorldNeedsUpdate = true;
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 0);
      draw(referenceScene, reference);
      draw(surface, actual);
      const detail = mode === 'detail', deltas = {}, levels = {};
      let residentTransparent = 0, coarseFallback = 0, meetingTarget = 0, centerWeight = 0, centerMeeting = 0;
      // Ignore the two-pixel silhouette margin affected by simplification.
      for (let y = 2; y < height - 2; y++) for (let x = 2; x < width - 2; x++) {
        const pixel = (y * width + x) * 4;
        if (![-2 * width, -2, 0, 2, 2 * width].every(offset => reference[pixel + 4 * offset + 3])) continue;
        result.referencePixels++;
        if (!actual[pixel + 3]) { result.missingGeometry++; continue; }
        if (!detail) {
          if (actual[pixel] > 200 && actual[pixel + 1] < 40) result.missingPages++;
          continue;
        }
        const displayed = actual[pixel] - 1, wanted = actual[pixel + 1] - 1;
        if (displayed < 0 && actual[pixel + 2] === 2) { residentTransparent++; continue; }
        const r = Math.hypot(2 * x / width - 1, 2 * y / height - 1);
        const weight = Math.exp(-4 * r * r);
        centerWeight += weight;
        if (displayed < 0 && actual[pixel + 2] === 3) { coarseFallback++; continue; }
        if (displayed < 0) { result.missingPages++; continue; }
        const delta = wanted - displayed;
        deltas[delta] = (deltas[delta] ?? 0) + 1;
        levels[displayed] = (levels[displayed] ?? 0) + 1;
        if (delta <= 0) { meetingTarget++; centerMeeting += weight; }
      }
      return detail ? { ...result, residentTransparent, coarseFallback, levels, deltas, meetingTarget,
        centerFraction: centerWeight ? centerMeeting / centerWeight : null } : result;
    } finally {
      visual.imagery.debug = previousDebug;
      visual.imagery.debugDetailPixelScale.set(1, 1);
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(previousColor, previousAlpha);
    }
  }
  return { read, dispose() { silhouette.dispose(); target.dispose(); } };
}

async function frameCoverage(page) {
  const diagnostics = await page.evaluateHandle(prepareFrameReadback, { width: 240, height: 150 });
  try {
    return await diagnostics.evaluate(async reader => {
      const total = { referencePixels: 0, missingGeometry: 0, missingPages: 0 };
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        const sample = reader.read('residency');
        for (const key of Object.keys(total)) total[key] += sample[key];
      }
      return total;
    });
  } finally {
    await diagnostics.evaluate(reader => reader.dispose());
    await diagnostics.dispose();
  }
}

async function qualifyLeafQueries(page, source) {
  const rays = [];
  const km = point => ({ xKm: point.x, yKm: point.y, zKm: point.z });
  for (let i = 0; i < 96; i++) {
    const z = 1 - 2 * (i + 0.5) / 96, lon = i * Math.PI * (3 - Math.sqrt(5));
    const normal = new Vector3(Math.sqrt(1 - z * z) * Math.cos(lon), Math.sqrt(1 - z * z) * Math.sin(lon), z);
    const tangent = new Vector3(-normal.y, normal.x, 0).normalize();
    const mode = ['radial', 'oblique', 'grazing', 'miss'][i % 4];
    const impact = { radial: 0, oblique: 0.18, grazing: 0.24, miss: 0.32 }[mode];
    const start = normal.clone().multiplyScalar(0.33).addScaledVector(tangent, impact);
    const direction = normal.clone().negate();
    const ray = new Ray(start, direction);
    const nearKm = i % 8 === 4 ? 0.2 : 0, farKm = i % 12 === 0 ? 0.2 : 0.66;
    const expected = source.raycast(ray, DoubleSide, nearKm, farKm).map(hit => hit.distance).sort((a, b) => a - b)
      .filter((distance, index, list) => index === 0 || distance - list[index - 1] > 1e-9);
    rays.push({ mode, expected, ray: { origin: km(start), direction: direction.toArray(), nearKm, farKm } });
  }
  const run = await page.evaluate(async rays => {
    const viewer = window.renderer;
    const body = viewer.getBodyMesh('Bennu'), options = { maxMeshErrorKm: 0.00001, allHits: true };
    viewer.stop();
    body.releaseDskRefinement();
    // A camera-independent cold query must work even after the visual pager is released.
    const signal = new AbortController().signal;
    const aborted = new AbortController();
    const cancelled = body.requestDskIntersections(rays[0], options, aborted.signal).catch(error => error.name);
    const concurrent = rays.slice(0, 3).map(ray => body.requestDskIntersections(ray, options, signal));
    const refused = await body.requestDskIntersections(rays[4], options, signal);
    aborted.abort();
    const first = await Promise.all(concurrent);
    const results = [];
    for (const ray of rays) {
      const before = performance.now();
      const answer = await body.requestDskIntersections(ray, options, signal);
      const nearest = await body.requestDskIntersections(ray, { ...options, allHits: false }, signal);
      results.push({ answer, nearest, elapsed: performance.now() - before });
    }
    const warmBefore = body.dskQuery.residency;
    const repeat = await body.requestDskIntersections(rays.at(-2), options, signal);
    const warmAfter = body.dskQuery.residency;
    const strict = await body.requestDskIntersections(rays[0], { maxMeshErrorKm: 0 }, signal);
    viewer.start();
    return { results, first, repeat, strict, refused, warmBefore, warmAfter, cancelled: await cancelled };
  }, rays.map(probe => probe.ray));
  assert.equal(run.cancelled, 'AbortError');
  assert.equal(run.refused.reason, 'budget');
  assert.equal(run.strict.reason, 'accuracy');
  assert.ok(run.first.every(answer => answer.kind === 'hits' || answer.kind === 'miss'));
  assert.deepEqual(run.repeat, run.results.at(-2).answer);
  assert.deepEqual(run.warmBefore, run.warmAfter);
  assert.ok(run.warmAfter.bytes <= 32 * 2 ** 20);
  const measurements = Object.fromEntries(['radial', 'oblique', 'grazing', 'miss'].map(mode =>
    [mode, { topologyDifferences: 0, errorsMeters: [], latencyMs: [] }]));
  for (const [index, { answer, nearest, elapsed }] of run.results.entries()) {
    const { expected, mode } = rays[index], measurement = measurements[mode];
    assert.ok(answer?.kind === 'hits' || answer?.kind === 'miss', JSON.stringify({ index, answer }));
    assert.equal(answer.metadata.frame, 'IAU_BENNU');
    assert.equal(answer.metadata.coverage, 'complete-ray');
    assert.equal(answer.metadata.source.version, 'ola-v21-ptm-cm-dense-v1');
    assert.equal(nearest.kind, answer.kind);
    if (answer.kind === 'hits') assert.ok(Math.abs(nearest.hits[0].distanceKm - answer.hits[0].distanceKm) < 1e-9);
    if (answer.hits.length !== expected.length) measurement.topologyDifferences++;
    if (answer.hits.length === expected.length) {
      measurement.errorsMeters.push(...answer.hits.map((hit, i) => 1000 * Math.abs(hit.distanceKm - expected[i])));
    }
    measurement.latencyMs.push(elapsed);
  }
  const report = Object.fromEntries(Object.entries(measurements).map(([mode, data]) => {
    const error = data.errorsMeters.sort((a, b) => a - b), latency = data.latencyMs.sort((a, b) => a - b);
    return [mode, { count: error.length, topologyDifferences: data.topologyDifferences,
      p95ErrorMeters: error[Math.floor(error.length * 0.95)] ?? null, maxErrorMeters: error.at(-1) ?? null, p95Ms: latency[22] }];
  }));
  console.log('Browser worker v21 rays vs original mesh', JSON.stringify({ ...report, residency: run.warmAfter }));
  assert.ok(report.radial.p95ErrorMeters < 0.025 && report.oblique.p95ErrorMeters < 0.05);
  assert.equal(report.miss.topologyDifferences, 0);
}

function shadowReceiverProbe(page, size, sample) {
  return page.evaluateHandle(async ({ size, sample }) => {
    const url = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name)).name;
    const THREE = await import(url);
    const viewer = window.renderer, body = viewer.getBodyMesh('Bennu'), renderer = viewer.renderer;
    const shadow = body.dskSolarShadow, geometry = new THREE.BufferGeometry();
    const material = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
    const target = new THREE.WebGLRenderTarget(size, size);
    const pixels = new Uint8Array(size * size * 4);
    const positions = [], locations = [];
    for (const [i, { p, n }] of sample.entries()) {
      const point = new THREE.Vector3(...p).multiplyScalar(1000), normal = new THREE.Vector3(...n);
      const tangent = new THREE.Vector3().crossVectors(normal, new THREE.Vector3(0, 0, 1)).normalize();
      const bitangent = new THREE.Vector3().crossVectors(normal, tangent).normalize();
      for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [1, 1], [-1, 1], [-1, -1]]) {
        positions.push(...point.clone().addScaledVector(tangent, x * 0.003).addScaledVector(bitangent, y * 0.003).toArray());
        locations.push(2 * ((i % size + 0.5 + x * 0.4) / size) - 1,
          2 * ((Math.floor(i / size) + 0.5 + y * 0.4) / size) - 1);
      }
    }
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('sampleLocation', new THREE.Float32BufferAttribute(locations, 2));
    geometry.computeVertexNormals();
    material.onBeforeCompile = shader => {
      shadow.inject(shader, new THREE.Matrix4(), 0);
      shader.vertexShader = 'attribute vec2 sampleLocation;\n' + shader.vertexShader
        .replace('#include <project_vertex>', '#include <project_vertex>\ngl_Position = vec4(sampleLocation, 0.0, 1.0);');
    };
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(mesh, new THREE.DirectionalLight());
    const camera = new THREE.PerspectiveCamera();
    camera.position.z = 500;
    camera.updateMatrixWorld();
    function read(globalOnly = false) {
      const previous = renderer.getRenderTarget();
      const enabled = shadow.local.enabled.value;
      try {
        shadow.setDebug(1);
        if (globalOnly) shadow.local.enabled.value = false;
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
        return Array.from({ length: size * size }, (_, i) => pixels[i * 4]);
      } finally {
        shadow.setDebug(0);
        shadow.local.enabled.value = enabled;
        renderer.setRenderTarget(previous);
      }
    }
    async function timing() {
      const gl = renderer.getContext(), timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      if (!timer || !body.dskTiles.localShadowCasters) return [];
      viewer.stop();
      try {
        const queries = [];
        for (let i = 0; i < 5; i++) {
          shadow.local.enabled.value = false;
          const query = gl.createQuery();
          gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
          shadow.update(renderer, body.dskSun, body.dskTiles.shadowCasters, 'medium', body.dskTiles.localShadowCasters);
          gl.endQuery(timer.TIME_ELAPSED_EXT);
          queries.push(query);
        }
        const ms = [];
        for (const query of queries) {
          const start = performance.now();
          while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) && performance.now() - start < 1500) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (!gl.getParameter(timer.GPU_DISJOINT_EXT) && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
            ms.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
          }
          gl.deleteQuery(query);
        }
        return ms;
      } finally { viewer.start(); }
    }
    return { read, timing, observe() { return { sun: body.dskSun.toArray(), mask: read(), global: read(true),
      stats: shadow.stats, casters: body.dskTiles.localShadowCasters?.length, tiles: body.dskTiles.committedTiles }; },
    dispose() { material.dispose(); geometry.dispose(); target.dispose(); } };
  }, { size, sample });
}

async function closeShadowSequence(page, source) {
  await page.evaluate(() => window.cosmo.setSurfaceBasemap('Bennu', null));
  const lon = 64.67 * Math.PI / 180, lat = -31.9 * Math.PI / 180;
  const normal = new Vector3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
  const east = new Vector3(-Math.sin(lon), Math.cos(lon), 0);
  const north = new Vector3().crossVectors(normal, east);
  const size = 28;
  const sample = [];
  const span = 0.005;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const direction = normal.clone().multiplyScalar(0.2378).addScaledVector(east, span * ((x + 0.5) / size - 0.5))
      .addScaledVector(north, span * ((y + 0.5) / size - 0.5)).normalize();
    const ray = new Ray(direction.clone().multiplyScalar(0.33), direction.negate());
    const hit = source.raycastFirst(ray, DoubleSide);
    assert.ok(hit?.face);
    sample.push({ p: hit.point.toArray(), n: hit.face.normal.toArray() });
  }
  const target = normal.clone().multiplyScalar(0.2378);
  const pose = (range, offset) => target.clone().addScaledVector(east, offset).normalize().multiplyScalar(range).toArray();
  const setPose = async (range, offset) => page.evaluate(({ eye, target, up }) => {
    window.cosmo.setCamera(eye, target, up);
    window.renderer.renderFrame();
  }, { eye: pose(range, offset), target: target.toArray(), up: north.toArray() });
  await pointAt(page, 'Bennu', 64.67, -31.9, 0.35);
  const instant = Date.parse('2000-01-01T12:48:43Z');
  const seek = seconds => page.evaluate(utc => {
    if (!window.__cosmolabe.seek(utc)) throw new Error('Could not set the recording epoch');
    window.renderer.renderFrame();
  }, new Date(instant + 1000 * seconds).toISOString());
  await seek(0);
  await setPose(0.247, -0.023);
  const timeline = await page.evaluate(() => {
    const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
    const recording = Date.parse('2000-01-01T12:48:43Z');
    return Array.from({ length: 37 }, (_, i) => (i - 18) * 300).map(seconds => {
      window.__cosmolabe.seek(new Date(recording + seconds * 1000).toISOString());
      viewer.renderFrame();
      return { seconds, sun: body.dskSun.toArray() };
    });
  });
  const ray = new Ray(new Vector3());
  const isShadowed = p => {
    ray.origin.fromArray(p).addScaledVector(ray.direction, 0.000001);
    return source.raycastFirst(ray, DoubleSide) !== null;
  };
  const mixed = timeline.map(({ seconds, sun }) => {
    ray.direction.fromArray(sun);
    const count = sample.filter(({ p }) => isShadowed(p)).length;
    return { seconds, count, score: Math.abs(count - sample.length / 2) };
  }).sort((a, b) => a.score - b.score)[0];
  assert.ok(mixed.count > 40 && mixed.count < sample.length - 40, JSON.stringify(mixed));
  await seek(mixed.seconds);
  await page.waitForFunction(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    const visual = body.dskTiles;
    return visual?.localShadowCasters?.length && body.dskSolarShadow?.stats.localReady
      && !visual.tiles.stats.queued && !visual.tiles.stats.downloading && !visual.tiles.stats.parsing;
  }, null, { timeout: 60000 });
  // A momentarily empty queue can occur between traversal batches. Wait for
  // the caster cuts themselves to settle before comparing fixed geometry.
  await page.waitForFunction(async () => {
    const body = window.renderer.getBodyMesh('Bennu');
    const shadow = body.dskSolarShadow;
    const { globalRenders, localRenders } = shadow.stats;
    for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
    return shadow.stats.globalRenders === globalRenders && shadow.stats.localRenders === localRenders;
  });
  const reader = await shadowReceiverProbe(page, size, sample);
  const observe = () => reader.evaluate(value => value.observe());
  const series = {};
  const budget = { low: 14, medium: 56, high: 168 };
  let localGpuMs;
  let textureLimit;
  try {
    series.fixed = await reader.evaluate(value => [value.observe(), value.observe()]);
    // Hold the cut for the fixed-Sun camera test. The separate zoom
    // sequence below allows cuts to change as geometry arrives.
    series.motion = await reader.evaluate((value, { eyes, target, up }) => {
      const viewer = window.renderer, tiles = viewer.getBodyMesh('Bennu').dskTiles;
      const update = tiles.update;
      tiles.update = () => true;
      try {
        const observations = [];
        for (const eye of eyes) {
          window.cosmo.setCamera(eye, target, up);
          viewer.renderFrame();
          observations.push(value.observe());
        }
        return observations;
      } finally {
        tiles.update = update;
      }
    }, { eyes: [-0.021, -0.019, -0.025, -0.027, -0.023].map(offset => pose(0.247, offset)),
      target: target.toArray(), up: north.toArray() });
    series.sun = [];
    for (const seconds of [0, 15, 30, 45, 60, 90, 120]) {
      await seek(mixed.seconds + seconds);
      series.sun.push(await observe());
    }
    await seek(mixed.seconds);
    series.lod = [];
    for (const range of [0.3, 0.247, 0.37, 0.247]) {
      await setPose(range, -0.023);
      series.lod.push(await observe());
      await waitForBennuTiles(page);
      series.lod.push(await observe());
    }
    series.quality = [];
    for (const mode of ['low', 'high', 'medium']) {
      await page.evaluate(value => window.renderer.setTerrainShadowMode(value), mode);
      await page.waitForFunction(bytes => window.renderer.getBodyMesh('Bennu').dskSolarShadow.stats.bytes === bytes * 2 ** 20, budget[mode]);
      series.quality.push(await observe());
    }
    // Withhold a replacement cut and advance the Sun during a re-anchor.
    // The last complete window must keep drawing while its guard covers the light motion.
    const pending = await page.evaluate(() => {
      const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
      const shadow = body.dskSolarShadow, renderer = viewer.renderer, sun = body.dskSun.clone();
      const cut = body.dskTiles.shadowCasters;
      const eye = body.dskTiles.eye.clone(), receiver = body.dskTiles.shadowReceiver.clone();
      receiver.addScaledVector(shadow.lightRight, shadow.stats.localWidthMeters * 0.35);
      const axis = shadow.lightUp.clone();
      const before = shadow.stats.localRenders;
      sun.applyAxisAngle(axis, 0.001);
      shadow.prepareLocal(eye, receiver, sun, 'medium', renderer.capabilities.maxTextureSize, 30);
      shadow.update(renderer, sun, cut, 'medium', null);
      const close = shadow.stats;
      sun.applyAxisAngle(axis, 0.1);
      shadow.prepareLocal(eye, receiver, sun, 'medium', renderer.capabilities.maxTextureSize, 30);
      shadow.update(renderer, sun, cut, 'medium', null);
      const far = shadow.stats;
      viewer.renderFrame();
      return { before, close, far };
    });
    assert.ok(pending.close.localReady && pending.close.localRenders === pending.before + 1, JSON.stringify(pending));
    assert.ok(!pending.far.localReady && pending.far.localRenders === pending.close.localRenders, JSON.stringify(pending));
    localGpuMs = await reader.evaluate(value => value.timing());
    textureLimit = await page.evaluate(() => {
      const caps = window.renderer.renderer.capabilities;
      const previous = caps.maxTextureSize;
      caps.maxTextureSize = 512;
      return previous;
    });
    await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow.stats.bytes === 8 * 2 ** 20);
    await page.evaluate(() => window.renderer.setTerrainShadowMode('off'));
    await page.waitForFunction(() => !window.renderer.getBodyMesh('Bennu').dskSolarShadow.stats.bytes);
    await page.evaluate(() => window.renderer.setTerrainShadowMode('medium'));
  } finally {
    if (textureLimit !== undefined) {
      await page.evaluate(limit => { window.renderer.renderer.capabilities.maxTextureSize = limit; }, textureLimit);
    }
    await reader.evaluate(value => value.dispose());
    await reader.dispose();
  }
  const compare = series => {
    let previous = null;
    const flips = [0, 0];
    const wrong = [0, 0];
    const displacements = [[], []];
    for (const row of series) {
      ray.direction.fromArray(row.sun);
      const truth = sample.map(({ p }) => isShadowed(p));
      const values = [row.mask, row.global].map(mask => mask.map(value => value < 128));
      for (let m = 0; m < values.length; m++) for (const [i, value] of values[m].entries()) {
        if (previous && value !== previous.values[m][i] && truth[i] === previous.truth[i]) flips[m]++;
        if (value === truth[i]) continue;
        wrong[m]++;
        const position = new Vector3(...sample[i].p);
        let distance = Infinity;
        for (const [j, expected] of truth.entries()) if (expected === value) {
          distance = Math.min(distance, position.distanceTo(new Vector3(...sample[j].p)));
        }
        if (Number.isFinite(distance)) displacements[m].push(distance * 1000);
      }
      previous = { values, truth };
    }
    return { flips, wrong, displacedP95Meters: displacements.map(values => values.sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? null),
      activeLocal: series.filter(row => row.stats.localReady).length,
      draws: series.map(row => [row.stats.globalRenders, row.stats.localRenders, row.casters, row.tiles]),
      texelsMeters: [...new Set(series.map(row => row.stats.localTexelMeters))] };
  };
  const report = Object.fromEntries(Object.entries(series).map(([name, rows]) => [name, compare(rows)]));
  console.log('Close Bennu fixed receiver masks, local versus global-only', JSON.stringify({ mixed, localGpuMs, ...report }));
  assert.deepEqual(report.fixed.flips, [0, 0]);
  assert.equal(report.motion.flips[0], 0);
  assert.ok(report.motion.activeLocal === series.motion.length);
}

async function reportedShadowPlayback(page) {
  const url = new URL(scene);
  url.searchParams.set('view', JSON.stringify(shadowReportedView));
  await page.goto(url.href);
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 90000 });
  await page.evaluate(() => {
    window.cosmo.setPlaying(false);
    window.renderer.setTerrainShadowMode('medium');
    window.renderer.setImageryLightingMode('simulated');
    window.renderer.timeController.setTime(603);
  });
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow?.stats.localReady);
  await waitForBennuTiles(page);
  const report = await page.evaluate(() => {
    const viewer = window.renderer;
    const shadow = viewer.getBodyMesh('Bennu').dskSolarShadow;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const read = () => {
      viewer.renderFrame();
      context.drawImage(viewer.renderer.domElement, 0, 0, canvas.width, canvas.height);
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const difference = (a, b) => {
      let sum = 0;
      for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]);
      return sum;
    };
    shadow.setDebug(1);
    viewer.stop();
    try {
      let previous = read(), peak = 0, total = 0, active = 0;
      const before = shadow.stats.localRenders;
      for (let i = 1; i <= 120; i++) {
        viewer.timeController.setTime(603 + i / 30);
        const current = read();
        const step = difference(previous, current);
        peak = Math.max(peak, step);
        total += step;
        active += Number(shadow.stats.localReady);
        previous = current;
      }
      return { peak, total, active, draws: shadow.stats.localRenders - before, paused: difference(previous, read()) };
    } finally {
      shadow.setDebug(0);
      viewer.start();
    }
  });
  console.log('Reported Bennu pose at 2× playback', report);
  assert.equal(report.active, 120);
  assert.ok(report.paused < 100, JSON.stringify(report));
  assert.ok(report.draws <= 2, JSON.stringify(report));
  assert.ok(report.total > 1_000 && report.peak < report.total * 0.04, JSON.stringify(report));

  await page.evaluate(() => {
    window.renderer.setTerrainShadowMode('high');
    window.renderer.timeController.setTime(799);
  });
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow?.stats.localReady);
  await waitForBennuTiles(page);
  const fast = await page.evaluate(() => {
    const viewer = window.renderer;
    const shadow = viewer.getBodyMesh('Bennu').dskSolarShadow;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let older, previous, reversals = 0, active = 0;
    shadow.setDebug(1);
    viewer.stop();
    try {
      for (let frame = 0; frame <= 144; frame++) {
        viewer.timeController.setTime(799 + 0.5 * frame);
        viewer.renderFrame();
        active += Number(shadow.stats.localReady);
        context.drawImage(viewer.renderer.domElement, 0, 0, canvas.width, canvas.height);
        const current = context.getImageData(0, 20, canvas.width, canvas.height - 30).data;
        if (older) {
          for (let i = 0; i < current.length; i += 4) {
            const a = previous[i] - older[i], b = previous[i] - current[i];
            if ((a > 16 && b > 16) || (a < -16 && b < -16)) reversals++;
          }
        }
        older = previous;
        previous = current;
      }
      return { reversals, active };
    } finally {
      shadow.setDebug(0);
      viewer.start();
    }
  });
  console.log('Reported Bennu pose at 30× playback, High', fast);
  assert.equal(fast.active, 145);
  assert.ok(fast.reversals < 500, JSON.stringify(fast));
}

async function orbitalShadowPlayback(page, source) {
  const epoch = 10236.18;
  const eye = [0.223, 0.369, -0.243], up = [-0.154, -0.477, -0.865], target = [0, 0, 0];
  const modes = await page.evaluate(({ epoch, eye, up, target }) => {
    const viewer = window.renderer;
    window.cosmo.setPlaying(false);
    window.cosmo.setFrame('body-fixed', 'Bennu');
    window.cosmo.setCamera(eye, target, up);
    window.cosmo.setSurfaceBasemap('Bennu', null);
    viewer.setLightingMode('natural');
    viewer.setImageryLightingMode('simulated');
    viewer.setTerrainShadowMode('high');
    viewer.timeController.setTime(epoch);
    viewer.renderFrame();
    return window.cosmo.getSurfaceBasemaps('Bennu').choices.map(choice => choice.id);
  }, { epoch, eye, up, target });
  await waitForBennuTiles(page);

  // Trace the same v21 receiver positions across time and camera motion.
  // Keep neighboring grid points for estimating the boundary displacement.
  const size = 24;
  const forward = new Vector3(...target).sub(new Vector3(...eye)).normalize();
  const right = forward.clone().cross(new Vector3(...up)).normalize();
  const vertical = right.clone().cross(forward);
  const sample = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const direction = forward.clone().addScaledVector(right, 0.64 * (x / (size - 1) - 0.5))
      .addScaledVector(vertical, 0.62 * (y / (size - 1) - 0.5)).normalize();
    const hit = source.raycastFirst(new Ray(new Vector3(...eye), direction), DoubleSide);
    assert.ok(hit?.face);
    sample.push({ p: hit.point.toArray(), n: hit.face.normal.toArray() });
  }
  const probe = await shadowReceiverProbe(page, size, sample);
  const report = {};
  try {
    for (const [path, distance] of [['global', Math.hypot(...eye)], ['blend', 0.345], ['local', 0.299]]) {
      const camera = eye.map(x => x * distance / Math.hypot(...eye));
      await page.evaluate(({ camera, target, up, epoch }) => {
        window.renderer.timeController.setTime(epoch);
        window.cosmo.setCamera(camera, target, up);
        window.renderer.renderFrame();
      }, { camera, target, up, epoch });
      if (path !== 'global') await page.waitForFunction(() =>
        window.renderer.getBodyMesh('Bennu').dskSolarShadow?.stats.localReady);
      await waitForBennuTiles(page);
      report[path] = await probe.evaluate(async (probe, { path, eye, up, target, epoch }) => {
        const { renderer: viewer, cosmo } = window;
        const body = viewer.getBodyMesh('Bennu'), shadow = body.dskSolarShadow, tiles = body.dskTiles;
        const canvas = document.createElement('canvas');
        canvas.width = 480; canvas.height = 280;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        const observations = {};
        viewer.stop();
        const cut = () => tiles.shadowCut.tiles.map(tile => tile.content?.uri).join(',');
        try {
          for (const rate of [0, 2, 30, 60]) {
            const frames = rate === 0 ? 12 : 60;
            viewer.timeController.setTime(epoch);
            viewer.renderFrame();
            const firstDraw = shadow.renders, beforeCut = cut();
            const refs = [];
            let previous, peak = 0, total = 0, changes = 0;
            let active = 0, cutChanges = 0, minStrength = 1, maxStrength = 0;
            for (let i = 0; i <= frames; i++) {
              const time = epoch + i * rate / 60;
              viewer.timeController.setTime(time);
              if (path === 'global' && rate === 0) cosmo.setCamera(
                eye.map((value, j) => value + (j === 1 ? 0.005 * Math.sin(i / 4) : 0)), target, up);
              shadow.setDebug(1);
              viewer.renderFrame();
              context.drawImage(viewer.renderer.domElement, 0, 0, canvas.width, canvas.height);
              const current = context.getImageData(35, 15, canvas.width - 70, canvas.height - 35).data;
              if (previous) {
                let step = 0;
                for (let j = 0; j < current.length; j += 4) step += Math.abs(current[j] - previous[j]);
                total += step;
                peak = Math.max(peak, step);
                changes += Number(step > 100);
              }
              previous = current;
              const stats = shadow.stats;
              minStrength = Math.min(minStrength, stats.localStrength);
              maxStrength = Math.max(maxStrength, stats.localStrength);
              active += Number(stats.localReady);
              cutChanges += Number(cut() !== beforeCut);
              if (i % (rate === 0 ? 4 : 15) === 0) refs.push({
                et: time, sun: body.dskSun.toArray(), pixels: probe.read(), stats, weights: shadow.uniforms.irregularShadowTimeWeights.value.toArray(),
                epochs: shadow.lightSamples.map(sample => sample.epoch),
              });
            }
            observations[rate] = { active, cutChanges, minStrength, maxStrength, peak, total, changes, refs,
              redraws: shadow.renders - firstDraw, casters: tiles.shadowCasters?.length };
            cosmo.setCamera(eye, target, up);
          }
          return observations;
        } finally {
          shadow.setDebug(0);
          viewer.start();
        }
      }, { path, eye: camera, up, target, epoch });
    }

    // The same projection and global map survive a dolly across the local
    // cutoff in both directions, including while a local cut is streaming.
    const transition = await page.evaluate(async ({ epoch, eye, target, up }) => {
      const { renderer: viewer, cosmo } = window;
      const body = viewer.getBodyMesh('Bennu'), shadow = body.dskSolarShadow;
      const radius = shadow.radiusMeters / 1000;
      const rows = [];
      viewer.timeController.setTime(epoch);
      for (const scale of [1.26, 1.225, 1.219, 1.20, 1.15, 1.08, 1.03, 1.08, 1.15, 1.20, 1.219, 1.225, 1.26]) {
        cosmo.setCamera(eye.map(value => radius * scale * value / Math.hypot(...eye)), target, up);
        await new Promise(requestAnimationFrame);
        viewer.renderFrame();
        rows.push({ scale, ...shadow.stats });
      }
      return rows;
    }, { epoch, eye, target, up });
    assert.ok(transition.every(row => row.globalSize === 3072));
    assert.equal(transition[0].localSize, 0);
    assert.equal(transition.at(-1).localSize, 0);
    assert.ok(transition.some(row => row.localStrength > 0.1 && row.localStrength < 0.9));

    const modesAtRange = [];
    for (const [mode, size] of [['low', 1024], ['medium', 2048], ['high', 3072]]) {
      await page.evaluate(({ eye, up, target, mode, id }) => {
        window.cosmo.setCamera(eye, target, up);
        window.cosmo.setSurfaceBasemap('Bennu', id);
        window.renderer.setTerrainShadowMode(mode);
        window.renderer.renderFrame();
      }, { eye, up, target, mode, id: modes[modesAtRange.length] ?? null });
      await page.waitForFunction(size => {
        const shadow = window.renderer.getBodyMesh('Bennu').dskSolarShadow;
        return shadow.stats.globalSize === size && shadow.stats.localSize === 0;
      }, size);
      await waitForBennuTiles(page);
      modesAtRange.push(await page.evaluate(() => {
        const body = window.renderer.getBodyMesh('Bennu');
        return { ...body.dskSolarShadow.stats, count: body.dskTiles.shadowCasters.length };
      }));
    }
    assert.deepEqual(modesAtRange.map(row => row.bytes / 2 ** 20), [8, 32, 72]);
    assert.ok(modesAtRange[2].count >= modesAtRange[1].count);
    console.log('Orbital Bennu zoom and global quality', JSON.stringify({ transition, modesAtRange }));
  } finally {
    await probe.evaluate(value => value.dispose());
    await probe.dispose();
  }

  const ray = new Ray(new Vector3(), new Vector3());
  const summary = {};
  for (const [path, cases] of Object.entries(report)) {
    summary[path] = {};
    for (const [rate, result] of Object.entries(cases)) {
      let falseShadows = 0, missedShadows = 0, unexpectedFlips = 0;
      let previousReference, previousMask;
      const errors = [];
      for (const frame of result.refs) {
        ray.direction.fromArray(frame.sun);
        const blocked = sample.map(({ p }) => {
          ray.origin.fromArray(p).addScaledVector(ray.direction, 0.000001);
          return !!source.raycastFirst(ray, DoubleSide);
        });
        const mask = frame.pixels.map(value => value < 128);
        const boundary = sample.filter((_, i) => i % size > 0 && blocked[i] !== blocked[i - 1]
          || i >= size && blocked[i] !== blocked[i - size]);
        for (let i = 0; i < sample.length; i++) {
          if (blocked[i] !== mask[i]) {
            if (mask[i]) falseShadows++;
            else missedShadows++;
            const p = new Vector3(...sample[i].p);
            if (boundary.length) errors.push(Math.min(...boundary.map(point => p.distanceTo(new Vector3(...point.p)))) * 1000);
          }
          if (previousMask && mask[i] !== previousMask[i] && blocked[i] === previousReference[i]) unexpectedFlips++;
        }
        previousMask = mask;
        previousReference = blocked;
      }
      errors.sort((a, b) => a - b);
      const { refs, ...counts } = result;
      summary[path][rate] = { ...counts, falseShadows, missedShadows, unexpectedFlips,
        p95BoundaryMeters: errors[Math.floor(errors.length * 0.95)] ?? 0,
        first: refs[0].stats, lastEpochs: refs.at(-1).epochs, lastWeights: refs.at(-1).weights };
      if (path === 'global') {
        assert.equal(result.active, 0);
        assert.equal(result.maxStrength, 0);
        assert.equal(result.cutChanges, 0);
        if (rate === '0') {
          assert.equal(result.redraws, 0);
          assert.equal(unexpectedFlips, 0);
        } else {
          assert.equal(result.redraws, 60);
          assert.ok(result.changes > 53);
          assert.ok(result.peak < result.total * 0.065, JSON.stringify(counts));
        }
      } else if (path === 'blend') {
        assert.ok(result.active > 0 && result.minStrength > 0 && result.maxStrength < 1, JSON.stringify(counts));
      } else {
        assert.equal(result.minStrength, 1);
        assert.ok(result.active > 0);
      }
    }
  }
  console.log('Bennu shadow playback at the 08:39 recording epoch', JSON.stringify(summary));
}

// Native framebuffer replay of the 13:52 report. The earlier visibility
// probes still qualify geometric rays independently of the visible mesh.
// Linear 50% visibility is encoded as 188 in the viewer's sRGB framebuffer.
const halfShadowVisibility = 188;

// Sample difficult pixels from each renderer, a deterministic grid, and real
// shadow boundaries. Trace nine subpixel locations on source and rendered cuts.
async function nativeBennuRayTimeline(page, source, report, sourcePoints, replay) {
  const { width, height, eye, samplePoints, bodyFromView, projection, epochs, paths, localSamples } = report;
  const candidates = samplePoints.map((point, i) => ({ ...point, i })).filter(({ i }) => sourcePoints[i]);
  const reversal = (a, b, c) => Math.sign(c - b) === Math.sign(a - b) ? Math.min(Math.abs(c - b), Math.abs(a - b)) : 0;
  const regions = [];
  const add = (points, group, count, separation = 0) => {
    for (const point of points) {
      if (regions.some(region => region.i === point.i || Math.hypot(point.x - region.x, point.y - region.y) < separation)) continue;
      regions.push({ ...point, group });
      if (--count === 0) break;
    }
  };
  add(candidates.filter(({ x, y }) => x === 132 && y === 493), 'reported', 1);
  add(candidates.filter(({ i }) => i % 71 === 22), 'grid', 12);
  for (const group of ['blended', 'global']) {
    const timeline = paths[group].timeline;
    const ranked = candidates.map(point => ({
      ...point, score: timeline.reduce((count, row, frame) => count + Number(frame >= 2 &&
        reversal(timeline[frame - 2][point.i], timeline[frame - 1][point.i], row[point.i]) > 12), 0),
    })).sort((a, b) => b.score - a.score);
    add(ranked, group, 12, 45);
  }
  const lightRay = new Ray();
  const sourceLit = (point, sun) => {
    lightRay.direction.fromArray(sun).normalize();
    lightRay.origin.copy(point).addScaledVector(lightRay.direction, 0.00006);
    return !source.raycastFirst(lightRay, DoubleSide);
  };
  // Also include both advancing and receding physical shadows. Selecting
  // only unstable raster pixels would bias the trace against real motion.
  for (const lit of [true, false]) add(candidates.filter(({ i }) =>
    sourceLit(sourcePoints[i], epochs[0]) === lit && sourceLit(sourcePoints[i], epochs.at(-1)) !== lit),
  lit ? 'advancing' : 'receding', 6, 45);
  const matrix = new Matrix4().fromArray(bodyFromView);
  const inverseProjection = new Matrix4().fromArray(projection);
  const direction = new Vector3();
  const center = new Vector3(...eye).multiplyScalar(0.001);
  const bundles = regions.map(({ x, y }) => [-1 / 3, 0, 1 / 3].flatMap(v => [-1 / 3, 0, 1 / 3].map(u =>
    direction.set((x + 0.5 + u) * 2 / width - 1, 1 - (y + 0.5 + v) * 2 / height, 0)
      .applyMatrix4(inverseProjection).transformDirection(matrix).toArray())));
  const rendered = await page.evaluate(async ({ eye, bundles, epochs, localSamples, replay }) => {
    const resources = performance.getEntriesByType('resource');
    const moduleUrl = name => resources.find(entry => new URL(entry.name).pathname.endsWith(`/${name}.js`)).name;
    const { MeshBVH } = await import(moduleUrl('three-mesh-bvh'));
    const { Matrix4, Ray, Vector3, DoubleSide } = await import(moduleUrl('three'));
    const trees = new Map();
    const descriptors = casters => casters.map(caster => {
      const { geometry, meshToBody, tileId, errorMeters } = caster;
      let bvh = trees.get(geometry);
      if (!bvh) {
        bvh = new MeshBVH(geometry, { indirect: true });
        trees.set(geometry, bvh);
      }
      return { bvh, meshToBody, inverse: meshToBody.clone().invert(), bounds: geometry.boundingBox, tileId, errorMeters };
    });
    const receiver = descriptors(replay.meshes.receiver);
    const global = descriptors(replay.meshes.global);
    const local = descriptors(replay.meshes.local);
    const trace = (ray, cut, findNearest) => {
      let nearest;
      for (const mesh of cut) {
        transformed.copy(ray).applyMatrix4(mesh.inverse);
        if (!transformed.intersectsBox(mesh.bounds)) continue;
        const hit = mesh.bvh.raycastFirst(transformed, DoubleSide);
        if (!hit) continue;
        hit.point.applyMatrix4(mesh.meshToBody);
        const distance = hit.point.distanceTo(ray.origin);
        if (!nearest || distance < nearest.distance) nearest = { point: hit.point, distance, tileId: mesh.tileId, errorMeters: mesh.errorMeters };
        if (!findNearest) return nearest;
      }
      return nearest;
    };
    const transformed = new Ray(), cast = new Ray(), scene = new Ray(new Vector3(...eye));
    return bundles.map(bundle => {
      const points = bundle.map(d => {
        scene.direction.fromArray(d);
        return trace(scene, receiver, true);
      });
      const cachedLocal = new Map();
      const castOrigin = point => cast.origin.copy(point).addScaledVector(cast.direction, 0.06);
      const localOcclusion = ({ epoch, sun }) => {
        if (!cachedLocal.has(epoch)) {
          cast.direction.fromArray(sun).normalize();
          cachedLocal.set(epoch, points.reduce((lit, point) => {
            if (!point) return lit;
            castOrigin(point.point);
            return lit + Number(!trace(cast, local, false));
          }, 0));
        }
        return cachedLocal.get(epoch);
      };
      const smooth = (lo, hi, value) => {
        const t = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
        return t * t * (3 - 2 * t);
      };
      const projected = new Vector3();
      const lightView = new Matrix4();
      const timeline = epochs.map((sun, frame) => {
        cast.direction.fromArray(sun).normalize();
        let visible = 0, localVisible = 0, valid = 0, blocker;
        for (const [index, receiver] of points.entries()) {
          if (!receiver) continue;
          valid++;
          castOrigin(receiver.point);
          const hit = trace(cast, global, true);
          visible += Number(!hit);
          if (local.length) localVisible += Number(!trace(cast, local, false));
          if (index === 4 && hit) blocker = [hit.tileId, hit.errorMeters, hit.distance];
        }
        const { windows, inset, depthInset, strength } = localSamples[frame];
        let temporal = visible, current = visible, weight = 0;
        const center = points[4]?.point;
        if (center && local.length) for (const window of windows) {
          if (!window || !window.weight) continue;
          const { x, y, z } = projected.copy(center).applyMatrix4(lightView.fromArray(window.projection)).multiplyScalar(0.5).addScalar(0.5);
          const share = strength * window.weight * smooth(0.015, 0.1, Math.min(x, y, 1 - x, 1 - y) - inset) *
            smooth(0, 0.005, window.depthLimit - z - depthInset);
          if (!share) continue;
          weight += share;
          temporal += share * (localOcclusion(window) - visible);
          current += share * (localVisible - visible);
        }
        return { visible, localVisible, valid, blocker, weight, current, temporal };
      });
      return { tile: points[4]?.tileId, point: points[4]?.point.toArray(), timeline };
    });
  }, { eye, bundles, epochs, localSamples, replay });
  const result = { receivers: 0, stableFrames: { blended: 0, global: 0 }, genuineMotion: 0, falseReversals: { blended: 0, global: 0 },
    falseLit: { blended: 0, global: 0 }, falseDark: { blended: 0, global: 0 }, groups: {}, examples: [] };
  const linear = value => value <= 10 ? value / (255 * 12.92) : ((value / 255 + 0.055) / 1.055) ** 2.4;
  for (const [index, region] of regions.entries()) {
    const { i } = region;
    const ground = rendered[index];
    const points = bundles[index].map(d => source.raycastFirst(new Ray(center, new Vector3(...d)), DoubleSide)?.point);
    if (points.some(point => !point) || ground.timeline.some(row => row.valid !== points.length)) continue;
    result.receivers++;
    const truth = epochs.map(sun => points.reduce((sum, point) => sum + Number(sourceLit(point, sun)), 0));
    const group = result.groups[region.group] ??= { receivers: 0, stable: 0, falseReversals: 0, peakReversal: 0,
      longestError: 0, bias: 0, coverage: 0, temporalDifference: 0, boundaryLag: [] };
    group.receivers++;
    let streak = 0;
    const production = paths.blended.timeline.map(row => row[i]);
    if (region.group === 'reported') {
      result.reportedTapPixel = { x: region.x, y: region.y, source: truth.slice(0, 3),
        rendered: ground.timeline.slice(0, 3), blended: production.slice(0, 3),
        global: paths.global.timeline.slice(0, 3).map(row => row[i]) };
    }
    const crossings = (values, threshold) => values.flatMap((value, i) =>
      i > 0 && (value >= threshold) !== (values[i - 1] >= threshold) ? [i] : []);
    const boundary = crossings(truth, 5);
    if (boundary.length === 1 && (production[0] >= halfShadowVisibility) === (truth[0] >= 5)) {
      const observed = crossings(production, halfShadowVisibility);
      group.boundaryLag.push(observed.length ? observed.reduce((a, b) =>
        Math.abs(a - boundary[0]) <= Math.abs(b - boundary[0]) ? a : b) - boundary[0] : null);
    }
    for (let frame = 2; frame < epochs.length; frame++) {
      const renderedFrames = ground.timeline.slice(frame - 2, frame + 1);
      const sourceFrames = truth.slice(frame - 2, frame + 1);
      const direction = Math.sign(sourceFrames[2] - sourceFrames[0]);
      if (direction && direction === Math.sign(renderedFrames[2].visible - renderedFrames[0].visible)) result.genuineMotion++;
      const stable = (sourceFrames[0] === 0 || sourceFrames[0] === points.length) && sourceFrames.every(value => value === sourceFrames[0]);
      if (!stable) { streak = 0; continue; }
      const globalStable = renderedFrames.every(row => row.visible === sourceFrames[0]);
      const blendStable = renderedFrames.every(row => Math.abs(row.current - sourceFrames[0]) < 0.01 &&
        Math.abs(row.temporal - sourceFrames[0]) < 0.01);
      if (!blendStable) streak = 0;
      if (blendStable) {
        const sample = renderedFrames[2], lit = sourceFrames[0] > 0;
        group.stable++;
        group.coverage += sample.weight;
        group.bias += linear(production[frame]) - Number(lit);
        streak = (production[frame] >= halfShadowVisibility) === lit ? 0 : streak + 1;
        group.longestError = Math.max(group.longestError, streak);
      }
      group.temporalDifference += Math.abs(renderedFrames[2].temporal - renderedFrames[2].current) / points.length;
      for (const path of ['blended', 'global']) {
        if (!(path === 'blended' ? blendStable : globalStable)) continue;
        result.stableFrames[path]++;
        const values = paths[path].timeline.slice(frame - 2, frame + 1).map(row => row[i]);
        const magnitude = reversal(...values);
        const falseReversal = magnitude > 12;
        const lit = values[2] >= halfShadowVisibility;
        result.falseLit[path] += Number(lit && sourceFrames[0] === 0);
        result.falseDark[path] += Number(!lit && sourceFrames[0] > 0);
        result.falseReversals[path] += Number(falseReversal);
        if (path === 'blended') {
          group.falseReversals += Number(falseReversal);
          group.peakReversal = Math.max(group.peakReversal, magnitude);
        }
        if (falseReversal && result.examples.filter(example => example.path === path).length < 4 &&
          !result.examples.some(example => example.path === path && example.x === region.x && example.y === region.y)) {
          result.examples.push({ x: region.x, y: region.y, frame, path, group: region.group, tile: ground.tile, point: ground.point,
            source: sourceFrames, rendered: renderedFrames, global: paths.global.timeline.slice(frame - 2, frame + 1).map(row => row[i]),
            blended: production.slice(frame - 2, frame + 1) });
        }
      }
    }
  }
  for (const row of Object.values(result.groups)) {
    row.coverage /= Math.max(row.stable, 1);
    row.bias /= Math.max(row.stable, 1);
    row.temporalDifference /= row.receivers * (epochs.length - 2);
  }
  return result;
}

async function nativeBennuShadowPlayback(page, source) {
  const et = 13872.593600014807;
  const view = {
    ...shadowReportedView,
    time: { kind: 'fixed', source: 'ET', et },
    view: { ...shadowReportedView.view, camera: {
      position: [-0.18072650744448096, 0.07563127867817941, -0.2632990968691306],
      target: [-0.03083726173648495, 0.021659416114750422, 0.023301966170465163],
      up: [-0.8779745345569577, 0.05227311263408396, 0.47584476288495337],
      fov: 59,
    } },
    playback: { playing: false, rate: 60 },
    display: { trajectories: false, labels: false, grid: false, axes: false, sensors: false, sensorLabels: false },
  };
  const dpr = Number(process.env.ASTEROID_DPR ?? 1);
  await page.setViewportSize({ width: Math.round(1968 / dpr), height: Math.round(1080 / dpr) });
  const url = new URL(scene);
  url.searchParams.set('view', JSON.stringify(view));
  await page.goto(url.href);
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 90000 });
  const appearance = await page.evaluate(basemap => {
    window.cosmo.setPlaying(false);
    window.cosmo.setSurfaceBasemap('Bennu', basemap);
    window.renderer.setLightingMode('natural');
    window.renderer.setTerrainShadowMode('high');
    window.renderer.setImageryLightingMode('simulated');
    return window.cosmo.getSurfaceBasemaps('Bennu').selected;
  }, process.env.ASTEROID_BASEMAP === 'neutral' ? null : 'dsk-photography');
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow?.stats.localReady, null, { timeout: 90000 });
  await waitForBennuTiles(page);
  const saveSequence = captures && process.env.ASTEROID_SHADOW_CLIP === '1';
  const gpuBudget = process.env.ASTEROID_SHADOW_GPU_BUDGET?.split(',').map(Number);
  if (gpuBudget) assert.ok(gpuBudget.length === 2 && gpuBudget.every(value => Number.isFinite(value) && value > 0),
    'ASTEROID_SHADOW_GPU_BUDGET takes median and p95 GPU milliseconds');
  if (saveSequence) {
    await page.exposeFunction('saveNativeBennuFrame', (name, index, dataUrl) => {
      writeFileSync(join(captures, `bennu-${name}-${String(index).padStart(3, '0')}.png`), fromDataUrl(dataUrl));
    });
  }
  const replay = await page.evaluateHandle(async ({ et, capture, saveSequence, timeGpu }) => {
    const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
    const { dskTiles: tiles, dskSolarShadow: shadow } = body;
    const renderer = viewer.renderer, input = renderer.domElement;
    const canvas = document.createElement('canvas');
    const width = canvas.width = input.width, height = canvas.height = input.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const x0 = Math.ceil(width * 0.06), y0 = Math.ceil(height * 0.1);
    const w = Math.floor(width * 0.88), h = Math.floor(height * 0.82);
    const read = () => {
      context.drawImage(input, 0, 0);
      return context.getImageData(x0, y0, w, h).data;
    };
    const id = list => list.map(tile => tile.content?.uri).join();
    const cut = () => [id(tiles.committed), id(tiles.shadowCut.tiles), id(tiles.localShadowCut.tiles)].join('|');
    const updateTiles = tiles.update, updateShadow = shadow.update, draw = shadow.draw;
    const paths = {};
    const aboveNative = Math.min(6144, renderer.capabilities.maxTextureSize);
    const frames = 120;
    viewer.stop();
    try {
      const eye = tiles.eye.toArray();
      const camera = viewer.camera, projection = camera.projectionMatrixInverse.elements.slice();
      const bodyFromView = tiles.bodyFromView.elements.slice();
      const samplePoints = [];
      for (let y = 13; y < h; y += 31) for (let x = 13; x < w; x += 31) {
        samplePoints.push({ x: x0 + x, y: y0 + y, pixel: 4 * (y * w + x) });
      }
      samplePoints.push({ x: 132, y: 493, pixel: 4 * ((493 - y0) * w + 132 - x0) });
      const captures = {}, epochs = [], localSamples = [];
      let renderCut, meshes;
      for (const [name, rate, quality, debug] of [
        ['paused', 0, 'high', 1], ['off', 60, 'off', 0],
        ['blended', 60, 'high', 1], ['global', 60, 'high', 1], ['local', 60, 'high', 1],
        ['color', 60, 'high', 0], ['reference', 60, 'high', 1],
        ['slow', 2, 'high', 1], ['high30', 30, 'high', 1], ['medium', 30, 'medium', 1], ['low', 30, 'low', 1],
      ]) {
        const viewOnly = name === 'global' || name === 'reference';
        shadow.setLocalDebug(name === 'local');
        viewer.setTerrainShadowMode(quality);
        viewer.timeController.setTime(et);
        viewer.renderFrame();
        const preparedCut = cut();
        if (name === 'blended') {
          renderCut = preparedCut;
          // Keep the same CPU geometry for the ray evaluation after other
          // quality modes have changed the renderer's active cuts.
          meshes = {
            receiver: tiles.committed.flatMap(tile => tiles.tileCasters.get(tile) ?? []),
            global: tiles.shadowCasters,
            local: shadow.local.casters ?? [],
          };
        }
        if (name === 'global' && preparedCut !== renderCut) throw new Error('Global and blended cuts differ');
        // Hold exact visible meshes and occluders across the controlled passes.
        tiles.update = () => true;
        shadow.update = function (...args) {
          const localSize = this.localSize;
          if (viewOnly) this.localSize = 0;
          try {
            updateShadow.apply(this, args);
          } finally {
            this.localSize = localSize;
          }
        };
        shadow.draw = function (...args) {
          if (name === 'reference' && args[0] === this.global) args[5] = aboveNative;
          return draw.apply(this, args);
        };
        shadow.setDebug(debug);
        let older, prior;
        let reversals = 0, peakDelta = 0, localFrames = 0, cutChanges = 0;
        let localCoverage = 0;
        const draws = [shadow.renders, shadow.localRenders], samples = [], timeline = [];
        for (let frame = 0; frame <= frames; frame += name === 'reference' ? 12 : 1) {
          viewer.timeController.setTime(et + frame * rate / 60);
          viewer.renderFrame();
          const current = read();
          if (name === 'local') localCoverage += samplePoints.filter(({ pixel }) => current[pixel + 1] > 0).length;
          if (name === 'blended' || name === 'global') timeline.push(samplePoints.map(({ pixel }) => current[pixel]));
          if (name === 'blended') {
            epochs.push(body.dskSun.toArray());
            const { irregularShadowTimeWeights: weights, irregularLocalFreshness: freshness,
              irregularLocalInset: inset, irregularLocalDepthInset: depthInset, irregularLocalStrength: strength } = shadow.uniforms;
            localSamples.push({ inset: inset.value, depthInset: depthInset.value, strength: strength.value * freshness.value,
              windows: shadow.localMaps.map((map, slot) => map.enabled.value && {
                weight: weights.value.getComponent(slot), sun: map.direction.toArray(),
                epoch: shadow.lightSamples[slot].epoch,
                projection: map.view.value.elements.slice(), depthLimit: map.depthLimit.value,
              }) });
          }
          if (saveSequence && ['color', 'paused', 'off'].includes(name)) {
            await window.saveNativeBennuFrame(name, frame, canvas.toDataURL('image/png'));
          }
          if (frame % 12 === 0 && debug) {
            const { irregularShadowTimeWeights: weights, irregularLocalFreshness: freshness,
              irregularLocalInset: inset, irregularLocalDepthInset: depthInset } = shadow.uniforms;
            samples.push({ frame, sun: body.dskSun.toArray(), values: samplePoints.map(({ pixel }) => current[pixel]),
              weights: weights.value.toArray(), epochs: shadow.lightSamples.map(sample => sample.epoch),
              freshness: freshness.value, inset: inset.value, depthInset: depthInset.value,
              windows: shadow.localMaps.map(map => map.enabled.value && {
                projection: map.view.value.elements.slice(), depthLimit: map.depthLimit.value,
              }) });
          }
          if (frame === frames && capture && ['color', 'blended', 'reference'].includes(name)) {
            captures[name] = canvas.toDataURL('image/png');
          }
          const { localReady, localStrength } = shadow.stats;
          localFrames += Number(localReady && localStrength > 0);
          cutChanges += Number(cut() !== preparedCut);
          if (prior) {
            let delta = 0;
            for (let i = 0; i < current.length; i += 4) {
              const change = current[i] - prior[i];
              delta += Math.abs(change);
              if (older && Math.abs(change) > 12 && (older[i] - prior[i]) * Math.sign(change) > 12) reversals++;
            }
            peakDelta = Math.max(peakDelta, delta);
          }
          older = prior;
          prior = current;
        }
        paths[name] = { reversals, peakDelta, localFrames, cutChanges, samples, timeline, localCoverage,
          draws: [shadow.renders - draws[0], shadow.localRenders - draws[1]],
          allocatedLocalSizes: shadow.localMaps.map(map => map.target?.width ?? 0), ...shadow.stats };
        // Restore the same prepared local window before the next mode. An
        // Off or Low pass may have released some cached shadow textures.
        tiles.update = updateTiles;
        shadow.update = updateShadow;
        shadow.draw = draw;
      }
      let gpu;
      if (timeGpu) {
        viewer.setTerrainShadowMode('high');
        viewer.timeController.setTime(et);
        shadow.setDebug(0);
        for (let warmup = 0; warmup < 12; warmup++) viewer.renderFrame();
        const gl = renderer.getContext(), timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const device = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
        if (!timer) throw new Error(`GPU timing unavailable on ${device}`);
        const queries = [];
        tiles.update = () => true;
        try {
          for (let frame = 1; frame <= frames; frame++) {
            viewer.timeController.setTime(et + frame);
            const query = gl.createQuery();
            queries.push(query);
            gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
            viewer.renderFrame();
            gl.endQuery(timer.TIME_ELAPSED_EXT);
            if (frame % 12 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          }
          const deadline = performance.now() + 10000;
          while (!gl.getQueryParameter(queries.at(-1), gl.QUERY_RESULT_AVAILABLE) && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 12));
          }
          if (gl.getParameter(timer.GPU_DISJOINT_EXT) || queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))) {
            throw new Error(`Incomplete GPU timing on ${device}`);
          }
          const times = queries.map(query => gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6).sort((a, b) => a - b);
          const percentile = quantile => times[Math.floor((times.length - 1) * quantile)];
          gpu = { device, frames, median: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
        } finally {
          queries.forEach(query => gl.deleteQuery(query));
        }
      }
      return { data: { width, height, eye, paths, captures, samplePoints, projection, bodyFromView, epochs, localSamples, gpu }, meshes };
    } finally {
      tiles.update = updateTiles;
      shadow.update = updateShadow;
      shadow.draw = draw;
      viewer.setTerrainShadowMode('high');
      shadow.setDebug(0);
      shadow.setLocalDebug(false);
      viewer.renderFrame();
      viewer.start();
    }
  }, { et, capture: !!captures, saveSequence, timeGpu: !!gpuBudget });

  const report = await replay.evaluate(result => result.data);

  // Compare the same native pixel coordinates with full-resolution OLA
  // rays. Skip camera rays that miss Bennu and report the remaining sample
  // size. Ray visibility and raster visibility use different surfaces and
  // filters, so compare classifications rather than requiring exact values.
  const matrix = new Matrix4().fromArray(report.bodyFromView);
  const projection = new Matrix4().fromArray(report.projection);
  const eye = new Vector3(...report.eye).multiplyScalar(0.001);
  const cameraRay = new Ray(eye);
  const points = report.samplePoints.map(({ x, y }) => {
    cameraRay.direction.set((x + 0.5) * 2 / report.width - 1, 1 - (y + 0.5) * 2 / report.height, 0)
      .applyMatrix4(projection).transformDirection(matrix);
    return source.raycastFirst(cameraRay, DoubleSide)?.point;
  });
  const lightRay = new Ray();
  const accuracy = {};
  for (const [name, path] of Object.entries(report.paths)) {
    if (!['blended', 'global', 'reference'].includes(name)) continue;
    let count = 0, mismatches = 0, boundarySamples = 0, missedMotion = 0, falseMotion = 0;
    let previous;
    for (const row of path.samples) {
      lightRay.direction.fromArray(row.sun).normalize();
      const current = points.map((point, index) => {
        if (!point) return null;
        lightRay.origin.copy(point).addScaledVector(lightRay.direction, 0.00006);
        const lit = !source.raycastFirst(lightRay, DoubleSide);
        const visible = row.values[index] >= halfShadowVisibility;
        count++;
        mismatches += Number(lit !== visible);
        const prior = previous?.[index];
        if (prior) {
          const boundaryMoved = lit !== prior.lit;
          const rasterChanged = visible !== prior.visible;
          boundarySamples += Number(boundaryMoved);
          missedMotion += Number(boundaryMoved && !rasterChanged);
          falseMotion += Number(!boundaryMoved && rasterChanged);
        }
        return { lit, visible };
      });
      previous = current;
    }
    accuracy[name] = { count, mismatch: mismatches / count, boundarySamples, missedMotion, falseMotion };
  }
  const temporal = await nativeBennuRayTimeline(page, source, report, points, replay).finally(() => replay.dispose());
  const { paths } = report;
  const smoothstep = (value, lo, hi) => {
    const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
    return t * t * (3 - 2 * t);
  };
  // Project the source-qualified visible points into the actual committed
  // windows to estimate where blending can contribute at each sample epoch.
  const localCoverage = paths.blended.samples.map(row => {
    const windows = row.windows.map(window => window && new Matrix4().fromArray(window.projection));
    const position = new Vector3();
    const values = points.flatMap(point => point ? [windows.reduce((sum, projection, slot) => {
      if (!projection) return sum;
      position.copy(point).multiplyScalar(1000).applyMatrix4(projection).multiplyScalar(0.5).addScalar(0.5);
      const { x, y, z } = position;
      const edge = Math.min(x, y, 1 - x, 1 - y);
      return sum + row.weights[slot] * smoothstep(edge - row.inset, 0.015, 0.1) *
        smoothstep(row.windows[slot].depthLimit - z - row.depthInset, 0, 0.005);
    }, 0) * paths.blended.localStrength * row.freshness] : []);
    return { epochs: row.epochs, weights: row.weights,
      mean: values.reduce((a, b) => a + b, 0) / values.length, peak: Math.max(...values) };
  });
  const zoomPoints = points.filter(Boolean).filter((_, index) => index % 3 === 0);
  const zoom = await page.evaluate(async ({ et, points, bodyFromView, eye, targetDistance, halfShadowVisibility }) => {
    const url = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name)).name;
    const THREE = await import(url);
    const { renderer: viewer, cosmo } = window;
    const body = viewer.getBodyMesh('Bennu'), { dskTiles: tiles, dskSolarShadow: shadow } = body;
    const input = viewer.renderer.domElement;
    const canvas = document.createElement('canvas');
    canvas.width = input.width;
    canvas.height = input.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const basis = new THREE.Matrix4().fromArray(bodyFromView);
    const direction = new THREE.Vector3(0, 0, -1).transformDirection(basis);
    const target = new THREE.Vector3(...eye).multiplyScalar(0.001).addScaledVector(direction, targetDistance);
    const up = new THREE.Vector3(0, 1, 0).transformDirection(basis);
    const radial = new THREE.Vector3(...eye).normalize();
    const bodyPoint = new THREE.Vector3();
    const metersToWorld = tiles.tiles.group.matrixWorld;
    const rows = [];
    let previous, evictions = 0;
    const evicted = () => evictions++;
    tiles.tiles.addEventListener('dispose-model', evicted);
    const start = performance.now();
    const geometryRequest = entry => /\/mesh\/r[0-7]*\.glb(?:$|\?)/.test(entry.name);
    viewer.stop();
    try {
      cosmo.setFrame('body-fixed', 'Bennu');
      viewer.timeController.setTime(et);
      viewer.setTerrainShadowMode('high');
      shadow.setDebug(1);
      for (const distance of [0.328, 0.346, 0.365, 0.385, 0.365, 0.346, 0.328, 0.31, 0.30, 0.31, 0.328]) {
        cosmo.setCamera(radial.clone().multiplyScalar(distance).toArray(), target.toArray(), up.toArray());
        const limit = performance.now() + 3000;
        do {
          viewer.renderFrame();
          await new Promise(requestAnimationFrame);
        } while (distance < 0.36 && !shadow.stats.localReady && performance.now() < limit);
        viewer.renderFrame();
        context.drawImage(input, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let comparable = 0, changed = 0;
        const values = points.map((point, i) => {
          bodyPoint.fromArray(point).multiplyScalar(1000).applyMatrix4(metersToWorld).project(viewer.camera);
          if (Math.abs(bodyPoint.x) >= 0.98 || Math.abs(bodyPoint.y) >= 0.98) return null;
          const x = Math.floor((1 + bodyPoint.x) * canvas.width / 2);
          const y = Math.floor((1 - bodyPoint.y) * canvas.height / 2);
          const visibility = pixels[4 * (y * canvas.width + x)];
          if (previous?.[i] != null) {
            comparable++;
            changed += Number((visibility >= halfShadowVisibility) !== (previous[i] >= halfShadowVisibility));
          }
          return visibility;
        });
        previous = values;
        rows.push({ distance, changed, comparable, values, eye: tiles.eye.toArray(),
          broadFilter: shadow.uniforms.irregularLocalBroad.value && shadow.stats.localReady, ...shadow.stats,
          globalCut: tiles.shadowCut.tiles.length, receiverCut: tiles.committed.length, evictions,
          geometryRequests: performance.getEntriesByType('resource').filter(entry =>
            entry.startTime >= start && geometryRequest(entry)).length });
      }
      return rows;
    } finally {
      tiles.tiles.removeEventListener('dispose-model', evicted);
      shadow.setDebug(0);
      viewer.start();
    }
  }, { et, halfShadowVisibility, bodyFromView: report.bodyFromView, eye: report.eye,
    points: zoomPoints.map(point => point.toArray()),
    targetDistance: new Vector3(...view.view.camera.position).distanceTo(new Vector3(...view.view.camera.target)) });
  // A projected point may be behind another rock after a dolly. Qualify
  // the projected receiver from the new eye before attributing a change
  // in screen classification to the shadow window or filter.
  lightRay.direction.fromArray(report.epochs[0]).normalize();
  const zoomTruth = zoomPoints.map(point => {
    lightRay.origin.copy(point).addScaledVector(lightRay.direction, 0.00006);
    return !source.raycastFirst(lightRay, DoubleSide);
  });
  let previousZoom = [];
  for (const row of zoom) {
    const classifications = row.values.map((value, i) => {
      if (value === null) return null;
      cameraRay.origin.fromArray(row.eye).multiplyScalar(0.001);
      cameraRay.direction.subVectors(zoomPoints[i], cameraRay.origin).normalize();
      const hit = source.raycastFirst(cameraRay, DoubleSide);
      return hit && hit.point.distanceToSquared(zoomPoints[i]) <= 0.0001 ** 2 ? value >= halfShadowVisibility : null;
    });
    row.sourceVisible = 0;
    row.sourceMismatch = 0;
    row.sourceFixed = 0;
    row.sourceRegressed = 0;
    classifications.forEach((lit, i) => {
      if (lit === null) return;
      const correct = lit === zoomTruth[i];
      row.sourceVisible++;
      row.sourceMismatch += Number(!correct);
      if (previousZoom[i] != null && previousZoom[i] !== lit) {
        row.sourceFixed += Number(correct);
        row.sourceRegressed += Number(!correct);
      }
    });
    previousZoom = classifications;
    delete row.values;
  }
  const { paused, off, blended, global, color, reference } = report.paths;
  for (const [name, dataUrl] of Object.entries(report.captures)) {
    writeFileSync(join(captures, `bennu-1352-${name}.png`), fromDataUrl(dataUrl));
  }
  console.log('Native Bennu terrain replay', JSON.stringify({ appearance, size: [report.width, report.height],
    eye: report.eye, gpu: report.gpu, accuracy, localCoverage, temporal, zoom,
    modes: Object.fromEntries(Object.entries(report.paths).map(([name, { samples, timeline, ...stats }]) => [name, stats])) }));
  if (gpuBudget) assert.ok(report.gpu.median <= gpuBudget[0] && report.gpu.p95 <= gpuBudget[1],
    `Native GPU frame budget exceeded. ${JSON.stringify(report.gpu)}`);
  assert.ok(report.width >= 1967 && report.height >= 1079);
  assert.ok(new Vector3(...report.eye).distanceTo(new Vector3(...view.view.camera.position).multiplyScalar(1000)) < 0.1);
  assert.equal(paused.reversals, 0);
  assert.ok(off.reversals < 20);
  assert.ok(Object.values(report.paths).every(path => path.cutChanges === 0));
  assert.equal(global.localFrames, 0);
  assert.equal(blended.localFrames, 121);
  assert.ok(color.peakDelta > off.peakDelta, 'Exercise real shadow motion in the color render');
  assert.ok(report.paths.local.localCoverage > 0, 'Exercise normalized local visibility and coverage');
  assert.ok(blended.bytes <= 96 * 2 ** 20, 'Keep High attachment memory within its 96 MiB orbital budget');
  assert.ok(temporal.receivers >= 32 && temporal.stableFrames.blended > 1000 && temporal.genuineMotion > 0 &&
    temporal.groups.blended?.receivers >= 8 && temporal.groups.grid?.receivers >= 8 &&
    temporal.groups.advancing && temporal.groups.receding,
    'Trace stable footprints and actual shadow motion');
  // Allow at most a 50 ms detection budget per display second where all
  // nine rays and both surfaces agree the footprint did not change.
  assert.ok(temporal.falseReversals.blended / temporal.stableFrames.blended < 0.05,
    'Bound reference-confirmed false reversals on difficult native receivers');
  const reportedTap = temporal.reportedTapPixel;
  assert.ok(reportedTap.source.every(value => value === 0) && reportedTap.rendered.every(row => row.visible === 0),
    'The reported overlapping-LOD tap fixture must stay behind a real blocker');
  assert.ok(reportedTap.global[1] <= Math.max(reportedTap.global[0], reportedTap.global[2]) + 12,
    'The reported overlapping-LOD tap must not create a bright pulse');
  const cropArea = Math.floor(report.width * 0.88) * Math.floor(report.height * 0.82);
  assert.ok(color.reversals / (cropArea * (report.epochs.length - 2)) < 1e-6,
    'Limit short visible reversals to one per million displayed terrain-region pixels');
  assert.ok(reference.globalSize >= global.globalSize && accuracy.reference.count > 1000);
  assert.ok(accuracy.blended.mismatch < 0.05 &&
    accuracy.blended.mismatch <= accuracy.reference.mismatch + 0.015, 'Stability must preserve source visibility');
  assert.ok(accuracy.blended.boundarySamples > 10 && accuracy.blended.missedMotion < accuracy.blended.boundarySamples);
  assert.ok(localCoverage.every(row => row.mean > 0.05 && row.peak <= 1));
  assert.ok(report.paths.medium.localFrames > 0 && report.paths.low.localFrames > 0);
  assert.ok(zoom.every(row => row.globalSize === 3072 && row.receiverCut > 0));
  assert.equal(zoom.find(row => row.distance === 0.385).localSize, 0);
  assert.ok(zoom.every(row => row.sourceVisible > 100), 'Check the source visibility of tracked receivers through the dolly');
  assert.ok(zoom.at(-1).localReady && zoom.slice(1).every(row => row.comparable > 100 && row.changed / row.comparable < 0.1),
    'Dolly across the local cutoff without reclassifying a large fraction of the same receivers');
}

async function solarShadowBennu(page) {
  await page.routeWebSocket('**/*', socket => socket.close());
  await openScene(page);
  await pointAt(page, 'Bennu', 25.36, -23.46, 0.95);
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow?.renders > 0);
  await waitForBennuTiles(page);
  const synthetic = await page.evaluate(async () => {
    const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
    const THREE = await import(threeUrl);
    const viewer = window.renderer, renderer = viewer.renderer;
    const shadow = new (viewer.getBodyMesh('Bennu').dskSolarShadow.constructor)(4);
    const sun = new THREE.Vector3(1, 0, 1).normalize();
    const receiver = new THREE.PlaneGeometry(4, 4), caster = new THREE.BoxGeometry(0.6, 1, 1);
    const matrix = new THREE.Matrix4().makeTranslation(0.8, 0, 0.9);
    const identity = new THREE.Matrix4();
    const coverageKey = 0x1000;
    const casters = [
      { geometry: receiver, meshToBody: identity, coverageKey },
      { geometry: caster, meshToBody: matrix, coverageKey: 0x3000, errorMeters: 2 },
    ];
    const bounds = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(0.8, 0, 0.9), new THREE.Vector3(0.6, 1, 1));
    const scene = new THREE.Scene(), size = 128;
    const target = new THREE.WebGLRenderTarget(size, size);
    const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, 1, 8);
    camera.position.z = 5;
    const material = new THREE.MeshStandardMaterial();
    material.onBeforeCompile = shader => shadow.inject(shader, identity, 1, coverageKey);
    scene.add(new THREE.Mesh(receiver, material), new THREE.DirectionalLight());
    const pixels = new Uint8Array(size * size * 4), ray = new THREE.Ray(new THREE.Vector3(), sun);
    const samplePoint = new THREE.Vector3(), hit = new THREE.Vector3();
    const before = renderer.getRenderTarget();
    const gl = renderer.getContext();
    shadow.setDebug(1);
    gl.finish();
    const start = performance.now();
    shadow.update(renderer, sun, casters, 'medium');
    gl.finish();
    const synchronizedMs = performance.now() - start;
    shadow.update(renderer, sun, casters, 'medium');
    const renders = shadow.renders;
    let occluded = 0, disagreements = 0, clear = 0, coincidentParent, uncertainParent, neighboringBlocker;
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
      for (let y = 4; y < size - 4; y++) for (let x = 4; x < size - 4; x++) {
        samplePoint.set(4 * (x + 0.5) / size - 2, 4 * (y + 0.5) / size - 2, 0);
        ray.origin.copy(samplePoint);
        const blocked = ray.intersectBox(bounds, hit) !== null;
        if (blocked) occluded++;
        else clear++;
        if ((pixels[(y * size + x) * 4] < 128) !== blocked) disagreements++;
      }
      // A coarser parent can sit slightly in front of its displayed child.
      // The same offset on a different footprint represents a real blocker.
      const offset = new THREE.Matrix4().makeTranslation(0, 0, 0.08);
      const center = () => {
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(target, size / 2, size / 2, 1, 1, pixels);
        return pixels[0];
      };
      shadow.update(renderer, sun, [{ geometry: receiver, meshToBody: offset, coverageKey: 0x8000, errorMeters: 0.2 }], 'medium');
      coincidentParent = center();
      shadow.update(renderer, sun, [{ geometry: receiver, meshToBody: offset, coverageKey: 0x3000, errorMeters: 0.2 }], 'medium');
      neighboringBlocker = center();
      offset.makeTranslation(0, 0, 0.115);
      shadow.update(renderer, sun, [{ geometry: receiver, meshToBody: offset, coverageKey: 0x8000, errorMeters: 0.2 }], 'medium');
      uncertainParent = center();
    } finally {
      renderer.setRenderTarget(before);
      target.dispose(); material.dispose(); receiver.dispose(); caster.dispose(); shadow.dispose();
    }
    return { clear, occluded, disagreements, renders, synchronizedMs, coincidentParent, uncertainParent, neighboringBlocker };
  });
  assert.ok(synthetic.occluded > 500 && synthetic.clear > 500 && synthetic.disagreements < 70, JSON.stringify(synthetic));
  assert.equal(synthetic.renders, 1, 'An unchanged Sun and caster set produce one depth pass');
  assert.ok(synthetic.coincidentParent > 245 && synthetic.neighboringBlocker < 10 &&
    synthetic.uncertainParent > 50 && synthetic.uncertainParent < 180, JSON.stringify(synthetic));
  console.log('Detached synthetic occluder', synthetic);

  const poses = await page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    const sun = body.dskSun.clone().normalize();
    const tangent = sun.clone().set(-sun.y, sun.x, 0).normalize();
    return [['day', sun], ['grazing', tangent.clone().addScaledVector(sun, 0.08).normalize()],
      ['terminator', tangent], ['night', sun.clone().negate()]].map(([site, dir]) =>
      [site, Math.atan2(dir.y, dir.x) * 180 / Math.PI, Math.asin(dir.z) * 180 / Math.PI]);
  });
  await page.evaluate(() => window.cosmo.setSurfaceBasemap('Bennu', null));
  const sourcePath = process.env.ASTEROID_V21_SOURCE ?? '.cache/near-earth-surfaces/bennu_OLA_v21_PTM_very-high.glb';
  const input = readFileSync(sourcePath);
  assert.equal(createHash('sha256').update(input).digest('hex'),
    '3fb1ab134535ccba6aba92dc33331d6fd6f6a2785ca9f87e89c04f223cca92bb');
  const headerBytes = input.readUInt32LE(12);
  const header = JSON.parse(input.subarray(20, 20 + headerBytes));
  const primitive = header.meshes[0].primitives[0];
  function sourceArray(index, ArrayType, componentType, dimensions) {
    const accessor = header.accessors[index], view = header.bufferViews[accessor.bufferView];
    assert.equal(accessor.componentType, componentType);
    assert.ok(!view.byteStride && !accessor.sparse && view.buffer === 0);
    return new ArrayType(input.buffer, input.byteOffset + 28 + headerBytes + (view.byteOffset ?? 0) +
      (accessor.byteOffset ?? 0), accessor.count * dimensions);
  }
  const source = new BufferGeometry();
  source.setAttribute('position', new BufferAttribute(sourceArray(primitive.attributes.POSITION, Float32Array, 5126, 3), 3));
  source.setIndex(new BufferAttribute(sourceArray(primitive.indices, Uint32Array, 5125, 1), 1));
  assert.equal(source.index.count / 3, 17_866_836);
  const sourceTree = new MeshBVH(source, { indirect: true, strategy: 0 });
  if (process.env.ASTEROID_SHADOW_TEMPORAL === 'native') return nativeBennuShadowPlayback(page, sourceTree);
  if (process.env.ASTEROID_SHADOW_TEMPORAL === 'orbital') return orbitalShadowPlayback(page, sourceTree);
  if (process.env.ASTEROID_SHADOW_TEMPORAL === 'only') {
    if (process.env.ASTEROID_V21_QUERY === '1') await qualifyLeafQueries(page, sourceTree);
    await closeShadowSequence(page, sourceTree);
    await reportedShadowPlayback(page);
    return orbitalShadowPlayback(page, sourceTree);
  }
  const comparisons = [];
  for (const [site, lon, lat] of poses) {
    for (const range of [0.95, 0.30]) {
      await pointAt(page, 'Bennu', lon, lat, range);
      await waitForBennuTiles(page);
      const observation = await page.evaluate(async () => {
        const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
        const THREE = await import(threeUrl);
        const viewer = window.renderer, body = viewer.getBodyMesh('Bennu'), renderer = viewer.renderer, visual = body.dskTiles;
        const shadow = body.dskSolarShadow, sun = body.dskSun.clone(), shadowCasters = visual.shadowCasters;
        const physical = body.getDskMeshes()[0];
        const scene = new THREE.Scene(), size = 112;
        scene.add(new THREE.DirectionalLight());
        const draws = body.getDskDepthMeshes();
        for (const draw of draws) {
          const mesh = new THREE.Mesh(draw.geometry, draw.material);
          mesh.matrixAutoUpdate = false;
          mesh.matrix.copy(draw.matrixWorld);
          scene.add(mesh);
        }
        const target = new THREE.WebGLRenderTarget(size, size);
        const pixels = new Uint8Array(size * size * 4);
        const ndc = new THREE.Vector2(), ray = new THREE.Raycaster(), inverse = visual.tiles.group.matrixWorld.clone().invert();
        const origin = viewer.camera.getWorldPosition(new THREE.Vector3()).applyMatrix4(inverse).multiplyScalar(0.001).toArray();
        const current = renderer.getRenderTarget(), clear = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha();
        const sample = new Map();
        const readMask = key => {
          renderer.setRenderTarget(target);
          renderer.setClearColor(0x000000, 0);
          renderer.render(scene, viewer.camera);
          renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
          for (let y = 14; y < size - 14; y += 3) for (let x = 14; x < size - 14; x += 3) {
            const i = (y * size + x) * 4;
            if (!pixels[i + 3]) continue;
            if (!sample.has(i)) {
              ndc.set(2 * (x + 0.5) / size - 1, 2 * (y + 0.5) / size - 1);
              ray.setFromCamera(ndc, viewer.camera);
              sample.set(i, { direction: ray.ray.direction.transformDirection(inverse).toArray() });
            }
            sample.get(i)[key] = pixels[i];
          }
        };
        const gl = renderer.getContext();
        try {
          const renders = shadow.renders;
          shadow.setDebug(1);
          readMask('v21');
          shadow.suspend();
          readMask('off');
          shadow.update(renderer, sun, [{ geometry: physical.geometry, meshToBody: new THREE.Matrix4().makeScale(1000, 1000, 1000) }], 'medium');
          readMask('v20');
          const gpuMs = [], submitMs = [];
          const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
          // Finish readback first so the timing query measures the shadow pass.
          const queries = [];
          for (let i = 0; i < 6 && timer; i++) {
            shadow.suspend();
            const query = gl.createQuery();
            gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
            const before = shadow.renderMs;
            shadow.update(renderer, sun, shadowCasters, 'medium');
            submitMs.push(shadow.renderMs - before);
            gl.endQuery(timer.TIME_ELAPSED_EXT);
            queries.push(query);
          }
          // The measurements can finish asynchronously without changing the
          // mask or mixing the on/off states from consecutive viewer frames.
          viewer.stop();
          try {
            for (const query of queries) {
              const start = performance.now();
              while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) && performance.now() - start < 1500) {
                await new Promise(resolve => setTimeout(resolve, 5));
              }
              if (!gl.getParameter(timer.GPU_DISJOINT_EXT) && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
                gpuMs.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
              }
              gl.deleteQuery(query);
            }
          } finally {
            viewer.start();
          }
          return { origin, sun: sun.toArray(), sample: [...sample.values()], passes: renders, gpuMs, submitMs,
            casters: shadowCasters.length, casterTriangles: shadowCasters.reduce((sum, caster) => sum + caster.geometry.index.count / 3, 0),
            drawnTiles: visual.committedTiles, cacheBytes: body.dskRefinementStats.cachedBytes };
        } finally {
          shadow.setDebug(0);
          shadow.update(renderer, sun, shadowCasters, 'medium');
          renderer.setRenderTarget(current); renderer.setClearColor(clear, alpha);
          target.dispose();
        }
      });
      const { origin, sun, sample, ...rendering } = observation;
      const cameraRay = new Ray(new Vector3(...origin));
      const solarRay = new Ray(new Vector3(), new Vector3(...sun));
      const results = Object.fromEntries(['off', 'v20', 'v21'].map(key =>
        [key, { falseShadow: 0, missedShadow: 0, partial: 0 }]));
      let lit = 0, blocked = 0, deepNight = 0, missedDeepNight = 0;
      for (const pixel of sample) {
        cameraRay.direction.fromArray(pixel.direction);
        const hit = sourceTree.raycastFirst(cameraRay, DoubleSide);
        if (!hit) continue;
        solarRay.origin.copy(hit.point).addScaledVector(solarRay.direction, 0.000001);
        const occluded = sourceTree.raycastFirst(solarRay, DoubleSide) !== null;
        if (occluded) blocked++; else lit++;
        const alongSun = hit.point.dot(solarRay.direction);
        if (alongSun < 0 && hit.point.lengthSq() - alongSun ** 2 < 0.2 ** 2) {
          deepNight++;
          if (pixel.off >= 128) missedDeepNight++;
        }
        for (const [key, result] of Object.entries(results)) {
          if (pixel[key] !== 0 && pixel[key] !== 255) result.partial++;
          if (pixel[key] < 128 && !occluded) result.falseShadow++;
          if (pixel[key] >= 128 && occluded) result.missedShadow++;
        }
      }
      comparisons.push({ site, range, ...rendering, lit, blocked, deepNight, missedDeepNight, results });
    }
  }
  console.log('Bennu rendered v21 masks vs full source triangle BVH', JSON.stringify(comparisons));
  const dark = comparisons.filter(entry => entry.site === 'night');
  assert.ok(dark.every(({ blocked, deepNight, missedDeepNight, results }) =>
    blocked > 40 && deepNight > 40 && missedDeepNight === 0 && results.v21.missedShadow === 0), JSON.stringify(dark));
  assert.ok(comparisons.filter(entry => entry.site === 'grazing').some(({ lit, blocked }) => lit > 10 && blocked > 10));
  const falseShadows = mode => comparisons.reduce((sum, row) => sum + row.results[mode].falseShadow, 0);
  assert.ok(falseShadows('v21') < falseShadows('v20'), JSON.stringify(comparisons));
  if (process.env.ASTEROID_V21_QUERY === '1') await qualifyLeafQueries(page, sourceTree);
  if (process.env.ASTEROID_SHADOW_TEMPORAL === '1') await closeShadowSequence(page, sourceTree);

  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Bennu imagery', exact: true }).click();
  const basemap = page.getByRole('combobox', { name: 'Basemap', exact: true });
  await pointAt(page, 'Bennu', poses[1][1], poses[1][2], 0.33);
  const display = page.getByRole('button', { name: 'Display', exact: true });
  await display.click();
  const shadowQuality = page.getByRole('combobox', { name: 'Terrain shadows', exact: true });
  const illumination = page.getByRole('combobox', { name: 'Imagery lighting', exact: true });
  for (const [name, lighting] of [['Original photography', 'original'], ['Original photography', 'simulated'],
    ['Normal albedo', 'original'], ['Neutral relief', 'original']]) {
    await basemap.selectOption({ label: name });
    await illumination.selectOption(lighting);
    if (name !== 'Neutral relief') await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
    await waitForBennuTiles(page);
    await page.waitForFunction(() => {
      const stats = window.renderer.getBodyMesh('Bennu').dskRefinementStats.imagery;
      return stats && stats.inFlight + stats.queued === 0;
    });
    await shadowQuality.selectOption('off');
    assert.equal(await shadowQuality.inputValue(), 'off');
    await shadowQuality.selectOption('medium');
    assert.equal(await shadowQuality.inputValue(), 'medium');
    await page.waitForTimeout(750);
    const pair = await page.evaluate(() => {
      const viewer = window.renderer;
      viewer.stop();
      try {
        viewer.setTerrainShadowMode('off');
        const off = window.__cosmolabe.capture();
        viewer.setTerrainShadowMode('medium');
        return [off, window.__cosmolabe.capture()];
      } finally {
        viewer.start();
      }
    });
    const [off, on] = pair.map(fromDataUrl);
    if (captures) {
      const prefix = join(captures, `bennu-${name.split(' ').at(-1)}-${lighting}-shadow`);
      writeFileSync(prefix + '-off.png', off);
      writeFileSync(prefix + '-on.png', on);
    }
    const a = await sharp(off).removeAlpha().raw().toBuffer(), b = await sharp(on).removeAlpha().raw().toBuffer();
    let changed = 0;
    for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i] - b[i]) >= 3) changed++;
    console.log('Natural, terrain shadows on/off', { basemap: name, lighting, changedPixels: changed });
    if (name === 'Original photography' && lighting === 'original') assert.ok(changed < a.length / 3 * 0.005,
      'Only the small neutral fallback areas should respond in this photograph pose');
    else assert.ok(changed > 1000, 'Current sunlight changes the relit surface');
  }
}

async function stationaryBennu(page, records) {
  const url = new URL(scene);
  url.searchParams.set('view', JSON.stringify({ ...reportedView, playback: { playing: false, rate: 1 } }));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.renderer.getBodyMesh('Bennu').dskTiles?.imagery,
    null, { timeout: 120000 });
  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Bennu imagery', exact: true }).click();
  const basemap = page.getByRole('combobox', { name: 'Basemap', exact: true });
  const [lon, lat] = [59.017, -29.405];
  await pointAt(page, 'Bennu', lon, lat, 0.9);
  await waitForBennuTiles(page);
  const radius = Math.hypot(...(await sample(page, 'Bennu')).hitKm);
  const steady = () => page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    const stats = body.dskRefinementStats;
    const images = stats.imagery;
    const tiles = body.dskTiles.tiles.stats;
    return { geometryPending: tiles.queued + tiles.downloading + tiles.parsing,
      requests: Object.fromEntries(body.imageryLayers.map(layer => [layer.id, layer.requests])),
      evicted: images.evicted, decodeMs: images.nativeDecodeMs, uploadMs: images.uploadMs,
      inFlight: images.inFlight, queued: images.queued, displayedLevels: images.displayedLevels,
      budgetLimited: images.budgetLimited, missing: images.baseUncoveredBlocks };
  });
  for (const [basemapName, megabytes] of [['Original photography', 96], ['Normal albedo', 96],
    ['Original photography', 12], ['Normal albedo', 12]]) {
    await basemap.selectOption({ label: basemapName });
    await page.evaluate(megabytes => window.renderer.getBodyMesh('Bennu').dskTiles.imagery.setOptions({ maxTextureBytes: megabytes * 2 ** 20 }), megabytes);
    await pointAt(page, 'Bennu', lon, lat, 0.95);
    await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
    await pointAt(page, 'Bennu', lon, lat, radius + 0.003);
    const startup = performance.now();
    let previous = await steady(), unchanged = 0;
    while (unchanged < 3 && performance.now() - startup < 30_000) {
      await page.waitForTimeout(500);
      const state = await steady();
      unchanged = state.geometryPending === 0 && state.inFlight === 0 && state.queued === 0 && JSON.stringify(state) === JSON.stringify(previous) ? unchanged + 1 : 0;
      previous = state;
    }
    assert.equal(unchanged, 3, JSON.stringify({ basemapName, megabytes, previous }));
    const settledMs = performance.now() - startup;
    if (megabytes === 12) assert.equal(previous.budgetLimited, true);
    const seen = new Set(records.keys());
    const series = [previous];
    for (let interval = 0; interval < 3; interval++) {
      await page.waitForTimeout(10_000);
      series.push(await steady());
    }
    for (const state of series) assert.deepEqual(state, previous, 'No work resumes at the held close pose');
    const duringHold = categorized([...records].filter(([key]) => !seen.has(key)).map(([, r]) => r));
    assert.equal(duringHold.mesh.requests + duringHold.imagery.requests, 0);
    console.log(JSON.stringify({ basemapName, megabytes, settledMs, series, duringHold }));
  }
  await basemap.selectOption({ label: 'Original photography' });
  await pointAt(page, 'Bennu', lon, lat, 0.34);
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
  const beforeMove = await steady();
  for (let offset = 5; offset <= 45; offset += 5) {
    await pointAt(page, 'Bennu', lon + offset, lat, 0.34);
    await page.waitForTimeout(300);
  }
  assert.ok((await steady()).requests['dsk-photography'] > beforeMove.requests['dsk-photography']);
  const shadowPasses = () => page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskSolarShadow.renders);
  const priorPasses = await shadowPasses();
  await page.evaluate(() => { window.cosmo.setTimeRate(60); window.cosmo.setPlaying(true); });
  await page.waitForFunction(prior => window.renderer.getBodyMesh('Bennu').dskSolarShadow.renders > prior, priorPasses);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await basemap.selectOption({ label: 'Normal albedo' });
  const selection = await basemap.inputValue();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  assert.equal(await page.evaluate(() => window.renderer.getBodyMesh('Bennu').surfaceBasemaps.selected), selection);
}

async function nativeInterpolation(page, records) {
  const width = 264, stripes = Buffer.alloc(width * width * 4, 255);
  for (let i = 0; i < width * width; i++) {
    stripes.fill((i % width) % 2 ? 235 : 20, i * 4, i * 4 + 3);
  }
  const tile = await sharp(stripes, { raw: { width, height: width, channels: 4 } }).png().toBuffer();
  await page.route(/\/bennu-cube-(?:albedo|photo)\/tiles\//, route => route.fulfill({ contentType: 'image/png', body: tile }));
  await openScene(page);
  const before = records.size;
  await page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    if (body.dskTiles || !window.cosmo.setImageryInterpolation('Bennu', 'dsk-basemap', 'nearest')
      || body.imageryLayers.find(layer => layer.id === 'dsk-basemap').interpolation !== 'nearest') {
      throw new Error('Hidden-source preference was not accepted before the pager exists');
    }
  });
  assert.equal([...records.values()].slice(before).filter(r => /bennu-cube-/.test(r.url)).length, 0);
  await pointAt(page, 'Bennu', 64.67, -31.9, 0.247);
  await waitForBennuTiles(page);
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.getByRole('combobox', { name: 'Lighting', exact: true }).selectOption('flood');
  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Bennu imagery', exact: true }).click();
  const selector = page.getByRole('combobox', { name: 'Basemap', exact: true });
  const report = [];
  for (const [id, name, initial] of [['dsk-photography', 'Original photography', 'Smooth'], ['dsk-basemap', 'Normal albedo', 'Nearest']]) {
    await selector.selectOption(id);
    await page.waitForFunction(`(${displayedImageryLevel.toString()})('${id}') >= 4`);
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: name + ' details', exact: true }).click();
    const control = page.getByRole('dialog', { name }).getByRole('button', { name: 'Pixel interpolation', exact: true });
    assert.equal((await control.innerText()).trim(), initial);
    const resourceCount = records.size;
    const capturePixels = async () => {
      const png = fromDataUrl(await page.evaluate(() => {
        const imagery = window.renderer.getBodyMesh('Bennu').dskTiles.imagery;
        imagery.debug = 'unlit';
        const image = window.__cosmolabe.capture();
        imagery.debug = 'none';
        return image;
      }));
      const { width, height } = await sharp(png).metadata();
      const pixels = await sharp(png).extract({ left: Math.floor(width / 2) - 40, top: Math.floor(height / 2) - 40,
        width: 80, height: 80 }).ensureAlpha().raw().toBuffer();
      return [...pixels].filter((value, i) => i % 4 === 0 && value > 35 && value < 220).length;
    };
    const first = await capturePixels();
    const next = initial === 'Nearest' ? 'Smooth' : 'Nearest';
    await control.click();
    await page.getByRole('option', { name: next, exact: true }).click();
    assert.equal((await control.innerText()).trim(), next);
    const second = await capturePixels();
    const imageryReads = [...records.values()].slice(resourceCount).filter(r => /bennu-cube-/.test(r.url)).length;
    const [smooth, nearest] = initial === 'Smooth' ? [first, second] : [second, first];
    report.push({ id, smooth, nearest, imageryReads });
    assert.ok(smooth > nearest + 100, JSON.stringify(report));
    assert.equal(imageryReads, 0, JSON.stringify(report));
    await page.keyboard.press('Escape');
  }
  assert.equal(await page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu');
    body.releaseDskRefinement();
    return body.imageryLayers.find(layer => layer.id === 'dsk-photography').interpolation;
  }), 'nearest');
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskTiles?.info('dsk-photography')?.interpolation === 'nearest');
  await openScene(page);
  assert.deepEqual(await page.evaluate(() => window.renderer.getBodyMesh('Bennu').imageryLayers.map(layer => [layer.id, layer.interpolation])),
    [['dsk-basemap', 'smooth'], ['dsk-photography', 'nearest']]);
  console.log('Native cube interpolation readback', report);
}

async function acceptAsteroids(page, errors, requests) {
  const hosted = process.env.ASTEROID_HOSTED_BASE_URL;
  if (hosted) {
    const relative = 'base/near-earth-asteroids.json';
    const datasets = loadDatasets().datasets;
    await page.route(/\/base\/near-earth-asteroids(?:\.json)?$/, async route => {
      const response = await route.fetch();
      const result = rewriteCatalog(await response.json(), relative, datasets, hosted);
      await route.fulfill({ response, json: result.json });
    });
  }
  const asteroidRequests = () => [...requests.values()].filter(r => network.test(r.url));
  console.log('Solar System startup', await openScene(page));
  assert.equal(asteroidRequests().length, 0, 'the solar system starts without asteroid shapes, imagery or tilesets');
  const selectedEarly = await page.evaluate(() => {
    const body = window.renderer.getBodyMesh('Bennu'), api = window.cosmo;
    if (body.dskTiles || api.getSurfaceBasemaps('Moon')) throw new Error('Unexpected surface basemap provider');
    const original = api.getSurfaceBasemaps('Bennu');
    if (original.selected !== 'dsk-photography' || api.setSurfaceBasemap('Bennu', 'invalid')) throw new Error('Invalid default or source accepted');
    if (!api.setSurfaceBasemap('Bennu', 'dsk-basemap')) throw new Error('Basemap selection failed before geometry load');
    const selected = api.getSurfaceBasemaps('Bennu').selected;
    api.setSurfaceBasemap('Bennu', original.selected);
    return selected;
  });
  assert.equal(selectedEarly, 'dsk-basemap');
  assert.equal(asteroidRequests().length, 0, 'selecting a basemap before lazy geometry starts no requests');

  await pointAt(page, 'Bennu', 25.36, -23.46, 1);
  await waitForBennuTiles(page);
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
  const bennu = await sample(page, 'Bennu');
  assert.deepEqual(bennu.layers.filter(l => l.visible).map(l => l.id), ['dsk-photography']);
  assert.ok(!asteroidRequests().some(r => /bennu-cube-albedo|bennu-normal-albedo/.test(r.url)), 'the default never requests albedo');
  const rootNormalsMatch = await page.evaluate(() => {
    const visual = window.renderer.getBodyMesh('Bennu').dskTiles;
    const root = visual.models.get(visual.tiles.root);
    const geometry = root.getObjectByProperty('isMesh', true).geometry;
    const coarse = new geometry.constructor();
    coarse.setIndex(geometry.index);
    coarse.setAttribute('position', geometry.getAttribute('position'));
    coarse.computeVertexNormals();
    const expected = coarse.getAttribute('normal').array;
    return geometry.getAttribute('normal').array.every((value, index) => Math.abs(value - expected[index]) < 1e-6);
  });
  assert.ok(rootNormalsMatch, 'orbital lighting uses normals from the simplified root mesh');
  if (hosted) {
    assert.ok(asteroidRequests().some(r => r.url.startsWith(hosted) && r.url.includes('/bennu-cube-photo/') && r.url.endsWith('.webp')));
    const build = loadDatasets().datasets['irregular-surface/bennu'].build;
    assert.ok(asteroidRequests().some(r => r.url === `${hosted}/irregular-surface/bennu/${build}/mesh/r.glb` && !r.failed));
    const encoding = await page.evaluate(() => {
      const visual = window.renderer.getBodyMesh('Bennu').dskTiles;
      const root = visual.models.get(visual.tiles.root);
      const position = root.getObjectByProperty('isMesh', true).geometry.getAttribute('position');
      return { version: visual.tiles.rootTileset.asset.tilesetVersion, position: position.array.constructor.name };
    });
    assert.deepEqual(encoding, { version: build, position: 'Int16Array' });
    console.log('Bennu public geometry', encoding);
  }
  assert.equal(bennu.frame, 'IAU_BENNU');
  assert.equal(bennu.plates, 196608);
  assert.equal(bennu.source, 'dsk');
  assert.equal(bennu.datum, null);
  assert.equal(bennu.physical.kind, 'hit');
  assert.match(bennu.physical.sourceVersion, /03250mm.*v020/);
  assert.ok(Math.abs(bennu.lat + 23.46) < 0.002 && Math.abs(bennu.lon - 25.36) < 0.002, JSON.stringify(bennu));
  assert.ok(bennu.physical.renderedOffsetKm !== null);
  await page.evaluate(() => {
    const renderer = window.renderer;
    renderer.setProbePin(renderer.pickSurface(0, 0).point);
  });
  const querySource = page.getByLabel('Surface query source', { exact: true });
  await page.getByText(/· OLA v21 PTM$/).waitFor();
  await querySource.selectOption('native');
  await page.getByText(/· bennu_g_03250mm_alt_obj_0000n00000_v020.bds$/).waitFor();
  await page.evaluate(() => window.renderer.setProbePin(null));
  await capture(page, 'bennu-roc-saxum-orbital');
  console.log('Bennu orbital', bennu.tiles, await cost(page));

  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Bennu imagery', exact: true }).click();
  const basemap = page.getByRole('combobox', { name: 'Basemap', exact: true });
  assert.equal(await basemap.inputValue(), 'dsk-photography');
  await page.getByRole('button', { name: 'Original photography details', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Original photography' });
  await details.getByText('Source details', { exact: true }).click();
  await details.getByText('Source resolution', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const { dskTiles } = window.renderer.getBodyMesh('Bennu');
    return dskTiles?.imagery.stats.baseUncoveredBlocks === 0 && dskTiles.imagery.stats.pinnedTextures >= 6;
  });
  const photography = await capture(page, 'bennu-roc-saxum-photo');
  await basemap.selectOption({ label: 'Neutral relief' });
  const relief = await capture(page, 'bennu-roc-saxum-relief');
  assert.notDeepEqual(photography, relief);
  const neutralPick = await sample(page, 'Bennu');
  assert.deepEqual(neutralPick.hitKm, bennu.hitKm);
  await basemap.selectOption({ label: 'Normal albedo' });
  await page.waitForFunction(`(${displayedImageryLevel.toString()})('dsk-basemap') >= 0`);
  if (hosted) assert.ok(asteroidRequests().some(r =>
    r.url.startsWith(hosted) && r.url.includes('/bennu-cube-albedo/') && r.url.endsWith('.webp')));
  assert.deepEqual((await sample(page, 'Bennu')).layers.filter(l => l.visible).map(l => l.id), ['dsk-basemap']);
  await basemap.selectOption({ label: 'Original photography' });

  // The Nightingale source tile centres near 56°N, 42°E. First locate the
  // DSK surface at this direction, then hold a repeatable 3 m radial range.
  await pointAt(page, 'Bennu', 42.193, 55.946, 1.2);
  const site = await sample(page, 'Bennu');
  const radius = Math.hypot(...site.hitKm);
  await pointAt(page, 'Bennu', 42.193, 55.946, radius + 0.003);
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 5`, null, { timeout: 60000 });
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskRefinementStats?.visibleTiles >= 2);
  const close = await sample(page, 'Bennu');
  const eyeRadius = await page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskTiles.eye.length() / 1000);
  assert.ok(Math.abs(eyeRadius - radius - 0.003) < 0.0001, JSON.stringify({ eyeRadius, radius }));
  assert.ok(Math.hypot(...close.hitKm.map((v, i) => v - site.hitKm[i])) < 1e-8);
  assert.ok(close.physical.renderedOffsetKm !== null && close.physical.renderedOffsetKm < 0.005, JSON.stringify(close.physical));
  await capture(page, 'bennu-nightingale-3m');
  console.log('Bennu Nightingale', close.tiles, close.physical, {
    clearanceMeters: (eyeRadius - radius) * 1000,
    photoLevel: await page.evaluate(displayedImageryLevel), ...await cost(page),
  });

  // Move below the expected visual eye-height floor, then let newly committed
  // geometry replace the coarse cut. Check both representations independently.
  const approaches = [[25.36, -23.46], [-104.394115, -31.247623], [-8.190904, -58.602844], [131.288977, -48.059170]];
  let raisedByVisual = 0;
  for (const [az, elevation] of approaches) {
    await pointAt(page, 'Bennu', az, elevation, 0.95);
    const surface = await sample(page, 'Bennu');
    await pointAt(page, 'Bennu', az, elevation, Math.hypot(...surface.hitKm) + 0.001);
    await waitForBennuTiles(page);
    const clearances = await page.evaluate(async () => {
      const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
      const { Raycaster } = await import(threeUrl);
      const viewer = window.renderer, body = viewer.getBodyMesh('Bennu');
      const offset = viewer.camera.position.clone().sub(body.position);
      const eyeKm = offset.length() / body.scaleFactor;
      const outward = offset.normalize();
      const outsideKm = 0.6;
      const ray = new Raycaster(body.position.clone().addScaledVector(outward, outsideKm * body.scaleFactor),
        outward.clone().negate());
      const hit = ray.intersectObjects(body.getDskDepthMeshes(), false)[0];
      const query = viewer.pickSurface(0, 0)?.physical;
      return { eyeKm, renderedKm: hit ? outsideKm - hit.distance / body.scaleFactor : null, physical: query };
    });
    assert.ok(clearances.renderedKm != null && clearances.eyeKm >= clearances.renderedKm + 0.00199, JSON.stringify(clearances));
    if (clearances.renderedKm - Math.hypot(...surface.hitKm) > 0.001) raisedByVisual++;
    console.log('Bennu interactive clearance', { az, elevation, ...clearances });
  }
  assert.ok(raisedByVisual >= 2, 'multiple loaded sites place the rendered surface at least a metre above the pinned DSK');

  // Select the terrain in the reported blurry view, then zoom in along the
  // same ray. A downloaded finer map elsewhere must not satisfy this check.
  const [lon, lat] = [59.017, -29.405];
  await pointAt(page, 'Bennu', lon, lat, 0.9);
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
  const orbitalLevel = await page.evaluate(displayedImageryLevel);
  const target = await sample(page, 'Bennu');
  await pointAt(page, 'Bennu', lon, lat, Math.hypot(...target.hitKm) + 0.025);
  const minimumLevel = 4;
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= ${minimumLevel}`, null, { timeout: 60000 });
  console.log('Bennu shared direction refinement', { orbitalLevel, closeLevel: await page.evaluate(displayedImageryLevel) });
  if (captures) {
    await waitForBennuTiles(page);
    await capture(page, 'bennu-close-photography');
    await basemap.selectOption({ label: 'Normal albedo' });
    await page.waitForFunction(`(${displayedImageryLevel.toString()})('dsk-basemap') >= ${minimumLevel}`);
    await capture(page, 'bennu-close-albedo');
    await basemap.selectOption({ label: 'Original photography' });
  }

  // A tilt can reveal new tiles, but a patch that stays in view should keep
  // its rendered mesh while the camera pivots at the same position.
  await pointAt(page, 'Bennu', 0, Math.atan2(0.1, 0.46) * 180 / Math.PI, Math.hypot(0.46, 0.1));
  await waitForBennuTiles(page);
  const stablePatch = await page.evaluate(async () => {
    const renderer = window.renderer;
    const body = renderer.getBodyMesh('Bennu');
    const tiles = body.dskTiles.tiles;
    const ray = renderer._surfaceRaycaster;
    const camera = tiles.cameras[0];
    ray.setFromCamera({ x: 0, y: 0 }, camera);
    ray.far = Infinity;
    const patch = ray.intersectObjects(body.getDskDepthMeshes(), false)[0];
    if (!patch) return false;
    for (let step = 0; step < 20; step++) {
      const offset = Math.sin(2 * Math.PI * step / 20) * 0.16;
      window.cosmo.setCamera([0.46, 0, 0.1], [0, offset, offset * 0.5], [0, 0, 1]);
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      ray.setFromCamera(patch.point.clone().project(camera), camera);
      ray.far = Infinity;
      if (ray.intersectObjects(body.getDskDepthMeshes(), false)[0]?.object !== patch.object) return false;
    }
    return true;
  });
  assert.ok(stablePatch, 'Bennu retains the same visible patch during a tilt');

  // Warm one hemisphere, then inspect the visible surface during a turn to
  // the other side and back, while higher resolution tiles are still arriving.
  await pointAt(page, 'Bennu', 90, -20, 0.36);
  await waitForBennuTiles(page);
  for (const lon of [-90, 90]) {
    await pointAt(page, 'Bennu', lon, -20, 0.36);
    const coverage = await frameCoverage(page);
    assert.ok(coverage.referencePixels > 10_000, JSON.stringify(coverage));
    assert.equal(coverage.missingGeometry, 0, `Bennu geometry coverage during turn to ${lon}°`);
    assert.equal(coverage.missingPages, 0, `Bennu imagery residency during turn to ${lon}°`);
    console.log('Bennu coverage during turn', lon, coverage);
  }
  // Release the deferred physical shape, retaining the bounded visual cache.
  await pointAt(page, 'Bennu', 42, 55, 2500);
  await page.waitForFunction(() => !window.renderer.getBodyMesh('Bennu').hasModel);
  assert.ok(await page.evaluate(() => window.renderer.getBodyMesh('Bennu').suspendedDskRefinementAt !== null));
  assert.notEqual((await sample(page, 'Bennu')).source, 'ellipsoid');
  console.log('Network through Bennu end', categorized([...requests.values()]));
  console.log('Distant view', await cost(page));

  await pointAt(page, 'Ryugu', 92.5, -8.3, 1.8);
  await page.waitForFunction(() => window.renderer.getBodyMesh('Ryugu').imageryLayers[0]?.status === 'ok');
  const ryugu = await sample(page, 'Ryugu');
  assert.equal(ryugu.frame, 'RYUGU_FIXED');
  assert.equal(ryugu.plates, 200000);
  assert.equal(ryugu.source, 'dsk');
  assert.ok(Math.abs(ryugu.lat + 8.3) < 0.002 && Math.abs(ryugu.lon - 92.5) < 0.002);
  await capture(page, 'ryugu-urashima-orbital');
  console.log('Ryugu orbital', await cost(page));
  assert.deepEqual(errors, []);
  await page.close();

  const synthetic = await makePage();
  console.log('Checking synthetic Bennu registration');
  const test = synthetic.page;
  await test.route(/\/base\/near-earth-asteroids(?:\.json)?$/, async route => {
    const response = await route.fetch();
    const catalog = await response.json();
    const geometry = catalog.items.find(item => item.name === 'Bennu').geometry;
    geometry.baseMap = '../textures/bennu-normal-albedo.webp';
    delete geometry.surfaceBasemaps;
    const refinement = geometry.refinement;
    delete refinement.defaultBasemap;
    for (const layer of refinement.imagery) {
      delete layer.basemap;
      const product = layer.id === 'dsk-photography' ? 'photo' : 'albedo';
      layer.type = 'xyz';
      layer.url = '../data/bennu-surface/' + product + '/{z}/{x}/{y}.webp';
      layer.maxLevel = 6;
    }
    await route.fulfill({ response, json: catalog });
  });
  await test.route(/\/bennu-normal-albedo\.webp$/, async route => {
    // Static map pixel x=0 is 0°E. Pack the fixture in that convention.
    const input = await syntheticRaster(128, 64, -180, 90, 360 / 128, 180 / 64);
    const raw = await sharp(input).raw().toBuffer();
    const shifted = Buffer.alloc(raw.length);
    const halfRow = 64 * 4;
    for (let row = 0; row < 64; row++) {
      const origin = row * halfRow * 2;
      raw.copy(shifted, origin + halfRow, origin, origin + halfRow);
      raw.copy(shifted, origin, origin + halfRow, origin + halfRow * 2);
    }
    await route.fulfill({ contentType: 'image/png', body: await sharp(shifted, { raw: { width: 128, height: 64, channels: 4 } }).png().toBuffer() });
  });
  const tileImages = new Map();
  await test.route(/\/(?:albedo|photo)\/\d+\/\d+\/\d+\.webp$/, async route => {
    const [layer, z, x, y] = /\/(albedo|photo)\/(\d+)\/(\d+)\/(\d+)\.webp$/.exec(route.request().url()).slice(1);
    const key = [layer, z, x, y].join('/');
    const width = 180 / 2 ** Number(z);
    if (!tileImages.has(key)) tileImages.set(key, layer === 'photo'
      ? sharp({ create: { width: 256, height: 256, channels: 4, background: { r: 20, g: 220, b: 240, alpha: 1 } } }).png().toBuffer()
      : syntheticRaster(256, 256, -180 + Number(x) * width, 90 - Number(y) * width, width / 256, width / 256));
    await route.fulfill({ contentType: 'image/png', body: await tileImages.get(key) });
  });
  await openScene(test);
  await pointAt(test, 'Bennu', 34, 35, 1);
  await test.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
  // Flood keeps the synthetic readback independent of the Sun's incidence.
  await test.getByRole('button', { name: 'Display', exact: true }).click();
  await test.getByRole('combobox', { name: 'Lighting', exact: true }).selectOption('flood');
  const poses = [[34, 35], [-34, 35], [32, -40], [177, 25], [-177, 25], [62, 75]];
  const expected = [[0], [1], [2], [0, 1], [0, 1], [1, 2]];
  for (let i = 0; i < poses.length; i++) {
    await pointAt(test, 'Bennu', ...poses[i], 1.1);
    await test.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
    const rgb = await centerColor(test);
    assert.ok(Math.min(...expected[i].map(c => rgb[c])) > Math.max(...rgb.filter((_, c) => !expected[i].includes(c))) + 20,
      `fragment at ${poses[i]} expected channels ${expected[i]}; got ${rgb}`);
  }

  // A failed child cannot displace the renderable root, even when the
  // optimized upstream traversal treats the child's request as finished.
  await test.route(/\/mesh\/r[0-7]+\.glb$/, route => route.fulfill({ status: 503 }));
  await openScene(test);
  await pointAt(test, 'Bennu', 25.36, -23.46, 0.36);
  await test.waitForFunction(() => {
    const dsk = window.renderer.getBodyMesh('Bennu').dskTiles;
    return dsk?.tiles.stats.failed > 0 && dsk.imagery?.stats.pinnedTextures >= 6;
  });
  assert.equal((await sample(test, 'Bennu')).tiles?.visibleTiles, 1);
  const failedChild = await frameCoverage(test);
  assert.ok(failedChild.referencePixels > 10_000);
  assert.equal(failedChild.missingGeometry, 0);
  assert.equal(failedChild.missingPages, 0);
  console.log('Bennu failed-child coverage', failedChild);

  // A cold geometry outage keeps the independent physical DSK. Both imagery
  // status and pixels fall back to neutral relief when the coarse map fails.
  await test.route(/(?:bennu-surface(?:-v21)?|irregular-surface\/bennu)\/.*tileset\.json$/, route => route.abort());
  await test.route(/\/bennu-normal-albedo\.webp$/, route => route.abort());
  await openScene(test);
  await pointAt(test, 'Bennu', 25.36, -23.46, 1);
  await test.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskBaseMap?.info.status === 'failed');
  const fallback = await sample(test, 'Bennu');
  assert.equal(fallback.source, 'dsk');
  assert.equal(fallback.physical.kind, 'hit');
  assert.equal(fallback.tiles?.visibleTiles ?? 0, 0);
  assert.deepEqual(synthetic.errors, []);

  const retry = await makePage();
  let attempts = 0, releaseRetry;
  const allowRetry = new Promise(resolve => { releaseRetry = resolve; });
  await retry.page.route(/bennu_g_03250mm[^/]+\.bds(?:\.gz)?$/, async route => {
    if (++attempts === 1) return route.fulfill({ status: 503 });
    await allowRetry;
    return route.continue();
  });
  await retry.page.route(/\/bennu-cube-(?:photo|albedo)\/.*\.webp$/, route => route.fulfill({ status: 503 }));
  try {
    await openScene(retry.page);
    await pointAt(retry.page, 'Bennu', 25.36, -23.46, 1);
    await retry.page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskTiles?.tiles.group.visible);
    assert.equal(await retry.page.evaluate(() => window.renderer.getBodyMesh('Bennu').hasModel), false);
    releaseRetry();
    await retry.page.waitForFunction(() => {
      const body = window.renderer.getBodyMesh('Bennu');
      return body.hasModel && body.dskTiles.tiles.group.visible && body.dskTiles.imagery.stats.failedTiles > 0;
    });
    assert.equal(attempts, 2);
    assert.equal((await sample(retry.page, 'Bennu')).physical.kind, 'hit');
    assert.deepEqual(retry.errors, []);
    console.log('Bennu visual root precedes transient DSK recovery. Photo outage leaves neutral relief.');
  } finally {
    releaseRetry();
    await retry.page.close();
  }
}

try {
  const { page, errors } = await makePage();
  const trace = await networkTrace(page);
  if (process.env.ASTEROID_INTERACTIVE === '1') {
    await traceInteractiveBennu(page, trace);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_REPORTED_VIEW === '1') {
    await exerciseReportedView(page, trace);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_PROFILE === '1') {
    await profileOrbit(page, trace);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_SHADOW === '1') {
    await solarShadowBennu(page);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_PROXY === '1') {
    await acceptDskProxies(page);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_RYUGU === '1') {
    await ryuguBaseline(page);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_INTERPOLATION === '1') {
    await nativeInterpolation(page, trace.records);
    assert.deepEqual(errors, []);
  } else if (process.env.ASTEROID_STATIONARY === '1') {
    await stationaryBennu(page, trace.records);
    assert.deepEqual(errors, []);
  } else await acceptAsteroids(page, errors, trace.records);
} finally {
  await browser.close();
}
