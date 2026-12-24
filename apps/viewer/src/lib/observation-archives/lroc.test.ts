import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etFromDate } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import { NO_NATIVE_ROUTE_MESSAGE, type NativeAttitude } from '../native-attitude';
import { setSceneAcquisitionGeometry, type SceneAcquisitionGeometry } from '../observation-geometry';
import type { ObservationArchiveQuery } from '../../embed-api';
import { lrocProductType, lrocProvider, quaternionArcsec } from './lroc';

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
    getSensorNames: () => ['LROC NAC Left', 'LROC NAC Right', 'LROC WAC'],
    timeController: { minEt: -Infinity, maxEt: Infinity },
    getBodyMesh: (name: string) => name === 'Moon'
      ? { bodyFixedFrame: 'MOON_ME_DE421', body: { name: 'Moon', radii: [1737.4, 1737.4, 1737.4] } } : undefined,
    getContext: () => ({ universe: { getBody: (name: string) => name === 'LRO' ? { existsAt: () => true } : undefined, getAllBodies: () => [{ name: 'Moon' }],
      spiceInstance: { str2et: (time: string) => Date.parse(time) / 1000 } } }),
  } as unknown as UniverseRenderer;
  const solved: { et: number; pool?: string; frame?: string; sensor?: string }[] = [];
  let prepared = false;
  const service: SceneAcquisitionGeometry = {
    indexedAt: () => true,
    liveReady: () => prepared,
    queryGeometry: async ({ request }, _signal, pool) => {
      solved.push({ et: request.et, pool: pool?.id, frame: request.acquisition.instrumentFrame, sensor: request.sensor });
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

/** Real Lunar ODE products and result order; see `source` in the file. */
const saved = JSON.parse(readFileSync(new URL('./fixtures/lunar-ode-lroc.json', import.meta.url), 'utf8')) as {
  products: Record<string, string>[];
  window: Record<string, [id: string, start: string, stop: string][]>;
};
const TYPES = ['CDRNAC4', 'CDRWAC4', 'CDRWAM4', 'CDRWAU4', 'CDRWAV4'];
const WAC_TYPES = TYPES.slice(1);

/** Answers as ODE was seen to: one known type per query, 1-based offsets, text for no products or the wrong type. */
function answerOde(requests: URL[], heads: URL[]) {
  return async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const param = (name: string) => url.searchParams.get(name);
    if (init?.method === 'HEAD') {
      heads.push(url);
      const found = saved.products.some(p => p.pdsid === param('pdsid') && p.pt === param('pt'));
      const type = !found ? 'text/xml; charset=utf-8' : param('query') === 'browse' ? 'image/png' : 'image/jpeg';
      return new Response(null, { headers: { 'content-type': type } });
    }
    requests.push(url);
    const pt = param('pt')!;
    if (!TYPES.includes(pt)) return Response.json({ ODEResults: { Status: 'ERROR', Error: 'ODE V2.1.5 - Invalid IIPT' } });
    const products = param('pdsid') ? saved.products.filter(p => p.pdsid === param('pdsid') && p.pt === pt)
      : saved.window[pt]!.map(([pdsid, start, stop]) => ({ pdsid, pt, Target_name: 'MOON', iid: 'LROC', UTC_start_time: start, UTC_stop_time: stop }));
    const from = Number(param('offset')) - 1;
    const page = products.slice(from, from + Number(param('limit')));
    return Response.json({ ODEResults: { Status: 'Success', Products: page.length ? { Product: page } : 'No Products Found' } });
  };
}

describe('LROC archive search', () => {
  let requests: URL[], heads: URL[];
  const signal = new AbortController().signal;
  const types = () => requests.map(url => url.searchParams.get('pt'));
  const ids = (page: { records: readonly ArchiveObservation[] }) => page.records.map(r => r.id);
  beforeEach(() => { requests = []; heads = []; vi.stubGlobal('fetch', vi.fn(answerOde(requests, heads))); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('offers NAC and WAC through the existing instrument selector', () => {
    const { provider } = setup();
    expect(provider.detectors).toEqual(['NAC', 'WAC']);
    expect(provider.id).toBe('ode:lro-lroc-nac');
  });

  it.each([[undefined, TYPES], ['NAC', ['CDRNAC4']], ['WAC', WAC_TYPES]])('queries the product types of %s, one per request', async (detector, expected) => {
    await setup().provider.search({ target: 'Moon', detector, offset: 0 }, signal);
    expect(types()).toEqual(expected);
  });

  it('applies the time, region, containment and angle filters to every product type', async () => {
    await setup().provider.search({ target: 'Moon', offset: 0, start: '2015-06-10T00:00', end: '2015-06-10T06:00', spatialMatch: 'inside',
      region: { west: 330, east: 345, south: -60, north: 60 }, illumination: { incidence: { min: 10, max: 70 } } }, signal);
    expect(requests).toHaveLength(5);
    for (const url of requests) {
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ loc: 'o', westernlon: '330', easternlon: '345', minlat: '-60', maxlat: '60',
        minobtime: '2015-06-10T00:00', maxobtime: '2015-06-10T06:00', mininangle: '10', maxinangle: '70', limit: '24', offset: '1' });
    }
  });

  it('pages NAC alone with the archive’s own offsets', async () => {
    const { provider } = setup();
    const page = await provider.search({ target: 'Moon', detector: 'NAC', offset: 24 }, signal);
    expect(requests.map(url => url.searchParams.get('offset'))).toEqual(['25']);
    expect(ids(page)).toEqual(saved.window.CDRNAC4!.slice(24, 48).map(([id]) => id));
    expect(page.more).toBe(true);
  });

  const midpoint = ([, start, stop]: [string, string, string]) => (Date.parse(start) + Date.parse(stop)) / 2;
  const inOrder = (pts: string[]) => pts.flatMap(pt => saved.window[pt]!).sort((a, b) => midpoint(a) - midpoint(b)).map(([id]) => id);

  it.each([[undefined, TYPES, 138], ['WAC', WAC_TYPES, 32]])('pages through %s in time order without repeats or losses', async (detector, pts, total) => {
    const { provider } = setup();
    const q: ObservationArchiveQuery = { target: 'Moon', detector, offset: 0 };
    const pages: { offset: number; ids: string[] }[] = [];
    for (let offset = 0; ;) {
      const page = await provider.search({ ...q, offset }, signal);
      pages.push({ offset, ids: ids(page) });
      if (!page.more) break;
      expect(page.records).toHaveLength(24);
      offset = page.nextOffset!;
    }
    expect(pages.flatMap(p => p.ids)).toEqual(inOrder(pts));
    expect(new Set(pages.flatMap(p => p.ids)).size).toBe(total);
    // Previous returns to the same page, and so does a page reached cold.
    const second = pages[1]!;
    expect(ids(await provider.search({ ...q, offset: second.offset }, signal))).toEqual(second.ids);
    expect(ids(await setup().provider.search({ ...q, offset: second.offset }, signal))).toEqual(second.ids);
  });

  it('Replay coverage keeps only products the scene has geometry for', async () => {
    // Indexed from 01:00 to 04:00 with a gap from 02:00 to 03:00. The scene's clock is unbounded.
    const at = (hour: number) => Date.parse(`2015-06-10T0${hour}:00:00Z`) / 1000;
    const covered = (et: number) => et >= at(1) && et <= at(4) && !(et > at(2) && et < at(3));
    const { provider } = setup({ indexedAt: covered });
    const q: ObservationArchiveQuery = { target: 'Moon', offset: 0, replayOnly: true };
    const found: string[] = [];
    let batches = 0;
    for (let offset = 0; ;) {
      const page = await provider.search({ ...q, offset }, signal);
      expect(page.records.every(r => provider.availability!(r).replay !== 'none')).toBe(true);
      found.push(...ids(page)); batches++;
      if (!page.more) break;
      expect(page.nextOffset!).toBeGreaterThan(offset);
      offset = page.nextOffset!;
    }
    const seconds = (time: string) => Date.parse(time) / 1000;
    const middle = TYPES.flatMap(pt => saved.window[pt]!).filter(([, start, stop]) => covered((seconds(start) + seconds(stop)) / 2)).map(([id]) => id);
    expect(middle.length).toBeGreaterThan(20);
    expect(found).toEqual(expect.arrayContaining(middle));
    expect(found.length).toBeLessThan(138);
    expect(batches).toBeGreaterThan(1);
    // By ID, a product outside coverage is still found; its row says replay is unavailable.
    const outside = saved.products.find(p => p.pt === 'CDRNAC4')!.pdsid!;
    const byId = await setup({ indexedAt: () => false }).provider.search({ ...q, product: outside }, signal);
    expect(ids(byId)).toEqual([outside]);
  });

  it('Replay coverage narrows the archive query to the indexed window', async () => {
    const window = { start: etFromDate(new Date('2015-06-10T01:00:00Z')), end: etFromDate(new Date('2015-06-10T04:00:00Z')) };
    const { provider } = setup({ indexedWindow: window });
    await provider.search({ target: 'Moon', detector: 'NAC', offset: 0, replayOnly: true }, signal);
    expect(Object.fromEntries(requests[0]!.searchParams)).toMatchObject({ minobtime: '2015-06-10T00:45:00', maxobtime: '2015-06-10T04:15:00' });
    requests.length = 0;
    await provider.search({ target: 'Moon', detector: 'NAC', offset: 0 }, signal);
    expect(requests[0]!.searchParams.has('minobtime')).toBe(false);
  });

  it('starts again when the query changes', async () => {
    const { provider } = setup();
    await provider.search({ target: 'Moon', offset: 0 }, signal);
    const wac = await provider.search({ target: 'Moon', detector: 'WAC', offset: 0 }, signal);
    expect(ids(wac)).toEqual(inOrder(WAC_TYPES).slice(0, 24));
  });

  it.each(saved.products.map(p => [p.pdsid!, p.pt!] as const))('finds %s and its preview only under %s', async (id, pt) => {
    const { provider } = setup();
    const page = await provider.search({ target: 'Moon', product: id, offset: 0 }, signal);
    expect(types()).toEqual([pt]);
    expect(ids(page)).toEqual([id]);
    expect(page.records[0]!.footprint!.length).toBeGreaterThan(0);
    expect(provider.previewFootprint!(page.records[0]!)).toMatchObject({ target: 'Moon', coverage: { kind: 'footprint', frame: 'MOON_ME_DE421' } });
    expect(provider.photo!.matches(id)).toBe(true);
    expect(new URL((await provider.photo!.resolve(id, 'browse', signal))!).searchParams.get('pt')).toBe(pt);
    // WAC rows use the browse image: ODE's WAC thumbnails are 1-8 px wide.
    const thumbnail = new URL((await provider.photo!.resolve(id, 'thumbnail', signal))!);
    expect(thumbnail.searchParams.get('query')).toBe(pt === 'CDRNAC4' ? 'thumbnail' : 'browse');
  });

  it('says when a product ID belongs to the other camera, without asking the archive', async () => {
    const page = await setup().provider.search({ target: 'Moon', detector: 'WAC', product: 'nac.m1188535849lc', offset: 0 }, signal);
    expect(page).toMatchObject({ records: [], more: false, status: 'nac.m1188535849lc is a NAC product. Select NAC or All LROC to find it.' });
    expect(requests).toHaveLength(0);
  });

  it('recognizes only calibrated LROC product IDs', () => {
    expect(lrocProductType('WAC.M1188535907CC')?.pt).toBe('CDRWAC4');
    for (const id of ['nac.m1188535849lx', 'wac.m1188535907lc', 'nac.m1188535849cc', 'M1188535907CC', 'co-iss-n1']) expect(lrocProductType(id)).toBeUndefined();
  });
});

describe('LROC WAC acquisition inspection', () => {
  const wacRecord = (id: string): ArchiveObservation => ({ ...record, id, detector: 'WAC',
    startTime: '2015-06-10T00:52:47.703000Z', stopTime: '2015-06-10T01:07:23.578000Z' });
  const start = Date.parse('2015-06-10T00:52:47.703Z') / 1000, stop = Date.parse('2015-06-10T01:07:23.578Z') / 1000;

  it.each(['cc', 'mc', 'vc', 'uc'])('replays wac.…%s in the WAC sensor and says what the live view is not', async (mode) => {
    const { availability, notes, solved } = await inspect({}, wacRecord(`wac.m1188536835${mode}`));
    expect(availability.replay).toBe('on-demand');
    expect(new Set(solved.map(s => `${s.sensor} ${s.frame}`))).toEqual(new Set(['LROC WAC LRO_LROCWAC_VIS']));
    expect(solved[0]!.et).toBeCloseTo((start + stop) / 2, 3);
    expect(notes).toContain('WAC framelet projection is not implemented.');
    expect(notes).toContain('at one instant, not that strip');
    expect(notes).toContain('Replay pose at mid-sequence from lro_bus_thinned.bc.');
    expect(notes).toContain('continuous over the sequence');
    expect(notes).not.toContain('NAC');
    expect(notes.includes('ultraviolet camera')).toBe(mode === 'uc');
  });

  it('replays the covered sample nearest the middle when the middle of a sequence is not covered', async () => {
    const mid = (start + stop) / 2;
    const { availability, notes, solved } = await inspect({ indexedAt: et => Math.abs(et - mid) > 60 }, wacRecord('wac.m1188536835cc'));
    expect(availability.replay).toBe('on-demand');
    expect(solved[0]!.et).toBeCloseTo(start + (stop - start) / 4, 3);
    expect(notes).toContain('Replay pose at the covered sample nearest mid-sequence (+218.97 s)');
  });

  it('does not move a NAC replay off mid-exposure', async () => {
    const mid = (Date.parse(record.startTime) + Date.parse(record.stopTime!)) / 2000;
    const { availability } = await inspect({ indexedAt: et => Math.abs(et - mid) > 1 });
    expect(availability.replay).toBe('none');
  });
});
