/** Smoke-test the Cassini example served with the public Pages configuration. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5208/';
const campaign = 'ISS_000TI_SPOLEB001_PRIME';
const browser = await chromium.launch(viewerBrowserOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));

const ready = () => page.waitForFunction(() => window.cosmo?.getScene()?.ready, null, { timeout: 180_000 });
const frustums = () => page.evaluate(() => {
  const r = window.renderer;
  r.renderFrame();
  return [...r.sensorFrustums.values()].filter(sensor => sensor.visible).map(sensor => sensor.body.name);
});

try {
  await page.goto(base);
  await page.getByRole('button', { name: 'Browse examples', exact: true }).click();
  const entry = page.locator('.catalog-list .row').filter({ hasText: 'Cassini at Saturn' });
  assert.equal(await entry.count(), 1);
  await entry.click();
  await ready();
  assert.equal(new URL(page.url()).searchParams.get('catalog'), 'test-catalogs/cassini-observations');
  const initial = await page.evaluate(() => {
    const r = window.renderer;
    window.cosmo.setPlaying(false);
    return {
      tracked: window.cosmo.getTracked(),
      elapsed: window.cosmo.getTime() - r.universe.spiceInstance.str2et('2004-07-02T09:45:24.608Z'),
      mode: r.sensorFrustumMode,
    };
  });
  assert.equal(initial.tracked, 'Titan');
  assert.ok(initial.elapsed >= 0 && initial.elapsed < 120, JSON.stringify(initial));
  assert.equal(initial.mode, 'auto');

  await page.getByRole('button', { name: '299 exposures', exact: true }).click();
  const span = page.getByRole('button', { name: new RegExp('^' + campaign + ' · campaign span') });
  await page.evaluate(() => window.renderer.cameraController.focus(window.renderer.getBodyMesh('Saturn')));
  await span.click();
  assert.match(await page.evaluate(() => window.cosmo.getSelected()), /→ Titan\)$/);
  const fraction = await span.evaluate(bar => bar.getBoundingClientRect().width / bar.parentElement.getBoundingClientRect().width);
  assert.ok(fraction > 0.88 && fraction < 0.90, 'campaign click frames the full interval with padding');
  const exposure = page.getByRole('button', { name: 'co-iss-n1467454230', exact: true });
  await exposure.press('Enter');
  await page.waitForFunction(() => {
    const { renderer: r, cosmo } = window;
    const et = cosmo.getTime();
    const selection = r.getObservationIntervals(et - 1, et + 1, new Set())
      .find(item => item.observation?.name === cosmo.getSelected())?.observation;
    return selection && r.getObservationCoverageStatus(selection) === 'Computed surface intersection';
  });
  assert.match(await page.evaluate(() => window.cosmo.getSelected()), /→ Titan\)$/);
  assert.deepEqual(await frustums(), ['ISS NAC']);

  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.getByText('Instrument visibility', { exact: true }).click();
  const mode = page.getByRole('combobox', { name: 'Live sensor frustums', exact: true });
  const nac = page.getByRole('combobox', { name: 'ISS NAC frustum visibility', exact: true });
  await nac.selectOption('hide');
  for (const preference of ['off', 'auto', 'all']) {
    await mode.selectOption(preference);
    assert.equal(await nac.inputValue(), 'hide');
    assert.ok(!(await frustums()).includes('ISS NAC'));
  }

  for (const [view, body, utc] of [
    ['Iapetus · ISS NAC exposure', 'Iapetus', '2004-07-03T11:22:33.392Z'],
    ['Saturn · SOI ring scan', 'Saturn', '2004-07-01T03:11:40.291Z'],
  ]) {
    const pose = await page.evaluate(({ view, utc }) => {
      const r = window.renderer;
      const applied = window.cosmo.viewpoint(view);
      return { applied, tracked: window.cosmo.getTracked(), timingError: window.cosmo.getTime() - r.universe.spiceInstance.str2et(utc) };
    }, { view, utc });
    assert.deepEqual(pose, { applied: true, tracked: body, timingError: 0 });
  }

  await mode.selectOption('off');
  await page.goto(new URL('?catalog=test-catalogs/cassini-soi', base).href);
  await ready();
  assert.deepEqual(await page.evaluate(() => ({
    target: window.cosmo.getTracked(),
    observations: window.renderer.hasObservations,
    frustums: window.renderer.sensorFrustumMode,
  })), { target: 'Saturn', observations: false, frustums: 'off' });
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await mode.selectOption('auto');
  await page.evaluate(() => window.renderer.cameraController.focus(window.renderer.getBodyMesh('Cassini')));
  assert.ok((await frustums()).includes('ISS NAC'), 'tracking Cassini shows its pointing without observation records');
  assert.deepEqual(errors, []);
  console.log('Public Cassini listing, campaign zoom, exposure, viewpoints, frustum preferences and original SOI link passed.');
} finally {
  await browser.close();
}
