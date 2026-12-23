import type { EventKind, ResolvedEventQuery, EventKindContext } from '../registry.js';
import type { GeometryEvent } from '../types.js';
import {
  angleExtremum,
  angleMetric,
  angleParams,
  formatDeg,
  searchAngle,
  validateAngleParams,
  type AngleRelation,
  type AngleSearchSpec,
} from './angle-search.js';

/** Parameters of an {@link angularSeparationKind} search. */
export interface AngularSeparationParams {
  /** A threshold relation, or one of GF's extrema. */
  relation?: AngleRelation;
  /** Threshold (deg) for `<`, `>` and `=`. */
  angleDeg?: number;
}

const DEG = Math.PI / 180;

/** GFSEP for the query's bodies: both point targets, seen from the observer. */
export function separationSpec(query: ResolvedEventQuery<AngularSeparationParams>, ctx: EventKindContext): AngleSearchSpec {
  const target = query.bodies.target!;
  const secondary = query.bodies.secondary!;
  const observer = query.bodies.observer!;
  const angle = ctx.provider.angle?.bind(ctx.provider);
  return {
    // Frames are ignored for POINT shapes, but GFSEP requires non-blank names.
    scan: async (relate, refval, step, cnfine) => ctx.provider.gfsep(
      target, 'POINT', 'J2000', secondary, 'POINT', 'J2000', query.abcorr, observer, relate, refval, 0, step, cnfine,
    ),
    ...(angle ? {
      measure: async (et: number) => {
        const rad = await angle({ quantity: 'separation', target, secondary, observer, abcorr: query.abcorr }, et);
        return Number.isFinite(rad) ? rad : undefined;
      },
    } : {}),
  };
}

const RELATION_PHRASE: Record<string, string> = { '<': 'within', '>': 'beyond', '=': 'at' };

/**
 * Apparent angular separation between two bodies as seen from an observer —
 * "when is Titan within 2° of Saturn from Cassini?". The vertex is the
 * observer. Answered by CSPICE GFSEP with point shapes and the search's
 * aberration correction applied to both directions, so the windows are SPICE's
 * own.
 *
 * Like distance range it yields both temporalities: `<`/`>` give windows,
 * `=` gives threshold crossings, and the extrema relations give instants.
 */
export const angularSeparationKind: EventKind<AngularSeparationParams> = {
  kind: 'angular-separation',
  label: 'Angular separation',
  description:
    'The angle between two bodies as seen from the observer, with the observer at the vertex. Find windows when the target is within or beyond an angle of a second body, the moments the angle crosses it, or its minima and maxima. Directions are to body centres, with the search\'s light-time and stellar aberration correction.',
  roles: [
    { role: 'observer', label: 'Observer (vertex)' },
    { role: 'target', label: 'Target' },
    { role: 'secondary', label: 'Second body' },
  ],
  params: angleParams('apparent target–second body separation seen from the observer', 10),
  primaryRole: 'target',
  // Fast enough for a flyby's geometry to be followed; a slow conjunction can
  // use a coarser step.
  defaultStep: 600,
  defaultAbcorr: 'LT+S',

  validate: (query) => {
    const message = validateAngleParams(query.params);
    if (message) return { code: 'invalid-params', message };
    const { observer, target, secondary } = query.bodies;
    if (observer === target || observer === secondary || target === secondary) {
      return { code: 'invalid-params', message: 'Observer, target, and second body must be different bodies' };
    }
    return undefined;
  },

  geometry: (query) => ({
    vectors: [
      { target: query.bodies.target!, observer: query.bodies.observer!, abcorr: query.abcorr },
      { target: query.bodies.secondary!, observer: query.bodies.observer!, abcorr: query.abcorr },
    ],
  }),

  run: async (query, ctx) => {
    const { observer, target, secondary } = query.bodies as Required<Pick<typeof query.bodies, 'observer' | 'target' | 'secondary'>>;
    const relation = query.params!.relation!;
    const refval = (query.params!.angleDeg ?? 0) * DEG;
    const spec = separationSpec(query, ctx);
    const hits = await searchAngle(spec, relation, refval, query.step, query.window);
    const bodies = { observer, target, secondary };
    const label = query.label ?? separationLabel(relation, query.params!.angleDeg, target, secondary, observer);
    return angleEvents(hits, query, ctx, spec, bodies, label, 'separation', 'Separation', relation, refval);
  },

  explainEmpty: async (query, ctx) => {
    const relation = query.params!.relation!;
    if (relation !== '<' && relation !== '>') return undefined;
    const extremum = await angleExtremum(separationSpec(query, ctx), relation === '>' ? 'ABSMAX' : 'ABSMIN', query.step, query.window);
    if (!extremum) return undefined;
    const reached = relation === '>' ? 'largest' : 'smallest';
    return `Over this window the ${reached} separation is ${formatDeg(extremum.rad / DEG)}.`;
  },
};

function separationLabel(relation: AngleRelation, angleDeg: number | undefined, target: string, secondary: string, observer: string): string {
  const pair = `${target}–${secondary}`;
  switch (relation) {
    case 'LOCMIN': return `${pair} separation minimum from ${observer}`;
    case 'LOCMAX': return `${pair} separation maximum from ${observer}`;
    case 'ABSMIN': return `${pair} smallest separation from ${observer}`;
    case 'ABSMAX': return `${pair} largest separation from ${observer}`;
    default: return `${target} ${RELATION_PHRASE[relation]} ${formatDeg(angleDeg ?? 0)} of ${secondary} from ${observer}`;
  }
}

/**
 * Dresses angular hits as events, shared by both angular kinds: threshold
 * windows carry the extreme angle reached inside them, instants the angle at
 * that moment.
 */
export async function angleEvents(
  hits: Awaited<ReturnType<typeof searchAngle>>,
  query: ResolvedEventQuery<{ relation?: AngleRelation }>,
  ctx: EventKindContext,
  spec: AngleSearchSpec,
  bodies: GeometryEvent['bodies'],
  label: string,
  key: string,
  name: string,
  relation: AngleRelation,
  refval: number,
): Promise<GeometryEvent[]> {
  const threshold = relation === '<' || relation === '>' || relation === '=' ? [angleMetric('threshold', 'Threshold', refval)] : [];
  // A metric is an annotation on an event GF already found: a provider that
  // cannot measure this quantity leaves the event without it rather than
  // failing the search. GF has already decided which events there are.
  const annotate: AngleSearchSpec = {
    ...spec,
    ...(spec.measure ? { measure: async (et: number) => { try { return await spec.measure!(et); } catch { return undefined; } } } : {}),
  };
  const events: GeometryEvent[] = [];
  for (const hit of hits) {
    const base = { id: ctx.nextEventId(), queryId: query.id, kind: query.kind, bodies, label };
    if (hit.kind === 'instant') {
      const rad = await annotate.measure?.(hit.et);
      events.push({
        ...base,
        temporality: 'instant',
        et: hit.et,
        ...(relation === 'LOCMIN' || relation === 'ABSMIN' ? { state: 'minimum' } : relation === 'LOCMAX' || relation === 'ABSMAX' ? { state: 'maximum' } : {}),
        metrics: [...(rad === undefined ? [] : [angleMetric(key, name, rad)]), ...threshold],
      });
      continue;
    }
    const extremum = await angleExtremum(annotate, relation === '>' ? 'ABSMAX' : 'ABSMIN', query.step, { start: hit.start, end: hit.end });
    events.push({
      ...base,
      temporality: 'interval',
      start: hit.start,
      end: hit.end,
      metrics: [
        ...threshold,
        { key: 'duration', label: 'Duration', value: hit.end - hit.start, unit: 's', precision: 0 },
        // The extremum's epoch travels with its value, so the readout can seek
        // to the measured extremum rather than somewhere inside the window.
        ...(extremum ? [{
          ...angleMetric(relation === '>' ? `max${capital(key)}` : `min${capital(key)}`,
            `${relation === '>' ? 'Max' : 'Min'} ${name.toLowerCase()}`, extremum.rad),
          et: extremum.et,
        }] : []),
      ],
    });
  }
  return events;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
