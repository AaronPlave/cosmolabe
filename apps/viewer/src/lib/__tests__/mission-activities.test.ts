import { describe, expect, it } from 'vitest';
import { parseMissionActivities, adjacentActivity } from '@cosmolabe/core';
import { readFileSync } from 'node:fs';
import { eventCalloutLines, eventSceneAnnotationLines } from '../event-query';
import { activityEvent, activitySeries, activityLayout, laneColor, summaryActivities, visibleActivityMarks } from '../mission-activities';
const catalog = (name: string) => JSON.parse(readFileSync(new URL(`../../../test-catalogs/${name}.json`, import.meta.url), 'utf8'));

describe('mission activities independent of trajectory storage', () => {
  it('imports all 72 flights with original event epochs, including flights with zero published speed', () => {
    const records = parseMissionActivities(catalog('ingenuity-jezero').activities);
    const index = JSON.parse(readFileSync(new URL('../../../test-catalogs/data/ingenuity/flights_index.json', import.meta.url), 'utf8'));
    expect(records).toHaveLength(72);
    records.forEach((a,i) => {
      expect([a.start,a.end]).toEqual([index[i].etStart,index[i].etEnd]);
      expect(a.provenance.authority).toBe('estimated');
    });
  });
  it('uses authored MoonFall semantic labels, not arbitrary waypoint segments', () => {
    const records = parseMissionActivities(catalog('moonfall-shackleton').activities);
    expect(records.filter(a=>a.kind==='hop')).toHaveLength(12);
    expect(records.filter(a=>a.kind==='landing')).toHaveLength(12);
    expect(new Set(records.map(a=>a.vehicle)).size).toBe(4);
    expect(records.find(a=>a.name==='PSR floor sample run')?.provenance.authority).toBe('authored');
    const landing = records.find(a=>a.kind==='landing')!;
    expect(activityEvent(landing)).toMatchObject({temporality:'instant',et:landing.start});
  });
  it('labels actual Curiosity drive reports as bounded date windows with unknown duration', () => {
    const records = parseMissionActivities(catalog('msl-dingo-gap').activities);
    expect(records).toHaveLength(2);
    const event = activityEvent(records[0]);
    expect(eventCalloutLines(event, { utc: String }).join(' ')).toContain('duration unknown');
    expect(eventSceneAnnotationLines(event).join(' ')).toContain('duration unknown');
    expect(records.every(a=>a.provenance.timing==='bounded' && a.provenance.limitations.includes('duration are unknown'))).toBe(true);
  });
  it('groups simultaneous flight/drive and a manual descent without a trajectory or object', () => {
    const fixture = catalog('fixtures/mission-activities');
    const records = parseMissionActivities(fixture.activities);
    expect(activitySeries(records).map(s=>s.label)).toEqual(['flight','drive','descent','landing']);
    expect(records.filter(a=>a.start<=672089550 && a.end>=672089550)).toHaveLength(3);
    expect(fixture.items.some((b: {name: string})=>b.name===records[2].vehicle)).toBe(false);
  });
  it('represents seven coincident activities with four rows and an exact overflow picker group', () => {
    const source = parseMissionActivities(catalog('fixtures/mission-activities').activities)[0];
    const records = Array.from({length:7},(_,i)=>({...source,id:`overlap:${i}`,start:0,end:100}));
    const marks = visibleActivityMarks(activityLayout(records),0,100);
    expect(marks).toHaveLength(4);
    expect(marks.map(m=>m.row)).toEqual([0,1,2,3]);
    expect(marks[3]).toMatchObject({count:4,windowStart:0,windowEnd:100});
    expect(marks.flatMap(m=>m.members!.map(a=>a.id))).toEqual(records.map(a=>a.id));
  });
  it('marks a group failed when any activity in it failed, so a failure is never hidden', () => {
    const source = parseMissionActivities(catalog('fixtures/mission-activities').activities)[0];
    const instant = (id: string, failed = false) => ({...source,id,temporality:'instant' as const,start:50,end:50,...(failed ? {outcome:{status:'failed' as const}} : {})});
    const [mixed] = visibleActivityMarks(activityLayout([instant('ok'), instant('bad', true)]),0,100);
    expect(mixed).toMatchObject({count:2, failed:true});
    const [clean] = visibleActivityMarks(activityLayout([instant('a'), instant('b')]),0,100);
    expect(clean).toMatchObject({count:2, failed:false});
    const dense = Array.from({length:300},(_,i)=>instant(`d${i}`, i===7));
    expect(visibleActivityMarks(activityLayout(dense),0,100).find(m=>m.count>1)).toMatchObject({failed:true});
  });
  it('keeps nested overflow intervals covered until the longest interval ends', () => {
    const source = parseMissionActivities(catalog('fixtures/mission-activities').activities)[0];
    const records = [[0,100],[0,100],[0,100],[0,100],[1,10],[20,30],[110,120]].map(([start,end],i)=>({...source,id:`nested:${i}`,start,end}));
    const marks = visibleActivityMarks(activityLayout(records),0,120);
    const group = marks.find(m=>m.count>1)!;
    expect(group).toMatchObject({count:3,windowStart:0,windowEnd:100});
    expect(group.members?.map(a=>a.id)).toEqual(['nested:3','nested:4','nested:5']);
    expect(marks.reduce((n,m)=>n+m.count,0)).toBe(records.length);
  });
  it('bounds visible density and exact navigation for long overlapping missions', () => {
    const source = parseMissionActivities(catalog('fixtures/mission-activities').activities)[0];
    const records = Array.from({length:10000},(_,i)=>({...source,id:`a${String(i).padStart(5,'0')}`,start:i*2,end:i*2+30}));
    const before = performance.now();
    const layout = activityLayout(records);
    const marks = visibleActivityMarks(layout,0,20000);
    for(let i=0;i<10000;i++) expect(adjacentActivity(records,i,1)).toBeDefined();
    const elapsed = performance.now()-before;
    expect(marks.length).toBeLessThanOrEqual(200);
    expect(marks.reduce((n,m)=>n+m.count,0)).toBe(10000);
    expect(marks[0]).toMatchObject({count:50, windowStart:0, windowEnd:100});
    expect(marks.at(-1)).toMatchObject({windowStart:19900, windowEnd:20000});
    expect(Math.max(...layout.map(m=>m.row))).toBe(3);
    console.info(`Activity benchmark: 10000 records, layout+density+10000 binary seeks ${elapsed.toFixed(1)} ms`);
  });
  it('lays out host-grouped lanes, summarizes operations without phases, and targets the referenced object', () => {
    const at = (id: string, kind: string, group: string | undefined, start: number, objects?: string[]) => ({
      version: 1, id, name: id, vehicle: 'SC-01', body: 'Earth', kind, group, temporality: 'interval', timeSystem: 'ET', start, end: start + 60,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'estimated', limitations: 'test' },
      ...(objects ? { references: { objects } } : {}),
    });
    const records = parseMissionActivities([
      at('nadir', 'phase', 'Attitude', 0), at('image', 'other', 'Payload', 10, ['SC-01', 'Nile Delta']),
      at('downlink', 'other', 'Comms', 100, ['Weilheim']), at('sun', 'phase', 'Attitude', 200), at('legacy', 'phase', undefined, 300),
    ]);
    expect(activitySeries(records).map(s => s.label)).toEqual(['Attitude', 'Payload', 'Comms', 'phase']);
    expect(summaryActivities(records).map(a => a.id)).toEqual(['image', 'downlink']);
    expect(summaryActivities(records.filter(a => a.kind === 'phase')).map(a => a.id)).toEqual(['nadir', 'sun', 'legacy']);
    expect(activityEvent(records[1]).bodies).toEqual({ observer: 'SC-01', target: 'Nile Delta' });
    expect(activityEvent(records[0]).bodies).toEqual({ observer: 'SC-01' });
    const [attitude, payload, comms] = activitySeries(records);
    expect(laneColor(attitude.items, attitude.label)).toBe('#8a96a8');
    expect(laneColor(payload.items, payload.label)).not.toBe(laneColor(attitude.items, attitude.label));
    expect(laneColor(payload.items, payload.label)).toBe(laneColor(payload.items, 'Payload'));
    expect(laneColor(comms.items, comms.label)).not.toBe(laneColor(payload.items, payload.label));
  });
  it('keeps touching intervals on one row, and coincident instants apart', () => {
    const span = (id: string, start: number, end: number) => ({
      version: 1, id, name: id, vehicle: 'SC-01', body: 'Earth', kind: 'phase', temporality: start === end ? 'instant' : 'interval', timeSystem: 'ET', start, end,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'estimated', limitations: 'test' },
    });
    const rows = (specs: ReturnType<typeof span>[]) => activityLayout(parseMissionActivities(specs)).map(m => m.row);
    expect(rows([span('nadir', 0, 100), span('gap', 100, 228), span('nadir2', 228, 300)])).toEqual([0, 0, 0]);
    expect(rows([span('a', 0, 100), span('b', 50, 150)])).toEqual([0, 1]);
    expect(rows([span('x', 10, 10), span('y', 10, 10)])).toEqual([0, 1]);
  });
  it('keeps each vehicle\'s lanes together', () => {
    const at = (id: string, vehicle: string, group: string, start: number) => ({
      version: 1, id, name: id, vehicle, body: 'Earth', kind: 'other', group, temporality: 'interval', timeSystem: 'ET', start, end: start + 1,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'estimated', limitations: 'test' },
    });
    const records = parseMissionActivities([at('a', 'SC-01', 'Attitude', 0), at('b', 'SC-02', 'Attitude', 1), at('c', 'SC-02', 'Payload', 2), at('d', 'SC-01', 'Payload', 3)]);
    expect(activitySeries(records).map(s => `${s.body} ${s.label}`)).toEqual(['SC-01 Attitude', 'SC-01 Payload', 'SC-02 Attitude', 'SC-02 Payload']);
  });

  describe('marks at operational scale', () => {
    const act = (id: string, start: number, end = start, extra: Record<string, unknown> = {}) => ({
      version: 1, id, name: id, vehicle: 'SC-01', body: 'Earth', kind: 'other', group: 'Payload',
      temporality: end === start ? 'instant' : 'interval', timeSystem: 'ET', start, end,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'exact', limitations: 'test' }, ...extra,
    });
    const marks = (specs: ReturnType<typeof act>[], min: number, max: number, width = 1000) =>
      visibleActivityMarks(activityLayout(parseMissionActivities(specs)), min, max, 200, width);

    it('keeps an aborted interval and the next one separate, at their true times, the label inside its own bar', () => {
      const m = marks([act('Acquire site A', 0, 30, { outcome: { status: 'failed', reason: 'Imager fault' } }), act('Acquire site A again', 40, 60)], 0, 60);
      expect(m.map(k => [k.item.id, k.row, k.windowStart, k.windowEnd, k.count])).toEqual([['Acquire site A', 0, 0, 30, 1], ['Acquire site A again', 0, 40, 60, 1]]);
      expect(m[0].item.outcome).toEqual({ status: 'failed', reason: 'Imager fault' });
      expect(m.every(k => k.labelRoom === undefined)).toBe(true);
    });
    it('puts a narrow failed mark\'s name beside it only up to the next mark', () => {
      const m = marks([act('Acquire site A', 0, 3, { outcome: { status: 'failed' } }), act('Acquire site A again', 40, 60)], 0, 300);
      // 1000px over 300s: the first bar is 10px, the next starts at 133px.
      expect(m[0].labelRoom).toBeGreaterThanOrEqual(56);
      expect(m[0].labelRoom! + 10 + 8).toBeLessThanOrEqual(133.4);
      expect(marks([act('Acquire site A', 0, 3), act('B', 12, 60)], 0, 600)[0].labelRoom).toBeUndefined();
    });
    it('draws an instant as a point with its name beside it when there is room, and not past the axis end', () => {
      const [k] = marks([act('Fault', 50)], 0, 100);
      expect(k).toMatchObject({ point: true, count: 1 });
      expect(k.labelRoom).toBeGreaterThan(0);
      const [edge] = marks([act('Fault near the end', 99.5)], 0, 100);
      expect(edge.labelRoom).toBeUndefined();
    });
    it('merges coincident and nearly coincident events into one point on one row, members intact', () => {
      const specs = [act('f1', 50), act('f2', 50), act('f3', 50), act('f4', 50), act('f5', 50.2), act('later', 80)];
      const m = marks(specs, 0, 100);
      expect(m).toHaveLength(2);
      expect(m[0]).toMatchObject({ point: true, count: 5, row: 0 });
      expect(m[0].members!.map(a => a.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
      expect(Math.max(...m.map(k => k.row))).toBe(0);
    });
    it('separates close events again when zoomed in', () => {
      const specs = [act('f1', 50), act('f5', 50.2)];
      expect(marks(specs, 0, 100)).toHaveLength(1);
      expect(marks(specs, 49, 51).map(k => k.count)).toEqual([1, 1]);
    });
    it('groups many short commands that would overlap at a broad window, and lists them all when narrow', () => {
      const specs = Array.from({ length: 6 }, (_, i) => act(`cmd${i}`, 100 + i, 100.5 + i));
      const broad = marks(specs, 0, 3600);
      expect(broad).toHaveLength(1);
      expect(broad[0]).toMatchObject({ point: true, count: 6 });
      const narrow = marks(specs, 99, 107);
      expect(narrow.map(k => k.count)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(narrow.every(k => !k.point)).toBe(true);
    });
    it('keeps marks that start before or end after the window', () => {
      const m = marks([act('before', -10, 5), act('after', 95, 120)], 0, 100);
      expect(m.map(k => k.item.id)).toEqual(['before', 'after']);
    });
    it('rejects an outcome it does not know', () => {
      expect(() => parseMissionActivities([act('x', 0, 1, { outcome: { status: 'aborted' } })])).toThrow('invalid outcome');
    });
  });
});

