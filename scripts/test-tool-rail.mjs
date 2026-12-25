#!/usr/bin/env node
/**
 * The tool rail, its flyouts and the phone's Tools sheet in the real viewer
 * (#341), with the screenshots a reviewer needs.
 *
 *   npm --prefix apps/viewer run dev
 *   node scripts/test-tool-rail.mjs [http://localhost:5173/]
 *
 * CL_CATALOG picks the scene (default test-catalogs/cassini-soi). Screenshots
 * and report.json go to CL_OUTPUT (default /tmp/tool-rail).
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { findTool, showTool, toolNav, toolsReady } from './lib/viewer-tools.mjs';

const base = process.argv[2] ?? process.env.CL_VIEWER_URL ?? 'http://localhost:5173/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-soi';
const out = process.env.CL_OUTPUT ?? '/tmp/tool-rail';
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const report = { catalog, passed: [], screenshots: [] };

/** `window.cosmo` is always there; `__cosmolabe` exists only with `?test=1`. */
async function sceneReady(page) {
  await page.waitForFunction(() => window.cosmo?.getScene?.()?.ready, null, { timeout: 180_000 });
  await toolsReady(page);
}

async function open(viewport, options = {}) {
  const context = await browser.newContext({ viewport, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(new URL(`?catalog=${catalog}`, base).href, { waitUntil: 'domcontentloaded' });
  await sceneReady(page);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  return { page, errors, close: () => context.close() };
}

const shot = async (page, name) => { await page.screenshot({ path: `${out}/${name}.png` }); report.screenshots.push(`${name}.png`); };
const check = async (name, fn) => { await fn(); report.passed.push(name); console.log(`  ok  ${name}`); };
const names = (list) => list.getByRole('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')));
const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);
/** Nothing in `locator` is cut off by it, or by the window. */
const inside = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { fits: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth, scroll: el.scrollHeight - el.clientHeight };
});

const FIXED = ['Open catalog', 'Search commands', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'Display', 'More'];

try {
  console.log('Desktop');
  {
    const { page, errors, close } = await open({ width: 1440, height: 900 });
    const nav = toolNav(page);
    await check('nine fixed entries, then the default pins', async () => {
      assert.deepEqual(await names(nav), [...FIXED, 'Bodies', 'Events', 'Geometry']);
      await shot(page, 'desktop');
    });
    await check('every flyout fits, and no pin moves a launcher', async () => {
      for (const name of FIXED.slice(2).filter((n) => n !== 'Display')) {
        await nav.getByRole('button', { name, exact: true }).click();
        const flyout = page.getByRole('dialog', { name, exact: true });
        await flyout.waitFor();
        const { fits } = await inside(flyout);
        assert.ok(fits, `${name} runs off the window`);
        assert.equal(await flyout.evaluate((el) => el.offsetWidth), 320, `${name} is not the designed width`);
        const beside = await flyout.evaluate((el) => el.getBoundingClientRect().left) - await nav.evaluate((el) => el.getBoundingClientRect().right);
        assert.ok(beside >= 0 && beside < 24, `${name} opens ${beside}px from the rail`);
        await shot(page, `flyout-${name.toLowerCase()}`);
        await page.keyboard.press('Escape');
        await flyout.waitFor({ state: 'hidden' });
        assert.equal(await focused(page), name, 'focus returns to the launcher');
      }
    });
    await check('open, minimized and closed read differently on tool and category', async () => {
      await showTool(page, 'Events');
      await showTool(page, 'Geometry');
      await page.getByRole('button', { name: /^Minimize Reference Geometry/ }).click();
      const marks = (name) => nav.getByRole('button', { name, exact: true }).locator('[data-mark]').evaluateAll((all) => all.map((m) => m.dataset.mark));
      assert.deepEqual(await marks('Analyze'), ['showing', 'minimized']);
      await nav.getByRole('button', { name: 'Analyze', exact: true }).click();
      await shot(page, 'flyout-states');
      await page.keyboard.press('Escape');
      await showTool(page, 'Geometry');
      assert.deepEqual(await marks('Analyze'), ['showing', 'showing']);
    });
    await check('pins and labels survive a reload', async () => {
      const { list } = await findTool(page, 'Camera');
      await list.getByRole('button', { name: 'Pin Camera', exact: true }).click();
      await page.keyboard.press('Escape');
      await nav.getByRole('button', { name: 'More', exact: true }).click();
      await page.getByRole('switch', { name: /Show labels/ }).click();
      await page.keyboard.press('Escape');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sceneReady(page);
      assert.deepEqual(await names(nav), [...FIXED, 'Bodies', 'Camera', 'Events', 'Geometry']);
      await nav.getByText('Analyze', { exact: true }).waitFor();
      await shot(page, 'desktop-labels');
    });
    await check('a short window keeps every launcher and drops pins instead of clipping them', async () => {
      await page.setViewportSize({ width: 1280, height: 640 });
      await page.waitForTimeout(300);
      const shown = await names(nav);
      assert.deepEqual(shown.slice(0, FIXED.length), FIXED);
      assert.ok((await inside(nav)).scroll <= 0, 'the rail is clipped');
      await shot(page, 'short-window');
    });
    await check('Timeline profile and Keyboard shortcuts keep the focus they take', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await showTool(page, 'Timeline profile');
      await page.getByRole('button', { name: 'Add', exact: true }).waitFor();
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[data-popover-content]')), 'the profile form lost focus');
      await page.keyboard.press('Escape');
      await showTool(page, 'Keyboard shortcuts');
      await page.getByRole('dialog', { name: 'Keyboard shortcuts' }).waitFor();
      await shot(page, 'shortcuts');
      await page.keyboard.press('Escape');
    });
    assert.deepEqual(errors, []);
    await close();
  }

  console.log('Tablet');
  {
    const { page, errors, close } = await open({ width: 1024, height: 768 }, { hasTouch: true, isMobile: true });
    await check('touch-sized targets', async () => {
      const small = await toolNav(page).getByRole('button').evaluateAll((all) => all.filter((b) => b.offsetHeight < 44 || b.offsetWidth < 44).length);
      assert.equal(small, 0);
      await toolNav(page).getByRole('button', { name: 'Analyze', exact: true }).click();
      await page.getByRole('dialog', { name: 'Analyze', exact: true }).waitFor();
      await shot(page, 'tablet');
    });
    assert.deepEqual(errors, []);
    await close();
  }

  console.log('Phone');
  {
    const { page, errors, close } = await open({ width: 390, height: 844 }, { hasTouch: true, isMobile: true });
    const nav = toolNav(page);
    await check('five labeled buttons that do not scroll', async () => {
      assert.deepEqual(await names(nav), ['Open catalog', 'Search commands', 'Tools', 'Body info', 'Bodies']);
      assert.ok(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(page, 'phone');
    });
    await check('one sheet at a time, and the last button follows the tool', async () => {
      await showTool(page, 'Events');
      await showTool(page, 'Geometry');
      assert.equal(await page.locator('[data-sheet] section.instrument').count(), 1);
      await shot(page, 'phone-sheet');
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      assert.ok((await inside(sheet)).fits, 'the Tools sheet runs off the screen');
      await shot(page, 'phone-tools');
      await sheet.getByRole('button', { name: 'Close tools' }).click();
      assert.equal(await nav.getByRole('button', { name: 'Geometry', exact: true }).getAttribute('aria-pressed'), 'true');
    });
    await check('the narrowest phone still fits', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      assert.ok((await inside(sheet)).fits);
      assert.ok(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(page, 'phone-320');
    });
    assert.deepEqual(errors, []);
    await close();
  }
  report.ok = true;
  console.log(`All passed. Screenshots in ${out}`);
} finally {
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
