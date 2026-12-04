import type { GeometryEvent, MissionActivity } from '@cosmolabe/core';

/** Shared event inspector vocabulary; activity metadata remains authoritative. */
export function activityEvent(a: MissionActivity): GeometryEvent {
  // The first object the activity names besides its vehicle (an imaged site, a
  // ground station) is what it is about, so the scene highlights both.
  const target = a.references?.objects?.find(o => o !== a.vehicle);
  const base = { id: a.id, queryId: `activity:${a.vehicle}:${a.kind}`, kind: 'mission-activity',
    label: `${a.vehicle} ${a.name}`, state: a.provenance.timing, bodies: { observer: a.vehicle, ...(target ? { target } : {}) }, primaryRole: 'observer' as const };
  return a.temporality === 'instant' ? { ...base, temporality: 'instant', et: a.start } :
    { ...base, temporality: 'interval', start: a.start, end: a.end };
}

/** The lane an activity belongs to: its group when it names one, else its kind. */
export const activityLane = (a: MissionActivity) => a.group ?? a.kind;

/** One lane per vehicle and group (or kind): each vehicle's lanes together, both in order of first appearance. */
export function activitySeries(records: readonly MissionActivity[]) {
  const groups = new Map<string, { body: string; label: string; items: MissionActivity[] }>();
  const vehicles: string[] = [];
  for (const a of records) {
    const key = `${a.vehicle}:${activityLane(a)}`;
    if (!vehicles.includes(a.vehicle)) vehicles.push(a.vehicle);
    if (!groups.has(key)) groups.set(key, { body: a.vehicle, label: activityLane(a), items: [] });
    groups.get(key)!.items.push(a);
  }
  return [...groups.values()].sort((x, y) => vehicles.indexOf(x.body) - vehicles.indexOf(y.body));
}

/**
 * The activities a one-row summary shows: operations, leaving out continuous
 * phases (an attitude mode covering every moment) unless they are all there is.
 */
export function summaryActivities(records: readonly MissionActivity[]): MissionActivity[] {
  const operations = records.filter(a => a.kind !== 'phase');
  return operations.length ? operations : [...records];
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
  const ends: number[] = [];
  return items.map(item => {
    // Intervals that only touch (one ends as the next starts) share a row.
    let row = ends.findIndex(end => end <= item.start && end < item.end);
    if (row < 0) row = ends.length;
    row = Math.min(3, row);
    ends[row] = Math.max(ends[row] ?? -Infinity, item.end);
    return { item, row };
  });
}

interface ActivityMark {
  item: MissionActivity; row: number; count: number; windowStart: number; windowEnd: number;
  /** Small overlapping groups open their exact members; dense bins zoom. */
  members?: MissionActivity[];
  /** Pixels free beside a mark too narrow for its name; the name is drawn there when it is set. */
  labelRoom?: number;
  /** Drawn as a fixed-size glyph at its time: an instant, or a group of point-like marks. */
  point?: boolean;
  /** Some activity the mark stands for failed, so a group never hides a failure. */
  failed?: boolean;
}

const failedActivity = (a: MissionActivity) => a.outcome?.status === 'failed';

/** Width at which a mark reads as a point: an instant's glyph, or an interval too short to see. */
export const POINT_PX = 10;
const LABEL_GAP_PX = 4;
/** Rough width of a mark's name at the timeline's 10px font; only decides inside or beside. */
const labelPx = (name: string) => name.length * 6 + 10;

/**
 * Window/record changes only. Bound DOM density; exact navigation stays in the chooser.
 * Point-like marks closer than POINT_PX merge into one group whatever their rows, so
 * coincident events take one row; a name that does not fit its mark goes beside it,
 * only as far as the next mark on its row.
 */
export function visibleActivityMarks(layout: ReturnType<typeof activityLayout>, min: number, max: number, limit = 200, widthPx = 1000) {
  const visible = layout.filter(({ item }) => item.end >= min && item.start <= max);
  if (visible.length > limit) return densityBins(visible, min, max, limit);
  const px = (et: number) => (et - min) / (max - min) * widthPx;
  const pointLike = (a: MissionActivity) => a.temporality === 'instant' || px(a.end) - px(a.start) < POINT_PX;
  /** Drawn extent in pixels: an instant's glyph is centered on its time, a short bar is at least 5px. */
  const extent = (a: MissionActivity): [number, number] => a.temporality === 'instant'
    ? [px(a.start) - POINT_PX / 2, px(a.start) + POINT_PX / 2] : [px(a.start), Math.max(px(a.end), px(a.start) + 5)];
  const marks: ActivityMark[] = [];
  let overflow: ActivityMark | undefined;
  let point: ActivityMark | undefined;
  let pointRight = -Infinity;
  for (const m of visible) {
    const isPoint = pointLike(m.item);
    const group = isPoint ? point : m.row === 3 ? overflow : undefined;
    // Point-like marks group when they would touch on screen, whatever their rows.
    const joins = group && (isPoint ? extent(m.item)[0] < pointRight + 2 : m.item.start <= group.windowEnd);
    if (isPoint) pointRight = Math.max(joins ? pointRight : -Infinity, extent(m.item)[1]);
    if (group && joins) {
      group.count++;
      group.row = Math.min(group.row, m.row);
      group.windowEnd = Math.max(group.windowEnd, m.item.end);
      group.members!.push(m.item);
      group.point = isPoint;
      continue;
    }
    const mark: ActivityMark = { ...m, count: 1, windowStart: m.item.start, windowEnd: m.item.end, members: [m.item] };
    marks.push(mark);
    if (isPoint) point = mark; else if (m.row === 3) overflow = mark;
  }
  for (const k of marks) {
    if (k.item.temporality === 'instant' && k.count === 1) k.point = true;
    k.failed = k.members!.some(failedActivity);
  }
  // Names beside narrow marks, bounded by the next mark on the row and the axis end.
  const right = (k: ActivityMark) => Math.max(px(k.windowEnd), px(k.windowStart) + (k.point ? POINT_PX / 2 : 5));
  for (const k of marks) {
    if (k.count > 1 || px(k.windowEnd) - px(k.windowStart) >= labelPx(k.item.name)) continue;
    const next = Math.min(widthPx, ...marks.filter(o => o !== k && o.row === k.row && px(o.windowStart) >= px(k.windowStart)).map(o => px(o.windowStart) - (o.point ? POINT_PX / 2 : 0)));
    const room = next - right(k) - 2 * LABEL_GAP_PX;
    // A name cut to a few letters is clutter, not a label: show it whole or with room to read.
    if (room >= Math.min(labelPx(k.item.name), 56)) k.labelRoom = Math.min(room, labelPx(k.item.name));
  }
  return marks;
}

function densityBins(visible: ReturnType<typeof activityLayout>, min: number, max: number, limit: number) {
  const bins = new Map<number, ActivityMark>();
  for (const m of visible) {
    const bin = Math.max(0, Math.min(limit - 1, Math.floor((m.item.start - min) / (max - min) * limit)));
    const entry = bins.get(bin);
    if (entry) { entry.count++; entry.failed ||= failedActivity(m.item); }
    else bins.set(bin, { ...m, count: 1, failed: failedActivity(m.item), windowStart: min + bin / limit * (max - min), windowEnd: min + (bin + 1) / limit * (max - min) });
  }
  return [...bins.values()];
}
