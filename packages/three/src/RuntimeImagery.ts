import { WMTSCapabilitiesLoader, type WMTSCapabilitiesResult } from '3d-tiles-renderer/three/plugins';
import type { TerrainImageryConfig } from './TerrainManager.js';
import { dayNumber, parseTimeExtent } from './ImageryTime.js';
import { buildTileUrl, capabilitiesGrid, NORMALIZED_PLANETARY_WMTS, WMTS_TILE_LIMITS } from './VirtualCubeImagery.js';
import { mercatorLatitude, sourcePosition, xyzSourceGrid, type SourceTileLimits } from './surface/ProjectedImagery.js';
import type { ImageryLayerInfo } from './ImageryLayers.js';

import type { ImageryBounds as Bounds, ImageryMatrixChoice as MatrixChoice, ImageryAdvertisedBounds, ImageryWmtsGrid, ImageryDiscovery, ImageryDiscoveryOptions, ImageryDiscoveryPage, ImageryProduct, ImageryProvider as ControlImageryProvider, ImageryProviderContext, ImageryProviderProduct, ImagerySelection, PlanetaryWmtsRegistration, RuntimeImageryProvenance } from '@cosmolabe/control';
export type { ImageryDiscovery, ImageryProduct, ImageryProviderProduct, ImagerySelection, RuntimeImageryProvenance } from '@cosmolabe/control';
export type ImageryProvider = ControlImageryProvider<AbortSignal>;

type WmtsLayer = WMTSCapabilitiesResult['layers'][number];

const MAX_CAPABILITIES_BYTES = 12 * 1024 * 1024;
const MAX_SAMPLE_BYTES = 8 * 1024 * 1024;
const MAX_DOCUMENTS = 3;
const LIMIT = 40;
const MAX_PROVIDER_RESULTS = 12;
const imageFormats = new Set(['image/png', 'image/jpeg', 'image/webp']);
const earthCrs = /^(?:EPSG:|urn:ogc:def:crs:EPSG:(?:[^:]*:)?|https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/[^/]+\/)(?:4326|3857)$|^(?:urn:ogc:def:crs:OGC:[^:]+:|https?:\/\/www\.opengis\.net\/def\/crs\/OGC\/[^/]+\/)?CRS:?84$/i;
const gridIdentifier = /^[\w.:-]+$/;
const crsIdentifier = /^(?:[\w.:-]+|https?:\/\/[\w.-]+\/[\w./:-]+)$/;
// A day, a daily run, or a one-day interval of any period (a dated composite such as GIBS Black Marble).
const daily = /^(\d{4}-\d{2}-\d{2})(?:\/(?:\d{4}-\d{2}-\d{2}\/P1D|\1\/P[0-9YMWD]+))?$/;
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

function validBounds(bounds: unknown, allowWrap = false): bounds is Bounds {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return false;
  const [w, s, e, n] = bounds;
  return w >= -180 && w <= 180 && e >= -180 && e <= 180
    && (w < e || (allowWrap && w > e && w - e < 360)) && s >= -90 && n <= 90 && s < n;
}

async function request(url: string, signal: AbortSignal, acceptMissingTile = false): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { signal, credentials: 'omit', mode: 'cors' });
  } catch {
    signal.throwIfAborted();
    throw new Error('The imagery service is unreachable or does not allow browser CORS');
  }
  if (!response.ok && !(acceptMissingTile && response.status === 404)) {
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

type MatrixSet = WMTSCapabilitiesResult['tileMatrixSets'][number];
interface DocumentLayer { layer: WmtsLayer; metadata: ImageryProduct; invalidLimits: Set<string>; usable: boolean }
interface DocumentEntry {
  capabilities: WMTSCapabilitiesResult;
  matrixElements: Element[];
  layers: Map<string, DocumentLayer>;
}

function linkedMatrixSets(el: Element, sets: MatrixSet[]): { sets: MatrixSet[]; invalidLimits: Set<string> } {
  const linked = new Map<string, MatrixSet>();
  const invalidLimits = new Set<string>();
  for (const link of elements(el, 'TileMatrixSetLink')) {
    const id = nodeText(link, 'TileMatrixSet') ?? '';
    const set = sets.find(item => item.identifier === id);
    const containers = elements(link, 'TileMatrixSetLimits');
    if (!set || linked.has(id) || invalidLimits.has(id) || containers.length > 1) {
      invalidLimits.add(id);
      linked.delete(id);
      continue;
    }
    if (!containers.length) {
      linked.set(id, set);
      continue;
    }
    const limits = new Map<string, SourceTileLimits>();
    const entries = elements(containers[0], 'TileMatrixLimits');
    for (const entry of entries) {
      const matrixId = nodeText(entry, 'TileMatrix') ?? '';
      const matrix = set.tileMatrices.find(item => item.identifier === matrixId);
      const [minRow, maxRow, minCol, maxCol] = ['MinTileRow', 'MaxTileRow', 'MinTileCol', 'MaxTileCol'].map(field => {
        const nodes = elements(entry, field);
        const value = nodes[0]?.textContent?.trim() ?? '';
        return nodes.length === 1 && /^\d+$/.test(value) ? Number(value) : NaN;
      });
      if (!matrix || limits.has(matrixId) || elements(entry, 'TileMatrix').length !== 1
        || ![minRow, maxRow, minCol, maxCol].every(Number.isSafeInteger)
        || minRow > maxRow || minCol > maxCol || maxRow >= matrix.matrixHeight || maxCol >= matrix.matrixWidth) break;
      limits.set(matrixId, { minRow, maxRow, minCol, maxCol });
    }
    if (!entries.length || limits.size !== entries.length) {
      invalidLimits.add(id);
      continue;
    }
    linked.set(id, { ...set, [WMTS_TILE_LIMITS]: limits,
      tileMatrices: set.tileMatrices.filter(matrix => limits.has(matrix.identifier)) } as MatrixSet);
  }
  return { sets: [...linked.values()], invalidLimits };
}

function advertisedBounds(el: Element): ImageryAdvertisedBounds[] {
  return [...elements(el, 'BoundingBox'), ...elements(el, 'WGS84BoundingBox')].slice(0, 16).flatMap(box => {
    const lower = nodeText(box, 'LowerCorner')?.split(/\s+/).map(Number);
    const upper = nodeText(box, 'UpperCorner')?.split(/\s+/).map(Number);
    if (lower?.length !== 2 || upper?.length !== 2 || ![...lower, ...upper].every(Number.isFinite)) return [];
    const kind = box.localName === 'BoundingBox' ? 'source' : 'wgs84';
    return [{ kind, crs: clampText(box.getAttribute('crs')) ?? (kind === 'wgs84' ? 'urn:ogc:def:crs:OGC::CRS84' : null),
      lower: [lower[0], lower[1]], upper: [upper[0], upper[1]] }];
  });
}

function tileOptions(capabilities: WMTSCapabilitiesResult, layer: WmtsLayer, registration?: ImageryWmtsGrid['registration']): MatrixChoice[] {
  return layer.tileMatrixSets.slice(0, 16).flatMap(set => {
    if (!set || !gridIdentifier.test(set.identifier)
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
        return [{ matrixSet: set.identifier, format, crs: set.supportedCRS, levels: matrices.length, finestGridMeters: matrices.at(-1)!.scaleDenominator! * 0.00028 * (registration?.scaleReferenceRadiusMeters ? registration.radiusMeters / registration.scaleReferenceRadiusMeters : 1) }];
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
  let capabilities: WMTSCapabilitiesResult;
  try {
    capabilities = new WMTSCapabilitiesLoader().parse(bytes);
  } catch (cause) {
    throw new Error('The WMTS capabilities document is malformed or uses unsupported metadata', { cause });
  }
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
    const boxes = advertisedBounds(el);
    const earthBox = boxes.find(box => box.kind === 'wgs84') ?? boxes[0];
    const bounds = earthBox && (earthBox.kind === 'wgs84' || earthCrs.test(earthBox.crs ?? ''))
      ? layer.boundingBox?.bounds.map(r => r * 180 / Math.PI) : undefined;
    if (!bounds) layer.boundingBox = null!;
    const time = layer.dimensions.find(d => /^time$/i.test(d.identifier));
    const values = time?.values.flatMap(v => v.split(',').map(s => s.trim())) ?? [];
    const extent = values.length && values.every(v => daily.test(v)) ? parseTimeExtent(values) : null;
    const boundsInvalid = bounds && !validBounds(bounds);
    const style = layer.styles.find(style => style.isDefault)?.identifier ?? layer.styles[0]?.identifier ?? 'default';
    const dimensionsInvalid = layer.dimensions.some(d => !/^[\w.:-]+$/.test(d.defaultValue) || !/^[\w.-]+$/.test(d.identifier))
      || (time && (!extent?.start || !extent.end));
    const { sets, invalidLimits } = linkedMatrixSets(el, capabilities.tileMatrixSets);
    layer.tileMatrixSets = sets;
    const usable = !dimensionsInvalid && gridIdentifier.test(style);
    const choices = boundsInvalid || !usable ? [] : tileOptions({ ...capabilities, layers: [layer] }, layer);
    let unavailable: string | null = null;
    if (boundsInvalid) unavailable = 'Unsupported layer bounds';
    else if (!gridIdentifier.test(style)) unavailable = 'Unsupported WMTS style identifier';
    else if (time && (!extent?.start || !extent.end)) unavailable = 'Unsupported WMTS time cadence. Only daily layers are supported.';
    else if (dimensionsInvalid) unavailable = 'Unsupported WMTS dimension or default value';
    else if (!choices.length) unavailable = invalidLimits.size ? 'Invalid WMTS tile matrix limits' : 'No supported REST raster format and matrix set';
    const defaultDate = time && dayNumber(time.defaultValue) !== null
      && extent?.intervals?.some(([a, b]) => a <= time.defaultValue && time.defaultValue <= b) ? time.defaultValue : null;
    const metadata: ImageryProduct = {
      id, title: clampText(layer.title) ?? id, description: clampText(nodeText(el, 'Abstract')),
      attribution, license: clampText(nodeText(el, 'AccessConstraints')),
      bounds: validBounds(bounds) ? bounds : null, advertisedBounds: boxes,
      dimensions: layer.dimensions.filter(d => !/^time$/i.test(d.identifier)).slice(0, 8)
        .map(d => ({ id: d.identifier.slice(0, 80), defaultValue: d.defaultValue.slice(0, 128) })),
      resolutionMeters: null,
      time: time && extent?.start && extent.end ? { start: extent.start, end: extent.end, defaultDate } : null,
      choices, unavailable,
    };
    layers.set(id, { layer, metadata, invalidLimits, usable });
  });
  return { capabilities, layers, matrixElements: elements(contents, 'TileMatrixSet') };
}

function validateRegistration(body: string, frame: string | undefined, registration: PlanetaryWmtsRegistration, naifId?: number): void {
  const r = registration;
  if (!frame || r.body !== body || typeof r.frame !== 'string' || r.frame.toUpperCase() !== frame.toUpperCase()) {
    throw new Error('The planetary WMTS body and fixed frame must match the selected surface');
  }
  if (typeof r.matrixSet !== 'string' || r.matrixSet.length > 128 || !gridIdentifier.test(r.matrixSet)
    || typeof r.crs !== 'string' || r.crs.length > 128 || !crsIdentifier.test(r.crs) || earthCrs.test(r.crs)
    || !Number.isFinite(r.radiusMeters) || r.radiusMeters <= 0
    || (r.scaleReferenceRadiusMeters !== undefined && (r.units !== 'degrees'
      || !Number.isFinite(r.scaleReferenceRadiusMeters) || r.scaleReferenceRadiusMeters <= 0))
    || !['east-north', 'north-east'].includes(r.axisOrder) || r.longitudeConvention !== 'east-positive-180'
    || (r.centralMeridian !== undefined && (r.centralMeridian !== 180 || r.projection !== 'geographic'
      || r.latitudeConvention !== 'planetocentric'))
    || !['geodetic', 'planetocentric'].includes(r.latitudeConvention)
    || (r.bounds !== undefined && !validBounds(r.bounds))) throw new Error('Invalid planetary WMTS coordinate registration');
  const incompatible = incompatibleCrs(r.crs, body, frame, naifId);
  if (incompatible) throw new Error(incompatible);
  if (lunarGeographic(r.crs) && r.projection !== 'geographic') throw new Error('The advertised lunar CRS uses geographic degrees');
  const origin = r.origin;
  if (r.projection === 'geographic' && r.units === 'degrees' && origin === undefined && r.standardParallel === undefined) return;
  if (r.projection === 'equirectangular' && r.units === 'metres' && Array.isArray(origin) && origin.length === 2
    && origin.every(Number.isFinite) && Math.abs(origin[0]) <= 180 && Math.abs(origin[1]) < 90
    && Number.isFinite(r.standardParallel) && Math.abs(r.standardParallel!) < 90) return;
  throw new Error('Use geographic degrees or equirectangular metres with an explicit origin and standard parallel');
}

function incompatibleCrs(crs: string, body: string, frame?: string, naifId?: number): string | null {
  if (earthCrs.test(crs)) return 'Earth CRS cannot be registered to this body';
  const explicitFrame = /(?:^|[:/])((?:MOON_(?:PA|ME)(?:_DE\d+)?|IAU_[A-Z][A-Z0-9_]*))$/i.exec(crs)?.[1];
  if (explicitFrame && (!frame || explicitFrame.toUpperCase() !== frame.toUpperCase())) {
    return `Source frame ${explicitFrame} does not match the selected surface frame`;
  }
  const planetaryCode = /(?:^IAU[_:]2015:|^urn:ogc:def:crs:IAU:2015:|^https?:\/\/www\.opengis\.net\/def\/crs\/IAU\/2015\/)(\d+)(\d{2})$/i.exec(crs);
  if ((lunarGeographic(crs) && body.toLowerCase() !== 'moon')
    || (planetaryCode && naifId !== undefined && Number(planetaryCode[1]) !== naifId)) {
    return 'The source CRS describes a different body';
  }
  // The IAU 2015 registry assigns 30–32 and 35–37 to polar stereographic.
  // https://voparis-vespa-crs.obspm.fr/web/2015.html
  if (planetaryCode && /^3[012567]$/.test(planetaryCode[2])) return 'Polar stereographic WMTS grids are unsupported';
  // The CRS identifies the coordinate system. It need not establish which
  // ephemeris or fixed-frame realization was used to produce the pixels.
  return null;
}

function tuple(el: Element, axisOrder: PlanetaryWmtsRegistration['axisOrder']): [number, number] {
  const values = nodeText(el, 'TopLeftCorner')?.split(/\s+/).map(Number) ?? [];
  if (values.length !== 2 || !values.every(Number.isFinite)) throw new Error('Invalid registered WMTS matrix origin');
  return axisOrder === 'east-north' ? [values[0], values[1]] : [values[1], values[0]];
}

function lunarGeographic(crs: string): boolean {
  // USGS lists IAU_2015:30100 and ESRI:104903 for lunar geographic display.
  // https://data.usgs.gov/datacatalog/data/USGS%3A667b1061d34e6151c9d6bcc7
  // The legacy OGC EPSG-labelled 104903 is also published by WMTS services.
  return /^(?:(?:IAU[_:]2015:|urn:ogc:def:crs:IAU:2015:|https?:\/\/www\.opengis\.net\/def\/crs\/IAU\/2015\/)30100|(?:(?:ESRI|EPSG):|urn:ogc:def:crs:(?:ESRI|EPSG):[^:]*:)104903)$/i.test(crs);
}

function angularGrid(set: MatrixSet, matrixElements: Element[]) {
  const source = matrixElements.find(el => nodeText(el, 'Identifier') === set.identifier);
  const matrices = source ? elements(source, 'TileMatrix') : [];
  // A full angular globe disambiguates lon/lat order and the scale reference
  // used by the server. The grid alone establishes neither the CRS nor frame.
  const axisOrder = (['east-north', 'north-east'] as const).find(order => matrices.length && matrices.every(el => {
    try {
      const [west, north] = tuple(el, order);
      return west === -180 && north === 90;
    } catch { return false; }
  }));
  if (!axisOrder || matrices.length !== set.tileMatrices.length) return;
  const scales = set.tileMatrices.flatMap((matrix, index) => {
    const pixel = Number(nodeText(matrices[index], 'ScaleDenominator')) * 0.00028;
    const width = matrix.matrixWidth * matrix.tileWidth!;
    const height = matrix.matrixHeight * matrix.tileHeight!;
    return [{ radius: pixel * width / (2 * Math.PI), pixels: width },
      { radius: pixel * height / Math.PI, pixels: height }];
  });
  const scaleReferenceRadiusMeters = scales[0].radius;
  if (!Number.isFinite(scaleReferenceRadiusMeters) || scaleReferenceRadiusMeters <= 0) return;
  // ArcGIS rounds the scales for some published world grids. The tolerated
  // discrepancy must be small in relative units and remain subpixel at every level.
  return { axisOrder, scaleReferenceRadiusMeters,
    consistent: scales.every(({ radius, pixels }) => {
      const error = Math.abs(radius / scaleReferenceRadiusMeters - 1);
      return error <= 5e-8 && error * pixels <= 0.125;
    }) };
}

function knownGrid(body: string, set: MatrixSet, grid: ReturnType<typeof angularGrid>): ImageryWmtsGrid['registration'] {
  const crs = set.supportedCRS.trim();
  if (body.toLowerCase() !== 'moon' || !lunarGeographic(crs)) return;
  if (!grid) return;
  const radiusMeters = 1737400;
  return { body, crs, matrixSet: set.identifier, radiusMeters, projection: 'geographic', units: 'degrees', axisOrder: grid.axisOrder,
    longitudeConvention: 'east-positive-180', latitudeConvention: 'planetocentric',
    ...(grid.consistent && Math.abs(grid.scaleReferenceRadiusMeters - 6371000) < 50
      ? { scaleReferenceRadiusMeters: grid.scaleReferenceRadiusMeters } : {}) };
}

function planetaryBounds(boxes: ImageryAdvertisedBounds[], registration: NonNullable<ImageryWmtsGrid['registration']>): Bounds | null {
  const { crs, axisOrder, units, radiusMeters, origin = [0, 0], standardParallel = 0 } = registration;
  const box = boxes.find(box => box.kind === 'source' && box.crs === crs);
  if (!box) return null;
  const { lower, upper } = box;
  const [w, s, e, n] = axisOrder === 'east-north' ? [...lower, ...upper] : [lower[1], lower[0], upper[1], upper[0]];
  const lat = 180 / (Math.PI * radiusMeters), lon = lat / Math.cos(standardParallel * Math.PI / 180);
  const bounds = units === 'degrees' ? [w, s, e, n] : [origin[0] + w * lon, origin[1] + s * lat, origin[0] + e * lon, origin[1] + n * lat];
  return validBounds(bounds) ? bounds : null;
}

/** Read the original matrix values. The upstream loader assumes Earth when converting non-Mercator scales. */
function normalizeMatrixSet(document: DocumentEntry, registration: NonNullable<ImageryWmtsGrid['registration']>) {
  const { crs, matrixSet, radiusMeters, axisOrder, origin = [0, 0], standardParallel = 0 } = registration;
  const candidates = document.matrixElements.filter(el => nodeText(el, 'Identifier') === matrixSet);
  const set = document.capabilities.tileMatrixSets.find(value => value.identifier === matrixSet);
  if (candidates.length !== 1 || !set || set.supportedCRS.trim() !== crs) throw new Error('The service does not declare the registered WMTS matrix set and CRS');
  const matrices = elements(candidates[0], 'TileMatrix');
  if (matrices.length !== set.tileMatrices.length || !matrices.length || matrices.length > 25) throw new Error('Invalid registered WMTS matrix count');
  const radians = Math.PI / 180;
  const metresToLatitude = 1 / ((registration.scaleReferenceRadiusMeters ?? radiusMeters) * radians);
  const metresToLongitude = metresToLatitude / Math.cos(standardParallel * radians);
  const angular = registration.units === 'degrees' && registration.scaleReferenceRadiusMeters !== undefined
    ? angularGrid(set, document.matrixElements) : undefined;
  const fullWorld = angular?.consistent && angular.axisOrder === axisOrder
    && Math.abs(angular.scaleReferenceRadiusMeters / registration.scaleReferenceRadiusMeters! - 1) <= 5e-8;
  return { ...set, supportedCRS: crs, [NORMALIZED_PLANETARY_WMTS]: true as const, tileMatrices: set.tileMatrices.map((matrix, i) => {
    const raw = matrices[i];
    if (nodeText(raw, 'Identifier') !== matrix.identifier) throw new Error('Invalid registered WMTS matrix identifier');
    const [east, north] = tuple(raw, axisOrder);
    const metres = registration.units === 'metres';
    const west = metres ? origin[0] + east * metresToLongitude : east;
    const top = metres ? origin[1] + north * metresToLatitude : north;
    const scaleDenominator = Number(nodeText(raw, 'ScaleDenominator'));
    const pixelMetres = scaleDenominator * 0.00028;
    const right = west + pixelMetres * metresToLongitude * (matrix.tileWidth ?? NaN) * matrix.matrixWidth;
    const bottom = top - pixelMetres * metresToLatitude * (matrix.tileHeight ?? NaN) * matrix.matrixHeight;
    const bounds = fullWorld ? [-Math.PI, -Math.PI / 2, Math.PI, Math.PI / 2]
      : [west, bottom, right, top].map(value => value * radians);
    return { ...matrix, scaleDenominator, bounds, tileBounds: bounds };
  }) };
}

function registerLayer(document: DocumentEntry, entry: DocumentLayer,
  registration: NonNullable<ImageryWmtsGrid['registration']>, normalized: ReturnType<typeof normalizeMatrixSet>) {
  const linked = entry.layer.tileMatrixSets.find(set => set.identifier === normalized.identifier);
  // Keep the layer's own permitted matrices with the normalized origins and
  // dimensions. Filtering a link never renumbers its advertised addresses.
  const permitted = new Set(linked?.tileMatrices.map(matrix => matrix.identifier));
  const layer: WmtsLayer = { ...entry.layer, boundingBox: null!,
    tileMatrixSets: linked ? [{ ...linked, ...normalized, tileMatrices: normalized.tileMatrices.filter(matrix => permitted.has(matrix.identifier)) }] : [] };
  const choices = entry.usable ? tileOptions({ ...document.capabilities, layers: [layer] }, layer, registration) : [];
  return { ...entry, layer, metadata: { ...entry.metadata, bounds: planetaryBounds(entry.metadata.advertisedBounds ?? [], registration), choices,
    unavailable: choices.length ? null : entry.invalidLimits.has(normalized.identifier) ? 'Invalid WMTS tile matrix limits'
      : 'No supported REST raster format and registered planetary matrix set' } };
}

function registerDocument(document: DocumentEntry, registration: PlanetaryWmtsRegistration, ids: string[]): DocumentEntry {
  const normalized = normalizeMatrixSet(document, registration);
  const layers: DocumentEntry['layers'] = new Map();
  for (const id of ids) {
    const layer = document.layers.get(id);
    if (layer) layers.set(id, registerLayer(document, layer, registration, normalized));
  }
  return { ...document, layers };
}

interface RuntimeImageryTarget {
  frame?: string;
  naifId?: number;
  layers(): ImageryLayerInfo[];
  add(config: TerrainImageryConfig, provenance: RuntimeImageryProvenance, capabilities?: WMTSCapabilitiesResult): Promise<ImageryLayerInfo>;
  remove(id: string): boolean;
}

/** How a provider declares its raster is drawn; anything else is undeclared. */
function providerIllumination(p: ImageryProviderProduct | undefined): ImageryProviderProduct['illumination'] {
  const v = p?.illumination;
  return v === 'baked' || v === 'reflectance' || v === 'night' ? v : undefined;
}

/** The lighting a provider's raster was acquired under, kept apart from how it is drawn. */
function acquisitionIllumination(p: ImageryProviderProduct | undefined): 'baked' | 'reflectance' | 'unknown' {
  const v = providerIllumination(p);
  return v === 'baked' || v === 'reflectance' ? v : 'unknown';
}

function providerProduct(p: ImageryProviderProduct): ImageryProduct {
  const details = p.details;
  let thumbnailUrl: string | undefined;
  if (p.thumbnailUrl) try {
    const url = httpUrl(p.thumbnailUrl);
    if (url.startsWith('https://')) thumbnailUrl = url;
  } catch { /* Preview metadata is optional. */ }
  return {
    id: p.id, title: clampText(p.title) ?? p.id,
    description: clampText(p.description), attribution: clampText(p.attribution), license: clampText(p.license),
    ...(thumbnailUrl && { thumbnailUrl }),
    bounds: validBounds(p.bounds, true) ? [...p.bounds] : null,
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
    ...(p.requiresInspection && { requiresInspection: true }),
    ...(providerIllumination(p) && { illumination: providerIllumination(p) }),
    ...(details && { details: {
      category: details.category, latitudeConvention: details.latitudeConvention,
      mission: clampText(details.mission) ?? undefined, instrument: clampText(details.instrument) ?? undefined,
      productType: clampText(details.productType) ?? undefined, projection: clampText(details.projection) ?? undefined,
      registration: clampText(details.registration) ?? undefined, index: clampText(details.index) ?? undefined,
    } }),
  };
}

export class RuntimeImagery {
  private readonly abort = new AbortController();
  private readonly providerResults = new Map<string, ImageryDiscoveryPage>();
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

  listProviders(body?: string): { id: string; label: string }[] {
    return [...this.providers.values()].filter(p => !body || (p.supportsBody?.(body) ?? true)).map(({ id, label }) => ({ id, label }));
  }

  inspect(body: string, id?: string): ImageryLayerInfo[] {
    return this.target(body)?.layers().filter(l => l.runtime && (id === undefined || id === l.id)) ?? [];
  }

  remove(body: string, id: string): boolean {
    return !this.abort.signal.aborted && (this.target(body)?.remove(id) ?? false);
  }

  async discover(body: string, source: ImageryDiscovery, options: ImageryDiscoveryOptions & { signal?: AbortSignal } = {}): Promise<ImageryDiscoveryPage> {
    const target = this.target(body);
    if (!target) throw new Error('Select a globe with a supported reference surface or a streamed surface');
    const signal = this.signal(options.signal);
    signal.throwIfAborted();
    const offset = options.offset ?? 0, limit = options.limit ?? LIMIT;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > LIMIT) {
      throw new Error('Choose a valid imagery page offset and limit');
    }
    const query = (options.query ?? '').slice(0, 128).toLowerCase().trim();
    if (source.kind === 'provider') {
      const provider = this.provider(source.provider);
      const context = this.providerContext(body, target.frame, signal);
      if (source.product !== undefined) {
        if (typeof source.product !== 'string' || !source.product || source.product.length > 512) throw new Error('Choose an imagery product');
        const { metadata } = await provider.resolve({ body, product: source.product, signal }, context);
        signal.throwIfAborted();
        if (this.providers.get(provider.id) !== provider) throw new Error('The imagery provider was removed during discovery');
        if (metadata.id !== source.product) throw new Error('Provider returned a different product');
        return { products: [providerProduct({ ...metadata, requiresInspection: false })], more: false, nextOffset: null, total: 1 };
      }
      const prefix = `${provider.id}/${JSON.stringify([body])}/`;
      const key = prefix + JSON.stringify([query, offset, limit]);
      if (options.refresh) for (const key of this.providerResults.keys()) {
        if (key.startsWith(prefix)) this.providerResults.delete(key);
      }
      const cached = this.providerResults.get(key);
      if (cached && !options.refresh) return structuredClone(cached);
      const response = await provider.search({ body, query, offset, limit: limit + 1, refresh: options.refresh === true, signal }, context);
      const page = 'products' in response ? response : { products: response, more: false, total: undefined, catalog: undefined };
      const { products: items } = page;
      const size = Math.min(items.length, limit);
      const more = items.length > limit || (size > 0 && page.more);
      const total = Number.isSafeInteger(page.total) && page.total! >= offset + size + Number(more)
        ? page.total! : more ? null : offset === 0 || size ? offset + size : null;
      signal.throwIfAborted();
      if (this.providers.get(provider.id) !== provider) throw new Error('The imagery provider was removed during discovery');
      const result = { catalog: page.catalog, products: items.slice(0, limit).filter(p => p.id.length > 0 && p.id.length <= 512).map(providerProduct), more, nextOffset: more ? offset + size : null, total };
      this.providerResults.delete(key);
      this.providerResults.set(key, result);
      if (this.providerResults.size > MAX_PROVIDER_RESULTS) this.providerResults.delete(this.providerResults.keys().next().value!);
      return structuredClone(result);
    }
    if (source.kind !== 'wmts') throw new Error('Unknown imagery discovery type');
    if (source.registration) validateRegistration(body, target.frame, source.registration, target.naifId);
    const raw = await this.document(source.url, options.refresh);
    signal.throwIfAborted();
    const planetary = body.toLowerCase() !== 'earth';
    const matches = [...raw.layers.values()].filter(({ metadata: p }) => `${p.id} ${p.title} ${p.description ?? ''}`.toLowerCase().includes(query));
    const page = matches.slice(offset, offset + limit);
    const registered = source.registration && registerDocument(raw, source.registration, page.map(entry => entry.metadata.id));
    type InspectedGrid = {
      angular?: ReturnType<typeof angularGrid>;
      registration?: { value: NonNullable<ImageryWmtsGrid['registration']>; normalized: ReturnType<typeof normalizeMatrixSet> };
    };
    const grids = new Map<string, InspectedGrid>();
    const products = page.map(entry => {
      const metadata = entry.metadata;
      if (registered) return registered.layers.get(metadata.id)!.metadata;
      if (!planetary) return metadata;
      const wmtsGrids: ImageryWmtsGrid[] = entry.layer.tileMatrixSets.slice(0, 16).map(set => {
        let grid = grids.get(set.identifier);
        if (!grid) {
          const advertised = raw.capabilities.tileMatrixSets.find(item => item.identifier === set.identifier);
          const angular = advertised && angularGrid(advertised, raw.matrixElements);
          const value = advertised && knownGrid(body, advertised, angular);
          grid = { angular };
          if (value) {
            try { grid.registration = { value, normalized: normalizeMatrixSet(raw, value) }; } catch { /* Leave the manual grid available. */ }
          }
          grids.set(set.identifier, grid);
        }
        const { angular, registration: known } = grid;
        const verified = known && registerLayer(raw, entry, known.value, known.normalized);
        const choices = verified?.metadata.choices ?? [];
        const registration = choices.length ? known?.value : undefined;
        const formats = choices.length ? choices.map(choice => choice.format) : [...new Set(entry.layer.resourceUrls.map(resource => resource.format))];
        return { matrixSet: set.identifier, crs: clampText(set.supportedCRS) ?? '', registration, formats, bounds: registration ? verified?.metadata.bounds : undefined,
          ...(angular?.consistent && { fullWorldAngularGrid: { axisOrder: angular.axisOrder, scaleReferenceRadiusMeters: angular.scaleReferenceRadiusMeters } }),
          unavailable: incompatibleCrs(set.supportedCRS, body, target.frame, target.naifId) ?? (!entry.usable ? metadata.unavailable : null) };
      });
      return { ...metadata, bounds: null, choices: [], wmtsGrids,
        unavailable: wmtsGrids.some(grid => !grid.unavailable && grid.registration)
          ? null
          : wmtsGrids.some(grid => !grid.unavailable && grid.formats.length)
            ? 'Enter the source coordinate registration in Advanced'
            : entry.invalidLimits.size ? 'Invalid WMTS tile matrix limits'
              : wmtsGrids.find(grid => grid.unavailable)?.unavailable ?? 'No usable planetary raster matrix set' };
    });
    const more = offset + limit < matches.length;
    return { products: structuredClone(products), more, nextOffset: more ? offset + limit : null, total: matches.length };
  }

  private providerContext(body: string, frame: string | undefined, signal: AbortSignal): ImageryProviderContext {
    return {
      frame,
      discoverWmts: (source, options) => this.discover(body, { ...source, kind: 'wmts' }, { ...options, signal }),
    };
  }

  async add(body: string, selection: ImagerySelection, cancellation?: AbortSignal): Promise<ImageryLayerInfo> {
    const target = this.target(body);
    if (!target) throw new Error('Select a globe with a supported reference surface or a streamed surface');
    if (this.adding.has(body) || this.adding.size >= MAX_DOCUMENTS) throw new Error('An imagery layer is already being validated. Try again when it finishes.');
    const signal = this.signal(cancellation);
    signal.throwIfAborted();
    this.adding.add(body);
    try {
      if (selection.kind === 'provider') {
        const provider = this.provider(selection.provider);
        const { source, metadata } = await provider.resolve({ body, product: selection.product, choice: selection.choice, time: selection.time, signal },
          this.providerContext(body, target.frame, signal));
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
    let probes: TileProbe[];
    let provenance: RuntimeImageryProvenance;
    const declaredResolution = metadata?.resolutionMeters;
    const resolutionMeters = typeof declaredResolution === 'number' && Number.isFinite(declaredResolution) && declaredResolution > 0
      ? declaredResolution : undefined;
    if (selection.kind === 'wmts') {
      const url = httpUrl(selection.url);
      let registration = selection.registration;
      let registrationStatus: NonNullable<RuntimeImageryProvenance['registration']>['status'] = 'declared';
      const verifiedFrame = metadata?.verifiedFrame;
      if (verifiedFrame !== undefined && (typeof verifiedFrame !== 'string' || verifiedFrame.toUpperCase() !== target.frame?.toUpperCase())) {
        throw new Error('The provider-verified source frame does not match the selected surface');
      }
      if (registration) validateRegistration(body, target.frame, registration, target.naifId);
      const raw = await this.document(url);
      if (body.toLowerCase() !== 'earth' || registration) {
        const set = raw.capabilities.tileMatrixSets.find(set => set.identifier === selection.matrixSet);
        if (set) {
          const incompatible = incompatibleCrs(set.supportedCRS, body, target.frame, target.naifId);
          if (incompatible) throw new Error(incompatible);
        }
        if (!registration) {
          const known = set && knownGrid(body, set, angularGrid(set, raw.matrixElements));
          if (!known || !target.frame) throw new Error('Supply an explicit registration for the source coordinate grid and fixed frame');
          registration = { ...known, frame: verifiedFrame ?? selection.confirmFrame ?? target.frame };
          validateRegistration(body, target.frame, registration, target.naifId);
          registrationStatus = selection.confirmFrame ? 'declared' : 'assumed';
        }
      }
      const assumedFrame = metadata?.assumedFrame;
      if (assumedFrame !== undefined) {
        if (typeof assumedFrame !== 'string' || !registration || assumedFrame.toUpperCase() !== registration.frame.toUpperCase() || verifiedFrame) {
          throw new Error('The provider’s assumed source frame does not match the selected surface');
        }
        registrationStatus = 'assumed';
      }
      if (verifiedFrame) registrationStatus = 'verified';
      const document = registration ? registerDocument(raw, registration, [selection.layer]) : raw;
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
      const bounds = selection.bounds ?? registration?.bounds ?? product.bounds;
      if (bounds !== null && !validBounds(bounds)) throw new Error('Invalid imagery coverage bounds');
      const sets = entry.layer.tileMatrixSets.filter(set => set?.identifier === choice.matrixSet);
      capabilities = { ...document.capabilities, tileMatrixSets: sets, layers: [{
        ...entry.layer, tileMatrixSets: sets,
        dimensions: entry.layer.dimensions.map(dim => dim === time ? { ...dim, defaultValue: product.time?.defaultDate ?? '' } : dim),
        resourceUrls: entry.layer.resourceUrls.filter(r => r.format === choice.format),
      }] };
      config = {
        type: 'wmts-capabilities', url, name: clampText(metadata?.title) ?? product.title, layer: product.id, tileMatrixSet: choice.matrixSet,
        format: choice.format, levels: choice.levels, bounds: bounds ?? undefined,
        planetaryWmts: registration, latitudeConvention: registration?.latitudeConvention,
        description: clampText(metadata?.description) ?? product.description ?? undefined,
        attribution: clampText(metadata?.attribution) ?? product.attribution ?? '',
        illumination: providerIllumination(metadata),
        resolutionMeters,
        // Acquisition lighting only: emitted light (`night`) is how the layer is drawn and asserts no Sun.
        temporal: selection.time && { ...selection.time, semantics: metadata?.timeSemantics ?? 'unspecified', illumination: acquisitionIllumination(metadata) },
      };
      const { grid, url: spec } = capabilitiesGrid(capabilities, config, config.latitudeConvention ?? 'geodetic');
      const candidates = grid.matrices.filter(matrix => sampleTile(grid, matrix, bounds));
      const preferred = bounds && grid.projection === 'geographic'
        ? candidates.findIndex(matrix => matrix.dx * matrix.tileWidth <= bounds[2] - bounds[0]
          && matrix.dy * matrix.tileHeight <= bounds[3] - bounds[1]) : 0;
      const index = preferred === -1 ? candidates.length - 1 : preferred;
      const matrices = [...new Set([candidates[index], candidates[index + 1] ?? candidates[index - 1], candidates.at(-1)])]
        .filter(matrix => matrix !== undefined);
      const locations = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.8], [0.2, 0.8], [0.8, 0.2]];
      const unique = new Map<string, TileProbe>();
      for (const [u, v] of locations) for (const matrix of matrices) {
        const tile = sampleTile(grid, matrix, bounds, u, v);
        if (tile) {
          const url = buildTileUrl(spec, matrix, ...tile, date);
          if (!unique.has(url)) unique.set(url, { url, width: matrix.tileWidth, height: matrix.tileHeight });
        }
      }
      probes = [...unique.values()].slice(0, 8);
      if (!probes.length) throw new Error('The declared coverage does not intersect a permitted WMTS tile matrix');
      provenance = { provider, product: metadata?.id ?? product.id, license: clampText(metadata?.license) ?? product.license,
        ...(registration ? { registration: { frame: registration.frame, status: registrationStatus } } : {}) };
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
        illumination: providerIllumination(metadata),
        resolutionMeters,
      };
      const grid = xyzSourceGrid({ projection: selection.projection === 'web-mercator' ? 'mercator' : 'geographic',
        latitudeConvention: selection.latitudeConvention, levels: selection.levels, minZoom, tileSize: selection.tileSize });
      const matrix = grid.matrices[grid.minMatrix];
      const tile = sampleTile(grid, matrix, selection.bounds ?? null);
      if (!tile) throw new Error('The declared coverage does not intersect the sample tile matrix');
      const [col, row] = tile;
      probes = [{ width: matrix.tileWidth, height: matrix.tileHeight,
        url: buildTileUrl({ template, tms: selection.kind === 'tms', dimensions: {} }, matrix, col, row, undefined) }];
      const assumedFrame = metadata?.assumedFrame;
      if (assumedFrame !== undefined && (typeof assumedFrame !== 'string' || assumedFrame.toUpperCase() !== target.frame?.toUpperCase())) {
        throw new Error('The provider’s assumed source frame does not match the selected surface');
      }
      provenance = { provider, product: metadata?.id ?? new URL(template).origin, license: clampText(metadata?.license),
        ...(assumedFrame && { registration: { frame: assumedFrame, status: 'assumed' } }) };
    }
    await validateTileProbes(probes, signal, selection.kind === 'wmts');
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

interface TileProbe { url: string; width: number; height: number }

async function validateTileProbes(probes: TileProbe[], signal: AbortSignal, checkCoverage: boolean): Promise<void> {
  let error: unknown;
  let missing = false;
  for (const probe of probes) {
    try {
      signal.throwIfAborted();
      const response = await request(httpUrl(probe.url), signal, checkCoverage);
      if (checkCoverage && (response.status === 204 || response.status === 404)) {
        void response.body?.cancel().catch(() => {});
        missing = true;
        continue;
      }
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
      try {
        const { width, height } = bitmap;
        if (width !== probe.width || height !== probe.height) {
          throw new Error(`The sample tile dimensions do not match the declared grid (${width}×${height} received, ${probe.width}×${probe.height} expected)`);
        }
        if (checkCoverage && mime !== 'image/jpeg' && !hasRasterPixels(bitmap)) { missing = true; continue; }
        return;
      } finally {
        bitmap.close();
      }
    } catch (cause) {
      signal.throwIfAborted();
      error ??= cause;
    }
  }
  if (missing) throw new Error('No usable raster coverage was found in the sampled tiles. The product may have gaps or be temporarily unavailable.');
  throw error ?? new Error('Imagery tile validation failed');
}

function hasRasterPixels(bitmap: ImageBitmap): boolean {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('The browser could not inspect raster coverage');
  context.drawImage(bitmap, 0, 0);
  const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] > 0) return true;
  return false;
}

function sampleTile(grid: ReturnType<typeof xyzSourceGrid>, matrix: ReturnType<typeof xyzSourceGrid>['matrices'][number], bounds: Bounds | null, u = 0.5, v = 0.5): [number, number] | null {
  const [w, s, e, n] = bounds ?? [-180, -90, 180, 90];
  const latitude = grid.projection === 'mercator' ? mercatorLatitude : (value: number) => value;
  const { minCol = 0, minRow = 0, maxCol = matrix.cols - 1, maxRow = matrix.rows - 1 } = matrix.limits ?? {};
  const dx = matrix.tileWidth * matrix.dx, dy = matrix.tileHeight * matrix.dy;
  const west = Math.max(w, matrix.x0 + minCol * dx), east = Math.min(e, matrix.x0 + (maxCol + 1) * dx);
  const south = Math.max(s, latitude(matrix.y0 - (maxRow + 1) * dy)), north = Math.min(n, latitude(matrix.y0 - minRow * dy));
  if (west >= east || south >= north) return null;
  const [x, y] = sourcePosition(grid, matrix, [west + (east - west) * u, south + (north - south) * v]);
  return [Math.max(minCol, Math.min(maxCol, Math.floor(x / matrix.tileWidth))),
    Math.max(minRow, Math.min(maxRow, Math.floor(y / matrix.tileHeight)))];
}
