#!/usr/bin/env node
/**
 * Which atmosphere lights a vehicle model (#209), in the live renderer.
 *
 *   Curiosity at Gale         - Mars, at the catalog epoch and half a sol later
 *   ISS over one orbit        - Earth's air only on its solar path (none on the
 *                               dayside at first), then held: at most one change
 *   LRO over two hours        - never Earth's air: the Moon's parent is Earth,
 *                               which must not matter outside a lunar eclipse
 *
 *   npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
 *   node scripts/test-model-atmosphere.mjs http://127.0.0.1:5296
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { galeCatalog, galeView } from './lib/mars-ground-poses.mjs';

const [base = 'http://127.0.0.1:5296'] = process.argv.slice(2);
const browser = await chromium.launch(viewerBrowserOptions());

/** Atmosphere (body name or null) lighting `model` at each epoch offset, plus model shader recompiles. */
async function sweep(catalog, view, model, offsets) {
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  const url = new URL(base);
  url.searchParams.set('catalog', catalog);
  url.searchParams.set('test', '1');
  if (view) url.searchParams.set('view', JSON.stringify(view));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 180_000 });
  const result = await page.evaluate(([model, offsets]) => {
    const r = window.renderer, bm = r.getBodyMesh(model);
    window.cosmo.setPlaying(false);
    if (!bm?.hasModel) throw new Error(`${model} has no loaded model`);
    const name = u => u ? [...r.aerialPerspectiveUniforms].find(([, v]) => v === u)[0] : null;
    const et0 = r.timeController.et, samples = [];
    let recompiles = 0;
    const set = bm.setModelAtmosphere.bind(bm);
    bm.setModelAtmosphere = u => { if (u !== bm.modelAtmosphereUniforms) recompiles++; set(u); };
    try {
      for (const dt of offsets) {
        r.timeController.setTime(et0 + dt);
        r.renderFrame();
        r.renderFrame(); // a second frame: selection must be stable, not flip per frame
        samples.push(name(bm.modelAtmosphereUniforms));
      }
    } finally { bm.setModelAtmosphere = set; }
    return { atmospheres: [...r.aerialPerspectiveUniforms.keys()], samples, recompiles };
  }, [model, offsets]);
  await page.close();
  console.log(catalog, model, JSON.stringify(result));
  return result;
}

try {
  const minutes = n => Array.from({ length: n }, (_, i) => i * 60);

  const gale = await sweep(galeCatalog, galeView, 'Curiosity', [0, 44_000]);
  assert.deepEqual(gale.samples, ['Mars', 'Mars'], 'a landed rover is lit by Mars, day and night');

  const iss = await sweep('test-catalogs/iss', null, 'ISS', minutes(93));
  assert.ok(iss.atmospheres.includes('Earth'), 'Earth has an atmosphere in this scene');
  assert.ok(iss.samples.includes('Earth'), 'the ISS solar path crosses Earth\'s air near orbital night');
  assert.ok(iss.recompiles <= 2, `ISS model recompiled ${iss.recompiles} times in one orbit`);

  const lro = await sweep('test-catalogs/lro-moon', null, 'LRO', minutes(120));
  assert.ok(lro.atmospheres.includes('Earth'), 'Earth has an atmosphere in this scene');
  assert.ok(lro.samples.every(s => s === null), 'a lunar orbiter is not lit by Earth\'s air');
  assert.equal(lro.recompiles, 0);
  console.log('OK');
} finally {
  await browser.close();
}
