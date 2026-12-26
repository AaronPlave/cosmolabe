#!/usr/bin/env node
/**
 * Texture-unit budget of the real linked programs (#209 review), in the live viewer.
 *
 * #209's sky LUT pushed Mars terrain with #205 solar shadows past 16 fragment
 * texture units: Ingenuity failed to link and Gale lost its terrain shadows.
 * This counts active sampler array elements of every linked program (not uniform
 * names in source) against the device limits, fails on any shader error, and
 * checks what those programs draw:
 *
 *   Gale, Jezero (+ Ingenuity)  imagery + #205 shadows + AP + sky (one atmosphere atlas, #428): shadows darken the ground, and at least two units
 *                               stay free for the next optional sampler (#428: the clipmap takes three, not nine)
 *   Saturn                      ring receiver: ring variant compiled, loaded texture bound
 *   Earth GIBS                  imagery overlays: the overlay cap fits the remaining units
 *
 *   npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
 *   node scripts/test-texture-units.mjs http://127.0.0.1:5296
 *
 * Every wait is bounded by time, not by a count of frames, so the audit also finishes under software WebGL (about a
 * second a frame), where the clipmap fills over many minutes: CL_TEXTURE_AUDIT_WAIT_MS sets the bound (default 15 min).
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { galeCatalog, galeView, jezeroCatalog, placeJezeroCamera } from './lib/mars-ground-poses.mjs';

const [base = 'http://127.0.0.1:5296'] = process.argv.slice(2);
/** Longest any one wait (a load, streaming settling, shadows becoming ready) may take before the audit fails. */
const WAIT_MS = Number(process.env.CL_TEXTURE_AUDIT_WAIT_MS) || 15 * 60_000;
const browser = await chromium.launch(viewerBrowserOptions());

async function open(catalog, view) {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (/shader error|VALIDATE_STATUS|texture image units|GL_INVALID|WebGLProgram/i.test(m.text())) errors.push(m.text());
  });
  const url = new URL(base);
  url.searchParams.set('catalog', catalog);
  url.searchParams.set('test', '1');
  if (view) url.searchParams.set('view', JSON.stringify(view));
  await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: WAIT_MS });
  await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: WAIT_MS });
  await page.evaluate(() => window.cosmo.setPlaying(false));
  return { page, errors };
}

async function settle(page) {
  await page.waitForFunction(() => {
    const b = window.renderer.getBodyMesh('Mars'), m = b?.terrainManager;
    window.renderer.renderFrame();
    if (!m?.group.visible) return false;
    const s = m.cubeImageryStats, n = m.metrics.network;
    return b.surfaceTransitionState === 'streamed' && (s?.baseUncoveredBlocks ?? 0) === 0
      && !s?.inFlight && !s?.queued && !n.downloading && !n.parsing;
  }, null, { timeout: WAIT_MS, polling: 250 });
}

/** Every linked program: active sampler elements (arrays count per element) and whether it is runnable. */
const audit = page => page.evaluate(() => {
  const three = window.renderer.getContext().webglRenderer, gl = three.getContext();
  window.renderer.renderFrame();
  const samplerTypes = new Set([gl.SAMPLER_2D, gl.SAMPLER_CUBE, gl.SAMPLER_3D, gl.SAMPLER_2D_ARRAY,
    gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_CUBE_SHADOW, gl.INT_SAMPLER_2D,
    gl.UNSIGNED_INT_SAMPLER_2D, gl.INT_SAMPLER_2D_ARRAY, gl.UNSIGNED_INT_SAMPLER_2D_ARRAY]);
  const programs = three.info.programs.map(p => {
    const n = gl.getProgramParameter(p.program, gl.ACTIVE_UNIFORMS), names = [];
    let units = 0;
    for (let i = 0; i < n; i++) {
      const u = gl.getActiveUniform(p.program, i);
      if (samplerTypes.has(u.type)) { units += u.size; names.push(u.size > 1 ? `${u.name}×${u.size}` : u.name); }
    }
    return { name: p.name, key: p.cacheKey.slice(0, 40), units, names,
      runnable: p.diagnostics?.runnable !== false && gl.getProgramParameter(p.program, gl.LINK_STATUS) };
  });
  return { maxFragment: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
    maxCombined: gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), programs };
});

function check(label, result, errors) {
  const worst = result.programs.reduce((a, b) => (b.units > a.units ? b : a));
  console.log(label, `limit ${result.maxFragment}/${result.maxCombined}, ${result.programs.length} programs,`,
    `max ${worst.units} units (${worst.name}: ${worst.names.join(' ')})`);
  assert.deepEqual(errors, [], `${label}: shader errors`);
  for (const p of result.programs) {
    assert.ok(p.runnable, `${label}: ${p.name} did not link`);
    // Active uniforms do not say which stage samples them; the fragment limit is the binding one.
    assert.ok(p.units <= result.maxFragment, `${label}: ${p.name} uses ${p.units} units: ${p.names.join(' ')}`);
  }
  return worst;
}

/**
 * #428 acceptance: the terrain program (the one sampling the shadow clipmap) leaves at least two units free of WebGL 2's
 * 16, whatever this GPU's own limit, so the next optional sampler fits on any device.
 */
function headroom(label, result, worst) {
  const terrain = result.programs.filter(p => p.names.includes('uSsHeights')).reduce((a, b) => (b.units > a.units ? b : a), { units: 0 });
  assert.ok(terrain.units > 0, `${label}: no terrain program samples the shadow clipmap`);
  const baseline = Math.min(result.maxFragment, 16);
  console.log(label, 'terrain program', terrain.units, 'units:', terrain.names.join(' '), `; headroom ${baseline - terrain.units} of ${baseline}; worst program`, worst.units);
  assert.ok(terrain.units <= baseline - 2, `${label}: terrain program uses ${terrain.units} units, more than ${baseline - 2} of ${baseline}: ${terrain.names.join(' ')}`);
}

/**
 * #428: a program that samples the atmosphere atlas samples none of the three separate tables it packs, so the atlas
 * really saves their units (the sky shell, sky-view LUT and Sun keep the tables, without the atlas).
 */
function atlasOnly(label, result) {
  const tables = ['uAtmTransmittanceLUT', 'uAPMultiScatterLUT', 'uAPSkyIrradianceLUT'];
  const atlas = result.programs.filter(p => p.names.includes('uAtmAtlas'));
  assert.ok(atlas.length > 0, `${label}: no program samples the atmosphere atlas`);
  for (const p of atlas) {
    const both = tables.filter(t => p.names.includes(t));
    assert.deepEqual(both, [], `${label}: ${p.name} samples the atlas and the separate tables: ${p.names.join(' ')}`);
  }
}

/** Move the clock to the next sunset passage of `deg` Sun elevation at the camera's ground point (one sol at most). */
async function lowSun(page, deg) {
  return page.evaluate(deg => {
    const r = window.renderer, b = r.getBodyMesh('Mars'), et0 = r.timeController.et;
    const toWorld = () => b.bodyToWorldQuaternion(b.quaternion.clone());
    const site = r.camera.position.clone().sub(b.position).normalize().applyQuaternion(toWorld().invert());
    const elevation = () => {
      r.renderFrame();
      const up = site.clone().applyQuaternion(toWorld());
      const sun = r.getBodyMesh('Sun').position.clone().sub(b.position).normalize();
      return Math.asin(sun.dot(up)) * 180 / Math.PI;
    };
    let previous = elevation();
    for (let dt = 300; dt < 90_000; dt += 300) {
      r.timeController.setTime(et0 + dt);
      const e = elevation();
      if (previous >= deg && e < deg) return e;
      previous = e;
    }
    throw new Error(`the Sun never sets through ${deg} deg here`);
  }, deg);
}

/**
 * #205 shadows drawn by the linked terrain program: the share of the frame the visibility debug
 * view paints mostly shadowed, and the mean change shadows make to the normal frame.
 */
async function shadows(page) {
  const ready = async () => {
    for (const start = Date.now(); Date.now() - start < WAIT_MS;) {
      const ok = await page.evaluate(() => {
        for (let k = 0; k < 4; k++) window.renderer.renderFrame();
        const s = window.renderer.terrainShadowSummary();
        return !s || s.mode === 'off' || s.state === 'ready';
      });
      if (ok) return settle(page); // the clipmap builds between frames, not within renderFrame
      await page.waitForTimeout(2000);
    }
    throw new Error(`terrain shadows were not ready within ${WAIT_MS / 60_000} min (CL_TEXTURE_AUDIT_WAIT_MS)`);
  };
  const grey = async () => sharp(await page.screenshot()).greyscale().raw().toBuffer();
  await page.evaluate(() => window.renderer.setTerrainShadowMode('off'));
  await ready();
  const off = await grey();
  await page.evaluate(() => window.renderer.setTerrainShadowMode('high'));
  await ready();
  const on = await grey();
  await page.evaluate(() => { window.renderer.setTerrainShadowDebug(1); window.renderer.renderFrame(); });
  const visibility = await grey();
  await page.evaluate(() => { window.renderer.setTerrainShadowDebug(0); window.renderer.renderFrame(); });
  let black = 0, diff = 0;
  for (let i = 0; i < on.length; i++) { if (visibility[i] < 128) black++; diff += Math.abs(on[i] - off[i]); }
  return { shadowed: black / on.length, meanChange: diff / on.length };
}

try {
  { // Gale: Curiosity. The #417 pose is fully sunlit until the Sun is within ~4 deg of the horizon.
    const { page, errors } = await open(galeCatalog, galeView);
    await page.evaluate(() => window.renderer.setTerrainShadowMode('high'));
    await settle(page);
    const result = await audit(page), worst = check('Gale', result, errors);
    headroom('Gale', result, worst);
    assert.ok(worst.names.includes('uSsOldHz') && worst.names.includes('uAtmAtlas'), 'Gale terrain program has shadows and sky');
    atlasOnly('Gale', result);
    console.log('Gale Sun', (await lowSun(page, 2)).toFixed(1), 'deg');
    // At a 2 deg Sun the Mars sky outshines the direct Sun on the ground, so shadowed ground stays
    // visible (#209): assert the drawn shadow and its effect on the frame, not a contrast ratio.
    const s = await shadows(page);
    console.log('Gale', JSON.stringify(s));
    assert.ok(s.shadowed > 0.05 && s.meanChange > 0.05, `Gale terrain shadows draw: ${JSON.stringify(s)}`);
    check('Gale after toggles', await audit(page), errors);
    await page.close();
  }
  { // Jezero: Ingenuity's model program and the terrain program, shadows on.
    const { page, errors } = await open(jezeroCatalog);
    await page.evaluate(() => window.renderer.setTerrainShadowMode('high'));
    await settle(page);
    await page.evaluate(placeJezeroCamera);
    await settle(page);
    { const result = await audit(page); headroom('Jezero', result, check('Jezero', result, errors)); atlasOnly('Jezero', result); }
    console.log('Jezero Sun', (await lowSun(page, 3)).toFixed(1), 'deg');
    await page.evaluate(placeJezeroCamera); // the camera is not body-fixed here
    const s = await shadows(page);
    console.log('Jezero', JSON.stringify(s));
    assert.ok(s.shadowed > 0.05 && s.meanChange > 0.05, `Jezero terrain shadows draw: ${JSON.stringify(s)}`);
    check('Jezero after toggles', await audit(page), errors);
    await page.close();
  }
  { // Saturn: the ring variant is compiled structurally and the loaded texture replaces the stand-in.
    const { page, errors } = await open('test-catalogs/atmosphere-saturn-shadow');
    const result = await audit(page);
    check('Saturn', result, errors);
    assert.ok(result.programs.some(p => p.names.includes('uRingMap') && p.names.includes('uAtmAtlas')),
      'Saturn globe compiles the ring lookup with aerial perspective');
    atlasOnly('Saturn', result);
    const ring = await page.evaluate(() => window.renderer.aerialPerspectiveUniforms.get('Saturn')?.uRingMap.value?.image?.width);
    assert.ok(ring > 1, `Saturn samples the loaded ring texture (width ${ring})`);
    await page.close();
  }
  { // Earth GIBS: imagery overlays are one sampler each; the cap leaves room for AP and sky.
    const { page, errors } = await open('test-catalogs/earth-gibs-daily');
    await page.waitForFunction(() => {
      window.renderer.renderFrame();
      return window.renderer.getBodyMesh('Earth')?.terrainManager?.group.visible;
    }, null, { timeout: WAIT_MS, polling: 250 });
    const result = await audit(page);
    check('Earth GIBS', result, errors);
    const tile = result.programs.find(p => p.names.some(n => n.startsWith('layerMaps')));
    if (tile) {
      const layers = +(tile.names.find(n => n.startsWith('layerMaps')).split('×')[1] ?? 1);
      const cap = await page.evaluate(() => window.renderer.getBodyMesh('Earth').terrainManager.overlayCapacity);
      console.log('Earth tile', tile.units, 'units with', layers, 'overlays; overlay capacity', cap);
      assert.ok(tile.units - layers + cap <= result.maxFragment, 'a full overlay stack fits the texture units');
    }
    await page.close();
  }
  console.log('OK');
} finally {
  await browser.close();
}
