/** Loaded acquisitions, live archive metadata, and runtime source cleanup in the normal viewer. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
import { navigateTrack, openRecordChooser } from './lib/timeline-navigator.mjs';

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
const recordList = () => page.getByRole('list', { name: 'Observations in scene' });
const archiveRows = () => page.getByRole('list', { name: 'Archive results' }).locator(':scope > li > button');
const discover = () => page.getByRole('button', { name: 'Discover', exact: true });
const editSearch = async () => {
  const button = page.getByRole('button', { name: 'Edit search', exact: true });
  if (await button.isVisible()) await button.click();
};
const inScene = () => page.getByRole('button', { name: /^In scene \(/ });
const footprint = () => page.getByRole('checkbox', { name: 'Persistent footprint', exact: true });
const showFootprint = async () => {
  await page.getByRole('button', { name: 'Show footprint', exact: true }).click();
  await page.getByRole('button', { name: 'Release footprint', exact: true, pressed: true }).waitFor();
};
const pose = () => page.evaluate(() => {
  const { position, target, up, fov } = window.cosmo.getCamera();
  return [window.cosmo.getTime(), window.cosmo.getTracked(), ...[...position, ...target, ...up, fov].map(n => +n.toPrecision(12))];
});
const rowsInView = rows => rows.evaluateAll(items => {
  const item = items[0];
  let scroller = item?.parentElement;
  while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  const clip = scroller?.getBoundingClientRect();
  return items.filter(item => {
    const { top, bottom } = item.getBoundingClientRect();
    return clip && top >= clip.top && bottom <= clip.bottom;
  }).length;
});
async function checkPanelResize(rows) {
  await page.getByRole('button', { name: 'Float Observations', exact: true }).click();
  const grip = page.getByTitle('Resize', { exact: true });
  const resize = async delta => {
    await grip.evaluate(element => Promise.all(element.closest('[data-scene-occluder]')
      .getAnimations().map(animation => animation.finished)));
    const box = await grip.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + delta, { steps: 6 });
    await page.mouse.up();
  };
  await resize(190);
  const tall = await rowsInView(rows);
  await resize(-290);
  const short = await rowsInView(rows);
  await page.getByRole('button', { name: 'Return Observations to dock', exact: true }).click();
  assert.ok(tall > 3 && tall > short, `Resizing the panel should expose more rows (${tall} tall, ${short} short)`);
}


try {
  await page.goto(new URL('?catalog=test-catalogs/cassini-observations', base).href);
  await ready();
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await tool().click();
  await checkPanelResize(recordList().locator(':scope > li'));
  await page.getByRole('button', { name: /^Filter observations/ }).click();
  await page.getByLabel('Filter target').selectOption('Iapetus');
  await page.keyboard.press('Escape');
  await page.getByLabel('Search observations in scene').fill('co-iss-n1467546410');
  const before = await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]);
  await recordList().getByRole('button', { name: /^co-iss-n1467546410 / }).click();
  assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]), before);
  await page.getByRole('button', { name: 'Product details and options', exact: true }).click();
  await footprint().check();
  await footprint().uncheck();
  await page.getByRole('button', { name: 'Seek clock', exact: true }).click();
  assert.ok(await page.evaluate(() =>
    Math.abs(window.cosmo.getTime() - window.renderer.getContext().universe.spiceInstance.str2et('2004-07-03T11:22:33.392Z')) < 0.001));
  assert.equal(await page.evaluate(() => window.cosmo.listObservations().filter(r => r.productId?.startsWith('co-iss-')).length), 299);
  await page.keyboard.press('Escape');
  const loaded = page.getByRole('region', { name: 'Selected observation' });
  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await recordList().locator('[data-thumbnail="ready"]').waitFor({ timeout: 20_000 });
    assert.ok(requests.filter(({ url }) => url.includes('/image/thumb/co-iss-')).length < 25,
      'The archive should only resolve thumbnails for visible loaded records');
    const loadedPose = await pose();
    await loaded.getByRole('button', { name: 'View photo' }).click();
    await page.getByRole('region', { name: 'Surface observation' }).getByRole('img', { name: 'co-iss-n1467546410' })
      .evaluate(img => img.decode());
    assert.deepEqual(await pose(), loadedPose);
    await page.getByRole('button', { name: 'Close co-iss-n1467546410', exact: true }).click();
  }
  const overview = page.locator('[data-ev-kind="observation"][aria-label="co-iss-n1467546410"]');
  await overview.hover();
  await page.locator('.event-callout').getByText('co-iss-n1467546410', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.cosmo.getTracked()), before[1]);

  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await discover().click();
    await page.getByLabel('Target', { exact: true }).selectOption('Iapetus');
    const find = () => page.getByRole('button', { name: 'Find observations', exact: true }).click();
    const results = archiveRows();
    const details = page.getByRole('region', { name: 'Archive observation details' });
    const product = page.getByLabel('Product ID', { exact: true });
    await product.fill('co-iss-n0000000000');
    await find();
    await page.getByText('The archive returned no observations.', { exact: true }).waitFor();

    await product.fill(noGeometryProduct);
    await find();
    await results.filter({ hasText: noGeometryProduct }).click({ timeout: 30_000 });
    await details.getByText('Projection unavailable', { exact: true }).waitFor();
    await page.getByText('Exact product search includes matches outside replay coverage.').waitFor();
    assert.equal(await details.getByRole('button', { name: 'Replay acquisition' }).isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked()]), [
      await page.evaluate(() => window.renderer.getContext().universe.spiceInstance.str2et('2004-07-03T11:22:33.392Z')), before[1],
    ]);

    await editSearch();
    await product.fill('');
    await page.getByLabel('Instrument', { exact: true }).selectOption('Narrow Angle');
    await find();
    await results.first().waitFor({ timeout: 45_000 });
    await checkPanelResize(results);
    await results.first().click();
    await details.locator('[data-archive-display]').waitFor();
    await checkPanelResize(results);
    assert.ok(requests.some(({ url }) => {
      const query = new URL(url).searchParams;
      return url.includes('/data.json') && query.get('time1')?.startsWith('2004') && query.get('time2');
    }), 'Default search should use scene-derived coverage');
    if (process.env.CL_ARCHIVE_PROJECTION === '1') {
      const shown = [];
      const et = await page.evaluate(() => window.cosmo.getTime());
      const targets = process.env.CL_OPUS_TARGETS?.split(',') ?? ['Iapetus', 'Titan'];
      for (const target of targets) {
        await editSearch();
        await page.getByLabel('Target', { exact: true }).selectOption(target);
        await page.getByLabel('Instrument', { exact: true }).selectOption('Narrow Angle');
        await find();
        const rows = results;
        await rows.first().waitFor({ timeout: 45_000 });
        const count = await rows.count();
        let id;
        for (let index = 0; index < count; index++) {
          const row = rows.nth(index);
          id = (await row.innerText()).match(/co-iss-[nw]\d+/)?.[0];
          await row.click();
          await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor({ state: 'hidden', timeout: 30_000 });
          await details.locator('[data-archive-display]').waitFor();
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
          await results.filter({ hasText: id }).click();
          await details.getByText('Footprint only', { exact: true }).waitFor();
          await showFootprint();
          const footprint = await page.evaluate(id => window.cosmo.listObservations()
            .find(r => r.productId === id && r.runtimeSource?.startsWith('archive:')), id);
          assert.equal(footprint.components[0].projectionId, null);
          assert.equal(JSON.parse(footprint.runtimeSource.slice('archive:'.length))[0], 'opus:cassini-iss');
          await page.unroute(products, failLabel);
          await results.filter({ hasText: id }).click();
          await details.getByRole('button', { name: 'Show on surface', exact: true }).waitFor();
          const failPixels = route => route.request().headers().range
            ? route.fallback()
            : route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
          await page.route(products, failPixels);
          await details.getByRole('button', { name: 'Show on surface', exact: true }).click();
          await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
            p.productId === id && p.state === 'unavailable' && p.reason === 'image-failed'), id, { timeout: 20_000 });
          await details.getByText('Image failed', { exact: true }).waitFor();
          const upgraded = await page.evaluate(id => window.cosmo.listObservations()
            .filter(r => r.productId === id && r.runtimeSource?.startsWith('archive:')), id);
          assert.equal(upgraded.length, 1);
          assert.deepEqual(upgraded[0].ref, footprint.ref);
          assert.ok(upgraded[0].components[0].projectionId);
          assert.equal(await page.evaluate(ref => window.renderer.getObservationsVisualizer()
            .isPinned(ref.observation, ref.groupIndex), footprint.ref), true);
          await page.unroute(products, failPixels);
        }
        const beforeShow = await pose();
        await details.getByRole('button', { name: /^(Show on surface|Retry image)$/ }).click();
        await page.waitForFunction(id => window.cosmo.listObservationProjections().some(p =>
          p.productId === id && p.state === 'ready' && p.timeDisplay === 'always'), id, { timeout: 40_000 });
        assert.deepEqual(await pose(), beforeShow);
        await details.getByRole('button', { name: 'Hide image', exact: true }).click();
        await details.getByText('Hidden', { exact: true }).waitFor();
        await details.getByRole('button', { name: 'Show on surface', exact: true }).click();
        await details.getByRole('button', { name: 'Go to location', exact: true }).click();
        await page.waitForFunction(target => window.cosmo.getTracked() === target, target, { timeout: 20_000 });
        assert.equal(await page.evaluate(() => window.cosmo.getTime()), et);
        if (shown.length === 0) {
          await details.getByText('Visible', { exact: true }).waitFor({ timeout: 30_000 });
          if (process.env.CL_OBSERVATION_CAPTURE) await page.screenshot({ path: process.env.CL_OBSERVATION_CAPTURE });
          await inScene().click();
          await page.getByLabel('Search observations in scene').fill(id);
          const sceneRow = recordList().locator('li').filter({ hasText: id }).filter({ has: page.getByRole('button', { name: 'Hide surface image', exact: true }) });
          await sceneRow.getByText('Visible', { exact: true }).waitFor();
          await sceneRow.getByRole('button', { name: 'Hide surface image', exact: true }).click();
          await recordList().getByRole('button', { name: 'Show image on surface', exact: true }).click();
          await sceneRow.getByText('Visible', { exact: true }).waitFor();
          await discover().click();
        }
        shown.push(id);
        console.log(`Discovered and projected ${id} on ${target} without changing the clock.`);
      }
      assert.equal(await page.evaluate(ids => window.cosmo.listObservationProjections().filter(p =>
        ids.includes(p.productId) && p.timeDisplay === 'always').length, shown), shown.length);
      const lastProduct = shown.at(-1);
      await inScene().click();
      await page.getByRole('button', { name: /^Filter observations/ }).click();
      await page.getByLabel('Filter target').selectOption('');
      await page.keyboard.press('Escape');
      await page.getByLabel('Search observations in scene').fill(lastProduct);
      await recordList().getByRole('button', { name: new RegExp(`^${lastProduct} `) }).first().click();
      await loaded.getByRole('button', { name: 'Product details and options' }).click();
      await page.getByRole('button', { name: 'Compare with reconstruction', exact: true }).click();
      await page.waitForFunction(id => window.cosmo.getInstrument()?.comparisonProductId === id, lastProduct);
      const comparedTime = await page.evaluate(() => window.cosmo.getTime());
      assert.notEqual(comparedTime, et);
      await discover().click();
      await details.getByRole('button', { name: 'Replay acquisition', exact: true }).click();
      await page.waitForFunction(() => {
        const view = window.renderer.getInstrumentViewInfo();
        return view?.pointing === 'spice' && view.fresh && !view.comparisonProductId;
      }, null, { timeout: 20_000 });
      assert.equal(await page.evaluate(() => window.cosmo.getTime()), comparedTime);
      console.log('Replay reached the acquisition with a current SPICE instrument attitude.');
    }
    await editSearch();
    await product.fill('');
    await page.getByLabel('Target', { exact: true }).selectOption('Saturn');
    await find();
    const saturnResult = results.first();
    await saturnResult.waitFor({ timeout: 45_000 });
    const saturnProduct = (await saturnResult.innerText()).match(/co-iss-[nw]\d+/)[0];
    await saturnResult.locator('[data-thumbnail="ready"]').waitFor({ timeout: 25_000 });
    await saturnResult.click();
    const saturnPose = await pose();
    await details.getByRole('button', { name: 'View photo' }).click();
    await page.getByRole('region', { name: 'Archive observation' }).getByRole('img', { name: saturnProduct })
      .evaluate(img => img.decode());
    assert.deepEqual(await pose(), saturnPose);
    await page.getByRole('button', { name: `Close ${saturnProduct}`, exact: true }).click();
    await details.getByRole('button', { name: 'Product details', exact: true }).click();
    await page.getByRole('dialog', { name: 'Product details' }).getByText(/Saturn clouds and rings/).waitFor();
    await page.keyboard.press('Escape');
    console.log(`Decoded a loaded Cassini photograph and archive-only Saturn photograph ${saturnProduct}.`);
    await inScene().click();
    await page.getByLabel('Search observations in scene').fill('co-iss-n1467546410');
  }

  await page.setViewportSize({ width: 480, height: 840 });
  // The transport's observations chip is gone (#344): navigateTrack expands the
  // timeline itself. Choosing an exposure selects it and seeks to its acquisition.
  await navigateTrack(page, 'exposure');
  const exposureMenu = await openRecordChooser(page);
  await exposureMenu.getByRole('searchbox').fill('co-iss-n1467546410');
  await exposureMenu.locator('.choice').filter({ hasText: /co-iss-n1467546410/ }).first().click();
  assert.ok(await page.evaluate(() => {
    const row = window.cosmo.listObservations().find(r => r.productId === 'co-iss-n1467546410');
    return Math.abs(window.cosmo.getTime() - (row.acquisitionEt ?? row.startEt)) < 0.001;
  }), 'Choosing an exposure seeks to its acquisition');
  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.goto(new URL('?catalog=test-catalogs/lro-moon', base).href);
    await ready();
    await page.evaluate(() => window.cosmo.setPlaying(false));
    await tool().click();
    await discover().click();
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
    const results = archiveRows();
    await find();
    const row = results.first();
    await row.waitFor({ timeout: 30_000 });
    await row.getByText('Footprint only', { exact: true }).waitFor();
    assert.ok(requests.some(r => odesearch.test(r.url) && Number(new URL(r.url).searchParams.get('minlat')) < -88));
    const counts = await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked(), window.cosmo.listObservations().length]);
    await row.hover();
    await page.waitForFunction(() => window.renderer._archiveFootprintPreview?.visible === true);
    await row.click();
    await page.getByRole('button', { name: 'Show footprint', exact: true }).waitFor({ timeout: 30_000 });
    await row.locator('[data-thumbnail=ready]').waitFor({ timeout: 25_000 });
    const details = page.getByRole('region', { name: 'Archive observation details' });
    await details.getByText('Footprint only', { exact: true }).waitFor();
    assert.equal(await details.getByRole('button', { name: 'Show on surface', exact: true }).count(), 0);
    assert.deepEqual(await page.evaluate(() => [window.cosmo.getTime(), window.cosmo.getTracked(), window.cosmo.listObservations().length]), counts);
    await showFootprint();
    assert.equal(await page.evaluate(() => window.cosmo.listObservations().filter(r => r.source === 'ODE' &&
      JSON.parse(r.runtimeSource.slice('archive:'.length))[0] === 'ode:lro-lroc-nac').length), 1);
    await editSearch();
    await page.getByLabel('Region', { exact: true }).selectOption('anywhere');
    await page.getByLabel('Archive time', { exact: true }).selectOption('custom');
    const form = page.getByRole('form', { name: 'Archive observation search' });
    await form.getByLabel('From (UTC)', { exact: true }).fill('2010-01-01T00:00');
    await form.getByLabel('To (UTC)', { exact: true }).fill('2010-01-02T00:00');
    await find();
    await row.waitFor({ timeout: 30_000 });
    assert.ok(requests.some(r => odesearch.test(r.url) && new URL(r.url).searchParams.has('minobtime')
      && !new URL(r.url).searchParams.has('minlat')));
    await editSearch();
    await page.getByLabel('Archive time', { exact: true }).selectOption('all');
    const lunarProduct = 'nac.m101014528lc';
    await page.getByLabel('Product ID', { exact: true }).fill(lunarProduct);
    await find();
    await results.filter({ hasText: lunarProduct }).click({ timeout: 30_000 });
    const lunarPose = await pose();
    const viewerUrl = page.url();
    const viewPhoto = details.getByRole('button', { name: 'View photo', exact: true });
    await viewPhoto.click({ timeout: 30_000 });
    const preview = page.getByRole('region', { name: 'Archive observation' });
    await preview.getByRole('img', { name: lunarProduct }).evaluate(async img => {
      await img.decode();
      if (!img.naturalWidth) throw new Error('Expected an actual LROC browse image');
    });
    assert.equal(page.url(), viewerUrl);
    assert.deepEqual(await pose(), lunarPose);
    assert.equal(await page.getByRole('img', { name: lunarProduct, exact: true }).count(), 1);
    if (process.env.CL_LRO_PHOTO_CAPTURE) await page.screenshot({ path: process.env.CL_LRO_PHOTO_CAPTURE });
    await page.getByRole('button', { name: `Close ${lunarProduct}`, exact: true }).click();
    await details.getByRole('button', { name: 'Go to location', exact: true }).click();
    await page.waitForFunction(() => window.cosmo.getTracked() === 'Moon' &&
      !!window.renderer.cameraController.surfacePivot && !window.renderer.cameraController.flight);
    assert.equal(await page.evaluate(() => window.cosmo.getTime()), lunarPose[0]);
    assert.equal(page.url(), viewerUrl);
    if (process.env.CL_LRO_LOCATION_CAPTURE) await page.screenshot({ path: process.env.CL_LRO_LOCATION_CAPTURE });
    await showFootprint();
    await details.getByRole('button', { name: 'Product details', exact: true }).click();
    await page.getByRole('dialog', { name: 'Product details' }).getByText(/Start 2009-06-30 15:21:01.040 UTC/).waitFor();
    await page.getByRole('dialog', { name: 'Product details' }).getByText(/NAC strip projection is not implemented/).waitFor();
    await page.getByRole('dialog', { name: 'Product details' }).getByText(/no live LRO spacecraft/).waitFor();

    await page.keyboard.press('Escape');
    await inScene().click();
    await page.getByLabel('Search observations in scene').fill(lunarProduct);
    await recordList().getByRole('button', { name: /^nac\.m101014528lc / }).click();
    await page.getByRole('button', { name: 'Body info', exact: true }).first().click();
    const inspector = page.getByRole('region', { name: 'Surface observation' });
    await inspector.getByText('2009-06-30 15:21:01.040 UTC', { exact: true }).waitFor();
    await inspector.getByText('2009-06-30 15:21:02.864 UTC', { exact: true }).waitFor();
    await page.getByRole('button', { name: `Close ${lunarProduct}`, exact: true }).waitFor();
    const epochs = await page.evaluate(id => {
      const { startEt, endEt, acquisitionEt } = window.cosmo.listObservations().find(row => row.productId === id);
      return { duration: endEt - startEt, acquisitionEt };
    }, lunarProduct);
    assert.ok(epochs.duration > 0);
    assert.equal(epochs.acquisitionEt, null);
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
  if (process.env.CL_LIVE_ARCHIVES === '1') {
    await discover().click();
    const switchCatalog = async (catalog, body) => {
      await page.evaluate(catalog => {
        const url = new URL(location.href);
        url.searchParams.set('catalog', `test-catalogs/${catalog}`);
        history.pushState(null, '', url);
        dispatchEvent(new PopStateEvent('popstate'));
      }, catalog);
      await page.waitForFunction(body => window.cosmo?.getScene()?.ready && window.renderer?.getBodyMesh(body),
        body, { timeout: 120_000 });
    };
    await switchCatalog('voyagers', 'Voyager 1');
    assert.equal(await discover().count(), 0);
    await switchCatalog('osiris-rex', 'OSIRIS-REx');
    if (!await recordList().isVisible()) await tool().click();
    await recordList().getByText('Nightingale Recon C · PolyCam', { exact: true }).waitFor();
    assert.equal(await discover().count(), 0);
    await switchCatalog('cassini-observations', 'Cassini');
    await inScene().waitFor();
    assert.equal(await inScene().getAttribute('aria-pressed'), 'true');
    await discover().click();
    await page.getByLabel('Target', { exact: true }).getByRole('option', { name: 'Saturn', exact: true }).waitFor({ state: 'attached' });
    assert.equal(await page.getByLabel('Target', { exact: true }).getByRole('option', { name: 'Moon', exact: true }).count(), 0);
  }
  assert.deepEqual(errors, []);
  console.log('Observation browsing, explicit seek, footprint pinning and compact timeline chooser passed.');
} finally {
  await browser.close();
}
