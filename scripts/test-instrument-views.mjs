/** Rendered-pixel checks that an instrument feed and the main view do not affect
 * each other (#486), on streamed terrain (LRO) and an irregular shape (Bennu).
 *
 *   node scripts/test-instrument-views.mjs URL OUTPUT [SECTION...]
 *
 * Sections, each on a cold browser, and independent so they can run in parallel:
 *   wac wac-shadows nac-left nac-right  fixed time, main camera moved around
 *   seek      jumps to uncached epochs, sampled while they load
 *   play      playback while the main camera moves
 *   modes     instrument open / closed / switched / full-screen, main view intact
 *   bennu     the same fixed-time check on DSK terrain
 *
 * The shadow maps are built at once here, so that images can be compared once
 * settled. `test-instrument-shadows.mjs` checks what the shadows show, and how
 * soon at the shipped build budget.
 *
 * Software GL works (a few frames per second). CL_CHROMIUM names another browser.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { compare, runSections, summary, wait } from './instrument-view-harness.mjs';

const base = (process.argv[2] ?? 'http://localhost:5173').replace(/\/$/, '');
const out = process.argv[3] ?? 'work/instrument-views';
const sections = process.argv.length > 4 ? process.argv.slice(4)
  : ['wac', 'wac-shadows', 'nac-left', 'nac-right', 'seek', 'play', 'modes', 'bennu'];
const LIT = '2025-01-15T00:00:00Z', NIGHT = '2012-09-16T00:00:00Z', TERMINATOR = '2018-04-07T05:26:00Z';
await mkdir(out, { recursive: true });

/** At a fixed time the feed must not follow the main camera. */
async function fixedTime(run, check, utc, poses, tolerance) {
  await run.seek(utc); await run.pointed();
  await run.pose(poses[0]); const reference = await run.feed(); await run.save(reference, poses[0]);
  assert.ok(summary(reference).dark < 0.95, 'the feed is black over a lit surface');
  const result = { reference: summary(reference), poses: {} };
  for (const pose of poses.slice(1)) {
    await run.pose(pose); const image = await run.feed(); await run.save(image, pose);
    result.poses[pose] = compare(reference, image);
  }
  for (const [pose, d] of Object.entries(result.poses)) check(d.changed <= tolerance, `${pose}: main camera changed ${(100 * d.changed).toFixed(1)}% of the feed`);
  return result;
}

const POSES = ['beside', 'far', 'opposite', 'close', 'away', 'beside'];

const RUN = {
  async 'wac'(run, check) { await run.sensor('LROC WAC'); await run.shadows('off'); return fixedTime(run, check, LIT, POSES, 0.002); },
  async 'wac-shadows'(run, check) { await run.sensor('LROC WAC'); await run.shadows('high'); return fixedTime(run, check, TERMINATOR, POSES, 0.002); },
  async 'nac-left'(run, check) { await run.sensor('LROC NAC Left'); return fixedTime(run, check, LIT, POSES, 0.002); },
  async 'nac-right'(run, check) { await run.sensor('LROC NAC Right'); return fixedTime(run, check, LIT, POSES, 0.002); },
  // The whole-body mesh cut is shared, so a closer main camera may add detail, never remove it.
  async 'bennu'(run, check) { await run.sensor('OCAMS PolyCam'); return fixedTime(run, check, '2019-03-21T19:27:34.091Z', POSES, 0.01); },

  async seek(run, check) {
    const result = {}; await run.sensor('LROC WAC'); await run.pointed(); await run.pose('away');
    for (const [label, utc] of [['2025', LIT], ['2012', NIGHT], ['2018', TERMINATOR], ['2012-warm', NIGHT], ['2025-warm', LIT]]) {
      await run.seek(utc); const samples = [], start = Date.now();
      for (;;) {
        const { image, info } = await run.page.evaluate(() => { const image = H.feed(), i = window.renderer.getInstrumentViewInfo(); return { image, info: { ...i, holding: window.renderer.timeController.holding } }; });
        const s = summary(image);
        samples.push({ s: +((Date.now() - start) / 1000).toFixed(1), ...s, pointing: info.pointing, sun: info.sunElevationDeg, refining: info.surfaceRefining });
        // A black feed with valid pointing must say why.
        check(!(s && s.dark > 0.97 && !info.holding && info.fresh) || info.sunElevationDeg < 0 || info.surfaceRefining, `${label}: unexplained black feed`);
        if (info.pointing === 'spice' && !info.holding && await run.page.evaluate(() => { H.unbudget(); return H.settled(); }) && samples.length > 3) break;
        if (Date.now() - start > 45000) break;
        await wait(200);
      }
      const image = await run.feed(), info = await run.info(); await run.save(image, label);
      const holes = await run.page.evaluate(() => H.holes());
      check(holes.hit > 0 && holes.miss === 0, `${label}: ${holes.miss} instrument rays found no terrain`);
      result[label] = { ...summary(image), sunElevationDeg: +info.sunElevationDeg.toFixed(1), holes, samples: samples.length, unavailable: samples.filter(s => s.pointing !== 'spice').length, memory: await run.page.evaluate(() => H.memory()) };
      result[label].image = image;
    }
    for (const y of ['2012', '2025']) { const d = compare(result[y].image, result[`${y}-warm`].image); result[`${y}-warm`].versusCold = d; check(d.changed <= 0.002, `${y}: warm feed differs from cold`); }
    for (const r of Object.values(result)) { check(!r.memory.imageryLimit || r.memory.imageryBytes <= r.memory.imageryLimit, 'imagery over budget'); delete r.image; }
    return result;
  },

  async play(run, check) {
    await run.sensor('LROC WAC'); await run.seek(LIT); await run.pointed(); await run.pose('beside'); await run.feed();
    await run.page.evaluate(() => { window.renderer.timeController.setRate(10); window.cosmo.setPlaying(true); });
    const frames = []; let i = 0;
    for (const end = Date.now() + 30000; Date.now() < end; i++) {
      if (i % 6 === 0) await run.page.evaluate(k => H.pose(k), POSES[(i / 6) % 5]);
      const f = await run.page.evaluate(() => { const image = H.feed(), n = window.renderer.getInstrumentViewInfo(); return { image, sun: n.sunElevationDeg, pointing: n.pointing }; });
      frames.push({ ...summary(f.image), sun: f.sun, pointing: f.pointing }); if (i === 20) await run.save(f.image, 'playing'); await wait(120);
    }
    await run.page.evaluate(() => window.cosmo.setPlaying(false));
    const jumps = frames.slice(1).map((f, k) => Math.abs(f.mean - frames[k].mean));
    check(frames.every(f => !(f.sun > 5) || f.dark < 0.5), 'the lit feed went dark while playing');
    check(Math.max(...jumps) < 8, `brightness jumped by ${Math.max(...jumps).toFixed(1)} between frames`);
    return { frames: frames.length, darkest: Math.max(...frames.map(f => f.dark)), largestJump: +Math.max(...jumps).toFixed(1), elapsedSun: [frames[0].sun, frames.at(-1).sun] };
  },

  async modes(run, check) {
    const result = {}; await run.shadows('high'); await run.seek(TERMINATOR); await run.sensor('LROC WAC'); await run.pointed();
    for (const pose of ['mid', 'limb']) {
      await run.pose(pose); await run.main(); // warm: the last imagery level can arrive after the view looks still
      const opened = await run.main(); await run.save(opened, `main-${pose}-open`);
      await run.sensor(null); const closed = await run.main(); await run.save(closed, `main-${pose}-closed`);
      result[`main-${pose}`] = compare(opened, closed); 
      // The tile tree is shared, so an open instrument may give the main view finer terrain where both look.
      check(result[`main-${pose}`].changed <= 0.01, `${pose}: the instrument changed ${(100 * result[`main-${pose}`].changed).toFixed(1)}% of the main view`);
      await run.sensor('LROC WAC'); await run.pointed();
    }
    const before = await run.feed(); await run.save(before, 'inset');
    await run.sensor('LROC NAC Left'); await run.pointed(); await run.sensor('LROC NAC Right'); await run.pointed();
    await run.sensor('LROC WAC'); await run.pointed();
    result.switched = compare(before, await run.feed()); check(result.switched.changed <= 0.002, 'the feed changed after switching instruments');
    const main = await run.main();
    await run.page.evaluate(() => window.renderer.cameraController.setMode('instrument', { sensorName: 'LROC WAC' })); await run.settle();
    const full = await run.page.evaluate(() => { const r = window.renderer; r.renderFrame(); return { on: r.instrumentView.fullScreen, sets: H.shadows().length, url: r.getContext().webglRenderer.domElement.toDataURL('image/png') }; });
    assert.ok(full.on, 'full-screen instrument mode'); await run.save(full, 'fullscreen');
    // Compare inside the letterboxed image: the main canvas is left as rendered.
    const fullImage = summary(await run.page.evaluate(() => { const r = window.renderer; r.renderFrame(); const c = r.getContext().webglRenderer.domElement, q = r.instrumentView.layout.image, s = devicePixelRatio, d = document.createElement('canvas'); d.width = 200; d.height = 200; const g = d.getContext('2d'); g.drawImage(c, q.x * s, q.y * s, q.w * s, q.h * s, 0, 0, 200, 200); const p = g.getImageData(0, 0, 200, 200).data; return { data: Array.from({ length: 40000 }, (_, i) => (p[4 * i] + p[4 * i + 1] + p[4 * i + 2]) / 3) }; }));
    result.fullscreen = { ...fullImage, inset: summary(before) }; check(Math.abs(fullImage.mean - result.fullscreen.inset.mean) < 4, 'full-screen and inset lighting differ');
    await run.page.evaluate(() => window.renderer.cameraController.setMode('free-orbit')); await run.sensor('LROC WAC'); await run.pointed(); await run.pose('limb');
    result.afterFullscreen = compare(main, await run.main()); check(result.afterFullscreen.changed <= 0.002, 'the main view changed after full-screen');
    await run.sensor(null); await wait(6500); await run.settle();
    result.closed = await run.page.evaluate(() => H.memory()); check(result.closed.shadowSets === 1, 'a closed instrument kept its shadow maps');
    return result;
  },
};

await runSections(sections, RUN, { base, out, scene: name => name === 'bennu' ? { catalog: 'osiris-rex', bodyName: 'Bennu' } : { catalog: 'lro-mission', bodyName: 'Moon' } });
