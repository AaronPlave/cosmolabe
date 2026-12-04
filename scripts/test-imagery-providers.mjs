/** Live browser smoke. Run with a local viewer: node scripts/test-imagery-providers.mjs [viewer URL]. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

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
const fixtureImage = new PNG({ width: 256, height: 256 });
fixtureImage.data.fill(255);
const referenceTile = PNG.sync.write(fixtureImage);
let added;
try {
  await page.route('**/test-catalogs/provider-smoke-reference/**', route =>
    route.fulfill({ contentType: 'image/png', body: referenceTile }));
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
    if (body === 'Mars') {
      catalog.geographicLayers = [{
        id: 'smoke-polygon', name: 'Test regions', body,
        source: './provider-smoke-polygon.geojson',
        coordinates: { frame: 'IAU_MARS', latitude: 'planetocentric', longitudeDirection: 'east',
          longitudeDomain: '-180..180', referenceShape: { kind: 'sphere', radiusKm: radii[i] } },
      }];
      await page.route('**/test-catalogs/provider-smoke-polygon.geojson', handler => handler.fulfill({ json: {
        type: 'FeatureCollection', features: [{ type: 'Feature', id: 'jezero', properties: { name: 'Jezero test region' },
          geometry: { type: 'Polygon', coordinates: [[[77, 18], [78, 18], [78, 19], [77, 19], [77, 18]]] } }],
      } }));
    }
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
      const dialog = browserView(body);
      await chooseOption(dialog.getByLabel('Source', { exact: true }), plan.provider);
      await page.getByLabel('Search layers').fill(query);
      const row = dialog.locator('.product-row').filter({ hasText: expected });
      await row.first().waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('ul.results img')]
        .some(image => image.complete && image.naturalWidth > 0));
      await row.click();
      await dialog.getByText('Source details', { exact: true }).click();
      await dialog.getByText(/IAU_MOON \(assumed/).waitFor();
      await dialog.getByText('Source details', { exact: true }).click();
      await dialog.getByRole('button', { name: 'Add layer', exact: true }).click();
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
      const dialog = browserView(body);
      await chooseOption(dialog.getByLabel('Source', { exact: true }), plan.provider);
      await dialog.getByLabel('Search layers').fill('Jezero Mosaic');
      const mosaic = dialog.locator('.product-row').filter({ hasText: /MRO HiRISE, Jezero Mosaic, Controlled/ });
      await mosaic.waitFor();
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'regional');
      await chooseOption(dialog.getByLabel('Spatial scope'), 'view');
      await dialog.getByText('No matching layers in the current view.').waitFor();
      await dialog.getByText(/Showing products from a saved NASA catalog/).waitFor();
      assert.equal(await mosaic.count(), 0);
      assert.equal(await page.evaluate(() => window.cosmo.viewpoint('Jezero regional')), true);
      await mosaic.waitFor();
      assert.equal(await mosaic.getAttribute('aria-pressed'), 'false');
      await mosaic.focus();
      await page.keyboard.press('Enter');
      await dialog.locator('.detail-thumbnail:not([hidden])').waitFor();
      await dialog.getByText('Coverage', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Go to coverage' }).click();
      await dialog.getByRole('button', { name: 'Browse imagery' }).click();
      await mosaic.waitFor();
      assert.equal(await dialog.getByLabel('Search layers').inputValue(), 'Jezero Mosaic');
      const canvas = page.locator('canvas').first();
      const box = await canvas.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -125);
      await dialog.getByLabel('Search layers').waitFor();
      console.log('Mars: current-view filtering excludes Jezero from Gale and finds it at Jezero');
      await page.evaluate(() => {
        window.renderer.cameraController.cancelAnimation();
        window.cosmo.viewpoint('Jezero regional');
      });
      const layerNames = ['MRO HiRISE, Jezero Mosaic, Controlled', 'MRO CTX, Jezero Mosaic, Controlled'];
      for (const name of layerNames) {
        await dialog.getByRole('button', { name: `Add ${name}`, exact: true }).click();
        const remove = dialog.getByRole('button', { name: `Remove ${name}`, exact: true });
        await remove.waitFor();
        await page.waitForFunction(name => window.cosmo.getImagery('Mars').layers.some(row => row.name === name && row.view?.drawn), name);
        await remove.click();
        await page.waitForFunction(name => !window.cosmo.getImagery('Mars').layers.some(row => row.name === name), name);
        await dialog.locator('.product-row').filter({ hasText: name }).click();
        await dialog.getByRole('button', { name: 'Add layer', exact: true }).click();
        const detailsRemove = dialog.getByRole('button', { name: 'Remove layer', exact: true });
        await detailsRemove.click();
        await dialog.getByRole('button', { name: 'Add layer', exact: true }).click();
        await detailsRemove.waitFor();
        await dialog.getByRole('button', { name: 'Browse imagery' }).click();
      }
      // The stack handles opacity and order, while browsing also supports add and remove.
      await dialog.getByRole('button', { name: 'Mars imagery', exact: true }).click();
      const stack = page.getByRole('heading', { name: 'Surface layers', exact: true }).locator('..').locator('..');
      for (const name of layerNames) {
        await stack.getByRole('button', { name: `${name} details`, exact: true }).click();
        const layerDialog = page.getByRole('dialog', { name, exact: true });
        if (name === layerNames[0]) {
          const opacity = layerDialog.getByRole('slider');
          await opacity.press('ArrowLeft');
          await page.waitForFunction(name => window.cosmo.getImagery('Mars').layers.some(row => row.name === name && row.opacity < 1), name);
        }
        await layerDialog.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
      }
      await stack.getByRole('button', { name: 'Add imagery', exact: true }).click();
      assert.equal(await dialog.getByLabel('Search layers').inputValue(), 'Jezero Mosaic');
      assert.equal((await dialog.getByLabel('Coverage', { exact: true }).innerText()).trim(), 'Regional');
      await assertSourceControls(dialog);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'light' });
      await dialog.getByLabel('Search layers').waitFor();
      const narrow = await dialog.boundingBox();
      assert.ok(narrow && narrow.x >= 0 && narrow.x + narrow.width <= 390);
      assert.equal(await dialog.locator('.results').evaluate(list => list.scrollWidth <= list.clientWidth), true);
      await assertSourceControls(dialog);
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await dialog.getByLabel('Search layers').waitFor();
      console.log('Mars: two provider products drawn, adjusted and removed with the shared stack; browser fits a narrow sheet');

      await dialog.getByRole('button', { name: 'Mars imagery', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });

      // Four source pages miss the camera, then 41 layers match, then another
      // source page misses. Neither empty prefixes nor suffixes are UI pages.
      await page.evaluate(template => {
        const products = Array.from({ length: 241 }, (_, index) => ({
          id: String(index), title: `Fixture layer ${index}`,
          requiresInspection: index === 200,
          bounds: index >= 160 && index <= 200 ? [77, 18, 78, 19] : [137, -5, 138, -4],
        }));
        window.scopeSearchOffsets = [];
        const tail = new Promise(resolve => { window.releaseScopeSearch = resolve; });
        window.renderer.runtimeImagery.register({
          id: 'spatial-pagination-fixture', label: 'Spatial pagination fixture',
          search: async ({ offset, limit }) => {
            window.scopeSearchOffsets.push(offset);
            if (offset === 200) await tail;
            return { products: products.slice(offset, offset + limit), total: products.length, more: offset + limit < products.length };
          },
          resolve: async ({ product }) => {
            if (!window.finishDeferredInspection) await new Promise(resolve => { window.finishDeferredInspection = resolve; });
            return {
              source: { kind: 'xyz', template, body: 'Mars', projection: 'geographic', latitudeConvention: 'geodetic',
                levels: 2, tileSize: 256 },
              metadata: products[Number(product)],
            };
          },
        });
      }, `${base}/test-catalogs/provider-smoke-reference/{z}/{x}/{y}.png`);
      await page.getByRole('button', { name: 'Add imagery', exact: true }).last().click();
      await chooseOption(dialog.getByLabel('Source', { exact: true }), 'spatial-pagination-fixture');
      await chooseOption(dialog.getByLabel('Spatial scope'), 'all');
      await page.evaluate(() => window.cosmo.viewpoint('Jezero regional'));
      await chooseOption(dialog.getByLabel('Spatial scope'), 'view');
      await dialog.getByText('1–40 of 40 matches found').waitFor();
      await page.evaluate(() => window.releaseScopeSearch());
      await dialog.getByText('1–40 of 41 layers in view').waitFor();
      await dialog.locator('.product-row').filter({ hasText: 'Fixture layer 160' }).waitFor();
      await dialog.getByRole('button', { name: 'Next', exact: true }).click();
      await dialog.getByText('41–41 of 41 layers in view').waitFor();
      const deferredRow = dialog.locator('.product-row').filter({ hasText: 'Fixture layer 200' });
      await deferredRow.waitFor();
      const rowHeight = (await deferredRow.boundingBox()).height;
      assert.equal(await dialog.getByRole('button', { name: 'Next', exact: true }).isEnabled(), false);
      await dialog.getByRole('button', { name: 'Add Fixture layer 200', exact: true }).click();
      await page.waitForFunction(() => typeof window.finishDeferredInspection === 'function');
      await page.evaluate(() => window.finishDeferredInspection());
      const removeDeferred = dialog.getByRole('button', { name: 'Remove Fixture layer 200', exact: true });
      await removeDeferred.waitFor();
      assert.equal((await deferredRow.boundingBox()).height, rowHeight);
      assert.equal(await dialog.locator('p[role="status"]:visible').filter({ hasText: /Added Fixture layer/ }).count(), 0);
      await removeDeferred.click();
      await dialog.getByRole('button', { name: 'Previous', exact: true }).click();
      await dialog.getByText('1–40 of 41 layers in view').waitFor();
      assert.deepEqual(await page.evaluate(() => window.scopeSearchOffsets), [0, 40, 80, 120, 160, 200, 240]);
      await chooseOption(dialog.getByLabel('Spatial scope'), 'region');
      await chooseOption(dialog.getByLabel('Polygon', { exact: true }), { label: 'Test regions · Jezero test region' });
      await page.evaluate(() => window.cosmo.viewpoint('Gale regional'));
      await dialog.getByText('1–40 of 41 matches').waitFor();
      assert.deepEqual(await page.evaluate(() => window.scopeSearchOffsets), [0, 40, 80, 120, 160, 200, 240]);
      await chooseOption(dialog.getByLabel('Spatial scope'), 'view');
      await page.evaluate(() => {
        const r = window.renderer, body = r.getBodyMesh('Mars'), cc = r.cameraController;
        const inverse = body.mesh.quaternion.clone().invert();
        const position = r.camera.position.clone().sub(body.position).applyQuaternion(inverse);
        cc.jumpToSurface(body, {
          position, target: position.clone().add(position.clone().normalize().multiplyScalar(r.scaleFactor * 100)),
          up: r.camera.up.clone().applyQuaternion(inverse),
        });
      });
      await dialog.getByText('Bring Mars into view to find imagery here.').waitFor();
      assert.equal(await dialog.locator('.product-row').count(), 0);
      console.log('Mars: progressive current-view pages and fixed geographic polygon use cached results; off-body shows no matches');

      // Exercise a transient inspection failure and a failed provider refresh
      // through the same UI used for live providers.
      await page.evaluate((template) => {
        let inspections = 0;
        let refreshFailed = false;
        window.renderer.runtimeImagery.register({
          id: 'imagery-retry-fixture', label: 'Imagery retry fixture',
          search: async ({ refresh }) => {
            if (refresh && !refreshFailed) {
              refreshFailed = true;
              throw new Error('Fixture catalog unavailable');
            }
            return [
              { id: 'retry', title: 'Retryable mosaic', bounds: [77, 18, 78, 19], requiresInspection: true },
              { id: 'unsupported', title: 'Unsupported fixture', unavailable: 'Unsupported source raster' },
            ];
          },
          resolve: async () => {
            if (++inspections === 1) throw new Error('Fixture service timed out');
            return { source: { kind: 'xyz', template, body: 'Mars', projection: 'geographic', latitudeConvention: 'geodetic',
              levels: 2, tileSize: 256 },
            metadata: { id: 'retry', title: 'Retryable mosaic', bounds: [-180, -65, 179.9999, 65],
              choices: [{ matrixSet: 'fixture', format: 'image/png', crs: 'fixture', levels: 2, finestGridMeters: 4 }],
              details: { latitudeConvention: 'geodetic' } } };
          },
        });
      }, `${base}/test-catalogs/provider-smoke-reference/{z}/{x}/{y}.png`);
      await dialog.getByRole('button', { name: 'Mars imagery', exact: true }).click();
      await page.getByRole('button', { name: 'Add imagery', exact: true }).last().click();
      await chooseOption(dialog.getByLabel('Spatial scope'), 'all');
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'all');
      await chooseOption(dialog.getByLabel('Source', { exact: true }), 'imagery-retry-fixture');
      const retry = dialog.locator('.product-row').filter({ hasText: 'Retryable mosaic' });
      const unsupported = dialog.locator('.product-row').filter({ hasText: 'Unsupported fixture' });
      await retry.getByText('Compatibility check unavailable').waitFor();
      assert.equal(await unsupported.count(), 0);
      await dialog.getByLabel('Show incompatible layers').check();
      await unsupported.waitFor();
      assert.equal(await unsupported.locator('.thumbnail').count(), 1);
      await retry.click();
      await dialog.getByRole('button', { name: 'Retry compatibility check' }).click();
      await dialog.getByRole('button', { name: 'Add layer' }).waitFor();
      await dialog.getByText('4 m/px grid', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Browse imagery' }).click();
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'global');
      await retry.getByText(/4 m\/px grid.*Global \/ near-global/).waitFor();
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'regional');
      assert.equal(await retry.count(), 0);
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'all');
      await dialog.getByRole('button', { name: 'Refresh source' }).click();
      await dialog.getByText('Fixture catalog unavailable').waitFor();
      assert.equal(await retry.count(), 0);
      await dialog.getByRole('button', { name: 'Refresh source' }).click();
      await retry.click();
      await dialog.getByRole('button', { name: 'Add layer' }).waitFor();
      await dialog.getByRole('button', { name: 'Browse imagery' }).click();
      await chooseOption(dialog.getByLabel('Source', { exact: true }), 'murray-lab-ctx');
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'global');
      // Leave before the debounced query starts, then reopen the same browser.
      await dialog.getByLabel('Search layers').evaluate(input => {
        input.value = 'no such CTX layer';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.closest('section').querySelector('.surface-crumb-back').click();
      });
      await page.getByRole('button', { name: 'Add imagery', exact: true }).last().click();
      await dialog.getByText('No matching layers.').waitFor();
      await dialog.getByLabel('Search layers').fill('');
      const ctx = dialog.locator('.product-row').filter({ hasText: 'Murray Lab Global CTX Mosaic' });
      await ctx.getByText(/Global \/ near-global/).waitFor();
      await dialog.getByLabel('Search layers').evaluate(input => {
        for (const value of ['x', '']) {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await ctx.waitFor();
      await chooseOption(dialog.getByLabel('Source', { exact: true }), 'nasa-trek');
      await dialog.getByLabel('Search layers').fill('Global');
      for (const title of ['MGS MOC Atlas, Global Color Mosaic', 'THEMIS-IR Day, Global Mosaic', 'THEMIS-IR Night, Global Mosaic']) {
        await dialog.locator('.product-row').filter({ hasText: title }).getByText(/Global \/ near-global/).waitFor();
      }
      await chooseOption(dialog.getByLabel('Source', { exact: true }), 'murray-lab-ctx');
      await ctx.waitFor();
      await chooseOption(dialog.getByLabel('Coverage', { exact: true }), 'regional');
      assert.equal(await ctx.count(), 0);
      console.log('Mars: provider refresh and transient compatibility failures recover; CTX is near-global');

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
      await chooseOption(dialog.getByLabel('Source', { exact: true }), plan.provider);
      await dialog.getByLabel('Search layers').fill('MRO CTX');
      const distant = dialog.locator('.product-row').filter({ hasText: /MRO CTX, (?:Arcadia|22n048w) Mosaic/ });
      await distant.first().waitFor();
      assert.equal(await distant.count(), 2);
      await chooseOption(dialog.getByLabel('Spatial scope'), 'view');
      await dialog.getByText(/of \d+ layers in view/).waitFor();
      await dialog.locator('.product-row').filter({ hasText: /MRO CTX, Mosaic Olympus Mons/ }).waitFor();
      assert.equal(await distant.count(), 0);
      console.log('Mars: Olympus Mons close-up finds the local CTX mosaic and excludes Arcadia and 22n048w');
      await page.unroute(ellipsoidRoute);
    }
    await page.unroute(route);
  }

  await measureMarsTerrain();

  await page.goto(`${base}/?catalog=test-catalogs/earth-gibs-daily`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.getImagery('Earth')?.layers.length);
  const gibsId = 'MODIS_Aqua_CorrectedReflectance_TrueColor';
  const gibsTitle = await page.evaluate(async product => {
    window.cosmo.setPlaying(false);
    window.cosmo.select('Earth');
    window.cosmo.viewpoint('Earth from orbit');
    window.smokeTerrain = window.renderer.getBodyMesh('Earth').terrainManager;
    window.smokeTerrainEndpoint = window.cosmo.getSurfaceData('Earth').terrain?.endpoint;
    const source = { kind: 'provider', provider: 'nasa-gibs' };
    const { products } = await window.cosmo.discoverImagery('Earth', source, { query: product });
    const listed = products.find(row => row.id === product && row.choices.length);
    if (!listed?.thumbnailUrl) throw new Error('Missing compatible GIBS product or thumbnail');
    const preview = new Image();
    preview.src = listed.thumbnailUrl;
    await preview.decode();
    if (preview.naturalWidth !== 160) throw new Error('Unexpected GIBS preview dimensions');
    const monthly = await window.cosmo.discoverImagery('Earth', source, { query: 'MERRA2_2m_Air_Temperature_Assimilated_Monthly' });
    if (!monthly.products.some(row => /Only daily layers/.test(row.unavailable ?? ''))) throw new Error('Missing monthly compatibility reason');
    return listed.title;
  }, gibsId);
  await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const earth = browserView('Earth');
  await chooseOption(earth.getByLabel('Source', { exact: true }), 'nasa-gibs');
  await earth.getByLabel('Search layers').fill(gibsId);
  await earth.locator('.product-row').getByText(gibsTitle, { exact: true }).click();
  await chooseOption(earth.getByLabel(/Date policy/), 'fixed');
  await earth.getByLabel('UTC date').fill('2024-06-01');
  await earth.getByRole('button', { name: 'Add layer', exact: true }).click();
  await page.waitForFunction(id => window.cosmo.getImagery('Earth').layers.some(row => row.runtime?.product === id), gibsId);
  added = await page.evaluate(id => window.cosmo.getImagery('Earth').layers.find(row => row.runtime?.product === id), gibsId);
  await assertDrawAndRemove('Earth', added);
  await earth.getByRole('button', { name: 'Browse imagery' }).click();
  await chooseOption(earth.getByLabel('Source', { exact: true }), 'xyz');
  await earth.getByLabel('Tile template').fill(`${base}/test-catalogs/provider-smoke-reference/{z}/{y}/{x}.png`);
  await earth.getByLabel(/This raster uses Earth/).check();
  assert.ok(await earth.getByRole('button', { name: 'Add layer', exact: true }).isEnabled());
  console.log('Earth: GIBS discovered, drawn and removed');
} catch (error) {
  console.error((await page.locator('section[aria-label^="Browse imagery for"]:visible').allTextContents()).join(' ').slice(0, 1800));
  throw error;
} finally {
  await browser.close();
}

async function measureMarsTerrain() {
  await page.goto(`${base}/?catalog=test-catalogs/msl-dingo-gap`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.getImagery('Mars')?.layers.length, null, { timeout: 90_000 });
  await page.evaluate(() => {
    window.cosmo.setPlaying(false);
    window.cosmo.viewpoint('Dingo Gap Approach');
    window.cosmo.select('Mars');
  });
  await page.waitForFunction(() => window.cosmo.getSurfaceData('Mars').terrain?.runtime.drawn, null, { timeout: 120_000 });
  await page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first().click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const dialog = browserView('Mars');
  await dialog.getByLabel('Search layers').fill('Pahrump Hills');
  const row = dialog.locator('.product-row').filter({ hasText: 'Pahrump Hills' }).first();
  await row.waitFor();
  await page.evaluate(() => {
    const mesh = window.renderer.getBodyMesh('Mars');
    window.outlineTiming = { first: null, calls: [] };
    document.querySelector('ul.results').addEventListener('pointerover', () => {
      window.outlineTiming.input = performance.now();
    }, { once: true });
    const add = mesh.add;
    mesh.add = function (...objects) {
      for (const group of objects) for (const line of group.children.filter(o => o.isLine)) {
        const before = line.onBeforeRender;
        line.onBeforeRender = function (...args) {
          const start = performance.now();
          before.apply(this, args);
          if (window.outlineTiming.calls.length < 30) window.outlineTiming.calls.push(performance.now() - start);
        };
        line.onAfterRender = () => {
          const color = line.geometry.getAttribute('color');
          if (window.outlineTiming.first === null && line.geometry.drawRange.count > 0
            && Array.from({ length: color.count }, (_, index) => color.getW(index)).some(alpha => alpha > 0)) {
            window.outlineTiming.first = performance.now() - window.outlineTiming.input;
          }
        };
      }
      return add.apply(this, objects);
    };
  });
  await row.hover();
  await page.waitForFunction(() => Number.isFinite(window.outlineTiming.first) && window.outlineTiming.calls.length >= 20);
  const timing = await page.evaluate(() => window.outlineTiming);
  console.log(`Mars terrain outline: ${timing.first.toFixed(1)} ms from pointer to first visible outline submission, max ${Math.max(...timing.calls).toFixed(2)} ms in ${timing.calls.length} outline callbacks`);

  // Compare three pivots at the same camera position, terrain altitude and
  // projection using identical physical mouse drags in the scene.
  await dialog.getByRole('button', { name: 'Mars imagery', exact: true }).click();
  await page.getByRole('button', { name: 'Close Surface layers' }).click();
  const samples = [];
  for (const pivot of ['body centre', 'overhead local', 'oblique local']) {
    await page.evaluate(pivot => {
      const r = window.renderer, cc = r.cameraController, camera = r.camera, body = r.getBodyMesh('Mars');
      cc.cancelAnimation();
      cc.controls.enableDamping = false;
      const view = window.measureView ??= body.imageryRegionView([137.36, -4.66, 137.45, -4.59], camera.aspect, camera.fov, 'planetocentric');
      const target = view.target.clone();
      const up = view.up;
      const position = target.clone().addScaledVector(view.position.clone().sub(target).normalize(), 8);
      if (pivot === 'body centre') target.set(0, 0, 0);
      if (pivot === 'oblique local') target.addScaledVector(up, 24);
      cc.jumpToSurface(body, { position: position.multiplyScalar(r.scaleFactor), target: target.multiplyScalar(r.scaleFactor), up });
      window.measureOrbit = () => {
        const groundRadius = view.target.length();
        return {
          eye: camera.position.toArray(), quaternion: camera.quaternion.clone(),
          altitudeKm: camera.position.distanceTo(body.position) / r.scaleFactor - groundRadius,
          fov: camera.fov,
          leverKm: camera.position.distanceTo(cc.controls.target) / r.scaleFactor,
          rotate: cc.controls.rotateSpeed, zoom: cc.controls.zoomSpeed,
        };
      };
    }, pivot);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const before = await page.evaluate(() => { window.dragBefore = window.measureOrbit(); return window.dragBefore; });
    await page.mouse.move(650, 430);
    await page.mouse.down();
    await page.mouse.move(750, 430, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => {
      const now = window.measureOrbit(), prior = window.dragBefore;
      return {
        angularDeg: now.quaternion.angleTo(prior.quaternion) * 180 / Math.PI,
        translationKm: Math.hypot(...now.eye.map((value, index) => value - prior.eye[index])) / window.renderer.scaleFactor,
      };
    });
    samples.push({ pivot, altitudeKm: before.altitudeKm, fov: before.fov, leverKm: before.leverKm,
      rotate: before.rotate, zoom: before.zoom, ...after });
  }
  console.log('Mars terrain camera at matched altitude/FOV, 100 px drag', JSON.stringify(samples));
  assert.ok(samples.every(sample => Number.isFinite(sample.altitudeKm) && sample.angularDeg > 0));
  assert.ok(samples.every(sample => Math.abs(sample.altitudeKm - samples[0].altitudeKm) < 0.05 && sample.fov === samples[0].fov));
}

async function assertSourceControls(dialog) {
  const source = dialog.getByLabel('Source', { exact: true });
  assert.equal(await source.getAttribute('data-slot'), 'select-trigger');
  assert.ok(await source.locator('svg').isVisible());
  const refresh = dialog.getByRole('button', { name: /^(Refresh source|Recheck services)$/ });
  const [selectBox, refreshBox] = await Promise.all([source.boundingBox(), refresh.boundingBox()]);
  assert.ok(selectBox && refreshBox);
  assert.ok(Math.abs(selectBox.y + selectBox.height / 2 - refreshBox.y - refreshBox.height / 2) < 1);
  await source.press('Enter');
  const wmts = page.getByRole('option', { name: 'WMTS GetCapabilities' });
  await wmts.hover();
  const highlighted = page.locator('[role="listbox"][data-state="open"] [role="option"][data-highlighted]');
  assert.equal(await highlighted.innerText(), 'WMTS GetCapabilities');
  const hoverColors = option => option.evaluate(item => {
    const { backgroundColor, color } = getComputedStyle(item);
    return { backgroundColor, color };
  });
  const pointer = await hoverColors(highlighted);
  assert.deepEqual(pointer, { backgroundColor: 'rgba(220, 224, 232, 0.07)', color: 'rgb(231, 232, 234)' });
  await page.keyboard.press('ArrowDown');
  assert.equal(await highlighted.innerText(), 'XYZ tile template');
  assert.deepEqual(await hoverColors(highlighted), pointer);
  await page.keyboard.press('Escape');
}

async function chooseOption(trigger, option) {
  await trigger.click();
  const popup = page.locator('[role="listbox"][data-state="open"]');
  if (typeof option === 'string') {
    await popup.locator(`[role="option"][data-value="${option}"]`).click();
  } else {
    await popup.getByRole('option', { name: option.label, exact: true }).click();
  }
}

function browserView(body) {
  return page.getByRole('region', { name: `Browse imagery for ${body}` });
}

async function assertDrawAndRemove(body, layer) {
  await page.waitForFunction(({ body, id }) => window.cosmo.getImagery(body).layers.some(row => row.id === id && row.view?.drawn),
    { body, id: layer.id }, { timeout: 60_000 });
  assert.equal(await page.evaluate(({ body, id }) => window.cosmo.removeImagery(body, id)
    && window.renderer.getBodyMesh(body).terrainManager === window.smokeTerrain
    && window.cosmo.getSurfaceData(body).terrain?.endpoint === window.smokeTerrainEndpoint
    && !window.cosmo.getImagery(body).layers.some(row => row.id === id), { body, id: layer.id }), true);
}
