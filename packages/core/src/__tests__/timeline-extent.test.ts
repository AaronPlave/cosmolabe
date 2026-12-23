import { describe, expect, it } from 'vitest';
import { setKernelArchive, SpiceTrajectory, Universe, Body, type ArchiveIndex, type CoverageInterval, type MissionActivitySpec } from '../index.js';
import { timelineExtent } from '../timeline-extent.js';

const YEAR = 365.25 * 86_400;
const craft = (name: string, startTime: string, endTime: string, extra = {}) => ({ name, class: 'spacecraft', startTime, endTime, trajectory: { type: 'FixedPoint', position: [1, 0, 0] }, ...extra });
const activity = (id: string, start: number, end = start): MissionActivitySpec => ({
  version: 1, id, name: id, vehicle: 'Probe', body: 'Earth', kind: 'other', temporality: start === end ? 'instant' : 'interval', timeSystem: 'ET', start, end,
  provenance: { source: 'fixture', version: '1', authority: 'authored', timing: 'exact', limitations: 'Synthetic' },
}) as MissionActivitySpec;
/** A SPICE that only knows coverage. */
const engine = (coverage: Record<number, CoverageInterval[]>) => ({ bodn2c: () => null, spkcov: (id: number) => coverage[id] ?? [] }) as never;
const spiceBody = (name: string, classification: string, id: number, spice: never, props = {}) =>
  new Body({ name, classification, naifId: id, trajectory: new SpiceTrajectory(spice, String(id), '10', 'J2000'), ...props });

describe('what a timeline offers as the whole mission', () => {
  it('is the mission, not the years a planetary kernel covers around it', () => {
    // Thirteen years before launch and one after, as Clipper's planets are cut.
    const spice = engine({ 399: [{ start: -13 * YEAR, end: 11 * YEAR }], [-159]: [{ start: 0, end: 10 * YEAR }] });
    const bodies = [spiceBody('Earth', 'planet', 399, spice), spiceBody('Clipper', 'spacecraft', -159, spice)];
    expect(timelineExtent(bodies, [], [], [-13 * YEAR, 11 * YEAR], spice)).toEqual({ start: 0, end: 10 * YEAR, source: 'mission' });
    // A launch before the first position belongs to the mission.
    expect(timelineExtent(bodies, [{ start: -3600, end: -3600 }], [], undefined, spice)?.start).toBe(-3600);
  });

  it('does not depend on which kernels are loaded, or on what the scene states less exactly', () => {
    const spice = engine({ [-82]: [{ start: 4 * YEAR, end: 4.1 * YEAR }] });
    const cassini = spiceBody('Cassini', 'spacecraft', -82, spice);
    expect(timelineExtent([cassini], [], [], undefined, spice)).toMatchObject({ start: 4 * YEAR, end: 4.1 * YEAR });
    const index = { coverage: [{ start: 0, end: 2 * YEAR }, { start: 3 * YEAR, end: 20 * YEAR }] } as unknown as ArchiveIndex;
    setKernelArchive(spice, { ckIndex: () => undefined, spkIndex: (id: number) => (id === -82 ? index : undefined) });
    expect(timelineExtent([cassini], [], [], undefined, spice)).toMatchObject({ start: 0, end: 20 * YEAR });
    // The catalog's own existence window is the authority.
    const bounded = spiceBody('Cassini', 'spacecraft', -82, spice, { existsFrom: YEAR, existsUntil: 19 * YEAR });
    expect(timelineExtent([bounded], [], [], undefined, spice)).toMatchObject({ start: YEAR, end: 19 * YEAR });
  });

  it('reaches over every mission in the scene, in any order', () => {
    const u = new Universe(), items = [craft('A', '2004-01-01T00:00:00Z', '2005-01-01T00:00:00Z'), craft('B', '2010-01-01T00:00:00Z', '2012-01-01T00:00:00Z')];
    u.loadCatalog({ name: 'two', items });
    const reversed = new Universe();
    reversed.loadCatalog({ name: 'two', items: [...items].reverse() });
    const only = (name: string) => { const x = u.getBody(name)!; return [x.existsFrom, x.existsUntil]; };
    expect(u.getTimelineExtent()).toEqual({ start: only('A')[0], end: only('B')[1], source: 'mission' });
    expect(reversed.getTimelineExtent()).toEqual(u.getTimelineExtent());
  });

  it('works from activities alone, but not from one moment', () => {
    const u = new Universe();
    u.loadCatalog({ name: 'ops', activities: [activity('drive', 100, 200), activity('landing', 50)] });
    expect(u.getTimelineExtent()).toEqual({ start: 50, end: 200, source: 'mission' });
    u.loadCatalog({ name: 'ops', activities: [activity('landing', 50)] });
    expect(u.getTimelineExtent()).toMatchObject({ source: 'coverage' });
  });

  it('keeps data coverage for a scene with no mission', () => {
    const spice = engine({ 399: [{ start: -150 * YEAR, end: 150 * YEAR }] });
    expect(timelineExtent([spiceBody('Earth', 'planet', 399, spice)], [], [], [-150 * YEAR, 150 * YEAR], spice)).toEqual({ start: -150 * YEAR, end: 150 * YEAR, source: 'coverage' });
    expect(new Universe().getTimelineExtent()).toBeUndefined();
  });

  it('takes a declared extent over all of it, forgets it with its catalog, and refuses a bad one', () => {
    const u = new Universe(), items = [craft('A', '2004-01-01T00:00:00Z', '2005-01-01T00:00:00Z')];
    u.loadCatalog({ name: 'x', items, missionExtent: { start: '2003-01-01T00:00:00Z', end: '2006-01-01T00:00:00Z' } });
    const a = u.getBody('A')!;
    expect(u.getTimelineExtent()?.source).toBe('declared');
    expect(u.getTimelineExtent()!.start).toBeLessThan(a.existsFrom!);
    u.loadCatalog({ name: 'x', items });
    expect(u.getTimelineExtent()).toEqual({ start: a.existsFrom, end: a.existsUntil, source: 'mission' });
    for (const missionExtent of [{ start: '2006-01-01T00:00:00Z', end: '2003-01-01T00:00:00Z' }, { start: 'soon', end: 5 }, {}]) {
      expect(() => u.loadCatalog({ name: 'bad', missionExtent } as never)).toThrow(/missionExtent/);
    }
  });

  it('leaves the data range that exports use alone', () => {
    const u = new Universe();
    u.loadCatalog({ name: 'x', missionExtent: { start: 0, end: 1000 }, activities: [activity('drive', 100, 200)] });
    expect(u.getTimeRange()).toEqual([100, 200]);
  });
});
