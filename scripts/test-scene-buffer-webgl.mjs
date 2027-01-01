/** The light buffer under pressure, eight-bit storage, colours shown as-is and annotation routing (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-scene-buffer-webgl.mjs [OUTPUT]
 *
 *   1. Allocation: every step of the fallback is forced by making WebGL itself
 *      refuse: fewer samples (counts colour AND depth support), none, fewer
 *      pixels, eight bits last. No WebGL object is left behind by a failed step, a
 *      resize, a catalog switch, dispose, or a lost and restored context. The same
 *      for the target of authored colour, which is made only when needed.
 *   2. Eight bits: photographs, overlapping drapes, umbra and black as with half
 *      floats; an atmosphere and an exposure sweep within stated bounds.
 *   3. Authored colour: photographs, white and saturated ones too, under haze
 *      and on partly covered edges, drapes under haze, a surface partly lit and
 *      partly as-is, a model in front of a drape, at 0, +2 and +6 stops, within a
 *      level of the calculated colour, in every kind of buffer.
 *   4. Annotations: an object added between frames is right in the instrument
 *      view's first frame, as are changes of intent, mixed materials, and
 *      lines behind a model.
 *   5. Whole scenes with authored colour, in the main and the instrument view: a
 *      photograph behind a real atmosphere, a ring, a half as-is surface, against
 *      what the light buffer itself holds. Every shader drawn into it has the
 *      second output. The target comes and goes without a trace. Frames nobody
 *      sees fill one pixel and do not change the next one shown.
 *   6. Memory that runs out after a good start: fewer pixels, then a pause
 *      without errors, then the same picture back, without a reload.
 *   7. No half floats, or no memory for the glare: no such target is attached,
 *      the reported state is the real one, and the Sun stays visible.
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
  args: process.platform === 'darwin' && process.env.CL_GPU !== 'software' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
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
    const v = new T.UniverseRenderer(canvas, universe, { solarExposure: { mode: 'normalized' }, scaleFactor: 1e-3, minBodyPixels: 0, showStars: false, showLabels: false, showTrajectories: false, ...options });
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
      // The target for authored colour, asked for in the middle of a frame.
      const authoredAttempt = (name, setup, options = { samples: 4 }) => {
        reset();
        const renderer = window.makeRenderer(T), buffer = new T.SceneBuffer(renderer, options), before = window.count();
        buffer.bind(); const without = buffer.info;
        setup();
        const attached = buffer.author(), outgrown = buffer.outgrown; buffer.present();
        const refit = outgrown ? buffer.fit(64, 64) : null, info = buffer.info;
        buffer.bind(); const then = info ? buffer.author() : null; buffer.present();
        reset(); buffer.dispose();
        const bound = renderer.getContext().getParameter(GL.FRAMEBUFFER_BINDING) === null;
        result.authored ??= {};
        result.authored[name] = { without, attached, outgrown, refit, info, then, bound, leaked: Object.values(window.count()).map((n, i) => n - Object.values(before)[i]) };
        renderer.dispose(); renderer.forceContextLoss();
      };
      const srgb = GL.SRGB8_ALPHA8;
      authoredAttempt('normal', () => {});
      authoredAttempt('single', () => {}, { samples: 0 });
      authoredAttempt('refused at 4 samples', () => { window.refuse.samples = (n, f) => f === srgb; });
      authoredAttempt('no common count', () => { window.refuse.counts = { [srgb]: new Int32Array([2]) }; });
      authoredAttempt('over its allowance', () => {}, { samples: 4, maxBytes: 64 * 64 * 60, authoredBytes: 64 * 64 * 10 });
      authoredAttempt('refused at every count', () => { window.refuse.storage = f => f === srgb; });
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
    for (const [name, row] of Object.entries(steps.authored)) {
      assert.deepEqual(row.leaked.slice(0, 2), [0, 0], `authored, ${name}: objects left behind`);
      assert.ok(row.bound, `authored, ${name}: the canvas is not bound after present`);
      assert.equal(row.without.authored, false, name);
    }
    const target = (name, attached, refit, samples, bytes) => {
      const row = steps.authored[name];
      assert.deepEqual([row.attached, row.outgrown, row.refit, row.info?.samples, row.info?.bytes, row.then], [attached, !attached, refit, samples, bytes === undefined ? undefined : 64 * 64 * bytes, bytes === undefined ? null : true], `authored, ${name}`);
    };
    target('normal', true, null, 4, 80); target('single', true, null, 0, 16);
    target('refused at 4 samples', false, true, 0, 16); target('no common count', false, true, 0, 16);
    target('over its allowance', false, true, 0, 16); target('refused at every count', false, false);
    const { bare, full, sizes, copy, bound, before, after } = steps.copies;
    assert.deepEqual([bare, full.bytes, full.peakBytes], [64 * 64 * 12, 64 * 64 * 33, 64 * 64 * 33], 'every copy is counted');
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
      const renderer = window.makeRenderer(T, S), buffers = [4, 0].map(samples => new T.SceneBuffer(renderer, { samples })), scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10);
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
      /** A surface whose fragment is part as-is, part lit. */
      const mixed = (c, share, l) => {
        const material = new THREE.ShaderMaterial({ uniforms: { a: { value: new THREE.Vector3(...c.map(b => linear(b) * share)) }, l: { value: new THREE.Vector3(...l) } },
          vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
          fragmentShader: `${T.DISPLAY_RESPONSE_GLSL}\nuniform vec3 a, l; void main(){ gl_FragColor = vec4(cosmolabeAuthor(a, l * toneMappingExposure), 1.0); }` });
        T.drawsAuthoredColour(material, () => true); return material;
      };
      let buffer = buffers[0];
      const shoot = () => { buffer.bind(); renderer.setClearColor(0, 1); renderer.clear(true, true, true); renderer.render(scene, camera); buffer.present(); return window.grab(renderer); };
      const mid = p => [...p.slice(4 * (S * 64 + 64), 4 * (S * 64 + 64) + 3)];
      // What each pixel shows when authored colour is kept apart from light: dimmed by haze and by
      // coverage as a displayed colour, with light added as `cosmolabeShownOver` adds it.
      const apart = (authored, lit) => { const over = T.displayResponse(authored.map((a, k) => a + lit[k])), alone = T.displayResponse(authored); return authored.map((a, k) => level(Math.min(1, a + over[k] - alone[k]))); };
      const photos = { white: [255, 255, 255], saturated: [255, 40, 0], grey: [200, 200, 200], dark: [90, 60, 30] };
      const T_ = [0.5, 0.6, 0.7], haze = [0.1, 0.08, 0.06], rows = [];
      const addHaze = () => {
        const order = scene.children.length;
        quad(new THREE.MeshBasicMaterial({ color: new THREE.Color(...T_), toneMapped: false, transparent: true, depthTest: false, blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor }), order);
        // As the atmosphere shell does: what dims the light dims the authored colour.
        const dim = scene.children.at(-1).material; dim.onBeforeCompile = shader => { shader.fragmentShader = shader.fragmentShader.replace(/}\s*$/, 'cosmolabeAuthored = gl_FragColor; }'); };
        quad(new THREE.MeshBasicMaterial({ color: new THREE.Color(...haze), transparent: true, depthTest: false, blending: THREE.AdditiveBlending }), order + 1);
      };
      for (buffer of buffers) for (const stops of [0, 2, 6]) {
        const e = renderer.toneMappingExposure = 2 ** stops;
        for (const [name, c] of Object.entries(photos)) {
          scene.clear(); quad(photo(c));
          rows.push({ stops, name, scene: 'alone', shown: mid(shoot()), apart: c });
          addHaze();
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
          addHaze();
          rows.push({ stops, name, scene: 'layers under haze', shown: mid(shoot()), apart: apart(c.map((b, k) => linear(0.5 * [0, 80, 255][k] + 0.5 * (0.4 * [255, 230, 0][k] + 0.6 * b)) * T_[k]), haze.map(v => v * e)) });
          scene.clear(); const l = [0.3, 0.2, 0.1]; quad(mixed(c, 0.6, l));
          rows.push({ stops, name, scene: 'partly lit', shown: mid(shoot()), apart: apart(c.map(b => 0.6 * linear(b)), l.map(v => v * e)) });
          addHaze();
          rows.push({ stops, name, scene: 'partly lit, haze', shown: mid(shoot()), apart: apart(c.map((b, k) => 0.6 * linear(b) * T_[k]), l.map((v, k) => (v * T_[k] + haze[k]) * e)) });
        }
        // The same layers over sunlit ground, with no photograph.
        scene.clear(); quad(light([0.3, 0.2, 0.1])); drape([255, 230, 0], 0.4); addHaze();
        const drawn = [255, 230, 0].map((b, k) => linear(0.4 * b + 0.6 * level(T.displayResponse([0.3, 0.2, 0.1].map(v => v * e))[k])));
        rows.push({ stops, name: 'ground', scene: 'drape under haze', shown: mid(shoot()), apart: apart(drawn.map((v, k) => v * T_[k]), haze.map(v => v * e)) });
        // A lit model in front of a white drape over sunlit ground.
        scene.clear(); quad(light([0.3, 0.3, 0.3])); drape([255, 255, 255], 0.8);
        const model = quad(light([0.1, 0.05, 0.02]), 3); model.position.z = 5;
        rows.push({ stops, name: 'model', scene: 'in front of a drape', shown: mid(shoot()), apart: T.displayResponse([0.1, 0.05, 0.02].map(v => v * e)).map(level) });
      }
      return rows.map(row => ({ ...row, off: Math.max(...row.shown.map((v, k) => Math.abs(v - row.apart[k]))) }));
    });
    for (const { stops, name, scene, shown, apart, off } of rows) if (process.env.CL_VERBOSE || off > 1) console.log(`+${stops} ${name.padEnd(9)} ${scene.padEnd(20)} shown ${String(shown).padEnd(12)} kept apart ${String(apart.map(Math.round)).padEnd(12)} off ${off.toFixed(1)}`);
    for (const { stops, name, scene, off } of rows) assert.ok(off <= 1, `+${stops} ${name} ${scene}: ${off}`);
    assert.equal(rows.length, 2 * 3 * (4 * 6 + 2) + 3 * 4 * 3, 'an edge had no partly covered pixels');
    // Layers that say where on screen they draw are copied and shown from there only. Same pixels as copying everything,
    // with patches apart, overlapping or followed by a photograph elsewhere, after a frame that filled the target.
    const patches = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, S = 128, out = [];
      const renderer = window.makeRenderer(T, S), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10), gl = renderer.getContext();
      const scene = material => { const x = new THREE.Scene(), m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material); m.rotation.z = 0.1; x.add(m); return x; };
      const uniforms = { ...T.backdropUniforms(), shown: { value: new THREE.Vector3() } };
      const drape = scene(new THREE.ShaderMaterial({ uniforms, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, premultipliedAlpha: true,
        vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }', fragmentShader: `${T.DISPLAY_BACKDROP_GLSL}\nuniform vec3 shown; void main(){ gl_FragColor = cosmolabeBlendOverScene(shown, 0.6); }`,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor }));
      const asIs = c => { const m = new THREE.MeshBasicMaterial({ color: c, depthTest: false }); T.showAsIs(m); return scene(m); };
      const ground = scene(new THREE.MeshBasicMaterial({ color: 0x8899aa })), white = asIs(0xffffff), red = asIs(0xff2800);
      const dim = new THREE.MeshBasicMaterial({ color: 0x808080, toneMapped: false, transparent: true, depthTest: false, blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor });
      dim.onBeforeCompile = shader => { shader.fragmentShader = shader.fragmentShader.replace(/}\s*$/, 'cosmolabeAuthored = gl_FragColor; }'); }; // As the atmosphere shell does.
      const haze = scene(dim);
      const layouts = { apart: [[5, 9, 30, 20], [80, 70, 33, 41]], overlapping: [[20, 20, 50, 50], [40, 45, 60, 30]], one: [[33, 17, 21, 60]] };
      for (const samples of [4, 0]) for (const [name, rects] of Object.entries(layouts)) for (const photo of [false, true]) {
        const buffer = new T.SceneBuffer(renderer, { samples });
        const shots = [true, false].map(told => {
          const draw = (x, rect) => { renderer.setScissorTest(!!rect); if (rect) renderer.setScissor(rect); renderer.render(x, camera); renderer.setScissorTest(false); };
          renderer.autoClear = false;
          buffer.bind(); renderer.clear(true, true, true); draw(white); buffer.present(); // Leaves white in every copy.
          buffer.bind(); renderer.setClearColor(0, 1); renderer.clear(true, true, true); draw(ground);
          rects.forEach((r, i) => { const rect = new THREE.Vector4(...r); uniforms.shown.value.set(i, 0.8, 0.1); T.readBackdrop(renderer, uniforms, told ? rect : null, true); draw(drape, rect); T.doneWithBackdrop(renderer); });
          if (photo) draw(red, new THREE.Vector4(100, 3, 20, 25));
          draw(haze); buffer.present(); return window.grab(renderer);
        });
        let drawn = 0; for (let i = 0; i < shots[0].length; i += 4) if (shots[0][i + 1] - shots[0][i + 2] > 30) drawn++;
        out.push({ samples, name, photo, drawn, differs: shots[0].reduce((n, x, i) => Math.max(n, Math.abs(x - shots[1][i])), 0), error: gl.getError() }); buffer.dispose();
      }
      return out;
    });
    for (const row of patches) assert.ok(row.differs === 0 && row.drawn > 100 && row.error === 0, `layers with a known place: ${JSON.stringify(row)}`);
    assert.equal(patches.length, 12);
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
  5: async () => {
    const result = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, linear = b => (b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4);
      const level = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055), rows = [], unwritten = new Set();
      // Reads the light at the middle of each view just before it is shown, and the shown pixel after.
      const spy = v => {
        const buffer = v.sceneBuffer, gl = v.renderer.getContext(), present = buffer.present.bind(buffer), draw = v.renderer.renderBufferDirect;
        const views = [];
        buffer.present = depth => {
          const at = v.renderer.getCurrentViewport(new THREE.Vector4()), x = Math.floor(at.x + at.z / 2), y = Math.floor(at.y + at.w / 2);
          const light = new Float32Array(4), shown = new Uint8Array(4);
          if (buffer.info.samples === 0) gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, light);
          const { authored } = buffer.info; present(depth);
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, shown);
          views.push({ light: [...light].slice(0, 3), shown: [...shown].slice(0, 3), authored });
        };
        // Every program drawn into the buffer must write the second output.
        v.renderer.renderBufferDirect = (...a) => {
          draw(...a);
          if (!v.renderer.getRenderTarget()?.isCosmolabeSceneBuffer || a[3].colorWrite === false) return;
          if (gl.getFragDataLocation(gl.getParameter(gl.CURRENT_PROGRAM), T.AUTHORED_OUTPUT) !== 1) unwritten.add(a[3].type);
        };
        return () => { views.length = 0; v.renderFrame(); return views.slice(); };
      };
      const apart = (authored, light) => { const both = T.displayResponse(authored.map((a, k) => a + light[k])), alone = T.displayResponse(authored); return authored.map((a, k) => level(Math.min(1, a + both[k] - alone[k]))); };
      const off = (shown, want) => Math.max(...shown.map((x, k) => Math.abs(x - want[k])));
      // The body of a Sensor's target, far behind the limb of a real atmosphere, 15 km above the ground.
      const far = [0, 6393, -30000], items = [...window.globe({ atmosphere: 'Earth' }),
        { name: 'Far', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: far }, geometry: { type: 'Globe', radius: 1 } },
        { name: 'Craft', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [0, 6393, 15000] }, geometry: { type: 'Sensor', target: 'Far', shape: 'rectangular', horizontalFov: 0.5, verticalFov: 0.5 } }];
      const errors = [];
      let light0;
      for (const antialias of [false, true]) {
        const v = window.makeViewer(T, items, { antialias }), feed = document.createElement('canvas');
        feed.style.cssText = 'position:absolute;right:0;top:0;width:96px;height:96px'; v.renderer.domElement.parentElement.append(feed);
        v.setSensorsVisible(false); for (const name of ['Far', 'Craft']) v.getBodyMesh(name).mesh.visible = false;
        window.look(v, [0, 6393, 15000], far, 0.5); v.setInstrumentView('Craft', { surface: feed });
        const patch = new THREE.Mesh(new THREE.PlaneGeometry(8, 8)); patch.position.set(...far.map(x => x * 1e-3)); v.scene.add(patch);
        const frame = spy(v);
        const with_ = (material, stops) => { v.setSolarExposurePolicy({ mode: 'fixed-reference', stops }); patch.material = material; v.renderFrame(); return frame(); };
        const lit = c => new THREE.MeshBasicMaterial({ color: new THREE.Color(c, c, c) });
        // The light is stored in half floats, whose rounding alone moves the expected level by a tenth. A line through many brightnesses has none of it.
        const steps = Array.from({ length: 16 }, (_, i) => 0.3 + 0.097 * i), seen = steps.map(s => with_(lit(s), 0)), mean = steps.reduce((a, b) => a + b) / steps.length, spread = steps.reduce((a, s) => a + (s - mean) ** 2, 0);
        const air = [0, 1].map(n => [0, 1, 2].map(k => { const at = seen.map(view => view[n].light[k]), T = steps.reduce((a, s, i) => a + (s - mean) * at[i], 0) / spread; return { T, light: at.reduce((a, b) => a + b) / at.length - T * mean }; })); light0 ??= air;
        const photo = c => { const m = new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(...c.map(b => b / 255), THREE.SRGBColorSpace) }); T.showAsIs(m); return m; };
        for (const c of [[255, 255, 255], [255, 40, 0], [90, 60, 30]]) for (const stops of [0, 2, 6]) {
          const views = with_(photo(c), stops);
          views.forEach((view, n) => {
            const row = { antialias, view: ['instrument', 'main'][n], c, stops, shown: view.shown, authored: view.authored };
            // Samples cannot be read back, so both kinds are held to what the light alone says without them.
            const t = (antialias ? light0 : air)[n], T_ = t.map(c => c.T);
            row.through = T_; // The picture itself is stored in eight bits, so its light is that of the nearest level.
            row.want = apart(c.map((b, k) => linear(Math.round(level(linear(b) * T_[k])))), t.map(c => c.light * 2 ** stops)); row.off = off(view.shown, row.want);
            rows.push(row);
          });
        }
        errors.push(v.renderer.getContext().getError()); v.dispose();
      }
      // A ring in front of its planet with air: 0.6 of its own shown colour over what is behind it, in sRGB values.
      const ringed = window.globe({ atmosphere: 'Earth' }); ringed.push({ name: 'Rings', class: 'planet', center: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Rings', innerRadius: 8000, outerRadius: 16000 } });
      ringed[1].trajectory.position = [0, 0.7e8, 1.3e8];
      const v = window.makeViewer(T, ringed, { antialias: false }), ring = [...v.ringMeshes.values()][0].ring;
      // From above its plane, through the ring to sunlit ground below it.
      window.look(v, [0, 7600, 17000], [0, -3800, 5000]);
      const frame = spy(v), rings = [];
      for (const stops of [0, 2, 6]) {
        v.setSolarExposurePolicy({ mode: 'fixed-reference', stops });
        ring.visible = false; frame(); const [behind] = frame(); ring.visible = true;
        const material = ring.ringMesh.material; material.opacity = 1; const [solid] = frame(); material.opacity = 0.6; const [seen] = frame();
        const under = T.displayResponse(behind.light).map(level);
        rings.push({ stops, behind: under.map(Math.round), solid: solid.shown, shown: seen.shown, differs: off(solid.shown, under), off: off(seen.shown, solid.shown.map((x, k) => 0.6 * x + 0.4 * under[k])) });
      }
      errors.push(v.renderer.getContext().getError()); v.dispose();
      // The first layer over nothing authored is written, not blended. With edges, haze and a photograph behind or in front, that changes no pixel.
      const written = [], get = WebGL2RenderingContext.prototype.getExtension;
      for (const photo of [false, true]) {
        const v = window.makeViewer(T, ringed, { antialias: true }), gl = v.renderer.getContext(); window.look(v, [3000, 7600, 17000], [0, 0, 0]);
        if (photo) { const m = new THREE.MeshBasicMaterial({ color: 0xff2800 }); T.showAsIs(m); const card = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), m); card.position.set(8, 0, 6); card.rotation.set(0.3, 0.2, 0.4); v.scene.add(card); }
        const separate = gl.getExtension('OES_draw_buffers_indexed'); let off = 0;
        if (separate) { const f = separate.disableiOES; separate.disableiOES = (...a) => { off++; return f.apply(separate, a); }; }
        const shots = [false, true].map(without => { WebGL2RenderingContext.prototype.getExtension = function (n) { return without && n === 'OES_draw_buffers_indexed' ? null : get.call(this, n); }; const before = off; v.renderFrame(); v.renderFrame(); return [window.grab(v.renderer), off - before]; });
        WebGL2RenderingContext.prototype.getExtension = get;
        written.push({ photo, supported: !!separate, used: shots.map(s => s[1]), differs: shots[0][0].reduce((n, x, i) => Math.max(n, Math.abs(x - shots[1][0][i])), 0) });
        errors.push(gl.getError()); v.dispose();
      }
      // A ring copies only the part of the screen that holds it. Copying everything gives the same pixels.
      const placed = [], copy = T.SceneBuffer.prototype.backdrop;
      for (const antialias of [true, false]) {
        const v = window.makeViewer(T, ringed, { antialias }), gl = v.renderer.getContext();
        const m = new THREE.MeshBasicMaterial({ color: 0xff2800 }); T.showAsIs(m); const card = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), m); card.position.set(8, 0, 6); v.scene.add(card);
        const poses = { far: [[9000, 30000, 90000], [0, 0, 0]], edge: [[60000, 0, 900], [0, 0, 0]], corner: [[9000, 30000, 60000], [16000, 12000, 0]], close: [[3000, 7600, 17000], [0, 0, 0]], inside: [[9000, 300, 9000], [-9000, 0, 0]], away: [[9000, 30000, 60000], [9000, 60000, 160000]] };
        for (const photo of [false, true]) for (const [name, [from, to]] of Object.entries(poses)) {
          card.visible = photo; window.look(v, from, to);
          let share = 1;
          const shots = [false, true].map(whole => { T.SceneBuffer.prototype.backdrop = function (rect) { if (!whole && rect) share = rect.z * rect.w / 65536; return copy.call(this, whole ? null : rect); }; v.renderFrame(); v.renderFrame(); return window.grab(v.renderer); });
          T.SceneBuffer.prototype.backdrop = copy;
          placed.push({ antialias, photo, name, share, lit: shots[0].filter((x, i) => i % 4 < 3 && x > 8).length, differs: shots[0].reduce((n, x, i) => Math.max(n, Math.abs(x - shots[1][i])), 0) });
        }
        errors.push(gl.getError()); v.dispose();
      }
      // The Moon with 0.55 of its colour shown as-is and the rest lit.
      const moon = [{ ...window.globe()[0], name: 'Moon' }, window.globe()[1]], m = window.makeViewer(T, moon, { antialias: false }), body = m.getBodyMesh('Moon'), share = body.lunarGlobeLighting.surfaceAsIs;
      window.look(m, [9000, 0, 14000]);
      const moonFrame = spy(m), halves = [], c = body.mesh.material.color.toArray();
      for (const stops of [0, 2, 6]) {
        m.setSolarExposurePolicy({ mode: 'fixed-reference', stops });
        share.value = 0; moonFrame(); const [lit] = moonFrame(); share.value = 0.55; const [seen] = moonFrame();
        halves.push({ stops, lit: lit.light, before: lit.authored, authored: seen.authored, shown: seen.shown, off: off(seen.shown, apart(c.map(x => 0.55 * x), lit.light.map(x => 0.45 * x))) });
      }
      errors.push(m.renderer.getContext().getError()); m.dispose();
      // It comes with the first photograph and goes some frames after the last, and nothing is left of it.
      const bare = [...window.globe({ atmosphere: 'Earth' })], life = {};
      for (const antialias of [true, false]) {
        const v = window.makeViewer(T, bare, { antialias }, 200); window.look(v, [15000, 0, 12000]);
        const shot = () => { v.renderFrame(); return window.grab(v.renderer); }, differ = (a, b) => a.reduce((n, x, i) => Math.max(n, Math.abs(x - b[i])), 0);
        shot(); const before = shot(), objects = window.count(), bytes = v.getSceneBufferInfo().bytes;
        const card = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), photo_()); card.position.set(8, 4, 6); card.lookAt(15, 0, 12);
        function photo_() { const m = new THREE.MeshBasicMaterial({ color: 0xffffff }); T.showAsIs(m); return m; }
        v.scene.add(card); const first = shot(), second = shot(), held = v.getSceneBufferInfo();
        const sizes = []; for (const size of [150, 200, 170, 200]) { v.renderer.domElement.style.width = v.renderer.domElement.style.height = `${size}px`; v.resize(size, size); v.renderFrame(); sizes.push(window.count()); }
        const resized = differ(first, shot());
        v.scene.remove(card); const after = shot(), idle = v.getSceneBufferInfo().bytes;
        for (let i = 0; i < 130; i++) v.renderFrame();
        card.geometry.dispose(); card.material.dispose();
        const released = v.getSceneBufferInfo(), gone = window.count(), late = shot(), error = v.renderer.getContext().getError();
        v.dispose();
        // Airless, as in section 1: an atmosphere's tables are not redrawn after a restore.
        const w = window.makeViewer(T, window.globe(), { antialias }, 200); window.look(w, [15000, 0, 12000]); const again = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), photo_()); again.position.copy(card.position); again.quaternion.copy(card.quaternion); w.scene.add(again);
        w.renderFrame(); w.renderFrame(); const kept = window.grab(w.renderer), context = w.renderer.getContext().getExtension('WEBGL_lose_context'), wait = name => new Promise(r => w.renderer.domElement.addEventListener(name, r, { once: true }));
        const lost = wait('webglcontextlost'); context.loseContext(); await lost; w.renderFrame(); await new Promise(r => setTimeout(r, 0));
        const back = wait('webglcontextrestored'); context.restoreContext(); await back; w.renderFrame(); w.renderFrame();
        const restored = differ(kept, window.grab(w.renderer)); w.dispose();
        life[antialias ? 'msaa' : 'single'] = { first: differ(first, second), changed: differ(first, before), unchanged: [differ(before, after), differ(before, late)], bytes, held: held.bytes, authored: held.authored, idle, released: released.bytes,
          stays: sizes.every(o => JSON.stringify(o) === JSON.stringify(sizes[0])), resized, objects, gone, restored, error };
      }
      return { rows, rings, written, placed, halves, life, errors, unwritten: [...unwritten] };
    });
    if (process.env.CL_VERBOSE) console.log(JSON.stringify(result, null, 1));
    for (const row of result.rows) assert.ok(row.off <= 1 && row.authored, `photograph behind air: ${JSON.stringify(row)}`);
    assert.equal(result.rows.length, 2 * 2 * 9);
    // Raw GLSL ES 1.00 is drawn the same beside a photograph as without one, with everything 3.00 says differently.
    const raw = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, said = []; console.warn = m => said.push(m);
      const texture = new THREE.DataTexture(new Uint8Array([200, 40, 20, 255, 20, 60, 220, 255, 30, 200, 60, 255, 90, 90, 90, 255]), 2, 2); texture.needsUpdate = true;
      const sources = {
        plain: ['varying vec2 at; attribute vec2 uv; void main() { at = uv;', 'varying vec2 at; void main() { gl_FragColor = vec4(at, 0.2, 1.0); }'],
        renamed: ['varying vec2 smooth; attribute vec2 uv; float round(float x) { return x; } void main() { smooth = uv * round(1.0);', 'uniform sampler2D texture; varying vec2 smooth; vec4 sample(vec2 p) { return texture2D(texture, p, 0.0); } void main() { if (smooth.x > 0.9) discard; gl_FragData[0] = sample(smooth) * 0.5 + texture2D(texture, smooth) * 0.5; }'],
        vertexLookup: ['uniform sampler2D texture; varying vec3 at; attribute vec2 uv; void main() { at = texture2DLod(texture, uv, 0.0).rgb;', 'varying vec3 at; void main() { gl_FragColor = vec4(at, 0.5); }'],
      };
      const rows = {};
      for (const [name, [vertex, fragment]] of Object.entries(sources)) {
        const shown = [false, true].map(photo => {
          const v = window.makeViewer(T, window.globe(), {}, 160); window.look(v, [15000, 0, 12000]);
          const add = (material, x) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material); m.position.copy(v.camera.position).add(new THREE.Vector3(x, 0, -8).applyQuaternion(v.camera.quaternion)); m.quaternion.copy(v.camera.quaternion); v.scene.add(m); return m; };
          if (photo) { const m = new THREE.MeshBasicMaterial({ color: 0xff2800 }); T.showAsIs(m); add(m, -3); }
          add(new THREE.RawShaderMaterial({ transparent: true, depthTest: false, uniforms: { texture: { value: texture } },
            vertexShader: `precision highp float; attribute vec3 position; uniform mat4 modelViewMatrix, projectionMatrix; ${vertex} gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`, fragmentShader: `precision highp float; ${fragment}` }), 2);
          v.renderFrame(); v.renderFrame(); const p = window.grab(v.renderer), S = Math.sqrt(p.length / 4), half = []; for (let y = 0; y < S; y++) for (let x = Math.ceil(S / 2); x < S; x++) for (let c = 0; c < 3; c++) half.push(p[(y * S + x) * 4 + c]);
          const info = v.getSceneBufferInfo(), error = v.renderer.getContext().getError(); v.dispose(); return { half, authored: info.authored, error };
        });
        rows[name] = { most: shown[0].half.reduce((m, x, i) => Math.max(m, Math.abs(x - shown[1].half[i])), 0), lit: shown[0].half.filter(x => x > 40).length, authored: shown.map(s => !!s.authored), error: shown.map(s => s.error) };
      }
      return { rows, said };
    });
    console.log(JSON.stringify(raw));
    for (const [name, r] of Object.entries(raw.rows)) assert.ok(r.most <= 1 && r.lit > 500 && r.authored[1] && !r.authored[0] && !r.error.some(Boolean), `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(raw.said.filter(m => /GLSL ES 1.00/.test(m)), []);
    // The check itself: a shader that cannot have the output is found, WebGL refuses its draw, and the console says so.
    const old = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, said = []; console.warn = m => said.push(m);
      const renderer = window.makeRenderer(T), buffer = new T.SceneBuffer(renderer, { samples: 4 }), gl = renderer.getContext();
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.RawShaderMaterial({ vertexShader: 'attribute vec3 position; void main() { gl_Position = vec4(position, 1.0); }', uniforms: { sample: { value: 1 } }, fragmentShader: 'precision highp float; uniform float sample; void main() { gl_FragColor = vec4(sample); }' })); // `sample` is reserved in 3.00, and the page knows the uniform by it.
      mesh.frustumCulled = false; buffer.bind(); renderer.clear(true, true, true); buffer.author(); renderer.render(mesh, new THREE.Camera());
      const at = gl.getFragDataLocation(gl.getParameter(gl.CURRENT_PROGRAM), T.AUTHORED_OUTPUT), error = gl.getError() === gl.INVALID_OPERATION; buffer.present();
      // Disposed and used again, with a shader first compiled after that.
      buffer.dispose(); buffer.bind(); renderer.clear(true, true, true); buffer.author();
      const photo = new THREE.MeshBasicMaterial({ color: 0xff2800 }); T.showAsIs(photo); renderer.render(new THREE.Mesh(mesh.geometry, photo), new THREE.Camera()); buffer.present();
      const again = new Uint8Array(4); gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, again);
      return { at, error, again: [...again].slice(0, 3), later: gl.getError(), said: said.filter(m => /GLSL ES 1.00/.test(m)).length };
    }, { refusals: true });
    assert.deepEqual(old, { at: -1, error: true, again: [255, 40, 0], later: 0, said: 1 });
    assert.ok(result.rows[0].through.every(t => t > 0.05 && t < 0.98), `the patch is not behind the air: ${result.rows[0].through}`);
    for (const row of result.rings) assert.ok(row.off <= 1 && row.differs > 20, `ring: ${JSON.stringify(row)}`);
    for (const row of result.halves) assert.ok(row.off <= 1 && row.authored && Math.min(...row.lit) > 0.02, `half as-is: ${JSON.stringify(row)}`);
    for (const row of result.written) assert.ok(row.differs === 0 && row.used[1] === 0 && (!row.supported || row.photo || row.used[0] > 0), `written instead of blended: ${JSON.stringify(row)}`);
    console.log(JSON.stringify(result.written));
    if (process.env.CL_VERBOSE) for (const row of result.placed) console.log(JSON.stringify(row));
    assert.equal(result.placed.length, 24);
    for (const row of result.placed) assert.ok(row.differs === 0 && (row.name === 'away' || row.lit > 100) && (!['far', 'edge', 'away'].includes(row.name) || row.share < 0.6), `a ring's part of the screen: ${JSON.stringify(row)}`);
    assert.equal(result.halves[0].before, false, 'a lit Moon made the authored target');
    assert.deepEqual([...result.errors, ...result.unwritten], [0, 0, 0, 0, 0, 0, 0, 0], 'GL errors, or shaders without the second output');
    for (const [name, l] of Object.entries(result.life)) {
      const all = name === 'msaa' ? [60, 80] : [17, 21]; // With the depth copy for annotations where there is one.
      assert.ok(l.authored && l.held - l.bytes === 200 * 200 * (all[1] - all[0]) && l.idle === l.held && l.released === l.bytes, `${name} bytes: ${JSON.stringify(l)}`);
      assert.deepEqual([l.first, l.unchanged, l.stays, l.resized, l.restored, l.error], [0, [0, 0], true, 0, 0, 0], `${name}: ${JSON.stringify(l)}`);
      assert.ok(l.changed > 50, `${name}: the photograph is not seen`);
      assert.deepEqual([l.gone.Framebuffer, l.gone.Renderbuffer], [l.objects.Framebuffer, l.objects.Renderbuffer], `${name}: objects left behind`);
    }
    // A host that shows only its last frame draws the others at one pixel, and the last one is as it always was.
    const unseen = await inPage(async () => {
      const T = await import('/current.js'), v = makeViewer(T, globe({ atmosphere: 'Earth' }));
      look(v, [9000, 3000, 12000]);
      const shown = () => { v.renderFrame(); return grab(v.renderer); }, lit = p => p.reduce((n, x, i) => n + (i % 4 < 3 && x > 0), 0);
      shown();
      const before = shown();
      v.setMainViewUnseen(true);
      v.renderer.setRenderTarget(null); v.renderer.setClearColor(0, 1); v.renderer.clear(); // or the last picture stays
      const hidden = lit(shown()), scissor = v.renderer.getScissorTest();
      v.setMainViewUnseen(false);
      const after = shown();
      return { lit: lit(before), hidden, scissor, differs: after.reduce((n, x, i) => n + (x !== before[i]), 0) };
    });
    assert.ok(unseen.lit > 1000 && unseen.hidden <= 3 && !unseen.scissor && unseen.differs === 0, `unseen frames: ${JSON.stringify(unseen)}`);
    return result;
  },
  6: async () => {
    const result = await inPage(async () => {
      const T = await import('/current.js'), { THREE } = T, GL = WebGL2RenderingContext, none = () => false, out = {};
      const wait = ms => new Promise(r => setTimeout(r, ms)), differ = (a, b) => a.length !== b.length ? -1 : a.reduce((n, x, i) => Math.max(n, Math.abs(x - b[i])), 0);
      const lit = p => p.reduce((n, x, i) => n + (i % 4 < 3 && x > 0 ? 1 : 0), 0);
      for (const [name, photo] of [['light', false], ['photograph', true]]) {
        const v = window.makeViewer(T, window.globe({ atmosphere: 'Earth' })), canvas = v.renderer.domElement; window.look(v, [15000, 0, 12000]);
        if (photo) { const m = new THREE.MeshBasicMaterial({ color: 0xffffff }); T.showAsIs(m); const card = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), m); card.position.set(8, 4, 6); card.lookAt(15, 0, 12); v.scene.add(card); }
        const size = n => { canvas.style.width = canvas.style.height = `${n}px`; v.resize(n, n); };
        const state = () => ({ info: v.getSceneBufferInfo(), canvas: canvas.width, lit: lit(window.grab(v.renderer)) });
        v.renderFrame(); v.renderFrame(); const first = window.grab(v.renderer), row = out[name] = { thrown: 0, started: state() };
        // Nothing above 150 x 150 fits any more, with samples or without.
        const big = (w, h) => w * h > 150 * 150;
        window.refuse.storage = (f, w, h) => (f === GL.RGBA16F || f === GL.SRGB8_ALPHA8) && big(w, h); window.refuse.samples = () => true;
        const frames = n => { for (let i = 0; i < n; i++) try { v.renderFrame(); } catch { row.thrown++; } };
        size(260); frames(3); row.less = state();
        // Then nothing at all.
        window.refuse.storage = f => f === GL.RGBA16F; size(250); await wait(2100); frames(3); row.nothing = { info: v.getSceneBufferInfo(), objects: window.count() };
        window.asked.length = 0; frames(5); row.askedWhileWaiting = window.asked.length;
        await wait(2100); frames(1); row.still = v.getSceneBufferInfo().limited;
        // Memory is back.
        window.refuse.storage = none; window.refuse.samples = none; size(256); await wait(2100); frames(2);
        while (v.renderer.getContext().getError());
        row.back = { ...state(), off: differ(first, window.grab(v.renderer)) }; frames(1); row.error = v.renderer.getContext().getError();
        v.dispose();
      }
      // The first photograph does not fit at 4 samples: the very frame it appears in is already right.
      const v = window.makeViewer(T, window.globe({ atmosphere: 'Earth' })); window.look(v, [15000, 0, 12000]); v.renderFrame();
      const samples = v.getSceneBufferInfo().samples; window.refuse.samples = (n, f) => f === GL.SRGB8_ALPHA8;
      const m = new THREE.MeshBasicMaterial({ color: 0xffffff }); T.showAsIs(m); const card = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), m); card.position.set(8, 0, 6); card.lookAt(15, 0, 12); v.scene.add(card);
      v.renderFrame(); const a = window.grab(v.renderer), info = v.getSceneBufferInfo(); v.renderFrame();
      out.first = { samples, now: info.samples, limited: info.limited, authored: info.authored, middle: [...a.slice(4 * (256 * 128 + 128), 4 * (256 * 128 + 128) + 3)], second: differ(a, window.grab(v.renderer)) };
      v.scene.remove(card); for (let i = 0; i < 130; i++) v.renderFrame(); out.first.after = v.getSceneBufferInfo().samples;
      v.dispose(); window.refuse.samples = none;
      return out;
    }, { refusals: true });
    console.log(JSON.stringify(result));
    for (const name of ['light', 'photograph']) {
      const { thrown, started, less, nothing, askedWhileWaiting, still, back, error } = result[name];
      assert.deepEqual([thrown, askedWhileWaiting, error], [0, 0, 0], name);
      assert.ok(less.info.format === 'rgba16f' && less.info.limited.includes('resolution') && less.canvas <= 150 && less.canvas > 90 && less.lit > 100, `${name}: ${JSON.stringify(less)}`);
      assert.deepEqual([nothing.info.limited, nothing.info.bytes, still], [['memory'], 0, ['memory']], name);
      assert.deepEqual([back.info, back.canvas, back.off], [started.info, started.canvas, 0], `${name}: the picture did not come back`);
    }
    const { first } = result;
    assert.deepEqual([first.samples, first.now, first.authored, first.middle, first.second, first.after], [4, 0, true, [255, 255, 255], 0, 4], JSON.stringify(first));
    return result;
  },
  7: async () => {
    const result = await inPage(async () => {
      const T = await import('/current.js'), GL = WebGL2RenderingContext, proto = GL.prototype, none = () => false, out = {};
      // This browser does have half floats, so watch for what a device without them would refuse: attaching one.
      const formats = new WeakMap(), attached = []; let bound = null;
      const bind = proto.bindTexture; proto.bindTexture = function (t, x) { if (t === this.TEXTURE_2D) bound = x; return bind.call(this, t, x); };
      for (const name of ['texStorage2D', 'texImage2D']) { const f = proto[name]; proto[name] = function (...a) { if (bound) formats.set(bound, a[2]); return f.apply(this, a); }; }
      const attach = proto.framebufferTexture2D; proto.framebufferTexture2D = function (...a) { if (window.refuse.extension && [this.RGBA16F, this.RGBA32F].includes(formats.get(a[3]))) attached.push(formats.get(a[3])); return attach.apply(this, a); };
      const brightest = v => { const p = window.grab(v.renderer), S = 256; let top = 0, n = 0; for (let y = 118; y < 138; y++) for (let x = 118; x < 138; x++) { const g = p[4 * (y * S + x) + 1]; top = Math.max(top, g); if (g > 100) n++; } return { top, n }; };
      const sky = au => { const items = window.globe(); items[0].trajectory.position = [50000, 0, 0]; return [items, [0, 0, 149597870 * (1 - au)]]; };
      const view = (au, options) => { const [items, eye] = sky(au), v = window.makeViewer(T, items, options); window.look(v, eye, [eye[0], eye[1], eye[2] + 1e6]); return v; };
      const state = v => { v.renderFrame(); v.renderFrame(); return { sun: brightest(v), effects: v.opticalEffects, bloom: v.getBloomEffect() !== null, error: v.renderer.getContext().getError() }; };
      for (const [name, au] of [['resolved', 0.05], ['unresolved', 1], ['distant', 30]]) for (const antialias of [true, false]) {
        const row = out[`${name}${antialias ? '' : ', no antialiasing'}`] = {};
        let v = view(au, { antialias, bloom: { enabled: true } }); row.usual = state(v); v.dispose();
        window.refuse.extension = true;
        v = view(au, { antialias, bloom: { enabled: true } }); row.started = state(v);
        v.setBloom({ enabled: false }); row.off = state(v); v.setBloom({ enabled: true, strength: 1 }); row.toggled = state(v); v.dispose();
        window.refuse.extension = false;
      }
      out.attached = attached;
      // Half floats, but no memory: for the small targets of the optical core, then for the halo's large ones.
      window.refuse.storage = (f, w) => f === GL.RGBA16F && w === 10;
      let v = view(1, {}); out.noCore = state(v); window.refuse.storage = none; await new Promise(r => setTimeout(r, 2100)); out.coreBack = state(v); v.dispose();
      v = view(0.05, {}); v.renderFrame(); window.refuse.storage = (f, w) => f === GL.RGBA16F && w > 10; v.setBloom({ enabled: true }); v.renderFrame();
      while (v.renderer.getContext().getError()); out.noHalo = state(v); window.refuse.storage = none; v.setBloom({ enabled: true }); out.haloBack = state(v); v.dispose();
      // A generic glowing body, for the bloom targets.
      const glow = [{ name: 'Lamp', class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius: 6378.1, emissive: true } }];
      v = window.makeViewer(T, glow); window.look(v, [0, 0, 30000]); v.renderFrame(); window.refuse.storage = f => f === GL.RGBA16F; v.setBloom({ enabled: true }); v.renderFrame();
      while (v.renderer.getContext().getError()); out.noBloom = state(v); window.refuse.storage = none; v.setBloom({ enabled: true }); out.bloomBack = state(v); v.dispose();
      return out;
    }, { refusals: true });
    const { attached, noCore, coreBack, noHalo, haloBack, noBloom, bloomBack, ...rows } = result;
    console.log(JSON.stringify(result));
    assert.deepEqual(attached, [], 'a half-float target was attached without support for one');
    for (const [name, { usual, started, off, toggled }] of Object.entries(rows)) {
      assert.deepEqual(usual.effects, { bloom: 'on', glare: 'on', sun: 'on', atmospheres: 'on' }, name);
      for (const [step, row] of Object.entries({ usual, started, off, toggled })) {
        // The usual optical core fades with distance; at 30 au there is little of it in so small a view.
        const seen = step !== 'usual' ? row.sun.top > 180 && row.sun.n >= 4 : name.startsWith('distant') || row.sun.top > 100;
        assert.ok(seen && row.error === 0, `${name}, ${step}: the Sun is gone: ${JSON.stringify(row)}`);
      }
      for (const row of [started, toggled]) assert.deepEqual([row.effects, row.bloom], [{ bloom: 'unsupported', glare: 'unsupported', sun: 'unsupported', atmospheres: 'unsupported' }, false], name);
      assert.deepEqual([off.effects.bloom, off.effects.glare], ['off', 'off'], name);
    }
    assert.ok(noCore.effects.sun === 'memory' && noCore.sun.top > 180 && coreBack.effects.sun === 'on' && coreBack.sun.top > 100, JSON.stringify([noCore, coreBack]));
    assert.ok(noHalo.effects.glare === 'memory' && noHalo.sun.top > 180 && noHalo.error === 0 && haloBack.effects.glare === 'on', JSON.stringify([noHalo, haloBack]));
    assert.ok(noBloom.effects.bloom === 'memory' && noBloom.error === 0 && bloomBack.effects.bloom === 'on', JSON.stringify([noBloom, bloomBack]));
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
