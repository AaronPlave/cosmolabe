import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ObservationArchiveProvider } from '../../embed-api';
import { validateArchiveQuery } from '../observation-archives';
import { opusArchive } from '../observation-archives/opus';
import { cornerRegion, pointRegion, regionOutline, validRegion } from '../observation-search-region';

describe('archive search regions from body-fixed picks', () => {
  it('draws the shorter way across the 0°/360° seam, whichever corner is first', () => {
    const a = { lon: 355, lat: -10 }, b = { lon: 5, lat: 12 };
    for (const region of [cornerRegion(a, b), cornerRegion(b, a)]) {
      expect(region).toEqual({ west: 355, east: 5, south: -10, north: 12 });
      expect(validRegion(region)).toBe(true);
    }
  });

  it('keeps an ordinary rectangle eastward from its western corner', () => {
    expect(cornerRegion({ lon: 120, lat: 30 }, { lon: 100, lat: 10 })).toEqual({ west: 100, east: 120, south: 10, north: 30 });
  });

  it('spans every longitude when a corner reaches a pole', () => {
    expect(cornerRegion({ lon: 10, lat: 80 }, { lon: 200, lat: 90 })).toEqual({ west: 0, east: 360, south: 80, north: 90 });
  });

  it('widens a degenerate side so the bounds stay valid', () => {
    const region = cornerRegion({ lon: 40, lat: 5 }, { lon: 40, lat: 5 });
    expect(validRegion(region)).toBe(true);
    expect(region.east - region.west).toBeCloseTo(0.02);
    expect(region.north - region.south).toBeCloseTo(0.02);
  });

  it('pads a point by equal ground distance and turns into a polar cap near a pole', () => {
    const equator = pointRegion({ lon: 0.1, lat: 0 });
    expect(equator.west).toBeCloseTo(359.7);
    expect(equator.east).toBeCloseTo(0.5);
    const high = pointRegion({ lon: 90, lat: 60 });
    expect(high.east - high.west).toBeCloseTo(1.6);
    const cap = pointRegion({ lon: 30, lat: 89.8 });
    expect(cap).toMatchObject({ west: 0, east: 360, north: 90 });
    expect(cap.south).toBeCloseTo(89.4);
  });

  it('outlines a seam-crossing region eastward through 360°, without polar edges', () => {
    const [south, north, west, east] = regionOutline({ west: 350, east: 10, south: -5, north: 5 }, 5);
    expect(south!.map(([lon]) => lon)).toEqual([350, 355, 0, 5, 10]);
    expect(north!.every(([, lat]) => lat === 5)).toBe(true);
    expect(west!.every(([lon]) => lon === 350)).toBe(true);
    expect(east!.every(([lon]) => lon === 10)).toBe(true);
    expect(regionOutline({ west: 0, east: 360, south: 80, north: 90 })).toHaveLength(1);
  });
});

describe('all-target archive search', () => {
  afterEach(() => vi.unstubAllGlobals());
  const provider = { id: 'p', name: 'Cassini ISS', targets: ['Enceladus'], supportsAllTargets: true } as unknown as ObservationArchiveProvider;

  it('requires a supporting provider and a time range or product, without body-specific filters', () => {
    const q = { target: '', allTargets: true, offset: 0 };
    expect(() => validateArchiveQuery({ ...provider, supportsAllTargets: false }, { ...q, start: 'a', end: 'b' })).toThrow(/one target at a time/);
    expect(() => validateArchiveQuery(provider, q)).toThrow(/UTC range or a product ID/);
    expect(() => validateArchiveQuery(provider, { ...q, start: '2009-01-01', end: '2009-01-02', maxResolutionM: 10 })).toThrow(/single target/);
    expect(() => validateArchiveQuery(provider, { ...q, start: '2009-01-01', end: '2009-01-02',
      region: { west: 0, east: 10, south: 0, north: 10 } })).toThrow(/single target/);
    expect(() => validateArchiveQuery(provider, { ...q, start: '2009-01-01', end: '2009-01-02' })).not.toThrow();
    expect(() => validateArchiveQuery(provider, { ...q, product: 'co-iss-n1' })).not.toThrow();
  });

  it('asks OPUS for the time range without a target and keeps each record’s archive target', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return Response.json(url.includes('/data.json') ? {
        available: 2, columns: ['OPUS ID', 'Observation Start Time', 'Observation Stop Time', 'Intended Target Name(s)', 'Instrument Name', 'Multiple Target List'],
        page: [['co-iss-n1', '2009-11-21 02:00:00.000', '2009-11-21 02:00:01.000', 'Enceladus', 'Cassini ISS', 'Enceladus'],
          ['co-iss-n2', '2009-11-21 02:10:00.000', '2009-11-21 02:10:01.000', 'Saturn', 'Cassini ISS', 'Rhea,Saturn']],
      } : { data: [] });
    }));
    const opus = opusArchive({ instrument: 'Cassini ISS', productId: /^co-iss/, surfaceColumns: true });
    const result = await opus.search({ target: '', allTargets: true, start: '2009-11-21T00:00:00', end: '2009-11-22T00:00:00', offset: 0 },
      new AbortController().signal);
    const search = new URL(urls[0]!).searchParams;
    expect(search.has('target')).toBe(false);
    expect(search.has('surfacegeometrytargetname')).toBe(false);
    expect(search.get('time1')).toBe('2009-11-21T00:00:00');
    expect(result.records.map(record => record.target)).toEqual(['Enceladus', 'Saturn']);
    expect(result.records.map(record => record.surfaceTargets)).toEqual([['Enceladus'], ['Rhea', 'Saturn']]);
    expect(result.total).toBe(2);
  });
});

describe('region pick pointer mode', () => {
  it('is cancelled by the Point Probe and by another claim, and Escape reaches it', async () => {
    const { claimRegionPick, cancelRegionPick, escapeRegionPick, releaseRegionPick } = await import('../observation-region-pick');
    const { setProbeActive } = await import('../viewer-state.svelte');
    let stopped = 0, escaped = 0;
    const mode = { escape: () => { escaped++; return true; }, stop: () => { stopped++; releaseRegionPick(mode); } };
    claimRegionPick(mode);
    expect(escapeRegionPick()).toBe(true);
    expect(escaped).toBe(1);
    setProbeActive(true);
    setProbeActive(false);
    expect(stopped).toBe(1);
    expect(cancelRegionPick()).toBe(false);
    expect(escapeRegionPick()).toBe(false);
    claimRegionPick(mode);
    const other = { escape: () => true, stop: () => releaseRegionPick(other) };
    claimRegionPick(other);
    expect(stopped).toBe(2);
    expect(cancelRegionPick()).toBe(true);
  }, 60_000);
});
