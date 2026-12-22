import { describe, expect, it, vi } from 'vitest';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import { NO_NATIVE_ROUTE_MESSAGE, type NativeAttitude } from '../native-attitude';
import { setSceneAcquisitionGeometry, type SceneAcquisitionGeometry } from '../observation-geometry';
import { lrocProvider, quaternionArcsec } from './lroc';

vi.mock('../loader', () => ({ getSpice: () => null }));
// The live pose check reads a real SPICE pool; here the pool answers whenever the scene says it is ready.
vi.mock('../observation-geometry', async (original) => ({
  ...await original<typeof import('../observation-geometry')>(),
  acquisitionPose: () => ({ status: 'resolved' }),
}));

const record: ArchiveObservation = {
  id: 'nac.m110636472lc', archive: 'ODE', target: 'Moon', instrument: 'LROC', detector: 'NAC',
  startTime: '2009-10-20T00:06:45.108Z', stopTime: '2009-10-20T00:07:07.295Z', timeSystem: 'UTC',
  browseUrl: 'https://example.com/browse.png',
};
const identity: [number, number, number, number] = [1, 0, 0, 0];
/** A rotation about z by `arcsec`, as a scalar-first quaternion. */
const turned = (arcsec: number): [number, number, number, number] => {
  const half = arcsec / 648_000 * Math.PI / 2;
  return [Math.cos(half), 0, 0, Math.sin(half)];
};
const native: NativeAttitude = {
  pool: { id: 'native:abc:1-2', replacesKinds: [], kernels: [] }, heldBytes: 1,
  sources: [{ name: 'lrolc_2009293_2009294_v01.bc', url: 'x', sha256: 'a'.repeat(64), segments: 1, bytes: 6e6, toleranceArcsec: 10 }],
};

function setup(geometry: Partial<SceneAcquisitionGeometry> = {}) {
  const renderer = {
    getSensorNames: () => ['LROC NAC Left', 'LROC NAC Right'],
    timeController: { minEt: -Infinity, maxEt: Infinity },
    getBodyMesh: (name: string) => name === 'Moon'
      ? { bodyFixedFrame: 'MOON_ME_DE421', body: { name: 'Moon', radii: [1737.4, 1737.4, 1737.4] } } : undefined,
    getContext: () => ({ universe: { getBody: (name: string) => name === 'LRO' ? { existsAt: () => true } : undefined, getAllBodies: () => [],
      spiceInstance: { str2et: (time: string) => Date.parse(time) / 1000 } } }),
  } as unknown as UniverseRenderer;
  const solved: { et: number; pool?: string }[] = [];
  let prepared = false;
  const service: SceneAcquisitionGeometry = {
    indexedAt: () => true,
    liveReady: () => prepared,
    queryGeometry: async ({ request }, _signal, pool) => {
      solved.push({ et: request.et, pool: pool?.id });
      return { footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects: true },
        attitude: { name: 'lro_bus_thinned.bc', quality: 'reconstructed' },
        pose: { status: 'resolved', pose: { target: 'Moon', frame: request.frame, positionKm: [0, 0, 1800] as [number, number, number],
          cameraToTarget: pool ? turned(3) : identity, acquisitionEt: request.et, targetEpochEt: request.et, source: 'spice', correction: 'LT+S' } } };
    },
    prepareReplay: async () => { prepared = true; },
    coverageGaps: () => ({ position: [], pointing: [], exact: true }),
    nativeAttitude: async () => native,
    ...geometry,
  };
  setSceneAcquisitionGeometry(renderer, service);
  return { provider: lrocProvider(renderer)!, solved };
}

/** Inspect, then run the optional checks to completion: the notes are the complete provenance. */
const inspect = async (geometry: Partial<SceneAcquisitionGeometry> = {}, r = record) => {
  const { provider, solved } = setup(geometry);
  const details = await provider.inspect!(r, new AbortController().signal);
  const notes = await details.refine?.(new AbortController().signal) ?? details.availability!.projectionReason ?? '';
  expect(details.availability!.projectionReason ?? '').toBe(notes);
  return { availability: details.availability!, notes, solved };
};

describe('LROC NAC acquisition inspection', () => {
  it('replays from published geometry and reports the largest sampled native difference, not a bound', async () => {
    const { availability, notes, solved } = await inspect();
    expect(availability.replay).toBe('on-demand');
    expect(notes).toContain('Replay pose at mid-exposure from lro_bus_thinned.bc.');
    expect(notes).toContain('Pose resolved at 5 sampled epochs over 22.19 s.');
    expect(notes).toContain('position and LRO_LROCNACL pointing are continuous over the exposure');
    expect(notes).toMatch(/Largest sampled difference over 5 epochs: pointing 3\.00″ \(published tolerance 10″\), position 0\.000 m\./);
    expect(notes).not.toMatch(/at most/);
    expect(solved.filter(s => s.pool)).toHaveLength(5);
  });

  it('makes replay usable as soon as the mid-exposure pose resolves, with the native fetch still held', async () => {
    let nativeSignal: AbortSignal | undefined;
    const { provider, solved } = setup({ nativeAttitude: (_s, _e, _f, signal) => {
      nativeSignal = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    } });
    const details = await provider.inspect!(record, new AbortController().signal);
    // Only the replay pose was solved before the details came back.
    expect(solved).toHaveLength(1);
    expect(details.availability!.replay).toBe('on-demand');
    expect(details.availability!.projectionReason).toContain('Replay pose at mid-exposure');
    const checks = new AbortController();
    const refined = details.refine!(checks.signal);
    await vi.waitFor(() => expect(nativeSignal).toBeDefined());
    // Replay goes ahead while the native comparison is still downloading.
    await expect(provider.replay!(record, details, new AbortController().signal)).resolves.toBeUndefined();
    expect(nativeSignal!.aborted).toBe(false);
    checks.abort(new DOMException('selection changed', 'AbortError'));
    await expect(refined).rejects.toThrow(/selection changed/);
    expect(nativeSignal!.aborted).toBe(true);
  });

  it('keeps replay available without an archive mirror, as provenance rather than a warning', async () => {
    const { availability, notes } = await inspect({ nativeAttitude: async () => { throw new Error(NO_NATIVE_ROUTE_MESSAGE); } });
    expect(availability.replay).toBe('on-demand');
    expect(availability.replayReason).toBeUndefined();
    expect(notes).toContain('Pointing is the published display attitude; this deployment has no archive mirror for a native-precision comparison.');
    expect(notes).not.toMatch(/unavailable|failed/i);
  });

  it('keeps replay available when the native fetch fails', async () => {
    const { availability, notes } = await inspect({ nativeAttitude: async () => { throw new Error('Range request returned HTTP 403'); } });
    expect(availability.replay).toBe('on-demand');
    expect(notes).toContain('Native archive comparison unavailable: Range request returned HTTP 403');
  });

  it('keeps replay available when the native solve fails after published geometry resolved', async () => {
    const { availability, notes } = await inspect({
      queryGeometry: async ({ request }, _signal, pool) => {
        if (pool) throw new Error('Could not load acquisition geometry. Retry the product check.');
        return { footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects: true },
          pose: { status: 'resolved', pose: { target: 'Moon', frame: request.frame, positionKm: [0, 0, 1800] as [number, number, number], cameraToTarget: identity,
            acquisitionEt: request.et, targetEpochEt: request.et, source: 'spice', correction: 'LT+S' } } };
      },
    });
    expect(availability.replay).toBe('on-demand');
    expect(availability.retryInspection).toBeFalsy();
    expect(notes).toContain('Native archive comparison failed: Could not load acquisition geometry.');
  });

  it('reports an internal coverage gap between sample epochs without blocking replay', async () => {
    // Samples fall every 5.55 s; this 0.4 s pointing gap lies between the second and third.
    const gaps = vi.fn(() => ({ position: [], pointing: [{ start: 8, end: 8.4 }], exact: true }));
    const { availability, notes } = await inspect({ coverageGaps: gaps });
    expect(gaps).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), { body: -85, frames: ['LRO_LROCNACL', 'MOON_ME_DE421'] });
    expect(availability.replay).toBe('on-demand');
    expect(notes).toContain('Pose resolved at 5 sampled epochs');
    expect(notes).toMatch(/Indexed coverage over the exposure: LRO_LROCNACL pointing has 1 gap \(0\.40 s at \+/);
    expect(notes).not.toContain('continuous');
  });

  it('reports sampled epochs that do not resolve while the mid-exposure replay pose does', async () => {
    let calls = 0;
    const { availability, notes } = await inspect({
      queryGeometry: async ({ request }) => {
        calls += 1; // the mid-exposure pose first, then the exposure start
        return { footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects: true },
          pose: calls === 2 ? { status: 'unavailable', reason: 'missing-attitude', message: 'no' }
            : { status: 'resolved', pose: { target: 'Moon', frame: request.frame, positionKm: [0, 0, 1800] as [number, number, number], cameraToTarget: identity,
              acquisitionEt: request.et, targetEpochEt: request.et, source: 'spice', correction: 'LT+S' } } } as never;
      },
      nativeAttitude: async () => undefined,
    });
    expect(availability.replay).toBe('on-demand');
    expect(notes).toContain('Pose resolved at 4 of 5 sampled epochs over 22.19 s: LRO camera pointing is missing at this time.');
  });

  it('does not treat an exposure with no stop time as a verified full exposure', async () => {
    const gaps = vi.fn(() => ({ position: [], pointing: [], exact: true }));
    const { availability, notes, solved } = await inspect({ coverageGaps: gaps, nativeAttitude: async () => undefined }, { ...record, stopTime: undefined });
    expect(availability.replay).toBe('on-demand');
    expect(notes).toContain('no exposure end time, so geometry is checked at the start time only');
    expect(notes).not.toMatch(/sampled epochs|continuous/);
    expect(gaps).not.toHaveBeenCalled();
    expect(new Set(solved.map(s => s.et)).size).toBe(1);
  });

  it('makes replay unavailable only when the mid-exposure published pose fails', async () => {
    const { availability } = await inspect({
      queryGeometry: async () => ({ footprint: { coverage: { kind: 'unavailable' }, illumination: undefined, intersects: false },
        pose: { status: 'unavailable', reason: 'missing-attitude', message: 'no' } }) as never,
    });
    expect(availability.replay).toBe('none');
    expect(availability.replayReason).toBe('LRO camera pointing is missing at this time.');
  });
});

describe('quaternion pointing difference', () => {
  it('measures the rotation angle, for either sign of a quaternion', () => {
    expect(quaternionArcsec(identity, turned(5.79))).toBeCloseTo(5.79, 6);
    expect(quaternionArcsec(turned(2), turned(-3))).toBeCloseTo(5, 6);
    expect(quaternionArcsec(identity, turned(7).map(v => -v))).toBeCloseTo(7, 6);
    expect(quaternionArcsec(turned(1), turned(1))).toBe(0);
  });
});
