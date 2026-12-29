#!/usr/bin/env node
/** Frame time and scene-buffer memory of five views, for #212.
 *
 *   npm run build && node scripts/benchmark-scene-buffer.mjs [--baseline /path/to/other/built/checkout]
 *
 * Draws a sky from the ground, a textured Earth from orbit, that orbit with an
 * instrument window, with a photograph shown as-is over a third of the view, and
 * with that photograph and two ring layers over most of it: the last two need the
 * second colour target, and the rings copy the picture under them. At 1920x1080 and 3024x1964, on the standard and constrained
 * device tiers. With a baseline, frames of the two builds alternate, so heat and
 * load affect both alike. Options: --size 1920x1080, --tier standard, --view sky,
 * --frames 30, --json FILE, --headed.
 *
 * Read the renderer it prints first. SwiftShader or llvmpipe is software: its
 * times say nothing about a GPU. Each time is a whole frame, from the call to
 * the last pixel, which includes the CPU's share.
 * The baseline may be older than the scene buffer: main, for one.
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const { values: options } = parseArgs({ options: {
  baseline: { type: 'string' }, size: { type: 'string' }, tier: { type: 'string' }, view: { type: 'string' },
  frames: { type: 'string', default: '30' }, json: { type: 'string' }, headed: { type: 'boolean', default: false },
} });
const sizes = (options.size ? [options.size] : ['1920x1080', '3024x1964']).map(s => s.split('x').map(Number));
const tiers = options.tier ? [options.tier] : ['standard', 'constrained'];
const views = options.view ? [options.view] : ['sky', 'orbit', 'instrument', 'photo', 'drape'];

const bundle = async root => (await build({ stdin: { resolveDir: resolve(root), loader: 'js', contents: `
  export * as THREE from 'three';
  ${existsSync(resolve(root, 'packages/three/dist/DisplayResponse.js')) ? "import * as response from './packages/three/dist/DisplayResponse.js';" : 'const response = {};'}
  // Before the second colour target, a photograph shown as-is was a material that skipped tone mapping.
  export const showAsIs = response.showAsIs ?? (material => { material.toneMapped = false; });
  export { Universe } from './packages/core/dist/Universe.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';` },
  bundle: true, write: false, format: 'esm', platform: 'browser', external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const bundles = { '/current.js': await bundle('.') };
if (options.baseline) bundles['/baseline.js'] = await bundle(options.baseline);

const map = new PNG({ width: 2048, height: 1024 });
for (let y = 0, i = 0; y < 1024; y++) for (let x = 0; x < 2048; x++, i += 4) map.data.set([60 + (x >> 5) * 37 % 120, 60 + (y >> 5) * 11 % 120, 90 + (x * y >> 12) % 100, 255], i);
const mapPng = PNG.sync.write(map);

const browser = await chromium.launch({ headless: !options.headed, executablePath: process.env.CHROMIUM_PATH,
  args: process.platform === 'darwin' ? ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu']
    : ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const rows = [];
let gpu;
try {
  for (const size of sizes) for (const tier of tiers) for (const view of views) {
    const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
    page.on('pageerror', e => console.error(e.message));
    await page.route('http://benchmark.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/map.png') return route.fulfill({ contentType: 'image/png', body: mapPng });
      return bundles[path] ? route.fulfill({ contentType: 'text/javascript', body: bundles[path] })
        : route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><style>body{margin:0;background:black}</style>' });
    });
    await page.goto('http://benchmark.test/');
    const result = await page.evaluate(async ({ scripts, size, tier, view, frames }) => {
      const open = async script => {
        const { THREE, showAsIs, Universe, UniverseRenderer } = await import(script);
        const box = document.createElement('div'), canvas = document.createElement('canvas'), feed = document.createElement('canvas');
        box.style.cssText = `position:absolute;inset:0;width:${size[0]}px;height:${size[1]}px`;
        canvas.style.cssText = 'width:100%;height:100%;display:block'; feed.style.cssText = 'position:absolute;right:16px;top:16px;width:480px;height:360px';
        box.append(canvas); if (view === 'instrument') box.append(feed); document.body.append(box);
        const universe = new Universe();
        universe.loadCatalog({ name: 'benchmark', items: [
          { name: 'Earth', class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Globe', radius: 6378.1, atmosphere: 'Earth', baseMap: 'http://benchmark.test/map.png' } },
          { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [0, 0, 149597870] }, geometry: { type: 'Globe', radius: 695000 } },
          { name: 'Craft', class: 'spacecraft', trajectory: { type: 'FixedPoint', position: [9000, 2000, 7000] },
            geometry: { type: 'Sensor', target: 'Earth', shape: 'rectangular', horizontalFov: 50, verticalFov: 40 } },
          ...(view === 'drape' ? [[7000, 9500], [9600, 16000]] : []).map(([innerRadius, outerRadius], i) => (
            { name: `Rings ${i}`, class: 'planet', center: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Rings', innerRadius, outerRadius } }))] });
        const v = new UniverseRenderer(canvas, universe, { scaleFactor: 1e-3, minBodyPixels: 0, showLabels: false, showTrajectories: false, deviceBudget: tier, modelResolver: url => url });
        v.timeController.pause(); v.cameraController.controls.enableDamping = false; v.setSensorsVisible(false);
        const [eye, target, up, fov] = view === 'sky' ? [[4510, 0, 4511], [4600, 1000, 4600], [Math.SQRT1_2, 0, Math.SQRT1_2], 60] : [[9500, 3000, 6000], [0, 0, 0], [0, 1, 0], 50];
        const c = v.camera;
        c.fov = fov; c.up.set(...up); c.position.set(...eye.map(x => x * 1e-3)); c.updateProjectionMatrix();
        v.cameraController.controls.target.set(...target.map(x => x * 1e-3)); c.lookAt(...target.map(x => x * 1e-3)); c.updateMatrixWorld(true);
        for (let i = 0; !v.getBodyMesh('Earth').mesh.material.map?.image; i++) {
          if (i === 200) throw new Error('the map did not load');
          if (i % 20 === 0) v.renderFrame();
          await new Promise(r => setTimeout(r, 25));
        }
        if (view === 'photo' || view === 'drape') {
          const material = new THREE.MeshBasicMaterial({ map: v.getBodyMesh('Earth').mesh.material.map }), photo = new THREE.Mesh(new THREE.PlaneGeometry(4, 2.6), material);
          showAsIs(material); photo.position.copy(c.position).multiplyScalar(0.62); photo.quaternion.copy(c.quaternion); v.scene.add(photo);
        }
        if (view === 'instrument') v.setInstrumentView('Craft', { surface: feed });
        return v;
      };
      const viewers = [];
      for (const script of scripts) viewers.push(await open(script));
      const pixel = new Uint8Array(4);
      const frame = v => {
        const gl = v.renderer.getContext(), start = performance.now();
        v.renderFrame();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); // waits for the GPU
        return performance.now() - start;
      };
      for (let i = 0; i < 3; i++) viewers.forEach(frame);
      const times = viewers.map(() => []);
      // Alternate which goes first as well.
      for (let i = 0; i < frames; i++) for (const k of i % 2 ? [...viewers.keys()].reverse() : viewers.keys()) times[k].push(frame(viewers[k]));
      const gl = viewers[0].renderer.getContext(), debug = gl.getExtension('WEBGL_debug_renderer_info');
      const at = (list, q) => list.slice().sort((a, b) => a - b)[Math.floor(q * (list.length - 1))];
      return { gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), canvas: [gl.drawingBufferWidth, gl.drawingBufferHeight], canvasSamples: gl.getParameter(gl.SAMPLES),
        buffer: viewers[0].getSceneBufferInfo(), baselineBuffer: viewers[1]?.getSceneBufferInfo?.(), times: times.map(list => ({ median: at(list, 0.5), p90: at(list, 0.9) })) };
    }, { scripts: Object.keys(bundles), size, tier, view, frames: Number(options.frames) });
    await page.close();
    if (!gpu) console.log(`Renderer: ${gpu = result.gpu}${/swiftshader|llvmpipe|software/i.test(gpu) ? '\n*** Software rendering. These times are not evidence for any GPU. ***' : ''}`);
    const [now, before] = result.times;
    const row = { view, size: size.join('x'), tier, drawn: result.canvas.join('x'), samples: result.buffer.samples, bufferMB: +(result.buffer.bytes / 1e6).toFixed(1), ...(result.baselineBuffer && { baselineMB: +(result.baselineBuffer.bytes / 1e6).toFixed(1) }),
      ms: +now.median.toFixed(2), p90: +now.p90.toFixed(2), ...(before && { baselineMs: +before.median.toFixed(2), change: `${((now.median / before.median - 1) * 100).toFixed(1)}%` }) };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  await browser.close();
}
console.table(rows);
if (options.json) await writeFile(options.json, JSON.stringify({ gpu, rows }, null, 2));
