/** Live imagery smoke. Serve the viewer and build the existing Mars coarse cube fixture first.
 * Run: node scripts/test-runtime-imagery.mjs [viewer URL] [earth|mars|moon|lro|all|capacity]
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
const narrow = { width: 440, height: 760 };
const desktop = { width: 1440, height: 900 };
const page = await browser.newPage({ viewport: scope === 'moon' && process.env.CL_IMAGERY_NARROW ? narrow : desktop });
page.setDefaultTimeout(30_000);
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (/Shader Error|GL_INVALID|INVALID_OPERATION/.test(m.text())) errors.push(m.text()); });

try {
  if (scope === 'capacity') await measureCapacity();
  if (scope === 'all' || scope === 'earth') {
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
    await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
    await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
    await page.getByLabel('GetCapabilities URL').fill(url);
    await page.getByRole('button', { name: 'Find layers' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText(/^41–80 of /).waitFor();
    const results = page.getByRole('list', { name: 'Matching imagery layers' }).getByRole('button');
    await results.first().focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await results.nth(1).evaluate(button => document.activeElement === button), true);
    await page.getByLabel('Search layers').fill(layer);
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

  if (scope === 'all' || scope === 'mars') {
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
    assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), custom.id), true);
    assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), added.id), true);
    assert.equal(await page.evaluate(id => {
      const terrain = window.renderer.getBodyMesh('Mars').terrainManager;
      return terrain === window.runtimeTerrain && terrain.cubeImageryLayer.manifest === window.runtimeBase
        && ![...terrain.cubeImageryLayer.entries.values()].some(entry => entry.source.info.id === id)
        && terrain.cubeImageryStats.sourceCache.residentBytes <= terrain.cubeImageryStats.sourceCache.maxBytes;
    }, added.id), true);
    console.log('Mars provider, custom imagery, and removal passed');
    await checkPlanetaryWmts();
  }
  if (scope === 'moon' || scope === 'all') await checkLunarWmts();
  if (scope === 'lro' || scope === 'all') await checkLroStack();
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
  };
  const url = `${root}/capabilities.xml`;
  const metres = degrees => degrees * Math.PI * radiusMeters / 180;
  const matrixLimit = (id, minRow, maxRow, minCol, maxCol) => `<TileMatrixLimits>
    <TileMatrix>${id}</TileMatrix><MinTileRow>${minRow}</MinTileRow><MaxTileRow>${maxRow}</MaxTileRow>
    <MinTileCol>${minCol}</MinTileCol><MaxTileCol>${maxCol}</MaxTileCol></TileMatrixLimits>`;
  const layer = (id, title, [w, south, e, n], limits) => `<Layer><ows:Title>${title}</ows:Title><ows:Identifier>${id}</ows:Identifier>
    <ows:BoundingBox crs="${crs}"><ows:LowerCorner>${metres(south)} ${metres(w)}</ows:LowerCorner>
    <ows:UpperCorner>${metres(n)} ${metres(e)}</ows:UpperCorner></ows:BoundingBox>
    <Format>image/png</Format><Style isDefault="true"><ows:Identifier>default</ows:Identifier></Style>
    <TileMatrixSetLink><TileMatrixSet>${matrixSet}</TileMatrixSet>
    <TileMatrixSetLimits>${limits.join('')}</TileMatrixSetLimits></TileMatrixSetLink>
    <ResourceURL format="image/png" resourceType="tile" template="${root}/{TileMatrix}/{TileRow}/{TileCol}.png" />
  </Layer>`;
  const xml = `<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" version="1.0.0">
    <ows:ServiceIdentification><ows:Title>Mars fixture</ows:Title><ows:ServiceType>OGC WMTS</ows:ServiceType><ows:ServiceTypeVersion>1.0.0</ows:ServiceTypeVersion></ows:ServiceIdentification>
    <Contents>
      ${layer('fixture', 'Mars planetary raster', [120, -25, 175, 35], [matrixLimit('level:1', 0, 1, 3, 3), matrixLimit('level:2', 0, 3, 6, 7)])}
      ${layer('west', 'Western raster', [-169, -25, -123, 35], [matrixLimit('level:0', 0, 0, 0, 0)])}
      ${layer('invalid', 'Invalid limits', [10, -25, 20, 35], [matrixLimit('unknown:level', 0, 0, 0, 0)])}
      <TileMatrixSet><ows:Identifier>${matrixSet}</ows:Identifier><ows:SupportedCRS>${crs}</ows:SupportedCRS>
      ${[0, 1, 2].map(z => `<TileMatrix><ows:Identifier>level:${z}</ows:Identifier>
        <ScaleDenominator>${Math.PI * radiusMeters / (256 * 2 ** z * 0.00028)}</ScaleDenominator>
        <TopLeftCorner>${Math.PI * radiusMeters / 2} ${-Math.PI * radiusMeters}</TopLeftCorner>
        <TileWidth>256</TileWidth><TileHeight>256</TileHeight><MatrixWidth>${2 ** (z + 1)}</MatrixWidth><MatrixHeight>${2 ** z}</MatrixHeight>
      </TileMatrix>`).join('')}
      </TileMatrixSet>
    </Contents></Capabilities>`;
  const wrongFrameUrl = `${url}?wrong-frame`;
  const wrongFrameCrs = 'urn:example:crs:IAU_MOON';
  const tile = await rasterFixture();
  const requests = [];
  await page.route(`${root}/**`, async route => {
    const request = route.request().url();
    requests.push(request);
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
    if (request === url || request === wrongFrameUrl) {
      await route.fulfill({ contentType: 'application/xml', headers, body: request === url ? xml : xml.replaceAll(crs, wrongFrameCrs) });
    } else {
      await route.fulfill({ contentType: 'image/png', headers, body: tile });
    }
  });
  await assert.rejects(page.evaluate(({ url, registration }) => window.cosmo.discoverImagery('Mars', {
    kind: 'wmts', url, registration: { ...registration, frame: 'IAU_MOON' },
  }), { url, registration }), /fixed frame must match/);
  assert.deepEqual(requests, []);
  const section = page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first();
  if (!(await section.evaluate(summary => summary.parentElement.open))) await section.click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add imagery for Mars', exact: true });
  await picker.getByLabel('GetCapabilities URL').fill(url);
  await picker.getByRole('button', { name: 'Find layers' }).click();
  await picker.getByRole('button', { name: 'Mars planetary raster', exact: true }).click();
  await picker.getByText('This grid requires an explicit coordinate registration.').waitFor();
  assert.equal(await picker.locator('summary').filter({ hasText: 'Advanced configuration' }).evaluate(el => el.parentElement.open), true);
  assert.equal(await picker.locator('summary').filter({ hasText: 'Required registration' }).evaluate(el => el.parentElement.open), true);
  await picker.getByText('Source details', { exact: true }).click();
  await picker.getByText('Source CRS', { exact: true }).waitFor();
  await picker.getByLabel('Reference radius (m)', { exact: true }).fill(String(radiusMeters));
  await picker.getByRole('combobox', { name: /^Projection/ }).selectOption('equirectangular');
  await picker.getByLabel('Origin axis order').selectOption('north-east');
  await picker.getByLabel('Latitude convention').selectOption('planetocentric');
  for (const name of ['Origin longitude (°)', 'Origin latitude (°)', 'Standard parallel (°)']) {
    await picker.getByLabel(name, { exact: true }).fill('0');
  }
  if (process.env.CL_IMAGERY_SCREENSHOTS) await picker.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/manual-registration.png` });
  await picker.getByRole('button', { name: 'Add layer', exact: true }).click();
  await page.waitForFunction(() => window.cosmo.getImagery('Mars').layers.some(l => l.source.frameRegistration === 'declared'));
  assert.equal(await page.evaluate(() => {
    const declared = window.cosmo.getImagery('Mars').layers.find(l => l.source.frameRegistration === 'declared');
    return window.cosmo.removeImagery('Mars', declared.id);
  }), true);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Add imagery');
  const added = await page.evaluate(async ({ url, registration }) => {
    const discovery = { kind: 'wmts', url, registration };
    const { products } = await window.cosmo.discoverImagery('Mars', discovery);
    const [product, west, invalid] = products;
    if (product?.choices[0]?.levels !== 2 || product.choices[0].crs !== registration.crs
      || west?.choices[0]?.levels !== 1 || Math.round(product.bounds?.[0]) !== 120 || Math.round(west.bounds?.[0]) !== -169
      || invalid?.unavailable !== 'Invalid WMTS tile matrix limits') throw new Error(JSON.stringify(products));
    const { matrixSet, format } = product.choices[0];
    window.renderer.runtimeImagery.register({
      id: 'planetary-fixture', label: 'Planetary fixture',
      async search() { return [{ ...product, illumination: 'baked' }]; },
      async resolve({ choice }) {
        return { source: { ...discovery, layer: product.id, ...choice }, metadata: { id: product.id, title: product.title, illumination: 'baked', verifiedFrame: registration.frame } };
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
  assert.equal(added.source.frameRegistration, 'verified');
  assert.equal(added.illumination, 'baked');
  assert.equal(requests[0], url);
  assert.equal(requests[1], `${root}/level:1/0/3.png`);
  await page.waitForFunction(id => {
    const layer = window.cosmo.getImagery('Mars').layers.find(l => l.id === id);
    return layer.status === 'ok' && layer.view?.drawn === true;
  }, added.id, { timeout: 60_000 });
  assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Mars', id), added.id), true);
  assert.ok(requests.slice(1).every(request => /\/level:1\/[01]\/3\.png$|\/level:2\/[0-3]\/[67]\.png$/.test(request)), requests.join('\n'));
  const { products } = await page.evaluate(url => window.cosmo.discoverImagery('Mars', { kind: 'wmts', url }), wrongFrameUrl);
  assert.match(products.find(product => product.id === 'fixture').unavailable, /IAU_MOON does not match/);
  await assert.rejects(page.evaluate(({ url, registration }) => window.cosmo.addImagery('Mars', {
    kind: 'wmts', url, layer: 'fixture', matrixSet: registration.matrixSet, format: 'image/png', registration,
  }), { url: wrongFrameUrl, registration: { ...registration, crs: wrongFrameCrs } }), /IAU_MOON does not match/);
  console.log('Planetary WMTS fixture preserved per-layer bounds and limits, drew over cube terrain and removed');
}


async function checkLunarWmts() {
  const url = 'https://trek.nasa.gov/tiles/Moon/EQ/Apollo15_MetricCam_ClrShade_Global_1024ppd/1.0.0/WMTSCapabilities.xml';
  const id = 'Apollo15_MetricCam_ClrShade_Global_1024ppd';
  await page.goto(`${base}/?catalog=test-catalogs/moon-imagery-apollo15`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.getImagery('Moon')?.layers.length === 2);
  await page.evaluate(() => {
    window.cosmo.setPlaying(false);
    window.cosmo.select('Moon');
    window.cosmo.viewpoint('Hadley regional');
  });
  const section = page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first();
  if (!(await section.evaluate(summary => summary.parentElement.open))) await section.click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add imagery for Moon', exact: true });
  await assertOpaqueDialog(picker);
  await picker.getByLabel('GetCapabilities URL').fill(url);
  await picker.getByRole('button', { name: 'Find layers' }).click();
  const add = picker.getByRole('button', { name: 'Add layer', exact: true });
  await add.waitFor();
  assert.equal(await picker.getByRole('searchbox').count(), 0);
  assert.equal(await picker.getByRole('list', { name: 'Matching imagery layers' }).count(), 0);
  assert.equal(await picker.getByLabel('Reference radius (m)', { exact: true }).count(), 0);
  if (process.env.CL_IMAGERY_SCREENSHOTS) await picker.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/apollo-collapsed.png` });
  await picker.getByText('Source details', { exact: true }).click();
  await picker.getByText('Advertised coverage', { exact: true }).waitFor();
  const frameInfo = picker.getByRole('button', { name: 'About the assumed frame' });
  await frameInfo.focus();
  await page.keyboard.press('Enter');
  await picker.getByText(/^The service does not specify its exact body-fixed frame/).waitFor();
  await page.keyboard.press('Escape');
  await picker.getByText('Advanced configuration', { exact: true }).click();
  await picker.getByText('Override registration', { exact: true }).waitFor();
  assert.equal(await picker.getByRole('combobox', { name: 'Tile matrix set', exact: true }).count(), 0);
  await picker.getByText('Override coverage', { exact: true }).click();
  await picker.getByLabel('West longitude (°)', { exact: true }).waitFor();
  if (process.env.CL_IMAGERY_SCREENSHOTS) await picker.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/apollo-expanded.png` });
  await add.click();
  await page.waitForFunction(() => window.cosmo.getImagery('Moon').layers.some(layer => layer.runtime));
  const layer = await page.evaluate(() => window.cosmo.getImagery('Moon').layers.find(item => item.runtime));
  assert.equal(layer.source.layer, id);
  assert.equal(layer.source.crs, 'urn:ogc:def:crs:EPSG::104903');
  assert.equal(layer.source.frameRegistration, 'assumed');
  assert.deepEqual(layer.runtime.registration, { frame: layer.source.frame, status: 'assumed' });
  assert.ok(layer.bounds?.[0] < -65 && layer.bounds?.[2] > 179);
  await page.waitForFunction(id => window.cosmo.getImagery('Moon').layers.some(item => item.id === id && item.view?.drawn), layer.id, { timeout: 90_000 });
  await picker.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: `${layer.name} details`, exact: true }).click();
  const properties = page.getByRole('dialog', { name: layer.name, exact: true });
  await properties.getByText('trek.nasa.gov', { exact: true }).waitFor();
  await properties.getByText('Source details', { exact: true }).click();
  await properties.getByText(url, { exact: true }).waitFor();
  assert.equal(layer.source.endpoint, new URL(url).origin);
  await properties.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Moon', id), layer.id), true);
  console.log('Live Apollo 15 lunar WMTS discovered, validated and drew with recorded assumed frame registration');
  await checkLimitedLegacyWmts(layer.source.frame);
}


async function checkImageryHeader(section, width) {
  const panel = section.locator('../..');
  const add = panel.getByRole('button', { name: 'Add imagery', exact: true });
  if (await section.evaluate(summary => summary.parentElement.open)) await section.click();
  for (const open of [false, true]) {
    const label = await section.boundingBox();
    const action = await add.boundingBox();
    assert.ok(Math.abs(label.y + label.height / 2 - action.y - action.height / 2) < 1);
    assert.ok(label.x + label.width <= action.x + 1);
    if (process.env.CL_IMAGERY_SCREENSHOTS) {
      await panel.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/inspector-${width}-${open ? 'expanded' : 'collapsed'}.png` });
    }
    if (!open) {
      await add.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
      assert.equal(await section.evaluate(summary => summary.parentElement.open), false);
      await section.focus();
      await page.keyboard.press('Enter');
      assert.equal(await section.evaluate(summary => summary.parentElement.open), true);
    }
  }
}

async function checkOpacity(properties, layer, width) {
  const slider = properties.getByRole('slider', { name: `${layer.name} opacity`, exact: true });
  const initial = await slider.inputValue();
  const track = await slider.boundingBox();
  await slider.press('Home');
  await slider.press('ArrowRight');
  assert.equal(await slider.inputValue(), '0.05');
  for (const [key, value] of [['Home', '0'], [null, '0.5'], ['End', '1']]) {
    if (key) await slider.press(key);
    else await slider.click({ position: { x: track.width / 2, y: track.height / 2 } });
    assert.equal(await slider.inputValue(), value);
    const percent = `${Number(value) * 100}%`;
    assert.equal(await slider.getAttribute('aria-valuetext'), percent);
    assert.ok(Math.abs((await slider.boundingBox()).width - track.width) < 1);
    assert.equal(await page.evaluate(id => window.cosmo.getImagery('Moon').layers.find(item => item.id === id).opacity, layer.id), Number(value));
    if (process.env.CL_IMAGERY_SCREENSHOTS) {
      await properties.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/properties-${width}-${percent.slice(0, -1)}.png` });
    }
  }
  // Pointer can reach the ends of the same track used by the keyboard.
  for (const [x, value] of [[1, '0'], [track.width - 1, '1']]) {
    await slider.click({ position: { x, y: track.height / 2 } });
    assert.equal(await slider.inputValue(), value);
  }
  if (initial !== '1') await slider.fill(initial);
}

async function checkLroStack() {
  await page.goto(`${base}/?catalog=test-catalogs/lro-moon`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer?.getBodyMesh('Moon')?.terrainManager?.cubeImageryStats?.ready, null, { timeout: 90_000 });
  const tileUrl = 'https://lro-stack.test/{product}/{z}/{x}/{y}.png';
  await page.evaluate(() => window.renderer.waitForInitialAssets());
  const colors = ['rgba(255, 35, 35, 0.65)', 'rgba(35, 255, 35, 0.65)', 'rgba(35, 35, 255, 0.65)'];
  const tiles = await Promise.all(colors.map(rasterFixture));
  await page.route('https://lro-stack.test/**', route => route.fulfill({
    body: tiles[Number(new URL(route.request().url()).pathname.split('/')[1])], contentType: 'image/png',
    headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
  }));
  const [first, second, third] = await page.evaluate(async template => {
    window.cosmo.setPlaying(false);
    window.cosmo.untrack();
    window.cosmo.select('Moon');
    window.cosmo.setImageryVisible('Moon', 'nac', true);
    const layers = [];
    for (const [index, title] of ['Runtime regional A', 'Runtime regional B', 'Runtime regional C'].entries()) {
      layers.push(await window.cosmo.addImagery('Moon', {
        kind: 'xyz', template: template.replace('{product}', index), title, body: 'Moon', projection: 'geographic', latitudeConvention: 'planetocentric',
        levels: 4, tileSize: 256, bounds: [-20, -20, 30, 30],
      }));
    }
    return layers;
  }, tileUrl);
  assert.deepEqual([first.visible, second.visible, third.visible], [true, true, true]);
  await page.evaluate(() => window.cosmo.select('Moon'));
  const section = page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first();
  await checkImageryHeader(section, 'desktop');
  const fly = page.getByRole('button', { name: `Fly to ${third.name}`, exact: true });
  await fly.click();
  const ids = [first.id, second.id, third.id];
  await page.waitForFunction(ids => window.cosmo.getImagery('Moon').layers.filter(l => ids.includes(l.id)).every(l => l.view?.drawn), ids, { timeout: 90_000 });
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.evaluate(() => window.renderer.getBodyMesh('Moon').showImageryFootprint([-180, -60, 180, 60]));
  await page.waitForFunction(() => {
    const footprint = window.renderer.getBodyMesh('Moon').imageryFootprint;
    return footprint?.children.length === 2 && footprint.children.every(line => line.isLineLoop && line.geometry.drawRange.count > 0);
  });
  await page.evaluate(() => window.renderer.getBodyMesh('Moon').showImageryFootprint(null));
  const properties = page.getByRole('dialog', { name: third.name, exact: true });
  const openProperties = () => page.getByRole('button', { name: `${third.name} details`, exact: true }).click();
  await openProperties();
  await checkOpacity(properties, third, 'desktop');
  await properties.getByRole('button', { name: 'Close', exact: true }).click();
  await page.setViewportSize(narrow);
  await page.evaluate(() => window.cosmo.select('Moon'));
  const narrowSection = page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first();
  await checkImageryHeader(narrowSection, 'narrow');
  await openProperties();
  await assertOpaqueDialog(properties);
  await checkOpacity(properties, third, 'narrow');
  await properties.getByText('Source details', { exact: true }).click();
  await properties.getByText('Coverage', { exact: true }).waitFor();
  if (process.env.CL_IMAGERY_SCREENSHOTS) await properties.screenshot({ path: `${process.env.CL_IMAGERY_SCREENSHOTS}/properties-narrow.png` });
  const channels = () => page.evaluate(() => {
    const r = window.renderer;
    r.getBodyMesh('Moon').terrainManager.setDebugMode('imagery-unlit');
    const gl = r.getContext().webglRenderer.getContext();
    r.renderFrame();
    const center = new Uint8Array(4);
    gl.readPixels(Math.floor(gl.drawingBufferWidth / 2), Math.floor(gl.drawingBufferHeight / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, center);
    return [...center];
  });
  const blueAbove = await channels();
  await properties.getByRole('button', { name: `Move ${third.name} down` }).click();
  await page.waitForFunction(({ second, third }) => {
    const stack = window.renderer.getBodyMesh('Moon').terrainManager.cubeImageryLayer;
    const active = stack.composedSources.map(source => source.info.id);
    return active.includes(second) && active.includes(third) && active.indexOf(third) < active.indexOf(second);
  }, { second: second.id, third: third.id });
  const greenAbove = await channels();
  assert.ok(blueAbove[2] - greenAbove[2] > 12 && greenAbove[1] - blueAbove[1] > 12,
    `Expected GPU compositing to reflect the new order: ${blueAbove} → ${greenAbove}`);
  await page.evaluate(() => window.renderer.getBodyMesh('Moon').terrainManager.setDebugMode('none'));
  await properties.getByRole('checkbox', { name: 'Visible' }).uncheck();
  assert.ok(await properties.getByRole('slider').isDisabled());
  await page.waitForFunction(id => !window.cosmo.getImagery('Moon').layers.find(l => l.id === id)?.visible, third.id);
  await properties.getByRole('checkbox', { name: 'Visible' }).check();
  await page.waitForFunction(id => window.cosmo.getImagery('Moon').layers.find(l => l.id === id)?.view?.drawn, third.id, { timeout: 90_000 });
  await properties.getByRole('button', { name: `Remove ${third.name}` }).click();
  await properties.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: 'Add imagery', exact: true }).evaluate(el => document.activeElement === el), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  const configured = await page.evaluate(ids => {
    for (const id of ids) {
      if (!window.cosmo.removeImagery('Moon', id)) throw Error(`Could not remove ${id}`);
    }
    return window.cosmo.getImagery('Moon').layers.map(layer => layer.id);
  }, [first.id, second.id]);
  assert.deepEqual(configured, ['wac', 'nac', 'psr-nac']);
  console.log('LRO stack drew three runtime overlays alongside the catalog, verified pixel compositing order, coverage boundaries, properties and Fly to');
}

async function rasterFixture(color = '#b89a65') {
  const encoded = await page.evaluate(color => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, 256, 256);
    return canvas.toDataURL().split(',')[1];
  }, color);
  return Buffer.from(encoded, 'base64');
}

async function checkLimitedLegacyWmts(frame) {
  const root = 'https://limited-legacy.test';
  const url = `${root}/capabilities.xml`;
  const crs = 'IAU_2015:30100';
  const layer = 'limited';
  const matrixSet = 'lunar';
  const xml = `<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" version="1.0.0">
    <ows:ServiceIdentification><ows:Title>Lunar fixture</ows:Title><ows:ServiceType>OGC WMTS</ows:ServiceType><ows:ServiceTypeVersion>1.0.0</ows:ServiceTypeVersion></ows:ServiceIdentification>
    <Contents>
      <Layer><ows:Title>Limited lunar raster</ows:Title><ows:Identifier>${layer}</ows:Identifier>
        <Format>image/png</Format><Style isDefault="true"><ows:Identifier>default</ows:Identifier></Style>
        <TileMatrixSetLink><TileMatrixSet>${matrixSet}</TileMatrixSet><TileMatrixSetLimits>
          <TileMatrixLimits><TileMatrix>regional:mid</TileMatrix><MinTileRow>0</MinTileRow><MaxTileRow>0</MaxTileRow>
            <MinTileCol>2</MinTileCol><MaxTileCol>2</MaxTileCol></TileMatrixLimits>
        </TileMatrixSetLimits></TileMatrixSetLink>
        <ResourceURL format="image/png" resourceType="tile" template="${root}/{TileMatrix}/{TileRow}/{TileCol}.png" />
      </Layer>
      <TileMatrixSet><ows:Identifier>${matrixSet}</ows:Identifier><ows:SupportedCRS>${crs}</ows:SupportedCRS>
        ${['base', 'mid', 'fine'].map((id, z) => `<TileMatrix><ows:Identifier>regional:${id}</ows:Identifier>
          <ScaleDenominator>${Math.PI * 1737400 / (256 * 2 ** z * 0.00028)}</ScaleDenominator>
          <TopLeftCorner>90 -180</TopLeftCorner><TileWidth>256</TileWidth><TileHeight>256</TileHeight>
          <MatrixWidth>${2 ** (z + 1)}</MatrixWidth><MatrixHeight>${2 ** z}</MatrixHeight>
        </TileMatrix>`).join('')}
      </TileMatrixSet>
    </Contents></Capabilities>`;
  const tile = await rasterFixture();
  const requests = [];
  await page.route(`${root}/**`, async route => {
    const request = route.request().url();
    requests.push(request);
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
    if (request === url) {
      await route.fulfill({ contentType: 'application/xml', headers, body: xml });
    } else if (request === `${root}/regional:mid/0/2.png`) {
      await route.fulfill({ contentType: 'image/png', headers, body: tile });
    } else {
      await route.fulfill({ status: 404, headers });
    }
  });
  const added = await page.evaluate(async ({ url, layer, matrixSet, frame }) => {
    const source = { kind: 'wmts', url };
    const { products } = await window.cosmo.discoverImagery('Moon', source);
    if (!products[0]?.wmtsGrids[0]?.registration) throw new Error(JSON.stringify(products));
    return window.cosmo.addImagery('Moon', { ...source, layer, matrixSet, confirmFrame: frame, format: 'image/png' });
  }, { url, layer, matrixSet, frame });
  assert.equal(added.bounds, null);
  await page.waitForFunction(id => window.cosmo.getImagery('Moon').layers.some(item => item.id === id && item.view?.drawn), added.id, { timeout: 60_000 });
  assert.ok(requests.length >= 3, 'the ellipsoid renderer also requested the permitted tile');
  assert.ok(requests.slice(1).every(request => request === `${root}/regional:mid/0/2.png`), requests.join('\n'));
  assert.equal(await page.evaluate(id => window.cosmo.removeImagery('Moon', id), added.id), true);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  console.log('Limited WMTS fixture drew over the legacy ellipsoid using only its permitted address');
}

// Reuse the same scene, viewpoint and shared cache budgets for every sample.
// A local Vite module substitution isolates the original and candidate shader
// widths without shipping a browser setting for a larger, unqualified limit.
async function measureCapacity() {
  await page.setViewportSize({ width: 960, height: 648 });
  await page.addInitScript(() => {
    const gl = WebGL2RenderingContext.prototype;
    const originalLink = gl.linkProgram;
    window.imageryLinks = [];
    gl.linkProgram = function (program) {
      const shader = this.getAttachedShaders(program).map(s => this.getShaderSource(s)).find(source => source?.includes('cubePageFind'));
      if (!shader) return originalLink.call(this, program);
      const before = performance.now();
      originalLink.call(this, program);
      const linked = this.getProgramParameter(program, this.LINK_STATUS);
      window.imageryLinks.push({
        slots: Number(shader.match(/uniform CubeImagerySlot cubeLayers\[(\d+)\]/)?.[1] ?? (shader.match(/uniform int cubeLayer\d+_root/g) ?? []).length),
        linked, ms: performance.now() - before,
      });
    };
  });
  await page.route('https://capacity-imagery.test/**', route => route.fulfill({
    body: mixedTile, contentType: 'image/png',
    headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
  }));
  let mixedTile;
  const routedModule = '**/CubeImageryLayer.ts*';
  const conditions = (process.env.CL_IMAGERY_CAPACITY ?? '8:1,8:4,8:8,16:8,16:16')
    .split(',').map(k => k.split(':').map(Number));
  for (const [slots, count] of conditions) {
    let substituted = false;
    const replaceCapacity = async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/const ACTIVE_LAYER_LIMIT = \d+;/, () => {
        substituted = true;
        return `const ACTIVE_LAYER_LIMIT = ${slots};`;
      });
      await route.fulfill({ response, body });
    };
    await page.route(routedModule, replaceCapacity);
    await page.goto(`${base}/?catalog=test-catalogs/lro-moon`, { waitUntil: 'domcontentloaded' });
    await page.unroute(routedModule, replaceCapacity);
    await page.waitForFunction(() => window.renderer?.getBodyMesh('Moon')?.terrainManager?.cubeImageryStats?.ready, null, { timeout: 90_000 });
    assert.equal(substituted, true, 'Serve the local viewer through Vite to compare shader widths');
    if (!mixedTile) mixedTile = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d');
      context.fillStyle = 'rgba(155, 90, 100, 0.5)';
      context.fillRect(0, 0, 192, 256);
      context.fillStyle = 'rgba(100, 155, 230, 0.75)';
      context.fillRect(64, 0, 192, 192);
      return canvas.toDataURL().split(',')[1];
    }), 'base64');
    const setup = await page.evaluate(async ({ slots, count }) => {
      const body = window.renderer.getBodyMesh('Moon');
      if (body.activeImageryLayerLimit !== slots) throw Error(`Expected ${slots} active slots, got ${body.activeImageryLayerLimit}`);
      await window.renderer.waitForInitialAssets();
      window.cosmo.setPlaying(false);
      window.cosmo.untrack();
      window.cosmo.select('Moon');
      window.renderer.setLightingMode('flood');
      for (const layer of body.imageryLayers.filter(l => l.optional)) window.cosmo.setImageryVisible('Moon', layer.id, false);
      const ids = [];
      for (let i = 0; i < count - 1; i++) {
        const layer = await window.cosmo.addImagery('Moon', {
          kind: 'xyz', body: 'Moon', title: `Capacity ${i + 1}`, template: `https://capacity-imagery.test/${i}/{z}/{x}/{y}.png`,
          projection: 'geographic', latitudeConvention: 'planetocentric', levels: 4, tileSize: 256,
          bounds: i % 2 ? [-24, -24, 30, 30] : [-32, -25, 24, 25],
        });
        if (!window.cosmo.setImageryVisible('Moon', layer.id, false)) throw Error('Could not stage fixture');
        ids.push(layer.id);
      }
      const r = window.renderer;
      const view = body.imageryRegionView([-18, -14, 18, 14], 960 / 648, r.camera.fov, 'planetocentric');
      r.cameraController.flyToSurface(body, {
        position: view.position.multiplyScalar(r.scaleFactor), target: view.target.multiplyScalar(r.scaleFactor), up: view.up,
      }, { path: 'arc', duration: .3 });
      return ids;
    }, { slots, count });
    await page.waitForTimeout(500);
    const start = await page.evaluate(ids => {
      const start = performance.now();
      for (const id of ids) if (!window.cosmo.setImageryVisible('Moon', id, true)) throw Error('Could not activate fixture');
      return start;
    }, setup);
    await page.waitForFunction(ids => {
      const body = window.renderer.getBodyMesh('Moon');
      return body.surfaceTransitionState === 'streamed' && body.imageryLayers.filter(l => ids.includes(l.id))
        .every(l => l.view?.drawn && !l.view.refiningTiles);
    }, setup, { timeout: 90_000 });
    const convergenceMs = await page.evaluate(t => Math.round(performance.now() - t), start);
    await page.waitForTimeout(750);
    const result = await page.evaluate(async () => {
      const r = window.renderer;
      const gl = r.getContext().webglRenderer.getContext();
      const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      const pending = [], gpu = [], cpu = [];
      let disjoint = false;
      const poll = () => {
        if (ext && gl.getParameter(ext.GPU_DISJOINT_EXT)) disjoint = true;
        for (let i = pending.length - 1; i >= 0; i--) if (gl.getQueryParameter(pending[i], gl.QUERY_RESULT_AVAILABLE)) {
          gpu.push(gl.getQueryParameter(pending[i], gl.QUERY_RESULT) / 1e6);
          gl.deleteQuery(pending.splice(i, 1)[0]);
        }
      };
      const render = r.renderFrame;
      const frames = 90;
      r.renderFrame = function (...args) {
        if (cpu.length >= frames) return render.apply(this, args);
        const query = ext && gl.createQuery();
        if (query) gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
        const start = performance.now();
        try { return render.apply(this, args); }
        finally {
          cpu.push(performance.now() - start);
          if (query) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(query); }
          poll();
        }
      };
      try {
        for (let i = 0; i < frames + 10; i++) await new Promise(requestAnimationFrame);
        for (let i = 0; i < 60 && pending.length; i++) { await new Promise(requestAnimationFrame); poll(); }
      } finally {
        r.renderFrame = render;
        for (const query of pending) gl.deleteQuery(query);
      }
      const stats = values => {
        values.sort((a, b) => a - b);
        return { median: +values[Math.floor(values.length / 2)].toFixed(2),
          p95: +values[Math.floor(values.length * .95)].toFixed(2), samples: values.length };
      };
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      const imagery = r.getBodyMesh('Moon').terrainManager.cubeImageryStats;
      return {
        renderer: gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER),
        resolution: [gl.drawingBufferWidth, gl.drawingBufferHeight],
        fragmentUniformVectors: gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS),
        gpuMs: ext && !disjoint && gpu.length ? stats(gpu) : null, cpuMs: cpu.length ? stats(cpu) : null,
        imageryLinks: window.imageryLinks,
        cache: { pages: imagery.textures, residentBytes: imagery.textureBytes, budgetBytes: imagery.maxTextureBytes,
          allocatedBytes: imagery.gpuAllocatedBytes, publishedBlocks: imagery.blocks, gpuError: imagery.gpuError,
          view: r.getBodyMesh('Moon').imageryLayers.filter(l => l.visible).map(l => l.view?.zoomLevel) },
      };
    });
    assert.ok(result.imageryLinks.length && result.imageryLinks.every(link => link.linked), JSON.stringify(result));
    assert.equal(result.cache.gpuError, null);
    console.log(JSON.stringify({ slots, count, convergenceMs, ...result }));
  }
}
