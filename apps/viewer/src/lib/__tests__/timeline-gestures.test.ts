import { beforeEach, describe, expect, it, vi } from 'vitest';

const scrubTo = vi.fn();
const cancelScrub = vi.fn();
vi.mock('../viewer-state.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../viewer-state.svelte')>()),
  scrubTo: (f: number) => scrubTo(f),
  cancelScrub: (et: number | undefined) => cancelScrub(et),
}));

const { timeline, timelineSurface, wheelIntent, wheelGesture, wheelPixels, wheelZoomFactor, hoverTarget, pressTarget, eventKey, ghostEt, profileRowHeight, clockLines, TL_HEAD_PX } =
  await import('../timeline.svelte');
const { vs, panScrubberBy, setScrubberWindow, zoomScrubberBy } = await import('../viewer-state.svelte');

/** A row of the timeline (`data-tl-row`), `top` px down the dock. */
function fakeRow(id: string, top: number) {
  return { getAttribute: () => id, getBoundingClientRect: () => ({ top }) };
}

/**
 * An element in a row. `plot`: a plot's background. `gap`: axis space
 * between plots (padding, the row itself). `chrome`: something marked
 * `data-tl-no-axis` — a label, the rail, a phone row's header line, the
 * transport track. `control`: a button that is not an event mark.
 */
type Kind = 'plot' | 'gap' | 'chrome' | 'control';
function fakeTarget(row: ReturnType<typeof fakeRow> | null, kind: Kind = 'plot') {
  return {
    closest: (sel: string) => {
      if (sel === '[data-tl-row]') return row;
      if (sel.startsWith('button')) return kind === 'control' ? {} : null;
      if (sel === '[data-tl-no-axis], [data-tl-plot]') {
        if (kind === 'plot') return { hasAttribute: () => false };
        if (kind === 'chrome' || kind === 'control') return { hasAttribute: (a: string) => a === 'data-tl-no-axis' };
        return null;
      }
      if (sel === '[data-tl-plot]') return kind === 'plot' ? {} : null;
      return null;
    },
  };
}

/** An event mark in a lane's plot: a button that is also timeline data. */
function fakeMark() {
  return {
    closest: (sel: string) =>
      sel === '[data-tl-row]' ? lane : sel === '[data-tl-plot]' || sel === '[data-tl-event-mark]' || sel.startsWith('button') ? {} : null,
  };
}

/** Dispatches a click through the dock; whether it got past the dock's capture listener. */
function click(node: EventTarget) {
  const e = new Event('click', { cancelable: true });
  node.dispatchEvent(e);
  return !e.defaultPrevented;
}

/** Just enough of the dock for the action. */
function fakeDock() {
  const target = new EventTarget();
  const captured = new Set<number>();
  return Object.assign(target, {
    dataset: {} as Record<string, string>,
    setPointerCapture: (id: number) => captured.add(id),
    releasePointerCapture: (id: number) => captured.delete(id),
    hasPointerCapture: (id: number) => captured.has(id),
    captured,
  });
}

const lane = fakeRow('lane:a', 20);
const profile = fakeRow('profile:p', 40);
const transport = fakeRow('transport', 0);

function pointer(
  node: EventTarget, type: string, x: number, y = 0, pointerType = 'touch', id = 1,
  on: object = fakeTarget(profile), buttons = 0,
) {
  const e = new Event(type);
  Object.assign(e, { clientX: x, clientY: y, pointerType, pointerId: id, button: 0, buttons });
  Object.defineProperty(e, 'target', { value: on });
  node.dispatchEvent(e);
}

let wheelClock = 0;
function wheel(node: EventTarget, x: number, deltaY: number, on: object = fakeTarget(profile), keys: Partial<WheelEvent> = {}) {
  const e = new Event('wheel', { cancelable: true });
  Object.assign(e, { clientX: x, clientY: 50, deltaX: 0, deltaY, deltaMode: 0, shiftKey: false, ctrlKey: false, metaKey: false, ...keys });
  Object.defineProperty(e, 'target', { value: on });
  // Each call its own gesture, unless a test says otherwise.
  Object.defineProperty(e, 'timeStamp', { value: keys.timeStamp ?? (wheelClock += 1000) });
  node.dispatchEvent(e);
  return e.defaultPrevented;
}

/**
 * The timeline is one interaction plane over a shared axis — here 100 px wide
 * at x = 0, live from y = 0 to 100. On an analysis plot a click seeks, a drag
 * pans, and on touch a vertical swipe is left to the scrolling lane region.
 */
describe('timeline surface gestures', () => {
  let dock: ReturnType<typeof fakeDock>;

  beforeEach(() => {
    scrubTo.mockReset();
    cancelScrub.mockClear();
    timeline.dragMode = null;
    vs.scrubBaseMin = 0;
    vs.scrubBaseMax = 10_000;
    vs.scrubMin = 1000;
    vs.scrubMax = 2000;
    // Off-screen, so presses in these tests land on the background.
    vs.et = 0;
    timeline.hoverEt = null;
    timeline.hoverRow = null;
    timeline.linkedEt = null;
    dock = fakeDock();
    timelineSurface(dock as unknown as HTMLElement, {
      bounds: () => ({ left: 0, width: 100, top: 0, bottom: 100 }),
      targets: (row) => (row === 'lane:a' ? { snapTargets: [{ fraction: 0.5, id: 'ca' }] } : { snapTargets: [] }),
    });
  });

  it('keeps the hovered instant while the pointer crosses rows, tracking the row separately', () => {
    pointer(dock, 'pointermove', 20, 25, 'mouse', 1, fakeTarget(lane));
    expect([timeline.hoverEt, timeline.hoverRow]).toEqual([1200, 'lane:a']);
    pointer(dock, 'pointermove', 20, 45, 'mouse', 1, fakeTarget(profile));
    expect([timeline.hoverEt, timeline.hoverRow]).toEqual([1200, 'profile:p']);
    // The rule between rows belongs to no row, but is still on the axis.
    pointer(dock, 'pointermove', 20, 39, 'mouse', 1, fakeTarget(null, 'gap'));
    expect([timeline.hoverEt, timeline.hoverRow]).toEqual([1200, null]);
    // Off the axis — the label gutter — there is no instant to inspect.
    pointer(dock, 'pointermove', -30, 45, 'mouse', 1, fakeTarget(profile, 'gap'));
    expect([timeline.hoverEt, timeline.hoverRow]).toEqual([null, 'profile:p']);
  });

  it('snaps to the events of the row under the pointer', () => {
    pointer(dock, 'pointermove', 52, 25, 'mouse', 1, fakeTarget(lane));
    expect([timeline.hoverEt, timeline.previewEventId]).toEqual([1500, 'ca']);
    expect(timeline.anchor).toEqual({ x: 50, y: 20 });
    pointer(dock, 'pointermove', 52, 45, 'mouse', 1, fakeTarget(profile));
    expect([timeline.hoverEt, timeline.previewEventId]).toEqual([1520, null]);
  });

  it('zooms about the pointer with Ctrl/⌘ or a pinch over any row, and over the time bar plainly', () => {
    expect(wheel(dock, 90, -100, fakeTarget(lane), { ctrlKey: true })).toBe(true);
    expect(vs.scrubMax - vs.scrubMin).toBeLessThan(1000);
    expect(vs.scrubMin).toBeLessThan(1900);
    expect(vs.scrubMax).toBeGreaterThan(1900);
    let span = vs.scrubMax - vs.scrubMin;
    expect(wheel(dock, 90, -100, fakeTarget(lane), { metaKey: true })).toBe(true);
    expect(vs.scrubMax - vs.scrubMin).toBeLessThan(span);
    span = vs.scrubMax - vs.scrubMin;
    expect(wheel(dock, 90, -100, fakeTarget(transport, 'chrome'))).toBe(true);
    expect(vs.scrubMax - vs.scrubMin).toBeLessThan(span);
    const before = [vs.scrubMin, vs.scrubMax];
    expect(wheel(dock, -20, -100, fakeTarget(profile), { ctrlKey: true })).toBe(false);
    expect([vs.scrubMin, vs.scrubMax]).toEqual(before);
  });

  it('leaves an ordinary vertical scroll over the tracks to the browser', () => {
    const before = [vs.scrubMin, vs.scrubMax];
    expect(wheel(dock, 50, 120, fakeTarget(lane))).toBe(false);
    expect(wheel(dock, 50, -40, fakeTarget(profile))).toBe(false);
    expect([vs.scrubMin, vs.scrubMax]).toEqual(before);
  });

  it('gives the ruler the tracks\' gestures: a click seeks, a background drag pans', () => {
    const ruler = fakeTarget(transport, 'plot');
    pointer(dock, 'pointerdown', 50, 5, 'mouse', 1, ruler);
    pointer(dock, 'pointerup', 50, 5, 'mouse', 1, ruler);
    expect(scrubTo).toHaveBeenCalledWith(0.5);
    scrubTo.mockClear();
    pointer(dock, 'pointerdown', 50, 5, 'mouse', 1, ruler);
    pointer(dock, 'pointermove', 70, 5, 'mouse', 1, ruler, 1);
    expect(timeline.dragMode).toBe('pan');
    pointer(dock, 'pointerup', 70, 5, 'mouse', 1, ruler);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(vs.scrubMin).toBe(800);
    expect(timeline.dragMode).toBeNull();
  });

  it('withdraws a scrub\'s held request when the drag is cancelled, leaving the window alone', () => {
    vs.et = 1500;
    scrubTo.mockReturnValue(1700);
    const ruler = fakeTarget(transport, 'plot');
    pointer(dock, 'pointerdown', 50, 5, 'mouse', 1, ruler);
    pointer(dock, 'pointermove', 70, 5, 'mouse', 1, ruler, 1);
    expect(timeline.dragMode).toBe('scrub');
    pointer(dock, 'pointercancel', 70, 5, 'mouse', 1, ruler);
    expect(cancelScrub).toHaveBeenCalledWith(1700);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([1000, 2000]);
    expect(timeline.dragMode).toBeNull();

    // A cancelled pan withdraws no seek.
    cancelScrub.mockClear();
    vs.et = 0;
    pointer(dock, 'pointerdown', 50, 5, 'mouse', 1, ruler);
    pointer(dock, 'pointermove', 60, 5, 'mouse', 1, ruler, 1);
    pointer(dock, 'pointercancel', 60, 5, 'mouse', 1, ruler);
    expect(cancelScrub).not.toHaveBeenCalled();
  });

  it('does not preview an event from chrome inside the axis, such as the readiness strip', () => {
    pointer(dock, 'pointermove', 50, 25, 'mouse', 1, fakeTarget(lane));
    expect(timeline.previewEventId).toBe('ca');
    pointer(dock, 'pointermove', 50, 8, 'mouse', 1, fakeTarget(transport, 'chrome'));
    expect(timeline.hoverEt).toBeNull();
    expect(timeline.previewEventId).toBeNull();
  });

  it('selects on a click on an event mark: no capture, no seek, the click reaches the mark', () => {
    const mark = fakeMark();
    pointer(dock, 'pointerdown', 50, 25, 'mouse', 1, mark);
    expect(dock.captured.size).toBe(0);
    pointer(dock, 'pointerup', 51, 25, 'mouse', 1, mark);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(click(dock)).toBe(true);
  });

  it('pans on a drag that starts on an event mark, and swallows the click after it', () => {
    const mark = fakeMark();
    pointer(dock, 'pointerdown', 50, 25, 'mouse', 1, mark);
    pointer(dock, 'pointermove', 40, 25, 'mouse', 1, mark, 1);
    expect(vs.scrubMin).toBe(1100);
    pointer(dock, 'pointerup', 40, 25, 'mouse', 1, mark);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(click(dock)).toBe(false);
    // The next click is an ordinary one again.
    pointer(dock, 'pointerdown', 50, 25, 'mouse', 1, mark);
    pointer(dock, 'pointerup', 50, 25, 'mouse', 1, mark);
    expect(click(dock)).toBe(true);
  });

  it('leaves presses on a row control inside a plot to the control', () => {
    const control = fakeTarget(lane, 'control');
    pointer(dock, 'pointerdown', 50, 25, 'mouse', 1, control);
    pointer(dock, 'pointermove', 30, 25, 'mouse', 1, control, 1);
    pointer(dock, 'pointerup', 30, 25, 'mouse', 1, control);
    expect(dock.captured.size).toBe(0);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(vs.scrubMin).toBe(1000);
  });

  // The axis column is one surface: the gaps between plots are as live as
  // the plots; only chrome opts out.
  it('seeks on a click in an inter-row gap, as on a plot', () => {
    pointer(dock, 'pointerdown', 30, 38, 'mouse', 1, fakeTarget(null, 'gap'));
    pointer(dock, 'pointerup', 30, 38, 'mouse', 1, fakeTarget(null, 'gap'));
    expect(scrubTo).toHaveBeenCalledWith(0.3);
  });

  it('pans on a drag from an inter-row gap', () => {
    pointer(dock, 'pointerdown', 50, 38, 'mouse', 1, fakeTarget(profile, 'gap'));
    pointer(dock, 'pointermove', 40, 38, 'mouse', 1, fakeTarget(profile, 'gap'), 1);
    pointer(dock, 'pointerup', 40, 38, 'mouse', 1, fakeTarget(profile, 'gap'));
    expect(vs.scrubMin).toBe(1100);
    expect(scrubTo).not.toHaveBeenCalled();
  });

  it('scrubs from the playhead in a gap, and shows the playhead cursor there', () => {
    vs.et = 1500;
    pointer(dock, 'pointermove', 52, 38, 'mouse', 1, fakeTarget(null, 'gap'));
    expect(dock.dataset.tlCursor).toBe('playhead');
    pointer(dock, 'pointerdown', 52, 38, 'mouse', 1, fakeTarget(null, 'gap'));
    pointer(dock, 'pointermove', 70, 38, 'mouse', 1, fakeTarget(null, 'gap'), 1);
    expect(scrubTo).toHaveBeenLastCalledWith(0.7);
    pointer(dock, 'pointerup', 70, 38, 'mouse', 1, fakeTarget(null, 'gap'));
  });

  it('zooms on a Ctrl/⌘ wheel in a gap', () => {
    expect(wheel(dock, 50, -100, fakeTarget(null, 'gap'), { ctrlKey: true })).toBe(true);
    expect(vs.scrubMax - vs.scrubMin).toBeLessThan(1000);
  });

  it('leaves presses on chrome — a label, the rail, a phone row header — alone', () => {
    vs.et = 1500;
    const chrome = fakeTarget(lane, 'chrome');
    pointer(dock, 'pointermove', 50, 25, 'mouse', 1, chrome);
    expect(dock.dataset.tlCursor).toBeUndefined();
    pointer(dock, 'pointerdown', 50, 25, 'mouse', 1, chrome);
    pointer(dock, 'pointermove', 20, 25, 'mouse', 1, chrome, 1);
    pointer(dock, 'pointerup', 20, 25, 'mouse', 1, chrome);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(vs.scrubMin).toBe(1000);
    expect(dock.captured.size).toBe(0);
  });

  it('keeps a phone row\'s full-width plot live inside its opted-out row', () => {
    // The plot is the nearer marker, so it opts back in.
    pointer(dock, 'pointerdown', 40, 45, 'touch', 1, fakeTarget(profile, 'plot'));
    pointer(dock, 'pointerup', 40, 45, 'touch', 1, fakeTarget(profile, 'plot'));
    expect(scrubTo).toHaveBeenCalledWith(0.4);
  });

  it('does not hover while a press held elsewhere (the track scrubbing) moves over it', () => {
    pointer(dock, 'pointermove', 20, 45, 'mouse');
    expect(timeline.hoverEt).toBe(1200);
    pointer(dock, 'pointermove', 30, 5, 'mouse', 1, fakeTarget(transport, 'chrome'), 1);
    expect(timeline.hoverEt).toBeNull();
  });

  it('seeks on a mouse click, snapped to a nearby event of that row', () => {
    pointer(dock, 'pointerdown', 52, 25, 'mouse', 1, fakeTarget(lane));
    pointer(dock, 'pointerup', 53, 25, 'mouse', 1, fakeTarget(lane));
    expect(scrubTo).toHaveBeenCalledWith(0.5);
    expect(dock.captured.size).toBe(0);
  });

  it('pans on a mouse drag, content following the pointer, without seeking', () => {
    pointer(dock, 'pointerdown', 50, 0, 'mouse');
    pointer(dock, 'pointermove', 60, 0, 'mouse');
    pointer(dock, 'pointermove', 70, 0, 'mouse');
    pointer(dock, 'pointerup', 70, 0, 'mouse');
    // 20 px of a 100 px axis over a 1000 s window: 200 s earlier.
    expect(vs.scrubMin).toBe(800);
    expect(vs.scrubMax).toBe(1800);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(dock.captured.size).toBe(0);
  });

  it('keeps panning when the drag wanders off the axis vertically', () => {
    pointer(dock, 'pointerdown', 50, 50, 'mouse');
    pointer(dock, 'pointermove', 60, 150, 'mouse');
    expect(vs.scrubMin).toBe(900);
  });

  it('leaves a vertical touch swipe to the scrolling region', () => {
    pointer(dock, 'pointerdown', 40, 0);
    pointer(dock, 'pointermove', 41, 30);
    pointer(dock, 'pointercancel', 41, 30);
    expect(scrubTo).not.toHaveBeenCalled();
    expect(vs.scrubMin).toBe(1000);
    expect(dock.captured.size).toBe(0);
  });

  it('pans on a horizontal touch drag and seeks on a tap', () => {
    pointer(dock, 'pointerdown', 40, 0);
    pointer(dock, 'pointermove', 20, 2);
    pointer(dock, 'pointerup', 20, 2);
    expect(vs.scrubMin).toBe(1200);
    expect(scrubTo).not.toHaveBeenCalled();

    pointer(dock, 'pointerdown', 25, 0, 'touch', 2);
    pointer(dock, 'pointerup', 26, 1, 'touch', 2);
    expect(scrubTo).toHaveBeenCalledWith(0.26);
    expect(timeline.hoverEt).toBeNull();
  });

  it('keeps panning when a child hands its implicit touch capture to the dock', () => {
    pointer(dock, 'pointerdown', 80, 0);
    pointer(dock, 'pointermove', 70, 1);
    const childLoss = new Event('lostpointercapture');
    Object.defineProperty(childLoss, 'target', { value: {} });
    dock.dispatchEvent(childLoss);
    pointer(dock, 'pointermove', 50, 1);
    expect(vs.scrubMin).toBe(1300);
  });

  it('scrubs time from a drag that starts on the playhead, with a grab target wider than the line', () => {
    vs.et = 1500; // x = 50 px
    pointer(dock, 'pointerdown', 54, 0, 'mouse');
    pointer(dock, 'pointermove', 70, 0, 'mouse');
    pointer(dock, 'pointerup', 70, 0, 'mouse');
    expect(scrubTo.mock.calls.map(([f]) => f)).toEqual([0.7]);
    // Scrubbing moves time, not the view.
    expect([vs.scrubMin, vs.scrubMax]).toEqual([1000, 2000]);
  });

  it('scrubs from the playhead on touch too, once the drag is horizontal', () => {
    vs.et = 1500;
    pointer(dock, 'pointerdown', 58, 0);
    pointer(dock, 'pointermove', 70, 1);
    expect(scrubTo).toHaveBeenLastCalledWith(0.7);
    expect(vs.scrubMin).toBe(1000);
  });

  it('pans rather than scrubs from just outside the grab target', () => {
    vs.et = 1500;
    pointer(dock, 'pointerdown', 60, 0, 'mouse');
    pointer(dock, 'pointermove', 70, 0, 'mouse');
    expect(scrubTo).not.toHaveBeenCalled();
    expect(vs.scrubMin).toBe(900);
  });

  it('ends the pan when the dock loses capture', () => {
    pointer(dock, 'pointerdown', 30, 0, 'mouse');
    pointer(dock, 'pointermove', 40, 0, 'mouse');
    const loss = new Event('lostpointercapture');
    Object.defineProperty(loss, 'target', { value: dock });
    dock.dispatchEvent(loss);
    pointer(dock, 'pointermove', 80, 0, 'mouse');
    // No longer panning: a move previews rather than pans.
    expect(vs.scrubMin).toBe(900);
    expect(timeline.hoverEt).toBe(900 + 800);
  });

  it('reads out at an event previewed elsewhere, until the pointer inspects a time of its own', () => {
    timeline.linkedEt = 1700;
    expect(ghostEt()).toBe(1700);
    pointer(dock, 'pointermove', 20, 45, 'mouse');
    expect(ghostEt()).toBe(1200);
  });
});

describe('profile row heights', () => {
  it('has exactly two modes, set by the row alone — never by how many profiles exist', () => {
    expect(profileRowHeight(false, true)).toBeLessThanOrEqual(50);
    expect(profileRowHeight(false, true)).toBeGreaterThanOrEqual(44);
    expect(profileRowHeight(true, true)).toBeGreaterThanOrEqual(110);
    expect(profileRowHeight(true, true)).toBeLessThanOrEqual(120);
  });
});

describe('timeline cursor', () => {
  it('shows the scrub cursor near the playhead and while dragging it, grabbing while panning', () => {
    scrubTo.mockClear();
    Object.assign(vs, { scrubBaseMin: 0, scrubBaseMax: 10_000, scrubMin: 1000, scrubMax: 2000, et: 1500 });
    const dock = fakeDock();
    timelineSurface(dock as unknown as HTMLElement, {
      bounds: () => ({ left: 0, width: 100, top: 0, bottom: 100 }),
      targets: () => ({ snapTargets: [] }),
    });
    pointer(dock, 'pointermove', 56, 45, 'mouse');
    expect(dock.dataset.tlCursor).toBe('playhead');
    pointer(dock, 'pointermove', 20, 45, 'mouse');
    expect(dock.dataset.tlCursor).toBeUndefined();
    pointer(dock, 'pointerdown', 20, 45, 'mouse');
    pointer(dock, 'pointermove', 30, 45, 'mouse');
    expect(dock.dataset.tlCursor).toBe('pan');
    pointer(dock, 'pointerup', 30, 45, 'mouse');
    // The pan moved the window 100 s earlier: the playhead is now at 60 px.
    pointer(dock, 'pointerdown', 60, 45, 'mouse');
    expect(dock.dataset.tlCursor).toBe('scrub');
  });
});

describe('timeline wheel and pan', () => {
  beforeEach(() => {
    vs.scrubBaseMin = 0;
    vs.scrubBaseMax = 10_000;
    vs.scrubMin = 1000;
    vs.scrubMax = 2000;
  });

  it('zooms on a vertical wheel and pans on a sideways or Shift wheel', () => {
    expect(wheelIntent({ deltaX: 0, deltaY: -40, shiftKey: false })).toEqual({ zoomIn: true });
    expect(wheelIntent({ deltaX: 30, deltaY: 5, shiftKey: false })).toEqual({ pan: 30 });
    expect(wheelIntent({ deltaX: 0, deltaY: 40, shiftKey: true })).toEqual({ pan: 40 });
    expect(wheelIntent({ deltaX: 0, deltaY: 0, shiftKey: false })).toBeNull();
  });

  it('reads a wheel stream as gestures: smooth zoom, pan, scroll, locked until the input goes quiet', () => {
    const read = wheelGesture(160);
    const ev = (deltaX: number, deltaY: number, keys: Partial<WheelEvent> = {}) =>
      ({ deltaX, deltaY, deltaMode: 0, shiftKey: false, ctrlKey: false, metaKey: false, ...keys });
    const at = (now: number, overRuler = false) => ({ now, overRuler, pagePx: 800 });
    // A horizontal swipe pans, and its diagonal drift stays a pan.
    expect(read(ev(30, 4), at(0))).toEqual({ kind: 'pan', px: 30 });
    expect(read(ev(2, 12), at(16))).toEqual({ kind: 'pan', px: 2 });
    // Quiet, then a vertical scroll over the tracks: scrolling, not zoom.
    expect(read(ev(0, 40), at(500))).toEqual({ kind: 'scroll' });
    expect(read(ev(6, 1), at(520))).toEqual({ kind: 'scroll' });
    // Ctrl/⌘ (and a pinch) zoom anywhere, even mid-gesture.
    expect(read(ev(0, -10, { ctrlKey: true }), at(540))).toMatchObject({ kind: 'zoom' });
    // Over the time bar a plain vertical wheel zooms.
    expect(read(ev(0, -100), at(2000, true))).toMatchObject({ kind: 'zoom' });
    // Shift+wheel on a mouse pans by its vertical delta.
    expect(read(ev(0, 50, { shiftKey: true }), at(4000))).toEqual({ kind: 'pan', px: 50 });
  });

  it('normalizes delta units and zooms smoothly, by the delta, not a fixed step', () => {
    expect(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800)).toEqual({ dx: 0, dy: 48 });
    expect(wheelPixels({ deltaX: 1, deltaY: 0, deltaMode: 2 }, 800)).toEqual({ dx: 800, dy: 0 });
    // Many tiny trackpad events add up to one notch's zoom.
    const tiny = Array.from({ length: 50 }, () => wheelZoomFactor(-2, false)).reduce((a, b) => a * b, 1);
    expect(tiny).toBeCloseTo(wheelZoomFactor(-100, false), 10);
    expect(wheelZoomFactor(-1, false)).toBeGreaterThan(0.99);
    expect(wheelZoomFactor(-1e6, false)).toBe(0.5);
    expect(wheelZoomFactor(-5, true)).toBeLessThan(wheelZoomFactor(-5, false));
  });

  it('zooms by a factor about an anchor, clamped to the narrowest window and the base range', () => {
    expect(zoomScrubberBy(0.5, 1500)).toBe(true);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([1250, 1750]);
    expect(zoomScrubberBy(1e-9, 1500)).toBe(true);
    expect(vs.scrubMax - vs.scrubMin).toBeCloseTo(2, 6);
    expect(zoomScrubberBy(0.5, 1500)).toBe(false);
    expect(zoomScrubberBy(1e9, 1500)).toBe(true);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([0, 10_000]);
    expect(zoomScrubberBy(2, 1500)).toBe(false);
  });

  it('pans without changing the span, stopping at the base range', () => {
    panScrubberBy(500);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([1500, 2500]);
    panScrubberBy(-5000);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([0, 1000]);
    panScrubberBy(1e9);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([9000, 10_000]);
  });
});

describe('timeline hover targets', () => {
  const opts = {
    snapTargets: [{ fraction: 0.2, id: 'instant' }, { fraction: 0.4, id: 'long' }, { fraction: 0.9, id: 'long' }],
    spans: [{ start: 0.4, end: 0.9, id: 'long' }, { start: 0.5, end: 0.6, id: 'short' }],
  };

  it('previews a snapped edge first, then the shortest interval the hover is inside', () => {
    expect(hoverTarget(0.202, 1000, opts)).toEqual({ at: 0.2, id: 'instant' });
    expect(hoverTarget(0.55, 1000, opts)).toEqual({ at: 0.55, id: 'short' });
    expect(hoverTarget(0.7, 1000, opts)).toEqual({ at: 0.7, id: 'long' });
    expect(hoverTarget(0.3, 1000, opts)).toEqual({ at: 0.3, id: null });
  });

  it('maps a press on a row that draws no marks straight to the time under the pointer (#344 Dec 30)', () => {
    const none = { snapTargets: [], spans: [] };
    for (const f of [0, 0.001, 0.25, 0.5, 0.999, 1]) {
      expect(pressTarget(f, 1200, none)).toEqual({ kind: 'seek', at: f });
      expect(hoverTarget(f, 1200, none)).toEqual({ at: f, id: null });
    }
  });

  it('resolves a press to the same target as the hover (#344 Dec 29)', () => {
    expect(pressTarget(0.202, 1000, opts)).toEqual({ kind: 'choose', id: 'instant', at: 0.2 });
    expect(pressTarget(0.3, 1000, opts)).toEqual({ kind: 'seek', at: 0.3 });
    // A cluster never chooses a member: the press seeks to the pointer's time.
    const dense = { snapTargets: [{ fraction: 0.5, id: 'cluster:transport:x:3' }], spans: [{ start: 0.48, end: 0.53, id: 'cluster:transport:x:3' }] };
    expect(pressTarget(0.505, 1000, dense)).toEqual({ kind: 'seek', at: 0.505 });
  });

  it('keys events by query as well as id, since result ids recur across searches', () => {
    expect(eventKey({ id: 'result-1', queryId: 'a' })).not.toBe(eventKey({ id: 'result-1', queryId: 'b' }));
  });
});

describe('timeline framing', () => {
  beforeEach(() => {
    vs.scrubBaseMin = 0;
    vs.scrubBaseMax = 10_000;
  });

  it('frames a requested window, within the base range and minimum span', () => {
    setScrubberWindow(2000, 3000);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([2000, 3000]);
    setScrubberWindow(9500, 11_000);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([8500, 10_000]);
    setScrubberWindow(500, 500);
    expect(vs.scrubMax - vs.scrubMin).toBe(2);
    setScrubberWindow(-1e9, 1e9);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([0, 10_000]);
  });
});

describe('compact clock', () => {
  const t = '2030-07-29 18:31:21 UTC';
  it('keeps the date to the end: zone, then seconds, then two lines', () => {
    expect(clockLines(t, Infinity)).toEqual(['2030-07-29 18:31:21 UTC']);
    expect(clockLines(t, 170)).toEqual(['2030-07-29 18:31:21']);
    expect(clockLines(t, 140)).toEqual(['2030-07-29 18:31']);
    expect(clockLines(t, 60)).toEqual(['2030-07-29', '18:31']);
    // A narrow desktop window, expanded: date over the whole time (layout 1C).
    expect(clockLines(t, Infinity, true)).toEqual(['2030-07-29', '18:31:21 UTC']);
    for (const room of [0, 60, 140, 170, 1000]) expect(clockLines(t, room)[0]).toMatch(/^2030-07-29/);
  });
  it('leaves text that is not a UTC timestamp whole', () => {
    expect(clockLines('J2000 +40.0 yr', 10)).toEqual(['J2000 +40.0 yr']);
  });
});

describe('stacked rows', () => {
  it('a phone row adds its header line over the same plot modes', () => {
    expect(profileRowHeight(false, false)).toBeGreaterThan(TL_HEAD_PX + 24);
    expect(profileRowHeight(true, false) - profileRowHeight(false, false))
      .toBe(profileRowHeight(true, true) - profileRowHeight(false, true));
  });
});
