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

/**
 * The phase-angle search for the query's bodies.
 *
 * CSPICE GFPA searches exactly the angle `phaseq` evaluates — vertex at the
 * target, the target at the observer's light-time epoch under a corrected
 * `abcorr`, the illuminator corrected as seen from the target. A geometric
 * phase is also exactly GFSEP's separation of illuminator and observer seen
 * from the target, which is what a provider without GFPA searches instead; a
 * corrected phase on such a provider is refused (see `run`), never
 * approximated.
 */
export function phaseSpec(query: ResolvedEventQuery<PhaseAngleParams>, ctx: EventKindContext): AngleSearchSpec {
  const target = query.bodies.target!;
  const illuminator = query.bodies.illuminator!;
  const observer = query.bodies.observer!;
  const geometric = isGeometric(query.abcorr);
  const gfpa = ctx.provider.gfpa?.bind(ctx.provider);
  const angle = ctx.provider.angle?.bind(ctx.provider);
  return {
    scan: async (relate, refval, step, cnfine) => gfpa
      ? gfpa(target, illuminator, query.abcorr, observer, relate, refval, 0, step, cnfine)
      : ctx.provider.gfsep(illuminator, 'POINT', 'J2000', observer, 'POINT', 'J2000', 'NONE', target, relate, refval, 0, step, cnfine),
    ...(angle ? {
      // Geometric phase is measured as that same separation, so it needs no
      // phase-capable provider; a corrected phase is `phaseq`'s.
      measure: async (et: number) => {
        const rad = await angle(geometric
          ? { quantity: 'separation', target: illuminator, secondary: observer, observer: target, abcorr: 'NONE' }
          : { quantity: 'phase', target, illuminator, observer, abcorr: query.abcorr }, et);
        return Number.isFinite(rad) ? rad : undefined;
      },
    } : {}),
  };
}

const isGeometric = (abcorr: string) => abcorr.trim().toUpperCase() === 'NONE';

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
    if (!ctx.provider.gfpa && !isGeometric(query.abcorr)) {
      throw new Error(`A ${query.abcorr} phase-angle search needs CSPICE GFPA, which this provider does not offer. Search with NONE, or with a provider that has GFPA.`);
    }
    const spec = phaseSpec(query, ctx);
    const hits = await searchAngle(spec, relation, refval, query.step, query.window);
    const label = query.label ?? phaseLabel(relation, query.params!.angleDeg, target, observer);
    return angleEvents(hits, query, ctx, spec, { observer, target, illuminator }, label, 'phase', 'Phase', relation, refval);
  },

  explainEmpty: async (query, ctx) => {
    const relation = query.params!.relation!;
    if (relation !== '<' && relation !== '>') return undefined;
    if (!ctx.provider.gfpa && !isGeometric(query.abcorr)) return undefined;
    const spec = phaseSpec(query, ctx);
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
