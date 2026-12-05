import { ImageryCompatibilityError, imageryBoundsInBody, type ImageryBounds, type ImageryProvider, type ImageryProviderProduct, type PlanetaryWmtsRegistration } from '@cosmolabe/control';
import { publicJson, record } from './public-json';

const ROOT = 'https://trek.nasa.gov';
const LIVE = new Set(['moon', 'enceladus']);
const SNAPSHOT_BODIES = new Set([
  'mars', 'titan', 'vesta', 'ceres', 'mercury', 'europa', 'ganymede', 'io', 'phobos', 'venus', 'bennu', 'ryugu',
  'callisto', 'dione', 'iapetus', 'mimas', 'phoebe', 'rhea', 'tethys',
]);
const tilePath = /^\/tiles\/([a-z]+)\/(EQ|NP|SP)\/([\w.-]+)$/i;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const scalar = /^(?:DEM|DTM|DSM|Elevation|Slope|ConfidenceRaw)$/i;

// Only angular grids audited against actual WMTS matrices are enabled here.
const angularGrids: Record<string, { crs: string; radius: number; frame: RegExp; latitude: PlanetaryWmtsRegistration['latitudeConvention']; metadataCrs?: string; alternateCrs?: string; centralMeridian?: 180 }> = {
  europa: { crs: 'urn:ogc:def:crs:EPSG::104915', radius: 1560800, frame: /^IAU_EUROPA$/i, latitude: 'planetocentric' },
  callisto: { crs: 'urn:ogc:def:crs:IAU2000::50400', radius: 2410300, frame: /^IAU_CALLISTO$/i, latitude: 'planetocentric' },
  dione: { crs: 'urn:ogc:def:crs:::60400', radius: 562000, frame: /^IAU_DIONE$/i, latitude: 'planetocentric' },
  io: { crs: 'urn:ogc:def:crs:IAU2000::50100', radius: 1821600, frame: /^IAU_IO$/i, latitude: 'planetocentric' },
  venus: { crs: 'urn:ogc:def:crs:EPSG::104902', radius: 6051800, frame: /^IAU_VENUS$/i, latitude: 'planetocentric' },
  mimas: { crs: 'urn:ogc:def:crs:::60100', radius: 198200, frame: /^IAU_MIMAS$/i, latitude: 'planetocentric' },
  rhea: { crs: 'urn:ogc:def:crs:::60500', radius: 763800, frame: /^IAU_RHEA$/i, latitude: 'planetocentric' },
  titan: { crs: 'urn:ogc:def:crs:IAU2000::60600', alternateCrs: 'urn:ogc:def:crs:EPSG::104943',
    metadataCrs: 'urn:ogc:def:crs:IAU2000::60600', centralMeridian: 180, radius: 2575000, frame: /^IAU_TITAN$/i, latitude: 'planetocentric' },
  tethys: { crs: 'urn:ogc:def:crs:::60300', radius: 531100, frame: /^IAU_TETHYS$/i, latitude: 'planetocentric' },
  ganymede: { crs: 'urn:ogc:def:crs:OGC:2:84', radius: 2631200, frame: /^IAU_GANYMEDE$/i, latitude: 'planetocentric', metadataCrs: 'urn:ogc:def:crs:IAU2015::50300' },
  moon: { crs: 'urn:ogc:def:crs:EPSG::104903', radius: 1737400, frame: /^(MOON_ME(?:_DE\d+)?|IAU_MOON)$/i, latitude: 'planetocentric' },
  mars: { crs: 'urn:ogc:def:crs:EPSG::104905', radius: 3396190, frame: /^IAU_MARS$/i, latitude: 'planetocentric' },
  mercury: { crs: 'urn:ogc:def:crs:IAU2000::19900', radius: 2439400, frame: /^IAU_MERCURY$/i, latitude: 'planetocentric' },
  enceladus: { crs: 'urn:ogc:def:crs:::104929', radius: 252100, frame: /^IAU_ENCELADUS$/i, latitude: 'planetocentric' },
};

function servicePath(value: string, body: string): string | undefined {
  const match = tilePath.exec(value.replace(/\/$/, ''));
  if (match?.[1].toLowerCase() === body && match[3] !== '.' && match[3] !== '..') return match[0];
}

function pathFromUrl(value: unknown, body: string, thumbnail = false): string | undefined {
  try {
    const url = new URL(text(value));
    if (url.origin === ROOT && !url.username && !url.password && !url.search && !url.hash
      && (!thumbnail || url.pathname.includes('/thumbnail/'))) {
      return servicePath(thumbnail ? url.pathname.split('/thumbnail/')[0] : url.pathname, body);
    }
  } catch { /* Some records advertise no tile service. */ }
}

function thumbnailUrl(value: unknown, body: string, path?: string): string | undefined {
  const advertised = text(value);
  if (pathFromUrl(advertised, body, true) && /\/thumbnail\/[\w.-]+(?:-|\.(?:png|jpe?g|webp))$/i.test(advertised)) {
    return advertised.endsWith('-') ? advertised + '120.png' : advertised;
  }
  return path ? `${ROOT}${path}/thumbnail/${path.split('/').at(-1)}-120.png` : undefined;
}

function coverage(value: unknown): ImageryBounds | null {
  const parts = text(value).split(',');
  const [w, s, e, n] = parts.map(Number);
  return parts.length === 4 && parts.every(part => part.trim() && Number.isFinite(Number(part)))
    && w >= -180 && e <= 180 && w < e && s >= -90 && n <= 90 && s < n ? [w, s, e, n] : null;
}

function describe(doc: Record<string, unknown>, body: string, path: string | undefined, date?: string): ImageryProviderProduct {
  const id = text(doc.item_UUID);
  const title = text(doc.title);
  if (!id || !title) throw new Error('A Trek product is missing its identifier or title');
  const crs = text(doc.trekProjection) || text(doc.dataProjection);
  const categories = [doc.productCat1, doc.productCat2, doc.productType].map(text).filter(Boolean);
  const shaded = /hill.?shad|shaded.?relief|colori[sz]ed|color.?slope/i.test([title, ...categories].join(' '));
  const scalarVisualization = /\bColor\b|Colorized/i.test(title);
  const scalarFamily = categories.some(category => /^(?:Gravity|Reflectivity|Emissivity)$/i.test(category));
  const nativeScalar = !shaded && (categories.some(category => scalar.test(category)) || (scalarFamily && !scalarVisualization)
    || /\b(?:DEM|DTM|DSM)(?:\s+(?:Global|\d+mpp))?$/i.test(title));
  const vector = Array.isArray(doc.serviceTypes) && doc.serviceTypes.includes('Feature');
  const polar = /\/(NP|SP)\//i.test(path ?? '') || /(?:northpole|southpole|::504(?:30|35))$/i.test(crs);
  const protocols = Array.isArray(doc.protocols) ? doc.protocols.filter((item): item is string => typeof item === 'string') : [];
  const missingService = doc.serviceStatus === 'unsupported'
    ? (protocols.length ? `Trek advertises ${protocols.join(', ')} without a supported equatorial REST WMTS raster service.` : 'Trek advertises a service configuration unsupported by this viewer.')
    : 'The indexed product’s raster service could not be resolved from Trek metadata.';
  const resolutionUnit = text(doc.resolutionUnit);
  const titleMetres = /\b(\d+(?:\.\d+)?)\s*(?:mpp|m\/px|m\/pixel)\b/i.exec(title);
  const resolutionMeters = /^(m|meter|metre)(s)?(?:\s*(?:\/|per)\s*(?:px|pixel))?$/i.test(resolutionUnit)
    ? Number(doc.resolution) : titleMetres ? Number(titleMetres[1]) : null;
  const instrument = text(doc.instrument);
  const mission = text(doc.mission);
  const category = shaded ? 'rendered-relief'
    : /^(THEMIS|Diviner)$/i.test(instrument) && /\b(?:IR|thermal|temperature)\b/i.test(title) ? 'thermal'
      : /\b(?:SAR|radar|Mini-RF|Magellan)\b/i.test([instrument, title].join(' ')) ? 'radar'
        : /^(CTX|HiRISE|LROC|WAC|NAC|Viking Orbiter Visual Imaging Subsystem|ISS|MDIS|MOC|HRSC|SSI|Solid State Imaging)$/i.test(instrument) ? 'optical' : undefined;
  const attribution = [...new Set(['NASA/JPL Solar System Treks', ...[doc.ProducerFullName, doc.mission, doc.instrument].map(text).filter(Boolean)])].join(' · ');
  const grid = angularGrids[body];
  const unavailable = polar ? 'Polar stereographic imagery is unsupported. Choose an equatorial product.'
    : nativeScalar ? 'This product is elevation or another scalar grid. Choose a display-ready image or hillshade.'
      : vector ? 'This product advertises vector features. Choose a raster imagery product.'
        : !grid ? 'This body’s Trek grid and fixed-frame alignment have not been established for display.'
          : grid.metadataCrs && crs !== grid.metadataCrs ? 'Trek has not identified a body-specific coordinate system for this raster.'
            : date && !path ? missingService : null;
  return {
    id, title, description: text(doc.description), attribution, resolutionMeters,
    thumbnailUrl: thumbnailUrl(doc.thumbnailURLDir, body, path),
    bounds: polar || !grid ? null : imageryBoundsInBody(coverage(doc.trekBbox) ?? coverage(doc.bbox), grid.centralMeridian),
    unavailable, requiresInspection: !unavailable,
    ...(shaded && { illumination: 'baked' }),
    details: {
      category, mission, instrument, latitudeConvention: angularGrids[body]?.latitude,
      productType: shaded ? 'Rendered visualization' : categories.join(' · '),
      projection: crs,
      index: date ? `NASA Trek inventory from ${date}` : 'Live NASA Trek metadata',
    },
  };
}

async function solr(url: URL, signal: AbortSignal, start: number, rows: number) {
  const payload = record(await publicJson(url, signal));
  const response = record(payload.response);
  if (record(payload.responseHeader).status !== 0 || !Array.isArray(response.docs)
    || response.docs.length > rows || response.start !== start || typeof response.numFound !== 'number'
    || !Number.isSafeInteger(response.numFound) || response.numFound < 0
    || (response.docs.length && response.numFound < start + response.docs.length)
    || (!response.docs.length && response.numFound > start)) throw new Error('Unexpected Trek search response');
  return { total: response.numFound, docs: response.docs.map(record) };
}

function searchUrl(body: string, params: Record<string, string>, start: number, rows: number) {
  const url = new URL(`/${body}/TrekServices/ws/index/eq/searchItems`, ROOT);
  url.search = new URLSearchParams({ ...params, start: String(start), rows: String(rows) }).toString();
  return url;
}

type TrekSnapshot = { date: string; source: string; products: Record<string, unknown>[] };
const snapshots = import.meta.glob<TrekSnapshot>('./trek-index/*.json', { import: 'default' });

async function snapshot(body: string) {
  const load = snapshots[`./trek-index/${body}.json`];
  if (!load) return { date: undefined, source: undefined, docs: [] };
  const { date, source, products } = await load();
  return { date, source, docs: products };
}

export const trekSupportsBody = (body: string) => LIVE.has(body.toLowerCase()) || SNAPSHOT_BODIES.has(body.toLowerCase());

export function createTrekImageryProvider(): ImageryProvider<AbortSignal> {
  const generations = new Map<string, number>();
  const refreshedServices = new Map<string, number>();
  const liveProducts = new Map<string, { expires: number; doc: Record<string, unknown>; service?: string; layer: string }>();
  return {
    id: 'nasa-trek',
    label: 'NASA Solar System Treks',
    supportsBody: trekSupportsBody,
    async search({ body, query, limit, offset, refresh, signal }, { frame }) {
      const key = body.toLowerCase();
      const describeForFrame = (doc: Record<string, unknown>, path?: string, date?: string) => {
        const product = describe(doc, key, path, date);
        if (!product.unavailable && (!frame || !angularGrids[key]?.frame.test(frame))) {
          product.unavailable = 'This surface’s fixed frame has no audited Trek display registration.';
          product.requiresInspection = false;
        }
        return product;
      };
      if (refresh) generations.set(key, (generations.get(key) ?? 0) + 1);
      if (LIVE.has(key)) {
        if (refresh) for (const id of liveProducts.keys()) if (id.startsWith(key + '/')) liveProducts.delete(id);
        // Trek's key is a phrase/prefix expression. Keep the request in the
        // plain-text form supported by the portal, including instrument names.
        const term = query.replace(/[^\p{L}\p{N} ._,/-]/gu, ' ').replace(/\s+/g, ' ').trim();
        if (query && !/[\p{L}\p{N}]/u.test(term)) return [];
        const params = { facetKeys: 'itemType', facetValues: 'product', ...(term && { key: term }) };
        const { docs, total } = await solr(searchUrl(key, params, offset, limit), signal, offset, limit);
        const ids = new Set<string>();
        const products = docs.map(doc => {
          const id = text(doc.item_UUID);
          if (doc.itemType !== 'product' || !uuid.test(id) || ids.has(id)) throw new Error('Trek returned invalid or duplicate product IDs');
          ids.add(id);
          return describeForFrame(doc, pathFromUrl(doc.thumbnailURLDir, key, true));
        });
        return { products, total, more: offset + docs.length < total };
      }
      const { date, source, docs } = await snapshot(key);
      signal.throwIfAborted();
      const terms = query.split(/\s+/).filter(Boolean);
      const matches = docs.filter(doc => {
        const keywords = [doc.title, doc.productLabel, doc.description, doc.productType, doc.productCat1, doc.productCat2,
          doc.mission, doc.instrument].map(text).join(' ').toLowerCase();
        return terms.every(term => keywords.includes(term));
      });
      return {
        products: matches.slice(offset, offset + limit).map(doc => describeForFrame(doc, servicePath(text(doc.tilePath), key), date)),
        total: matches.length, more: offset + limit < matches.length, catalog: date ? { date, indexedProducts: docs.length, source } : undefined,
      };
    },
    async resolve({ body, product, choice, signal }, context) {
      const key = body.toLowerCase();
      const live = LIVE.has(key);
      const generation = generations.get(key) ?? 0;
      let doc: Record<string, unknown> | undefined;
      let date: string | undefined;
      let service: string | undefined;
      let layer: string | undefined;
      const cacheKey = `${key}/${product}`;
      const cached = liveProducts.get(cacheKey);
      if (cached && Date.now() < cached.expires) {
        ({ doc, service, layer } = cached);
      } else if (live) {
        if (!uuid.test(product)) throw new Error('Choose a Trek product from the search results');
        const { docs } = await solr(searchUrl(key, { facetKeys: 'item_UUID', facetValues: product }, 0, 2), signal, 0, 2);
        doc = docs.find(row => row.item_UUID === product && row.itemType === 'product');
      } else {
        const index = await snapshot(key);
        date = index.date;
        doc = index.docs.find(row => row.item_UUID === product);
        service = servicePath(text(doc?.tilePath), key);
        layer = text(doc?.layerId);
      }
      if (!doc) throw new Error('This Trek product is no longer listed for the selected body. Refresh the source and search again.');
      const metadata = describe(doc, key, service ?? pathFromUrl(doc.thumbnailURLDir, key, true), date);
      if (metadata.unavailable) throw new ImageryCompatibilityError(metadata.unavailable);
      if (live && !service) {
        const url = new URL(`/${key}/TrekServices/ws/index/getLayerServices`, ROOT);
        url.searchParams.set('uuid', product);
        const { docs } = await solr(url, signal, 0, 32);
        const raster = docs.find(row => row.item_UUID === product && row.protocol === 'WMTS'
          && row.wmts_mode === 'rest' && pathFromUrl(row.endPoint, key)?.includes('/EQ/'));
        service = pathFromUrl(raster?.endPoint, key);
        layer = text(raster?.layerId);
        if (service && layer) {
          signal.throwIfAborted();
          if ((generations.get(key) ?? 0) === generation) liveProducts.set(cacheKey, { doc, service, layer, expires: Date.now() + 10 * 60_000 });
          if (liveProducts.size > 24) liveProducts.delete(liveProducts.keys().next().value!);
        }
      }
      if (!service || !layer) throw new ImageryCompatibilityError('This Trek product has no equatorial REST raster WMTS service. Try another product.');
      const grid = angularGrids[key];
      const frame = context.frame;
      if (!frame || !grid.frame.test(frame)) throw new ImageryCompatibilityError('This surface’s fixed frame has no audited Trek display registration.');
      const url = ROOT + service + '/1.0.0/WMTSCapabilities.xml';
      const refresh = generation > (refreshedServices.get(url) ?? 0);
      const advertised = await context.discoverWmts({ kind: 'wmts', url }, { query: layer, refresh });
      if (refresh && generations.get(key) === generation) {
        refreshedServices.set(url, generation);
        if (refreshedServices.size > 128) refreshedServices.delete(refreshedServices.keys().next().value!);
      }
      const matrix = advertised.products.find(row => row.id === layer)?.wmtsGrids
        ?.find(row => (row.crs === grid.crs || row.crs === grid.alternateCrs) && row.matrixSet === 'default028mm');
      if (matrix?.unavailable) throw new ImageryCompatibilityError(matrix.unavailable);
      const angular = matrix?.fullWorldAngularGrid;
      if (!matrix || !angular || angular.axisOrder !== 'east-north'
        || Math.abs(angular.scaleReferenceRadiusMeters - 6371000) > 50) {
        throw new ImageryCompatibilityError('The Trek raster does not match its audited full-world angular WMTS grid.');
      }
      const registration: PlanetaryWmtsRegistration = {
        body, frame, crs: matrix.crs, matrixSet: matrix.matrixSet, radiusMeters: grid.radius,
        ...(grid.centralMeridian && { centralMeridian: grid.centralMeridian }),
        scaleReferenceRadiusMeters: angular.scaleReferenceRadiusMeters,
        projection: 'geographic', units: 'degrees', axisOrder: angular.axisOrder,
        longitudeConvention: 'east-positive-180', latitudeConvention: grid.latitude,
      };
      const page = await context.discoverWmts({ kind: 'wmts', url, registration }, { query: layer });
      const resolved = page.products.find(row => row.id === layer);
      const choices = resolved?.choices ?? [];
      const selected = choice ? choices.find(c => c.matrixSet === choice.matrixSet && c.format === choice.format) : choices[0];
      if (!selected) throw new ImageryCompatibilityError(resolved?.unavailable ?? 'The Trek raster has no compatible image format on its audited grid.');
      const sourceBounds = resolved?.bounds ?? coverage(doc.trekBbox) ?? coverage(doc.bbox);
      return {
        source: { kind: 'wmts', url, layer, matrixSet: selected.matrixSet, format: selected.format, registration,
          ...(sourceBounds && { bounds: sourceBounds }) },
        metadata: { ...metadata, bounds: imageryBoundsInBody(sourceBounds, grid.centralMeridian), choices, dimensions: resolved!.dimensions, time: resolved!.time,
          assumedFrame: frame, details: { ...metadata.details, projection: `${selected.crs} · geographic degrees · east-positive`,
            registration: `${frame} (assumed; exact source realization unspecified)` } },
      };
    },
  };
}
