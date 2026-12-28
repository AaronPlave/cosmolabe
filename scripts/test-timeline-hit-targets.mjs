/** #344 rendered hit-testing acceptance for the timeline (Dec 27 and 28 reviews).
 *
 * Coverage disclosure, on the real streaming catalog (Cassini by default),
 * for the tracked-entity row and a fixed one, grouped by body, by type and
 * ungrouped, on a wide desktop and a phone, with mouse and keyboard:
 *
 * - what the browser hit-tests at the chevron's centre is the chevron;
 * - a chevron press shows and hides the Position and Attitude rows and sets
 *   aria-expanded, without selecting the track or moving the clock;
 * - a name press selects the track without collapsing the rows.
 *
 * And on the overview: a label inside the whole-mission window seeks.
 *
 * CL_VIEWER_URL selects an already-running checkout; CL_CATALOG another
 * catalog and CL_ENTITY its fixed body (default Cassini). No screenshots.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5199/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission';
const fixed = process.env.CL_ENTITY ?? 'Cassini';
const TRACKED = '@tracked';
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const report = { passed: false, checks: [], errors: [] };

/** Run app code with the app's own module instances. */
const app = (page, fn, arg) => page.evaluate(async ({ src, arg }) => {
  const loaded = path => performance.getEntriesByType('resource').map(e => e.name).find(url => new URL(url).pathname.endsWith(path));
  const mod = path => import(loaded(path));
  return (0, eval)(`(${src})`)(mod, arg);
}, { src: fn.toString(), arg });

async function checkRow(page, entity, label) {
  const row = `[data-tl-row="source:${entity}"]`;
  const toggle = `${row} .src-toggle`, name = `${row} .tl-label-main`;
  const channel = `[data-tl-row="source:${entity}:position"]`;
  await page.waitForSelector(toggle, { timeout: 60000 });
  // Start collapsed and unselected.
  if (await page.getAttribute(toggle, 'aria-expanded') === 'true') await page.click(toggle);
  await app(page, async mod => (await mod('/src/lib/timeline.svelte.ts')).focusTrack(null));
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
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'true', `${label}: aria-expanded after opening`);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'false', `${label}: opening does not select`);
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: opening does not move the clock`);
  // The name selects, and the rows stay open.
  await page.click(name);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'true', `${label}: the name selects`);
  assert.ok(await page.$(channel), `${label}: selecting does not collapse`);
  assert.equal(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: selecting does not move the clock`);
  await page.click(toggle);
  await page.waitForSelector(channel, { state: 'detached', timeout: 5000 });
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'false', `${label}: aria-expanded after closing`);
  assert.equal(await page.getAttribute(name, 'aria-pressed'), 'true', `${label}: closing keeps the selection`);
  // Keyboard: Enter and Space on the chevron.
  await page.focus(toggle);
  await page.keyboard.press('Enter');
  await page.waitForSelector(channel, { timeout: 5000 });
  await page.keyboard.press(' ');
  await page.waitForSelector(channel, { state: 'detached', timeout: 5000 });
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
    await app(page, async (mod, { fixed, tracked }) => {
      (await mod('/src/lib/shell.svelte.ts')).setTimelineDepth('expanded');
      const layout = await mod('/src/lib/timeline-layout.svelte.ts');
      layout.setTimelineSourceTrack(tracked, true);
      layout.setTimelineSourceTrack(fixed, true);
    }, { fixed, tracked: TRACKED });
    for (const grouping of ['entity', 'type', 'none']) {
      await page.evaluate(g => window.cosmo.setTimelineLayout({ grouping: g }), grouping);
      for (const entity of [TRACKED, fixed]) await checkRow(page, entity, `${viewport.name}, grouped by ${grouping}, ${entity}`);
    }

    if (viewport.name === 'wide') {
      const target = await app(page, async mod => {
        const state = await mod('/src/lib/viewer-state.svelte.ts');
        state.setScrubberWindow(state.vs.scrubBaseMin, state.vs.scrubBaseMax);
        await new Promise(requestAnimationFrame);
        const label = document.querySelector('.mo-label[data-mo-event]');
        if (!label) return null;
        const r = label.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: label.getAttribute('aria-label') };
      });
      if (target) {
        const before = await page.evaluate(() => window.cosmo.getTime());
        await page.mouse.click(target.x, target.y);
        await page.waitForFunction(b => window.cosmo.getTime() !== b, before, { timeout: 10000 });
        report.checks.push(`overview label inside the whole-mission window seeks: ${target.name}`);
      } else report.checks.push('overview: no labelled event to click in this catalog');
    }
    await page.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
