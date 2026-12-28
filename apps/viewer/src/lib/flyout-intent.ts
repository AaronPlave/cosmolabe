/**
 * When a flyout beside the rail opens, switches and closes for a mouse (#341).
 *
 * A flyout is either a preview or held. Hover makes a preview: it opens after a
 * pause, follows the pointer from one launcher to the next at once, and closes as
 * soon as the pointer has left. A press, or using what is in it, holds it: hover
 * then neither closes it nor changes what it shows, so the row someone is on
 * cannot be swapped from under them. Nothing here moves focus or opens a tool.
 */
export interface Point { x: number; y: number }
export interface Box { left: number; top: number; bottom: number }

/** Long enough that crossing the rail to reach the scene opens nothing. */
export const HOVER_DELAY = 220;
/** Long enough to step off an edge by accident; the scene is wanted back at once. */
export const LEAVE_GRACE = 90;
/** Long enough to reach the flyout, for a pointer on its way there. */
export const AIM_LEAVE_GRACE = 260;
/** How long a launcher that is only on the way to the flyout waits. */
export const AIM_GRACE = 140;

/**
 * Whether a move from `from` to `to` is on its way to the flyout: inside the
 * triangle from where the pointer was to the flyout's near edge. A lower row is
 * reached diagonally, over the launchers below the one that is open.
 */
export function headingInto(from: Point, to: Point, box: Box): boolean {
  const run = box.left - from.x;
  const t = (to.x - from.x) / run;
  if (run <= 0 || t <= 0 || t > 1) return false;
  return to.y >= from.y + (box.top - from.y) * t - 2 && to.y <= from.y + (box.bottom - from.y) * t + 2;
}

export interface FlyoutView {
  current: () => string | null;
  show: (id: string) => void;
  hide: () => void;
  box: () => Box | null;
}

export function createFlyoutIntent(view: FlyoutView) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  let last: Point | null = null;

  const clear = () => { clearTimeout(timer); timer = undefined; };
  const later = (ms: number, run: () => void) => { clear(); timer = setTimeout(run, ms); };
  const isHeld = () => held && view.current() !== null;
  const aimed = (at: Point) => {
    const box = view.box();
    return !!last && !!box && headingInto(last, at, box);
  };

  return {
    /** The mouse moved over the rail. */
    move(at: Point) { last = at; },
    /** The mouse came onto a launcher. */
    enter(id: string, at: Point) {
      clear();
      if (isHeld()) return;
      held = false;
      const open = view.current();
      if (open === id) return;
      if (!open) later(HOVER_DELAY, () => view.show(id));
      else if (aimed(at)) later(AIM_GRACE, () => view.show(id));
      else view.show(id);
    },
    /** The mouse is on neither a launcher nor the flyout; `at` where it left the rail for. */
    leave(at?: Point) {
      clear();
      if (view.current() && !isHeld()) later(at && aimed(at) ? AIM_LEAVE_GRACE : LEAVE_GRACE, view.hide);
    },
    /** The mouse is on the flyout. */
    inside: clear,
    /** Something in the flyout was used, so it no longer goes with the pointer. */
    hold() { held = true; clear(); },
    /** A launcher was pressed. Returns whether its flyout is open now. */
    press(id: string): boolean {
      clear();
      if (view.current() === id && held) { view.hide(); return false; }
      held = true;
      view.show(id);
      return true;
    },
    cancel: clear,
  };
}
