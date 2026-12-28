/** The light buffer under pressure, eight-bit storage, colours shown as-is and annotation routing (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-scene-buffer-webgl.mjs [OUTPUT]
 *
 *   1. Allocation: every step of the fallback is forced by making WebGL itself
 *      refuse: fewer samples (counts colour AND depth support), none, fewer
 *      pixels, eight bits last. No WebGL object is left behind by a failed step, a
 *      resize, a catalog switch, dispose, or a lost and restored context.
 *   2. Eight bits: photographs, overlapping drapes, umbra and black as with half
 *      floats; an atmosphere and an exposure sweep within stated bounds.
 *   3. Authored colour: a white and a saturated photograph under haze and on
 *      partly covered edges, two translucent layers, a model in front of a
 *      drape, at 0, +2 and +6 stops, against colour kept apart from light.
 *   4. Annotations: an object added between frames is right in the instrument
 *      view's first frame, as are changes of intent, mixed materials, and
 *      lines behind a model.
 *
 * Software WebGL is repeatable acceptance evidence, not a GPU benchmark.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const out = process.argv[2];
const only = process.env.CL_SECTIONS?.split(',').map(Number);
const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  ${['DisplayResponse', 'SceneBuffer', 'RenderPass', 'DeviceBudget'].map(m => `export * from './packages/three/dist/${m}.js';`).join('')}` },
bundle: true, write: false, format: 'esm', platform: 'browser', external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: process.platform === 'darwin' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
/** `refusals`: the section makes WebGL fail on purpose, so its console errors are expected. */
async function inPage(run, { refusals = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (!refusals && (m.type() === 'error' || /GL_INVALID|THREE.WebGLProgram/i.test(m.text()))) errors.push(m.text()); });
  await page.route('http://buffer.test/**', route => new URL(route.request().url()).pathname === '/current.js'
    ? route.fulfill({ contentType: 'text/javascript', body: bundle })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0;background:black}</style>' }));
  await page.goto('http://buffer.test/');
  await page.addScriptTag({ content: `(${helpers})();` });
  try {
    const result = await page.evaluate(run);
    assert.deepEqual(errors, []);
    return result;
  } finally { await page.close(); }
}

function helpers() {
  const proto = WebGL2RenderingContext.prototype;
  /** WebGL objects alive, by kind. */
  const live = window.live = { Framebuffer: 0, Renderbuffer: 0, Texture: 0 };
  for (const kind of Object.keys(live)) {
    const make = proto[`create${kind}`], drop = proto[`delete${kind}`], known = new WeakSet();
    proto[`create${kind}`] = function () { const o = make.call(this); if (o) { known.add(o); live[kind]++; } return o; };
    proto[`delete${kind}`] = function (o) { if (o && known.delete(o)) live[kind]--; return drop.call(this, o); };
  }
  window.count = () => ({ ...live });
  /** What WebGL refuses. Each refusal raises a real GL error, as running out of memory does. */
  const refuse = window.refuse = { samples: () => false, storage: () => false, counts: null, extension: false };
  window.asked = [];
  const multisample = proto.renderbufferStorageMultisample;
  proto.renderbufferStorageMultisample = function (target, samples, format, w, h) {
    window.asked.push(samples);
    return multisample.call(this, target, refuse.samples(samples, format) ? 9999 : samples, format, w, h);
  };
  for (const name of ['texStorage2D', 'texImage2D']) {
    const original = proto[name];
    proto[name] = function (...a) {
      const [format, w, h] = name === 'texStorage2D' ? [a[2], a[3], a[4]] : [a[2], a[3], a[4]];
      if (typeof h === 'number' && refuse.storage(format, w, h)) return original.apply(this, a.with(3, -1));
      return original.apply(this, a);
    };
  }
  const parameter = proto.getInternalformatParameter;
  proto.getInternalformatParameter = function (target, format, name) {
    return refuse.counts?.[format] ?? parameter.call(this, target, format, name);
  };
  const extension = proto.getExtension;
  proto.getExtension = function (name) { return refuse.extension && /color_buffer_(half_)?float/.test(name) ? null : extension.call(this, name); };

  window.makeRenderer = (T, size = 64) => {
    const renderer = new T.THREE.WebGLRenderer({ antialias: false, stencil: true, logarithmicDepthBuffer: true });
    renderer.setSize(size, size); renderer.autoClear = false; T.applySceneExposure(renderer);
    return renderer;
  };
  const sun = { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, 149597870] }, geometry: { type: 'Globe', radius: 695000 } };
  window.globe = (extra = {}) => [{ name: 'Earth', class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius: 6378.1, ...extra } }, sun];
  window.makeViewer = (T, items, options = {}, size = 256) => {
    const box = document.createElement('div'); box.style.cssText = `position:relative;width:${size}px;height:${size}px`;
    const canvas = document.createElement('canvas'); canvas.style.cssText = `width:${size}px;height:${size}px;display:block`;
    box.append(canvas); document.body.replaceChildren(box);
    const universe = new T.Universe(); universe.loadCatalog({ name: 'buffer', items });
    const v = new T.UniverseRenderer(canvas, universe, { scaleFactor: 1e-3, minBodyPixels: 0, showStars: false, showLabels: false, showTrajectories: false, ...options });
    v.timeController.pause(); v.cameraController.controls.enableDamping = false;
    return v;
  };
  window.look = (v, eye, target = [0, 0, 0], fov = 60) => {
    const c = v.camera, k = 1e-3;
    c.fov = fov; c.up.set(0, 1, 0); c.position.set(...eye.map(x => x * k)); c.updateProjectionMatrix();
    v.cameraController.controls.target.set(...target.map(x => x * k)); c.lookAt(...target.map(x => x * k)); c.updateMatrixWorld(true);
  };
  window.grab = renderer => {
    const gl = renderer.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, p = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, p); return p;
  };
}

async function save(name, bytes) {
  const size = Math.sqrt(bytes.length / 4), png = new PNG({ width: size, height: size });
  for (let y = 0; y < size; y++) for (let x = 0; x < size * 4; x++) png.data[y * size * 4 + x] = x % 4 === 3 ? 255 : bytes[(size - 1 - y) * size * 4 + x];
  await mkdir(out, { recursive: true });
  await writeFile(`${out}/${name}.png`, PNG.sync.write(png));
}

const sections = {
  1: async () => {
    const steps = await inPage(async () => {
      const T = await import('/current.js'), result = {}, reset = () => Object.assign(window.refuse, { samples: () => false, storage: () => false, counts: null, extension: false });
      const GL = WebGL2RenderingContext;
      const attempt = (name, setup, options = { samples: 4 }, last = false) => {
        reset();
        const renderer = window.makeRenderer(T), buffer = new T.SceneBuffer(renderer, options);
        const before = window.count(); window.asked.length = 0;
        setup();
        const fits = buffer.fit(64, 64, last), info = buffer.info;
        if (fits) { buffer.bind(); renderer.clear(true, true, true); buffer.present(); }
        buffer.dispose(); reset();
        result[name] = { fits, info, asked: [...new Set(window.asked)], leaked: Object.values(window.count()).map((n, i) => n - Object.values(before)[i]) };
        renderer.dispose(); renderer.forceContextLoss();
      };
      const half = (f, w) => (f === GL.RGBA16F) && w === 64;
      attempt('normal', () => {});
      attempt('common count', () => { window.refuse.counts = { [GL.RGBA16F]: new Int32Array([8, 4, 2, 1]), [GL.DEPTH24_STENCIL8]: new Int32Array([8, 2]) }; });
      attempt('no common count', () => { window.refuse.counts = { [GL.RGBA16F]: new Int32Array([4]), [GL.DEPTH24_STENCIL8]: new Int32Array([2]) }; });
      attempt('4 samples refused', () => { window.refuse.counts = { [GL.RGBA16F]: new Int32Array([4, 2]), [GL.DEPTH24_STENCIL8]: new Int32Array([4, 2]) }; window.refuse.samples = n => n === 4; });
      attempt('depth refused', () => { window.refuse.samples = (n, f) => f === GL.DEPTH24_STENCIL8; });
      attempt('byte ceiling', () => {}, { samples: 4, maxBytes: 64 * 64 * 25 });
      attempt('below the ceiling of one sample', () => {}, { samples: 4, maxBytes: 64 * 64 * 24 });
      attempt('half float refused, not last', () => { window.refuse.storage = half; });
      attempt('half float refused, last', () => { window.refuse.storage = half; }, { samples: 4 }, true);
      attempt('no extension', () => { window.refuse.extension = true; });
      // The copies a buffer without multisampling may need.
      reset();
      const renderer = window.makeRenderer(T), before = window.count(), buffer = new T.SceneBuffer(renderer, { samples: 0 });
      buffer.bind(); const bare = buffer.info.bytes; buffer.keepDepth(); buffer.backdrop(); const full = buffer.info; buffer.present();
      const sizes = [];
      for (const size of [80, 64, 100, 64, 33]) { renderer.setSize(size, size); buffer.bind(); buffer.keepDepth(); buffer.backdrop(); buffer.present(); sizes.push(window.count()); }
      window.refuse.storage = f => f === GL.RGBA16F; let calls = 0;
      window.refuse.storage = f => f === GL.RGBA16F && ++calls > 1; // The buffer fits, its copy does not.
      renderer.setSize(70, 70); buffer.bind(); const copy = buffer.backdrop(); const bound = !!renderer.getRenderTarget()?.isCosmolabeSceneBuffer; buffer.present();
      reset(); buffer.dispose();
      result.copies = { bare, full, sizes, copy, bound, before, after: window.count() };
      return result;
    }, { refusals: true });
    const viewer = await inPage(async () => {
      const T = await import('/current.js'), GL = WebGL2RenderingContext, result = {};
      // Nothing above 128 x 128 fits: the canvas shrinks with the buffer.
      window.refuse.storage = (f, w, h) => f === GL.RGBA16F && w * h > 128 * 128 && w > 128;
      let v = window.makeViewer(T, window.globe());
      window.look(v, [15000, 0, 12000]); v.renderFrame();
      const lit = p => p.reduce((n, x, i) => n + (i % 4 < 3 && x > 0 ? 1 : 0), 0);
      result.capped = { info: v.getSceneBufferInfo(), canvas: [v.renderer.domElement.width, v.renderer.domElement.height], lit: lit(window.grab(v.renderer)) };
      v.dispose(); window.refuse.storage = () => false;
      // Switching catalogs and resizing return to the same number of objects.
      const cycle = () => {
        v = window.makeViewer(T, window.globe());
        window.look(v, [15000, 0, 12000]); v.renderFrame();
        for (const size of [200, 256, 180]) { v.renderer.domElement.style.width = v.renderer.domElement.style.height = `${size}px`; v.resize(size, size); v.renderFrame(); }
        const during = window.count(); v.dispose();
        return { during, after: window.count() };
      };
      result.cycles = [cycle(), cycle(), cycle()];
      const before = window.count(), bare = window.makeRenderer(T); bare.dispose();
      result.own = Object.entries(window.count()).map(([kind, n]) => n - before[kind]);
      // A lost context comes back with the same picture and one set of storage.
      // Airless: an atmosphere's lookup tables are not redrawn after a restore, before this buffer or with it.
      v = window.makeViewer(T, window.globe());
      window.look(v, [15000, 0, 12000]); v.renderFrame(); v.renderFrame();
      const first = window.grab(v.renderer), info = v.getSceneBufferInfo();
      const lose = v.renderer.getContext().getExtension('WEBGL_lose_context'), canvas = v.renderer.domElement;
      const event = name => new Promise(r => canvas.addEventListener(name, r, { once: true }));
      const lost = event('webglcontextlost'); lose.loseContext(); await lost; v.renderFrame();
      await new Promise(r => setTimeout(r, 0));
      const back = event('webglcontextrestored'); lose.restoreContext(); await back; v.renderFrame(); v.renderFrame();
      const second = window.grab(v.renderer); let worst = 0;
      for (let i = 0; i < first.length; i++) worst = Math.max(worst, Math.abs(first[i] - second[i]));
      result.restored = { worst, lit: lit(first), same: JSON.stringify(info) === JSON.stringify(v.getSceneBufferInfo()), error: v.renderer.getContext().getError() };
      v.dispose();
      return result;
    }, { refusals: true });
    const step = (name, samples, format, fits = true) => {
      const row = steps[name];
      assert.equal(row.fits, fits, name);
      assert.deepEqual(row.leaked, [0, 0, 0], `${name} leaves WebGL objects behind`);
      if (fits) assert.deepEqual([row.info.samples, row.info.format], [samples, format], name);
    };
    step('normal', 4, 'rgba16f'); step('common count', 2, 'rgba16f'); step('no common count', 0, 'rgba16f'); step('4 samples refused', 2, 'rgba16f');
    assert.deepEqual(steps['4 samples refused'].asked, [4, 2]);
    step('depth refused', 0, 'rgba16f'); step('byte ceiling', 0, 'rgba16f'); step('below the ceiling of one sample', 0, '', false);
    step('half float refused, not last', 0, '', false); step('no extension', 4, 'srgb8');
    assert.ok(steps['half float refused, last'].fits && steps['half float refused, last'].info.format === 'srgb8');
    assert.deepEqual(steps['half float refused, last'].info.limited.includes('format'), true);
    const { bare, full, sizes, copy, bound, before, after } = steps.copies;
    assert.deepEqual([bare, full.bytes, full.peakBytes], [64 * 64 * 12, 64 * 64 * 25, 64 * 64 * 25], 'every copy is counted');
    for (const row of sizes) assert.deepEqual(row, sizes[0], 'a resize leaves objects behind');
    assert.ok(copy === null && bound, 'a drape does without a copy that does not fit');
    // Three keeps one empty texture of each kind for its own use.
    assert.deepEqual([after.Framebuffer, after.Renderbuffer], [before.Framebuffer, before.Renderbuffer]);
    assert.ok(after.Texture <= before.Texture, 'dispose leaves a texture behind');
    assert.ok(viewer.capped.info.format === 'rgba16f' && viewer.capped.info.limited.includes('resolution') && viewer.capped.canvas[0] <= 128 && viewer.capped.lit > 100, JSON.stringify(viewer.capped));
    const grew = (a, b) => Object.keys(a).map(kind => b[kind] - a[kind]);
    const [first, second, third] = viewer.cycles;
    // Three never frees the few objects its renderer makes for itself, nor does a viewer free one
    // placeholder texture its materials share. They go with the context; the buffer adds nothing.
    const [framebuffers, renderbuffers, textures] = viewer.own;
    for (const [a, b] of [[first, second], [second, third]]) assert.deepEqual(grew(a.after, b.after), [framebuffers, renderbuffers, textures + 1], 'a catalog switch leaves WebGL objects behind');
    assert.ok(viewer.restored.worst <= 1 && viewer.restored.lit > 100 && viewer.restored.same && viewer.restored.error === 0, JSON.stringify(viewer.restored));
    return { steps, viewer };
  },
  2: async () => {
    const rows = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, S = 128;
      const level = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
      // Two translucent drapes over a photograph, over sunlit ground, and over black, in every storage.
      const code = c => c.map(v => v / 255), over = (top, a, under) => under.map((u, i) => a * top[i] + (1 - a) * u);
      const under = [[255, 255, 255], [255, 20, 0], [0, 0, 0], [90, 120, 200]], drapes = [[[255, 230, 0], 0.4], [[0, 80, 255], 0.5]];
      const linear = v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      const result = { drapes: {}, black: {} };
      for (const [name, options, plain] of [['msaa', { samples: 4 }], ['single', { samples: 0 }], ['eightBit', { samples: 4 }, true]]) {
        window.refuse.extension = !!plain;
        const renderer = window.makeRenderer(T, S), buffer = new T.SceneBuffer(renderer, options), scene = new THREE.Scene();
        const camera = new THREE.OrthographicCamera(0, 4, 1, 0, -10, 10);
        const strip = (material, x, w, z) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, 1), material); m.position.set(x + w / 2, 0.5, z); m.renderOrder = z; scene.add(m); return m; };
        under.forEach((c, i) => { const m = new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(...code(c), THREE.SRGBColorSpace) }); T.showAsIs(m); strip(m, i, 1, 0); });
        const errors = [];
        for (const stops of [0, 2, 6]) {
          renderer.toneMappingExposure = 2 ** stops;
          for (let n = 0; n <= drapes.length; n++) {
            scene.children.slice(under.length).forEach(m => scene.remove(m));
            drapes.slice(0, n).forEach(([color, alpha], k) => {
              const uniforms = { ...T.backdropUniforms(), shown: { value: new THREE.Vector3(...code(color).map(linear)) }, alpha: { value: alpha } };
              const material = new THREE.ShaderMaterial({ uniforms, transparent: true, depthWrite: false, toneMapped: false, premultipliedAlpha: true,
                vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
                fragmentShader: `${T.DISPLAY_BACKDROP_GLSL}\nuniform vec3 shown; uniform float alpha; void main(){ gl_FragColor = cosmolabeBlendOverScene(shown, alpha); }`,
                blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
              strip(material, 0, 4, k + 1).onBeforeRender = r => T.readBackdrop(r, uniforms);
            });
            buffer.bind(); renderer.setClearColor(0, 1); renderer.clear(true, true, true); renderer.render(scene, camera); buffer.present();
            const p = window.grab(renderer);
            under.forEach((c, i) => {
              const want = drapes.slice(0, n).reduce((u, [color, alpha]) => over(color, alpha, u), c);
              for (const dx of [-9, 0, 9]) want.forEach((w, k) => errors.push(Math.abs(p[4 * (S * 64 + i * 32 + 16 + dx) + k] - w)));
            });
          }
        }
        result.drapes[name] = { worst: Math.max(...errors), info: buffer.info };
        buffer.dispose(); renderer.dispose(); renderer.forceContextLoss();
      }
      // Whole scenes: eight bits against half floats.
      const shoot = (kind, items, eye, policy) => {
        // Without the extension; or with it, but no room for a half-float buffer of any size the canvas can take.
        window.refuse.extension = kind === 'plain'; window.refuse.storage = (f, w, h) => kind === 'full' && f === WebGL2RenderingContext.RGBA16F && w === h && w > 32;
        const v = window.makeViewer(T, items);
        if (policy) v.setSolarExposurePolicy(policy);
        window.look(v, eye); v.renderFrame(); v.renderFrame();
        const p = window.grab(v.renderer), info = v.getSceneBufferInfo(), error = v.renderer.getContext().getError();
        const atmospheres = v.atmosphereMeshes.size;
        v.dispose(); window.refuse.extension = false; window.refuse.storage = () => false;
        return { p, info, error, atmospheres };
      };
      // The fallback also gave up pixels on the way; compare at its size.
      const resample = (p, like) => { const from = Math.sqrt(p.length / 4), to = Math.sqrt(like.length / 4), q = new Uint8Array(like.length); for (let y = 0; y < to; y++) for (let x = 0; x < to; x++) for (let k = 0; k < 4; k++) q[4 * (y * to + x) + k] = p[4 * (Math.floor((y + 0.5) * from / to) * from + Math.floor((x + 0.5) * from / to)) + k]; return q; };
      const compare = (a, b) => { let worst = 0, sum = 0, n = 0, max = 0; for (let i = 0; i < a.length; i++) if (i % 4 < 3) { const d = Math.abs(a[i] - b[i]); worst = Math.max(worst, d); max = Math.max(max, b[i]); if (a[i] || b[i]) { sum += d; n++; } } return { worst, mean: sum / Math.max(n, 1), max, lit: n }; };
      const air = window.globe({ atmosphere: 'Earth' }), dark = [...air, { name: 'Blocker', class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 400000] }, geometry: { type: 'Globe', radius: 60000 } }];
      const eye = [15000, 0, 12000];
      result.scenes = {};
      for (const [name, items, policy] of [['airless', window.globe()], ['atmosphere', air], ['atmosphere -2', air, -2], ['atmosphere +2', air, 2], ['atmosphere +6', air, 6], ['umbra', dark]]) {
        const exposure = policy === undefined ? null : { mode: 'fixed-reference', stops: policy };
        const half = shoot('half', items, eye, exposure), full = shoot('full', items, eye, exposure), plain = shoot('plain', items, eye, exposure);
        const bare = shoot('half', items.map(i => ({ ...i, geometry: { ...i.geometry, atmosphere: undefined } })), eye, exposure);
        result.scenes[name] = { full: { ...compare(half.p, resample(full.p, half.p)), info: full.info }, plain: { ...compare(bare.p, plain.p), info: plain.info, atmospheres: plain.atmospheres }, error: [full.error, plain.error] };
        if (!policy) result.scenes[name].images = [half.p, full.p, plain.p].map(p => Array.from(p));
      }
      return result;
    }, { refusals: true });
    const images = Object.entries(rows.scenes).flatMap(([name, row]) => { const i = row.images ?? []; delete row.images; return i.map((p, k) => [`${name}-${['half', 'full', 'plain'][k]}`, p]); });
    if (out) for (const [name, p] of images) await save(name, p);
    for (const [name, { full, plain, error }] of Object.entries(rows.scenes)) {
      // Its edges are drawn at a lower resolution, so the mean says more than the worst pixel.
      assert.ok(full.mean < 5 && full.info.format === 'srgb8' && full.info.limited.includes('format'), `${name}, no room for half floats: ${JSON.stringify(full)}`);
      // The same body without its atmosphere. Above the knee, edges are averaged after the response, not before.
      assert.ok(plain.mean < 1 && plain.atmospheres === 0 && plain.info.limited.includes('effects'), `${name}, no half floats: ${JSON.stringify(plain)}`);
      if (name === 'airless') assert.ok(plain.worst <= 1, `${name}: ${plain.worst}`);
      if (name === 'umbra') assert.deepEqual([full.max, plain.max], [0, 0], 'umbra must be black');
      assert.deepEqual(error, [0, 0], name);
    }
    for (const [name, row] of Object.entries(rows.drapes)) assert.ok(row.worst <= 1, `drapes over photographs, ${name}: ${row.worst} levels off`);
    return rows;
  },
  3: async () => {
    const rows = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, S = 128;
      const level = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055), linear = b => (b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4);
      const renderer = window.makeRenderer(T, S), buffer = new T.SceneBuffer(renderer, { samples: 4 }), scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10);
      const quad = (material, order = 0) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material); m.renderOrder = order; m.position.z = order; scene.add(m); return m; };
      const photo = c => { const m = new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(...c.map(v => v / 255), THREE.SRGBColorSpace) }); T.showAsIs(m); return m; };
      const light = c => new THREE.MeshBasicMaterial({ color: new THREE.Color(...c) });
      const drape = (c, alpha) => {
        const uniforms = { ...T.backdropUniforms(), shown: { value: new THREE.Vector3(...c.map(linear)) }, alpha: { value: alpha } };
        const mesh = quad(new THREE.ShaderMaterial({ uniforms, transparent: true, depthWrite: false, toneMapped: false, premultipliedAlpha: true,
          vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
          fragmentShader: `${T.DISPLAY_BACKDROP_GLSL}\nuniform vec3 shown; uniform float alpha; void main(){ gl_FragColor = cosmolabeBlendOverScene(shown, alpha); }`,
          blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor }), scene.children.length);
        mesh.onBeforeRender = r => T.readBackdrop(r, uniforms);
      };
      const shoot = () => { buffer.bind(); renderer.setClearColor(0, 1); renderer.clear(true, true, true); renderer.render(scene, camera); buffer.present(); return window.grab(renderer); };
      const mid = p => [...p.slice(4 * (S * 64 + 64), 4 * (S * 64 + 64) + 3)];
      // What each pixel shows when authored colour is kept apart from light: dimmed by haze and by
      // coverage as a displayed colour, with light added as `cosmolabeSceneOver` adds it.
      const apart = (authored, lit) => { const over = T.displayResponse(authored.map((a, k) => a + lit[k])), alone = T.displayResponse(authored); return authored.map((a, k) => level(Math.min(1, a + over[k] - alone[k]))); };
      const photos = { white: [255, 255, 255], saturated: [255, 40, 0], grey: [200, 200, 200], dark: [90, 60, 30] };
      const T_ = [0.5, 0.6, 0.7], haze = [0.1, 0.08, 0.06], rows = [];
      for (const stops of [0, 2, 6]) {
        const e = renderer.toneMappingExposure = 2 ** stops;
        for (const [name, c] of Object.entries(photos)) {
          scene.clear(); quad(photo(c));
          rows.push({ stops, name, scene: 'alone', shown: mid(shoot()), apart: c });
          quad(new THREE.MeshBasicMaterial({ color: new THREE.Color(...T_), toneMapped: false, transparent: true, depthTest: false, blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor }), 1);
          quad(new THREE.MeshBasicMaterial({ color: new THREE.Color(...haze), transparent: true, depthTest: false, blending: THREE.AdditiveBlending }), 2);
          rows.push({ stops, name, scene: 'under haze', shown: mid(shoot()), apart: apart(c.map((b, k) => linear(b) * T_[k]), haze.map(v => v * e)) });
          // A nearly vertical edge over dark ground: the mean of the columns it crosses, by coverage.
          scene.clear(); quad(light([0.02, 0.02, 0.02])); const m = quad(photo(c), 1); m.position.x = 1; m.rotation.z = 0.05;
          const p = shoot(), byCoverage = {};
          for (const covered of [0.25, 0.5, 0.75]) byCoverage[covered] = null;
          // Coverage from the same geometry drawn as dim light, which the response leaves alone.
          m.material = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }); m.material.color.setRGB(0.7, 0.7, 0.7); scene.children[0].visible = false;
          const cover = shoot(); scene.children[0].visible = true;
          for (let i = 0; i < p.length; i += 4) {
            const a = Math.round(linear(cover[i]) / 0.7 * 4) / 4;
            if (a in byCoverage && !byCoverage[a]) byCoverage[a] = [...p.slice(i, i + 3)];
          }
          for (const [a, shown] of Object.entries(byCoverage)) if (shown) rows.push({ stops, name, scene: `edge, ${a} covered`, shown, apart: apart(c.map(b => linear(b) * a), Array(3).fill((1 - a) * 0.02 * e)) });
          // Two translucent layers over it, blended as sRGB.
          scene.clear(); quad(photo(c)); drape([255, 230, 0], 0.4); drape([0, 80, 255], 0.5);
          rows.push({ stops, name, scene: 'two layers', shown: mid(shoot()), apart: c.map((b, k) => 0.5 * [0, 80, 255][k] + 0.5 * (0.4 * [255, 230, 0][k] + 0.6 * b)) });
        }
        // A lit model in front of a white drape over sunlit ground.
        scene.clear(); quad(light([0.3, 0.3, 0.3])); drape([255, 255, 255], 0.8);
        const model = quad(light([0.1, 0.05, 0.02]), 3); model.position.z = 5;
        rows.push({ stops, name: 'model', scene: 'in front of a drape', shown: mid(shoot()), apart: T.displayResponse([0.1, 0.05, 0.02].map(v => v * e)).map(level) });
      }
      return rows.map(row => ({ ...row, off: Math.max(...row.shown.map((v, k) => Math.abs(v - row.apart[k]))) }));
    });
    for (const { stops, name, scene, shown, apart, off } of rows) console.log(`+${stops} ${name.padEnd(9)} ${scene.padEnd(20)} shown ${String(shown).padEnd(12)} kept apart ${String(apart.map(Math.round)).padEnd(12)} off ${off.toFixed(1)}`);
    for (const { stops, name, scene, off } of rows) {
      // The inverse is light like any other once haze, or an edge's average, acts on it. Up to the knee (level 231) that is
      // the colour itself. Above it these are known departures (docs/exposure-policy.md), listed above and not accepted here.
      const bright = name === 'white' || name === 'saturated', touched = scene === 'under haze' || scene.startsWith('edge');
      if (!(bright && touched)) assert.ok(off <= 1, `+${stops} ${name} ${scene}: ${off}`);
    }
    assert.equal(rows.length, 3 * (4 * 6 + 1), 'an edge had no partly covered pixels');
    return rows;
  },
  4: async () => {
    const result = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, out = {};
      // A box as a model: its own pass, with its own depth range.
      const box = new THREE.BoxGeometry(1, 1, 1).toNonIndexed(), position = box.attributes.position.array, normal = box.attributes.normal.array;
      const bytes = new Uint8Array(position.byteLength * 2); bytes.set(new Uint8Array(position.buffer)); bytes.set(new Uint8Array(normal.buffer), position.byteLength);
      const view = { buffer: 0, byteLength: position.byteLength }, accessor = { componentType: 5126, count: 36, type: 'VEC3' };
      const gltf = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
        buffers: [{ byteLength: bytes.length, uri: `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}` }], bufferViews: [{ ...view, byteOffset: 0 }, { ...view, byteOffset: position.byteLength }],
        accessors: [{ ...accessor, bufferView: 0, min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }, { ...accessor, bufferView: 1 }] };
      const url = URL.createObjectURL(new Blob([JSON.stringify(gltf)]));
      const items = [...window.globe({ atmosphere: 'Earth' }),
        { name: 'Craft', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [0, 0, 20000] }, geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 50, verticalFov: 50 } },
        { name: 'Model', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [0, 0, 14000] }, geometry: { type: 'Mesh', source: 'box.gltf', size: 2000 } }];
      const v = window.makeViewer(T, items, { modelResolver: () => url });
      v.setSolarExposurePolicy({ mode: 'fixed-reference', stops: 3 });
      v.setSensorsVisible(false); v.getBodyMesh('Craft').mesh.visible = false;
      for (let i = 0; i < 200 && !v.getBodyMesh('Model').isModelVisible; i++) await new Promise(r => setTimeout(r, 25));
      if (!v.getBodyMesh('Model').isModelVisible) throw new Error('the model did not load');
      const surface = document.createElement('canvas'); surface.style.cssText = 'position:absolute;left:0;top:0;width:256px;height:256px';
      v.renderer.domElement.parentElement.append(surface); v.setInstrumentView('Craft', { surface });
      window.look(v, [0, 0, 20000], [0, 0, 0], 50);
      v.renderFrame(); v.renderFrame();
      const colour = [18, 200, 160], count = (p, c = colour) => { let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] === c[0] && p[i + 1] === c[1] && p[i + 2] === c[2]) n++; return n; };
      const shown = c => ({ main: count(window.grab(v.renderer), c), instrument: count(surface.getContext('2d').getImageData(0, 0, surface.width, surface.height).data, c) });
      const material = (c = colour, toneMapped = false) => new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(...c.map(x => x / 255), THREE.SRGBColorSpace), toneMapped });
      const at = (m, x, y, z, size = 1500) => { const mesh = new THREE.Mesh(new THREE.BoxGeometry(size * 1e-3, size * 1e-3, size * 1e-3), m); mesh.position.set(x * 1e-3, y * 1e-3, z * 1e-3); v.scene.add(mesh); return mesh; };
      const frame = c => { v.renderFrame(); return shown(c); };
      out.none = shown();
      const line = at(material(), 3500, 0, 9000);
      out.added = frame(); out.second = frame(); out.layers = line.layers.mask;
      line.material.toneMapped = true; line.material.needsUpdate = true; out.lit = frame();
      line.material.toneMapped = false; line.material.needsUpdate = true; out.back = frame();
      T.setRenderPass(line, 'scene'); out.scene = frame();
      T.setRenderPass(line, 'annotation'); line.material.toneMapped = true; line.material.needsUpdate = true; out.explicit = frame();
      T.setRenderPass(line, null); line.material.toneMapped = false; line.material.needsUpdate = true; out.default = frame();
      v.scene.remove(line);
      // One face is an annotation, the others are lit.
      const face = [250, 10, 90], mixed = at(Array.from({ length: 6 }, (_, k) => (k === 4 ? material(face) : material([90, 90, 90], true))), 3500, 0, 9000);
      out.mixed = frame(face); const list = mixed.material; v.renderFrame(); out.mixedKept = mixed.material === list && mixed.layers.mask === 1;
      v.scene.remove(mixed);
      // Behind the model, behind the body, and beside them.
      const hidden = at(material(), 0, 0, 9000, 400); out.behindModel = frame(); hidden.position.z = -9; out.behindBody = frame(); hidden.position.set(3.5, 0, 9); out.beside = frame();
      // Streamed in after the frame started: from the next frame on, right at once.
      v.scene.remove(hidden); out.gone = frame();
      setTimeout(() => v.scene.add(hidden), 0); await new Promise(r => setTimeout(r, 20)); out.streamed = frame();
      out.error = v.renderer.getContext().getError();
      v.dispose(); return out;
    });
    console.log(JSON.stringify(result, null, 1));
    const seen = row => row.main > 50 && row.instrument > 50, none = row => row.main === 0 && row.instrument === 0;
    for (const name of ['added', 'second', 'back', 'explicit', 'default', 'scene', 'mixed', 'beside', 'streamed']) assert.ok(seen(result[name]), `${name}: ${JSON.stringify(result[name])}`);
    for (const name of ['none', 'lit', 'behindBody', 'gone']) assert.ok(none(result[name]), `${name}: ${JSON.stringify(result[name])}`);
    // The instrument view draws models in the body pass, without their own depth range: stage 6 of #212.
    assert.equal(result.behindModel.main, 0, 'a model must hide the annotation behind it');
    assert.deepEqual(result.added, result.second, 'the first frame differs from the second');
    assert.deepEqual([result.layers, result.mixedKept, result.error], [1, true, 0]);
    return result;
  },
};

const report = {};
try {
  for (const [n, run] of Object.entries(sections)) if (!only || only.includes(Number(n))) { report[n] = await run(); console.log(`section ${n} passes`); }
  if (out) { await mkdir(out, { recursive: true }); await writeFile(`${out}/scene-buffer.json`, JSON.stringify(report, null, 2)); }
  console.log('All checks pass.');
} finally {
  await browser.close();
}
