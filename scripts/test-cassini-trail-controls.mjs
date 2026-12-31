#!/usr/bin/env node
// Run against Vite with the Cassini kernel caches populated. The optional
// third argument is an existing directory for Chromium screenshots.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';

const root = new URL(process.argv[2] ?? 'http://localhost:5173/');
const screenshots = process.argv[3];
const day = 86400;
const requested = { past: 200, future: 190, pastColor: '#ff8644', futureColor: '#43e9ff' };
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
await page.routeWebSocket('**', () => {});
page.on('pageerror', (error) => console.error(error.stack));
const shot = (name, clip) => screenshots && page.screenshot({ path: join(screenshots, name + '.png'), clip, timeout: 60_000 });
const button = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true });
const section = page.locator('[data-trajectory-section]');
const duration = (side) => section.locator(`[data-trajectory-duration=${side}]`);
const color = (side) => section.getByLabel(`${side} trajectory color`, { exact: true });
const unit = (side) => section.getByLabel(new RegExp(`^${side} trajectory duration unit$`, 'i'));
const unitSeconds = { s: 1, min: 60, h: 3600, d: day, yr: 365.25 * day };
// The Trajectory section is a collapsible section, closed by default (#349).
async function openTrail() {
  await section.waitFor({ state: 'attached', timeout: 60_000 });
  await section.evaluate((el) => { if (el instanceof HTMLDetailsElement) el.open = true; });
}
const wantedSeconds = [requested.past * day, requested.future * day];

async function showCatalog(catalog, streamed) {
  const url = new URL(root);
  url.searchParams.set('catalog', 'test-catalogs/' + catalog);
  await page.goto(url.href, { waitUntil: 'commit' });
  await page.waitForFunction((want) => window.renderer && window.cosmo &&
    !!window.kernelStreaming === want, streamed, { timeout: 180_000, polling: 100 });
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await button('Play').waitFor({ timeout: 100_000 });
}

async function editTrail({ past, future, pastColor, futureColor }, units = 'd') {
  await openTrail();
  for (const [side, value] of [['past', past], ['future', future]]) {
    await unit(side).selectOption(units);
    await duration(side).fill(String(value));
    await duration(side).press('Tab');
  }
  await color('Past').fill(pastColor);
  await color('Future').fill(futureColor);
}

async function verifyCassini(label) {
  await openTrail();
  const seconds = async (side) => Number(await duration(side).inputValue()) * unitSeconds[await unit(side).inputValue()];
  assert.deepEqual([await seconds('past'), await seconds('future')],
    wantedSeconds, label);
  assert.deepEqual([await color('Past').inputValue(), await color('Future').inputValue()], [requested.pastColor, requested.futureColor], label);
  const state = await page.evaluate(() => {
    const r = window.renderer;
    const d = r.trajectoryDurations('Cassini');
    const c = r.trajectoryColors('Cassini');
    return {
      et: r.timeController.et, durations: [d.past, d.future], colors: [c.past, c.future],
      planned: window.kernelStreaming.spkSpan(r.timeController.requestedEt),
      saturn: [r.trajectoryDurations('Saturn'), r.trajectoryColors('Saturn')],
      overview: r.trajectoryOverviewVisible('Cassini'),
      drawn: r.trajectoryDrawnExtents('Cassini'),
      lines: [...r.trajectoryLines].filter(([name]) => name.startsWith('Cassini__arc')).map(([name, line]) => ({
        name, durations: [line.durations.past, line.durations.future],
        colors: [line.trajectoryColors.past, line.trajectoryColors.future],
        runs: line.drawnPath().filter(({ count }) => count > 1).map(({ times, count, positions }) => {
          let maxStep = 0;
          for (let i = 1; i < count; i++) {
            if (times[i] < times[i - 1] || !Number.isFinite(positions[3*i])) throw new Error('Invalid drawn vertex');
            maxStep = Math.max(maxStep, times[i] - times[i - 1]);
          }
          return { start: times[0], end: times[count - 1], count, maxStep };
        }),
      })),
    };
  });
  assert.deepEqual(state.durations, wantedSeconds, label);
  assert.deepEqual(state.colors, [requested.pastColor, requested.futureColor], label);
  assert.ok(state.planned.every((span, i) => span >= wantedSeconds[i]), label);
  assert.equal(state.overview, false, label);
  assert.deepEqual(state.saturn, saturn, label);
  assert.equal(state.lines.length, 2);
  for (const line of state.lines) {
    assert.deepEqual(line.durations, state.durations, label);
    assert.deepEqual(line.colors, state.colors, label);
  }
  console.log(JSON.stringify({ label, ...state, saturn: undefined }));
  return state;
}

async function verifyInspector(name, past, future, initialUnit, convertedFuture) {
  await openTrail();
  const getSettings = () => page.evaluate((body) => window.renderer.trajectoryDurations(body), name);
  const settings = await getSettings();
  assert.deepEqual([settings.past, settings.future], [past, future].map(value => value * unitSeconds[initialUnit]));
  await unit('future').selectOption(initialUnit === 'yr' ? 'd' : 'h');
  assert.equal(await duration('future').inputValue(), String(convertedFuture));
  assert.equal(await unit('past').inputValue(), initialUnit);
  assert.deepEqual(await getSettings(), settings, 'Unit selection should only change display');
  await unit('future').selectOption(initialUnit);

  const measuredWidth = async () => section.evaluate(node => {
    const rects = (selector) => [...node.querySelectorAll(selector)].map(el => el.getBoundingClientRect());
    for (const selector of ['input[type="color"]', 'input[type="number"]', 'select']) {
      const [a, b] = rects(selector);
      if (!a || !b || Math.abs(a.left - b.left) > 1 || Math.abs(a.width - b.width) > 1 ||
        b.right > node.getBoundingClientRect().right + 1) throw new Error(`Misaligned ${selector} columns`);
    }
    const swatches = rects('input[type="color"]');
    if (swatches.some(({ width, height }) => width < 24 || Math.abs(width - height) > 1)) throw new Error('Swatches should have square hit targets');
    return node.clientWidth;
  });
  const snapshot = async (size) => {
    if (!screenshots) return;
    await section.evaluate(node => node.scrollIntoView({ block: 'nearest' }));
    const box = await section.boundingBox();
    assert.ok(box);
    await shot(`trajectory-${name.toLowerCase()}-${size}`, box);
  };
  const normal = await measuredWidth();
  await snapshot('normal');
  await page.setViewportSize({ width: 280, height: 850 });
  await page.waitForFunction((wide) => {
    const el = document.querySelector('[data-trajectory-section]');
    return el && el.clientWidth > 0 && el.clientWidth < wide;
  }, normal);
  const narrow = await measuredWidth();
  assert.ok(narrow < normal);
  await snapshot('narrow');
  console.log(`${name} inspector controls checked at ${normal}px and ${narrow}px.`);
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForFunction((wide) => document.querySelector('[data-trajectory-section]')?.clientWidth >= wide, normal);
}

const waitForClock = (et) => page.waitForFunction((target) => {
  const clock = window.renderer.timeController;
  return !clock.holding && clock.et === target && window.renderer.getBodyPoseContext().et === target;
}, et, { timeout: 90_000, polling: 100 });
const seek = async (utc) => {
  const et = await page.evaluate((date) => {
    const r = window.renderer;
    const t = r.universe.spiceInstance.str2et(date);
    r.timeController.setTime(t);
    return t;
  }, utc);
  await waitForClock(et);
  return et;
};

async function checkTimeline(size) {
  await button('Expand timeline').waitFor();
  await button('Cassini Phoebe flyby').waitFor();
  assert.equal(await button('Cassini Prime mission').count(), 0);
  assert.equal(await page.locator('.lane-region:visible').count(), 0);
  await shot(`cassini-collapsed-${size}`);
  await button('Expand timeline').click();
  await page.locator('.lane-region:visible').waitFor();
  await button('Choose Mission phases').waitFor();
  await shot(`cassini-expanded-${size}`);
  await button('Collapse timeline').click();
}

let saturn;
try {
  await showCatalog('cassini-mission', true);
  await checkTimeline('desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkTimeline('phone');
  await page.setViewportSize({ width: 1280, height: 850 });
  saturn = await page.evaluate(() => [
    window.renderer.trajectoryDurations('Saturn'), window.renderer.trajectoryColors('Saturn'),
  ]);
  await page.evaluate(() => window.cosmo.select('Cassini'));
  await button('Body info').click();
  await openTrail();
  await section.locator('[data-trajectory-overview]').uncheck();
  await editTrail(requested);
  await page.waitForFunction(() => window.renderer.trajectoryDrawnExtents('Cassini').future >= 189 * 86400,
    null, { timeout: 60_000 });
  const soi = await verifyCassini('SOI');
  assert.ok(soi.drawn.past >= 199 * day && soi.drawn.future >= 189 * day);
  assert.ok(soi.lines.flatMap(line => line.runs).filter(run => run.start >= soi.et).every(run => run.maxStep <= 3600.01));
  await shot('cassini-soi-persistent-trails');

  await seek('2004-05-29T00:00:00Z');
  const cruise = await verifyCassini('cruise before the arc seam');
  assert.ok(cruise.lines.every(line => line.runs.length > 0), 'Both arcs should draw available geometry');
  const viewpointEt = await page.evaluate(() => {
    const name = 'Saturn Orbit Insertion (2004-07-01)';
    window.cosmo.viewpoint(name);
    return window.renderer.cameraController.getViewpoint(name).epoch;
  });
  await waitForClock(viewpointEt);
  await verifyCassini('warm named viewpoint');
  for (const sign of [1, -1]) {
    const start = await page.evaluate((direction) => {
      const clock = window.renderer.timeController;
      clock.setRate(direction * 3600);
      return clock.et;
    }, sign);
    await button('Play').click();
    await page.waitForFunction(([et, direction]) => (window.renderer.timeController.et - et) * direction > 600,
      [start, sign], { timeout: 20_000 });
    await button('Pause').click();
    await waitForClock(await page.evaluate(() => window.renderer.timeController.et));
    await verifyCassini(sign > 0 ? 'forward playback' : 'reverse playback');
  }
  await page.evaluate(() => window.cosmo.deselect());
  await section.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.cosmo.select('Cassini'));
  await verifyCassini('deselect and reselect');

  // Hold real distant SPKs while the pointer moves. Scrub preview, held
  // request, and displayed ephemeris must remain independently observable.
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  let held = 0;
  const coldSpk = /200128RU_SCPSE_(05057_05097|05097_05131)/;
  await page.route(coldSpk, async (route) => {
    held++;
    await delayed;
    await route.continue().catch(() => {}); // superseded drag requests may abort
  });
  await page.evaluate(() => {
    const r = window.renderer;
    const end = r.universe.spiceInstance.str2et('2005-04-18T00:00:00Z');
    if (!window.cosmo.setTimelineWindow({ kind: 'et', et: r.timeController.et - 86400 }, { kind: 'et', et: end }) ||
      Math.abs(window.cosmo.getTimelineWindow().end - end) > 1e-3) {
      throw new Error('Could not set the distant scrub window');
    }
  });
  const track = page.locator('.scrubber-wrapper .track');
  const box = await track.boundingBox();
  const ghost = track.locator('.requested-playhead');
  const shown = await page.evaluate(() => window.renderer.timeController.et);
  const dragTo = (u) => page.mouse.move(box.x + u * box.width, box.y + 4);
  const startDrag = async () => {
    await dragTo(0.83);
    await page.mouse.down();
    for (const u of [0.86, 0.91, 0.95, 0.985]) await dragTo(u);
    assert.equal(await ghost.getAttribute('title'), 'Scrub preview');
    assert.ok(Math.abs(parseFloat(await ghost.evaluate((el) => el.style.left)) - 98.5) < 1);
    assert.equal(await page.evaluate(() => window.renderer.timeController.et), shown);
  };
  try {
    await startDrag();
    await track.evaluate((el) => el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 })));
    await page.mouse.up();
    await ghost.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.renderer.timeController.holding), false);

    await startDrag();
    await page.mouse.up();
    assert.equal(await ghost.getAttribute('title'), 'Requested time');
    await page.waitForFunction(() => window.renderer.timeController.holding);
    await shot('cassini-scrub-held');
    const latest = await page.evaluate(() => window.renderer.timeController.requestedEt);
    await verifyCassini('held distant scrub');
    const start = performance.now();
    release();
    await waitForClock(latest);
    console.log(JSON.stringify({ distantPositionAfterReleaseMs: performance.now() - start, delayedRequests: held }));
    assert.ok(held > 0);
    await ghost.waitFor({ state: 'hidden' });
    await verifyCassini('cold distant seek settled');
  } finally {
    release();
    await page.unroute(coldSpk);
  }

  const gapSpk = /200128RU_SCPSE_04036_04182/;
  await page.waitForFunction(() => window.kernelStreaming.residency.state('200128RU_SCPSE_04036_04182.bsp') === 'absent',
    null, { timeout: 60_000 });
  await page.route(gapSpk, (route) => route.fulfill({ status: 404 }));
  const gapEpoch = await seek('2004-07-22T00:00:00Z');
  await page.waitForFunction(() => window.kernelStreaming.residency.state('200128RU_SCPSE_04036_04182.bsp') === 'failed');
  await page.waitForFunction((et) => window.renderer.timeController.et === et && window.renderer.getTrajectoryLine('Cassini__arc0')
    ?.drawnPath().some(run => run.count > 1), gapEpoch, { timeout: 90_000 });
  const gap = await verifyCassini('optional SPK 404 across the cruise/tour seam');
  const seam = await page.evaluate(() => window.renderer.universe.spiceInstance.str2et('2004-06-01T00:00:00Z'));
  const lostWindow = await page.evaluate((et) => window.kernelStreaming.buffer(et - 2e7, et + 2e7)
    .find(w => w.start < et && et < w.end && w.state === 'failed'), seam);
  assert.ok(lostWindow && gap.lines[0].runs.every(run => run.end <= lostWindow.start));
  assert.ok(gap.lines[1].runs.every(run => run.start >= lostWindow.end));
  await shot('cassini-gap-retained-runs');
  await page.unroute(gapSpk);

  await button('Reset').press('Enter');
  await page.waitForFunction(() => window.renderer.trajectoryDurations('Cassini').past === 10 * 86400);
  assert.equal(await page.evaluate(() => window.renderer.trajectoryOverrideSpan()), null);
  assert.equal(await page.evaluate(() => window.renderer.trajectoryColors('Cassini').overridden), false);
  assert.equal(await duration('past').inputValue(), '10');
  assert.equal(await duration('future').inputValue(), '0');
  await editTrail({ ...requested, past: 100, future: 11 }, 'yr');
  await verifyInspector('Cassini', 100, 11, 'yr', 4017.75);
  await button('Reset').press('Enter');
  assert.equal(await page.evaluate(() => window.renderer.trajectoryDurations('Cassini').past), 10 * day);
  assert.equal(await unit('past').inputValue(), 'yr');
  assert.equal(await page.evaluate(() => window.renderer.trajectoryColors('Cassini').overridden), false);

  await showCatalog('inner-planets-keplerian', false);
  await page.evaluate(() => window.cosmo.select('Earth'));
  await button('Body info').click();
  await editTrail({ ...requested, past: 30, future: 9 });
  await button('Step forward').click();
  assert.equal(await duration('past').inputValue(), '30');
  assert.equal(await duration('future').inputValue(), '9');
  assert.equal(await color('Future').inputValue(), requested.futureColor);
  assert.ok(await page.evaluate(() => window.renderer.trajectoryDrawnExtents('Earth').future > 0));
  await verifyInspector('Earth', 30, 9, 'd', 216);
  await button('Reset').press('Enter');
  assert.equal(await page.evaluate(() => window.renderer.trajectoryDurations('Earth').overridden), false);
  console.log('Nonstreamed Earth controls, geometry and Reset passed.');
} finally {
  await browser.close();
}
