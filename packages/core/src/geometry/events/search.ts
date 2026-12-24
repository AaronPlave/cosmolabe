import type { EventGeometryDependencies } from './coverage.js';
import type { GeometryFinderProvider } from './provider.js';
import {
  EventKindRegistry,
  defaultParams,
  requiredRoles,
  type EventKind,
  type ResolvedEventQuery,
} from './registry.js';
import {
  compareEvents,
  type EtInterval,
  type EventParticipants,
  type EventQuery,
  type EventSearchFault,
  type EventSearchResult,
  type GeometryEvent,
} from './types.js';

export interface EventSearchOptions {
  trajectoryAnalysis?: import('./registry.js').EventKindContext['trajectoryAnalysis'];
  siteAnalysis?: import('./registry.js').EventKindContext['siteAnalysis'];
  registry: EventKindRegistry;
  provider: GeometryFinderProvider;
  /** Whole-search progress, available only when the provider reports it. */
  onProgress?: (fraction: number) => void;
}

/**
 * Runs {@link EventQuery}s against registered {@link EventKind}s.
 *
 * The service owns everything that is the same for every kind: validating the
 * shared fields, filling in the kind's defaults, minting event ids, sorting
 * results chronologically, and turning a thrown provider error into a
 * structured fault. Kinds are left with the geometry.
 *
 * Faults are returned, not thrown: "we could not look" (`ok: false`) and "we
 * looked and found nothing" (`ok: true` with no events) are different answers
 * and callers should be able to show them differently.
 */
/**
 * The geometry a query's search will evaluate, or undefined when its kind does
 * not declare one or a required body is still unset.
 */
export function eventGeometry<P>(
  query: EventQuery<P>,
  kind: EventKind<never>,
): EventGeometryDependencies | undefined {
  if (!kind.geometry) return undefined;
  if (requiredRoles(kind).some((spec) => !(query.bodies[spec.role] ?? spec.default))) return undefined;
  return (kind as unknown as EventKind<P>).geometry!(resolveQuery(query, kind));
}

export class EventSearch {
  private readonly trajectoryAnalysis?: EventSearchOptions['trajectoryAnalysis'];
  private readonly siteAnalysis?: EventSearchOptions['siteAnalysis'];
  private readonly registry: EventKindRegistry;
  private readonly provider: GeometryFinderProvider;
  private readonly onProgress?: (fraction: number) => void;

  constructor(options: EventSearchOptions) {
    this.trajectoryAnalysis = options.trajectoryAnalysis;
    this.siteAnalysis = options.siteAnalysis;
    this.registry = options.registry;
    this.provider = options.provider;
    this.onProgress = options.onProgress;
  }

  /** Kinds available to search, for building a query-configuration UI. */
  kinds(): EventKind<never>[] {
    return this.registry.list();
  }

  async run<P>(query: EventQuery<P>, sourceCoverage?: readonly EtInterval[]): Promise<EventSearchResult> {
    const kind = this.registry.get(query.kind);
    if (!kind) {
      return this.fault(query, {
        code: 'unknown-kind',
        message: `No event kind registered as "${query.kind}"`,
      });
    }

    const shared = validateShared(query, kind);
    if (shared) return this.fault(query, shared);

    const fixed = fixedAbcorrFault(query, kind);
    if (fixed) return this.fault(query, fixed);

    const resolved = resolveQuery(query, kind);

    const specific = (kind as unknown as EventKind<P>).validate?.(resolved as EventQuery<P>);
    if (specific) return this.fault(query, specific);

    let sequence = 0;
    const faults: EventSearchFault[] = [];
    const ctx = {
      trajectoryAnalysis: this.trajectoryAnalysis,
      siteAnalysis: this.siteAnalysis,
      sourceCoverage,
      reportFault: (fault: EventSearchFault) => faults.push(fault),
      provider: this.provider,
      nextEventId: () => `${query.id}:${sequence++}`,
    };

    let events: GeometryEvent[];
    try {
      const planned = (kind as unknown as EventKind<P>).plannedCalls?.(resolved) ?? 1;
      let call = 0;
      let furthest = 0;
      let reported = false;
      const track = <T extends (...args: any[]) => any>(fn: T): T =>
        ((...args: any[]) => {
          const index = call++;
          return fn.call(this.provider, ...args, (fraction: number) => {
            // Refinement calls beyond the plan have no known cost. They must
            // not reset the bar or claim completion before `run` returns.
            if (index >= planned || !Number.isFinite(fraction)) return;
            reported = true;
            furthest = Math.max(furthest, (index + Math.max(0, Math.min(1, fraction))) / planned);
            if (furthest < 1) this.onProgress?.(furthest);
          });
        }) as T;
      const provider = this.onProgress ? {
        ...(this.provider.range ? { range: this.provider.range.bind(this.provider) } : {}),
        ...(this.provider.altitude ? { altitude: this.provider.altitude.bind(this.provider) } : {}),
        ...(this.provider.angle ? { angle: this.provider.angle.bind(this.provider) } : {}),
        gfdist: track(this.provider.gfdist),
        gfsep: track(this.provider.gfsep),
        ...(this.provider.gfpa ? { gfpa: track(this.provider.gfpa) } : {}),
        gfoclt: track(this.provider.gfoclt),
        gfposc: track(this.provider.gfposc),
      } : this.provider;
      // Only kinds with a preflight wait for one: others start the provider call in the same tick.
      const preflight = (kind as unknown as EventKind<P>).preflight;
      const refused = preflight ? await preflight(resolved, ctx) : undefined;
      if (refused) return this.fault(query, refused);
      events = await (kind as unknown as EventKind<P>).run(resolved, { ...ctx, provider });
      if (reported) this.onProgress?.(1);
    } catch (cause) {
      return this.fault(query, {
        code: 'provider-error',
        message: cause instanceof Error ? cause.message : String(cause),
        window: query.window,
        cause,
      });
    }

    // The kind's declared primary role applies to every event it returns that
    // did not name its own, so `focusForEvent` never has to guess for a kind
    // that has already answered the question.
    const stamped = kind.primaryRole
      ? events.map((event) => (event.primaryRole ? event : { ...event, primaryRole: kind.primaryRole }))
      : events;

    if (stamped.length > 0) {
      const hint = [kind.resultNotice,...faults.map(f => f.message)].filter(Boolean).join(' ');
      return { ok: true, queryId: query.id, events: stamped.sort(compareEvents), ...(faults.length ? { faults } : {}), ...(hint ? { hint } : {}) };
    }
    // Nothing matched where the window could be searched, and part of it
    // could not be: an answer that says so, not a failure. Only a window
    // nothing could search (or a fault with no stretch) fails the search.
    if (faults.length && !partlySearched(query.window, faults)) return this.fault(query, faults[0]);
    if (faults.length) return { ok: true, queryId: query.id, events: [], faults };

    // "Nothing matched" is an answer, and some kinds can say why. The
    // explanation is strictly a bonus: one that throws leaves the empty result
    // exactly as it was, since failing to explain an answer is not failing to
    // produce it.
    let hint: string | undefined;
    try {
      hint = await (kind as unknown as EventKind<P>).explainEmpty?.(
        resolved as ResolvedEventQuery<P>,
        ctx,
      );
    } catch {
      hint = undefined;
    }

    return { ok: true, queryId: query.id, events: [], ...(hint ? { hint } : {}) };
  }

  private fault(query: EventQuery<never> | EventQuery<any>, fault: EventSearchFault): EventSearchResult {
    return { ok: false, queryId: query.id, fault };
  }
}

/** Shared checks every kind gets for free. */
/** Whether `faults` are all unsearched stretches that leave some of `window` searched. */
function partlySearched(window: { start: number; end: number }, faults: readonly EventSearchFault[]): boolean {
  if (!faults.every(f => f.window)) return false;
  const spans = faults.map(f => f.window!).sort((a, b) => a.start - b.start);
  let covered = 0, reach = window.start;
  for (const s of spans) {
    const start = Math.max(s.start, reach), end = Math.min(s.end, window.end);
    if (end > start) { covered += end - start; reach = end; }
  }
  return covered < (window.end - window.start) * (1 - 1e-9);
}

function validateShared(query: EventQuery<any>, kind: EventKind<never>): EventSearchFault | undefined {
  const { start, end } = query.window;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return {
      code: 'invalid-window',
      message: 'Search window must be a finite interval with end after start',
      window: query.window,
    };
  }

  // Only finiteness and sign are checked. A GF step is a sampling step, not a
  // span the confinement window has to contain: GF samples the window's
  // endpoints too, so a step longer than the window still resolves a condition
  // that changes across it — coarsely, but not not-at-all. Rejecting those
  // would block legitimate searches over short analysis windows. A kind whose
  // geometry needs a tighter step says so in its own `validate`.
  const step = query.step ?? kind.defaultStep;
  if (!Number.isFinite(step) || step <= 0) {
    return { code: 'invalid-step', message: 'Search step must be a positive number of seconds' };
  }

  for (const spec of requiredRoles(kind)) {
    const body = query.bodies[spec.role] ?? spec.default;
    if (!body) {
      return {
        code: 'missing-body',
        message: `${kind.label} requires a body for "${spec.label}"`,
        role: spec.role,
      };
    }
  }

  return undefined;
}

/** Whether an aberration correction names `fixed` (case and spacing ignored). */
function sameAbcorr(a: string, b: string): boolean {
  return a.replace(/\s+/g, '').toUpperCase() === b.replace(/\s+/g, '').toUpperCase();
}

/** Rejects a correction a fixed-correction kind does not compute with. */
function fixedAbcorrFault(query: EventQuery<any>, kind: EventKind<never>): EventSearchFault | undefined {
  if (!kind.fixedAbcorr || query.abcorr === undefined || sameAbcorr(query.abcorr, kind.fixedAbcorr)) return undefined;
  return {
    code: 'invalid-params',
    message: `${kind.label} is computed with ${kind.fixedAbcorr === 'NONE' ? 'geometric (NONE) positions' : kind.fixedAbcorr} only; ${query.abcorr} is not supported.`,
  };
}

/** A query with the kind's role, param, step and correction defaults applied. */
export function resolveQuery<P>(query: EventQuery<P>, kind: EventKind<never>): ResolvedEventQuery<P> {
  const bodies: EventParticipants = { ...query.bodies };
  for (const spec of kind.roles) {
    if (!bodies[spec.role] && spec.default) bodies[spec.role] = spec.default;
  }

  // Declared param defaults fill only the keys the caller left out, so a kind
  // can add a parameter without invalidating queries written before it existed.
  const defaults = defaultParams(kind);
  const params = (
    Object.keys(defaults).length ? { ...defaults, ...(query.params ?? {}) } : query.params
  ) as P | undefined;

  return {
    ...query,
    bodies,
    params,
    step: query.step ?? kind.defaultStep,
    abcorr: kind.fixedAbcorr ?? query.abcorr ?? kind.defaultAbcorr ?? 'NONE',
  };
}
