#!/usr/bin/env node
// Streamed altitude analysis in the viewer, on the production Cassini manifest
// (#338). A streamed search must take its coverage and states from the
// manifest working sets, never from what playback has loaded, so the answer
// must not depend on where the playback clock is.
//
// Drives the local Vite viewer (real analysis worker, real manifest working
// sets) through the control API:
//   1. Playback parked at Saturn orbit insertion (July 2004): a search around
//      orbit insertion and a search in June 2005.
//   2. Playback parked in June 2005: the same two searches.
//   3. A year-long search from 2004-06-20 to 2005-06-20 that crosses working
//      sets, under both parkings: no gap except the manifest's own SPK gaps.
//   4. The same span search through the native event-query route, for parity
//      with the routine operation that scripts and Ask use.
//   5. A mission-wide search: refused or limited by the work budget, never
//      reported as missing source coverage, and the same under both parkings.
//   6. The Event Finder's height field, typed into key by key: the unit stays
//      as shown while typing (1000 m never turns into 1 km mid-entry), decimal,
//      negative and empty entries, and switching units; the query keeps km.
// Every wait is bounded and fails with the reason. Writes a JSON report.
// Usage: npm run build && node scripts/check-cassini-height-analysis.mjs [viewer-url]
// Env: CHROMIUM_EXECUTABLE, CHECK_REPORT (a path to write the JSON report to).
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';

const viewer = new URL(process.argv[2] ?? 'http://localhost:5173/');
const report = { viewer: viewer.href, checks: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok, ...detail }); if (!ok) process.exitCode = 1; };
const finish = () => {
  const text = JSON.stringify(report, null, 2);
  if (process.env.CHECK_REPORT) writeFileSync(process.env.CHECK_REPORT, text);
  console.log(text);
};
let step = 'starting';
const deadline = setTimeout(() => {
  report.checks.push({ name: 'finished within 35 minutes', ok: false, hungAt: step });
  finish();
  process.exit(1);
}, 35 * 60_000);
deadline.unref();
// UTC to TDB seconds past J2000: TDB − UTC is 64.184 s through 2004–2005.
const et = (iso) => (Date.parse(iso) - Date.UTC(2000, 0, 1, 12)) / 1000 + 64.184;
const fetchJson = async (url) => { const res = await fetch(url); if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`); return res.json(); };

step = 'reading the catalog';
const catalogUrl = new URL('test-catalogs/cassini-mission.json', viewer);
const catalog = await fetchJson(catalogUrl);
if (!catalog.kernelStreaming?.manifest) throw new Error(`${catalogUrl}: no kernelStreaming.manifest`);
const manifestUrl = new URL(catalog.kernelStreaming.manifest, catalogUrl);
const manifest = await fetchJson(manifestUrl);
report.manifest = manifestUrl.href;
// Cassini's (body -82) SPK coverage in the manifest, merged: its real gaps.
const spans = manifest.kernels.filter((k) => k.kind === 'SPK' && k.residency === 'temporal' && (!k.bodies || k.bodies.includes(-82)))
  .flatMap((k) => k.coverage ?? []).sort((a, b) => a[0] - b[0]);
const merged = [];
for (const [s, e] of spans) { const last = merged.at(-1); if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e); else merged.push([s, e]); }
const realGaps = merged.slice(1).map((m, i) => ({ start: merged[i][1], end: m[0] })).filter((g) => g.end - g.start > 1);
const atRealGap = (t) => realGaps.some((g) => t >= g.start - 3600 && t <= g.end + 3600);

const THRESHOLD_KM = 1_000_000;
const SOI = { start: et('2004-06-20T00:00:00Z'), end: et('2004-08-30T00:00:00Z') };
const JUNE_2005 = { start: et('2005-06-01T00:00:00Z'), end: et('2005-06-30T00:00:00Z') };
const YEAR = { start: SOI.start, end: et('2005-06-20T00:00:00Z') };
const MISSION = { start: merged[0]?.[0], end: merged.at(-1)?.[1] };
const PARKINGS = { 'July 2004': et('2004-07-01T12:00:00Z'), 'June 2005': et('2005-06-20T12:00:00Z') };
report.windows = { soi: SOI, june2005: JUNE_2005, year: YEAR, mission: MISSION, realGapsInYear: realGaps.filter((g) => g.end > YEAR.start && g.start < YEAR.end) };

const summary = (r) => ({
  status: r?.status ?? null, reason: r?.reason ?? null, message: r?.message ?? null,
  spans: (r?.response?.intervals ?? []).map((s) => ({ start: s.start, end: s.end, from: s.startBoundary?.kind, to: s.endBoundary?.kind, partial: s.partialReasons ?? [] })),
  results: (r?.response?.results ?? []).map((x) => ({ et: x.et, value: x.value })),
  faults: (r?.response?.faults ?? []).map((f) => ({ code: f.code, window: f.window ?? null, message: f.message })),
  maximumGapSeconds: r?.coverage?.maximumGapSeconds ?? null,
});
const sameSpans = (a, b) => a.spans.length === b.spans.length
  && a.spans.every((s, i) => Math.abs(s.start - b.spans[i].start) <= 1 && Math.abs(s.end - b.spans[i].end) <= 1 && s.from === b.spans[i].from && s.to === b.spans[i].to);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--enable-precise-memory-info'] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.on('pageerror', (e) => console.error(e.message));
  const url = new URL(viewer); url.searchParams.set('catalog', 'test-catalogs/cassini-mission');
  step = 'loading the viewer';
  const loadT0 = performance.now();
  await page.goto(url.href, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.kernelStreaming && window.cosmo?.analyzeTrajectoryExtrema, null, { timeout: 300_000, polling: 250 });
  report.viewerLoadSeconds = +((performance.now() - loadT0) / 1000).toFixed(1);
  report.options = await page.evaluate(() => window.cosmo.getTrajectoryAnalysisOptions?.(['Cassini'], 'Saturn') ?? null);

  const park = async (label) => {
    step = `parking playback in ${label}`;
    const at = PARKINGS[label];
    await page.evaluate((t) => { window.cosmo.setPlaying?.(false); return window.cosmo.setTime({ kind: 'et', et: t }); }, at);
    const ok = await page.waitForFunction((t) => Math.abs(window.cosmo.getTime() - t) < 1 && !window.cosmo.isPlaying?.(), at, { timeout: 60_000, polling: 250 }).then(() => true, () => false);
    check(`playback parked in ${label}`, ok, { playhead: await page.evaluate(() => window.cosmo.getTime()), parked: at });
    if (!ok) throw new Error(`Playback did not settle in ${label} within 60 s.`);
    return at;
  };
  // One routine search (the operation scripts and Ask use), bounded at 180 s.
  const routine = (name, w, extra = {}, limitMs = 180_000) => {
    step = `routine search: ${name}`;
    return page.evaluate(async ({ w, extra, threshold, limitMs }) => {
      const t0 = performance.now();
      const signal = AbortSignal.timeout(limitMs);
      const r = await window.cosmo.analyzeTrajectoryExtrema({ objects: ['Cassini'], body: 'Saturn', metric: 'reference-ellipsoid-height', extremum: 'maximum',
        find: 'above', thresholdKm: threshold, scope: { kind: 'windows', windows: [w] }, ...extra }, { signal });
      return { r: JSON.parse(JSON.stringify(r)), seconds: (performance.now() - t0) / 1000 };
    }, { w, extra, threshold: THRESHOLD_KM, limitMs });
  };

  const runs = {};
  for (const label of Object.keys(PARKINGS)) {
    const parked = await park(label);
    for (const [name, w] of [['around orbit insertion', SOI], ['June 2005', JUNE_2005], ['2004-06-20 to 2005-06-20', YEAR]]) {
      const { r, seconds } = await routine(name, w);
      runs[`${label}/${name}`] = { ...summary(r), seconds: +seconds.toFixed(1) };
    }
    check(`playback stayed in ${label} during the searches`, Math.abs((await page.evaluate(() => window.cosmo.getTime())) - parked) < 1, {});
  }
  report.runs = runs;
  for (const name of ['around orbit insertion', 'June 2005']) {
    const a = runs[`July 2004/${name}`], b = runs[`June 2005/${name}`];
    check(`${name}: complete whichever period playback is in`, a.status === 'complete' && b.status === 'complete', { july2004: a.status, june2005: b.status, messages: [a.message, b.message] });
    check(`${name}: the same spans whichever period playback is in`, sameSpans(a, b), { july2004: a.spans, june2005: b.spans });
  }
  {
    const name = '2004-06-20 to 2005-06-20', a = runs[`July 2004/${name}`], b = runs[`June 2005/${name}`];
    // Any data-gap boundary or gap fault must sit at a real SPK gap in the manifest.
    const falseGaps = (r) => [
      ...r.spans.flatMap((s) => [...(s.from === 'data-gap' ? [s.start] : []), ...(s.to === 'data-gap' ? [s.end] : [])]).filter((t) => !atRealGap(t)),
      ...r.faults.filter((f) => f.window && !realGaps.some((g) => f.window.start <= g.end + 3600 && f.window.end >= g.start - 3600)).map((f) => f.window),
    ];
    check(`${name}: no gap except the manifest's own SPK gaps`, a.status !== 'unavailable' && !falseGaps(a).length && !falseGaps(b).length,
      { july2004: { status: a.status, falseGaps: falseGaps(a), maximumGapSeconds: a.maximumGapSeconds }, june2005: { status: b.status, falseGaps: falseGaps(b), maximumGapSeconds: b.maximumGapSeconds } });
    check(`${name}: the same answer whichever period playback is in`, a.status === b.status && sameSpans(a, b), { july2004: a.spans.length, june2005: b.spans.length });
  }

  // The native event-query route on the same window and threshold.
  step = 'native event query';
  const native = await page.evaluate(async ({ w, threshold }) => {
    const c = window.cosmo, id = 'check-height-native';
    c.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind: 'trajectory-extremum', bodies: { center: 'Saturn', observer: 'Cassini' }, window: w, abcorr: 'NONE',
      params: { metric: 'heightAboveReferenceEllipsoid', extremum: 'above', thresholdKm: threshold, scope: 'window', sampling: 'adaptive' }, step: 3600 } });
    const search = await c.runEventQuery(id, { timeoutMs: 120_000 });
    const items = [];
    let page = c.getEventResultPage(id, { offset: 0, limit: 100 });
    items.push(...page.items);
    while (page.nextOffset !== null) { page = c.getEventResultPage(id, { offset: page.nextOffset, limit: 100 }); items.push(...page.items); }
    return { status: search.status, error: search.error ?? null, spans: items.map((i) => i.event).filter((e) => e.trajectoryInterval).map((e) => ({ start: e.start, end: e.end })) };
  }, { w: SOI, threshold: THRESHOLD_KM });
  const routineSoi = runs['June 2005/around orbit insertion'];
  check('native event query: the same spans as the routine operation', native.status === 'complete' && native.spans.length === routineSoi.spans.length
    && native.spans.every((s, i) => Math.abs(s.start - routineSoi.spans[i].start) <= 1 && Math.abs(s.end - routineSoi.spans[i].end) <= 1), { native, routine: routineSoi.spans });

  // Mission-wide, bounded: a work-budget answer is honest; missing coverage is not.
  const mission = {};
  for (const label of Object.keys(PARKINGS)) {
    await park(label);
    // The whole mission streams every working set in turn: up to 8 minutes each.
    const { r, seconds } = await routine(`mission-wide highest (${label})`, MISSION, { find: 'best', thresholdKm: undefined }, 480_000);
    mission[label] = { ...summary(r), seconds: +seconds.toFixed(1) };
  }
  report.mission = mission;
  const m1 = mission['July 2004'], m2 = mission['June 2005'];
  // A whole-mission search streams every working set (about 770 MB of SPKs):
  // it may still be running at the bound. Then it must stop as cancelled, with
  // no data shortfall claimed, and behave the same under both parkings.
  const honest = (m) => ['complete', 'partial'].includes(m.status) || (m.status === 'cancelled' && m.reason === null);
  check('mission-wide: an honest answer or an honest stop at the bound, the same whichever period playback is in',
    m1.status === m2.status && m1.reason === m2.reason && honest(m1) && honest(m2)
    && JSON.stringify(m1.results.map((x) => Math.round(x.et))) === JSON.stringify(m2.results.map((x) => Math.round(x.et))),
    { july2004: { status: m1.status, reason: m1.reason, message: m1.message }, june2005: { status: m2.status, reason: m2.reason, message: m2.message } });

  // ---- The height field in the Event Finder, typed key by key. ----
  step = 'height field entry';
  await page.evaluate(({ w }) => {
    const id = 'check-height-units';
    window.cosmo.upsertEventQuery({ id, label: id, enabled: true, visible: true, query: { id, kind: 'trajectory-extremum', bodies: { center: 'Saturn', observer: 'Cassini' }, window: w, abcorr: 'NONE', step: 3600,
      params: { metric: 'heightAboveReferenceEllipsoid', extremum: 'above', thresholdKm: 0.5, scope: 'window', sampling: 'adaptive' } } });
  }, { w: SOI });
  const input = page.locator('#event-param-thresholdKm');
  const unit = page.locator('#event-param-thresholdKm + select');
  const open = async () => {
    if (!(await input.isVisible().catch(() => false))) {
      const events = page.getByRole('button', { name: 'Events', exact: true });
      if (await events.isVisible().catch(() => false)) await events.click();
    }
    await page.evaluate(() => window.cosmo.openEventQuery('check-height-units'));
    await input.waitFor({ state: 'visible', timeout: 30_000 });
  };
  // The query keeps kilometres, as a number or the form's text; empty is no value.
  const stored = () => page.evaluate(() => { const v = window.cosmo.listEventQueries().find((q) => q.id === 'check-height-units')?.query.params.thresholdKm; return v === undefined || v === null || v === '' ? null : Number(v); });
  const typeKeys = async (text) => {
    await input.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    const trail = [];
    for (const key of text) { await page.keyboard.type(key); trail.push({ key, shown: await input.inputValue(), unit: await unit.inputValue() }); }
    return trail;
  };
  await open();
  const initial = { shown: await input.inputValue(), unit: await unit.inputValue() };
  check('height field: a restored 0.5 km reads as 500 m', initial.shown === '500' && initial.unit === 'm', initial);
  const thousand = await typeKeys('1000');
  check('height field: typing 1000 in metres stays in metres throughout', thousand.every((t) => t.unit === 'm') && thousand.at(-1).shown === '1000' && (await stored()) === 1,
    { trail: thousand, stored: await stored() });
  const decimal = await typeKeys('1.5');
  check('height field: a decimal entry is kept as typed', decimal.at(-1).shown === '1.5' && decimal.every((t) => t.unit === 'm') && (await stored()) === 0.0015, { trail: decimal, stored: await stored() });
  await unit.selectOption('km');
  const switched = { shown: await input.inputValue(), unit: await unit.inputValue(), stored: await stored() };
  check('height field: switching to km shows the same height in km', switched.shown === '0.0015' && switched.unit === 'km' && switched.stored === 0.0015, switched);
  const negative = await typeKeys('-2');
  check('height field: a negative entry in km', negative.at(-1).shown === '-2' && negative.every((t) => t.unit === 'km') && (await stored()) === -2, { trail: negative, stored: await stored() });
  await input.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  check('height field: an emptied field stores nothing', (await input.inputValue()) === '' && (await stored()) === null, { shown: await input.inputValue(), stored: await stored() });
  await typeKeys('2500');
  await page.keyboard.press('Tab');
  await page.evaluate(() => window.cosmo.openEventQuery('check-height-units'));
  await open();
  const reopened = { shown: await input.inputValue(), unit: await unit.inputValue(), stored: await stored() };
  check('height field: reopening the search shows its stored km value', reopened.stored === 2500 && reopened.shown === '2500' && reopened.unit === 'km', reopened);
} catch (e) {
  report.checks.push({ name: 'ran to the end', ok: false, failedAt: step, error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await browser.close();
}
finish();
