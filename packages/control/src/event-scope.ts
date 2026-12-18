/** Bind phase-scoped range extrema to evidence before Ask can run or show them.
 * Recognizing a request is separate from establishing the phase's dates. */
import { etFromCalendarString, etToDate } from '@cosmolabe/core';
import type { AgentToolResult, AgentTools } from './agent.js';
import { eventReferenceSchema } from './event-agent-metadata.js';
import type { ScriptActivity, ScriptEventReference, ScriptEventResultPage, ViewerControl } from './contracts.js';
import type { GoalReport } from './outcome.js';

type Window = { readonly start: number; readonly end: number };
type Boundary =
  | { readonly kind: 'sourced-phase'; readonly activity: string; readonly source: string; readonly et: number }
  | { readonly kind: 'computed-event'; readonly reference: ScriptEventReference; readonly et: number }
  | { readonly kind: 'user-supplied' | 'accepted-proxy' | 'loaded-coverage'; readonly et: number };
export const eventScopeSchema = {
  type: 'object', additionalProperties: false,
  required: ['observer', 'target', 'extremum', 'present', 'relation', 'label'],
  properties: {
    observer: { type: 'string' }, target: { type: 'string' },
    extremum: { type: 'string', enum: ['closest', 'farthest'] }, present: { type: 'boolean' },
    relation: { type: 'string', enum: ['after', 'before', 'during'] },
    label: { type: 'string', description: 'Short name for the requested phase or interval, in the user’s language.' },
    activity: { type: 'string', description: 'Exact enabled catalog activity ID, if one establishes the requested boundary.' },
    event: { ...eventReferenceSchema, description: 'Reference to the computed event explicitly requested as the boundary. Never use it as a substitute for an unrelated mission phase.' },
    utc: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' }, description: 'ISO UTC day or timestamp explicitly supplied by the person. Preserve explicit clock times exactly. For a closed interval give both edges.' },
    acceptedAlternative: { type: 'boolean', description: 'True only when the person explicitly accepted using the supplied UTC time as an alternative to the requested phase.' },
    reuseQuery: { type: 'string', description: 'Prior host-checked range result query ID, only when the person explicitly requests reusing its interval.' },
  },
} as const satisfies import('./agent.js').AgentJsonSchema;

export type EventScopeDeclaration = {
  observer: string; target: string; extremum: 'closest' | 'farthest'; present: boolean;
  relation: 'after' | 'before' | 'during'; label: string;
  activity?: string; event?: ScriptEventReference; utc?: string[]; acceptedAlternative?: boolean; reuseQuery?: string;
};
type Intent = {
  readonly phase: string;
  readonly relation: EventScopeDeclaration['relation'];
  readonly pair: readonly [string, string];
  readonly extremum: EventScopeDeclaration['extremum'];
  readonly present: boolean;
};
export interface EventScopeContext {
  scene(): number | null;
  objects(): readonly string[];
  activities(): readonly ScriptActivity[];
  computedEvent(reference: ScriptEventReference): ScriptEventResultPage['items'][number]['event'] | undefined;
  rangeCoverage(observer: string, target: string): ReturnType<NonNullable<ViewerControl['getEventSearchOptions']>> | undefined;
}

type Plan = { readonly reusedFrom?: string; readonly bounds: { readonly start: Boundary; readonly end: Boundary }; readonly windows: readonly Window[] };
type ScopedResult = {
  readonly query: string; readonly id: string; readonly et: number; readonly km: number;
  readonly location: 'interior' | 'interval-boundary' | 'coverage-boundary';
  readonly windows: readonly Window[];
  readonly selectedAtEpoch: boolean;
  readonly drawn: boolean;
};
export type EventScope = {
  readonly intent: Intent;
  readonly scene: number | null;
} & (
  | { readonly status: 'unresolved'; readonly reason: string }
  | (Plan & ({ readonly status: 'resolved-without-result' } | { readonly status: 'matched'; readonly result: ScopedResult }))
);

function utcEpoch(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z?)?$/.test(value)) return NaN;
  const utc = value.length > 10 && !value.endsWith('Z') ? `${value}Z` : value;
  const date = new Date(utc);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return etFromCalendarString(utc);
}

export function planScope(declaration: EventScopeDeclaration, context?: EventScopeContext, prior?: EventScope): EventScope {
  const { observer, target, label, relation, extremum, present } = declaration;
  const intent: Intent = { phase: label, relation, pair: [observer, target], extremum, present };
  const scene = context?.scene() ?? null;
  const unresolved = (reason: string): EventScope => ({ status: 'unresolved', intent, scene, reason });
  const objects = context?.objects();
  if (!context || !objects?.includes(observer) || !objects.includes(target) || observer === target) {
    return unresolved('The two objects could not be resolved in this scene.');
  }
  const clarify = () => unresolved(`I couldn't establish the timing for **${label}** from the loaded data. What UTC ${relation === 'during' ? 'start and end times' : 'time'} should I use?`);
  const supplied = declaration.utc;
  if ([declaration.activity, declaration.event, supplied, declaration.reuseQuery].filter(Boolean).length > 1
    || declaration.acceptedAlternative && !supplied) return clarify();
  const activities = context.activities().filter(a => a.id === declaration.activity && a.enabled !== false
    && a.vehicle === observer && a.body === target && (relation !== 'during' || a.temporality === 'interval')
    && a.provenance.source && a.provenance.authority === 'observed'
    && a.provenance.timing === 'exact' && (a.provenance.uncertaintySeconds ?? 0) === 0);
  const activity = activities.length === 1 ? activities[0] : undefined;
  const reused = scene !== null && prior?.status === 'matched' && prior.scene === scene && prior.result.query === declaration.reuseQuery ? prior.bounds : undefined;
  const reference = declaration.event;
  const computed = reference && scene !== null && reference.scene === scene ? context.computedEvent(reference) : undefined;
  const event = computed && Object.values(computed.bodies).includes(observer) &&
    (relation !== 'during' || computed.temporality === 'interval') ? computed : undefined;
  if (!activity && !supplied && !reused && !event) return clarify();
  const sourceStart = activity?.start ?? (event?.temporality === 'instant' ? event.et : event?.start);
  const sourceEnd = activity?.end ?? (event?.temporality === 'instant' ? event.et : event?.end);
  const edge = (et: number): Boundary => activity
    ? { kind: 'sourced-phase', activity: activity.id, source: activity.provenance.source, et }
    : event && reference ? { kind: 'computed-event', reference, et }
    : { kind: declaration.acceptedAlternative ? 'accepted-proxy' : 'user-supplied', et };
  const dates = supplied?.map(utcEpoch) ?? [];
  const after = relation === 'after', before = relation === 'before';
  const start = reused?.start ?? (before && dates.length < 2 ? undefined : edge((after ? sourceEnd : sourceStart) ?? dates[0]));
  const end = reused?.end ?? (after && dates.length < 2 ? undefined : edge((before ? sourceStart : sourceEnd) ?? dates.at(-1) ?? NaN));
  if (supplied && (dates.length > 2 || relation === 'during' && dates.length !== 2 || dates.some(et => !Number.isFinite(et)))
    || start && !Number.isFinite(start.et) || end && !Number.isFinite(end.et)) return clarify();
  const options = context.rangeCoverage(intent.pair[0], intent.pair[1]);
  const covered = options?.coverage;
  if (!options || covered?.status !== 'available' || !covered.windows.length) return unresolved('The viewer could not assess range-search coverage for this pair.');
  const available = covered.windows.map(w => ({ start: Math.max(w.start, options.catalogWindow.start), end: Math.min(w.end, options.catalogWindow.end) })).filter(w => w.start < w.end).sort((a, b) => a.start - b.start);
  if (!available.length) return unresolved('The requested pair has no overlapping loaded range-search interval.');
  const bounds = {
    start: start ?? { kind: 'loaded-coverage' as const, et: available[0].start },
    end: end ?? { kind: 'loaded-coverage' as const, et: available.at(-1)!.end },
  };
  const windows = [...covered.windows].sort((a, b) => a.start - b.start).map(w => ({ start: Math.max(w.start, bounds.start.et), end: Math.min(w.end, bounds.end.et) })).filter(w => w.start < w.end);
  if (windows[0]?.start !== bounds.start.et || windows.at(-1)?.end !== bounds.end.et) return unresolved('The requested interval is outside the supported bounds for this pair.');
  return { status: 'resolved-without-result', intent, scene, bounds, windows, ...(reused ? { reusedFrom: declaration.reuseQuery } : {}) };
}

export function scopeConflict(scope: EventScope, name: string, input: unknown, read: boolean): string | null {
  if (name === 'findClosestApproach') {
    if (scope.status === 'unresolved') return scope.reason;
    const args = (input ?? {}) as Record<string, unknown>;
    const epoch = (v: unknown) => typeof v === 'string' ? etFromCalendarString(v) : v;
    const { pair, extremum, present } = scope.intent;
    const matches = args.observer === pair[0] && args.target === pair[1] && (args.extremum ?? 'closest') === extremum
      && args.windowMode === 'interval' && epoch(args.start) === scope.bounds.start.et && epoch(args.end) === scope.bounds.end.et
      && (present ? args.present !== false : args.present === false);
    return matches ? null : 'The requested pair, range extremum, presentation and both interval bounds must match the host-checked scope.';
  }
  return read ? null : 'Use the scoped findClosestApproach operation for this request. Other viewer changes cannot establish or present this phase-scoped result.';
}

export function scopeInstructions(scope: EventScope): string {
  return scope.status === 'unresolved'
    ? `The requested temporal scope is unresolved. Do not run or show another interval or infer a phase from a trajectory. ${scope.reason}`
    : `Use findClosestApproach with observer ${JSON.stringify(scope.intent.pair[0])}, target ${JSON.stringify(scope.intent.pair[1])}, extremum ${scope.intent.extremum}, windowMode "interval", ET start ${scope.bounds.start.et}, ET end ${scope.bounds.end.et}, present ${scope.intent.present}. These exact bounds are host-checked for the requested scope.`;
}

export function scopeResult(scope: EventScope, result: AgentToolResult): EventScope {
  if (scope.status !== 'resolved-without-result' || !result.ok) return scope;
  const data = result.data as {
    windows?: Window[];
    status?: string;
    reason?: string;
    result?: {
      query?: { definition?: { id: string; window: Window } };
      items?: Array<{ reference: { query: string; id: string }; et?: number }>;
    };
  } | undefined;
  if (!data || data.status !== 'computed' && data.reason !== 'presentation-incomplete' || !data.windows || data.windows.length !== scope.windows.length
    || data.windows.some((w, i) => w.start !== scope.windows[i].start || w.end !== scope.windows[i].end)) return scope;
  const winner = data.result?.items?.[0];
  const query = data.result?.query?.definition;
  if (!query || !winner || winner.et === undefined || winner.reference.query !== query.id
    || !data.windows.some(w => w.start === query.window.start && w.end === query.window.end && w.start <= winner.et! && winner.et! <= w.end)) return scope;
  const fact = result.facts?.find(f => f.kind === 'event-result' && f.query === query.id && f.id === winner.reference.id
    && f.observer === scope.intent.pair[0] && f.target === scope.intent.pair[1] && f.extremum === (scope.intent.extremum === 'farthest' ? 'maximum' : 'minimum'));
  if (!fact || fact.kind !== 'event-result' || fact.rangeKm === null || !Number.isFinite(fact.rangeKm)) return scope;
  return { ...scope, status: 'matched', result: { query: query.id, id: fact.id, et: winner.et, km: fact.rangeKm, location: fact.rangeLocation ?? 'interior',
    windows: data.windows, selectedAtEpoch: false, drawn: false } };
}

export function observeScope(scope: EventScope, report: GoalReport | null, tools: AgentTools): EventScope {
  if (scope.status !== 'matched') return scope;
  const { query, id } = scope.result;
  const native = tools.verify?.([{ p: 'eventSelected', query, id }, { p: 'eventEpoch', query }, { p: 'paused', value: true }]);
  return { ...scope, result: { ...scope.result, selectedAtEpoch: native?.status === 'met',
    drawn: native?.status === 'met' && report?.checks.some(c => c.slot === 'eventDrawn' && c.ok === true) === true } };
}

const utc = (et: number) => etToDate(et).toISOString().replace('T', ' ').replace(/\.000Z$/, ' UTC').replace(/Z$/, ' UTC');

export function scopeAnswer(scope: EventScope): string {
  if (scope.status === 'unresolved') return scope.reason;
  if (scope.status === 'resolved-without-result') {
    return `I couldn't establish the requested range extremum between **${utc(scope.bounds.start.et)}** and **${utc(scope.bounds.end.et)}**.`;
  }
  const { result, bounds, intent } = scope;
  const from = `**${utc(bounds.start.et)}**`, to = `**${utc(bounds.end.et)}**`;
  const boundary = bounds.start.kind === 'loaded-coverage' ? bounds.end : bounds.start;
  const qualification = scope.reusedFrom ? 'I reused the earlier search bounds.'
    : boundary.kind === 'computed-event' ? `I used the computed event for the boundary of “${intent.phase}”.`
    : boundary.kind === 'accepted-proxy'
    ? `I used the alternative date you approved for “${intent.phase}”. The result applies to that alternative interval.`
    : boundary.kind === 'user-supplied' ? 'I used the UTC bounds supplied for this search.'
      : `The loaded activity record supplies the boundary for “${intent.phase}”.`;
  const location = result.location === 'interval-boundary' ? ' That was at a search-window boundary.'
    : result.location === 'coverage-boundary' ? ' That was at a source coverage boundary.' : '';
  const gaps = result.windows.length > 1 ? ` The loaded data had ${result.windows.length - 1} coverage ${result.windows.length === 2 ? 'gap' : 'gaps'} within that interval.` : '';
  const name = intent.extremum === 'farthest' ? 'farthest point' : 'closest computed approach';
  const range = result.km.toLocaleString('en-US', { notation: 'compact', compactDisplay: 'long', maximumSignificantDigits: 4 });
  const limit = intent.extremum === 'farthest'
    ? ' A larger distance may occur outside that interval. The time step also limits what the search can detect.'
    : ' The time step limits what the search can detect.';
  return `${qualification} I searched from ${from} through ${to}.${gaps}\n\nThe ${name} was **${range} km** between the centers of ${intent.pair.join(' and ')}, at **${utc(result.et)}**.${location}${limit}`;
}
