#!/usr/bin/env node
/**
 * Matched visual captures of the Bennu PolyCam projections (#150), for diagnosing what the drape adds.
 *
 * Follows the demo path (whole body → close boulder → oblique → closer zoom → orbit) at native viewport
 * size, and at each view captures the same frame with the projections all off, each alone and all on.
 * View, streamed cut, basemap, time and lighting/shadow settings are held while the projections change.
 * Then repeats the close views as diagnostic controls only: the neutral-relief basemap, and terrain
 * shadows off, before restoring the defaults.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/capture-observation-image-bennu.mjs
 *   CL_CAPTURE_DIR (default /tmp/observation-image-bennu-captures), CL_VIEWPORT=1904x1080,
 *   CL_VIEWS=close,zoom (a subset), CL_QUICK=1 (all-on captures only), CL_MIN_FACING=0.25 (the layer's grazing gate, for comparison)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-bennu-captures';
const [width, height] = (process.env.CL_VIEWPORT ?? '1904x1080').split('x').map(Number);
const only = process.env.CL_VIEWS?.split(',');
const quick = !!process.env.CL_QUICK; // all-on default captures only
const minFacing = process.env.CL_MIN_FACING === undefined ? null : Number(process.env.CL_MIN_FACING);
mkdirSync(output, { recursive: true });

const catalog = JSON.parse(readFileSync(new URL('../apps/viewer/test-catalogs/bennu-observations.json', import.meta.url), 'utf8'));
const vp = Object.fromEntries(catalog.items.filter(i => i.type === 'Viewpoint').map(i => [i.name, i]));
const close = vp['Benben Saxum: close-up at image resolution'];
const oblique = vp['Benben Saxum: oblique surface view'];
const sub = (a, b) => a.map((v, i) => v - b[i]);
const add = (a, b) => a.map((v, i) => v + b[i]);
const scale = (a, k) => a.map(v => v * k);
const norm = (a) => scale(a, 1 / Math.hypot(...a));
/** Rotate `v` about unit axis `k` by `deg` (Rodrigues). */
const rotate = (v, k, deg) => {
  const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), d = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
  const x = [k[1] * v[2] - k[2] * v[1], k[2] * v[0] - k[0] * v[2], k[0] * v[1] - k[1] * v[0]];
  return v.map((vi, i) => vi * c + x[i] * s + k[i] * d * (1 - c));
};
const up = norm(oblique.target);
const views = {
  whole: { viewpoint: 'Bennu: whole body' },
  frames: { viewpoint: 'Benben Saxum: three PolyCam frames' },
  close: { viewpoint: close.name },
  oblique: { viewpoint: oblique.name },
  zoom: { eye: add(oblique.target, scale(sub(oblique.eye, oblique.target), 0.45)), target: oblique.target, up },
  orbit: { eye: add(oblique.target, rotate(sub(oblique.eye, oblique.target), up, 60)), target: oblique.target, up },
};

const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
const results = [];
try {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(300000);
  await page.goto(`${viewer}/?catalog=test-catalogs/bennu-observations&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });
  await page.evaluate((minFacing) => {
    const r = window.renderer, cosmo = window.cosmo;
    const frame = () => new Promise(res => requestAnimationFrame(() => setTimeout(res, 0)));
    const settle = async (n) => { for (let i = 0; i < n; i++) await frame(); };
    const tilesIdle = () => { const t = r.getBodyMesh('Bennu')?.dskTiles?.tiles; return !t || (!t.stats.queued && !t.stats.downloading && !t.stats.parsing); };
    const polycam = () => cosmo.listObservationProjections().filter(p => p.observation === 'OCAMS PolyCam → Bennu');
    /** Settle until tiles are idle and no shown projection waits for its map. */
    const ready = async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 60000) {
        await settle(4);
        if (tilesIdle() && polycam().every(p => !p.visible || p.display !== 'occlusion-pending')) break;
      }
      await settle(20);
    };
    const show = (ids) => { for (const p of polycam()) cosmo.setObservationProjection(p.id, { visible: ids.includes(p.recordId) }); };
    window.__cap = { ready, show, polycam, settle };
    if (minFacing !== null) r.observationProjections.minAcquisitionFacing = minFacing;
    r.timeController.pause();
    r.setLabelsVisible(false);
    cosmo.setLayer('trajectories', false);
    cosmo.select('Bennu');
  }, minFacing);
  // Wait for the declared images.
  await page.waitForFunction(() => window.__cap.polycam().length === 3 && window.__cap.polycam().every(p => p.state === 'ready'), null, { timeout: 120000 });
  const ids = await page.evaluate(() => window.__cap.polycam().map(p => p.recordId));
  const basemaps = await page.evaluate(() => window.cosmo.getSurfaceBasemaps('Bennu'));

  const capture = async (view, condition, set) => {
    const states = [['off', []], ...ids.map(id => [id.slice(-10), [id]]), ['all', ids]];
    for (const [label, shown] of set ?? states) {
      await page.evaluate((s) => window.__cap.show(s), shown);
      await page.evaluate(() => window.__cap.ready());
      const status = await page.evaluate(() => window.__cap.polycam().map(p => ({ recordId: p.recordId, visible: p.visible, display: p.display, occlusion: p.occlusion })));
      const file = `${view}-${condition}-${label}.png`;
      await page.screenshot({ path: join(output, file) });
      results.push({ view, condition, shown: label, file, status });
    }
  };
  const go = async (name) => {
    const v = views[name];
    await page.evaluate(({ v }) => {
      const cosmo = window.cosmo;
      if (v.viewpoint) cosmo.viewpoint(v.viewpoint);
      else { cosmo.setFrame('body-fixed', 'Bennu'); cosmo.setCamera(v.eye, v.target, v.up); }
      window.__cosmolabe.seek('2019-03-21T19:27:28Z');
    }, { v });
    await page.evaluate(() => window.__cap.ready());
  };

  for (const name of Object.keys(views).filter(n => !only || only.includes(n))) {
    await go(name);
    await capture(name, 'default', quick ? [['all', ids]] : undefined);
  }
  // Diagnostic controls only (not the demo's appearance): neutral relief, then terrain shadows off.
  for (const name of ['close', 'oblique', 'zoom', 'orbit'].filter(n => !quick && (!only || only.includes(n)))) {
    await go(name);
    // Basemap null: the viewer's "Neutral relief".
    await page.evaluate(() => window.cosmo.setSurfaceBasemap('Bennu', null));
    await capture(name, 'relief', [['off', []], ['all', ids]]);
    await page.evaluate((id) => window.cosmo.setSurfaceBasemap('Bennu', id), basemaps.selected);
    await page.evaluate(() => window.renderer.setTerrainShadowMode('off'));
    await capture(name, 'noshadow', [['off', []], ['all', ids]]);
    await page.evaluate(() => window.renderer.setTerrainShadowMode(null));
  }
  writeFileSync(join(output, 'captures.json'), JSON.stringify({ viewport: [width, height], minFacing, basemaps, views, results }, null, 1));
  console.log(`${results.length} captures in ${output}`);
} finally {
  await browser.close();
}
