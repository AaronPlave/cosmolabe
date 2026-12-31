/**
 * Display helpers for the Trajectory section (#349): units that fit short
 * and long durations alike, a precision that never shows floating-point
 * residue, and when the streamed-kernel buffer actually limits the selected
 * object's own path. Stored durations are never changed by display.
 */
export const UNITS = { s: 1, min: 60, h: 3600, d: 86400, yr: 365.25 * 86400 } as const;
export type DurationUnit = keyof typeof UNITS;

/** The largest unit in which `seconds` is at least two. */
export function pickUnit(seconds: number): DurationUnit {
  return seconds >= 2 * UNITS.yr ? 'yr' : seconds >= 2 * UNITS.d ? 'd' : seconds >= 2 * UNITS.h ? 'h' : seconds >= 2 * UNITS.min ? 'min' : 's';
}

/**
 * `seconds` in `unit`, to four decimals, so 7,199.99 s reads 2 h, not
 * 1.99999722. A tiny non-zero value keeps two significant digits.
 */
export function formatDuration(seconds: number, unit: DurationUnit): string {
  const v = seconds / UNITS[unit];
  const rounded = Number(v.toFixed(4));
  return String(rounded === 0 && v !== 0 ? Number(v.toPrecision(2)) : rounded);
}

/** A duration in words, in its own unit: "45 min", "3.5 d". */
export function humanDuration(seconds: number): string {
  const u = pickUnit(seconds);
  const v = seconds / UNITS[u];
  return `${Number.isInteger(v) ? v : v.toFixed(1)} ${u}`;
}

/**
 * A note on the streamed-kernel buffer, only where it bears on this object:
 * its own trajectory is streamed and a requested side runs past the limit.
 * A planet from an eager ephemeris, or a trail within the limit, gets none.
 */
export function bufferLimitNote(o: { streamedTrajectory: boolean; limitSeconds: number | null; past: number; future: number }): string | null {
  if (!o.streamedTrajectory || o.limitSeconds == null) return null;
  const over = (['past', 'future'] as const).filter(side => o[side] > o.limitSeconds!);
  if (!over.length) return null;
  const sides = over.length === 2 ? 'Past and future' : over[0] === 'past' ? 'The past' : 'The future';
  return `${sides} beyond ${humanDuration(o.limitSeconds)} is cut by the streamed kernel buffer for this object.`;
}
