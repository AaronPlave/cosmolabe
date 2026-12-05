// node scripts/test-planetary-matte.mjs http://127.0.0.1:5296 /tmp/planetary-matte
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const [base = 'http://127.0.0.1:5296', out = '/tmp/planetary-matte'] = process.argv.slice(2);
const galeCatalog = 'test-catalogs/msl-dingo-gap';
const galeView = {
  version: 1,
  catalog: { catalog: galeCatalog },
  time: { kind: 'fixed', source: 'ET', et: 445536684.858101 },
  view: {
    kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Mars',
    camera: {
      position: [-2489.0553469321935, 2288.4442081842603, -273.99264378626776],
      target: [-2488.3166653344315, 2289.4243300279495, -272.95767499065647],
      up: [-0.8631245211683495, 0.265152632862263, -0.42977917846740477], fov: 60,
    },
  },
  navigation: { selected: 'Mars', tracked: 'Mars', lookAt: null, mode: 'sc-fixed' },
  playback: { playing: false, rate: 60 },
  display: { trajectories: true, labels: true, grid: false, axes: false, sensors: true, sensorLabels: true },
};

await mkdir(out, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());

function compare(standard, matte) {
  const a = PNG.sync.read(standard), b = PNG.sync.read(matte);
  let peak = 0, changed = 0, total = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const delta = Math.abs(a.data[i] - b.data[i]);
    peak = Math.max(peak, delta);
    changed += delta >= 3;
    total += delta;
  }
  return { peakDn: peak, meanDn: total / (a.width * a.height), fractionAtLeast3Dn: changed / (a.width * a.height) };
}

async function capture(page) {
  return page.evaluate(async () => {
    const r = window.renderer, body = r.getBodyMesh('Mars'), manager = body.terrainManager;
    const camera = r.camera, target = r.cameraController.controls.target;
    const webgl = r.getContext().webglRenderer, gl = webgl.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const timing = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const paths = new Map();
    const surfaceMaterials = new Set();
    const overlays = body.getSurfaceOverlays();
    const render = webgl.renderBufferDirect;
    webgl.renderBufferDirect = function (cam, scene, geometry, material, object, group) {
      for (let node = object; node; node = node.parent) {
        const path = node === body.mesh ? 'globe' : node === manager.group ? 'terrain'
          : overlays.some(overlay => node === overlay.group) ? 'reconstruction' : null;
        if (!path) continue;
        if (!paths.has(path)) paths.set(path, new Set());
        paths.get(path).add(material.customProgramCacheKey());
        if (path !== 'reconstruction') surfaceMaterials.add(material);
        break;
      }
      return render.call(this, cam, scene, geometry, material, object, group);
    };
    try { r.renderFrame(); } finally { webgl.renderBufferDirect = render; }

    const center = body.getWorldPosition(camera.position.clone());
    const frame = body.bodyToWorldQuaternion(body.quaternion.clone());
    const toFixed = p => p.clone().sub(center).divideScalar(r.scaleFactor).applyQuaternion(frame.clone().invert());
    const normals = [-.35, 0, .35].flatMap(x => [-.5, -.15].flatMap(y => {
      const hit = r._discoverSurface(x, y, false)?.ray;
      if (hit?.source !== 'terrain' || hit.renderedSkirt || !hit.normal || !hit.intersection.normal) return [];
      const [a, b, c] = body.body.radii;
      const p = toFixed(hit.worldPoint);
      const ellipsoid = p.set(p.x / a ** 2, p.y / b ** 2, p.z / c ** 2).normalize().applyQuaternion(frame);
      const shaded = hit.intersection.normal.clone().transformDirection(hit.intersection.object.matrixWorld);
      if (shaded.dot(hit.normal) < 0) shaded.negate();
      const degrees = (from, to) => from.angleTo(to) * 180 / Math.PI;
      return [{ ndc: [x, y], triangleToEllipsoidDeg: degrees(hit.normal, ellipsoid), shadingToTriangleDeg: degrees(shaded, hit.normal) }];
    }));
    const state = {
      gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
      et: r.timeController.et, exposure: webgl.toneMappingExposure,
      eyeKm: toFixed(camera.position).toArray(), targetKm: toFixed(target).toArray(),
      transition: body.surfaceTransitionState, paths: Object.fromEntries([...paths].map(([key, value]) => [key, [...value]])),
      imagery: body.imageryLayers.filter(layer => layer.visible).map(layer => ({ id: layer.id, illumination: layer.illumination, view: layer.view })),
      baseUncoveredBlocks: manager.cubeImageryStats?.baseUncoveredBlocks,
      terrainSource: body.terrainSourceId, normals,
    };

    const saved = [...surfaceMaterials].map(mat => [mat, mat.onBeforeCompile, mat.customProgramCacheKey]);
    const shots = {}, times = {}, queries = {};
    const matteTerm = 'vec3 totalSpecular = vec3(0.0);';
    const standardTerm = 'vec3 totalSpecular = reflectedLight.directSpecular + reflectedLight.indirectSpecular;';
    try {
      for (const variant of ['matte', 'standard', 'matte-without-aerial-perspective']) {
        for (const [mat, compile, key] of saved) {
          mat.customProgramCacheKey = () => key.call(mat) + '_diagnostic_' + variant;
          mat.onBeforeCompile = function (shader, renderer) {
            compile.call(this, shader, renderer);
            if (variant === 'standard') shader.fragmentShader = shader.fragmentShader.replace(matteTerm, standardTerm);
            if (variant === 'matte-without-aerial-perspective') {
              shader.fragmentShader = shader.fragmentShader.replace('outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;', '');
            }
          };
          mat.needsUpdate = true;
        }
        r.renderFrame();
        r.renderFrame();
        shots[variant] = webgl.domElement.toDataURL().split(',')[1];
        if (variant === 'matte-without-aerial-perspective') continue;
        const samples = [];
        queries[variant] = [];
        for (let i = 0; i < 9; i++) {
          const query = timing ? gl.createQuery() : null;
          if (query) gl.beginQuery(timing.TIME_ELAPSED_EXT, query);
          const start = performance.now();
          r.renderFrame();
          samples.push(performance.now() - start);
          if (query) {
            gl.endQuery(timing.TIME_ELAPSED_EXT);
            queries[variant].push(query);
          }
        }
        times[variant] = { submissionMedianMs: samples.sort((a, b) => a - b)[4], gpuMedianMs: null };
      }
      if (timing) {
        await new Promise(resolve => setTimeout(resolve, 100));
        for (const [variant, batch] of Object.entries(queries)) {
          if (batch.length && !gl.getParameter(timing.GPU_DISJOINT_EXT)
            && batch.every(query => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))) {
            times[variant].gpuMedianMs = batch.map(query => gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6)
              .sort((a, b) => a - b)[4];
          }
        }
      }
    } finally {
      for (const query of Object.values(queries).flat()) gl.deleteQuery(query);
      for (const [mat, compile, key] of saved) {
        mat.onBeforeCompile = compile;
        mat.customProgramCacheKey = key;
        mat.needsUpdate = true;
      }
    }
    return { state, shots, times };
  });
}

async function visit(site) {
  const gale = site === 'gale';
  const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /shader|GL_INVALID|WebGLProgram/i.test(message.text())) errors.push(message.text());
  });
  const url = new URL(base);
  url.searchParams.set('catalog', gale ? galeCatalog : 'test-catalogs/ingenuity-jezero');
  url.searchParams.set('test', '1');
  url.searchParams.set('solarExposure', 'fixed');
  if (gale) url.searchParams.set('view', JSON.stringify(galeView));
  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    try {
      await page.waitForFunction(() => window.__cosmolabe?.assetsReady, null, { timeout: 120_000 });
    } catch (error) {
      console.error(site, errors, (await page.locator('body').innerText()).slice(0, 600));
      throw error;
    }
    console.log(site, 'initial assets ready');
    await page.evaluate(gale => {
      const r = window.renderer, api = window.cosmo;
      api.setPlaying(false);
      if (!gale && !api.viewpoint('Wright Brothers Field')) throw new Error('Missing Jezero viewpoint');
      r.renderFrame();
      api.untrack();
      r.cameraController.controls.enableDamping = false;
      r.setLabelsVisible(false);
      r.setTrajectoriesVisible(false);
      r.setTerrainShadowMode('off');
    }, gale);

    const settle = streamed => page.waitForFunction(streamed => {
      const b = window.renderer.getBodyMesh('Mars'), m = b.terrainManager;
      if (!streamed) return b.mesh.visible && !m.group.visible;
      const s = m.cubeImageryStats, network = m.metrics.network;
      return b.surfaceTransitionState === 'streamed' && s?.baseUncoveredBlocks === 0
        && !s.inFlight && !s.queued && !network.downloading && !network.parsing;
    }, streamed, { timeout: 120_000 });

    await settle(true);
    console.log(site, 'initial terrain settled');
    if (!gale) {
      await page.evaluate(async () => {
        const r = window.renderer, b = r.getBodyMesh('Mars'), c = r.camera;
        const lat = 18.44486301 * Math.PI / 180, lon = 77.45101915 * Math.PI / 180;
        const up = c.position.clone().set(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
        const ray = { origin: { xKm: up.x * 3500, yKm: up.y * 3500, zKm: up.z * 3500 },
          direction: up.clone().negate().toArray(), nearKm: 0, farKm: 200 };
        const options = { maxMeshErrorKm: 0 };
        await b.terrainManager.cube.surface.ensureRayCoverage(ray, options, AbortSignal.timeout(30_000));
        const hit = b.intersectTerrainRay(ray, options);
        if (hit?.kind !== 'hit') throw new Error('Missing Jezero terrain');
        const q = b.bodyToWorldQuaternion(b.quaternion.clone()), ctl = r.cameraController.controls;
        const p = c.position.clone().set(hit.position.xKm, hit.position.yKm, hit.position.zKm);
        const toWorld = v => v.clone().applyQuaternion(q).multiplyScalar(r.scaleFactor).add(b.position);
        const north = c.position.clone().set(-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat));
        ctl.target.copy(toWorld(p));
        c.position.copy(toWorld(p.clone().addScaledVector(up, .060).addScaledVector(north, -.200)));
        c.up.copy(up.applyQuaternion(q));
        c.lookAt(ctl.target);
        r.renderFrame();
      });
    }

    const views = {};
    for (const [label, angle] of [['ground', 0], ['ground-rotated', .2], ...(gale ? [['orbit', null], ['ground-return', 0]] : [])]) {
      await page.evaluate(angle => {
        const r = window.renderer, b = r.getBodyMesh('Mars'), c = r.camera, ctl = r.cameraController.controls;
        window.matteGround ??= { eye: c.position.clone(), target: ctl.target.clone(), up: c.up.clone() };
        const original = window.matteGround;
        const up = original.eye.clone().sub(b.position).normalize();
        ctl.target.copy(original.target);
        c.up.copy(original.up);
        c.position.copy(angle === null ? b.position.clone().addScaledVector(up, 25_000 * r.scaleFactor)
          : original.eye.clone().sub(original.target).applyAxisAngle(up, angle).add(original.target));
        c.lookAt(ctl.target);
        r.renderFrame();
      }, angle);
      await settle(angle !== null);
      const { state, shots, times } = await capture(page);
      const path = angle === null ? 'globe' : 'terrain';
      assert.ok(state.paths[path]?.length && state.paths[path].every(key => key.includes('_surface_matte')), JSON.stringify(state.paths));
      if (gale) assert.equal(state.et, galeView.time.et);
      const images = Object.fromEntries(Object.entries(shots).map(([key, image]) => [key, Buffer.from(image, 'base64')]));
      const specular = compare(images.standard, images.matte);
      const aerialPerspective = compare(images.matte, images['matte-without-aerial-perspective']);
      if (label === 'ground') {
        assert.ok(specular.fractionAtLeast3Dn > .05, JSON.stringify(specular));
        for (const key of ['matte', 'standard']) await writeFile(join(out, site + '-' + key + '.png'), images[key]);
      }
      views[label] = { ...state, specular, aerialPerspective, times };
      console.log(site, label, specular, aerialPerspective);
    }
    assert.notDeepEqual(views.ground.eyeKm, views['ground-rotated'].eyeKm);
    assert.deepEqual(errors, []);
    return views;
  } finally {
    await page.close();
  }
}

try {
  const report = {};
  for (const site of ['gale', 'jezero']) report[site] = await visit(site);
  await writeFile(join(out, 'results.json'), JSON.stringify(report, null, 2) + '\n');
} finally {
  await browser.close();
}
