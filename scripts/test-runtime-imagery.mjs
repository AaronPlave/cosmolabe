/** Live imagery smoke. Serve the viewer and build the existing Mars coarse cube fixture first.
 * Run: node scripts/test-runtime-imagery.mjs [viewer URL] [earth|mars|all]
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const [base = 'http://127.0.0.1:5187', scope = 'all'] = process.argv.slice(2);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CL_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  args: ['--ignore-gpu-blocklist', '--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--enable-unsafe-swiftshader'])],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(30_000);
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (/Shader Error|GL_INVALID|INVALID_OPERATION/.test(m.text())) errors.push(m.text()); });

try {
  if (scope !== 'mars') {
    const url = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/1.0.0/WMTSCapabilities.xml';
    const layer = 'MODIS_Aqua_CorrectedReflectance_TrueColor';
    await page.goto(`${base}/?catalog=test-catalogs/earth-gibs-daily`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.cosmo?.getImagery('Earth')?.layers.length === 3);
    const before = await page.evaluate(() => {
      window.cosmo.setPlaying(false);
      window.cosmo.viewpoint('Earth from orbit');
      window.cosmo.select('Earth');
      return window.cosmo.getImagery('Earth').layers.map(l => l.id);
    });
    await page.locator('summary').filter({ hasText: /^Imagery/ }).first().click();
    await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
    await page.getByLabel('GetCapabilities URL').fill(url);
    await page.getByLabel('Search layers').fill(layer);
    await page.getByRole('button', { name: 'Find layers' }).click();
    const picker = page.getByRole('dialog', { name: 'Add imagery for Earth', exact: true });
    await assertOpaqueDialog(picker);
    await picker.getByRole('list', { name: 'Matching imagery layers' }).getByRole('button').first().click();
    await page.getByLabel('Date policy').selectOption('fixed');
    await page.getByLabel('UTC date').fill('2024-06-01');
    await page.getByRole('button', { name: 'Add layer', exact: true }).click();
    await page.waitForFunction(() => window.cosmo.getImagery('Earth').layers.some(l => l.runtime));
    const added = await page.evaluate(() => window.cosmo.getImagery('Earth').layers.find(l => l.runtime));
    assert.equal(added.source.layer, layer);
    assert.equal(added.time.date, '2024-06-01');
    assert.equal(added.time.semantics, 'unspecified');
    const check = await page.evaluate(async url => {
      const results = await Promise.all([
        window.cosmo.discoverImagery('Earth', { kind: 'wmts', url }, { query: 'Coastlines' }),
        window.cosmo.discoverImagery('Earth', { kind: 'wmts', url }, { query: 'BlueMarble' }),
      ]);
      return results.flatMap(r => r.products).filter(p => !p.unavailable).length;
    }, url);
    assert.ok(check >= 3, 'expected several compatible GIBS candidates');
    await page.waitForFunction(id => {
      const layer = window.cosmo.getImagery('Earth').layers.find(l => l.id === id);
      return layer.status === 'ok' && layer.view?.drawn === true;
    }, added.id, { timeout: 90_000 });
    const changes = await page.evaluate(id => {
      const cosmo = window.cosmo;
      return [
        cosmo.setImageryOpacity('Earth', id, 0.4),
        cosmo.moveImageryLayer('Earth', id, 1),
        cosmo.setImageryVisible('Earth', id, false),
        cosmo.getImagery('Earth').layers[1].id === id,
        cosmo.getImagery('Earth').layers[1].opacity === 0.4,
        cosmo.getImagery('Earth').layers[1].visible === false,
        cosmo.setImageryVisible('Earth', id, true),
      ];
    }, added.id);
    assert.ok(changes.every(Boolean));
    assert.equal(await page.evaluate(id => window.cosmo.snapshot().includes(id), added.id), false);
    assert.equal(await picker.isVisible(), true, 'discovery stays open after adding a layer');
    await picker.getByRole('button', { name: 'Close', exact: true }).click();
    const top = await page.evaluate(() => window.cosmo.getImagery('Earth').layers.at(-1));
    const layerButton = page.getByRole('button', { name: `${added.name} details`, exact: true });
    const topButton = page.getByRole('button', { name: `${top.name} details`, exact: true });
    const stack = page.getByRole('list', { name: 'Imagery layers, top first' });
    // The inspector polls renderer state. Wait for the scripted move to reach the DOM before reading drag coordinates.
    await stack.getByRole('button').first().and(topButton).waitFor();
    await layerButton.hover();
    const from = await layerButton.boundingBox();
    const to = await topButton.boundingBox();
    assert.ok(from && to);
    const y = from.y + from.height / 2;
    const targetY = to.y + to.height / 2;
    await page.mouse.move(from.x + 12, y);
    await page.mouse.down();
    await page.mouse.move(from.x + 24, y, { steps: 4 });
    await page.mouse.move(to.x + 24, targetY, { steps: 8 });
    await page.mouse.move(to.x + 30, targetY, { steps: 3 });
    await page.mouse.up();
    await page.waitForFunction(id => window.cosmo.getImagery('Earth').layers.at(-1).id === id, added.id);
    await layerButton.click();
    const properties = page.getByRole('dialog', { name: added.name, exact: true });
    await assertOpaqueDialog(properties);
    assert.equal(await properties.locator('details').evaluate(details => details.open), false);
    await properties.getByRole('button', { name: `Move ${added.name} down`, exact: true }).click();
    await page.waitForFunction(id => window.cosmo.getImagery('Earth').layers.at(-1).id !== id, added.id);
    const dateMode = page.getByRole('combobox', { name: `${added.name} date mode`, exact: true });
    await page.evaluate(() => window.cosmo.setTime({ kind: 'calendar', text: '2024-06-02T18:00:00Z' }));
    await dateMode.selectOption('follow-simulation');
    await page.waitForFunction(id => window.cosmo.getImagery('Earth').layers.find(l => l.id === id)?.time?.date === '2024-06-02', added.id);
    await dateMode.selectOption('latest');
    await page.waitForFunction(id => {
      const time = window.cosmo.getImagery('Earth').layers.find(l => l.id === id)?.time;
      return time?.policy === 'latest' && time.date !== null;
    }, added.id);
    await page.getByRole('button', { name: `Remove ${added.name}`, exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.cosmo.getImagery('Earth').layers.map(l => l.id)), before);
    await assert.rejects(page.evaluate(async url => {
      await window.cosmo.addImagery('Earth', { kind: 'wmts', url, layer: 'Coastlines_15m', matrixSet: 'Polar', format: 'image/png' });
    }, url), /compatible layer/);
    const receipts = await page.evaluate(async ({ url, root }) => {
      const { createCapabilityTools } = await import(`/@fs${root}/packages/control/dist/index.js`);
      const tools = createCapabilityTools(window.cosmo);
      const task = tools.begin();
      const invoke = (name, input) => task.call('invokeCapability', { id: `surface.${name}`, input });
      try {
        const discovery = await invoke('discoverImagery', { object: 'Earth', source: { kind: 'wmts', url }, query: 'Coastlines_15m' });
        const choice = discovery.data.products[0].choices[0];
        const add = await invoke('addImagery', { object: 'Earth', json: JSON.stringify({
          kind: 'wmts', url, layer: discovery.data.products[0].id, matrixSet: choice.matrixSet, format: choice.format,
        }) });
        const id = add.data.id;
        const visibleToViewer = window.cosmo.getImagery('Earth').layers.some(layer => layer.id === id && layer.runtime);
        const remove = await invoke('removeImagery', { object: 'Earth', layer: id });
        return [discovery.receipt.status, add.receipt.status, visibleToViewer, remove.receipt.status];
      } finally {
        task.finish();
        tools.dispose();
      }
    }, { url, root: fileURLToPath(new URL('..', import.meta.url)).replace(/[/]$/, '') });
    assert.deepEqual(receipts, ['completed', 'completed', true, 'completed']);
    console.log(`Earth GIBS UI and typed controls passed (${check} additional compatible candidates)`);
  }

  if (scope !== 'earth') {
    await page.route('**/test-catalogs/experiments/mars-virtual-imagery.json*', async route => {
      const response = await route.fetch();
      const json = await response.json();
      const body = json.items.find(item => item.name === 'Mars');
      body.geometry.imagery = body.geometry.imagery.filter(layer => layer.id !== 'ctx-global');
      await route.fulfill({ response, json });
    });
    await page.goto(`${base}/?catalog=test-catalogs/experiments/mars-virtual-imagery`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.renderer?.getBodyMesh('Mars')?.terrainManager?.cubeImageryStats?.ready, null, { timeout: 90_000 });
    const template = 'https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX/MapServer/tile/{z}/{y}/{x}';
    const selection = { kind: 'xyz', title: 'CTX from host provider', template, body: 'Mars', projection: 'geographic', latitudeConvention: 'planetocentric', levels: 13, tileSize: 512 };
    const added = await page.evaluate(async selection => {
      window.cosmo.setPlaying(false);
      window.cosmo.select('Mars');
      window.cosmo.viewpoint('Antimeridian, Elysium');
      window.renderer.setLightingMode('flood');
      const imagery = window.renderer.runtimeImagery;
      window.runtimeTerrain = window.renderer.getBodyMesh('Mars').terrainManager;
      window.runtimeBase = window.runtimeTerrain.cubeImageryLayer.manifest;
      imagery.register({
        id: 'independent-ctx', label: 'Independent CTX',
        async search({ body }) { return body === 'Mars' ? [{ id: 'ctx', title: selection.title }] : []; },
        async resolve() { return { source: selection, metadata: { id: 'ctx', title: selection.title, attribution: 'NASA/JPL/MSSS/Caltech Murray Lab/Esri' } }; },
      });
      const discovered = await window.cosmo.discoverImagery('Mars', { kind: 'provider', provider: 'independent-ctx' });
      return window.cosmo.addImagery('Mars', { kind: 'provider', provider: 'independent-ctx', product: discovered.products[0].id });
    }, selection);
    assert.equal(added.runtime.provider, 'independent-ctx');
    assert.equal(await page.evaluate(() => window.cosmo.getImagery('Mars').layers.some(l => l.id === 'ctx-global')), false);
    await page.waitForFunction(id => {
      const layer = window.cosmo.getImagery('Mars').layers.find(l => l.id === id);
      return layer.status === 'ok' && layer.view?.drawn === true;
    }, added.id, { timeout: 90_000 });
    const custom = await page.evaluate(selection => window.cosmo.addImagery('Mars', { ...selection, title: 'Custom CTX template' }), selection);
    assert.equal(custom.runtime.provider, null);
    await assert.rejects(page.evaluate(selection => window.cosmo.addImagery('Mars', selection), selection), /four sources/);
    assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), custom.id), true);
    assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), added.id), true);
    assert.equal(await page.evaluate(id => {
      const terrain = window.renderer.getBodyMesh('Mars').terrainManager;
      return terrain === window.runtimeTerrain && terrain.cubeImageryLayer.manifest === window.runtimeBase
        && ![...terrain.cubeImageryLayer.entries.values()].some(entry => entry.source.info.id === id)
        && terrain.cubeImageryStats.sourceCache.residentBytes <= terrain.cubeImageryStats.sourceCache.maxBytes;
    }, added.id), true);
    console.log('Mars provider, cube capacity, and removal passed');
    await checkPlanetaryWmts();
  }
  assert.deepEqual(errors, []);
  const renderer = await page.evaluate(() => {
    const gl = window.renderer.getContext().webglRenderer.getContext();
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  });
  console.log(`WebGL renderer: ${renderer}`);
} finally {
  await browser.close();
}


async function assertOpaqueDialog(dialog) {
  await dialog.waitFor();
  const presentation = await dialog.evaluate(element => ({
    background: getComputedStyle(element).backgroundColor,
    component: element.dataset.slot,
    overlay: element.parentElement.querySelector('[data-slot="dialog-overlay"]')?.dataset.state,
  }));
  assert.deepEqual(presentation, { background: 'rgb(12, 13, 16)', component: 'dialog-content', overlay: 'open' });
}

async function checkPlanetaryWmts() {
  // A 2×1 global equatorial matrix in metres, with northing first. The
  // scale and origin use the fixture's planetary radius, not Earth's.
  const root = 'https://planetary-wmts.test';
  const crs = 'urn:example:crs:MarsEquirectangular';
  const radiusMeters = 3396190;
  const matrixSet = 'equirectangular';
  const registration = { body: 'Mars', frame: 'IAU_MARS', crs, matrixSet, radiusMeters,
    projection: 'equirectangular', units: 'metres', origin: [0, 0], standardParallel: 0,
    axisOrder: 'north-east', longitudeConvention: 'east-positive-180', latitudeConvention: 'planetocentric',
    bounds: [120, -25, 180, 35] };
  const url = `${root}/capabilities.xml`;
  const xml = `<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" version="1.0.0">
    <ows:ServiceIdentification><ows:Title>Mars fixture</ows:Title><ows:ServiceType>OGC WMTS</ows:ServiceType><ows:ServiceTypeVersion>1.0.0</ows:ServiceTypeVersion></ows:ServiceIdentification>
    <Contents>
      <Layer><ows:Title>Mars planetary raster</ows:Title><ows:Identifier>fixture</ows:Identifier>
        <Format>image/png</Format><Style isDefault="true"><ows:Identifier>default</ows:Identifier></Style>
        <TileMatrixSetLink><TileMatrixSet>${matrixSet}</TileMatrixSet></TileMatrixSetLink>
        <ResourceURL format="image/png" resourceType="tile" template="${root}/{TileMatrix}/{TileRow}/{TileCol}.png" />
      </Layer>
      <TileMatrixSet><ows:Identifier>${matrixSet}</ows:Identifier><ows:SupportedCRS>${crs}</ows:SupportedCRS>
      ${[0, 1, 2].map(z => `<TileMatrix><ows:Identifier>level:${z}</ows:Identifier>
        <ScaleDenominator>${Math.PI * radiusMeters / (256 * 2 ** z * 0.00028)}</ScaleDenominator>
        <TopLeftCorner>${Math.PI * radiusMeters / 2} ${-Math.PI * radiusMeters}</TopLeftCorner>
        <TileWidth>256</TileWidth><TileHeight>256</TileHeight><MatrixWidth>${2 ** (z + 1)}</MatrixWidth><MatrixHeight>${2 ** z}</MatrixHeight>
      </TileMatrix>`).join('')}
      </TileMatrixSet>
    </Contents></Capabilities>`;
  const tile = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d');
    context.fillStyle = '#b89a65';
    context.fillRect(0, 0, 256, 256);
    return canvas.toDataURL().split(',')[1];
  });
  const requests = [];
  await page.route(`${root}/**`, async route => {
    const request = route.request().url();
    requests.push(request);
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
    if (request === url) {
      await route.fulfill({ contentType: 'application/xml', headers, body: xml });
    } else {
      await route.fulfill({ contentType: 'image/png', headers, body: Buffer.from(tile, 'base64') });
    }
  });
  await assert.rejects(page.evaluate(({ url, registration }) => window.cosmo.discoverImagery('Mars', {
    kind: 'wmts', url, registration: { ...registration, frame: 'IAU_MOON' },
  }), { url, registration }), /fixed frame must match/);
  assert.deepEqual(requests, []);
  const section = page.locator('summary').filter({ hasText: /^Imagery/ }).first();
  if (!(await section.evaluate(summary => summary.parentElement.open))) await section.click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add imagery for Mars', exact: true });
  await picker.getByLabel('GetCapabilities URL').fill(url);
  await picker.getByLabel('Source CRS', { exact: true }).fill(crs);
  await picker.getByLabel('Tile matrix set', { exact: true }).fill(matrixSet);
  await picker.getByLabel('Reference radius (m)').fill(String(radiusMeters));
  await picker.getByRole('combobox', { name: /^Projection/ }).selectOption('equirectangular');
  await picker.getByLabel('Origin axis order').selectOption('north-east');
  await picker.getByRole('combobox', { name: /^Latitude/ }).selectOption('planetocentric');
  await picker.getByRole('checkbox', { name: /source matches Mars/ }).check();
  await picker.getByRole('button', { name: 'Find layers' }).click();
  await picker.getByRole('button', { name: 'Mars planetary raster', exact: true }).click();
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Add imagery');
  const added = await page.evaluate(async ({ url, registration }) => {
    const discovery = { kind: 'wmts', url, registration };
    const { products } = await window.cosmo.discoverImagery('Mars', discovery);
    const [product] = products;
    if (!product?.choices.length || product.choices[0].crs !== registration.crs) throw new Error(JSON.stringify(products));
    const { matrixSet, format } = product.choices[0];
    window.renderer.runtimeImagery.register({
      id: 'planetary-fixture', label: 'Planetary fixture',
      async search() { return [{ ...product, illumination: 'baked' }]; },
      async resolve({ choice }) {
        return { source: { ...discovery, layer: product.id, ...choice }, metadata: { id: product.id, title: product.title, illumination: 'baked' } };
      },
    });
    const provider = await window.cosmo.discoverImagery('Mars', { kind: 'provider', provider: 'planetary-fixture' });
    const choice = provider.products[0].choices[0];
    if (choice.matrixSet !== matrixSet || choice.format !== format) throw new Error('Provider choice was lost');
    return window.cosmo.addImagery('Mars', { kind: 'provider', provider: 'planetary-fixture', product: product.id, choice });
  }, { url, registration });
  assert.equal(added.source.tileMatrixSet, matrixSet);
  assert.equal(added.source.crs, crs);
  assert.equal(added.source.frame, 'IAU_MARS');
  assert.equal(added.illumination, 'baked');
  assert.equal(requests[0], url);
  assert.equal(requests[1], `${root}/level:0/0/1.png`);
  await page.waitForFunction(id => {
    const layer = window.cosmo.getImagery('Mars').layers.find(l => l.id === id);
    return layer.status === 'ok' && layer.view?.drawn === true;
  }, added.id, { timeout: 60_000 });
  assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), added.id), true);
  console.log('Planetary WMTS fixture discovered, validated, drew over cube terrain and removed');
}
