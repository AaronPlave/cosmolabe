/**
 * Timeline interaction state shared by every row that draws on the time axis.
 *
 * The axis itself is not here: the zoomed window is `vs.scrubMin`/`scrubMax`
 * and the committed time is `vs.et`, exactly as before, so the transport
 * track, event markers and profile rows cannot disagree about either. What
 * this adds is the *preview* half of "hover = preview, click = commit" — a
 * ghost playhead the timeline's one interaction surface sets and every row
 * reads, the event it is snapped to, if any, and the row being inspected.
 */
import { vs, scrubTo, cancelScrub, zoomScrubberBy, panScrubberBy, detachTimelineFollow, etToUtcString } from './viewer-state.svelte';
import { clampFraction, snapFraction, windowFraction } from './scrubber-math';
import { resettable } from './session.svelte';

export const timeline = $state({
  /** Hovered instant, or null. Never moves simulation time. */
  hoverEt: null as number | null,
  /**
   * `eventKey` of the event under the hover — snapped to or inside — for
   * cross-highlighting and the hover callout.
   */
  previewEventId: null as string | null,
  /**
   * Where the hover callout points, in client px: the hovered instant's x and
   * the top of the row it happened on.
   */
  anchor: null as { x: number; y: number } | null,
  /**
   * The row under the pointer (`data-tl-row`), independent of the hovered
   * instant: the shared x is *when* is being inspected, this is *what*.
   * Changing rows never clears the time.
   */
  hoverRow: null as string | null,
  /**
   * A ghost instant set from outside the timeline — an event previewed in
   * the Event Finder's list or the scene — so the profiles read out at that
   * event while it is previewed. The pointer's own hover wins over it.
   */
  linkedEt: null as number | null,
  /** Profile rows shown at their expanded height, by item id. */
  expandedRows: {} as Record<string, boolean>,
  /**
   * Height of the analysis region the user dragged it to, in px; null for the
   * automatic, content-fitted one.
   */
  laneHeight: null as number | null,
  /**
   * Fit mode (double-click the region's edge): sized to its rows, capped only
   * by the hard scene-preserving maximum. Ignored while `laneHeight` is set.
   */
  laneFit: false,
  /**
   * The track the contextual navigator acts on (#344), by track id. Set by
   * deliberate timeline actions only — clicking a mark (which also selects it)
   * or a row label (which does not) — never by hover, playback or selection
   * made elsewhere.
   */
  focusedTrack: null as string | null,
  /**
   * The selected record of a plain plugin track (one with no domain
   * selection of its own): set by a bar click and by the navigator alike,
   * so Seek acts on the interval that was clicked.
   */
  /** A plain plugin interval selected on a track; `record` remembers it while it is outside a window-limited track's loaded span. */
  selectedInterval: null as { trackId: string; recordId: string; record?: { label: string; et: number; end?: number } } | null,
  /**
   * What a drag on the timeline axis is doing right now, if anything: `pan`
   * moves the window, `scrub` moves the clock. Hover and tooltips stand down
   * while it is set, and the ruler shows a scrub as a preview.
   */
  dragMode: null as 'pan' | 'scrub' | null,
});
resettable(timeline);

/** The inspected (ghost) instant: the pointer's, else a linked preview's. */
export function ghostEt(): number | null {
  return timeline.hoverEt ?? timeline.linkedEt;
}

/**
 * An event's identity on the timeline. Result ids are unique only within one
 * search, so the query is part of it.
 */
export function eventKey(event: { id: string; queryId: string }): string {
  return `${event.queryId}\u0000${event.id}`;
}

/** An event as a profile row draws it: fractions of the zoomed window. */
/**
 * Each profile row's event annotation mode, by profile id (#344 Dec 31):
 * related events by default. Kept for the session.
 */
export const profileAnnotationModes = $state<Record<string, 'related' | 'all' | 'none'>>({});

export interface ProfileEventTick {
  /** `eventKey` of the event. */
  id: string;
  fraction: number;
  endFraction: number;
  selected: boolean;
  /** Previewed — hovered on the timeline, in the Event Finder or the scene. */
  previewed: boolean;
  active: boolean;
  /** The event vocabulary: colour by kind and state, shape by temporality. */
  kind: string;
  state?: string;
  /** Who the event is between, for relationship-aware annotation. */
  participants: Readonly<Record<string, string | undefined>>;
}

export function setTimelineHover(
  et: number | null,
  eventId: string | null = null,
  anchor: { x: number; y: number } | null = null,
) {
  timeline.hoverEt = et;
  timeline.previewEventId = et == null ? null : eventId;
  timeline.anchor = et == null ? null : anchor;
}

/**
 * Height, px, of a stacked row's header line — label, readout, controls —
 * on a phone, where rows put it over a full-width plot instead of in a
 * gutter beside it. A hidden row is the header alone.
 */
export const TL_HEAD_PX = 18;

/**
 * A profile row's height, px. Exactly two modes, chosen by the row's own
 * expand toggle and nothing else — never by how many profiles exist: normal
 * (trace and value) and expanded (tall enough for a labelled scale). A
 * phone's row adds its header line; the plot heights match.
 */
export function profileRowHeight(expanded: boolean, wide: boolean): number {
  const plot = expanded ? 116 : 46;
  return wide ? plot : TL_HEAD_PX + plot - 12;
}

export function toggleRowExpanded(id: string) {
  timeline.expandedRows[id] = !timeline.expandedRows[id];
}

/**
 * The event a hover at `fraction` previews: one it is snapped to (an edge or
 * instant within a few px), else the shortest interval it is inside.
 */
export function hoverTarget(
  fraction: number,
  widthPx: number,
  opts: TimelineGestureOptions,
): { at: number; id: string | null } {
  const snap = snapFraction(fraction, opts.snapTargets, widthPx);
  if (snap) return { at: snap.fraction, id: snap.id };
  let inside: { id: string; width: number } | null = null;
  for (const s of opts.spans ?? []) {
    if (fraction < s.start || fraction > s.end) continue;
    const width = s.end - s.start;
    if (!inside || width < inside.width) inside = { id: s.id, width };
  }
  return { at: fraction, id: inside?.id ?? null };
}

/**
 * What a press on a row does, by the same target its hover resolves to
 * (#344 Dec 29): one record under the pointer is chosen (selected, the
 * clock at its start); a cluster seeks to the pointer's time, never
 * choosing an arbitrary member; anywhere else seeks there (snapped to a
 * near edge, as the hover is).
 */
export function pressTarget(
  fraction: number,
  widthPx: number,
  opts: TimelineGestureOptions,
): { kind: 'choose'; id: string; at: number } | { kind: 'seek'; at: number } {
  const hit = hoverTarget(fraction, widthPx, opts);
  if (hit.id && !isClusterId(hit.id)) return { kind: 'choose', id: hit.id, at: hit.at };
  return { kind: 'seek', at: hit.id ? fraction : hit.at };
}

/** A cluster as a row draws it, for the one tooltip: never one event. */
export interface RowCluster {
  readonly count: number;
  /** Plural noun for what it counts: "events", "activities", "records". */
  readonly noun: string;
  readonly start: number;
  readonly end: number;
  /** Members' names, a few at most. */
  readonly members: readonly string[];
  /** What a click does: zoom in, or choose (for an accessible name; the tooltip doesn't repeat it). */
  readonly hint: string;
  /** The members' colour as the row draws them, or their event kind for the CSS palette. */
  readonly color?: string;
  readonly kind?: string;
}

/**
 * What each row draws, published by the row itself (#344 Dec 27): its marks'
 * snap edges and spans, and its clusters. A hover on a row snaps to the
 * marks that row actually renders, with their identity and geometry, never
 * to a separate approximate aggregation; a cluster's span previews the
 * cluster, never a synthetic date as one event.
 */
export const rowHover = $state({
  targets: {} as Record<string, TimelineGestureOptions>,
  clusters: {} as Record<string, RowCluster>,
});

/** The id a cluster's hover span carries: `cluster:` and the row's own key. */
export const isClusterId = (id: string | null | undefined): boolean => !!id?.startsWith('cluster:');

/**
 * Publish what a row draws: single marks (snap to a point, or to an
 * interval's start and end, and preview it inside) and clusters (preview
 * the cluster inside its box, no snap). Returns the unpublish function.
 */
export function publishRowHover(
  row: string,
  singles: readonly { id: string; fraction: number; endFraction: number }[],
  clusters: readonly (RowCluster & { id: string; fraction: number; endFraction: number })[],
): () => void {
  const own = eventHoverTargets(singles);
  rowHover.targets[row] = {
    snapTargets: own.snapTargets,
    spans: [...(own.spans ?? []), ...clusters.map((c) => ({ start: c.fraction, end: c.endFraction, id: c.id }))],
  };
  const prefix = `cluster:${row}:`;
  for (const id of Object.keys(rowHover.clusters)) if (id.startsWith(prefix)) delete rowHover.clusters[id];
  for (const c of clusters) {
    const { id, fraction: _f, endFraction: _e, ...detail } = c;
    rowHover.clusters[id] = detail;
  }
  return () => {
    delete rowHover.targets[row];
    for (const id of Object.keys(rowHover.clusters)) if (id.startsWith(prefix)) delete rowHover.clusters[id];
  };
}

/** Snap targets and hover spans for a set of drawn events. */
export function eventHoverTargets(ticks: readonly { id: string; fraction: number; endFraction: number }[]):
  Pick<TimelineGestureOptions, 'snapTargets' | 'spans'> {
  return {
    snapTargets: ticks.flatMap((t) => t.endFraction > t.fraction
      ? [{ fraction: t.fraction, id: t.id }, { fraction: t.endFraction, id: t.id }]
      : [{ fraction: t.fraction, id: t.id }]),
    spans: ticks.filter((t) => t.endFraction > t.fraction).map((t) => ({ start: t.fraction, end: t.endFraction, id: t.id })),
  };
}

/** Fraction of the zoomed window at `et` — may fall outside [0, 1]. */
export function timelineFraction(et: number): number {
  return windowFraction(et, vs.scrubMin, vs.scrubMax);
}

export function timelineEt(fraction: number): number {
  return vs.scrubMin + fraction * (vs.scrubMax - vs.scrubMin);
}

/**
 * Scene-owned; a new catalog must not inherit a stale ghost or expansion
 * state keyed by the old catalog's items. The region height is a preference
 * and stays.
 */
export function resetTimeline() {
  setTimelineHover(null);
  timeline.hoverRow = null;
  timeline.linkedEt = null;
  timeline.expandedRows = {};
  timeline.focusedTrack = null;
  timeline.selectedInterval = null;
}

/** Select a plain plugin interval (no clock change), and focus its track. */
export function selectTimelineInterval(trackId: string, recordId: string, record?: { label: string; et: number; end?: number }) {
  timeline.selectedInterval = { trackId, recordId, ...(record ? { record } : {}) };
  focusTrack(trackId);
}

/** Focus a track for the navigator: from a mark click or a row label. */
export function focusTrack(id: string | null) {
  if (timeline.focusedTrack !== id) timeline.focusedTrack = id;
}

/**
 * A row label's press: focus that track, or clear the focus when it is
 * already the focused one. Only the row focus changes; a selected event,
 * observation or body, the scene and the clock are left alone.
 */
export function toggleTrackFocus(id: string) {
  focusTrack(timeline.focusedTrack === id ? null : id);
}

export interface TimelineGestureOptions {
  /** Event edges a hover may snap to, as fractions of the zoomed window. */
  snapTargets: readonly { fraction: number; id: string }[];
  /** Intervals a hover inside previews, as fractions of the zoomed window. */
  spans?: readonly { start: number; end: number; id: string }[];
}

export interface AxisBounds {
  left: number;
  width: number;
  top: number;
  bottom: number;
}

export interface TimelineSurfaceOptions {
  /**
   * Where the shared axis is live for a pointer, in client px: the transport
   * track's horizontal extent, from the top of the transport to the bottom
   * of the lane region. Null while there is nothing to measure.
   */
  bounds: (e: { clientX: number; clientY: number }) => AxisBounds | null;
  /** The events a hover on a row (its `data-tl-row`) snaps to and previews. */
  targets: (row: string | null) => TimelineGestureOptions;
  /**
   * Chooses the record a press on `row` resolved to; true if it did. A row
   * whose marks are their own buttons (the lanes) leaves this to them and
   * answers false, and the press seeks.
   */
  choose?: (row: string | null, id: string) => boolean;
}

/** Half-width, in px, of the invisible grab target around the playhead line. */
const PLAYHEAD_GRAB_PX = 7;
const PLAYHEAD_GRAB_TOUCH_PX = 12;

/** Travel, in px, before a press is read as a pan (or, for touch, a scroll). */
const MOUSE_SLOP = 3;
const TOUCH_SLOP = 6;

/**
 * Wheel input to timeline action: a mostly-horizontal wheel (a trackpad's
 * sideways swipe) or Shift+wheel pans, by that many pixels of the row; any
 * other wheel zooms. The one-event reading; `wheelGesture` is what the
 * surface uses.
 */
export function wheelIntent(e: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'shiftKey'>):
  { pan: number } | { zoomIn: boolean } | null {
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return { pan: e.deltaX };
  if (e.deltaY === 0) return null;
  if (e.shiftKey) return { pan: e.deltaY };
  return { zoomIn: e.deltaY < 0 };
}

export type WheelInput = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey' | 'ctrlKey' | 'metaKey'>;

/** A wheel event's deltas in pixels, whatever unit the device reported. */
export function wheelPixels(e: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode'>, pagePx: number): { dx: number; dy: number } {
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pagePx : 1;
  return { dx: e.deltaX * k, dy: e.deltaY * k };
}

/**
 * The zoom factor for a vertical wheel delta in pixels: exponential, so a
 * trackpad's run of tiny events and its inertia add up to the same steady
 * zoom as a mouse notch (about 16 % per 100 px), and never a fixed jump per
 * event. A pinch (reported as Ctrl+wheel) sends small deltas, scaled up.
 */
export function wheelZoomFactor(dy: number, pinch: boolean): number {
  return Math.min(2, Math.max(0.5, Math.exp(dy * (pinch ? 0.01 : 0.0015))));
}

/** A wheel gesture's quiet gap, ms: longer and the next event starts a new gesture. */
const WHEEL_GESTURE_GAP_MS = 160;

export type WheelAction = { kind: 'pan'; px: number } | { kind: 'zoom'; factor: number } | { kind: 'scroll' };

/**
 * Reads a stream of wheel events as gestures (#344 owner review). A
 * gesture's intent is fixed by its first event and kept until the input
 * goes quiet, so a diagonal drift or inertia's tail never flips a pan into
 * a zoom:
 *
 * - pinch (Ctrl+wheel, as macOS reports it), Ctrl/⌘+wheel: zoom about the
 *   pointer, smoothly;
 * - mostly horizontal, or Shift+wheel: pan, by the gesture's pixels;
 * - plain vertical over the time bar (`overRuler`): zoom — there is nothing
 *   there to scroll;
 * - plain vertical anywhere else: ordinary scrolling, left to the browser.
 *
 * Holding Ctrl/⌘ mid-gesture switches it to a zoom.
 */
export function wheelGesture(gapMs = WHEEL_GESTURE_GAP_MS) {
  let lock: 'pan' | 'zoom' | 'scroll' | null = null;
  let last = -Infinity;
  return (e: WheelInput, opts: { now: number; overRuler: boolean; pagePx: number }): WheelAction | null => {
    const { dx, dy } = wheelPixels(e, opts.pagePx);
    const zoomKey = e.ctrlKey || e.metaKey;
    if (opts.now - last > gapMs) lock = null;
    last = opts.now;
    if (dx === 0 && dy === 0) return null;
    if (zoomKey) lock = 'zoom';
    else if (!lock) lock = Math.abs(dx) > Math.abs(dy) || e.shiftKey ? 'pan' : opts.overRuler ? 'zoom' : 'scroll';
    if (lock === 'scroll') return { kind: 'scroll' };
    if (lock === 'pan') {
      // Shift+wheel on a mouse reports vertical deltas; a trackpad's swipe, horizontal.
      const px = Math.abs(dx) >= Math.abs(dy) || !e.shiftKey ? dx : dy;
      return px ? { kind: 'pan', px } : null;
    }
    return dy ? { kind: 'zoom', factor: wheelZoomFactor(dy, e.ctrlKey) } : null;
  };
}

/** Pans the shared window by `px` of a row `widthPx` wide (positive = later). */
export function panTimelineByPixels(px: number, widthPx: number) {
  if (!(widthPx > 0)) return;
  // A deliberate manual pan: the window stops following the playhead.
  detachTimelineFollow();
  panScrubberBy((px / widthPx) * (vs.scrubMax - vs.scrubMin));
}

/** The timeline row an element belongs to, by its `data-tl-row`. */
function rowOf(target: EventTarget | null): { id: string; el: Element } | null {
  const el = (target as Element | null)?.closest?.('[data-tl-row]') ?? null;
  const id = el?.getAttribute('data-tl-row');
  return el && id ? { id, el } : null;
}

/** Whether a press landed on an event mark (`data-tl-event-mark`). */
function onEventMark(target: EventTarget | null): boolean {
  return !!(target as Element | null)?.closest?.('[data-tl-event-mark]');
}

/**
 * Whether a pointer is on timeline chrome rather than on the time axis.
 *
 * Inside the surface's bounds, everything is live axis — plots, lane marks,
 * the padding and gaps between rows — except what explicitly opts out: a
 * control (a button, link or input, save for an event mark, which is data
 * on the axis and a valid drag origin), or an element marked
 * `data-tl-no-axis` (row labels, the readout rail, a phone row's header
 * line, the transport track that handles its own presses). A plot inside an
 * opted-out element (`data-tl-plot`) opts back in: the nearer marker wins.
 *
 * Decided here rather than by a control stopping propagation: Svelte
 * delegates its handlers to the document root, so a `stopPropagation` there
 * runs after this surface's native listener has already seen the press.
 */
export function isTimelineControl(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el?.closest) return false;
  if (onEventMark(el)) return false;
  if (el.closest('button, a, input, select, textarea, [role="button"]')) return true;
  const zone = el.closest('[data-tl-no-axis], [data-tl-plot]');
  return !!zone && zone.hasAttribute('data-tl-no-axis');
}

/**
 * The timeline's one interaction plane, as a Svelte action on the dock.
 *
 * Every row — the transport track, each event lane, each profile — shares one
 * axis, so the pointer belongs to the axis rather than to a row: moving
 * vertically from the track through the lanes keeps the same hovered instant,
 * and the wheel zooms wherever over the axis it turns, not only over the row
 * it started on. Which row is under the pointer is tracked separately
 * (`timeline.hoverRow`) and only changes local emphasis and what a hover
 * snaps to.
 *
 * - hover sets the ghost playhead and previews the event under it (snapped to
 *   an edge within a few px, or the interval it is inside);
 * - the wheel zooms about the pointer; a sideways or Shift wheel pans;
 * - anywhere on the axis — a plot, or the gaps between rows; not chrome
 *   (`isTimelineControl`) — a click seeks, a drag pans the shared window,
 *   and a drag that starts on the playhead — a thin line with a wider
 *   invisible grab target — scrubs time;
 * - an event mark (`data-tl-event-mark`) is selectable data on that same
 *   axis, not a hole in it: a press on one waits for intent. Released within
 *   the slop, it is the mark's click, and selects; moved past it, it pans (or
 *   scrubs, from the playhead) like any press on the plot, and the click that
 *   would follow is swallowed so the drag does not also select.
 *
 * The ruler (the transport track) is part of the same axis, collapsed or
 * expanded (#344 re-review): a click seeks, a background drag pans, a drag
 * from the playhead scrubs. The background manipulates the view and the
 * playhead manipulates time, everywhere; the overview minimap and the
 * readiness strip under the ruler are chrome with their own handling.
 *
 * Touch reads direction before committing: the lanes sit in a region that
 * scrolls vertically, so horizontal travel pans (or scrubs, from the
 * playhead), vertical travel is left to the browser as a scroll (plots declare
 * `touch-action: pan-y`, and the browser cancels the pointer when it takes
 * over), and a tap seeks.
 */
export function timelineSurface(node: HTMLElement, initial: TimelineSurfaceOptions) {
  let opts = initial;
  /** A press not yet read as a click, a drag, or (touch) a scroll. */
  let pending: {
    id: number; x: number; y: number; touch: boolean; onPlayhead: boolean; mark: boolean;
    row: string | null; bounds: AxisBounds;
  } | null = null;
  /** A drag just ended that began on a mark: the click after it is not a select. */
  let swallowClick = false;
  /** The pointer driving a drag, what it drives, and where it was last. */
  // The axis a drag started on is the one it keeps, wherever it wanders.
  let drag: { id: number; x: number; mode: 'pan' | 'scrub'; bounds: AxisBounds } | null = null;
  /**
   * The time a scrub drag last asked for. A cancelled scrub withdraws it if
   * the clock is still holding for it (a streamed seek not yet shown); a seek
   * already shown stays, as a released one would. The window never moves on
   * cancel, and Follow is left as the scrub set it.
   */
  let scrubRequest: number | undefined;

  /**
   * Cursor state as a data attribute, which the stylesheet applies to the
   * dock and its plots alike — an inline cursor on the dock would lose to
   * the plots' own crosshair.
   */
  const setCursor = (state: 'playhead' | 'scrub' | 'pan' | null) => {
    if (state) node.dataset.tlCursor = state;
    else delete node.dataset.tlCursor;
  };

  /** The pointer's fraction of the axis, or null outside the live area. */
  const fractionAt = (e: PointerEvent | WheelEvent, clamp = false, b = opts.bounds(e)) => {
    if (!b || !(b.width > 0)) return null;
    const f = (e.clientX - b.left) / b.width;
    if (clamp) return clampFraction(f);
    if (f < 0 || f > 1 || e.clientY < b.top || e.clientY > b.bottom) return null;
    return f;
  };

  const nearPlayhead = (e: PointerEvent) => {
    const b = opts.bounds(e);
    if (!b) return false;
    const px = timelineFraction(vs.et) * b.width + b.left;
    const reach = e.pointerType === 'touch' ? PLAYHEAD_GRAB_TOUCH_PX : PLAYHEAD_GRAB_PX;
    return Math.abs(e.clientX - px) <= reach;
  };

  const previewAt = (e: PointerEvent) => {
    const row = rowOf(e.target);
    if (timeline.hoverRow !== (row?.id ?? null)) timeline.hoverRow = row?.id ?? null;
    const b = opts.bounds(e);
    // Chrome under the pointer (the readiness strip, a control, a label) has
    // its own hover, if any: it never also previews the event at that x.
    const f = isTimelineControl(e.target) ? null : fractionAt(e, false, b);
    if (f == null || !b) {
      if (timeline.hoverEt != null) setTimelineHover(null);
      setCursor(null);
      return;
    }
    const { at, id } = hoverTarget(f, b.width, opts.targets(row?.id ?? null));
    const top = row ? row.el.getBoundingClientRect().top : b.top;
    setTimelineHover(timelineEt(at), id, { x: b.left + at * b.width, y: top });
    setCursor(!isTimelineControl(e.target) && nearPlayhead(e) ? 'playhead' : null);
  };

  // No native text selection while a press on the surface may become a
  // drag, wherever it started (labels, header gaps, rows), for the whole
  // gesture, even when the pointer leaves the dock (#344 re-review).
  const holdSelection = (on: boolean) => {
    if (typeof document === 'undefined') return;
    if (on) document.documentElement.dataset.tlDragging = '';
    else delete document.documentElement.dataset.tlDragging;
  };
  const endDrag = () => {
    drag = null;
    scrubRequest = undefined;
    timeline.dragMode = null;
    setCursor(null);
    if (!pending) holdSelection(false);
  };

  const reset = () => {
    // An interrupted scrub (cancel, lost capture) withdraws its held request.
    if (drag?.mode === 'scrub') cancelScrub(scrubRequest);
    pending = null;
    swallowClick = false;
    endDrag();
    holdSelection(false);
    setTimelineHover(null);
  };

  const beginDrag = (e: PointerEvent, mode: 'pan' | 'scrub', fromX: number, bounds: AxisBounds, mark = false) => {
    swallowClick = mark;
    if (!node.hasPointerCapture(e.pointerId)) node.setPointerCapture(e.pointerId);
    setCursor(mode);
    setTimelineHover(null);
    drag = { id: e.pointerId, x: fromX, mode, bounds };
    timeline.dragMode = mode;
  };

  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    // The playhead's own grab target, wherever along the line: scrub, even
    // over chrome that opts out of the axis's other gestures.
    if ((e.target as Element | null)?.closest?.('[data-tl-playhead]')) {
      const b = opts.bounds(e);
      if (!b) return;
      e.preventDefault();
      holdSelection(true);
      beginDrag(e, 'scrub', e.clientX, b);
      return;
    }
    if (isTimelineControl(e.target)) return;
    const bounds = opts.bounds(e);
    if (!bounds || fractionAt(e, false, bounds) == null) return;
    const touch = e.pointerType === 'touch';
    const onPlayhead = nearPlayhead(e);
    const mark = onEventMark(e.target);
    // A record under the pointer wins over the playhead's grab for a click
    // (a drag from there still scrubs), so a mark at the playhead can be
    // chosen as its hover promises.
    const rowId = rowOf(e.target)?.id ?? null;
    const f0 = fractionAt(e, false, bounds);
    const onRecord = !!opts.choose && f0 != null && pressTarget(f0, bounds.width, opts.targets(rowId)).kind === 'choose';
    if (onPlayhead && !touch && !mark && !onRecord) {
      // Grabbing the playhead scrubs at once, like the transport track.
      e.preventDefault();
      holdSelection(true);
      beginDrag(e, 'scrub', e.clientX, bounds);
      return;
    }
    pending = { id: e.pointerId, x: e.clientX, y: e.clientY, touch, onPlayhead, mark, row: rowOf(e.target)?.id ?? null, bounds };
    // Mouse and pen: no text selection from this press. Touch keeps its
    // default, so a vertical swipe still scrolls the rows.
    if (!touch) {
      if (!mark) {
        e.preventDefault();
        // The default focus change is cancelled with it, so a control
        // clicked before (the speed or range button) would keep focus and
        // take the next key. A press on the plot leaves focus nowhere in
        // the dock instead (#344 Dec 30).
        // Anything focused in the timeline (the surface's own region, or the
        // node itself where it stands alone); a node without a DOM root,
        // as in tests, has nothing to blur.
        const root = typeof node.getRootNode === 'function' ? (node.getRootNode() as Document | ShadowRoot) : null;
        const active = root?.activeElement;
        const region = (typeof node.closest === 'function' ? node.closest('[role="region"][aria-label="Timeline"]') : null) ?? node;
        if (typeof HTMLElement !== 'undefined' && active instanceof HTMLElement && region.contains(active)) active.blur();
      }
      holdSelection(true);
    }
    // Mouse and pen: capture now, so a release outside the plot still ends
    // the press here. Not on a mark, whose click must still land on it if
    // this turns out to be one; a drag captures when it starts. Touch is
    // implicitly captured already, and must stay free to become a scroll.
    if (!touch && !mark) node.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    if (drag && drag.id === e.pointerId) {
      if (drag.mode === 'scrub') {
        const f = fractionAt(e, true, drag.bounds);
        if (f != null) scrubRequest = scrubTo(f);
      } else {
        // Content follows the pointer: dragging right shows earlier time.
        panTimelineByPixels(drag.x - e.clientX, drag.bounds.width);
      }
      drag.x = e.clientX;
      return;
    }
    if (pending && pending.id === e.pointerId) {
      const dx = Math.abs(e.clientX - pending.x);
      const dy = Math.abs(e.clientY - pending.y);
      if (Math.max(dx, dy) < (pending.touch ? TOUCH_SLOP : MOUSE_SLOP)) return;
      const start = pending;
      pending = null;
      // A touch moving vertically is the region's scroll; the browser will
      // cancel us. Anything else drags.
      if (start.touch && dy >= dx) return;
      beginDrag(e, start.onPlayhead ? 'scrub' : 'pan', start.x, start.bounds, start.mark);
      move(e);
      return;
    }
    if (e.pointerType === 'touch') return;
    // A press held elsewhere — the transport track scrubbing, a resize — is
    // not a hover.
    if (e.buttons) {
      if (timeline.hoverEt != null) setTimelineHover(null);
      return;
    }
    previewAt(e);
  };
  const up = (e: PointerEvent) => {
    if (pending && pending.id === e.pointerId) {
      const start = pending;
      pending = null;
      holdSelection(false);
      if (node.hasPointerCapture(e.pointerId)) node.releasePointerCapture(e.pointerId);
      // A click on a mark is the mark's: it selects.
      if (start.mark) return;
      // Anything else: the target the hover shows there. One record is
      // chosen where the row chooses; otherwise seek (#344 Dec 29).
      const f = fractionAt(e, true, start.bounds);
      if (f != null) {
        const hit = pressTarget(f, start.bounds.width, opts.targets(start.row));
        if (!(hit.kind === 'choose' && opts.choose?.(start.row, hit.id))) scrubTo(hit.at);
      }
      if (e.pointerType !== 'touch') previewAt(e);
      return;
    }
    if (!drag || drag.id !== e.pointerId) return;
    endDrag();
    if (node.hasPointerCapture(e.pointerId)) node.releasePointerCapture(e.pointerId);
    if (e.pointerType !== 'touch') previewAt(e);
    // The click, if one follows this release, comes in the same task.
    if (swallowClick) setTimeout(() => { swallowClick = false; }, 0);
  };
  // Capture phase, ahead of the mark's own (delegated) click handler.
  const click = (e: Event) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  };
  const leave = (e: PointerEvent) => {
    if (drag || e.pointerType === 'touch') return;
    setTimelineHover(null);
    timeline.hoverRow = null;
    setCursor(null);
  };
  // Non-passive, so the page does not scroll while the timeline zooms or
  // pans; an ordinary vertical scroll over the tracks is left alone.
  const readWheel = wheelGesture();
  const wheel = (e: WheelEvent) => {
    const b = opts.bounds(e);
    const f = fractionAt(e, false, b);
    if (f == null || !b) return;
    const action = readWheel(e, { now: e.timeStamp || performance.now(), overRuler: rowOf(e.target)?.id === 'transport', pagePx: b.width });
    if (!action || action.kind === 'scroll') return;
    e.preventDefault();
    if (action.kind === 'pan') panTimelineByPixels(action.px, b.width);
    else {
      const anchor = timelineEt(f);
      zoomTimeline(action.factor, anchor);
    }
    // The hover belongs to the old window: clear it now, and read it again
    // at the pointer against the new window (and the marks it now draws)
    // once the rows have re-rendered (#344 Dec 29), never a stale record.
    setTimelineHover(null);
    if (typeof requestAnimationFrame !== 'function') return;
    if (wheelFrame) cancelAnimationFrame(wheelFrame);
    wheelFrame = requestAnimationFrame(() => { wheelFrame = 0; if (!drag && !pending) previewAt(e as unknown as PointerEvent); });
  };
  let wheelFrame = 0;

  const listeners: [string, EventListener, AddEventListenerOptions?][] = [
    ['pointerdown', down as EventListener],
    ['pointermove', move as EventListener],
    ['pointerup', up as EventListener],
    ['pointercancel', ((e: PointerEvent) => { if (pending?.id === e.pointerId || drag?.id === e.pointerId) reset(); }) as EventListener],
    // Only the surface's own capture. A touch is implicitly captured by the
    // element it lands on, and taking capture for the surface makes that
    // element's loss bubble up here — which is not the drag ending.
    ['lostpointercapture', (e) => { if (drag && e.target === node) reset(); }],
    ['pointerleave', leave as EventListener],
    ['wheel', wheel as EventListener, { passive: false }],
    ['click', click, { capture: true }],
    ['selectstart', (e) => { if (pending || drag) e.preventDefault(); }],
  ];
  for (const [type, fn, o] of listeners) node.addEventListener(type, fn, o);
  return {
    update(next: TimelineSurfaceOptions) {
      opts = next;
    },
    destroy() {
      for (const [type, fn, o] of listeners) node.removeEventListener(type, fn, o);
      holdSelection(false);
      setTimelineHover(null);
      timeline.hoverRow = null;
    },
  };
}

/** Advance of one character of the 12 px mono clock, px, and its padding. */
const CLOCK_CHAR_PX = 7.3;
const CLOCK_PAD_PX = 16;

/**
 * The current-time readout for a width of `roomPx`, as one or two lines.
 *
 * The date is the one part never given up — on a multi-year mission it is
 * the context everything else hangs on — so the ladder drops the time zone,
 * then the seconds, and only then breaks the date and time onto two lines:
 * `2030-07-29 18:31:21 UTC` → `2030-07-29 18:31:21` → `2030-07-29 18:31` →
 * `2030-07-29` / `18:31`. Text that is not a UTC timestamp is left whole.
 */
export function clockLines(timeText: string, roomPx: number, stacked = false): string[] {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(:\d{2}) UTC$/.exec(timeText);
  if (!m) return [timeText];
  const [, date, hm, sec] = m;
  // A narrow desktop window, expanded (#344 timeline layout 1C): date over
  // the whole time, nothing dropped.
  if (stacked) return [date, `${hm}${sec} UTC`];
  for (const text of [`${date} ${hm}${sec} UTC`, `${date} ${hm}${sec}`, `${date} ${hm}`]) {
    if (text.length * CLOCK_CHAR_PX + CLOCK_PAD_PX <= roomPx) return [text];
  }
  return [date, hm];
}

// ── Navigator keys (#344) ──
//
// Shift+[ / Shift+] (previous / next record) are global shortcuts, dispatched
// from the app's keymap; the dock registers the navigator that answers them,
// on whichever track has focus. A step selects the record and moves the clock
// to it; `seek: false` selects only (the selection-only host call).
type TimelineNavigate = (direction: -1 | 1, seek: boolean) => boolean;
let navigator: TimelineNavigate | null = null;

export function registerTimelineNavigator(fn: TimelineNavigate): () => void {
  navigator = fn;
  return () => { if (navigator === fn) navigator = null; };
}

/** Step the timeline navigator; false when there is nothing to step to. */
export function navigateTimeline(direction: -1 | 1, seek: boolean): boolean {
  return navigator?.(direction, seek) ?? false;
}

// ── Choosing a record from its mark (#344 owner review) ──
//
// A deliberate click on an identifiable mark — an activity, an event, an
// observation, a plugin interval — focuses that record's track, selects it
// and moves the clock to it, through the track's adapter: the same
// operation as the navigator's Previous / Next, so a lane, the overview and
// the navigator never disagree on what "choose" means. It never moves the
// camera or replays. The dock registers the chooser.
type RecordChooser = (trackId: string, recordId: string) => boolean;
let recordChooser: RecordChooser | null = null;

export function registerRecordChooser(fn: RecordChooser): () => void {
  recordChooser = fn;
  return () => { if (recordChooser === fn) recordChooser = null; };
}

/** Choose a track's record from its mark; false when no track lists it. */
export function chooseTimelineRecord(trackId: string, recordId: string): boolean {
  return recordChooser?.(trackId, recordId) ?? false;
}

/**
 * The timeline's one timestamp text (#344 re-review): the ruler's ghost
 * label, the overview's date tips and the drag's requested time all read
 * the same, with the UTC suffix, in the one monospace timestamp style.
 */
/**
 * The one timeline zoom (#344 Dec 29): the wheel, a pinch, the − and + keys,
 * the range menu's steps and the overview all go through it, so each keeps
 * the anchor's place and leaves Follow the same way: a zoom that changes
 * the window detaches it.
 */
export function zoomTimeline(factor: number, anchorEt: number): boolean {
  const changed = zoomScrubberBy(factor, anchorEt);
  if (changed) detachTimelineFollow();
  return changed;
}

/** A zoom step (keys, the range menu): a factor of 2. */
export const TIMELINE_ZOOM_STEP = 2;

/**
 * Where a zoom step anchors: the time under the pointer on the timeline, as
 * the wheel would; else the playhead while it's in view; else the window's
 * centre.
 */
export function stepZoomAnchor(): number {
  if (timeline.hoverEt != null) return timeline.hoverEt;
  if (vs.et >= vs.scrubMin && vs.et <= vs.scrubMax) return vs.et;
  return (vs.scrubMin + vs.scrubMax) / 2;
}

export function timelineTimestamp(et: number): string {
  return etToUtcString(et);
}

/**
 * The time at an arbitrary pointer position, to the precision one pixel of
 * the axis can mean (#344 Dec 29): seconds are noise at mission scale. Same
 * UTC format as every other timestamp, cut short: a date when a pixel spans
 * hours, minutes when it spans more than a second. An exact epoch (a
 * milestone, an event's start) uses `timelineTimestamp` instead.
 */
export function pointerTimestamp(et: number, secondsPerPixel: number): string {
  const full = etToUtcString(et);
  if (!full.endsWith(' UTC') || !(secondsPerPixel > 0)) return full;
  const date = full.slice(0, 10), clock = full.slice(11, 19);
  if (secondsPerPixel >= 3 * 3600) return `${date} UTC`;
  if (secondsPerPixel >= 2) return `${date} ${clock.slice(0, 5)} UTC`;
  return full;
}
