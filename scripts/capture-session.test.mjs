// Many captures in one process (#494, docs/capture.md): what is refused before
// any browser starts, and where a service listens and writes. No browser.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkBatch } from './lib/capture/batch.mjs';
import { insideDirectory } from './lib/capture/service.mjs';
import { checkPrivate, listenPrivately, socketPlace } from './lib/capture/socket.mjs';

const request = { version: 1, mode: 'scene', catalog: 'a.json', time: { utc: '2024-07-04T00:00:00Z' }, view: { viewpoint: 'Lunar Orbit' } };
let dir;
beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'cs-'))); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('a batch file', () => {
  const problems = (captures, overwrite = false) => { try { checkBatch({ version: 1, captures }, overwrite); } catch (e) { expect(e.exitCode).toBe(2); return e.missing.map(m => `${m.name} ${m.message}`); } throw new Error('accepted'); };
  it('is accepted whole, with each request’s defaults', () => {
    const [first, second] = checkBatch({ version: 1, captures: [{ out: join(dir, 'a.png'), request }, { out: join(dir, 'b.png'), request, fresh: true }] }, false);
    expect(first).toMatchObject({ fresh: false, request: { timeoutS: 180 } });
    expect(second.fresh).toBe(true);
  });
  it('is refused whole, naming every bad entry', () => {
    writeFileSync(join(dir, 'here.png'), '');
    const found = problems([
      { out: join(dir, 'a.png'), request }, { out: join(dir, 'a.png'), request }, { out: join(dir, 'c.png'), request: { ...request, colour: 1 } },
      { out: join(dir, 'd.jpg'), request }, { out: join(dir, 'here.png'), request }, { out: join(dir, 'e.png'), request, fresh: 'yes' },
    ]);
    expect(found.map(f => f.split(' ')[0])).toEqual([1, 2, 3, 4, 5].map(i => `captures[${i}]`));
    expect(found[0]).toMatch(/captures\[0\] writes the same files/);
    expect(problems([{ out: join(dir, 'here.png'), request, colour: 1 }], true)[0]).toMatch(/colour/);
    for (const value of [{ version: 2, captures: [] }, { version: 1, captures: [] }, { version: 1 }]) expect(() => checkBatch(value, false)).toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('a service', () => {
  it('writes only inside its folder, also through links', () => {
    const inside = join(dir, 'out'), outside = join(dir, 'other');
    mkdirSync(inside); mkdirSync(outside); symlinkSync(outside, join(inside, 'link'));
    expect(insideDirectory(inside, 'a/b.png')).toBe(join(inside, 'a/b.png'));
    for (const out of ['../b.png', join(outside, 'b.png'), 'link/b.png', `${inside}-more/b.png`]) expect(() => insideDirectory(inside, out), out).toThrow(/only inside/);
  });
  it('has a socket path short enough for macOS, and names that cannot leave the folder', () => {
    expect(Buffer.byteLength(socketPlace('n'.repeat(32)).path)).toBeLessThanOrEqual(103);
    for (const name of ['', '../x', 'a/b', 'n'.repeat(33)]) expect(() => socketPlace(name)).toThrow(/--name/);
  });
  it('refuses a folder others can open, or a link to one', () => {
    const open = join(dir, 'open'), closed = join(dir, 'closed'), link = join(dir, 'to-closed');
    mkdirSync(open); chmodSync(open, 0o750); mkdirSync(closed, { mode: 0o700 }); symlinkSync(closed, link);
    expect(() => checkPrivate(open)).toThrow(/only your account/);
    expect(() => checkPrivate(link)).toThrow(/only your account/);
    expect(() => checkPrivate(closed)).not.toThrow();
  });
  it('takes a socket only when nothing answers on it, and lets only this account open it', async () => {
    const place = { directory: join(dir, 's'), path: join(dir, 's', 'a.sock') };
    const first = createServer(), second = createServer();
    await listenPrivately(first, place);
    expect(statSync(place.path).mode & 0o777).toBe(0o600);
    await expect(listenPrivately(second, place)).rejects.toThrow(/already running/);
    await new Promise(done => first.close(done));
    writeFileSync(place.path, '');
    await expect(listenPrivately(second, place)).resolves.toBeUndefined();
    await new Promise(done => second.close(done));
  });
});
