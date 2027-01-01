/**
 * Continuous geometry profiles — the time-series half of the analysis
 * timeline (#65), counterpart to the event lanes.
 *
 * Sampling policy: a profile is a *display* sampling of
 * `Universe.absolutePositionOf` across whatever window the timeline is
 * currently drawing, at a density set by how many pixels that window has. It
 * has nothing to do with a geometry-finder search step and needs no SPICE
 * kernels, so profiles work on every catalog — Keplerian, TLE and sampled
 * trajectories included — which the event path cannot promise. Zooming the
 * timeline resamples; playback does not.
 *
 * Framework-free on purpose: the timeline rows are the Svelte side, and this
 * is what they, and the tests, share.
 */
import { surfacePointTargetGeometry, type EtInterval, type SurfacePointEndpoint, type Universe } from '@cosmolabe/core';
import { formatKm } from './event-query';
import { aggregateSpans, type AggregatedMark } from './timeline-aggregate';

/** Absolute position lookup, in km. `Universe.absolutePositionOf` in the app. */
export type PositionOf = (body: string, et: number) => readonly [number, number, number];

/** The participants a quantity is measured between. */
export interface ProfileBodies {
  observer: string;
  target: string;
  /** Light source for phase angle; `Sun` when unset. */
  illuminator?: string;
}

export type ProfileQuantityId = 'range' | 'relative-speed' | 'range-rate' | 'phase-angle' | 'site-elevation';

/**
 * What a site-relative quantity is measured from (#217): the scene and a
 * fixed surface site. Not a measurement direction scalar: the local frame is
 * the Point Probe's explicit one.
 */
export interface ProfileSiteContext {
  universe: Universe;
  site: SurfacePointEndpoint;
}

export interface ProfileQuantitySpec {
  id: ProfileQuantityId;
  /** Row label. */
  label: string;
  /**
   * The quantity's unit. Readouts and scale labels carry it, scaled (a
   * distance reads in m, km or AU); a row's label does not.
   */
  unit: string;
  /** Plotted around zero rather than fitted to [min, max]. */
  symmetric: boolean;
  format: (value: number) => string;
  /** Measured from a fixed surface site (`profile.site`) rather than between two bodies. */
  site?: boolean;
}

/** Relative-speed vocabulary, shared by speed and range rate. */
export function formatSpeed(kms: number): string {
  const abs = Math.abs(kms);
  if (abs < 0.001) return `${(kms * 1e6).toFixed(1)} mm/s`;
  if (abs < 1) return `${(kms * 1000).toFixed(1)} m/s`;
  return `${kms.toFixed(2)} km/s`;
}

/** Range rate is signed; negative is closing. */
export function formatRangeRate(kms: number): string {
  return `${kms >= 0 ? '+' : '−'}${formatSpeed(Math.abs(kms))}`;
}

export function formatAngle(deg: number): string {
  return `${deg.toFixed(1)}°`;
}

/**
 * The starting vocabulary. Ids match the `quantity` strings the shared
 * analysis model (`ContinuousProfileConfiguration`) documents, so a profile
 * configured elsewhere lands on the same row type.
 */
export const PROFILE_QUANTITIES: readonly ProfileQuantitySpec[] = [
  { id: 'range', label: 'Distance', unit: 'km', symmetric: false, format: formatKm },
  { id: 'relative-speed', label: 'Rel. speed', unit: 'km/s', symmetric: false, format: formatSpeed },
  { id: 'range-rate', label: 'Range rate', unit: 'km/s', symmetric: true, format: formatRangeRate },
  { id: 'phase-angle', label: 'Phase angle', unit: '°', symmetric: false, format: formatAngle },
  { id: 'site-elevation', label: 'Site elevation', unit: '°', symmetric: true, site: true, format: (deg: number) => `${deg >= 0 ? '+' : '−'}${Math.abs(deg).toFixed(2)}°` },
];

export function profileQuantity(id: string): ProfileQuantitySpec | undefined {
  return PROFILE_QUANTITIES.find((q) => q.id === id);
}

/** Half-width of the central difference used for velocity terms, in s. */
const VELOCITY_DT = 0.5;

function finite(p: readonly number[]): boolean {
  return Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
}

function relative(positionOf: PositionOf, bodies: ProfileBodies, et: number): [number, number, number] | null {
  const from = positionOf(bodies.observer, et);
  const to = positionOf(bodies.target, et);
  if (!finite(from) || !finite(to)) return null;
  return [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
}

/**
 * One quantity at one instant, or null where either body has no state (a
 * coverage gap, a missing Sun for phase angle). Exact rather than
 * interpolated from samples, so a hover readout is as good as the live one.
 */
export function quantityAt(
  quantity: ProfileQuantityId,
  bodies: ProfileBodies,
  et: number,
  positionOf: PositionOf,
  site?: ProfileSiteContext,
): number | null {
  if (!bodies.observer || !bodies.target || bodies.observer === bodies.target) return null;
  if (quantity === 'site-elevation') {
    // Geometric target-center elevation above the site's reference tangent
    // plane, exactly as the Point Probe readout computes it.
    if (!site) return null;
    const g = surfacePointTargetGeometry(site.universe, site.site, bodies.target, et);
    return g.available ? g.elevationDeg : null;
  }
  try {
    const r = relative(positionOf, bodies, et);
    if (!r) return null;
    const dist = Math.hypot(r[0], r[1], r[2]);

    if (quantity === 'range') return dist;

    if (quantity === 'phase-angle') {
      // Angle at the target between the illuminator and the observer.
      const target = positionOf(bodies.target, et);
      const sun = positionOf(bodies.illuminator || 'Sun', et);
      if (!finite(sun) || !finite(target)) return null;
      const ts = [sun[0] - target[0], sun[1] - target[1], sun[2] - target[2]];
      const to = [-r[0], -r[1], -r[2]];
      const magTs = Math.hypot(ts[0], ts[1], ts[2]);
      if (!(magTs > 0) || !(dist > 0)) return null;
      const cos = (ts[0] * to[0] + ts[1] * to[1] + ts[2] * to[2]) / (magTs * dist);
      return Math.acos(Math.max(-1, Math.min(1, cos))) * (180 / Math.PI);
    }

    const a = relative(positionOf, bodies, et - VELOCITY_DT);
    const b = relative(positionOf, bodies, et + VELOCITY_DT);
    if (!a || !b) return null;
    const v = [
      (b[0] - a[0]) / (2 * VELOCITY_DT),
      (b[1] - a[1]) / (2 * VELOCITY_DT),
      (b[2] - a[2]) / (2 * VELOCITY_DT),
    ];
    if (quantity === 'relative-speed') return Math.hypot(v[0], v[1], v[2]);
    // range-rate
    return dist > 0 ? (r[0] * v[0] + r[1] * v[1] + r[2] * v[2]) / dist : null;
  } catch {
    return null;
  }
}

export interface ProfileSeries {
  /** Sample instants, evenly spaced across the window, endpoints included. */
  ets: number[];
  /** Value per instant; null is a gap and breaks the trace. */
  values: (number | null)[];
  /** Plot bounds — padded to a nonzero span, symmetric about 0 when asked. */
  min: number;
  max: number;
}

/**
 * Samples `count` evenly spaced instants across `window`. `limit`, when given,
 * is the profile's own configured window: instants outside it are gaps rather
 * than being silently extrapolated.
 */
export function sampleProfile(
  quantity: ProfileQuantitySpec,
  bodies: ProfileBodies,
  window: EtInterval,
  count: number,
  positionOf: PositionOf,
  limit?: EtInterval,
  site?: ProfileSiteContext,
): ProfileSeries {
  const n = Math.max(2, Math.floor(count));
  const span = window.end - window.start;
  const ets: number[] = [];
  const values: (number | null)[] = [];
  if (!(span > 0)) return { ets, values, min: 0, max: 0 };
  for (let i = 0; i < n; i++) {
    const et = window.start + (span * i) / (n - 1);
    ets.push(et);
    const inside = !limit || (et >= limit.start && et <= limit.end);
    values.push(inside ? quantityAt(quantity.id, bodies, et, positionOf, site) : null);
  }
  return { ets, values, ...plotBounds(values, quantity.symmetric) };
}

export function plotBounds(values: readonly (number | null)[], symmetric: boolean): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v == null) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) return { min: 0, max: 0 };
  if (symmetric) {
    const abs = Math.max(Math.abs(min), Math.abs(max), 1e-12);
    return { min: -abs, max: abs };
  }
  if (max - min <= Math.abs(max) * 1e-12) {
    // A flat trace still needs a span to draw in; centre it.
    const pad = Math.abs(max) * 0.01 || 1;
    return { min: min - pad, max: max + pad };
  }
  return { min, max };
}

/** Vertical position of `value` in a row `height` tall, with a small inset. */
export function valueY(value: number, series: Pick<ProfileSeries, 'min' | 'max'>, height: number): number {
  const range = series.max - series.min || 1;
  const inset = height * 0.1;
  return height - inset - ((value - series.min) / range) * (height - 2 * inset);
}

/**
 * SVG path data for a series drawn `width` × `height`. Gaps start a new
 * subpath rather than bridging across a coverage hole.
 */
export function profilePath(
  series: ProfileSeries,
  width: number,
  height: number,
  /** Where an instant falls across the plot, 0..1; by default samples are evenly spaced. */
  xOf?: (et: number) => number,
): string {
  const n = series.values.length;
  if (n < 2) return '';
  let d = '';
  let pen = false;
  for (let i = 0; i < n; i++) {
    const v = series.values[i];
    if (v == null) {
      pen = false;
      continue;
    }
    const x = (xOf ? xOf(series.ets[i]) : i / (n - 1)) * width;
    const y = valueY(v, series, height);
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(2)}`;
    pen = true;
  }
  return d;
}

/**
 * Display sample count for a plot `px` wide: about one sample per pixel, so
 * a curve that oscillates fast across a multi-year window is still drawn
 * rather than aliased into a smooth line. Capped for very wide plots.
 */
export function sampleCountFor(px: number): number {
  return Math.max(48, Math.min(1600, Math.round(px)));
}

/**
 * The value the *drawn* trace has at `et`: linear between the two samples
 * around it, as the polyline is. This, not the exact value, places the
 * cursor's dot, so the dot always sits on the visible line; readouts stay
 * exact. Null in a gap or outside the series.
 */
export function seriesValueAt(series: Pick<ProfileSeries, 'ets' | 'values'>, et: number): number | null {
  const { ets, values } = series;
  const n = ets.length;
  if (n < 2 || et < ets[0] || et > ets[n - 1]) return null;
  // The samples bracketing `et` (they need not be evenly spaced).
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ets[mid] <= et) lo = mid;
    else hi = mid;
  }
  const a = values[lo];
  const b = values[hi];
  // On a sample exactly, that sample is the line, whatever lies beyond it.
  if (et === ets[lo]) return a;
  if (et === ets[hi]) return b;
  if (a == null || b == null) return null;
  return a + ((b - a) * (et - ets[lo])) / (ets[hi] - ets[lo]);
}

/**
 * Whether an event belongs on a profile by default: its participants include
 * both bodies the profile measures between. A Clipper → Io closest approach
 * annotates the Clipper → Io distance; a Europa flyby does not, unless it is
 * selected or previewed.
 */
export function eventRelevantToProfile(
  participants: Readonly<Record<string, string | undefined>>,
  bodies: Pick<ProfileBodies, 'observer' | 'target'>,
): boolean {
  const names = new Set(Object.values(participants).filter((v): v is string => !!v).map((v) => v.toLowerCase()));
  return names.has(bodies.observer.toLowerCase()) && names.has(bodies.target.toLowerCase());
}

/** Which timeline events a profile row draws behind its trace (#344 Dec 31). */
export type ProfileAnnotationMode = 'related' | 'all' | 'none';

/**
 * The events a profile draws, from the underlying records, before any
 * aggregation, so a related event never disappears for having clustered
 * with an unrelated one on the ruler (#344 Dec 31).
 *
 * - `related` (the default): events whose participant metadata names both
 *   bodies the profile measures between, in any role. This is a heuristic on
 *   the metadata the events carry; it infers no missing participants and
 *   makes no claim that other events are irrelevant to the quantity.
 * - `all`: every timeline event in view.
 * - `none`: no events.
 *
 * A selected or previewed event always shows, whatever the mode but `none`.
 */
export function profileAnnotations<T extends { participants: Readonly<Record<string, string | undefined>>; selected: boolean; previewed: boolean }>(
  events: readonly T[],
  bodies: Pick<ProfileBodies, 'observer' | 'target'> | null,
  mode: ProfileAnnotationMode,
): T[] {
  if (mode === 'none') return [];
  if (mode === 'all') return [...events];
  return events.filter(e => e.selected || e.previewed || (bodies != null && eventRelevantToProfile(e.participants, bodies)));
}

/**
 * A profile's own marks, after `profileAnnotations` (#344 Jan 1): events the
 * plot can't tell apart at its pixel width become one quiet density mark at
 * their true extent, so All on thousands of events stays legible and cheap.
 * A selected or previewed event always stays its own mark. The row's hover
 * targets are its single marks, the same membership it draws.
 */
export function profileTickMarks<T extends { fraction: number; endFraction: number; selected: boolean; previewed: boolean }>(
  ticks: readonly T[], widthPx: number,
): AggregatedMark<T>[] {
  return aggregateSpans(ticks.map(t => ({ item: t, start: t.fraction, end: Math.max(t.fraction, t.endFraction) })),
    { widthPx: Math.max(1, widthPx), keep: t => t.selected || t.previewed });
}

/**
 * Values for an expanded row's faint gridlines: the view's top, middle and
 * bottom. Three is enough to read a value off a 100 px row without turning
 * it into a chart; a symmetric quantity gets its zero line as the middle.
 */
export function gridValues(series: Pick<ProfileSeries, 'min' | 'max'>): number[] {
  if (!(series.max > series.min)) return [];
  return [series.max, (series.max + series.min) / 2, series.min];
}

/**
 * The stretches of a streamed profile still being computed, as fractions of
 * the plot (#344 Dec 31): each run of pending samples, widened by half a
 * sample step either side so a lone pending sample still shows. Computed
 * samples and settled gaps (null and not pending) are left out, so the plot
 * can draw pending time differently from missing data.
 */
export function pendingRuns(
  ets: readonly number[],
  pending: readonly boolean[],
  xOf: (et: number) => number,
): { from: number; to: number }[] {
  const n = Math.min(ets.length, pending.length);
  const runs: { from: number; to: number }[] = [];
  const half = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    return j >= 0 && j < ets.length ? (xOf(ets[j]!) - xOf(ets[i]!)) / 2 : 0;
  };
  let start = -1;
  for (let i = 0; i <= n; i++) {
    const on = i < n && pending[i];
    if (on && start < 0) start = i;
    if (!on && start >= 0) {
      const from = Math.max(0, xOf(ets[start]!) + half(start, -1));
      const to = Math.min(1, xOf(ets[i - 1]!) + half(i - 1, 1));
      if (to > from) runs.push({ from, to });
      start = -1;
    }
  }
  return runs;
}
