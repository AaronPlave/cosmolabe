/** Deterministic WebGL regression. Run against the dev viewer:
 * CL_CHROMIUM=/usr/bin/chromium node scripts/test-reference-globe-imagery.mjs [viewer URL]
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { NearestFilter } from 'three';

const base = process.argv[2] ?? 'http://127.0.0.1:4174';
const radii = [150, 115, 85];
const body = 'Reference globe';
const target = [65, 178];
const radians = Math.PI / 180;
const [lat, lon] = target.map(value => value * radians);
const [x, y, z] = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)]
  .map((value, axis) => value / radii[axis] ** 2);
const geodetic = [Math.atan2(z, Math.hypot(x, y)) / radians, Math.atan2(y, x) / radians];

const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 720, height: 480 } });
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/Shader Error|GL_INVALID|INVALID_OPERATION/.test(message.text())) errors.push(message.text());
  });
  const bitmap = (width, height, pixel) => {
    const png = new PNG({ width, height });
    for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
      png.data.set(pixel(col, row), (row * width + col) * 4);
    }
    return PNG.sync.write(png);
  };
  const color = bitmap(128, 64, () => [130, 108, 85, 255]);
  const normal = bitmap(128, 64, (col, row) => [128 + Math.round(85 * Math.sin(col)), 128 + Math.round(85 * Math.sin(row)), 191, 255]);
  for (const [name, image] of Object.entries({ color, normal })) {
    await page.route(`**/reference-413/${name}.png`, route => route.fulfill({ body: image, contentType: 'image/png' }));
  }
  await page.route('**/test-catalogs/reference-413.json', route => route.fulfill({ json: {
    name: 'Reference globe regression',
    items: [
      { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [-100000, 70000, 100000] },
        geometry: { type: 'Globe', radius: 1000 } },
      { name: body, class: 'moon', trajectory: { type: 'FixedPoint', position: [0, 0, 0] },
        rotationModel: { type: 'Fixed', quaternion: [1, 0, 0, 0], bodyFixedFrame: 'REFERENCE_FIXED' },
        geometry: { type: 'Globe', radii, baseMap: './reference-413/color.png',
          normalMap: './reference-413/normal.png' } },
    ],
  } }));
  let delayProbe;
  const pending = new Promise(resolve => { delayProbe = resolve; });
  await page.route('**/reference-413/slow/**', async route => {
    delayProbe();
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.fulfill({ body: color, contentType: 'image/png' }).catch(() => {});
  });
  const finest = { radial: 0, normal: 0 };
  const transparent = bitmap(128, 128, () => [0, 0, 0, 0]);
  await page.route(/\/reference-413\/(radial|normal)\/\d+\/\d+\/\d+\.png$/, route => {
    const [, kind, zoom, tileX, tileY] = /\/(radial|normal)\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(route.request().url());
    const n = 2 ** Number(zoom);
    finest[kind] = Math.max(finest[kind], Number(zoom));
    const [centerLat, centerLon] = kind === 'radial' ? target : geodetic;
    const tileWest = -180 + Number(tileX) * 180 / n;
    const tileNorth = 90 - Number(tileY) * 180 / n;
    const step = 180 / n;
    const longitudeOffsets = [-360, 0, 360];
    if (tileNorth < centerLat - 0.45 || tileNorth - step > centerLat + 0.45
      || !longitudeOffsets.some(offset => tileWest + step >= centerLon + offset - 1.4 && tileWest <= centerLon + offset + 1.4)) {
      return route.fulfill({ body: transparent, contentType: 'image/png' });
    }
    const image = bitmap(128, 128, (col, row) => {
      const longitude = -180 + (Number(tileX) + (col + 0.5) / 128) * 180 / n;
      const latitude = 90 - (Number(tileY) + (row + 0.5) / 128) * 180 / n;
      const dLon = ((longitude - centerLon + 540) % 360) - 180;
      const covered = Math.abs(latitude - centerLat) < 0.45 && Math.abs(dLon) < 1.4;
      return kind === 'radial' ? [255, 0, 0, covered ? 255 : 0] : [0, 0, 255, covered ? 140 : 0];
    });
    return route.fulfill({ body: image, contentType: 'image/png' });
  });
  const fixtureCrs = 'REFERENCE:SPHERE';
  const fixtureBounds = [175, 64, 180, 66];
  const capabilities = `<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" version="1.0.0">
    <ows:ServiceIdentification><ows:Title>Synthetic</ows:Title><ows:ServiceType>OGC WMTS</ows:ServiceType><ows:ServiceTypeVersion>1.0.0</ows:ServiceTypeVersion></ows:ServiceIdentification>
    <Contents><Layer><ows:Title>Sparse test</ows:Title><ows:Identifier>sparse</ows:Identifier>
    <Style isDefault="true"><ows:Identifier>default</ows:Identifier></Style><Format>image/png</Format>
    <TileMatrixSetLink><TileMatrixSet>fixture</TileMatrixSet></TileMatrixSetLink>
    <ResourceURL format="image/png" resourceType="tile" template="${base}/reference-413/wmts/{TileMatrix}/{TileCol}/{TileRow}.png"/>
    </Layer><TileMatrixSet><ows:Identifier>fixture</ows:Identifier><ows:SupportedCRS>${fixtureCrs}</ows:SupportedCRS>
    ${Array.from({ length: 10 }, (_, z) => `<TileMatrix><ows:Identifier>${z}</ows:Identifier>
      <ScaleDenominator>${Math.PI * 150000 / (128 * 2 ** z * 0.00028)}</ScaleDenominator>
      <TopLeftCorner>-180 90</TopLeftCorner><TileWidth>128</TileWidth><TileHeight>128</TileHeight>
      <MatrixWidth>${2 ** (z + 1)}</MatrixWidth><MatrixHeight>${2 ** z}</MatrixHeight></TileMatrix>`).join('')}
    </TileMatrixSet></Contents></Capabilities>`;
  await page.route('**/reference-413/capabilities.xml', route => route.fulfill({ body: capabilities, contentType: 'application/xml' }));
  const empty = bitmap(128, 128, () => [255, 0, 0, 0]);
  const opaque = bitmap(128, 128, () => [87, 87, 87, 255]);
  let probes = 0;
  await page.route('**/reference-413/wmts/**', route => {
    probes++;
    return probes === 1 ? route.fulfill({ status: 404 }) : route.fulfill({
      body: probes === 2 ? empty : opaque, contentType: 'image/png',
    });
  });
  await page.goto(`${base}/?test=1&catalog=test-catalogs/reference-413`);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready);
  await page.evaluate(({ body, target }) => {
    window.cosmo.setPlaying(false);
    window.cosmo.gotoCoordinates(body, ...target, { view: 'overhead', rangeKm: 2.5 });
    window.renderer.setLightingMode('natural');
    window.renderer.getBodyMesh(body).mesh.material.normalScale.set(1.4, 1.4);
  }, { body, target });
  const capture = async () => PNG.sync.read(await page.locator('canvas').first().screenshot());
  const before = await capture();
  const source = (kind, latitudeConvention) => {
    const [latitude, longitude] = latitudeConvention === 'planetocentric' ? target : geodetic;
    return { kind: 'xyz', body, title: kind, projection: 'geographic',
      latitudeConvention, levels: 10, tileSize: 128, minZoom: 5,
      bounds: [longitude - 1.4, latitude - 0.45, longitude + 1.4, latitude + 0.45],
      template: `${base}/reference-413/${kind}/{z}/{x}/{y}.png` };
  };
  const add = selection => page.evaluate(selection => window.cosmo.addImagery(selection.body, selection), selection);
  await page.evaluate(selection => {
    window.pendingImagery = new AbortController();
    window.cancelledImagery = window.cosmo.addImagery(selection.body, selection, { signal: window.pendingImagery.signal })
      .then(() => 'unexpected success', error => error.name);
  }, source('slow', 'geodetic'));
  await pending;
  assert.equal(await page.evaluate(() => { window.pendingImagery.abort(); return window.cancelledImagery; }), 'AbortError');
  assert.equal(await page.evaluate(body => window.cosmo.getImagery(body).surface, body), null);
  const at = (image, col, row) => [...image.data.subarray(4 * (row * image.width + col), 4 * (row * image.width + col) + 3)];
  const waitForLayer = id => page.waitForFunction(({ body, id }) => {
    const view = window.cosmo.getImagery(body).layers.find(layer => layer.id === id)?.view;
    return view?.drawn && view.zoomLevel >= 7;
  }, { body, id }, { timeout: 90_000 });

  const sparse = await add({ kind: 'wmts', body, url: `${base}/reference-413/capabilities.xml`, layer: 'sparse',
    matrixSet: 'fixture', format: 'image/png', bounds: fixtureBounds, registration: {
      body, frame: 'REFERENCE_FIXED', crs: fixtureCrs, matrixSet: 'fixture', radiusMeters: 150000,
      projection: 'geographic', units: 'degrees', axisOrder: 'east-north',
      latitudeConvention: 'planetocentric', longitudeConvention: 'east-positive-180',
    } });
  assert.ok(probes >= 3, 'WMTS validation must retry a missing tile and a fully transparent tile');
  assert.equal(sparse.interpolation, 'smooth');
  assert.ok(await page.evaluate(({ body, id }) => window.cosmo.removeImagery(body, id), { body, id: sparse.id }));

  const waitForPixels = async (accept, label) => {
    const deadline = Date.now() + 90_000;
    do {
      const image = await capture();
      const pixel = at(image, image.width / 2, image.height / 2);
      if (accept(...pixel)) return image;
      if (Date.now() >= deadline) assert.fail(`${label}: ${pixel}`);
      await page.waitForTimeout(500);
    } while (true);
  };
  const radial = await add(source('radial', 'planetocentric'));
  await waitForLayer(radial.id);
  const withRadial = await waitForPixels((red, green, blue) => red > green * 1.8 && red > blue * 1.8,
    'radial registration missed the reference point');
  const blue = at(withRadial, withRadial.width / 2, withRadial.height / 2)[2];
  const upper = await add(source('normal', 'geodetic'));
  assert.equal(upper.interpolation, 'smooth');
  await waitForLayer(upper.id);
  const mixed = await waitForPixels((red, green, channel) =>
    red > 15 && red > green * 1.8 && channel > green * 1.8 && channel > blue + 20,
    'geodetic raster did not blend at the same reference point');
  assert.ok(Math.min(finest.radial, finest.normal) >= 7);
  const assertBasemap = image => {
    const compared = [];
    for (let row = 200; row < 412; row += 6) for (let col = 85; col < 163; col += 5) {
      const prior = at(before, col, row), current = at(image, col, row);
      compared.push(Math.max(...prior.map((channel, i) => Math.abs(channel - current[i]))));
    }
    const meanDifference = compared.reduce((total, difference) => total + difference, 0) / compared.length;
    assert.ok(meanDifference < 9, `normal-mapped basemap pixels outside the overlays changed: ${meanDifference}`);
  };
  assertBasemap(mixed);
  const setInterpolation = mode => page.evaluate(({ body, id, mode }) =>
    window.cosmo.setImageryInterpolation(body, id, mode), { body, id: upper.id, mode });
  const waitForSampling = nearest => page.waitForFunction(({ body, id, nearest, filter }) => {
    const manager = window.renderer.getBodyMesh(body).terrainManager;
    const overlay = manager.activeOverlays.get(id);
    const info = manager.overlayPlugin.overlayInfo.get(overlay);
    if (!info) return false;
    const targets = [...info.tileInfo].filter(([, region]) => region.target);
    // Aligned visible tiles can use the single-image fast path. Nearby
    // composed regions exercise the canvas filter on the same overlay.
    return targets.some(([tile]) => manager.tiles.visibleTiles.has(tile))
      && targets.some(([, region]) => region.target.image instanceof HTMLCanvasElement)
      && overlay.regionImageSource.tileComposer.context?.imageSmoothingEnabled === !nearest
      && targets.every(([, { target }]) => nearest
        ? target.minFilter === filter && target.magFilter === filter
        : target.minFilter !== filter && target.magFilter !== filter);
  }, { body, id: upper.id, nearest, filter: NearestFilter }, { timeout: 90_000 });
  assert.ok(await setInterpolation('nearest'));
  await waitForSampling(true);
  assert.equal(await page.evaluate(({ body, id }) => window.cosmo.getImagery(body).layers.find(l => l.id === id).interpolation,
    { body, id: upper.id }), 'nearest');
  assert.ok(await setInterpolation('smooth'));
  await waitForSampling(false);
  assert.ok(await page.evaluate(({ body, id }) => window.cosmo.setImageryOpacity(body, id, 0), { body, id: upper.id }));
  const withHiddenUpper = await waitForPixels((red, green, channel) => red > green * 1.8 && channel <= blue + 5,
    'zero opacity did not uncover the lower layer');
  assertBasemap(withHiddenUpper);
  const remove = id => page.evaluate(({ body, id }) => window.cosmo.removeImagery(body, id), { body, id });
  assert.ok(await remove(upper.id));
  assert.ok(await remove(radial.id));
  assert.equal(await page.evaluate(body => window.cosmo.getImagery(body).surface, body), null);
  assertBasemap(await capture());
  const again = await add(source('radial', 'planetocentric'));
  assert.notEqual(again.id, radial.id);
  assert.ok(await remove(again.id));
  assert.deepEqual(errors, []);
  console.log('Verified mixed triaxial projection, alpha, shading, overlay interpolation, cancellation and remove/re-add.');
} finally {
  await browser.close();
}
