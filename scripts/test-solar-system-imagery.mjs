/** Live regression against the unmodified Solar System catalog. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://127.0.0.1:5187';
const captureDir = process.env.CL_IMAGERY_CAPTURES;
const trek = { kind: 'provider', provider: 'nasa-trek' };
const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  page.setDefaultTimeout(45_000);
  // Forward the live responses with Node's verified TLS in environments where
  // Chromium cannot trust the development proxy's certificate.
  if (process.env.CL_TREK_NODE_TRANSPORT === '1') {
    await page.route('https://trek.nasa.gov/**', async route => {
      try {
        const origin = route.request().headers().origin;
        const result = await fetch(route.request().url(), {
          headers: origin ? { origin } : {}, signal: AbortSignal.timeout(15_000),
        });
        const headers = Object.fromEntries(result.headers);
        delete headers['content-length'];
        delete headers['content-encoding'];
        await route.fulfill({ status: result.status, headers, body: Buffer.from(await result.arrayBuffer()) });
      } catch {
        await route.abort().catch(() => {});
      }
    });
  }
  // Keep the authored surfaces being tested and skip unrelated texture downloads.
  await page.route('**/textures/**', route => /\/(?:earth-5k|moon-4k|moon-normal-16k|moon-displacement-2k|callisto|mars[^/]*|titan)\./i.test(new URL(route.request().url()).pathname)
    ? route.continue() : route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (/Shader Error|GL_INVALID/.test(message.text())) errors.push(message.text()); });
  if (captureDir) await mkdir(captureDir, { recursive: true });
  const capture = async name => {
    if (!captureDir) return;
    const clip = await page.locator('canvas').first().boundingBox();
    if (clip) await page.screenshot({ clip, path: `${captureDir}/${name}.png` });
  };
  const load = async () => {
    await page.goto(`${base}/?test=1&catalog=test-catalogs/base/solarsys`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 120_000 });
    await page.evaluate(() => {
      window.cosmo.setPlaying(false);
      window.renderer.setLightingMode('flood');
      window.renderer.setBloom({ enabled: false });
    });
  };
  await load();
  console.log('Standard Solar System catalog ready');

  const picker = body => page.getByRole('region', { name: `Browse imagery for ${body}` });
  const open = async body => {
    await page.evaluate(body => window.cosmo.select(body), body);
    await page.getByRole('button', { name: 'Add imagery', exact: true }).first().click();
    await picker(body).waitFor();
  };
  await open('Earth');
  console.log('Earth picker opened');
  assert.ok(await picker('Earth').getByLabel('Source', { exact: true }).count());
  // Changing bodies while the picker is open must invalidate its target.
  await page.evaluate(() => window.cosmo.select('Moon'));
  await picker('Earth').waitFor({ state: 'hidden' });
  await open('Moon');
  console.log('Moon picker opened');
  const source = picker('Moon').getByLabel('Source', { exact: true });
  await source.click();
  await page.locator('[role="listbox"][data-state="open"] [data-value="nasa-trek"]').click();
  await picker('Moon').getByLabel('Search layers').fill('WAC');
  await picker('Moon').locator('.product-row').filter({ hasText: /WAC/ }).first().waitFor();
  await page.keyboard.press('Escape');

  const cases = [
    { body: 'Moon', query: 'WAC', title: /LRO LROC WAC Image Mosaic/, point: [20, -30], range: 640 },
    { body: 'Callisto', query: '5513', title: /154mpp, 5513/, point: [-4.8, -4.4], range: 80 },
    { body: 'Mars', query: 'Global Geology', title: /^Global Geology$/, point: [18.4, 77.5], range: 570 },
    { body: 'Titan', query: 'P19658', title: /Cassini ISS Global Mosaic/, point: [-10, -100], range: 550 },
  ];
  for (const { body, query, title, point, range } of cases) {
    await page.evaluate(({ body, point, range }) => {
      window.cosmo.select(body);
      window.cosmo.gotoCoordinates(body, ...point, { view: 'overhead', rangeKm: range });
    }, { body, point, range });
    const results = await page.evaluate(({ body, query, trek }) => window.cosmo.discoverImagery(body, trek, { query }), { body, query, trek });
    const product = results.products.find(item => !item.unavailable && title.test(item.title));
    assert.ok(product, `Missing compatible ${body} product: ${JSON.stringify(results.products.map(({ title, unavailable }) => [title, unavailable]))}`);
    console.log(`${body}: discovered ${product.title}`);
    await capture(`${body.toLowerCase()}-before`);
    const preview = await page.evaluate(({ body, id, trek }) => window.cosmo.discoverImagery(body, { ...trek, product: id }),
      { body, id: product.id, trek });
    assert.ok(preview.products[0]?.choices.length, `No compatible service for ${product.title}`);
    const layer = await page.evaluate(({ body, id, trek }) => window.cosmo.addImagery(body, { ...trek, product: id }), { body, id: product.id, trek });
    assert.equal(layer.runtime?.registration?.status, 'assumed');
    await page.waitForFunction(({ body, id }) => window.cosmo.getImagery(body).layers.some(item => item.id === id && item.view?.drawn),
      { body, id: layer.id }, { timeout: 120_000 });
    assert.ok(await page.evaluate(() => window.cosmo.getImagery('Earth').layers.every(item => !item.runtime)));
    if (body === 'Moon') {
      assert.ok(await page.evaluate(() => {
        const moon = window.renderer.getBodyMesh('Moon');
        const base = moon.mesh.material;
        let matchingRelief = false;
        moon.terrainManager.group.traverse(mesh => {
          const material = mesh.material;
          if (material?.displacementMap && material.displacementMap === base.displacementMap
            && material.displacementScale === 1000 * base.displacementScale
            && material.displacementBias === 1000 * base.displacementBias) matchingRelief = true;
        });
        return matchingRelief;
      }), 'The streamed Moon should use the original displacement texture and relief scale');
    }
    await capture(body.toLowerCase());
    assert.ok(await page.evaluate(({ body, id }) => window.cosmo.removeImagery(body, id)
      && window.cosmo.getImagery(body).surface === null, { body, id: layer.id }));
    console.log(`${body}: drew and removed ${layer.name}`);
  }
  await open('Callisto');
  const scene = await page.evaluate(() => {
    const id = window.cosmo.getScene().id;
    const url = new URL(location.href);
    url.searchParams.set('catalog', 'test-catalogs/base/earth-system');
    history.pushState(null, '', url);
    dispatchEvent(new PopStateEvent('popstate'));
    return id;
  });
  await page.waitForFunction(id => {
    const scene = window.cosmo?.getScene();
    return scene?.ready && scene.id !== id && !window.renderer.getBodyMesh('Callisto');
  }, scene, { timeout: 120_000 });
  await picker('Callisto').waitFor({ state: 'hidden' });
  await open('Earth');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
