import { afterEach, describe, expect, it, vi } from 'vitest';
import { cameraDirectionToPixel, mat3Vec, pixelToCameraDirection, quatToMat3, resolveObservationImageProjection } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import { materializeArchiveObservation } from '../observation-archives';
import { setSceneAcquisitionGeometry, type SceneAcquisitionGeometry } from '../observation-geometry';
import { cassiniIssProvider, reaimRefinedPointing } from './cassini-iss';

vi.mock('../loader', () => ({ getSpice: () => null }));

const record: ArchiveObservation = {
  id: 'co-iss-n1568126188', archive: 'OPUS', target: 'Iapetus', instrument: 'Cassini ISS', detector: 'Narrow Angle',
  startTime: '2007-09-10T14:00:00Z', stopTime: '2007-09-10T14:00:02Z', timeSystem: 'UTC',
};
const calibratedUrl = 'https://example.com/ISS.IMG';

function setup(intersects: boolean, detector = 'Narrow Angle', mode = 'FULL', filter = 'CL2', productId = record.id) {
  const replace = vi.fn<UniverseRenderer['replaceObservationSource']>();
  const getObservation = vi.fn<UniverseRenderer['getObservation']>();
  replace.mockImplementation((_, observations) => {
    const [observation] = observations;
    getObservation.mockReturnValue(observation!);
    return [observation!.name];
  });
  const renderer = {
    getSensorNames: () => ['ISS NAC', 'ISS WAC'],
    timeController: { minEt: 0, maxEt: Infinity },
    getBodyMesh: (name: string) => name === 'Iapetus' || name === 'Enceladus' ? {
      bodyFixedFrame: `IAU_${name.toUpperCase()}`, body: { name, radii: [735, 735, 735] },
    } : undefined,
    getContext: () => ({ universe: { spiceInstance: { str2et: (time: string) => Date.parse(time)/1000 } } }),
    replaceObservationSource: replace,
    getObservation,
  } as unknown as UniverseRenderer;
  const geometry: SceneAcquisitionGeometry = {
    indexedAt: () => true,
    liveReady: () => false,
    queryGeometry: async ({ request }) => ({
      footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects },
      pose: { status: 'resolved', pose: {
        target: request.target, frame: request.frame, positionKm: [0, 0, -450000], cameraToTarget: [1, 0, 0, 0],
        acquisitionEt: request.et, targetEpochEt: request.et - 450000 / 299792.458, source: 'spice', correction: 'LT+S',
      } },
    }),
    prepareReplay: async () => {},
  };
  setSceneAcquisitionGeometry(renderer, geometry);
  const size = mode === 'SUM2' ? 512 : 1024;
  const instrument = detector === 'Wide Angle' ? 'ISSWA' : 'ISSNA';
  const bytes = new Uint8Array(4096 + size * size * 4);
  bytes.set(new TextEncoder().encode(
    `LBLSIZE=4096 FORMAT='REAL' ORG='BSQ' NB=1 NS=${size} NL=${size} NBB=0 NLB=0 RECSIZE=${size * 4} REALFMT='RIEEE' ` +
    `INSTRUMENT_ID='${instrument}' INSTRUMENT_MODE_ID='${mode}' SHUTTER_STATE_ID='ENABLED' FILTER_NAME=('CL1','${filter}') ` +
    "START_TIME='2007-09-10T14:00:00Z' EXPOSURE_DURATION=1000 IMAGE_MID_TIME='2007-09-10T14:00:00.500Z'",
  ));
  new DataView(bytes.buffer).setFloat32(4096, 1, true);
  const fetchProduct = vi.fn(async (input: string, options?: RequestInit) => {
    if (input.includes('/files/')) return Response.json({ data: { [productId]: { coiss_calib: [calibratedUrl] } } });
    if (input === calibratedUrl) return new Response(options?.headers ? bytes.slice(0, 4096) : bytes);
    return Response.json({ data: [] });
  });
  vi.stubGlobal('fetch', fetchProduct);
  return { renderer, provider: cassiniIssProvider(renderer)!, replace, fetchProduct, geometry };
}

describe('Cassini archive projection eligibility', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([true, false])('materializes an image without a polygon only when an intercept exists (%s)', async intersects => {
    const { provider, renderer, replace, fetchProduct } = setup(intersects);
    const signal = new AbortController().signal;
    const details = await provider.inspect(record, signal);
    expect(details.availability?.surface).toBe(intersects ? 'image' : 'none');
    const name = await materializeArchiveObservation(renderer, provider, record, details, signal);
    const observation = renderer.getObservation(name)!;
    expect(observation.coverage.kind).toBe('unavailable');
    const loader = replace.mock.calls[0]?.[2]?.get(name)?.get(record.id);
    expect(fetchProduct.mock.calls.filter(([url]) => url === calibratedUrl)).toHaveLength(1);
    if (intersects) {
      expect(observation.groups[0]?.image?.productId).toBe(record.id);
      const projection = resolveObservationImageProjection({ observation, recordId: record.id, frame: 'IAU_IAPETUS' }, {});
      expect(projection.pose.positionKm).toEqual([0, 0, -450000]);
      expect(loader?.kind).toBe('loader');
      if (loader?.kind === 'loader') await expect(loader.load(signal)).resolves.toMatchObject({ width: 1024, height: 1024 });
    } else {
      expect(observation.groups[0]?.image).toBeUndefined();
      expect(loader).toBeUndefined();
      expect(details.availability?.projectionReason).toContain('no surface intercept');
    }
  });

  it.each([
    ['Wide Angle', 'FULL', 'CL2', 1024, 0.030686185145638, 0.99905791427845], // W1568127025
    ['Wide Angle', 'SUM2', 'VIO', 512, 0.030607275049036, 0.99906275550045], // W1568126041
    ['Narrow Angle', 'SUM2', 'UV3', 512, 0.0030630833275908, 0.99999061747651], // N1646247248
  ] as const)('uses calibrated %s %s %s detector rays and reads native pixels', async (detector, mode, filter, size, corner, z) => {
    const { provider } = setup(true, detector, mode, filter);
    const exposure = { ...record, detector };
    const signal = new AbortController().signal;
    const inspected = await provider.inspect(exposure, signal);
    expect(inspected.availability).toMatchObject({ replay: 'on-demand', surface: 'image' });
    const { observation, image } = await provider.load!(exposure, inspected, signal);
    const projection = resolveObservationImageProjection({ observation, recordId: record.id, frame: 'IAU_IAPETUS' }, {});
    expect(projection.pose.acquisitionEt).toBe(Date.parse(record.startTime) / 1000 + 0.5);
    expect(projection.camera.widthPx).toBe(size);
    expect(projection.camera.principalPointPx).toEqual([size / 2, size / 2]);
    // Actual EDRs queried with USGS ISIS campt at sample 1, line 1.
    const ray = pixelToCameraDirection(projection.camera, 0.5, 0.5);
    expect(ray[0]).toBeCloseTo(-corner / z, 12);
    expect(ray[1]).toBeCloseTo(-corner / z, 12);
    const pixel = cameraDirectionToPixel(projection.camera, [corner, -corner, z])!;
    expect(pixel[0]).toBeCloseTo(size - 0.5, 7);
    expect(pixel[1]).toBeCloseTo(0.5, 7);
    expect(image?.kind).toBe('loader');
    if (image?.kind === 'loader') await expect(image.load(signal)).resolves.toMatchObject({ width: size, height: size });
  });

  it('states the registration basis of reconstructed pointing', async () => {
    const iapetus = await setup(true).provider.inspect(record, new AbortController().signal);
    expect(iapetus.registration?.join(' ')).toMatch(/reconstructed Cassini attitude.*reference ellipsoid.*equatorial ridge/);
  });

  describe('refined pointing', () => {
    const enceladus = { ...record, id: 'co-iss-n1637463944', target: 'Enceladus' };
    const manifest = 'https://data.example/usgs/enceladus.json';
    const epoch = Date.parse('2007-09-10T14:00:00Z') / 1000 + 0.5;
    const source = {
      schema: 'cosmolabe.refined-pointing/1', name: 'USGS test network', target: 'ENCELADUS', frame: 'IAU_ENCELADUS',
      observer: 'CASSINI', attitudeStructureId: -82000, replacesSceneKinds: ['PCK'],
      kernels: [
        { name: 'test.bc', url: 'test.bc.gz', kind: 'CK', bytes: 1, sha256: 'a', coverage: [[epoch - 60, epoch + 60]] },
        { name: 'other.bc', url: 'other.bc.gz', kind: 'CK', bytes: 1, sha256: 'b', coverage: [[0, 1]] },
        { name: 'shape.tpc', url: 'shape.tpc', kind: 'PCK', bytes: 1, sha256: 'c' },
        { name: 'near.bsp', url: 'near.bsp.gz', kind: 'SPK', bytes: 1, sha256: 'd', coverage: [[epoch - 1e5, epoch + 1e5]] },
        { name: 'far.bsp', url: 'far.bsp.gz', kind: 'SPK', bytes: 1, sha256: 'e', coverage: [[0, 1]] },
      ],
    };
    // A small turn about +X, from 2 km beside the scene's spacecraft position.
    const refinedPose = { positionKm: [2, 0, -450000] as [number, number, number], cameraToTarget: [Math.cos(1e-4), Math.sin(1e-4), 0, 0] as [number, number, number, number] };
    const radii = [735, 735, 735] as const;

    function refinedSetup(manifestResponse: () => Response, inBundle = true) {
      const base = setup(true, 'Narrow Angle', 'FULL', 'CL2', enceladus.id);
      const nominal = base.geometry.queryGeometry;
      const pools: unknown[] = [];
      base.geometry.queryGeometry = async (query, signal, pool) => {
        const result = await nominal(query, signal);
        if (!pool) return result;
        pools.push(pool);
        if (!inBundle || result.pose.status !== 'resolved') return { pose: { status: 'unresolved', reason: 'missing-attitude', message: 'no attitude' } } as never;
        return { pose: { ...result.pose, pose: { ...result.pose.pose, ...refinedPose } }, attitude: { name: 'test.bc', quality: 'reconstructed' },
          footprint: { coverage: { kind: 'footprint', frame: 'IAU_ENCELADUS', polygonLonLat: [[[0, 0], [1, 0], [1, 1]]] }, illumination: undefined, intersects: true } };
      };
      const productFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => input === manifest ? manifestResponse() : productFetch(input, init));
      return { ...base, pools, provider: cassiniIssProvider(base.renderer, { refinedPointing: [{ target: 'Enceladus', manifest }] })! };
    }

    it('solves from the covering source kernels, and draws, footprints and locates with them', async () => {
      const { provider, pools } = refinedSetup(() => Response.json(source));
      const signal = new AbortController().signal;
      const inspected = await provider.inspect(enceladus, signal);
      expect(pools).toEqual([{ id: manifest, replacesKinds: ['PCK'], kernels: ['test.bc.gz', 'shape.tpc', 'near.bsp.gz'].map(url =>
        expect.objectContaining({ url: `https://data.example/usgs/${url}` })) }]);
      expect(inspected.registration?.[1]).toContain('bundle-adjusted (USGS test network), solved from its published kernels');
      const { observation } = await provider.load!(enceladus, inspected, signal);
      expect(observation.coverage).toMatchObject({ kind: 'footprint', frame: 'IAU_ENCELADUS' });
      const image = observation.groups[0]?.image;
      expect(image?.registration).toEqual(inspected.registration);
      expect(image?.acquisition).toMatchObject({ positionKm: [0, 0, -450000], derivation: expect.stringContaining('USGS test network (test.bc)') });
      if (image?.acquisition.source !== 'explicit') throw new Error('Expected an explicit acquisition');
      expect(image.acquisition.cameraToTarget).toEqual(reaimRefinedPointing(refinedPose, [0, 0, -450000], radii));
    });

    it('keeps reconstructed pointing when the source is unavailable or omits the exposure', async () => {
      const signal = new AbortController().signal;
      const failed = await refinedSetup(() => new Response('missing', { status: 404 })).provider.inspect(enceladus, signal);
      expect(failed.availability?.surface).toBe('image');
      expect(failed.registration?.[1]).toMatch(/reconstructed Cassini attitude.*could not be loaded \(HTTP 404\)/);
      const outside = refinedSetup(() => Response.json(source), false);
      const details = await outside.provider.inspect(enceladus, signal);
      expect(outside.pools).toHaveLength(1);
      expect(details.registration?.[1]).toMatch(/^Pointing: reconstructed Cassini attitude, not ground-controlled; images can be offset by tens of pixels, much of the width of a small or distant body\.$/);
      const { observation } = await outside.provider.load!(enceladus, details, signal);
      expect(observation.groups[0]?.image?.acquisition).toMatchObject({ cameraToTarget: [1, 0, 0, 0] });
    });

    describe('choosing the body', () => {
      const signal = new AbortController().signal;
      const sky = { ...enceladus, target: 'Sky', surfaceTargets: ['Enceladus', 'Iapetus'] };
      /** Which bodies each solution finds in view. The refined one covers Enceladus alone. */
      const solutions = (nominalHits: string[], refinedHit: boolean) => {
        const base = refinedSetup(() => Response.json(source));
        const solve = base.geometry.queryGeometry;
        const solved: string[] = [];
        base.geometry.queryGeometry = async (query, s, pool) => {
          const result = await solve(query, s, pool);
          solved.push(`${pool ? 'refined ' : ''}${query.request.target}`);
          const intersects = pool ? refinedHit : nominalHits.includes(query.request.target);
          return { ...result, footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects } };
        };
        return { ...base, solved };
      };

      it('takes a body that only the refined pointing finds in view', async () => {
        const { provider, renderer } = solutions([], true);
        const details = await provider.inspect(sky, signal);
        expect(details).toMatchObject({ surfaceTarget: 'Enceladus', availability: { surface: 'image' } });
        const observation = renderer.getObservation(await materializeArchiveObservation(renderer, provider, sky, details, signal))!;
        expect(observation.groups[0]!.image!.acquisition).toMatchObject({ frame: 'IAU_ENCELADUS', derivation: expect.stringContaining('USGS test network') });
      });

      it('passes over a body that the refined pointing misses, for another in view', async () => {
        const { provider, solved } = solutions(['Enceladus', 'Iapetus'], false);
        expect(await provider.inspect(sky, signal)).toMatchObject({ surfaceTarget: 'Iapetus', availability: { surface: 'image' } });
        // Each body once, and the refined source only for the body it covers.
        expect(solved.sort()).toEqual(['Enceladus', 'Iapetus', 'refined Enceladus']);
        // The intended body gives way too, when it is not in view after all.
        expect((await solutions(['Enceladus', 'Iapetus'], false).provider.inspect({ ...sky, target: 'Enceladus' }, signal)).surfaceTarget).toBe('Iapetus');
      });

      it('leaves it a photo when the refined pointing misses the only body', async () => {
        const { provider } = solutions(['Enceladus'], false);
        const details = await provider.inspect({ ...sky, surfaceTargets: ['Enceladus'] }, signal);
        expect(details.surfaceTarget).toBeUndefined();
        expect(details.availability).toMatchObject({ surface: 'none', projectionReason: expect.stringContaining('the field of view misses it') });
        const own = await solutions(['Enceladus'], false).provider.inspect(enceladus, signal);
        expect(own.availability).toMatchObject({ surface: 'none', projectionReason: 'The instrument field of view has no surface intercept.' });
      });
    });

    it('keeps the refined boresight on its surface point, and its limb aim off the body', () => {
      const boresight = (q: readonly number[]) => mat3Vec(quatToMat3(q as [number, number, number, number]), [0, 0, 1]);
      const miss = (from: readonly number[], d: readonly number[], point: readonly number[]) => {
        const v = point.map((x, i) => x - from[i]!);
        const along = v.reduce((sum, x, i) => sum + x * d[i]!, 0);
        return Math.hypot(...v.map((x, i) => x - along * d[i]!));
      };
      const scene = [0, 0, -450000];
      // From the same position the solution is drawn unchanged.
      reaimRefinedPointing({ positionKm: scene, cameraToTarget: refinedPose.cameraToTarget }, scene, radii)
        .forEach((v, i) => expect(v).toBeCloseTo(refinedPose.cameraToTarget[i]!, 12));
      for (const angle of [1e-4, 0.01]) { // On the disk; past the limb (735 km at 450,000 km is 0.0016 rad).
        const pose = { positionKm: refinedPose.positionKm, cameraToTarget: [Math.cos(angle / 2), Math.sin(angle / 2), 0, 0] };
        const d = boresight(pose.cameraToTarget);
        const t = angle < 0.0016 ? undefined : -pose.positionKm.reduce((sum, x, i) => sum + x * d[i]!, 0);
        const point = t === undefined ? (() => {
          const a = 1, b = pose.positionKm.reduce((sum, x, i) => sum + x * d[i]!, 0), c = Math.hypot(...pose.positionKm) ** 2 - 735 ** 2;
          return pose.positionKm.map((x, i) => x + (-b - Math.sqrt(b * b - a * c)) * d[i]!);
        })() : pose.positionKm.map((x, i) => x + t * d[i]!);
        const reaimed = reaimRefinedPointing(pose, scene, radii);
        expect(miss(scene, boresight(reaimed), point)).toBeLessThan(1e-6);
      }
    });
  });

  it('retains footprint and replay when WAC filters lack an ISIS calibration', async () => {
    const { provider } = setup(true, 'Wide Angle', 'SUM2', 'UV3');
    const details = await provider.inspect({ ...record, detector: 'Wide Angle' }, new AbortController().signal);
    expect(details.availability).toMatchObject({
      replay: 'on-demand', projectionReason: 'No ISSWA focal calibration for filters CL1_UV3.',
    });
  });

  it('uses the indexed moon surface for an exact product with a different intended target', async () => {
    const { provider, fetchProduct } = setup(true);
    fetchProduct.mockImplementation(async input => {
      const url = new URL(input);
      if (url.pathname.endsWith('/data.json')) return Response.json({
        page: url.searchParams.get('surfacegeometrytargetname') === 'Iapetus'
          ? [[record.id, record.startTime, record.stopTime, 'Saturn', 'Cassini ISS', 'campaign', 'Narrow Angle', '0.0142']]
          : [],
      });
      return Response.json({ data: [] });
    });
    const { records } = await provider.search({ target: 'Iapetus', product: record.id, offset: 0 }, new AbortController().signal);
    expect(records).toMatchObject([{ id: record.id, target: 'Iapetus', archiveTarget: 'Saturn', resolutionKm: 0.0142 }]);
  });

  describe('an exposure aimed at something other than a moon', () => {
    const signal = new AbortController().signal;
    /** The real sequence of 2008-10-31, in the archive's own words. */
    const ids = ['co-iss-n1604166937', 'co-iss-n1604166970', 'co-iss-n1604167003', 'co-iss-n1604167036', 'co-iss-n1604167059'];
    const listing = (rows: [id: string, target: string, surfaces: string | null][]) => async (input: string) => {
      const url = new URL(input);
      const cols = url.searchParams.get('cols')?.split(',') ?? [];
      const cells: Record<string, string | null> = { time1: record.startTime, time2: record.stopTime!, instrument: 'Cassini ISS', CASSINIobsname: 'campaign', COISScamera: 'Narrow Angle' };
      return Response.json(url.pathname.endsWith('/data.json')
        ? { page: rows.map(([opusid, target, surfacegeometrytargetlist]) => cols.map(col => ({ ...cells, opusid, target, surfacegeometrytargetlist })[col])), available: rows.length } : { data: [] });
    };
    /** Which bodies the acquisition geometry finds in view, and how far away. */
    const inView = (base: ReturnType<typeof setup>, distances: Record<string, number>) => {
      const solved: string[] = [];
      const nominal = base.geometry.queryGeometry;
      base.geometry.queryGeometry = async (query, s) => {
        const result = await nominal(query, s);
        const target = query.request.target;
        solved.push(target);
        if (result.pose.status !== 'resolved') return result;
        const range = distances[target] ?? 1e6;
        return { ...result, footprint: { ...result.footprint!, intersects: target in distances },
          pose: { ...result.pose, pose: { ...result.pose.pose, positionKm: [0, 0, -range] as [number, number, number], targetEpochEt: query.request.et - range / 299792.458 } } };
      };
      return solved;
    };
    const from = (target: string, surfaceTargets?: string[]): ArchiveObservation => ({ ...record, target, ...(surfaceTargets ? { surfaceTargets } : {}) });

    it('asks OPUS once which bodies each exposure shows, whatever it was aimed at', async () => {
      const { provider, fetchProduct } = setup(true);
      fetchProduct.mockImplementation(listing([...ids.map(id => [id, 'Sky', 'Enceladus,Saturn'] as [string, string, string]), ['co-iss-n1', 'Sky', null], ['co-iss-n2', 'Rhea', 'Rhea']]));
      const { records } = await provider.search({ target: '', allTargets: true, start: '2008-10-31', end: '2008-11-01', offset: 0 }, signal);
      expect(fetchProduct.mock.calls.filter(([url]) => url.includes('/data.json'))).toHaveLength(1);
      expect(records.map(r => [r.id, r.target, r.surfaceTargets])).toEqual([...ids.map(id => [id, 'Sky', ['Enceladus', 'Saturn']]), ['co-iss-n1', 'Sky', []], ['co-iss-n2', 'Rhea', ['Rhea']]]);
      expect(records.map(r => provider.availability!(r).surface)).toEqual([...ids.map(() => 'unverified'), 'none', 'none']); // Rhea is not in this scene
      // A search for one body names it already.
      await provider.search({ target: 'Enceladus', offset: 0 }, signal);
      expect(fetchProduct.mock.calls.filter(([url]) => url.includes('/data.json')).at(-1)![0]).not.toContain('surfacegeometrytargetlist');
    });

    it('draws it on the body the acquisition geometry finds, and keeps what it was aimed at', async () => {
      const base = setup(true);
      const solved = inView(base, { Enceladus: 5000 });
      const sky = from('Sky', ['Iapetus', 'Enceladus', 'Saturn']);
      const details = await base.provider.inspect(sky, signal);
      expect(details).toMatchObject({ surfaceTarget: 'Enceladus', availability: { surface: 'image', replay: 'on-demand' } });
      expect(solved).toEqual(['Iapetus', 'Enceladus']);
      expect(base.fetchProduct.mock.calls.filter(([url]) => url === calibratedUrl)).toHaveLength(1);
      const name = await materializeArchiveObservation(base.renderer, base.provider, sky, details, signal);
      const observation = base.renderer.getObservation(name)!;
      expect(observation).toMatchObject({ target: 'Enceladus', groups: [{ intendedTarget: 'Sky', archiveTarget: 'Sky', image: { acquisition: { frame: 'IAU_ENCELADUS' } } }] });
      expect(resolveObservationImageProjection({ observation, recordId: record.id, frame: 'IAU_ENCELADUS' }, {}).pose.positionKm).toEqual([0, 0, -5000]);
    });

    it('takes the body that looks largest, but the intended one whenever it is in view', async () => {
      const both = { Enceladus: 5000, Iapetus: 400_000 };
      const base = setup(true);
      inView(base, both);
      expect((await base.provider.inspect(from('Saturn', ['Enceladus', 'Iapetus', 'Saturn']), signal)).surfaceTarget).toBe('Enceladus');
      const aimed = setup(true);
      const solved = inView(aimed, both);
      const details = await aimed.provider.inspect(from('Iapetus', ['Enceladus', 'Iapetus']), signal);
      expect(details.surfaceTarget).toBeUndefined();
      expect(details.availability?.surface).toBe('image');
      expect(solved).toEqual(['Iapetus']);
    });

    it('leaves it a photo when the geometry finds nothing in view, and says why', async () => {
      const base = setup(true);
      inView(base, {});
      const details = await base.provider.inspect(from('Sky', ['Enceladus']), signal);
      expect(details.surfaceTarget).toBeUndefined();
      expect(details.availability).toMatchObject({ surface: 'none', replay: 'none',
        projectionReason: 'The archive lists Enceladus in this exposure, but the field of view misses it.' });
      expect((await setup(true).provider.inspect(from('Sky', []), signal)).availability).toMatchObject({ surface: 'none', replay: 'none' });
      // Selecting it in Discover asks for a footprint, checked or not. There is none, on no body.
      expect(base.provider.previewFootprint!(from('Sky', ['Enceladus']), details)).toBeNull();
      expect(base.provider.previewFootprint!(from('Sky', ['Enceladus']))).toBeNull();
    });

    it('previews the footprint it verified, on the body it verified it on', async () => {
      const base = setup(true);
      inView(base, { Enceladus: 5000 });
      const nominal = base.geometry.queryGeometry;
      base.geometry.queryGeometry = async (query, s) => {
        const result = await nominal(query, s);
        return { ...result, footprint: { ...result.footprint!, coverage: { kind: 'footprint', frame: 'IAU_ENCELADUS', polygonLonLat: [[[0, 0], [1, 0], [1, 1]]] } } };
      };
      const sky = from('Sky', ['Enceladus']);
      expect(base.provider.previewFootprint!(sky, await base.provider.inspect(sky, signal))).toMatchObject({ target: 'Enceladus', coverage: { kind: 'footprint' } });
    });
  });
});
