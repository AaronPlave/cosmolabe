import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageryProduct, ImageryProviderContext } from '@cosmolabe/control';
import { createTrekImageryProvider } from './trek';
import { createCtxImageryProvider, createGibsImageryProvider, GIBS_NIGHT_EMISSION } from './independent';

const signal = new AbortController().signal;
const uuid = 'a109393f-17a9-4a19-9bd2-af01255ad04e';
const title = 'Orbiter Reflectance Mosaic';
const path = 'https://trek.nasa.gov/tiles/Moon/EQ/Orbiter_mosaic';
const doc = { item_UUID: uuid, itemType: 'product', title, productCat1: 'Imagery', productCat2: 'Mosaic',
  trekBbox: '-28,-10,10,20', thumbnailURLDir: path + '/thumbnail/Orbiter_mosaic-120.png' };
const choice = { matrixSet: 'default028mm', format: 'image/png', crs: 'urn:ogc:def:crs:EPSG::104903',
  levels: 9, finestGridMeters: 1 };
const product: ImageryProduct = {
  id: 'Orbiter_mosaic', title, choices: [choice], license: null, attribution: null, description: null,
  wmtsGrids: [{ matrixSet: choice.matrixSet, crs: choice.crs, formats: [choice.format], unavailable: null,
    fullWorldAngularGrid: { axisOrder: 'east-north', scaleReferenceRadiusMeters: 6371000 } }],
  bounds: [-28, -10, 10, 20], resolutionMeters: null, time: null, dimensions: [], unavailable: null,
};
const solr = (start: number, total: number, docs: unknown[]) =>
  Response.json({ responseHeader: { status: 0 }, response: { numFound: total, start, docs } });

afterEach(() => vi.unstubAllGlobals());

describe('Trek imagery provider', () => {
  it('paginates live products and resolves a single service with the shared WMTS parser', async () => {
    const fetch = vi.fn((url: URL) => {
      if (url.pathname.endsWith('getLayerServices')) return Promise.resolve(solr(0, 1, [{
        item_UUID: uuid, protocol: 'WMTS', wmts_mode: 'rest', endPoint: path, layerId: product.id,
      }]));
      const exact = url.searchParams.get('facetKeys') === 'item_UUID';
      return Promise.resolve(exact ? solr(0, 1, [doc]) : solr(Number(url.searchParams.get('start')), 10, [doc]));
    });
    vi.stubGlobal('fetch', fetch);
    const discoverWmts = vi.fn<ImageryProviderContext['discoverWmts']>().mockResolvedValue({ products: [product], more: false, nextOffset: null, total: 1 });
    const context = { discoverWmts, frame: 'MOON_ME_DE421' };
    const provider = createTrekImageryProvider();
    const request = { body: 'Moon', query: 'orbiter', limit: 2, offset: 3, refresh: false, signal };
    expect(await provider.search(request, context)).toMatchObject({
      total: 10, more: true, products: [{ id: uuid, title, requiresInspection: true, thumbnailUrl: doc.thumbnailURLDir }],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0].searchParams.get('key')).toBe('orbiter');
    expect(fetch.mock.calls[0][0].searchParams.get('rows')).toBe('2');
    expect(discoverWmts).not.toHaveBeenCalled();

    const selected = { body: 'Moon', product: uuid, signal };
    expect(await provider.resolve(selected, context)).toMatchObject({
      source: { layer: product.id, kind: 'wmts' },
      metadata: { id: uuid, assumedFrame: context.frame, bounds: product.bounds },
    });
    expect(discoverWmts).toHaveBeenCalledWith({
      kind: 'wmts', url: path + '/1.0.0/WMTSCapabilities.xml',
      registration: { body: 'Moon', frame: context.frame, crs: choice.crs, matrixSet: choice.matrixSet,
        radiusMeters: 1737400, scaleReferenceRadiusMeters: 6371000, projection: 'geographic', units: 'degrees',
        axisOrder: 'east-north', longitudeConvention: 'east-positive-180', latitudeConvention: 'planetocentric' },
    }, { query: product.id });
    expect(fetch).toHaveBeenCalledTimes(3);
    await provider.resolve(selected, context);
    expect(fetch).toHaveBeenCalledTimes(3);
    await provider.search({ ...request, refresh: true }, context);
    await provider.resolve(selected, context);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('refreshes each inspected WMTS once per generation, including concurrent products', async () => {
    const provider = createTrekImageryProvider();
    const productsByTitle = new Map([
      ['MRO CTX, 22n048w Mosaic', 'b21_017819_2025_xn_22n048w'],
      ['MRO CTX, Arcadia Mosaic', 'Arcadia_CTX_BlockAdj_dd'],
    ]);
    const crs = 'urn:ogc:def:crs:EPSG::104905';
    const discoverWmts = vi.fn<ImageryProviderContext['discoverWmts']>(async (_source, options) => ({
      products: [{ ...product, id: options!.query!, choices: [{ ...choice, crs }],
        wmtsGrids: [{ ...product.wmtsGrids![0], crs }] }],
      more: false, nextOffset: null, total: 1,
    }));
    const context = { discoverWmts, frame: 'IAU_MARS' };
    const request = { body: 'Mars', query: 'mro ctx', offset: 0, limit: 40, refresh: false, signal };
    const result = await provider.search(request, context);
    const ids = ('products' in result ? result.products : result).filter(row => productsByTitle.has(row.title)).map(row => row.id);
    expect(ids).toHaveLength(2);
    const resolve = () => Promise.all(ids.map(product => provider.resolve({ body: 'Mars', product, signal }, context)));
    await resolve();
    await provider.search({ ...request, refresh: true }, context);
    await resolve();
    await resolve();
    expect(discoverWmts.mock.calls.filter(([, options]) => options?.refresh).map(([source]) => source.url).sort())
      .toEqual([...productsByTitle.values()].map(path => `https://trek.nasa.gov/tiles/Mars/EQ/${path}/1.0.0/WMTSCapabilities.xml`).sort());
  });

  it('inspects multiple Europa rasters against the shared grid and rejects one with different axes', async () => {
    const provider = createTrekImageryProvider();
    const crs = 'urn:ogc:def:crs:EPSG::104915';
    const context = {
      frame: 'IAU_EUROPA',
      discoverWmts: vi.fn<ImageryProviderContext['discoverWmts']>(async (_source, options) => ({
        products: [{ ...product, id: options!.query!, choices: [{ ...choice, crs }],
          wmtsGrids: [{ ...product.wmtsGrids![0], crs }] }],
        more: false, nextOffset: null, total: 1,
      })),
    };
    const page = await provider.search({ body: 'Europa', query: '', offset: 0, limit: 4, refresh: false, signal }, context);
    const products = 'products' in page ? page.products : page;
    const rasters = products.filter(row => row.requiresInspection && !row.unavailable);
    expect(rasters.length).toBeGreaterThanOrEqual(2);
    const resolve = (id: string) => provider.resolve({ body: 'Europa', product: id, signal }, context);
    for (const raster of rasters.slice(0, 2)) {
      expect(await resolve(raster.id)).toMatchObject({
        source: { kind: 'wmts', registration: { crs, latitudeConvention: 'planetocentric' } },
        metadata: { assumedFrame: 'IAU_EUROPA' },
      });
    }
    const badGrid = { ...product.wmtsGrids![0], crs,
      fullWorldAngularGrid: { axisOrder: 'north-east' as const, scaleReferenceRadiusMeters: 6371000 } };
    context.discoverWmts.mockImplementationOnce(async (_source, options) => ({
      products: [{ ...product, id: options!.query!, wmtsGrids: [badGrid] }],
      more: false, nextOffset: null, total: 1,
    }));
    await expect(resolve(rasters[0].id)).rejects.toThrow(/full-world angular WMTS grid/);
  });

  it.each([
    ['Callisto', 'IAU_CALLISTO', '5513', 'GLL_SSI_Imagery_154mpp_5513r', 'urn:ogc:def:crs:IAU2000::50400', undefined],
    ['Mars', 'IAU_MARS', 'global geology', 'SIM3292_Global_Geology', 'urn:ogc:def:crs:EPSG::104905', undefined],
    ['Titan', 'IAU_TITAN', 'p19658', 'Titan_ISS_P19658_Mosaic_Global_4km', 'urn:ogc:def:crs:EPSG::104943', 180],
  ] as const)('resolves %s from indexed service metadata', async (body, frame, query, layer, crs, centralMeridian) => {
    const provider = createTrekImageryProvider();
    const context = { frame, discoverWmts: vi.fn<ImageryProviderContext['discoverWmts']>().mockResolvedValue({
      products: [{ ...product, id: layer, choices: [{ ...choice, crs }],
        wmtsGrids: [{ ...product.wmtsGrids![0], crs }] }],
      more: false, nextOffset: null, total: 1,
    }) };
    const page = await provider.search({ body, query, offset: 0, limit: 8, refresh: false, signal }, context);
    const matching = ('products' in page ? page.products : page).find(item => item.requiresInspection);
    expect(matching).toBeDefined();
    const outcome = await provider.resolve({ body, product: matching!.id, signal }, context);
    expect(outcome.source).toMatchObject({ layer, registration: { crs, frame } });
    expect(outcome.source.kind === 'wmts' && outcome.source.registration?.centralMeridian).toBe(centralMeridian);
  });

  it('keeps the indexed Titan coverage in body coordinates and the requested raster in source coordinates', async () => {
    const provider = createTrekImageryProvider();
    const crs = 'urn:ogc:def:crs:IAU2000::60600';
    const expected = [[-180, -90, 180, 89.9999889], [-180, -65.0034525, 180, 45.0077818]];
    const context = { frame: 'IAU_TITAN', discoverWmts: vi.fn<ImageryProviderContext['discoverWmts']>(async (_source, options) => ({
      products: [{ ...product, id: options!.query!, choices: [{ ...choice, crs }], bounds: null,
        wmtsGrids: [{ ...product.wmtsGrids![0], crs }] }], more: false, nextOffset: null, total: 1,
    })) };
    const request = { body: 'Titan', offset: 0, limit: 8, refresh: false, signal };
    const vims = await provider.search({ ...request, query: '32ppd' }, context);
    const iss = await provider.search({ ...request, query: 'controlled iss global mosaic' }, context);
    const mosaics = (result: typeof vims) => 'products' in result ? result.products : result;
    expect(mosaics(vims).map(item => item.bounds)).toEqual(Array(3).fill(expected[0]));
    expect(mosaics(iss).map(item => item.bounds)).toEqual([expected[1]]);
    expect(await provider.resolve({ ...request, product: mosaics(iss)[0].id }, context)).toMatchObject({
      source: { bounds: [-180, -65.0034525, 179.9910756, 45.0077818] }, metadata: { bounds: expected[1] },
    });
  });

  it('rejects a changed live schema and reports the dated Mars index without fetching endpoints', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ unexpected: true }));
    vi.stubGlobal('fetch', fetch);
    const context = { discoverWmts: vi.fn() };
    const provider = createTrekImageryProvider();
    const request = { query: 'alluvial fans', limit: 4, offset: 0, refresh: false, signal };
    await expect(provider.search({ ...request, body: 'Moon' }, context)).rejects.toThrow(/schema/);
    expect(await provider.search({ ...request, body: 'Mars' }, context)).toMatchObject({
      catalog: { date: expect.any(String), indexedProducts: expect.any(Number) },
      products: [{ title: 'Alluvial Fans', unavailable: expect.stringContaining('vector'),
        details: { index: expect.stringContaining('NASA Trek inventory') } }],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(context.discoverWmts).not.toHaveBeenCalled();
  });
});

describe('independent imagery providers', () => {
  it('uses generic WMTS discovery for GIBS and preserves temporal selections', async () => {
    const gibsLayer = { ...product, time: { start: '2024-01-01', end: '2024-12-31', defaultDate: null } };
    const discoverWmts = vi.fn<ImageryProviderContext['discoverWmts']>()
      .mockResolvedValue({ products: [gibsLayer], more: true, nextOffset: 2, total: 400 });
    const provider = createGibsImageryProvider();
    const context = { discoverWmts };
    expect(await provider.search({ body: 'Earth', query: 'orbiter', limit: 41, offset: 40, refresh: true, signal }, context)).toMatchObject({
      products: [{ thumbnailUrl: expect.stringContaining('TIME=2024-12-31') }],
    });
    expect(discoverWmts).toHaveBeenCalledWith({ kind: 'wmts', url: expect.stringContaining('gibs.earthdata.nasa.gov') },
      { query: 'orbiter', offset: 40, limit: 40, refresh: true });
    const time = { policy: 'fixed' as const, date: '2024-06-01' };
    expect(await provider.resolve({ body: 'Earth', product: gibsLayer.id, time, signal }, context)).toMatchObject({
      source: { layer: gibsLayer.id, time },
    });
  });

  it('classifies only the lights-only GIBS product as emitted light', async () => {
    const lights = { ...product, id: 'VIIRS_Night_Lights', title: 'Night Lights (VIIRS, Suomi NPP)',
      time: { start: '2012-01-01', end: '2016-01-01', defaultDate: '2016-01-01' } };
    // Black Marble and Earth at Night draw the lights over background geography, so they stay ordinary imagery.
    const ordinary = ['VIIRS_Black_Marble', 'VIIRS_CityLights_2012', 'VIIRS_SNPP_DayNightBand_ENCC',
      'MODIS_Terra_Land_Surface_Temp_Night', 'BlueMarble_ShadedRelief'].map(id => ({ ...product, id }));
    const discoverWmts = vi.fn<ImageryProviderContext['discoverWmts']>()
      .mockResolvedValue({ products: [lights, ...ordinary], more: false, nextOffset: null, total: 6 });
    const provider = createGibsImageryProvider();
    const found = await provider.search({ body: 'Earth', query: 'night', limit: 40, offset: 0, refresh: false, signal }, { discoverWmts });
    const products = 'products' in found ? found.products : found;
    expect(products.map(p => [p.id, p.illumination])).toEqual([
      ['VIIRS_Night_Lights', 'night'], ...ordinary.map(p => [p.id, undefined]),
    ]);
    // Date handling is unchanged: an undated request still asks for the newest composite.
    const { source, metadata } = await provider.resolve({ body: 'Earth', product: lights.id, signal }, { discoverWmts });
    expect(metadata.illumination).toBe('night');
    expect(source).toMatchObject({ kind: 'wmts', layer: lights.id, time: { policy: 'latest' } });
    expect([...GIBS_NIGHT_EMISSION]).toEqual(['VIIRS_Night_Lights']);
    // GIBS titles it "Night Lights"; a search for city lights finds it too.
    await provider.search({ body: 'Earth', query: 'city lights', limit: 40, offset: 0, refresh: false, signal }, { discoverWmts });
    expect(discoverWmts).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ query: 'night lights' }));
  });

  it('rejects a changed CTX matrix instead of emitting an XYZ template for it', async () => {
    const tileInfo = {
      cols: 512, rows: 512, format: 'PNG', spatialReference: { wkid: 104971 },
      origin: { x: -180, y: 90 },
      lods: [0.3515625, 0.17578125, 0.087890625, 0.043945312].map((resolution, level) => ({ level, resolution })),
    };
    const fullExtent = { xmin: -180, xmax: 180, ymin: -90, ymax: 90 };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ tileInfo, fullExtent }))
      .mockResolvedValueOnce(Response.json({ tileInfo: { ...tileInfo, origin: { x: 0, y: 90 } }, fullExtent }));
    vi.stubGlobal('fetch', fetch);
    const provider = createCtxImageryProvider();
    const context = { discoverWmts: vi.fn(), frame: 'IAU_MARS' };
    const request = { body: 'Mars', product: 'ctx', signal };
    expect(await provider.resolve(request, context)).toMatchObject({
      source: { kind: 'xyz', tileSize: 512, template: expect.stringMatching(/\/tile\/\{z\}\/\{y\}\/\{x\}$/) },
    });
    await expect(provider.resolve(request, context)).rejects.toThrow(/geographic tile grid/);
  });
});
