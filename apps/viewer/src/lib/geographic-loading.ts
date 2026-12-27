import {
  GEOGRAPHIC_LIMITS, fetchGeographicText, loadGeographicLayers,
  type GeographicLayer, type GeographicLayerLoad, type CatalogFetcher, type CatalogJson, type ResolvedCatalog, type parseGeographicGeoJson,
} from '@cosmolabe/core';
import { resolveLocalFile } from './local-paths';

/** Shared by the entire optional-layer phase, across the full require graph. */
export const GEOGRAPHIC_SCENE_WAIT_MS = 15_000;

/** One worker per source, released after success/failure/timeout/cancellation. */
export function parseGeographicInWorker(
  args: Parameters<typeof parseGeographicGeoJson>, signal?: AbortSignal,
): Promise<GeographicLayer> {
  signal?.throwIfAborted();
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/geographic.worker.ts', import.meta.url), { type: 'module' });
    const finish = (error?: unknown, layer?: GeographicLayer) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate();
      performance.measure('geographic:worker-roundtrip', { start: started });
      if (error) reject(error);
      else if (layer) resolve(layer);
      else reject(new Error('GeoJSON worker returned no layer'));
    };
    const abort = () => finish(signal?.reason ?? new Error('GeoJSON import cancelled'));
    const timer = setTimeout(() => finish(new Error('GeoJSON parsing timed out')), 15_000);
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ layer?: GeographicLayer; error?: string }>) =>
      finish(event.data.error ? new Error(event.data.error) : undefined, event.data.layer);
    worker.onerror = () => finish(new Error('GeoJSON worker failed'));
    worker.onmessageerror = () => finish(new Error('GeoJSON worker response could not be decoded'));
    try { worker.postMessage(args); } catch (error) { finish(error); }
  });
}

export interface PreparedGeographicCatalog {
  source: string;
  loads: GeographicLayerLoad[];
}

/** The same path is used by Open local catalog and drag/drop; files are never made into blob URLs. */
export async function prepareGeographicCatalogs(
  catalogs: readonly ResolvedCatalog[], signal: AbortSignal, localFiles?: ReadonlyMap<string, string>,
  parser = parseGeographicInWorker,
): Promise<PreparedGeographicCatalog[]> {
  const prepared: PreparedGeographicCatalog[] = [];
  const started = performance.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`Scene GeoJSON import deadline exceeded (${GEOGRAPHIC_SCENE_WAIT_MS} ms)`)), GEOGRAPHIC_SCENE_WAIT_MS);
  const sceneSignal = AbortSignal.any([signal, deadline.signal]);
  let remaining = 16 * 1024 * 1024;
  let layerCount = 0;
  try {
    for (const { url, json } of catalogs) {
      const loads = await loadGeographicLayers(json, {
        deferHidden: !localFiles,
        catalogUrl: localFiles ? undefined : url,
        catalogIdentity: url,
        sourceKind: localFiles ? 'local-file' : 'catalog', signal,
        parse: (...args) => parser(args, sceneSignal),
        readText: async (source, maxBytes, sourceSignal) => {
          sceneSignal.throwIfAborted();
          if (++layerCount > 64 || remaining <= 0) throw new Error('Scene GeoJSON import budget exhausted');
          const cap = Math.min(maxBytes, remaining, GEOGRAPHIC_LIMITS.maxBytes);
          let text: string;
          if (localFiles) {
            text = resolveLocalFile(localFiles, source, url).value;
            if (new TextEncoder().encode(text).byteLength > cap) throw new Error(`GeoJSON exceeds ${cap} bytes`);
          } else text = await fetchGeographicText(source, cap, AbortSignal.any([sourceSignal, sceneSignal]));
          remaining -= new TextEncoder().encode(text).byteLength;
          return text;
        },
      });
      prepared.push({ source: url, loads });
    }
    return prepared;
  } finally { clearTimeout(timer); performance.measure('geographic:scene-import', { start: started }); }
}

/** Files read at once after startup: enough to hide round trips, few enough to leave the scene responsive. */
const DEFERRED_WORKERS = 4;

/**
 * Read the catalogs of a scene's `deferredRequire`, in the order listed. Each
 * has its own deadline and fails alone, as an error record under its URL.
 */
export async function prepareDeferredCatalogs(
  urls: readonly string[], signal: AbortSignal, fetcher?: CatalogFetcher, parser = parseGeographicInWorker,
): Promise<PreparedGeographicCatalog[]> {
  const prepared: PreparedGeographicCatalog[] = [];
  let next = 0;
  const read = async (url: string): Promise<PreparedGeographicCatalog> => {
    try {
      const json = fetcher ? await fetcher(url) : JSON.parse(await fetchGeographicText(
        url, GEOGRAPHIC_LIMITS.maxBytes, AbortSignal.any([signal, AbortSignal.timeout(GEOGRAPHIC_SCENE_WAIT_MS)]))) as CatalogJson;
      return (await prepareGeographicCatalogs([{ url, json }], signal, undefined, parser))[0]!;
    } catch (error) {
      signal.throwIfAborted();
      return { source: url, loads: [{ id: url, source: { kind: 'catalog', identity: url, catalog: url }, status: 'error',
        diagnostics: [{ severity: 'error', code: 'layer-load', message: error instanceof Error ? error.message : String(error) }] }] };
    }
  };
  await Promise.all(Array.from({ length: Math.min(DEFERRED_WORKERS, urls.length) }, async () => {
    while (next < urls.length) { const i = next++; prepared[i] = await read(urls[i]!); }
  }));
  return prepared;
}
