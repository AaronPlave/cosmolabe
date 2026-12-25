/**
 * Automatic archive discovery (#463) over real encounters: the Cassini Full Mission scene, live
 * OPUS metadata and calibrated images, streamed kernels, and no pre-authored acquisitions.
 *
 *   NODE_USE_ENV_PROXY=1 npm --prefix apps/viewer run dev -- --port 5218     # the variable only behind a proxy
 *   node scripts/test-observation-auto-discovery.mjs [moons|sky|e2] [output-directory]
 *
 * - moons: 2004-07-02 21:00-22:00 UTC, Mimas, Dione and Rhea within half an hour, the day after orbit insertion.
 * - sky: 2008-10-31 17:15-17:20 UTC, close images of Enceladus that OPUS files under an intended target of Sky.
 * - e2: 2005-07-14 19:30-20:10 UTC, the second targeted Enceladus flyby, at closest approach.
 *
 * Each plays forward, then back, then seeks, then hides, keeps and turns off. CL_START, CL_MINUTES,
 * CL_RATE, CL_TARGETS (least number of bodies to see images on) and CL_CATALOG change one. A pass that
 * outran a slow machine or connection is played again at a third of the rate, twice at most. The result
 * says at which rate each pass was made, and what the faster ones missed.
 * CL_CHROMIUM names a browser. Body textures and models are in Git LFS.
 *
 * "Drawn" here is what the renderer says it drew in its last frame, never what was asked of it, and
 * pixels and depth maps are the bytes it holds. The page samples both every frame. The script turns
 * the camera to each body imaged, since discovery never does. Writes screenshots and `result.json`,
 * which also lists every exposure found with its outcome and reason, beside OPUS's own list of those
 * showing a moon.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const scenarios = {
  moons: { start: '2004-07-02T21:00:00', minutes: 60, rate: 60, targets: 3, expect: ['co-iss-n1467495142', 'co-iss-n1467495982', 'co-iss-n1467496822'] },
  sky: { start: '2008-10-31T17:15:30', minutes: 5, rate: 5, targets: 1,
    expect: ['co-iss-n1604166937', 'co-iss-n1604166970', 'co-iss-n1604167003', 'co-iss-n1604167036', 'co-iss-n1604167059'] },
  e2: { start: '2005-07-14T19:30:00', minutes: 40, rate: 60, targets: 1, expect: [] },
};
const scenario = process.argv[2] ?? 'moons';
const chosen = scenarios[scenario];
assert.ok(chosen, `Choose one of ${Object.keys(scenarios).join(', ')}`);
const out = path.resolve(process.argv[3] ?? `work/observation-auto-discovery/${scenario}`);
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission';
const start = process.env.CL_START ?? chosen.start;
const minutes = Number(process.env.CL_MINUTES ?? chosen.minutes);
const rate = Number(process.env.CL_RATE ?? chosen.rate);
const expected = process.env.CL_START ? [] : chosen.expect;
const leastTargets = Number(process.env.CL_TARGETS ?? (process.env.CL_START ? 1 : chosen.targets));
/** AUTO_LIMITS, and the layer's own limit on what is drawn. One record more while the next is being placed. */
const limits = { records: 13, images: 6, drawn: 3 };
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
// The projection layer's own status for each image, with the archive ID the scene knows it by.
await page.addInitScript(() => {
  window.autoImages = () => {
    const records = new Map(window.cosmo.listObservationProjections().map(p => [p.id, p.recordId]));
    return window.renderer.observationProjections.statuses().map(s => ({ ...s, recordId: records.get(s.id) }));
  };
});
const requests = [];
page.on('request', request => {
  const url = new URL(request.url());
  if (!/seti\.org$/.test(url.hostname)) return;
  requests.push({ url: url.href, kind: /\/data\.json/.test(url.pathname) ? 'search'
    : /\/images\//.test(url.pathname) ? 'thumbnail list' : /\/files\//.test(url.pathname) ? 'product list'
      : /\/image\//.test(url.pathname) ? 'photo link' : request.headers().range ? 'label range'
        : /\.IMG$/i.test(url.pathname) ? 'calibrated image' : 'photo' });
});
const counted = from => requests.slice(from).reduce((n, { kind }) => ({ ...n, [kind]: (n[kind] ?? 0) + 1 }), {});
const shot = name => page.screenshot({ path: path.join(out, `${name}.png`) });
const utc = et => page.evaluate(t => window.renderer.getContext().universe.spiceInstance.et2utc(t, 'ISOC', 0), et);
const time = () => page.evaluate(() => window.cosmo.getTime());
const pose = () => page.evaluate(() => {
  const { position, target } = window.cosmo.getCamera();
  return { tracked: window.cosmo.getTracked(), position, target };
});
/**
 * The camera is where it was. A jump to a moon with a shape model lands on its reference ellipsoid, and
 * follows the surface by a kilometre or so when the model arrives, many seconds later on a slow
 * machine. Discovery moving the camera would be a flight, so only a hundredth of the range is let pass.
 */
const samePose = (now, before, message) => {
  assert.equal(now.tracked, before.tracked, message);
  const apart = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  const shift = Math.max(apart(now.position, before.position), apart(now.target, before.target));
  assert.ok(shift <= 0.01 * apart(before.position, before.target), `${message}, by ${shift} scene units`);
};
const automatic = () => page.evaluate(() => window.cosmo.listObservations().filter(r => r.runtimeSource?.startsWith('auto-archive:')).length);
const seek = et => page.evaluate(t => window.cosmo.setTime({ kind: 'et', et: t }), et);
const play = on => page.evaluate(x => { if (x) window.cosmo.setTimeRate(x); window.cosmo.setPlaying(!!x); }, on);
const toggle = page.getByRole('checkbox', { name: 'Automatic discovery', exact: true });
const rows = page.getByRole('list', { name: 'Automatic observations' });
/** Searches and product checks near a stopped clock are finished, or the archive is failing. */
const settled = async () => {
  await page.waitForTimeout(1000); // it lets the clock settle first
  await page.locator('[data-auto-status="ready"]').waitFor({ timeout: 600_000 });
};

/** Sample the renderer after every frame. Everything here is read from it, none of it from discovery. */
const watch = () => page.evaluate(() => {
  const layer = window.renderer.observationProjections;
  const w = window.autoWatch = { frames: 0, drawn: {}, early: [], late: [], peak: { records: 0, images: 0, residentBytes: 0, drawn: 0, depthMaps: 0, depthBytes: 0, textureBytes: 0 } };
  const step = () => {
    w.frames++;
    const et = window.cosmo.getTime();
    const mine = window.autoImages().filter(s => s.transient);
    const drawn = mine.filter(s => s.display === 'drawn');
    const max = (key, value) => { w.peak[key] = Math.max(w.peak[key], value); };
    max('records', window.cosmo.listObservations().filter(r => r.runtimeSource?.startsWith('auto-archive:')).length);
    max('images', mine.filter(s => s.state === 'ready').length);
    max('residentBytes', layer.metrics.residentImageBytes);
    max('drawn', drawn.length);
    max('depthMaps', layer.metrics.depthTargets);
    max('depthBytes', layer.metrics.depthBytes);
    max('textureBytes', layer.metrics.textureBytes);
    for (const s of drawn) {
      const { startEt, endEt } = s.displayWindow;
      const before = w.drawn[s.recordId];
      if (!before) w.drawn[s.recordId] = { target: s.target, first: et, last: et, imageBytes: s.imageBytes, depthBytes: s.depthBytes, occlusion: s.occlusion, poseSource: s.poseSource, derivation: s.derivation };
      else before.last = et;
      // The clock may have moved on by a slow frame since this one was drawn.
      const slack = Math.abs(window.cosmo.getRate());
      if (et < startEt - slack) w.early.push([s.recordId, et - startEt]);
      if (et > endEt + slack) w.late.push([s.recordId, et - endEt]);
    }
    w.handle = requestAnimationFrame(step);
  };
  step();
});
const endWatch = async () => {
  const w = await page.evaluate(() => { cancelAnimationFrame(window.autoWatch.handle); return window.autoWatch; });
  assert.ok(w.peak.records <= limits.records && w.peak.images <= limits.images && w.peak.drawn <= limits.drawn && w.peak.depthMaps <= limits.drawn,
    `Over budget: ${JSON.stringify(w.peak)}`);
  assert.deepEqual([w.early, w.late], [[], []], 'An image was drawn outside its exposure and hold');
  delete w.handle;
  return w;
};
/** Every exposure the panel has listed, with the last thing it said about it. */
const found = {};
const note = async () => {
  for (const row of await rows.locator('li').evaluateAll(items => items.map(li => ({
    id: li.querySelector('.label')?.textContent, detail: [...li.querySelectorAll('.label')].slice(1).map(e => e.textContent.trim()),
    result: li.dataset.autoResult, image: li.dataset.autoImage,
  }))).catch(() => [])) found[row.id] = row;
};

/** The first image wanted on screen now whose body the camera is not looking at, or that has no picture yet. */
const wanted = (looking, pictured) => page.evaluate(([looking, done]) => {
  const now = window.autoImages().filter(s => s.transient && s.state === 'ready' && !['hidden', 'outside-display-window', 'draw-budget'].includes(s.display));
  const s = now.find(s => s.target !== looking) ?? now.find(s => !done.includes(s.target));
  return s && { id: s.recordId, target: s.target };
}, [looking, [...pictured]]);
const drawnNow = id => page.waitForFunction(record => window.autoImages().some(s => s.recordId === record && s.display === 'drawn'), id, { timeout: 60_000 });
/** Look at the imaged side of its body, from the direction the spacecraft saw it. */
const lookAt = id => page.evaluate(record => {
  const image = window.autoImages().find(s => s.recordId === record);
  const { observation } = window.cosmo.listObservationProjections().find(p => p.id === image.id);
  const [x, y, z] = window.renderer.getObservation(observation).groups[0].image.acquisition.positionKm;
  window.cosmo.jumpTo(image.target);
  const [radius] = window.renderer.getBodyMesh(image.target).body.radii;
  window.cosmo.gotoCoordinates(image.target, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI, Math.atan2(y, x) * 180 / Math.PI, { rangeKm: 4 * radius });
}, id);

/** Play until the mission clock has gone `minutes` past `from`, turning to each body as it is imaged, with a picture of the first. */
async function playThrough(label, from, direction, rate) {
  await play(0);
  const before = requests.length;
  await seek(from);
  const asked = Date.now();
  await settled();
  const settleSeconds = (Date.now() - asked) / 1000;
  await note();
  await watch();
  const goal = from + direction * minutes * 60;
  const pictured = new Set();
  let looking = null;
  let tracked = await page.evaluate(() => window.cosmo.getTracked());
  await play(direction * rate);
  const deadline = Date.now() + 1000 * (minutes * 60 / rate) * 6 + 300_000;
  while (direction * (await time() - goal) < 0) {
    assert.ok(Date.now() < deadline, `${label}: the clock did not reach the end`);
    await note();
    const next = await wanted(looking, pictured);
    if (next) {
      await play(0);
      const at = await time();
      assert.equal(await page.evaluate(() => window.cosmo.getTracked()), tracked, 'Discovery changed what the camera tracks');
      await lookAt(next.id);
      looking = next.target;
      await drawnNow(next.id);
      if (!pictured.has(next.target)) {
        pictured.add(next.target);
        await page.waitForTimeout(3000);
        const still = await pose();
        await shot(`${label}-${next.target.toLowerCase()}-${next.id}`);
        await page.waitForTimeout(1000);
        samePose(await pose(), still, 'Discovery moved the camera');
      }
      assert.equal(await time(), at, 'Discovery moved the clock');
      tracked = await page.evaluate(() => window.cosmo.getTracked());
      await play(direction * rate);
    }
    await page.waitForTimeout(250);
  }
  await play(0);
  await note();
  const w = await endWatch();
  return { rate, ...w, settleSeconds, requests: counted(before) };
}

/** What this pass should have drawn and did not. */
const missedBy = ({ drawn }) => {
  const bodies = new Set(Object.values(drawn).map(d => d.target)).size;
  return [...expected.filter(id => !drawn[id]), ...bodies < leastTargets ? [`${bodies} of ${leastTargets} bodies`] : []];
};
/** A pass at the scenario's rate, or slower if exposures went by before they were checked and loaded. */
async function pass(label, from, direction) {
  const outran = [];
  for (let speed = rate; ; speed /= 3) {
    const run = await playThrough(label, from, direction, speed);
    const missed = missedBy(run);
    if (!missed.length || outran.length === 2) return { ...run, ...outran.length ? { outran } : {} };
    outran.push({ rate: speed, frames: run.frames, missed: missed.map(id => found[id] ?? id) });
  }
}

/** What OPUS's surface geometry index lists in the window for each moon in the scene: what Discover would find by body. */
const indexed = (from, to) => page.evaluate(async ({ from, to }) => {
  const spice = window.renderer.getContext().universe.spiceInstance;
  const list = {};
  for (const moon of ['Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Hyperion', 'Iapetus', 'Phoebe']) {
    if (!window.renderer.getBodyMesh(moon)) continue;
    const query = new URLSearchParams({ instrument: 'Cassini ISS', observationtype: 'Image', surfacegeometrytargetname: moon,
      time1: spice.et2utc(from, 'ISOC', 3), time2: spice.et2utc(to, 'ISOC', 3), 'qtype-time': 'any', 'unit-time': 'ymdhms', cols: 'opusid,target', limit: '200' });
    const answer = await fetch(`https://opus.pds-rings.seti.org/opus/api/data.json?${query}`);
    if (!answer.ok) throw new Error(`OPUS answered ${answer.status}`);
    for (const [id, intended] of (await answer.json()).page) (list[id] ??= { intended, shows: [] }).shows.push(moon);
  }
  return list;
}, { from, to });

const result = { scenario, catalog, start, minutes, rate, commit: process.env.CL_COMMIT, at: new Date().toISOString() };
try {
  await page.goto(new URL(`?catalog=${catalog}`, base).href);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180_000 });
  await play(0);
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().length), 0, 'The scene should start with no acquisitions of its own');
  const from = await page.evaluate(t => window.renderer.getContext().universe.spiceInstance.str2et(t), start);
  const to = from + minutes * 60;
  await seek(from);
  await page.waitForTimeout(8000);
  const alerts = await page.getByRole('alert').allInnerTexts();
  assert.deepEqual(alerts, [], 'The scene reports an error before discovery is on');
  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Automatic', exact: true }).click();
  await shot('1-off');
  assert.equal(requests.length, 0, 'Nothing should be asked of the archive before discovery is on');

  // On, with the clock stopped: finite work, and neither the clock nor the camera moves.
  const camera = await pose();
  await toggle.check();
  await settled();
  await note();
  assert.equal(await time(), from, 'Turning discovery on moved the clock');
  samePose(await pose(), camera, 'Turning discovery on moved the camera');
  const paused = requests.length;
  await page.waitForTimeout(5000);
  assert.equal(requests.length, paused, 'Discovery went on asking the archive with the clock stopped');
  await shot('2-on-paused');
  result.paused = counted(0);

  result.indexed = await indexed(from, to);
  result.forward = await pass('3-forward', from, 1);
  result.reverse = await pass('4-reverse', to, -1);

  // By seeking: straight to the middle of an exposure already known, held or not, asks nothing new of the archive index.
  const [seekId, seekShot] = Object.entries(result.forward.drawn)[0] ?? [];
  assert.ok(seekId, 'No image was drawn while playing forward');
  const searches = requests.filter(r => r.kind === 'search').length;
  await page.evaluate(x => window.cosmo.setTimeRate(x), result.forward.rate);
  await seek(seekShot.first);
  await page.waitForFunction(id => window.autoImages().some(s => s.recordId === id && s.state === 'ready'), seekId, { timeout: 60_000 });
  await lookAt(seekId);
  await drawnNow(seekId);
  await note();
  assert.equal(requests.filter(r => r.kind === 'search').length, searches, 'Seeking back searched the archive again');
  await shot('5-seek');
  result.seek = { to: await utc(seekShot.first), drawn: seekId };

  // Hide, off and on, restore, keep, off.
  const row = rows.locator('li', { has: page.getByText(seekId, { exact: true }) });
  await row.getByRole('button', { name: `Hide ${seekId}`, exact: true }).click();
  await toggle.uncheck();
  assert.equal(await automatic(), 0, 'Turning discovery off left its records in the scene');
  assert.deepEqual(await page.evaluate(() => { const { depthTargets, residentImageBytes } = window.renderer.observationProjections.metrics; return [depthTargets, residentImageBytes]; }),
    [0, 0], 'Turning discovery off left its pixels or depth maps');
  await toggle.check();
  await settled();
  assert.equal(await row.count(), 0, 'A hidden exposure came back with the setting');
  await page.getByRole('button', { name: 'Restore 1 hidden', exact: true }).click();
  await drawnNow(seekId);
  await row.getByRole('button', { name: `Keep ${seekId} in scene`, exact: true }).click();
  await toggle.uncheck();
  assert.equal(await automatic(), 0, 'Turning discovery off left its records in the scene');
  await seek(to + 86_400);
  await page.waitForFunction(id => window.autoImages().some(s => s.recordId === id && s.visible && !s.transient), seekId);
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().length), 1, 'Only the kept exposure should remain');
  await seek(seekShot.first);
  await drawnNow(seekId);
  await shot('6-kept-with-discovery-off');
  result.kept = seekId;

  for (const run of [result.forward, result.reverse]) {
    run.targets = [...new Set(Object.values(run.drawn).map(d => d.target))];
    for (const d of Object.values(run.drawn)) { d.first = await utc(d.first); d.last = await utc(d.last); }
  }
  result.requests = counted(0);
  for (const [label, run] of Object.entries({ forward: result.forward, reverse: result.reverse })) {
    assert.ok(run.targets.length >= leastTargets, `${label}: expected images drawn on ${leastTargets} bodies, saw ${run.targets.join(', ') || 'none'}`);
    const missing = expected.filter(id => !run.drawn[id]);
    assert.deepEqual(missing.map(id => found[id] ?? id), [], `${label}: known images of a moon were not drawn`);
    for (const [id, d] of Object.entries(run.drawn)) assert.ok(d.imageBytes > 0 && d.depthBytes > 0, `${id} was called drawn without pixels and a depth map`);
  }
  // An intended target is never the reason. An exposure OPUS lists a moon in was checked against the geometry, or never listed near the clock.
  assert.deepEqual(Object.values(found).filter(f => f.detail.some(text => /\bSky\b.* (is|are) not in this scene/.test(text))), [], 'Rejected for its intended target');
  assert.deepEqual(Object.keys(result.indexed).filter(id => found[id]?.detail.some(text => /in view|not in this scene/.test(text))).map(id => found[id]), [],
    'Called empty, though OPUS lists a moon in it');
  assert.deepEqual(errors, []);
  result.passed = true;
} catch (error) {
  result.failure = error.message;
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await note().catch(() => {});
  Object.assign(result, { found: Object.values(found), errors });
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
}
