#!/usr/bin/env node
// Solar System browser acceptance. Run against a viewer with local or hosted products.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://localhost:5173';
const captures = process.env.ASTEROID_CAPTURE_DIR;
const small = process.env.ASTEROID_MODEST === '1';
const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
const scene = new URL('?catalog=test-catalogs/base/solarsys&test=1', base).href;
const network = /\/near-earth-surfaces(?:\/|-[^/]+\/).*\.bds(?:\.gz)?$|\/bennu(?:-surface\/|-normal-albedo)|\/ryugu-normal-albedo|\/irregular-surface\/bennu\//;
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
    return tiles?.visibleTiles.size > 1 && !tiles.stats.queued && !tiles.stats.downloading && !tiles.stats.parsing;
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
function displayedAlbedoLevel() {
  const renderer = window.renderer;
  const body = renderer?.getBodyMesh('Bennu');
  const tiles = body?.dskTiles?.tiles;
  if (!tiles) return -1;
  const ray = renderer._surfaceRaycaster;
  ray.setFromCamera({ x: 0, y: 0 }, tiles.cameras[0]);
  ray.far = Infinity;
  const object = ray.intersectObjects(body.getDskDepthMeshes(), false)[0]?.object;
  if (!object) return -1;
  const imagery = tiles.plugins.find(plugin => plugin.overlayInfo);
  const tile = [...tiles.visibleTiles].find(candidate => candidate.engineData.scene?.getObjectById(object.id));
  for (const [overlay, state] of imagery.overlayInfo) {
    const info = state.tileInfo.get(tile);
    if (info?.target && overlay.imageSource.url?.includes('/albedo/')) {
      return overlay.calculateLevel(info.range);
    }
  }
  return -1;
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

try {
  const { page, errors } = await makePage();
  const requests = new Map();
  page.on('request', request => { if (network.test(request.url())) requests.set(request.url(), 0); });
  const pendingSizes = [];
  page.on('response', response => {
    if (requests.has(response.url())) pendingSizes.push(response.body().then(bytes => {
      requests.set(response.url(), bytes.length);
    }).catch(() => {}));
  });
  console.log('Solar System startup', await openScene(page));
  assert.equal(requests.size, 0, 'the solar system starts without asteroid shapes, imagery or tilesets');

  await pointAt(page, 'Bennu', 25.36, -23.46, 1);
  await waitForBennuTiles(page);
  const bennu = await sample(page, 'Bennu');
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
  await page.waitForFunction(`(${displayedAlbedoLevel.toString()})() >= 5`, null, { timeout: 60000 });
  await page.waitForFunction(() => window.renderer.getBodyMesh('Bennu').dskRefinementStats?.visibleTiles >= 2);
  const close = await sample(page, 'Bennu');
  assert.ok(Math.hypot(...close.hitKm.map((v, i) => v - site.hitKm[i])) < 1e-8);
  assert.ok(close.physical.renderedOffsetKm !== null && close.physical.renderedOffsetKm < 0.005, JSON.stringify(close.physical));
  await capture(page, 'bennu-nightingale-3m');
  console.log('Bennu Nightingale', close.tiles, close.physical, {
    albedoLevel: await page.evaluate(displayedAlbedoLevel), ...await cost(page),
  });

  // Select the terrain in the reported blurry view, then zoom in along the
  // same ray. A downloaded finer map elsewhere must not satisfy this check.
  const [lon, lat] = [59.017, -29.405];
  await pointAt(page, 'Bennu', lon, lat, 0.9);
  await page.waitForFunction(`(${displayedAlbedoLevel.toString()})() >= 0`);
  const orbitalLevel = await page.evaluate(displayedAlbedoLevel);
  const target = await sample(page, 'Bennu');
  await pointAt(page, 'Bennu', lon, lat, Math.hypot(...target.hitKm) + 0.025);
  const minimumLevel = small ? 4 : 6;
  await page.waitForFunction(`(${displayedAlbedoLevel.toString()})() >= ${minimumLevel}`, null, { timeout: 60000 });
  console.log('Bennu shared direction refinement', { orbitalLevel, closeLevel: await page.evaluate(displayedAlbedoLevel) });
  if (captures) {
    await waitForBennuTiles(page);
    await capture(page, 'bennu-close-albedo');
    await albedo.uncheck();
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
    const coverage = await page.evaluate(async () => {
      const renderer = window.renderer;
      const body = renderer.getBodyMesh('Bennu');
      const tiles = body.dskTiles.tiles;
      const ray = renderer._surfaceRaycaster;
      let hits = 0;
      for (let frame = 0; frame < 8; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const meshes = body.getDskDepthMeshes();
        for (const x of [-0.15, 0, 0.15]) for (const y of [-0.15, 0, 0.15]) {
          ray.setFromCamera({ x, y }, tiles.cameras[0]);
          ray.far = Infinity;
          if (ray.intersectObjects(meshes, false).length) hits++;
        }
      }
      return { hits, rootResident: tiles.lruCache.has(tiles.root) };
    });
    assert.deepEqual(coverage, { hits: 72, rootResident: true }, `Bennu coverage during turn to ${lon}°`);
  }
  // Leave Bennu distant long enough to release the resident parent as well.
  await pointAt(page, 'Bennu', 42, 55, 2500);
  await page.waitForFunction(() => !window.renderer.getBodyMesh('Bennu').hasModel);
  assert.equal(await page.evaluate(() => window.renderer.getBodyMesh('Bennu').dskRefinementStats), null);
  assert.notEqual((await sample(page, 'Bennu')).source, 'ellipsoid');
  await Promise.all(pendingSizes);
  console.log('Bennu cumulative requested products', { requests: requests.size, responseBytes: [...requests.values()].reduce((a, b) => a + b, 0) });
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
  await test.waitForFunction(`(${displayedAlbedoLevel.toString()})() >= 0`);
  // Flood keeps the synthetic readback independent of the Sun's incidence.
  await test.getByRole('button', { name: 'Display', exact: true }).click();
  await test.getByRole('combobox', { name: 'Lighting', exact: true }).selectOption('flood');
  const poses = [[34, 35], [-34, 35], [32, -40], [177, 25], [-177, 25], [62, 75]];
  const expected = [[0], [1], [2], [0, 1], [0, 1], [1, 2]];
  for (let i = 0; i < poses.length; i++) {
    await pointAt(test, 'Bennu', ...poses[i], 1.1);
    await test.waitForFunction(`(${displayedAlbedoLevel.toString()})() >= 0`);
    const rgb = await centerColor(test);
    assert.ok(Math.min(...expected[i].map(c => rgb[c])) > Math.max(...rgb.filter((_, c) => !expected[i].includes(c))) + 20,
      `fragment at ${poses[i]} expected channels ${expected[i]}; got ${rgb}`);
  }

  // A cold geometry outage keeps the independent physical DSK. Both imagery
  // status and pixels fall back to neutral relief when the coarse map fails.
  await test.route(/(?:bennu-surface|irregular-surface\/bennu)\/.*tileset\.json$/, route => route.abort());
  await test.route(/\/bennu-normal-albedo\.webp$/, route => route.abort());
  await openScene(test);
  await pointAt(test, 'Bennu', 25.36, -23.46, 1);
  await test.waitForFunction(() => window.renderer.getBodyMesh('Bennu').imageryLayers.find(layer => layer.id === 'dsk-basemap')?.status === 'failed');
  const fallback = await sample(test, 'Bennu');
  assert.equal(fallback.source, 'dsk');
  assert.equal(fallback.physical.kind, 'hit');
  assert.equal(fallback.tiles?.visibleTiles ?? 0, 0);
  assert.deepEqual(synthetic.errors, []);
} finally {
  await browser.close();
}
