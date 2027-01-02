/**
 * Camera height and clearance stability in the Selected Body inspector (#349),
 * checked in the real viewer:
 *
 *   npm --prefix apps/viewer run dev -- --port 5188
 *   node scripts/test-inspector-camera-stability.mjs [VIEWER_URL] [OUT_DIR]
 *
 * - With the clock paused, the camera orbits, cranes and zooms continuously
 *   near Nightingale on Bennu (a shape model) and over lunar terrain beside
 *   Polaris-A. Through every motion the camera-height row stays, keeps its
 *   datum (never the reference figure in the terrain's or shape's place), the
 *   panel keeps its height, and the status does not cycle; once the camera
 *   stops the reading settles, and the settled value is compared with the
 *   rendered surface straight below the camera.
 * - A shape query that takes four seconds: the row keeps the nearby reading,
 *   marked delayed, and settles when the answer lands.
 * - Moving spacecraft in playback (LRO in orbit, Polaris-A flying): the
 *   clearance row keeps one presentation through ordinary sampling.
 * - Narrow panels with long labels (Cassini, OSIRIS-REx at 390 px): no lead
 *   label wraps, and no row's label runs into its value.
 *
 * Exits non-zero with the list of failures; writes the samples to OUT_DIR.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.argv[2] ?? process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5188/';
const out = process.argv[3] ?? process.env.CL_OUTPUT ?? '/tmp/inspector-evidence';
await mkdir(out, { recursive: true });

const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
const failures = [];
const report = { viewer: base, segments: [], settled: [], layout: [], errors: [] };
const check = (ok, message) => { if (!ok) failures.push(message); return ok; };
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);

async function open(catalog, viewport) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.setDefaultTimeout(180_000);
  page.on('pageerror', (e) => { const line = `${catalog}: ${e.message}`; if (!report.errors.includes(line)) report.errors.push(line); });
  await page.goto(`${base}?catalog=test-catalogs/${catalog.replace(/\.json$/, '')}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.cosmo && window.renderer));
  await page.evaluate(async () => { await window.renderer.waitForInitialAssets?.(); window.cosmo.setPlaying(false); });
  return page;
}

async function show(page, body, when) {
  await page.evaluate(({ body, when }) => {
    window.cosmo.setPlaying(false);
    window.cosmo.setTime(when);
    window.cosmo.select(body);
    window.cosmo.jumpTo?.(body);
  }, { body, when });
  const info = page.locator('button[aria-label="Body info"]');
  if (await info.count() && await info.first().getAttribute('aria-pressed') !== 'true') await info.first().click();
  await page.waitForSelector('[data-inspector] [data-readout]');
  await page.waitForTimeout(1500);
}

/** The camera-height and clearance rows, and the panel's height, as shown now. */
const read = (page) => page.evaluate(() => {
  const root = document.querySelector('section.instrument:has([data-inspector])');
  const text = (el) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const row = (id) => {
    const r = root?.querySelector(`[data-readout="${id}"]`);
    if (!r) return null;
    const value = text(r.querySelector('[data-readout-value]'));
    return { value: value && value !== '—' ? value : null, status: r.getAttribute('data-status'), reading: r.getAttribute('data-reading'),
      qualifier: text(r.querySelector('.readout-qualifier, .primary-qualifier')) };
  };
  return { camera: row('camera-height'), clearance: row('clearance'), panelHeight: Math.round(root?.getBoundingClientRect().height ?? 0) };
});

/** Start `motion` (a timed camera move or playback), and read the panel every ~100 ms until it ends. */
async function sample(page, name, motion, seconds) {
  await page.evaluate(motion);
  const samples = [];
  const until = Date.now() + seconds * 1000 + 300;
  while (Date.now() < until) {
    samples.push({ t: Date.now(), ...(await read(page)) });
    await page.waitForTimeout(100);
  }
  report.segments.push({ name, samples });
  return samples;
}

/** The changes of status between consecutive samples of one row. */
const statusChanges = (rows) => rows.slice(1).filter((r, i) => (r?.status ?? 'missing') !== (rows[i]?.status ?? 'missing')).length;

/**
 * Checks for a camera move with the clock paused: the row is present in
 * every sample; once it has a value it keeps it, but for at most one sample
 * (a camera close to the surface can outrun a reading's reach while a query
 * is in flight; the row then says it is querying, for a moment); its
 * qualifier always names the datum (with "delayed" at most); the panel
 * height holds; the status changes at most twice.
 */
function checkCameraSegment(name, samples, datum) {
  const rows = samples.map((s) => s.camera);
  check(rows.every(Boolean), `${name}: camera-height row missing in ${rows.filter((r) => !r).length} of ${rows.length} samples`);
  const first = rows.findIndex((r) => r?.value != null);
  const dropped = first < 0 ? rows.length : rows.slice(first).filter((r) => r?.value == null).length;
  check(dropped <= 1, `${name}: camera height lost its value in ${dropped} samples after the first reading`);
  const datums = new Set(rows.filter((r) => r?.value != null).map((r) => r.qualifier?.replace(/ · delayed$/, '')));
  check(datums.size <= 1 && (datums.size === 0 || datums.has(datum)), `${name}: camera height datum changed: ${[...datums].join(' | ')}`);
  check(!rows.some((r) => r?.qualifier?.includes('reference figure')), `${name}: camera height fell back to the reference figure`);
  const heights = samples.map((s) => s.panelHeight);
  check(Math.max(...heights) - Math.min(...heights) <= 1, `${name}: panel height moved between ${Math.min(...heights)} and ${Math.max(...heights)} px`);
  const changes = statusChanges(rows);
  check(changes <= (dropped ? 3 : 2), `${name}: camera height status changed ${changes} times`);
  say(`${name}: ${rows.length} samples, first value at ${first}, ${dropped} dropped, datums ${[...datums].join(' | ') || 'none'}, ${changes} status changes, panel ${Math.min(...heights)}–${Math.max(...heights)} px`);
}

/**
 * Wait for the camera height to settle: a reading taken where the camera is
 * (not the latest one nearby), with the same value five reads running. Then
 * compare it with the rendered surface straight below the camera.
 */
async function settle(page, name, bodyName) {
  let last = null, same = 0, reading = null;
  for (let i = 0; i < 100 && same < 5; i++) {
    await page.waitForTimeout(300);
    reading = (await read(page)).camera;
    same = reading?.status === 'ok' && reading.reading === 'current' && reading.value != null && reading.value === last ? same + 1 : 0;
    last = reading?.value ?? null;
  }
  if (!check(same >= 5, `${name}: camera height did not settle (last ${JSON.stringify(reading)})`)) return;
  const rendered = await page.evaluate((bodyName) => {
    const r = window.renderer, bm = r.getBodyMesh(bodyName), cam = r.camera;
    const q = cam.quaternion.clone();
    cam.lookAt(bm.position); cam.updateMatrixWorld(true);
    const hit = r.pickSurface(0, 0);
    cam.quaternion.copy(q); cam.updateMatrixWorld(true);
    return hit ? { body: hit.bodyName, rangeKm: hit.cameraDistanceKm, renderedOffsetKm: hit.physical?.renderedOffsetKm ?? null } : null;
  }, bodyName);
  const shownKm = parseKm(reading.value);
  const entry = { name, shown: reading.value, shownKm, rendered };
  report.settled.push(entry);
  say(`${name}: settled at ${reading.value} (${reading.qualifier}); rendered surface straight below ${rendered ? `${(rendered.rangeKm * 1000).toFixed(1)} m` : 'not hit'}`);
  // A camera resting on the rendered surface (a move stopped there) has no
  // rendered surface below it; the fine product may then read a few
  // decimetres either side of zero. Anything else needs a surface below.
  if (!rendered && Math.abs(shownKm) <= 0.001) { say(`${name}: the camera rests on the rendered surface`); return; }
  if (!check(rendered && rendered.body === bodyName, `${name}: no rendered ${bodyName} surface straight below the camera`)) return;
  // The rendered surface is a level of detail of the same product; they agree
  // within a few metres or a fifth of the height, and never by sign.
  const gap = Math.abs(shownKm - rendered.rangeKm);
  check(gap <= Math.max(0.005, 0.2 * Math.abs(rendered.rangeKm)), `${name}: settled camera height ${reading.value} differs from the rendered surface below (${(rendered.rangeKm * 1000).toFixed(1)} m) by ${(gap * 1000).toFixed(1)} m`);
  if (rendered.rangeKm > 0.005) check(shownKm > 0, `${name}: camera height ${reading.value} is negative with the rendered surface ${(rendered.rangeKm * 1000).toFixed(1)} m below`);
}

function parseKm(text) {
  const m = /^([−-]?[\d,.]+)\s*(mm|m|km|K km|M km)$/.exec(text?.replace('\u2212', '-') ?? '');
  if (!m) return NaN;
  const v = Number(m[1].replace(/,/g, '').replace('−', '-'));
  return m[2] === 'mm' ? v / 1e6 : m[2] === 'm' ? v / 1000 : m[2] === 'K km' ? v * 1000 : m[2] === 'M km' ? v * 1e6 : v;
}

/** Orbit, crane, zoom out and in, each continuous and with the clock paused. */
async function cameraMoves(page, name, datum, bodyName, scaleKm) {
  // Moves at a pace a person would use close to a surface: tens of metres over
  // several seconds. (In software rendering a frame takes about half a second,
  // so one read-and-query cycle is about a second.)
  checkCameraSegment(`${name} orbit`, await sample(page, `${name} orbit`, () => window.cosmo.circleCenter('right', 45, { seconds: 8 }), 8), datum);
  await settle(page, `${name} after orbit`, bodyName);
  checkCameraSegment(`${name} crane`, await sample(page, `${name} crane`, new Function(`window.cosmo.crane(${scaleKm / 2}, { seconds: 6 })`), 6), datum);
  await settle(page, `${name} after crane`, bodyName);
  checkCameraSegment(`${name} zoom out`, await sample(page, `${name} zoom out`, new Function(`window.cosmo.dolly(${scaleKm}, { seconds: 6 })`), 6), datum);
  await settle(page, `${name} after zoom out`, bodyName);
  // In by less than out, so the camera stays clear of the surface.
  checkCameraSegment(`${name} zoom in`, await sample(page, `${name} zoom in`, new Function(`window.cosmo.dolly(${-0.7 * scaleKm}, { seconds: 6 })`), 6), datum);
  await settle(page, `${name} after zoom`, bodyName);
}

/** Bring the camera within `km` of `name`, along its current line of sight. */
const approach = (page, name, km) => page.evaluate(({ name, km }) => {
  const r = window.renderer, bm = r.getBodyMesh(name);
  const d = r.camera.position.distanceTo(bm.position) / r.scaleFactor;
  window.cosmo.dolly(km - d);
}, { name, km }).then(() => page.waitForTimeout(1500));

const groups = [];
async function run(name, fn) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = failures.length, segments = report.segments.length;
    try { await fn(); groups.push(name); return; } catch (e) {
      failures.splice(before); report.segments.splice(segments);
      for (const context of browser.contexts()) await context.close().catch(() => {});
      report.errors.push(`${name} (try ${attempt}): ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
      say(`${name} try ${attempt} failed: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    }
  }
  failures.push(`${name}: could not be run`);
}

// Nightingale on Bennu: the shape model, the camera about 150 m from the site.
await run('nightingale', async () => {
  const page = await open('osiris-rex.json', { width: 1440, height: 1000 });
  await show(page, 'Nightingale', { kind: 'text', text: '2020-10-20T21:49:49Z' });
  await approach(page, 'Nightingale', 0.15);
  await settle(page, 'nightingale start', 'Bennu');
  await cameraMoves(page, 'nightingale', 'above shape model', 'Bennu', 0.04);
  // A shape query that takes four seconds, after a swing of 2° about the site
  // (a few metres, within the reading's reach): the nearby reading is kept,
  // marked delayed, and the row settles when the answer lands.
  const cameraAt = () => page.evaluate(() => { const p = window.renderer.camera.position; return [p.x, p.y, p.z]; });
  const scale = await page.evaluate(() => window.renderer.scaleFactor);
  const before = await cameraAt();
  await page.evaluate(() => {
    const bm = window.renderer.getBodyMesh('Bennu');
    const original = bm.requestDskRadialSurface.bind(bm);
    bm.requestDskRadialSurface = (d, s, signal) => new Promise((done) => setTimeout(done, 4000)).then(() => original(d, s, signal));
  });
  const slow = await sample(page, 'nightingale slow query', () => window.cosmo.circleCenter('right', 2, { seconds: 0.5 }), 9);
  const after = await cameraAt();
  const movedM = Math.hypot(after[0] - before[0], after[1] - before[1], after[2] - before[2]) / scale * 1000;
  check(movedM > 0.5, `nightingale slow query: the camera did not move (${movedM.toFixed(2)} m)`);
  const rows = slow.map((s) => s.camera);
  check(rows.every(Boolean), `nightingale slow query: camera-height row missing in ${rows.filter((r) => !r).length} samples`);
  check(rows.every((r) => r?.value != null), `nightingale slow query: camera height lost its value in ${rows.filter((r) => r?.value == null).length} samples`);
  check(rows.some((r) => r?.qualifier?.endsWith('delayed') && r.status === 'approximate'), 'nightingale slow query: a 4 s query was never shown as delayed');
  await settle(page, 'nightingale after slow query', 'Bennu');
  say(`nightingale slow query: camera moved ${movedM.toFixed(1)} m; ${rows.filter((r) => r?.qualifier?.endsWith('delayed')).length} of ${rows.length} samples delayed`);
  await page.close();
});

// Lunar terrain beside Polaris-A, the camera about 500 m away.
await run('moon terrain', async () => {
  const page = await open('moonfall-shackleton.json', { width: 1440, height: 1000 });
  await show(page, 'Polaris-A', { kind: 'text', text: '2028-12-15T10:04:00Z' });
  await approach(page, 'Polaris-A', 0.5);
  await settle(page, 'moon start', 'Moon');
  await cameraMoves(page, 'moon', 'above terrain', 'Moon', 0.3);
  // Polaris-A flying, at 1x: the clearance row keeps one presentation.
  const flight = await sample(page, 'polaris-a playback', () => { window.cosmo.setTimeRate(1); window.cosmo.setPlaying(true); }, 6);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  checkClearance('polaris-a playback', flight);
  await page.close();
});

// LRO in orbit at 1x: the clearance row keeps one presentation.
await run('lro playback', async () => {
  const page = await open('lro-moon.json', { width: 1440, height: 1000 });
  await show(page, 'LRO', { kind: 'text', text: '2025-01-15T12:00:00Z' });
  const samples = await sample(page, 'lro playback', () => { window.cosmo.setTimeRate(1); window.cosmo.setPlaying(true); }, 6);
  await page.evaluate(() => window.cosmo.setPlaying(false));
  checkClearance('lro playback', samples);
  await page.close();
});

function checkClearance(name, samples) {
  const rows = samples.map((s) => s.clearance);
  check(rows.every(Boolean), `${name}: clearance row missing in ${rows.filter((r) => !r).length} samples`);
  const first = rows.findIndex((r) => r?.value != null);
  const shown = rows.slice(Math.max(0, first));
  // One status and no delay through ordinary sampling. The ± is the surface
  // model's own error where sampled, so it may change where the data does
  // (a finer grid arriving), but it must not flicker.
  const kinds = new Set(shown.map((r) => `${r?.status}|${r?.qualifier?.replace(/±[^·]*/, '±').trim()}`));
  check(first >= 0 && kinds.size === 1, `${name}: clearance presentation changed during ordinary sampling: ${[...kinds].join(' , ')}`);
  check(!shown.some((r) => r?.qualifier?.includes('delayed')), `${name}: clearance marked delayed during ordinary playback`);
  const boundChanges = statusChanges(shown.map((r) => ({ status: r?.qualifier })));
  check(boundChanges <= 2, `${name}: clearance ± changed ${boundChanges} times`);
  const heights = samples.map((s) => s.panelHeight);
  check(Math.max(...heights) - Math.min(...heights) <= 1, `${name}: panel height moved between ${Math.min(...heights)} and ${Math.max(...heights)} px`);
  say(`${name}: ${rows.length} samples, presentations ${[...kinds].join(' , ')}, panel ${Math.min(...heights)}–${Math.max(...heights)} px`);
}

// Narrow panels with long labels: no lead label wraps, no label runs into its value.
await run('narrow labels', async () => {
  for (const [catalog, body, when] of [
    ['cassini-soi.json', 'Cassini', '2004-07-01T02:48:00Z'],
    ['osiris-rex.json', 'OSIRIS-REx', '2020-10-20T21:49:49Z'],
    ['osiris-rex.json', 'Kingfisher', '2020-10-20T21:49:49Z'],
  ]) {
    const page = await open(catalog, { width: 390, height: 844 });
    await show(page, body, { kind: 'text', text: when });
    await page.evaluate(() => { for (const d of document.querySelectorAll('[data-inspector-details]')) d.open = true; });
    await page.waitForTimeout(300);
    const problems = await page.evaluate(() => {
      const root = document.querySelector('section.instrument:has([data-inspector])');
      const found = [];
      for (const label of root.querySelectorAll('.primary-readout .ui-label')) {
        const line = parseFloat(getComputedStyle(label).lineHeight) || 16;
        if (label.getBoundingClientRect().height > line * 1.5) found.push(`lead label wraps: ${label.textContent.trim()}`);
      }
      for (const row of root.querySelectorAll('.ui-data-row')) {
        if (getComputedStyle(row).flexDirection === 'column') continue;
        const label = row.querySelector('.ui-label'), value = row.querySelector('.readout-value');
        if (!label || !value) continue;
        const a = label.getBoundingClientRect(), b = value.getBoundingClientRect();
        if (a.bottom > b.top && a.right + 8 > b.left) found.push(`label meets value: ${label.textContent.trim()}`);
      }
      return { width: Math.round(root.getBoundingClientRect().width), found };
    });
    report.layout.push({ body, ...problems });
    check(problems.found.length === 0, `${body} at 390 px (${problems.width} px panel): ${problems.found.join('; ')}`);
    say(`${body} narrow: panel ${problems.width} px, ${problems.found.length} layout problems`);
    await page.close();
  }
});

await browser.close();
report.failures = failures;
await writeFile(`${out}/camera-stability.json`, JSON.stringify(report, null, 2) + '\n');
for (const e of report.errors) say(`error: ${e}`);
if (failures.length) {
  console.log(`\n${failures.length} stability failures:`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
say(`camera and clearance stability: ${groups.length} groups passed`);
