import type { EventParamSpec, EtInterval, EtSeconds, EventMetric } from '../types.js';

/**
 * Shared machinery for the angular kinds (`angular-separation`, `phase-angle`).
 *
 * Both search one angle in [0°, 180°] against a threshold, or for its extrema,
 * with CSPICE GFSEP doing the scan. For separation, and for phase angle without
 * aberration correction, GFSEP computes exactly the quantity the user asked for,
 * and its windows are the answer as they stand.
 *
 * A corrected phase angle is the one case it does not: CSPICE's phase angle
 * (`phaseq`, the quantity `gfpa` searches) puts the target at the observer's
 * light-time epoch, which no GFSEP call can express, and `gfpa` is not in this
 * CSPICE build. There GFSEP scans the *geometric* phase, offset by the light
 * time, and every boundary and extremum it finds is then solved against
 * `phaseq` itself with the requested correction. CSPICE still decides where to
 * look and what the angle is; only the last root polish happens here.
 */

/** How the angle is compared: a threshold relation, or one of GF's extrema. */
export type AngleRelation = '<' | '>' | '=' | 'LOCMIN' | 'LOCMAX' | 'ABSMIN' | 'ABSMAX';

export const ANGLE_RELATIONS: readonly AngleRelation[] = ['<', '>', '=', 'LOCMIN', 'LOCMAX', 'ABSMIN', 'ABSMAX'];

/** Relations compared against a threshold; the rest are extrema. */
export const THRESHOLD_RELATIONS: readonly string[] = ['<', '>', '='];

const DEG = Math.PI / 180;

/** The relation and threshold params both angular kinds declare. */
export function angleParams(quantity: string, defaultThreshold: number): EventParamSpec[] {
  return [
    {
      kind: 'choice',
      key: 'relation',
      label: 'Condition',
      default: '<',
      options: [
        { value: '<', label: 'Smaller than' },
        { value: '>', label: 'Larger than' },
        { value: '=', label: 'Crosses' },
        { value: 'LOCMIN', label: 'Each minimum' },
        { value: 'LOCMAX', label: 'Each maximum' },
        { value: 'ABSMIN', label: 'Smallest in window' },
        { value: 'ABSMAX', label: 'Largest in window' },
      ],
    },
    {
      kind: 'number',
      key: 'angleDeg',
      label: 'Angle',
      unit: 'deg',
      default: defaultThreshold,
      min: 0,
      max: 180,
      increment: 0.1,
      when: { key: 'relation', values: THRESHOLD_RELATIONS },
      help: `Threshold the ${quantity} is compared against, in degrees between 0 and 180.`,
    },
  ];
}

/** Validation shared by both kinds; `undefined` when the params are usable. */
export function validateAngleParams(params: { relation?: unknown; angleDeg?: unknown } | undefined): string | undefined {
  const relation = params?.relation;
  if (typeof relation !== 'string' || !(ANGLE_RELATIONS as readonly string[]).includes(relation)) {
    return 'Condition must be one of <, >, =, LOCMIN, LOCMAX, ABSMIN, ABSMAX';
  }
  if (!THRESHOLD_RELATIONS.includes(relation)) return undefined;
  const angle = params?.angleDeg;
  // 0° and 180° are the ends of the range: "< 0°" and "> 180°" can never hold,
  // and "< 180°" holds everywhere but at exact opposition, so neither end is a
  // threshold a search can answer meaningfully.
  if (typeof angle !== 'number' || !Number.isFinite(angle) || angle <= 0 || angle >= 180) {
    return 'Angle must be a number of degrees strictly between 0 and 180';
  }
  return undefined;
}

/** Degrees, as the UI formats them. */
export function angleMetric(key: string, label: string, rad: number): EventMetric {
  return { key, label, value: rad / DEG, unit: 'deg', precision: 3 };
}

/** What one angular search needs from its kind. */
export interface AngleSearchSpec {
  /**
   * One GFSEP call over `cnfine` for `relate`/`refval` (rad). Its epochs are
   * scan epochs, which `lag` maps to observer epochs.
   */
  scan(relate: string, refval: number, step: EtSeconds, cnfine: EtInterval[]): Promise<EtInterval[]>;
  /** The searched angle (rad) at one observer epoch, or undefined when it cannot be measured. */
  measure?(et: EtSeconds): Promise<number | undefined>;
  /**
   * Seconds by which the scanned quantity lags the searched one at observer
   * epoch `et`: a scan feature at scan epoch `s` belongs near `s + lag`.
   * Absent when the scan already is the searched quantity, in which case its
   * windows are returned exactly as GF found them.
   */
  lag?(et: EtSeconds): Promise<number>;
}

/** A found interval or instant, in observer epochs. */
export type AngleHit = { kind: 'interval'; start: EtSeconds; end: EtSeconds } | { kind: 'instant'; et: EtSeconds };

/** Bisection stops when the bracket is this narrow (s). */
const ROOT_TOLERANCE = 1e-4;
/** Golden-section stops when the bracket is this narrow (s). */
const EXTREMUM_TOLERANCE = 0.05;

/**
 * Runs one angular search: GF windows as they stand when the scan is exact,
 * otherwise light-time-shifted and solved against the measured angle.
 */
export async function searchAngle(
  spec: AngleSearchSpec,
  relation: AngleRelation,
  refval: number,
  step: EtSeconds,
  window: EtInterval,
): Promise<AngleHit[]> {
  if (!spec.lag) {
    const found = await spec.scan(relation, refval, step, [window]);
    return found.map((w) => (relation === '<' || relation === '>') && w.end > w.start
      ? { kind: 'interval' as const, start: w.start, end: w.end }
      : { kind: 'instant' as const, et: w.end > w.start ? (w.start + w.end) / 2 : w.start });
  }

  const measure = spec.measure;
  if (!measure) throw new Error('A light-time corrected angle search needs the provider to measure the angle');
  const lag = spec.lag;

  // Scan the window the corrected quantity maps back onto, so a crossing just
  // inside the start is not lost to the shift.
  const lagStart = await lag(window.start);
  const lagEnd = await lag(window.end);
  const scanWindow = { start: window.start - lagStart, end: window.end - lagEnd };
  if (!(scanWindow.end > scanWindow.start)) return [];
  const found = await spec.scan(relation, refval, step, [scanWindow]);
  const toObserver = async (s: EtSeconds) => s + await lag(s);
  const clamp = (et: EtSeconds) => Math.min(window.end, Math.max(window.start, et));
  const f = async (et: EtSeconds) => {
    const value = await measure(et);
    if (value === undefined || !Number.isFinite(value)) throw new Error('The angle could not be measured while refining a boundary');
    return value - refval;
  };
  const reach = Math.max(step, 600, 4 * Math.max(Math.abs(lagStart), Math.abs(lagEnd)));

  if (relation === '<' || relation === '>') {
    const hits: AngleHit[] = [];
    for (const w of found) {
      const start = Math.abs(w.start - scanWindow.start) < 1e-6 ? window.start : await crossingNear(f, clamp(await toObserver(w.start)), reach);
      const end = Math.abs(w.end - scanWindow.end) < 1e-6 ? window.end : await crossingNear(f, clamp(await toObserver(w.end)), reach);
      if (!(end > start)) continue;
      // A boundary the correction could not bracket is a grazing window: keep
      // it only if the corrected condition holds inside it.
      const mid = await f((start + end) / 2);
      if (relation === '<' ? mid >= 0 : mid <= 0) continue;
      hits.push({ kind: 'interval', start, end });
    }
    return mergeHits(hits);
  }

  if (relation === '=') {
    const out: AngleHit[] = [];
    for (const w of found) {
      const et = await crossingNear(f, clamp(await toObserver(w.start)), reach);
      if (et >= window.start && et <= window.end) out.push({ kind: 'instant', et });
    }
    return dedupeInstants(out);
  }

  // Extrema: polish each GF candidate against the corrected angle. The bracket
  // is local by construction — a step either side is where GF found it.
  const sense = relation === 'LOCMIN' || relation === 'ABSMIN' ? 1 : -1;
  const half = Math.max(step / 2, 60, Math.abs(lagStart), Math.abs(lagEnd));
  const candidates: { et: EtSeconds; value: number }[] = [];
  for (const w of found) {
    const guess = clamp(await toObserver((w.start + w.end) / 2));
    const et = await extremumNear(async (t) => sense * (await f(t)), guess, half, window);
    candidates.push({ et, value: sense * (await f(et)) });
  }
  if (relation === 'ABSMIN' || relation === 'ABSMAX') {
    const best = candidates.reduce<typeof candidates[number] | undefined>((a, c) => (!a || c.value < a.value ? c : a), undefined);
    return best ? [{ kind: 'instant', et: best.et }] : [];
  }
  return dedupeInstants(candidates.map((c) => ({ kind: 'instant' as const, et: c.et })));
}

/**
 * The extreme angle inside one window and when it occurs — the number a
 * threshold window is about, since its ends sit on the threshold.
 */
export async function angleExtremum(
  spec: AngleSearchSpec,
  relate: 'ABSMIN' | 'ABSMAX',
  step: EtSeconds,
  window: EtInterval,
): Promise<{ et: EtSeconds; rad: number } | undefined> {
  if (!spec.measure) return undefined;
  if (!(window.end > window.start)) {
    const rad = await spec.measure(window.start);
    return rad === undefined ? undefined : { et: window.start, rad };
  }
  const hits = await searchAngle(spec, relate, 0, step, window);
  let best: { et: EtSeconds; rad: number } | undefined;
  for (const hit of hits) {
    const et = hit.kind === 'instant' ? hit.et : (hit.start + hit.end) / 2;
    const rad = await spec.measure(et);
    if (rad === undefined || !Number.isFinite(rad)) continue;
    if (!best || (relate === 'ABSMIN' ? rad < best.rad : rad > best.rad)) best = { et, rad };
  }
  return best;
}

/**
 * The root of `f` nearest `guess`: brackets outward from one second until the
 * sign changes, then bisects. Without a sign change inside `reach` the window
 * is grazing at this boundary, and the guess is returned unchanged.
 */
async function crossingNear(f: (et: EtSeconds) => Promise<number>, guess: EtSeconds, reach: number): Promise<EtSeconds> {
  const f0 = await f(guess);
  if (f0 === 0) return guess;
  for (let h = 1; h <= reach * 2; h *= 2) {
    for (const t of [guess - h, guess + h]) {
      const ft = await f(t);
      if (ft === 0) return t;
      if (Math.sign(ft) !== Math.sign(f0)) return bisect(f, Math.min(guess, t), Math.max(guess, t), t < guess ? ft : f0);
    }
  }
  return guess;
}

async function bisect(f: (et: EtSeconds) => Promise<number>, lo: EtSeconds, hi: EtSeconds, flo: number): Promise<EtSeconds> {
  for (let i = 0; i < 80 && hi - lo > ROOT_TOLERANCE; i++) {
    const mid = (lo + hi) / 2;
    const fm = await f(mid);
    if (fm === 0) return mid;
    if (Math.sign(fm) === Math.sign(flo)) { lo = mid; flo = fm; } else { hi = mid; }
  }
  return (lo + hi) / 2;
}

/** Golden-section minimum of `g` within `guess ± half`, clipped to `window`. */
async function extremumNear(
  g: (et: EtSeconds) => Promise<number>,
  guess: EtSeconds,
  half: number,
  window: EtInterval,
): Promise<EtSeconds> {
  let a = Math.max(window.start, guess - half);
  let b = Math.min(window.end, guess + half);
  if (!(b > a)) return guess;
  const r = (Math.sqrt(5) - 1) / 2;
  let c = b - r * (b - a);
  let d = a + r * (b - a);
  let gc = await g(c);
  let gd = await g(d);
  for (let i = 0; i < 100 && b - a > EXTREMUM_TOLERANCE; i++) {
    if (gc < gd) { b = d; d = c; gd = gc; c = b - r * (b - a); gc = await g(c); }
    else { a = c; c = d; gc = gd; d = a + r * (b - a); gd = await g(d); }
  }
  return (a + b) / 2;
}

function mergeHits(hits: AngleHit[]): AngleHit[] {
  const spans = hits.filter((h): h is Extract<AngleHit, { kind: 'interval' }> => h.kind === 'interval')
    .sort((x, y) => x.start - y.start);
  const out: Extract<AngleHit, { kind: 'interval' }>[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

function dedupeInstants(hits: AngleHit[]): AngleHit[] {
  const ets = hits.flatMap((h) => (h.kind === 'instant' ? [h.et] : [])).sort((x, y) => x - y);
  return ets.filter((et, i) => i === 0 || et - ets[i - 1] > 1).map((et) => ({ kind: 'instant' as const, et }));
}

/** Degrees for a label; the UI formats metrics itself. */
export function formatDeg(deg: number): string {
  return `${Number(deg.toFixed(3))}°`;
}
