/**
 * Ticks for the local time ruler (#344 re-review): calendar-aligned UTC
 * positions across the visible window, spaced so labels never crowd.
 * Pure: the caller supplies the ET→Unix-seconds offset for the window.
 */
export interface RulerTick {
  /** Position across the window, 0..1. */
  fraction: number;
  label: string;
  /** A coarser boundary (a new day, month or year). */
  major: boolean;
}

const MIN = 60, HOUR = 3600, DAY = 86400;
const FIXED = [1, 2, 5, 10, 15, 30, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY];
const MONTHS = [1, 3, 6];
const YEARS = [1, 2, 5, 10, 20, 50, 100];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Ticks for [startEt, endEt] drawn across `widthPx`, at most one per
 * `minGapPx`. `unixOffset` converts ET to Unix seconds (unix = et + offset)
 * near this window.
 */
export function rulerTicks(startEt: number, endEt: number, widthPx: number, unixOffset: number, minGapPx = 80): RulerTick[] {
  const span = endEt - startEt;
  if (!(span > 0) || !(widthPx > 0) || !Number.isFinite(unixOffset)) return [];
  const maxCount = Math.max(1, Math.floor(widthPx / minGapPx));
  const u0 = startEt + unixOffset, u1 = endEt + unixOffset;
  const at = (u: number) => (u - u0) / span;
  const out: RulerTick[] = [];

  const fixed = FIXED.find(step => span / step <= maxCount);
  if (fixed != null) {
    const first = Math.ceil(u0 / fixed) * fixed;
    for (let u = first; u <= u1 && out.length < 500; u += fixed) {
      const d = new Date(u * 1000);
      const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
      const dayLabel = `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`;
      const label = fixed >= DAY || midnight ? dayLabel
        : fixed < MIN ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
        : `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      out.push({ fraction: at(u), label, major: fixed < DAY ? midnight : d.getUTCDate() === 1 });
    }
    return out;
  }

  const startDate = new Date(u0 * 1000);
  const months = MONTHS.find(m => span / (m * 30.44 * DAY) <= maxCount);
  if (months != null) {
    let y = startDate.getUTCFullYear(), m = Math.ceil(startDate.getUTCMonth() / months) * months;
    for (let i = 0; i < 500; i++) {
      if (m >= 12) { y += Math.floor(m / 12); m %= 12; }
      const u = Date.UTC(y, m, 1) / 1000;
      if (u > u1) break;
      if (u >= u0) out.push({ fraction: at(u), label: m === 0 ? String(y) : `${MONTH_NAMES[m]} ${y}`, major: m === 0 });
      m += months;
    }
    return out;
  }

  const years = YEARS.find(n => span / (n * 365.25 * DAY) <= maxCount) ?? Math.ceil(span / (365.25 * DAY) / maxCount);
  let y = Math.ceil(startDate.getUTCFullYear() / years) * years;
  for (let i = 0; i < 500; i++, y += years) {
    const u = Date.UTC(y, 0, 1) / 1000;
    if (u > u1) break;
    if (u >= u0) out.push({ fraction: at(u), label: String(y), major: y % (years * 5) === 0 });
  }
  return out;
}
