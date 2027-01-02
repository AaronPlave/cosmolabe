#!/usr/bin/env node
/**
 * The tool rail, its flyouts and the phone's Tools sheet in the real viewer
 * (#341), with the screenshots a reviewer needs.
 *
 *   npm --prefix apps/viewer run dev
 *   node scripts/test-tool-rail.mjs [http://localhost:5173/]
 *
 * CL_CATALOG picks the scene (default test-catalogs/cassini-soi); the pull request
 * check uses sensor-demo, which downloads nothing. Any catalog with an instrument
 * will do, streamed ones included. Screenshots, short recordings and report.json go
 * to CL_OUTPUT (default /tmp/tool-rail).
 */
import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { findTool, panelSeen, showTool, toggleTool, toolNav, toolsReady } from './lib/viewer-tools.mjs';

const base = process.argv[2] ?? process.env.CL_VIEWER_URL ?? 'http://localhost:5173/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-soi';
const out = process.env.CL_OUTPUT ?? '/tmp/tool-rail';
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const report = { catalog, passed: [], failed: [], screenshots: [], recordings: [] };

/** `window.cosmo` is always there; `__cosmolabe` exists only with `?test=1`. */
async function sceneReady(page) {
  await page.waitForFunction(() => window.cosmo?.getScene?.()?.ready, null, { timeout: 180_000 });
  await toolsReady(page);
}

async function open(viewport, options = {}, record = null) {
  const context = await browser.newContext({ viewport, ...options, ...(record ? { recordVideo: { dir: out, size: viewport } } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  current = page;
  page.size = viewport;
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(new URL(`?catalog=${catalog}`, base).href, { waitUntil: 'domcontentloaded' });
  await sceneReady(page);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  return { page, errors, close: async () => {
    const video = page.video();
    await context.close();
    if (video && record) { await rename(await video.path(), `${out}/${record}.webm`); report.recordings.push(`${record}.webm`); }
  } };
}

const shot = async (page, name) => {
  await page.evaluate(() => Promise.all(document.getAnimations().filter((x) => x.effect?.getTiming().iterations !== Infinity).map((x) => x.finished.catch(() => {}))));
  await page.screenshot({ path: `${out}/${name}.png` }); report.screenshots.push(`${name}.png`);
};
let current = null;
/** Runs every check, whatever an earlier one found, and says so in the report. */
const check = async (name, fn) => {
  try {
    await fn();
    report.passed.push(name);
    console.log(`  ok  ${name}`);
  } catch (error) {
    report.failed.push({ name, error: error.message });
    console.log(`  ✗   ${name}\n${String(error.stack ?? error).split('\n').slice(0, 14).join('\n')}`);
    await current?.screenshot({ path: `${out}/failed-${report.failed.length}.png` }).catch(() => {});
    await current?.keyboard.press('Escape').catch(() => {});
    // As the next check expects to find it, so that one failure is one failure.
    const collapse = current && toolNav(current).getByRole('button', { name: 'Collapse the tool rail' });
    if (await collapse?.count().catch(() => 0)) await collapse.click({ timeout: 2_000 }).catch(() => {});
    await current?.setViewportSize(current.size ?? current.viewportSize()).catch(() => {});
  }
};
/** Once it has stopped moving, which is when its place means something. */
const settled = (locator) => locator.evaluate(async (el) => {
  // Watched rather than asked: a transition can still be about to start.
  let last = null;
  for (let still = 0, frames = 0; still < 6 && frames < 240; frames++) {
    await new Promise(requestAnimationFrame);
    const { left, top, height } = el.getBoundingClientRect();
    const now = `${left} ${top} ${height}`;
    still = now === last && !el.getAnimations().length ? still + 1 : 0;
    last = now;
  }
});
const names = (list) => list.getByRole('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')));
const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);
/** Nothing in `locator` is cut off by it, or by the window. */
const inside = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { fits: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth, scroll: el.scrollHeight - el.clientHeight };
});

const FIXED = ['Expand the tool rail', 'Open catalog', 'Search commands', 'Display', 'Open tools', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More'];
const FLYOUTS = ['Open tools', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More'];

// ── Panels with something in them to lose ──

const panel = (page, title) => page.locator('section.instrument', { has: page.locator(`h2[title="${title}"]`) });
/** A search typed in Bodies, and a script that is waiting. */
async function fillPanels(page) {
  await showTool(page, 'Script');
  const editor = panel(page, 'Script').locator('.cm-content');
  await editor.click();
  await editor.pressSequentially('wait 600');
  await panel(page, 'Script').getByRole('button', { name: /^Run/ }).first().click();
  await panel(page, 'Script').getByRole('button', { name: /^Stop/ }).first().waitFor();
  await showTool(page, 'Bodies');
  await panel(page, 'Bodies').getByRole('searchbox').or(panel(page, 'Bodies').getByRole('textbox')).first().fill('ear');
  // Marks this very element: a panel made again would not have it.
  await page.evaluate(() => { for (const s of document.querySelectorAll('section.instrument')) s.dataset.kept = 'yes'; });
}
/** The same panels, the same text, and the script still running. */
async function expectKept(page, when) {
  const kept = await page.evaluate(() => {
    const at = (title) => [...document.querySelectorAll('section.instrument')].find((s) => s.querySelector('h2')?.title === title);
    return { bodies: at('Bodies')?.dataset.kept, text: at('Bodies')?.querySelector('input')?.value, script: at('Script')?.dataset.kept,
      source: at('Script')?.querySelector('.cm-content')?.textContent.slice(0, 8), running: [...(at('Script')?.querySelectorAll('button') ?? [])].some((b) => /^Stop/.test(b.getAttribute('aria-label') ?? b.textContent.trim())) };
  });
  assert.deepEqual(kept, { bodies: 'yes', text: 'ear', script: 'yes', source: 'wait 600', running: true }, `${when} lost a panel's work`);
}

try {
  console.log('Desktop');
  {
    const { page, errors, close } = await open({ width: 1440, height: 900 }, {}, 'desktop');
    const nav = toolNav(page);
    await check('eleven fixed buttons, then the default pins', async () => {
      assert.deepEqual(await names(nav), [...FIXED, 'Bodies', 'Events', 'Geometry']);
      await shot(page, 'desktop');
    });
    await check('every flyout fits, and no pin moves a launcher', async () => {
      for (const name of FLYOUTS) {
        await nav.getByRole('button', { name, exact: true }).click();
        const flyout = page.getByRole('dialog', { name, exact: true });
        await flyout.waitFor();
        await settled(flyout);
        const { fits } = await inside(flyout);
        assert.ok(fits, `${name} runs off the window`);
        assert.equal(await flyout.evaluate((el) => el.offsetWidth), 320, `${name} is not the designed width`);
        const beside = await flyout.evaluate((el) => el.getBoundingClientRect().left) - await nav.evaluate((el) => el.getBoundingClientRect().right);
        assert.ok(beside >= 0 && beside < 24, `${name} opens ${beside}px from the rail`);
        await shot(page, `flyout-${name.toLowerCase().replace(' ', '-')}`);
        await page.keyboard.press('Escape');
        await flyout.waitFor({ state: 'hidden' });
        assert.equal(await focused(page), name, 'focus returns to the launcher');
      }
    });
    await check('a hover previews, follows the rail, and leaves focus and tools alone', async () => {
      const button = (name) => nav.getByRole('button', { name, exact: true });
      const flyout = (name) => page.getByRole('dialog', { name, exact: true });
      const middle = async (locator) => { const b = await locator.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
      await page.evaluate(() => document.activeElement?.blur());
      await page.mouse.move(700, 400);
      // Crossing the rail opens nothing.
      await page.mouse.move(...await middle(button('Analyze')));
      await page.mouse.move(700, 400);
      await page.waitForTimeout(400);
      assert.equal(await page.locator('[data-flyout]').count(), 0, 'crossing the rail opened a flyout');
      await page.mouse.move(...await middle(button('Analyze')));
      await flyout('Analyze').waitFor();
      assert.equal(await focused(page), null, 'a hover took the focus');
      // The next category at once, in the same flyout, with no second arrival.
      await page.locator('[data-flyout]').evaluate((el) => { el.dataset.first = 'yes'; });
      const [from, to] = [await middle(button('Analyze')), await middle(button('Observe'))];
      // Slowly, too: the gap between two launchers is not a way out.
      await page.mouse.move(from[0], (from[1] + to[1]) / 2);
      await page.waitForTimeout(300);
      assert.equal(await page.locator('[data-flyout]').getAttribute('data-first'), 'yes', 'the gap between two launchers closed the flyout');
      await page.mouse.move(...to, { steps: 4 });
      await flyout('Observe').waitFor({ timeout: 1_000 });
      assert.equal(await flyout('Observe').getAttribute('data-first'), 'yes', 'the flyout was made again');
      await shot(page, 'flyout-hover');
      // Diagonally over the launchers below, to the last row.
      await page.mouse.move(...await middle(button('Analyze')), { steps: 4 });
      await flyout('Analyze').waitFor();
      await page.waitForTimeout(250);
      await page.mouse.move(...await middle(flyout('Analyze').locator('[data-tool-row]').last()), { steps: 12 });
      await page.waitForTimeout(400);
      assert.equal(await flyout('Analyze').isVisible(), true, 'the way to the flyout was lost to another launcher');
      await page.mouse.move(900, 600);
      await page.locator('[data-flyout]').waitFor({ state: 'detached' });
      assert.equal(await page.locator('section.instrument:visible').count(), 0, 'a hover opened a tool');
      // A press keeps it.
      await button('Views').click();
      await page.mouse.move(900, 600);
      await page.waitForTimeout(500);
      assert.equal(await flyout('Views').isVisible(), true, 'a pressed flyout closed by itself');
      // And a hover does not change what it shows, or take the row the keyboard is on.
      await page.mouse.move(...await middle(button('Analyze')), { steps: 4 });
      await page.waitForTimeout(500);
      assert.equal(await flyout('Views').isVisible(), true, 'a hover replaced a pressed flyout');
      assert.equal(await focused(page), 'Copy view link', 'a hover took the row the keyboard was on');
      // A pin closes it, and still does what it is for.
      await button('Bodies').click();
      await page.locator('[data-flyout]').waitFor({ state: 'detached' });
      assert.equal(await button('Bodies').getAttribute('aria-pressed'), 'true');
      await button('Bodies').click();
      await page.mouse.click(900, 600);
      // A drag of the scene that ends on the rail opens nothing.
      await page.mouse.down();
      await page.mouse.move(...await middle(button('Analyze')), { steps: 6 });
      await page.waitForTimeout(400);
      assert.equal(await page.locator('[data-flyout]').count(), 0, 'a drag opened a flyout');
      await page.mouse.up();
      await page.mouse.move(900, 600);
      await page.locator('[data-flyout]').waitFor({ state: 'detached' });
    });
    await check('a button without words has a tooltip, in the workspace\'s own style', async () => {
      const tip = page.locator('[data-slot="tooltip-content"]');
      await page.mouse.move(900, 600);
      for (const [name, says] of [['Bodies', /Bodies\s*B/], ['Open catalog', /Open catalog\s*O/], ['Expand the tool rail', /Show tool names/]]) {
        await nav.getByRole('button', { name, exact: true }).hover();
        await tip.filter({ hasText: says }).waitFor({ timeout: 5_000 });
        assert.ok((await inside(tip)).fits, `${name}'s tooltip runs off the window`);
        if (name === 'Bodies') await shot(page, 'tooltip');
      }
      assert.equal(await nav.locator('[title]').count(), 0, 'a browser tooltip is left on the rail');
      await page.mouse.move(900, 600);
      await tip.waitFor({ state: 'detached' });
    });
    await check('open, minimized and closed read differently, and one button lists what is open', async () => {
      const before = await names(nav);
      await showTool(page, 'Events');
      await showTool(page, 'Camera');
      await showTool(page, 'Geometry');
      await panel(page, 'Reference Geometry').getByRole('button', { name: /^Minimize/ }).click();
      await panel(page, 'Camera').getByRole('button', { name: /^Minimize/ }).click();
      const marks = (name) => nav.getByRole('button', { name, exact: true }).locator('[data-mark]').evaluateAll((all) => all.map((m) => m.dataset.mark));
      assert.deepEqual([await marks('Explore'), await marks('Analyze'), await marks('Geometry')], [['minimized'], ['showing'], ['minimized']]);
      assert.deepEqual(await names(nav), before, 'opening a tool changed the rail\'s buttons');
      await page.mouse.move(900, 600);
      await shot(page, 'several-tools');
      await nav.getByRole('button', { name: 'Analyze', exact: true }).click();
      await shot(page, 'flyout-states');
      await page.keyboard.press('Escape');
      await nav.getByRole('button', { name: 'Open tools', exact: true }).click();
      const list = page.getByRole('dialog', { name: 'Open tools', exact: true });
      const rows = () => list.locator('[data-tool-row]').evaluateAll((all) => all.map((r) => [r.getAttribute('aria-label'), r.dataset.state]));
      assert.deepEqual(await rows(), [['Camera', 'minimized'], ['Events', 'showing'], ['Geometry', 'minimized']]);
      await shot(page, 'open-tools');
      // The keyboard goes to the next row, and to the list once there is none.
      await list.getByRole('button', { name: 'Close Events', exact: true }).press('Enter');
      assert.equal(await focused(page), 'Geometry');
      await list.locator('[data-tool-row="camera"]').click();
      await list.waitFor({ state: 'hidden' });
      assert.equal(await panel(page, 'Camera').getByRole('button', { name: /^Minimize/ }).count(), 1, 'choosing it did not restore it');
      await nav.getByRole('button', { name: 'Open tools', exact: true }).click();
      for (const name of ['Camera', 'Geometry']) await list.getByRole('button', { name: `Close ${name}`, exact: true }).press('Enter');
      assert.equal(await focused(page), 'Open tools');
      assert.ok(await list.isVisible());
      await page.keyboard.press('Escape');
      await list.waitFor({ state: 'hidden' });
    });
    await check('every way in opens a panel that can be seen and used', async () => {
      const seen = { header: true, body: true, heading: true };
      const there = async (title, how) => {
        await panel(page, title).first().waitFor();
        await settled(panel(page, title).first());
        assert.deepEqual(await panelSeen(page, title), [seen], `${title}, from ${how}`);
      };
      const search = async (name) => {
        await page.keyboard.press('ControlOrMeta+k');
        await page.getByPlaceholder('Search places, bodies, commands...').fill(name);
        await page.getByRole('option', { name }).first().click();
      };
      await page.evaluate(() => document.activeElement?.blur());
      await showTool(page, 'Navigate');
      await there('Navigate', 'a flyout');
      await nav.getByRole('button', { name: 'Bodies', exact: true }).click();
      await there('Bodies', 'a pin');
      await search('Diagnostics');
      await there('Diagnostics', 'search');
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('i');
      // The window is named for its instrument, so it is found by its tool.
      const instrument = await page.waitForFunction(() => {
        const window = document.querySelector('section.instrument select[aria-label="Instrument"]')?.closest('section');
        const { title } = window?.querySelector('h2') ?? {};
        return title && title !== 'Instrument view' ? title : null;
      }).then((handle) => handle.jsonValue());
      await there(instrument, 'its shortcut');
      await toggleTool(page, 'Instrument view');
      await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
      await showTool(page, 'Camera');
      await there('Camera', 'the expanded rail');
      // Put away, brought back from the list, closed and opened again.
      await panel(page, 'Camera').getByRole('button', { name: /^Minimize/ }).click();
      assert.deepEqual(await panelSeen(page, 'Camera'), [{ ...seen, body: 'minimized' }]);
      await nav.getByRole('button', { name: 'Open tools', exact: true }).click();
      await page.getByRole('dialog', { name: 'Open tools', exact: true }).locator('[data-tool-row="camera"]').click();
      await there('Camera', 'Open tools');
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
      await there('Camera', 'the rail closing');
      await panel(page, 'Camera').getByRole('button', { name: 'Close Camera', exact: true }).click();
      await panel(page, 'Camera').waitFor({ state: 'detached' });
      await showTool(page, 'Camera');
      await there('Camera', 'opening it again');
      // One buried under another comes to the front when it is chosen.
      for (const name of ['Camera', 'Navigate']) {
        await page.getByRole('button', { name: `Float ${name}`, exact: true }).click();
        const header = await panel(page, name).locator('header').boundingBox();
        await page.mouse.move(header.x + 90, header.y + 12);
        await page.mouse.down();
        await page.mouse.move(700, 200, { steps: 5 });
        await page.mouse.up();
      }
      assert.equal((await panelSeen(page, 'Camera'))[0].header, false, 'Navigate should be over Camera');
      await showTool(page, 'Camera');
      await there('Camera', 'raising it');
      await shot(page, 'every-way-in');
      for (const name of ['Camera', 'Navigate', 'Bodies', 'Diagnostics']) await toggleTool(page, name);
      assert.equal(await page.locator('section.instrument:visible').count(), 0);
    });
    await check('the expanded rail starts short, scrolls without covering anything, and keeps its list beside its button', async () => {
      await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
      const group = (name) => nav.getByRole('button', { name, exact: true });
      const open = async () => { const all = []; for (const name of ['Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More']) if (await group(name).getAttribute('aria-expanded') === 'true') all.push(name); return all; };
      assert.deepEqual(await open(), ['Explore']);
      await page.mouse.move(900, 600);
      await shot(page, 'expanded-first-time');
      await group('Analyze').click();
      assert.deepEqual(await open(), ['Explore', 'Analyze'], 'opening one group closed another');
      for (const name of ['Observe', 'Surface', 'Views', 'More']) await group(name).click();
      await page.setViewportSize({ width: 1280, height: 480 });
      const list = nav.locator('[data-tool-list]');
      await page.waitForFunction(() => { const el = document.querySelector('[data-tool-list]'); return el.scrollHeight > el.clientHeight + 100; });
      const bar = await list.evaluate((el) => {
        const right = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
        return { width: el.offsetWidth - el.clientWidth, scheme: getComputedStyle(el).colorScheme, own: getComputedStyle(el).scrollbarColor + getComputedStyle(el).scrollbarWidth,
          covered: [...el.querySelectorAll('kbd, .name, .count')].filter((n) => n.getBoundingClientRect().right > right).map((n) => n.textContent) };
      });
      assert.ok(bar.width <= 6, `the scrollbar is ${bar.width} px wide`);
      assert.deepEqual([bar.scheme, bar.own, bar.covered], ['dark', 'autoauto', []]);
      await shot(page, 'expanded-short');
      await showTool(page, 'Bodies');
      await list.evaluate((el) => { el.scrollTop = 0; });
      await nav.getByRole('button', { name: 'Open tools', exact: true }).click();
      const flyout = page.getByRole('dialog', { name: 'Open tools', exact: true });
      await settled(flyout);
      const gap = async () => (await flyout.boundingBox()).y - (await nav.getByRole('button', { name: 'Open tools', exact: true }).boundingBox()).y;
      const before = await gap();
      await list.evaluate((el) => { el.scrollTop = 24; });
      await settled(flyout);
      assert.ok(Math.abs(await gap() - before) < 1.5, `the list came away from its button: ${await gap()} against ${before}`);
      await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await flyout.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sceneReady(page);
      assert.deepEqual(await open(), ['Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More'], 'having every group open was not remembered');
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
    });
    await check('a tool\'s row does what its pin does, in both rails', async () => {
      const shown = () => panel(page, 'Event finder').locator('.instrument-body:visible').count();
      const state = async () => { const { row } = await findTool(page, 'Events'); return [await row.getAttribute('data-state'), await row.getAttribute('aria-pressed')]; };
      for (const expanded of [false, true]) {
        const where = expanded ? 'the expanded rail' : 'a flyout';
        if (expanded) await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
        const press = async () => { const { row } = await findTool(page, 'Events'); await row.click(); };
        assert.deepEqual(await state(), ['closed', 'false']);
        await press();
        await panel(page, 'Event finder').waitFor();
        assert.deepEqual(await state(), ['showing', 'true'], where);
        // Put away, it comes back: nobody can see that there is something to close.
        await panel(page, 'Event finder').getByRole('button', { name: /^Minimize/ }).click();
        assert.equal(await shown(), 0);
        assert.deepEqual(await state(), ['minimized', 'false'], where);
        await press();
        await panel(page, 'Event finder').locator('.instrument-body:visible').waitFor();
        await press();
        await panel(page, 'Event finder').waitFor({ state: 'detached' });
        assert.deepEqual(await state(), ['closed', 'false'], where);
        // A flyout stays for the next one, and the keyboard with it.
        if (!expanded) assert.equal(await focused(page), 'Events');
        // A mode goes on and off.
        for (const on of ['showing', 'closed']) {
          const { row } = await findTool(page, 'Probe point');
          await row.click();
          assert.equal(await (await findTool(page, 'Probe point')).row.getAttribute('data-state'), on, where);
        }
        if (!expanded) { await page.keyboard.press('Escape'); await page.locator('[data-flyout]').waitFor({ state: 'detached' }); }
      }
      // The pin and the row are one tool.
      const pins = nav.getByRole('group', { name: 'Pinned tools', exact: true });
      await pins.getByRole('button', { name: 'Events', exact: true }).click();
      assert.deepEqual(await state(), ['showing', 'true']);
      await pins.getByRole('button', { name: 'Events', exact: true }).click();
      await panel(page, 'Event finder').waitFor({ state: 'detached' });
      assert.equal(await nav.getByRole('button', { name: /^Close / }).count(), 0, 'a row still has a close button of its own');
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
    });
    await check('expanding the rail keeps every icon in place and every pin in reach', async () => {
      const icons = () => nav.evaluate((el) => [...el.querySelectorAll('button')].filter((b) => b.querySelector('svg') && !/^(Pin|Reset) /.test(b.getAttribute('aria-label')) && b.offsetHeight > 0).map((b) => {
        const r = b.querySelector('svg').getBoundingClientRect();
        return { name: b.getAttribute('aria-label').replace(/^(Expand|Collapse) the tool rail$/, 'fold'), x: r.x + r.width / 2, y: r.y + r.height / 2, pin: !!b.closest('[role="group"][aria-label="Pinned tools"]') };
      }));
      const compact = await icons();
      await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
      const folds = ['Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More'];
      const open = [];
      for (const name of folds) { const g = nav.getByRole('button', { name, exact: true }); if (await g.getAttribute('aria-expanded') === 'true') { open.push(name); await g.click(); } }
      const expanded = await icons();
      assert.deepEqual(expanded.map((i) => i.name), compact.map((i) => i.name), 'expanding changed which buttons there are');
      for (const [i, was] of compact.entries()) {
        assert.ok(Math.abs(expanded[i].x - was.x) <= 1, `${was.name} moved sideways: ${was.x} to ${expanded[i].x}`);
        if (!was.pin) assert.ok(Math.abs(expanded[i].y - was.y) <= 1.5, `${was.name} moved: ${was.y} to ${expanded[i].y}`);
      }
      await shot(page, 'expanded-folded');
      const pins = nav.getByRole('group', { name: 'Pinned tools', exact: true });
      const pinned = () => pins.locator('[data-tool-row]').evaluateAll((all) => all.map((r) => r.getAttribute('aria-label')));
      const reset = pins.getByRole('button', { name: 'Reset pinned tools', exact: true });
      assert.deepEqual(await pinned(), ['Bodies', 'Events', 'Geometry']);
      assert.equal(await reset.count(), 0, 'nothing to reset yet');
      const top = async () => (await nav.getByRole('button', { name: 'More', exact: true }).boundingBox()).y;
      const before = await top();
      const { list } = await findTool(page, 'Diagnostics');
      await list.getByRole('button', { name: 'Pin Diagnostics', exact: true }).first().click();
      assert.deepEqual(await pinned(), ['Bodies', 'Events', 'Geometry', 'Diagnostics']);
      assert.equal(await top(), before, 'a new pin moved the categories');
      // Unpinned from the pins, the keyboard goes on to the next one, and at last to the section.
      for (const [name, next] of [['Bodies', 'Events'], ['Events', 'Geometry'], ['Geometry', 'Diagnostics'], ['Diagnostics', 'Pinned tools']]) {
        await pins.getByRole('button', { name: `Pin ${name}`, exact: true }).press('Enter');
        assert.equal(await focused(page), next);
      }
      assert.match(await pins.innerText(), /Pin a tool from its row/);
      await shot(page, 'expanded-no-pins');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sceneReady(page);
      assert.deepEqual(await pinned(), [], 'having no pins was not remembered');
      await reset.press('Enter');
      await pins.getByRole('button', { name: 'Bodies', exact: true }).waitFor();
      assert.deepEqual([await pinned(), await focused(page)], [['Bodies', 'Events', 'Geometry'], 'Bodies']);
      // With every group open in a short window the list scrolls, and the pins stay.
      for (const name of folds) { const g = nav.getByRole('button', { name, exact: true }); if (await g.getAttribute('aria-expanded') === 'false') await g.click(); }
      await page.setViewportSize({ width: 1280, height: 480 });
      await page.waitForFunction(() => { const el = document.querySelector('[data-tool-list]'); return el.scrollHeight > el.clientHeight + 100; });
      for (const end of [0, 1e4]) {
        await nav.locator('[data-tool-list]').evaluate((el, y) => { el.scrollTop = y; }, end);
        const { x, y, width, height } = await pins.getByRole('button', { name: 'Bodies', exact: true }).boundingBox();
        assert.ok(await page.evaluate(([px, py]) => !!document.elementFromPoint(px, py)?.closest('[data-pins]'), [x + width / 2, y + height / 2]), 'a pin is out of reach');
      }
      await shot(page, 'expanded-short-pins');
      await page.setViewportSize({ width: 1440, height: 900 });
      for (const name of folds) if (!open.includes(name)) await nav.getByRole('button', { name, exact: true }).click();
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
    });
    await check('rows meet edge to edge, stay as they are under the mouse, and have their tooltips outside the rail', async () => {
      /** Down the rail a pixel at a time: what has no button, and where it is. */
      const gaps = (xs) => nav.evaluate((el, xs) => {
        const box = el.getBoundingClientRect(), found = [];
        const buttons = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect()).filter((r) => r.height);
        const first = Math.min(...buttons.map((r) => r.top)), last = Math.min(box.top + el.clientTop + el.clientHeight, Math.max(...buttons.map((r) => r.bottom)));
        for (const x of xs) for (let y = Math.ceil(first); y < last; y++) {
          const at = document.elementFromPoint(box.left + x, y + 0.5);
          if (!at?.closest('button')) found.push([x, y, at?.closest('.caption') ? 'caption' : at?.className ?? null]);
        }
        return found;
      }, xs);
      await page.mouse.move(900, 600);
      // Only the rules between the sections, the pins' caption and the line above them.
      const compact = await gaps([8, 25, 40]);
      assert.ok(compact.every(([, , cls]) => /rail-divider|rail-pins|\brail\b/.test(cls ?? '')) && compact.length <= 3 * 24, `dead spots on the rail: ${JSON.stringify(compact.slice(0, 6))} of ${compact.length}`);
      await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
      const wide = await gaps([3, 20, 120, 200]);
      const odd = wide.filter(([, , cls]) => !/\brule\b|caption|\blist\b|\bpins\b/.test(cls ?? ''));
      assert.deepEqual(odd, [], 'dead spots in the expanded rail');
      assert.ok(wide.filter(([x]) => x === 120).length <= 13 + 28 + 8, `${wide.filter(([x]) => x === 120).length} px of the expanded rail do nothing`);
      const heights = await nav.evaluate((el) => [...new Set([...el.querySelectorAll('button[aria-label]')].filter((b) => b.offsetHeight && !/^Reset /.test(b.getAttribute('aria-label'))).map((b) => b.offsetHeight))]);
      assert.deepEqual(heights, [38], 'rows differ in height');
      await showTool(page, 'Camera');
      await panel(page, 'Camera').getByRole('button', { name: /^Minimize/ }).click();
      await showTool(page, 'Bodies');
      const tip = page.locator('[data-slot="tooltip-content"]');
      const edge = async () => { const b = await nav.boundingBox(); return b.x + b.width; };
      for (const [name, says] of [['Navigate', /Go to a place/], ['Bodies', /Showing/], ['Camera', /Minimized/], ['Keyboard shortcuts', /Every key/], ['Open catalog', /\w/]]) {
        const row = name === 'Open catalog' ? nav.getByRole('button', { name, exact: true }) : (await findTool(page, name)).row;
        await page.mouse.move(900, 600);
        await tip.waitFor({ state: 'detached' });
        await row.scrollIntoViewIfNeeded();
        const was = await row.boundingBox();
        await row.hover();
        await tip.filter({ hasText: says }).waitFor({ timeout: 5_000 });
        await settled(tip);
        assert.deepEqual(await row.boundingBox(), was, `${name} changed shape under the mouse`);
        const t = await tip.boundingBox();
        assert.ok(t.x >= await edge(), `${name}'s tooltip starts inside the rail: ${t.x} against ${await edge()}`);
        assert.ok(t.x <= await edge() + 20, `${name}'s tooltip is away from the rail: ${t.x}`);
        assert.ok(Math.abs(t.y + t.height / 2 - (was.y + was.height / 2)) < 4, `${name}'s tooltip is not beside its row`);
        assert.ok((await inside(tip)).fits);
        if (name === 'Navigate') await shot(page, 'expanded-tooltip');
      }
      // A row's pin has one too, and it covers no other row.
      const pin = nav.getByRole('group', { name: 'Explore tools', exact: true }).getByRole('button', { name: 'Pin Navigate', exact: true });
      await page.mouse.move(900, 600);
      await tip.waitFor({ state: 'detached' });
      await pin.hover();
      await tip.filter({ hasText: 'Pin to the rail' }).waitFor({ timeout: 5_000 });
      await settled(tip);
      assert.ok((await tip.boundingBox()).x >= await edge(), 'the pin\'s tooltip covers the rail');
      await page.mouse.move(900, 600);
      for (const name of ['Camera', 'Bodies']) { await showTool(page, name); await toggleTool(page, name); }
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
    });
    await check('docked panels never cover the tracking readout', async () => {
      await page.evaluate(() => { window.cosmo.track('Earth'); window.cosmo.pointAtObject('Moon'); });
      const bar = page.locator('.view-context');
      await bar.waitFor();
      const look = () => page.evaluate(() => {
        const bar = document.querySelector('.view-context'), r = bar.getBoundingClientRect();
        const over = [...document.querySelectorAll('section.instrument, nav[aria-label="Tools"]')].map((p) => [p.querySelector('h2')?.textContent.trim() ?? 'the rail', p.getBoundingClientRect()])
          .filter(([, p]) => p.width && p.left < r.right - 0.5 && p.right > r.left + 0.5 && p.top < r.bottom - 0.5 && p.bottom > r.top + 0.5).map(([name]) => name);
        const buttons = [...bar.querySelectorAll('button')].filter((b) => { const q = b.getBoundingClientRect(); return !bar.contains(document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2)); }).length;
        return { over, buttons, width: Math.round(r.width), middle: Math.round(r.left + r.width / 2), fits: r.left >= 0 && r.right <= innerWidth, text: bar.innerText.replace(/\s+/g, ' ') };
      });
      const still = async () => { await page.waitForTimeout(150); await settled(bar); };
      await still();
      const alone = await look();
      assert.ok(Math.abs(alone.middle - 720) <= 1, `with nothing docked it is not in the middle: ${alone.middle}`);
      for (const expanded of [false, true]) {
        if (expanded) await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
        for (const docked of [['Bodies'], ['Bodies', 'Camera'], ['Camera']]) {
          for (const name of docked) await showTool(page, name);
          for (const [width, height] of [[1440, 900], [1180, 800], [1000, 700], [800, 620], [1440, 480]]) {
            await page.setViewportSize({ width, height });
            await still();
            const now = await look();
            const where = `${docked} at ${width}x${height}${expanded ? ' with the rail expanded' : ''}: ${JSON.stringify(now)}`;
            assert.deepEqual([now.over, now.buttons, now.fits], [[], 0, true], where);
            assert.ok(now.width >= Math.min(alone.width, 280) - 1, `too narrow to read, ${where}`);
            assert.match(now.text, /Earth/);
            if (docked.length === 2 && (width === 1180 || width === 800)) await shot(page, `tracking-${width}${expanded ? '-expanded' : ''}`);
          }
          await page.setViewportSize({ width: 1440, height: 900 });
          for (const name of docked) await toggleTool(page, name);
        }
      }
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
      await still();
      assert.ok(Math.abs((await look()).middle - 720) <= 1, 'it did not come back to the middle');
    });
    await check('hiding a panel closes its own menu, and only its own', async () => {
      const menu = page.locator('[data-popover-content], [data-dropdown-menu-content], [data-select-content]');
      await showTool(page, 'Events');
      await showTool(page, 'Bodies');
      const trigger = panel(page, 'Event finder').locator('[data-select-trigger], [data-popover-trigger], [data-dropdown-menu-trigger]').first();
      await trigger.click();
      await menu.first().waitFor();
      // Another panel going away leaves it, and so does one opening.
      await page.evaluate(() => [...document.querySelectorAll('section.instrument button')].find((b) => b.getAttribute('aria-label') === 'Minimize Bodies').click());
      await page.waitForTimeout(300);
      assert.ok(await menu.count() > 0, 'hiding Bodies closed a menu of the event finder');
      await page.evaluate(() => [...document.querySelectorAll('section.instrument button')].find((b) => b.getAttribute('aria-label') === 'Minimize Event finder').click());
      await menu.first().waitFor({ state: 'detached' });
      for (const name of ['Events', 'Bodies']) { await showTool(page, name); await toggleTool(page, name); }
    });
    await check('the expanded rail shows every name in full, and gives floating panels their place back', async () => {
      await showTool(page, 'Events');
      await page.getByRole('button', { name: 'Float Event finder', exact: true }).click();
      const header = await panel(page, 'Event finder').locator('header').boundingBox();
      await page.mouse.move(header.x + 120, header.y + 12);
      await page.mouse.down();
      await page.mouse.move(200, 90, { steps: 6 });
      await page.mouse.up();
      const at = async () => { const { x, y } = await panel(page, 'Event finder').boundingBox(); return { x: Math.round(x), y: Math.round(y) }; };
      const before = await at();
      for (let i = 0; i < 2; i++) {
        await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
        const rail = await nav.boundingBox();
        assert.ok((await at()).x >= rail.x + rail.width, 'a floating panel is under the expanded rail');
        if (i === 0) {
          const cut = await nav.locator('.name').evaluateAll((all) => all.filter((n) => n.scrollWidth > n.clientWidth).map((n) => n.textContent));
          assert.deepEqual(cut, [], 'names are cut off');
          const row = nav.locator('[data-tool-row="keys"]');
          await row.hover();
          const name = await row.locator('.name').evaluate((n) => { const r = document.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().right; });
          const pin = await nav.getByRole('button', { name: 'Pin Keyboard shortcuts', exact: true }).boundingBox();
          assert.ok(name <= pin.x, `a row's buttons cover its name: ${name} > ${pin.x}`);
          await shot(page, 'expanded-row');
        }
        await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
        assert.deepEqual(await at(), before, 'the panel did not go back');
      }
      await toggleTool(page, 'Events');
    });
    await check('pins, the expanded rail and its folded groups survive a reload', async () => {
      const { list } = await findTool(page, 'Camera');
      await list.getByRole('button', { name: 'Pin Camera', exact: true }).click();
      await page.keyboard.press('Escape');
      assert.deepEqual(await names(nav), [...FIXED, 'Bodies', 'Camera', 'Events', 'Geometry']);
      await nav.getByRole('button', { name: 'Expand the tool rail' }).click();
      await showTool(page, 'Surface layers');
      const rail = await nav.boundingBox();
      const docked = await panel(page, 'Surface layers').boundingBox();
      assert.ok(docked.x >= rail.x + rail.width, 'a docked panel is under the expanded rail');
      // A pinned tool is in its group as well.
      for (const [name, times] of [['Bodies', 2], ['Camera', 2], ['Timeline profile', 1], ['Diagnostics', 1]]) assert.equal(await nav.locator('[data-tool-row]').and(nav.getByRole('button', { name, exact: true })).count(), times, `${name} is not listed`);
      await page.mouse.move(900, 600);
      await shot(page, 'desktop-expanded');
      await nav.getByRole('button', { name: 'Views', exact: true }).click();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sceneReady(page);
      assert.equal(await nav.getByRole('button', { name: 'Views', exact: true }).getAttribute('aria-expanded'), 'false');
      await nav.getByRole('button', { name: 'Collapse the tool rail' }).click();
      assert.deepEqual(await names(nav), [...FIXED, 'Bodies', 'Camera', 'Events', 'Geometry']);
    });
    await check('a short window keeps every launcher without scrolling', async () => {
      for (const height of [720, 640, 480, 420]) {
        await page.setViewportSize({ width: 1280, height });
        // The rail follows the size it measures, a frame or two behind it.
        await page.waitForFunction(() => { const n = document.querySelector('nav[aria-label="Tools"]'); return n.scrollHeight <= n.clientHeight; }, null, { timeout: 5_000 }).catch(() => {});
        assert.deepEqual((await names(nav)).slice(0, FIXED.length), FIXED);
        const { fits, scroll } = await inside(nav);
        const sizes = await nav.evaluate((el) => ({ rail: el.clientHeight, content: el.scrollHeight, button: el.querySelector('button').offsetHeight,
          buttons: el.querySelectorAll('button').length, chrome: getComputedStyle(el).getPropertyValue('--size-bottom-chrome') }));
        assert.ok(fits && scroll <= 0, `the rail is clipped at ${height}: ${JSON.stringify(sizes)}`);
        await nav.getByRole('button', { name: 'More', exact: true }).click();
        await settled(page.getByRole('dialog', { name: 'More', exact: true }));
        assert.ok((await inside(page.getByRole('dialog', { name: 'More', exact: true }))).fits, `More runs off a ${height} px window`);
        await page.keyboard.press('Escape');
        if (height === 640 || height === 420) await shot(page, `short-window-${height}`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    });
    await check('a script, its source and a search outlive minimizing, zen mode and a narrow window', async () => {
      await fillPanels(page);
      await panel(page, 'Bodies').getByRole('button', { name: /^Minimize/ }).click();
      await expectKept(page, 'minimizing');
      await showTool(page, 'Bodies');
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('\\');
      await nav.waitFor({ state: 'hidden' });
      await expectKept(page, 'zen mode');
      await page.keyboard.press('\\');
      await nav.waitFor();
      await page.setViewportSize({ width: 600, height: 900 });
      await page.locator('.compact-dock').waitFor();
      await expectKept(page, 'a narrow window');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('.compact-dock').waitFor({ state: 'detached' });
      await expectKept(page, 'widening it again');
      await toggleTool(page, 'Script');
      await toggleTool(page, 'Bodies');
    });
    await check('Timeline profile and Keyboard shortcuts keep the focus they take', async () => {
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
    await check('no page errors', () => assert.deepEqual(errors, []));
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
    await check('no page errors', () => assert.deepEqual(errors, []));
    await close();
  }

  console.log('Phone');
  {
    const { page, errors, close } = await open({ width: 390, height: 844 }, { hasTouch: true, isMobile: true }, 'phone');
    const nav = toolNav(page);
    await check('five labeled buttons that do not scroll', async () => {
      assert.deepEqual(await names(nav), ['Open catalog', 'Search commands', 'Tools', 'Body info', 'Bodies']);
      assert.ok(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(page, 'phone');
    });
    await check('one sheet at a time, and the last button follows the tool', async () => {
      await showTool(page, 'Events');
      await showTool(page, 'Geometry');
      assert.equal(await page.locator('[data-sheet] section.instrument:visible').count(), 1);
      await shot(page, 'phone-sheet');
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      assert.ok((await inside(sheet)).fits, 'the Tools sheet runs off the screen');
      await shot(page, 'phone-tools');
      await sheet.getByRole('button', { name: 'Close tools' }).click();
      assert.equal(await nav.getByRole('button', { name: 'Geometry', exact: true }).getAttribute('aria-pressed'), 'true');
    });
    await check('looking for a tool ends nothing: a running script, its source and a search are still there', async () => {
      await fillPanels(page);
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      await sheet.waitFor();
      await expectKept(page, 'the Tools sheet');
      await sheet.getByRole('button', { name: 'Close tools' }).click();
      await showTool(page, 'Camera');
      await expectKept(page, 'another sheet');
      await showTool(page, 'Script');
      await expectKept(page, 'coming back');
      await shot(page, 'phone-restored');
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(300);
      await expectKept(page, 'turning the phone');
      await page.setViewportSize({ width: 390, height: 844 });
    });
    await check('Escape closes the Tools sheet and leaves a pick or a probe as it was', async () => {
      await showTool(page, 'Probe point');
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'detached' });
      const { row } = await findTool(page, 'Probe point');
      assert.equal(await row.getAttribute('data-state'), 'showing', 'Escape ended the probe too');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
    });
    await check('the narrowest phone still fits', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
      assert.ok((await inside(sheet)).fits);
      assert.ok(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(page, 'phone-320');
    });
    await check('no page errors', () => assert.deepEqual(errors, []));
    await close();
  }
  console.log('Phone on its side');
  {
    const { page, errors, close } = await open({ width: 844, height: 390 }, { hasTouch: true, isMobile: true });
    const nav = toolNav(page);
    await check('every main tool is on screen, and the scene keeps most of it', async () => {
      assert.deepEqual(await names(nav), ['Open catalog', 'Search commands', 'Tools', 'Body info', 'Bodies']);
      assert.ok((await inside(nav)).fits);
      const dock = await page.locator('.compact-dock').boundingBox();
      assert.ok(dock.height <= 90, `the timeline and tools take ${dock.height} of 390 px`);
      await shot(page, 'landscape');
      await showTool(page, 'Camera');
      const sheet = await panel(page, 'Camera').boundingBox();
      assert.ok(sheet.x >= 844 / 2 - 8 && sheet.y >= 0 && sheet.y + sheet.height <= dock.y, `the sheet is at ${JSON.stringify(sheet)}`);
      await shot(page, 'landscape-sheet');
      await nav.getByRole('button', { name: 'Tools', exact: true }).click();
      assert.ok((await inside(page.getByRole('dialog', { name: 'All tools', exact: true }))).fits);
      await shot(page, 'landscape-tools');
    });
    await check('no page errors', () => assert.deepEqual(errors, []));
    await close();
  }
  report.ok = report.failed.length === 0;
  console.log(`${report.passed.length} passed, ${report.failed.length} failed. Screenshots in ${out}`);
  if (!report.ok) process.exitCode = 1;
} finally {
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
