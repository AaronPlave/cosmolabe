/** Loaded acquisitions, live archive metadata, and runtime source cleanup in the normal viewer. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5218/';
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const noGeometryProduct = 'co-iss-n1568127660';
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
  await page.getByText('Acquisition actions', { exact: true }).click();
  await page.getByRole('button', { name: 'Pin footprint', exact: true }).click();
  await page.getByRole('button', { name: 'Release footprint', exact: true }).click();
  await page.getByRole('button', { name: 'Seek clock', exact: true }).click();
  assert.ok(await page.evaluate(() =>
    Math.abs(window.cosmo.getTime() - window.renderer.getContext().universe.spiceInstance.str2et('2004-07-03T11:22:33.392Z')) < 0.001));
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().filter(r => r.productId?.startsWith('co-iss-')).length), 299);
  const overview = page.locator('[data-ev-kind="observation"][aria-label="co-iss-n1467546410"]');
  await overview.hover();
  await page.locator('.event-callout').getByText('co-iss-n1467546410', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.cosmo.getTracked()), before[1]);

  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await page.getByRole('button', { name: 'Archive search', exact: true }).click();
    await page.getByLabel('Target', { exact: true }).selectOption('Iapetus');
    const find = () => page.getByRole('button', { name: 'Find observations', exact: true }).click();
    const results = page.getByRole('list', { name: 'Archive results' });
    const details = page.getByRole('region', { name: 'Archive observation details' });
    const product = page.getByLabel('Product ID', { exact: true });
    await product.fill('co-iss-n0000000000');
    await find();
    await page.getByText('The archive returned no observations.', { exact: true }).waitFor();

    await product.fill(noGeometryProduct);
    await find();
    await results.getByRole('button', { name: new RegExp(noGeometryProduct) }).click({ timeout: 30_000 });
    await details.getByText('Metadata and preview · No live replay').waitFor();
    assert.equal(await details.getByRole('button', { name: 'Replay acquisition' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]), [
      await page.evaluate(() => window.renderer.getContext().universe.spiceInstance.str2et('2004-07-03T11:22:33.392Z')), before[1],
    ]);

    await product.fill('');
    await page.getByLabel('Instrument', { exact: true }).selectOption('Narrow Angle');
    await find();
    await results.getByRole('button').first().waitFor({ timeout: 45_000 });
    assert.ok(requests.some(({ url }) => {
      const query = new URL(url).searchParams;
      return url.includes('/data.json') && query.get('time1')?.startsWith('2004') && query.get('time2');
    }), 'Default search should use scene-derived coverage');
    if (process.env.CL_ARCHIVE_PROJECTION === '1') {
      const shown = [];
      const et = await page.evaluate(() => window.cosmo.getTime());
      const targets = process.env.CL_OPUS_TARGETS?.split(',') ?? ['Iapetus', 'Titan'];
      for (const target of targets) {
        await page.getByLabel('Target', { exact: true }).selectOption(target);
        await page.getByLabel('Instrument', { exact: true }).selectOption('Narrow Angle');
        await find();
        const rows = results.getByRole('button');
        await rows.first().waitFor({ timeout: 45_000 });
        const count = await rows.count();
        let id;
        for (let index = 0; index < count; index++) {
          const row = rows.nth(index);
          id = (await row.innerText()).match(/co-iss-[nw]\d+/)?.[0];
          await row.click();
          await details.getByText(id, { exact: true }).waitFor({ timeout: 30_000 });
          if (await details.getByRole('button', { name: 'Show on surface', exact: true }).count()) break;
          id = undefined;
        }
        assert.ok(id, `No registered images among ${count} discovered ${target} records`);
        assert.equal(await page.evaluate(() => window.cosmo.getTime()), et);
        if (!shown.length && process.env.CL_ARCHIVE_FAILURES === '1') {
          const products = /_CALIB\.IMG$/;
          const failLabel = route => route.request().headers().range
            ? route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } })
            : route.fallback();
          await page.route(products, failLabel);
          await results.getByRole('button', { name: new RegExp(id) }).click();
          await details.getByRole('button', { name: 'Show footprint', exact: true }).click();
          await details.getByText('In scene · Footprint pinned', { exact: true }).waitFor();
          const footprint = await page.evaluate(id => window.cosmo.listObservations()
            .find(r => r.productId === id && r.runtimeSource?.startsWith('archive:')), id);
          assert.equal(footprint.components[0].projectionId, null);
          assert.equal(JSON.parse(footprint.runtimeSource.slice('archive:'.length))[0], 'opus:cassini-iss');
          await page.unroute(products, failLabel);
          await results.getByRole('button', { name: new RegExp(id) }).click();
          await details.getByRole('button', { name: 'Show on surface', exact: true }).waitFor();
          const failPixels = route => route.request().headers().range
            ? route.fallback()
            : route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
          await page.route(products, failPixels);
          await details.getByRole('button', { name: 'Show on surface', exact: true }).click();
          await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
            p.productId === id && p.state === 'unavailable' && p.reason === 'image-failed'), id, { timeout: 20_000 });
          await details.getByText('In scene · Image failed', { exact: true }).waitFor();
          const upgraded = await page.evaluate(id => window.cosmo.listObservations()
            .filter(r => r.productId === id && r.runtimeSource?.startsWith('archive:')), id);
          assert.equal(upgraded.length, 1);
          assert.deepEqual(upgraded[0].ref, footprint.ref);
          assert.ok(upgraded[0].components[0].projectionId);
          assert.equal(await page.evaluate(ref => window.renderer.getObservationsVisualizer()
            .isPinned(ref.observation, ref.groupIndex), footprint.ref), true);
          await page.unroute(products, failPixels);
        }
        await details.getByRole('button', { name: /^(Show on surface|Retry image)$/ }).click();
        await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
          p.productId === id && p.state === 'ready' && p.timeDisplay === 'always'), id, { timeout: 40_000 });
        await details.getByRole('button', { name: 'Hide image', exact: true }).click();
        await details.getByText('In scene · Image hidden', { exact: true }).waitFor();
        await details.getByRole('button', { name: 'Show on surface', exact: true }).click();
        await details.getByRole('button', { name: 'Fly to footprint', exact: true }).click();
        await page.waitForFunction(target => window.cosmo.getTracked() === target, target, { timeout: 20_000 });
        assert.equal(await page.evaluate(() => window.cosmo.getTime()), et);
        if (shown.length === 0) {
          await details.getByText('In scene · Image drawn', { exact: true }).waitFor({ timeout: 30_000 });
          if (process.env.CL_OBSERVATION_CAPTURE) await page.screenshot({ path: process.env.CL_OBSERVATION_CAPTURE });
        }
        shown.push(id);
        console.log(`Discovered and projected ${id} on ${target} without changing the clock.`);
      }
      assert.equal(await page.evaluate(ids => window.cosmo.listObservationProjections().filter(p =>
        ids.includes(p.productId) && p.timeDisplay === 'always').length, shown), shown.length);
      await details.getByRole('button', { name: 'Replay acquisition', exact: true }).click();
      await page.waitForFunction(() => {
        const view = window.renderer.getInstrumentViewInfo();
        return view?.pointing === 'spice' && view.fresh;
      }, null, { timeout: 20_000 });
      assert.notEqual(await page.evaluate(() => window.cosmo.getTime()), et);
      console.log('Replay reached the acquisition with a current SPICE instrument attitude.');
    }
    await page.getByRole('button', { name: 'Loaded', exact: true }).click();
    await page.getByLabel('Search loaded observations').fill('co-iss-n1467546410');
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
    await page.evaluate(() => window.cosmo.gotoCoordinates('Moon', -89.7, 0, { rangeKm: 10 }));
    await page.waitForFunction(() => window.cosmo.getTracked() === 'Moon');
    await page.getByLabel('Region', { exact: true }).selectOption('view');
    const find = () => page.getByRole('button', { name: 'Find observations', exact: true }).click();
    let release;
    const gate = new Promise(resolve => release = resolve);
    const holdSearch = async route => {
      await gate;
      await route.abort().catch(error => {
        if (!error.message.includes('Route is already handled')) throw error;
      });
    };
    await page.route(odesearch, holdSearch);
    await find();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor({ state: 'hidden' });
    release();
    await page.unroute(odesearch, holdSearch);
    const results = page.getByRole('list', { name: 'Archive results' });
    await find();
    const row = results.getByRole('button').first();
    await row.waitFor({ timeout: 30_000 });
    assert.ok(requests.some(r => odesearch.test(r.url) && Number(new URL(r.url).searchParams.get('minlat')) < -88));
    const counts = await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked(), window.cosmo.listObservations().length]);
    await row.hover();
    await page.waitForFunction(() => window.renderer._archiveFootprintPreview?.visible === true);
    await row.click();
    await page.getByRole('button', { name: 'Show footprint', exact: true }).waitFor({ timeout: 30_000 });
    assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked(), window.cosmo.listObservations().length]), counts);
    await page.getByRole('button', { name: 'Show footprint', exact: true }).click();
    await page.getByText('In scene · Footprint pinned', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.cosmo.listObservations().filter(r => r.source === 'ODE' &&
      JSON.parse(r.runtimeSource.slice('archive:'.length))[0] === 'ode:lro-lroc-nac').length), 1);
    await page.getByLabel('Region', { exact: true }).selectOption('anywhere');
    await page.getByLabel('Archive time', { exact: true }).selectOption('custom');
    const form = page.getByRole('form', { name: 'Archive observation search' });
    await form.getByLabel('From (UTC)', { exact: true }).fill('2010-01-01T00:00');
    await form.getByLabel('To (UTC)', { exact: true }).fill('2010-01-02T00:00');
    await find();
    await row.waitFor({ timeout: 30_000 });
    assert.ok(requests.some(r => odesearch.test(r.url) && new URL(r.url).searchParams.has('minobtime')
      && !new URL(r.url).searchParams.has('minlat')));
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
