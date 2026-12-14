/** Capture live OPUS close-flyby drapes from the same camera pose.
 * CL_VIEWER_URL points at Vite. CL_CASSINI_KERNEL_DIR can supply the published
 * cassini-v2 directory for an origin without hosted kernel CORS.
 * Use --baseline to restore main's geometry and detector for the NAC comparisons.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const viewer = new URL(process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5173/');
const archive = 'https://data.aaronplave.com/streamed-kernels/cassini-mission/cassini-v2/';
const output = process.env.CL_CAPTURE_DIR ?? '/tmp/cassini-iss-registration';
const baseline = process.argv.includes('--baseline');
const pairs = [
  ['Iapetus', 'n1568126415', 'n1568126318'],
  ['Iapetus', 'n1568127025', 'n1568126885'],
  ['Iapetus', 'n1568126188'],
  ['Enceladus', 'n1637463028', 'n1637462964'],
  ['Rhea', 'n1646247309', 'n1646247422'],
  ...baseline ? [] : [['Rhea', 'n1673415704', 'w1673415704'], ['Rhea', 'n1673415674'], ['Iapetus', 'w1568126041']],
];

await mkdir(output, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
try {
  const page = await browser.newPage({ viewport: { width: 1140, height: 960 } });
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  const kernelDir = process.env.CL_CASSINI_KERNEL_DIR;
  if (kernelDir) await page.route(archive + '**', route => {
    const path = route.request().url().slice(archive.length);
    return route.fulfill({ path: join(kernelDir, path), headers: {
      'access-control-allow-origin': '*', 'content-type': path.endsWith('.json') ? 'application/json' : 'application/gzip',
    } });
  });
  await page.route('**/test-catalogs/cassini-mission.json', async route => {
    const response = await route.fetch();
    const catalog = await response.json();
    catalog.kernelStreaming.manifest = archive + 'coverage.json';
    if (baseline) {
      const radii = { Iapetus: [718, 718, 718], Enceladus: [256.3, 247.3, 244.6], Rhea: [764, 764, 764] };
      for (const system of catalog.items) for (const body of system.items ?? []) {
        if (!radii[body.name]) continue;
        body.geometry.radii = radii[body.name];
        delete body.geometry.displacementMap;
        delete body.geometry.displacementBias;
        delete body.geometry.displacementScale;
      }
    }
    await route.fulfill({ response, json: catalog });
  });
  const url = new URL(viewer);
  url.search = 'catalog=test-catalogs/cassini-mission&test=1';
  await page.goto(url);
  await page.waitForFunction(() => window.cosmo?.getScene()?.ready && window.__cosmolabe?.assetsReady, null, { timeout: 150_000 });
  const initialClock = await page.evaluate(() => {
    window.cosmo.setPlaying(false);
    return window.cosmo.getTime();
  });

  await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
  await page.getByRole('button', { name: 'Discover', exact: true }).click();
  const rows = page.getByRole('list', { name: 'Archive results' });
  const details = page.getByRole('region', { name: 'Archive observation details' });

  for (const [target, first, ...others] of pairs) for (const suffix of [first, ...others]) {
    const id = 'co-iss-' + suffix;
    const edit = page.getByRole('button', { name: 'Edit search', exact: true });
    if (await edit.isVisible()) await edit.click();
    await page.getByLabel('Target', { exact: true }).selectOption(target);
    await page.getByLabel('Product ID', { exact: true }).fill(id);
    await page.getByRole('button', { name: 'Find observations', exact: true }).click();
    await rows.getByRole('button', { name: new RegExp(id) }).click({ timeout: 60_000 });
    await details.getByRole('button', { name: 'Show on surface', exact: true }).click({ timeout: 60_000 });
    const reference = 'co-iss-' + first;
    const receipt = await page.evaluate(async ({ id, reference, baseline }) => {
      const { renderer, cosmo } = window;
      const layer = renderer.observationProjections;
      const status = () => cosmo.listObservationProjections().find(item => item.productId === id);
      const active = status().id;
      for (const item of cosmo.listObservationProjections()) {
        if (item.id !== active) cosmo.setObservationProjection(item.id, { visible: false });
      }

      const projection = layer.residency.get(active).projection;
      window.registrationViews ??= new Map();
      window.registrationViews.set(id, projection);
      const view = window.registrationViews.get(reference);
      if (baseline) {
        renderer.projectObservationImage({
          observation: projection.observation, recordId: projection.recordId, display: null,
          camera: { ...projection.camera, radialK1: undefined, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012] },
        });
      }
      const body = renderer.getBodyMesh(view.pose.target);
      const Vector = renderer.camera.position.constructor;
      const rotation = body.bodyToWorldQuaternion(body.mesh.quaternion.clone());
      const matrix = view.cameraToTargetMatrix;
      const axis = i => new Vector(matrix[i], matrix[i + 3], matrix[i + 6]).applyQuaternion(rotation);
      const position = new Vector(...view.pose.positionKm).applyQuaternion(rotation).multiplyScalar(renderer.scaleFactor);
      renderer.cameraController.establishView({
        position, target: position.clone().addScaledVector(axis(2), position.length()), up: axis(1).negate(),
      }, { origin: body });
      renderer.camera.fov = 1.58 * 2 * Math.atan(view.camera.heightPx / (2 * view.camera.focalLengthPx[1])) * 180 / Math.PI;
      renderer.camera.updateProjectionMatrix();

      const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
      for (let i = 0; i < 150 && status()?.display !== 'drawn'; i++) await new Promise(resolve => setTimeout(resolve, 100));
      await nextFrame();
      const drawn = status();
      const surface = window.__cosmolabe.capture();
      cosmo.setObservationProjection(active, { visible: false });
      await nextFrame();
      await nextFrame();
      return { drawn, surface, bare: window.__cosmolabe.capture(), clock: cosmo.getTime(), camera: projection.camera };
    }, { id, reference, baseline });
    assert.equal(receipt.clock, initialClock, id);
    assert.equal(receipt.drawn?.display, 'drawn', id);
    assert.equal(receipt.drawn.occlusion, 'depth-map', id);
    for (const image of ['surface', 'bare']) {
      await writeFile(join(output, `${id}-${baseline ? 'old' : 'new'}-${image}.png`),
        Buffer.from(receipt[image].split(',')[1], 'base64'));
    }
    console.log(id, receipt.drawn.frame, receipt.camera.calibration.source);
  }
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
