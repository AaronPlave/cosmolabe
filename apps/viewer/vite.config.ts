import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { createReadStream, readFileSync, existsSync, cpSync, readdirSync, statSync, mkdirSync, writeFileSync, renameSync, openSync, readSync, closeSync } from 'fs';
import { gunzipSync, gzipSync } from 'zlib';
import { createHash } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Stats } from 'node:fs';
import { loadDatasets, remotePrefix } from '../../scripts/data-hosting/lib/datasets.mjs';
import { createDevCatalogResolver } from '../../scripts/data-hosting/lib/dev-catalogs.mjs';
import { createDevAssetFallback } from '../../scripts/data-hosting/lib/dev-assets.mjs';

function normalizeBase(raw: string | undefined): string {
  if (!raw) return '/';
  let b = raw.startsWith('/') ? raw : `/${raw}`;
  if (!b.endsWith('/')) b = `${b}/`;
  return b;
}

// Self-built quantized-mesh `.terrain` files are gzipped on disk. The clean
// solution is to serve them with `Content-Encoding: gzip` and let the browser
// auto-decompress — but Vite's static handler's header sequencing trips up the
// loader's fetch path in practice (the QuantizedMeshLoader ends up parsing the
// gzip magic bytes as binary, throwing RangeError: Invalid typed array length).
//
// Workaround: intercept the request, gunzip the file in the dev-server process,
// and stream raw quantized-mesh bytes with no encoding header. Negligible CPU
// per tile (tiles are 2-50 KB) and removes the browser-decompression variable
// entirely.
const TERRAIN_DATA_DIR = path.resolve(__dirname, 'test-catalogs/data');
const TEST_CATALOGS_DIR = path.resolve(__dirname, 'test-catalogs');
const fusedTerrainPlugin = {
  name: 'fused-terrain-serve-decompressed',
  configureServer(server: any) {
    server.middlewares.use((req: any, res: any, next: any) => {
      const url: string | undefined = req.url;
      if (!url || !url.includes('-terrain-fused/') || !url.endsWith('.terrain')) {
        return next();
      }
      // Strip query string + base path to derive the on-disk path.
      const cleanUrl = url.split('?')[0];
      const match = cleanUrl.match(/\/((?:mars|moon)-terrain-fused\/\d+\/\d+\/\d+\.terrain)$/);
      if (!match) return next();
      const filePath = path.join(TERRAIN_DATA_DIR, match[1]);
      if (!existsSync(filePath)) return next();
      try {
        const gzipped = readFileSync(filePath);
        const decompressed = gunzipSync(gzipped);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(decompressed.length));
        res.setHeader('Cache-Control', 'no-cache');
        res.end(decompressed);
      } catch (err: any) {
        res.statusCode = 500;
        res.end(`Failed to serve terrain tile: ${err?.message ?? err}`);
      }
    });
  },
};

/** Revalidate local kernel files on a normal reload without resending their bodies. */
function sendKernelFile(req: IncomingMessage, res: ServerResponse, file: string, stat: Stats, type: string, cache: string): void {
  const tag = `W/"${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`;
  res.setHeader('ETag', tag);
  res.setHeader('Cache-Control', cache);
  const validators = req.headers['if-none-match']?.split(',').map((value) => value.trim());
  if ((req.method === 'GET' || req.method === 'HEAD') && (validators?.includes(tag) || validators?.includes('*'))) {
    res.statusCode = 304;
    res.end();
    return;
  }
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(stat.size));
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

// NAIF's archive sends no CORS headers, so a streamed catalog (#440) fetches
// archive kernels same-origin through here. Files are kept on disk under
// .naif-cache/ (gitignored): a kernel is downloaded from NAIF once per machine,
// then served locally. Only /pub/naif/ is proxied.
const NAIF_ORIGIN = 'https://naif.jpl.nasa.gov';
const NAIF_CACHE_DIR = path.resolve(__dirname, '.naif-cache');
const NAIF_PREPARED_DIR = path.resolve(__dirname, '.naif-prepared');
const naifProxyPlugin = {
  name: 'naif-kernel-proxy',
  configureServer(server: any) {
    const route = `${server.config.base}naif/`.replace(/\\/g, '/');
    const inflight = new Map<string, Promise<string>>();
    const download = (rel: string): Promise<string> => {
      const dest = path.join(NAIF_CACHE_DIR, rel);
      if (existsSync(dest)) return Promise.resolve(dest);
      let p = inflight.get(rel);
      if (!p) {
        p = (async () => {
          const t0 = Date.now();
          const res = await fetch(`${NAIF_ORIGIN}/${rel}`);
          if (!res.ok) throw Object.assign(new Error(`NAIF ${res.status} for ${rel}`), { status: res.status });
          const bytes = Buffer.from(await res.arrayBuffer());
          mkdirSync(path.dirname(dest), { recursive: true });
          const tmp = `${dest}.part${process.pid}`;
          writeFileSync(tmp, bytes);
          renameSync(tmp, dest);
          server.config.logger.info(`[naif] ${rel} ${(bytes.length / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
          return dest;
        })().finally(() => inflight.delete(rel));
        inflight.set(rel, p);
      }
      return p;
    };
    server.middlewares.use(async (req: any, res: any, next: any) => {
      if (!req.url) return next();
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (!pathname.startsWith(route)) return next();
      const rel = path.posix.normalize(pathname.slice(route.length));
      if (!rel.startsWith('pub/naif/') || rel.includes('..')) {
        res.statusCode = 403;
        res.end('Only /pub/naif/ is proxied');
        return;
      }
      // A byte range (native CK segments for acquisition geometry, #457) is
      // answered from the cache when the file is there and forwarded to NAIF
      // otherwise: a 528 MB archive file is never downloaded for 6 MB of it.
      const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (range) {
        try {
          const [start, end] = [Number(range[1]), Number(range[2])];
          const cached = path.join(NAIF_CACHE_DIR, rel);
          let body: Buffer;
          let total: number;
          if (existsSync(cached)) {
            total = statSync(cached).size;
            const fd = openSync(cached, 'r');
            body = Buffer.alloc(Math.max(0, Math.min(end, total - 1) - start + 1));
            readSync(fd, body, 0, body.length, start);
            closeSync(fd);
          } else {
            const upstream = await fetch(`${NAIF_ORIGIN}/${rel}`, { headers: { Range: `bytes=${start}-${end}` } });
            if (upstream.status !== 206) throw Object.assign(new Error(`NAIF ${upstream.status} for a range of ${rel}`), { status: upstream.status });
            total = Number(upstream.headers.get('content-range')?.split('/')[1]);
            body = Buffer.from(await upstream.arrayBuffer());
          }
          res.statusCode = 206;
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Range', `bytes ${start}-${start + body.length - 1}/${total}`);
          res.setHeader('Content-Length', String(body.length));
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.end(req.method === 'HEAD' ? undefined : body);
        } catch (err: any) {
          res.statusCode = err?.status === 404 ? 404 : 502;
          res.end(String(err?.message ?? err));
        }
        return;
      }
      try {
        const file = await download(rel);
        sendKernelFile(req, res, file, statSync(file), 'application/octet-stream', 'public, max-age=31536000, immutable');
      } catch (err: any) {
        res.statusCode = err?.status === 404 ? 404 : 502;
        res.end(String(err?.message ?? err));
      }
    });

    // Prepared kernels (scripts/prepare-cassini-mission-kernels.mjs): each file
    // gzipped on its own, big CKs split into whole-segment chunks, served as
    // raw .gz bytes (no Content-Encoding; the viewer gunzips and checks the
    // decoded length and sha256 against the manifest). A file missing from
    // .naif-prepared/ is made on first request from its archive original,
    // which comes through the same NAIF cache as /naif/.
    const preparedRoute = `${server.config.base}naif-prepared/`.replace(/\\/g, '/');
    const preparing = new Map<string, Promise<string>>();
    let preparedManifest: any = null;
    const prepare = (rel: string): Promise<string> => {
      const dest = path.join(NAIF_PREPARED_DIR, rel);
      if (existsSync(dest)) return Promise.resolve(dest);
      let p = preparing.get(rel);
      if (!p) {
        p = (async () => {
          preparedManifest ??= JSON.parse(readFileSync(path.resolve(__dirname, 'test-catalogs/cassini-mission.prepared.kernels.json'), 'utf8'));
          const entry = preparedManifest.kernels.find((k: any) => k.url === `../naif-prepared/${rel}`);
          if (!entry) throw Object.assign(new Error(`${rel} is not in the prepared manifest`), { status: 404 });
          const originalName: string = entry.preparedFrom ?? entry.name;
          const original = JSON.parse(readFileSync(path.resolve(__dirname, 'test-catalogs/cassini-mission.kernels.json'), 'utf8'))
            .kernels.find((k: any) => k.name === originalName);
          if (!original?.url?.startsWith('../naif/')) throw new Error(`${rel}: no archive original`);
          const t0 = Date.now();
          const source = readFileSync(await download(original.url.slice('../naif/'.length)));
          let bytes: Buffer = source;
          if (entry.preparedFrom) {
            const lib = await import('../../scripts/prepare-cassini-mission-kernels.mjs');
            const chunkBytes = Number(/chunk<=(\d+)/.exec(preparedManifest.prepared?.settings ?? '')?.[1]);
            const index = Number(/\.p(\d+)\.[^.]+$/.exec(entry.name)?.[1]) - 1;
            const daf = lib.readDaf(source);
            const group = lib.groupSegments(daf, chunkBytes)[index];
            if (!group) throw new Error(`${rel}: no segment group ${index + 1} in ${originalName}`);
            bytes = lib.writeDafSubset(daf, group, entry.name);
          }
          const hash = createHash('sha256').update(bytes).digest('hex');
          if (bytes.length !== entry.bytes || (entry.sha256 && hash !== entry.sha256)) {
            throw new Error(`${rel}: prepared bytes do not match the manifest (${bytes.length} B, sha256 ${hash.slice(0, 12)})`);
          }
          const gz = gzipSync(bytes, { level: 6 });
          mkdirSync(path.dirname(dest), { recursive: true });
          const tmp = `${dest}.part${process.pid}`;
          writeFileSync(tmp, gz);
          renameSync(tmp, dest);
          server.config.logger.info(`[naif-prepared] ${rel} ${(gz.length / 1e6).toFixed(1)} MB gz in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
          return dest;
        })().finally(() => preparing.delete(rel));
        preparing.set(rel, p);
      }
      return p;
    };
    server.middlewares.use(async (req: any, res: any, next: any) => {
      if (!req.url) return next();
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (!pathname.startsWith(preparedRoute)) return next();
      const rel = path.posix.normalize(decodeURIComponent(pathname.slice(preparedRoute.length)));
      if (rel.includes('..') || !rel.endsWith('.gz')) {
        res.statusCode = 403;
        res.end('Only prepared .gz kernels are served here');
        return;
      }
      try {
        const file = await prepare(rel);
        sendKernelFile(req, res, file, statSync(file), 'application/gzip', 'public, max-age=31536000, immutable');
      } catch (err: any) {
        res.statusCode = err?.status === 404 ? 404 : 502;
        res.end(String(err?.message ?? err));
      }
    });
  },
};

// Locally staged streamed-kernel products (scripts/prepare-streamed-kernels.mjs
// --publication-dir apps/viewer/.naif-publication/<dataset>), served as the
// data host would: immutable objects, raw .gz bytes, no Content-Encoding.
const NAIF_PUBLICATION_DIR = path.resolve(__dirname, '.naif-publication');
const naifPublicationPlugin = {
  name: 'naif-publication',
  configureServer(server: any) {
    const route = `${server.config.base}naif-publication/`.replace(/\\/g, '/');
    server.middlewares.use((req: any, res: any, next: any) => {
      if (!req.url) return next();
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (!pathname.startsWith(route)) return next();
      const file = path.resolve(NAIF_PUBLICATION_DIR, pathname.slice(route.length));
      if (!file.startsWith(`${NAIF_PUBLICATION_DIR}${path.sep}`) || path.basename(file).startsWith('.') || !existsSync(file)) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const stat = statSync(file);
      if (!stat.isFile()) return next();
      const manifest = file.endsWith('.json');
      sendKernelFile(req, res, file, stat, manifest ? 'application/json' : 'application/octet-stream',
        manifest ? 'no-cache' : 'public, max-age=31536000, immutable');
    });
  },
};

const testCatalogsPlugin = {
  name: 'test-catalogs-static-files',
  configureServer(server: any) {
    const route = `${server.config.base}test-catalogs/`.replace(/\\/g, '/');
    const hostedRoute = `${route}__hosted/`;
    const datasets = loadDatasets().datasets;
    const resolveCatalog = createDevCatalogResolver({
      datasets,
      baseUrl: process.env.DATA_BASE_URL,
      hostedBaseUrl: hostedRoute,
      mode: process.env.DEV_DATA_MODE ?? 'auto',
      log: (message: string) => server.config.logger.info(message),
    });
    const fallback = createDevAssetFallback({
      datasets,
      baseUrl: process.env.DATA_BASE_URL || 'https://data.aaronplave.com',
      mode: process.env.DEV_DATA_MODE || 'auto',
    });
    const contentTypes: Record<string, string> = {
      '.json': 'application/json; charset=utf-8',
      '.cosmo': 'text/plain; charset=utf-8',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.html': 'text/html; charset=utf-8',
      '.gz': 'application/gzip',
      '.terrain': 'application/octet-stream',
    };
    server.middlewares.use(async (req: any, res: any, next: any) => {
      if (!req.url) return next();
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      } catch {
        res.statusCode = 400;
        res.end('Bad request');
        return;
      }
      if (!pathname.startsWith(route)) return next();
      // Hosted catalog choices bypass local files for the whole product. Keep
      // them same-origin so arbitrary development ports need no CDN CORS rule.
      if (pathname.startsWith(hostedRoute)) {
        const hostedPath = pathname.slice(hostedRoute.length);
        for (const ds of Object.values(datasets)) {
          if (!ds.build || ds.localOnly) continue;
          const prefix = remotePrefix(ds);
          if (hostedPath.startsWith(prefix) && fallback(req, res, ds.catalogPrefix + hostedPath.slice(prefix.length))) return;
        }
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const filePath = path.resolve(TEST_CATALOGS_DIR, pathname.slice(route.length));
      if (!filePath.startsWith(`${TEST_CATALOGS_DIR}${path.sep}`)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      let stat;
      try {
        stat = statSync(filePath);
      } catch (error: any) {
        if ((error.code === 'ENOENT' || error.code === 'ENOTDIR') &&
          fallback(req, res, path.relative(TEST_CATALOGS_DIR, filePath).split(path.sep).join('/'))) return;
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      if (!stat.isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      // Product manifests and other assets stay byte-for-byte local. Only
      // catalog documents are resolved. Direct missing-asset requests retain the
      // existing pinned proxy fallback (including its local-only mode).
      const relative = path.relative(TEST_CATALOGS_DIR, filePath).split(path.sep).join('/');
      if (relative.endsWith('.json') && !/^(data|kernels|textures|models)\//.test(relative)) {
        try {
          const json = JSON.parse(readFileSync(filePath, 'utf8'));
          const body = JSON.stringify(await resolveCatalog(json, relative));
          res.setHeader('Content-Type', contentTypes['.json']);
          res.setHeader('Content-Length', String(Buffer.byteLength(body)));
          res.setHeader('Cache-Control', 'no-cache');
          res.end(req.method === 'HEAD' ? undefined : body);
        } catch (error: any) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(`Development catalog unavailable: ${error.message}`);
        }
        return;
      }
      const contentType = contentTypes[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
      if (relative.startsWith('kernels/')) {
        sendKernelFile(req, res, filePath, stat, contentType, 'no-cache');
        return;
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Cache-Control', 'no-cache');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(filePath).pipe(res);
    });
  },
};

// Examples are development conveniences by default. A deployment that offers
// them opts in explicitly; hosted datasets are filtered from that optional copy.
const hostedData = process.env.HOSTED_DATA === '1';
const bundleTestCatalogs = process.env.BUNDLE_TEST_CATALOGS === '1';
const bundleTestCatalogsPlugin = {
  name: 'bundle-test-catalogs',
  apply: 'build' as const,
  async writeBundle(options: any) {
    const outDir = options.dir ?? path.resolve(__dirname, 'dist');
    const catalogsOutDir = path.join(outDir, 'test-catalogs');
    mkdirSync(catalogsOutDir, { recursive: true });
    const { loadDatasets } = await import('../../scripts/data-hosting/lib/datasets.mjs');
    const { publicDirCopyFilter } = await import('../../scripts/data-hosting/lib/public-dir-filter.mjs');
    const datasets = loadDatasets().datasets;
    let keep = publicDirCopyFilter(
      Object.fromEntries(Object.entries(datasets).filter(([, ds]) => ds.localOnly)),
      TEST_CATALOGS_DIR,
    );
    if (hostedData) {
      // HOSTED_DATA_SKIP=id,id also skips datasets that are not pinned yet.
      const alsoSkip = (process.env.HOSTED_DATA_SKIP ?? '').split(',').filter(Boolean);
      keep = publicDirCopyFilter(datasets, TEST_CATALOGS_DIR, alsoSkip);
    }
    for (const name of readdirSync(TEST_CATALOGS_DIR)) {
      const src = path.join(TEST_CATALOGS_DIR, name);
      if (keep(src)) cpSync(src, path.join(catalogsOutDir, name), { recursive: true, filter: keep });
    }
  },
};

export default defineConfig({
  base: normalizeBase(process.env.VITE_BASE),
  plugins: [
    svelte(),
    tailwindcss(),
    fusedTerrainPlugin,
    naifProxyPlugin,
    naifPublicationPlugin,
    testCatalogsPlugin,
    ...(bundleTestCatalogs ? [bundleTestCatalogsPlugin] : []),
  ],
  publicDir: 'public',
  // The spice-cache relay worker pulls in further chunks (CSPICE WASM bindings),
  // so it can't use the default IIFE format which forbids code-splitting.
  worker: { format: 'es' },
  resolve: {
    alias: {
      $lib: path.resolve(__dirname, './src/lib'),
    },
  },
  server: {
    fs: {
      // Allow serving files from the monorepo root (needed for workspace packages)
      allow: [path.resolve(__dirname, '../..')],
    },
    watch: {
      // Follow symlinks so chokidar watches the real package source files
      followSymlinks: true,
      // Self-hosted Mars and Moon terrain have ~700k–1.2M tile files each; watching every one of
      // them blows past fsevents' per-process file descriptor limit on macOS
      // and stalls the dev server. The tiles are static; HMR isn't useful for
      // them. Same goes for the multi-GB source GeoTIFFs in scripts/.
      ignored: [
        // Archive kernels cached by naifProxyPlugin.
        '**/.naif-cache/**',
        '**/.naif-prepared/**',
        '**/.naif-publication/**',
        '**/.naif-sources/**',
        // The embeddable build's output (npm run build:embed) is not app source.
        '**/dist-embed/**',
        '**/test-catalogs/data/mars-terrain-fused/**',
        // Retired pre-#50 pyramid; existing checkouts may still hold its ~700k files.
        '**/test-catalogs/data/mars-terrain/**',
        '**/scripts/build-mars-terrain/data/**',
        '**/test-catalogs/data/moon-terrain-fused/**',
        '**/test-catalogs/data/moon-terrain-polar/**',
        '**/test-catalogs/data/moon-terrain-cube/**',
        '**/test-catalogs/data/moon-imagery-cube-*/**',
        '**/scripts/build-moon-terrain/data/**',
      ],
    },
  },
  optimizeDeps: {
    // Scientific assets contain no dependency entrypoints.
    entries: ['index.html'],
    // Don't pre-bundle workspace packages — use source directly for HMR
    exclude: ['@cosmolabe/control', '@cosmolabe/core', '@cosmolabe/three'],
    // Only the shape-model worker imports this path. Found late, it reloads the page as the camera nears a moon.
    include: ['three/addons/loaders/GLTFLoader.js'],
  },
});
