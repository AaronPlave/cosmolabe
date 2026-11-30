import { WMTSCapabilitiesLoader, type WMTSCapabilitiesResult } from '3d-tiles-renderer/three/plugins';
import type { TerrainImageryConfig } from './TerrainManager.js';
import { dayNumber, parseTimeExtent } from './ImageryTime.js';
import { buildTileUrl, capabilitiesGrid, NORMALIZED_PLANETARY_WMTS } from './VirtualCubeImagery.js';
import { mercatorLatitude, sourcePosition, xyzSourceGrid } from './surface/ProjectedImagery.js';
import type { ImageryLayerInfo } from './ImageryLayers.js';

import type { ImageryBounds as Bounds, ImageryDateSelection, ImageryMatrixChoice as MatrixChoice, ImageryDiscovery, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration, RuntimeImageryProvenance } from '@cosmolabe/control';
export type { ImageryDiscovery, ImageryProduct, ImagerySelection, RuntimeImageryProvenance } from '@cosmolabe/control';

type WmtsLayer = WMTSCapabilitiesResult['layers'][number];
export interface ImageryProviderProduct {
  id: string;
  title: string;
  description?: string | null;
  attribution?: string | null;
  license?: string | null;
  bounds?: Bounds | null;
  resolutionMeters?: number | null;
  unavailable?: string | null;
  timeSemantics?: 'acquisition' | 'valid';
  illumination?: 'baked' | 'reflectance';
  choices?: MatrixChoice[];
  time?: ImageryProduct['time'];
  dimensions?: ImageryProduct['dimensions'];
}

/** Trusted host code. Providers resolve raster imagery aligned to the selected body's fixed frame. */
export interface ImageryProvider {
  id: string;
  label: string;
  search(request: { body: string; query: string; limit: number; refresh: boolean; signal: AbortSignal }): Promise<readonly ImageryProviderProduct[]>;
  resolve(request: { body: string; product: string; choice?: Pick<MatrixChoice, 'matrixSet' | 'format'>; time?: ImageryDateSelection; signal: AbortSignal }): Promise<{
    source: Exclude<ImagerySelection, { kind: 'provider' }>;
    metadata: ImageryProviderProduct;
  }>;
}

const MAX_CAPABILITIES_BYTES = 12 * 1024 * 1024;
const MAX_SAMPLE_BYTES = 8 * 1024 * 1024;
const MAX_DOCUMENTS = 3;
const LIMIT = 40;
const MAX_PROVIDER_RESULTS = 12;
const imageFormats = new Set(['image/png', 'image/jpeg', 'image/webp']);
const earthCrs = /^(?:EPSG:|urn:ogc:def:crs:EPSG:(?:[^:]*:)?)(?:4326|3857)$|^(?:urn:ogc:def:crs:OGC:[^:]+:)?CRS:?84$/i;
const gridIdentifier = /^[\w.:-]+$/;
const daily = /^\d{4}-\d{2}-\d{2}(?:\/\d{4}-\d{2}-\d{2}\/P1D)?$/;
const clampText = (v?: string | null) => v?.trim().slice(0, 512) || null;
const elements = (el: Element, name: string) => Array.from(el.children).filter(child => child.localName === name);
const nodeText = (el: Element, name: string) => elements(el, name)[0]?.textContent?.trim();

function httpUrl(value: string, base?: string): string {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('Enter a valid imagery URL (up to 4096 characters)');
  const url = new URL(value, base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Use an HTTP(S) imagery URL without credentials or fragments');
  }
  if (globalThis.location?.protocol === 'https:' && url.protocol !== 'https:') throw new Error('This page requires an HTTPS imagery service');
  return url.href;
}

// URL serializes braces in the path. Preserve only the template's actual placeholders.
function templateUrl(template: string, base?: string): string {
  const placeholders = template.match(/\{[\w.-]+\}/g) ?? [];
  const urlFields = new URL(template, base);
  if (/%7b|%7d|[{}]/i.test(urlFields.origin)) throw new Error('Tile placeholders must be in the path or query');
  let url = httpUrl(template, base);
  for (const field of placeholders) url = url.replaceAll(encodeURIComponent(field), field);
  return url;
}

function validBounds(bounds: unknown): bounds is Bounds {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return false;
  const [w, s, e, n] = bounds;
  return w >= -180 && e <= 180 && w < e && s >= -90 && n <= 90 && s < n;
}

async function request(url: string, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { signal, credentials: 'omit', mode: 'cors' });
  } catch {
    signal.throwIfAborted();
    throw new Error('The imagery service is unreachable or does not allow browser CORS');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Imagery service returned HTTP ${response.status}`);
  }
  return response;
}

async function boundedBody(response: Response, maxBytes: number, label: string): Promise<ArrayBuffer> {
  const tooLarge = `${label} exceeds ${maxBytes / 1024 ** 2} MiB`;
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error(tooLarge);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`The service returned an empty ${label}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(tooLarge);
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

interface DocumentEntry {
  capabilities: WMTSCapabilitiesResult;
  matrixElements: Element[];
  layers: Map<string, { layer: WmtsLayer; metadata: ImageryProduct; restricted: Set<string>; usable: boolean }>;
}

function tileOptions(capabilities: WMTSCapabilitiesResult, layer: WmtsLayer, restricted: Set<string>, registration?: PlanetaryWmtsRegistration): MatrixChoice[] {
  return layer.tileMatrixSets.slice(0, 16).flatMap(set => {
    if (!set || !gridIdentifier.test(set.identifier) || restricted.has(set.identifier)
      || !(registration ? set.supportedCRS === registration.crs : earthCrs.test(set.supportedCRS))) return [];
    const matrices = set.tileMatrices as Array<(typeof set.tileMatrices)[number] & { bounds?: number[]; scaleDenominator?: number }>;
    if (!matrices.length || matrices.length > 25 || new Set(matrices.map(m => m.identifier)).size !== matrices.length) return [];
    const mercator = !registration && /3857$/.test(set.supportedCRS);
    const limit = mercator ? Math.atan(Math.sinh(Math.PI)) : Math.PI / 2;
    if (!matrices.every((m, i) => {
      const [w, s, e, n] = m.bounds ?? [];
      // Geographic grids can partially fill the last column and row. A
      // padded global grid starts at the canonical west or north edge.
      const allowEast = !mercator && Math.abs(w + Math.PI) < 1e-6;
      const allowSouth = !mercator && Math.abs(n - limit) < 1e-6;
      const eastMax = Math.PI + (allowEast ? (e - w) / m.matrixWidth : 0) + 1e-6;
      const southMin = -limit - (allowSouth ? (n - s) / m.matrixHeight : 0) - 1e-6;
      return [m.tileWidth, m.tileHeight].every(v => Number.isInteger(v) && v! >= 16 && v! <= 1024)
        && [m.matrixWidth, m.matrixHeight].every(v => Number.isInteger(v) && v > 0 && v <= 2 ** 26)
        && [w, s, e, n].every(Number.isFinite) && w >= -Math.PI - 1e-6 && w < Math.PI && e > w && e <= eastMax
        && n <= limit + 1e-6 && n > -limit && s < n && s >= southMin
        && Number.isFinite(m.scaleDenominator) && m.scaleDenominator! > 0 && (!i || m.scaleDenominator! < matrices[i - 1].scaleDenominator!)
        && gridIdentifier.test(m.identifier);
    })) return [];
    return [...imageFormats].flatMap(format => {
      try {
        const { grid, url } = capabilitiesGrid(capabilities, {
          url: '', layer: layer.identifier, tileMatrixSet: set.identifier, format, planetaryWmts: registration,
        }, registration?.latitudeConvention ?? 'geodetic');
        const fields: string[] = url.template.match(/\{[\w.-]+\}/g) ?? [];
        if (!['{TileMatrix}', '{TileCol}', '{TileRow}'].every(f => fields.includes(f))) return [];
        if (fields.some(f => !['{TileMatrix}', '{TileCol}', '{TileRow}'].includes(f) && !Object.hasOwn(url.dimensions, f.slice(1, -1)))) return [];
        if (layer.dimensions.some(d => /^time$/i.test(d.identifier) && !fields.includes('{Time}'))) return [];
        if (!grid.matrices.every(m => m.dx > 0 && m.dy > 0)) return [];
        return [{ matrixSet: set.identifier, format, crs: set.supportedCRS, levels: matrices.length, finestGridMeters: matrices.at(-1)!.scaleDenominator! * 0.00028 }];
      } catch { return []; }
    });
  });
}

function parseWmts(bytes: ArrayBuffer, base: string): DocumentEntry {
  const text = new TextDecoder().decode(bytes);
  if (/<!DOCTYPE/i.test(text)) throw new Error('WMTS documents with a DOCTYPE are unsupported');
  const xml = new DOMParser().parseFromString(text, 'text/xml');
  const root = xml.documentElement;
  if (xml.doctype || root.localName !== 'Capabilities' || root.getAttribute('version') !== '1.0.0') throw new Error('Expected a WMTS 1.0.0 GetCapabilities document');
  const contents = elements(root, 'Contents')[0];
  if (!contents || elements(contents, 'Layer').length > 5000 || elements(contents, 'TileMatrixSet').length > 128) {
    throw new Error('WMTS capabilities has missing or oversized contents');
  }
  const capabilities = new WMTSCapabilitiesLoader().parse(bytes);
  const layers: DocumentEntry['layers'] = new Map();
  if (elements(contents, 'Layer').length !== capabilities.layers.length) throw new Error('Unsupported WMTS XML layout');
  const provider = elements(root, 'ServiceProvider')[0];
  const attribution = clampText(provider ? nodeText(provider, 'ProviderName') : null);
  elements(contents, 'Layer').forEach((el, i) => {
    const layer = capabilities.layers[i];
    const id = layer.identifier;
    if (!id || id.length > 512 || layers.has(id)) return;
    layer.resourceUrls = layer.resourceUrls.flatMap(r => {
      if (r.resourceType !== 'tile' || !imageFormats.has(r.format) || !elements(el, 'Format').some(f => f.textContent?.trim() === r.format)) return [];
      try { return [{ ...r, template: templateUrl(r.template, base) }]; } catch { return []; }
    });
    const bounds = layer.boundingBox?.bounds.map(r => r * 180 / Math.PI);
    const time = layer.dimensions.find(d => /^time$/i.test(d.identifier));
    const values = time?.values.flatMap(v => v.split(',').map(s => s.trim())) ?? [];
    const extent = values.length && values.every(v => daily.test(v)) ? parseTimeExtent(values) : null;
    const boundsInvalid = bounds && !validBounds(bounds);
    const style = layer.styles.find(style => style.isDefault)?.identifier ?? layer.styles[0]?.identifier ?? 'default';
    const dimensionsInvalid = layer.dimensions.some(d => !/^[\w.:-]+$/.test(d.defaultValue) || !/^[\w.-]+$/.test(d.identifier))
      || (time && (!extent?.start || !extent.end));
    const restricted = new Set(elements(el, 'TileMatrixSetLink').filter(link => elements(link, 'TileMatrixSetLimits').length)
      .map(link => nodeText(link, 'TileMatrixSet') ?? ''));
    const choices = boundsInvalid || dimensionsInvalid || !gridIdentifier.test(style) ? [] : tileOptions({ ...capabilities, layers: [layer] }, layer, restricted);
    let unavailable: string | null = null;
    if (boundsInvalid) unavailable = 'Unsupported layer bounds';
    else if (dimensionsInvalid) unavailable = 'Unsupported WMTS dimensions or time cadence';
    else if (!layer.tileMatrixSets.some(set => set && earthCrs.test(set.supportedCRS))) unavailable = 'No linked Earth geographic or Web Mercator grid';
    else if (!choices.length) unavailable = 'No supported REST raster format and matrix set';
    const defaultDate = time && dayNumber(time.defaultValue) !== null
      && extent?.intervals?.some(([a, b]) => a <= time.defaultValue && time.defaultValue <= b) ? time.defaultValue : null;
    const metadata: ImageryProduct = {
      id, title: clampText(layer.title) ?? id, description: clampText(nodeText(el, 'Abstract')),
      attribution, license: clampText(nodeText(el, 'AccessConstraints')),
      bounds: validBounds(bounds) ? bounds : null,
      dimensions: layer.dimensions.filter(d => !/^time$/i.test(d.identifier)).slice(0, 8)
        .map(d => ({ id: d.identifier.slice(0, 80), defaultValue: d.defaultValue.slice(0, 128) })),
      resolutionMeters: null,
      time: time && extent?.start && extent.end ? { start: extent.start, end: extent.end, defaultDate } : null,
      choices, unavailable,
    };
    layers.set(id, { layer, metadata, restricted, usable: !dimensionsInvalid && gridIdentifier.test(style) });
  });
  return { capabilities, layers, matrixElements: elements(contents, 'TileMatrixSet') };
}

function validateRegistration(body: string, frame: string | undefined, registration: PlanetaryWmtsRegistration): void {
  const r = registration;
  if (!frame || r.body !== body || typeof r.frame !== 'string' || r.frame.toUpperCase() !== frame.toUpperCase()) {
    throw new Error('The planetary WMTS body and fixed frame must match the selected surface');
  }
  if (typeof r.matrixSet !== 'string' || r.matrixSet.length > 128 || !gridIdentifier.test(r.matrixSet)
    || typeof r.crs !== 'string' || r.crs.length > 128 || !gridIdentifier.test(r.crs) || earthCrs.test(r.crs)
    || !Number.isFinite(r.radiusMeters) || r.radiusMeters <= 0
    || !['east-north', 'north-east'].includes(r.axisOrder) || r.longitudeConvention !== 'east-positive-180'
    || !['geodetic', 'planetocentric'].includes(r.latitudeConvention)
    || (r.bounds !== undefined && !validBounds(r.bounds))) throw new Error('Invalid planetary WMTS coordinate registration');
  const origin = r.origin;
  if (r.projection === 'geographic' && r.units === 'degrees' && origin === undefined && r.standardParallel === undefined) return;
  if (r.projection === 'equirectangular' && r.units === 'metres' && Array.isArray(origin) && origin.length === 2
    && origin.every(Number.isFinite) && Math.abs(origin[0]) <= 180 && Math.abs(origin[1]) < 90
    && Number.isFinite(r.standardParallel) && Math.abs(r.standardParallel!) < 90) return;
  throw new Error('Use geographic degrees or equirectangular metres with an explicit origin and standard parallel');
}

/** Read the original matrix values. The upstream loader assumes Earth when converting non-Mercator scales. */
function registerDocument(document: DocumentEntry, registration: PlanetaryWmtsRegistration): DocumentEntry {
  const { crs, matrixSet, radiusMeters, axisOrder, origin = [0, 0], standardParallel = 0 } = registration;
  const candidates = document.matrixElements.filter(el => nodeText(el, 'Identifier') === matrixSet);
  const set = document.capabilities.tileMatrixSets.find(value => value.identifier === matrixSet);
  if (candidates.length !== 1 || !set || set.supportedCRS.trim() !== crs) throw new Error('The service does not declare the registered WMTS matrix set and CRS');
  const matrices = elements(candidates[0], 'TileMatrix');
  if (matrices.length !== set.tileMatrices.length || !matrices.length || matrices.length > 25) throw new Error('Invalid registered WMTS matrix count');
  const radians = Math.PI / 180;
  const metresToLatitude = 1 / (radiusMeters * radians);
  const metresToLongitude = metresToLatitude / Math.cos(standardParallel * radians);
  const normalized = { ...set, supportedCRS: crs, [NORMALIZED_PLANETARY_WMTS]: true as const, tileMatrices: set.tileMatrices.map((matrix, i) => {
    const raw = matrices[i];
    const tuple = nodeText(raw, 'TopLeftCorner')?.split(/\s+/).map(Number) ?? [];
    if (tuple.length !== 2 || !tuple.every(Number.isFinite) || nodeText(raw, 'Identifier') !== matrix.identifier) throw new Error('Invalid registered WMTS matrix origin or identifier');
    const [east, north] = axisOrder === 'east-north' ? tuple : [tuple[1], tuple[0]];
    const metres = registration.units === 'metres';
    const west = metres ? origin[0] + east * metresToLongitude : east;
    const top = metres ? origin[1] + north * metresToLatitude : north;
    const scaleDenominator = Number(nodeText(raw, 'ScaleDenominator'));
    const pixelMetres = scaleDenominator * 0.00028;
    const right = west + pixelMetres * metresToLongitude * (matrix.tileWidth ?? NaN) * matrix.matrixWidth;
    const bottom = top - pixelMetres * metresToLatitude * (matrix.tileHeight ?? NaN) * matrix.matrixHeight;
    const bounds = [west, bottom, right, top].map(value => value * radians);
    return { ...matrix, scaleDenominator, bounds, tileBounds: bounds };
  }) };
  const capabilities = { ...document.capabilities, tileMatrixSets: [normalized] };
  const layers: DocumentEntry['layers'] = new Map();
  for (const [id, entry] of document.layers) {
    // Upstream's interpreted bounding box may be in Earth coordinates. Only the explicit registration supplies planetary coverage.
    const layer: WmtsLayer = { ...entry.layer, boundingBox: null!, tileMatrixSets: entry.layer.tileMatrixSets.some(s => s?.identifier === matrixSet) ? [normalized] : [] };
    const choices = entry.usable ? tileOptions({ ...capabilities, layers: [layer] }, layer, entry.restricted, registration) : [];
    layers.set(id, { ...entry, layer, metadata: { ...entry.metadata, bounds: registration.bounds ?? null, choices,
      unavailable: choices.length ? null : 'No supported REST raster format and registered planetary matrix set' } });
  }
  return { ...document, capabilities, layers };
}

interface RuntimeImageryTarget {
  frame?: string;
  layers(): ImageryLayerInfo[];
  add(config: TerrainImageryConfig, provenance: RuntimeImageryProvenance, capabilities?: WMTSCapabilitiesResult): Promise<ImageryLayerInfo>;
  remove(id: string): boolean;
}

export class RuntimeImagery {
  private readonly abort = new AbortController();
  private readonly providerResults = new Map<string, { products: ImageryProduct[]; more: boolean }>();
  private readonly providers = new Map<string, ImageryProvider>();
  private readonly documents = new Map<string, { pending: boolean; result: Promise<DocumentEntry> }>();
  private readonly adding = new Set<string>();

  constructor(private readonly target: (body: string) => RuntimeImageryTarget | undefined) {}

  dispose(): void {
    this.abort.abort();
    this.documents.clear();
    this.providers.clear();
    this.providerResults.clear();
  }

  register(provider: ImageryProvider): () => void {
    this.abort.signal.throwIfAborted();
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(provider.id) || ['wmts', 'xyz', 'tms'].includes(provider.id) || this.providers.has(provider.id) || this.providers.size >= 16) throw new Error('Imagery provider registration is unavailable for this ID');
    this.providers.set(provider.id, provider);
    return () => {
      if (this.providers.get(provider.id) !== provider) return;
      this.providers.delete(provider.id);
      for (const key of this.providerResults.keys()) if (key.startsWith(provider.id + '/')) this.providerResults.delete(key);
    };
  }

  listProviders(): { id: string; label: string }[] {
    return [...this.providers.values()].map(({ id, label }) => ({ id, label }));
  }

  inspect(body: string, id?: string): ImageryLayerInfo[] {
    return this.target(body)?.layers().filter(l => l.runtime && (id === undefined || id === l.id)) ?? [];
  }

  remove(body: string, id: string): boolean {
    return !this.abort.signal.aborted && (this.target(body)?.remove(id) ?? false);
  }

  async discover(body: string, source: ImageryDiscovery, options: { query?: string; refresh?: boolean; signal?: AbortSignal } = {}): Promise<{ products: ImageryProduct[]; more: boolean }> {
    const target = this.target(body);
    if (!target) throw new Error('Select a body with a streamed surface');
    const signal = this.signal(options.signal);
    signal.throwIfAborted();
    const query = (options.query ?? '').slice(0, 128).toLowerCase().trim();
    if (source.kind === 'provider') {
      const provider = this.provider(source.provider);
      const key = `${provider.id}/${JSON.stringify([body, query])}`;
      const cached = this.providerResults.get(key);
      if (cached && !options.refresh) return structuredClone(cached);
      const items = await provider.search({ body, query, limit: LIMIT + 1, refresh: options.refresh === true, signal });
      signal.throwIfAborted();
      if (this.providers.get(provider.id) !== provider) throw new Error('The imagery provider was removed during discovery');
      const result = { products: items.slice(0, LIMIT).filter(p => p.id.length > 0 && p.id.length <= 512).map<ImageryProduct>(p => ({
        id: p.id, title: clampText(p.title) ?? p.id,
        description: clampText(p.description), attribution: clampText(p.attribution), license: clampText(p.license),
        bounds: validBounds(p.bounds) ? [...p.bounds] : null,
        time: p.time && dayNumber(p.time.start) !== null && dayNumber(p.time.end) !== null && p.time.start <= p.time.end
          ? { ...p.time, defaultDate: p.time.defaultDate && dayNumber(p.time.defaultDate) !== null
            && p.time.defaultDate >= p.time.start && p.time.defaultDate <= p.time.end ? p.time.defaultDate : null } : null,
        choices: (p.choices ?? []).slice(0, 16).filter(c => gridIdentifier.test(c.matrixSet) && imageFormats.has(c.format)
          && c.crs.length <= 128 && Number.isInteger(c.levels) && c.levels > 0 && c.levels <= 25
          && Number.isFinite(c.finestGridMeters) && c.finestGridMeters > 0)
          .map(({ matrixSet, format, crs, levels, finestGridMeters }) => ({ matrixSet, format, crs, levels, finestGridMeters })),
        dimensions: (p.dimensions ?? []).slice(0, 8).map(d => ({ id: d.id.slice(0, 80), defaultValue: d.defaultValue.slice(0, 128) })),
        resolutionMeters: Number.isFinite(p.resolutionMeters) && p.resolutionMeters! > 0 ? p.resolutionMeters! : null,
        unavailable: clampText(p.unavailable),
      })), more: items.length > LIMIT };
      this.providerResults.delete(key);
      this.providerResults.set(key, result);
      if (this.providerResults.size > MAX_PROVIDER_RESULTS) this.providerResults.delete(this.providerResults.keys().next().value!);
      return structuredClone(result);
    }
    if (source.kind !== 'wmts') throw new Error('Unknown imagery discovery type');
    const document = await this.wmtsDocument(body, target, source.url, source.registration, options.refresh);
    signal.throwIfAborted();
    const products = [...document.layers.values()].map(l => l.metadata).filter(p => `${p.id} ${p.title} ${p.description ?? ''}`.toLowerCase().includes(query));
    return { products: structuredClone(products.slice(0, LIMIT)), more: products.length > LIMIT };
  }

  async add(body: string, selection: ImagerySelection, cancellation?: AbortSignal): Promise<ImageryLayerInfo> {
    const target = this.target(body);
    if (!target) throw new Error('Select a body with a streamed surface');
    if (this.adding.has(body) || this.adding.size >= MAX_DOCUMENTS) throw new Error('An imagery layer is already being validated. Try again when it finishes.');
    const signal = this.signal(cancellation);
    signal.throwIfAborted();
    this.adding.add(body);
    try {
      if (selection.kind === 'provider') {
        const provider = this.provider(selection.provider);
        const { source, metadata } = await provider.resolve({ body, product: selection.product, choice: selection.choice, time: selection.time, signal });
        signal.throwIfAborted();
        if (this.providers.get(provider.id) !== provider) throw new Error('The imagery provider was removed during setup');
        if (metadata.id !== selection.product || metadata.unavailable) throw new Error(metadata.unavailable ?? 'Provider returned a different product');
        if (selection.choice && (source.kind !== 'wmts' || source.matrixSet !== selection.choice.matrixSet || source.format !== selection.choice.format)) {
          throw new Error('Provider returned a different tile matrix set or format');
        }
        if (selection.time && source.kind !== 'wmts') throw new Error('The provider source does not support this date policy');
        const resolved = source.kind === 'wmts' && selection.time ? { ...source, time: selection.time } : source;
        return await this.addResolved(body, target, resolved, signal, provider.id, metadata);
      }
      return await this.addResolved(body, target, selection, signal);
    } finally {
      this.adding.delete(body);
    }
  }

  private async addResolved(body: string, target: RuntimeImageryTarget, selection: Exclude<ImagerySelection, { kind: 'provider' }>,
    signal: AbortSignal, provider: string | null = null, metadata?: ImageryProviderProduct): Promise<ImageryLayerInfo> {
    let config: TerrainImageryConfig;
    let capabilities: WMTSCapabilitiesResult | undefined;
    let probe: string;
    let size: { tileWidth: number; tileHeight: number };
    let provenance: RuntimeImageryProvenance;
    const declaredResolution = metadata?.resolutionMeters;
    const resolutionMeters = typeof declaredResolution === 'number' && Number.isFinite(declaredResolution) && declaredResolution > 0
      ? declaredResolution : undefined;
    if (selection.kind === 'wmts') {
      const url = httpUrl(selection.url);
      const document = await this.wmtsDocument(body, target, url, selection.registration);
      signal.throwIfAborted();
      const entry = document.layers.get(selection.layer);
      const product = entry?.metadata;
      const choice = product?.choices.find(c => c.matrixSet === selection.matrixSet && c.format === selection.format);
      if (!entry || !product || !choice) throw new Error(product?.unavailable ?? 'Choose a compatible layer, tile matrix set and image format');
      if (!!product.time !== !!selection.time) throw new Error(product.time ? 'Choose a date policy for this layer' : 'The service declares no time dimension for this layer');
      const time = entry.layer.dimensions.find(d => /^time$/i.test(d.identifier));
      const extent = time ? parseTimeExtent(time.values.flatMap(v => v.split(',').map(s => s.trim()))) : null;
      let date = product.time?.defaultDate ?? product.time?.end;
      if (selection.time) {
        const policy = selection.time.policy;
        if (!['fixed', 'latest', 'follow-simulation'].includes(policy)) throw new Error('Invalid imagery date policy');
        if (policy === 'fixed') {
          date = selection.time.date;
          if (!date || dayNumber(date) === null || !extent?.intervals?.some(([a, b]) => a <= date! && date! <= b)) {
            throw new Error('Choose a UTC date advertised by the service');
          }
        } else if (policy === 'latest') date = extent?.end ?? undefined;
      }
      const sets = entry.layer.tileMatrixSets.filter(set => set?.identifier === choice.matrixSet);
      capabilities = { ...document.capabilities, tileMatrixSets: sets, layers: [{
        ...entry.layer, tileMatrixSets: sets,
        dimensions: entry.layer.dimensions.map(dim => dim === time ? { ...dim, defaultValue: product.time?.defaultDate ?? '' } : dim),
        resourceUrls: entry.layer.resourceUrls.filter(r => r.format === choice.format),
      }] };
      config = {
        type: 'wmts-capabilities', url, name: clampText(metadata?.title) ?? product.title, layer: product.id, tileMatrixSet: choice.matrixSet,
        format: choice.format, levels: choice.levels, bounds: product.bounds ?? undefined,
        planetaryWmts: selection.registration, latitudeConvention: selection.registration?.latitudeConvention,
        description: clampText(metadata?.description) ?? product.description ?? undefined,
        attribution: clampText(metadata?.attribution) ?? product.attribution ?? '',
        illumination: metadata?.illumination,
        resolutionMeters,
        temporal: selection.time && { ...selection.time, semantics: metadata?.timeSemantics ?? 'unspecified', illumination: metadata?.illumination ?? 'unknown' },
      };
      const { grid, url: spec } = capabilitiesGrid(capabilities, config, config.latitudeConvention ?? 'geodetic');
      const matrix = grid.matrices[0];
      size = matrix;
      const [col, row] = sampleTile(grid, matrix, product.bounds);
      probe = buildTileUrl(spec, matrix, col, row, date);
      provenance = { provider, product: metadata?.id ?? product.id, license: clampText(metadata?.license) ?? product.license };
    } else {
      if (selection.kind !== 'xyz' && selection.kind !== 'tms') throw new Error('Unknown imagery source type');
      if (selection.body !== body) throw new Error('The declared imagery body differs from the selected body');
      if (!['geographic', 'web-mercator'].includes(selection.projection) || !['planetocentric', 'geodetic'].includes(selection.latitudeConvention)
        || (selection.projection === 'web-mercator' && (body.toLowerCase() !== 'earth' || selection.latitudeConvention !== 'geodetic'))) {
        throw new Error('Choose an explicit geographic registration for this body or WGS 84 Web Mercator for Earth');
      }
      const minZoom = selection.minZoom ?? 0;
      if (!Number.isInteger(selection.levels) || selection.levels < 1 || selection.levels > 23
        || !Number.isInteger(minZoom) || minZoom < 0 || minZoom >= selection.levels || ![128, 256, 512, 1024].includes(selection.tileSize)
        || (selection.bounds !== undefined && !validBounds(selection.bounds))) throw new Error('Invalid imagery levels, tile size, or geographic bounds');
      const template = templateUrl(selection.template);
      if (!['{x}', '{y}', '{z}'].every(f => template.includes(f)) || (template.match(/\{[^}]*\}/g) ?? []).some(f => !['{x}', '{y}', '{z}'].includes(f))) {
        throw new Error('The tile URL must use {z}, {x}, and {y} placeholders');
      }
      config = {
        type: selection.kind, url: template, name: clampText(selection.title) ?? clampText(metadata?.title) ?? undefined,
        projection: selection.projection === 'web-mercator' ? 'EPSG:3857' : 'CRS:84',
        latitudeConvention: selection.latitudeConvention, levels: selection.levels, minZoom, dimension: selection.tileSize, bounds: selection.bounds,
        attribution: clampText(metadata?.attribution) ?? '', description: clampText(metadata?.description) ?? undefined,
        illumination: metadata?.illumination,
        resolutionMeters,
      };
      const grid = xyzSourceGrid({ projection: selection.projection === 'web-mercator' ? 'mercator' : 'geographic',
        latitudeConvention: selection.latitudeConvention, levels: selection.levels, minZoom, tileSize: selection.tileSize });
      const matrix = grid.matrices[grid.minMatrix];
      size = matrix;
      const [col, row] = sampleTile(grid, matrix, selection.bounds ?? null);
      probe = buildTileUrl({ template, tms: selection.kind === 'tms', dimensions: {} }, matrix, col, row, undefined);
      provenance = { provider, product: metadata?.id ?? new URL(template).origin, license: clampText(metadata?.license) };
    }
    const response = await request(httpUrl(probe), signal);
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    if (!imageFormats.has(mime)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('The sample tile did not return a supported raster image');
    }
    const bytes = await boundedBody(response, MAX_SAMPLE_BYTES, 'Imagery sample tile');
    signal.throwIfAborted();
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime })).catch(() => {
      throw new Error('The sample tile could not be decoded as a raster image');
    });
    const { width, height } = bitmap;
    bitmap.close();
    if (width !== size.tileWidth || height !== size.tileHeight) throw new Error(`The sample tile dimensions do not match the declared grid (${width}×${height} received, ${size.tileWidth}×${size.tileHeight} expected)`);
    signal.throwIfAborted();
    const added = await target.add(config, provenance, capabilities);
    if (signal.aborted) target.remove(added.id);
    signal.throwIfAborted();
    return added;
  }

  private provider(id: string): ImageryProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new Error('Imagery provider is unavailable in this viewer');
    return provider;
  }

  private signal(external?: AbortSignal) {
    return AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000), ...(external ? [external] : [])]);
  }

  private async wmtsDocument(body: string, target: RuntimeImageryTarget, url: string, registration?: PlanetaryWmtsRegistration, refresh?: boolean): Promise<DocumentEntry> {
    if (registration) validateRegistration(body, target.frame, registration);
    else if (body.toLowerCase() !== 'earth') {
      throw new Error('Planetary WMTS needs an explicit body, fixed frame and matrix registration. Choose a registered planetary provider or an explicitly registered XYZ/TMS grid.');
    }
    const document = await this.document(url, refresh);
    return registration ? registerDocument(document, registration) : document;
  }

  private document(value: string, refresh = false): Promise<DocumentEntry> {
    const url = httpUrl(value);
    const existing = this.documents.get(url);
    if (existing && (existing.pending || !refresh)) return existing.result;
    this.documents.delete(url);
    if (this.documents.size >= MAX_DOCUMENTS) {
      const expired = [...this.documents].find(([, document]) => !document.pending);
      if (!expired) throw new Error('Too many imagery services are loading');
      this.documents.delete(expired[0]);
    }
    const signal = this.signal();
    const entry = { pending: true, result: request(url, signal).then(async res => parseWmts(await boundedBody(res, MAX_CAPABILITIES_BYTES, 'WMTS capabilities'), res.url || url)) };
    this.documents.set(url, entry);
    void entry.result.then(() => { entry.pending = false; }, () => { if (this.documents.get(url) === entry) this.documents.delete(url); });
    return entry.result;
  }
}

function sampleTile(grid: ReturnType<typeof xyzSourceGrid>, matrix: ReturnType<typeof xyzSourceGrid>['matrices'][number], bounds: Bounds | null): [number, number] {
  const [w, s, e, n] = bounds ?? [-180, -90, 180, 90];
  const latitude = grid.projection === 'mercator' ? mercatorLatitude : (value: number) => value;
  const west = Math.max(w, matrix.x0), east = Math.min(e, matrix.x0 + matrix.cols * matrix.tileWidth * matrix.dx);
  const south = Math.max(s, latitude(matrix.y0 - matrix.rows * matrix.tileHeight * matrix.dy)), north = Math.min(n, latitude(matrix.y0));
  if (west >= east || south >= north) throw new Error('The declared coverage does not intersect the sample tile matrix');
  const [x, y] = sourcePosition(grid, matrix, [(west + east) / 2, (south + north) / 2]);
  return [Math.max(0, Math.min(matrix.cols - 1, Math.floor(x / matrix.tileWidth))),
    Math.max(0, Math.min(matrix.rows - 1, Math.floor(y / matrix.tileHeight)))];
}
