import { etToDate, type GeometryEvent, type MissionActivity } from '@cosmolabe/core';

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

export interface ActivityMark {
  item: MissionActivity; row: number; count: number; windowStart: number; windowEnd: number;
  /** Drawn left edge and width in pixels along the axis: the extent rows are assigned from. */
  left: number; width: number;
  /** The exact activities the mark stands for; a group's chooser lists them. */
  members: MissionActivity[];
  /** A dense bin that zooms into its time when clicked; otherwise a group opens its chooser. */
  zoom?: boolean;
  /** Pixels free beside a mark too narrow for its name; the name is drawn there when it is set. */
  labelRoom?: number;
  /** Where a name drawn beside its mark starts, in pixels. */
  labelLeft?: number;
  /** A name beside its mark runs to its left (`end`) rather than its right. */
  labelSide?: 'start' | 'end';
  /** The name fits comfortably inside the mark's visible extent. */
  insideLabel?: boolean;
  /** Narrower than a comfortable target: drawn at its true width with a wider invisible hit area. */
  sliver?: boolean;
  /** Drawn as a fixed-size glyph at its time: an instant, or a group of point-like marks. */
  point?: boolean;
  /** Some activity the mark stands for failed, so a group never hides a failure. */
  failed?: boolean;
  /** How many of the activities the mark stands for failed. */
  failedCount: number;
}

const failedActivity = (a: MissionActivity) => a.outcome?.status === 'failed';

/** Width at which a mark reads as a point: an instant's glyph, or an interval too short to see. */
export const POINT_PX = 10;
/** The narrowest bar drawn, so a short interval can still be seen and clicked. */
export const MIN_BAR_PX = 5;
/** Point-like marks closer than this merge: closer than that they read as one. */
const TOUCH_PX = 2;
const LABEL_GAP_PX = 4;
/** Rough width of a mark's name at the timeline's 10px font, with its failure icon; only decides inside or beside. */
const labelPx = (a: MissionActivity) => a.name.length * 6 + 10 + (failedActivity(a) ? 13 : 0);
/** A group's counted marker: wide enough for its count. */
export const clusterPx = (count: number) => Math.max(POINT_PX + 8, String(count).length * 6 + 10);
const MAX_ROWS = 4;

interface Unit { members: MissionActivity[]; left: number; right: number; point: boolean; sliver?: boolean }
/**
 * The drawn extent of a group of point-like marks: their span, widened about its
 * middle to fit the count, and kept on the axis so the count is never clipped.
 */
function unitExtent(members: MissionActivity[], left: number, right: number, widthPx: number): [number, number] {
  if (members.length === 1) return [left, right];
  const w = Math.max(right - left, clusterPx(members.length));
  const start = Math.max(0, Math.min((left + right) / 2 - w / 2, widthPx - w));
  return [start, start + w];
}

/**
 * Window/record changes only. Bound DOM density; exact navigation stays in the chooser.
 *
 * Everything is decided from the extent each mark is actually drawn at, in pixels:
 * an instant's glyph centered on its time, a bar clipped to the window and at least
 * MIN_BAR_PX wide, a counted group wide enough for its count. Point-like marks that
 * would touch merge into one counted group first; rows are then assigned from those
 * drawn extents, so nothing on a row overlaps. Past the fourth row, connected marks
 * merge into one overflow group that lists its exact members. A name that does not
 * fit its mark goes beside it, only as far as the next mark on its row or the axis end.
 */
export function visibleActivityMarks(layout: ReturnType<typeof activityLayout>, min: number, max: number, limit = 200, widthPx = 1000, minSpan = 2): ActivityMark[] {
  // An interval only touching the window (a phase ending exactly where the
  // window starts) is not in it: no phantom bar. An instant at either edge is.
  const visible = layout.filter(({ item }) => item.temporality === 'instant'
    ? item.end >= min && item.start <= max
    : item.end > min && item.start < max);
  if (visible.length > limit) return densityBins(visible, min, max, limit, widthPx, minSpan);
  const px = (et: number) => (et - min) / (max - min) * widthPx;

  // 1. Each record's drawn extent.
  const points: Unit[] = [];
  const units: Unit[] = [];
  for (const { item } of visible) {
    if (item.temporality === 'instant') {
      // The glyph stays whole on the axis, even for an instant at either edge.
      const c = Math.max(POINT_PX / 2, Math.min(widthPx - POINT_PX / 2, px(item.start)));
      points.push({ members: [item], left: c - POINT_PX / 2, right: c + POINT_PX / 2, point: true });
      continue;
    }
    // Its exact clipped extent: rows are assigned from it, so a sliver of a
    // phase at the window's edge never reaches into the next phase and pushes
    // it onto another row. A bar narrower than MIN_BAR_PX keeps its true width
    // (at least a pixel) and gets a wider invisible hit area instead.
    const left = Math.max(0, px(item.start));
    const right = Math.min(widthPx, px(item.end));
    const sliver = right - left < MIN_BAR_PX;
    const unit = { members: [item], left, right, point: false, sliver };
    // A short interval inside the window reads as a point; one cut short by the
    // window's edge is still a bar.
    const short = px(item.end) - px(item.start) < POINT_PX;
    (short ? points : units).push(unit);
  }

  // 2. Point-like marks that would touch merge, judged on the group's drawn extent,
  // until no two groups touch (widening a group to fit its count can reach the next).
  points.sort((a, b) => a.left - b.left);
  let groups: Unit[] = [];
  for (const p of points) {
    const last = groups.at(-1);
    if (last && p.left < unitExtent(last.members, last.left, last.right, widthPx)[1] + TOUCH_PX) {
      last.members.push(...p.members); last.right = Math.max(last.right, p.right);
    } else groups.push({ ...p, members: [...p.members] });
  }
  for (let merged = true; merged;) {
    merged = false;
    const next: Unit[] = [];
    for (const g of groups) {
      const last = next.at(-1);
      if (last && unitExtent(g.members, g.left, g.right, widthPx)[0] < unitExtent(last.members, last.left, last.right, widthPx)[1] + TOUCH_PX) {
        last.members.push(...g.members); last.right = Math.max(last.right, g.right); merged = true;
      } else next.push(g);
    }
    groups = next;
  }
  for (const g of groups) {
    // A lone short interval stays a bar; anything else point-like is drawn as a glyph.
    const lone = g.members.length === 1;
    const point = !lone || g.members[0].temporality === 'instant';
    const [left, right] = unitExtent(g.members, g.left, g.right, widthPx);
    units.push({ members: g.members, left, right, point, sliver: lone && !point && right - left < MIN_BAR_PX });
  }

  // 3. Rows from drawn extents, in order along the axis; overflow merges on the last row.
  units.sort((a, b) => a.left - b.left || a.members[0].start - b.members[0].start);
  const rowRight: number[] = [];
  const marks: ActivityMark[] = [];
  const lastOnRow: ActivityMark[] = [];
  for (const u of units) {
    let row = 0;
    while (row < MAX_ROWS && rowRight[row] !== undefined && rowRight[row] > u.left) row++;
    if (row === MAX_ROWS) {
      const group = lastOnRow[MAX_ROWS - 1];
      const right = Math.max(group.left + group.width, u.right);
      group.members.push(...u.members);
      group.count = group.members.length;
      group.windowStart = Math.min(group.windowStart, ...u.members.map(a => a.start));
      group.windowEnd = Math.max(group.windowEnd, ...u.members.map(a => a.end));
      group.width = right - group.left;
      group.point = false;
      rowRight[MAX_ROWS - 1] = right;
      continue;
    }
    const mark: ActivityMark = {
      item: u.members[0], row, count: u.members.length, members: u.members, left: u.left, width: u.right - u.left, point: u.point, failedCount: 0,
      ...(u.sliver && !u.point && u.members.length === 1 ? { sliver: true } : {}),
      windowStart: Math.min(...u.members.map(a => a.start)), windowEnd: Math.max(...u.members.map(a => a.end)),
    };
    marks.push(mark);
    lastOnRow[row] = mark;
    rowRight[row] = u.right;
  }
  for (const k of marks) {
    k.failedCount = k.members.filter(failedActivity).length;
    k.failed = k.failedCount > 0;
  }

  // 4. Names: inside a bar whose visible extent fits the whole name; else
  // beside it, after it or before it, where the row has real room up to the
  // next mark and the axis ends; else none (hover, focus and selection name
  // it). Never a clipped letter or a label across another mark.
  // Each row's occupied boxes: its marks, then each label as it is placed.
  const taken = marks.map(k => ({ row: k.row, from: k.left, to: k.left + k.width }));
  for (const k of [...marks].sort((a, b) => a.left - b.left)) {
    if (k.count > 1) continue;
    const need = labelPx(k.item);
    if (!k.point && k.width >= need) { k.insideLabel = true; continue; }
    const right = k.left + k.width;
    const onRow = taken.filter(o => o.row === k.row && !(o.from === k.left && o.to === right));
    const next = Math.min(widthPx, ...onRow.filter(o => o.from >= right).map(o => o.from));
    const prev = Math.max(0, ...onRow.filter(o => o.to <= k.left).map(o => o.to));
    const after = next - right - 2 * LABEL_GAP_PX;
    const before = k.left - prev - 2 * LABEL_GAP_PX;
    if (after >= need) { k.labelRoom = need; k.labelLeft = right + LABEL_GAP_PX; k.labelSide = 'start'; }
    else if (before >= need) { k.labelRoom = need; k.labelLeft = k.left - LABEL_GAP_PX - need; k.labelSide = 'end'; }
    else continue;
    taken.push({ row: k.row, from: k.labelLeft! - LABEL_GAP_PX, to: k.labelLeft! + need + LABEL_GAP_PX });
  }
  return marks;
}

/**
 * Too many activities to draw one by one: at most one counted bin per MIN_BAR_PX.
 * Each bin keeps its exact members. It zooms into its time while that can still
 * separate them; once it cannot (the window is already at its minimum span, or
 * more than `limit` activities fall within that span), it opens their chooser.
 */
function densityBins(visible: ReturnType<typeof activityLayout>, min: number, max: number, limit: number, widthPx: number, minSpan: number) {
  // No more bins than fit at the narrowest bar, so neighbouring bins never overlap.
  const count = Math.max(1, Math.min(limit, Math.floor(widthPx / MIN_BAR_PX)));
  const binPx = widthPx / count;
  const bins = new Map<number, ActivityMark>();
  for (const m of visible) {
    const bin = Math.max(0, Math.min(count - 1, Math.floor((m.item.start - min) / (max - min) * count)));
    const entry = bins.get(bin);
    const failed = failedActivity(m.item) ? 1 : 0;
    if (entry) { entry.count++; entry.members.push(m.item); entry.failedCount += failed; entry.failed = entry.failedCount > 0; }
    else bins.set(bin, { ...m, count: 1, members: [m.item], failedCount: failed, failed: failed > 0, left: bin * binPx, width: binPx,
      windowStart: min + bin / count * (max - min), windowEnd: min + (bin + 1) / count * (max - min) });
  }
  const atMinimum = max - min <= minSpan * 1.001;
  for (const b of bins.values()) {
    if (b.count === 1) continue;
    let first = Infinity, last = -Infinity;
    for (const a of b.members) { first = Math.min(first, a.start); last = Math.max(last, a.start); }
    const crowded = b.count > limit && last - first <= minSpan;
    b.zoom = !atMinimum && !crowded;
  }
  return [...bins.values()];
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/**
 * Start times for the chooser, in UTC, to the second; to a tenth or a thousandth
 * of a second when listed activities would otherwise read as the same time.
 */
export function activityChoiceTimes(items: readonly MissionActivity[], toDate: (et: number) => Date = etToDate): Map<string, string> {
  const ms = new Map(items.map(a => [a.id, toDate(a.start).getTime()]));
  const distinct = [...new Set(ms.values())].sort((a, b) => a - b);
  let gap = Infinity;
  for (let i = 1; i < distinct.length; i++) gap = Math.min(gap, distinct[i] - distinct[i - 1]);
  const digits = gap < 100 ? 3 : gap < 1000 ? 1 : 0;
  const out = new Map<string, string>();
  for (const [id, t] of ms) {
    const scale = 10 ** (3 - digits);
    const d = new Date(Math.round(t / scale) * scale);
    const frac = digits ? `.${pad(d.getUTCMilliseconds(), 3).slice(0, digits)}` : '';
    out.set(id, `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${frac}`);
  }
  return out;
}

function formatLength(s: number): string {
  if (s > 0 && s < 0.05) return 'under 0.1 s';
  if (s < 9.95) return `${Number(s.toFixed(1))} s`;
  const r = Math.round(s);
  if (r < 120) return `${r} s`;
  if (r < 3600) return `${Math.floor(r / 60)} min${r % 60 ? ` ${r % 60} s` : ''}`;
  const m = Math.round(r / 60);
  if (m < 48 * 60) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(r / 86400)} d`;
}

/**
 * An interval's length for the chooser and tooltips, as far as its timing is
 * known: exact, estimated, or (for bounded records, whose bounds are only the
 * window it happened in) unknown, with that window's length.
 */
export function activityDuration(a: MissionActivity): string | undefined {
  if (a.temporality === 'instant') return undefined;
  const length = formatLength(a.end - a.start);
  switch (a.provenance.timing) {
    case 'bounded': return `Actual duration unknown · within ${length} window`;
    case 'estimated': return `about ${length} (estimated)`;
    default: return length;
  }
}

/** What a mark says to assistive technology: its activity or how many, and any failure. */
export function activityMarkLabel(k: Pick<ActivityMark, 'item' | 'count' | 'zoom' | 'failedCount'>): string {
  if (k.count === 1) {
    const reason = k.item.outcome?.reason;
    return `Go to ${k.item.name}${failedActivity(k.item) ? `, failed${reason ? `: ${reason}` : ''}` : ''}`;
  }
  const failed = k.failedCount ? `, ${k.failedCount} failed` : '';
  return k.zoom ? `Zoom into ${k.count} activities${failed}` : `Choose among ${k.count} overlapping activities${failed}`;
}
