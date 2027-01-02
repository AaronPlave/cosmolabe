/** Live night-lights smoke (#411): NASA GIBS `VIIRS_Night_Lights`, the lights-only product, found by
 * a "city lights" search and added through Surface Layers over the `earth-gibs-daily` catalog, which
 * has no city lights of its own (they are opt-in). Checks the provider classifies only that product
 * as emitted light (Black Marble, drawn over background geography, stays ordinary imagery), the layer
 * keeps its advertised date and records no acquisition lighting, the night side brightens, and the
 * day side is left as it was. Day, twilight and night are reported separately, with screenshots.
 * Needs a local viewer and network access to gibs.earthdata.nasa.gov:
 *   npm --prefix apps/viewer run dev -- --port 5187
 *   node scripts/test-night-imagery.mjs [viewer URL]
 * CL_NIGHT_OUTPUT selects the screenshot directory (default /tmp/night-imagery).
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { toggleTool } from './lib/viewer-tools.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:5187';
const output = process.env.CL_NIGHT_OUTPUT ?? '/tmp/night-imagery';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CL_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  args: ['--ignore-gpu-blocklist', '--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--enable-unsafe-swiftshader'])],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(60_000);
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (/Shader Error|GL_INVALID|INVALID_OPERATION/.test(m.text())) errors.push(m.text()); });
const product = 'VIIRS_Night_Lights';

/** Mean luminance of the globe by day, in twilight (Sun within ~11.5° of the horizon) and by night, from a canvas capture. */
async function sides(name) {
  const settled = () => page.evaluate(() => {
    const t = window.renderer.getBodyMesh('Earth').terrainManager;
    if (!t) return true; // a reference globe streams nothing until imagery is added
    const n = t.metrics.network;
    return n.queued + n.downloading + n.parsing === 0 && t.imageryLayers.every(l => l.status !== 'loading');
  });
  for (let i = 0; i < 120 && !(await settled()); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(1500);
  const path = `${output}/${name}.png`;
  const png = PNG.sync.read(await page.locator('canvas').first().screenshot({ path }));
  return page.evaluate(({ data, width, height }) => {
    const r = window.renderer, body = r.getBodyMesh('Earth'), camera = r.camera;
    const V = body.mesh.position.constructor; // three's Vector3, without importing a second copy
    const sun = r.getBodyMesh('Sun').mesh.getWorldPosition(new V()), centre = body.mesh.getWorldPosition(new V());
    const eye = camera.getWorldPosition(new V()), radius = body.displayRadius * r.scaleFactor; // scene units
    const sum = { day: 0, twilight: 0, night: 0 }, count = { day: 0, twilight: 0, night: 0 }, nightValues = [];
    for (let y = 0; y < height; y += 4) for (let x = 0; x < width; x += 4) {
      const dir = new V(x / width * 2 - 1, 1 - y / height * 2, 0.5).unproject(camera).sub(eye).normalize();
      const oc = eye.clone().sub(centre), b = oc.dot(dir), disc = b * b - (oc.lengthSq() - radius * radius);
      if (disc < 0) continue;
      const hit = eye.clone().addScaledVector(dir, -b - Math.sqrt(disc));
      const up = hit.clone().sub(centre).normalize(), toSun = sun.clone().sub(hit).normalize();
      const s = up.dot(toSun);
      const i = (y * width + x) * 4, side = Math.abs(s) < 0.2 ? 'twilight' : s > 0 ? 'day' : 'night';
      const luminance = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      sum[side] += luminance; count[side]++;
      if (side === 'night') nightValues.push(luminance);
    }
    nightValues.sort((a, b) => a - b);
    return { day: sum.day / count.day, twilight: sum.twilight / count.twilight, night: sum.night / count.night,
      // Lights are sparse points: count them, and use the median to see the unlit night surface is not tinted.
      nightLit: nightValues.filter(v => v > 0.25).length / nightValues.length,
      nightMedian: nightValues[nightValues.length >> 1] ?? 0, samples: count };
  }, { data: [...png.data], width: png.width, height: png.height });
}

try {
  await page.goto(`${base}/?catalog=test-catalogs/earth-gibs-daily`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.getImagery('Earth')?.layers.length === 3, null, { timeout: 120_000 });
  await page.evaluate(async () => {
    window.cosmo.setPlaying(false);
    // Dusk over the Americas: the terminator crosses the hemisphere the viewpoint shows.
    window.cosmo.setTime({ kind: 'text', text: '2024-06-02T01:30:00Z' });
    window.cosmo.viewpoint('Earth from orbit');
    window.cosmo.select('Earth');
    await window.renderer.waitForInitialAssets();
  });
  const before = await sides('before');

  // The provider classifies only the lights-only product; Surface Layers says what it is before it is added.
  const classified = await page.evaluate(async () => {
    const found = {};
    for (const id of ['VIIRS_Night_Lights', 'VIIRS_Black_Marble', 'VIIRS_CityLights_2012']) {
      const { products } = await window.cosmo.discoverImagery('Earth', { kind: 'provider', provider: 'nasa-gibs' }, { query: id });
      found[id] = products.find(p => p.id === id);
    }
    return found;
  });
  const listed = classified[product];
  assert.equal(listed?.illumination, 'night', 'GIBS Night Lights is classified as emitted light');
  for (const id of ['VIIRS_Black_Marble', 'VIIRS_CityLights_2012']) {
    assert.ok(classified[id], `${id} is still offered`);
    assert.notEqual(classified[id].illumination, 'night', `${id} draws background geography and stays ordinary imagery`);
  }
  await toggleTool(page, 'Surface layers');
  await page.getByText('Imagery', { exact: true }).click();
  await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
  const dialog = page.locator('section[aria-label="Browse imagery for Earth"]:visible');
  await dialog.getByLabel('Source', { exact: true }).click();
  await page.locator('[data-slot="select-item"]').filter({ hasText: /NASA GIBS/ }).click();
  await dialog.getByLabel('Search layers').fill('city lights');
  const row = dialog.locator('.product-row').filter({ hasText: listed.title }).first();
  await row.filter({ hasText: 'Night lights' }).waitFor();
  await row.click();
  await dialog.getByText(/Emitted light \(night lights\)/).waitFor();
  await dialog.getByRole('button', { name: 'Add layer', exact: true }).click();
  await page.waitForFunction(id => window.cosmo.getImagery('Earth').layers.some(l => l.runtime?.product === id), product);
  const layer = await page.evaluate(id => window.cosmo.getImagery('Earth').layers.find(l => l.runtime?.product === id), product);
  assert.equal(layer.illumination, 'night');
  assert.equal(layer.time?.date, '2016-01-01', 'the newest advertised composite is shown');
  assert.equal(layer.time?.illumination, 'unknown', 'emitted light records no acquisition lighting');
  await page.keyboard.press('Escape');
  const after = await sides('after');

  console.log(JSON.stringify({ before, after, layer: { id: layer.id, date: layer.time.date } }));
  assert.ok(after.nightLit > before.nightLit + 0.0005, `city lights appear on the night side: ${before.nightLit} → ${after.nightLit} of samples`);
  assert.ok(Math.abs(after.nightMedian - before.nightMedian) < 0.01, `the unlit night surface is not tinted: ${before.nightMedian} → ${after.nightMedian}`);
  assert.ok(Math.abs(after.day - before.day) < 0.02 + 0.05 * before.day, `the day side is unchanged: ${before.day} → ${after.day}`);
  assert.ok(after.twilight >= before.twilight - 0.01, `twilight is not dimmed: ${before.twilight} → ${after.twilight}`);
  console.log(`Earth: GIBS Night Lights added through Surface Layers as night lights over catalog imagery`);

  // A reference globe with no imagery of its own (#413): the runtime layer is drawn over the body's own surface.
  await page.goto(`${base}/?test=1&catalog=test-catalogs/base/solarsys`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer?.getBodyMesh('Earth'), null, { timeout: 120_000 });
  await page.evaluate(async () => {
    window.cosmo.setPlaying(false);
    window.cosmo.setTime({ kind: 'text', text: '2024-06-01T19:00:00Z' });
    window.cosmo.select('Earth');
    window.cosmo.flyTo('Earth', { seconds: 0 });
    await window.renderer.waitForInitialAssets();
  });
  const globeBefore = await sides('globe-before');
  const globeLayer = await page.evaluate(id => window.cosmo.addImagery('Earth', { kind: 'provider', provider: 'nasa-gibs', product: id }), product);
  assert.equal(globeLayer.illumination, 'night');
  const globeAfter = await sides('globe-after');
  console.log(JSON.stringify({ globeBefore, globeAfter }));
  assert.ok(globeBefore.samples.night > 50 && globeBefore.samples.day > 50, 'the reference globe view spans the terminator');
  assert.ok(globeAfter.nightLit > globeBefore.nightLit + 0.0005, `city lights appear on the reference globe's night side: ${globeBefore.nightLit} → ${globeAfter.nightLit}`);
  assert.ok(Math.abs(globeAfter.nightMedian - globeBefore.nightMedian) < 0.01, `the reference globe's unlit night surface is not tinted: ${globeBefore.nightMedian} → ${globeAfter.nightMedian}`);
  assert.ok(Math.abs(globeAfter.day - globeBefore.day) < 0.02 + 0.05 * globeBefore.day, `the reference globe's day side is unchanged: ${globeBefore.day} → ${globeAfter.day}`);
  assert.deepEqual(errors, [], 'no page or shader errors');
  console.log(`Earth reference globe: runtime night lights over its own surface; screenshots in ${output}`);
} catch (error) {
  await page.screenshot({ path: `${output}/failure.png` }).catch(() => {});
  console.error((await page.locator('section[aria-label^="Browse imagery for"]:visible').allTextContents().catch(() => [])).join(' ').slice(0, 1500));
  throw error;
} finally {
  await browser.close();
}
