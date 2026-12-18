#!/usr/bin/env node
/** Reference-surface observation depth in the production WebGL renderer. */
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const { outputFiles } = await build({
  stdin: { contents: `
    export { Universe } from './packages/core/dist/Universe.js';
    export { UniverseRenderer } from './packages/three/dist/UniverseRenderer.js';
  `, resolveDir: process.cwd(), loader: 'js' },
  bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['@mapbox/vector-tile', 'pbf', 'pmtiles'],
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('http://observation.test/**', route => new URL(route.request().url()).pathname === '/bundle.js'
    ? route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0}canvas{width:512px;height:512px}</style><canvas></canvas>' }));
  await page.goto('http://observation.test/');
  const results = await page.evaluate(async () => {
    const { Universe, UniverseRenderer } = await import('/bundle.js');
    const radius = 1737.4;
    const scale = 1e-6;
    const run = (radii, angle, altitude, filled) => {
      const u = new Universe();
      const ring = [[-angle, -angle], [angle, -angle], [angle, angle], [-angle, angle]];
      u.loadCatalog({ name: 'observation placement', items: [
        { name: 'Ground', class: 'moon', radii, geometry: { type: 'Globe', radius },
          rotationModel: { type: 'Fixed', inertialFrame: 'ECLIPJ2000', quaternion: [1, 0, 0, 0] },
          trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
        { name: 'Survey', class: 'observation', center: 'Ground', geometry: {
          type: 'Observations', coverage: { kind: 'footprint', polygonLonLat: [ring] },
          fillInObservations: filled, footprintColor: [1, 0, 0], footprintOpacity: 1,
          groups: [{ startTime: 2451544.99, endTime: 2451545.01, obsRate: 0 }],
        } },
      ] });
      const viewer = new UniverseRenderer(document.querySelector('canvas'), u, {
        scaleFactor: scale, minBodyPixels: 0, showStars: false, showLabels: false, showTrajectories: false,
      });
      try {
        viewer.timeController.pause();
        viewer.timeController.setTime(0);
        viewer.cameraController.controls.enableDamping = false;
        const c = viewer.camera;
        c.fov = 45;
        c.up.set(0, 0, 1);
        c.updateProjectionMatrix();
        const gl = viewer.renderer.getContext();
        const data = new Uint8Array(512 * 512 * 4);
        const measure = side => {
          c.position.set(side * (radius + altitude) * scale, 0, 0);
          viewer.cameraController.controls.target.set(0, 0, 0);
          c.lookAt(0, 0, 0);
          c.updateMatrixWorld(true);
          viewer.renderFrame();
          gl.readPixels(0, 0, 512, 512, gl.RGBA, gl.UNSIGNED_BYTE, data);
          let red = 0;
          for (let i = 0; i < data.length; i += 4) if (data[i] > 120 && data[i + 1] < 60 && data[i + 2] < 60) red++;
          return red;
        };
        return { closeFacing: measure(1), opposite: measure(-1) };
      } finally {
        viewer.dispose();
      }
    };
    return {
      closeSphere: run([radius, radius, radius], 0.01, 1, true),
      broadEllipsoid: run([radius, 1700, 1610], 40, 6000, true),
      broadOutline: run([radius, 1700, 1610], 40, 6000, false),
    };
  });
  console.log('Observation placement:', results);
  assert.deepEqual(errors, []);
  assert.ok(results.closeSphere.closeFacing > 20_000, 'a small footprint must remain in a close surface view');
  assert.ok(results.broadEllipsoid.closeFacing > 9_000, 'curvature must not hide the orbital fill');
  assert.ok(results.broadOutline.closeFacing > 300, 'outline-only coverage must remain visible');
  for (const result of Object.values(results)) assert.equal(result.opposite, 0, 'the body must hide far-side coverage');
} finally {
  await browser.close();
}
