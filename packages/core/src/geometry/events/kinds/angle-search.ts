import type { EventParamSpec, EtInterval, EtSeconds, EventMetric } from '../types.js';

/**
 * Shared machinery for the angular kinds (`angular-separation`, `phase-angle`).
 *
 * Both search one angle in [0°, 180°] against a threshold, or for its extrema,
 * and both leave the search to CSPICE: GFSEP for separation, GFPA (or, for a
 * geometric phase on a provider without it, the identical GFSEP from the
 * target) for phase. Nothing here moves a boundary GF reported.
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
  /** One GF call over `cnfine` for `relate`/`refval` (rad), in search epochs. */
  scan(relate: string, refval: number, step: EtSeconds, cnfine: EtInterval[]): Promise<EtInterval[]>;
  /**
   * The searched angle (rad) at one epoch, exactly the quantity `scan`
   * compares, or undefined when it cannot be measured.
   */
  measure?(et: EtSeconds): Promise<number | undefined>;
}

/** A found interval or instant. */
export type AngleHit = { kind: 'interval'; start: EtSeconds; end: EtSeconds } | { kind: 'instant'; et: EtSeconds };

/** Runs one angular search: GF's windows as it reported them. */
export async function searchAngle(
  spec: AngleSearchSpec,
  relation: AngleRelation,
  refval: number,
  step: EtSeconds,
  window: EtInterval,
): Promise<AngleHit[]> {
  const found = await spec.scan(relation, refval, step, [window]);
  return found.map((w) => (relation === '<' || relation === '>') && w.end > w.start
    ? { kind: 'interval' as const, start: w.start, end: w.end }
    : { kind: 'instant' as const, et: w.end > w.start ? (w.start + w.end) / 2 : w.start });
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

/** Degrees for a label; the UI formats metrics itself. */
export function formatDeg(deg: number): string {
  return `${Number(deg.toFixed(3))}°`;
}
