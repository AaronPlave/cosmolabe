import type { EventKind, EventKindContext, ResolvedEventQuery } from '../registry.js';
import { angleExtremum, angleParams, formatDeg, searchAngle, validateAngleParams, type AngleRelation, type AngleSearchSpec } from './angle-search.js';
import { angleEvents } from './angular-separation.js';

/** Parameters of a {@link phaseAngleKind} search. */
export interface PhaseAngleParams {
  /** A threshold relation, or one of GF's extrema. */
  relation?: AngleRelation;
  /** Threshold (deg) for `<`, `>` and `=`. */
  angleDeg?: number;
}

const DEG = Math.PI / 180;
/** km/s, as CSPICE's `clight`. */
const SPEED_OF_LIGHT = 299_792.458;

/**
 * The phase-angle search for the query's bodies.
 *
 * The scan is GFSEP *from the target*: the angle between the illuminator and
 * the observer as seen from the target is the phase angle, vertex at the
 * target. Geometric (`NONE`) phase is exactly that, so GF's windows stand. A
 * corrected phase angle is CSPICE `phaseq`'s — target at the observer's
 * light-time epoch, illuminator corrected from the target — which GFSEP cannot
 * express, so the geometric scan is offset by the light time and its windows
 * are solved against `phaseq` (see `searchAngle`).
 */
export function phaseSpec(query: ResolvedEventQuery<PhaseAngleParams>, ctx: EventKindContext): AngleSearchSpec {
  const target = query.bodies.target!;
  const illuminator = query.bodies.illuminator!;
  const observer = query.bodies.observer!;
  const geometric = query.abcorr.trim().toUpperCase() === 'NONE';
  const angle = ctx.provider.angle?.bind(ctx.provider);
  const range = ctx.provider.range?.bind(ctx.provider);
  return {
    scan: (relate, refval, step, cnfine) => Promise.resolve(ctx.provider.gfsep(
      illuminator, 'POINT', 'J2000', observer, 'POINT', 'J2000', 'NONE', target, relate, refval, 0, step, cnfine,
    )),
    ...(angle ? {
      // Geometric phase is exactly the scanned separation from the target, so
      // it needs no phase-capable provider; a corrected phase is `phaseq`'s.
      measure: async (et: number) => {
        const rad = await angle(geometric
          ? { quantity: 'separation', target: illuminator, secondary: observer, observer: target, abcorr: 'NONE' }
          : { quantity: 'phase', target, illuminator, observer, abcorr: query.abcorr }, et);
        return Number.isFinite(rad) ? rad : undefined;
      },
    } : {}),
    ...(geometric ? {} : {
      lag: async (et: number) => (range ? (await range(target, query.abcorr, observer, et)) / SPEED_OF_LIGHT : 0),
    }),
  };
}

const RELATION_PHRASE: Record<string, string> = { '<': 'below', '>': 'above', '=': 'at' };

/**
 * Solar phase angle at a target: the illuminator→target→observer angle, vertex
 * at the target — 0° when the observer sees the target fully lit from behind
 * the illuminator, 180° when it looks back toward it. Not the angle at the
 * observer (that is separation), and not illuminated fraction, which depends on
 * the target's shape and is not derived here.
 *
 * Searched with CSPICE GFSEP from the target and measured with CSPICE `phaseq`;
 * see {@link phaseSpec} for how aberration correction is honoured.
 */
export const phaseAngleKind: EventKind<PhaseAngleParams> = {
  kind: 'phase-angle',
  label: 'Phase angle',
  description:
    'The illuminator–target–observer angle, with the vertex at the target: 0° when the observer sees the lit face straight on, 180° when looking back toward the illuminator. Find windows when the phase is below or above an angle, the moments it crosses it, or its minima and maxima. This is not the angle seen from the observer (use Angular separation for that) and not illuminated fraction.',
  roles: [
    { role: 'observer', label: 'Observer' },
    { role: 'target', label: 'Target (vertex)' },
    { role: 'illuminator', label: 'Illuminator', default: 'SUN' },
  ],
  params: angleParams('phase angle at the target', 30),
  primaryRole: 'target',
  defaultStep: 600,
  defaultAbcorr: 'LT+S',

  validate: (query) => {
    const message = validateAngleParams(query.params);
    if (message) return { code: 'invalid-params', message };
    if (/^\s*X/i.test(query.abcorr ?? '')) {
      return { code: 'invalid-params', message: 'Phase angle uses reception corrections only (NONE, LT, LT+S, CN, CN+S)' };
    }
    const { observer, target, illuminator } = query.bodies;
    if (observer === target || observer === illuminator || target === illuminator) {
      return { code: 'invalid-params', message: 'Observer, target, and illuminator must be different bodies' };
    }
    return undefined;
  },

  // `phaseq` reads the target from the observer with the search's correction,
  // and the illuminator from the target at the target's own (light-time)
  // epoch; the geometric scan reads the observer from the target too.
  geometry: (query) => {
    const sight = { target: query.bodies.target!, observer: query.bodies.observer!, abcorr: query.abcorr };
    return {
      vectors: [
        sight,
        { target: query.bodies.illuminator!, observer: query.bodies.target!, abcorr: query.abcorr, readAt: sight },
      ],
    };
  },

  run: async (query, ctx) => {
    const { observer, target, illuminator } = query.bodies as Required<Pick<typeof query.bodies, 'observer' | 'target' | 'illuminator'>>;
    const relation = query.params!.relation!;
    const refval = (query.params!.angleDeg ?? 0) * DEG;
    const spec = phaseSpec(query, ctx);
    if (spec.lag && !spec.measure) {
      throw new Error(`A ${query.abcorr} phase-angle search needs SPICE's phase measurement, which this provider does not offer. Use NONE, or a provider that can measure phase.`);
    }
    const hits = await searchAngle(spec, relation, refval, query.step, query.window);
    const label = query.label ?? phaseLabel(relation, query.params!.angleDeg, target, observer);
    return angleEvents(hits, query, ctx, spec, { observer, target, illuminator }, label, 'phase', 'Phase', relation, refval);
  },

  explainEmpty: async (query, ctx) => {
    const relation = query.params!.relation!;
    if (relation !== '<' && relation !== '>') return undefined;
    const spec = phaseSpec(query, ctx);
    if (spec.lag && !spec.measure) return undefined;
    const extremum = await angleExtremum(spec, relation === '>' ? 'ABSMAX' : 'ABSMIN', query.step, query.window);
    if (!extremum) return undefined;
    return `Over this window the ${relation === '>' ? 'largest' : 'smallest'} phase angle is ${formatDeg(extremum.rad / DEG)}.`;
  },
};

function phaseLabel(relation: AngleRelation, angleDeg: number | undefined, target: string, observer: string): string {
  switch (relation) {
    case 'LOCMIN': return `${target} phase minimum from ${observer}`;
    case 'LOCMAX': return `${target} phase maximum from ${observer}`;
    case 'ABSMIN': return `${target} smallest phase from ${observer}`;
    case 'ABSMAX': return `${target} largest phase from ${observer}`;
    default: return `${target} phase ${RELATION_PHRASE[relation]} ${formatDeg(angleDeg ?? 0)} from ${observer}`;
  }
}
