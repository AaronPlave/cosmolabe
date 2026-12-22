/**
 * Automatic archive discovery (#463) over a real encounter: the Cassini Full Mission scene, live
 * OPUS metadata and calibrated images, streamed kernels, and no pre-authored acquisitions.
 *
 *   NODE_USE_ENV_PROXY=1 npm --prefix apps/viewer run dev -- --port 5218     # the variable only behind a proxy
 *   node scripts/test-observation-auto-discovery.mjs [output-directory]
 *
 * Plays 2004-07-02 21:00-22:00 UTC by default, when Cassini imaged Mimas, Dione and Rhea within half
 * an hour, the day after orbit insertion: forward, then back, then by seeking. CL_START, CL_MINUTES,
 * CL_RATE, CL_TARGETS (least number of bodies to see images on) and CL_CATALOG choose another.
 * CL_CHROMIUM names a browser. Body textures and models are in Git LFS.
 *
 * "Drawn" here is what the renderer says it drew in its last frame, never what was asked of it, and
 * pixels and depth maps are the bytes it holds. The page samples both every frame. Writes
 * screenshots and `result.json`, which also lists every exposure found with its outcome and reason.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const out = path.resolve(process.argv[2] ?? 'work/observation-auto-discovery');
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
const catalog = process.env.CL_CATALOG ?? 'test-catalogs/cassini-mission';
const start = process.env.CL_START ?? '2004-07-02T21:00:00';
const minutes = Number(process.env.CL_MINUTES ?? 60);
const rate = Number(process.env.CL_RATE ?? 60);
const leastTargets = Number(process.env.CL_TARGETS ?? (process.env.CL_START ? 1 : 3));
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
  return JSON.stringify([window.cosmo.getTracked(), position.map(n => +n.toPrecision(9)), target.map(n => +n.toPrecision(9))]);
});
const automatic = () => page.evaluate(() => window.cosmo.listObservations().filter(r => r.runtimeSource?.startsWith('auto-archive:')).length);
const seek = et => page.evaluate(t => window.cosmo.setTime({ kind: 'et', et: t }), et);
const play = on => page.evaluate(x => { if (x) window.cosmo.setTimeRate(x); window.cosmo.setPlaying(!!x); }, on);
const toggle = page.getByRole('checkbox', { name: 'Automatic discovery', exact: true });
const rows = page.getByRole('list', { name: 'Automatic observations' });
/** Searches and product checks near a stopped clock are finished, or the archive is failing. */
const settled = async () => {
  await page.waitForTimeout(1000); // it lets the clock settle first
  await page.locator('[data-auto-status="ready"]').waitFor({ timeout: 180_000 });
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
const drawnSoFar = () => page.evaluate(() => window.autoWatch.drawn);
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

/**
 * Play until the mission clock has gone `minutes` past `from`. Stops at the first image on each body
 * to take its picture, turning the camera there itself, since discovery never does.
 */
async function playThrough(label, from, direction, pictures) {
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
  let still = await pose();
  await play(direction * rate);
  const deadline = Date.now() + 1000 * (minutes * 60 / rate) * 6 + 240_000;
  while (direction * (await time() - goal) < 0) {
    assert.ok(Date.now() < deadline, `${label}: the clock did not reach the end`);
    await note();
    const fresh = pictures && Object.entries(await drawnSoFar()).find(([, d]) => !pictured.has(d.target));
    if (fresh) {
      const [id, { target }] = fresh;
      pictured.add(target);
      await play(0);
      const at = await time();
      assert.equal(await pose(), still, 'Discovery moved the camera');
      await page.evaluate(name => window.cosmo.flyTo(name, { seconds: 1 }), target);
      await page.waitForFunction(record => window.autoImages().some(s => s.recordId === record && s.display === 'drawn'), id, { timeout: 30_000 });
      await page.waitForTimeout(3000);
      await shot(`${label}-${target.toLowerCase()}-${id}`);
      assert.equal(await time(), at, 'Discovery moved the clock');
      still = await pose();
      await play(direction * rate);
    }
    await page.waitForTimeout(250);
  }
  await play(0);
  await note();
  const w = await endWatch();
  return { ...w, settleSeconds, requests: counted(before) };
}

const result = { catalog, start, minutes, rate, commit: process.env.CL_COMMIT, at: new Date().toISOString() };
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
  assert.deepEqual([await time(), await pose()], [from, camera], 'Turning discovery on moved the clock or the camera');
  const paused = requests.length;
  await page.waitForTimeout(5000);
  assert.equal(requests.length, paused, 'Discovery went on asking the archive with the clock stopped');
  await shot('2-on-paused');
  result.paused = counted(0);

  result.forward = await playThrough('3-forward', from, 1, true);
  result.reverse = await playThrough('4-reverse', to, -1, true);

  // By seeking: straight to the middle of an exposure already known, held or not, asks nothing new of the archive index.
  const [seekId, seekShot] = Object.entries(result.forward.drawn)[0] ?? [];
  assert.ok(seekId, 'No image was drawn while playing forward');
  const searches = requests.filter(r => r.kind === 'search').length;
  const drawnNow = record => page.waitForFunction(id => window.autoImages().some(s => s.recordId === id && s.display === 'drawn'), record, { timeout: 60_000 });
  await page.evaluate(x => window.cosmo.setTimeRate(x), rate);
  await seek(seekShot.first);
  await page.evaluate(name => window.cosmo.flyTo(name, { seconds: 1 }), seekShot.target);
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
    for (const [id, d] of Object.entries(run.drawn)) assert.ok(d.imageBytes > 0 && d.depthBytes > 0, `${id} was called drawn without pixels and a depth map`);
  }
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
