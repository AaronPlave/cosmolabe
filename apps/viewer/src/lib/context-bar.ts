/**
 * Where the tracking readout goes along the top of the scene (#341).
 *
 * It belongs to the viewport, so it stays in the middle while it fits there. Docked
 * panels start at the same height, and the widest ones reach under it: then it moves
 * over by as much as it must, and no further. Where what is left between two docks is
 * too narrow to read it in, it keeps the whole width and the docks start below it.
 *
 * Only docked panels count. One the user floated is where they want it.
 */
export const CONTEXT_MARGIN = 12;

/** Enough for what is tracked and the frame, shortened. */
export const CONTEXT_ROOM = 280;
/** Coordinates are never shortened, so with a surface target there has to be more. */
export const CONTEXT_ROOM_TARGET = 500;

export interface ContextPlace {
  left: number;
  maxWidth: number;
  /** The docks start below it. */
  strip: boolean;
}

/**
 * `left` and `right` are how far what is docked, the rail included, reaches in from
 * each side; `rail` is the rail alone. `bar` is the readout's width as it is now.
 */
export function placeContext(at: { width: number; rail: number; left: number; right: number; bar: number; room: number }): ContextPlace {
  const between = at.width - at.left - at.right - 2 * CONTEXT_MARGIN;
  const strip = between < at.room;
  const from = (strip ? at.rail : at.left) + CONTEXT_MARGIN;
  const to = at.width - (strip ? 0 : at.right) - CONTEXT_MARGIN;
  const maxWidth = Math.max(0, to - from);
  const bar = Math.min(at.bar, maxWidth);
  return { left: Math.round(Math.max(from, Math.min(at.width / 2 - bar / 2, to - bar))), maxWidth, strip };
}
