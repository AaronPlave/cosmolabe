#!/usr/bin/env node
// Thousands of altitude results in the viewer (#338): the raw Ingenuity
// workload, every local valley of terrain clearance over the whole mission at
// prominence 0 (about 3,585 results), on the pinned hosted terrain.
//
// Measures, on this head and this machine: search completion, idle, hovering
// the scene, playing at 1× and scrubbing (time from the input to the next
// drawn frame), the windowed list, JS heap after garbage collection, and the
// cleanup when the search is deleted (a heap snapshot counts the result objects
// still alive and names what holds any). Then checks keyboard navigation through
// the windowed list: Home, End, arrows, Page Down, focus kept across a sort
// change, and a distant selection becoming the list's tab stop.
//
// Rendering here is software (SwiftShader) at a low pixel ratio, so absolute
// frame times are not a real GPU's. The limits below catch the quadratic
// stall (about 4 s a frame with these results on a CI-class machine), not
// small regressions. Writes a JSON report. Needs Playwright's Chromium.
// Usage: npm run build && node scripts/check-large-height-results.mjs [viewer-url]
// Env: CHROMIUM_EXECUTABLE, CHECK_REPORT, FRAME_LIMIT_MS (default 2000).
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { retainedByProperty, takeHeapSnapshot } from './lib/heap-retainers.mjs';

const viewer = new URL(process.argv[2] ?? 'http://localhost:5173/');
const FRAME_LIMIT_MS = Number(process.env.FRAME_LIMIT_MS ?? 2000);
const report = { viewer: viewer.href, frameLimitMs: FRAME_LIMIT_MS, checks: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok, ...detail }); if (!ok) process.exitCode = 1; };
const finish = () => {
  const text = JSON.stringify(report, null, 2);
  if (process.env.CHECK_REPORT) writeFileSync(process.env.CHECK_REPORT, text);
  console.log(text);
};
let step = 'starting';
const deadline = setTimeout(() => {
  report.checks.push({ name: 'finished within 40 minutes', ok: false, hungAt: step });
  finish();
  process.exit(1);
}, 40 * 60_000);
deadline.unref();
const et = (iso) => (Date.parse(iso) - Date.UTC(2000, 0, 1, 12)) / 1000 + 69.184; // TDB − UTC in 2022–2024
const WINDOW = { start: et('2022-02-04T00:00:00Z'), end: et('2024-02-05T00:00:00Z') };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const round = (x) => (x === null || x === undefined ? null : Math.round(x));

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--enable-precise-memory-info'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 0.25 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const heapMB = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const get = (n) => metrics.find((m) => m.name === n)?.value ?? null;
    const dom = await cdp.send('Memory.getDOMCounters').catch(() => null);
    return { jsHeapMB: round(get('JSHeapUsedSize') / 2 ** 20), nodes: get('Nodes'), listeners: dom?.jsEventListeners ?? null };
  };
  const scene = () => page.evaluate(() => {
    const root = window.renderer?.scene ?? window.renderer?.getContext?.().scene ?? null;
    let sprites = 0;
    root?.traverse?.((o) => { if (o.isSprite && /_events|glyph|marker/i.test(`${o.parent?.name ?? ''} ${o.name ?? ''}`)) sprites++; });
    return { elements: document.getElementsByTagName('*').length, rows: document.querySelectorAll('[data-row-key]').length, eventSprites: root ? sprites : null };
  });

  step = 'loading the viewer';
  const url = new URL(viewer); url.searchParams.set('catalog', 'test-catalogs/ingenuity-jezero');
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.cosmo?.listActivities?.().length === 72 && window.renderer?.getBodyMesh('Mars'), null, { timeout: 300_000, polling: 500 });
  step = 'waiting for terrain';
  await page.waitForFunction(() => window.renderer.getBodyMesh('Mars').terrainFrameAvailability?.kind === 'available', null, { timeout: 300_000, polling: 500 });
  await page.evaluate(() => window.cosmo.setPlaying(false));
  // Measure on a settled scene: the initial terrain and imagery loaded.
  step = 'waiting for the initial assets';
  await page.evaluate(() => Promise.race([window.renderer.waitForInitialAssets?.(), new Promise((r) => setTimeout(r, 180_000))]));
  report.before = { ...(await heapMB()), ...(await scene()) };

  // The rAF probe: time from an input to the end of the next drawn frame.
  await page.evaluate(() => {
    const probe = window.__frames = { stamps: [], waiters: [] };
    const loop = (t) => { probe.stamps.push(t); if (probe.stamps.length > 400) probe.stamps.shift(); const w = probe.waiters; probe.waiters = []; for (const r of w) r(t); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    probe.next = () => new Promise((r) => probe.waiters.push(r));
  });
  const frameAfter = (action) => page.evaluate(async (action) => {
    const t0 = performance.now();
    if (action.kind === 'time') window.cosmo.setTime({ kind: 'et', et: action.et });
    await window.__frames.next();
    await window.__frames.next();
    return performance.now() - t0;
  }, action);
  const intervals = (n) => page.evaluate(async (n) => {
    const out = [];
    let last = await window.__frames.next();
    for (let i = 0; i < n; i++) { const t = await window.__frames.next(); out.push(t - last); last = t; }
    return out;
  }, n);
  // Where the time goes: self time by function over a phase, from a CPU profile.
  const profiled = async (run) => {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await cdp.send('Profiler.start');
    await run();
    const { profile } = await cdp.send('Profiler.stop');
    const self = new Map(), dt = profile.timeDeltas ?? [];
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    (profile.samples ?? []).forEach((id, i) => {
      const f = byId.get(id)?.callFrame;
      if (!f) return;
      const key = `${f.functionName || '(anonymous)'} ${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`;
      self.set(key, (self.get(key) ?? 0) + (dt[i] ?? 0) / 1000);
    });
    const total = [...self.values()].reduce((a, b) => a + b, 0);
    // Main-thread script and layout time, not waiting for the (software) GPU.
    const busy = [...self].filter(([fn]) => !/^\((idle|program)\)/.test(fn)).reduce((a, [, ms]) => a + ms, 0);
    return { totalMs: round(total), busyMs: round(busy), top: [...self].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([fn, ms]) => ({ fn, ms: round(ms) })) };
  };
  const measure = async (label, withProfile = false) => {
    const out = {};
    step = `${label}: idle frames`;
    out.idleMs = round(median(await intervals(6)));
    step = `${label}: hover`;
    const box = await page.locator('canvas').first().boundingBox();
    const hover = [];
    for (let i = 0; i < 6 && box; i++) {
      const x = box.x + box.width * (0.3 + 0.08 * i), y = box.y + box.height * (0.45 + 0.03 * (i % 2));
      const t0 = Date.now();
      await page.mouse.move(x, y);
      await page.evaluate(async () => { await window.__frames.next(); await window.__frames.next(); });
      hover.push(Date.now() - t0);
    }
    out.hoverMs = { median: round(median(hover)), worst: round(Math.max(...hover)) };
    if (withProfile && box) out.hoverProfile = await profiled(async () => {
      for (let i = 0; i < 4; i++) { await page.mouse.move(box.x + box.width * (0.35 + 0.1 * i), box.y + box.height * 0.5); await page.evaluate(async () => { await window.__frames.next(); await window.__frames.next(); }); }
    });
    step = `${label}: playing`;
    await page.evaluate(() => window.cosmo.setPlaying(true));
    out.playingMs = round(median(await intervals(6)));
    await page.evaluate(() => window.cosmo.setPlaying(false));
    step = `${label}: scrubbing`;
    const scrub = [];
    for (let i = 1; i <= 6; i++) scrub.push(await frameAfter({ kind: 'time', et: WINDOW.start + (WINDOW.end - WINDOW.start) * i / 7 }));
    out.scrubMs = { median: round(median(scrub)), worst: round(Math.max(...scrub)) };
    if (withProfile) out.scrubProfile = await profiled(async () => {
      for (let i = 1; i <= 3; i++) await frameAfter({ kind: 'time', et: WINDOW.start + (WINDOW.end - WINDOW.start) * (i + 0.5) / 7 });
    });
    return out;
  };
  report.framesBeforeSearch = await measure('before the search');

  step = 'the raw search';
  const searched = await page.evaluate(async (w) => {
    const t0 = performance.now();
    const r = await window.cosmo.analyzeTrajectoryExtrema({ objects: ['Ingenuity'], body: 'Mars', metric: 'terrain-clearance', extremum: 'minimum', find: 'local', minProminenceKm: 0,
      scope: { kind: 'windows', windows: [w] } }, { signal: AbortSignal.timeout(25 * 60_000) });
    const query = window.cosmo.listEventQueries().find((q) => q.query.kind === 'trajectory-extremum');
    return { status: r.status, message: r.message, results: r.response?.results.length ?? 0, seconds: (performance.now() - t0) / 1000, queryId: query?.id ?? null };
  }, WINDOW);
  report.search = { ...searched, seconds: +searched.seconds.toFixed(1) };
  report.afterSearchBeforeList = { ...(await heapMB()), ...(await scene()) };
  check('the raw search finds thousands of valleys', searched.results >= 3000 && !!searched.queryId, { status: searched.status, results: searched.results, seconds: report.search.seconds });
  if (!searched.queryId) throw new Error('No configured query after the search.');

  step = 'opening the list';
  const events = page.getByRole('button', { name: 'Events', exact: true });
  if (await events.isVisible().catch(() => false)) await events.click();
  await page.evaluate((id) => window.cosmo.openEventQuery(id), searched.queryId);
  await page.waitForFunction(() => document.querySelectorAll('[data-row-key]').length > 0, null, { timeout: 60_000 });
  report.afterSearch = { ...(await heapMB()), ...(await scene()) };
  check('the list mounts only rows near the view', report.afterSearch.rows > 0 && report.afterSearch.rows < 100, { rows: report.afterSearch.rows, elements: report.afterSearch.elements });
  report.framesWithResults = await measure('with the results listed', true);
  const f = report.framesWithResults, b = report.framesBeforeSearch;
  // Paired with the same scene before the search: the results may add at most
  // half again, or stay under the absolute limit. The quadratic stall added seconds.
  const within = (withResults, before) => withResults !== null && (withResults < FRAME_LIMIT_MS || (before !== null && withResults <= before * 1.5));
  // Hover frames here wait mostly on software rasterization; the main thread's
  // own work per hover is what the results could add, and is checked too.
  const hoverBusy = f.hoverProfile ? f.hoverProfile.busyMs / 4 : null;
  check('hovering with the results listed costs about what it did before the search', within(f.hoverMs.median, b.hoverMs.median) || (hoverBusy !== null && hoverBusy < 250),
    { hoverMs: f.hoverMs, beforeSearch: b.hoverMs, limitMs: FRAME_LIMIT_MS, mainThreadMsPerHover: round(hoverBusy) });
  check('playing with the results listed costs about what it did before the search', within(f.playingMs, b.playingMs), { playingMs: f.playingMs, beforeSearch: b.playingMs, limitMs: FRAME_LIMIT_MS });
  check('scrubbing with the results listed costs about what it did before the search', within(f.scrubMs.median, b.scrubMs.median), { scrubMs: f.scrubMs, beforeSearch: b.scrubMs, limitMs: FRAME_LIMIT_MS });
  report.afterPlayback = { ...(await heapMB()), ...(await scene()) };

  // ---- Keyboard through the windowed list. ----
  step = 'keyboard';
  const focusedKey = () => page.evaluate(() => document.activeElement?.closest('[data-row-key]')?.getAttribute('data-row-key') ?? (document.activeElement?.classList.contains('event-results') ? 'list' : null));
  const shownKeys = () => page.evaluate(() => [...document.querySelectorAll('[data-row-key]')].map((e) => e.getAttribute('data-row-key')));
  await page.locator('[data-row-key] .event-result').first().focus();
  const first = await focusedKey();
  await page.keyboard.press('End');
  await page.waitForTimeout(500);
  const atEnd = await focusedKey();
  const endShown = await shownKeys();
  await page.keyboard.press('Home');
  await page.waitForTimeout(500);
  const atHome = await focusedKey();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(300);
  const afterPage = await focusedKey();
  const order = await page.evaluate((id) => {
    const keys = []; const c = window.cosmo;
    let p = c.getEventResultPage(id, { offset: 0, limit: 100 }); keys.push(...p.items.map((i) => `${id}\u0000${i.event.id}`));
    while (p.nextOffset !== null) { p = c.getEventResultPage(id, { offset: p.nextOffset, limit: 100 }); keys.push(...p.items.map((i) => `${id}\u0000${i.event.id}`)); }
    return keys;
  }, searched.queryId);
  check('keyboard: End reaches the last result across unmounted rows, Home the first', !!first && atEnd === order.at(-1) && endShown.includes(order.at(-1)) && atHome === order[0],
    { first, atEnd, last: order.at(-1), atHome, total: order.length });
  check('keyboard: arrows and Page Down move from the focused result', !!afterPage && order.indexOf(afterPage) > 3, { afterPage: order.indexOf(afterPage) });
  // Sorting (from the sort buttons) keeps that result as the list's tab stop, revealed.
  const before = await focusedKey();
  const stop = () => page.evaluate(() => document.querySelector('.event-result[tabindex="0"]')?.closest('[data-row-key]')?.getAttribute('data-row-key') ?? null);
  const sortButtons = page.locator('[aria-label="Sort results"] button');
  const sortable = await sortButtons.count();
  if (sortable > 1) await sortButtons.nth(1).click();
  await page.waitForTimeout(800);
  const afterSort = await stop();
  if (sortable > 1) await sortButtons.nth(0).click();
  await page.waitForTimeout(800);
  const afterResort = await stop();
  check('keyboard: a sort change keeps the focused result as the revealed tab stop', sortable < 2 ? afterResort === before : afterSort === before && afterResort === before, { before, afterSort, afterResort, sortButtons: sortable });
  // A distant selection (as from the timeline) becomes the list's tab stop.
  const far = order[Math.floor(order.length * 0.8)];
  await page.evaluate(({ id, key }) => window.cosmo.selectEventResult(id, key.split('\u0000')[1], 'inspect'), { id: searched.queryId, key: far });
  await page.waitForTimeout(800);
  const tabStop = await page.evaluate(() => document.querySelector('.event-result[tabindex="0"]')?.closest('[data-row-key]')?.getAttribute('data-row-key') ?? null);
  check('keyboard: a distant selection is revealed and becomes the tab stop', tabStop === far, { far: order.indexOf(far), tabStop: tabStop ? order.indexOf(tabStop) : null });

  // ---- Cleanup: deleting the search releases its list, markers and memory. ----
  step = 'cleanup';
  // Right before deleting: the keyboard steps framed a distant result, which
  // loads terrain for a new area, so memory is compared across the delete.
  // Let terrain and imagery for the new view finish loading first: settled
  // when two readings 3 s apart differ by under 2 MB (at most 60 s).
  const settled = async () => {
    let last = await heapMB();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(3000);
      const now = await heapMB();
      if (Math.abs(now.jsHeapMB - last.jsHeapMB) < 2) return now;
      last = now;
    }
    return last;
  };
  report.beforeDelete = { ...(await settled()), ...(await scene()) };
  // Heap totals also move with terrain tiles and kernel caches, so count the
  // measured results themselves in a heap snapshot, and say what holds any left.
  // This runs on the dev server, where Svelte 5's development build keeps every
  // updated state source in a module-level `source_stacks` Set that it never
  // clears (the flush clears a local Set of the same name). Production builds
  // have no such Set, so a result held only through it is counted as released,
  // and how many it held is reported.
  const measured = ['trajectoryAnalysis', 'trajectoryInterval'];
  const devOnly = ['source_stacks'];
  report.beforeDelete.measuredResults = retainedByProperty(await takeHeapSnapshot(cdp), measured, { paths: 0 }).count;
  await page.evaluate((id) => window.cosmo.removeEventQuery(id), searched.queryId);
  report.afterDelete = { ...(await settled()), ...(await scene()) };
  const left = retainedByProperty(await takeHeapSnapshot(cdp), measured, { paths: 3, ignore: devOnly });
  report.afterDelete.measuredResults = left.held;
  report.afterDelete.heldOnlyByDevBuild = left.count - left.held;
  report.afterDelete.heldBy = left.paths;
  // What the search itself added (its results, before any list or marker).
  const resultsMB = report.afterSearchBeforeList.jsHeapMB - report.before.jsHeapMB;
  const freedMB = report.beforeDelete.jsHeapMB - report.afterDelete.jsHeapMB;
  check('deleting the search releases its rows, markers and every result object', report.afterDelete.rows === 0
    && (report.afterDelete.eventSprites === null || report.afterDelete.eventSprites <= (report.before.eventSprites ?? 0))
    && report.afterDelete.nodes <= report.beforeDelete.nodes && report.afterDelete.listeners <= report.beforeDelete.listeners
    && report.beforeDelete.measuredResults >= 3000 && report.afterDelete.measuredResults === 0, { resultsMB, freedMB, before: report.before, afterSearchBeforeList: report.afterSearchBeforeList, beforeDelete: report.beforeDelete, afterDelete: report.afterDelete });
  // ---- Lowest exactly at an activity's edge, on the collapsed strip. ----
  step = 'lowest on the collapsed strip';
  const lowest = await page.evaluate(async () => {
    const c = window.cosmo;
    const flights = c.listActivities().filter((a) => a.vehicle === 'Ingenuity' && a.kind === 'flight');
    for (const flight of flights.slice(0, 6)) {
      const r = await c.analyzeTrajectoryExtrema({ objects: ['Ingenuity'], body: 'Mars', metric: 'terrain-clearance', extremum: 'minimum', scope: { kind: 'activities', ids: [flight.id] } });
      const hit = r.response?.results[0];
      if (hit && (Math.abs(hit.et - flight.start) < 0.5 || Math.abs(hit.et - flight.end) < 0.5)) {
        c.setTimelineWindow({ kind: 'et', et: flight.start - (flight.end - flight.start) }, { kind: 'et', et: flight.end + (flight.end - flight.start) });
        return { flight: flight.id, start: flight.start, end: flight.end, et: hit.et, id: hit.id };
      }
    }
    return null;
  });
  if (lowest) {
    await page.waitForTimeout(800);
    const picked = await page.evaluate(() => {
      const out = [];
      for (const marker of document.querySelectorAll('.event-marker:not(.interval)')) {
        const box = marker.getBoundingClientRect();
        if (!box.width && !box.height) continue;
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        const top = document.elementFromPoint(x, y);
        out.push({ label: marker.getAttribute('aria-label'), onTop: top === marker, x, y, overlapsInterval: [...document.querySelectorAll('.event-marker.interval')].some((i) => { const b = i.getBoundingClientRect(); return x >= b.left - 1 && x <= b.right + 1 && y >= b.top && y <= b.bottom; }) });
      }
      return out;
    });
    const atEdge = picked.filter((m) => m.overlapsInterval);
    const target = atEdge[0] ?? picked[0];
    if (target) await page.mouse.click(target.x, target.y);
    await page.waitForTimeout(500);
    const selectedInstant = await page.evaluate(() => !!document.querySelector('.event-marker.selected:not(.interval)'));
    check('Lowest at an activity edge on the collapsed strip is what a click selects', !!target && (atEdge.length ? atEdge.every((m) => m.onTop) : true) && selectedInstant,
      { lowest, markers: picked.length, atActivityEdge: atEdge.length, onTop: atEdge.map((m) => m.onTop), selectedInstant });
  } else {
    check('Lowest at an activity edge on the collapsed strip is what a click selects', false, { reason: 'No Lowest result exactly at a flight edge among the first six flights.' });
  }
  check('no page errors', errors.length === 0, { errors: errors.slice(0, 5) });
} catch (e) {
  report.checks.push({ name: 'ran to the end', ok: false, failedAt: step, error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await browser.close();
}
finish();
