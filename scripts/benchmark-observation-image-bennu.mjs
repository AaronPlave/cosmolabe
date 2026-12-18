#!/usr/bin/env node
/**
 * Observation-image cost on Bennu's actual streamed surface (#150 on #429's renderer), at full
 * viewport resolution on the hardware GPU where available.
 *
 *   CL_VIEWER_URL=http://localhost:5173 node scripts/benchmark-observation-image-bennu.mjs
 *   BENCH_WIDTH=1920 BENCH_HEIGHT=1080 BENCH_DPR=1 (defaults); CL_GPU=software for SwiftShader (not representative)
 *
 * For 0, 1, 3 and 8 active projections (the catalog's declared Bennu images first, then copies of them
 * through the renderer API under distinct ids), with the viewer's default appearance and Medium terrain
 * shadows unchanged between runs, it measures whole-frame GPU time (timer queries) and CPU render time for:
 *   settled      a close view, nothing changing
 *   orbit        the camera orbiting the close view (moving camera, cut changes)
 *   zoom         a zoom from 2 km to 0.35 km and back (LOD transitions)
 *   imagery      a basemap switch (imagery-only refinement)
 *   playback     the clock at 3600× (Bennu rotates; body-fixed geometry is unchanged)
 * and per scenario the depth-map refreshes, draw calls, frames where a visible in-window projection was
 * not drawn (temporary disappearance) and why, resident texture/depth bytes, and image requests.
 * Timer queries and counts cover only the measured frames (the instrumented render is removed before
 * draining outstanding queries); rates use the frames actually rendered, with GPU sample counts and the
 * longest run of consecutive not-drawn frames. BENCH_DEPTH_BUDGETS=2,4 repeats the matrix per
 * `maxDepthRendersPerFrame`. Then hide/show/replace/remove latencies and their requests.
 * Results: CL_CAPTURE_DIR/benchmark.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const viewer = (process.env.CL_VIEWER_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/observation-image-bennu';
mkdirSync(output, { recursive: true });
const width = Number(process.env.BENCH_WIDTH ?? 1920), height = Number(process.env.BENCH_HEIGHT ?? 1080);
const dpr = Number(process.env.BENCH_DPR ?? 1);
const counts = (process.env.BENCH_COUNTS ?? '0,1,3,8').split(',').map(Number);
// Depth maps rendered per frame (the layer's `maxDepthRendersPerFrame`); several values compare budgets.
const budgets = (process.env.BENCH_DEPTH_BUDGETS ?? '2').split(',').map(Number);

const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr });
  page.setDefaultTimeout(600000);
  const imageRequests = [];
  page.on('request', req => { if (/\/observations\//.test(req.url())) imageRequests.push(req.url()); });
  await page.goto(`${viewer}/?catalog=test-catalogs/bennu-observations&test=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady && window.cosmo, null, { timeout: 300000 });

  const setup = await page.evaluate(async () => {
    const r = window.renderer, cosmo = window.cosmo;
    const frame = () => new Promise(res => requestAnimationFrame(() => setTimeout(res, 0)));
    const settle = async (n) => { for (let i = 0; i < n; i++) await frame(); };
    const tilesIdle = () => { const t = r.getBodyMesh('Bennu')?.dskTiles?.tiles; return !!t && !t.stats.queued && !t.stats.downloading && !t.stats.parsing; };
    const waitTiles = async () => { const t0 = performance.now(); while (performance.now() - t0 < 90000) { await settle(4); if (tilesIdle()) break; } await settle(30); };
    r.timeController.pause();
    r.setLabelsVisible(false);
    cosmo.setLayer('trajectories', false);
    const declared = cosmo.listObservationImages().filter(d => d.target === 'Bennu');
    cosmo.setTime({ kind: 'et', et: declared[0].exposureEt });
    cosmo.jumpTo('Bennu'); cosmo.select('Bennu'); cosmo.setFrame('body-fixed', 'Bennu');
    // Pose a close view on the first declared acquisition's boresight.
    for (const d of declared) cosmo.showObservationImage(d.observation, d.recordId);
    for (let i = 0; i < 400 && cosmo.listObservationProjections().some(s => s.state !== 'ready'); i++) await frame();
    const first = r.observationProjections.residency.get(declared[0].projectionId).projection;
    const [x, y, z] = first.pose.positionKm, n = Math.hypot(x, y, z);
    const dir = [x / n, y / n, z / n];
    window.__bench = { frame, settle, waitTiles, dir, declared };
    for (const d of declared) cosmo.removeObservationProjection(d.projectionId);
    await settle(10);
    const gl = r.renderer.getContext(), debug = gl.getExtension('WEBGL_debug_renderer_info');
    return { declared: declared.map(d => d.projectionId), gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      buffer: [gl.drawingBufferWidth, gl.drawingBufferHeight], timer: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
      shadows: r.getBodyMesh('Bennu').solarShadowMode ?? 'medium' };
  });
  console.log('setup:', JSON.stringify(setup));

  const results = [];
  for (const budget of budgets) for (const count of counts) {
    imageRequests.length = 0;
    const row = await page.evaluate(async ({ count, budget }) => {
      const r = window.renderer, cosmo = window.cosmo, b = window.__bench, layer = r.observationProjections;
      layer.maxDepthRenders = budget;
      const at = (range, azimuth = 0, elevation = 0) => {
        const [x, y, z] = b.dir;
        // Rotate the boresight direction about body +Z by `azimuth`, then tilt by `elevation`.
        const ca = Math.cos(azimuth), sa = Math.sin(azimuth);
        let u = [x * ca - y * sa, x * sa + y * ca, z];
        const h = Math.hypot(u[0], u[1]), e = Math.atan2(u[2], h) + elevation;
        u = [u[0] / h * Math.cos(e), u[1] / h * Math.cos(e), Math.sin(e)];
        cosmo.setCamera(u.map(c => c * range), [0, 0, 0], [0, 0, 1]);
      };
      // Projections: declared first, then copies of them under distinct ids through the renderer API.
      const ids = [];
      for (let i = 0; i < count; i++) {
        const d = b.declared[i % b.declared.length];
        if (i < b.declared.length) { cosmo.showObservationImage(d.observation, d.recordId); ids.push(d.projectionId); continue; }
        const source = layer.residency.get(d.projectionId) ?? null;
        const projection = source ? source.projection : null;
        if (!projection) throw new Error('declared projection missing');
        const id = `${d.projectionId}~copy${i}`;
        layer.add({ projection: { ...projection, id }, image: source.source });
        ids.push(id);
      }
      for (const id of ids) layer.setDisplayWindow(id, null);
      for (let i = 0; i < 600 && ids.some(id => layer.status(id)?.state !== 'ready'); i++) await b.frame();

      const gl = r.renderer.getContext(), ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      const stats = (a) => { const s = [...a].sort((x, y) => x - y); return { median: +(s[Math.floor(s.length / 2)] ?? 0).toFixed(3), p95: +(s[Math.floor(s.length * 0.95)] ?? 0).toFixed(3), n: s.length }; };
      /** Time `frames` frames, calling `step(i)` before each. */
      const measure = async (frames, step) => {
        const queries = [], gpu = [], cpu = [];
        let disjoint = false, depthRenders = 0, drawCalls = 0, notDrawn = 0, maxDepthPerFrame = 0, rendered = 0;
        const reasons = {};
        // Per projection: the current and longest run of consecutive not-drawn frames, and how many runs.
        const run = Object.fromEntries(ids.map(id => [id, 0])), longest = Object.fromEntries(ids.map(id => [id, 0]));
        let gapRuns = 0;
        const poll = () => {
          if (ext && gl.getParameter(ext.GPU_DISJOINT_EXT)) disjoint = true;
          for (let i = queries.length - 1; i >= 0; i--) if (gl.getQueryParameter(queries[i], gl.QUERY_RESULT_AVAILABLE)) {
            gpu.push(gl.getQueryParameter(queries[i], gl.QUERY_RESULT) / 1e6); gl.deleteQuery(queries[i]); queries.splice(i, 1);
          }
        };
        const render = r.renderFrame.bind(r);
        // Only renders inside the measured window are timed and counted.
        r.renderFrame = (...args) => {
          poll();
          const query = ext ? gl.createQuery() : null;
          if (query) gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
          const t = performance.now(); const v = render(...args); cpu.push(performance.now() - t);
          if (query) { gl.endQuery(ext.TIME_ELAPSED_EXT); queries.push(query); }
          rendered++;
          const m = layer.metrics;
          depthRenders += m.depthRenders; drawCalls += m.drawCalls; maxDepthPerFrame = Math.max(maxDepthPerFrame, m.depthRenders);
          for (const id of ids) {
            const s = layer.status(id);
            if (s.display !== 'drawn' && s.display !== 'outside-view') {
              notDrawn++; reasons[s.display] = (reasons[s.display] ?? 0) + 1;
              if (run[id]++ === 0) gapRuns++;
              longest[id] = Math.max(longest[id], run[id]);
            } else run[id] = 0;
          }
          return v;
        };
        try {
          for (let i = 0; i < frames; i++) { step?.(i); await new Promise(requestAnimationFrame); }
        } finally {
          r.renderFrame = render;
        }
        // Drain the measured window's outstanding queries with the instrumented wrapper removed.
        for (let i = 0; i < 30 && queries.length; i++) { await new Promise(requestAnimationFrame); poll(); }
        const lost = queries.length;
        for (const q of queries) gl.deleteQuery(q);
        const m = layer.metrics;
        return { raw: { gpu: ext && !disjoint ? gpu : [], cpu }, gpuMs: ext && !disjoint && gpu.length ? stats(gpu) : null, cpuMs: stats(cpu),
          requestedFrames: frames, renderedFrames: rendered, gpuSamples: ext && !disjoint ? gpu.length : 0, lostQueries: lost, disjoint,
          depthRenders, maxDepthPerFrame, drawCallsPerFrame: rendered ? +(drawCalls / rendered).toFixed(1) : 0,
          projectionFrames: rendered * ids.length, notDrawnProjectionFrames: notDrawn, gapRuns,
          longestGapFrames: Math.max(0, ...Object.values(longest)), reasons,
          textureBytes: m.textureBytes, depthBytes: m.depthBytes, residentImageBytes: m.residentImageBytes };
      };
      const out = { count, depthBudget: budget };
      const t0 = b.declared[0].exposureEt;
      const basemaps = cosmo.getSurfaceBasemaps('Bennu');
      const other = basemaps.choices.map(c => c.id).find(id => id !== basemaps.selected);
      const scenarios = {
        settled: { frames: 120, start: () => at(0.45) },
        orbit: { frames: 180, start: () => at(0.45), step: i => at(0.45, (i / 180) * 0.6, 0.15 * Math.sin(i / 30)) },
        zoom: { frames: 240, start: () => at(2), step: i => at(i < 120 ? 2 - (1.65 * i) / 119 : 0.35 + (1.65 * (i - 120)) / 119) },
        imagery: { frames: 120, start: () => at(0.45), step: i => { if (i === 0) cosmo.setSurfaceBasemap('Bennu', other); }, end: () => cosmo.setSurfaceBasemap('Bennu', basemaps.selected) },
        playback: { frames: 180, start: () => { at(0.45); cosmo.setTimeRate(3600); cosmo.setPlaying(true); }, end: () => { cosmo.setPlaying(false); cosmo.setTimeRate(1); } },
      };
      // A/B with everything else identical: the same projections resident, hidden vs shown, alternated.
      const setVisible = (v) => { for (const id of ids) layer.setVisible(id, v); };
      for (const [name, sc] of Object.entries(scenarios)) {
        const runs = { off: [], on: [] };
        for (const visible of count ? [false, true, false, true] : [false, false]) {
          cosmo.setTime({ kind: 'et', et: t0 });
          setVisible(visible);
          sc.start();
          await b.waitTiles();
          const m = await measure(sc.frames, sc.step);
          sc.end?.();
          await b.settle(5);
          runs[visible ? 'on' : 'off'].push(m);
        }
        const pool = (list, k) => list.flatMap(m => m.raw[k]);
        const sum = (list, k) => list.reduce((t, m) => t + m[k], 0);
        const on = runs.on.length ? runs.on : runs.off;
        // Counts summed over the shown runs (each alternation), so rates use the actual rendered frames.
        out[name] = { ...on.at(-1), raw: undefined,
          renderedFrames: sum(on, 'renderedFrames'), projectionFrames: sum(on, 'projectionFrames'), gpuSamples: sum(on, 'gpuSamples'),
          offGpuSamples: sum(runs.off, 'gpuSamples'), depthRenders: sum(on, 'depthRenders'), notDrawnProjectionFrames: sum(on, 'notDrawnProjectionFrames'),
          gapRuns: sum(on, 'gapRuns'), longestGapFrames: Math.max(...on.map(m => m.longestGapFrames)), runs: on.length,
          gpuMs: on[0].gpuMs ? stats(pool(on, 'gpu')) : null, cpuMs: stats(pool(on, 'cpu')),
          offGpuMs: runs.off[0].gpuMs ? stats(pool(runs.off, 'gpu')) : null, offCpuMs: stats(pool(runs.off, 'cpu')) };
      }
      setVisible(true);
      for (const id of ids) layer.remove(id);
      await b.settle(10);
      return out;
    }, { count, budget });
    row.imageRequests = imageRequests.length;
    results.push(row);
    console.log(JSON.stringify(row));
  }

  // Lifecycle: hide/show/replace/remove on one declared image, with request counts.
  imageRequests.length = 0;
  const lifecycle = await page.evaluate(async () => {
    const cosmo = window.cosmo, b = window.__bench, layer = window.renderer.observationProjections;
    const d = b.declared[0];
    const timed = async (name, fn, until) => {
      const t0 = performance.now(); fn();
      let frames = 0;
      while (!until() && frames < 600) { await b.frame(); frames++; }
      return { name, ms: +(performance.now() - t0).toFixed(1), frames, display: layer.status(d.projectionId)?.display ?? null };
    };
    const drawn = () => layer.status(d.projectionId)?.display === 'drawn';
    const steps = [];
    steps.push(await timed('show (cold)', () => { cosmo.showObservationImage(d.observation, d.recordId); cosmo.setObservationProjection(d.projectionId, { timeDisplay: 'always' }); }, drawn));
    steps.push(await timed('hide', () => cosmo.setObservationProjection(d.projectionId, { visible: false }), () => layer.status(d.projectionId).display === 'hidden'));
    steps.push(await timed('show (hidden)', () => cosmo.showObservationImage(d.observation, d.recordId), drawn));
    steps.push(await timed('replace', () => { window.renderer.projectObservationImage({ observation: d.observation, recordId: d.recordId, display: null }); }, drawn));
    steps.push(await timed('remove', () => cosmo.removeObservationProjection(d.projectionId), () => !layer.status(d.projectionId)));
    return { steps, metrics: layer.metrics };
  });
  lifecycle.imageRequests = imageRequests.length;
  console.log('lifecycle:', JSON.stringify(lifecycle));

  const scenarios = ['settled', 'orbit', 'zoom', 'imagery', 'playback'];
  const ms = (x) => (x ? `${x.median} / ${x.p95}` : '—');
  const table = [
    `${setup.gpu}; drawing buffer ${setup.buffer.join('×')}; terrain shadows ${setup.shadows}. GPU = whole-frame timer queries over the measured frames only, ms median / p95, shown vs the same projections hidden (A/B alternated twice, same view, time and settings), with sample counts. Gaps = projection-frames not drawn / projection-frames rendered (gap runs, longest run in frames).`,
    '',
    '| Projections | Depth maps/frame | Scenario | GPU shown | GPU hidden | samples (shown/hidden) | depth refreshes | gaps | draw calls/frame | texture + depth MB |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.flatMap(r => scenarios.map(s => { const x = r[s]; return `| ${r.count} | ${r.depthBudget} | ${s} | ${ms(x.gpuMs)} | ${ms(x.offGpuMs)} | ${x.gpuSamples}/${x.offGpuSamples} of ${x.renderedFrames} | ${x.depthRenders} | ${x.notDrawnProjectionFrames}/${x.projectionFrames} (${x.gapRuns}, ${x.longestGapFrames}) | ${x.drawCallsPerFrame} | ${((x.textureBytes + x.depthBytes) / 2 ** 20).toFixed(1)} |`; })),
  ].join('\n');
  console.log(`\n${table}`);
  writeFileSync(join(output, 'benchmark.json'), JSON.stringify({ setup, results, lifecycle, table }, null, 2));
} finally {
  await browser.close();
}
