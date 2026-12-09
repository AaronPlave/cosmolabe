/** Acquisition-time image projection (#150) under real WebGL: the actual ObservationProjectionLayer shaders and
 * depth map, in a transformed scene (scale 1e-6, rotated and offset body, logarithmic depth), against CPU ground truth.
 *
 *   node scripts/test-image-projection-webgl.mjs        (CL_CHROMIUM=/path to override the browser)
 *   CL_PROJECTION_OUTPUT=/tmp/image-projection selects the JSON/PNG directory.
 *
 * The projected image encodes each pixel's own (sample, line) in red/green, so reading the framebuffer back measures
 * registration directly in image pixels. Checks:
 *   1. globe: registration against the pinhole projection of the CPU surface point; limb/backside rejection
 *      (no image beyond the acquisition limb, no gap on the visible side);
 *   2. concave mesh: a wall occludes part of the ground from the acquisition camera; the occluded ground carries no
 *      image, judged by CpuMeshSurface ray casts (the PhysicalSurface contract);
 *   3. stable placement: rotating and moving the body (playback advancing) and changing the simulation clock leaves
 *      the image on the same body-fixed points; a display window hides it without moving it;
 *   4. several observations: budgeted residency, eviction, in-flight cancellation, opacity/visibility, teardown;
 *   5. cost: texture and depth bytes, draw calls, frame time with 0 and 4 projections.
 * Software WebGL is repeatable acceptance evidence, not a hardware benchmark.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = process.env.CL_PROJECTION_OUTPUT ?? '/tmp/image-projection';
await mkdir(output, { recursive: true });
const server = await createServer({
  configFile: false, root, logLevel: 'warn', server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
  resolve: { alias: { '@cosmolabe/core': `${root}packages/core/src/index.ts` } },
});
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="256" height="256"></canvas><script type="module">
    import * as THREE from 'three';
    import { ObservationProjectionLayer } from '/packages/three/src/surface/ObservationProjectionLayer.ts';
    import { CpuMeshSurface } from '/packages/three/src/surface/CpuMeshSurface.ts';
    import { createImageProjection, lookAtCameraToTarget, projectTargetPoint } from '/packages/core/src/observations/ImageProjection.ts';
    window.projectionTest = { THREE, ObservationProjectionLayer, CpuMeshSurface, createImageProjection, lookAtCameraToTarget, projectTargetPoint };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});

let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.projectionTest, null, { timeout: 60_000 });
  const result = await page.evaluate(async () => {
    const { THREE, ObservationProjectionLayer, CpuMeshSurface, createImageProjection, lookAtCameraToTarget, projectTargetPoint } = window.projectionTest;
    const SCALE = 1e-6, SIZE = 256, IMG = 256;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true, logarithmicDepthBuffer: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.autoClear = false;
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    const flush = () => new Promise(r => setTimeout(r, 0));

    // Image whose pixel (s, l) is red = s, green = l (one 8-bit level per pixel), blue = 255.
    const codedImage = (w = IMG, h = IMG) => {
      const data = new Uint8Array(w * h * 4);
      for (let l = 0; l < h; l++) for (let s = 0; s < w; s++) data.set([s * 255 / (w - 1), l * 255 / (h - 1), 255, 255], 4 * (l * w + s));
      return { width: w, height: h, source: data };
    };
    // sRGB-encoded texels come back sRGB-encoded through a linear blend: decode only where the pixel is unblended.
    const camera = (fx = 300) => ({ kind: 'pinhole', widthPx: IMG, heightPx: IMG, focalLengthPx: [fx, fx], principalPointPx: [IMG / 2, IMG / 2], calibration: { source: 'synthetic' } });

    /** A fake BodyMesh: geometry in body-fixed km, drawn at `position` with `rotation` and SCALE. */
    function makeBody(name, geometryType, geometry, frame) {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0x000000, side: geometryType === 'Globe' ? THREE.FrontSide : THREE.DoubleSide }));
      const group = new THREE.Group();
      group.add(mesh);
      const body = {
        body: { name, geometryType }, visible: true, position: new THREE.Vector3(), rotation: new THREE.Quaternion(), bodyFixedFrame: frame,
        mesh: geometryType === 'Globe' ? mesh : new THREE.Object3D(), terrainTileGroup: null, modelContainer: geometryType === 'Globe' ? null : group,
        getDskMeshes: () => [], getSurfaceOverlays: () => [],
        bodyToWorldQuaternion(out) { return out.copy(this.rotation); },
        place(position, rotation) {
          this.position.copy(position); this.rotation.copy(rotation);
          const target = geometryType === 'Globe' ? mesh : group;
          target.position.copy(position); target.quaternion.copy(rotation); target.scale.setScalar(SCALE);
          target.updateMatrixWorld(true);
        },
        root: geometryType === 'Globe' ? mesh : group,
      };
      return body;
    }

    function setup(body, eye, look) {
      const scene = new THREE.Scene();
      scene.add(body.root);
      const cam = new THREE.PerspectiveCamera(40, 1, 1e-9, 1);
      const toWorld = (p) => new THREE.Vector3(...p).applyQuaternion(body.rotation).multiplyScalar(SCALE).add(body.position);
      cam.position.copy(toWorld(eye));
      cam.up.set(0, 0, 1).applyQuaternion(body.rotation);
      cam.lookAt(toWorld(look));
      cam.updateMatrixWorld(true);
      return { scene, cam };
    }

    function draw(layer, body, scene, cam) {
      renderer.setRenderTarget(null);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(scene, cam);
      layer.begin();
      layer.render(renderer, cam, [body]);
      layer.end();
      const px = new Uint8Array(SIZE * SIZE * 4);
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    }

    /** Body-fixed ray through a screen pixel (x right, y up from the bottom, as readPixels). */
    function screenRay(body, cam, x, y) {
      const ndc = new THREE.Vector3((x + 0.5) / SIZE * 2 - 1, (y + 0.5) / SIZE * 2 - 1, 0.5).unproject(cam);
      const inv = new THREE.Quaternion().copy(body.rotation).invert();
      const o = cam.position.clone().sub(body.position).divideScalar(SCALE).applyQuaternion(inv);
      const d = ndc.sub(cam.position).applyQuaternion(inv).normalize();
      return { o, d };
    }

    const srgbToLinear = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    const linearToSrgb = (c) => c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    void srgbToLinear; void linearToSrgb;

    /** Compare a frame against CPU truth: `truth(o, d)` returns the body-fixed hit, `visibleFromAcq(p)` the occlusion verdict. */
    function score(px, body, cam, projection, hitOf, visibleFromAcq) {
      let projected = 0, falseImage = 0, missingImage = 0, checked = 0, edge = 0;
      const regErrors = [];
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const i = 4 * (y * SIZE + x);
        const drawn = px[i + 2] > 128;
        const { o, d } = screenRay(body, cam, x, y);
        const hit = hitOf([o.x, o.y, o.z], [d.x, d.y, d.z]);
        if (!hit) continue;
        const proj = projectTargetPoint(projection, hit);
        const onImage = !!proj && proj.onDetector;
        const expected = onImage && visibleFromAcq(hit);
        // A one-pixel band where the expected answer flips is boundary, not error.
        const neighbourDisagree = (() => {
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
            const r = screenRay(body, cam, x + dx * 1.5, y + dy * 1.5);
            const h = hitOf([r.o.x, r.o.y, r.o.z], [r.d.x, r.d.y, r.d.z]);
            const q = h && projectTargetPoint(projection, h);
            if (!h || (!!q && q.onDetector && visibleFromAcq(h)) !== expected) return true;
          }
          return false;
        })();
        checked++;
        if (neighbourDisagree) { edge++; continue; }
        if (drawn && !expected) falseImage++;
        if (!drawn && expected) missingImage++;
        if (drawn && expected) {
          projected++;
          // Decode the sRGB-stored code and compare with the exact projection.
          const s = px[i] / 255 * (IMG - 1) + 0.5, l = px[i + 1] / 255 * (IMG - 1) + 0.5;
          regErrors.push(Math.hypot(s - proj.sample, l - proj.line));
        }
      }
      regErrors.sort((a, b) => a - b);
      return {
        checked, edge, projected, falseImage, missingImage,
        registrationPx: { median: regErrors[regErrors.length >> 1] ?? null, p95: regErrors[Math.floor(regErrors.length * 0.95)] ?? null, max: regErrors.at(-1) ?? null },
      };
    }

    const results = { gpu };

    // ── 1. Globe: limb rejection and registration ─────────────────────────────
    {
      const R = 1000;
      const sphere = (o, d) => {
        const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], c = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - R * R, disc = b * b - c;
        if (disc < 0) return null;
        const t = -b - Math.sqrt(disc);
        return t < 0 ? null : [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
      };
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(R, 512, 256).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(3, -2, 5), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, -0.7, 1.1)));
      // Acquisition camera over +X, aimed off-centre so the limb crosses the image.
      const C = [2600, 300, 400];
      const projection = createImageProjection({
        id: 'globe', provenance: 'simulated', camera: camera(180),
        pose: { target: 'TESTWORLD', frame: 'IAU_TESTWORLD', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
          cameraToTarget: lookAtCameraToTarget(C, [300, 600, 200], [0, 0, 1]), correction: 'NONE', source: 'explicit' },
      });
      const layer = new ObservationProjectionLayer(SCALE, { maxDepthSize: 1024 });
      layer.add({ projection, image: { kind: 'image', image: codedImage() } });
      await flush();
      const visible = (p) => { // nearest sphere hit from the acquisition camera is p itself
        const d = [p[0] - C[0], p[1] - C[1], p[2] - C[2]], n = Math.hypot(...d);
        const h = sphere(C, d.map(v => v / n));
        return !!h && Math.hypot(h[0] - p[0], h[1] - p[1], h[2] - p[2]) < 1e-3;
      };
      // Viewer well off the acquisition direction, so the acquisition limb is in view.
      const { scene, cam } = setup(body, [1500, 2600, 1200], [400, 300, 100]);
      const px = draw(layer, body, scene, cam);
      results.globe = { ...score(px, body, cam, projection, sphere, visible), status: layer.status('globe'), metrics: layer.metrics };
      results.globePng = canvas.toDataURL('image/png');

      // ── 3. Stable placement: move/rotate the body and advance the clock ──
      body.place(new THREE.Vector3(-7, 4, 1), new THREE.Quaternion().setFromEuler(new THREE.Euler(-1.2, 0.3, 2.5)));
      layer.setTime(1e9);
      const moved = setup(body, [1500, 2600, 1200], [400, 300, 100]);
      const px2 = draw(layer, body, moved.scene, moved.cam);
      results.globeMoved = { ...score(px2, body, moved.cam, projection, sphere, visible), depthRendersTotal: layer.metrics.depthRendersTotal };
      layer.setDisplayWindow('globe', { startEt: 0, endEt: 1e8 });
      const px3 = draw(layer, body, moved.scene, moved.cam);
      let blue = 0;
      for (let i = 2; i < px3.length; i += 4) if (px3[i] > 128) blue++;
      results.displayWindow = { drawnPixels: blue, display: layer.status('globe').display };
      layer.dispose();
    }

    // ── 2. Concave mesh: a wall shadows ground from the acquisition camera ───
    {
      // Ground 20 × 20 km grid at z = 0 plus a 6 km-tall wall at x = 0 (body-fixed km), winding outward/up.
      const positions = [], indices = [];
      const N = 40, half = 10;
      for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) positions.push(-half + 2 * half * i / N, -half + 2 * half * j / N, 0);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i, b = a + 1, c = a + N + 1, d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
      const base = positions.length / 3;
      // Wall: two faces (x = ±0.25), y ∈ [-6, 6], z ∈ [0, 6], plus its top.
      const wall = [[-0.25, -6, 0], [-0.25, 6, 0], [-0.25, 6, 6], [-0.25, -6, 6], [0.25, -6, 0], [0.25, 6, 0], [0.25, 6, 6], [0.25, -6, 6]];
      for (const v of wall) positions.push(...v);
      for (const [a, b, c] of [[0, 3, 2], [0, 2, 1], [4, 5, 6], [4, 6, 7], [3, 7, 6], [3, 6, 2]]) indices.push(base + a, base + b, base + c);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setIndex(indices);
      geometry.computeVertexNormals();
      const meta = { bodyId: 'BOWL', frame: 'BOWL_FIXED', source: { id: 'fixture', kind: 'mesh' }, shape: { kind: 'mesh' }, coverage: 'complete-product' };
      const cpu = new CpuMeshSurface(meta, { positionsKm: new Float64Array(positions), indices: new Uint32Array(indices) }, { meshDeviationBoundKm: 0 });
      const cast = (o, d, far = 1e6) => {
        const r = cpu.intersectRay({ origin: { xKm: o[0], yKm: o[1], zKm: o[2] }, direction: d, nearKm: 0, farKm: far }, { maxMeshErrorKm: 0 });
        return r.kind === 'hit' ? [r.position.xKm, r.position.yKm, r.position.zKm] : null;
      };
      const body = makeBody('BOWL', 'Mesh', geometry, 'BOWL_FIXED');
      body.place(new THREE.Vector3(1, 2, -3), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.5, -0.9)));
      // Low acquisition sun-like geometry from −X: the wall hides the ground just east of it.
      const C = [-30, 0, 12];
      const projection = createImageProjection({
        id: 'bowl', provenance: 'simulated', camera: camera(160),
        pose: { target: 'BOWL', frame: 'BOWL_FIXED', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
          cameraToTarget: lookAtCameraToTarget(C, [3, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit' },
      });
      const layer = new ObservationProjectionLayer(SCALE);
      layer.add({ projection, image: { kind: 'image', image: codedImage() } });
      await flush();
      const visible = (p) => {
        const d = [p[0] - C[0], p[1] - C[1], p[2] - C[2]], n = Math.hypot(...d);
        const h = cast(C, d.map(v => v / n));
        return !!h && Math.hypot(h[0] - p[0], h[1] - p[1], h[2] - p[2]) < 1e-3 * n;
      };
      // Viewer from above and east, sees the occluded strip behind the wall.
      const { scene, cam } = setup(body, [12, -14, 30], [3, 0, 0]);
      const px = draw(layer, body, scene, cam);
      const s = score(px, body, cam, projection, (o, d) => cast(o, d), visible);
      // How much ground the wall actually hides in this view (CPU), so the check is not vacuous.
      let occludedInView = 0;
      for (let y = 0; y < SIZE; y += 2) for (let x = 0; x < SIZE; x += 2) {
        const { o, d } = screenRay(body, cam, x, y);
        const h = cast([o.x, o.y, o.z], [d.x, d.y, d.z]);
        if (!h) continue;
        const q = projectTargetPoint(projection, h);
        if (q && q.onDetector && !visible(h)) occludedInView++;
      }
      results.concave = { ...s, occludedInViewSampled: occludedInView, status: layer.status('bowl') };
      results.concavePng = canvas.toDataURL('image/png');
      layer.dispose();
    }

    // ── 4/5. Several observations: budget, eviction, cancellation, cost ──────
    {
      const R = 1000;
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(R, 256, 128).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(0, 0, 0), new THREE.Quaternion());
      const { scene, cam } = setup(body, [3000, 600, 900], [0, 0, 0]);
      const bytes = IMG * IMG * 4 * 4 / 3;
      const layer = new ObservationProjectionLayer(SCALE, { maxResidentBytes: Math.ceil(3 * bytes) + 16, maxDepthSize: 512 });
      const make = (id, lon) => {
        const C = [2500 * Math.cos(lon), 2500 * Math.sin(lon), 300];
        return createImageProjection({ id, provenance: 'simulated', camera: camera(250),
          pose: { target: 'TESTWORLD', frame: 'IAU_TESTWORLD', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
            cameraToTarget: lookAtCameraToTarget(C, [0, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit' } });
      };
      const time = (frames) => {
        const t0 = performance.now();
        for (let i = 0; i < frames; i++) draw(layer, body, scene, cam);
        gl.finish();
        return (performance.now() - t0) / frames;
      };
      const baseline = time(5);
      for (let i = 0; i < 4; i++) layer.add({ projection: make(`obs${i}`, (i - 1.5) * 0.25), image: { kind: 'image', image: codedImage() }, opacity: 0.6 });
      await flush();
      const afterAdd = layer.statuses().map(s => [s.id, s.state, s.reason ?? null]);
      draw(layer, body, scene, cam);
      const drawCalls = layer.metrics.drawCalls;
      const loaded = time(5);
      const steady = layer.metrics.depthRenders; // a steady view re-renders no depth maps
      // Hide one; a fourth that was refused for budget then loads by evicting it.
      layer.setVisible('obs0', false);
      await flush();
      const afterHide = layer.statuses().map(s => [s.id, s.state, s.reason ?? null]);
      // In-flight cancellation on removal.
      let aborted = false, release;
      layer.add({ projection: make('slow', 0), image: { kind: 'loader', load: (signal) => new Promise((resolve) => { release = resolve; signal.addEventListener('abort', () => { aborted = true; }); }) } });
      const slowState = layer.status('slow').state;
      layer.remove('slow');
      release(codedImage());
      await flush();
      // Wrong-size image is refused, not stretched.
      layer.add({ projection: make('wrong', 0.1), image: { kind: 'image', image: codedImage(128, 128) } });
      await flush();
      const wrong = layer.status('wrong');
      // Opacity 0 draws nothing for that projection; teardown frees everything.
      const metricsBefore = layer.metrics;
      layer.dispose();
      results.multi = {
        afterAdd, afterHide, slowState, abortedOnRemove: aborted, wrong: [wrong.state, wrong.reason],
        drawCalls, steadyDepthRenders: steady, metricsBefore, metricsAfterDispose: layer.metrics,
        frameMs: { baseline, fourProjections: loaded }, texturesAfterDispose: renderer.info.memory.textures,
      };
    }
    return results;
  });

  const write = async (name, dataUrl) => writeFile(`${output}/${name}`, Buffer.from(dataUrl.split(',')[1], 'base64'));
  await write('globe.png', result.globePng);
  await write('concave.png', result.concavePng);
  delete result.globePng; delete result.concavePng;
  await writeFile(`${output}/results.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));

  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback/i.test(e)), [], 'no console errors');
  const { globe, globeMoved, concave, multi, displayWindow } = result;
  // 1. Globe
  assert.ok(globe.projected > 2000, 'globe: a substantial projected area');
  assert.ok(globe.falseImage <= 0.002 * globe.checked, `globe: image beyond the limb (${globe.falseImage})`);
  assert.ok(globe.missingImage <= 0.002 * globe.checked, `globe: gaps on the visible side (${globe.missingImage})`);
  assert.ok(globe.registrationPx.p95 < 1.5, `globe registration p95 ${globe.registrationPx.p95} px`);
  // 3. Stable placement
  assert.ok(globeMoved.registrationPx.p95 < 1.5 && globeMoved.falseImage <= 0.002 * globeMoved.checked, 'placement is body-fixed');
  assert.equal(globeMoved.depthRendersTotal, 1, 'moving the body does not re-render the body-fixed depth map');
  assert.equal(displayWindow.drawnPixels, 0, 'outside its display window the image is hidden');
  assert.equal(displayWindow.display, 'outside-display-window');
  // 2. Concave occlusion
  assert.ok(concave.occludedInViewSampled > 200, 'the wall hides a visible strip of ground');
  assert.ok(concave.falseImage <= 0.003 * concave.checked, `concave: image on occluded ground (${concave.falseImage})`);
  assert.ok(concave.missingImage <= 0.003 * concave.checked, `concave: gaps on visible ground (${concave.missingImage})`);
  assert.ok(concave.registrationPx.p95 < 1.5, `concave registration p95 ${concave.registrationPx.p95} px`);
  // 4. Several observations
  assert.deepEqual(multi.afterAdd.map(s => s[1]), ['ready', 'ready', 'ready', 'unavailable']);
  assert.equal(multi.afterAdd[3][2], 'budget');
  assert.deepEqual(multi.afterHide.map(s => s[1]), ['evicted', 'ready', 'ready', 'ready']);
  assert.equal(multi.slowState, 'loading');
  assert.equal(multi.abortedOnRemove, true);
  assert.deepEqual(multi.wrong, ['unavailable', 'calibration-mismatch']);
  assert.equal(multi.steadyDepthRenders, 0);
  assert.equal(multi.metricsAfterDispose.residentImageBytes, 0);
  assert.equal(multi.metricsAfterDispose.depthBytes, 0);
  console.log(`\nimage projection WebGL acceptance passed (${result.gpu}); output in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
