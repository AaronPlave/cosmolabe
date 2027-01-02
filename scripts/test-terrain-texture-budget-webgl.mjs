/**
 * The terrain texture budget under real WebGL (#428): a real TerrainManager customizes tile materials, three.js links
 * them, and every linked program is read back.
 *
 *   node scripts/test-terrain-texture-budget-webgl.mjs        (CL_CHROMIUM=/path to override the browser)
 *
 * Checks, for tile variants with and without aerial perspective (atlas or separate tables), a ring map, eclipse shadows
 * and their own extra maps:
 *  (1) every program links;
 *  (2) the budget never counts fewer base units than the linked program samples (its estimate is conservative), and
 *      #205 shadows add exactly their three units;
 *  (3) with the device's units cut to what the base leaves (the budget's limit set below the GPU's), shadows that do not
 *      fit are never compiled in, and say why, from the first tile on, before any program has linked;
 *  (4) a late feature (a ring map) recompiles loaded tiles without shadows, within the limit, and they come back when it
 *      goes;
 *  (5) a tile variant with more maps than the estimate compiles without shadows and lowers the plan for the others;
 *  (7)(8) feature transitions, drawn: shadows on, off and on again restore the first pixels (three.js returns to the
 *      cached shadowed program), and aerial perspective replaced by new uniform objects under the same program key
 *      changes the picture as the new values say;
 *  (6) streamed end to end: a quantized-mesh terrain with ten imagery layers through the real ImageOverlayPlugin, on a
 *      limit that fits plain tiles, their shadows (or none) and all ten exactly. Richer tiles then stream in: the overlays
 *      they leave no room for are switched off before they compile, shadows stay, and no program linked at any point,
 *      the overlay plugin's and the shadow map's included, samples more units than the limit.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({ configFile: false, root, cacheDir: `${root}/node_modules/.vite-texture-budget`, logLevel: 'warn', server: { host: '127.0.0.1', port: 0 }, appType: 'custom' });
// (6)'s stream: one real quantized-mesh tile for every address, five levels deep, and one small image for every overlay tile.
const terrainTile = readFileSync(new URL('../packages/three/src/__tests__/fixtures/marshub-6-63-31.terrain', import.meta.url));
const MAX_ZOOM = 4;
const layerJson = JSON.stringify({ tilejson: '2.1.0', format: 'quantized-mesh-1.0', version: '1.0.0', scheme: 'tms', projection: 'EPSG:4326',
  tiles: ['{z}/{x}/{y}.terrain'], minzoom: 0, maxzoom: MAX_ZOOM, bounds: [-180, -90, 180, 90],
  available: Array.from({ length: MAX_ZOOM + 1 }, (_, z) => [{ startX: 0, startY: 0, endX: 2 ** (z + 1) - 1, endY: 2 ** z - 1 }]) });
const overlayImage = (() => {
  const png = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([180, 120, 90, 255], i);
  return PNG.sync.write(png);
})();
const requests = { terrain: 0, imagery: 0 };
server.middlewares.use((req, res, next) => {
  const path = req.url.split('?')[0];
  if (path === '/qm/layer.json') { res.setHeader('Content-Type', 'application/json'); return res.end(layerJson); }
  if (/^\/qm\/\d+\/\d+\/\d+\.terrain$/.test(path)) { requests.terrain++; res.setHeader('Content-Type', 'application/vnd.quantized-mesh'); return res.end(terrainTile); }
  if (/^\/img\/\d+\/\d+\/\d+\/\d+\.png$/.test(path)) { requests.imagery++; res.setHeader('Content-Type', 'image/png'); return res.end(overlayImage); }
  next();
});
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="256" height="256"></canvas><script type="module">
    import * as THREE from 'three';
    import { TerrainManager } from '/packages/three/src/TerrainManager.ts';
    import { makeAerialPerspectiveUniforms } from '/packages/three/src/AerialPerspective.ts';
    import { makeShadowUniforms } from '/packages/three/src/EclipseShadow.ts';
    import { linkedSamplerUnits } from '/packages/three/src/TerrainTextureBudget.ts';
    window.budgetTest = { THREE, TerrainManager, makeAerialPerspectiveUniforms, makeShadowUniforms, linkedSamplerUnits };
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
  page.on('console', m => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.budgetTest);
  const result = await page.evaluate(() => {
    const { THREE, TerrainManager, makeAerialPerspectiveUniforms, makeShadowUniforms, linkedSamplerUnits } = window.budgetTest;
    const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas'), antialias: false });
    renderer.shadowMap.enabled = true;
    const gl = renderer.getContext();
    const gpuUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
    const target = new THREE.WebGLRenderTarget(32, 32);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    const model = { heightKm: 100, rayleigh: { scattering: [0.005, 0.0135, 0.0331], scaleHeightKm: 8 },
      mie: { scattering: [0.004, 0.004, 0.004], extinction: [0.0044, 0.0044, 0.0044], scaleHeightKm: 1.2 },
      absorption: { extinction: [0, 0, 0], profile: { type: 'exponential', scaleHeightKm: 1 } } };
    const pixel = () => { const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); t.needsUpdate = true; return t; };
    const atmosphere = ({ atlas = true, ring = false } = {}) => {
      const u = makeAerialPerspectiveUniforms(model, 3396.19, 1e-6, pixel());
      u.uAPMultiScatterLUT.value = pixel();
      u.uAPSkyIrradianceLUT.value = pixel();
      u.uAPHasSkyIrradiance.value = true;
      if (atlas) { u.uAtmAtlas.value = pixel(); u.uAtmAtlasSize.value.set(1, 1); }
      if (ring) u.uRingMap.value = pixel();
      return u;
    };

    // One terrain, its tiles customized as streamed tiles are and drawn with the Sun's shadow-casting light.
    const make = (units, setup = () => {}) => {
      const tm = new TerrainManager({ type: 'quantized-mesh', url: '/no-tileset/', solarShadows: true }, 3396.19, renderer);
      tm.renderer = Object.create(renderer, { capabilities: { value: { ...renderer.capabilities, maxTextures: units } } });
      setup(tm);
      tm.reconcileTextureBudget();
      const loaded = [];
      tm.tiles.forEachLoadedModel = cb => loaded.forEach(cb);
      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 1);
      sun.castShadow = true;
      sun.position.set(1, 1, 1);
      scene.add(sun);
      const tile = (material = new THREE.MeshStandardMaterial({ map: pixel() })) => {
        const group = new THREE.Group();
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
        group.add(mesh);
        tm.residentModels.add(group); // as 'load-model' does
        tm.customizeTileMaterial(group, {});
        loaded.push(group);
        scene.add(group);
        return mesh;
      };
      const draw = () => { renderer.setRenderTarget(target); renderer.render(scene, camera); renderer.setRenderTarget(null); };
      // The centre pixel of the last draw (the tile fills the view's centre), as 0..255 RGB.
      const sample = () => { const px = new Uint8Array(4); renderer.readRenderTargetPixels(target, 16, 16, 1, 1, px); return [px[0], px[1], px[2]]; };
      const read = (mesh) => {
        const program = renderer.properties.get(mesh.material).currentProgram?.program;
        const linked = program ? linkedSamplerUnits(gl, program) : null;
        if (!linked) return { linked: false };
        const shadow = linked.names.filter(n => n.startsWith('uSs')).length;
        return { linked: true, units: linked.units, base: linked.units - shadow, shadow, names: linked.names };
      };
      return { tm, tile, draw, read, sample };
    };
    const snapshot = (t, mesh) => ({ ...t.read(mesh), budget: t.tm.baseTextureUnits, limit: t.tm.solarShadowLimit, mode: t.tm.solarShadowMode });

    const out = { gpuUnits, variants: [], constrained: null, late: [], ringInPlace: [], lateAtmosphere: [], rich: null, shadowCycle: [], apReplaced: [] };
    // (1)(2) Variants on the GPU's own limit.
    const variants = {
      plain: () => {},
      atlas: tm => tm.enableAerialPerspective(atmosphere()),
      tables: tm => tm.enableAerialPerspective(atmosphere({ atlas: false })),
      ringAtlas: tm => tm.enableAerialPerspective(atmosphere({ ring: true })),
      eclipseRing: tm => { const su = makeShadowUniforms(); su.uRingMap = { value: pixel() }; tm.enableShadowReceiving(su); tm.enableAerialPerspective(atmosphere({ ring: true })); },
    };
    for (const [name, setup] of Object.entries(variants)) {
      const t = make(gpuUnits, setup);
      const mesh = t.tile();
      t.draw();
      out.variants.push({ name, ...snapshot(t, mesh) });
    }
    // (3) The limit set to the base alone plus two: shadows (three) cannot fit, from the start.
    {
      const budget = out.variants.find(v => v.name === 'atlas').budget;
      const t = make(budget + 2, variants.atlas);
      const mesh = t.tile();
      t.draw();
      out.constrained = { limitUnits: budget + 2, ...snapshot(t, mesh) };
    }
    // (4) Room for exactly the atlas variant with shadows; then a ring map arrives, then goes.
    {
      // Limits below are the budget's own count plus the shadow's three: what it plans with, whatever the GPU links.
      const v = out.variants.find(x => x.name === 'atlas'), units = v.budget + 3;
      const t = make(units, variants.atlas);
      const mesh = t.tile();
      t.draw();
      out.late.push({ step: 'atlas', limitUnits: units, ...snapshot(t, mesh) });
      t.tm.enableAerialPerspective(atmosphere({ ring: true }));
      t.draw();
      out.late.push({ step: 'ring arrives', limitUnits: units, ...snapshot(t, mesh) });
      t.tm.enableAerialPerspective(atmosphere());
      t.draw();
      out.late.push({ step: 'ring goes', limitUnits: units, ...snapshot(t, mesh) });
    }
    // (4b) Room to spare: a ring map set on the same uniforms, then cleared, recompiles loaded tiles with shadows kept.
    {
      const ap = atmosphere();
      const t = make(gpuUnits, tm => tm.enableAerialPerspective(ap));
      const mesh = t.tile();
      t.draw();
      out.ringInPlace.push({ step: 'atlas', ...snapshot(t, mesh) });
      ap.uRingMap.value = pixel();
      t.tm.reconcileTextureBudget(); // once a frame
      t.draw();
      out.ringInPlace.push({ step: 'ring set', ...snapshot(t, mesh) });
      ap.uRingMap.value = null;
      t.tm.reconcileTextureBudget();
      t.draw();
      out.ringInPlace.push({ step: 'ring cleared', ...snapshot(t, mesh) });
    }
    // (4c) Aerial perspective attached after the tile was customized and drawn.
    {
      const t = make(gpuUnits);
      const mesh = t.tile();
      t.draw();
      out.lateAtmosphere.push({ step: 'none', ...snapshot(t, mesh) });
      t.tm.enableAerialPerspective(atmosphere());
      t.draw();
      out.lateAtmosphere.push({ step: 'attached', ...snapshot(t, mesh) });
    }
    // (7) Shadows on, off, on, drawn: three.js returns to the material's cached shadowed program on the way back, with
    // the uniforms of the variant compiled last. Debug view 5 shades by the shadow's own uniforms (gray from the Sun's
    // angle alone, no terrain data needed), so the restored pixel equals the first only if they are bound.
    {
      const t = make(gpuUnits);
      const mesh = t.tile();
      const showShadow = () => { const u = t.tm.solarMaterialUniforms; u.enabled.value = 1; u.debug.value = 5; };
      for (const [step, mode] of [['on', null], ['off', 'off'], ['on again', null]]) {
        t.tm.applySolarShadowMode(mode);
        if (mode === null) showShadow();
        t.draw();
        out.shadowCycle.push({ step, pixel: t.sample(), ...snapshot(t, mesh) });
      }
    }
    // (8) Aerial perspective replaced by new uniform objects under the same program key: one with the Sun's direct
    // light weighted 0, then one with it at 1 again. The pixel follows only if the new objects are bound.
    {
      const sunWeighted = (w) => { const u = atmosphere(); u.uAPLightingTerms.value.set(w, 1); return u; };
      const t = make(gpuUnits, tm => tm.enableAerialPerspective(sunWeighted(1)));
      const mesh = t.tile();
      for (const [step, w] of [['sun 1', 1], ['sun 0, new objects', 0], ['sun 1, new objects', 1]]) {
        if (step !== 'sun 1') t.tm.enableAerialPerspective(sunWeighted(w));
        t.draw();
        out.apReplaced.push({ step, pixel: t.sample(), key: mesh.material.customProgramCacheKey(), ...snapshot(t, mesh) });
      }
    }
    // (5) A variant with two more maps than the plain tile, on a limit that fits plain tiles with shadows exactly.
    {
      const plain = out.variants.find(x => x.name === 'plain'), units = plain.budget + 3;
      const t = make(units);
      const a = t.tile();
      t.draw();
      const before = snapshot(t, a);
      const rich = t.tile(new THREE.MeshStandardMaterial({ map: pixel(), normalMap: pixel(), roughnessMap: pixel() }));
      t.draw();
      const richRead = snapshot(t, rich);
      t.tm.reconcileTextureBudget();
      t.draw();
      out.rich = { limitUnits: units, before, rich: richRead, after: snapshot(t, a) };
    }
    return out;
  });
  // (6) Streamed, with shadows on and with them off.
  const streamed = [];
  for (const shadows of [true, false]) {
    streamed.push(await page.evaluate(async ({ shadows }) => {
      const { THREE, TerrainManager, linkedSamplerUnits } = window.budgetTest;
      const canvas = document.querySelector('canvas');
      const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
      renderer.shadowMap.enabled = true;
      const gl = renderer.getContext();
      const gpuUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
      // Every program linked from here on, read back as it links.
      const linkedPrograms = [];
      const link = gl.linkProgram.bind(gl);
      gl.linkProgram = (program) => {
        link(program);
        const linked = linkedSamplerUnits(gl, program);
        if (linked) linkedPrograms.push({ units: linked.units, names: linked.names, phase: phase.name });
      };
      const phase = { name: 'plain' };
      const imagery = Array.from({ length: 10 }, (_, i) => ({ url: `${location.origin}/img/${i}/{z}/{y}/{x}.png`, levels: 4, name: `Layer ${i}` }));
      const tm = new TerrainManager({ type: 'quantized-mesh', url: `${location.origin}/qm/`, solarShadows: shadows, imagery, errorTarget: 6, overlayResolution: 64 }, 3396.19, renderer);
      const caps = { ...renderer.capabilities, maxTextures: gpuUnits };
      tm.renderer = Object.create(renderer, { capabilities: { value: caps } });
      // Tiles that stream in while `rich` is set bring their own normal, roughness and metalness maps, as a richer
      // loader's would (the plain tiles have no map of their own: their imagery is an overlay).
      let rich = false;
      const customize = tm.customizeTileMaterial.bind(tm);
      tm.customizeTileMaterial = (scene, tile) => {
        if (rich) scene.traverse((c) => {
          if (!c.isMesh || !c.material?.isMeshStandardMaterial) return;
          const pixel = () => { const t = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1); t.needsUpdate = true; return t; };
          c.material.normalMap = pixel();
          c.material.roughnessMap = pixel();
          c.material.metalnessMap = pixel();
        });
        customize(scene, tile);
      };
      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 1);
      sun.castShadow = true;
      sun.position.set(1, 0.5, 1);
      scene.add(sun, new THREE.AmbientLight(0xffffff, 0.2));
      tm.group.scale.setScalar(1e-3); // 1 scene unit = 1000 km
      tm.group.visible = true;
      scene.add(tm.group);
      const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
      const origin = new THREE.Vector3();
      // Over the equator at longitude 0 (body-fixed +X, +Z north), away from the poles' degenerate tiles.
      camera.up.set(0, 0, 1);
      const look = (distance) => { camera.position.set(distance, 0, 0); camera.lookAt(origin); camera.updateMatrixWorld(); };
      const frame = () => { tm.group.updateMatrixWorld(true); tm.update(camera, renderer, origin); renderer.render(scene, camera); };
      const meshes = () => { const out = []; for (const s of tm.residentModels) s.traverse(c => { if (c.isMesh) out.push(c); }); return out; };
      // Settled: tiles in view, each with every active overlay, and the stream quiet for a few frames.
      const settle = async (label, done) => {
        let quiet = 0;
        const start = performance.now();
        for (let i = 0; performance.now() - start < 150_000; i++) {
          frame();
          // One frame for each of the browser's, as the viewer draws. The tile streamer hands out its work once per
          // browser frame, and frames drawn faster than that leave slow software drawing no time for any.
          await new Promise(requestAnimationFrame);
          const stats = tm.tiles.stats ?? {};
          const busy = (stats.queued ?? 0) + (stats.downloading ?? 0) + (stats.parsing ?? 0);
          quiet = busy === 0 && done() ? quiet + 1 : 0;
          if (quiet >= 20) return { frames: i, ms: Math.round(performance.now() - start) };
        }
        const iop = tm.overlayPlugin;
        throw new Error(`${label}: the stream did not settle (${JSON.stringify(tm.tiles.stats)}, resident ${tm.residentModels.size}, overlays ${tm.activeOverlays.size}, `
          + `overlay plugin: processed ${iop?.processedTiles?.size} pending ${iop?.pendingTiles?.size} queue ${iop?.processQueue?.items?.length ?? iop?.processQueue?.running} `
          + `layer counts ${JSON.stringify(layerCounts())})`);
      };
      const layerCounts = () => [...new Set(meshes().map(m => m.material.defines?.LAYER_COUNT ?? 0))];
      const state = () => ({
        overlays: tm.activeOverlays.size, capacity: tm.overlayCapacity, base: tm.baseTextureUnits, limit: tm.solarShadowLimit,
        mode: tm.solarShadowMode, layerCounts: layerCounts(), resident: tm.residentModels.size,
        limitedLayers: tm.imageryLayers.filter(l => l.limitedBy === 'texture-units').map(l => l.name),
        drawn: meshes().map(m => {
          const props = renderer.properties.get(m.material);
          const program = props.__version === m.material.version ? props.currentProgram?.program : null;
          const linked = program ? linkedSamplerUnits(gl, program) : null;
          return linked && { units: linked.units, names: linked.names };
        }).filter(Boolean),
      });

      look(9);
      const timings = {};
      timings.plain = await settle('plain', () => tm.activeOverlays.size === 10 && meshes().length > 0 && layerCounts().every(n => n === 10));
      const plain = state();
      // The limit: exactly the plain tile's base, its shadows (when asked for) and all ten overlays.
      const limitUnits = plain.base + (shadows ? 3 : 0) + 10;
      caps.maxTextures = limitUnits;
      tm.reconcileTextureBudget();
      const fitted = state();
      phase.name = 'rich';
      rich = true;
      look(3.396 + 0.4); // 400 km up: finer tiles stream in, each richer than the plain ones
      const residentBefore = new Set(tm.residentModels);
      timings.rich = await settle('rich', () => [...tm.residentModels].some(s => !residentBefore.has(s)) && layerCounts().every(n => n === tm.activeOverlays.size));
      for (let i = 0; i < 10; i++) frame();
      const after = state();
      // Shadows turned off free their three units: the overlays the budget switched off come back by themselves.
      let restored = null;
      if (shadows) {
        phase.name = 'restored';
        tm.applySolarShadowMode('off');
        timings.restored = await settle('restored', () => tm.activeOverlays.size === 10 && layerCounts().every(n => n === 10));
        for (let i = 0; i < 10; i++) frame();
        restored = state();
      }
      try { tm.dispose(); renderer.dispose(); } catch { /* the page closes next */ }
      return { shadows, gpuUnits, limitUnits, timings, plain, fitted, after, restored, linkedPrograms };
    }, { shadows }));
  }
  assert.deepEqual(errors, [], 'shader or page errors: ' + errors.join('; '));
  console.log(JSON.stringify(result, null, 2));
  for (const s of streamed) {
    const { linkedPrograms, ...rest } = s;
    console.log(JSON.stringify({ ...rest, restored: rest.restored && { ...rest.restored, drawn: rest.restored.drawn.length }, plain: { ...rest.plain, drawn: rest.plain.drawn.length }, fitted: { ...rest.fitted, drawn: rest.fitted.drawn.length },
      after: { ...rest.after, drawn: rest.after.drawn.slice(0, 3) }, linkedPrograms: linkedPrograms.length,
      widest: linkedPrograms.reduce((a, p) => (p.units > a.units ? p : a), { units: 0 }) }, null, 2));
  }
  console.log('stream requests', JSON.stringify(requests));
  for (const v of result.variants) {
    assert.ok(v.linked, `${v.name}: did not link`);
    assert.equal(v.limit, null, `${v.name}: shadows should fit ${result.gpuUnits} units`);
    assert.equal(v.shadow, 3, `${v.name}: clipmap samplers ${v.names}`);
    assert.ok(v.budget >= v.base, `${v.name}: budget counts ${v.budget} base units, the program samples ${v.base}: ${v.names}`);
  }
  const byName = Object.fromEntries(result.variants.map(v => [v.name, v]));
  assert.equal(byName.tables.base - byName.atlas.base, 2, 'the atlas saves two units over the separate tables');
  assert.equal(byName.ringAtlas.base - byName.atlas.base, 1, 'the ring map is one unit');
  assert.equal(byName.eclipseRing.base, byName.ringAtlas.base, 'eclipse shadows share the ring map');
  const c = result.constrained;
  assert.ok(c.linked && c.shadow === 0 && c.units <= c.limitUnits, `constrained: ${JSON.stringify(c)}`);
  assert.equal(c.limit, 'texture-units');
  assert.equal(c.mode, 'off');
  const [atlas, ring, back] = result.late;
  assert.ok(atlas.linked && atlas.shadow === 3 && atlas.limit === null, `late, before: ${JSON.stringify(atlas)}`);
  assert.ok(ring.linked && ring.shadow === 0 && ring.units <= ring.limitUnits && ring.limit === 'texture-units', `late, ring: ${JSON.stringify(ring)}`);
  assert.ok(back.linked && back.shadow === 3 && back.limit === null, `late, ring gone: ${JSON.stringify(back)}`);
  const hasRing = v => v.names.some(n => n.startsWith('uRingMap'));
  assert.ok(!hasRing(atlas) && hasRing(ring) && !hasRing(back), 'late: the ring sampler is linked only while the ring map is set');
  assert.deepEqual([ring.base - atlas.base, back.base - atlas.base], [1, 0], 'late: the base grows by the ring map and shrinks back');
  const [inAtlas, inRing, inCleared] = result.ringInPlace;
  for (const v of result.ringInPlace) assert.ok(v.linked && v.shadow === 3 && v.limit === null, `ring in place, ${v.step}: ${JSON.stringify(v)}`);
  assert.ok(!hasRing(inAtlas) && hasRing(inRing) && !hasRing(inCleared), `ring in place: ${result.ringInPlace.map(v => v.names.join(' ')).join(' | ')}`);
  assert.deepEqual([inRing.base - inAtlas.base, inCleared.base - inAtlas.base, inRing.budget - inAtlas.budget], [1, 0, 1], 'ring in place: base and budget follow the ring map');
  const [noAtm, withAtm] = result.lateAtmosphere;
  const hasAtlas = v => v.names.some(n => n.startsWith('uAtmAtlas'));
  assert.ok(noAtm.linked && !hasAtlas(noAtm) && withAtm.linked && hasAtlas(withAtm) && withAtm.shadow === 3,
    `aerial perspective attached late: ${JSON.stringify(result.lateAtmosphere)}`);
  assert.equal(withAtm.base - noAtm.base, 1, 'late aerial perspective adds its atlas to tiles already loaded');
  const near = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const [sOn, sOff, sAgain] = result.shadowCycle;
  for (const v of result.shadowCycle) assert.ok(v.linked, `shadow cycle, ${v.step}: did not link`);
  assert.deepEqual(result.shadowCycle.map(v => v.shadow), [3, 0, 3], 'shadow cycle: the shadow samplers come and go with the grant');
  assert.ok(!near(sOn.pixel, sOff.pixel, 8), `shadow cycle: the shadow's debug view should change the pixel (${sOn.pixel} vs ${sOff.pixel})`);
  assert.ok(near(sAgain.pixel, sOn.pixel, 2), `shadow cycle: shadows back on should draw as before (${sAgain.pixel} vs ${sOn.pixel})`);
  const [ap1, ap0, apBack] = result.apReplaced;
  assert.ok(ap1.key === ap0.key && ap0.key === apBack.key, 'aerial perspective replaced: the program key stays the same');
  assert.ok(ap0.pixel[0] < ap1.pixel[0] - 8, `aerial perspective replaced: no direct Sun should darken the pixel (${ap1.pixel} → ${ap0.pixel})`);
  assert.ok(near(apBack.pixel, ap1.pixel, 2), `aerial perspective replaced: the Sun back should draw as before (${apBack.pixel} vs ${ap1.pixel})`);
  const r = result.rich;
  assert.ok(r.before.linked && r.before.shadow === 3, `rich, plain tile first: ${JSON.stringify(r.before)}`);
  assert.ok(r.rich.linked && r.rich.shadow === 0 && r.rich.units <= r.limitUnits, `rich tile: ${JSON.stringify(r.rich)}`);
  assert.ok(r.after.linked && r.after.shadow === 0 && r.after.limit === 'texture-units', `plain tile after the rich one: ${JSON.stringify(r.after)}`);
  for (const s of streamed) {
    const tag = `streamed, shadows ${s.shadows ? 'on' : 'off'}`;
    assert.ok(s.limitUnits <= s.gpuUnits, `${tag}: the limit ${s.limitUnits} is within the GPU's ${s.gpuUnits}`);
    assert.equal(s.plain.overlays, 10, `${tag}: all ten overlays attached to plain tiles`);
    assert.ok(s.plain.drawn.length > 0, `${tag}: plain tiles drew`);
    for (const p of s.plain.drawn) assert.equal(p.names.filter(n => n.startsWith('uSs')).length, s.shadows ? 3 : 0, `${tag}: plain tile shadows ${p.names}`);
    assert.deepEqual([s.fitted.overlays, s.fitted.capacity, s.fitted.limit], [10, 10, null], `${tag}: the exact limit keeps everything`);
    // Richer tiles: more units each; the last overlays make room for them, shadows stay.
    const shed = s.after.base - s.plain.base, kept = 10 - shed;
    assert.ok(shed >= 1, `${tag}: the rich variant is budgeted (${s.plain.base} → ${s.after.base})`);
    assert.deepEqual([s.after.overlays, s.after.capacity, s.after.layerCounts], [kept, kept, [kept]], `${tag}: ${shed} overlays switched off`);
    assert.deepEqual(s.after.limitedLayers, Array.from({ length: shed }, (_, i) => `Layer ${kept + i}`), `${tag}: the last attached are the ones switched off, and say why`);
    assert.equal(s.after.limit, null, `${tag}: shadows keep their place`);
    assert.equal(s.after.mode, s.shadows ? 'high' : 'off', `${tag}: shadow mode`);
    const richDrawn = s.after.drawn.filter(p => p.names.includes('normalMap') && p.names.includes('roughnessMap'));
    assert.ok(richDrawn.length > 0, `${tag}: rich tiles drew: ${JSON.stringify(s.after.drawn.slice(0, 2))}`);
    const overlaySamplers = p => Number(p.names.find(n => n.startsWith('layerMaps'))?.split('×')[1] ?? (p.names.includes('layerMaps') ? 1 : 0));
    for (const p of s.after.drawn) {
      assert.equal(p.names.filter(n => n.startsWith('uSs')).length, s.shadows ? 3 : 0, `${tag}: tile shadows ${p.names}`);
      assert.ok(overlaySamplers(p) <= kept, `${tag}: a drawn tile samples ${overlaySamplers(p)} overlays, ${kept} remain: ${p.names}`);
      assert.ok(p.units <= s.limitUnits, `${tag}: a drawn tile samples ${p.units} units: ${p.names}`);
    }
    assert.ok(richDrawn.some(p => overlaySamplers(p) === kept), `${tag}: a rich tile samples all ${kept} remaining overlays`);
    if (s.restored) {
      assert.deepEqual([s.restored.overlays, s.restored.layerCounts, s.restored.limitedLayers, s.restored.mode], [10, [10], [], 'off'],
        `${tag}: shadows off, the overlays switched off come back`);
      for (const p of s.restored.drawn) assert.ok(p.units <= s.limitUnits && p.names.every(n => !n.startsWith('uSs')), `${tag}, restored: ${p.units} units: ${p.names}`);
    }
    const over = s.linkedPrograms.filter(p => p.units > s.limitUnits);
    assert.deepEqual(over, [], `${tag}: programs linked over the ${s.limitUnits}-unit limit`);
    assert.ok(s.linkedPrograms.some(p => p.phase === 'rich' && p.names.includes('normalMap')), `${tag}: rich programs were linked and checked`);
  }
  console.log('terrain texture budget WebGL: pass');
} finally {
  await browser?.close();
  await server.close();
}
