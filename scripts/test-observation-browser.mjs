/** Loaded acquisitions, live archive metadata, and runtime source cleanup in the normal viewer. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const archiveId = process.env.CL_OPUS_PRODUCT ?? 'co-iss-n1568126253';
const errors = [];
const requests = [];
page.on('request', request => requests.push({ url: request.url(), range: request.headers().range }));
page.on('pageerror', error => errors.push(error.message));
const ready = () => page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 120_000 });
const tool = () => page.getByRole('button', { name: 'Observations', exact: true }).first();
const recordList = () => page.getByRole('list', { name: 'Loaded observations' });

try {
  await page.goto(new URL('?catalog=test-catalogs/cassini-observations', base).href);
  await ready();
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await tool().click();
  await page.getByLabel('Filter target').selectOption('Iapetus');
  await page.getByLabel('Search loaded observations').fill('co-iss-n1467546410');
  const before = await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]);
  await recordList().getByRole('button', { name: /co-iss-n1467546410/ }).click();
  assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]), before);
  await page.getByRole('button', { name: 'Pin footprint', exact: true }).click();
  await page.getByRole('button', { name: 'Release footprint', exact: true }).click();
  await page.getByRole('button', { name: 'Seek', exact: true }).click();
  assert.ok(await page.evaluate(() =>
    Math.abs(window.cosmo.getTime() - window.renderer.getContext().universe.spiceInstance.str2et('2004-07-03T11:22:33.392Z')) < 0.001));
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().filter(r => r.productId?.startsWith('co-iss-')).length), 299);
  const overview = page.locator('[data-ev-kind="observation"][aria-label="co-iss-n1467546410"]');
  await overview.hover();
  await page.locator('.event-callout').getByText('co-iss-n1467546410', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.cosmo.getTracked()), before[1]);

  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await page.getByRole('button', { name: 'Archive search', exact: true }).click();
    await page.getByRole('button', { name: 'Search archive', exact: true }).click();
    await page.getByText(/433 archive results/).waitFor();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText(/433 archive results/).waitFor();
    assert.ok(requests.some(request => new URL(request.url).searchParams.get('startobs') === '25'));
    assert.equal(requests.filter(request => /_CALIB\.IMG|07252_07257ra\.bc/.test(request.url)).length, 0);
    const productInput = page.getByLabel('Product ID', { exact: true });
    await productInput.fill('co-iss-n0000000000');
    await page.getByRole('button', { name: 'Search archive', exact: true }).click();
    await page.getByText('The archive returned no observations.', { exact: true }).waitFor();
    await productInput.fill(archiveId);
    await page.getByRole('button', { name: 'Search archive', exact: true }).click();
    await page.getByRole('list', { name: 'Archive results' }).getByRole('button', { name: new RegExp(archiveId) }).click({ timeout: 30_000 });
    await page.getByRole('link', { name: 'Calibrated science product (VICAR)' }).waitFor();
    await page.getByAltText(archiveId, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Load observation', exact: true }).click();
    await page.getByRole('region', { name: 'Selected observation' }).getByText(archiveId, { exact: true }).waitFor();
    assert.equal(await page.evaluate(id => window.cosmo.listObservations().filter(r => r.productId === id).length, archiveId), 1);
    assert.equal(requests.filter(request => request.url.endsWith('_CALIB.IMG') && !request.range).length, 0);
    if (process.env.CL_ARCHIVE_PROJECTION === '1') {
      const et = await page.evaluate(() => window.cosmo.getTime());
      if (process.env.CL_ARCHIVE_FAILURES === '1') {
        const products = /_CALIB\.IMG$/;
        const failPixels = route => route.request().headers().range
          ? route.fallback()
          : route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
        await page.route(products, failPixels);
        await page.getByRole('button', { name: 'Project image', exact: true }).click();
        await page.getByRole('button', { name: 'Pin image', exact: true }).click();
        await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
          p.productId === id && p.state === 'unavailable' && p.reason === 'image-failed'), archiveId, { timeout: 20_000 });
        await page.getByRole('button', { name: 'Remove image', exact: true }).click();
        await page.unroute(products, failPixels);
      }
      await page.getByRole('button', { name: 'Project image', exact: true }).click();
      await page.getByRole('button', { name: 'Pin image', exact: true }).click();
      await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
        p.productId === id && p.state === 'ready'), archiveId, { timeout: 40_000 });
      await page.getByRole('button', { name: 'Fly to footprint', exact: true }).click();
      await page.waitForFunction(() => window.cosmo.getTracked() === 'Iapetus', null, { timeout: 20_000 });
      assert.equal(await page.evaluate(() => window.cosmo.getTime()), et);
      const actual = await page.evaluate(id => {
        const r = window.renderer;
        const p = window.cosmo.listObservationProjections().find(p => p.productId === id);
        const pose = r.observationProjections.residency.get(p.id).projection.pose;
        const mesh = r.getBodyMesh('Iapetus');
        const position = mesh.position.clone().set(...pose.positionKm);
        const q = mesh.quaternion.clone().set(pose.cameraToTarget[1], pose.cameraToTarget[2], pose.cameraToTarget[3], pose.cameraToTarget[0]);
        const target = mesh.position.clone().set(0, 0, 1).applyQuaternion(q)
          .multiplyScalar(Math.hypot(...pose.positionKm)).add(position);
        const up = mesh.position.clone().set(0, -1, 0).applyQuaternion(q);
        if (!window.cosmo.setFrame('body-fixed', 'Iapetus')) throw new Error('Cannot frame Iapetus at the current viewer epoch');
        window.cosmo.setFov(1);
        window.cosmo.setCamera(position.toArray(), target.toArray(), up.toArray());
        return p;
      }, archiveId);
      assert.equal(await page.evaluate(() => window.cosmo.getTime()), et);
      assert.equal(actual.poseSource, 'explicit');
      assert.equal(actual.frame, 'IAU_IAPETUS');
      assert.equal(actual.correction, 'LT+S');
      const geometry = await page.evaluate(id => window.cosmo.listObservations().find(row => row.productId === id), archiveId);
      assert.equal(geometry.components[0].coverage, 'footprint');
      if (archiveId === 'co-iss-n1568126253') {
        assert.equal(geometry.resolutionKm, 0.0181);
        await page.getByText('Exposure epoch 2007-09-10 14:02:32.152 UTC', { exact: true }).waitFor();
      }
      assert.ok(requests.some(request => request.url.endsWith('_CALIB.IMG') && !request.range));
      assert.ok(requests.some(request => request.url.endsWith('07252_07257ra.bc')));
      assert.ok(geometry.illumination?.emissionDeg >= 0);
      console.log(`Iapetus boresight emission: ${geometry.illumination.emissionDeg.toFixed(1)}°`);
      if (archiveId === 'co-iss-n1568127165') {
        const placement = await page.evaluate(async id => {
          const record = window.cosmo.listObservations().find(row => row.productId === id);
          const footprint = window.renderer.getObservation(record.ref.observation).coverage.polygonLonLat[0];
          const east = footprint.map(([lon]) => (lon + 360) % 360);
          const lat = footprint.map(([, lat]) => lat);
          const cols = ['planetocentriclatitude1', 'planetocentriclatitude2', 'IAUeastlongitude1', 'IAUeastlongitude2']
            .map(field => `SURFACEGEOiapetus_${field}`).join(',');
          const params = new URLSearchParams({ opusid: id, cols });
          const { page: metadata } = await (await fetch(`https://opus.pds-rings.seti.org/opus/api/data.json?${params}`)).json();
          return { footprint: [Math.min(...lat), Math.max(...lat), Math.min(...east), Math.max(...east)],
            archive: metadata[0].map(Number) };
        }, archiveId);
        const maximumDifference = Math.max(...placement.footprint.map((coordinate, i) => Math.abs(coordinate - placement.archive[i])));
        assert.ok(maximumDifference < 0.2, JSON.stringify(placement));
        console.log(`Calculated coverage bounds differ from OPUS by at most ${maximumDifference.toFixed(3)}°`);
      }
      await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
        p.productId === id && p.display === 'drawn'), archiveId, { timeout: 30_000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (process.env.CL_OBSERVATION_CAPTURE) {
        const canvas = page.locator('canvas').first();
        await canvas.screenshot({ path: process.env.CL_OBSERVATION_CAPTURE });
        await page.evaluate(id => {
          const p = window.cosmo.listObservationProjections().find(p => p.productId === id);
          window.cosmo.setObservationProjection(p.id, { visible: false });
        }, archiveId);
        await canvas.screenshot({ path: process.env.CL_OBSERVATION_CAPTURE.replace(/\.png$/, '-off.png') });
      }
      console.log('Live calibrated VICAR downloaded and drawn using acquisition-time reconstructed CK/SPK.');
    }
    await page.getByRole('button', { name: 'Remove from scene', exact: true }).click();
    assert.equal(await page.evaluate(id => window.cosmo.listObservations().filter(r => r.productId === id).length, archiveId), 0);
  }

  await page.setViewportSize({ width: 480, height: 840 });
  await page.getByTitle('Expand the observation timeline').click();
  await page.getByRole('button', { name: 'Choose observation', exact: true }).click();
  await page.getByLabel('Search loaded observations').last().fill('co-iss-n1467546410');
  await recordList().last().getByRole('button', { name: /co-iss-n1467546410/ }).click();
  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.goto(new URL('?catalog=test-catalogs/lro-moon', base).href);
    await ready();
    await page.evaluate(() => window.cosmo.setPlaying(false));
    await tool().click();
    await page.getByRole('button', { name: 'Archive search', exact: true }).click();
    const odesearch = /oderest\.rsl\.wustl\.edu\/live2\/\?.*query=product/;
    let release;
    const gate = new Promise(resolve => release = resolve);
    const holdSearch = async route => {
      await gate;
      await route.abort().catch(error => {
        if (!error.message.includes('Route is already handled')) throw error;
      });
    };
    await page.route(odesearch, holdSearch);
    await page.getByRole('button', { name: 'Search archive', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor({ state: 'hidden' });
    release();
    await page.unroute(odesearch, holdSearch);
    await page.getByRole('button', { name: 'Search archive', exact: true }).click();
    const lunarProduct = page.getByRole('list', { name: 'Archive results' }).getByRole('button', { name: /nac\.m101350392lc/ }).first();
    await lunarProduct.click({ timeout: 30_000 });
    await page.getByAltText('nac.m101350392lc', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Load observation', exact: true }).click();
    const selected = page.getByRole('region', { name: 'Selected observation' });
    await selected.getByText('Supplied footprint on the reference surface', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.cosmo.listObservations().find(r => r.productId === 'nac.m101350392lc')?.source), 'ODE');
    await selected.getByRole('button', { name: 'Remove from scene', exact: true }).click();
    console.log('Live ODE lunar south-pole search, browse and footprint load passed.');
  }

  const hostLifecycle = await page.evaluate(() => {
    const c = window.cosmo, r = window.renderer, et = c.getTime();
    const body = r.getBodyMesh('Moon') ? 'Moon' : 'Iapetus';
    const record = {
      name: 'host-planning-window', target: body, archive: 'Host test',
      coverage: { kind: 'footprint', polygonLonLat: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
        holesLonLat: [[[[-0.1, -0.1], [0.1, -0.1], [0.1, 0.1], [-0.1, 0.1]]]] },
      groups: [{ startEt: et, endEt: et + 60, obsRate: 0 }],
    };
    r.replaceObservationSource('host:test', [record]);
    const first = c.listObservations().find(row => row.runtimeSource === 'host:test');
    const selected = c.selectObservation(first.ref);
    r.replaceObservationSource('host:test', [{ ...record, name: 'host-replacement' }]);
    const cleared = c.getSelected() === null && !c.selectObservation(first.ref);
    r.replaceObservationSource('host:test', []);
    return { selected, cleared, remaining: c.listObservations().some(row => row.runtimeSource === 'host:test') };
  });
  assert.deepEqual(hostLifecycle, { selected: true, cleared: true, remaining: false });
  assert.deepEqual(errors, []);
  console.log('Observation browsing, explicit seek, footprint pinning and compact timeline chooser passed.');
} finally {
  await browser.close();
}
