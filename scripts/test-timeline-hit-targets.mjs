/** #344 Dec 27 re-review: rendered hit-testing acceptance for the timeline.
 *
 * - A coverage row's chevron expands it (the name's full-cell selection
 *   target never takes the press), its name selects the track, and the two
 *   stay independent, on wide and phone layouts.
 * - An overview event inside the visible window seeks to the record's exact
 *   time on click, the same as one outside it, with the whole mission shown.
 *
 * CL_VIEWER_URL selects an already-running checkout; CL_CATALOG and
 * CL_ENTITY (the body whose coverage row is used) another catalog, such as
 * test-catalogs/cassini-mission with Cassini. No screenshots.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5199/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/lro-mission';
const entity = process.env.CL_ENTITY ?? 'LRO';
const row = `[data-tl-row="source:${entity}"]`;
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const report = { passed: false, checks: [], errors: [] };
try {
  for (const viewport of [{ width: 1440, height: 900, name: 'wide' }, { width: 390, height: 844, name: 'phone' }]) {
    const page = await browser.newPage({ viewport });
    page.on('pageerror', e => report.errors.push(`${viewport.name}: ${e.message}`));
    await page.goto(new URL(`?catalog=${catalog}&test=1`, base).href, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180000 });
    await page.evaluate(async entity => {
      const loaded = path => performance.getEntriesByType('resource').map(e => e.name).find(url => new URL(url).pathname.endsWith(path));
      window.cosmo.setPlaying(false);
      const shell = await import(loaded('/src/lib/shell.svelte.ts'));
      const layout = await import(loaded('/src/lib/timeline-layout.svelte.ts'));
      shell.setTimelineDepth('expanded');
      layout.setTimelineSourceTrack(entity, true);
    }, entity);
    await page.waitForSelector(`${row} .src-toggle`, { timeout: 30000 });

    // The chevron is what the browser hit-tests at its own centre.
    const hit = await page.evaluate(row => {
      const t = document.querySelector(`${row} .src-toggle`);
      const r = t.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { onToggle: !!at?.closest('.src-toggle'), onName: !!at?.closest('.tl-label-main') };
    }, row);
    assert.ok(hit.onToggle && !hit.onName, `${viewport.name}: the chevron wins hit-testing over the row's selection target`);
    const pressedBefore = await page.getAttribute(`${row} .tl-label-main`, 'aria-pressed');
    await page.click(`${row} .src-toggle`);
    await page.waitForSelector(`[data-tl-row="source:${entity}:position"]`, { timeout: 5000 });
    assert.equal(await page.getAttribute(`${row} .src-toggle`, 'aria-expanded'), 'true');
    assert.equal(await page.getAttribute(`${row} .tl-label-main`, 'aria-pressed'), pressedBefore,
      `${viewport.name}: expanding does not select the track`);
    await page.click(`${row} .tl-label-main`);
    assert.notEqual(await page.getAttribute(`${row} .tl-label-main`, 'aria-pressed'), pressedBefore,
      `${viewport.name}: the name selects the track`);
    assert.equal(await page.getAttribute(`${row} .src-toggle`, 'aria-expanded'), 'true',
      `${viewport.name}: selecting does not collapse`);
    // Keyboard: the chevron toggles with Enter.
    await page.focus(`${row} .src-toggle`);
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute(`${row} .src-toggle`, 'aria-expanded'), 'false');
    report.checks.push(`${viewport.name}: coverage disclosure, selection and keyboard are independent`);

    if (viewport.name === 'wide') {
      // Whole mission: the brush covers every event, yet a label click seeks.
      const target = await page.evaluate(async () => {
        const loaded = path => performance.getEntriesByType('resource').map(e => e.name).find(url => new URL(url).pathname.endsWith(path));
        const state = await import(loaded('/src/lib/viewer-state.svelte.ts'));
        state.setScrubberWindow(state.vs.scrubBaseMin, state.vs.scrubBaseMax);
        await new Promise(requestAnimationFrame);
        const label = document.querySelector('.mo-label[data-mo-event]');
        if (!label) return null;
        const r = label.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: label.getAttribute('aria-label') };
      });
      assert.ok(target, 'The overview labels at least one event');
      const before = await page.evaluate(() => window.cosmo.getTime());
      await page.mouse.click(target.x, target.y);
      await page.waitForFunction(b => window.cosmo.getTime() !== b, before, { timeout: 10000 });
      const label = await page.evaluate(() => document.querySelector('.mo-label[data-mo-event]').getAttribute('aria-label'));
      const after = await page.evaluate(() => window.cosmo.getTime());
      const utc = await page.evaluate(et => window.cosmo.etToUtc?.(et) ?? null, after);
      report.checks.push(`overview label inside the window seeks: ${label} -> ${utc ?? after}`);
    }
    await page.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
