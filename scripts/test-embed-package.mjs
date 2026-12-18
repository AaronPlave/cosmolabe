#!/usr/bin/env node
/**
 * The embeddable workspace as an installed package: `npm pack` the viewer,
 * unpack it into a throwaway project outside the repository, typecheck a
 * plain TypeScript host against the shipped declarations, build it with an
 * ordinary Vite (no Svelte plugin, no Cosmolabe configuration), serve the
 * result and mount the workspace in a browser.
 *
 * Proves the tarball is self-contained: its JavaScript, declarations, CSS,
 * workers, WASM and data assets. Run after `npm run build:embed`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = (name) => path.join(ROOT, 'node_modules/.bin', name);
const dir = mkdtempSync(path.join(tmpdir(), 'cosmolabe-embed-'));
const PORT = Number(process.env.EMBED_PACKAGE_PORT ?? 5298);

try {
  // Pack and unpack: exactly what `npm install <tarball>` would place.
  execFileSync('npm', ['pack', '--pack-destination', dir], { cwd: path.join(ROOT, 'apps/viewer'), stdio: 'pipe' });
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  const target = path.join(dir, 'node_modules/@cosmolabe/viewer');
  mkdirSync(target, { recursive: true });
  execFileSync('tar', ['-xzf', path.join(dir, tarball), '-C', target, '--strip-components=1']);
  const shipped = readdirSync(path.join(target, 'dist-embed'));
  if (!shipped.includes('cosmolabe.js') || !shipped.includes('cosmolabe.d.ts')) throw new Error(`tarball lacks the build: ${shipped}`);

  const output = path.join(target, 'dist-embed');
  const seen = new Set();
  function verifyCoreEntry(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const js = readFileSync(file, 'utf8');
    if (/trek\.nasa\.gov|gibs\.earthdata\.nasa\.gov|imagery-providers\.js/.test(js)) {
      throw new Error(`Optional imagery provider code in the generic embed entry: ${file}`);
    }
    for (const pathMatch of js.matchAll(/(?:^|[;}])(?:import|export)[^;]*?from\s*["'](\.\/[^"']+\.js)["']/g)) {
      verifyCoreEntry(path.resolve(path.dirname(file), pathMatch[1]));
    }
  }
  verifyCoreEntry(path.join(output, 'cosmolabe.js'));
  const kernels = ['naif0012.tls', 'de440s-inner-cassini.bsp'];
  const publicDir = path.join(dir, 'public');
  mkdirSync(publicDir);
  const referenceTile = new PNG({ width: 256, height: 256 });
  referenceTile.data.fill(255);
  writeFileSync(path.join(publicDir, 'reference.png'), PNG.sync.write(referenceTile));
  for (const kernel of kernels) copyFileSync(path.join(ROOT, 'kernels/fixtures', kernel), path.join(publicDir, kernel));

  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><h1>Consumer</h1><div id="v" style="width:800px;height:500px"></div><script type="module" src="./main.ts"></script></body></html>');
  writeFileSync(path.join(dir, 'main.ts'), `
import { mountCosmolabe, HostDataAdapter, type ImageryProvider, type MissionStateSource, type RendererPluginRegistration } from '@cosmolabe/viewer';

const adapter = new HostDataAdapter('consumer');
// A spacecraft parked 7000 km along J2000 +X from Earth, with a known attitude.
const source: MissionStateSource = {
  id: 'probe',
  position: { timeScale: 'TDB', frame: 'J2000', center: 'Earth', positionUnits: 'km', velocityUnits: 'km/s', maxSampleSpacing: 120 },
  async request(_channel, w) {
    const samples = [];
    for (let t = Math.ceil(w.start / 60) * 60; t <= w.end; t += 60) samples.push({ t, position: [7000, 0, 0], velocity: [0, 0, 0] });
    return adapter.supply({ window: { start: w.start, end: w.end }, samples }, { id: 'parked', kind: 'trajectory', classification: 'synthetic' });
  },
};
const imageryProvider: ImageryProvider = {
  id: 'consumer-imagery',
  label: 'Consumer imagery',
  async search({ signal }) { signal.throwIfAborted(); return []; },
  async resolve() { throw new Error('No products in this fixture'); },
};
const container = document.getElementById('v')!;
const blank = await mountCosmolabe(container);
const template = new URL('reference.png?tile={z}/{x}/{y}', location.href).href;
await blank.loadCatalog({ json: { name: 'Clean embed', defaultTime: '2004-07-01T00:00:00Z', items: [
  { name: 'Earth', naifId: 399, trajectory: { type: 'FixedPoint', position: [0, 0, 0] },
    rotationModel: { type: 'Builtin', name: 'IAU_EARTH' },
    geometry: { type: 'Globe', radius: 6378, imagery: [{ id: 'base', url: template, levels: 1 }] } },
] } });
if (blank.control.listImageryProviders?.().length) throw new Error('Clean embed installed imagery adapters');
for (const kind of ['xyz', 'tms'] as const) {
  const added = await blank.control.addImagery!('Earth', { kind, template, body: 'Earth', projection: 'geographic',
    latitudeConvention: 'geodetic', levels: 1, tileSize: 256 });
  if (!blank.control.removeImagery!('Earth', added.id)) throw new Error('Could not remove custom imagery in the clean embed');
}
blank.dispose();
const { createTrekImageryProvider, createGibsImageryProvider, createCtxImageryProvider } = await import('@cosmolabe/viewer/imagery-providers');
const { createCommLinkRegistration } = await import('@cosmolabe/viewer/renderer-plugins');
// Host contact state, set before any scene: each scene's fresh plugin draws it.
const links = createCommLinkRegistration();
links.setContactWindows(adapter.supply([{ spacecraft: 'Probe', station: 'Earth', startEt: 0, endEt: 1e9 }],
  { id: 'consumer-contacts', kind: 'analysis', classification: 'authoritative' }));
// A consumer's own plugin: counts scenes, and sees whether the link is drawn.
const plugins = { setups: 0, disposals: 0, visibleLines: 0 };
const probePlugin: RendererPluginRegistration = {
  id: 'consumer-probe',
  appliesTo: (scene) => scene.hasBody('Probe'),
  create: () => ({
    name: 'consumer-probe',
    onSceneSetup() { plugins.setups++; },
    onAfterRender(_et, context) {
      const children = (context.scene as { children: { type: string; visible: boolean }[] }).children;
      plugins.visibleLines = children.filter((c) => c.type === 'Line' && c.visible).length;
    },
    dispose() { plugins.disposals++; },
  }),
};
// A plugin whose disposer throws must not stop the others' teardown, or the scene's.
const throwsOnDispose: RendererPluginRegistration = {
  id: 'consumer-throws-on-dispose',
  create: () => ({ name: 'throws-on-dispose', dispose() { throw new Error('consumer disposer'); } }),
};
const viewer = await mountCosmolabe(container, {
  missionState: [source],
  imageryProviders: [imageryProvider, createTrekImageryProvider(), createGibsImageryProvider(), createCtxImageryProvider()],
  rendererPlugins: [links, throwsOnDispose, probePlugin],
});
const catalog = { name: 'Consumer', defaultTime: '2004-07-01T00:00:00Z',
  spiceKernels: ${JSON.stringify(kernels)}, items: [
  { name: 'Sun', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
  { name: 'Earth', center: 'Sun', trajectory: { type: 'FixedPoint', position: [1.5e8, 0, 0] }, geometry: { type: 'Globe', radius: 6378 } },
  { name: 'Probe', center: 'Earth', class: 'spacecraft', trajectory: { type: 'MissionState', source: 'probe' } },
  { name: 'Saturn barycenter', center: 'Sun', trajectoryFrame: 'J2000',
    trajectory: { type: 'Spice', target: '6', center: '10' } },
] } satisfies import('@cosmolabe/viewer').CatalogInput['json'];
await viewer.loadCatalog({ json: catalog });
const initialProviders = JSON.stringify(viewer.control.listImageryProviders?.());
await viewer.loadCatalog({ json: catalog });
if (initialProviders !== JSON.stringify(viewer.control.listImageryProviders?.())) throw new Error('Provider list changed on reload');
viewer.control.setPlaying(false);
for (let i = 0; i < 100 && !viewer.control.getObjectState('Probe')?.position; i++) await new Promise((r) => setTimeout(r, 25));
for (let i = 0; i < 100 && !plugins.visibleLines; i++) await new Promise((r) => setTimeout(r, 25));
const result = {
  probe: viewer.control.getObjectState('Probe', { frame: 'J2000', center: 'Earth' }),
  imageryProviders: viewer.control.listImageryProviders?.(),
  plugins: { ...plugins },
  saturn: viewer.control.getObjectState('Saturn barycenter', {
    frame: 'J2000', center: 'Sun', time: { kind: 'calendar', text: '2004-183T00:00:00Z' },
  }),
};
// Unmount on request, once the page's other checks are done: every remaining
// plugin is disposed, even after one disposer throws.
(window as unknown as { unmount(): Promise<unknown> }).unmount = async () => {
  await viewer.dispose();
  return { ...plugins };
};
(window as unknown as { result: unknown }).result = result;
`);
  writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', lib: ['ES2022', 'DOM', 'DOM.Iterable'], strict: true, noEmit: true, skipLibCheck: false, types: [] },
    files: ['main.ts'],
  }));

  execFileSync(bin('tsc'), ['-p', dir], { stdio: 'inherit' });
  console.log('  ✓ host typechecks against the shipped declarations');
  writeFileSync(path.join(dir, 'vite.config.mjs'), "export default { base: './', build: { target: 'es2022', chunkSizeWarningLimit: 4000 } };\n");
  execFileSync(bin('vite'), ['build', '--logLevel', 'warn'], { cwd: dir, stdio: 'inherit' });
  console.log('  ✓ ordinary Vite production build');

  const server = spawn(bin('vite'), ['preview', '--port', String(PORT), '--strictPort'], { cwd: dir, stdio: 'pipe' });
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on('data', (d) => String(d).includes(String(PORT)) && resolve());
      server.on('exit', (code) => reject(new Error(`vite preview exited ${code}`)));
    });
    const browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        window.spiceWorkerKernelCount = 0;
        const BrowserWorker = window.Worker;
        window.Worker = class extends BrowserWorker {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', (event) => {
              if (event.data?.type === 'kernelLoaded') window.spiceWorkerKernelCount++;
            });
          }
        };
      });
      const errors = [];
      const providerRequests = [];
      page.on('request', request => {
        if (/trek\.nasa\.gov|gibs\.earthdata\.nasa\.gov|astro\.arcgis\.com/.test(request.url())) providerRequests.push(request.url());
      });
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()}`));
      const wasmResponse = page.waitForResponse(response => response.ok()
        && new URL(response.url()).pathname.endsWith('.wasm')
        && new URL(response.url()).pathname.includes('cspice'));
      await page.goto(`http://localhost:${PORT}/`);
      const wasm = await (await wasmResponse).body();
      if (!wasm.equals(readFileSync(path.join(ROOT, 'packages/cspice-wasm/wasm/cspice.wasm')))) {
        throw new Error('the consumer served different CSPICE WASM bytes');
      }
      await page.waitForFunction(() => window.result !== undefined, null, { timeout: 60_000 });
      await page.waitForFunction(count => window.spiceWorkerKernelCount >= count, kernels.length, { timeout: 30_000 });
      const result = await page.evaluate(() => window.result);
      const providers = result?.imageryProviders?.map(({ id }) => id).join(',');
      if (providers !== 'consumer-imagery,nasa-trek,nasa-gibs,murray-lab-ctx') {
        throw new Error(`Unexpected embedded imagery providers: ${providers}`);
      }
      // Two scenes: a fresh plugin each, the first disposed with its scene.
      const plugins = result?.plugins;
      if (plugins?.setups !== 2 || plugins?.disposals !== 1 || plugins?.visibleLines !== 1) {
        throw new Error(`Unexpected consumer renderer plugins: ${JSON.stringify(plugins)}`);
      }
      const p = result?.probe?.position;
      if (!p || Math.hypot(p[0] - 7000, p[1], p[2]) > 1e-9) throw new Error(`state ${JSON.stringify(result)}`);
      // de440s reference at 2004-07-01T00:00:00 UTC, as in spice.test.ts.
      const saturn = result?.saturn?.position;
      if (!saturn || Math.hypot(saturn[0] + 384016039.3242731, saturn[1] - 1192912618.287345,
        saturn[2] - 509243085.7438889) > 1e-3) throw new Error(`SPICE state ${JSON.stringify(result?.saturn)}`);
      const fonts = await page.evaluate(() => [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family));
      if (!fonts.some((f) => /Public Sans/.test(f))) throw new Error(`workspace fonts not loaded: ${fonts}`);
      if (providerRequests.length) throw new Error(`Provider network requests on scene setup: ${providerRequests.join(', ')}`);
      const unmounted = await page.evaluate(() => window.unmount());
      if (unmounted?.disposals !== 2) throw new Error(`Plugins not disposed on unmount: ${JSON.stringify(unmounted)}`);
      if (errors.length) throw new Error(errors.join('\n'));
      console.log('  ✓ mounts from the installed package; workers, WASM, fonts, state and renderer plugins work');
    } finally {
      await browser.close();
    }
  } finally {
    server.kill();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
