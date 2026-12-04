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
  it('lays out and colors host-grouped lanes', () => {
    const at = (id: string, kind: string, group: string | undefined, start: number) => ({
      version: 1, id, name: id, vehicle: 'SC-01', body: 'Earth', kind, group, temporality: 'interval', timeSystem: 'ET', start, end: start + 60,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'estimated', limitations: 'test' },
    });
    const records = parseMissionActivities([
      at('nadir', 'phase', 'Attitude', 0), at('image', 'other', 'Payload', 10),
      at('downlink', 'other', 'Comms', 100), at('sun', 'phase', 'Attitude', 200), at('legacy', 'phase', undefined, 300),
    ]);
    expect(activitySeries(records).map(s => s.label)).toEqual(['Attitude', 'Payload', 'Comms', 'phase']);
    const [attitude, payload, comms] = activitySeries(records);
    expect(laneColor(attitude.items, attitude.label)).toBe('#8a96a8');
    expect(laneColor(payload.items, payload.label)).not.toBe(laneColor(attitude.items, attitude.label));
    expect(laneColor(payload.items, payload.label)).toBe(laneColor(payload.items, 'Payload'));
    expect(laneColor(comms.items, comms.label)).not.toBe(laneColor(payload.items, payload.label));
  });
  it('keeps phases from mixed and phase-only vehicles in the summary by default', () => {
    const [flight, drive, descent, landing] = parseMissionActivities(catalog('fixtures/mission-activities').activities);
    const records = [
      flight,
      { ...drive, vehicle: flight.vehicle, kind: 'phase' as const, showInSummary: true },
      { ...descent, vehicle: drive.vehicle, kind: 'phase' as const },
      { ...landing, showInSummary: false },
    ];
    expect(summaryActivities(records)).toEqual(records.slice(0, 3));
    expect(summaryActivities(records.slice(1, 3))).toEqual(records.slice(1, 3));
    expect(activitySeries(records).flatMap(s => s.items)).toContain(records[3]);
  });
  it('uses a declared target independently of contextual object references', () => {
    const [flight] = parseMissionActivities(catalog('fixtures/mission-activities').activities);
    const references = { objects: ['Relay', 'Imaging site', 'Instrument'] };
    expect(activityEvent({ ...flight, references }).bodies).toEqual({ observer: flight.vehicle });
    expect(activityEvent({ ...flight, references, target: 'Imaging site' }).bodies).toEqual({
      observer: flight.vehicle, target: 'Imaging site',
    });
    expect(references.objects).toEqual(['Relay', 'Imaging site', 'Instrument']);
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
    expect(rows([span('x', 10, 10), span('a', 10, 20)])).toEqual([0, 1]);
    const background = [span('a', 0, 100), span('b', 0, 100), span('c', 0, 100)];
    const layout = activityLayout(parseMissionActivities([...background, span('d', 1, 10), span('e', 10, 20)]));
    expect(visibleActivityMarks(layout, 0, 100).map(m => m.count)).toEqual([1, 1, 1, 1, 1]);
  });
  it('keeps each vehicle\'s lanes together', () => {
    const at = (id: string, vehicle: string, group: string, start: number) => ({
      version: 1, id, name: id, vehicle, body: 'Earth', kind: 'other', group, temporality: 'interval', timeSystem: 'ET', start, end: start + 1,
      provenance: { source: 'test', version: '1', authority: 'observed', timing: 'estimated', limitations: 'test' },
    });
    const records = parseMissionActivities([at('a', 'SC-01', 'Attitude', 0), at('b', 'SC-02', 'Attitude', 1), at('c', 'SC-02', 'Payload', 2), at('d', 'SC-01', 'Payload', 3)]);
    expect(activitySeries(records).map(s => `${s.items[0].vehicle} ${s.label}`)).toEqual(['SC-01 Attitude', 'SC-01 Payload', 'SC-02 Attitude', 'SC-02 Payload']);
  });
});
