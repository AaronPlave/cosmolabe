import { ImageryCompatibilityError, type ImageryBounds, type ImageryProduct, type ImageryProvider } from '@cosmolabe/control';
import { publicJson, record } from './public-json';

const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/1.0.0/WMTSCapabilities.xml';
const CTX = 'https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX/MapServer';
const CTX_TITLE = 'Murray Lab Global CTX Mosaic';
const CTX_CREDIT = 'NASA/JPL/MSSS/Caltech Murray Lab/Esri';
const CTX_COVERAGE: ImageryBounds = [-180, -88, 180, 88];

/**
 * GIBS products whose pixels are light the surface emits (city lights, fires,
 * gas flares) and nothing else, so they can be added as night-side emission.
 * Listed by exact identifier, checked against the EPSG:4326 capabilities on
 * 2026-12-11: `VIIRS_Night_Lights`, the VIIRS Day/Night Band lights of 2012
 * and 2016 on transparency (500m grid, PNG). `VIIRS_Black_Marble` and
 * `VIIRS_CityLights_2012` composite the same lights over background geography
 * (land, snow, ocean), which added as light would tint the whole night side,
 * so they stay ordinary imagery. Other products named for the night (thermal,
 * soil moisture, raw Day/Night Band swaths with moonlight and clouds) are not
 * emission maps either and keep the default.
 */
export const GIBS_NIGHT_EMISSION = new Set(['VIIRS_Night_Lights']);
/** GIBS titles the lights-only product "Night Lights": find it by its common name too. */
const GIBS_QUERY_ALIASES: Record<string, string> = { 'city lights': 'night lights' };

function gibsProduct(product: ImageryProduct) {
  const time = product.time?.defaultDate ?? product.time?.end;
  const bounds = product.bounds ?? [-180, -90, 180, 90];
  const url = new URL('https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi');
  url.search = new URLSearchParams({
    SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetMap', LAYERS: product.id,
    STYLES: '', SRS: 'EPSG:4326', BBOX: bounds.join(','), WIDTH: '160', HEIGHT: '80',
    FORMAT: 'image/png', TRANSPARENT: 'TRUE', ...(time && { TIME: time }),
  }).toString();
  return { ...product, attribution: 'NASA Global Imagery Browse Services (GIBS)',
    ...(product.choices.length && { thumbnailUrl: url.href }),
    ...(GIBS_NIGHT_EMISSION.has(product.id) && { illumination: 'night' as const }) };
}

export function createGibsImageryProvider(): ImageryProvider<AbortSignal> {
  const source = { kind: 'wmts', url: GIBS } as const;
  return {
    id: 'nasa-gibs',
    label: 'NASA GIBS (Earth)',
    supportsBody: body => body.toLowerCase() === 'earth',
    async search({ body, query, offset, limit, refresh }, { discoverWmts }) {
      if (body.toLowerCase() !== 'earth') return [];
      const page = await discoverWmts(source, { query: GIBS_QUERY_ALIASES[query] ?? query, offset, limit: Math.min(40, limit), refresh });
      return { ...page, total: page.total ?? undefined, products: page.products.map(gibsProduct) };
    },
    async resolve({ body, product, choice, time }, { discoverWmts }) {
      if (body.toLowerCase() !== 'earth') throw new Error('NASA GIBS products use an Earth coordinate grid');
      const { products } = await discoverWmts(source, { query: product, limit: 40 });
      const found = products.find(p => p.id === product);
      const selected = choice
        ? found?.choices.find(c => c.matrixSet === choice.matrixSet && c.format === choice.format)
        : found?.choices[0];
      if (!selected) throw new Error(found?.unavailable ?? 'Choose a compatible GIBS raster and matrix set');
      return { source: { ...source, layer: product, matrixSet: selected.matrixSet, format: selected.format,
        time: time ?? (found?.time ? { policy: 'latest' } : undefined) },
      metadata: gibsProduct(found!) };
    },
  };
}

export function createCtxImageryProvider(): ImageryProvider<AbortSignal> {
  const metadata = { id: 'ctx', title: CTX_TITLE, attribution: CTX_CREDIT, resolutionMeters: 5, requiresInspection: true,
    description: 'Caltech Murray Lab’s global mosaic of Mars Reconnaissance Orbiter Context Camera images. The producer reports coverage between 88°S and 88°N with gaps.',
    bounds: CTX_COVERAGE,
    thumbnailUrl: CTX + '/tile/0/0/0',
    details: { category: 'optical' as const, instrument: 'CTX', mission: 'Mars Reconnaissance Orbiter', latitudeConvention: 'planetocentric' as const, productType: 'Orbital imagery mosaic', projection: 'Mars 2000 geographic' } };
  return {
    id: 'murray-lab-ctx',
    label: 'Murray Lab CTX (Mars)',
    supportsBody: body => body.toLowerCase() === 'mars',
    async search({ body, query, offset }, { frame }) {
      return body.toLowerCase() === 'mars' && !offset
        && (CTX_TITLE + ' Mars Context Camera Esri').toLowerCase().includes(query) ? [frame?.toUpperCase() === 'IAU_MARS' ? metadata : {
          ...metadata, requiresInspection: false, unavailable: 'This surface’s fixed frame has no audited CTX display registration.',
        }] : [];
    },
    async resolve({ body, product, signal }, { frame }) {
      if (body.toLowerCase() !== 'mars' || product !== metadata.id) throw new Error('Choose the Murray Lab CTX product for Mars');
      if (frame?.toUpperCase() !== 'IAU_MARS') throw new ImageryCompatibilityError('This surface’s fixed frame has no audited CTX display registration');
      const url = new URL(CTX);
      url.searchParams.set('f', 'json');
      const document = record(await publicJson(url, signal));
      const info = record(document.tileInfo);
      const crs = record(info.spatialReference);
      const origin = record(info.origin);
      const extent = record(document.fullExtent);
      const lods = Array.isArray(info.lods) ? info.lods.map(record) : [];
      // ArcGIS rounds some advertised resolutions at the last decimal place.
      if (crs.wkid !== 104971 || info.rows !== 512 || info.cols !== 512 || info.format !== 'PNG'
        || origin.x !== -180 || origin.y !== 90 || extent.xmin !== -180 || extent.ymin !== -90
        || extent.xmax !== 180 || extent.ymax !== 90 || !lods.length || lods.length > 23
        || lods.some((lod, level) => lod.level !== level || typeof lod.resolution !== 'number'
          || Math.abs(lod.resolution / (180 / (512 * 2 ** level)) - 1) > 2e-8)) {
        throw new ImageryCompatibilityError('The CTX service no longer advertises the expected Mars geographic tile grid');
      }
      return {
        source: { kind: 'xyz', template: CTX + '/tile/{z}/{y}/{x}', body, projection: 'geographic',
          latitudeConvention: 'planetocentric', levels: lods.length, tileSize: 512, bounds: CTX_COVERAGE },
        metadata: { ...metadata, assumedFrame: frame,
          details: { ...metadata.details, registration: `${frame} (assumed); Mars 2000 sphere, east-positive longitude.` } },
      };
    },
  };
}
