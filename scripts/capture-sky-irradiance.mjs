#!/usr/bin/env node
// Same-camera direct / sky / total captures of atmosphere-lit scenes (#209), on the local GPU.
// CL_VIEWER_URL=http://127.0.0.1:5174 SKY_CAPTURE_DIR=/tmp/sky node scripts/capture-sky-irradiance.mjs
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import sharp from 'sharp';

const output = process.env.SKY_CAPTURE_DIR ?? '/tmp/sky-irradiance-captures';
mkdirSync(output, { recursive: true });
// [catalog, viewpoint, UTC time or null, [body, lat, lon] for the Sun-elevation caption]
const GALE = ['Mars', -4.6266, 137.4073];
const SCENES = [
  ['atmosphere-earth-twilight', 'Terminator_disc', null, null],
  ['msl-dingo-gap', 'Dingo_Gap_Daylight', null, GALE],
  ['msl-dingo-gap', 'Curiosity_Close-up', '2014-02-05T20:00:00Z', GALE],
  ['msl-dingo-gap', 'Curiosity_Surface', '2014-02-05T12:00:00Z', GALE],
];
const TERMS = ['direct', 'sky', 'total'];
const browser = await chromium.launch({ headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const tiles = [];
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  page.on('pageerror', e => console.error('pageerror', e.message));
  for (const [row, [catalog, view, time, site]] of SCENES.entries()) {
    await page.goto(`${process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5174'}/?catalog=test-catalogs/${catalog}&test=1`);
    await page.waitForFunction(() => window.__cosmolabe?.assetsReady, { timeout: 180000 });
    await page.evaluate(() => window.renderer.setAtmosphereLightingTerms('total'));
    await page.evaluate(() => window.renderer.setLabelsVisible(false));
    const viewpoint = view ? view.replaceAll('_', ' ') : undefined;
    if (viewpoint) await page.evaluate(v => window.__cosmolabe.capture(v), viewpoint);
    if (time) await page.evaluate(t => window.__cosmolabe.seek(t), time);
    await page.waitForTimeout(Number(process.env.SKY_SETTLE_MS ?? 4000)); // streamed terrain
    for (const [col, terms] of TERMS.entries()) {
      const png = await page.evaluate(({ terms, viewpoint }) => {
        window.renderer.setAtmosphereLightingTerms(terms);
        return window.__cosmolabe.capture(viewpoint);
      }, { terms, viewpoint });
      const sun = site && await page.evaluate(([b, la, lo]) => window.renderer.solarGeometryAt(b, la, lo)?.elevationDeg, site);
      const caption = `${catalog} · ${viewpoint}${time ? ' @ ' + time.slice(11, 16) + 'Z' : ''}${sun != null ? ` · Sun ${sun.toFixed(1)}°` : ''} — ${terms}`;
      const buf = Buffer.from(png.split(',')[1], 'base64');
      await sharp(buf).toFile(`${output}/${catalog}-${view}-${terms}.png`);
      tiles.push({ input: await sharp(buf).resize(480, 300).png().toBuffer(), left: col * 480, top: 28 + row * 328 });
      tiles.push({ input: Buffer.from(`<svg width="480" height="28"><rect width="480" height="28" fill="#222"/><text x="10" y="19" fill="white" font-family="sans-serif" font-size="13">${caption}</text></svg>`), left: col * 480, top: row * 328 });
    }
    console.log(catalog);
  }
  await sharp({ create: { width: 1440, height: SCENES.length * 328, channels: 3, background: '#000' } })
    .composite(tiles).png().toFile(`${output}/sky-irradiance-sheet.png`);
  console.log(`${output}/sky-irradiance-sheet.png`);
} finally { await browser.close(); }
