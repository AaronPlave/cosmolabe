/**
 * Auto exploration (#224) in a real browser, on real catalogs, with real
 * pointer, wheel, key and touch input.
 *
 * Needs a running viewer with the catalogs' data:
 *   CL_VIEWER_URL=http://127.0.0.1:5173/ node scripts/test-camera-exploration.mjs [scene …]
 *   CL_GPU=software   SwiftShader; motion is then checked per frame, not for pace
 *   CL_OUTPUT=dir     default /tmp/camera-exploration
 *
 * Every scene writes a video, screenshots and a per-frame trace (height over
 * the ground, turn, roll, context, tracked object), and fails on what would be
 * felt: a jump, a roll, a lost anchor, a dip below the ground, or a change
 * nobody made. Scenes are named below; with none given, all of them run.
 */
import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5173/';
const out = process.env.CL_OUTPUT ?? '/tmp/camera-exploration';
const DESKTOP = { width: 1280, height: 800 }, PHONE = { width: 390, height: 844 };

/** `ground`: globe to ground and back at a place. `vehicle`: a landed or low vehicle. `orbiter`: one Auto must leave alone. */
const SCENES = {
  jezero: { kind: 'ground', catalog: 'ingenuity-jezero', body: 'Mars', at: [18.4447, 77.4508] },
  shackleton: { kind: 'ground', catalog: 'experiments/moon-terrain-cube', body: 'Moon', at: [-89.67, 129.78] },
  'moon-north': { kind: 'ground', catalog: 'experiments/moon-terrain-cube', body: 'Moon', at: [89.9, 10] },
  'earth-equator': { kind: 'ground', catalog: 'earth-gibs-daily', body: 'Earth', at: [0, 0] },
  'earth-high': { kind: 'ground', catalog: 'earth-gibs-daily', body: 'Earth', at: [64, -19] },
  bennu: { kind: 'ground', catalog: 'bennu-observations', body: 'Bennu', at: [20, 40] },
  'jezero-touch': { kind: 'touch', catalog: 'ingenuity-jezero', body: 'Mars', at: [18.4447, 77.4508] },
  ingenuity: { kind: 'vehicle', catalog: 'ingenuity-jezero', vehicle: 'Ingenuity', body: 'Mars', rate: 1 },
  curiosity: { kind: 'vehicle', catalog: 'msl-dingo-gap', vehicle: 'Curiosity', body: 'Mars', rate: 60 },
  moonfall: { kind: 'vehicle', catalog: 'moonfall-shackleton', vehicle: 'Polaris-A', body: 'Moon', time: '2028-12-15T10:03:00Z', rate: 1 },
  lro: { kind: 'orbiter', catalog: 'lro-moon', vehicle: 'LRO' },
  clipper: { kind: 'orbiter', catalog: 'europa-clipper', vehicle: 'Europa Clipper', time: '2031-10-23T00:00:00Z' },
  'lro-streamed': { kind: 'orbiter', catalog: 'lro-mission', vehicle: 'LRO' },
};

const chosen = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENES);
for (const name of chosen) assert.ok(SCENES[name], `No scene "${name}". Scenes: ${Object.keys(SCENES).join(', ')}`);
await mkdir(out, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
const report = { base, scenes: {} };

/** Page side: sample the camera against `body` after every frame. */
function installTrace(body) {
  const r = window.renderer, cc = r.cameraController, bm = r.getBodyMesh(body);
  const Q = r.camera.quaternion.constructor, V = r.camera.position.constructor;
  // Mesh frame (Y up), which a shape model's attitude is given in Z-up.
  const attitude = () => bm.body.geometryType === 'Dsk'
    ? bm.bodyToWorldQuaternion(new Q()).multiply(new Q().setFromAxisAngle(new V(1, 0, 0), Math.PI / 2)) : bm.mesh.quaternion.clone();
  const pose = () => {
    const inv = attitude().invert();
    return { p: r.camera.position.clone().sub(bm.position).applyQuaternion(inv).divideScalar(r.scaleFactor), q: inv.multiply(r.camera.quaternion).normalize() };
  };
  const radii = bm.body.radii, up = p => new V(p.x / radii[0] ** 2, p.y / radii[2] ** 2, p.z / (radii[1] ?? radii[0]) ** 2).normalize();
  const sample = () => {
    const { p, q } = pose(), u = up(p), offset = r.camera.position.clone().sub(bm.position);
    const ground = cc.groundRadiusAt?.(bm, offset) ?? null;
    const last = window.camTrace.at(-1);
    return {
      t: performance.now(), et: r.timeController.et, p: p.toArray(), q: q.toArray(), heightKm: ground === null ? null : p.length() - ground,
      pitch: Math.asin(new V(0, 0, -1).applyQuaternion(q).dot(u)) * 180 / Math.PI, roll: Math.asin(new V(1, 0, 0).applyQuaternion(q).dot(u)) * 180 / Math.PI,
      turn: last ? q.angleTo(new Q().fromArray(last.q)) * 180 / Math.PI : 0,
      context: cc.exploration.context, tracked: cc.trackedBody?.body.name ?? null, flying: !!cc.flight,
    };
  };
  const canvas = r.renderer.domElement;
  window.camTrace = [];
  window.camNow = () => window.camTrace.at(-1);
  window.camPick = (x, y) => {
    const box = canvas.getBoundingClientRect();
    const hit = r.pickSurface((x - box.left) / box.width * 2 - 1, 1 - (y - box.top) / box.height * 2);
    return hit?.bodyName === body ? [...hit.bodyFixedHitKm] : null;
  };
  window.camProject = ([x, y, z]) => {
    const box = canvas.getBoundingClientRect();
    const v = new V(x, z, -y).multiplyScalar(r.scaleFactor).applyQuaternion(attitude()).add(bm.position).project(r.camera);
    return [box.left + (v.x + 1) / 2 * box.width, box.top + (1 - v.y) / 2 * box.height];
  };
  /** Over `lat`, `lon`, looking straight down from `radii` body radii up, tracking the body. */
  window.camOver = (lat, lon, far) => {
    const rad = Math.PI / 180, c = Math.cos(lat * rad), d = new V(c * Math.cos(lon * rad), Math.sin(lat * rad), -c * Math.sin(lon * rad));
    window.cosmo.track(body);
    r.renderFrame();
    r.camera.position.copy(d.multiplyScalar(far * bm.displayRadius * r.scaleFactor)).applyQuaternion(attitude()).add(bm.position);
    r.camera.up.set(0, 1, 0).applyQuaternion(attitude());
    cc.controls.target.copy(bm.position);
    r.camera.lookAt(bm.position);
    r.renderFrame();
  };
  const tick = () => { window.camTrace.push(sample()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

async function open(name, scene, { touch = false } = {}) {
  const size = touch ? PHONE : DESKTOP;
  const context = await browser.newContext({ viewport: size, hasTouch: touch, recordVideo: { dir: out, size } });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(240_000);
  await page.goto(`${base}?catalog=test-catalogs/${scene.catalog}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer && window.cosmo);
  await page.evaluate(async (time) => {
    await window.renderer.waitForInitialAssets();
    window.cosmo.setPlaying(false);
    if (time) window.cosmo.setTime({ kind: 'calendar', text: time });
  }, scene.time);
  await page.evaluate(installTrace, scene.body ?? await page.evaluate(v => window.renderer.getBodyMesh(v).body.parentName, scene.vehicle));
  const centre = [size.width / 2, size.height / 2 - (touch ? 80 : 0)];
  const now = () => page.evaluate(() => window.camNow());
  const settle = async (ms = 400) => { await page.waitForTimeout(ms); return now(); };
  const mark = () => page.evaluate(() => window.camTrace.length);
  const since = (from) => page.evaluate(i => window.camTrace.slice(i), from);
  const shot = (label) => page.screenshot({ path: `${out}/${name}-${label}.png` });
  const drag = async (from, to, { button = 'left', modifier, steps = 30 } = {}) => {
    if (modifier) await page.keyboard.down(modifier);
    await page.mouse.move(...from); await page.mouse.down({ button });
    for (let i = 1; i <= steps; i++) { await page.mouse.move(from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps); await page.waitForTimeout(12); }
    await page.mouse.up({ button });
    if (modifier) await page.keyboard.up(modifier);
    return settle();
  };
  const wheel = async (notches, at = centre, until = async () => false) => {
    await page.mouse.move(...at);
    for (let i = 0; i < Math.abs(notches); i++) { await page.mouse.wheel(0, 100 * Math.sign(notches)); await page.waitForTimeout(50); if (i % 5 === 4 && await until()) break; }
    return settle(700);
  };
  const close = async () => {
    const trace = await page.evaluate(() => window.camTrace);
    const video = page.video();
    await context.close();
    await rename(await video.path(), `${out}/${name}.webm`).catch(() => {});
    await writeFile(`${out}/${name}.trace.json`, JSON.stringify(trace));
    return { frames: trace.length, errors };
  };
  return { page, context, centre, now, settle, mark, since, shot, drag, wheel, close };
}

const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const angle = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.reduce((s, v, i) => s + v * b[i], 0)))) * 180 / Math.PI;

/** Motion a person would feel as a jump, and the ground. Turn is per frame, so a slow frame is given its time. */
function checkMotion(frames, what, { degPerSecond = 300 } = {}) {
  let worst = 0, low = Infinity;
  frames.forEach((f, i) => {
    if (i === 0) return;
    const dt = Math.max(1 / 60, (f.t - frames[i - 1].t) / 1000);
    worst = Math.max(worst, f.turn / dt);
    if (f.heightKm !== null) low = Math.min(low, f.heightKm);
  });
  assert.ok(worst < degPerSecond, `${what}: the view turned at ${worst.toFixed(0)}°/s`);
  assert.ok(low > 0.0015, `${what}: the camera came within ${(low * 1000).toFixed(2)} m of the ground`);
  return { maxTurnDegPerSecond: worst, lowestKm: low };
}

/** Nothing moves the camera over the ground but the person: not time, not tiles. */
async function checkStill(s, what, { rate, seconds = 4, anchored = true }) {
  const before = await s.now();
  await s.page.evaluate(r => { window.cosmo.setTimeRate(r); window.cosmo.setPlaying(true); }, rate);
  await s.page.waitForTimeout(seconds * 1000);
  await s.page.evaluate(() => window.cosmo.setPlaying(false));
  const after = await s.settle();
  assert.equal(after.context, before.context, `${what}: playback changed what the camera holds`);
  assert.equal(after.tracked, before.tracked, `${what}: playback changed the tracked object`);
  if (anchored) {
    assert.ok(distance(after.p, before.p) < Math.max(1e-4, 1e-3 * Math.abs(before.heightKm ?? 1)), `${what}: playback moved the camera over the ground`);
    assert.ok(angle(after.q, before.q) < 0.05, `${what}: playback turned the view`);
  }
  return { ranSeconds: after.et - before.et };
}

const RUN = {
  async ground(name, scene) {
    const s = await open(name, scene), [cx, cy] = s.centre, result = {};
    try {
      await s.page.evaluate(([lat, lon]) => window.camOver(lat, lon, 3), scene.at);
      await s.settle(2500); await s.shot('globe');
      // Down on what the pointer is on.
      const pointer = [cx + 90, cy - 60], spot = await s.page.evaluate(p => window.camPick(...p), pointer);
      assert.ok(spot, 'nothing under the pointer on the globe');
      let from = await s.mark();
      const small = await s.page.evaluate(b => window.renderer.getBodyMesh(b).displayRadius < 10, scene.body);
      const low = small ? 0.03 : 3;
      await s.wheel(-90, pointer, async () => { const n = await s.now(); return (n.heightKm ?? Infinity) < low; });
      await s.settle(4000);
      const landed = await s.now();
      assert.equal(landed.context, 'ground');
      const seen = await s.page.evaluate(p => window.camProject(p), spot);
      result.pointerDriftPx = distance(seen, pointer);
      // Terrain arriving on the way down raises or lowers the point itself.
      assert.ok(result.pointerDriftPx < 25, `the feature slid ${result.pointerDriftPx.toFixed(1)} px from the pointer`);
      result.descent = checkMotion(await s.since(from), 'descent');
      await s.shot('down');

      // A drag holds the ground.
      const grip = [cx - 60, cy + 80], held = await s.page.evaluate(p => window.camPick(...p), grip), to = [grip[0] + 180, grip[1] + 60];
      from = await s.mark();
      await s.drag(grip, to);
      result.holdPx = distance(await s.page.evaluate(p => window.camProject(p), held), to);
      assert.ok(result.holdPx < 12, `the ground slipped ${result.holdPx.toFixed(1)} px under the drag`);

      // Tilt to the horizon, look around from the sky, walk.
      await s.drag([cx, cy], [cx + 60, cy - 330], { button: 'right' });
      const tilted = await s.now();
      assert.ok(tilted.pitch > landed.pitch + 20, 'the right-drag did not tilt the view');
      assert.ok(Math.abs(tilted.roll) < 2, `the horizon is ${tilted.roll.toFixed(1)}° off level`);
      await s.shot('horizon');
      const beforeLook = await s.now();
      await s.drag([cx, cy], [cx + 160, cy], { modifier: 'Shift' });
      assert.ok(distance((await s.now()).p, beforeLook.p) < 1e-4, 'looking around moved the camera');
      await s.page.keyboard.down('KeyW'); await s.page.waitForTimeout(1500); await s.page.keyboard.up('KeyW');
      await s.settle();
      result.near = checkMotion(await s.since(from), 'near the ground');
      result.still = await checkStill(s, 'near the ground', { rate: small ? 600 : 3600 });

      // And back to the globe.
      from = await s.mark();
      await s.wheel(140, s.centre, async () => (await s.now()).context === 'orbit');
      await s.settle(1000);
      assert.equal((await s.now()).context, 'orbit');
      assert.equal((await s.now()).tracked, scene.body);
      result.ascent = checkMotion(await s.since(from), 'ascent');
      await s.shot('back');
      return result;
    } catch (e) { await s.shot('failure').catch(() => {}); throw e; } finally { Object.assign(result, await s.close()); }
  },

  async touch(name, scene) {
    const s = await open(name, scene, { touch: true }), [cx, cy] = s.centre, result = {};
    const cdp = await s.context.newCDPSession(s.page);
    const fingers = async (from, to, steps = 24) => {
      const at = k => from.map(([x, y], id) => ({ x: x + (to[id][0] - x) * k, y: y + (to[id][1] - y) * k, id }));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
      for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i / steps) }); await s.page.waitForTimeout(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      return s.settle(600);
    };
    try {
      await s.page.evaluate(([lat, lon]) => window.camOver(lat, lon, 3.5), scene.at);
      await s.settle(2500);
      let from = await s.mark();
      for (let i = 0; i < 16 && ((await s.now()).heightKm ?? Infinity) > 5; i++) await fingers([[cx - 40, cy], [cx + 40, cy]], [[cx - 130, cy], [cx + 130, cy]]);
      await s.settle(3000);
      assert.equal((await s.now()).context, 'ground');
      result.descent = checkMotion(await s.since(from), 'pinching down');
      const grip = [cx, cy], held = await s.page.evaluate(p => window.camPick(...p), grip);
      await fingers([grip], [[cx + 70, cy + 110]]);
      result.holdPx = distance(await s.page.evaluate(p => window.camProject(p), held), [cx + 70, cy + 110]);
      assert.ok(result.holdPx < 12, `the ground slipped ${result.holdPx.toFixed(1)} px under the finger`);
      const before = await s.now();
      await fingers([[cx - 50, cy + 80], [cx + 50, cy + 80]], [[cx - 50, cy - 120], [cx + 50, cy - 120]]);
      const tilted = await s.now();
      assert.ok(tilted.pitch > before.pitch + 15, 'two fingers did not tilt the view');
      assert.ok(Math.abs(tilted.roll) < 3, `the horizon is ${tilted.roll.toFixed(1)}° off level`);
      await s.shot('tilted');
      // The modes and the place menu, without the Camera panel or a keyboard.
      await s.page.getByRole('button', { name: /Choose camera mode/ }).tap();
      await s.page.getByRole('radio', { name: /Auto/ }).waitFor();
      await s.shot('modes');
      await s.page.getByRole('button', { name: 'Return to orbit' }).tap();
      await s.page.waitForFunction(() => window.camNow().context === 'orbit' && !window.camNow().flying);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy, id: 0 }] });
      await s.page.waitForTimeout(800);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await s.page.getByRole('button', { name: 'Explore here' }).waitFor();
      await s.shot('menu');
      await s.page.getByRole('button', { name: 'Explore here' }).tap();
      await s.page.waitForFunction(() => window.cosmo && window.renderer.cameraController.surfacePivot && !window.renderer.cameraController.flight);
      await s.settle(2000);
      await fingers([[cx, cy]], [[cx + 120, cy]]);
      assert.equal((await s.now()).context, 'spot');
      await s.shot('explore-here');
      return result;
    } catch (e) { await s.shot('failure').catch(() => {}); throw e; } finally { Object.assign(result, await s.close()); }
  },

  async vehicle(name, scene) {
    const s = await open(name, scene), [cx, cy] = s.centre, result = {};
    try {
      await s.page.evaluate(v => window.cosmo.gotoObject(v), scene.vehicle);
      await s.settle(3000);
      await s.drag([cx, cy], [cx + 200, cy + 60]);
      await s.drag([cx, cy], [cx + 160, cy]);
      await s.drag([cx, cy], [cx - 120, cy]);
      const level = await s.now();
      assert.equal(level.context, 'object');
      assert.equal(level.tracked, scene.vehicle);
      assert.ok(Math.abs(level.roll) < 3, `the horizon is ${level.roll.toFixed(1)}° off level`);
      await s.shot('level');
      let from = await s.mark();
      await s.wheel(3); await s.wheel(-3);
      await s.drag([cx, cy], [cx + 120, cy - 20], { button: 'right' });
      assert.equal((await s.now()).tracked, scene.vehicle, 'looking around let go of the vehicle');
      result.around = checkMotion(await s.since(from), 'around the vehicle');
      result.still = await checkStill(s, 'following the vehicle', { rate: scene.rate, seconds: 6, anchored: false });
      assert.ok(Math.abs((await s.now()).roll) < 4, 'following the vehicle tipped the horizon');
      // Away over the ground, and back.
      from = await s.mark();
      await s.page.keyboard.down('KeyS'); await s.page.waitForTimeout(700); await s.page.keyboard.up('KeyS');
      assert.equal((await s.settle()).context, 'ground');
      assert.equal((await s.now()).tracked, scene.body);
      result.away = checkMotion(await s.since(from), 'leaving the vehicle');
      await s.page.keyboard.press('m');
      await s.page.getByRole('button', { name: `Back to ${scene.vehicle}` }).click();
      await s.page.waitForFunction(v => window.camNow().tracked === v && !window.camNow().flying, scene.vehicle);
      await s.shot('back');
      return result;
    } catch (e) { await s.shot('failure').catch(() => {}); throw e; } finally { Object.assign(result, await s.close()); }
  },

  /** The same input with Auto on and off ends in the same pose. */
  async orbiter(name, scene) {
    const s = await open(name, scene), [cx, cy] = s.centre, result = {};
    try {
      const ends = [];
      for (const frame of ['free-orbit', 'auto']) {
        await s.page.evaluate(([f, v]) => { window.cosmo.setFrame(f); window.cosmo.gotoObject(v); }, [frame, scene.vehicle]);
        await s.settle(1500);
        await s.drag([cx, cy], [cx + 180, cy + 40]);
        await s.wheel(-4); await s.wheel(6);
        await s.settle(1500);
        const end = await s.now();
        assert.equal(end.context, 'orbit', 'Auto took a spacecraft in orbit for something on the ground');
        assert.equal(end.tracked, scene.vehicle);
        ends.push(await s.page.evaluate(v => {
          const r = window.renderer, bm = r.getBodyMesh(v);
          return { offset: r.camera.position.clone().sub(bm.position).divideScalar(r.scaleFactor).toArray(), q: r.camera.quaternion.toArray() };
        }, scene.vehicle));
      }
      // Browser input lands on different frames in the two runs, so damping differs a little.
      const range = Math.hypot(...ends[0].offset);
      result.offsetDifference = distance(ends[0].offset, ends[1].offset) / range;
      result.turnDifference = angle(ends[0].q, ends[1].q);
      assert.ok(result.offsetDifference < 0.25 && result.turnDifference < 12, `Auto orbits a spacecraft differently: ${JSON.stringify(result)}`);
      await s.shot('orbit');
      return result;
    } catch (e) { await s.shot('failure').catch(() => {}); throw e; } finally { Object.assign(result, await s.close()); }
  },
};

let failed = 0;
for (const name of chosen) {
  const scene = SCENES[name];
  try {
    report.scenes[name] = { passed: true, ...await RUN[scene.kind](name, scene) };
    console.log('✓', name, JSON.stringify(report.scenes[name]));
  } catch (error) {
    failed++;
    report.scenes[name] = { passed: false, error: error.message };
    console.error('✗', name, error.message);
  }
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
}
await browser.close();
if (failed) process.exitCode = 1;
