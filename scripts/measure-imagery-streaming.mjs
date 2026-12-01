/** Run against the development viewer with Chrome and the existing cube catalogs.
 * node scripts/measure-imagery-streaming.mjs [viewer URL] [lola|native|ctx|apollo|gibs|legacy|fixture] [output JSON]
 */
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import sharp from 'sharp';

const [base = 'http://127.0.0.1:5187', scenario = 'lola', output] = process.argv.slice(2);
const trek = name => `https://trek.nasa.gov/tiles/Moon/EQ/${name}/1.0.0/WMTSCapabilities.xml`;
const lola = 'LRO_LOLA_ClrShade_Global_128ppd_v04';
const apollo = 'Apollo15_MetricCam_ClrShade_Global_1024ppd';
const scenarios = {
  lola: ['Moon', 'lro-moon', lola, trek(lola), /LRO_LOLA_ClrShade.*\.png/],
  native: ['Moon', 'lro-moon', 'wac', null, /moon-imagery-cube-wac.*\.(png|webp|jpg)/],
  ctx: ['Mars', 'experiments/mars-virtual-imagery', 'ctx-global', null, /\/OnMars\/CTX\/.*\/tile\//i],
  apollo: ['Moon', 'lro-moon', apollo, trek(apollo), /Apollo15_MetricCam.*\.png/],
  gibs: ['Earth', 'experiments/earth-virtual-imagery', 'viirs-daily', null, /VIIRS_NOAA20.*\.jpeg/],
  legacy: ['Moon', 'moon-imagery-apollo15', lola, trek(lola), /LRO_LOLA_ClrShade.*\.png/],
  fixture: ['Moon', 'lro-moon', 'latency-fixture', null, /\/stream-fixture\//],
};
assert.ok(scenarios[scenario], `Unknown scenario ${scenario}`);
const [body, catalog, layer, capabilities, pattern] = scenarios[scenario];
const fixtureLatency = Number(process.env.IMAGERY_LATENCY_MS ?? 180);
const fixtureBytesPerSecond = Number(process.env.IMAGERY_BYTES_PER_SECOND ?? 524288);
assert.ok(Number.isFinite(fixtureLatency) && fixtureLatency >= 0 && fixtureBytesPerSecond > 0);
let server, template;
if (scenario === 'fixture') {
  const size = Number(process.env.IMAGERY_TILE_SIZE ?? 512);
  assert.ok([256, 512, 1024].includes(size));
  const images = await Promise.all(Array.from({ length: 7 }, async (_, variant) => {
    const rgb = Buffer.alloc(size * size * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (Math.imul(i + 173 * variant, 2654435761) ^ (i >> 3)) >>> 19;
    return sharp(rgb, { raw: { width: size, height: size, channels: 3 } }).jpeg({ quality: 76 }).toBuffer();
  }));
  server = createServer(async (req, res) => {
    const address = /^\/stream-fixture\/(\d+)\/(\d+)\/(\d+)\.jpg$/.exec(req.url);
    if (!address) { res.writeHead(404).end(); return; }
    const [, z, y, x] = address.map(Number);
    const image = images[(z + 3 * y + 5 * x) % images.length];
    await delay(fixtureLatency + (z >= 2 && x % 4 === 0 ? fixtureLatency * 5 : 0));
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length, 'Access-Control-Allow-Origin': '*', 'Timing-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
    const chunk = Math.max(1, Math.floor(fixtureBytesPerSecond / 20));
    for (let offset = 0; offset < image.length && !res.destroyed; offset += chunk) {
      await delay(50);
      if (!res.destroyed) res.write(image.subarray(offset, offset + chunk));
    }
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  template = `http://127.0.0.1:${server.address().port}/stream-fixture/{z}/{y}/{x}.jpg`;
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CL_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : [])],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (/Shader Error|GL_INVALID|INVALID_OPERATION/.test(message.text())) errors.push(message.text()); });
const requests = [];
let phase = 'setup';
function observe(session, worker = null) {
  const active = new Map();
  session.on('Network.requestWillBeSent', e => {
    if (!pattern.test(e.request.url)) return;
    const item = { url: e.request.url, worker, phase, started: e.timestamp, bytes: 0, received: 0 };
    active.set(e.requestId, item);
    requests.push(item);
  });
  session.on('Network.requestServedFromCache', e => { const r = active.get(e.requestId); if (r) r.cached = true; });
  session.on('Network.responseReceived', e => {
    const r = active.get(e.requestId);
    if (r) Object.assign(r, { cached: !!(r.cached || e.response.fromDiskCache || e.response.fromPrefetchCache), ttfb: 1000 * (e.timestamp - r.started), status: e.response.status });
  });
  session.on('Network.dataReceived', e => { const r = active.get(e.requestId); if (r) r.received += e.encodedDataLength; });
  session.on('Network.loadingFinished', e => {
    const r = active.get(e.requestId);
    if (r) Object.assign(r, { bytes: e.encodedDataLength, completed: true, elapsed: 1000 * (e.timestamp - r.started) });
    active.delete(e.requestId);
  });
  session.on('Network.loadingFailed', e => {
    const r = active.get(e.requestId);
    if (r) Object.assign(r, { canceled: e.canceled, error: e.errorText });
    active.delete(e.requestId);
  });
}
const cdp = await page.context().newCDPSession(page);
observe(cdp);
await cdp.send('Network.enable');
// Network events are scoped to CDP targets. Dedicated imagery workers issue their own fetches.
let messageId = 0;
const workerSessions = new Map();
cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
  const parsed = JSON.parse(message);
  workerSessions.get(sessionId)?.get(parsed.method)?.(parsed.params);
});
cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
  if (targetInfo.type !== 'worker') return;
  const handlers = new Map();
  workerSessions.set(sessionId, handlers);
  observe({ on: (event, handler) => handlers.set(event, handler) }, sessionId);
  const send = method => cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: ++messageId, method }) });
  void send('Network.enable').finally(() => send('Runtime.runIfWaitingForDebugger')).catch(() => {});
});
await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: [{ type: 'worker' }] });

const quantiles = numbers => {
  const sorted = numbers.filter(Number.isFinite).toSorted((a, b) => a - b);
  return sorted.length
    ? [.5, .95].map(percentile => Math.round(sorted[Math.floor(sorted.length * percentile)] * 10) / 10)
    : null;
};

function networkSummary(rows) {
  const urls = new Set(rows.map(r => r.url));
  const transfers = rows.filter(r => r.completed && !r.cached && r.status !== 304 && r.bytes > 0);
  const statuses = new Map();
  const workersByUrl = new Map(), transferringWorkersByUrl = new Map();
  const countWorker = (byUrl, row) => {
    if (row.worker === null) return;
    const workers = byUrl.get(row.url) ?? new Set();
    workers.add(row.worker);
    byUrl.set(row.url, workers);
  };
  for (const row of transfers) countWorker(transferringWorkersByUrl, row);
  for (const row of rows) {
    if (row.completed && row.status === 200) countWorker(workersByUrl, row);
    const status = row.status ?? row.error ?? 'pending';
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
  return {
    ttfbP95Ms: quantiles(transfers.map(r => r.ttfb))?.[1] ?? null,
    completionP95Ms: quantiles(transfers.map(r => r.elapsed))?.[1] ?? null,
    total: rows.length, unique: urls.size, duplicate: rows.length - urls.size, transfers: transfers.length,
    urlsReadByMultipleWorkers: [...workersByUrl.values()].filter(set => set.size > 1).length,
    urlsTransferredToMultipleWorkers: [...transferringWorkersByUrl.values()].filter(set => set.size > 1).length,
    revalidated: rows.filter(r => r.status === 304).length, cached: rows.filter(r => r.cached).length,
    bytes: transfers.reduce((sum, r) => sum + r.bytes, 0), canceled: rows.filter(r => r.canceled).length,
    canceledBytes: rows.filter(r => r.canceled).reduce((sum, r) => sum + r.received, 0),
    statuses: Object.fromEntries(statuses),
  };
}
const result = { scenario, catalog, body, layer, phases: [], errors };
try {
  const viewer = new URL(base);
  viewer.searchParams.set('catalog', `test-catalogs/${catalog}`);
  await page.goto(viewer.toString(), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(body => window.renderer?.getBodyMesh(body)?.terrainManager, body, { timeout: 90_000 });
  await page.evaluate(async ({ body, scenario, layer }) => {
    const r = window.renderer, t = r.getBodyMesh(body).terrainManager;
    await r.waitForInitialAssets();
    if (scenario !== 'legacy') {
      await t.cube.source.ready;
      await t.cubeImageryLayer.ready;
    }
    window.cosmo.setPlaying(false);
    window.cosmo.untrack();
    window.cosmo.select(body);
    r.cameraController.controls.enableDamping = false;
    for (const entry of window.cosmo.getImagery(body).layers) {
      if (entry.visible && entry.id !== layer && !['wac', 'viking', 'blue-marble-cube'].includes(entry.id)) window.cosmo.setImageryVisible(body, entry.id, false);
    }
    if (t.cube) t.setDebugMode('imagery-unlit');
  }, { body, scenario, layer });
  const region = body === 'Moon' ? [25, 8] : body === 'Mars' ? [18, 77] : [36, -120];
  function pose([lat, lon, altitude, angle = 0]) {
    return page.evaluate(({ body, lat, lon, altitude, angle }) => {
      const r = window.renderer, b = r.getBodyMesh(body), t = b.terrainManager, camera = r.camera;
      const V = camera.position.constructor, la = lat * Math.PI / 180, lo = lon * Math.PI / 180;
      const d = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
      const center = b.getWorldPosition(new V());
      const world = ([x, y, z]) => new V(x, z, -y).applyQuaternion(b.mesh.quaternion);
      const up = world([-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)]);
      const radial = world(d);
      const p = center.clone().addScaledVector(radial, t.bodyRadiusKm * r.scaleFactor);
      const controls = r.cameraController.controls;
      controls.target.copy(p);
      camera.up.copy(up);
      camera.position.copy(p).addScaledVector(radial, altitude * r.scaleFactor * Math.cos(angle))
        .addScaledVector(up, altitude * r.scaleFactor * Math.sin(angle));
      camera.fov = 50;
      camera.updateProjectionMatrix();
      camera.lookAt(p);
      camera.updateMatrixWorld(true);
      window.imageryProbe = { d, center, radius: t.bodyRadiusKm * r.scaleFactor };
    }, { body, lat, lon, altitude, angle });
  }
  await pose([...region, 4000]);
  let id = layer;
  if (capabilities) {
    const section = page.locator('summary').filter({ hasText: /^\s*Imagery/ }).first();
    if (!(await section.evaluate(summary => summary.parentElement.open))) await section.click();
    await page.getByRole('button', { name: 'Add imagery', exact: true }).click();
    const picker = page.getByRole('dialog', { name: `Add imagery for ${body}`, exact: true });
    await picker.getByLabel('GetCapabilities URL').fill(capabilities);
    await picker.getByRole('button', { name: 'Find layers' }).click();
    const assumed = picker.getByText('Assumed frame', { exact: true });
    const historicalProduct = picker.getByRole('button', { name: layer, exact: true });
    await assumed.or(historicalProduct).first().waitFor();
    // The pre-refinement PR head still requires product selection and a frame checkbox.
    if (await historicalProduct.isVisible()) {
      await historicalProduct.click();
      await picker.getByLabel(/I verified that the source uses Moon/).check();
    }
    phase = 'globe';
    await picker.getByRole('button', { name: 'Add layer', exact: true }).click();
    await page.waitForFunction(body => window.cosmo.getImagery(body).layers.some(item => item.runtime), body);
    id = await page.evaluate(body => window.cosmo.getImagery(body).layers.find(item => item.runtime).id, body);
    await picker.getByRole('button', { name: 'Close', exact: true }).click();
  }
  if (template) {
    const entry = await page.evaluate(async ({ body, template, size }) => window.cosmo.addImagery(body, {
      kind: 'xyz', body, title: 'Benchmark fixture', template, tileSize: size, levels: 9, projection: 'geographic', latitudeConvention: 'planetocentric',
    }), { body, template, size: Number(process.env.IMAGERY_TILE_SIZE ?? 512) });
    id = entry.id;
  }
  assert.ok(id);
  result.renderer = await page.evaluate(() => {
    const gl = window.renderer.getContext().webglRenderer.getContext();
    return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  });
  assert.doesNotMatch(result.renderer, /swiftshader|software|llvmpipe/i);
  if (scenario !== 'legacy') {
    await page.waitForFunction(({ body, id }) => {
      const s = window.renderer.getBodyMesh(body).terrainManager.cubeImageryLayer.order.find(item => item.info.id === id);
      return s?.manifest;
    }, { body, id }, { timeout: 90_000 });
    result.source = await page.evaluate(({ body, id }) => {
      const source = window.renderer.getBodyMesh(body).terrainManager.cubeImageryLayer.order.find(s => s.info.id === id);
      return { tileSize: source.manifest.tileSize, coverage: source.virtual?.coverage, grid: source.virtual?.grid };
    }, { body, id });
    assert.equal(!!result.source.grid, scenario !== 'native');
  }
  async function measure(name, duration, relocate) {
    phase = name;
    if (relocate) await relocate();
    const row = await page.evaluate(async ({ body, id, duration }) => {
      const r = window.renderer, b = r.getBodyMesh(body), t = b.terrainManager, l = t.cubeImageryLayer;
      const layer = l?.order.find(s => s.info.id === id);
      const { d, center, radius } = window.imageryProbe;
      const eye = r.camera.position.clone();
      const V = eye.constructor, inverse = b.mesh.quaternion.clone().invert();
      const dots = [[0, 0], ...[-.65, 0, .65].flatMap(x => [-.65, 0, .65].filter(y => x || y).map(y => [x, y]))];
      const probes = dots.map(([x, y]) => {
        const ray = new V(x, y, .5).unproject(r.camera).sub(eye).normalize();
        const rel = eye.clone().sub(center), along = ray.dot(rel), h = along * along - rel.lengthSq() + radius * radius;
        if (h < 0) return null;
        const point = eye.clone().addScaledVector(ray, -along - Math.sqrt(h)).sub(center).applyQuaternion(inverse).normalize();
        return [point.x, -point.z, point.y];
      });
      probes[0] ??= d;
      const start = performance.now();
      const data = [];
      let next = 0, previous = start;
      const intervals = [];
      while (performance.now() - start < duration) {
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        intervals.push(now - previous);
        previous = now;
        if (now - start < next) continue;
        next = now - start + 100;
        const stats = l?.stats;
        const levels = probes.map(direction => {
          if (!direction || !l || !layer) return null;
          const displayed = l.sampleAt(direction).find(s => s.id === id);
          const targets = l.selectionCache.get(layer.index) ?? [];
          // Find the desired quadtree patch on the same cube face as the probe.
          const p = window.imageryAddress(direction, 30, 1, 0).address;
          const target = targets.find(a => a.face === p.face && (p.x >> (30 - a.level)) === a.x && (p.y >> (30 - a.level)) === a.y);
          return { shown: displayed?.enabled ? displayed.level : null, target: target?.level ?? null };
        });
        const view = layer?.info.view ?? window.cosmo.getImagery(body).layers.find(s => s.id === id)?.view;
        data.push({ ms: now - start, levels, waiting: stats?.waitingGroups, budget: stats?.budgetLimited,
          generated: layer?.info.requests, inFlight: stats?.inFlight, queued: stats?.queued,
          zoom: view?.zoomLevel, missing: view?.missingTiles, degraded: view?.degradedTiles, drawn: view?.drawn });
      }
      const stats = l?.stats, virtual = layer?.virtual?.stats;
      const layerRequests = Object.fromEntries((l?.order ?? []).map(s => [s.info.id, s.info.requests]));
      return { data, stats, virtual, layerRequests, p95FrameMs: intervals.sort((a, b) => a - b)[Math.floor(intervals.length * .95)] };
    }, { body, id, duration });
    result.phases.push({ name, ...row });
    const last = row.data.at(-1);
    const at = fn => Math.round(row.data.find(fn)?.ms ?? -1);
    console.log(name, JSON.stringify({
      first: at(f => f.levels[0]?.shown != null || f.drawn),
      center: at(f => f.levels[0]?.shown !== null && f.levels[0]?.target != null && f.levels[0]?.shown >= f.levels[0]?.target),
      viewport: at(f => f.levels.some(p => p?.target != null) && f.levels.every(p => p?.target == null || p.shown >= p.target)),
      last, p95FrameMs: row.p95FrameMs,
    }));
  }
  await page.evaluate(async ({ root, body, id }) => {
    const { directionToTexel, blockBoundingBox } = await import(`/@fs${root}/packages/three/src/surface/CubeImagery.ts`);
    window.imageryAddress = directionToTexel;
    const r = window.renderer, t = r.getBodyMesh(body).terrainManager, l = t.cubeImageryLayer;
    const source = l?.order.find(s => s.info.id === id);
    if (!source) return;
    const three = await import(`/@fs${root}/node_modules/three/build/three.module.js`);
    const jobs = [];
    window.imageryJobs = jobs;
    const request = l.request.bind(l);
    const requestTimes = new Map();
    l.request = (key, pinned) => {
      request(key, pinned);
      const entry = l.entries.get(key);
      if (entry?.source !== source) return;
      const { address } = entry;
      const parent = t.tiles.group.matrixWorld;
      const matrix = new three.Matrix4().multiplyMatrices(r.camera.projectionMatrix, r.camera.matrixWorldInverse).multiply(parent);
      const frustum = new three.Frustum().setFromProjectionMatrix(matrix);
      frustum.planes[4].constant = frustum.planes[5].constant = Infinity;
      const radius = t.bodyRadiusKm;
      const bounds = blockBoundingBox(address, [radius - 10, radius + 10]);
      const box = new three.Box3(new three.Vector3(...bounds.min).multiplyScalar(1000), new three.Vector3(...bounds.max).multiplyScalar(1000));
      const job = { key, address, offscreen: !frustum.intersectsBox(box), started: performance.now(), pinned };
      jobs.push(job);
      requestTimes.set(key, job);
      entry.controller?.signal.addEventListener('abort', () => { job.aborted = true; }, { once: true });
    };
    if (source.virtual) {
      const produce = source.virtual.produce.bind(source.virtual);
      source.virtual.produce = async (address, signal) => {
        // request() calls produce synchronously, then records its queue entry.
        await Promise.resolve();
        const job = requestTimes.get(`${source.index}:${address.face}/${address.level}/${address.x}/${address.y}`);
        const started = performance.now();
        const tile = await produce(address, signal);
        if (job) Object.assign(job, {
          completed: performance.now(), workerMs: performance.now() - started,
          planMs: tile.planMs, resampleMs: tile.resampleMs, wantedMatrix: tile.wantedMatrix,
          matrix: tile.matrix, reads: tile.sourceTiles, sourceFallbacks: tile.degradedTiles,
        });
        return tile;
      };
    }
    const pages = l.pages;
    if (!pages) return;
    const upload = pages.upload.bind(pages);
    pages.upload = (key, ...args) => {
      const job = requestTimes.get(key);
      const started = performance.now();
      const ok = upload(key, ...args);
      if (ok && job && job.uploaded === undefined) Object.assign(job, { uploaded: performance.now(), uploadMs: performance.now() - started });
      return ok;
    };
    const publish = pages.publish.bind(pages);
    pages.publish = cover => {
      const table = publish(cover);
      for (const page of cover) {
        if (page.source !== source.index) continue;
        const a = page.image;
        const job = requestTimes.get(`${source.index}:${a.face}/${a.level}/${a.x}/${a.y}`);
        if (job && job.published === undefined) job.published = performance.now();
      }
      return table;
    };
  }, { root: process.cwd(), body, id });
  const sampleMs = Number(process.env.IMAGERY_SAMPLE_MS ?? 5000);
  const [lat, lon] = region;
  await measure('globe', Number(process.env.IMAGERY_GLOBE_MS ?? sampleMs));
  if (scenario !== 'legacy') {
    result.workers = await page.evaluate(body => {
      const executor = window.renderer.getBodyMesh(body).terrainManager.cubeImageryLayer.executor;
      return executor?.last ?? [];
    }, body);
  }
  await measure('regional', sampleMs, () => pose([lat, lon, 160]));
  await measure('surface', sampleMs, () => pose([lat, lon, 24]));
  await measure('pan', sampleMs, () => pose([lat + 1.3, lon + 1.4, 24]));
  await measure('relocate', Number(process.env.IMAGERY_SETTLE_MS ?? sampleMs * 2), async () => {
    await pose([lat - 12, lon + 19, 24]);
    await delay(230);
    await pose([lat + 5, lon + 14, 24, .55]);
    await delay(230);
    await pose([lat - 6, lon + 7, 24]);
  });
  await measure('rotate', sampleMs, () => page.evaluate(() => {
    const r = window.renderer, controls = r.cameraController.controls, camera = r.camera;
    const toward = controls.target.clone().sub(camera.position).applyAxisAngle(camera.up, .35);
    controls.target.copy(camera.position).add(toward);
    camera.lookAt(controls.target);
    camera.updateMatrixWorld(true);
  }));
  await measure('revisit', sampleMs, () => pose([lat, lon, 24]));
  const visibility = visible => page.evaluate(({ body, id, visible }) => window.cosmo.setImageryVisible(body, id, visible), { body, id, visible });
  await visibility(false);
  await delay(400);
  await measure('toggle', sampleMs, () => visibility(true));
  const upper = await page.evaluate(({ body, id }) => {
    const layers = window.cosmo.getImagery(body).layers;
    const other = layers.findLast(entry => entry.id !== id && !entry.visible);
    if (!other) return null;
    window.cosmo.setImageryVisible(body, other.id, true);
    return other.id;
  }, { body, id });
  if (upper) {
    await measure('stack', sampleMs);
    await page.evaluate(({ body, upper }) => window.cosmo.setImageryOpacity(body, upper, .45), { body, upper });
    await measure('stack-partial', sampleMs);
    await page.evaluate(({ body, upper }) => window.cosmo.setImageryVisible(body, upper, false), { body, upper });
  }
  const jobs = await page.evaluate(() => window.imageryJobs ?? []);
  const byFace = Object.groupBy(jobs.filter(j => j.reads !== undefined), j => j.address.face);
  result.generation = {
    count: jobs.length, superseded: jobs.filter(j => j.aborted).length, offscreen: jobs.filter(j => j.offscreen && !j.pinned).length,
    sourceReads: quantiles(jobs.map(j => j.reads)),
    sourceReadsByFace: Object.fromEntries(Object.entries(byFace).map(([face, items]) => [face, quantiles(items.map(j => j.reads))])),
    workerMs: quantiles(jobs.map(j => j.workerMs)),
    planMs: quantiles(jobs.map(j => j.planMs)), resampleMs: quantiles(jobs.map(j => j.resampleMs)),
    sourceWaitAndWorkerDispatchMs: quantiles(jobs.map(j => j.workerMs - j.planMs - j.resampleMs)),
    uploadMs: quantiles(jobs.map(j => j.uploadMs)), generatedToUploadMs: quantiles(jobs.map(j => j.uploaded - j.completed)),
    uploadToPublicationMs: quantiles(jobs.map(j => j.published - j.uploaded)),
    matrices: Object.groupBy(jobs.filter(j => j.matrix !== undefined), j => `wanted ${j.wantedMatrix}, sampled ${j.matrix}`),
    upstreamFallbacks: jobs.reduce((sum, j) => sum + (j.sourceFallbacks ?? 0), 0),
  };
  for (const [key, group] of Object.entries(result.generation.matrices)) result.generation.matrices[key] = group.length;
  if (scenario === 'lola') {
    assert.ok(result.phases.some(p => p.data.some(frame => frame.levels[0]?.shown != null)),
      'No committed LOLA page at the view center');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server?.close();
  const phases = Object.groupBy(requests, request => request.phase);
  result.network = Object.fromEntries(Object.entries(phases).map(([name, rows]) => [name, networkSummary(rows)]));
  result.networkTotal = networkSummary(requests);
  console.log(JSON.stringify({ renderer: result.renderer, generation: result.generation, networkTotal: result.networkTotal, errors }));
  if (output) await writeFile(output, JSON.stringify(result, null, 2) + '\n');
}
