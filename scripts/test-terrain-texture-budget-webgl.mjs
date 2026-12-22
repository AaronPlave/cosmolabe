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
 *  (5) a tile variant with more maps than the estimate compiles without shadows and lowers the plan for the others.
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({ configFile: false, root, logLevel: 'warn', server: { host: '127.0.0.1', port: 0 }, appType: 'custom' });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  const html = await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas width="32" height="32"></canvas><script type="module">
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
    if (/shader error|VALIDATE_STATUS|texture image units|GL_INVALID|WebGLProgram|THREE\.WebGLProgram/i.test(m.text())) errors.push(m.text());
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
        tm.customizeTileMaterial(group, {});
        loaded.push(group);
        scene.add(group);
        return mesh;
      };
      const draw = () => { renderer.setRenderTarget(target); renderer.render(scene, camera); renderer.setRenderTarget(null); };
      const read = (mesh) => {
        const program = renderer.properties.get(mesh.material).currentProgram?.program;
        const linked = program ? linkedSamplerUnits(gl, program) : null;
        if (!linked) return { linked: false };
        const shadow = linked.names.filter(n => n.startsWith('uSs')).length;
        return { linked: true, units: linked.units, base: linked.units - shadow, shadow, names: linked.names };
      };
      return { tm, tile, draw, read };
    };
    const snapshot = (t, mesh) => ({ ...t.read(mesh), budget: t.tm.baseTextureUnits, limit: t.tm.solarShadowLimit, mode: t.tm.solarShadowMode });

    const out = { gpuUnits, variants: [], constrained: null, late: [], rich: null };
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
  assert.deepEqual(errors, [], 'shader or page errors: ' + errors.join('; '));
  console.log(JSON.stringify(result, null, 2));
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
  const r = result.rich;
  assert.ok(r.before.linked && r.before.shadow === 3, `rich, plain tile first: ${JSON.stringify(r.before)}`);
  assert.ok(r.rich.linked && r.rich.shadow === 0 && r.rich.units <= r.limitUnits, `rich tile: ${JSON.stringify(r.rich)}`);
  assert.ok(r.after.linked && r.after.shadow === 0 && r.after.limit === 'texture-units', `plain tile after the rich one: ${JSON.stringify(r.after)}`);
  console.log('terrain texture budget WebGL: pass');
} finally {
  await browser?.close();
  await server.close();
}
