/**
 * Automatic archive discovery's list and timeline (#463) in the real missions, with live archives:
 * thumbnails that hold still while the clock is stopped, exposures on the timeline before they are
 * prepared, and jumps to their times.
 *
 *   NODE_USE_ENV_PROXY=1 npm --prefix apps/viewer run dev -- --port 5218     # the variable only behind a proxy
 *   node scripts/test-observation-auto-list.mjs [lro|cassini] [output-directory]
 *
 * - lro: LROC at the Moon, whose thumbnails each need a request of their own. NAC and WAC.
 * - cassini: Cassini ISS at Iapetus, 2007-09-10, whose search brings its thumbnails.
 *
 * CL_START and CL_LATER change the two times looked at, and CL_CHROMIUM names a browser. Every check is
 * made and listed in `result.json` before any failure is reported, so an older commit shows what it did.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const scenarios = {
  lro: { catalog: 'test-catalogs/lro-mission', start: '2025-01-15T00:00:00', later: '2025-01-15T09:00:00', rate: 60, archive: /rsl\.wustl\.edu$/, kinds: [/^nac\./i, /^wac\./i] },
  cassini: { catalog: 'test-catalogs/cassini-mission', start: '2007-09-10T14:08:00', later: '2008-10-31T17:15:30', rate: 30, archive: /seti\.org$/, kinds: [/^co-iss-/i] },
};
const scenario = process.argv[2] ?? 'lro';
const chosen = scenarios[scenario];
assert.ok(chosen, `Choose one of ${Object.keys(scenarios).join(', ')}`);
const out = path.resolve(process.argv[3] ?? `work/observation-auto-discovery/list-${scenario}`);
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const requests = [];
page.on('request', request => { if (chosen.archive.test(new URL(request.url()).hostname)) requests.push(request.url()); });
const checks = [];
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); };
const shot = name => page.screenshot({ path: path.join(out, `${name}.png`) });
const et = text => page.evaluate(t => window.renderer.getContext().universe.spiceInstance.str2et(t), text);
const time = () => page.evaluate(() => window.cosmo.getTime());
const seek = to => page.evaluate(t => window.cosmo.setTime({ kind: 'et', et: t }), to);
const list = page.getByRole('list', { name: 'Automatic observations' });
const lane = page.locator('[data-tl-row="plugin:automatic-observations"]');

/** Every thumbnail in view has its picture, or a reason not to, for `ms`. The rest load only once scrolled to. */
async function pictured(ms) {
  await page.evaluate(() => { window.autoStill = undefined; });
  const loading = (ms) => {
    const list = document.querySelector('[aria-label="Automatic observations"]');
    const view = list?.getBoundingClientRect();
    const rows = [...list?.querySelectorAll('[data-thumbnail="loading"]') ?? []].filter(thumb => {
      const { top, bottom } = thumb.getBoundingClientRect();
      return bottom > view.top && top < view.bottom;
    }).map(thumb => thumb.closest('li').dataset.autoId);
    if (ms === undefined) return rows;
    window.autoStill = rows.length ? undefined : window.autoStill ?? performance.now();
    return !rows.length && performance.now() - window.autoStill >= ms;
  };
  await page.waitForFunction(loading, ms, { timeout: 120_000, polling: 250 })
    .catch(async () => check('Thumbnails settle', false, { stillLoadingInView: await page.evaluate(loading) }));
}
/** Nothing is being searched or checked, and the thumbnails in view are done. */
async function settled() {
  await page.waitForTimeout(1000);
  await page.locator('[data-auto-status="ready"]').waitFor({ timeout: 600_000 });
  await pictured(3000);
}
/** Bring every row into view once, since a thumbnail is asked for only when its row is. */
async function visit() {
  const rows = await list.locator('li').count();
  for (let i = 0; i < rows; i += 4) { await list.locator('li').nth(i).scrollIntoViewIfNeeded().catch(() => {}); await page.waitForTimeout(400); await pictured(0); }
  await settled();
  await list.evaluate(ul => { ul.scrollTop = 0; });
}
const thumbnails = () => list.locator('li').evaluateAll(items => items.map(li => ({
  id: li.querySelector('.label')?.textContent, status: li.querySelector('[data-thumbnail]')?.dataset.thumbnail, src: li.querySelector('img')?.currentSrc })));

/** Every change to the list for `seconds` with nothing touched: rows, images, and what each thumbnail says. */
async function stillFor(seconds) {
  await list.evaluate(ul => {
    const seen = window.autoStillness = { rowsAdded: 0, rowsRemoved: 0, imagesAdded: 0, imagesRemoved: 0, statusChanges: 0, sourceChanges: 0, loads: 0 };
    const count = (nodes, selector) => [...nodes].reduce((n, node) => n + (node.nodeType === 1 ? Number(node.matches(selector)) + node.querySelectorAll(selector).length : 0), 0);
    seen.observer = new MutationObserver(changes => {
      for (const c of changes) {
        if (c.type === 'childList') {
          seen.rowsAdded += count(c.addedNodes, 'li'); seen.rowsRemoved += count(c.removedNodes, 'li');
          seen.imagesAdded += count(c.addedNodes, 'img'); seen.imagesRemoved += count(c.removedNodes, 'img');
        } else if (c.attributeName === 'src') seen.sourceChanges++;
        else seen.statusChanges++;
      }
    });
    seen.observer.observe(ul, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-thumbnail', 'src'] });
    seen.load = () => { seen.loads++; };
    ul.addEventListener('load', seen.load, true);
  });
  await page.waitForTimeout(seconds * 1000);
  return list.evaluate(ul => {
    const { observer, load, ...seen } = window.autoStillness;
    observer.disconnect(); ul.removeEventListener('load', load, true);
    return seen;
  });
}

/** The timeline's marks by name, and the box of their row. */
const marks = () => lane.evaluate(row => {
  const { top, height } = row.getBoundingClientRect();
  return { names: [...row.querySelectorAll('[data-tl-event-mark]')].map(m => m.getAttribute('aria-label')), top, height, readout: row.querySelector('.tl-readout')?.textContent.trim() };
}).catch(() => null);

const result = { scenario, commit: process.env.CL_COMMIT, at: new Date().toISOString() };
try {
  await page.goto(new URL(`?catalog=${chosen.catalog}`, base).href);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180_000 });
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const start = await et(process.env.CL_START ?? chosen.start);
  const later = await et(process.env.CL_LATER ?? chosen.later);
  await seek(start);
  await page.evaluate(([from, to]) => window.cosmo.setTimelineWindow({ kind: 'et', et: from }, { kind: 'et', et: to }), [start - 3600, start + 3 * 3600]);
  await page.waitForTimeout(5000);
  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Automatic', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Automatic discovery', exact: true }).check();
  const expand = page.getByTitle('Expand the observation timeline');
  await expand.click({ timeout: 5000 }).catch(() => {});

  // On the timeline with the first search, before a product check can have finished.
  await page.locator('[data-auto-phase]').first().waitFor({ timeout: 120_000 });
  const first = await marks();
  check('Exposures are on the timeline as soon as they are listed', first?.names.length > 0, first);
  await settled();
  await visit();
  const before = await thumbnails();
  result.listed = before.length;
  check('Thumbnails load', before.some(t => t.status === 'ready' && t.src), before.map(t => t.status));
  for (const kind of chosen.kinds) {
    check(`Thumbnails of ${kind.source} products load`, before.some(t => kind.test(t.id) && t.status === 'ready'), before.filter(t => kind.test(t.id)).length);
  }
  await shot('1-paused');

  // Stopped for 12 seconds: the same rows and images, and no requests.
  const asked = requests.length;
  result.paused = await stillFor(12);
  check('Nothing in the list changes while the clock is stopped', Object.values(result.paused).every(n => n === 0), result.paused);
  check('Nothing is asked of the archive while the clock is stopped', requests.length === asked, requests.slice(asked));
  check('The rows and their pictures are the same', JSON.stringify(await thumbnails()) === JSON.stringify(before));
  await shot('2-paused-12-s-later');

  // A jump from the list to one that has not been prepared, then from the timeline to another.
  const camera = () => page.evaluate(() => window.cosmo.getTracked());
  const tracked = await camera();
  const row = list.locator('li:is([data-auto-result="pending"], [data-auto-result="photo"])[data-auto-phase="upcoming"]').last();
  if (await row.count()) {
    const id = await row.locator('.label').first().textContent();
    const button = list.getByRole('button', { name: new RegExp(`^Jump to ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} at `) });
    const label = await button.getAttribute('aria-label').catch(() => null);
    if (label) {
      const to = await et(label.split(' at ')[1].replace(' UTC', ''));
      await button.click();
      check('A jump from the list goes to the time it names', Math.abs(await time() - to) < 0.002, { id, label, off: await time() - to });
      check('It leaves the camera on what it was tracking', await camera() === tracked);
      const seen = await list.locator('li', { has: page.getByText(id, { exact: true }) }).evaluate(li => {
        const box = li.getBoundingClientRect(), view = li.parentElement.getBoundingClientRect();
        return { focused: li.classList.contains('focused'), inView: box.top >= view.top - 1 && box.bottom <= view.bottom + 1 };
      });
      check('Its row is marked and in view', seen.focused && seen.inView, seen);
      check('Its mark is the selected one', await lane.locator('[data-tl-event-mark][aria-pressed="true"]').count() === 1);
      const readout = await lane.locator('.tl-readout').evaluate(rail => {
        const text = rail.querySelector('span');
        return { text: text.textContent, cut: rail.getBoundingClientRect().left - text.getBoundingClientRect().left };
      });
      check('The timeline names it from its start', readout.cut <= 1 && (readout.text === id || / in window$/.test(readout.text)), readout);
      await shot('3-jumped');
    } else check('An exposure that is not prepared has a jump', false, id);
  } else check('An exposure that is not prepared is listed', false);
  await seek(start);
  await settled();
  const other = lane.locator('[data-tl-event-mark]').last();
  if (await other.count()) {
    await other.focus();
    await page.keyboard.press('Enter');
    check('A mark on the timeline seeks to its exposure', await time() > start && await time() <= start + 3 * 3600, await time() - start);
  } else check('The timeline has a mark to seek to', false);

  // Through playback: every mark once shown stays, and the row keeps its place and height.
  await seek(start);
  await settled();
  const known = await marks();
  const changes = { lost: [], moved: 0, most: known?.names.length ?? 0, samples: 0 };
  await page.evaluate(x => { window.cosmo.setTimeRate(x); window.cosmo.setPlaying(true); }, chosen.rate);
  for (const until = Date.now() + 25_000; Date.now() < until; changes.samples++) {
    const now = await marks();
    if (!known || !now) { changes.lost.push('the whole track'); break; }
    changes.lost.push(...known.names.filter(name => !now.names.includes(name) && !changes.lost.includes(name)));
    if (now.top !== known.top || now.height !== known.height) changes.moved++;
    changes.most = Math.max(changes.most, now.names.length);
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => window.cosmo.setPlaying(false));
  result.played = { known: known?.names.length, readout: known?.readout, ...changes };
  check('Known exposures stay on the timeline through playback', known && !changes.lost.length && !changes.moved, result.played);
  await shot('4-played');

  // Somewhere else: other products, with their own pictures.
  await seek(later);
  await settled();
  const after = await thumbnails();
  const old = new Set(before.map(t => t.id));
  const fresh = after.filter(t => !old.has(t.id));
  check('After a seek, new products load their own thumbnails', fresh.some(t => t.status === 'ready' && !before.some(b => b.src === t.src)), fresh.map(t => t.status));
  await shot('5-later');
  check('No page errors', !errors.length, errors);
  assert.deepEqual(checks.filter(c => !c.ok).map(c => c.name), []);
  result.passed = true;
} catch (error) {
  result.failure = error.message;
  await shot('failure').catch(() => {});
  throw error;
} finally {
  Object.assign(result, { checks, requests: requests.length, errors });
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
}
