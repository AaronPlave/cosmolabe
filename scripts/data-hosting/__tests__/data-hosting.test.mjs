import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeQuantizedMesh } from '../../../packages/three/src/internal/quantized-mesh.ts';
import { CATALOG_ROOT, ROOT, loadDatasets, remotePrefix } from '../lib/datasets.mjs';
import { buildHostedCatalogs, matchDataset, resolveLocalPath, rewriteCatalog } from '../lib/hosted-catalogs.mjs';
import { kernelManifest, resolveUpstream, upstreamFromScript, validateKernelHeader } from '../lib/kernels.mjs';
import { objectMeta, publishDirectory } from '../lib/publish.mjs';
import { publicDirCopyFilter } from '../lib/public-dir-filter.mjs';
import { createLocalStorage, createS3Storage } from '../lib/storage.mjs';
import { terrainManifest, validateTerrain } from '../lib/terrain.mjs';
import { verifyBuild } from '../lib/verify.mjs';
import { cubeImageryManifest, cubeTerrainManifest, validateCubeImagery, validateCubeTerrain } from '../lib/cube.mjs';
import { serveStore, tmp, writeCubeProducts, writePyramid, writeKernels } from './helpers.mjs';

const ORIGIN = 'https://pages.example.org';
const quiet = () => {};

it('verifies streamed coverage and segment indexes on a CDN that compresses JSON by default', async () => {
  const path = 'objects/example.bsp.gz';
  const kernel = Buffer.from([0, 1, 2]);
  const segments = Buffer.from('{"segments":[]}');
  const segmentIndex = { url: 'objects/example.segments.json', bytes: segments.length };
  const coverage = JSON.stringify({ kernels: [{ url: path, transferBytes: kernel.length, derivedFrom: { segmentIndex } }] });
  const sha256 = body => createHash('sha256').update(body).digest('hex');
  const manifest = {
    kind: 'streamed-kernels',
    coverage: { sha256: sha256(coverage) },
    files: [
      { path, size: kernel.length, gzip: true, sha256: sha256(kernel) },
      { path: segmentIndex.url, size: segments.length, sha256: sha256(segments) },
    ],
  };
  const headers = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=31536000, immutable', etag: '"example"' };
  const fetchImpl = async (url, { headers: requestHeaders, method }) => {
    if (url.endsWith('/manifest.json')) return Response.json(manifest, { headers });
    const jsonBody = url.endsWith('/coverage.json') ? coverage : url.endsWith(`/${segmentIndex.url}`) ? segments : null;
    if (jsonBody !== null) {
      // Fetch decodes the response body while retaining the CDN's encoding header.
      const responseHeaders = requestHeaders['Accept-Encoding'] === 'identity' ? headers : { ...headers, 'content-encoding': 'br' };
      return new Response(method === 'HEAD' ? null : jsonBody, { headers: responseHeaders });
    }
    if (url.endsWith(`/${path}`)) {
      return new Response(method === 'HEAD' ? null : kernel, { headers: { ...headers, 'content-type': 'application/octet-stream' } });
    }
    return new Response(null, { status: 404 });
  };
  const result = await verifyBuild({ baseUrl: 'https://data.example.org', prefix: 'streamed-kernels/demo/v1/',
    origins: [ORIGIN, 'http://localhost:5173'], deepKernels: true, fetchImpl });
  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
});

async function publishTerrain({ storage, src, build = 'b1', failAfter, concurrency = 4 }) {
  const dataset = { kind: 'terrain', name: 'demo' };
  let puts = 0;
  const flaky = failAfter == null ? storage : {
    ...storage,
    head: storage.head, list: storage.list, get: storage.get,
    put: async (...a) => {
      if (++puts > failAfter) throw new Error('simulated network failure');
      return storage.put(...a);
    },
  };
  return publishDirectory({
    storage: flaky, srcDir: src, prefix: remotePrefix(dataset, build), deferred: ['layer.json'],
    concurrency, log: quiet, retry: { tries: 1 },
    validate: validateTerrain,
    buildManifest: (entries, inventorySha256) => terrainManifest({ dataset, build, entries, inventorySha256, srcDir: src }),
  });
}

describe('S3/R2 storage backend', () => {
  it('sends the stored headers with a streamed body, reads 404 as absent, and lists by prefix', async () => {
    const seen = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, bodyLength: Buffer.concat(chunks).length });
        if (req.url.includes('list-type=2')) {
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end('<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key><Size>3</Size></Contents></ListBucketResult>');
        } else if (req.method === 'HEAD') { res.writeHead(404); res.end(); } else { res.writeHead(200); res.end(); }
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const s3 = createS3Storage({ accountId: 'a', accessKeyId: 'k', secretAccessKey: 's', bucket: 'b', endpoint: `http://127.0.0.1:${server.address().port}` });
      const file = join(tmp('s3'), 'tile.terrain');
      writeFileSync(file, Buffer.alloc(300, 1));
      await s3.put('p/x.terrain', { path: file, size: 300 }, { contentType: 'application/vnd.quantized-mesh', contentEncoding: 'gzip', cacheControl: 'public, max-age=31536000, immutable' });
      expect(await s3.head('p/none')).toBeNull();
      expect([...(await s3.list('p/'))]).toEqual([['p/a', 3]]);
      const put = seen[0];
      expect(put).toMatchObject({ method: 'PUT', url: '/b/p/x.terrain?x-id=PutObject', bodyLength: 300 });
      expect(put.headers).toMatchObject({ 'content-encoding': 'gzip', 'cache-control': 'public, max-age=31536000, immutable', 'content-type': 'application/vnd.quantized-mesh' });
      // R2 rejects the SDK's default checksum trailers on streamed bodies.
      expect(Object.keys(put.headers).filter((h) => h.includes('checksum') && h !== 'x-amz-content-sha256')).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('names every missing credential', () => {
    // The factory defaults to process.env; make sure a developer's real R2_* values don't leak in.
    for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_ENDPOINT']) vi.stubEnv(k, '');
    try {
      expect(() => createS3Storage({ accessKeyId: 'k' })).toThrow(/R2_SECRET_ACCESS_KEY.*R2_BUCKET.*R2_ACCOUNT_ID/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('objectMeta', () => {
  it('marks gzip terrain tiles as Content-Encoding gzip with an immutable cache policy', () => {
    expect(objectMeta('3/4/5.terrain', true)).toEqual({
      contentType: 'application/vnd.quantized-mesh', cacheControl: 'public, max-age=31536000, immutable', contentEncoding: 'gzip',
    });
  });
  it('leaves raw terrain and .gz kernels without a Content-Encoding', () => {
    expect(objectMeta('3/4/5.terrain', false).contentEncoding).toBeUndefined();
    expect(objectMeta('lro.bsp.gz', true).contentEncoding).toBeUndefined();
    expect(objectMeta('layer.json', false).contentType).toBe('application/json');
  });
});

describe('terrain publishing', () => {
  const servers = [];
  afterEach(async () => { while (servers.length) await servers.pop().close(); });

  it('uploads a pyramid, writes layer.json and manifest.json last, and the public URL verifies', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    const count = writePyramid(src);
    const order = [];
    const spy = { ...store, put: async (k, s, m) => { order.push(k); return store.put(k, s, m); } };
    const r = await publishTerrain({ storage: spy, src });
    const prefix = 'terrain/demo/b1/';
    expect(r.uploaded).toBe(count + 1); // tiles + terrain-product.json; layer.json is deferred
    expect(order.slice(-3)).toEqual([`${prefix}inventory.jsonl.gz`, `${prefix}layer.json`, `${prefix}manifest.json`]);

    const manifest = JSON.parse((await store.get(`${prefix}manifest.json`)).toString());
    expect(manifest).toMatchObject({ kind: 'terrain', build: 'b1', tileCount: count, tileEncoding: 'gzip' });
    expect(manifest.sampleTiles.length).toBeGreaterThanOrEqual(2);

    const host = await serveStore(store); servers.push(host);
    const v = await verifyBuild({ baseUrl: host.url, prefix, origins: [ORIGIN, 'http://localhost:5173'] });
    expect(v.problems).toEqual([]);
  });

  it('serves tiles the real quantized-mesh decoder reads through ordinary fetch (gzip handled by the client)', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src);
    await publishTerrain({ storage: store, src });
    const host = await serveStore(store); servers.push(host);
    const res = await fetch(`${host.url}/terrain/demo/b1/2/3/1.terrain`, { headers: { Origin: ORIGIN } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const mesh = decodeQuantizedMesh(await res.arrayBuffer());
    expect(mesh.u.length).toBe(4);
    expect(mesh.indices.length).toBe(6);
  });

  it('works with raw (uncompressed) pyramids too', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src, { gzip: false });
    await publishTerrain({ storage: store, src });
    const host = await serveStore(store); servers.push(host);
    const v = await verifyBuild({ baseUrl: host.url, prefix: 'terrain/demo/b1/', origins: [ORIGIN] });
    expect(v.problems).toEqual([]);
  });

  it('resumes an interrupted upload without re-sending finished objects', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    const count = writePyramid(src);
    await expect(publishTerrain({ storage: store, src, failAfter: 10, concurrency: 1 })).rejects.toThrow(/upload/);
    expect(await store.head('terrain/demo/b1/manifest.json')).toBeNull();
    const r = await publishTerrain({ storage: store, src });
    expect(r.skipped).toBe(10);
    expect(r.uploaded).toBe(count + 1 - 10);
    expect(await store.head('terrain/demo/b1/manifest.json')).not.toBeNull();
  }, 30000);

  it('refuses to overwrite a completed build with different content, but accepts identical content for verify/pin', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src, { maxZoom: 1 });
    await publishTerrain({ storage: store, src });
    const again = await publishTerrain({ storage: store, src });
    expect(again).toMatchObject({ alreadyPublished: true, uploaded: 0 });
    writeFileSync(join(src, '1', '0', '0.terrain'), gzipSync(Buffer.alloc(300, 9)));
    await expect(publishTerrain({ storage: store, src })).rejects.toThrow(/different content/);
  });

  it('rejects a pyramid with a missing tile before uploading anything', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src, { maxZoom: 2 });
    const { rmSync } = await import('node:fs');
    rmSync(join(src, '2', '0', '0.terrain'));
    await expect(publishTerrain({ storage: store, src })).rejects.toThrow(/lists \d+ tiles/);
    expect((await store.list('')).size).toBe(0);
  });

  it('rejects mixed gzip/raw tiles and an absolute tiles template', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src, { maxZoom: 1 });
    writeFileSync(join(src, '1', '0', '0.terrain'), readFileSync(join(src, '0', '0', '0.terrain')).length ? Buffer.alloc(200) : Buffer.alloc(0));
    writeFileSync(join(src, 'terrain-product.json'), '{}');
    await expect(publishTerrain({ storage: store, src })).rejects.toThrow(/mixed tile encodings/);
    writePyramid(src, { maxZoom: 1 });
    writeFileSync(join(src, 'layer.json'), JSON.stringify({ format: 'quantized-mesh-1.0', tiles: ['/abs/{z}/{x}/{y}.terrain'] }));
    await expect(publishTerrain({ storage: store, src })).rejects.toThrow(/relative/);
  });

  it('flags a host that drops Content-Encoding, omits CORS, or answers 404 with HTML', async () => {
    const src = tmp('src'); const store = createLocalStorage(tmp('store'));
    writePyramid(src, { maxZoom: 1 });
    await publishTerrain({ storage: store, src });
    const check = async (opts) => {
      const host = await serveStore(store, opts); servers.push(host);
      return (await verifyBuild({ baseUrl: host.url, prefix: 'terrain/demo/b1/', origins: [ORIGIN] })).problems.join('\n');
    };
    expect(await check({ dropEncoding: true })).toMatch(/Content-Encoding/);
    expect(await check({ cors: false })).toMatch(/Access-Control-Allow-Origin/);
    expect(await check({ html404: true })).toMatch(/HTML page/);
  });
});

describe('cube-sphere terrain and imagery publishing (#149)', () => {
  const servers = [];
  afterEach(async () => { while (servers.length) await servers.pop().close(); });
  const publish = (storage, src, kind, build = 'b1') => {
    const dataset = { kind, name: 'demo' };
    const [validate, manifest, deferred] = kind === 'cube-terrain'
      ? [validateCubeTerrain, cubeTerrainManifest, ['tileset.json', 'cpu-grids.json']]
      : [validateCubeImagery, cubeImageryManifest, ['imagery.json']];
    return publishDirectory({ storage, srcDir: src, prefix: remotePrefix(dataset, build), deferred, concurrency: 4, log: quiet, retry: { tries: 1 },
      validate, buildManifest: (entries, inventorySha256) => manifest({ dataset, build, entries, inventorySha256, srcDir: src }) });
  };

  it('publishes geometry, CPU grids and imagery with their content types, entry points last, and verifies one revision', async () => {
    const { terrain, imagery } = writeCubeProducts(tmp('cube'));
    const store = createLocalStorage(tmp('store'));
    const order = [];
    await publish({ ...store, put: async (k, b, m) => { order.push(k); return store.put(k, b, m); } }, terrain, 'cube-terrain');
    await publish(store, imagery, 'cube-imagery');
    expect(order.slice(-3)).toEqual(['cube-terrain/demo/b1/tileset.json', 'cube-terrain/demo/b1/cpu-grids.json', 'cube-terrain/demo/b1/manifest.json']);
    expect((await store.head('cube-terrain/demo/b1/nz/0/0/0.glb')).contentType).toBe('model/gltf-binary');
    expect((await store.head('cube-imagery/demo/b1/tiles/nz/0/0/0.png')).contentType).toBe('image/png');
    const manifest = JSON.parse((await store.get('cube-terrain/demo/b1/manifest.json')).toString());
    expect(manifest).toMatchObject({ kind: 'cube-terrain', revision: 'cube-r1', tileCount: 2, gridBytes: 36 });
    expect(manifest.sampleGrids).toContain('heights/nz/0/0/0.f32');
    const host = await serveStore(store); servers.push(host);
    for (const prefix of ['cube-terrain/demo/b1/', 'cube-imagery/demo/b1/']) {
      expect((await verifyBuild({ baseUrl: host.url, prefix, origins: [ORIGIN] })).problems).toEqual([]);
    }
    const broken = await serveStore(store, { cors: false, html404: true }); servers.push(broken);
    const problems = (await verifyBuild({ baseUrl: broken.url, prefix: 'cube-terrain/demo/b1/', origins: [ORIGIN] })).problems.join('\n');
    expect(problems).toMatch(/Access-Control-Allow-Origin/);
    expect(problems).not.toMatch(/HTML page/); // the cube loaders check status, not the 404 body
  });

  it('publishes and verifies JPEG imagery (encoding "jpeg", .jpg tiles)', async () => {
    const imagery = tmp('jpeg');
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]);
    mkdirSync(join(imagery, 'tiles/nz/0/0'), { recursive: true });
    writeFileSync(join(imagery, 'tiles/nz/0/0/0.jpg'), jpg);
    writeFileSync(join(imagery, 'imagery.json'), JSON.stringify({ format: 'cosmolabe-cube-imagery-1', source: { version: 'img-j1' },
      encoding: 'jpeg', uri: 'tiles/{face}/{level}/{x}/{y}.jpg', tiles: ['nz/0/0/0'] }));
    const store = createLocalStorage(tmp('store'));
    await publish(store, imagery, 'cube-imagery');
    expect((await store.head('cube-imagery/demo/b1/tiles/nz/0/0/0.jpg')).contentType).toBe('image/jpeg');
    const host = await serveStore(store); servers.push(host);
    expect((await verifyBuild({ baseUrl: host.url, prefix: 'cube-imagery/demo/b1/', origins: [ORIGIN] })).problems).toEqual([]);
  });

  it('refuses geometry and CPU grids from different revisions, or a build missing a grid, before uploading', async () => {
    const store = createLocalStorage(tmp('store'));
    const mixed = writeCubeProducts(tmp('cube'), { tilesetRevision: 'cube-r0' });
    await expect(publish(store, mixed.terrain, 'cube-terrain')).rejects.toThrow(/revision mismatch/);
    const partial = writeCubeProducts(tmp('cube'));
    rmSync(join(partial.terrain, 'heights/px/0/0/0.f32'));
    await expect(publish(store, partial.terrain, 'cube-terrain')).rejects.toThrow(/heights\/px\/0\/0\/0.f32 is missing/);
    expect((await store.list('cube-terrain/')).size).toBe(0);
  });
});

describe('kernel publishing', () => {
  const servers = [];
  afterEach(async () => { while (servers.length) await servers.pop().close(); });

  it('retains derived-kernel source URLs and hashed scripts without claiming an unmodified upstream copy', async () => {
    const src = tmp('derived');
    writeKernels(src);
    const derived = {
      sourceUrls: ['https://spiftp.esac.esa.int/data/SPICE/ROSETTA/kernels/spk/ROS_COG_V4.BSP'],
      scripts: ['scripts/resample-spk.mjs'],
    };
    const dataset = { kind: 'kernels', name: 'demo', localDir: 'nonexistent-dir', fetchScripts: [],
      attribution: 'Derived ESA product', derivedKernels: { 'a.bsp': derived } };
    const manifest = await kernelManifest({ dataset, build: 'test', entries: [{ path: 'a.bsp', size: 16, sha256: 'fixture' }],
      inventorySha256: 'fixture', srcDir: src, root: ROOT, strictProvenance: true });
    expect(manifest.attribution).toBe('Derived ESA product');
    expect(manifest.files[0]).toMatchObject({ upstreamUrl: null, repositoryPath: null,
      derivation: { sourceUrls: derived.sourceUrls, scripts: [{ path: 'scripts/resample-spk.mjs', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }] } });
    await expect(kernelManifest({ dataset: { ...dataset, derivedKernels: {} }, build: 'test',
      entries: [{ path: 'a.bsp', size: 16, sha256: 'fixture' }], inventorySha256: 'fixture',
      srcDir: src, root: ROOT, strictProvenance: true })).rejects.toThrow(/no upstream URL/);
  });

  it('validates headers, writes a manifest with checksums, and byte-checks through the public URL', async () => {
    const src = tmp('k'); const store = createLocalStorage(tmp('store'));
    writeKernels(src);
    const dataset = { kind: 'kernels', name: 'demo', localDir: 'nonexistent-dir', fetchScripts: [] };
    const r = await publishDirectory({
      storage: store, srcDir: src, prefix: remotePrefix(dataset, '2026-10-02'), log: quiet,
      validate: async (entries) => { for (const e of entries) await validateKernelHeader(join(src, e.path)); },
      buildManifest: (entries, sha) => kernelManifest({ dataset, build: '2026-10-02', entries, inventorySha256: sha, srcDir: src, root: ROOT }),
    });
    expect(r.manifest.files.map((f) => f.filename)).toEqual(['a.bsp', 'b.bc.gz', 'c.tls']);
    expect(r.manifest.files.find((f) => f.filename === 'b.bc.gz')).toMatchObject({ kernelType: 'CK', gzip: true });
    expect(r.manifest.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const host = await serveStore(store); servers.push(host);
    for (const deepKernels of [false, true]) {
      const v = await verifyBuild({ baseUrl: host.url, prefix: 'kernels/demo-2026-10-02/', origins: [ORIGIN], deepKernels });
      expect(v.problems).toEqual([]);
    }
    // Corrupt one object on the host: size is the same, hash differs.
    const key = 'kernels/demo-2026-10-02/a.bsp';
    const bad = Buffer.from(await store.get(key)); bad[100] ^= 0xff;
    await store.put(key, { body: bad }, await store.head(key));
    const deep = await verifyBuild({ baseUrl: host.url, prefix: 'kernels/demo-2026-10-02/', origins: [ORIGIN], deepKernels: true });
    expect(deep.problems.join()).toMatch(/SHA-256 mismatch/);
  });

  it('rejects files that are not the kernel they claim to be', async () => {
    const dir = tmp('k');
    writeFileSync(join(dir, 'x.bsp'), '<html>404</html>');
    writeFileSync(join(dir, 'y.tf'), 'version https://git-lfs.github.com/spec/v1\n');
    writeFileSync(join(dir, 'z.bc'), 'DAF/SPK padding');
    writeFileSync(join(dir, 'old.bc'), Buffer.concat([Buffer.from('NAIF/DAF'), Buffer.alloc(8)]));
    await expect(validateKernelHeader(join(dir, 'old.bc'))).resolves.toBeUndefined();
    await expect(validateKernelHeader(join(dir, 'x.bsp'))).rejects.toThrow(/DAF/);
    await expect(validateKernelHeader(join(dir, 'y.tf'))).rejects.toThrow(/KPL/);
    await expect(validateKernelHeader(join(dir, 'z.bc'))).rejects.toThrow(/extension implies CK/);
  });
});

/** A streamed set's index of local files. Not a catalog: hosted sites leave it out and read the published build. */
const streamingIndexes = (datasets) => new Map(Object.values(datasets).filter((ds) => ds.kind === 'streamed-kernels')
  .flatMap((ds) => (ds.devManifests ?? []).map((name) => [name, ds])));

describe('upstream resolution from the real fetch scripts', () => {
  it('knows where every kernel of a committed streaming index came from', () => {
    const datasets = loadDatasets().datasets;
    const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n'));
    const problems = [];
    let checked = 0;
    for (const [name, ds] of streamingIndexes(datasets)) {
      if (!tracked.has(`${CATALOG_ROOT}/${name}`)) continue;
      for (const k of JSON.parse(readFileSync(join(ROOT, CATALOG_ROOT, name), 'utf8')).kernels) {
        // The others belong to a `kernels/` dataset, which the next test and the managed-path test cover.
        const path = resolveLocalPath(k.url, name);
        if (!path || matchDataset(path, datasets)) continue;
        checked++;
        const derived = ds.derivedKernels?.[k.name];
        if (derived) for (const script of derived.scripts) expect(existsSync(join(ROOT, script)), script).toBe(true);
        const known = derived?.sourceUrls.length || /^https:\/\/naif\.jpl\.nasa\.gov\/pub\/naif\//.test(k.sourceUrl ?? '') || tracked.has(`${CATALOG_ROOT}/${path}`);
        if (!known || !/^[0-9a-f]{64}$/.test(k.sha256 ?? '')) problems.push(`${name}: ${k.name}`);
      }
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(40);
  });

  it('resolves each fetched kernel a catalog references, and the rest are tracked in git', () => {
    const datasets = loadDatasets().datasets;
    const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n'));
    const indexes = streamingIndexes(datasets);
    const catalogs = readdirSync(join(ROOT, CATALOG_ROOT)).filter((f) => f.endsWith('.json'));
    const problems = [];
    let resolved = 0;
    for (const f of catalogs) {
      const text = readFileSync(join(ROOT, CATALOG_ROOT, f), 'utf8');
      for (const [, set, file] of text.matchAll(/"kernels\/([a-z-]+)\/([^"/]+)"/g)) {
        const ds = datasets[`kernels/${set}`];
        // Checked above, entry by entry.
        if (!ds && indexes.has(f)) continue;
        const texts = ds.fetchScripts.map((s) => readFileSync(join(ROOT, s), 'utf8'));
        const url = resolveUpstream(file, texts);
        if (url) { resolved++; expect(url).toMatch(/^https:\/\/(naif\.jpl\.nasa\.gov\/pub\/naif|spiftp\.esac\.esa\.int\/data\/SPICE\/ROSETTA)\//); continue; }
        const derived = ds.derivedKernels?.[file.replace(/\.gz$/, '')];
        if (derived) {
          expect(derived.sourceUrls.length).toBeGreaterThan(0);
          for (const source of derived.sourceUrls) expect(source).toMatch(/^https:\/\/(naif\.jpl\.nasa\.gov\/pub\/naif\/|spiftp\.esac\.esa\.int\/data\/SPICE\/ROSETTA\/kernels\/|sbnarchive\.psi\.edu\/pds4\/)/);
          for (const script of derived.scripts) expect(existsSync(join(ROOT, script))).toBe(true);
          continue;
        }
        if (!tracked.has(`${ds.localDir}/${file.replace(/\.gz$/, '')}`) && !tracked.has(`${ds.localDir}/${file}`)) problems.push(`${set}/${file}`);
      }
    }
    expect(problems).toEqual([]);
    expect(resolved).toBeGreaterThan(50);
  });

  it('keeps removed viewer binary kernels reproducible from their registry fetch scripts', () => {
    const datasets = loadDatasets().datasets;
    for (const path of [
      'kernels/cassini/040629AP_SCPSE_04179_04185.bsp',
      'kernels/cassini/04183_04185ra.bc',
      'kernels/msl/mar099s.bsp',
      'kernels/msl/msl_ls_ops120808_iau2000_v1.bsp',
      'kernels/msl/msl_surf_rover_loc_0000_2003_v1.bsp',
      'kernels/msl/msl_surf_rover_tlm_0449_0583_v1.bsp',
      'kernels/msl/msl_surf_rover_tlm_0449_0583_v1.bc',
    ]) {
      const match = matchDataset(path, datasets);
      expect(match, path).toBeDefined();
      const texts = match.ds.fetchScripts.map(script => readFileSync(join(ROOT, script), 'utf8'));
      expect(resolveUpstream(match.rest, texts), path).toMatch(/^https:\/\//);
    }
  });

  it('parses each shape of fetch script', () => {
    const m = upstreamFromScript(`
NAIF="https://example.org/k"
KERNELS=(
  "lsk/a.tls"   # comment
  "spk/b.bsp"
)
for kernel in "\${KERNELS[@]}"; do curl -fSL "$NAIF/$kernel" -o x; done
`);
    expect(m.get('a.tls')).toBe('https://example.org/k/lsk/a.tls');
    expect(m.get('b.bsp')).toBe('https://example.org/k/spk/b.bsp');
    const pairs = upstreamFromScript(`
BASE="https://example.org/v"
K=(
  "fk|one.tf"
  "spk|two.bsp"
)
curl -fSL "$BASE/$subdir/$filename" -o x
`);
    expect(pairs.get('two.bsp')).toBe('https://example.org/v/spk/two.bsp');
  });
});

describe('publicDir copy filter', () => {
  it('skips published datasets (and only direct files of a non-recursive one), keeps the rest', () => {
    const pub = tmp('pub');
    for (const d of ['data/mars', 'data/other', 'kernels/cassini', 'kernels/unpub', 'textures']) mkdirSync(join(pub, d), { recursive: true });
    writeFileSync(join(pub, 'kernels/de440s.bsp'), 'x');
    const keep = publicDirCopyFilter({
      a: { catalogPrefix: 'data/mars/', build: 'v1' },
      b: { catalogPrefix: 'kernels/', recursive: false, build: 'v1' },
      c: { catalogPrefix: 'kernels/cassini/', build: 'v1' },
      d: { catalogPrefix: 'kernels/unpub/', build: null },
    }, pub);
    const k = (p) => keep(join(pub, p));
    expect([k('data/mars'), k('data/mars/layer.json'), k('kernels/de440s.bsp'), k('kernels/cassini'), k('kernels/cassini/x.bsp')]).toEqual([false, false, false, false, false]);
    const keepMore = publicDirCopyFilter({ d: { catalogPrefix: 'kernels/unpub/', build: null } }, pub, ['d']);
    expect(keepMore(join(pub, 'kernels/unpub'))).toBe(false);
    expect([k('data/other'), k('kernels'), k('kernels/unpub'), k('textures'), k('index.json')]).toEqual([true, true, true, true, true]);
  });
});

describe('hosted catalog rewriting', () => {
  const datasets = {
    'terrain/mars': { kind: 'terrain', name: 'mars', catalogPrefix: 'data/mars/', build: 'v1' },
    'kernels/generic': { kind: 'kernels', name: 'generic', catalogPrefix: 'kernels/', recursive: false, build: '2026-10-02' },
    'kernels/cassini': { kind: 'kernels', name: 'cassini', catalogPrefix: 'kernels/cassini/', build: '2026-10-02' },
    'kernels/psyche': { kind: 'kernels', name: 'psyche', catalogPrefix: 'kernels/psyche/', build: null },
  };
  const base = 'https://data.example.org';

  it('omits both local-only Jezero experiments without making hosted builds require their terrain', async () => {
    const all = loadDatasets().datasets;
    const id = 'cube-terrain/mars-terrain-cube-jezero';
    const ds = all[id];
    expect(ds.localOnly).toBe(true);
    expect(ds.build).toBeNull();
    expect(ds.catalogs).toContain('mars-cube-imagery-experiment.json');
    const dist = tmp('local-experiment');
    const pub = join(dist, 'test-catalogs');
    const originals = new Map();
    mkdirSync(join(pub, ds.catalogPrefix), { recursive: true });
    for (const cat of ds.catalogs) {
      const original = readFileSync(join(ROOT, CATALOG_ROOT, cat), 'utf8');
      originals.set(cat, original);
      mkdirSync(dirname(join(pub, cat)), { recursive: true });
      writeFileSync(join(pub, cat), original);
    }
    writeFileSync(join(pub, ds.catalogPrefix, 'cpu-grids.json'), '{}');
    // Both local-data and hosted-data deployment copy modes omit every listed experiment.
    for (const sets of [{ [id]: ds }, all]) {
      const keep = publicDirCopyFilter(sets, pub);
      for (const cat of ds.catalogs) expect(keep(join(pub, cat))).toBe(false);
      expect(keep(join(pub, ds.catalogPrefix))).toBe(false);
      expect(keep(join(pub, ds.catalogPrefix, 'cpu-grids.json'))).toBe(false);
      expect(keep(join(pub, 'experiments/other.json'))).toBe(true);
    }
    const rec = await buildHostedCatalogs({ dist, baseUrl: base, datasets: all, strict: true, log: quiet });
    expect(rec.datasets).toEqual({});
    for (const cat of ds.catalogs) {
      expect(existsSync(join(pub, cat))).toBe(false);
      expect(readFileSync(join(ROOT, CATALOG_ROOT, cat), 'utf8')).toBe(originals.get(cat));
    }
    expect(existsSync(join(pub, ds.catalogPrefix))).toBe(false);
    // A production catalog accidentally using the unpublished local product must still fail.
    writeFileSync(join(pub, 'production.json'), JSON.stringify({ url: `${ds.catalogPrefix}cpu-grids.json` }));
    await expect(buildHostedCatalogs({ dist, baseUrl: base, datasets: all, strict: true, log: quiet })).rejects.toThrow(id);
  });

  it('resolves paths the way the viewer does', () => {
    expect(resolveLocalPath('kernels/a.bsp', 'x.json')).toBe('kernels/a.bsp');
    expect(resolveLocalPath('../kernels/a.bsp', 'base/x.json')).toBe('kernels/a.bsp');
    expect(resolveLocalPath('../kernels/a.bsp', 'test-catalogs/base/x.json')).toBe('kernels/a.bsp');
    expect(resolveLocalPath('data/mars/', 'test-catalogs/c.json')).toBe('data/mars/');
    expect(resolveLocalPath('/test-catalogs/data/mars/', 'x.json')).toBe('data/mars/');
    expect(resolveLocalPath('https://trek.nasa.gov/k/x.jpg', 'x.json')).toBeNull();
    expect(resolveLocalPath('A sentence about kernels/x', 'x.json')).toBeNull();
    expect(resolveLocalPath('../../escape', 'x.json')).toBeNull();
  });

  it('matches the most specific dataset and only direct children for non-recursive ones', () => {
    expect(matchDataset('kernels/de440s.bsp', datasets).id).toBe('kernels/generic');
    expect(matchDataset('kernels/cassini/a.bsp.gz', datasets).id).toBe('kernels/cassini');
    expect(matchDataset('kernels/other/a.bsp', datasets)).toBeUndefined();
  });

  it('rewrites managed datasets only, leaving external URLs, other assets and unpublished sets alone', () => {
    const cat = {
      spice: ['kernels/de440s.bsp', { url: 'kernels/cassini/x.bsp.gz', size: 1 }, 'kernels/psyche/p.bsp'],
      terrain: { url: '/test-catalogs/data/mars/', imagery: [{ url: 'https://trek.nasa.gov/{z}/{y}/{x}.jpg' }] },
      baseMap: 'textures/mars.dds',
    };
    const r = rewriteCatalog(cat, 'c.json', datasets, base);
    expect(r.json.spice).toEqual([
      `${base}/kernels/generic-2026-10-02/de440s.bsp`,
      { url: `${base}/kernels/cassini-2026-10-02/x.bsp.gz`, size: 1 },
      'kernels/psyche/p.bsp',
    ]);
    expect(r.json.terrain.url).toBe(`${base}/terrain/mars/v1/`);
    expect(r.json.terrain.imagery[0].url).toBe(cat.terrain.imagery[0].url);
    expect(r.json.baseMap).toBe('textures/mars.dds');
    expect(r.unpublished).toEqual(['kernels/psyche']);
    expect(cat.spice[0]).toBe('kernels/de440s.bsp'); // input not mutated
  });

  it('rewrites a built dist, prunes hosted data, records dependencies, and is strict about unpublished sets', async () => {
    const dist = tmp('dist');
    mkdirSync(join(dist, 'test-catalogs/kernels/cassini'), { recursive: true });
    mkdirSync(join(dist, 'test-catalogs/data/mars'), { recursive: true });
    mkdirSync(join(dist, 'test-catalogs/base'), { recursive: true });
    writeFileSync(join(dist, 'test-catalogs/kernels/de440s.bsp'), 'x');
    writeFileSync(join(dist, 'test-catalogs/kernels/cassini/x.bsp.gz'), 'x');
    writeFileSync(join(dist, 'test-catalogs/data/mars/layer.json'), '{}');
    writeFileSync(join(dist, 'test-catalogs/c.json'), JSON.stringify({ k: ['kernels/de440s.bsp'], t: '/test-catalogs/data/mars/' }));
    writeFileSync(join(dist, 'test-catalogs/base/b.json'), JSON.stringify({ k: ['../kernels/cassini/x.bsp.gz'] }));
    writeFileSync(join(dist, 'test-catalogs/index.json'), JSON.stringify({ catalogs: [{ catalog: './c.json' }] }));
    const hosted = { ...datasets, 'kernels/psyche': { ...datasets['kernels/psyche'], build: null } };
    const rec = await buildHostedCatalogs({ dist, baseUrl: `${base}/`, datasets: hosted, strict: true, log: quiet });
    expect(rec.rewritten.map((r) => r.file).sort()).toEqual(['test-catalogs/base/b.json', 'test-catalogs/c.json']);
    expect(JSON.parse(readFileSync(join(dist, 'test-catalogs/base/b.json'), 'utf8')).k[0]).toBe(`${base}/kernels/cassini-2026-10-02/x.bsp.gz`);
    expect(existsSync(join(dist, 'test-catalogs/kernels/de440s.bsp'))).toBe(false);
    expect(existsSync(join(dist, 'test-catalogs/kernels/cassini'))).toBe(false);
    expect(existsSync(join(dist, 'test-catalogs/data/mars'))).toBe(false);
    expect(Object.keys(rec.datasets).sort()).toEqual(['kernels/cassini', 'kernels/generic', 'terrain/mars']);
    expect(JSON.parse(readFileSync(join(dist, 'hosted-data.json'), 'utf8')).baseUrl).toBe(base);

    writeFileSync(join(dist, 'test-catalogs/p.json'), JSON.stringify({ k: ['kernels/psyche/p.bsp', 'kernels/cassini/y.bsp'] }));
    const before = readFileSync(join(dist, 'test-catalogs/p.json'), 'utf8');
    await expect(buildHostedCatalogs({ dist, baseUrl: base, datasets: hosted, strict: true, log: quiet })).rejects.toThrow(/kernels\/psyche/);
    expect(readFileSync(join(dist, 'test-catalogs/p.json'), 'utf8')).toBe(before);
    await expect(buildHostedCatalogs({ dist, baseUrl: base, datasets: hosted, strict: true, allow: ['kernels/other'], log: quiet })).rejects.toThrow(/kernels\/psyche/);
    await expect(buildHostedCatalogs({ dist, baseUrl: base, datasets: hosted, strict: true, allow: ['kernels/psyche'], log: quiet })).resolves.toBeTruthy();
  });
});

describe('the checked-in catalogs and datasets manifest', () => {
  it('keeps published streamed mission discovery identical in dev and hosted indexes, with eager direct fixtures', async () => {
    const all = loadDatasets().datasets;
    const datasets = Object.fromEntries(Object.entries(all).filter(([, ds]) => ds.kind === 'streamed-kernels'));
    const source = JSON.parse(readFileSync(join(ROOT, CATALOG_ROOT, 'index.json'), 'utf8'));
    const prepare = () => {
      const dist = tmp('mission-discovery');
      const pub = join(dist, 'test-catalogs');
      mkdirSync(pub, { recursive: true });
      for (const name of ['index.json', 'cassini-mission.json', 'lro-mission.json', 'europa-clipper.json',
        'cassini-soi.json', 'cassini-observations.json', 'lro-moon.json']) {
        writeFileSync(join(pub, name), readFileSync(join(ROOT, CATALOG_ROOT, name)));
      }
      return { dist, pub };
    };
    const { dist, pub } = prepare();
    await buildHostedCatalogs({ dist, baseUrl: 'https://data.example.org', datasets, strict: true, log: quiet });
    expect(JSON.parse(readFileSync(join(pub, 'index.json'), 'utf8'))).toEqual(source);
    for (const mission of ['cassini-mission', 'lro-mission', 'europa-clipper']) {
      const ds = datasets[`streamed-kernels/${mission}`];
      expect(ds.build).toBeTruthy();
      expect(JSON.parse(readFileSync(join(pub, `${mission}.json`), 'utf8')).kernelStreaming.manifest)
        .toBe(`https://data.example.org/${remotePrefix(ds)}coverage.json`);
    }
    for (const name of ['cassini-soi.json', 'cassini-observations.json', 'lro-moon.json']) {
      expect(existsSync(join(pub, name))).toBe(true);
      expect(source.catalogs.some(e => e.catalog === `./${name}`)).toBe(false);
    }
    const unpublished = prepare();
    const lro = 'streamed-kernels/lro-mission';
    await buildHostedCatalogs({ dist: unpublished.dist, baseUrl: 'https://data.example.org',
      datasets: { ...datasets, [lro]: { ...datasets[lro], build: null } }, strict: true, log: quiet });
    const index = JSON.parse(readFileSync(join(unpublished.pub, 'index.json'), 'utf8'));
    expect(index.catalogs).toEqual(source.catalogs.filter(e => e.id !== 'lro-mission'));
    expect(existsSync(join(unpublished.pub, 'lro-mission.json'))).toBe(false);
    expect(existsSync(join(unpublished.pub, 'lro-moon.json'))).toBe(true);
  });

  it('keeps ordinary datasets under their catalog prefixes and streamed staging directories outside the bundle', () => {
    for (const [id, ds] of Object.entries(loadDatasets().datasets)) {
      if (ds.kind === 'streamed-kernels') {
        // These products are staging directories, kept outside the Pages copy root.
        expect(ds.localDir.startsWith(`${CATALOG_ROOT}/`), id).toBe(false);
      } else {
        expect(ds.localDir, id).toBe(`${CATALOG_ROOT}/${ds.catalogPrefix.replace(/\/$/, '')}`);
      }
      expect(ds.kind).toBe(id.split('/')[0]);
      expect(ds.name).toBe(id.split('/')[1]);
    }
  });

  it('every kernel and terrain path in the example catalogs belongs to exactly one managed dataset', () => {
    const datasets = loadDatasets().datasets;
    const indexes = streamingIndexes(datasets);
    const unmanaged = [];
    const walk = (dir, rel = '') => {
      for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!['kernels', 'data', 'models', 'textures', 'draco', 'ephemerides'].includes(e.name)) walk(dir, r);
        } else if (e.name.endsWith('.json') && !indexes.has(r)) {
          const visit = (v) => {
            if (typeof v === 'string') {
              const p = resolveLocalPath(v, r);
              if (p && /^(kernels\/|data\/mars-terrain)/.test(p) && !matchDataset(p, datasets)) unmanaged.push(`${r}: ${v}`);
            } else if (Array.isArray(v)) v.forEach(visit);
            else if (v && typeof v === 'object') Object.values(v).forEach(visit);
          };
          visit(JSON.parse(readFileSync(join(dir, r), 'utf8')));
        }
      }
    };
    walk(join(ROOT, CATALOG_ROOT));
    expect(unmanaged).toEqual([]);
  });
});
