#!/usr/bin/env node
// npm run build && node scripts/test-atmosphere-twilight-gpu.mjs
// Set ATMOSPHERE_CAPTURE_DIR to also save fixed-exposure comparison panels and samples.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const captureDir = process.env.ATMOSPHERE_CAPTURE_DIR;
const bundle = await build({
  stdin: {
    contents: `
      export * as THREE from 'three';
      export { AtmosphereMesh, getAtmospherePreset } from './packages/three/dist/AtmosphereMesh.js';
      export { SkyViewLUT } from './packages/three/dist/SkyViewLUT.js';
      export { SOLAR_REFERENCE_DISTANCE_KM } from './packages/three/dist/SolarRadiometry.js';
      export { applySceneExposure, displayResponse } from './packages/three/dist/DisplayResponse.js';
      export { SceneBuffer } from './packages/three/dist/SceneBuffer.js';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('http://twilight.test/**', route => new URL(route.request().url()).pathname === '/bundle.js'
    ? route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Atmosphere twilight test</title>' }));
  await page.goto('http://twilight.test/');
  const { gpu, samples, references, gradients, panels } = await page.evaluate(async capture => {
    const { THREE, AtmosphereMesh, getAtmospherePreset, SkyViewLUT, SOLAR_REFERENCE_DISTANCE_KM, applySceneExposure, displayResponse, SceneBuffer } =
      await import('/bundle.js');
    const width = 360;
    const height = 201;
    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: capture });
    renderer.setSize(width, height);
    applySceneExposure(renderer);
    // As the viewer shows it: through the scene buffer and its one display step.
    const sceneBuffer = new SceneBuffer(renderer, { samples: 0 });
    const show = view => { sceneBuffer.bind(); renderer.render(scene, view); sceneBuffer.present(); };
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType });
    const pixel = new Float32Array(4);
    const camera = new THREE.PerspectiveCamera(22, width / height, 0.001, 1e7);
    const rad = THREE.MathUtils.degToRad;
    const origin = new THREE.Vector3();
    const offset = new THREE.Vector3();
    const scene = new THREE.Scene();
    const sunRadius = 695700;
    const samples = [];
    const references = [];
    const panels = [];

    function setSun(sun, distance, elevation, azimuth) {
      const el = rad(elevation);
      const az = rad(azimuth);
      return sun.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).multiplyScalar(distance);
    }

    function readLUT(lut, eye) {
      lut.update(renderer, eye);
      const { width: w, height: h } = lut.target;
      const half = new Uint16Array(w * h * 4);
      renderer.readRenderTargetPixels(lut.target, 0, 0, w, h, half);
      return Float32Array.from(half, THREE.DataUtils.fromHalfFloat);
    }

    function lookAt(azimuth, elevation) {
      const az = rad(azimuth);
      const el = rad(elevation);
      offset.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
      camera.lookAt(offset.add(camera.position));
    }

    function sample() {
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, 1, 1, pixel);
      return Array.from(pixel.subarray(0, 3));
    }

    try {
      for (const [body, radius, distanceAU] of [['Earth', 6378.1, 1], ['Mars', 3396.19, 1.52], ['Titan', 2574.73, 9.58]]) {
        for (const path of ['lut', 'fallback']) {
          const shell = new AtmosphereMesh(radius, getAtmospherePreset(body), path === 'lut' ? renderer : undefined);
          shell.scale.setScalar(shell.shellRadius);
          shell.updateMatrixWorld(true);
          scene.add(shell);
          const sun = new THREE.Vector3();
          const occluder = { pos: new THREE.Vector3(), radius: 100000 };
          const distance = distanceAU * SOLAR_REFERENCE_DISTANCE_KM;
          const update = occluders => shell.update(camera.position, sun, occluders, origin,
            sunRadius, shell.shellRadius);

          for (const [event, solarElevation, solarAzimuth] of [['sunrise', 1, 0], ['sunset', -1, 180]]) {
            camera.position.set(0, radius + 0.002, 0);
            const el = rad(solarElevation);
            const az = rad(solarAzimuth);
            sun.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).multiplyScalar(distance);
            update([]);
            const directions = ['sunward', 'cross-sun', 'antisolar'];
            const sky = directions.map((direction, i) => {
              lookAt(solarAzimuth + i * 90, 1);
              const rgb = sample();
              if (capture) {
                show(camera);
                panels.push({ name: `${body}-${path}-${event}-${direction}`, png: renderer.domElement.toDataURL() });
              }
              return rgb;
            });

            // Full umbra isolates light that bypasses the scattering integral.
            // Lit antisolar sky can legitimately have broad twilight brightness.
            occluder.pos.copy(sun).setLength(1e6);
            update([occluder]);
            lookAt(solarAzimuth + 180, 1);
            const umbra = sample();
            samples.push({ body, path, event, sky, umbra });
          }

          if (path === 'lut') {
            // The shipped table against a 1024-step reference built from the
            // same equations, from the surface through a dense-haze altitude.
            const u = shell.material.uniforms;
            const shipped = new SkyViewLUT(u);
            const reference = new SkyViewLUT(u, undefined, 1024);
            for (const altitudeKm of [0.002, 30]) {
              for (const solarElevation of [-4, -1, 1, 5, 20, 60]) {
                camera.position.set(0, radius + altitudeKm, 0);
                setSun(sun, distance, solarElevation, 0);
                update([]);
                const eye = camera.position.clone().divideScalar(shell.shellRadius);
                const a = readLUT(shipped, eye);
                const r = readLUT(reference, eye);
                let error = 0;
                let total = 0;
                let zeros = 0;
                for (let i = 0; i < a.length; i += 4) {
                  for (let c = 0; c < 3; c++) {
                    error += Math.abs(a[i + c] - r[i + c]);
                    total += r[i + c];
                    if (a[i + c] === 0 && r[i + c] > 0) zeros++;
                  }
                }
                references.push({ body, altitudeKm, solarElevation, relativeError: error / total, zeros });
              }
            }
            shipped.dispose();
            reference.dispose();
          }

          if (capture) {
            // Visual sweep: Sun elevation and view azimuth relative to the Sun.
            for (const solarElevation of [-6, -3, 0, 3, 10, 30]) {
              camera.position.set(0, radius + 0.002, 0);
              setSun(sun, distance, solarElevation, 0);
              update([]);
              for (const viewAzimuth of [0, 45, 90, 180]) {
                lookAt(viewAzimuth, 4);
                show(camera);
                panels.push({ name: `sweep/${body}-${path}-sun${solarElevation}-az${viewAzimuth}`, png: renderer.domElement.toDataURL() });
              }
            }
            // Orbit: a side-lit disk, so the terminator crosses the limb.
            setSun(sun, distance, 0, 0);
            camera.position.set(0, 0, -1.6 * radius);
            update([]);
            const fov = camera.fov;
            camera.fov = 80;
            camera.updateProjectionMatrix();
            camera.lookAt(origin);
            show(camera);
            panels.push({ name: `sweep/${body}-${path}-orbit-terminator`, png: renderer.domElement.toDataURL() });
            camera.fov = fov;
            camera.updateProjectionMatrix();
            camera.position.set(0, 0, 0);
          }

          // Aim at the same tangent altitude just inside and outside the shell.
          const limb = [-0.25, 0.25].map(offsetKm => {
            camera.position.y = shell.shellRadius + offsetKm;
            update([]);
            const tangentRadius = (radius + shell.shellRadius) / 2;
            const tangentElevation = -Math.acos(tangentRadius / camera.position.y) * 180 / Math.PI;
            lookAt(180, tangentElevation);
            return sample();
          });
          samples.push({ body, path, limb });
          scene.remove(shell);
          shell.dispose();
        }
      }
      // Displayed gradients at viewer resolution (#395 review). Measured on a
      // float target in 8-bit sRGB display levels, above the horizon only:
      // (the float target is scene-linear; the CPU twin of the response is applied here)
      // upstream steps and kinks must stay below display quantization, Titan's
      // lit sky must keep every channel, the canvas must add only rounding and
      // dither, whose 8x8 averages must follow the unquantized sky (no contours),
      // and a 1 m camera move must not shift the sky by a visible level.
      const gradients = [];
      const W = 960;
      const H = 540;
      renderer.setSize(W, H);
      const display = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
      const linear = new Float32Array(W * H * 4);
      const moved = new Float32Array(W * H * 4);
      const canvas = new Uint8Array(W * H * 4);
      const level = x => {
        const v = Math.min(1, Math.max(0, x));
        return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
      };
      const percentile = (values, p) => values.length
        ? values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(p * values.length))] : 0;
      const gl = renderer.getContext();
      // Body, radius, AU, FOV, Sun elevation, view azimuth from Sun, view elevation.
      // Mars at FOV 120 is the low-Sun repro from #395.
      for (const [body, radius, distanceAU, fov, solarElevation, viewAzimuth, viewElevation] of [
        ['Titan', 2574.73, 9.58, 60, 2, 0, 8], ['Titan', 2574.73, 9.58, 60, 2, 90, 8],
        ['Titan', 2574.73, 9.58, 60, -2, 0, 8], ['Mars', 3396.19, 1.52, 120, 2, 20, 10],
        ['Mars', 3396.19, 1.52, 120, -2, 0, 10], ['Earth', 6378.1, 1, 60, 2, 0, 8],
      ]) {
        const shell = new AtmosphereMesh(radius, getAtmospherePreset(body), renderer);
        shell.scale.setScalar(shell.shellRadius);
        shell.updateMatrixWorld(true);
        scene.add(shell);
        const distance = distanceAU * SOLAR_REFERENCE_DISTANCE_KM;
        const sun = setSun(new THREE.Vector3(), distance, solarElevation, 0);
        const view = new THREE.PerspectiveCamera(fov, W / H, 0.0001, 1e7);
        const render = (position, pixels) => {
          view.position.copy(position);
          const az = rad(viewAzimuth);
          const el = rad(viewElevation);
          view.lookAt(new THREE.Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).add(position));
          view.updateMatrixWorld();
          shell.update(view.position, sun, [], origin, sunRadius, shell.shellRadius);
          renderer.setRenderTarget(display);
          renderer.render(scene, view);
          renderer.readRenderTargetPixels(display, 0, 0, W, H, pixels);
        };
        const eye = new THREE.Vector3(0, radius + 0.002, 0);
        render(eye, linear);
        show(view);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        if (capture) {
          panels.push({ name: `gradient/${body}-sun${solarElevation}-az${viewAzimuth}`, png: renderer.domElement.toDataURL() });
        }
        render(eye.clone().add(new THREE.Vector3(0.001, 0.001, 0)), moved);

        // Keep pixels at least 1 degree above the analytic horizon.
        const sky = new Uint8Array(W * H);
        const ray = new THREE.Vector3();
        const horizon = -Math.acos(radius / eye.length());
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            ray.set((x + 0.5) / W * 2 - 1, (y + 0.5) / H * 2 - 1, 0.5).unproject(view).sub(view.position).normalize();
            sky[y * W + x] = Math.asin(ray.y) > horizon + rad(1) ? 1 : 0;
          }
        }
        const shown = pixels => {
          const result = new Float32Array(pixels.length);
          for (let i = 0; i < pixels.length; i += 4) {
            const rgb = displayResponse([pixels[i], pixels[i + 1], pixels[i + 2]]);
            for (let c = 0; c < 3; c++) result[i + c] = level(rgb[c]);
          }
          return result;
        };
        const levels = shown(linear), movedLevels = shown(moved);
        const tiles = [];
        for (let y = 0; y + 8 <= H; y += 8) for (let x = 0; x + 8 <= W; x += 8) for (let c = 0; c < 3; c++) {
          let sum = 0, inside = true;
          for (let j = 0; j < 64 && inside; j++) {
            const p = (y + (j >> 3)) * W + x + (j & 7);
            inside = Boolean(sky[p]);
            sum += canvas[4 * p + c] - levels[4 * p + c];
          }
          if (inside) tiles.push(Math.abs(sum / 64));
        }
        const jumps = [];
        const kinks = [];
        let dark = 0;
        let rounding = 0;
        let motion = 0;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const p = y * W + x;
            if (!sky[p]) continue;
            for (let c = 0; c < 3; c++) {
              const i = 4 * p + c;
              if (linear[i] <= 0) dark++;
              rounding = Math.max(rounding, Math.abs(canvas[i] - Math.round(levels[i])));
              motion = Math.max(motion, Math.abs(movedLevels[i] - levels[i]));
            }
            for (const step of [1, W]) {
              if (p + 2 * step >= W * H || x + 2 > W - 1 || !sky[p + step] || !sky[p + 2 * step]) continue;
              let jump = 0;
              let kink = 0;
              for (let c = 0; c < 3; c++) {
                const [a, b, d] = [levels[4 * p + c], levels[4 * (p + step) + c], levels[4 * (p + 2 * step) + c]];
                jump = Math.max(jump, Math.abs(b - a));
                kink = Math.max(kink, Math.abs(d - 2 * b + a));
              }
              jumps.push(jump);
              kinks.push(kink);
            }
          }
        }
        gradients.push({ body, solarElevation, viewAzimuth, fov,
          jump: percentile(jumps, 0.999), kink: percentile(kinks, 0.999), contour: percentile(tiles, 0.99), dark, rounding, motion });
        scene.remove(shell);
        shell.dispose();
      }
      display.dispose();
      return { gpu, samples, references, gradients, panels };
    } finally {
      renderer.setRenderTarget(null);
      target.dispose();
      renderer.dispose();
    }
  }, Boolean(captureDir));

  if (captureDir) {
    await mkdir(join(captureDir, 'sweep'), { recursive: true });
    await mkdir(join(captureDir, 'gradient'), { recursive: true });
    await Promise.all([
      writeFile(join(captureDir, 'samples.json'), JSON.stringify({ gpu, samples, references, gradients }, null, 2) + '\n'),
      ...panels.map(({ name, png }) => writeFile(join(captureDir, `${name}.png`), Buffer.from(png.split(',')[1], 'base64'))),
    ]);
  }
  assert.deepEqual(errors, [], 'WebGL errors');
  const unexpected = samples.filter(({ umbra }) => umbra?.some(channel => Math.abs(channel) > 1e-6));
  assert.deepEqual(unexpected.map(({ body, path, event, umbra }) => ({ body, path, event, umbra })), [],
    'Antisolar light survives full umbra');
  for (const sample of samples) {
    const rays = sample.sky ?? sample.limb;
    assert.ok(rays.flat().every(Number.isFinite), `Non-finite sky or limb: ${JSON.stringify(sample)}`);
    // Very dim rays can round to zero in the half-float LUT. Check the lit
    // sunrise direction and the sunlit outer limb as positive controls.
    const litRay = sample.event === 'sunrise' ? sample.sky[0] : sample.limb?.[1];
    if (litRay) {
      assert.ok(Math.max(...litRay) > 1e-6, `Sunlit scattering is missing: ${JSON.stringify(sample)}`);
    }
    // Absolute outer-system radiance once fell in the half-float subnormal
    // range: posterized bands, zero blue, and black cross-Sun skies (#395).
    if (sample.body === 'Titan' && sample.path === 'lut' && sample.sky) {
      assert.ok(sample.sky.flat().every(channel => channel > 1e-4), `Quantized Titan sky: ${JSON.stringify(sample)}`);
    }
    if (sample.body === 'Earth' && sample.event === 'sunrise') {
      assert.ok(Math.max(...sample.sky[2]) > 1e-3, `Broad antisolar twilight is missing: ${JSON.stringify(sample)}`);
    }
  }
  for (const reference of references) {
    assert.ok(reference.relativeError < 0.03 && reference.zeros === 0,
      `Sky-view LUT departs from its high-sample reference: ${JSON.stringify(reference)}`);
  }
  for (const gradient of gradients) {
    // Real twilight gradients can be steep at FOV 120; a quantized table or
    // a horizon smear jumps by tens of levels. Display rounding is separate.
    assert.ok(gradient.jump < 3 && gradient.kink < 2 && gradient.rounding <= 1 && gradient.motion < 1 && gradient.contour < 0.2,
      `Displayed sky gradient is not smooth: ${JSON.stringify(gradient)}`);
    if (gradient.body === 'Titan' && gradient.solarElevation > 0) {
      assert.equal(gradient.dark, 0, `Dark Titan sky pixels: ${JSON.stringify(gradient)}`);
    }
  }
  console.table(gradients);
  const worst = Math.max(...references.map(({ relativeError }) => relativeError));
  console.log(`${gpu}\nEarth, Mars, and Titan twilight and limb probes pass for both atmosphere paths.`);
  console.log(`Sky-view LUT within ${(100 * worst).toFixed(2)}% of its 1024-step reference.`);
} finally {
  await browser.close();
}
