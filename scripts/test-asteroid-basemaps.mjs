#!/usr/bin/env node
// Solar System browser acceptance. Run against a viewer with local or hosted products.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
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
const network = /\/near-earth-surfaces(?:\/|-[^/]+\/).*\.bds(?:\.gz)?$|\/bennu(?:-surface\/|-cube-(?:photo|albedo)\/|-normal-albedo)|\/ryugu-normal-albedo|\/irregular-surface\/bennu\//;
const fromDataUrl = url => Buffer.from(url.split(',')[1], 'base64');

async function makePage() {
  const page = await browser.newPage({ viewport: small ? { width: 800, height: 600 } : { width: 1280, height: 800 } });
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
  return page.evaluate(() => {
    const { durationMs } = window.__cosmolabe.assetSummary;
    window.cosmo.setPlaying(false);
    if (!window.__cosmolabe.seek('2000-01-01T11:58:55.816Z')) throw new Error('Could not set the benchmark epoch');
    window.cosmo.setLayer('trajectories', false);
    window.cosmo.setLayer('labels', false);
    const gl = window.renderer.renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return { durationMs, gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
  });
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

// Resource timing alone also counts tiles that never replace a visible parent.
function displayedImageryLevel(layerId = 'dsk-basemap') {
  const renderer = window.renderer;
  const body = renderer?.getBodyMesh('Bennu');
  const direction = renderer?.pickSurface(0, 0)?.bodyFixedHitKm;
  if (!direction || !body?.dskTiles?.tiles.group.visible) return -1;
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
  if (productPath) await page.route(/\/bennu-surface\/(tileset\.json|mesh\/[^/]+\.glb)$/, route => {
    const path = /\/bennu-surface\/(.*)$/.exec(route.request().url())[1];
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
  const legs = [
    ['orbital-arrival', 0.95, 0.95, 0, 0, 3500], ['orbital-cold', 0.95, 0.95, 0, 360, 6000],
    ['orbital-warm', 0.95, 0.95, 0, 360, 6000], ['close-cold', 0.38, 0.38, 0, 360, 6000],
    ['close-warm', 0.38, 0.38, 0, 360, 6000], ['zoom-out', 0.38, 25, 0, 0, 3000],
    ['zoom-return', 25, 0.38, 0, 0, 3000], ['oblique', 0.315, 0.315, 25, 85, 6200],
    ['jump-back', 0.30, 0.30, -100, -100, 3500], ['return', 0.315, 0.315, 85, 85, 3500],
  ];
  const selected = process.env.ASTEROID_PROFILE_LEGS?.split(',');
  for (const [name, from, to, west, east, span] of legs) {
    if (selected && !selected.includes(name)) continue;
    if (name === 'zoom-out' && process.env.ASTEROID_PRESSURE === '1') {
      await page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskTiles?.imagery?.setOptions({
        maxTextureBytes: 32 * 2 ** 20,
      }));
    }
    const observed = new Set(records.keys());
    const metrics = await page.evaluate(async ({ name, from, to, west, east, span }) => {
      const renderer = window.renderer, body = renderer.getBodyMesh('Bennu');
      const long = [];
      const observer = new PerformanceObserver(list => long.push(...list.getEntries().map(entry => entry.duration)));
      observer.observe({ type: 'longtask' });
      const frames = [], start = performance.now();
      let stamp = start, firstCoarseMs = null, firstUsefulMs = null, maxDraws = 0, maxTriangles = 0;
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
        const stats = body.dskRefinementStats;
        if (!stats || !body.dskTiles.tiles.group.visible) continue;
        const images = stats.imagery;
        if (images) {
          if (!images.baseUncoveredBlocks && images.maxDisplayedLevel >= 0) firstCoarseMs ??= stamp - start;
          if (images.maxDisplayedLevel >= (range < 0.5 ? 4 : 1)) firstUsefulMs ??= stamp - start;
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
      return { p50: frames[Math.floor(frames.length * .50)], p95: frames[Math.floor(frames.length * .95)],
        p99: frames[Math.floor(frames.length * .99)], longTasks: long.length, maxLongTask: Math.max(0, ...long),
        firstCoarseMs, firstUsefulMs, maxDraws, maxTriangles, maxQueued, maxUncovered, maxGeometryBytes, last };
    }, { name, from, to, west, east, span });
    console.log(JSON.stringify({ name, ...metrics, network: categorized([...records].filter(([k]) => !observed.has(k)).map(([, r]) => r)) }));
  }
  if (process.env.ASTEROID_TRACE) writeFileSync(process.env.ASTEROID_TRACE, JSON.stringify([...records.values()]));
  console.log('Profile total', categorized([...records.values()]));
}

async function frameCoverage(page) {
  return page.evaluate(async () => {
    const threeUrl = performance.getEntriesByType('resource').find(entry => /\/three\.js\?/.test(entry.name))?.name;
    const { Scene, Group, Mesh, MeshBasicMaterial, WebGLRenderTarget } = await import(threeUrl);
    const viewer = window.renderer;
    const renderer = viewer.renderer;
    const body = viewer.getBodyMesh('Bennu');
    const visual = body.dskTiles, tiles = visual.tiles, camera = tiles.cameras[0];
    const [width, height] = [240, 150];
    const target = new WebGLRenderTarget(width, height, { depthBuffer: true });
    const silhouette = new MeshBasicMaterial({ color: 0xffffff });
    const reference = new Uint8Array(width * height * 4), actual = new Uint8Array(reference.length);
    const referenceScene = new Scene(), surface = new Scene(), referenceGroup = new Group();
    const root = visual.models.get(tiles.root);
    referenceGroup.matrixAutoUpdate = false;
    referenceGroup.matrix.copy(tiles.group.matrixWorld);
    referenceGroup.add(root.clone(true));
    referenceGroup.children[0].visible = true;
    referenceScene.add(referenceGroup);
    referenceScene.overrideMaterial = silhouette;
    const previousColor = renderer.getClearColor(silhouette.color.clone());
    const previousAlpha = renderer.getClearAlpha(), previousTarget = renderer.getRenderTarget();
    const draw = (scene, data) => {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 0);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, data);
    };
    let referencePixels = 0, missingGeometry = 0, missingPages = 0;
    try {
      visual.imagery.debug = 'residency';
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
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
        draw(referenceScene, reference);
        draw(surface, actual);
        // Ignore the two-pixel silhouette margin where genuine simplification
        // may change the outline. White/red/yellow are debug output only.
        for (let y = 2; y < height - 2; y++) for (let x = 2; x < width - 2; x++) {
          const pixel = (y * width + x) * 4;
          if (![-2 * width, -2, 0, 2, 2 * width].every(offset => reference[pixel + 4 * offset + 3])) continue;
          referencePixels++;
          if (!actual[pixel + 3]) missingGeometry++;
          else if (actual[pixel] > 200 && actual[pixel + 1] < 40) missingPages++;
        }
      }
    } finally {
      visual.imagery.debug = 'none';
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(previousColor, previousAlpha);
      silhouette.dispose();
      target.dispose();
    }
    return { referencePixels, missingGeometry, missingPages };
  });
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

  await pointAt(page, 'Bennu', 25.36, -23.46, 1);
  await waitForBennuTiles(page);
  await page.waitForFunction(`(${displayedImageryLevel.toString()})() >= 0`);
  const bennu = await sample(page, 'Bennu');
  if (hosted) for (const source of ['bennu-cube-photo', 'bennu-cube-albedo']) {
    assert.ok(asteroidRequests().some(r => r.url.startsWith(hosted) && r.url.includes('/' + source + '/') && r.url.endsWith('.webp')),
      `loaded actual public pages for ${source}`);
  }
  assert.equal(bennu.frame, 'IAU_BENNU');
  assert.equal(bennu.plates, 196608);
  assert.equal(bennu.source, 'dsk');
  assert.equal(bennu.datum, null);
  assert.equal(bennu.physical.kind, 'hit');
  assert.match(bennu.physical.sourceVersion, /03250mm.*v020/);
  assert.ok(Math.abs(bennu.lat + 23.46) < 0.002 && Math.abs(bennu.lon - 25.36) < 0.002, JSON.stringify(bennu));
  assert.ok(bennu.physical.renderedOffsetKm !== null);
  await capture(page, 'bennu-roc-saxum-orbital');
  console.log('Bennu orbital', bennu.tiles, await cost(page));

  await page.getByRole('button', { name: 'Surface layers', exact: true }).click();
  await page.getByRole('button', { name: 'Bennu imagery', exact: true }).click();
  const albedo = page.getByRole('checkbox', { name: 'Show Normal albedo', exact: true });
  const photo = page.getByRole('checkbox', { name: 'Show PolyCam photographic mosaic', exact: true });
  await albedo.uncheck();
  await page.waitForFunction(() => {
    const { dskTiles } = window.renderer.getBodyMesh('Bennu');
    return dskTiles?.imagery.stats.baseUncoveredBlocks === 0 && dskTiles.imagery.stats.pinnedTextures >= 6;
  });
  const photography = await capture(page, 'bennu-roc-saxum-photo');
  await photo.uncheck();
  const relief = await capture(page, 'bennu-roc-saxum-relief');
  assert.notDeepEqual(photography, relief);
  const neutralPick = await sample(page, 'Bennu');
  assert.deepEqual(neutralPick.hitKm, bennu.hitKm);
  await photo.check();
  await albedo.check();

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
    albedoLevel: await page.evaluate(displayedImageryLevel), ...await cost(page),
  });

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
    await capture(page, 'bennu-close-albedo');
    await albedo.uncheck();
    await page.waitForFunction(`(${displayedImageryLevel.toString()})('dsk-photography') >= ${minimumLevel}`);
    await capture(page, 'bennu-close-photography');
    await albedo.check();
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
    const refinement = catalog.items.find(item => item.name === 'Bennu').geometry.refinement;
    for (const layer of refinement.imagery) {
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
  await test.route(/(?:bennu-surface|irregular-surface\/bennu)\/.*tileset\.json$/, route => route.abort());
  await test.route(/\/bennu-normal-albedo\.webp$/, route => route.abort());
  await openScene(test);
  await pointAt(test, 'Bennu', 25.36, -23.46, 1);
  await test.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskBaseMap?.info.status === 'failed');
  const fallback = await sample(test, 'Bennu');
  assert.equal(fallback.source, 'dsk');
  assert.equal(fallback.physical.kind, 'hit');
  assert.equal(fallback.tiles?.visibleTiles ?? 0, 0);
  assert.deepEqual(synthetic.errors, []);
}

try {
  const { page, errors } = await makePage();
  const trace = await networkTrace(page);
  if (process.env.ASTEROID_PROFILE === '1') {
    await profileOrbit(page, trace);
    assert.deepEqual(errors, []);
  } else await acceptAsteroids(page, errors, trace.records);
} finally {
  await browser.close();
}
