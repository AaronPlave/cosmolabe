/** #344 Dec 31 browser regression: the timeline's plot boundaries never move.
 *
 * On the real catalog (Cassini by default), expanded on a desktop at 1600,
 * 1440, 1280 and 1024 px, through public entry points only:
 *
 * - the ruler's track and every visible row's plot share one left edge and
 *   one width (within half a pixel);
 * - those bounds stay put while the window zooms in and out by the keys
 *   (the range name changing from "Mission" to spans like "55 d"), while the
 *   playback rate steps up and down, and while the clock ticks;
 * - the dock's height stays put while a track gains and loses focus (the
 *   navigator footer is always there with tracks to navigate).
 *
 * CL_VIEWER_URL selects an already-running checkout; CL_CATALOG another
 * catalog. No screenshots.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5199/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission';
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const report = { passed: false, checks: [], errors: [] };
const EPS = 0.5;

/** The ruler's track and each visible row plot, as left and width. */
async function bounds(page) {
  return page.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, width: r.width }; };
    const ruler = document.querySelector('[data-tl-row="transport"] [data-tl-plot]');
    const plots = [...document.querySelectorAll('.tl-row [data-tl-plot]')].filter(el => el.getBoundingClientRect().width > 0);
    const dock = document.querySelector('[role="region"][aria-label="Timeline"]');
    return { ruler: ruler ? box(ruler) : null, plots: plots.map(box), dockHeight: dock?.getBoundingClientRect().height ?? 0 };
  });
}
function sameBox(a, b, label) {
  assert.ok(Math.abs(a.left - b.left) <= EPS && Math.abs(a.width - b.width) <= EPS,
    `${label}: expected left ${b.left.toFixed(1)} width ${b.width.toFixed(1)}, got left ${a.left.toFixed(1)} width ${a.width.toFixed(1)}`);
}
function aligned(b, label) {
  assert.ok(b.ruler, `${label}: the ruler is drawn`);
  assert.ok(b.plots.length > 0, `${label}: at least one row plot is drawn`);
  for (const p of b.plots) sameBox(p, b.ruler, `${label}: a row plot aligns with the ruler`);
}

try {
  for (const width of [1600, 1440, 1280, 1024]) {
    const label = `${width} px`;
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on('pageerror', e => report.errors.push(`${label}: ${e.message}`));
    await page.goto(new URL(`?catalog=${catalog}&test=1`, base).href, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180000 });
    await page.evaluate(() => window.cosmo.setPlaying(false));
    await page.click('button[aria-label="Expand timeline"]');
    await page.waitForSelector('.tl-row [data-tl-plot]', { timeout: 60000 });
    await page.waitForTimeout(300);
    const start = await bounds(page);
    aligned(start, `${label}, at rest`);

    // Zoom by the keys: the range name changes, the plot does not.
    await page.mouse.move(width / 2, 860);
    for (const key of ['=', '=', '=', '-', '-', '-', '-']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(120);
      const b = await bounds(page);
      aligned(b, `${label}, after zoom key ${key}`);
      sameBox(b.ruler, start.ruler, `${label}, ruler after zoom key ${key}`);
    }
    report.checks.push(`${label}: zooming by the keys never moves the plot boundaries`);

    // Rate steps: a longer or shorter rate label moves nothing.
    for (const key of ['ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(80);
      sameBox((await bounds(page)).ruler, start.ruler, `${label}, ruler after rate key ${key}`);
    }
    report.checks.push(`${label}: rate changes never move the plot boundaries`);

    // The clock ticking: play for a moment.
    await page.evaluate(() => window.cosmo.setPlaying(true));
    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(250);
      sameBox((await bounds(page)).ruler, start.ruler, `${label}, ruler while the clock runs`);
    }
    await page.evaluate(() => window.cosmo.setPlaying(false));
    report.checks.push(`${label}: the clock running never moves the plot boundaries`);

    // Focusing a track and clearing focus keeps the dock's height.
    const before = (await bounds(page)).dockHeight;
    const name = await page.$('.tl-row .tl-label-main');
    if (name) {
      await name.click();
      await page.waitForTimeout(200);
      const focused = (await bounds(page)).dockHeight;
      assert.ok(Math.abs(focused - before) <= EPS, `${label}: the dock height stays ${before} with a track focused (got ${focused})`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const cleared = (await bounds(page)).dockHeight;
      assert.ok(Math.abs(cleared - before) <= EPS, `${label}: the dock height stays ${before} after clearing focus (got ${cleared})`);
      report.checks.push(`${label}: the dock height is steady as track focus changes`);
    }
    await page.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
