import { afterEach, describe, expect, it, vi } from 'vitest';
import { cameraDirectionToPixel, pixelToCameraDirection, resolveObservationImageProjection } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import { materializeArchiveObservation } from '../observation-archives';
import { setSceneAcquisitionGeometry, type SceneAcquisitionGeometry } from '../observation-geometry';
import { cassiniIssProvider } from './cassini-iss';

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
  return { renderer, provider: cassiniIssProvider(renderer)!, replace, fetchProduct };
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

  it('states the registration basis, and applies USGS bundle-adjusted Enceladus pointing', async () => {
    const signal = new AbortController().signal;
    const iapetus = await setup(true).provider.inspect(record, signal);
    expect(iapetus.registration?.join(' ')).toMatch(/reconstructed Cassini attitude.*reference ellipsoid.*equatorial ridge/);

    const enceladus = { ...record, id: 'co-iss-n1637463944', target: 'Enceladus' };
    const { provider } = setup(true, 'Narrow Angle', 'FULL', 'CL2', enceladus.id);
    const inspected = await provider.inspect(enceladus, signal);
    expect(inspected.registration?.[1]).toContain('bundle-adjusted');
    const { observation } = await provider.load!(enceladus, inspected, signal);
    const acquisition = observation.groups[0]?.image?.acquisition;
    const corrections = Object.values(import.meta.glob<Record<string, number[]>>(
      './cassini-iss-enceladus-pointing.json', { import: 'corrections', eager: true }))[0]!;
    // The mocked nominal pose is the identity, so the drawn pose is the correction itself.
    expect(acquisition).toMatchObject({ derivation: expect.stringContaining('USGS 2019 Enceladus bundle adjustment') });
    if (acquisition?.source !== 'explicit') throw new Error('Expected an explicit acquisition');
    acquisition.cameraToTarget.forEach((v, i) => expect(v).toBeCloseTo(corrections['co-iss-n1637463944']![i]!, 9));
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
});
