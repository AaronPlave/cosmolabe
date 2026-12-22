#!/usr/bin/env node
/**
 * The streamed Europa Clipper catalog in a real browser (#410), against CSPICE
 * here with every kernel loaded at once: what starts the scene, seeks both ways
 * and far apart, playback over a change of trajectory file, a download that is
 * slow, abandoned or missing, pointing gaps, searches outside what is loaded,
 * and leaving for another catalog in the middle of a download.
 *
 *   npm run build && node scripts/build-europa-clipper-streaming.mjs build
 *   npm run dev -w apps/viewer            # DEV_DATA_MODE=local for unpublished kernels
 *   node scripts/build-europa-clipper-attitude.mjs turns
 *   node scripts/test-streamed-clipper.mjs [--url http://localhost:5173] [--screenshots DIR]
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createHeritageSpice } from '@cosmolabe/frames';
import { PATHS } from './build-europa-clipper-mission.mjs';
import { arrayAngle } from './lib/clipper-attitude.mjs';
import { readStack, STREAMING } from './build-europa-clipper-streaming.mjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const { values } = parseArgs({ options: { url: { type: 'string', default: process.env.CL_VIEWER_URL ?? 'http://localhost:5173' }, screenshots: { type: 'string' } } });
const DAY = 86400, WAIT = { timeout: 120_000, polling: 50 };
const { stack, span } = await readStack();
// The same SPICE layer as the scene's, so equal means equal to the last bit.
const eager = await createHeritageSpice();
for (const k of stack) {
  const bytes = readFileSync(resolve(dirname(PATHS.catalog), k.url));
  await eager.furnish({ type: 'buffer', filename: k.name, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
}
const manifest = JSON.parse(readFileSync(STREAMING.manifest, 'utf8'));
const catalog = JSON.parse(readFileSync(PATHS.catalog, 'utf8'));
const report = JSON.parse(readFileSync(PATHS.report, 'utf8'));
const flybys = catalog.activities.filter(a => a.kind === 'flyby');
const flyby = name => flybys.find(a => a.name.includes(name)).start;
const et = utc => eager.str2et(utc.replace('Z', ''));

const browser = await chromium.launch(viewerBrowserOptions());
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [], kernels = [];
page.on('pageerror', e => errors.push(String(e)));
const nameOf = url => decodeURIComponent(new URL(url).pathname.split('/').at(-1)).replace(/\.gz$/, '');
const known = new Set(manifest.kernels.map(k => k.name));
page.on('request', r => { if (known.has(nameOf(r.url()))) kernels.push({ name: nameOf(r.url()), at: Date.now() }); });
const aborted = [];
page.on('requestfailed', r => { if (known.has(nameOf(r.url()))) aborted.push(nameOf(r.url())); });
const passed = [];
const step = async (name, run) => { const detail = await run(); passed.push(name); console.log(`ok  ${name}${detail ? `: ${detail}` : ''}`); };
const shot = name => values.screenshots && page.screenshot({ path: join(values.screenshots, `${name}.png`) });

const QUERY = ['-159', '399', '599', '502'], FRAMES = ['EUROPAM_SPACECRAFT', 'EUROPAM_SA+X', 'EUROPAM_SA-X', 'EUROPAM_CG_E_POLE_NADIR'];
const ask = (spice, t) => ({
  states: QUERY.map(id => [...spice.spkezr(id, t, 'J2000', 'NONE', '10').state]),
  frames: FRAMES.map(f => { try { return [...spice.pxform(f, 'J2000', t)]; } catch { return null; } }),
});
/** Move the clock and wait until the scene is there with everything it needs. Returns milliseconds. */
async function seek(t) {
  const from = performance.now();
  await page.evaluate(target => { window.cosmo.setPlaying(false); window.renderer.timeController.setTime(target); }, t);
  await arrive(t);
  return performance.now() - from;
}
const arrive = t => page.waitForFunction(target => {
  const clock = window.renderer.timeController;
  return !clock.holding && clock.et === target && window.kernelStreaming.residency.readiness(target).status === 'ready';
}, t, WAIT);
/** Look at the spacecraft from a direction fixed in its own frame, `meters` away, so that only what turns against it moves in the picture. */
async function lookFromSpacecraftFrame(direction, meters) {
  await page.evaluate(() => window.cosmo.gotoObject('Europa Clipper'));
  await page.waitForTimeout(500);
  await page.evaluate(({ direction, meters }) => {
    const r = window.renderer, m = r.universe.spiceInstance.pxform('EUROPAM_SPACECRAFT', 'ECLIPJ2000', r.timeController.et);
    const world = v => [0, 3, 6].map(k => m[k] * v[0] + m[k + 1] * v[1] + m[k + 2] * v[2]), far = meters / 1000 * r.scaleFactor / Math.hypot(...direction);
    r.camera.up.set(...world([0, 0, 1]));
    r.camera.position.set(...world(direction).map(v => v * far));
    r.cameraController.controls.target.set(0, 0, 0);
    r.camera.lookAt(0, 0, 0);
  }, { direction, meters });
  await page.waitForTimeout(1000);
}
async function same(t) {
  // The scene's own instance, at the clock, as Node's answer with everything loaded.
  const got = await page.evaluate(`(() => { const QUERY = ${JSON.stringify(QUERY)}, FRAMES = ${JSON.stringify(FRAMES)}; return (${ask})(window.renderer.universe.spiceInstance, ${t}); })()`);
  assert.deepEqual(got, JSON.parse(JSON.stringify(ask(eager, t))), `the scene differs from the full stack at ET ${t}`);
}

try {
  await step('opens at the first Europa flyby with a fraction of the kernels', async () => {
    await page.goto(`${values.url}/?catalog=test-catalogs/europa-clipper`, { waitUntil: 'commit' });
    await page.waitForFunction(() => window.renderer && window.cosmo && window.kernelStreaming, null, WAIT);
    await arrive(await page.evaluate(() => { window.cosmo.setPlaying(false); return window.renderer.timeController.requestedEt; }));
    const bytes = new Map(manifest.kernels.map(k => [k.name, k.bytes]));
    const first = new Set(kernels.map(k => k.name)), total = list => list.reduce((n, k) => n + bytes.get(k), 0);
    assert.ok(total([...first]) < 0.5 * total([...bytes.keys()]), 'more than half of the kernels were fetched to start');
    await same(await page.evaluate(() => window.renderer.timeController.et));
    await page.evaluate(() => window.renderer.waitForInitialAssets());
    await shot('europa');
    return `${(total([...first]) / 1e6).toFixed(1)} of ${(total([...bytes.keys()]) / 1e6).toFixed(1)} MB`;
  });

  await step('seeks forward, backward and far apart to the full stack’s answers', async () => {
    const places = [span[0] + 5, flyby('Mars'), et('2025-09-20T00:00:00'), flyby('Earth'), et('2027-04-17T00:00:00'), et('2030-03-01T00:00:01'), flyby('E01'), flyby('E30'), span[1] - 5];
    const order = [...places, ...[...places].reverse(), ...places.map((_, i) => places[(i * 4) % places.length])];
    const ms = [];
    for (const t of order) { ms.push(await seek(t)); await same(t); }
    ms.sort((a, b) => a - b);
    return `${order.length} seeks, median ${Math.round(ms[ms.length >> 1])} ms, slowest ${Math.round(ms.at(-1))} ms`;
  });

  await step('plays over changes of trajectory file, forward and backward', async () => {
    const seams = report.handoffs.map(h => et(h.at)).filter((_, i, all) => i === 1 || i === all.length - 1 || i === all.length >> 1);
    for (const seam of seams) for (const direction of [1, -1]) {
      await seek(seam - direction * 0.5 * DAY);
      const seen = await page.evaluate(async ({ seam, direction }) => {
        const clock = window.renderer.timeController, times = [];
        const stop = clock.onTimeChange(t => times.push(t));
        clock.setRate(direction * 43200); // half a day a second
        clock.play();
        const limit = performance.now() + 60_000;
        while (direction * (clock.et - seam) < 43200 && performance.now() < limit) await new Promise(done => setTimeout(done, 50));
        clock.pause();
        clock.setRate(1);
        stop();
        return { end: clock.et, ordered: times.every((t, i) => !i || direction * (t - times[i - 1]) >= 0), frames: times.length };
      }, { seam, direction });
      assert.ok(direction * (seen.end - seam) >= 43200, 'playback did not cross the handoff');
      assert.ok(seen.ordered && seen.frames > 5);
      await arrive(await page.evaluate(() => { const c = window.renderer.timeController; c.setTime(c.et); return c.et; }));
      await same(await page.evaluate(() => window.renderer.timeController.et));
    }
    return `${seams.length} handoffs`;
  });

  // The piece that holds one epoch, and nothing near the others.
  const holding = t => manifest.kernels.filter(k => k.residency === 'temporal' && k.coverage.some(([a, b]) => a <= t && t <= b)).map(k => k.name);
  const far = flyby('E40'), farther = flyby('E15');
  await step('waits for a slow download without moving, and drops it for a newer seek', async () => {
    await seek(flyby('Mars'));
    let release;
    const held = new Promise(done => { release = done; }), slow = new Set(holding(far));
    const matches = url => slow.has(nameOf(url.href));
    await page.evaluate(() => window.kernelStreaming.residency.current); // the plan is live
    await page.route(matches, async route => { await held; await route.continue().catch(() => {}); });
    const before = await page.evaluate(() => window.renderer.timeController.et);
    await page.evaluate(t => window.renderer.timeController.setTime(t), far);
    await page.waitForFunction(() => window.renderer.timeController.holding, null, WAIT);
    assert.equal(await page.evaluate(() => window.renderer.timeController.et), before, 'the clock moved without its kernels');
    await page.locator('[data-kernel-streaming]').waitFor({ timeout: 10_000 });
    await same(before);
    await seek(farther);
    await same(farther);
    release();
    await page.unroute(matches);
    assert.ok(aborted.some(n => slow.has(n)), 'the abandoned download was not cancelled');
    await seek(far);
    await same(far);
  });

  await step('says so when a kernel is missing, and recovers', async () => {
    await seek(flyby('Mars'));
    const target = flyby('E50'), missing = new Set(holding(target)), matches = url => missing.has(nameOf(url.href));
    await page.route(matches, route => route.fulfill({ status: 404, body: 'missing' }));
    await page.evaluate(t => window.renderer.timeController.setTime(t), target);
    await page.waitForFunction(t => window.kernelStreaming.residency.readiness(t).status === 'failed', target, WAIT);
    await page.locator('[data-kernel-streaming]').getByRole('button').waitFor({ timeout: 10_000 });
    assert.equal(await page.evaluate(() => window.renderer.timeController.et), flyby('Mars'));
    await page.unroute(matches);
    await page.locator('[data-kernel-streaming]').getByRole('button').click();
    await arrive(target);
    await same(target);
  });

  await step('shows real pointing, a gap and the illustrative attitude as what they are', async () => {
    const windows = manifest.kernels.find(k => k.name === 'clipper-attitude-flown.bc').ck.find(c => c.id === -159000).windows;
    const gap = windows.slice(1).map(([a], i) => [windows[i][1], a]).sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))[0];
    const read = () => page.evaluate(() => { const r = window.renderer; return r.universe.stateAvailability('Europa Clipper', r.timeController.et).attitude?.available; });
    await seek((windows.at(-1)[0] + windows.at(-1)[1]) / 2);
    assert.equal(await read(), true);
    await seek((gap[0] + gap[1]) / 2);
    assert.equal(await read(), false);
    await seek(flyby('E01'));
    assert.equal(await read(), true);
    await shot('illustrative');
  });

  await step('opens on the mission, not on the years its planets cover', async () => {
    // The label's own figure, and the range the timeline draws.
    const years = await page.evaluate(() => { const e = window.renderer.universe.getTimelineExtent(); return { source: e.source, years: (e.end - e.start) / 86400 / 365.25 }; });
    assert.equal(years.source, 'mission');
    assert.ok(years.years > 9.8 && years.years < 10, `the mission is ${years.years} years long`);
    assert.match(await page.locator('body').innerText(), /9\.9 yr/);
  });

  await step('turns each array, and its radar antennas, as NAIF’s pointing says', async () => {
    const { flown, planned } = JSON.parse(readFileSync(PATHS.articulationReport, 'utf8')), seen = [];
    for (const kind of [flown, planned]) for (const side of ['+', '-']) {
      const [turn] = kind[`array ${side}X`].largestTurns;
      for (const [when, moment] of [[turn.start, 'before'], [turn.end, 'after']]) {
        const t = et(when);
        await seek(t);
        // The drawn model against CSPICE: the array's own axes, and an antenna mounted on it, in the spacecraft's frame.
        const got = await page.evaluate(side => {
          const r = window.renderer, u = r.universe, now = r.timeController.et, s = u.spiceInstance;
          const at = name => u.absolutePositionOf(name, now), bus = at('Europa Clipper'), m = s.pxform('ECLIPJ2000', 'EUROPAM_SPACECRAFT', now);
          const inBus = name => { const d = at(name).map((v, i) => (v - bus[i]) * 1000); return [0, 3, 6].map(k => m[k] * d[0] + m[k + 1] * d[1] + m[k + 2] * d[2]); };
          return { antenna: inBus(`REASON HF ${side}X`), attitude: u.stateAvailability(`Europa Clipper ${side}X solar array`, now).attitude };
        }, side);
        assert.equal(got.attitude.available, true);
        assert.equal(got.attitude.fallbackFrame, undefined, 'the array is in its rest pose');
        const { angle } = arrayAngle(eager, side, t), a = angle * Math.PI / 180, x = side === '+' ? 8.84 : -8.84, y = -2.1, z = 0.02;
        // The base frame is the spacecraft's turned +90 degrees about X.
        const base = [x, y * Math.cos(a) - z * Math.sin(a), y * Math.sin(a) + z * Math.cos(a)], want = [base[0], -base[2], base[1] + 1.76];
        want.forEach((v, i) => assert.ok(Math.abs(got.antenna[i] - v) < 0.02, `the ${side}X antenna is ${got.antenna} and should be ${want} at ${when}`));
        await page.evaluate(() => window.renderer.waitForInitialAssets());
        await lookFromSpacecraftFrame([0.45, -0.6, 0.55], 42);
        await shot(`array${side}X-${kind === flown ? 'flown' : 'planned'}-${moment}`);
      }
      seen.push(`${side}X ${(turn.toDegrees - turn.fromDegrees).toFixed(0)}°`);
    }
    return seen.join(', ');
  });

  await step('keeps the instrument cones near the spacecraft', async () => {
    const pointed = manifest.kernels.find(k => k.name === 'clipper-attitude-flown.bc').ck.find(c => c.id === -159000).windows.at(-1);
    await seek((pointed[0] + pointed[1]) / 2);
    const drawn = await page.evaluate(async () => {
      const r = window.renderer, eye = r.camera.position;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return [...r.sensorFrustums.values()].filter(s => s.visible).map(s => ({ name: s.body.name, km: s.drawnLengthKm, eyeKm: eye.distanceTo(s.position) / r.scaleFactor, sees: s.clipSummary.maxRangeKm }));
    });
    const names = drawn.map(d => d.name);
    for (const name of ['EIS WAC', 'E-THEMIS', 'UVS airglow port', 'UVS solar port']) assert.ok(names.includes(name), `${name} is not drawn: ${names}`);
    for (const name of ['SUDA', 'PIMS ram cup', 'EIS NAC', 'MISE']) assert.ok(!names.includes(name), `${name} is drawn`);
    for (const d of drawn) assert.ok(d.km <= d.eyeKm * 0.6 && d.sees >= 1000, JSON.stringify(d));
    return names.join(', ');
  });

  await step('searches and finds flybys that playback has not loaded', async () => {
    await seek(flyby('Mars'));
    const target = flyby('E20');
    const found = await page.evaluate(async t => {
      window.cosmo.upsertEventQuery({ id: 'e20', label: 'E20', enabled: true, visible: false, query: { id: 'e20', kind: 'closest-approach', bodies: { observer: 'Europa Clipper', target: 'Europa' }, window: { start: t - 86400, end: t + 86400 }, step: 600, abcorr: 'NONE' } });
      const { status } = await window.cosmo.runEventQuery('e20', { timeoutMs: 90_000 });
      return { status, events: window.cosmo.getEventResultPage('e20').items.map(({ event }) => event.et) };
    }, target);
    assert.equal(found.status, 'complete');
    assert.ok(found.events.some(t => Math.abs(t - target) < 0.1), `no approach within 0.1 s of E20: ${found.events}`);
    assert.equal(await page.evaluate(() => window.renderer.timeController.et), flyby('Mars'), 'a search moved the clock');
  });

  await step('leaves for another catalog in the middle of a download', async () => {
    const slow = new Set(holding(far)), matches = url => slow.has(nameOf(url.href));
    let release;
    const held = new Promise(done => { release = done; });
    await page.route(matches, async route => { await held; await route.continue().catch(() => {}); });
    await seek(flyby('Mars'));
    await page.evaluate(t => window.renderer.timeController.setTime(t), far);
    const old = await page.evaluateHandle(() => window.renderer);
    await page.getByRole('button', { name: 'Open catalog', exact: true }).click();
    await page.locator('.catalog-list .row').filter({ hasText: 'Solar System' }).first().click();
    await page.waitForFunction(previous => window.renderer && window.renderer !== previous, old, WAIT);
    release();
    await page.waitForTimeout(2000);
    assert.equal(await page.locator('[data-kernel-streaming]').count(), 0, 'the status badge stayed');
  });

  assert.deepEqual(errors, [], 'the page reported errors');
  console.log(`${passed.length} checks passed, no page errors`);
} catch (error) {
  console.error(await page.locator('[data-kernel-streaming]').innerText({ timeout: 1000 }).catch(() => ''), errors);
  await shot('failure');
  throw error;
} finally {
  await browser.close();
}
