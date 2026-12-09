/** Live regression against the unmodified Solar System catalog. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import sharp from 'sharp';

const base = process.argv[2] ?? 'http://127.0.0.1:5187';
const captureDir = process.env.CL_IMAGERY_CAPTURES;
const trek = { kind: 'provider', provider: 'nasa-trek' };
const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
let page;
try {
  page = await browser.newPage({ viewport: { width: 900, height: 600 } });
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
    await page.getByRole('progressbar', { name: /^Loading / }).waitFor({ state: 'hidden', timeout: 120_000 });
    assert.ok(await page.evaluate(body => window.cosmo.select(body), body));
    const panel = page.locator('.instrument').filter({ has: page.getByRole('heading', { name: body, exact: true }) });
    const summary = panel.locator('.imagery-section summary');
    await summary.waitFor();
    if (!await summary.evaluate(element => element.parentElement.open)) await summary.click();
    await panel.getByRole('button', { name: 'Add imagery', exact: true }).click();
    await picker(body).waitFor();
  };

  let callistoTileRequests = 0;
  page.on('request', request => {
    if (/\/GLL_SSI_Imagery_154mpp_5513r\/1\.0\.0\/.*\.png$/i.test(new URL(request.url()).pathname)) callistoTileRequests++;
  });
  const checkCallistoCoverage = async stage => {
    const requestsBefore = callistoTileRequests;
    const isStatic = () => {
      const mesh = window.renderer.getBodyMesh('Callisto');
      return !mesh.terrainManager && mesh.mesh.visible && window.cosmo.getImagery('Callisto').layers.length === 0;
    };
    assert.ok(await page.evaluate(isStatic));
    await page.evaluate(() => window.cosmo.gotoCoordinates('Callisto', -4, -5.5, { view: 'overhead', rangeKm: 120 }));
    await open('Callisto');
    const dialog = picker('Callisto');
    const source = dialog.getByLabel('Source', { exact: true });
    if (!/NASA Solar System Treks/.test(await source.innerText())) {
      await source.click();
      await page.locator('[role="listbox"][data-state="open"] [data-value="nasa-trek"]').click();
    }
    await dialog.getByLabel('Search layers').fill('5513');
    const row = dialog.locator('.product-row').filter({ hasText: /154mpp, 5513/ });
    await row.hover();
    await page.waitForFunction(() => {
      const r = window.renderer, mesh = r.getBodyMesh('Callisto');
      const outline = mesh.imageryFootprint?.children.find(object => object.isLineLoop);
      const colors = outline?.geometry.getAttribute('color');
      return outline?.parent.parent === mesh && colors && colors.getW(0) > 0;
    });
    assert.ok(await page.evaluate(isStatic));
    await row.click();
    await dialog.getByRole('button', { name: 'Go to coverage' }).click();
    await page.getByRole('button', { name: 'Clear surface target' }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const r = window.renderer, pivot = r.cameraController.surfacePivot;
      if (pivot?.body !== r.getBodyMesh('Callisto')) return false;
      const { x, y, z } = pivot.local;
      const lat = Math.atan2(y, Math.hypot(x, z)) * 180 / Math.PI;
      const lon = Math.atan2(-z, x) * 180 / Math.PI;
      // Midpoint of the advertised SSI 5513 bounding box in the body's fixed frame.
      return Math.abs(lat + 4.8257155) < 0.01 && Math.abs(lon + 4.894109) < 0.01;
    });
    assert.ok(await page.evaluate(isStatic));
    assert.equal(callistoTileRequests, requestsBefore, 'Preview should leave the raster tile request count unchanged');
    await capture(`callisto-coverage-${stage}`);
    await dialog.getByRole('button', { name: 'Browse imagery', exact: true }).click();
    await dialog.getByRole('button', { name: 'Callisto imagery', exact: true }).click();
    console.log(`Callisto: outlined and framed SSI 5513 ${stage} without starting a tile stream`);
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

  const lunarViews = [
    { name: 'apennines', view: 'overhead', rangeKm: 110 },
    { name: 'apennines-close', view: 'overhead', rangeKm: 24 },
    { name: 'apennines-horizon', view: 'surface', rangeKm: 15 },
  ];
  const checkLunarViews = async (stage) => {
    const streamed = stage === 'streamed';
    const results = [];
    for (const { name, view, rangeKm } of lunarViews) {
      await page.evaluate(({ view, rangeKm }) => window.cosmo.gotoCoordinates('Moon', 19.5, -4, { view, rangeKm }), { view, rangeKm });
      await page.waitForFunction(streamed => {
        const moon = window.renderer.getBodyMesh('Moon');
        const coverage = moon.terrainManager?.viewCoverage;
        return streamed ? !moon.mesh.visible && coverage?.drawn > 0 && !coverage.missing : moon.mesh.visible;
      }, streamed, { timeout: 120_000 });
      const frame = await page.evaluate(async streamed => {
        const frames = [];
        for (let i = 0; i < 8; i++) frames.push(await new Promise(requestAnimationFrame));
        const moon = window.renderer.getBodyMesh('Moon');
        const levels = new Set();
        let triangles = moon.mesh.geometry.index.count / 3;
        if (streamed) {
          triangles = 0;
          for (const tile of moon.terrainManager.tiles.visibleTiles) {
            const mesh = tile.engineData.scene;
            if (!mesh?.visible) continue;
            levels.add(tile.internal.depth);
            triangles += mesh.geometry.index.count / 3;
          }
        }
        const picks = [[0, 0], [-0.45, -0.5], [0.45, -0.5], [0, -0.8]].map(([x, y]) => {
          const hit = window.renderer.pickSurface(x, y);
          return hit?.bodyName === 'Moon' ? { point: hit.bodyFixedHitKm, physical: hit.physical ?? null } : null;
        });
        return { camera: window.cosmo.getCamera(), epoch: window.cosmo.getTime(), picks, triangles, levels: [...levels].sort(),
          frameMs: (frames.at(-1) - frames[0]) / (frames.length - 1) };
      }, streamed);
      const png = await page.evaluate(() => window.__cosmolabe.capture());
      const screenshot = Buffer.from(png.split(',')[1], 'base64');
      if (captureDir) await writeFile(`${captureDir}/moon-${name}-${stage}.png`, screenshot);
      results.push({ ...frame, screenshot });
    }
    return results;
  };

  const compareMoon = async (baseViews, views, stage) => {
    for (const [i, before] of baseViews.entries()) {
      const after = views[i];
      const { name } = lunarViews[i];
      assert.equal(after.epoch, before.epoch);
      for (const key of ['position', 'target', 'up']) {
        assert.ok(after.camera[key].every((value, axis) => Math.abs(value - before.camera[key][axis]) < 1e-6), `${name} camera ${key} changed`);
      }
      let pickDeltaKm = 0;
      for (const [j, hit] of before.picks.entries()) {
        const other = after.picks[j];
        assert.equal(!!other, !!hit, `${name} changed Moon pick ${j}`);
        if (!hit) continue;
        assert.deepEqual(other.physical, hit.physical);
        const distance = Math.hypot(...hit.point.map((value, k) => value - other.point[k]));
        pickDeltaKm = Math.max(pickDeltaKm, distance);
      }
      assert.ok(pickDeltaKm < 0.15, `${name} moved a reference pick by ${pickDeltaKm} km`);
      const [a, b] = await Promise.all([before, after].map(frame => sharp(frame.screenshot).removeAlpha().raw().toBuffer()));
      assert.equal(a.length, b.length);
      let changed = 0;
      for (let p = 0; p < a.length; p += 3) {
        if (Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2])) > 24) changed++;
      }
      const changedPercent = 300 * changed / a.length;
      assert.ok(changedPercent < 1, `${name} ${stage} changed ${changedPercent.toFixed(2)}% of the frame`);
      console.log(`Moon ${name} ${stage}: ${changedPercent.toFixed(2)}% changed pixels, ${pickDeltaKm.toFixed(3)} km pick delta, `
        + `${before.triangles} → ${after.triangles} visible triangles, tile depths ${after.levels.join('/') || 'none'}, `
        + `${before.frameMs.toFixed(0)} → ${after.frameMs.toFixed(0)} ms per frame`);
    }
  };

  await page.waitForFunction(() => {
    const material = window.renderer.getBodyMesh('Moon').mesh.material;
    return material.map && material.normalMap && material.displacementMap;
  });
  const lunarBase = await checkLunarViews('static');
  // Serve a local raster to exercise relief refinement independently of Trek latency.
  const reliefUrl = `${base}/lunar-relief/{z}/{x}/{y}.png`;
  const reliefTile = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#808080' } }).png().toBuffer();
  await page.route('**/lunar-relief/**', route => route.fulfill({ contentType: 'image/png', body: reliefTile }));
  const reliefLayer = await page.evaluate(async template => {
    const layer = await window.cosmo.addImagery('Moon', { kind: 'xyz', template, body: 'Moon',
      projection: 'geographic', latitudeConvention: 'planetocentric', levels: 10, tileSize: 256 });
    // Positive opacity keeps the surface active while leaving the original basemap visible.
    if (!window.cosmo.setImageryOpacity('Moon', layer.id, 0.0001)) throw new Error('Could not set lunar comparison opacity');
    return layer.id;
  }, reliefUrl);
  const streamed = await checkLunarViews('streamed');
  assert.ok(new Set(streamed.flatMap(frame => frame.levels)).size > 1, 'Lunar zoom should exercise multiple tile depths');
  await compareMoon(lunarBase, streamed, 'streamed');
  assert.ok(await page.evaluate(id => window.cosmo.removeImagery('Moon', id)
    && window.cosmo.getImagery('Moon').surface === null, reliefLayer));
  await compareMoon(lunarBase, await checkLunarViews('removed'), 'removed');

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
    if (body === 'Callisto') await checkCallistoCoverage('before-add');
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
    if (body === 'Callisto') await checkCallistoCoverage('after-removal');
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
} catch (error) {
  if (captureDir && page) await page.screenshot({ path: `${captureDir}/solar-system-failure.png`, timeout: 10_000 }).catch(() => {});
  if (errors.length) console.error(errors);
  throw error;
} finally {
  await browser.close();
}
