/** Live browser smoke. Run with a local viewer: node scripts/test-imagery-providers.mjs [viewer URL]. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://127.0.0.1:5187';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CL_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  args: ['--ignore-gpu-blocklist', '--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--enable-unsafe-swiftshader'])],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(30_000);

// The smoke supplies a small scene so the products under test are absent
// before discovery. Enceladus uses its published sphere-based terrain.
const names = ['Moon', 'Mars', 'Enceladus'];
const radii = [1737.4, 3396.19, 252.1];
const ids = [301, 499, 602];
const baseline = 'https://trek.nasa.gov/tiles/Moon/EQ/LRO_WAC_Mosaic_Global_303ppd_v02/1.0.0/default/default028mm';
const referenceTile = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let added;
try {
  await page.route('**/test-catalogs/provider-smoke-reference/**', route =>
    route.fulfill({ contentType: 'image/png', body: Buffer.from(referenceTile, 'base64') }));
  for (let i = 0; i < names.length; i++) {
    const body = names[i];
    const terrain = i === 2 ? {
      type: 'quantized-mesh', frame: 'IAU_ENCELADUS',
      url: 'https://trek.nasa.gov/tiles/terrain/enceladus/master/',
      datum: { verticalDatum: 'reference-sphere', heightConvention: 'radial' },
    } : undefined;
    const catalog = {
      name: `${body} provider smoke`, defaultTime: '2025-01-15T00:00:00Z',
      defaultViewpoint: 'Overview',
      items: [
        { name: 'Overview', type: 'Viewpoint', center: body, distance: 3 * radii[i], latitude: 12, longitude: 19 },
        ...(body === 'Mars' ? [
          { name: 'Gale regional', type: 'Viewpoint', center: body, distance: radii[i] + 150, latitude: -4.6, longitude: 137.4 },
          { name: 'Jezero regional', type: 'Viewpoint', center: body, distance: radii[i] + 150, latitude: 18.45, longitude: 77.4 },
          { name: 'Olympus Mons close-up', type: 'Viewpoint', center: body, distance: radii[i] + 81, latitude: 18.65, longitude: -133.8 },
        ] : []),
        { name: body, naifId: ids[i], class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] },
          rotationModel: { type: 'Builtin', name: `IAU_${body.toUpperCase()}` },
          geometry: { type: 'Globe', radius: radii[i], terrain, imagery: [{
            id: 'base', url: i === 0 ? baseline + '/{z}/{y}/{x}.jpg' : './provider-smoke-reference/{z}/{y}/{x}.png', levels: 2,
          }] } },
      ],
    };
    const route = '**/test-catalogs/provider-smoke.json*';
    await page.route(route, handler => handler.fulfill({ json: catalog }));
    await page.goto(`${base}/?catalog=test-catalogs/provider-smoke`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(body => window.cosmo?.getImagery(body)?.layers.length, body);
    await page.evaluate(body => {
      window.cosmo.setPlaying(false);
      window.cosmo.select(body);
      window.smokeTerrain = window.renderer.getBodyMesh(body).terrainManager;
      window.smokeTerrainEndpoint = window.cosmo.getSurfaceData(body).terrain?.endpoint;
    }, body);
    if (terrain) await page.waitForFunction(body => window.cosmo.getSurfaceData(body).terrain?.runtime.drawn, body);
    const query = ['WAC', 'THEMIS', 'mosaic'][i];
    const expected = [/LRO LROC WAC Image Mosaic/, /THEMIS-IR Day, Global Mosaic/, /Cassini ISS Color Mosaic 100mpp/][i];
    const plan = { kind: 'provider', provider: 'nasa-trek' };

    if (i === 0) {
      await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
      await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add imagery for Moon', exact: true });
      await dialog.getByRole('combobox').first().selectOption(plan.provider);
      await page.getByRole('button', { name: 'Find layers' }).click();
      await page.getByLabel('Search layers').fill(query);
      const row = dialog.getByRole('button', { name: expected });
      await row.getByText('Compatible', { exact: true }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('ul.results img')]
        .some(image => image.complete && image.naturalWidth > 0));
      await row.click();
      await dialog.getByText('Source details', { exact: true }).click();
      await dialog.getByText(/IAU_MOON \(assumed/).waitFor();
      await page.getByRole('button', { name: 'Add layer', exact: true }).click();
      await page.waitForFunction(body => window.cosmo.getImagery(body).layers.some(l => l.runtime?.provider === 'nasa-trek'), body);
      added = await page.evaluate(body => window.cosmo.getImagery(body).layers.find(l => l.runtime?.provider === 'nasa-trek'), body);
    } else {
      const products = await page.evaluate(({ body, plan, query }) => window.cosmo.discoverImagery(body, plan, { query }), { body, plan, query });
      const product = products.products.find(row => row.requiresInspection && expected.test(row.title));
      assert.ok(product, `Missing ${body} Trek product`);
      assert.equal(product.requiresInspection, true);
      added = await page.evaluate(async ({ body, plan, product }) => {
        const preview = await window.cosmo.discoverImagery(body, { ...plan, product });
        if (!preview.products[0].choices.length) throw new Error('Missing compatible source grid');
        return window.cosmo.addImagery(body, { ...plan, product });
      }, { body, plan, product: product.id });
    }
    assert.equal(added.runtime.registration.status, 'assumed');
    assert.match(added.name, expected);
    await assertDrawAndRemove(body, added);
    console.log(`${body}: discovered, drew and removed ${added.name}`);

    if (i === 1) {
      const listed = await page.evaluate(body => window.cosmo.discoverImagery(body, { kind: 'provider', provider: 'nasa-trek' }, { query: 'Alluvial Fans' }), body);
      assert.match(listed.products[0].unavailable, /vector/);
      const polar = await page.evaluate(body => window.cosmo.discoverImagery(body, { kind: 'provider', provider: 'nasa-trek' }, { query: 'THEMIS' }), body);
      assert.ok(polar.products.some(row => /Polar stereographic/.test(row.unavailable ?? '')));
      added = await page.evaluate(body => window.cosmo.addImagery(body, { kind: 'provider', provider: 'murray-lab-ctx', product: 'ctx' }), body);
      await assertDrawAndRemove(body, added);
      added = await page.evaluate(body => window.cosmo.addImagery(body, {
        kind: 'xyz', title: 'Custom CTX', body, projection: 'geographic', latitudeConvention: 'planetocentric',
        template: 'https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX/MapServer/tile/{z}/{y}/{x}', tileSize: 512, levels: 13,
      }), body);
      await assertDrawAndRemove(body, added);
      console.log('Mars: independent CTX and custom XYZ drew and removed');

      assert.equal(await page.evaluate(() => window.cosmo.viewpoint('Gale regional')), true);
      await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
      await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add imagery for Mars', exact: true });
      await dialog.getByRole('combobox').first().selectOption(plan.provider);
      await dialog.getByRole('button', { name: 'Find layers' }).click();
      await dialog.getByLabel('Search layers').fill('Jezero Mosaic');
      const mosaic = dialog.getByRole('button', { name: /MRO HiRISE, Jezero Mosaic, Controlled/ });
      await mosaic.getByText('Compatible', { exact: true }).waitFor();
      await dialog.getByLabel('In current view').check();
      await dialog.getByText(/No layers with matching coverage/).waitFor();
      assert.equal(await mosaic.count(), 0);
      assert.equal(await page.evaluate(() => window.cosmo.viewpoint('Jezero regional')), true);
      await dialog.getByRole('button', { name: 'Update view' }).click();
      await mosaic.getByText('Compatible', { exact: true }).waitFor();
      assert.equal(await mosaic.getAttribute('aria-pressed'), 'false');
      console.log('Mars: current-view filtering excludes Jezero from Gale and finds it at Jezero');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      // Four source pages miss the camera, then 41 layers match, then another
      // source page misses. Neither empty prefixes nor suffixes are UI pages.
      await page.evaluate(() => {
        const products = Array.from({ length: 241 }, (_, index) => ({
          id: String(index), title: `Fixture layer ${index}`,
          bounds: index >= 160 && index <= 200 ? [77, 18, 78, 19] : [137, -5, 138, -4],
        }));
        window.scopeSearchOffsets = [];
        window.renderer.runtimeImagery.register({
          id: 'spatial-pagination-fixture', label: 'Spatial pagination fixture',
          search: async ({ offset, limit }) => {
            window.scopeSearchOffsets.push(offset);
            return { products: products.slice(offset, offset + limit), total: products.length, more: offset + limit < products.length };
          },
        });
      });
      await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
      await dialog.getByRole('combobox').first().selectOption('spatial-pagination-fixture');
      await dialog.getByRole('button', { name: 'Find layers' }).click();
      await dialog.getByLabel('In current view').check();
      await dialog.getByText('1–40 of 41 layers in view').waitFor();
      await dialog.getByRole('button', { name: /Fixture layer 160/ }).waitFor();
      await dialog.getByRole('button', { name: 'Next', exact: true }).click();
      await dialog.getByText('41–41 of 41 layers in view').waitFor();
      await dialog.getByRole('button', { name: /Fixture layer 200/ }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Next', exact: true }).isEnabled(), false);
      await dialog.getByRole('button', { name: 'Previous', exact: true }).click();
      await dialog.getByText('1–40 of 41 layers in view').waitFor();
      await dialog.getByRole('button', { name: 'Update view', exact: true }).click();
      assert.deepEqual(await page.evaluate(() => window.scopeSearchOffsets), [0, 40, 80, 120, 160, 200, 240]);
      console.log('Mars: filtered pages skip all nonmatches, with no extra source calls on Previous, Next or Update view');

      // Use Mars's real ellipsoid for the close-up, where the old filter ran
      // out of subdivisions and treated distant patches as visible.
      const ellipsoidRoute = '**/test-catalogs/provider-smoke-ellipsoid.json*';
      const mars = catalog.items.find(item => item.name === body);
      const { radius, ...geometry } = mars.geometry;
      await page.route(ellipsoidRoute, handler => handler.fulfill({ json: {
        ...catalog, defaultViewpoint: 'Olympus Mons close-up',
        items: catalog.items.map(item => item === mars ? {
          ...mars, geometry: { ...geometry, radii: [radius, radius, 3376.2] },
        } : item),
      } }));
      await page.goto(`${base}/?catalog=test-catalogs/provider-smoke-ellipsoid`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.cosmo?.getImagery('Mars')?.layers.length);
      await page.evaluate(() => { window.cosmo.setPlaying(false); window.cosmo.select('Mars'); });
      await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
      await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
      await dialog.getByRole('combobox').first().selectOption(plan.provider);
      await dialog.getByRole('button', { name: 'Find layers' }).click();
      await dialog.getByLabel('Search layers').fill('MRO CTX');
      const distant = dialog.getByRole('button', { name: /MRO CTX, (?:Arcadia|22n048w) Mosaic/ });
      await distant.first().waitFor();
      assert.equal(await distant.count(), 2);
      await dialog.getByLabel('In current view').check();
      await dialog.getByText(/of \d+ layers in view/).waitFor();
      await dialog.getByRole('button', { name: /MRO CTX, Mosaic Olympus Mons/ }).waitFor();
      assert.equal(await distant.count(), 0);
      console.log('Mars: Olympus Mons close-up finds the local CTX mosaic and excludes Arcadia and 22n048w');
      await page.unroute(ellipsoidRoute);
    }
    await page.unroute(route);
  }

  await page.goto(`${base}/?catalog=test-catalogs/earth-gibs-daily`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.getImagery('Earth')?.layers.length);
  added = await page.evaluate(async () => {
    window.cosmo.setPlaying(false);
    window.cosmo.viewpoint('Earth from orbit');
    window.smokeTerrain = window.renderer.getBodyMesh('Earth').terrainManager;
    window.smokeTerrainEndpoint = window.cosmo.getSurfaceData('Earth').terrain?.endpoint;
    const source = { kind: 'provider', provider: 'nasa-gibs' };
    const product = 'MODIS_Aqua_CorrectedReflectance_TrueColor';
    const { products } = await window.cosmo.discoverImagery('Earth', source, { query: product });
    const listed = products.find(row => row.id === product && row.choices.length);
    if (!listed?.thumbnailUrl) throw new Error('Missing compatible GIBS product or thumbnail');
    const preview = new Image();
    preview.src = listed.thumbnailUrl;
    await preview.decode();
    if (preview.naturalWidth !== 160) throw new Error('Unexpected GIBS preview dimensions');
    const monthly = await window.cosmo.discoverImagery('Earth', source, { query: 'MERRA2_2m_Air_Temperature_Assimilated_Monthly' });
    if (!monthly.products.some(row => /Only daily layers/.test(row.unavailable ?? ''))) throw new Error('Missing monthly compatibility reason');
    return window.cosmo.addImagery('Earth', { ...source, product, time: { policy: 'fixed', date: '2024-06-01' } });
  });
  await assertDrawAndRemove('Earth', added);
  console.log('Earth: GIBS discovered, drawn and removed');
} finally {
  await browser.close();
}

async function assertDrawAndRemove(body, layer) {
  await page.waitForFunction(({ body, id }) => window.cosmo.getImagery(body).layers.some(row => row.id === id && row.view?.drawn),
    { body, id: layer.id }, { timeout: 60_000 });
  assert.equal(await page.evaluate(({ body, id }) => window.cosmo.removeImagery(body, id)
    && window.renderer.getBodyMesh(body).terrainManager === window.smokeTerrain
    && window.cosmo.getSurfaceData(body).terrain?.endpoint === window.smokeTerrainEndpoint
    && !window.cosmo.getImagery(body).layers.some(row => row.id === id), { body, id: layer.id }), true);
}
