#!/usr/bin/env node
// Browser checks of scripts/capture.mjs (#494, docs/capture.md): what is in the
// pictures, what the JSON says, and how a capture fails. Needs
// `npm run build:capture`, the LFS test kernels and textures/titan.dds.
// Pictures are kept in CAPTURE_TEST_DIR. Run with `npm run test:capture`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { lookAtCameraToTarget } from '@cosmolabe/core';
import { createHeritageSpice } from '@cosmolabe/frames';
import { sha256 } from './lib/capture/output.mjs';
import { validateRequest } from './lib/capture/request.mjs';
import { capture } from './lib/capture/run.mjs';

const OUT = resolve(process.env.CAPTURE_TEST_DIR ?? 'apps/viewer/test-screenshots/capture');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const FIXTURES = 'apps/viewer/test-catalogs/fixtures/capture';
const EPOCH = '2026-03-20T12:00:00.000Z';

// ── Running the command ─────────────────────────────────────────────────────

/** Processes carrying `mark` in their environment: this capture's, whoever their parent is now. */
function processesOf(mark) {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => {
    try { return readFileSync(`/proc/${pid}/environ`, 'latin1').includes(mark); } catch { return false; }
  }).map(Number);
}
const executable = pid => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return ''; } };
const gone = async mark => {
  for (let i = 0; i < 40; i++) {
    if (!processesOf(mark).length) return true;
    await new Promise(done => setTimeout(done, 50));
  }
  return false;
};

/** Run the command as a host would. `during(child, mark)` runs once stderr matches `when`. */
function run(args, { input, when, during } = {}) {
  const mark = `COSMOLABE_CAPTURE_TEST=${randomUUID()}`;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['scripts/capture.mjs', ...args], { env: { ...process.env, COSMOLABE_CAPTURE_TEST: mark.split('=')[1] } });
    let stdout = '', stderr = '', acted = false;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => {
      stderr += d;
      if (during && !acted && when.test(stderr)) { acted = true; during(child, mark); }
    });
    child.on('error', fail);
    child.on('close', async code => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* reported by the caller's assertions */ }
      done({ code, json, stdout, stderr, clean: await gone(mark) });
    });
    child.stdin.end(input ?? '');
  });
}
const outOf = name => join(OUT, `${name}.png`);
const sidecarOf = name => JSON.parse(readFileSync(join(OUT, `${name}.json`), 'utf8'));

async function succeed(name, args, options) {
  const r = await run([...args, '--out', outOf(name)], options);
  assert.equal(r.code, 0, `${name}: ${r.stdout}\n${r.stderr}`);
  assert.ok(r.clean, `${name} left processes running`);
  const png = readFileSync(outOf(name)), sidecar = sidecarOf(name);
  assert.equal(sidecar.image.sha256, sha256(png));
  assert.equal(r.json.image.sha256, sidecar.image.sha256);
  return { ...r, png, sidecar, image: await pixels(png) };
}
/** Exit code, one JSON object on stdout, no file of any kind, nothing left running. */
async function refuse(name, code, error, args, options) {
  const r = await run([...args, '--out', outOf(name)], options);
  assert.equal(r.code, code, `${name}: ${r.stdout}\n${r.stderr}`);
  assert.equal(r.json?.status, 'failed');
  assert.equal(r.json.error.code, error);
  assert.deepEqual(readdirSync(OUT).filter(f => f.startsWith(`${name}.`)), [], `${name} left files`);
  assert.ok(r.clean, `${name} left processes running`);
  return r.json.error;
}
const request = (name, value, options) => succeed(name, [value.mode, '--request', '-'], { ...options, input: JSON.stringify(value) });
const refuseRequest = (name, code, error, value, options) => refuse(name, code, error, [value.mode, '--request', '-'], { ...options, input: JSON.stringify(value) });

// ── Reading the pictures ────────────────────────────────────────────────────

async function pixels(png) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const COLOURS = { Anchor: [1, 1, 1], Red: [1, 0, 0], Green: [0, 1, 0], Blue: [0, 0, 1], Yellow: [1, 1, 0], Cyan: [0, 1, 1] };
/** Centre of all pixels of one sphere's colour, with (0, 0) the outer corner of the top-left pixel. */
function centre({ data, width, height }, colour, atLeast = 20) {
  let n = 0, x = 0, y = 0;
  for (let i = 0; i < width * height; i++) {
    const rgb = [data[4 * i], data[4 * i + 1], data[4 * i + 2]];
    const max = Math.max(...rgb);
    if (max < 60 || !rgb.every((v, k) => (colour[k] ? v > 0.7 * max : v < 0.4 * max))) continue;
    n++; x += i % width + 0.5; y += Math.floor(i / width) + 0.5;
  }
  return n >= atLeast ? [x / n, y / n] : null;
}
/** Largest channel difference, and the share of pixels that differ by more than 2. */
function difference(a, b) {
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  let max = 0, changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    max = Math.max(max, d);
    if (d > 2) changed++;
  }
  return { max, changed: changed / (a.width * a.height) };
}
const near = (actual, expected, tolerance, what) => {
  assert.ok(actual, `${what} is not in the picture`);
  const off = Math.hypot(actual[0] - expected[0], actual[1] - expected[1]);
  assert.ok(off <= tolerance, `${what}: at ${actual.map(v => v.toFixed(2))}, computed ${expected.map(v => v.toFixed(2))} (${off.toFixed(3)} px)`);
  return off;
};

// ── The coloured spheres, computed here from the catalog and nothing else ───

const spheres = JSON.parse(readFileSync(`${FIXTURES}/spheres.json`, 'utf8'));
/** Sphere centres in the catalog's ECLIPJ2000 axes, `days` after the default time. */
function placesAt(days = 0) {
  const at = Object.fromEntries(spheres.items.filter(i => i.name in COLOURS && i.trajectory.position).map(i => [i.name, i.trajectory.position]));
  // Cyan circles Anchor once a day in the YZ plane: inclination 90°, node on +Y, 200° past it at the epoch.
  const a = (200 + 360 * days) * Math.PI / 180;
  at.Cyan = [0, 1000 * Math.cos(a), 1000 * Math.sin(a)];
  return at;
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const OBLIQUITY = 84381.448 / 3600 * Math.PI / 180;
/** Ecliptic to equatorial (J2000). */
const toJ2000 = ([x, y, z]) => [x, Math.cos(OBLIQUITY) * y - Math.sin(OBLIQUITY) * z, Math.sin(OBLIQUITY) * y + Math.cos(OBLIQUITY) * z];
/** Pixel of `p` for a camera at `eye` with unit image axes given in the same frame. */
const project = (p, { eye, right, down, focal, centre: c }) => {
  const d = p.map((v, i) => v - eye[i]);
  const depth = dot(d, cross(right, down));
  return [c[0] + focal[0] * dot(d, right) / depth, c[1] + focal[1] * dot(d, down) / depth];
};

const exposure = (edit = {}) => ({
  version: 1, mode: 'instrument', catalog: `${FIXTURES}/spheres.json`, exposure: { utc: EPOCH }, target: 'Anchor',
  camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [2000, 2000], principalPointPx: [512, 512], source: 'ideal pinhole' },
  pose: { source: 'explicit', frame: 'J2000', center: 'Anchor', positionKm: [10000, 0, 0], cameraToFrame: [0.5, -0.5, -0.5, 0.5] },
  timeoutS: 60, ...edit,
});
// Looking along −X of J2000 with its +Z up: image right is +Y, image down is −Z.
const EXPLICIT = { eye: [10000, 0, 0], right: [0, 1, 0], down: [0, 0, -1], focal: [2000, 2000], centre: [512, 512] };
const checkSpheres = (image, places, camera, transform, names = Object.keys(COLOURS)) =>
  Math.max(...names.map(name => near(centre(image, COLOURS[name]), project(transform(places[name]), camera), 0.5, name)));

// Each capture is one browser; the groups run beside each other to finish sooner.
const parallel = { concurrency: 2, timeout: 240_000 };

function crop({ data, width, height }, [x, y], radius) {
  const left = Math.max(0, Math.round(x) - radius), top = Math.max(0, Math.round(y) - radius);
  const w = Math.min(width, left + 2 * radius) - left, h = Math.min(height, top + 2 * radius) - top;
  const out = Buffer.alloc(w * h * 4);
  for (let row = 0; row < h; row++) data.copy(out, row * w * 4, ((top + row) * width + left) * 4, ((top + row) * width + left + w) * 4);
  return { data: out, width: w, height: h, left, top };
}

/**
 * Images projected onto the face of a ball that the "Close" viewpoint sees, each on its own patch
 * of a ring 20° out. The viewer renders four occlusion maps per frame and draws eight images.
 */
const DRAPES = { eight: 8, nine: 9, lost: 1, past: 1, unplaced: 1 };
const patchOf = (i, count) => {
  const around = 2 * Math.PI * i / count, out = 20 * Math.PI / 180;
  return [1000 * Math.cos(out), 1000 * Math.sin(out) * Math.cos(around), 1000 * Math.sin(out) * Math.sin(around)];
};
function drapeItem(kind, address) {
  const count = DRAPES[kind];
  // `past` is meant for the catalog's own time, not the capture's, and its file does not exist.
  const [startTime, endTime] = kind === 'past' ? ['2026-03-18T00:00:00Z', '2026-03-18T02:00:00Z'] : ['2026-03-20T11:00:00Z', '2026-03-20T13:00:00Z'];
  return { name: 'Camera', center: 'Ball', startTime: '2026-03-01T00:00:00Z', endTime: '2026-04-01T00:00:00Z',
    trajectoryFrame: { type: 'BodyFixed', body: 'Ball' }, bodyFrame: { type: 'BodyFixed', body: 'Ball' }, label: { visible: false },
    geometry: { type: 'Observations', coverage: { kind: 'disk', subObsLatLon: [0, 0], distanceKm: 1500 },
      groups: Array.from({ length: count }, (_, i) => {
        const positionKm = patchOf(i, count).map(v => 2.5 * v);
        return { startTime, endTime, recordId: `image-${i}`, image: {
          url: address(i), show: 'observation', provenance: 'simulated',
          camera: { widthPx: 64, heightPx: 64, focalLengthPx: [480, 480], principalPointPx: [32, 32], calibrationSource: 'synthetic pinhole (test)' },
          acquisition: kind === 'unplaced' ? { source: 'spice', observer: 'NOBODY', instrumentFrame: 'NOWHERE' }
            : { source: 'explicit', positionKm, cameraToTarget: lookAtCameraToTarget(positionKm, [0, 0, 0], [0, 0, 1]) },
        } };
      }) } };
}
/** How many of the ring's patches are green in a 640 × 480 picture from "Close" (2000 km out on +X, 60° high). */
function greenPatches({ data, width, height }, count) {
  const focal = height / 2 / Math.tan(30 * Math.PI / 180);
  return Array.from({ length: count }, (_, i) => patchOf(i, count)).filter(([x, y, z]) => {
    const at = 4 * (Math.round(height / 2 - focal * z / (2000 - x)) * width + Math.round(width / 2 + focal * y / (2000 - x)));
    return data[at + 1] > 60 && data[at + 1] > 1.5 * data[at] && data[at + 1] > 1.5 * data[at + 2];
  }).length;
}

/** Catalogs, imagery tiles and projected images on another local origin, answering late, with errors, or never. */
async function tileSite() {
  const red = await sharp({ create: { width: 256, height: 256, channels: 3, background: { r: 230, g: 20, b: 20 } } }).png().toBuffer();
  const green = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 230, b: 20 } } }).png().toBuffer();
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const head = { 'Access-Control-Allow-Origin': '*' };
    const kind = pathname.split('/')[1].replace('.json', '');
    if (searchParams.get('key') !== 'SECRET') return void res.writeHead(403, head).end();
    if (pathname === '/drapes.json') {
      const drapes = searchParams.get('drapes');
      return void res.writeHead(200, { ...head, 'Content-Type': 'application/json' }).end(JSON.stringify({ name: drapes,
        defaultTime: drapes === 'past' ? '2026-03-18T01:00:00Z' : EPOCH, require: ['ball.json?key=SECRET'],
        items: [drapeItem(drapes, i => `${origin}/${drapes}/${i}.png?key=SECRET`)] }));
    }
    if (pathname.endsWith('.json')) {
      return void res.writeHead(200, { ...head, 'Content-Type': 'application/json' }).end(JSON.stringify({ name: kind, items: [
        { name: 'Close', type: 'Viewpoint', center: 'Ball', eye: [2000, 0, 0], target: [0, 0, 0], up: [0, 0, 1] },
        { name: 'Sun', class: 'star', trajectory: { type: 'FixedPoint', position: [149597870, 0, 0] }, geometry: { type: 'Globe', radius: 695000 } },
        { name: 'Ball', class: 'moon', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, rotationModel: { type: 'Fixed', quaternion: [1, 0, 0, 0], inertialFrame: 'ECLIPJ2000' },
          geometry: { type: 'Globe', radius: 1000, ...(kind === 'ball' ? {} : { imagery: [{ name: 'Red', url: `${origin}/${kind}/{z}/{y}/{x}.png?key=SECRET`, levels: 4 }] }) } },
      ] }));
    }
    if (kind === 'hung') return;
    if (kind in DRAPES) return void setTimeout(() => (['lost', 'past'].includes(kind) ? res.writeHead(404, head).end() : res.writeHead(200, { ...head, 'Content-Type': 'image/png' }).end(green)), 400);
    if (kind === 'broken') return void res.writeHead(500, head).end();
    setTimeout(() => res.writeHead(200, { ...head, 'Content-Type': 'image/png' }).end(red), 400);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, catalog: name => (name in DRAPES ? `${origin}/drapes.json?drapes=${name}&key=SECRET` : `${origin}/${name}.json?key=SECRET`), close: () => { server.closeAllConnections(); return new Promise(done => server.close(done)); } };
}

// ── The checks ──────────────────────────────────────────────────────────────

describe('scripts/capture.mjs', { concurrency: 2 }, () => {
  describe('scene pictures', parallel, () => {
    const scene = extra => ['scene', '--catalog', 'apps/viewer/test-catalogs/earth-moon.json', '--utc', '2024-07-04T00:00:00Z', '--viewpoint', 'Lunar Orbit', ...extra];
    let plain;
    before(async () => { plain = await succeed('scene-earth-moon', scene([])); });

    it('has the default size, the requested clock and the named viewpoint', () => {
      const { sidecar, image } = plain;
      assert.deepEqual([image.width, image.height], [1600, 900]);
      assert.equal(sidecar.kind, 'scene');
      assert.equal(sidecar.status, 'complete');
      assert.equal(sidecar.epoch.actual.utc, '2024-07-04T00:00:00.000Z');
      // "Lunar Orbit" is 900 000 km from Earth's centre at 35° north, 0° east.
      const [x, y, z] = sidecar.camera.positionKm;
      assert.ok(Math.abs(Math.hypot(x, y, z) - 900_000) < 1);
      assert.ok(Math.abs(Math.asin(z / 900_000) * 180 / Math.PI - 35) < 1e-6);
      assert.equal(sidecar.catalog.sha256, sha256(readFileSync('apps/viewer/test-catalogs/earth-moon.json')));
      assert.match(sidecar.viewer.commit, /^[0-9a-f]{40}$/);
      assert.ok(sidecar.browser.graphics.renderer && sidecar.display.exposure.mode && sidecar.timingsMs.total > 0);
    });

    it('draws panels only with --chrome', async () => {
      const { image, sidecar } = await succeed('scene-earth-moon-chrome', scene(['--chrome']));
      assert.equal(sidecar.request.image.chrome, true);
      // The timeline fills the foot of the window.
      const lit = ({ data, width, height }) => {
        let n = 0;
        for (let i = width * (height - 40); i < width * height; i++) if (Math.max(data[4 * i], data[4 * i + 1], data[4 * i + 2]) > 12) n++;
        return n / (width * 40);
      };
      assert.ok(lit(image) > 0.2, `panels cover ${lit(image)} of the foot`);
      assert.ok(lit(plain.image) < 0.01, `without panels ${lit(plain.image)} of the foot is lit`);
    });

    it('puts bodies where the viewpoint and the clock say, at another size', async () => {
      const focal = 450 / Math.tan(30 * Math.PI / 180) * (600 / 900);
      const camera = { eye: [10000, 0, 0], right: [0, 1, 0], down: [0, 0, -1], focal: [focal, focal], centre: [400, 300] };
      for (const [name, utc, days] of [['scene-spheres', EPOCH, 0], ['scene-spheres-later', '2026-03-20T15:00:00Z', 0.125]]) {
        const { image } = await succeed(name, ['scene', '--catalog', `${FIXTURES}/spheres.json`, '--utc', utc, '--viewpoint', 'Front', '--size', '800x600']);
        // Labels are drawn beside the spheres in the same colours; look close to each one.
        for (const colour of ['Anchor', 'Green', 'Cyan']) {
          const at = project(placesAt(days)[colour], camera);
          const box = crop(image, at, 5);
          const found = centre(box, COLOURS[colour], 8);
          near(found && [found[0] + box.left, found[1] + box.top], at, 0.75, colour);
        }
      }
    });

    it('has the leap second as its own second', async () => {
      const { sidecar } = await succeed('scene-leap-second', ['scene', '--catalog', `${FIXTURES}/spheres.json`, '--utc', '2016-12-31T23:59:60.5Z', '--viewpoint', 'Front', '--size', '320x240']);
      assert.equal(sidecar.epoch.actual.utc, '2016-12-31T23:59:60.500Z');
    });

    it('repeats a view from its link without opening the link’s site', async () => {
      const { positionKm: position, targetKm: target, up, fovDeg: fov } = plain.sidecar.camera;
      const state = { version: 1, catalog: { catalog: 'test-catalogs/earth-moon' }, time: { kind: 'fixed', source: 'ET', et: plain.sidecar.epoch.actual.et },
        view: { kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Earth', camera: { position, target, up, fov } },
        navigation: { selected: null, tracked: 'Earth', lookAt: null, mode: 'free-orbit' }, playback: { playing: true, rate: 100 }, display: {} };
      const link = new URL('https://viewer.invalid/app/');
      link.search = new URLSearchParams({ catalog: 'test-catalogs/earth-moon', view: JSON.stringify(state) });
      const { sidecar, stderr, image } = await succeed('scene-view-link', ['scene', '--view-link', link.href]);
      assert.ok(difference(plain.image, image).changed < 1e-3, 'the link shows another picture');
      assert.equal(sidecar.epoch.actual.et, state.time.et);
      sidecar.camera.positionKm.forEach((v, i) => assert.ok(Math.abs(v - position[i]) < 1e-3));
      assert.doesNotMatch(stderr + JSON.stringify(sidecar), /viewer\.invalid/);
    });
  });

  describe('synthetic exposures', parallel, () => {
    let first;
    before(async () => { first = await request('exposure-spheres', exposure({ ids: { request: 'req-17', run: 'run-3', observation: 'obs-42' } })); });

    it('puts every sphere within half a pixel of its computed place, unflipped and unrolled', t => {
      const worst = checkSpheres(first.image, placesAt(), EXPLICIT, toJ2000);
      t.diagnostic(`largest error ${worst.toFixed(3)} px`);
      // The layout must not pass with an axis flipped, or turned by any quarter.
      const flips = { mirrored: { right: [0, -1, 0] }, 'upside down': { down: [0, 0, 1] }, 'rolled 90°': { right: [0, 0, -1], down: [0, -1, 0] } };
      for (const [name, axes] of Object.entries(flips)) {
        const camera = { ...EXPLICIT, ...axes };
        const wrong = p => { const d = p.map((v, i) => v - camera.eye[i]); const depth = -d[0]; return [512 + 2000 * dot(d, camera.right) / depth, 512 + 2000 * dot(d, camera.down) / depth]; };
        const at = wrong(toJ2000(placesAt().Red)), found = centre(first.image, COLOURS.Red);
        assert.ok(Math.hypot(at[0] - found[0], at[1] - found[1]) > 100, `${name} would pass`);
      }
    });

    it('is the detector’s size, opaque, labelled synthetic, and carries the IDs', () => {
      const { image, sidecar } = first;
      assert.deepEqual([image.width, image.height], [1024, 1024]);
      for (let i = 3; i < image.data.length; i += 4) assert.equal(image.data[i], 255);
      assert.equal(sidecar.kind, 'synthetic-instrument');
      assert.deepEqual(sidecar.ids, { request: 'req-17', run: 'run-3', observation: 'obs-42' });
      const limits = sidecar.limitations.join(' ');
      for (const word of ['Synthetic and geometric', 'radiometry', 'noise', 'detector electronics', '#194']) assert.ok(limits.includes(word), word);
      assert.equal(sidecar.pose.source, 'explicit');
      assert.equal(sidecar.pose.correction, 'NONE');
    });

    it('draws the same request the same, whatever the clock did in between', async t => {
      const again = await request('exposure-again', exposure());
      const repeat = difference(first.image, again.image);
      t.diagnostic(`repeat: largest channel difference ${repeat.max}, ${(repeat.changed * 100).toFixed(4)} % of pixels over 2`);
      assert.ok(repeat.max <= 8 && repeat.changed < 1e-4, JSON.stringify(repeat));
      const moved = await capture(validateRequest(exposure()), {
        out: outOf('exposure-moved-clock'), overwrite: false, signal: new AbortController().signal, log: () => {},
        onPage: page => page.evaluate(async () => {
          const { control } = globalThis.cosmolabeCapture.viewer();
          control.setTime({ kind: 'calendar', text: '2026-03-21T02:00:00Z' });
          control.setTimeRate(3600);
          control.setPlaying(true);
          await new Promise(done => setTimeout(done, 500));
        }),
      });
      assert.equal(moved.epoch.actual.utc, EPOCH);
      const after = difference(first.image, await pixels(readFileSync(outOf('exposure-moved-clock'))));
      assert.ok(after.max <= 8 && after.changed < 1e-4, JSON.stringify(after));
    });

    it('changes with the time, the pose and the field of view, each to its computed place', async () => {
      const changes = {
        time: [{ exposure: { utc: '2026-03-20T15:00:00Z' } }, placesAt(0.125), EXPLICIT],
        pose: [{ pose: { ...exposure().pose, positionKm: [10000, 300, -200] } }, placesAt(), { ...EXPLICIT, eye: [10000, 300, -200] }],
        fov: [{ camera: { widthPx: 900, heightPx: 700, fovDeg: [30, 24] } }, placesAt(),
          { ...EXPLICIT, focal: [450 / Math.tan(15 * Math.PI / 180), 350 / Math.tan(12 * Math.PI / 180)], centre: [450, 350] }],
      };
      for (const [name, [edit, places, camera]] of Object.entries(changes)) {
        const { image } = await request(`exposure-new-${name}`, exposure(edit));
        checkSpheres(image, places, camera, toJ2000, name === 'fov' ? ['Anchor', 'Red', 'Green', 'Yellow', 'Cyan'] : undefined);
        if (name !== 'fov') assert.ok(difference(first.image, image).changed > 1e-4, `${name} changed nothing`);
      }
    });

    it('draws an off-centre camera with unequal focal lengths, and a spacecraft with a mounted one', async () => {
      const camera = { ...EXPLICIT, focal: [1700, 2100], centre: [610.25, 455.5] };
      const { image } = await request('exposure-off-centre', exposure({ camera: { widthPx: 1100, heightPx: 960, focalLengthPx: camera.focal, principalPointPx: camera.centre } }));
      checkSpheres(image, placesAt(), camera, toJ2000);
      // The same camera as the first exposure, stated as a turned spacecraft 100 km away.
      // Body axes: a quarter turn about J2000 +Z. Camera to body undoes it; the offset is body-fixed.
      const h = Math.SQRT1_2;
      const { image: mounted } = await request('exposure-spacecraft', exposure({ pose: { source: 'spacecraft', frame: 'J2000', center: 'Anchor', positionKm: [9900, 0, 0],
        bodyToFrame: [h, 0, 0, h], mounting: { cameraToBody: [h, -h, 0, 0], offsetKm: [0, -100, 0] } } }));
      checkSpheres(mounted, placesAt(), EXPLICIT, toJ2000);
    });
  });

  describe('Cassini NAC exposure N1467426187 of Titan', parallel, () => {
    const UTC = '2004-07-02T01:58:32.775Z', FOCAL = 2003.44 / 0.012;
    const cassini = (pose, camera = {}) => ({
      version: 1, mode: 'instrument', catalog: `${FIXTURES}/cassini-titan.json`, exposure: { utc: UTC }, target: 'Titan',
      camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [FOCAL, FOCAL], principalPointPx: [512, 512], source: 'cas_iss_v10.ti', ...camera },
      pose, ids: { observation: 'co-iss-n1467426187' }, timeoutS: 90,
    });
    const SPICE_POSE = { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC', cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' };
    let spice, et;
    before(async () => {
      spice = await createHeritageSpice();
      for (const path of JSON.parse(readFileSync(`${FIXTURES}/cassini-titan.json`, 'utf8')).spiceKernels) {
        const bytes = readFileSync(join(FIXTURES, path));
        await spice.furnish({ type: 'buffer', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), filename: path.split('/').at(-1) });
      }
      et = spice.str2et(UTC);
    });
    /** Titan's centre on the detector straight from SPICE: samples and lines increase with decreasing NAC X and Y. */
    function titan(abcorr, [cx, cy]) {
      const { position: [x, y, z] } = spice.spkpos('TITAN', et, 'CASSINI_ISS_NAC', abcorr, 'CASSINI');
      const range = Math.hypot(x, y, z);
      return { centre: [cx - FOCAL * x / z, cy - FOCAL * y / z], radiusPx: FOCAL * Math.tan(Math.asin(2575 / range)) };
    }
    /** Where each row first leaves black space, to sub-pixel, on the sunlit limb. */
    function limb(image, guess, radiusPx) {
      const points = [];
      const value = (x, y) => image.data[4 * (y * image.width + x)];
      for (let k = 0; k < 720; k++) {
        const a = k * Math.PI / 360, u = [Math.cos(a), Math.sin(a)];
        // Out from the disc along a radius: the half-brightness point of the last edge.
        const sample = r => {
          const x = guess[0] + r * u[0] - 0.5, y = guess[1] + r * u[1] - 0.5, i = Math.floor(x), j = Math.floor(y);
          if (i < 0 || j < 0 || i + 1 >= image.width || j + 1 >= image.height) return null;
          const fx = x - i, fy = y - j;
          return (1 - fy) * ((1 - fx) * value(i, j) + fx * value(i + 1, j)) + fy * ((1 - fx) * value(i, j + 1) + fx * value(i + 1, j + 1));
        };
        const inside = sample(radiusPx - 4), outside = sample(radiusPx + 8);
        if (inside === null || outside === null || inside < 40 || outside > 12) continue;
        for (let r = radiusPx + 8; r > radiusPx - 4; r -= 0.05) if (sample(r) > inside / 2) { points.push([guess[0] + r * u[0], guess[1] + r * u[1]]); break; }
      }
      return points;
    }
    /** Least-squares centre of a circle of known radius. */
    function fitCentre(points, radiusPx, start) {
      let [x, y] = start;
      for (let step = 0; step < 50; step++) {
        let a = 0, b = 0, c = 0, p = 0, q = 0;
        for (const [px, py] of points) {
          const d = Math.hypot(px - x, py - y), ux = (px - x) / d, uy = (py - y) / d, e = d - radiusPx;
          a += ux * ux; b += ux * uy; c += uy * uy; p += ux * e; q += uy * e;
        }
        const det = a * c - b * b;
        x += (c * p - b * q) / det; y += (a * q - b * p) / det;
      }
      return [x, y];
    }
    async function check(t, name, value, abcorr, centrePx) {
      const { image, sidecar } = await request(name, value);
      const expected = titan(abcorr, centrePx);
      // Start 3 px off, so the answer comes from the picture and not from the guess.
      const start = [expected.centre[0] + 2, expected.centre[1] - 2];
      const points = limb(image, start, expected.radiusPx);
      assert.ok(points.length > 40, `${name}: only ${points.length} limb points`);
      const off = near(fitCentre(points, expected.radiusPx, start), expected.centre, 0.75, `${name}: Titan`);
      t.diagnostic(`${name}: Titan’s centre at ${expected.centre.map(v => v.toFixed(2))}, drawn ${off.toFixed(3)} px away (${points.length} limb points)`);
      return sidecar;
    }

    it('is drawn from the reconstructed kernels', async t => {
      const { image, sidecar } = await request('cassini-nac-titan', cassini(SPICE_POSE));
      assert.deepEqual([image.width, image.height], [1024, 1024]);
      assert.equal(sidecar.epoch.actual.utc, UTC);
      assert.equal(sidecar.pose.correction, 'LT+S');
      assert.equal(sidecar.catalog.files.length, 1);
      // The NAC frame holds only part of the disc; the same camera with a larger detector holds all of it.
      const wide = { widthPx: 2400, heightPx: 2400, principalPointPx: [1200, 1200] };
      // It must be the NAC frame's own picture, moved by the change of principal point.
      await check(t, 'cassini-nac-titan-wide', cassini(SPICE_POSE, wide), 'LT+S', [1200, 1200]);
      const all = await pixels(readFileSync(outOf('cassini-nac-titan-wide')));
      const same = difference(image, crop(all, [1200, 1200], 512));
      assert.ok(same.changed < 0.01, `the NAC frame is not the middle of the larger one: ${JSON.stringify(same)}`);
    });

    it('is drawn from the catalog’s own sensor, with its pointing source recorded', async t => {
      const wide = { widthPx: 2400, heightPx: 2400, principalPointPx: [1200, 1200] };
      const sidecar = await check(t, 'cassini-nac-titan-sensor', cassini({ source: 'sensor', sensor: 'ISS NAC' }, wide), 'NONE', [1200, 1200]);
      assert.equal(sidecar.pose.source, 'sensor');
      assert.match(sidecar.pose.pointing, /^SPICE attitude/);
    });

    it('is refused where the kernels have no coverage', async () => {
      const error = await refuseRequest('cassini-no-coverage', 3, 'unavailable', { ...cassini(SPICE_POSE), exposure: { utc: '2004-08-15T00:00:00Z' } });
      assert.ok(error.missing.length);
    });
  });

  describe('streamed surfaces', parallel, () => {
    it('waits for the published Moon terrain, for a scene and for a detector', async () => {
      const catalog = `${FIXTURES}/moon-terrain.json`;
      const scene = await succeed('terrain-scene', ['scene', '--catalog', catalog, '--utc', EPOCH, '--viewpoint', 'Sunlit side', '--size', '1000x700', '--timeout', '120']);
      assert.equal(scene.sidecar.status, 'complete');
      const { catalog: recorded, data } = scene.sidecar;
      assert.equal(recorded.sha256, sha256(readFileSync(catalog)));
      const terrain = data.find(d => d.dataset === 'cube-terrain/moon-terrain-cube');
      assert.ok(terrain && terrain.revision !== 'unknown', JSON.stringify(data));
      // Drawn from the published build unless this machine has its own copy.
      if (terrain.source === 'hosted') assert.notEqual(recorded.effectiveSha256, recorded.sha256);
      const h = Math.SQRT1_2;
      const detector = await request('terrain-exposure', { version: 1, mode: 'instrument', catalog, exposure: { utc: EPOCH }, target: 'Moon',
        camera: { widthPx: 800, heightPx: 600, fovDeg: [40, 30] }, timeoutS: 120,
        pose: { source: 'explicit', frame: 'ECLIPJ2000', center: 'Moon', positionKm: [0, -2300, 0], cameraToFrame: [h, -h, 0, 0] } });
      assert.equal(detector.sidecar.status, 'complete');
      // Relief, which the smooth static globe behind the terrain does not have.
      const { stdev } = (await sharp(detector.png).stats()).channels[0];
      assert.ok(stdev > 2, `flat picture (${stdev})`);
    });

    it('waits for streamed mission kernels at the requested time, not the viewpoint’s own', async () => {
      // This viewpoint seeks to 2009-08-11 itself, while the kernels of the requested time are still loading.
      for (const utc of ['2009-09-20T06:00:00.000Z', '1998-12-05T00:00:00.000Z']) {
        const { sidecar } = await succeed(`kernels-${utc.slice(0, 4)}`, ['scene', '--catalog', 'apps/viewer/test-catalogs/cassini-mission.json', '--utc', utc,
          '--viewpoint', 'Saturn equinox (2009-08-11)', '--size', '800x500', '--timeout', '120', '--allow-missing', 'assets']);
        assert.equal(sidecar.epoch.actual.utc, utc);
      }
    });

    describe('imagery tiles from a slow server', { concurrency: 2 }, () => {
      let site;
      before(async () => { site = await tileSite(); });
      after(() => site.close());
      const args = (name, extra) => ['scene', '--catalog', site.catalog(name), '--utc', EPOCH, '--viewpoint', 'Close', '--size', '640x480', ...extra];

      it('are all in the picture, and no address keeps its query', async () => {
        const { image, sidecar, stdout, stderr } = await succeed('imagery-slow', args('slow', ['--timeout', '60']));
        assert.equal(sidecar.status, 'complete');
        const i = 4 * (240 * 640 + 320);
        assert.ok(image.data[i] > 2 * image.data[i + 1], 'the red tiles are not drawn');
        assert.doesNotMatch(stdout + stderr + JSON.stringify(sidecar), /SECRET/);
        assert.equal(sidecar.request.catalog, `${site.origin}/slow.json`);
        assert.match(sidecar.catalog.sha256, /^[0-9a-f]{64}$/);
      });
      it('stop the picture when they fail, unless imagery may be missing', async () => {
        const error = await refuse('imagery-broken', 3, 'unavailable', args('broken', ['--timeout', '60']));
        assert.ok(error.missing.some(m => m.kind === 'imagery'));
        assert.doesNotMatch(JSON.stringify(error), /SECRET/);
        const { sidecar } = await succeed('imagery-allowed', args('broken', ['--timeout', '60', '--allow-missing', 'imagery']));
        assert.equal(sidecar.status, 'degraded');
        assert.ok(sidecar.missing.length && sidecar.missing.every(m => m.kind === 'imagery'));
      });
      it('stop the picture when they never arrive', async () => {
        const error = await refuse('imagery-hung', 4, 'timed-out', args('hung', ['--timeout', '8']));
        assert.ok(error.missing.some(m => m.kind === 'imagery'), JSON.stringify(error));
      });
      it('projected on a body are all drawn before the picture is taken', async () => {
        const { image, sidecar, stdout, stderr } = await succeed('drapes-eight', args('eight', ['--timeout', '60']));
        assert.equal(sidecar.status, 'complete');
        assert.equal(greenPatches(image, 8), 8, 'some projected images are not drawn');
        // The requested catalog is recorded as such, not the one it requires and reads first.
        const own = await (await fetch(site.catalog('eight'))).text();
        assert.deepEqual([sidecar.catalog.path, sidecar.catalog.sha256, sidecar.catalog.effectiveSha256], [`${site.origin}/drapes.json`, sha256(own), sha256(own)]);
        assert.deepEqual(sidecar.catalog.files.map(f => f.path), [`${site.origin}/ball.json`, `${site.origin}/drapes.json`]);
        assert.deepEqual(sidecar.data, [{ dataset: null, source: site.origin, revision: 'unknown' }]);
        assert.doesNotMatch(stdout + stderr + JSON.stringify(sidecar), /SECRET/);
      });
      it('projected but not drawn yet stop the picture, though loaded', async () => {
        const late = capture(validateRequest({ version: 1, mode: 'scene', catalog: site.catalog('eight'), time: { utc: EPOCH }, view: { viewpoint: 'Close' }, image: { widthPx: 640, heightPx: 480 }, timeoutS: 60 }), {
          out: outOf('drapes-late'), overwrite: false, signal: new AbortController().signal, log: () => {},
          onPage: page => page.evaluate(async () => {
            // Hiding an image frees its occlusion map. Shown again for the last frame, half of them have no turn left in it.
            const { control } = globalThis.cosmolabeCapture.viewer();
            const show = visible => { for (const p of control.listObservationProjections()) control.setObservationProjection(p.id, { visible }); };
            show(false);
            for (let i = 0; i < 3; i++) await new Promise(done => requestAnimationFrame(done));
            const { draw } = globalThis.cosmolabeCapture;
            globalThis.cosmolabeCapture.draw = () => { show(true); return draw(); };
          }),
        });
        await assert.rejects(late, error => {
          assert.equal(error.code, 'draw-failed');
          assert.equal(error.missing.length, 4, JSON.stringify(error.missing));
          return error.missing.every(m => m.kind === 'imagery' && /not drawn yet/.test(m.message));
        });
        assert.equal(existsSync(outOf('drapes-late')), false);
      });
      it('projected but failed, misplaced or too many stop the picture, unless imagery may be missing', async () => {
        for (const [name, message] of [['lost', /404/], ['unplaced', /could not be placed/], ['nine', /draws at once/]]) {
          const error = await refuse(`drapes-${name}`, 3, 'unavailable', args(name, ['--timeout', '60']));
          assert.ok(error.missing.some(m => m.kind === 'imagery' && message.test(m.message)), JSON.stringify(error));
        }
        const { sidecar, image } = await succeed('drapes-allowed', args('nine', ['--timeout', '60', '--allow-missing', 'imagery']));
        assert.equal(sidecar.status, 'degraded');
        assert.deepEqual([sidecar.missing.length, greenPatches(image, 9)], [1, 8]);
      });
      it('projected for another time are not missed', async () => {
        const { sidecar } = await succeed('drapes-past', args('past', ['--timeout', '60']));
        assert.equal(sidecar.status, 'complete');
      });
    });
  });

  describe('failures leave no picture and nothing running', parallel, () => {
    const spheresScene = extra => ['scene', '--catalog', `${FIXTURES}/spheres.json`, '--utc', EPOCH, '--viewpoint', 'Front', '--size', '640x480', ...extra];
    const never = createServer(() => {});
    let hungCatalog, dir;
    before(async () => {
      await new Promise(done => never.listen(0, '127.0.0.1', done));
      dir = mkdtempSync(join(tmpdir(), 'capture-'));
      const edited = structuredClone(spheres);
      edited.items.find(i => i.name === 'Red').geometry.baseMap = `http://127.0.0.1:${never.address().port}/red.png`;
      hungCatalog = join(dir, 'hung.json');
      writeFileSync(hungCatalog, JSON.stringify(edited));
      edited.items.find(i => i.name === 'Red').geometry.baseMap = 'nowhere.png';
      writeFileSync(join(dir, 'lost.json'), JSON.stringify(edited));
    });
    after(async () => { never.closeAllConnections(); await new Promise(done => never.close(done)); rmSync(dir, { recursive: true, force: true }); });

    it('bad input is exit code 2, before any browser starts', async () => {
      const bad = [
        exposure({ exposure: { utc: 'yesterday' } }),
        exposure({ exposure: { utc: '2024-02-30T12:00:00Z' } }),
        exposure({ exposure: { utc: '2026-12-25T12:34:60Z' } }),
        exposure({ camera: { ...exposure().camera, radialK1: 1e-8 } }),
        exposure({ camera: { widthPx: 2048, heightPx: 64, fovDeg: [10, 0.3] } }),
        exposure({ pose: { source: 'explicit', frame: 'J2000', center: 'Anchor', positionKm: [10000, 0, 0] } }),
        exposure({ surprise: 1 }),
      ];
      await Promise.all(bad.map((value, i) => refuseRequest(`bad-${i}`, 2, 'invalid-request', value)));
    });
    it('what the scene does not have is exit code 3', async () => {
      const at = pose => exposure({ pose });
      const cases = {
        body: exposure({ target: 'Nibiru' }), departed: exposure({ target: 'Departed' }),
        center: at({ ...exposure().pose, center: 'Nibiru' }), frame: at({ ...exposure().pose, frame: 'IAU_NIBIRU' }),
        aimed: at({ source: 'sensor', sensor: 'Aimed camera' }), sensor: at({ source: 'sensor', sensor: 'Nothing' }),
        catalog: exposure({ catalog: `${FIXTURES}/nothing.json` }),
      };
      for (const [name, value] of Object.entries(cases)) {
        const error = await refuseRequest(`missing-${name}`, 3, 'unavailable', value);
        assert.ok(error.missing.length, name);
        if (name === 'aimed') assert.match(error.message, /only be aimed at its target/);
      }
      const viewpoint = await refuse('missing-viewpoint', 3, 'unavailable', ['scene', '--catalog', `${FIXTURES}/spheres.json`, '--utc', EPOCH, '--viewpoint', 'Behind']);
      assert.match(viewpoint.message, /Front/);
    });
    it('a missing texture is exit code 3, or a degraded picture when allowed', async () => {
      const args = ['scene', '--catalog', join(dir, 'lost.json'), '--utc', EPOCH, '--viewpoint', 'Front', '--size', '640x480'];
      const error = await refuse('texture-lost', 3, 'unavailable', args);
      assert.ok(error.missing.some(m => m.kind === 'assets' && m.name === 'Red'));
      const { sidecar } = await succeed('texture-allowed', [...args, '--allow-missing', 'assets']);
      assert.equal(sidecar.status, 'degraded');
      assert.deepEqual(sidecar.missing.map(m => m.name), ['Red']);
    });
    const hung = extra => ['scene', '--catalog', hungCatalog, '--utc', EPOCH, '--viewpoint', 'Front', '--size', '640x480', ...extra];
    it('running out of time is exit code 4', async () => {
      await refuse('timeout', 4, 'timed-out', hung(['--timeout', '6']));
      await refuse('timeout-at-once', 4, 'timed-out', spheresScene(['--timeout', '0.3']));
    });
    it('a killed browser is exit code 5', { skip: process.platform !== 'linux' && 'finds the browser through /proc' }, async () => {
      await refuse('killed', 5, 'draw-failed', hung(['--timeout', '60']), { when: /loading the catalog/, during: (child, mark) => {
        for (const pid of processesOf(mark)) if (pid !== child.pid && /chrom|headless/i.test(executable(pid))) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone with its parent */ }
      } });
    });
    it('an interruption is exit code 130', async () => {
      for (const signal of ['SIGINT', 'SIGTERM']) {
        await refuse(`stopped-${signal}`, 130, 'interrupted', hung(['--timeout', '60']), { when: /loading the catalog/, during: child => child.kill(signal) });
      }
    });
    it('an existing picture is kept unless --overwrite says otherwise', async () => {
      const path = outOf('kept');
      writeFileSync(path, 'mine');
      const r = await run([...spheresScene([]), '--out', path]);
      assert.equal(r.code, 2);
      assert.equal(readFileSync(path, 'utf8'), 'mine');
      assert.equal(existsSync(join(OUT, 'kept.json')), false);
      await succeed('kept', spheresScene(['--overwrite']));
    });
  });

  describe('a Python host', parallel, () => {
    it('runs the command and reads the picture and its JSON', async () => {
      const out = join(OUT, 'python-host.png');
      const child = spawn('python3', ['examples/capture-host/capture_host.py', out], { env: { ...process.env, PATH: `${resolve(process.execPath, '..')}:${process.env.PATH}` } });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      const code = await new Promise(done => child.on('close', done));
      assert.equal(code, 0, stderr);
      assert.deepEqual(JSON.parse(stdout), { size: [512, 512], kind: 'synthetic-instrument', status: 'complete', epoch: EPOCH, ids: { request: 'example-1' }, limitations: sidecarOf('python-host').limitations.length });
    });
  });
});
