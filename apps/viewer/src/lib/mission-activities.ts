import type { GeometryEvent, MissionActivity } from '@cosmolabe/core';

/** Shared event inspector vocabulary; activity metadata remains authoritative. */
export function activityEvent(a: MissionActivity): GeometryEvent {
  const target = a.target;
  const base = { id: a.id, queryId: `activity:${a.vehicle}:${a.kind}`, kind: 'mission-activity',
    label: `${a.vehicle} ${a.name}`, state: a.provenance.timing, bodies: { observer: a.vehicle, ...(target ? { target } : {}) }, primaryRole: 'observer' as const };
  return a.temporality === 'instant' ? { ...base, temporality: 'instant', et: a.start } :
    { ...base, temporality: 'interval', start: a.start, end: a.end };
}

interface ActivitySeries {
  id: string;
  label: string;
  grouped: boolean;
  items: MissionActivity[];
}

/** One lane per vehicle and group (or kind): each vehicle's lanes together, both in order of first appearance. */
export function activitySeries(records: readonly MissionActivity[]) {
  const vehicles = new Map<string, Map<string, ActivitySeries>>();
  for (const a of records) {
    let lanes = vehicles.get(a.vehicle);
    if (!lanes) vehicles.set(a.vehicle, lanes = new Map());
    const grouped = a.group !== undefined;
    const label = a.group ?? a.kind;
    const key = `${grouped ? 'group' : 'kind'}:${label}`;
    let lane = lanes.get(key);
    if (!lane) {
      lane = { id: JSON.stringify([a.vehicle, key]), label, grouped, items: [] };
      lanes.set(key, lane);
    }
    lane.items.push(a);
  }
  return [...vehicles.values()].flatMap(lanes => [...lanes.values()]);
}

/** Keep every activity in the collapsed picker by default. */
export function summaryActivities(records: readonly MissionActivity[]): MissionActivity[] {
  return records.filter(a => a.showInSummary !== false);
}

const LANE_COLORS = ['#b69bd3', '#72b7d8', '#e0b86a', '#71b896', '#d88c72'];
/** Continuous phases read as muted context; each operations lane keeps one color wherever it appears. */
export function laneColor(items: readonly MissionActivity[], label: string): string {
  if (items.length && items.every(a => a.kind === 'phase')) return '#8a96a8';
  let h = 0;
  for (const c of label) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return LANE_COLORS[h % LANE_COLORS.length];
}

/** Greedy overlap rows, bounded to 4 for density; chooser retains every record. */
export function activityLayout(items: readonly MissionActivity[]) {
  const tails: MissionActivity[] = [];
  return items.map(item => {
    let row = tails.findIndex(tail => !overlapsNext(tail, item));
    if (row < 0) row = tails.length;
    row = Math.min(3, row);
    const tail = tails[row];
    if (!tail || extendsTail(tail, item)) tails[row] = item;
    return { item, row };
  });
}

function overlapsNext(tail: MissionActivity, next: MissionActivity): boolean {
  // Only two intervals can share an endpoint on the same row.
  return tail.end > next.start || (tail.end === next.start &&
    (tail.temporality === 'instant' || next.temporality === 'instant'));
}

function extendsTail(tail: MissionActivity, next: MissionActivity): boolean {
  return next.end > tail.end || (next.end === tail.end && next.temporality === 'instant');
}

interface ActivityMark {
  item: MissionActivity; row: number; count: number; windowStart: number; windowEnd: number;
  /** Small overlapping groups open their exact members; dense bins zoom. */
  members?: MissionActivity[];
}

/** Window/record changes only. Bound DOM density; exact navigation stays in the chooser. */
export function visibleActivityMarks(layout: ReturnType<typeof activityLayout>, min: number, max: number, limit = 200) {
  const visible = layout.filter(({ item }) => item.end >= min && item.start <= max);
  if (visible.length <= limit) {
    const marks: ActivityMark[] = [];
    let overflow: { mark: ActivityMark; tail: MissionActivity } | undefined;
    for (const m of visible) {
      if (m.row === 3 && overflow && overlapsNext(overflow.tail, m.item)) {
        overflow.mark.count++;
        overflow.mark.members!.push(m.item);
        if (extendsTail(overflow.tail, m.item)) {
          overflow.tail = m.item;
          overflow.mark.windowEnd = m.item.end;
        }
      } else {
        const mark = { ...m, count: 1, windowStart: m.item.start, windowEnd: m.item.end, members: [m.item] };
        marks.push(mark);
        if (m.row === 3) overflow = { mark, tail: m.item };
      }
    }
    return marks;
  }
  const bins = new Map<number, ActivityMark>();
  for (const m of visible) {
    const bin = Math.max(0, Math.min(limit - 1, Math.floor((m.item.start - min) / (max - min) * limit)));
    const entry = bins.get(bin);
    if (entry) entry.count++; else bins.set(bin, { ...m, count: 1, windowStart: min + bin / limit * (max - min), windowEnd: min + (bin + 1) / limit * (max - min) });
  }
  return [...bins.values()];
}
