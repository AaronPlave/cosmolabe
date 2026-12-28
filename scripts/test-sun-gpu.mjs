#!/usr/bin/env node
/** Solar disk/source/PSF integration regression. No kernels or viewer build.
 * npm run build && node scripts/test-sun-gpu.mjs
 * Set CHROMIUM_PATH for a system Chromium; otherwise uses Playwright's browser.
 */
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 768, height: 512 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || /GL_INVALID_OPERATION|Feedback loop/i.test(m.text())) errors.push(m.text()); });
  await page.route('http://sun.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><style>body{margin:0;background:black}</style><script type="importmap">{"imports":{"three":"/three.module.js"}}</script>' });
    const local = path.startsWith('/three.') ? `../node_modules/three/build${path}` : `../packages/three/dist${path}`;
    return route.fulfill({ contentType: 'text/javascript', body: readFileSync(new URL(local, import.meta.url), 'utf8') });
  });
  await page.goto('http://sun.test/');
  const result = await page.evaluate(async () => {
    const THREE = await import('three');
    const { SunVisual, SOLAR_LAYER } = await import('/SunVisual.js');
    const { SunGlareEffect } = await import('/SunGlareEffect.js');
    const { AtmosphereMesh, getAtmospherePreset } = await import('/AtmosphereMesh.js');
    const { solarDiskResponse, displayResponse, applySceneExposure } = await import('/DisplayResponse.js');
    const { SceneBuffer } = await import('/SceneBuffer.js');
    const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true, preserveDrawingBuffer: true });
    renderer.setSize(768, 512);
    renderer.autoClear = false;
    applySceneExposure(renderer);
    const sceneBuffer = new SceneBuffer(renderer, { samples: 4 });
    document.body.appendChild(renderer.domElement);
    const camera = new THREE.PerspectiveCamera(40, 1.5, 0.01, 1e9);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    const scene = new THREE.Scene();
    const solar = new SunVisual();
    const sun = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 96), solar.material);
    sun.layers.set(SOLAR_LAYER);
    const owner = new THREE.Object3D();
    owner.add(sun);
    scene.add(owner);
    const glare = new SunGlareEffect(renderer);
    const sources = new Map([[sun, solar]]);
    const blocker = new THREE.Mesh(new THREE.SphereGeometry(1.2, 64, 48), new THREE.MeshBasicMaterial({ color: 0 }));
    blocker.position.z = 5;
    blocker.visible = false;
    scene.add(blocker);
    const overlay = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, depthWrite: false }));
    overlay.position.set(-2, 0, 5);
    scene.add(overlay);
    let exposure = { policy: 'normalized', multiplier: 1 };
    function draw(useGlare = true, haloStrength = 1) {
      sun.updateMatrixWorld(true);
      solar.update(camera, sun.getWorldPosition(new THREE.Vector3()), 1, renderer.domElement.height, undefined, exposure);
      sceneBuffer.bind();
      renderer.clear();
      camera.layers.set(0);
      renderer.render(scene, camera);
      camera.layers.set(SOLAR_LAYER);
      renderer.render(scene, camera);
      camera.layers.enableAll();
      sceneBuffer.present();
      if (useGlare) glare.render(scene, camera, sources, haloStrength);
    }
    function pixel(x, y) {
      const data = new Uint8Array(4);
      renderer.getContext().readPixels(x, y, 1, 1, renderer.getContext().RGBA, renderer.getContext().UNSIGNED_BYTE, data);
      return [...data].slice(0, 3);
    }
    draw();
    const radius = solar.diameterPixels / 2;
    const center = pixel(384, 256), limb = pixel(Math.round(384 + radius * 0.98), 256);
    const halo = pixel(Math.round(384 + radius + 3), 256);
    const tail = pixel(Math.round(384 + radius + 50), 256);
    const savedMaterial = overlay.material;
    const stateRestored = overlay.visible && overlay.material === savedMaterial && !solar.uniforms.sourcePass.value && renderer.getRenderTarget() === null;
    blocker.visible = true;
    draw();
    const occulted = pixel(Math.round(384 + radius + 3), 256);
    const occultedDisk = pixel(384, 256);
    blocker.position.x = 0.8;
    draw();
    const partialHalo = pixel(Math.round(384 + radius + 3), 256);
    const partialVisibleHalo = pixel(Math.round(384 - radius - 3), 256);
    blocker.position.x = 0;
    blocker.visible = false;
    const sourceTarget = new THREE.WebGLRenderTarget(768, 512, { type: THREE.HalfFloatType });
    function sourcePixel() {
      solar.uniforms.sourcePass.value = true;
      solar.material.blending = THREE.NoBlending;
      renderer.setRenderTarget(sourceTarget);
      renderer.clear();
      renderer.render(scene, camera);
      const data = new Uint16Array(4);
      renderer.readRenderTargetPixels(sourceTarget, 384, 256, 1, 1, data);
      solar.uniforms.sourcePass.value = false;
      solar.material.blending = THREE.NormalBlending;
      return [...data].slice(0, 3).map(THREE.DataUtils.fromHalfFloat);
    }
    const hdr = sourcePixel();
    const atm = new AtmosphereMesh(6371, getAtmospherePreset('Earth'));
    // Physical km are scaled to test-scene units. Camera is 1 km above Earth.
    const sf = 0.001;
    atm.scale.setScalar(atm.shellRadius * sf);
    atm.position.set(0, -(6371 + 1) * sf, 10);
    atm.updateMatrixWorld(true);
    solar.setAtmosphere(atm);
    const horizonHDR = sourcePixel();
    draw();
    const horizonDisk = pixel(384, 256);
    const diskExpected = () => solarDiskResponse(solar.uniforms.uSolarExposure.value.toArray().map((e, i) => e * horizonHDR[i]));
    draw(false);
    const plainDisk = pixel(384, 256), plainExpected = diskExpected();
    exposure = { policy: 'fixed-reference', multiplier: 2 ** -10 };
    draw(false);
    const dimmedDisk = pixel(384, 256);
    const dimmedExpected = diskExpected();
    // Brightest channel at 28 times display white, like a low Venus Sun at normal exposure.
    const light = solar.uniforms.uSolarExposure.value.toArray().map((e, i) => e * horizonHDR[i] / exposure.multiplier);
    exposure = { policy: 'fixed-reference', multiplier: 28 / Math.max(...light) };
    draw(false);
    const lowSun = { shown: pixel(384, 256), expected: diskExpected(),
      shared: displayResponse(light.map(v => v * exposure.multiplier)) };
    exposure = { policy: 'normalized', multiplier: 1 };
    draw();
    const horizonHalo = pixel(Math.round(384 + radius + 3), 256);
    const horizonHiddenHalo = pixel(384, Math.round(256 - radius - 3));
    const horizonVisibleHalo = pixel(384, Math.round(256 + radius + 3));
    const lutAtm = new AtmosphereMesh(6371, getAtmospherePreset('Earth'), renderer);
    lutAtm.scale.copy(atm.scale);
    lutAtm.position.copy(atm.position);
    lutAtm.updateMatrixWorld(true);
    solar.setAtmosphere(lutAtm);
    const horizonLUT = sourcePixel();
    solar.setAtmosphere(null);
    camera.position.z = 3.5;
    camera.updateMatrixWorld();
    draw();
    const closeRadius = solar.diameterPixels / 2;
    const closeProfile = [0, 0.5, 0.9, 0.98].map(r => pixel(Math.round(384 + closeRadius * r), 256)[0]);
    // Cross the 4–16px display transition and the subpixel source footprint.
    const transition = [];
    for (const diameter of [16, 15, 12, 8, 5, 4, 2.1, 2, 1.8, 1.5, 1.2, 1, 0.8, 0.4]) {
      camera.position.z = Math.sqrt(1 + (512 / (diameter * Math.tan(20 * Math.PI / 180))) ** 2);
      camera.updateMatrixWorld();
      draw();
      transition.push({ diameter, value: pixel(384, 256)[0], weight: solar.uniforms.resolvedWeight.value });
    }
    blocker.visible = true;
    draw();
    const unresolvedOcculted = pixel(384, 256);
    blocker.visible = false;
    // Only the Sun feeds glare; a bright red overlay cannot contaminate it.
    sun.visible = false;
    renderer.clear();
    glare.render(scene, camera, sources);
    const noSun = pixel(384, 256);
    sun.visible = true;
    camera.position.z = 10;
    camera.updateMatrixWorld();
    draw();
    window.solarTest = { sceneBuffer, camera, solar, sun, glare, scene, renderer, draw, blocker, atm, overlay };
    return { center, limb, halo, tail, occulted, occultedDisk, partialHalo, partialVisibleHalo, closeProfile, unresolvedOcculted, hdr, horizonHDR, horizonLUT, horizonDisk, plainDisk, plainExpected, dimmedDisk, dimmedExpected, lowSun, horizonHalo, horizonHiddenHalo, horizonVisibleHalo, transition, noSun, stateRestored, physicalScale: sun.scale.toArray() };
  });
  console.log(JSON.stringify(result, null, 2));
  assert.equal(errors.length, 0, errors.join('\n'));
  assert.ok(result.center[0] > result.limb[0] + 10, 'resolved limb must be darker than center');
  assert.ok(result.center[2] > result.center[0] * 0.95, 'neutral disk must be near white');
  assert.ok(result.hdr.every(c => c > 2), 'optical source must retain HDR radiance');
  assert.ok(result.halo[0] > 0 && result.tail[0] < result.halo[0] * 0.2, 'compact halo with restrained tail');
  assert.deepEqual(result.occultedDisk, [0, 0, 0], 'opaque foreground body must hide the disk');
  assert.ok(result.partialVisibleHalo[0] > 0, 'exposed crescent must retain local glare');
  assert.deepEqual(result.partialHalo, [0, 0, 0], 'hidden crescent must not retain a circular halo');
  assert.deepEqual(result.horizonHiddenHalo, [0, 0, 0], 'sunrise must not glow around the fully hidden lower limb');
  assert.ok(result.horizonVisibleHalo[0] > 0, 'sunrise must retain glare at the exposed upper limb');
  assert.ok(result.closeProfile[0] - result.closeProfile[3] > 50, 'close solar disk must show a visible center-to-limb gradient');
  assert.ok(result.closeProfile.every((v, i, a) => i === 0 || v <= a[i - 1]), 'close solar gradient must be monotonic');
  assert.deepEqual(result.unresolvedOcculted, [0, 0, 0], 'subpixel occultation must mask the optical footprint');
  assert.deepEqual(result.occulted, [0, 0, 0], 'complete occultation must hide all glare');
  assert.ok(result.horizonHDR[0] < result.hdr[0] * 0.6, 'grazing atmosphere must dim source');
  assert.ok(result.horizonHDR[2] / result.horizonHDR[0] < result.hdr[2] / result.hdr[0] * 0.5, 'grazing atmosphere must redden source');
  // This grazing Earth Sun is still thousands of times display white; 10 stops down shows its colour.
  assert.ok(result.dimmedDisk[0] > result.dimmedDisk[2] + 20, 'display disk retains atmospheric reddening');
  const encode = v => 255 * (v <= 0.0031308 ? 12.92*v : 1.055*v**(1/2.4)-0.055);
  assert.ok(result.lowSun.shown[2] / result.lowSun.shown[0] < encode(result.lowSun.shared[2]) / encode(result.lowSun.shared[0]) - 0.01,
    'the disk curve keeps more colour than the shared response');
  for (const [shown, expected] of [[result.plainDisk, result.plainExpected], [result.dimmedDisk, result.dimmedExpected],
    [result.lowSun.shown, result.lowSun.expected]]) {
    shown.forEach((v,i) => assert.ok(Math.abs(v-encode(expected[i])) < 3,
      'direct display must use the disk response at the scene exposure, not a low-altitude gain'));
  }
  assert.ok(result.horizonHalo[0] < result.halo[0] && result.horizonHalo[2] < result.horizonHalo[0], 'glare follows atmospheric dimming/reddening');
  assert.ok(result.horizonLUT.every((v, i) => Math.abs(v - result.horizonHDR[i]) < 0.1), 'LUT and numerical profile paths agree');
  assert.ok(result.transition.every(t => t.value > 0), 'unresolved Sun remains visible');
  assert.ok(result.stateRestored, 'source pass restores renderer and scene state');
  assert.deepEqual(result.noSun, [0, 0, 0], 'overlays must not feed solar glare');
  assert.deepEqual(result.physicalScale, [1, 1, 1], 'physical radius stays unchanged');
  mkdirSync('work/sun-rendering', { recursive: true });
  await page.evaluate(() => { const t = window.solarTest; t.overlay.visible = false; t.draw(); });
  await page.screenshot({ path: 'work/sun-rendering/resolved.png' });
  await page.evaluate(() => { const t = window.solarTest; t.blocker.visible = true; t.blocker.position.x = 0.8; t.draw(); });
  await page.screenshot({ path: 'work/sun-rendering/partial-eclipse.png' });
  await page.evaluate(() => { const t = window.solarTest; t.blocker.visible = false; t.solar.setAtmosphere(t.atm); t.draw(); });
  await page.screenshot({ path: 'work/sun-rendering/horizon.png' });
  await page.evaluate(() => { const t = window.solarTest; t.solar.setAtmosphere(null); t.camera.position.z = 3.5; t.camera.updateMatrixWorld(); t.draw(); });
  await page.screenshot({ path: 'work/sun-rendering/close.png' });
  const sweep = await page.evaluate(async () => {
    const THREE = await import('three');
    const { SunGlareEffect } = await import('/SunGlareEffect.js');
    const { camera, solar, sun, glare, scene, renderer, draw, blocker, overlay } = window.solarTest;
    const gl = renderer.getContext();
    const sources = new Map([[sun, solar]]);
    const pixels = new Uint8Array(48 * 48 * 4);
    const initialFov = camera.fov;
    const linear = value => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    overlay.visible = false;
    const measure = (width, height) => {
      gl.readPixels(width / 2 - 24, height / 2 - 24, 48, 48, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let flux = 0, peak = 0, center = 0;
      for (let y = 0; y < 48; y++) for (let x = 0; x < 48; x++) {
        const value = pixels[(y * 48 + x) * 4];
        flux += linear(value);
        peak = Math.max(peak, value);
        if (x >= 23 && x <= 24 && y >= 23 && y <= 24) center = Math.max(center, value);
      }
      return { flux, peak, center };
    };
    const rows = [], eclipses = [], viewportEdges = [], offAxis = [];
    let coreOnlyTargets;
    const measureAt = (x, y, minimumX = 0, minimumY = 0, maximumX = Infinity, maximumY = Infinity) => {
      const left = Math.max(0, minimumX, Math.floor(x) - 16), bottom = Math.max(0, minimumY, Math.floor(y) - 16);
      const right = Math.min(renderer.domElement.width, maximumX, Math.ceil(x) + 16);
      const top = Math.min(renderer.domElement.height, maximumY, Math.ceil(y) + 16);
      const w = right - left, h = top - bottom;
      gl.readPixels(left, bottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let flux = 0, mx = 0, my = 0, along = 0, across = 0;
      const axis = solar.radialDirection;
      for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
        const signal = linear(pixels[(row * w + col) * 4]);
        const dx = left + col + 0.5 - x, dy = bottom + row + 0.5 - y;
        flux += signal;
        mx += signal * dx;
        my += signal * dy;
        along += signal * (dx * axis.x + dy * axis.y) ** 2;
        across += signal * (-dx * axis.y + dy * axis.x) ** 2;
      }
      return { flux, x: mx / flux, y: my / flux, varianceRatio: along / across };
    };
    const sizes = [0.4, 1, 2, ...Array.from({ length: 25 }, (_, i) => 2.25 + i * 0.25), 12, 16, 20, 24];
    for (const [cssWidth, cssHeight, dpr] of [[768, 512, 1], [366, 240, 2]]) {
      renderer.setPixelRatio(dpr);
      renderer.setSize(cssWidth, cssHeight);
      const { width, height } = renderer.domElement;
      // Keep the camera and the Sun fixed. Only projection and subpixel phase
      // change, and zoom direction reverses over the same sizes.
      camera.position.z = 900;
      camera.updateMatrixWorld();
      for (const diameter of [...sizes.toReversed(), ...sizes.slice(1)]) {
        camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(height / (diameter * Math.sqrt(900 ** 2 - 1))));
        const phases = [];
        for (const phase of [0, 0.25, 0.49]) {
          camera.setViewOffset(width, height, phase, -phase, width, height);
          draw(false);
          const disk = measure(width, height);
          renderer.clear();
          glare.render(scene, camera, sources, 0);
          const core = measure(width, height);
          draw(true, 0);
          const plain = measure(width, height);
          draw();
          const combined = measure(width, height);
          const useCore = solar.uniforms.resolvedWeight.value < 1;
          const target = useCore ? glare.coreTarget : glare.target;
          const hdr = new Uint16Array(pixels.length);
          if (useCore) renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, hdr);
          else renderer.readRenderTargetPixels(target, width / 2 - 24, height / 2 - 24, 48, 48, hdr);
          let hdrFlux = 0;
          for (let i = 0; i < hdr.length; i += 4) hdrFlux += THREE.DataUtils.fromHalfFloat(hdr[i]);
          if (useCore) hdrFlux *= (diameter / 8) ** 2;
          phases.push({ disk, core, plain, combined, hdrFlux });
        }
        rows.push({ cssWidth, dpr, diameter, phases });
      }
      camera.clearViewOffset();
      for (const diameter of [1, 5]) {
        camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(height / (diameter * Math.sqrt(900 ** 2 - 1))));
        camera.updateProjectionMatrix();
        const flux = [];
        for (const x of [null, 1.2, 0]) {
          blocker.visible = x !== null;
          blocker.position.x = x ?? 0;
          draw(true, 0);
          flux.push(measure(width, height).flux);
        }
        blocker.visible = false;
        eclipses.push({ dpr, diameter, flux });
      }
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(height / Math.sqrt(900 ** 2 - 1)));
      const pan = (x, y) => {
        camera.setViewOffset(width, height, width / 2 - x, y - height / 2, width, height);
        draw(true, 0);
      };
      if (dpr === 1) {
        pan(2, height / 2);
        const coreOnly = new SunGlareEffect(renderer);
        coreOnly.render(scene, camera, sources, 0);
        coreOnlyTargets = [coreOnly.target, ...coreOnly.blurTargets, coreOnly.coreTarget, coreOnly.signalTarget].map(target =>
          [target.width, target.height, !!renderer.properties.get(target.texture).__webglTexture]);
        coreOnly.dispose();
      }
      for (const distance of [5, 2, 0.25, -0.75, -1.75]) {
        // The reference is the identical fractional phase rendered 32 px
        // inside the viewport, cropped to the display's actual boundaries.
        pan(distance + 32, height / 2);
        const left = measureAt(distance + 32, height / 2, 32);
        pan(distance, height / 2);
        viewportEdges.push({ dpr, distance, left, actual: measureAt(distance, height / 2) });
        pan(width - distance - 32, height - distance - 32);
        const corner = measureAt(width - distance - 32, height - distance - 32, 0, 0, width - 32, height - 32);
        pan(width - distance, height - distance);
        viewportEdges.push({ dpr, distance, corner, actual: measureAt(width - distance, height - distance) });
      }
      for (const [fov, depth, x, y] of [[160, 115, 870, 0], [160, 115, 660, 500], [170, 52, 544, 0]]) {
        camera.position.z = depth * height / 512;
        camera.updateMatrixWorld();
        camera.fov = fov;
        sun.position.set(x * width / 768, y * height / 512, 0);
        const phases = [];
        for (const phase of [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]) {
          camera.setViewOffset(width, height, phase, -phase, width, height);
          draw(true, 0);
          const center = sun.getWorldPosition(new THREE.Vector3()).project(camera);
          phases.push(measureAt((center.x + 1) * width / 2 + solar.silhouetteOffsetPixels.x,
            (center.y + 1) * height / 2 + solar.silhouetteOffsetPixels.y));
        }
        offAxis.push({ dpr, major: solar.diameterPixels, minor: solar.minorDiameterPixels, phases });
      }
      sun.position.set(0, 0, 0);
    }
    camera.fov = initialFov;
    camera.clearViewOffset();
    renderer.setPixelRatio(1);
    return { rows, eclipses, viewportEdges, offAxis, coreOnlyTargets };
  });
  for (const { diameter, dpr, phases } of sweep.rows) {
    const area = Math.PI * (diameter / 2) ** 2;
    const label = `${diameter}px at DPR ${dpr}`;
    for (const { disk, core, plain, combined, hdrFlux } of phases) {
      assert.ok(Math.abs(hdrFlux / area - 2.56) < 0.25, `HDR flux should track projected disk area at ${label}: ${hdrFlux / area}`);
      assert.ok(Math.abs(plain.flux / area - 0.75) < 0.14,
        `displayed flux should follow projected disk area through the transition at ${label}: ${plain.flux / area}`);
      assert.ok(combined.peak <= combined.center + 3, `combined Sun should have no dark center at ${label}`);
      assert.ok(plain.peak <= plain.center + 3, `Sun without bloom should have no dark center at ${label}`);
      if (diameter <= 3) {
        assert.equal(disk.peak, 0, `subpixel transfer should leave no discrete disk at ${label}`);
        assert.ok(core.peak > 0 && core.peak < 225, `optical core should be visible and unsaturated at ${label}: ${core.peak}`);
        assert.deepEqual(plain, combined, `small optical core should not need a separate halo at ${label}`);
      }
    }
    const flux = phases.map(p => p.plain.flux);
    assert.ok(Math.max(...flux) / Math.min(...flux) < 1.15, `pixel phase should not cause flux shimmer at ${label}`);
  }
  for (const { dpr, diameter, flux: [clear, partial, hidden] } of sweep.eclipses) {
    assert.ok(partial > 0 && partial < clear, `sphere must reduce optical flux at ${diameter}px and DPR ${dpr}`);
    assert.equal(hidden, 0, `sphere must fully occult the Sun at ${diameter}px and DPR ${dpr}`);
  }
  assert.deepEqual(sweep.coreOnlyTargets,
    [[1, 1, false], [1, 1, false], [1, 1, false], [1, 1, false], [10, 10, true], [2, 1, true]],
    'bloom-off rendering should allocate only the bounded optical core and its reduction');
  for (const { dpr, distance, left, corner, actual } of sweep.viewportEdges) {
    const expected = left ?? corner;
    const label = `${left ? 'left' : 'top-right'} edge, ${distance}px inside at DPR ${dpr}`;
    assert.ok(expected.flux > 0 && Math.abs(actual.flux / expected.flux - 1) < 0.08,
      `optical output should clip after integration at ${label}: ${JSON.stringify({ expected, actual })}`);
    assert.ok(Math.hypot(actual.x - expected.x, actual.y - expected.y) < 0.06,
      `clipped optical centroid should match at ${label}`);
  }
  for (const { dpr, major, minor, phases } of sweep.offAxis) {
    assert.ok(major > 5 && minor < 1, `expected a narrow off-axis Sun at DPR ${dpr}`);
    const flux = phases.map(p => p.flux);
    assert.ok(Math.max(...flux) / Math.min(...flux) < 1.08, `wide-FOV subpixel motion should preserve flux at DPR ${dpr}`);
    const area = Math.PI * major * minor / 4;
    const varianceRatio = (0.81 + 0.225 * (major / 2) ** 2) / (0.81 + 0.225 * (minor / 2) ** 2);
    for (const phase of phases) {
      assert.ok(Math.abs(phase.flux / area - 0.75) < 0.09, `off-axis flux should track ellipse area at DPR ${dpr}`);
      assert.ok(Math.abs(phase.varianceRatio / varianceRatio - 1) < 0.1, `core should follow the projected ellipse at DPR ${dpr}`);
      assert.ok(Math.hypot(phase.x, phase.y) < 0.07, `off-axis core should follow the silhouette center at DPR ${dpr}`);
    }
  }
  console.log('Solar FOV, viewport-edge and wide-FOV sweeps passed at DPR 1 and 2.');
  await page.setViewportSize({ width: 1280, height: 1024 });
  const large = await page.evaluate(() => {
    const t = window.solarTest;
    t.renderer.setSize(1280, 1024); t.camera.aspect = 1.25; t.camera.position.z = 2.6;
    t.camera.updateProjectionMatrix(); t.camera.updateMatrixWorld(); t.draw();
    const gl = t.renderer.getContext();
    const before = new Uint8Array(96*96*4), after = new Uint8Array(before.length);
    gl.readPixels(592,464,96,96,gl.RGBA,gl.UNSIGNED_BYTE,before);
    const strength = t.solar.uniforms.granulationWeight.value;
    t.solar.uniforms.granulationWeight.value = 0;
    t.sceneBuffer.bind(); t.renderer.clear();
    t.camera.layers.set(0); t.renderer.render(t.scene,t.camera);
    t.camera.layers.set(4); t.renderer.render(t.scene,t.camera);
    t.sceneBuffer.present();
    t.camera.layers.enableAll(); t.glare.render(t.scene,t.camera,new Map([[t.sun,t.solar]]));
    gl.readPixels(592,464,96,96,gl.RGBA,gl.UNSIGNED_BYTE,after);
    let difference = 0, maxDifference = 0;
    for (let i=0; i<before.length; i+=4) {
      const d = Math.abs(before[i]-after[i]); difference += d; maxDifference = Math.max(maxDifference,d);
    }
    t.draw();
    return { diameter: t.solar.diameterPixels, strength, meanDifference: difference/(96*96), maxDifference };
  });
  console.log('Large-disk detail:', large);
  assert.ok(large.strength > 0 && large.meanDifference > 0.02, 'fine photospheric detail must appear at large resolution');
  assert.ok(large.maxDifference <= 4, 'photospheric detail must remain low contrast');
  assert.equal(errors.length, 0, errors.join('\n'));
  await page.screenshot({ path: 'work/sun-rendering/large-photosphere.png' });
  console.log('Solar GPU regression passed; captures in work/sun-rendering.');
} finally {
  await browser.close();
}
