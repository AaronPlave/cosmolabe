/** #344 rendered hit-testing acceptance for the timeline (Dec 27 and 28 reviews).
 *
 * Coverage disclosure, on the real streaming catalog (Cassini by default),
 * with Cassini explicitly tracked (the catalog tracks Saturn at start), for
 * the tracked-entity row and a fixed one, grouped by body, by type and
 * ungrouped, on a wide desktop and a phone, with mouse and keyboard, through
 * public entry points only (the Expand control and `window.cosmo`):
 *
 * - what the browser hit-tests at the chevron's centre is the chevron;
 * - a chevron press shows and hides both the Position and the Attitude rows
 *   and sets aria-expanded, without selecting the track or changing the
 *   exact clock;
 * - a name press selects the track without collapsing the rows.
 *
 * And on the overview: a label inside the whole-mission window seeks to that
 * event's own epoch.
 *
 * CL_VIEWER_URL selects an already-running checkout; CL_CATALOG another
 * catalog, CL_TRACK the body to track (default Cassini) and CL_ENTITY the
 * fixed row's body (default Saturn). No screenshots.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5199/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission';
const tracked = process.env.CL_TRACK ?? 'Cassini';
const fixed = process.env.CL_ENTITY ?? 'Saturn';
const TRACKED = '@tracked';
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const report = { passed: false, checks: [], errors: [] };


async function checkRow(page, entity, label) {
  const row = `[data-tl-row="source:${entity}"]`;
  const toggle = `${row} .src-toggle`, name = `${row} .tl-label-main`;
  const channels = [`[data-tl-row="source:${entity}:position"]`, `[data-tl-row="source:${entity}:attitude"]`];
  const channel = channels[0];
  const bothShown = async () => { for (const c of channels) assert.ok(await page.$(c), `${label}: ${c} is shown`); };
  const noneShown = async () => { for (const c of channels) assert.equal(await page.$(c), null, `${label}: ${c} is hidden`); };
  await page.waitForSelector(toggle, { timeout: 60000 });
  // Start collapsed and unselected.
  if (await page.getAttribute(toggle, 'aria-expanded') === 'true') await page.click(toggle);
  if (await page.getAttribute(name, 'aria-pressed') === 'true') await page.click(name);
  const hit = await page.evaluate(sel => {
    const r = document.querySelector(sel).getBoundingClientRect();
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { toggle: !!at?.closest('.src-toggle'), name: !!at?.closest('.tl-label-main'), tag: at?.tagName, cls: at?.className?.baseVal ?? at?.className };
  }, toggle);
  assert.ok(hit.toggle && !hit.name, `${label}: the chevron is the hit target at its centre (got ${hit.tag}.${hit.cls})`);
  const t0 = await page.evaluate(() => window.cosmo.getTime());
  // Mouse: open, then close.
  await page.click(toggle);
  await page.waitForSelector(channel, { timeout: 5000 });
  await bothShown();
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'true', `${label}: aria-expanded after opening`);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'false', `${label}: opening does not select`);
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: opening does not move the clock`);
  // The name selects, and the rows stay open.
  await page.click(name);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'true', `${label}: the name selects`);
  await bothShown();
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: selecting does not move the clock`);
  await page.click(toggle);
  await page.waitForSelector(channel, { state: 'detached', timeout: 5000 });
  await noneShown();
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'false', `${label}: aria-expanded after closing`);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'true', `${label}: closing keeps the selection`);
  // Keyboard: Enter and Space on the chevron.
  await page.focus(toggle);
  await page.keyboard.press('Enter');
  await page.waitForSelector(channel, { timeout: 5000 });
  await bothShown();
  await page.keyboard.press(' ');
  await page.waitForSelector(channel, { state: 'detached', timeout: 5000 });
  await noneShown();
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: the keyboard does not move the clock`);
  report.checks.push(`${label}: chevron, name and keyboard are independent`);
}

try {
  for (const viewport of [{ width: 1440, height: 900, name: 'wide' }, { width: 390, height: 844, name: 'phone' }]) {
    const page = await browser.newPage({ viewport });
    page.on('pageerror', e => report.errors.push(`${viewport.name}: ${e.message}`));
    await page.goto(new URL(`?catalog=${catalog}&test=1`, base).href, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180000 });
    await page.evaluate(() => window.cosmo.setPlaying(false));
    // The owner's case: Cassini tracked, then the tracked-entity row.
    await page.evaluate(name => window.cosmo.track(name), tracked);
    await page.waitForFunction(name => window.cosmo.getTracked() === name, tracked, { timeout: 60000 });
    await page.click('button[aria-label="Expand timeline"]');
    for (const grouping of ['entity', 'type', 'none']) {
      assert.ok(await page.evaluate(g => window.cosmo.setTimelineLayout({ grouping: g.grouping, sources: g.sources }),
        { grouping, sources: [TRACKED, fixed] }), 'setTimelineLayout accepted');
      for (const entity of [TRACKED, fixed]) await checkRow(page, entity, `${viewport.name}, grouped by ${grouping}, ${entity}`);
    }

    if (viewport.name === 'wide') {
      // The whole mission in view, so the window's pan target covers every
      // event: a label click still seeks to that event's own epoch.
      await page.click('[aria-label^="Time range"]');
      await page.click('[role="menuitemradio"]:has-text("Mission"), [role="menuitemradio"]:has-text("Full range")');
      await page.waitForTimeout(300);
      const target = await page.evaluate(() => {
        const label = document.querySelector('.mo-label[data-mo-event][data-mo-et]');
        if (!label) return null;
        const r = label.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: label.getAttribute('aria-label'), et: Number(label.dataset.moEt) };
      });
      assert.ok(target, 'The overview labels at least one event');
      await page.mouse.click(target.x, target.y);
      await page.waitForFunction(et => Math.abs(window.cosmo.getTime() - et) < 1e-3, target.et, { timeout: 120000 });
      report.checks.push(`overview label inside the whole-mission window seeks to its epoch: ${target.name}`);
    }
    await page.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
