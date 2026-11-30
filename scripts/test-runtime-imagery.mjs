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
    await page.getByRole('combobox', { name: 'Layer', exact: true }).selectOption(layer);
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
    await page.getByRole('button', { name: `${added.name} details`, exact: true }).click();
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
