/**
 * The files one capture reads, on a loopback port that lives as long as it
 * does: the capture page, and the catalog with everything beside it. Paths
 * carry a random token, so no other local page or user can read through it.
 * Missing managed data comes from the pinned hosted build, as in `vite dev`.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createDevAssetFallback } from '../../data-hosting/lib/dev-assets.mjs';
import { createDevCatalogResolver, DEFAULT_DEV_DATA_BASE_URL } from '../../data-hosting/lib/dev-catalogs.mjs';
import { loadDatasets, remotePrefix } from '../../data-hosting/lib/datasets.mjs';
import { matchDataset } from '../../data-hosting/lib/hosted-catalogs.mjs';
import { sha256 } from './output.mjs';
import { ROOT } from './request.mjs';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const VIEWER = 'apps/viewer/';
const CATALOGS = `${VIEWER}test-catalogs/`;
const HOSTED = `${CATALOGS}__hosted/`;

/** Data the viewer's own catalogs share, as opposed to a catalog. */
const isManagedData = rel => rel.startsWith(CATALOGS) && /^(data|kernels|textures|models)\//.test(rel.slice(CATALOGS.length));
const within = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** A git-lfs pointer in place of the file: 200 bytes that no decoder will explain. */
async function isLfsPointer(path, size) {
  if (size > 300) return false;
  return (await readFile(path, 'latin1')).startsWith('version https://git-lfs');
}

/** What describes a local copy of a dataset, by kind of product. Kernel sets have nothing of the sort. */
const MANIFESTS = ['terrain-product.json', 'surface-product.json', 'coverage.json', 'layer.json', 'manifest.json'];
async function localRevision(dir) {
  for (const name of MANIFESTS) {
    try { return `${name} sha256:${sha256(await readFile(resolve(dir, name)))}`; } catch { /* the next one */ }
  }
  return 'unknown';
}

/** The published dataset and build a path under a data host belongs to, or null. */
export function hostedDataset(path, datasets) {
  let best = null;
  for (const [dataset, ds] of Object.entries(datasets)) {
    const stem = remotePrefix(ds, 'x').slice(0, -2);
    const revision = path.startsWith(stem) && path.slice(stem.length).split('/')[0];
    if (revision && !(best && best.stem.length >= stem.length)) best = { stem, dataset, revision };
  }
  return best && { dataset: best.dataset, revision: best.revision };
}

/**
 * @param {{ pageDir: string, catalogPath?: string, env?: NodeJS.ProcessEnv, datasets?: Record<string, object> }} options
 */
export async function startCaptureServer({ pageDir, catalogPath, env = process.env, datasets: registry = loadDatasets().datasets }) {
  const token = randomBytes(16).toString('hex');
  // A catalog in the repository may refer to anything in it; one elsewhere, to its own directory.
  const catalog = catalogPath && await realpath(catalogPath);
  const root = catalog && !within(ROOT, catalog) ? dirname(catalog) : ROOT;
  /** What was asked for and not served, by path, with the reason. */
  const missing = new Map();
  /** Of each JSON file: SHA-256 as it is on disk, and as the browser got it, with managed data at its public address. */
  const hashes = new Map();
  /** Of each data file asked for: its source once it was served, null until then. */
  const read = new Map();
  const note = (rel, dataset, source, revision) => read.set(rel, { dataset, source, revision });

  const datasets = root === ROOT ? registry : {};
  const baseUrl = env.DATA_BASE_URL || DEFAULT_DEV_DATA_BASE_URL;
  const mode = env.DEV_DATA_MODE || 'auto';
  const { origin: dataOrigin, pathname } = new URL(baseUrl);
  const publicBase = `${dataOrigin}${pathname.replace(/\/+$/, '')}/`;
  const hostedBaseUrl = `/${token}/files/${HOSTED}`;
  /** By dataset, once something of it is served. */
  const localRevisions = {};
  const resolveCatalog = createDevCatalogResolver({ datasets, baseUrl, mode, hostedBaseUrl, log: () => {} });
  const hosted = createDevAssetFallback({ datasets, baseUrl, mode });

  const refuse = (res, rel, status, reason) => {
    missing.set(rel, reason);
    read.delete(rel);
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
    if (isData && !read.has(rel)) {
      read.set(rel, null);
      // Given up by the page before it was answered.
      res.once('close', () => { if (read.get(rel) === null) read.delete(rel); });
    }
    const managed = isData && rel.startsWith(CATALOGS) ? rel.slice(CATALOGS.length) : null;
    /** The pinned hosted copy, if this is managed data. `local`: why the file here cannot be used. */
    const fromHost = local => {
      if (managed === null) return false;
      const pinned = managed.startsWith('__hosted/') ? hostedDataset(managed.slice('__hosted/'.length), datasets) : matchDataset(managed, datasets);
      res.once('finish', () => {
        if (res.statusCode >= 400) {
          missing.set(rel, `${local} The hosted copy answered ${res.statusCode}.`);
          read.delete(rel);
        } else if (pinned) note(rel, pinned.dataset ?? pinned.id, 'hosted', pinned.revision ?? pinned.ds.build);
      });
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
    const isJson = isData && extname(path) === '.json';
    if (isData && (!isJson || isManagedData(rel))) {
      const match = managed !== null && matchDataset(managed, datasets);
      if (match) localRevisions[match.id] ??= localRevision(resolve(ROOT, match.ds.localDir));
      note(rel, match ? match.id : null, 'local', match ? await localRevisions[match.id] : 'unknown');
    }
    if (isJson) {
      // A JSON file is a catalog or, when the page does not name it as one, data without a version.
      if (!isManagedData(rel)) note(rel, null, 'local', 'unknown');
      const bytes = await readFile(path);
      const raw = sha256(bytes);
      hashes.set(rel, { sha256: raw, effectiveSha256: raw });
      if (managed === null || isManagedData(rel)) return send(req, res, path, bytes);
      let json;
      try { json = JSON.parse(bytes); } catch { return send(req, res, path, bytes); }
      const before = JSON.stringify(json), after = JSON.stringify(await resolveCatalog(json, managed));
      if (after === before) return send(req, res, path, bytes);
      // The address served carries this run's token; the one hashed is the same in every run.
      hashes.set(rel, { sha256: raw, effectiveSha256: sha256(after.replaceAll(hostedBaseUrl, publicBase)) });
      return send(req, res, path, Buffer.from(after));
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
    /** Whether any of these addresses is a file here that is no longer as it was served. */
    async changedSince(urls) {
      for (const rel of urls.map(this.pathOf)) {
        if (rel === null) continue;
        try { if (sha256(await readFile(resolve(root, rel))) !== hashes.get(rel)?.sha256) return true; } catch { return true; }
      }
      return false;
    },
    /**
     * The source of every data file asked for, by `placeOf` its address: a published build, a local copy's manifest, or
     * unknown; null while its answer is still to come. `remote` are the addresses the browser asked elsewhere, with whether they were read.
     * @param {Map<string, boolean>} remote
     */
    sources(remote) {
      const all = new Map(read);
      for (const [url, answered] of remote) {
        const known = url.startsWith(publicBase) && hostedDataset(new URL(url).pathname.slice(new URL(publicBase).pathname.length), registry);
        all.set(url, !answered ? null : known ? { dataset: known.dataset, source: 'hosted', revision: known.revision } : { dataset: null, source: new URL(url).origin, revision: 'unknown' });
      }
      return all;
    },
    // Otherwise a machine with 4 GiB or less gets a phone's limits, and with them another picture (docs/device-budget.md).
    pageUrl: `${origin}/${token}/app/capture.html?deviceBudget=standard`,
    catalogUrl: catalog && filesUrl + relative(root, catalog).split(sep).map(encodeURIComponent).join('/'),
    /** One name for an address however it was encoded: its path here, or itself. */
    placeOf(url) { return this.pathOf(url) ?? url; },
    /** The path a served address stands for, or null for any other address. */
    pathOf: url => (url.startsWith(filesUrl) ? decodeURIComponent(url.slice(filesUrl.length).split(/[?#]/)[0]) : null),
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
