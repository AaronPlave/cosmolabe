/**
 * What automatic archive discovery (#463) costs the frame: the same encounter, camera and rate played
 * with it off, then on, in a full-mission scene with live archive data.
 *
 *   NODE_USE_ENV_PROXY=1 npm --prefix apps/viewer run dev -- --port 5218     # the variable only behind a proxy
 *   node scripts/profile-observation-auto-discovery.mjs [cassini|lro] [output-directory]
 *
 * - cassini: Iapetus on 2007-09-10 from 14:08 to 14:18 UTC at 30x, tracking Cassini.
 * - lro: the Moon on 2025-01-15 from 00:00 to 00:20 UTC at 60x, tracking LRO, with four hours on the open timeline.
 *
 * CL_START, CL_MINUTES, CL_RATE and CL_TRACK change that, and CL_CHROMIUM names a browser. Everything is
 * measured from outside the app, so an older commit can be measured with the same script for comparison.
 *
 * For each pass: the time between frames, main-thread tasks over 50 ms, how late a 50 ms timer and a
 * mouse move are answered, and time in the CPU profile by function. Time spent waiting for the archive
 * is listed apart, by kind of request, since a wait does not hold up a frame. The `on` pass starts with
 * nothing known, so it includes every stage of preparation. Writes `profile.json` and two CPU profiles,
 * which Chrome's Performance panel opens.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const scenarios = {
  cassini: { catalog: 'test-catalogs/cassini-mission', start: '2007-09-10T14:08:00', minutes: 10, rate: 30, track: 'Cassini', archive: /seti\.org$/, timeline: false },
  lro: { catalog: 'test-catalogs/lro-mission', start: '2025-01-15T00:00:00', minutes: 20, rate: 60, track: 'LRO', archive: /rsl\.wustl\.edu$/, timeline: true },
};
const scenario = process.argv[2] ?? 'cassini';
const chosen = scenarios[scenario];
assert.ok(chosen, `Choose one of ${Object.keys(scenarios).join(', ')}`);
const out = path.resolve(process.argv[3] ?? `work/observation-auto-discovery/profile-${scenario}`);
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
const start = process.env.CL_START ?? chosen.start;
const minutes = Number(process.env.CL_MINUTES ?? chosen.minutes);
const rate = Number(process.env.CL_RATE ?? chosen.rate);
const track = process.env.CL_TRACK ?? chosen.track;
await mkdir(out, { recursive: true });

const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const cdp = await page.context().newCDPSession(page);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const waits = [];
page.on('requestfinished', request => {
  const url = new URL(request.url());
  if (!chosen.archive.test(url.hostname)) return;
  const { responseEnd } = request.timing();
  if (scenario === 'lro') { waits.push({ kind: `query ${url.searchParams.get('query') ?? 'other'}`, ms: responseEnd }); return; }
  waits.push({ kind: /\.IMG$/i.test(url.pathname) ? request.headers().range ? 'label range' : 'calibrated image'
    : /\/files\//.test(url.pathname) ? 'product list' : /\/image/.test(url.pathname) ? 'photo link' : /data\.json/.test(url.pathname) ? 'search' : 'photo', ms: responseEnd });
});
const quantile = (sorted, q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
const spread = values => {
  const s = [...values].sort((a, b) => a - b);
  const at = q => { const v = quantile(s, q); return v === null ? null : +v.toFixed(1); };
  return { count: s.length, median: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
};

/** Self time by function, from the sampling profiler, largest first. */
function byFunction({ nodes, samples, timeDeltas }) {
  const node = new Map(nodes.map(n => [n.id, n]));
  const self = new Map();
  samples.forEach((id, i) => {
    const { functionName, url } = node.get(id).callFrame;
    if (['(idle)', '(program)', '(root)'].includes(functionName)) return;
    const name = `${functionName || '(anonymous)'} ${url.replace(/[?].*/, '').split('/').slice(-2).join('/')}`.trim();
    self.set(name, (self.get(name) ?? 0) + timeDeltas[i] / 1000);
  });
  return [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, ms]) => ({ name, ms: Math.round(ms) }));
}

async function measure(label, from) {
  await page.evaluate(({ from }) => { window.cosmo.setPlaying(false); window.cosmo.setTime({ kind: 'et', et: from }); }, { from });
  await page.waitForTimeout(3000);
  await page.evaluate(() => {
    const m = window.autoProfile = { frames: [], tasks: [], timers: [], moves: [], churn: 0, programs: [], drawn: [] };
    m.observer = new PerformanceObserver(list => { for (const e of list.getEntries()) m.tasks.push([Math.round(e.startTime), Math.round(e.duration)]); });
    m.observer.observe({ entryTypes: ['longtask'] });
    m.input = new PerformanceObserver(list => { for (const e of list.getEntries()) if (e.name === 'pointermove') m.moves.push(e.duration); });
    m.input.observe({ type: 'event', durationThreshold: 16 });
    m.off = window.renderer.events.on('observations:changed', () => { m.churn++; });
    let last = performance.now(), due = last + 50;
    const frame = now => {
      m.frames.push(now - last);
      last = now;
      const programs = window.renderer.renderer?.info?.programs?.length;
      if (programs !== undefined && programs !== m.programs.at(-1)) m.programs.push(programs);
      for (const s of window.renderer.observationProjections.statuses()) if (s.display === 'drawn' && !m.drawn.includes(s.id)) m.drawn.push(s.id);
      m.raf = requestAnimationFrame(frame);
    };
    m.raf = requestAnimationFrame(frame);
    const timer = () => { const now = performance.now(); m.timers.push(now - due); due = now + 50; m.timer = setTimeout(timer, 50); };
    m.timer = setTimeout(timer, 50);
  });
  const asked = waits.length;
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  await cdp.send('Profiler.start');
  await page.evaluate(x => { window.cosmo.setTimeRate(x); window.cosmo.setPlaying(true); }, rate);
  const deadline = Date.now() + 1000 * minutes * 60 / rate * 4 + 60_000;
  const footprints = new Set();
  for (let i = 0; ; i++) {
    const now = await page.evaluate(() => ({ et: window.cosmo.getTime(), footprints: [...document.querySelectorAll('[aria-label="Automatic observations"] > li')]
      .filter(li => li.textContent.includes('Footprint visible')).map(li => li.querySelector('.label')?.textContent) }));
    for (const id of now.footprints) footprints.add(id);
    if (now.et >= from + minutes * 60) break;
    assert.ok(Date.now() < deadline, 'The clock did not reach the end');
    // Over the scene, without a button: input the page has to answer, and nothing that turns the camera.
    await page.mouse.move(700 + 40 * (i % 2), 300);
    await page.waitForTimeout(100);
  }
  const { profile } = await cdp.send('Profiler.stop');
  const m = await page.evaluate(() => {
    const { observer, input, off, raf, timer, ...rest } = window.autoProfile;
    window.cosmo.setPlaying(false);
    cancelAnimationFrame(raf); clearTimeout(timer); observer.disconnect(); input.disconnect(); off?.();
    return rest;
  });
  await page.screenshot({ path: path.join(out, `${label}.png`) });
  await writeFile(path.join(out, `${label}.cpuprofile`), JSON.stringify(profile));
  const over = ms => m.frames.filter(f => f > ms).length;
  const archive = {};
  for (const { kind, ms } of waits.slice(asked)) (archive[kind] ??= []).push(ms);
  return {
    seconds: +(m.frames.reduce((a, b) => a + b, 0) / 1000).toFixed(1),
    frameMs: spread(m.frames), framesOver: { 50: over(50), 100: over(100), 250: over(250) },
    longTasks: { count: m.tasks.length, totalMs: m.tasks.reduce((n, [, ms]) => n + ms, 0), longest: m.tasks.map(([, ms]) => ms).sort((a, b) => b - a).slice(0, 10) },
    timerLateMs: spread(m.timers), slowPointerMovesMs: spread(m.moves),
    recordChanges: m.churn, shaderPrograms: m.programs, imagesDrawn: m.drawn.length, footprintsDrawn: [...footprints],
    archiveWaitMs: Object.fromEntries(Object.entries(archive).map(([kind, list]) => [kind, spread(list)])),
    cpu: byFunction(profile),
  };
}

const result = { scenario, commit: process.env.CL_COMMIT, start, minutes, rate, track, at: new Date().toISOString() };
try {
  await page.goto(new URL(`?catalog=${chosen.catalog}`, base).href);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180_000 });
  await page.evaluate(name => { window.cosmo.setPlaying(false); window.cosmo.track(name); }, track);
  const from = await page.evaluate(t => window.renderer.getContext().universe.spiceInstance.str2et(t), start);
  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Automatic', exact: true }).click();
  if (chosen.timeline) {
    await page.evaluate(et => window.cosmo.setTimelineWindow({ kind: 'et', et: et - 3600 }, { kind: 'et', et: et + 3 * 3600 }), from);
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
  }
  // Once unmeasured, so that the kernels, textures and shaders of the scene itself are there for both.
  await measure('warm-up', from);
  result.off = await measure('off', from);
  await page.getByRole('checkbox', { name: 'Automatic discovery', exact: true }).check();
  result.on = await measure('on', from);
  assert.deepEqual(errors, []);
} catch (error) {
  result.failure = error.message;
  throw error;
} finally {
  result.errors = errors;
  await writeFile(path.join(out, 'profile.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
}
