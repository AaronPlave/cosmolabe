/**
 * Automatic archive discovery (#463) over a real encounter: the Cassini Full Mission scene, live
 * OPUS metadata and calibrated images, and no pre-authored acquisitions.
 *
 *   npm --prefix apps/viewer run dev -- --port 5218
 *   node scripts/test-observation-auto-discovery.mjs [output-directory]
 *
 * Plays 2004-07-02 21:00-22:00 UTC by default, when Cassini imaged Mimas, Dione and Rhea within half
 * an hour, the day after orbit insertion. CL_START, CL_MINUTES, CL_RATE and CL_CATALOG choose another. Writes
 * screenshots and `result.json`: archive requests by kind, bytes, what was drawn and when, and the
 * most records, images and depth maps held at once.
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
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const requests = [];
page.on('request', request => {
  const url = new URL(request.url());
  if (!/seti\.org$/.test(url.hostname)) return;
  requests.push({ at: Date.now(), url: url.href, kind: /\/data\.json/.test(url.pathname) ? 'search'
    : /\/images\//.test(url.pathname) ? 'thumbnail list' : /\/files\//.test(url.pathname) ? 'product list'
      : /\/image\//.test(url.pathname) ? 'photo link' : request.headers().range ? 'label range'
        : /\.IMG$/i.test(url.pathname) ? 'calibrated image' : 'photo' });
});
const shot = name => page.screenshot({ path: path.join(out, `${name}.png`) });
const pose = () => page.evaluate(() => {
  const { position, target } = window.cosmo.getCamera();
  return JSON.stringify([window.cosmo.getTracked(), position.map(n => +n.toPrecision(9)), target.map(n => +n.toPrecision(9))]);
});
const metrics = () => page.locator('[data-auto-metrics]').getAttribute('data-auto-metrics').then(JSON.parse);
const automatic = () => page.evaluate(() => window.cosmo.listObservations().filter(r => r.runtimeSource?.startsWith('auto-archive:')).length);
const seek = utc => page.evaluate(t => {
  const et = window.renderer.getContext().universe.spiceInstance.str2et(t);
  window.cosmo.setTime({ kind: 'et', et });
}, utc);

try {
  await page.goto(new URL(`?catalog=${catalog}`, base).href);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180_000 });
  await page.evaluate(() => window.cosmo.setPlaying(false));
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().length), 0, 'The scene should start with no acquisitions of its own');
  await seek(start);
  await page.waitForTimeout(8000);
  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Automatic', exact: true }).click();
  await shot('1-off');
  assert.equal(requests.length, 0, 'Nothing should be asked of the archive before discovery is on');

  await page.getByRole('checkbox', { name: 'Find exposures during playback', exact: true }).check();
  await page.locator('[data-auto-status="ready"]').waitFor({ timeout: 90_000 });
  await shot('2-on-paused');

  // Look at whatever is being imaged, so the drawn images are in the pictures. Discovery never moves the camera itself.
  const drawn = new Map();
  const peak = { placed: 0, images: 0, drawn: 0, depthMaps: 0, textureBytes: 0 };
  await page.evaluate(x => { window.cosmo.setTimeRate(x); window.cosmo.setPlaying(true); }, rate);
  const until = Date.now() + minutes * 60_000 / rate;
  const shots = new Set();
  while (Date.now() < until) {
    const frame = await page.evaluate(() => ({
      et: window.cosmo.getTime(), metrics: window.renderer.observationProjections.metrics,
      drawn: window.cosmo.listObservationProjections().filter(p => p.visible && ['drawn', 'outside-view', 'no-target-body', 'occlusion-pending'].includes(p.display))
        .map(p => ({ id: p.recordId, target: p.target, display: p.display })),
    }));
    const now = await metrics();
    for (const key of ['placed', 'images', 'drawn']) peak[key] = Math.max(peak[key], now[key]);
    peak.depthMaps = Math.max(peak.depthMaps, frame.metrics.depthTargets);
    peak.textureBytes = Math.max(peak.textureBytes, frame.metrics.textureBytes + frame.metrics.depthBytes);
    for (const p of frame.drawn) if (!drawn.has(p.id)) drawn.set(p.id, { ...p, et: frame.et });
    const fresh = frame.drawn.find(p => !shots.has(p.target));
    if (fresh) {
      shots.add(fresh.target);
      // Paused, so the picture is of one instant with its image still held.
      await page.evaluate(() => window.cosmo.setPlaying(false));
      await page.evaluate(name => window.cosmo.flyTo(name, { seconds: 1 }), fresh.target);
      await page.waitForTimeout(6000);
      await shot(`3-${fresh.target.toLowerCase()}-${fresh.id}`);
      const before = await pose();
      await page.waitForTimeout(1500);
      assert.equal(await pose(), before, 'Discovery moved the camera');
      await page.evaluate(() => window.cosmo.setPlaying(true));
    }
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const atEnd = requests.length;
  await shot('4-end-of-playback');

  // Back to the start: known metadata and checks are reused.
  const known = requests.filter(r => r.kind === 'search').length;
  await seek(start);
  await page.waitForTimeout(8000);
  assert.equal(requests.filter(r => r.kind === 'search').length, known, 'Seeking back searched the archive again');
  await page.getByRole('checkbox', { name: 'Find exposures during playback', exact: true }).uncheck();
  assert.equal(await automatic(), 0, 'Turning discovery off left its records in the scene');
  await shot('5-off-again');

  const count = {};
  for (const { kind } of requests) count[kind] = (count[kind] ?? 0) + 1;
  const result = { catalog, start, minutes, rate, requests: count, requestsDuringPlayback: atEnd, targets: [...new Set([...drawn.values()].map(d => d.target))], drawn: [...drawn.values()], peak, errors };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  assert.ok(peak.placed <= 13 && peak.images <= 6 && peak.drawn <= 3, `Over budget: ${JSON.stringify(peak)}`);
  assert.ok(drawn.size > 0, 'No exposure was shown');
  if (!process.env.CL_START) assert.ok(result.targets.length > 1, `Expected several targets, saw ${result.targets}`);
  assert.deepEqual(errors, []);
} catch (error) {
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser.close();
}
