import { createServer as createHttpServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';

const servers=[],caches=[],files=[];
afterEach(async()=>{
  for(const server of servers.splice(0).reverse()) {
    if(server.middlewares) await server.close();
    else {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  }
  caches.splice(0).forEach(dir=>rmSync(dir,{recursive:true,force:true}));
  files.splice(0).forEach(file => rmSync(file, { force: true }));
  vi.unstubAllEnvs();
});
async function fixture(mode='auto') {
  const requests=[];
  const upstream=createHttpServer((req,res)=>{
    requests.push({url:req.url,method:req.method});
    if(req.url.endsWith('not-present.json')){res.writeHead(404);res.end('remote missing');return;}
    if(req.url.endsWith('/objects/__dev-streamed-test.bsp.gz')){res.writeHead(200,{'content-type':'application/gzip','content-length':6});res.end('kernel');return;}
    const body=JSON.stringify(req.url.endsWith('/coverage.json')
      ?{schema:'cosmolabe.kernel-manifest/1',kernels:[{name:'__dev-streamed-test.bsp',url:'objects/__dev-streamed-test.bsp.gz'}]}
      :{hosted:true});
    res.writeHead(200,{'content-type':'application/json','content-length':Buffer.byteLength(body)});res.end(body);
  });servers.push(upstream);
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  vi.stubEnv('DATA_BASE_URL',`http://127.0.0.1:${upstream.address().port}`);
  vi.stubEnv('DEV_DATA_MODE',mode);vi.stubEnv('VITE_BASE','/viewer/');
  const cache=mkdtempSync(join(tmpdir(),'cosmolabe-dev-fallback-'));caches.push(cache);
  const vite=await createViteServer({root:resolve('apps/viewer'),configFile:resolve('apps/viewer/vite.config.ts'),cacheDir:cache,
    server:{host:'127.0.0.1',port:0,watch:null},logLevel:'error',optimizeDeps:{noDiscovery:true,include:[]}});
  servers.push(vite);await vite.listen();
  return {base:`http://127.0.0.1:${vite.httpServer.address().port}/viewer/test-catalogs/`,requests};
}
it('uses existing local managed files before the pin and falls back for missing files under a Vite base path',async()=>{
  const {base,requests}=await fixture();
  const localFile='kernels/naif0012.tls';
  const local=await fetch(base+localFile);
  expect(local.status).toBe(200);expect(await local.text()).toBe(readFileSync(resolve('apps/viewer/test-catalogs',localFile),'utf8'));
  const localHead=await fetch(base+localFile,{method:'HEAD'});expect(localHead.status).toBe(200);expect(await localHead.text()).toBe('');
  expect(requests).toHaveLength(0);
  const missing='data/ingenuity-cube/terrain-3846907d293e9e5d0b0243ce/__dev-fallback-test-missing.json';
  const hosted=await fetch(base+missing);
  expect(hosted.status).toBe(200);expect(await hosted.json()).toEqual({hosted:true});
  expect(requests[0].url).toBe('/cube-terrain/terrain-3846907d293e9e5d0b0243ce/3846907d293e9e5d0b0243cefc2ed446/__dev-fallback-test-missing.json');
  const head=await fetch(base+missing,{method:'HEAD'});expect(head.status).toBe(200);expect(await head.text()).toBe('');expect(requests.at(-1).method).toBe('HEAD');
  expect((await fetch(base+missing.replace('__dev-fallback-test-missing.json','not-present.json'))).status).toBe(404);
  const count=requests.length;
  expect((await fetch(base+'models/unknown.glb')).status).toBe(404);
  expect((await fetch(base+'data/mars-terrain-cube-jezero/unknown.json')).status).toBe(404);
  expect(requests).toHaveLength(count);
},30000);
it('keeps missing local files as real 404s when remote fallback is disabled',async()=>{
  const {base,requests}=await fixture('local');
  expect((await fetch(base+'data/ingenuity-cube/terrain-3846907d293e9e5d0b0243ce/__dev-fallback-test-missing.json')).status).toBe(404);
  expect(requests).toHaveLength(0);
},30000);

it('keeps whole-product hosted selections same-origin and bypasses local files on the pinned route', async () => {
  const { base, requests } = await fixture();
  const name = `__dev-product-test-${process.pid}.json`;
  const file = resolve('apps/viewer/test-catalogs', name);
  files.push(file);
  writeFileSync(file, JSON.stringify({ url: 'kernels/naif0012.tls', missing: 'kernels/__dev-product-test-missing.bsp' }));
  const catalog = await (await fetch(base + name)).json();
  const hostedUrls = [];
  const visit = v => {
    if (typeof v === 'string' && v.includes('/__hosted/')) hostedUrls.push(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit(catalog);
  expect(hostedUrls).toHaveLength(2);
  expect(readFileSync(resolve('apps/viewer/test-catalogs/kernels/naif0012.tls'), 'utf8')).toContain('KPL/LSK');
  const manifestUrl = new URL(hostedUrls[0], base);
  expect(manifestUrl.origin).toBe(new URL(base).origin);
  expect(await (await fetch(manifestUrl)).json()).toEqual({ hosted: true });
  expect(requests.at(-1).url).toBe(manifestUrl.pathname.split('/__hosted/')[1].replace(/^/, '/'));

});

const datasetRegistry = JSON.parse(readFileSync(resolve('scripts/data-hosting/datasets.json'), 'utf8'));
const cassini = datasetRegistry.datasets['streamed-kernels/cassini-mission'];

it('routes the registered Cassini catalog through its pinned coverage manifest and relative kernel objects', async () => {
  const { base, requests } = await fixture();
  expect(cassini.build).toBeTruthy();
  const catalog = await (await fetch(base + 'cassini-mission.json')).json();
  const pinned = `streamed-kernels/cassini-mission/${cassini.build}/coverage.json`;
  expect(catalog.kernelStreaming.manifest).toBe(`/viewer/test-catalogs/__hosted/${pinned}`);
  expect(catalog.kernelStreaming.attitude).toBeDefined();

  const manifestUrl = new URL(catalog.kernelStreaming.manifest, base);
  expect(manifestUrl.origin).toBe(new URL(base).origin);
  const manifest = await (await fetch(manifestUrl)).json();
  expect(requests.at(-1).url).toBe(`/${pinned}`);

  const kernelUrl = new URL(manifest.kernels[0].url, manifestUrl);
  expect(kernelUrl.pathname).toBe(`/viewer/test-catalogs/__hosted/streamed-kernels/cassini-mission/${cassini.build}/objects/__dev-streamed-test.bsp.gz`);
  const kernel = await fetch(kernelUrl);
  expect(kernel.status).toBe(200);
  expect(await kernel.text()).toBe('kernel');
  expect(requests.at(-1).url).toBe(`/streamed-kernels/cassini-mission/${cassini.build}/objects/__dev-streamed-test.bsp.gz`);
}, 30000);

it('keeps the local prepared Cassini manifest in local mode', async () => {
  const { base, requests } = await fixture('local');
  const catalog = await (await fetch(base + 'cassini-mission.json')).json();
  const source = JSON.parse(readFileSync(resolve('apps/viewer/test-catalogs/cassini-mission.json'), 'utf8'));
  expect(catalog.kernelStreaming.manifest).toBe(source.kernelStreaming.manifest);
  expect(catalog.kernelStreaming.manifest).toBe('cassini-mission.prepared.kernels.json');
  expect(requests).toHaveLength(0);
}, 30000);

it('serves one primary streamed mission per family from the development catalog picker', async () => {
  const { base } = await fixture();
  const response = await fetch(base + 'index.json');
  expect(response.status).toBe(200);
  const index = await response.json();
  expect(index.catalogs).toHaveLength(13);
  for (const id of ['cassini-mission', 'lro-mission', 'europa-clipper']) {
    const entries = index.catalogs.filter(entry => entry.id === id);
    expect(entries).toHaveLength(1);
    expect(entries[0].group).toBe('Missions');
    const catalog = await (await fetch(new URL(entries[0].catalog, base))).json();
    const build = datasetRegistry.datasets[`streamed-kernels/${id}`].build;
    expect(catalog.kernelStreaming.manifest).toBe(`/viewer/test-catalogs/__hosted/streamed-kernels/${id}/${build}/coverage.json`);
  }
  for (const path of ['cassini-soi.json', 'cassini-observations.json', 'lro-moon.json']) {
    expect(index.catalogs.some(entry => entry.catalog === `./${path}`)).toBe(false);
    // A direct load remains possible, regardless of discovery.
    const direct = await fetch(base + path);
    expect(direct.status).toBe(200);
    expect((await direct.json()).name).toBeTruthy();
  }
}, 30000);
