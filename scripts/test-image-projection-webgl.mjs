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
 *   4. several observations: budgeted residency, eviction (GPU copies freed, checked against the renderer's own
 *      allocation counts over repeated cycles), in-flight cancellation, display windows driving loads, teardown;
 *   5. stale occlusion: a geometry change beyond the per-frame depth budget gates the drape (`occlusion-pending`)
 *      and refreshes least-recently-refreshed first;
 *   6. a multi-group (multi-material) irregular mesh keeps every group as an occluder;
 *   7. a site overlay (display-only high-resolution tiles) whose crater lies below the coarse globe is draped and
 *      occluded against its own surface, not the globe it replaces;
 *   8. cost: texture and depth bytes, draw calls, frame time with 0/1/4/8 projections on a detailed globe.
 * Software WebGL (default) is repeatable acceptance evidence; CL_PROJECTION_GPU=hardware runs on the machine's GPU.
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
    import { SceneBuffer } from '/packages/three/src/SceneBuffer.ts';
    import { CpuMeshSurface } from '/packages/three/src/surface/CpuMeshSurface.ts';
    import { createImageProjection, lookAtCameraToTarget, projectTargetPoint } from '/packages/core/src/observations/ImageProjection.ts';
    window.projectionTest = { THREE, ObservationProjectionLayer, SceneBuffer, CpuMeshSurface, createImageProjection, lookAtCameraToTarget, projectTargetPoint };
  </script>`);
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});

let browser;
try {
  await server.listen();
  const hardware = process.env.CL_PROJECTION_GPU === 'hardware';
  browser = await chromium.launch({
    executablePath: process.env.CL_CHROMIUM || undefined, headless: !hardware,
    args: hardware ? ['--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text());
    else if (m.text().startsWith('[section]')) console.error(m.text(), `${((Date.now() - started) / 1000).toFixed(0)} s`);
  });
  const started = Date.now();
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.projectionTest, null, { timeout: 60_000 });
  // Sections other than the globe check exact occlusion geometry, including grazing walls, so their layers
  // turn the grazing gate off (`minAcquisitionFacing: 0`); the globe section checks the gate itself.
  // CL_SECTIONS=7,9 runs only those sections (1, 2, 4 = 3–6, 7, 8, 9, 10); default all.
  const sections = process.env.CL_SECTIONS?.split(',').map(x => x.trim()) ?? null;
  const benchRadialK1 = Number(process.env.CL_BENCH_RADIAL_K1 ?? 0);
  const result = await page.evaluate(async ({ sections, benchRadialK1 }) => {
    const want = (k) => !sections || sections.includes(k);
    const { THREE, ObservationProjectionLayer, SceneBuffer, CpuMeshSurface, createImageProjection, lookAtCameraToTarget, projectTargetPoint } = window.projectionTest;
    const SCALE = 1e-6, SIZE = 256, IMG = 256;
    const canvas = document.querySelector('canvas');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true, logarithmicDepthBuffer: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.autoClear = false;
    const gl = renderer.getContext();
    // As the viewer draws: into the scene buffer, then shown once.
    const sceneBuffer = new SceneBuffer(renderer, { samples: 0 });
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
        getDskMeshes: () => [], getDskDepthMeshes: () => [], getSurfaceOverlays: () => [],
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
      sceneBuffer.bind();
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(scene, cam);
      layer.begin();
      layer.render(renderer, cam, [body]);
      layer.end();
      sceneBuffer.present();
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
    // stride > 1 samples every stride-th pixel on each axis (for CPU truth from large meshes).
    // `ambiguous(p)`, optional: hits whose expected answer is a matter of degree (the grazing gate's fade band), skipped.
    function score(px, body, cam, projection, hitOf, visibleFromAcq, stride = 1, ambiguous = null) {
      let projected = 0, falseImage = 0, missingImage = 0, checked = 0, edge = 0;
      const regErrors = [];
      for (let y = 0; y < SIZE; y += stride) for (let x = 0; x < SIZE; x += stride) {
        const i = 4 * (y * SIZE + x);
        const drawn = px[i + 2] > 128;
        const { o, d } = screenRay(body, cam, x, y);
        const hit = hitOf([o.x, o.y, o.z], [d.x, d.y, d.z]);
        if (!hit || ambiguous?.(hit)) continue;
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

    console.info('[section] 1. Globe');
    // ── 1. Globe: limb rejection and registration ─────────────────────────────
    if (want('1')) {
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
      // Cosine of the emission angle at p from the acquisition camera.
      const facing = (p) => { const d = [C[0] - p[0], C[1] - p[1], C[2] - p[2]], n = Math.hypot(...d); return (p[0] * d[0] + p[1] * d[1] + p[2] * d[2]) / (R * n); };
      const gate = layer.minAcquisitionFacing;
      const visible = (p) => { // nearest sphere hit from the acquisition camera is p itself, and not too grazing
        const d = [p[0] - C[0], p[1] - C[1], p[2] - C[2]], n = Math.hypot(...d);
        const h = sphere(C, d.map(v => v / n));
        return !!h && Math.hypot(h[0] - p[0], h[1] - p[1], h[2] - p[2]) < 1e-3 && facing(p) > gate;
      };
      // The gate's fade band (and the tessellated sphere's facet normals near it) is neither drawn nor gated outright.
      const fading = (p) => { const f = facing(p); return f > gate - 0.02 && f < gate + 0.12; };
      // Viewer well off the acquisition direction, so the acquisition limb is in view.
      const { scene, cam } = setup(body, [1500, 2600, 1200], [400, 300, 100]);
      const px = draw(layer, body, scene, cam);
      results.globe = { ...score(px, body, cam, projection, sphere, visible, 1, fading), status: layer.status('globe'), metrics: layer.metrics };
      // The grazing gate: an annulus inside the acquisition limb that is visible but not drawn.
      results.globe.gated = (() => { let n = 0, drawnThere = 0;
        for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
          const { o, d } = screenRay(body, cam, x, y), h = sphere([o.x, o.y, o.z], [d.x, d.y, d.z]);
          if (!h) continue;
          const q = projectTargetPoint(projection, h), f = facing(h);
          if (!q?.onDetector || !(f > 0.02 && f < gate - 0.02)) continue;
          n++; if (px[4 * (y * SIZE + x) + 2] > 128) drawnThere++;
        }
        return { pixels: n, drawn: drawnThere }; })();
      results.globePng = canvas.toDataURL('image/png');
      // A view that draws only part of the buffer (an inset, or the one pixel of a frame nobody sees) keeps the images inside it.
      results.scissored = (() => {
        const part = [SIZE / 4, SIZE / 4, SIZE / 2, SIZE / 2], out = { inside: 0, differs: 0, outside: 0 };
        sceneBuffer.bind(); renderer.clear(true, true, true);
        renderer.setScissor(...part); renderer.setScissorTest(true); sceneBuffer.bind(); // which takes the scissor over
        renderer.render(scene, cam); layer.begin(); layer.render(renderer, cam, [body]); layer.end();
        out.kept = renderer.getScissorTest(); renderer.setScissorTest(false); sceneBuffer.present();
        const got = new Uint8Array(SIZE * SIZE * 4); gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, got);
        for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
          const i = 4 * (y * SIZE + x), within = x >= part[0] && x < part[0] + part[2] && y >= part[1] && y < part[1] + part[3];
          if (!within) out.outside += got[i + 2] > 0;
          else { out.inside += got[i + 2] > 128; out.differs += [0, 1, 2].some(c => got[i + c] !== px[i + c]); }
        }
        return out;
      })();

      // A curved detector boundary and corrected sampling share one rectilinear
      // occlusion pass. Use enough distortion to catch a pinhole-only shader.
      const distorted = createImageProjection({
        ...projection, id: 'radial-globe',
        camera: { ...projection.camera, radialK1: 0.14, principalPointPx: [124, 111] },
      });
      const distortedLayer = new ObservationProjectionLayer(SCALE, { maxDepthSize: 1024 });
      distortedLayer.add({ projection: distorted, image: { kind: 'image', image: codedImage() } });
      await flush();
      results.radialGlobe = score(draw(distortedLayer, body, scene, cam), body, cam, distorted, sphere, visible, 1, fading);
      distortedLayer.dispose();

      // ── 3. Stable placement: move/rotate the body and advance the clock ──
      body.place(new THREE.Vector3(-7, 4, 1), new THREE.Quaternion().setFromEuler(new THREE.Euler(-1.2, 0.3, 2.5)));
      layer.setTime(1e9);
      const moved = setup(body, [1500, 2600, 1200], [400, 300, 100]);
      const px2 = draw(layer, body, moved.scene, moved.cam);
      results.globeMoved = { ...score(px2, body, moved.cam, projection, sphere, visible, 1, fading), depthRendersTotal: layer.metrics.depthRendersTotal };
      layer.setDisplayWindow('globe', { startEt: 0, endEt: 1e8 });
      const px3 = draw(layer, body, moved.scene, moved.cam);
      let blue = 0;
      for (let i = 2; i < px3.length; i += 4) if (px3[i] > 128) blue++;
      results.displayWindow = { drawnPixels: blue, display: layer.status('globe').display };
      layer.dispose();
    }

    console.info('[section] 2. Concave');
    // ── 2. Concave mesh: a wall shadows ground from the acquisition camera ───
    if (want('2')) {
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
      // Two groups, as a multi-material model would have: the wall must still occlude (only terrain tiles
      // treat later groups as skirts).
      geometry.addGroup(0, N * N * 6, 0);
      geometry.addGroup(N * N * 6, indices.length - N * N * 6, 1);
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
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0 });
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
      results.concave = { ...s, occludedInViewSampled: occludedInView, groups: geometry.groups.length, status: layer.status('bowl') };
      results.concavePng = canvas.toDataURL('image/png');

      // ── 2b. The same shape as an imported art model, drawn the way UniverseRenderer draws models: layer 1,
      // after a depth clear, standard depth with a tight near/far and no logarithmic-depth chunks. The drape
      // must be drawn in that pass (renderModels); drawn in the main pass, the model would paint over it.
      const modelMaterial = new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide });
      modelMaterial.onBeforeCompile = (shader) => {
        for (const k of ['vertexShader', 'fragmentShader']) {
          shader[k] = shader[k].replace('#include <logdepthbuf_pars_vertex>', '').replace('#include <logdepthbuf_vertex>', '')
            .replace('#include <logdepthbuf_pars_fragment>', '').replace('#include <logdepthbuf_fragment>', '');
        }
      };
      modelMaterial.customProgramCacheKey = () => 'test-model-nologdepth';
      body.root.traverse(o => { if (o.isMesh) { o.layers.set(1); o.material = modelMaterial; } });
      const modelFrame = (modelPass) => {
        sceneBuffer.bind();
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, true, true);
        cam.layers.set(0);
        renderer.render(scene, cam);
        layer.begin();
        layer.render(renderer, cam, [body]);
        const [near, far] = [cam.near, cam.far];
        cam.near = 1e-6; cam.far = 1e-3; cam.updateProjectionMatrix();
        cam.layers.set(1);
        renderer.clearDepth();
        renderer.render(scene, cam);
        if (modelPass) layer.renderModels(renderer, cam);
        cam.near = near; cam.far = far; cam.updateProjectionMatrix();
        cam.layers.enableAll();
        layer.end();
        sceneBuffer.present();
        const out = new Uint8Array(SIZE * SIZE * 4);
        gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, out);
        return out;
      };
      const pxModel = modelFrame(true);
      const sm = score(pxModel, body, cam, projection, (o, d) => cast(o, d), visible, 2);
      const statusModel = layer.status('bowl');
      let controlDrawn = 0;
      const pxControl = modelFrame(false);
      for (let i = 0; i < SIZE * SIZE; i++) if (pxControl[4 * i + 2] > 128) controlDrawn++;
      results.concaveModel = { ...sm, display: statusModel.display, controlDrawnWithoutModelPass: controlDrawn };
      results.concaveModelPng = canvas.toDataURL('image/png');
      layer.dispose();
    }

    console.info('[section] 4/5. Several');
    // ── 4/5. Several observations: budget, eviction, cancellation, cost ──────
    if (want('4')) {
      const R = 1000;
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(R, 256, 128).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(0, 0, 0), new THREE.Quaternion());
      const { scene, cam } = setup(body, [3000, 600, 900], [0, 0, 0]);
      const bytes = IMG * IMG * 4 * 4 / 3;
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxResidentBytes: Math.ceil(3 * bytes) + 16, maxDepthSize: 512 });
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
      // Loader sources: reloadable, so evictable (host 'image' pixels are never evicted).
      const loaded = () => ({ kind: 'loader', load: async () => codedImage() });
      for (let i = 0; i < 4; i++) layer.add({ projection: make(`obs${i}`, (i - 1.5) * 0.25), image: loaded(), opacity: 0.6 });
      await flush();
      const afterAdd = layer.statuses().map(s => [s.id, s.state, s.reason ?? null]);
      draw(layer, body, scene, cam);
      const drawCalls = layer.metrics.drawCalls;
      const loadedMs = time(5);
      const steady = layer.metrics.depthRenders; // a steady view re-renders no depth maps
      // Hide one; a fourth that was refused for budget then loads by evicting it.
      layer.setVisible('obs0', false);
      await flush();
      const afterHide = layer.statuses().map(s => [s.id, s.state, s.reason ?? null]);
      draw(layer, body, scene, cam);
      const evictedGpu = (({ textureBytes, depthBytes }) => ({ textureBytes, depthBytes }))(layer.status('obs0'));
      const gpuAfterEvict = { ...layer.metrics, rendererTextures: renderer.info.memory.textures };

      // Stale occlusion: new surface geometry, one depth render per frame for three drawn projections.
      const staleLayer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxDepthSize: 256, maxDepthRendersPerFrame: 1 });
      for (let i = 0; i < 3; i++) staleLayer.add({ projection: make(`s${i}`, (i - 1) * 0.25), image: { kind: 'image', image: codedImage() } });
      await flush();
      for (let i = 0; i < 3; i++) draw(staleLayer, body, scene, cam); // all three maps built
      const oldGeometry = body.root.geometry;
      body.root.geometry = new THREE.SphereGeometry(R, 200, 100).rotateX(Math.PI / 2);
      const staleFrames = [];
      for (let f = 0; f < 3; f++) {
        draw(staleLayer, body, scene, cam);
        staleFrames.push(staleLayer.statuses().map(s => s.display));
      }
      oldGeometry.dispose();
      staleLayer.dispose();

      // Repeated hide / show / replace / remove cycles return the renderer to the same allocations.
      draw(layer, body, scene, cam);
      const texturesBeforeCycles = renderer.info.memory.textures;
      for (let c = 0; c < 4; c++) {
        layer.setVisible('obs1', false); draw(layer, body, scene, cam);
        layer.setVisible('obs1', true); await flush(); draw(layer, body, scene, cam);
        layer.replace({ projection: make('obs2', -0.125), image: loaded(), opacity: 0.6 });
        await flush(); draw(layer, body, scene, cam);
      }
      const texturesAfterCycles = renderer.info.memory.textures;

      // Display windows govern loading: an observation outside its window is not fetched.
      let windowLoads = 0;
      layer.remove('obs3');
      layer.add({ projection: make('later', 0.3), display: { startEt: 5e8 }, image: { kind: 'loader', load: async () => { windowLoads++; return codedImage(); } } });
      await flush();
      const windowBefore = [layer.status('later').state, windowLoads];
      layer.setTime(6e8);
      await flush();
      const windowAfter = [layer.status('later').state, windowLoads];
      layer.setTime(0);
      layer.remove('later');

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
      sceneBuffer.dispose(); // The count below includes its textures; the next `bind` makes new ones.
      results.multi = {
        afterAdd, afterHide, evictedGpu, gpuAfterEvict, staleFrames, texturesBeforeCycles, texturesAfterCycles, windowBefore, windowAfter, slowState, abortedOnRemove: aborted, wrong: [wrong.state, wrong.reason],
        drawCalls, steadyDepthRenders: steady, metricsBefore, metricsAfterDispose: layer.metrics,
        frameMs: { baseline, fourProjections: loadedMs }, texturesAfterDispose: renderer.info.memory.textures,
      };
    }

    console.info('[section] 7. Site overlay');
    // ── 7. Site overlay: a high-resolution crater lying below the coarse globe ─
    if (want('7')) {
      const R = 1000;
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(R, 256, 128).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(2, 1, -1), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.2, -0.4)));
      // Site local frame in metres: z up along body +X, origin on the sphere (a SiteMeshConfig-style rigid m→km transform).
      const siteToBody = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0))
        .scale(new THREE.Vector3(0.001, 0.001, 0.001)).setPosition(R, 0, 0);
      // Crater bowl, 2 km deep and 8 km in radius, in a 20 km patch: its floor is far below the globe sphere.
      const M = 80, H = 10000, pos = [], idx = [];
      for (let j = 0; j <= M; j++) for (let i = 0; i <= M; i++) {
        const x = -H + 2 * H * i / M, y = -H + 2 * H * j / M, rho = Math.hypot(x, y) / 8000;
        pos.push(x, y, rho < 1 ? -2000 * (1 - rho * rho) : 0);
      }
      for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) {
        const a = j * (M + 1) + i, b = a + 1, c = a + M + 1, d = c + 1;
        idx.push(a, b, d, a, d, c);
      }
      const siteGeometry = new THREE.BufferGeometry();
      siteGeometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      siteGeometry.setIndex(idx);
      const coverage = { min: [-H, -H, -2500], max: [H, H, 500] };
      const tilesGroup = new THREE.Group();
      tilesGroup.matrixAutoUpdate = false;
      tilesGroup.matrix.copy(siteToBody);
      tilesGroup.add(new THREE.Mesh(siteGeometry, new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide })));
      const siteGroup = new THREE.Group();
      siteGroup.add(tilesGroup);
      siteGroup.position.copy(body.position); siteGroup.quaternion.copy(body.rotation); siteGroup.scale.setScalar(SCALE);
      siteGroup.updateMatrixWorld(true);
      const siteScene = new THREE.Scene();
      siteScene.add(siteGroup);
      body.getSurfaceOverlays = () => [{ group: siteGroup, tiles: { group: tilesGroup }, coverage }];

      // CPU truth: the site mesh in body-fixed km; the globe counts only outside the coverage box.
      const bodyPos = [];
      for (let k = 0; k < pos.length; k += 3) bodyPos.push(...new THREE.Vector3(pos[k], pos[k + 1], pos[k + 2]).applyMatrix4(siteToBody).toArray());
      const site = new CpuMeshSurface({ bodyId: 'TESTWORLD', frame: 'IAU_TESTWORLD', source: { id: 'site', kind: 'mesh' }, shape: { kind: 'mesh' }, coverage: 'complete-product' },
        { positionsKm: new Float64Array(bodyPos), indices: new Uint32Array(idx) }, { meshDeviationBoundKm: 0 });
      const castSite = (o, d) => {
        const r = site.intersectRay({ origin: { xKm: o[0], yKm: o[1], zKm: o[2] }, direction: d, nearKm: 0, farKm: 1e6 }, { maxMeshErrorKm: 0 });
        return r.kind === 'hit' ? [r.position.xKm, r.position.yKm, r.position.zKm] : null;
      };
      const bodyToSite = siteToBody.clone().invert();
      const inCoverage = (p) => {
        const l = new THREE.Vector3(...p).applyMatrix4(bodyToSite);
        return l.x >= coverage.min[0] && l.x <= coverage.max[0] && l.y >= coverage.min[1] && l.y <= coverage.max[1] && l.z >= coverage.min[2] && l.z <= coverage.max[2];
      };
      const castGlobe = (o, d) => {
        const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], c = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - R * R, disc = b * b - c;
        if (disc < 0) return null;
        const t = -b - Math.sqrt(disc);
        return t < 0 ? null : [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
      };
      const local = (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(siteToBody).toArray();
      // Oblique acquisition from the −y side, 20° above the horizon: the near rim hides part of the floor.
      const C = local(0, -60000 * Math.cos(0.35), 60000 * Math.sin(0.35));
      const projection = createImageProjection({
        id: 'site', provenance: 'simulated', camera: camera(700),
        pose: { target: 'TESTWORLD', frame: 'IAU_TESTWORLD', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
          cameraToTarget: lookAtCameraToTarget(C, local(0, 1000, -1500), [1, 0, 0]), correction: 'NONE', source: 'explicit' },
      });
      const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      const visible = (p) => {
        const n = dist(p, C), d = [(p[0] - C[0]) / n, (p[1] - C[1]) / n, (p[2] - C[2]) / n];
        const hits = [castSite(C, d)];
        const g = castGlobe(C, d);
        if (g && !inCoverage(g)) hits.push(g);
        const nearest = hits.filter(Boolean).sort((a, b) => dist(a, C) - dist(b, C))[0];
        return !!nearest && dist(nearest, p) < 1e-4 * n;
      };
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0 });
      layer.add({ projection, image: { kind: 'image', image: codedImage() } });
      await flush();
      // Viewer from the +y side, above the far rim.
      const toBodyKm = (l) => local(...l);
      const { scene, cam } = setup(body, toBodyKm([0, 25000, 20000]), toBodyKm([0, -1000, -1000]));
      cam.up.copy(new THREE.Vector3(1, 0, 0).applyQuaternion(body.rotation)); cam.lookAt(new THREE.Vector3(...toBodyKm([0, -1000, -1000])).applyQuaternion(body.rotation).multiplyScalar(SCALE).add(body.position)); cam.updateMatrixWorld(true);
      sceneBuffer.bind();
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(scene, cam);
      layer.begin();
      layer.render(renderer, cam, [body]);
      renderer.clearDepth();
      renderer.render(siteScene, cam);
      layer.render(renderer, cam, [body], true, new THREE.Vector3());
      layer.end();
      sceneBuffer.present();
      const px = new Uint8Array(SIZE * SIZE * 4);
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Not vacuous: count crater pixels the globe sphere would wrongly hide from the acquisition camera.
      let globeWouldOcclude = 0, rimOccluded = 0;
      for (let y = 0; y < SIZE; y += 2) for (let x = 0; x < SIZE; x += 2) {
        const { o, d } = screenRay(body, cam, x, y);
        const h = castSite([o.x, o.y, o.z], [d.x, d.y, d.z]);
        const q = h && projectTargetPoint(projection, h);
        if (!q || !q.onDetector) continue;
        const n = dist(h, C), g = castGlobe(C, [(h[0] - C[0]) / n, (h[1] - C[1]) / n, (h[2] - C[2]) / n]);
        if (g && dist(g, C) < n - 0.01) globeWouldOcclude++;
        if (!visible(h)) rimOccluded++;
      }
      results.site = { ...score(px, body, cam, projection, castSite, visible), globeWouldOccludeSampled: globeWouldOcclude, rimOccludedSampled: rimOccluded, status: layer.status('site') };
      results.sitePng = canvas.toDataURL('image/png');
      layer.dispose();
    }

    console.info('[section] 9. One acquisition');
    // ── 9. One acquisition surface across passes: a site ridge shadows base globe beyond the site ─
    if (want('9')) {
      const R = 1000;
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(R, 512, 256).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(-1, 3, 2), new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.5, 0.8, 0.1)));
      const siteToBody = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0))
        .scale(new THREE.Vector3(0.001, 0.001, 0.001)).setPosition(R, 0, 0);
      // Flat 20 km patch with a 3 km ridge along y = +6 km: from the −y side it shadows ground past the patch edge.
      const M = 100, H = 10000, pos = [], idx = [];
      const ridge = (y) => 3000 * Math.exp(-(((y - 6000) / 900) ** 2));
      for (let j = 0; j <= M; j++) for (let i = 0; i <= M; i++) {
        const x = -H + 2 * H * i / M, y = -H + 2 * H * j / M;
        pos.push(x, y, ridge(y));
      }
      for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) {
        const a = j * (M + 1) + i, b = a + 1, c = a + M + 1, d = c + 1;
        idx.push(a, b, d, a, d, c);
      }
      const siteGeometry = new THREE.BufferGeometry();
      siteGeometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      siteGeometry.setIndex(idx);
      const coverage = { min: [-H, -H, -500], max: [H, H, 3500] };
      const tilesGroup = new THREE.Group();
      tilesGroup.matrixAutoUpdate = false;
      tilesGroup.matrix.copy(siteToBody);
      tilesGroup.add(new THREE.Mesh(siteGeometry, new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide })));
      const siteGroup = new THREE.Group();
      siteGroup.add(tilesGroup);
      siteGroup.position.copy(body.position); siteGroup.quaternion.copy(body.rotation); siteGroup.scale.setScalar(SCALE);
      siteGroup.updateMatrixWorld(true);
      const siteScene = new THREE.Scene();
      siteScene.add(siteGroup);
      body.getSurfaceOverlays = () => [{ group: siteGroup, tiles: { group: tilesGroup }, coverage }];

      const bodyPos = [];
      for (let k = 0; k < pos.length; k += 3) bodyPos.push(...new THREE.Vector3(pos[k], pos[k + 1], pos[k + 2]).applyMatrix4(siteToBody).toArray());
      const site = new CpuMeshSurface({ bodyId: 'TESTWORLD', frame: 'IAU_TESTWORLD', source: { id: 'ridge', kind: 'mesh' }, shape: { kind: 'mesh' }, coverage: 'complete-product' },
        { positionsKm: new Float64Array(bodyPos), indices: new Uint32Array(idx) }, { meshDeviationBoundKm: 0 });
      const castSite = (o, d) => {
        const r = site.intersectRay({ origin: { xKm: o[0], yKm: o[1], zKm: o[2] }, direction: d, nearKm: 0, farKm: 1e6 }, { maxMeshErrorKm: 0 });
        return r.kind === 'hit' ? [r.position.xKm, r.position.yKm, r.position.zKm] : null;
      };
      const bodyToSite = siteToBody.clone().invert();
      const inCoverage = (p) => {
        const l = new THREE.Vector3(...p).applyMatrix4(bodyToSite);
        return l.x >= coverage.min[0] && l.x <= coverage.max[0] && l.y >= coverage.min[1] && l.y <= coverage.max[1] && l.z >= coverage.min[2] && l.z <= coverage.max[2];
      };
      const castGlobe = (o, d) => {
        const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], c = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - R * R, disc = b * b - c;
        if (disc < 0) return null;
        const t = -b - Math.sqrt(disc);
        return t < 0 ? null : [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
      };
      const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      // The displayed surface: site tiles, and the globe outside their coverage.
      const castDisplayed = (o, d) => {
        const hits = [castSite(o, d)];
        const g = castGlobe(o, d);
        if (g && !inCoverage(g)) hits.push(g);
        return hits.filter(Boolean).sort((a, b) => dist(a, o) - dist(b, o))[0] ?? null;
      };
      const local = (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(siteToBody).toArray();
      const e = 0.35;
      const C = local(0, -60000 * Math.cos(e), 60000 * Math.sin(e));
      const projection = createImageProjection({
        id: 'ridge', provenance: 'simulated', camera: camera(380),
        pose: { target: 'TESTWORLD', frame: 'IAU_TESTWORLD', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
          cameraToTarget: lookAtCameraToTarget(C, local(0, 9000, 0), [1, 0, 0]), correction: 'NONE', source: 'explicit' },
      });
      const visible = (p) => {
        const n = dist(p, C);
        const h = castDisplayed(C, [(p[0] - C[0]) / n, (p[1] - C[1]) / n, (p[2] - C[2]) / n]);
        return !!h && dist(h, p) < 1e-4 * n;
      };
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0 });
      layer.add({ projection, image: { kind: 'image', image: codedImage() } });
      await flush();
      const eye = local(0, 32000, 22000), look = local(0, 10000, 0);
      const { scene, cam } = setup(body, eye, look);
      cam.up.copy(new THREE.Vector3(1, 0, 0).applyQuaternion(body.rotation));
      cam.lookAt(new THREE.Vector3(...look).applyQuaternion(body.rotation).multiplyScalar(SCALE).add(body.position));
      cam.updateMatrixWorld(true);
      sceneBuffer.bind();
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(scene, cam);
      layer.begin();
      layer.render(renderer, cam, [body]);
      renderer.clearDepth();
      renderer.render(siteScene, cam);
      layer.render(renderer, cam, [body], true, new THREE.Vector3());
      layer.end();
      sceneBuffer.present();
      const px = new Uint8Array(SIZE * SIZE * 4);
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Not vacuous: base-globe pixels outside the site that only the site ridge hides from the acquisition camera.
      let ridgeShadowsGlobe = 0, globeDrawnInShadow = 0;
      for (let y = 0; y < SIZE; y += 3) for (let x = 0; x < SIZE; x += 3) {
        const { o, d } = screenRay(body, cam, x, y);
        const h = castDisplayed([o.x, o.y, o.z], [d.x, d.y, d.z]);
        if (!h || inCoverage(h)) continue;
        const q = projectTargetPoint(projection, h);
        if (!q || !q.onDetector || visible(h)) continue;
        ridgeShadowsGlobe++;
        if (px[4 * (y * SIZE + x) + 2] > 128) globeDrawnInShadow++;
      }
      results.ridge = { ...score(px, body, cam, projection, castDisplayed, visible, 3), ridgeShadowsGlobe, globeDrawnInShadow, status: layer.status('ridge') };
      results.ridgePng = canvas.toDataURL('image/png');
      layer.dispose();
    }

    console.info('[section] 10. Geometry');
    // ── 10. Geometry revision contract, key reversion and cross-body fairness ─
    if (want('10')) {
      const R = 1000;
      const mk = (name) => {
        const b = makeBody(name, 'Globe', new THREE.SphereGeometry(R, 128, 64).rotateX(Math.PI / 2), `IAU_${name}`);
        b.place(new THREE.Vector3(), new THREE.Quaternion());
        return b;
      };
      const A = mk('ALPHA'), B = mk('BETA');
      const { scene, cam } = setup(A, [3000, 600, 900], [0, 0, 0]);
      scene.add(B.root); // coincident with ALPHA: both bodies' surfaces are in view
      const make = (id, target, lon) => {
        const C = [2500 * Math.cos(lon), 2500 * Math.sin(lon), 300];
        return createImageProjection({ id, provenance: 'simulated', camera: camera(250),
          pose: { target, frame: `IAU_${target}`, acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
            cameraToTarget: lookAtCameraToTarget(C, [0, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit' } });
      };
      const frame = (layer, bodies) => {
        sceneBuffer.bind(); renderer.clear(true, true, true); renderer.render(scene, cam);
        layer.begin(); layer.render(renderer, cam, bodies); layer.end(); sceneBuffer.present();
        return { displays: layer.statuses().map(st => st.display), depthRenders: layer.metrics.depthRenders };
      };
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxDepthSize: 256, maxDepthRendersPerFrame: 1 });
      layer.add({ projection: make('a0', 'ALPHA', -0.1), image: { kind: 'image', image: codedImage() } });
      layer.add({ projection: make('a1', 'ALPHA', 0.1), image: { kind: 'image', image: codedImage() } });
      await flush();
      frame(layer, [A]); frame(layer, [A]);
      const revision = {};
      // In-place edit (same geometry object): the version bump invalidates both maps.
      A.root.geometry.getAttribute('position').needsUpdate = true;
      revision.inPlace = [frame(layer, [A]), frame(layer, [A])];
      // Displacement map UV transform (scale 0, so the drawn surface is unchanged, but the key must move).
      const dmap = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4); dmap.needsUpdate = true;
      // MeshBasicMaterial has no displacement uniform: use a lit material, as real globes do.
      A.root.material = new THREE.MeshStandardMaterial({ color: 0x000000, displacementMap: dmap, displacementScale: 0 });
      frame(layer, [A]); frame(layer, [A]);
      dmap.offset.set(0.25, 0);
      revision.uvTransform = frame(layer, [A]);
      frame(layer, [A]);
      // Key reversion: swap to another surface, then back before the second map is refreshed.
      const G1 = A.root.geometry, G2 = new THREE.SphereGeometry(R, 96, 48).rotateX(Math.PI / 2);
      A.root.geometry = G2;
      revision.swapped = frame(layer, [A]);
      A.root.geometry = G1;
      revision.reverted = frame(layer, [A]);
      G2.dispose();
      layer.dispose();

      // Fairness across bodies: ALPHA's surface changes every frame; BETA's map must still be refreshed.
      const fair = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxDepthSize: 256, maxDepthRendersPerFrame: 1 });
      fair.add({ projection: make('alpha', 'ALPHA', 0), image: { kind: 'image', image: codedImage() } });
      fair.add({ projection: make('beta', 'BETA', 0), image: { kind: 'image', image: codedImage() } });
      await flush();
      frame(fair, [A, B]); frame(fair, [A, B]);
      B.root.geometry = new THREE.SphereGeometry(R, 100, 50).rotateX(Math.PI / 2);
      const fairness = [];
      for (let f = 0; f < 4; f++) {
        A.root.geometry = new THREE.SphereGeometry(R, 90 + f, 45).rotateX(Math.PI / 2);
        fairness.push(frame(fair, [A, B]).displays);
      }
      fair.dispose();

      // More site overlays in the acquisition view than one map composites: suppressed, not half-occluded.
      const crowded = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxDepthSize: 256 });
      crowded.add({ projection: make('crowd', 'ALPHA', 0), image: { kind: 'image', image: codedImage() } });
      await flush();
      const overlays = [];
      for (let k = 0; k < 5; k++) {
        const tiles = new THREE.Group();
        tiles.matrixAutoUpdate = false;
        tiles.matrix.makeScale(0.001, 0.001, 0.001).setPosition(R, (k - 2) * 50, 0);
        const group = new THREE.Group();
        group.add(tiles);
        overlays.push({ group, tiles: { group: tiles }, coverage: { min: [-1000, -1000, -1000], max: [1000, 1000, 1000] } });
      }
      A.getSurfaceOverlays = () => overlays;
      const five = frame(crowded, [A]);
      const fiveStatus = crowded.status('crowd');
      A.getSurfaceOverlays = () => overlays.slice(0, 4);
      frame(crowded, [A]);
      const four = frame(crowded, [A]);
      A.getSurfaceOverlays = () => [];
      crowded.dispose();
      results.revision = { ...revision, fairness, crowded: { five: five.displays, fiveOcclusion: fiveStatus.occlusion, four: four.displays } };
    }

    console.info('[section] 8. Cost');
    // ── 8. Cost on a detailed globe (~1M triangles), 1024² images: 0/1/4/8 projections ─
    if (want('8')) {
      const body = makeBody('TESTWORLD', 'Globe', new THREE.SphereGeometry(1000, 1024, 512).rotateX(Math.PI / 2), 'IAU_TESTWORLD');
      body.place(new THREE.Vector3(), new THREE.Quaternion());
      const { scene, cam } = setup(body, [3000, 600, 900], [0, 0, 0]);
      const layer = new ObservationProjectionLayer(SCALE, { minAcquisitionFacing: 0, maxResidentBytes: 1 << 30 });
      const BIG = 1024;
      const big = { kind: 'pinhole', widthPx: BIG, heightPx: BIG, focalLengthPx: [1000, 1000],
        principalPointPx: [BIG / 2, BIG / 2], radialK1: benchRadialK1 };
      const make = (id, lon) => {
        const C = [2500 * Math.cos(lon), 2500 * Math.sin(lon), 300 + 100 * lon];
        return createImageProjection({ id, provenance: 'simulated', camera: big,
          pose: { target: 'TESTWORLD', frame: 'IAU_TESTWORLD', acquisitionEt: 0, targetEpochEt: 0, positionKm: C,
            cameraToTarget: lookAtCameraToTarget(C, [0, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit' } });
      };
      const frame = () => {
        sceneBuffer.bind();
        renderer.clear(true, true, true);
        renderer.render(scene, cam);
        layer.begin(); layer.render(renderer, cam, [body]); layer.end(); sceneBuffer.present();
      };
      const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      const bench = [];
      for (const n of [0, 1, 4, 8]) {
        while (layer.ids().length < n) { const i = layer.ids().length; layer.add({ projection: make(`b${i}`, (i - 3.5) * 0.12), image: { kind: 'image', image: codedImage(BIG, BIG) }, opacity: 0.5 }); }
        await flush();
        for (let i = 0; i < 3; i++) frame(); // uploads and depth maps
        sync();
        const samples = [];
        for (let i = 0; i < 20; i++) { const t0 = performance.now(); frame(); sync(); samples.push(performance.now() - t0); }
        samples.sort((a, b) => a - b);
        const m = layer.metrics;
        bench.push({ projections: n, medianMs: samples[10], p90Ms: samples[18], drawCalls: m.drawCalls, depthRendersInSteadyFrame: m.depthRenders,
          imageMiB: m.residentImageBytes / 2 ** 20, gpuTextureMiB: m.textureBytes / 2 ** 20, depthMiB: m.depthBytes / 2 ** 20, rendererTextures: renderer.info.memory.textures });
      }
      // One depth-map refresh, e.g. a terrain LOD change, costs this much per projection:
      body.root.geometry = new THREE.SphereGeometry(1000, 1024, 512).rotateX(Math.PI / 2);
      sync();
      const t0 = performance.now(); frame(); sync();
      bench.push({ refreshFrameMs: performance.now() - t0, depthRenders: layer.metrics.depthRenders });
      results.bench = bench;
      layer.dispose();
    }
    return results;
  }, { sections, benchRadialK1 });

  const write = async (name, dataUrl) => writeFile(`${output}/${name}`, Buffer.from(dataUrl.split(',')[1], 'base64'));
  for (const name of ['globe', 'concave', 'concaveModel', 'site', 'ridge']) if (result[`${name}Png`]) await write(`${name}.png`, result[`${name}Png`]);
  delete result.globePng; delete result.concavePng; delete result.concaveModelPng; delete result.sitePng; delete result.ridgePng;
  await writeFile(`${output}/results.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));

  assert.deepEqual(errors.filter(e => !/GPU stall|swiftshader|Automatic fallback/i.test(e)), [], 'no console errors');
  const { globe, globeMoved, concave, multi, displayWindow } = result;
  const ran = (k) => !sections || sections.includes(k);
  if (ran('1')) {
  // 1. Globe
  assert.ok(result.scissored.kept && result.scissored.inside > 1000 && result.scissored.differs === 0 && result.scissored.outside === 0, `part of the buffer: ${JSON.stringify(result.scissored)}`);
  assert.ok(globe.projected > 2000, 'globe: a substantial projected area');
  assert.ok(globe.falseImage <= 0.002 * globe.checked, `globe: image beyond the limb (${globe.falseImage})`);
  assert.ok(globe.missingImage <= 0.002 * globe.checked, `globe: gaps on the visible side (${globe.missingImage})`);
  assert.ok(globe.gated.pixels > 500 && globe.gated.drawn <= 0.002 * globe.gated.pixels, `globe: grazing receivers left undrawn (${JSON.stringify(globe.gated)})`);
  assert.ok(globe.registrationPx.p95 < 1.5, `globe registration p95 ${globe.registrationPx.p95} px`);
  const radial = result.radialGlobe;
  assert.ok(radial.projected > 2000 && radial.registrationPx.p95 < 1.5, 'distorted globe: calibrated detector registration');
  assert.ok(radial.falseImage <= 0.002 * radial.checked && radial.missingImage <= 0.002 * radial.checked,
    'distorted globe: acquisition limb and detector coverage');
  // 3. Stable placement
  assert.ok(globeMoved.registrationPx.p95 < 1.5 && globeMoved.falseImage <= 0.002 * globeMoved.checked, 'placement is body-fixed');
  assert.equal(globeMoved.depthRendersTotal, 1, 'moving the body does not re-render the body-fixed depth map');
  assert.equal(displayWindow.drawnPixels, 0, 'outside its display window the image is hidden');
  assert.equal(displayWindow.display, 'outside-display-window');
  }
  if (ran('2')) {
  // 2. Concave occlusion
  assert.ok(concave.occludedInViewSampled > 200, 'the wall hides a visible strip of ground');
  assert.ok(concave.falseImage <= 0.003 * concave.checked, `concave: image on occluded ground (${concave.falseImage})`);
  assert.ok(concave.missingImage <= 0.003 * concave.checked, `concave: gaps on visible ground (${concave.missingImage})`);
  assert.ok(concave.registrationPx.p95 < 1.5, `concave registration p95 ${concave.registrationPx.p95} px`);
  // 2b. Imported art model (layer-1 model pass)
  const { concaveModel } = result;
  assert.equal(concaveModel.display, 'drawn', 'an art model is draped in the model pass');
  assert.ok(concaveModel.projected > 1000, `model pass: a substantial draped area (${concaveModel.projected}, every 2nd px)`);
  assert.ok(concaveModel.falseImage <= 0.003 * concaveModel.checked, `model pass: image on occluded ground (${concaveModel.falseImage})`);
  assert.ok(concaveModel.missingImage <= 0.003 * concaveModel.checked, `model pass: gaps on visible ground (${concaveModel.missingImage})`);
  assert.ok(concaveModel.registrationPx.p95 < 1.5, `model pass registration p95 ${concaveModel.registrationPx.p95} px`);
  assert.ok(concaveModel.controlDrawnWithoutModelPass < 50, `control: nothing drawn under the model without its pass (${concaveModel.controlDrawnWithoutModelPass})`);
  assert.equal(concave.groups, 2);
  }
  if (ran('4')) {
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
  assert.equal(multi.metricsAfterDispose.textureBytes, 0);
  assert.equal(multi.texturesAfterDispose, 0, 'no textures left with the renderer after dispose');
  // Eviction releases the GPU copies, not just the accounting; cycles leak nothing.
  assert.deepEqual(multi.evictedGpu, { textureBytes: 0, depthBytes: 0 });
  assert.equal(multi.gpuAfterEvict.gpuTextures, 3);
  assert.equal(multi.gpuAfterEvict.depthTargets, 3);
  assert.equal(multi.texturesAfterCycles, multi.texturesBeforeCycles, 'repeated hide/show/replace leaks no textures');
  // Display windows decide loading.
  assert.deepEqual(multi.windowBefore, ['idle', 0]);
  assert.deepEqual(multi.windowAfter, ['ready', 1]);
  // 5. Stale occlusion is gated and refreshed fairly.
  assert.deepEqual(multi.staleFrames, [
    ['drawn', 'occlusion-pending', 'occlusion-pending'],
    ['drawn', 'drawn', 'occlusion-pending'],
    ['drawn', 'drawn', 'drawn'],
  ]);
  // 6. Multi-group mesh: the second group (the wall) still occludes — covered by the concave check above.
  }
  if (ran('7')) {
  // 7. Site overlay
  const { site } = result;
  assert.ok(site.globeWouldOccludeSampled > 200, `the coarse globe lies over the crater (${site.globeWouldOccludeSampled})`);
  assert.ok(site.rimOccludedSampled > 50, `the near rim hides some floor (${site.rimOccludedSampled})`);
  assert.ok(site.projected > 2000, `site: a substantial draped area (${site.projected})`);
  assert.ok(site.falseImage <= 0.003 * site.checked, `site: image on occluded crater floor (${site.falseImage})`);
  assert.ok(site.missingImage <= 0.003 * site.checked, `site: gaps on visible crater (${site.missingImage})`);
  assert.ok(site.registrationPx.p95 < 1.5, `site registration p95 ${site.registrationPx.p95} px`);
  }
  const { ridge, revision } = result;
  if (ran('9')) {
  // 9. One acquisition surface across passes
  assert.ok(ridge.ridgeShadowsGlobe > 30, `the site ridge shadows base globe outside the site (every 3rd px) (${ridge.ridgeShadowsGlobe})`);
  assert.ok(ridge.globeDrawnInShadow <= 0.02 * ridge.ridgeShadowsGlobe, `image on base globe the site ridge hides (${ridge.globeDrawnInShadow})`);
  assert.ok(ridge.falseImage <= 0.003 * ridge.checked && ridge.missingImage <= 0.003 * ridge.checked, `ridge: false ${ridge.falseImage}, missing ${ridge.missingImage}`);
  assert.ok(ridge.registrationPx.p95 < 1.5, `ridge registration p95 ${ridge.registrationPx.p95} px`);
  }
  if (ran('10')) {
  // 10. Revision contract, reversion, fairness
  assert.deepEqual(revision.inPlace, [{ displays: ['drawn', 'occlusion-pending'], depthRenders: 1 }, { displays: ['drawn', 'drawn'], depthRenders: 1 }]);
  assert.equal(revision.uvTransform.depthRenders, 1, 'a displacement UV transform change invalidates the map');
  assert.deepEqual(revision.swapped.displays.filter(d => d === 'drawn').length, 1);
  assert.deepEqual(revision.reverted, { displays: ['drawn', 'drawn'], depthRenders: 1 }, 'a map whose surface came back is current again');
  assert.ok(revision.fairness.slice(0, 2).some(d => d[1] === 'drawn'), `BETA refreshed despite ALPHA's continuous changes: ${JSON.stringify(revision.fairness)}`);
  assert.ok(revision.fairness.filter(d => d[0] === 'drawn').length >= 2, 'ALPHA keeps making progress too');
  assert.deepEqual(revision.crowded, { five: ['unsupported-surface'], fiveOcclusion: 'unsupported', four: ['drawn'] }, 'beyond four sites the projection is suppressed');
  }
  console.log(`\nimage projection WebGL acceptance passed${sections ? ` (sections ${sections.join(', ')})` : ''} (${result.gpu}); output in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
