/**
 * The timeline's range control vocabulary (#344): real names for the window
 * the axis shows (Hour, Day, Week, Month, Year, Mission) and its actual
 * extent, in place of single-letter buttons and a separate caption.
 *
 * A preset is named only when it was chosen and the window still is that
 * span: a manual zoom shows the span itself, even one that happens to land
 * on a day, so a manual zoom never masquerades as a preset (#344 owner
 * review). "Mission" is the whole navigable range, however it got there.
 */

export type RangePresetId = 'hour' | 'day' | 'week' | 'month' | 'year';

export const RANGE_PRESETS: readonly { id: RangePresetId; label: string; seconds: number }[] = [
  { id: 'hour', label: 'Hour', seconds: 3600 },
  { id: 'day', label: 'Day', seconds: 86400 },
  { id: 'week', label: 'Week', seconds: 7 * 86400 },
  { id: 'month', label: 'Month', seconds: 2629746 },
  { id: 'year', label: 'Year', seconds: 31556952 },
];

/** Relative tolerance for "the window is still this preset". */
const PRESET_TOLERANCE = 0.005;

/**
 * Which named range the window is: `mission` when it shows the whole
 * navigable range; the preset last chosen (`chosen`, its span in seconds)
 * while the window still is that span; else null.
 */
export function activeRange(span: number, baseSpan: number, chosen: number | null = null): RangePresetId | 'mission' | null {
  if (!(span > 0)) return null;
  // The whole range only when it is the whole range (to rounding), not
  // within a percent of it: a 1 % shortfall of a decade is a month.
  if (baseSpan > 0 && span >= baseSpan * (1 - 1e-6)) return 'mission';
  if (chosen == null) return null;
  for (const p of RANGE_PRESETS) {
    if (p.seconds === chosen && Math.abs(span - p.seconds) <= p.seconds * PRESET_TOLERANCE) return p.id;
  }
  return null;
}

/** Whether a window of `span` is still the chosen preset's span. */
export function keepsChosenRange(span: number, chosen: number | null): boolean {
  return chosen != null && Math.abs(span - chosen) <= chosen * PRESET_TOLERANCE;
}

/** Presets that fit in the navigable range, so none is offered that cannot apply. */
export function availablePresets(baseSpan: number) {
  return RANGE_PRESETS.filter(p => p.seconds < baseSpan * (1 - PRESET_TOLERANCE));
}

/** A span in words: "45 s", "12 min", "6.5 hr", "3.2 d", "4.1 mo", "7.9 yr". */
export function spanWords(seconds: number): string {
  const s = Math.abs(seconds);
  const fmt = (v: number) => (v >= 10 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, ''));
  if (s < 120) return `${Math.round(s)} s`;
  if (s < 7200) return `${fmt(s / 60)} min`;
  if (s < 2 * 86400) return `${fmt(s / 3600)} hr`;
  if (s < 60 * 86400) return `${fmt(s / 86400)} d`;
  if (s < 2 * 31556952) return `${fmt(s / 2629746)} mo`;
  return `${fmt(s / 31556952)} yr`;
}

/**
 * The range control's name for a window: the preset, "Mission" (or "Full
 * range" when the base range is plain data coverage, not a mission's
 * extent), or the span.
 */
export function rangeName(span: number, baseSpan: number, chosen: number | null = null, baseIsMission = true): string {
  const active = activeRange(span, baseSpan, chosen);
  if (active === 'mission') return baseIsMission ? 'Mission' : 'Full range';
  if (active) return RANGE_PRESETS.find(p => p.id === active)!.label;
  return spanWords(span);
}

const UTC = /^(\d{4})-(\d{2}-\d{2}) (\d{2}:\d{2})(:\d{2}(?:\.\d+)?)? ?(?:UTC)?$/;

/**
 * The window's actual extent from its two UTC stamps (`YYYY-MM-DD HH:MM:SS
 * UTC`), as compactly as stays unambiguous:
 *
 * - years-long windows give dates only: `2004-06-30 – 2017-09-15`;
 * - a window inside one day gives its date once: `2005-01-14 09:10 – 11:10`
 *   (with seconds under two minutes);
 * - otherwise date and time at both ends, the year once when shared:
 *   `2005-01-13 22:13 – 01-14 22:13`.
 *
 * Text that is not such a stamp (a SPICE-free scene's fallback) is joined as is.
 */
export function extentText(startUtc: string, endUtc: string, spanSeconds: number): string {
  const a = UTC.exec(startUtc.trim());
  const b = UTC.exec(endUtc.trim());
  if (!a || !b) return `${startUtc} – ${endUtc}`;
  const [, ya, da, ta, sa = ''] = a;
  const [, yb, db, tb, sb = ''] = b;
  if (spanSeconds >= 60 * 86400) return `${ya}-${da} – ${yb}-${db}`;
  const secs = spanSeconds < 120;
  const timeA = secs ? `${ta}${sa.slice(0, 3)}` : ta;
  const timeB = secs ? `${tb}${sb.slice(0, 3)}` : tb;
  if (ya === yb && da === db) return `${ya}-${da} ${timeA} – ${timeB}`;
  return `${ya}-${da} ${timeA} – ${ya === yb ? '' : `${yb}-`}${db} ${timeB}`;
}
