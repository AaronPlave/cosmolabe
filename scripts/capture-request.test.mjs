// The capture request contract (#494, docs/capture.md): shorthand, checks and
// view links, and what is stripped from every address. No browser.
import { describe, expect, it } from 'vitest';
import { parseCommand, pinholeOf, readViewLink, validateRequest } from './lib/capture/request.mjs';
import { stripAddresses } from './lib/capture/run.mjs';

const scene = { version: 1, mode: 'scene', catalog: 'a.json', time: { utc: '2024-07-04T00:00:00Z' }, view: { viewpoint: 'Lunar Orbit' } };
const instrument = {
  version: 1, mode: 'instrument', catalog: 'scene.json', exposure: { utc: '2026-03-20T12:00:00.000Z' }, target: 'Moon',
  camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [2000, 2000], principalPointPx: [512, 512], source: 'ideal pinhole' },
  pose: { source: 'explicit', frame: 'J2000', center: 'Moon', positionKm: [10000, 0, 0], cameraToFrame: [0.5, -0.5, -0.5, 0.5] },
  ids: { request: 'req-17', run: 'run-3', observation: 'obs-42' },
};
const refusal = value => { try { validateRequest(value); } catch (e) { expect(e.exitCode).toBe(2); return e.message; } throw new Error('accepted'); };

describe('requests', () => {
  it('fills in the documented defaults', () => {
    expect(validateRequest(scene)).toEqual({ ...scene, image: { widthPx: 1600, heightPx: 900, chrome: false }, timeoutS: 180, allowMissing: [] });
    expect(validateRequest(instrument)).toEqual({ ...instrument, timeoutS: 180, allowMissing: [] });
  });
  it('is unchanged by a second pass, so a recorded request can be run again', () => {
    for (const value of [scene, instrument]) expect(validateRequest(validateRequest(value))).toEqual(validateRequest(value));
  });
  it('refuses rather than ignores what it does not know', () => {
    expect(refusal({ ...scene, version: 2 })).toMatch(/version 2/);
    expect(refusal({ ...scene, colour: 'red' })).toMatch(/"colour"/);
    expect(refusal({ ...scene, view: undefined })).toMatch(/view/);
    expect(refusal({ ...scene, time: { utc: '2024-07-04T00:00:00Z', et: 1 } })).toMatch(/exactly one/);
    expect(refusal({ ...scene, time: { utc: '2024-07-04T00:00:00+02:00' } })).toMatch(/UTC/);
    expect(refusal({ ...scene, allowMissing: ['kernels'] })).toMatch(/imagery, terrain, assets/);
    expect(refusal({ ...scene, image: { widthPx: 1e6 } })).toMatch(/8192/);
    expect(refusal({ ...scene, catalog: 'file:///etc/passwd' })).toMatch(/file path or an http/);
  });
  it('takes only UTC times that exist, to the millisecond', () => {
    const read = utc => validateRequest({ ...scene, time: { utc } }).time.utc;
    expect(['2024-02-29', '2024-02-29T12:34', '2024-02-29T12:34:56.7', '2024-02-29T12:34:56.789000Z', ' 0050-01-01T00:00:00Z '].map(read))
      .toEqual(['2024-02-29T00:00:00Z', '2024-02-29T12:34:00Z', '2024-02-29T12:34:56.7Z', '2024-02-29T12:34:56.789Z', '0050-01-01T00:00:00Z']);
    // Leap seconds were added at the end of these days, and of no others.
    for (const utc of ['2016-12-31T23:59:60Z', '2015-06-30T23:59:60.250Z']) expect(read(utc)).toBe(utc);
    for (const utc of [
      '2024-02-30T12:00:00Z', '2023-02-29T00:00:00Z', '2024-04-31', '2024-13-01T00:00:00Z', '2024-00-10T00:00:00Z', '2024-01-00T00:00:00Z',
      '2024-01-01T24:00:00Z', '2024-01-01T12:60:00Z', '2026-12-25T12:34:60Z', '2026-12-31T23:59:60Z', '2016-12-31T22:59:60Z', '2016-12-31T23:59:61Z',
      '1971-12-31T23:59:60Z', '2024-01-01T00:00:00.1234Z', '2024-01-01T00:00:00.Z', '2024-01-01T00Z',
    ]) {
      expect(refusal({ ...scene, time: { utc } }), utc).toMatch(/time that exists/);
      expect(refusal({ ...instrument, exposure: { utc } }), utc).toMatch(/exposure\.utc/);
    }
  });
  it('refuses a camera or pose it would have to guess or approximate', () => {
    const camera = edit => refusal({ ...instrument, camera: { ...instrument.camera, ...edit } });
    expect(camera({ radialK1: 0 })).toMatch(/#282/);
    expect(camera({ widthPx: 5000, heightPx: 1 })).toMatch(/heightPx/);
    expect(camera({ widthPx: 5000, heightPx: 128 })).toMatch(/line sensor/);
    expect(camera({ fovDeg: [10, 10] })).toMatch(/not both/);
    const pose = edit => refusal({ ...instrument, pose: { ...instrument.pose, ...edit } });
    expect(pose({ positionKm: undefined })).toMatch(/never guessed/);
    expect(pose({ cameraToFrame: undefined })).toMatch(/never guessed/);
    expect(pose({ cameraToFrame: [1, 1, 0, 0] })).toMatch(/unit quaternion/);
    expect(pose({ source: 'lookat' })).toMatch(/explicit, spacecraft, spice, sensor/);
    expect(refusal({ ...instrument, pose: { source: 'spacecraft', frame: 'J2000', center: 'Moon', positionKm: [1, 0, 0], bodyToFrame: [1, 0, 0, 0] } })).toMatch(/mounting/);
  });
  it('reads fovDeg as a centred ideal pinhole', () => {
    const { camera } = validateRequest({ ...instrument, camera: { widthPx: 100, heightPx: 100, fovDeg: [90, 90] } });
    const p = pinholeOf(camera);
    expect(p.focalLengthPx[0]).toBeCloseTo(50, 9);
    expect(p).toMatchObject({ principalPointPx: [50, 50], calibration: { source: 'ideal pinhole' } });
  });
});

describe('command line', () => {
  it('builds the same request from flags as from JSON', () => {
    const { request, out, overwrite } = parseCommand(['scene', '--catalog', 'a.json', '--utc', '2024-07-04T00:00:00Z', '--viewpoint', 'Lunar Orbit', '--size', '640x480',
      '--chrome', '--timeout', '20', '--allow-missing', 'imagery', '--allow-missing', 'terrain', '--out', 'v.png']);
    expect(request).toEqual(validateRequest({ ...scene, image: { widthPx: 640, heightPx: 480, chrome: true }, timeoutS: 20, allowMissing: ['imagery', 'terrain'] }));
    expect([out, overwrite]).toEqual(['v.png', false]);
  });
  it('reads a request from a file or stdin, and validates either mode without --out', () => {
    const read = path => { expect(path).toBe('-'); return JSON.stringify(instrument); };
    expect(parseCommand(['validate', '--request', '-'], read).request.mode).toBe('instrument');
    expect(parseCommand(['instrument', '--request', '-', '--out', 'e.png', '--overwrite'], read).overwrite).toBe(true);
  });
  it('refuses commands that do not add up', () => {
    const fails = (args, message) => expect(() => parseCommand(args, () => JSON.stringify(instrument))).toThrow(message);
    fails(['paint'], /Unknown command/);
    fails(['scene', '--catalog', 'a.json'], /--utc/);
    fails(['scene', '--request', '-', '--out', 'x.png'], /for instrument, not scene/);
    fails(['instrument', '--request', '-', '--size', '10x10', '--out', 'x.png'], /--size cannot be combined/);
    fails(['instrument', '--request', '-'], /--out/);
    fails(['instrument', '--request', '-', '--out', 'x.jpg'], /\.png/);
    fails(['instrument', '--requst', '-'], /requst/);
  });
  it('reads the commands for many pictures, and gives a service no address to listen on', () => {
    expect(parseCommand(['serve'])).toMatchObject({ command: 'serve', name: 'default' });
    expect(parseCommand(['send', '--name', 'a', '--request', '-', '--out', 'e.png'], () => JSON.stringify(instrument))).toMatchObject({ command: 'send', name: 'a', out: 'e.png' });
    for (const option of ['--host', '--port']) expect(() => parseCommand(['serve', option, '1'])).toThrow(/Unknown option/);
    expect(() => parseCommand(['serve', '--idle-timeout', 'never'])).toThrow(/idle-timeout/);
    expect(() => parseCommand(['batch'])).toThrow(/--requests/);
  });
});

describe('view links', () => {
  const state = { version: 1, time: { kind: 'fixed', source: 'ET', et: 773323269.184 }, pose: { position: [1, 0, 0], target: [0, 0, 0], up: [0, 0, 1], fov: 60 },
    frame: { kind: 'inertial', origin: { body: 'Earth' } } };
  const link = query => `https://viewer.invalid/app/?${new URLSearchParams(query)}`;
  it('gives this repository’s catalog, the view and its time', () => {
    const read = readViewLink(link({ catalog: 'test-catalogs/earth-moon', view: JSON.stringify(state) }));
    expect(read).toEqual({ catalog: 'apps/viewer/test-catalogs/earth-moon.json', view: state, time: { et: state.time.et } });
    expect(readViewLink(link({ entry: 'examples/iss', view: JSON.stringify(state) })).catalog).toBe('apps/viewer/test-catalogs/iss.json');
  });
  it('refuses catalogs of another site, paths outside the viewer and links without a view', () => {
    const view = JSON.stringify(state);
    expect(() => readViewLink(link({ entry: 'partner/mission', view }))).toThrow(/another site/);
    expect(() => readViewLink(link({ catalog: '../../package', view }))).toThrow(/outside the viewer/);
    expect(() => readViewLink(link({ catalog: 'test-catalogs/earth-moon' }))).toThrow(/no view/);
    expect(() => parseCommand(['scene', '--view-link', link({ catalog: 'x', view: JSON.stringify({ ...state, time: { kind: 'current' } }) }), '--out', 'x.png'])).toThrow(/Add --utc/);
  });
});

it('strips credentials, queries and fragments from every address, and the private server altogether', () => {
  const server = { origin: 'http://127.0.0.1:4000', token: 'abc' };
  expect(stripAddresses({ a: ['HTTP 403 for https://u:p@h.example/t/1.png?X-Sig=k#f, twice'], b: 'at http://127.0.0.1:4000/abc/files/a/b.json?v=1', c: 'tiles/0.png?token=s', d: 'Is it ready? Yes.', n: 1 }, server))
    .toEqual({ a: ['HTTP 403 for https://h.example/t/1.png twice'], b: 'at a/b.json', c: 'tiles/0.png', d: 'Is it ready? Yes.', n: 1 });
});
