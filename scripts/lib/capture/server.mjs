/**
 * The files one capture reads, on a loopback port that lives as long as it
 * does: the capture page, and the catalog with everything beside it. Paths
 * carry a random token, so no other local page or user can read through it.
 * Missing managed data comes from the pinned hosted build, as in `vite dev`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createDevAssetFallback } from '../../data-hosting/lib/dev-assets.mjs';
import { createDevCatalogResolver, DEFAULT_DEV_DATA_BASE_URL } from '../../data-hosting/lib/dev-catalogs.mjs';
import { loadDatasets, remotePrefix } from '../../data-hosting/lib/datasets.mjs';
import { ROOT } from './request.mjs';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const VIEWER = 'apps/viewer/';
const CATALOGS = `${VIEWER}test-catalogs/`;
const HOSTED = `${CATALOGS}__hosted/`;

const within = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** A git-lfs pointer in place of the file: 200 bytes that no decoder will explain. */
async function isLfsPointer(path, size) {
  if (size > 300) return false;
  return (await readFile(path, 'latin1')).startsWith('version https://git-lfs');
}

/**
 * @param {{ pageDir: string, catalogPath?: string, env?: NodeJS.ProcessEnv }} options
 */
export async function startCaptureServer({ pageDir, catalogPath, env = process.env }) {
  const token = randomBytes(16).toString('hex');
  // A catalog in the repository may refer to anything in it; one elsewhere, to its own directory.
  const catalog = catalogPath && await realpath(catalogPath);
  const root = catalog && !within(ROOT, catalog) ? dirname(catalog) : ROOT;
  /** What was asked for and not served, by path, with the reason. */
  const missing = new Map();
  /** SHA-256 of each JSON file as it is on disk. */
  const hashes = new Map();

  const datasets = root === ROOT ? loadDatasets().datasets : {};
  const baseUrl = env.DATA_BASE_URL || DEFAULT_DEV_DATA_BASE_URL;
  const mode = env.DEV_DATA_MODE || 'auto';
  const resolveCatalog = createDevCatalogResolver({ datasets, baseUrl, mode, hostedBaseUrl: `/${token}/files/${HOSTED}`, log: () => {} });
  const hosted = createDevAssetFallback({ datasets, baseUrl, mode });

  const refuse = (res, rel, status, reason) => {
    missing.set(rel, reason);
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(reason);
  };
  const send = (req, res, path, body) => {
    res.writeHead(200, { 'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache',
      ...(body ? { 'Content-Length': body.length } : {}) });
    if (req.method === 'HEAD') res.end();
    else if (body) res.end(body);
    else createReadStream(path).on('error', err => res.destroy(err)).pipe(res);
  };

  async function file(req, res, base, rel, isData) {
    if (rel.split('/').some(part => part.startsWith('.') || part.includes('\\') || part.includes('\0'))) return refuse(res, rel, 403, 'Hidden files and parent directories are not served.');
    const managed = isData && rel.startsWith(CATALOGS) ? rel.slice(CATALOGS.length) : null;
    /** The pinned hosted copy, if this is managed data. `local`: why the file here cannot be used. */
    const fromHost = local => {
      if (managed === null) return false;
      res.once('finish', () => { if (res.statusCode >= 400) missing.set(rel, `${local} The hosted copy answered ${res.statusCode}.`); });
      if (!managed.startsWith('__hosted/')) return hosted(req, res, managed);
      const path = managed.slice('__hosted/'.length);
      return Object.values(datasets).some(ds => {
        const prefix = ds.build && !ds.localOnly ? remotePrefix(ds) : null;
        return prefix && path.startsWith(prefix) && hosted(req, res, ds.catalogPrefix + path.slice(prefix.length));
      });
    };
    let path = resolve(base, rel), info;
    try {
      path = await realpath(path);
      info = await stat(path);
    } catch { info = null; }
    if (info && !within(base, path)) return refuse(res, rel, 403, 'Outside the catalog’s directory.');
    if (!info?.isFile()) return fromHost('No such file.') || refuse(res, rel, 404, 'No such file.');
    if (await isLfsPointer(path, info.size)) {
      const hint = `Only its git-lfs pointer is here. Run: git lfs pull --include ${JSON.stringify(rel)}`;
      return fromHost(hint) || refuse(res, rel, 404, hint);
    }
    if (extname(path) === '.json' && isData) {
      const bytes = await readFile(path);
      hashes.set(rel, createHash('sha256').update(bytes).digest('hex'));
      if (managed !== null && !/^(data|kernels|textures|models)\//.test(managed)) {
        let json;
        try { json = JSON.parse(bytes); } catch { return send(req, res, path, bytes); }
        return send(req, res, path, Buffer.from(JSON.stringify(await resolveCatalog(json, managed))));
      }
      return send(req, res, path, bytes);
    }
    if (path.endsWith('.terrain')) {
      const bytes = await readFile(path);
      return send(req, res, path, bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes);
    }
    return send(req, res, path);
  }

  const server = createServer((req, res) => {
    let path;
    try { path = decodeURIComponent(req.url.split('?')[0]); } catch { return void res.writeHead(400).end(); }
    const route = /^\/([0-9a-f]+)\/(app|files)\/(.+)$/.exec(path);
    if (route?.[1] !== token || (req.method !== 'GET' && req.method !== 'HEAD')) return void res.writeHead(404).end();
    file(req, res, route[2] === 'app' ? pageDir : root, route[3], route[2] === 'files').catch(err => {
      if (res.headersSent) res.destroy(err);
      else refuse(res, route[3], 500, err.message);
    });
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const filesUrl = `${origin}/${token}/files/`;
  return {
    origin, token, missing, hashes,
    // Otherwise a machine with 4 GiB or less gets a phone's limits, and with them another picture (docs/device-budget.md).
    pageUrl: `${origin}/${token}/app/capture.html?deviceBudget=standard`,
    catalogUrl: catalog && filesUrl + relative(root, catalog).split(sep).map(encodeURIComponent).join('/'),
    /** The path a served address stands for, or null for any other address. */
    pathOf: url => (url.startsWith(filesUrl) ? decodeURIComponent(url.slice(filesUrl.length).split(/[?#]/)[0]) : null),
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
