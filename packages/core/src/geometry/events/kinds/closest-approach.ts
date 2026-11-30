import type { EventKind } from '../registry.js';
import type { InstantEvent } from '../types.js';
import { altitudeAt, rangeAt, rangeMetric } from './range-metrics.js';

/** Parameters of a {@link closestApproachKind} search. */
export interface ClosestApproachParams {
  /**
   * `local` reports every local distance minimum in the window — each flyby of
   * a repeating encounter. `global` reports only the deepest one.
   */
  scope?: 'local' | 'global';
  /**
   * Discards approaches farther than this (km). Optional: a flyby search over
   * a long window is mostly distant minima, and this is how a caller says how
   * close counts as an encounter. Filtering needs a provider that can measure
   * range; against one that cannot, a search that asks for it fails rather
   * than silently returning unfiltered results.
   */
  maxRangeKm?: number;
  /**
   * `minimum` (default) finds closest approaches; `maximum` finds the farthest
   * points (apoapsis-like range maxima) with the same GF search and metrics.
   */
  extremum?: 'minimum' | 'maximum';
}

/**
 * Closest approach between two bodies.
 *
 * The geometry is `gfdist`'s own distance-extremum search (`LOCMIN`/`ABSMIN`),
 * not a sampled minimum found in the UI: GF brackets and refines the extremum
 * itself, so the instant is as good as the ephemeris rather than as good as
 * the sampling. The step is the sampling interval GF brackets with — an
 * approach that begins and ends between two samples is missed — so it wants to
 * be shorter than the encounter, not shorter than the mission.
 *
 * `gfdist` returns *when*, never *how far*. The numbers the result is about
 * are measured at the instant GF found, through the provider's optional
 * non-GF members: `altitude` above the target's reference ellipsoid — what a
 * flyby is quoted by, and so the headline whenever SPICE knows the target's
 * shape — and the centre-to-centre `range`, which the max-range filter and the
 * deepest-approach choice are defined on.
 */
export const closestApproachKind: EventKind<ClosestApproachParams> = {
  kind: 'closest-approach',
  label: 'Closest approach',
  description:
    'Moments when the target is nearer to the observer than at any time just before or after — one result per encounter. Minimizes center-to-center range; reports reference-ellipsoid altitude at that encounter where SPICE knows the shape. To optimize height or physical terrain clearance itself, choose Altitude / terrain clearance.',
  temporality: 'instant',
  roles: [
    { role: 'observer', label: 'Observer' },
    { role: 'target', label: 'Target' },
  ],
  params: [
    {
      kind: 'choice',
      key: 'scope',
      label: 'Find',
      default: 'local',
      options: [
        { value: 'local', label: 'Every local minimum' },
        { value: 'global', label: 'Deepest approach only' },
      ],
      help: 'Local minima give one result per encounter; the deepest gives one result overall.',
    },
    {
      kind: 'choice',
      key: 'extremum',
      label: 'Extremum',
      default: 'minimum',
      options: [
        { value: 'minimum', label: 'Closest (range minimum)' },
        { value: 'maximum', label: 'Farthest (range maximum)' },
      ],
      help: 'Closest approaches are range minima; the farthest points of an orbit are range maxima. Center to center either way.',
    },
    {
      kind: 'number',
      key: 'maxRangeKm',
      label: 'Max range',
      unit: 'km',
      min: 0,
      required: false,
      help: 'Optional. Ignores approaches farther than this.',
    },
  ],
  primaryRole: 'target',
  // An hour brackets planetary and interplanetary encounters without making a
  // decade-long window expensive. Close-orbit work wants far less; that is the
  // caller's call, and `EventQuery.step` is how it is made.
  defaultStep: 3600,
  defaultAbcorr: 'NONE',

  validate: (query) => {
    const scope = query.params?.scope;
    if (scope !== undefined && scope !== 'local' && scope !== 'global') {
      return { code: 'invalid-params', message: 'Scope must be "local" or "global"' };
    }

    const extremum = query.params?.extremum;
    if (extremum !== undefined && extremum !== 'minimum' && extremum !== 'maximum') {
      return { code: 'invalid-params', message: 'Extremum must be "minimum" or "maximum"' };
    }

    const max = query.params?.maxRangeKm;
    if (max !== undefined && (!Number.isFinite(max) || max <= 0)) {
      return { code: 'invalid-params', message: 'Max range must be a positive distance in km' };
    }

    return undefined;
  },

  geometry: (query) => ({
    vectors: [{ target: query.bodies.target!, observer: query.bodies.observer!, abcorr: query.abcorr }],
  }),

  run: async (query, ctx) => {
    const target = query.bodies.target!;
    const observer = query.bodies.observer!;
    const maxRangeKm = query.params?.maxRangeKm;

    if (maxRangeKm !== undefined && !ctx.provider.range) {
      throw new Error(
        'Closest approach: filtering by max range needs a provider that can measure range',
      );
    }

    const farthest = query.params?.extremum === 'maximum';
    const relate = query.params?.scope === 'global' ? (farthest ? 'ABSMAX' : 'ABSMIN') : (farthest ? 'LOCMAX' : 'LOCMIN');
    const found = await ctx.provider.gfdist(
      target,
      query.abcorr,
      observer,
      relate,
      // `refval` and `adjust` are unused by the extremum relations; adjust must
      // stay zero, since neither shipped provider carries a nonzero one.
      0,
      0,
      query.step,
      [query.window],
    );

    const boundary = (et: number) => {
      const coverageEdge = ctx.sourceCoverage?.some(w => w.start === et || w.end === et);
      return {
        state: coverageEdge ? 'coverage-boundary' : 'interval-boundary',
        label: `${target} farthest from ${observer} at ${coverageEdge ? 'source coverage boundary' : 'interval boundary'}`,
      };
    };
    const events: InstantEvent[] = [];
    for (const window of found) {
      // GF reports an extremum as a degenerate interval. Taking the midpoint
      // rather than the start keeps the instant right if a provider ever widens
      // one, and is identical when it does not.
      const et = (window.start + window.end) / 2;
      const km = await rangeAt(ctx.provider, target, query.abcorr, observer, et);

      if (maxRangeKm !== undefined) {
        // A provider that has `range` but could not measure *this* instant is a
        // different failure from one that cannot measure at all, and it is the
        // dangerous one: letting the event through would present an approach
        // that was never checked against the filter as one that passed it.
        if (km === undefined) {
          throw new Error(
            `Closest approach: the range at ET ${et} could not be measured, so the max-range filter cannot be applied`,
          );
        }
        if (km > maxRangeKm) continue;
      }

      // Altitude leads when there is one: it is the number a flyby is quoted
      // by, and the result list and callouts lead with the first metric.
      const altitudeKm = await altitudeAt(ctx.provider, target, query.abcorr, observer, et);
      const altitudeMetrics = altitudeKm === undefined ? [] : [rangeMetric('altitude', 'Altitude', altitudeKm)];
      const rangeMetrics = km === undefined ? [] : [rangeMetric('range', 'Range', km)];
      const metrics = farthest ? [...rangeMetrics, ...altitudeMetrics] : [...altitudeMetrics, ...rangeMetrics];

      events.push({
        id: ctx.nextEventId(),
        queryId: query.id,
        kind: query.kind,
        temporality: 'instant',
        et,
        bodies: { observer, target },
        label: query.label ?? (farthest ? `${target} farthest from ${observer}` : `${target} closest approach from ${observer}`),
        ...(farthest ? { state: 'range-maximum' } : {}),
        ...(farthest && (et === query.window.start || et === query.window.end) ? boundary(et) : {}),
        ...(metrics.length ? { metrics } : {}),
      });
    }

    // GF local extrema omit interval ends. Measure these through the same
    // provider/correction as the turning points, and publish a native selectable
    // boundary result when it wins (including monotonic intervals).
    if (farthest && ctx.provider.range) {
      const best = Math.max(-Infinity, ...events.map(e => rangeOf(e)));
      const edges = await Promise.all([query.window.start, query.window.end].map(async et => ({
        et, km: await rangeAt(ctx.provider, target, query.abcorr, observer, et),
      })));
      if (edges.some(e => e.km === undefined)) throw new Error('Farthest range: interval boundary could not be measured');
      const eligible = edges.filter(e => maxRangeKm === undefined || e.km! <= maxRangeKm);
      const edge = eligible.reduce<typeof edges[number] | null>((a, b) => !a || b.km! > a.km! ? b : a, null);
      if (edge && edge.km! > best) events.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind,
        temporality: 'instant', et: edge.et, bodies: { observer, target },
        ...boundary(edge.et),
        metrics: [rangeMetric('range', 'Center range', edge.km!)],
      });
    }

    // `ABSMIN` is documented to report one extremum per confinement window, and
    // the UI offers this scope as "Deepest approach only" — so the promise is
    // kept here rather than assumed of the provider. Measured range decides;
    // with no provider `range` there is nothing to compare, and the first stands.
    if (query.params?.scope === 'global' && events.length > 1) {
      const deepest = events.reduce((best, event) =>
        (farthest ? rangeOf(event) > rangeOf(best) : rangeOf(event) < rangeOf(best)) ? event : best);
      return [deepest];
    }

    return events;
  },
};

/** An event's reported range, or +∞ when the provider could not measure one. */
function rangeOf(event: InstantEvent): number {
  return event.metrics?.find((m) => m.key === 'range')?.value ?? Infinity;
}
