// What a capture records about its catalogs and data (#494, docs/capture.md):
// hashes before and after managed addresses are resolved, and which version of
// the data was served. No browser; the data host is a local one.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from './lib/capture/output.mjs';
import { hostedDataset, startCaptureServer } from './lib/capture/server.mjs';

const CATALOGS = 'apps/viewer/test-catalogs/';
const CATALOG = `${CATALOGS}cassini-soi.json`;
const raw = readFileSync(CATALOG);
let dir, host, base;
const servers = [];
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'capture-server-'));
  writeFileSync(join(dir, 'terrain-product.json'), '{"tileCount":1}');
  host = createServer((req, res) => res.writeHead(req.url.startsWith('/mirror/kernels/cassini-pinned-1/') ? 200 : 404).end('kernel'));
  await new Promise(done => host.listen(0, '127.0.0.1', done));
  base = `127.0.0.1:${host.address().port}/mirror`;
});
afterAll(async () => {
  await Promise.all(servers.map(s => s.close()));
  await new Promise(done => host.close(done));
  rmSync(dir, { recursive: true, force: true });
});

/** One dataset that is only on the host, and one that is only here. */
async function serve(mode) {
  const datasets = {
    'kernels/cassini': { kind: 'kernels', name: 'cassini', build: 'pinned-1', localDir: join(dir, 'absent'), catalogPrefix: 'kernels/cassini/' },
    'terrain/overview': { kind: 'terrain', name: 'overview', build: null, localDir: dir, catalogPrefix: 'data/cassini-overview/' },
  };
  const server = await startCaptureServer({ pageDir: dir, catalogPath: CATALOG, datasets, env: { DATA_BASE_URL: `http://reader:SECRET@${base}/`, DEV_DATA_MODE: mode } });
  servers.push(server);
  const catalog = await (await fetch(server.catalogUrl)).json();
  return { server, catalog, hashes: server.hashes.get(CATALOG), read: async path => (await fetch(new URL(path, server.catalogUrl))).status };
}
const kernelOf = catalog => catalog.spiceKernels.find(k => typeof k === 'string' && k.endsWith('cas_v43.tf'));

describe('the record of what a capture read', () => {
  it('holds the catalog as written and as drawn, with the published build', async () => {
    const { server, catalog, hashes, read } = await serve('auto');
    expect(hashes.sha256).toBe(sha256(raw));
    // As drawn: the managed address becomes the pinned build's public one, without the private port or a password.
    const drawn = JSON.stringify(JSON.parse(raw)).replaceAll('"kernels/cassini/', `"http://${base}/kernels/cassini-pinned-1/`);
    expect(hashes.effectiveSha256).toBe(sha256(drawn));
    expect(hashes.effectiveSha256).not.toBe(hashes.sha256);
    expect((await serve('auto')).hashes).toEqual(hashes);

    expect(await read(kernelOf(catalog))).toBe(200);
    expect(await read('data/cassini-overview/tour.xyzv')).toBe(200);
    const data = server.dataSources([server.catalogUrl], [`https://user:SECRET@tiles.example/1/2/3.png?key=SECRET`, `http://${base}/kernels/cassini-older-2/a.bsp`]);
    expect(data).toEqual([
      { dataset: 'kernels/cassini', source: 'hosted', revision: 'older-2' },
      { dataset: 'kernels/cassini', source: 'hosted', revision: 'pinned-1' },
      { dataset: 'terrain/overview', source: 'local', revision: `terrain-product.json sha256:${sha256('{"tileCount":1}')}` },
      { dataset: null, source: 'https://tiles.example', revision: 'unknown' },
    ]);
  });
  it('changes nothing with local data only, and does not claim what was not served', async () => {
    const { server, catalog, hashes, read } = await serve('local');
    expect(hashes).toEqual({ sha256: sha256(raw), effectiveSha256: sha256(raw) });
    expect(kernelOf(catalog)).toBe('kernels/cassini/cas_v43.tf');
    if (await read(kernelOf(catalog)) !== 200) expect(server.dataSources([server.catalogUrl], [])).toEqual([]);
    // A file no dataset covers has no version, and the record says so.
    await fetch(new URL('base/naif.json', server.catalogUrl));
    expect(server.dataSources([server.catalogUrl], [])).toContainEqual({ dataset: null, source: 'local', revision: 'unknown' });
  });
  it('reads the dataset and build out of a published address', () => {
    const datasets = { 'kernels/lro': { kind: 'kernels', name: 'lro', build: 'a' }, 'kernels/lro-extra': { kind: 'kernels', name: 'lro-extra', build: 'b' }, 'cube-terrain/moon': { kind: 'cube-terrain', name: 'moon', build: 'c' } };
    expect(hostedDataset('kernels/lro-extra-b/x.bsp', datasets)).toEqual({ dataset: 'kernels/lro-extra', revision: 'b' });
    expect(hostedDataset('kernels/lro-2026-01-01/x.bsp', datasets)).toEqual({ dataset: 'kernels/lro', revision: '2026-01-01' });
    expect(hostedDataset('cube-terrain/moon/c/layer.json', datasets)).toEqual({ dataset: 'cube-terrain/moon', revision: 'c' });
    expect(hostedDataset('textures/titan.dds', datasets)).toBeNull();
  });
});
