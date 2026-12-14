import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveObservationImageProjection } from '@cosmolabe/core';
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

function setup(intersects: boolean) {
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
    getBodyMesh: (name: string) => name === 'Iapetus' ? {
      bodyFixedFrame: 'IAU_IAPETUS', body: { name, radii: [735, 735, 735] },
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
  const bytes = new Uint8Array(4096 + 4096 * 1024);
  bytes.set(new TextEncoder().encode(
    "LBLSIZE=4096 FORMAT='REAL' ORG='BSQ' NB=1 NS=1024 NL=1024 NBB=0 NLB=0 RECSIZE=4096 REALFMT='RIEEE' " +
    "INSTRUMENT_MODE_ID='FULL' SHUTTER_STATE_ID='ENABLED'",
  ));
  new DataView(bytes.buffer).setFloat32(4096, 1, true);
  const fetchProduct = vi.fn(async (input: string, options?: RequestInit) => {
    if (input.includes('/files/')) return Response.json({ data: { [record.id]: { coiss_calib: [calibratedUrl] } } });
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

  it('reports WAC calibration before inspection while leaving geometry and replay checkable', async () => {
    const { provider, fetchProduct } = setup(true);
    const wac = { ...record, detector: 'Wide Angle' };
    expect(provider.availability?.(wac)).toMatchObject({
      imageCalibrationUnsupported: true, surface: 'unverified', replay: 'unverified',
      projectionReason: expect.stringContaining('Wide-angle camera calibration'),
    });
    expect(provider.availability?.(record)?.imageCalibrationUnsupported).toBeUndefined();
    const inspected = await provider.inspect(wac, new AbortController().signal);
    expect(inspected.availability).toMatchObject({ replay: 'on-demand', imageCalibrationUnsupported: true });
    expect(fetchProduct.mock.calls.some(([url]) => url === calibratedUrl)).toBe(false);
  });
});
