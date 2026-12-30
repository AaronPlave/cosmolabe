#!/usr/bin/env node
/**
 * Real viewer scenes in `normalized` and `automatic` exposure at the same poses
 * and times, with the camera, time, stops and resident terrain of each (#212).
 *
 *   npm run dev -w apps/viewer &
 *   node scripts/capture-exposure-scenes.mjs SITE [URL] [--out DIR]
 *
 * SITE: gale, jezero, earth, titan, moon, moon-terrain or bennu. VIEWS picks others at the two
 * Mars sites, as JSON: [["low", ["sunward", "away"]]], of noon, low, three and dusk.
 * POLICY=default leaves the page's own policy, for a build from before `automatic`.
 * Set CL_GPU=software to use SwiftShader on a Mac.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { installHelpers } from './lib/ground-view-page.mjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { galeCatalog, galeView, jezeroCatalog, placeJezeroCamera } from './lib/mars-ground-poses.mjs';
import { parseArgs } from 'node:util';

const { values, positionals: [site, base = 'http://127.0.0.1:5173'] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string', default: '/tmp/exposure-scenes' } } });
const tag = process.env.POLICY ?? '', out = values.out;
await mkdir(out, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 960, height: 540 } }), errors = [];
page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && /shader|GL_INVALID|WebGLProgram/i.test(m.text())) errors.push(m.text()); });
const rows = [], t0 = Date.now();
async function open(catalog, view) {
  const u = new URL(base); u.searchParams.set('catalog', catalog); u.searchParams.set('test', '1'); if (view) u.searchParams.set('view', JSON.stringify(view));
  await page.goto(u.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120000 });
  await page.evaluate(installHelpers); await page.evaluate(() => window.skyCap.freeze());
}
async function settle(body, ms = 9000) {
  await page.waitForFunction(([b, streamed]) => { window.renderer.renderFrame(); const x = window.renderer.getBodyMesh(b), m = x.terrainManager; return !m || (!m.group.visible && !streamed) || (m.group.visible && x.surfaceTransitionState === 'streamed' && !m.cubeImageryStats?.baseUncoveredBlocks); }, [body, ['gale', 'jezero', 'moon-terrain'].includes(site)], { timeout: 60000, polling: 300 }).catch(() => {});
  await page.waitForFunction(b => { const m = window.renderer.getBodyMesh(b).terrainManager, s = m?.cubeImageryStats, n = m?.metrics.network; return !m?.group.visible || (!s?.inFlight && !s?.queued && !n.downloading && !n.parsing); }, body, { timeout: ms, polling: 300 }).catch(() => {});
}
async function shoot(body, name, wait) {
  await settle(body, wait);
  const modes = (tag ? [tag] : site === 'titan' ? ['normalized', 'automatic', 'fixed-reference'] : ['normalized', 'automatic']);
  for (const mode of modes) {
    const r = await page.evaluate(([b, mode, tag]) => {
      const r = window.renderer; if (!tag) r.setSolarExposurePolicy(mode === 'fixed-reference' ? { mode, stops: 6.5 } : { mode }); r.renderFrame();
      const url = r.renderer.domElement.toDataURL('image/png'), st = window.skyCap.state(b);
      return { url, sun: st.sunElevationDeg, et: st.et, stops: st.exposure.stops, terrain: st.terrain, camera: st.camera };
    }, [body, mode, tag]);
    const png = Buffer.from(r.url.split(',')[1], 'base64'); await writeFile(join(out, `${site}-${name}-${mode}.png`), png);
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const lum = (y0, y1) => { let s = 0, n = 0; for (let y = Math.floor(y0 * info.height); y < y1 * info.height; y++) for (let x = 0; x < info.width; x += 2) { const i = (y * info.width + x) * 3; for (const [c, w] of [[0, .2126], [1, .7152], [2, .0722]]) { const v = data[i + c] / 255; s += w * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); } n++; } const l = s / n; return Math.round(255 * (l <= .0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - .055)); };
    let white = 0; for (let i = 0; i < data.length; i += 3) white += Math.min(data[i], data[i + 1], data[i + 2]) >= 250;
    const row = { name, mode, sun: +r.sun.toFixed(1), stops: +(r.stops ?? 0).toFixed(2), top: lum(0, .35), bottom: lum(.65, 1), white: +(300 * white / data.length).toFixed(1), terrain: r.terrain, et: r.et, camera: r.camera };
    rows.push(row); console.log(Math.round((Date.now() - t0) / 1000) + 's', name, mode, 'sun', row.sun, 'stops', row.stops, 'top', row.top, 'bottom', row.bottom, 'white', row.white, r.terrain?.visible ? r.terrain.transition + ' uncovered ' + r.terrain.baseUncoveredBlocks : 'globe');
  }
}
/** First later time the Sun sinks to each elevation at a body-fixed pose. */
const epochs = (body, pose, et0, wanted, period) => page.evaluate(([b, p, e0, w, T]) => {
  const h = window.skyCap, at = t => h.setEt(b, p, t).sun, r = window.renderer, render = r.renderer.render; r.renderer.render = () => {};
  try { let best = [-99, 0]; const N = 48, s = []; for (let i = 0; i <= 2 * N; i++) { const v = at(e0 + i * T / N); s.push(v); if (i < N && v > best[0]) best = [v, i]; }
    const o = { noon: e0 + best[1] * T / N };
    for (const [n, el] of Object.entries(w)) { let i = best[1]; while (s[i + 1] > el) i++; let a = e0 + i * T / N, z = a + T / N; for (let k = 0; k < 16; k++) { const m = (a + z) / 2; if (at(m) > el) a = m; else z = m; } o[n] = (a + z) / 2; } return o;
  } finally { r.renderer.render = render; } }, [body, pose, et0, wanted, period]);
const turned = (body, pose, look) => page.evaluate(([b, p, look]) => {
  const r = window.renderer, V = a => r.camera.position.clone().fromArray(a), eye = V(p.eye), up = eye.clone().normalize();
  const c = r.getBodyMesh(b), q = c.bodyToWorldQuaternion(c.quaternion.clone()).invert();
  const sun = r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(c.getWorldPosition(V([0, 0, 0]))).normalize().applyQuaternion(q);
  const s = sun.addScaledVector(up, -sun.dot(up)).normalize(), x = up.clone().cross(s);
  const dir = { sunward: s, away: s.clone().negate(), cross: x }[look] ?? up;
  return { eye: p.eye, target: eye.clone().add(look === 'zenith' ? dir : dir.clone().addScaledVector(up, -0.08)).toArray(), up: (look === 'zenith' ? s : up).toArray() };
}, [body, pose, look]);
const apply = (body, pose, et) => page.evaluate(([b, p, t]) => window.skyCap.setEt(b, p, t), [body, pose, et]);
if (site === 'gale' || site === 'jezero') {
  if (site === 'gale') await open(galeCatalog, galeView);
  else { await open(jezeroCatalog); await page.evaluate(() => window.cosmo.viewpoint('Wright Brothers Field')); await page.evaluate(() => window.skyCap.freeze()); }
  await settle('Mars', 4000); if (site === 'jezero') await page.evaluate(placeJezeroCamera);
  const pose = await page.evaluate(() => window.skyCap.saveCamera('Mars')), e = await epochs('Mars', pose, await page.evaluate(() => window.renderer.timeController.et), { low: 14, three: 3, dusk: -3 }, 88775);
  for (const [time, views] of JSON.parse(process.env.VIEWS ?? '[["low",["sunward","away"]],["three",["sunward","away"]],["dusk",["sunward","away"]],["noon",["sunward"]]]'))
    for (const look of views) { await apply('Mars', pose, e[time]); await apply('Mars', look === 'pose' ? pose : await turned('Mars', pose, look), e[time]); await shoot('Mars', `${time}-${look}`, 5000); }
} else {
  const [catalog, body, views] = { earth: ['test-catalogs/atmosphere-earth-textured', 'Earth', [['noon-sunward', 60, 'sunward', .002], ['noon-zenith', 60, 'zenith', .002], ['low-sunward', 14, 'sunward', .002], ['low-away', 14, 'anti-sun', .002], ['three-sunward', 3, 'sunward', .002], ['dusk-sunward', -3, 'sunward', .002], ['dusk-away', -3, 'anti-sun', .002], ['climb-30km', 20, 'across', 30], ['orbit-400km', 30, 'across', 400, -8]]],
    titan: ['test-catalogs/atmosphere-titan', 'Titan', [['noon-sunward', 60, 'sunward', .002], ['low-sunward', 14, 'sunward', .002], ['three-away', 3, 'anti-sun', .002], ['dusk-sunward', -3, 'sunward', .002], ['orbit-1500km', 30, 'across', 1500, -8]]],
    moon: ['test-catalogs/earth-moon', 'Moon', [['noon', 60, 'across', 2], ['low-sunward', 10, 'sunward', 2], ['low-away', 10, 'anti-sun', 2], ['night', -10, 'across', 2], ['orbit-300km', 5, 'across', 300, -8]]],
    'moon-terrain': ['test-catalogs/experiments/moon-terrain-cube', 'Moon', [['noon', 60, 'across', 8], ['low-sunward', 8, 'sunward', 8], ['low-away', 8, 'anti-sun', 8]]],
    bennu: ['test-catalogs/osiris-rex', 'Bennu', [['noon', 60, 'across', 0.12, -25], ['low-sunward', 12, 'sunward', 0.12, -20], ['low-away', 12, 'anti-sun', 0.12, -20], ['away-3km', 40, 'across', 3, -8]]] }[site];
  await open(catalog);
  for (const [name, el, look, alt, pitch] of views) { await page.evaluate(([b, ...a]) => window.skyCap.applyCamera(b, window.skyCap.eyeLevel(b, ...a)), [body, el, look, alt, pitch ?? -5]); await shoot(body, name, 3000); }
}
await writeFile(join(out, `${site}${tag && '-' + tag}.json`), JSON.stringify(rows, null, 1)); await browser.close();
if (errors.length) throw new Error(errors.slice(0, 3).join('\n'));
