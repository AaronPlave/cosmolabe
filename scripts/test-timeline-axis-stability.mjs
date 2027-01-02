/** #344 browser regression (Dec 31, strengthened Jan 1): the timeline's plot
 * boundaries and the dock's footer never move for the wrong reason.
 *
 * On real catalogs (Cassini by default; CL_CATALOGS a comma list, e.g.
 * Cassini, OSIRIS-REx, Ingenuity and a minimal scene), collapsed and
 * expanded, at 1600, 1440, 1280 and 1024 px, through public entry points:
 *
 * - every visible plot (the ruler and every `[data-tl-plot]`: event,
 *   activity, plugin, profile and coverage lanes) shares one left edge and
 *   one width with the ruler, within half a pixel;
 * - the zoom keys really change the window (`cosmo.getTimelineWindow`) and
 *   the rate keys really change the rate (`cosmo.getRate`), and neither
 *   moves the ruler or any plot; nor does the clock running;
 * - focusing a navigable track (an activity or event lane's name) and
 *   clearing it (Escape) keeps the dock and the navigator footer the same
 *   height.
 *
 * CL_VIEWER_URL selects an already-running checkout. Prints a JSON report;
 * exits non-zero on the first failed assertion. No screenshots.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5199/';
const catalogs = (process.env.CL_CATALOGS ?? process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission').split(',').map(s => s.trim()).filter(Boolean);
const widths = [1600, 1440, 1280, 1024];
const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const report = { passed: false, checks: [], errors: [] };
const EPS = 0.5;

async function measure(page) {
  return page.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, width: r.width }; };
    const ruler = document.querySelector('[data-tl-row="transport"] [data-tl-plot]');
    const plots = [...document.querySelectorAll('[data-tl-plot]')]
      .filter(el => !el.closest('[data-tl-row="transport"]') && el.getBoundingClientRect().width > 0)
      .map(el => ({ ...box(el), kind: el.className.toString().split(' ').find(c => /plot|axis/.test(c)) ?? el.tagName }));
    const dock = document.querySelector('[role="region"][aria-label="Timeline"]');
    const footer = document.querySelector('[role="toolbar"][aria-label="Timeline navigator"]');
    return {
      ruler: ruler ? box(ruler) : null, plots,
      dockHeight: dock?.getBoundingClientRect().height ?? 0,
      footerHeight: footer ? footer.getBoundingClientRect().height : null,
    };
  });
}
const near = (a, b) => Math.abs(a - b) <= EPS;
/** The desktop navigator footer: every control on one row, nothing overflowing or clipped. */
async function footerOneRow(page, label) {
  const f = await page.evaluate(() => {
    const el = document.querySelector('[role="toolbar"][aria-label="Timeline navigator"]');
    if (!el) return null;
    const kids = [...el.children].filter(k => k.getBoundingClientRect().width > 0);
    const tops = kids.map(k => Math.round(k.getBoundingClientRect().top + k.getBoundingClientRect().height / 2));
    const cs = getComputedStyle(el);
    return { display: cs.display, wrap: cs.flexWrap, spread: Math.max(...tops) - Math.min(...tops), overflow: el.scrollWidth - el.clientWidth, n: kids.length };
  });
  assert.ok(f, `${label}: the navigator footer is shown`);
  assert.equal(f.display, 'flex', `${label}: the footer's computed display is flex (got ${f.display})`);
  assert.ok(f.spread <= 2, `${label}: the footer's ${f.n} controls share one row (vertical spread ${f.spread}px)`);
  assert.ok(f.overflow <= 0, `${label}: the footer does not overflow (by ${f.overflow}px)`);
}
function sameBox(a, b, label) {
  assert.ok(near(a.left, b.left) && near(a.width, b.width),
    `${label}: expected left ${b.left.toFixed(1)} width ${b.width.toFixed(1)}, got left ${a.left.toFixed(1)} width ${a.width.toFixed(1)}`);
}
function aligned(m, label, expanded) {
  assert.ok(m.ruler, `${label}: the ruler is drawn`);
  if (!expanded) return;
  assert.ok(m.plots.length > 0, `${label}: at least one row plot is drawn`);
  for (const p of m.plots) sameBox(p, m.ruler, `${label}: a ${p.kind} aligns with the ruler`);
}
async function stableThrough(page, label, expanded, start) {
  const w0 = await page.evaluate(() => window.cosmo.getTimelineWindow());
  // From the whole-mission window (zooming out stops there): in, in, out, out.
  for (const key of ['=', '=', '-', '-']) {
    const before = await page.evaluate(() => window.cosmo.getTimelineWindow());
    await page.keyboard.press(key);
    await page.waitForTimeout(150);
    const after = await page.evaluate(() => window.cosmo.getTimelineWindow());
    assert.ok(Math.abs((after.end - after.start) - (before.end - before.start)) > 1e-6, `${label}: zoom key ${key} changed the window's span`);
    const m = await measure(page);
    aligned(m, `${label}, after zoom key ${key}`, expanded);
    sameBox(m.ruler, start.ruler, `${label}, ruler after zoom key ${key}`);
  }
  await page.evaluate(w => window.cosmo.setTimelineWindow({ kind: 'et', et: w.start }, { kind: 'et', et: w.end }), w0);
  report.checks.push(`${label}: zoom keys change the window, never the plot bounds`);
  // Up twice, back down twice: every step changes the rate.
  for (const key of ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown']) {
    const r0 = await page.evaluate(() => window.cosmo.getRate());
    await page.keyboard.press(key);
    await page.waitForTimeout(100);
    const r1 = await page.evaluate(() => window.cosmo.getRate());
    assert.notEqual(r1, r0, `${label}: rate key ${key} changed the rate`);
    sameBox((await measure(page)).ruler, start.ruler, `${label}, ruler after rate key ${key}`);
  }
  report.checks.push(`${label}: rate keys change the rate, never the plot bounds`);
  await page.evaluate(() => window.cosmo.setPlaying(true));
  const t0 = await page.evaluate(() => window.cosmo.getTime());
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(250);
    sameBox((await measure(page)).ruler, start.ruler, `${label}, ruler while the clock runs`);
  }
  assert.notEqual(await page.evaluate(() => window.cosmo.getTime()), t0, `${label}: the clock ran`);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  report.checks.push(`${label}: the clock running never moves the plot bounds`);
}

try {
  for (const catalog of catalogs) {
    for (const width of widths) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const tag = `${catalog.split('/').pop()} ${width} px`;
      page.on('pageerror', e => report.errors.push(`${tag}: ${e.message}`));
      await page.goto(new URL(`?catalog=${catalog}&test=1`, base).href, { waitUntil: 'domcontentloaded', timeout: 180000 });
      await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180000 });
      await page.evaluate(() => window.cosmo.setPlaying(false));
      await page.mouse.move(width / 2, 880);

      // Collapsed.
      const collapsed = await measure(page);
      aligned(collapsed, `${tag}, collapsed`, false);
      await stableThrough(page, `${tag}, collapsed`, false, collapsed);

      // Expanded.
      // Slow software rendering (Ingenuity) can take well over 30 s to act on a click.
      await page.click('button[aria-label="Expand timeline"]', { timeout: 180000 });
      await page.waitForSelector('[data-tl-plot]:not([data-tl-row="transport"] *)', { timeout: 60000 });
      await page.waitForTimeout(300);
      const expanded = await measure(page);
      aligned(expanded, `${tag}, expanded`, true);
      report.checks.push(`${tag}, expanded: ${expanded.plots.length} plots (${[...new Set(expanded.plots.map(p => p.kind))].join(', ')}) align with the ruler`);
      await stableThrough(page, `${tag}, expanded`, true, expanded);

      // Focus a navigable track and clear it: the footer and the dock keep their height.
      const name = await page.$('.activity-lane .tl-label-main, [data-tl-row^="event:"] .tl-label-main');
      if (expanded.footerHeight != null) await footerOneRow(page, `${tag}, empty footer`);
      if (expanded.footerHeight != null && name) {
        await name.click();
        await page.waitForTimeout(200);
        await footerOneRow(page, `${tag}, focused footer`);
        // A selected record: step to the next one, and check that one is selected.
        const next = await page.$('[role="toolbar"][aria-label="Timeline navigator"] [aria-label^="Next "]:not([disabled])');
        assert.ok(next, `${tag}: the focused navigator offers Next`);
        await next.click();
        await page.waitForFunction(() => {
          const rec = document.querySelector('[role="toolbar"][aria-label="Timeline navigator"] .nav-record');
          return !!rec && !/^Choose /.test(rec.getAttribute('aria-label') ?? '');
        }, null, { timeout: 30000 });
        await footerOneRow(page, `${tag}, footer with a record selected`);
        const selected = await measure(page);
        assert.ok(near(selected.footerHeight, expanded.footerHeight), `${tag}: the footer stays ${expanded.footerHeight}px with a record selected (got ${selected.footerHeight})`);
        await page.waitForTimeout(200);
        const focused = await measure(page);
        assert.ok(focused.footerHeight != null && near(focused.footerHeight, expanded.footerHeight), `${tag}: the footer stays ${expanded.footerHeight}px with a track focused (got ${focused.footerHeight})`);
        assert.ok(near(focused.dockHeight, expanded.dockHeight), `${tag}: the dock stays ${expanded.dockHeight}px with a track focused (got ${focused.dockHeight})`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
        const cleared = await measure(page);
        await footerOneRow(page, `${tag}, cleared footer`);
        assert.ok(cleared.footerHeight != null && near(cleared.footerHeight, expanded.footerHeight), `${tag}: the footer stays after clearing focus (got ${cleared.footerHeight})`);
        assert.ok(near(cleared.dockHeight, expanded.dockHeight), `${tag}: the dock stays after clearing focus (got ${cleared.dockHeight})`);
        report.checks.push(`${tag}: footer and dock height steady through focus and clear`);
      } else {
        report.checks.push(`${tag}: no navigable track, so no footer to check (${expanded.footerHeight == null ? 'none shown' : 'no lane name found'})`);
      }
      await page.close();
    }
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
}
