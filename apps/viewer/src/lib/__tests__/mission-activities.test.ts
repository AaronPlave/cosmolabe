import { describe, expect, it } from 'vitest';
import { parseMissionActivities, adjacentActivity } from '@cosmolabe/core';
import { readFileSync } from 'node:fs';
import { eventCalloutLines, eventSceneAnnotationLines } from '../event-query';
import { activityChoiceTimes, activityDuration, activityEvent, activityMarkLabel, activitySeries, activityLayout, clusterPx, laneColor, visibleActivityMarks, MIN_BAR_PX, type ActivityMark } from '../mission-activities';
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
    expect(marks.flatMap(m=>m.members.map(a=>a.id))).toEqual(records.map(a=>a.id));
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
    expect(group.members.map(a=>a.id)).toEqual(['nested:3','nested:4','nested:5']);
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
      // Near the axis end there is no room after it: the name runs before it instead.
      const [edge] = marks([act('Fault near the end', 99.5)], 0, 100);
      expect(edge).toMatchObject({ labelSide: 'end' });
      expect(edge.labelLeft! + edge.labelRoom!).toBeLessThanOrEqual(edge.left);
    });
    it('merges coincident and nearly coincident events into one point on one row, members intact', () => {
      const specs = [act('f1', 50), act('f2', 50), act('f3', 50), act('f4', 50), act('f5', 50.2), act('later', 80)];
      const m = marks(specs, 0, 100);
      expect(m).toHaveLength(2);
      expect(m[0]).toMatchObject({ point: true, count: 5, row: 0 });
      expect(m[0].members.map(a => a.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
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
    it('keeps consecutive phases on one row at any window edge, with no phantom bar', () => {
      const phase = (id: string, start: number, end: number) => act(id, start, end, { kind: 'phase' });
      const specs = [phase('Cruise', 0, 1000), phase('Prime', 1000, 2000), phase('Equinox', 2000, 3000)];
      // A sub-pixel sliver of Cruise at the left edge, a pixel, an exact boundary, a tiny window.
      for (const [min, max] of [[999.9, 1500], [999, 1500], [1000, 1500], [1999.999, 2000.001], [500, 2500]] as const) {
        const m = marks(specs, min, max);
        expect(m.every(k => k.row === 0), `${min}–${max}`).toBe(true);
        expectDrawable(m, parseMissionActivities(specs), min, max, 1000);
      }
      // A phase ending exactly where the window starts is not drawn.
      expect(marks(specs, 1000, 1500).map(k => k.item.id)).toEqual(['Prime']);
      // The sliver is drawn at its true width, flagged for its wider hit area.
      const sliver = marks(specs, 999.9, 1500).find(k => k.item.id === 'Cruise')!;
      expect(sliver).toMatchObject({ left: 0, sliver: true });
      expect(sliver.width).toBeLessThan(MIN_BAR_PX);
    });
    it('labels a bar inside only when its whole name fits, never a clipped letter', () => {
      const m = marks([act('Saturn Orbit Insertion', 100, 104), act('Long phase name here', 400, 900)], 0, 1000);
      expect(m.find(k => k.item.id === 'Long phase name here')).toMatchObject({ insideLabel: true });
      const narrow = m.find(k => k.item.id === 'Saturn Orbit Insertion')!;
      expect(narrow.insideLabel).toBeUndefined();
      expect(narrow.labelRoom).toBeDefined();
    });
    it('keeps marks that start before or end after the window', () => {
      const m = marks([act('before', -10, 5), act('after', 95, 120)], 0, 100);
      expect(m.map(k => k.item.id)).toEqual(['before', 'after']);
    });
    /** What the timeline draws: nothing overlaps on a row, names stay in their room, every record is listed once. */
    const expectDrawable = (m: ActivityMark[], records: { id: string; start: number; end: number }[], min: number, max: number, width: number) => {
      // An instant at either edge is in the window; an interval only touching it is not.
      const visible = records.filter(a => a.end === a.start ? a.end >= min && a.start <= max : a.end > min && a.start < max).map(a => a.id).sort();
      expect(m.flatMap(k => k.members.map(a => a.id)).sort()).toEqual(visible);
      for (const k of m) {
        expect(k.count).toBe(k.members.length);
        expect(k.row).toBeGreaterThanOrEqual(0);
        expect(k.row).toBeLessThan(4);
        // A bar is drawn at its true clipped width (a sliver is drawn a pixel wide, with an invisible hit area).
        expect(k.width).toBeGreaterThanOrEqual(k.point && k.count > 1 ? clusterPx(k.count) - 1e-9 : k.sliver ? 0 : MIN_BAR_PX - 1e-9);
        // Every mark is drawn (and clickable) whole inside the axis, whatever its true time bounds.
        expect(k.left, `${k.item.id} left`).toBeGreaterThanOrEqual(-1e-9);
        expect(k.left + k.width, `${k.item.id} right`).toBeLessThanOrEqual(width + 1e-9);
        if (k.labelRoom !== undefined) {
          if (k.labelSide === 'end') expect(k.labelLeft! + k.labelRoom).toBeLessThanOrEqual(k.left + 1e-9);
          else expect(k.labelLeft!).toBeGreaterThanOrEqual(k.left + k.width);
          expect(k.labelLeft!).toBeGreaterThanOrEqual(-1e-9);
          expect(k.labelLeft! + k.labelRoom).toBeLessThanOrEqual(width + 1e-9);
        }
      }
      for (let row = 0; row < 4; row++) {
        const onRow = m.filter(k => k.row === row).sort((a, b) => a.left - b.left);
        // Each mark with its label, on either side, as one box: no two boxes on a row overlap.
        const box = (k: ActivityMark) => k.labelRoom === undefined ? [k.left, k.left + k.width]
          : k.labelSide === 'end' ? [k.labelLeft!, k.left + k.width] : [k.left, k.labelLeft! + k.labelRoom];
        for (let i = 1; i < onRow.length; i++) {
          const prev = onRow[i - 1];
          expect(box(prev)[1], `row ${row}: ${prev.item.id} reaches ${onRow[i].item.id}`).toBeLessThanOrEqual(box(onRow[i])[0] + 1e-9);
        }
      }
    };
    it('merges neighbouring groups whose counted markers would overlap', () => {
      // Two pairs 14px apart: each pair alone is a group, but two 18px markers there would overlap.
      const specs = [act('a1', 10), act('a2', 10.05), act('b1', 11.4), act('b2', 11.45)];
      const m = marks(specs, 0, 100);
      expect(m).toHaveLength(1);
      expect(m[0]).toMatchObject({ point: true, count: 4 });
      expectDrawable(m, parseMissionActivities(specs), 0, 100, 1000);
      // Far enough apart, they stay two groups.
      expect(marks([act('a1', 10), act('a2', 10.05), act('b1', 13), act('b2', 13.05)], 0, 100).map(k => k.count)).toEqual([2, 2]);
    });
    it('puts a group on a row its drawn extent is free on, not on a member\'s earlier row', () => {
      // A long bar on row 0 under a burst of faults: the burst goes to row 1, never onto the bar.
      const specs = [act('pass', 0, 100), act('f1', 50), act('f2', 50.1), act('f3', 50.2)];
      const m = marks(specs, 0, 100);
      expect(m.map(k => [k.item.id, k.row, k.count])).toEqual([['pass', 0, 1], ['f1', 1, 3]]);
      expectDrawable(m, parseMissionActivities(specs), 0, 100, 1000);
    });
    it('stacks short bars by their drawn width, and keeps them on the axis at the window edges', () => {
      // At 1000px over an hour, 1s bars 2s apart are drawn 5px wide, 0.55px apart: they cannot share a row.
      const specs = [act('s1', 10, 11), act('s2', 12, 13), act('edge-in', -30, 0.5), act('edge-out', 3599.5, 3700), act('i0', 0), act('i1', 3600)];
      const m = marks(specs, 0, 3600);
      expectDrawable(m, parseMissionActivities(specs), 0, 3600, 1000);
      // A group at either edge is kept whole on the axis, its count readable.
      for (const k of m.filter(k => k.count > 1)) { expect(k.left).toBeGreaterThanOrEqual(0); expect(k.left + k.width).toBeLessThanOrEqual(1000); }
      expect(m.find(k => k.members.some(a => a.id === 'edge-in'))!.left).toBe(0);
    });
    it('keeps lone instants and intervals touching either edge whole on the axis, at any width', () => {
      for (const width of [1000, 120, 24]) {
        const specs = [act('start-instant', 0), act('end-instant', 100), act('ends-at-start', -5, 0), act('starts-at-end', 100, 130)];
        const records = parseMissionActivities(specs);
        const m = marks(specs, 0, 100, width);
        expectDrawable(m, records, 0, 100, width);
        expect(m.flatMap(k => k.members).map(a => a.id).sort()).toEqual(['end-instant', 'start-instant']);
      }
      // An interval only touching the window is not drawn: no phantom bar.
      expect(marks([act('starts-at-end', 100, 130)], 0, 100)).toEqual([]);
      expect(marks([act('ends-at-start', -5, 0)], 0, 100)).toEqual([]);
      const [instant] = marks([act('end-instant', 100)], 0, 100);
      expect(instant.left + instant.width).toBeLessThanOrEqual(1000);
    });
    it('stays drawable on any mix of intervals and instants, window and axis width', () => {
      let seed = 7;
      const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
      for (let trial = 0; trial < 300; trial++) {
        const n = 1 + Math.floor(rand() * 60);
        const specs = Array.from({ length: n }, (_, i) => {
          const start = -20 + rand() * 140;
          const kind = rand();
          const end = kind < 0.35 ? start : start + (kind < 0.7 ? rand() * 2 : rand() * 60);
          return act(`r${i}`, start, end, rand() < 0.2 ? { outcome: { status: 'failed' } } : {});
        });
        const width = 80 + Math.floor(rand() * 1200);
        const records = parseMissionActivities(specs);
        const m = visibleActivityMarks(activityLayout(records), 0, 100, 200, width);
        expectDrawable(m, records, 0, 100, width);
        expect(m.reduce((s, k) => s + k.failedCount, 0)).toBe(m.flatMap(k => k.members).filter(a => a.outcome?.status === 'failed').length);
      }
    });
    it('bounds a dense window to bins that fit the axis without overlapping', () => {
      const specs = Array.from({ length: 400 }, (_, i) => act(`c${i}`, i * 0.25, i * 0.25 + 0.1));
      const m = marks(specs, 0, 100, 300);
      expect(m.length).toBeLessThanOrEqual(300 / MIN_BAR_PX);
      expect(m.reduce((s, k) => s + k.count, 0)).toBe(400);
      const byLeft = [...m].sort((a, b) => a.left - b.left);
      for (let i = 1; i < byLeft.length; i++) expect(byLeft[i - 1].left + byLeft[i - 1].width).toBeLessThanOrEqual(byLeft[i].left + 1e-9);
      expect(m.every(k => k.width >= MIN_BAR_PX)).toBe(true);
      // Each bin keeps exactly its members, so it can always be inspected.
      expect(m.flatMap(k => k.members.map(a => a.id)).sort()).toEqual(specs.map(a => a.id).sort());
      expect(m.filter(k => k.count > 1).every(k => k.zoom)).toBe(true);
    });
    it('opens a dense bin\'s members once zooming cannot separate them', () => {
      // 300 copies of one command within half a second: no window holds fewer than 300.
      const specs = Array.from({ length: 300 }, (_, i) => ({ ...act('Heartbeat', 50 + i / 600), id: `hb${i}` }));
      const wide = marks(specs, 0, 3600);
      expect(wide).toHaveLength(1);
      expect(wide[0]).toMatchObject({ count: 300, zoom: false });
      expect(wide[0].members.map(a => a.id)).toEqual(specs.map(a => a.id));
      expect(activityMarkLabel(wide[0])).toBe('Choose among 300 overlapping activities');
      // Spread over minutes, a bin still zooms; at the minimum window it lists its members instead.
      const minutes = Array.from({ length: 1000 }, (_, i) => act(`m${i}`, i * 0.2));
      expect(marks(minutes, 0, 3600).every(k => k.count === 1 || k.zoom)).toBe(true);
      const spread = Array.from({ length: 300 }, (_, i) => act(`s${i}`, i * 0.006));
      const narrowest = visibleActivityMarks(activityLayout(parseMissionActivities(spread)), 0, 2, 200, 1000, 2);
      expect(narrowest.length).toBeLessThanOrEqual(200);
      expect(narrowest.every(k => !k.zoom)).toBe(true);
      expect(narrowest.reduce((n, k) => n + k.members.length, 0)).toBe(narrowest.reduce((n, k) => n + k.count, 0));
    });
    it('tells repeated commands apart in the chooser by time, duration and failure', () => {
      const records = parseMissionActivities([act('Fire thruster', 100, 100.5), { ...act('Fire thruster', 100.4, 101.9), id: 'again' }, { ...act('Fire thruster', 160), id: 'third', outcome: { status: 'failed', reason: 'Valve stuck' } }]);
      const at = (et: number) => new Date(Date.UTC(2030, 0, 1) + et * 1000);
      const times = activityChoiceTimes(records, at);
      expect([...times.values()]).toEqual(['2030-01-01 00:01:40.0', '2030-01-01 00:01:40.4', '2030-01-01 00:02:40.0']);
      expect(new Set(times.values()).size).toBe(3);
      expect([...activityChoiceTimes(records.slice(2), at).values()]).toEqual(['2030-01-01 00:02:40']);
      expect([...activityChoiceTimes([records[0], { ...records[1], start: 100.004 }], at).values()]).toEqual(['2030-01-01 00:01:40.000', '2030-01-01 00:01:40.004']);
      expect(records.map(activityDuration)).toEqual(['0.5 s', '1.5 s', undefined]);
      expect(activityDuration({ ...records[0], end: 100 + 3725 })).toBe('1 h 2 min');
      expect(activityMarkLabel({ item: records[2], count: 1, failedCount: 1 })).toBe('Go to Fire thruster, failed: Valve stuck');
      expect(activityMarkLabel({ item: records[0], count: 1, failedCount: 0 })).toBe('Go to Fire thruster');
      expect(activityMarkLabel({ item: records[0], count: 3, failedCount: 1 })).toBe('Choose among 3 overlapping activities, 1 failed');
      expect(activityMarkLabel({ item: records[0], count: 40, zoom: true, failedCount: 2 })).toBe('Zoom into 40 activities, 2 failed');
    });
    it('says a duration only as far as the activity\'s timing is known', () => {
      const timed = (timing: string, start: number, end: number) => parseMissionActivities([act('x', start, end, {
        provenance: { source: 'test', version: '1', authority: 'observed', timing, limitations: 'test' } })])[0];
      expect(activityDuration(timed('exact', 0, 12))).toBe('12 s');
      expect(activityDuration(timed('estimated', 0, 12))).toBe('about 12 s (estimated)');
      // A bounded record's bounds are the window it happened in, not how long it took.
      expect(activityDuration(timed('bounded', 0, 3 * 3600))).toBe('Actual duration unknown · within 3 h window');
      expect(activityDuration(timed('exact', 5, 5))).toBeUndefined();
      expect(activityDuration(timed('exact', 0, 0.02))).toBe('under 0.1 s');
      expect(activityDuration(timed('exact', 0, 0.06))).toBe('0.1 s');
    });
    it('rejects an outcome it does not know', () => {
      expect(() => parseMissionActivities([act('x', 0, 1, { outcome: { status: 'aborted' } })])).toThrow('invalid outcome');
    });
  });
});

