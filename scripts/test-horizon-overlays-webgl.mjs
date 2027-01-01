/** Labels, markers and drapes across the strip between a globe's triangles and its true horizon (#212).
 *
 *   npm run build && CHROMIUM_PATH=/usr/bin/chromium node scripts/test-horizon-overlays-webgl.mjs [OUTPUT]
 *
 * From low over a globe the triangles end up to a degree below the horizon, and the ground between is drawn
 * apart (GlobeLimb.ts). One thing stands on that ground, in front of the horizon; one of the same kind is
 * behind it. A label, a marker and a draped region must each show in front and not behind.
 *
 * Only the strip is looked at. Nearer, a drape lies on the triangles, which can be kilometres under the true
 * ground, so from very low over a globe without terrain the same region is seen there too, lower than it belongs.
 *
 * `CL_GPU=software` draws in software where the default is a real GPU. CL_REPORT=1 prints instead of failing.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = process.argv[2], software = process.platform !== 'darwin' || process.env.CL_GPU === 'software';
const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
  export * as THREE from 'three';
  export { Universe, parseGeographicGeoJson } from './packages/core/dist/index.js';
  export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';` }, bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'] })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH ?? process.env.CL_CHROMIUM,
  args: software ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] : ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu'] });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (/GL_INVALID|Shader Error|VALIDATE_STATUS/i.test(m.text())) errors.push(m.text()); });
  await page.route('http://strip.test/**', route => route.request().url().endsWith('.js') ? route.fulfill({ contentType: 'text/javascript', body: bundle })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><body style="margin:0">' }));
  await page.goto('http://strip.test/');
  // No worker script is served here: without workers the page builds its occlusion trees itself.
  await page.evaluate('window.__name = f => f; delete window.Worker');
  const { gpu, rows } = await page.evaluate(async () => {
    const { THREE, Universe, UniverseRenderer, parseGeographicGeoJson } = await import('/strip.js');
    const V = THREE.Vector3, rad = Math.PI / 180, k = 1e-3, rows = [];
    for (const [name, a, c] of [['Mars', 3396.19, 3376.2], ['Earth', 6378.137, 6356.752]]) for (const [height, near, far] of [[.002, 1, 30], [2, 90, 260], [20, name === 'Mars' ? 300 : 420, 900]]) {
      // The eye over a place between two rows and two columns of the globe's vertices, where its triangles lie lowest.
      const lat = 1.40625 * 1.3, lon = 1.40625 * .5;
      const ground = (distance, heightKm, side = 0) => { // `distance` km north along the surface, and `side` km east
        const la = (lat + distance / a / rad) * rad, lo = (lon + side / a / rad) * rad, e2 = 1 - c * c / a / a, N = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
        return new V((N + heightKm) * Math.cos(la) * Math.cos(lo), (N + heightKm) * Math.cos(la) * Math.sin(lo), (N * (1 - e2) + heightKm) * Math.sin(la)); };
      const thing = (id, distance, h) => ({ name: id, class: 'spacecraft', center: name, trajectory: { type: 'FixedPoint', position: ground(distance, h).toArray() }, geometry: { type: 'Globe', radius: 1e-4 } });
      const shape = { kind: 'ellipsoid', radiiKm: [a, a, c] }, datum = { latitude: 'planetographic', longitudeDirection: 'east', longitudeDomain: '-180..180', referenceShape: shape };
      const universe = new Universe();
      universe.loadCatalog({ name: 'strip', items: [
        { name, class: 'planet', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, rotationModel: { type: 'Fixed', quaternion: [1, 0, 0, 0], inertialFrame: 'ECLIPJ2000' }, geometry: { type: 'Globe', radii: [a, a, c], atmosphere: name } },
        { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [1.2e8, 0, 8e7] }, geometry: { type: 'Globe', radius: 695000 } },
        thing('Front', near, 0), thing('Behind', far, 0)] });
      const canvas = document.createElement('canvas'), box = document.createElement('div'); box.style.cssText = canvas.style.cssText = 'display:block;width:960px;height:540px'; box.append(canvas); document.body.append(box);
      const r = new UniverseRenderer(canvas, universe, { scaleFactor: k, minBodyPixels: 0, showStars: false, showLabels: true, showTrajectories: false, antialias: false, bloom: { enabled: false }, modelResolver: u => u });
      r.timeController.pause(); r.cameraController.controls.enableDamping = false; r.setInstantFades(true);
      for (const id of ['Front', 'Behind']) r.setLabelPinned(id, true);
      r.renderFrame(); // the body has its rotation from the first frame on
      const q = r.getBodyMesh(name).bodyToWorldQuaternion(new THREE.Quaternion());
      const eye = ground(0, height), up = eye.clone().sub(ground(0, height - 1e-3)).normalize(), dir = ground(near, 0).sub(eye).normalize();
      const cam = r.camera, world = p => p.clone().applyQuaternion(q); cam.fov = 8; cam.near = 1e-7; cam.updateProjectionMatrix();
      const aim = () => { cam.position.copy(world(eye)).multiplyScalar(k); cam.up.copy(world(up)); r.cameraController.controls.target.copy(cam.position).addScaledVector(world(dir), .01); cam.lookAt(r.cameraController.controls.target); cam.updateMatrixWorld(true); };
      const draw = () => { aim(); r.renderFrame(); const gl = r.renderer.getContext(), p = new Uint8Array(960 * 540 * 4); gl.readPixels(0, 0, 960, 540, gl.RGBA, gl.UNSIGNED_BYTE, p); return p; };
      const changed = (x, y) => { let n = 0; for (let i = 0; i < x.length; i += 4) if (Math.max(Math.abs(x[i] - y[i]), Math.abs(x[i + 1] - y[i + 1]), Math.abs(x[i + 2] - y[i + 2])) > 3) n++; return n; };
      // Occlusion trees are built in the background.
      const wait = async () => { for (let i = 0; i < 4; i++) { draw(); await new Promise(f => setTimeout(f, 10)); } };
      for (let i = 0; i < 5; i++) await wait();
      // Does the sight line meet the triangles at all? In the strip it does not.
      const { raycast: triangles } = THREE.Mesh.prototype, strip = id => { const p = r.getBodyMesh(id).position.clone(), mesh = r.getBodyMesh(name).mesh, ray = new THREE.Raycaster(cam.position.clone(), p.sub(cam.position).normalize()), hits = []; triangles.call(mesh, ray, hits); return hits.length === 0; };
      const row = { name, height, inStrip: strip('Front'), horizonKm: Math.sqrt(2 * a * height) };
      const show = async (labels, glyphs) => { r.setLabelsVisible(labels); r.setPositionGlyphsEnabled(glyphs); await wait(); return draw(); };
      const only = id => { for (const other of ['Front', 'Behind']) { r.setLabelPinned(other, other === id); r.setLabelVisible(other, other === id); } };
      // A spacecraft has a marker only while its label shows, so the marker is what it adds to the label.
      for (const id of ['Front', 'Behind']) {
        only(id); const bare = await show(false, false), label = await show(true, false), both = await show(true, true);
        row[`label${id}`] = changed(bare, label); row[`marker${id}`] = changed(label, both);
      }
      for (const id of ['Front', 'Behind']) { r.setLabelPinned(id, true); r.setLabelVisible(id, true); }
      // Regions round the same two places: so many pixels of the strip have their own point of the ellipsoid in them.
      const half = .15 * near, regions = { Front: [near * .8, near * 1.2], Behind: [far * .9, far * 1.1] };
      const load = ids => { const source = { kind: 'local-file', identity: 'strip' };
        const layers = ids.map(id => { const [from, to] = regions[id], lonlat = (d, s) => [lon + s / a / rad, lat + d / a / rad];
          const ring = [lonlat(from, -half), lonlat(from, half), lonlat(to, half), lonlat(to, -half), lonlat(from, -half)];
          const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', id, properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }] }), { id, name: id, body: name, source: 'strip', coordinates: datum, display: { color: '#ff00ff' } }, source);
          return { id, layer, status: 'ready', source, diagnostics: [] }; });
        universe.geographicLayers.replaceCatalog('strip', layers); universe.events.emit('geographic:changed', {}); };
      // Every eighth column, from where the triangles end up to the horizon.
      const columns = Array.from({ length: 120 }, (_, i) => 8 * i + 4), edge = columns.map(x => { let low = 0, high = 539; const mesh = r.getBodyMesh(name).mesh, ray = new THREE.Raycaster(), hits = y => { const h = []; ray.setFromCamera(new THREE.Vector2((x + .5) / 480 - 1, (y + .5) / 270 - 1), cam); triangles.call(mesh, ray, h); return h.length > 0; };
        if (!hits(0)) return 0; while (high - low > 1) { const mid = (low + high) >> 1; if (hits(mid)) low = mid; else high = mid; } return high + 1; });
      const inside = ([from, to]) => { let n = 0; const e = [a, a, c], ray = new V(), o = eye.toArray().map((x, i) => x / e[i]), inv = q.clone().invert();
        for (const [i, x] of columns.entries()) for (let y = edge[i]; y < 540; y++) {
          ray.set((x + .5) / 480 - 1, (y + .5) / 270 - 1, .5).unproject(cam).sub(cam.position).applyQuaternion(inv);
          const d = ray.toArray().map((v, i) => v / e[i]), A = d[0] ** 2 + d[1] ** 2 + d[2] ** 2, B = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], C = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - 1, D = B * B - A * C;
          if (D < 0 || B > 0) continue;
          const t = C / (-B + Math.sqrt(D)), p = eye.clone().addScaledVector(ray, t), la = Math.atan2(p.z * a * a / c / c, Math.hypot(p.x, p.y)) / rad, lo = Math.atan2(p.y, p.x) / rad, north = (la - lat) * a * rad, east = (lo - lon) * a * rad;
          if (north > from && north < to && Math.abs(east) < half) n++; }
        return n; };
      const inStrip = (p, o) => { let n = 0; for (const [i, x] of columns.entries()) for (let y = edge[i]; y < 540; y++) { const j = 4 * (y * 960 + x); if (Math.max(...[0, 1, 2].map(c => Math.abs(p[j + c] - o[j + c]))) > 3) n++; } return n; };
      const plain = await show(false, false);
      for (const id of ['Front', 'Behind']) { load([id]); await wait(); row[`drape${id}`] = inStrip(plain, draw()); row[`area${id}`] = inside(regions[id]); }
      row.diagnostics = r.geographicVectors.diagnostics.map(d => d.message);
      load(['Front', 'Behind']); await show(true, true); row.picture = canvas.toDataURL();
      rows.push(row); r.dispose(); box.remove();
    }
    const gl = document.createElement('canvas').getContext('webgl2'); return { gpu: gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL), rows };
  });
  console.log(gpu);
  const failures = [];
  for (const { picture, ...row } of rows) {
    console.log(JSON.stringify(row));
    if (out) { await mkdir(out, { recursive: true }); await writeFile(`${out}/${row.name}-${row.height}km.png`, Buffer.from(picture.split(',')[1], 'base64')); }
    const check = (what, ok) => { if (!ok) failures.push(`${row.name}, eye ${row.height} km up: ${what}`); };
    check('the thing in front is not in the strip, so nothing is tested', row.inStrip);
    for (const kind of ['label', 'marker']) { check(`${kind} in front is hidden`, row[`${kind}Front`] > 10); check(`${kind} behind the horizon shows`, row[`${kind}Behind`] === 0); }
    check('the region in front is not drawn whole', row.areaFront > 50 && Math.abs(row.drapeFront / row.areaFront - 1) < .1); // its outline adds a pixel
    check('the region behind the horizon shows', row.areaBehind === 0 && row.drapeBehind === 0);
    check('a region was refused', !row.diagnostics.length);
  }
  if (process.env.CL_REPORT) console.log(failures.join('\n')); else assert.deepEqual(failures, []);
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
