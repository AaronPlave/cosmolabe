#!/usr/bin/env node
// Solar System browser acceptance. Run against a viewer with local or hosted kernels.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://localhost:5173';
const captures = process.env.ASTEROID_CAPTURE_DIR;
const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (m.type() === 'error' && /shader|webgl/i.test(m.text())) errors.push(m.text());
  });
  const url = new URL('?catalog=test-catalogs/base/solarsys&test=1', base);
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  const summary = await page.evaluate(() => {
    const { failures, durationMs } = window.__cosmolabe.assetSummary;
    window.cosmo.setPlaying(false);
    if (!window.__cosmolabe.seek('2000-01-01T11:58:55.816Z')) throw new Error('Could not set the benchmark epoch');
    window.cosmo.setLayer('trajectories', false);
    window.cosmo.setLayer('labels', false);
    const gl = window.renderer.renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return { failures: failures.filter(f => ['Bennu', 'Ryugu'].includes(f.owner)), durationMs,
      gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
  });
  assert.deepEqual(summary.failures, []);
  console.log('Initial asset load (ms)', Math.round(summary.durationMs), summary.gpu);
  for (const target of [
    { name: 'Bennu', frame: 'IAU_BENNU', radius: 0.25, plates: 196608, lon: 25.36, lat: -23.46 },
    { name: 'Ryugu', frame: 'RYUGU_FIXED', radius: 0.45, plates: 200000, lon: 92.5, lat: -8.3 },
  ]) {
    const { name, frame, radius, plates, lon, lat } = target;
    const sample = await page.evaluate(({ name, radius, lon, lat }) => {
      const { cosmo, renderer, __cosmolabe: hook } = window;
      cosmo.jumpTo(name);
      cosmo.select(name);
      cosmo.setFrame('body-fixed', name);
      const position = (r) => {
        const a = lat * Math.PI / 180, b = lon * Math.PI / 180;
        return [r * Math.cos(a) * Math.cos(b), r * Math.cos(a) * Math.sin(b), r * Math.sin(a)];
      };
      cosmo.setCamera(position(radius * 4), [0, 0, 0], [0, 0, 1]);
      hook.capture();
      const body = renderer.getBodyMesh(name);
      const mesh = body.getDskMeshes()[0];
      const pick = renderer.pickSurface(0, 0)?.point;
      const hit = Math.hypot(...pick.bodyFixedPositionKm);
      const sample = { frame: body.bodyFixedFrame, plates: mesh.geometry.index.count / 3,
        mapWidth: mesh.material.map.image.width, hitBody: pick.bodyName, source: pick.source, datum: pick.hit.datum,
        hit, lon: pick.lonDeg, lat: pick.latDeg, modelVisible: body.isModelVisible,
        placeholderVisible: body.mesh.visible, costs: {} };
      window.__asteroidView = (view) => {
        const range = { overview: radius * 10000, orbital: radius * 4, close: hit + radius * 0.2 }[view];
        cosmo.setCamera(position(range), [0, 0, 0], [0, 0, 1]);
        return hook.capture();
      };
      for (const view of ['overview', 'orbital', 'close']) {
        window.__asteroidView(view);
        const times = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          hook.capture();
          times.push(performance.now() - start);
        }
        sample.costs[view] = times.sort((a, b) => a - b)[2];
      }
      window.__asteroidView('orbital');
      return sample;
    }, target);
    assert.equal(sample.frame, frame);
    assert.equal(sample.plates, plates);
    assert.equal(sample.hitBody, name);
    assert.equal(sample.source, 'dsk');
    assert.equal(sample.datum, null);
    assert.equal(sample.modelVisible, true);
    assert.equal(sample.placeholderVisible, false);
    assert.ok(sample.mapWidth > 2000);
    assert.ok(Math.abs(sample.hit - radius) < radius * 0.2);
    assert.ok(Math.abs(sample.lat - lat) < 0.002 && Math.abs(sample.lon - lon) < 0.002, JSON.stringify(sample));
    console.log(name, sample);

    const orbital = await page.evaluate(() => window.__cosmolabe.capture());
    const panel = page.getByRole('button', { name: 'Body info', exact: true });
    if (await panel.getAttribute('aria-pressed') !== 'true') await panel.click();
    const toggle = page.getByRole('checkbox', { name: 'Surface basemap' });
    await toggle.uncheck();
    const neutral = await page.evaluate(() => window.__cosmolabe.capture());
    assert.notEqual(neutral, orbital, `${name} neutral relief should change the rendered pixels`);
    assert.equal(await page.evaluate(() => window.renderer.pickSurface(0, 0)?.point.source), 'dsk');
    await toggle.check();
    if (captures) {
      for (const [view, image] of [['orbital', orbital], ['neutral', neutral],
        ['close', await page.evaluate(() => window.__asteroidView('close'))]]) {
        writeFileSync(join(captures, `${name}-${view}.png`), Buffer.from(image.split(',')[1], 'base64'));
      }
    }
  }

  // A basemap outage must leave the physical triangle mesh ready to use.
  await page.route('**/bennu-normal-albedo.webp', route => route.abort());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  const fallback = await page.evaluate(() => {
    window.cosmo.jumpTo('Bennu');
    window.__cosmolabe.capture();
    const body = window.renderer.getBodyMesh('Bennu');
    return { map: body.dskBaseMapVisible, source: window.renderer.pickSurface(0, 0)?.point.source,
      failed: window.__cosmolabe.assetSummary.failures.some(f => f.owner === 'Bennu' && f.role === 'baseMap') };
  });
  assert.deepEqual(fallback, { map: null, source: 'dsk', failed: true });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
