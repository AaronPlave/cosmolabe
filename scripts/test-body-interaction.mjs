import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';
const browser = await chromium.launch(viewerBrowserOptions());
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5188/';
const hoverFixture = {
  name: 'Trajectory hover handoff',
  defaultViewpoint: 'Orbit view',
  items: [
    {type: 'Viewpoint', name: 'Orbit view', center: 'Earth', distance: 36000, latitude: 75, longitude: 0},
    {
      name: 'Earth', class: 'planet',
      trajectory: {type: 'FixedPoint', position: [0, 0, 0]},
      geometry: {type: 'Globe', radius: 6371},
      items: [{
        name: 'Test spacecraft', class: 'spacecraft', center: 'Earth',
        trajectory: {type: 'Keplerian', semiMajorAxis: 14000, eccentricity: 0.01, period: '4h'},
        geometry: {type: 'Point'},
        label: {color: [0.5, 0.8, 1]},
        trajectoryPlot: {color: [0.5, 0.8, 1]},
      }],
    },
  ],
};

async function checkTrajectoryHandoff() {
  const page = await browser.newPage({viewport: {width: 1200, height: 800}});
  try {
    page.setDefaultTimeout(90000);
    page.setDefaultNavigationTimeout(90000);
    await page.route('**/hover-handoff.json', route => route.fulfill({json: hoverFixture}));
    await page.goto(`${base}?catalog=hover-handoff&test=1`, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => window.__cosmolabe?.assetsReady);
    const name = 'Test spacecraft';
    await page.evaluate(name => {
      window.cosmo.setPlaying(false);
      window.cosmo.select('Earth');
      const line = window.renderer.getTrajectoryLine(name);
      if (!line) throw Error('Fixture did not create a spacecraft trajectory');
      window.emphasisTargets = [];
      const original = line.setEmphasis.bind(line);
      line.setEmphasis = target => {
        window.emphasisTargets.push(target);
        original(target);
      };
    }, name);

    async function hoverLabel() {
      const handle = await page.waitForFunction(name => {
        const r = window.renderer;
        const label = r.labelManager.getScreenRects().find(rect => rect.name === name);
        if (!label || !r.getTrajectoryLine(name).visibleTimeRange(r.timeController.et)) return null;
        const canvas = r.renderer.domElement;
        const rect = canvas.getBoundingClientRect();
        const x = (label.x0 + label.x1) / 2;
        const y = (label.y0 + label.y1) / 2;
        const hit = r.pickScene(x, y, 'select', {labelSlopPx: 3});
        if (hit?.via !== 'label' || hit.bodyName !== name || document.elementFromPoint(rect.left + x, rect.top + y) !== canvas) return null;
        return {x: rect.left + x, y: rect.top + y};
      }, name);
      const point = await handle.jsonValue();
      await handle.dispose();
      await page.mouse.move(point.x, point.y);
      await page.waitForFunction(name => window.renderer._hoveredBody === name, name);
      assert.equal(await page.evaluate(() => window.emphasisTargets.at(-1)), 'highlight');
      await page.evaluate(() => { window.emphasisTargets.length = 0; });
      return point;
    }

    for (const dx of [0, 2]) {
      const point = await hoverLabel();
      await page.mouse.down();
      if (dx) await page.mouse.move(point.x + dx, point.y);
      await page.waitForTimeout(200); // Allow several frames of a held, valid press.
      assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Earth');
      assert.equal(await page.evaluate(() => window.renderer._hoveredBody), name);
      await page.mouse.up();
      assert.equal(await page.evaluate(() => window.cosmo.getSelected()), name);
      assert.deepEqual(await page.evaluate(() => [...new Set(window.emphasisTargets)]), ['highlight']);
      await page.evaluate(() => window.cosmo.select('Earth'));
    }

    const point = await hoverLabel();
    await page.mouse.down();
    await page.mouse.move(point.x + 2, point.y);
    assert.equal(await page.evaluate(() => window.renderer._hoveredBody), name);
    await page.mouse.move(point.x + 40, point.y + 20);
    assert.equal(await page.evaluate(() => window.renderer._hoveredBody), null);
    assert.equal(await page.evaluate(() => window.emphasisTargets.at(-1)), 'rest');
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.cosmo.getSelected()), 'Earth');
    console.log('Trajectory hover stays highlighted through click and clears when a drag starts');
  } finally {
    await page.close();
  }
}
try {
  await checkTrajectoryHandoff();
  for (const touch of [false, true]) {
    const page = await browser.newPage({viewport: touch ? {width: 390, height: 844} : {width: 1440, height: 900}, hasTouch: touch});
    page.setDefaultTimeout(90000);
    page.setDefaultNavigationTimeout(90000);
    await page.goto(`${base}?catalog=test-catalogs/planetary-places&test=1`, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => window.renderer && window.cosmo);
    await page.waitForFunction(() => window.__cosmolabe?.assetsReady);
    await page.evaluate(async () => {
      const path = '/src/lib/viewer-state.svelte.ts';
      window.s = await import(performance.getEntriesByType('resource').map(e => e.name).filter(url => new URL(url).pathname === path).at(-1) ?? path);
      window.cosmo.setPlaying(false);
      window.s.closeBodyInfo();
      window.s.selectBody('Moon');
      window.renderer.placeNames.setBodyVisible('Mars', false);
      window.renderer.placeNames.setBodyVisible('Moon', false);
      window.s.stopFlight();
      window.s.jumpToBody('Mars');
      window.clicks = [];
      window.renderer.events.on('body:click', e => window.clicks.push(e.bodyName));
    });
    await page.waitForTimeout(1200);
    const point = await page.evaluate(() => {
      const canvas = window.renderer.renderer.domElement, rect = canvas.getBoundingClientRect();
      for (let y = rect.height * .35; y < rect.height * .65; y += 15)
        for (let x = rect.width * .4; x < rect.width * .6; x += 15)
          if (window.renderer.pickBody(x, y) === 'Mars') return {x: rect.left + x, y: rect.top + y};
      throw Error('No visible Mars mesh');
    });
    if (touch) await page.touchscreen.tap(point.x, point.y);
    else await page.mouse.click(point.x, point.y);
    assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Mars');
    assert.equal(await page.evaluate(() => window.s.vs.bodyInfoOpen), false);
    assert.equal(await page.evaluate(() => window.clicks.length), 1);
    await page.evaluate(() => window.s.selectBody('Moon'));
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 80, point.y + 40, {steps: 5});
    await page.mouse.move(point.x, point.y, {steps: 5});
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Moon');
    if (touch) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: point.x, y: point.y}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: point.x + 60, y: point.y + 40}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: point.x, y: point.y}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: point.x, y: point.y}, {x: point.x + 40, y: point.y}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchCancel', touchPoints: []});
      assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Moon');

      // Chrome's touchEnd with a contact releases just that contact.
      const before = await page.evaluate(() => {
        window.touchReleases = [];
        window.addEventListener('pointerup', event => {
          if (event.pointerType === 'touch') window.touchReleases.push(event.clientX);
        }, true);
        return window.clicks.length;
      });
      const pinch = [{...point, id: 1}, {x: point.x + 40, y: point.y, id: 2}];
      for (const first of [0, 1]) {
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pinch});
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: [pinch[first]]});
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        const released = await page.evaluate(() => window.touchReleases.splice(0));
        assert.deepEqual(released, [pinch[first].x, pinch[1 - first].x]);
        assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Moon');
        assert.equal(await page.evaluate(() => window.clicks.length), before);
      }

      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pinch});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [
        {...pinch[0], x: pinch[0].x - 20}, {...pinch[1], x: pinch[1].x + 20},
      ]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Moon');
      assert.equal(await page.evaluate(() => window.clicks.length), before);
      await page.touchscreen.tap(point.x, point.y);
      assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Mars');
      assert.equal(await page.evaluate(() => window.clicks.length), before + 1);
      await page.evaluate(() => window.s.selectBody('Moon'));
    }
    await page.evaluate(() => window.s.openBodyInfo());
    assert.equal(await page.getByLabel('Body info', {exact: true}).getAttribute('aria-pressed'), 'true');
    await page.getByLabel('Close Moon', {exact: true}).waitFor({state: 'visible'});
    await page.evaluate(() => {
      window.infoWindow = document.querySelector('[aria-label="Close Moon"]').closest('section');

    });
    await page.waitForTimeout(750); // let the preceding touch gesture's synthetic-click guard expire
    const empty = await page.evaluate(() => {
      const rect = window.renderer.renderer.domElement.getBoundingClientRect();
      for (let y = 60; y < rect.height - 80; y += 40) for (let x = 20; x < rect.width - 20; x += 40) {
        if (document.elementFromPoint(rect.left + x, rect.top + y)?.tagName === 'CANVAS' && !window.renderer.pickScene(x, y, 'select'))
          return {x: rect.left + x, y: rect.top + y};
      }
      throw Error('No unobscured empty scene pixel');
    });
    await page.mouse.click(empty.x, empty.y);
    await page.getByText('Select a body', {exact: true}).waitFor({state: 'visible'});
    assert.equal(await page.getByLabel('Body info', {exact: true}).getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => window.s.selectBody('Mars'));
    await page.getByLabel('Close Mars', {exact: true}).waitFor({state: 'visible'});
    assert.equal(await page.evaluate(() => window.infoWindow === document.querySelector('[aria-label="Close Mars"]').closest('section')), true);
    await page.evaluate(async () => {
      const path = '/src/lib/shell.svelte.ts';
      window.sh = await import(performance.getEntriesByType('resource').map(e => e.name).filter(url => new URL(url).pathname === path).at(-1) ?? path);
      window.sh.minimizePanel('info');
    });
    assert.equal(await page.getByLabel('Body info', {exact: true}).getAttribute('aria-pressed'), 'false');
    await page.getByLabel('Body info', {exact: true}).click();
    await page.getByLabel('Close Mars', {exact: true}).waitFor({state: 'visible'});
    if (touch) {
      await page.evaluate(() => window.sh.openTool('events'));
      assert.equal(await page.getByLabel('Body info', {exact: true}).getAttribute('aria-pressed'), 'false');
      await page.getByLabel('Body info', {exact: true}).click();
      await page.getByLabel('Close Mars', {exact: true}).waitFor({state: 'visible'});
    }
    if (!touch) {
      await page.setViewportSize({width: 390, height: 844});
      await page.locator('.compact-dock').waitFor({state: 'visible'});
      await page.getByLabel('Close Mars', {exact: true}).waitFor({state: 'visible'});
      const info = page.getByLabel('Body info', {exact: true});
      assert.equal(await info.getAttribute('aria-pressed'), 'true');
      await info.click();
      await page.getByLabel('Close Mars', {exact: true}).waitFor({state: 'hidden'});
      assert.equal(await info.getAttribute('aria-pressed'), 'false');
    } else {
      await page.getByLabel('Close Mars', {exact: true}).click();
    }
    assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Mars');
    await page.evaluate(() => window.s.selectBody('Moon'));
    assert.equal(await page.getByLabel('Close Moon', {exact: true}).count(), 0);
    await page.evaluate(() => { window.sh.closeAllTools(); window.s.openBodyInfo(); });
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), 'Moon');
    assert.equal(await page.evaluate(() => window.s.vs.bodyInfoOpen), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.s.vs.selectedBodyName), null);
    await page.close();
    console.log(`${touch ? 'Touch/compact' : 'Desktop'}: tap/click, returning drag, explicit inspector close passed`);
  }
} finally { await browser.close(); }
