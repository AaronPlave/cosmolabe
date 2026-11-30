/** Bind phase-scoped range extrema to evidence before Ask can run or show them.
 * Recognizing a request is separate from establishing the phase's dates. */
import { etFromCalendarString, etToDate } from '@cosmolabe/core';
import type { AgentToolResult, AgentTools } from './agent.js';
import type { ScriptActivity, ViewerControl } from './contracts.js';
import type { GoalReport } from './outcome.js';

type Window = { readonly start: number; readonly end: number };
type Boundary =
  | { readonly kind: 'sourced-phase'; readonly activity: string; readonly source: string; readonly et: number }
  | { readonly kind: 'user-supplied' | 'accepted-proxy' | 'loaded-coverage'; readonly et: number; readonly label?: string };
type Intent = {
  readonly phase: string;
  readonly relation: 'after' | 'before' | 'during';
  readonly pair: readonly string[];
  readonly extremum: 'closest' | 'farthest' | null;
  readonly present: boolean;
  readonly override?: { dates: readonly number[]; proxy?: string };
};
export interface EventScopeContext {
  objects(): readonly string[];
  activities(): readonly ScriptActivity[];
  rangeCoverage(observer: string, target: string): ReturnType<NonNullable<ViewerControl['getEventSearchOptions']>> | undefined;
}

type Plan = { readonly bounds: { readonly start: Boundary; readonly end: Boundary }; readonly windows: readonly Window[] };
type ScopedResult = {
  readonly query: string; readonly id: string; readonly et: number; readonly km: number;
  readonly location: 'interior' | 'interval-boundary' | 'coverage-boundary';
  readonly windows: readonly Window[];
  readonly selectedAtEpoch: boolean;
  readonly drawn: boolean;
};
export type EventScope = {
  readonly intent: Intent;
} & (
  | { readonly status: 'unresolved'; readonly reason: string }
  | (Plan & ({ readonly status: 'resolved-without-result' } | { readonly status: 'matched'; readonly result: ScopedResult }))
);

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function subjects(text: string, objects: readonly string[]): string[] {
  const input = ` ${words(text)} `;
  const tokens = new Set(input.trim().split(' '));
  return objects.flatMap(object => {
    const name = words(object);
    const alias = name.split(' ').at(-1)!;
    const uniqueAlias = alias.length >= 4 && objects.filter(o => words(o).split(' ').includes(alias)).length === 1;
    const at = input.indexOf(` ${name} `);
    return at >= 0 || uniqueAlias && tokens.has(alias) ? [{ object, at: at >= 0 ? at : input.indexOf(` ${alias} `) }] : [];
  }).sort((a, b) => a.at - b.at).map(x => x.object);
}

const DATES = /\b\d{4}-\d\d-\d\d(?:(?:T|\s+(?:at\s+)?)\d{1,2}:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d|\s+UTC)?)?/gi;
const DATE_PREFIX = new RegExp(`^${DATES.source}`, 'i');

function suppliedDates(text: string): number[] {
  return [...text.matchAll(DATES)].map(match => {
    const date = match[0].slice(0, 10);
    const canonical = new Date(date);
    if (!Number.isFinite(canonical.valueOf()) || canonical.toISOString().slice(0, 10) !== date) return NaN;
    const time = match[0].slice(10).replace(/^(?:T|\s+(?:at\s+)?)/i, '').replace(/\s+UTC$/i, 'Z');
    if (/^\s+(?:\d|(?:am|pm)\b)/i.test(text.slice(match.index + match[0].length))) return NaN;
    return etFromCalendarString(time ? `${date}T${time.replace(/^(\d):/, '0$1:')}` : date);
  });
}
const PHASE = /\b(after|before|during|following|prior to|since)\s+(.+)/i;
const MAXIMUM = /\b(?:farthest|furthest|greatest|maximum|max|apoapsis|apogee)\b/i;
const MINIMUM = /\b(?:closest|nearest|smallest|minimum|min|periapsis|perigee)\b/i;
const RANGE = /\b(?:distance|range|away|approach|from|to)\b/i;
const OTHER_METRIC = /\b(?:height|altitude|clearance|duration|speed|velocity|range[- ]rate)\b/i;

export function readScope(prompt: string, objects: readonly string[], prior?: Intent): Intent | undefined {
  const dates = suppliedDates(prompt);
  const use = /^(?:(?:yes|okay|ok)[, ]+)?(?:please\s+)?(?:use|start (?:at|from)|end at)\b/i.test(prompt);
  if (prior && (use || DATE_PREFIX.test(prompt)) && dates.length && !PHASE.test(prompt)) {
    const proxy = /\b(?:instead|proxy|observed|encounter|flyby|periapsis)\b/i.test(prompt) ? prompt : undefined;
    return { ...prior, override: { dates, proxy } };
  }
  const phase = PHASE.exec(prompt);
  if (prior && !phase && /\b(?:same|that) (?:search )?(?:interval|window|time range)\b/i.test(prompt) && RANGE.test(prompt) && !OTHER_METRIC.test(prompt)) {
    const maximum = MAXIMUM.test(prompt), minimum = MINIMUM.test(prompt);
    if (maximum !== minimum) {
      const pair = subjects(prompt, objects);
      const keepPair = pair.every(object => prior.pair.includes(object));
      return { ...prior, pair: keepPair ? prior.pair : pair, extremum: maximum ? 'farthest' : 'closest',
        present: /\b(?:show|take me|go to|navigate)\b/i.test(prompt) && !/\bkeep\b/i.test(prompt) };
    }
  }
  const extrema = RANGE.test(prompt) && !OTHER_METRIC.test(prompt) && (MAXIMUM.test(prompt) || MINIMUM.test(prompt));
  const continuation = !!prior && /\b(?:that|it|again|same|still|meant|actually|retry|redo|i said|as i asked|correction|what about)\b/i.test(prompt)
    && !/\b(?:fly to|jump to|zoom|track|compare|rotate|frame)\b/i.test(prompt);
  if (!phase) return continuation ? prior : undefined;
  if (!extrema && !continuation) return undefined;
  const relation = phase[1].toLowerCase();
  const clause = phase[2].split(/[,;?!]/)[0];
  const nextBoundary = /\b(until|through|before|after|during)\s+/i.exec(clause)?.[1]?.toLowerCase();
  const label = clause.split(/[,;?!]|\s+(?:and show|and tell|please|until|through|before|after|during)\b/i)[0].trim().replace(/\.$/, '');
  const phaseDates = suppliedDates(clause);
  const explicitDate = DATE_PREFIX.test(label);
  const unsupportedCompound = !!nextBoundary && (!explicitDate || phaseDates.length !== 2 || !['through', 'until', 'before'].includes(nextBoundary) || relation === 'before' || relation === 'prior to');
  const pair = subjects(prompt.slice(0, phase.index), objects);
  const direction = relation === 'following' || relation === 'since' ? 'after' : relation === 'prior to' ? 'before' : relation as Intent['relation'];
  const samePhase = prior && phaseKey(label, prior.pair) === phaseKey(prior.phase, prior.pair) && direction === prior.relation;
  return {
    phase: label, relation: direction,
    pair: continuation && pair.every(object => prior.pair.includes(object)) && pair.length < 2 ? prior.pair : pair,
    extremum: unsupportedCompound ? null : extrema ? MAXIMUM.test(prompt) !== MINIMUM.test(prompt) ? MAXIMUM.test(prompt) ? 'farthest' : 'closest' : null : prior?.extremum ?? null,
    present: /\b(?:show|take me|go to|navigate)\b/i.test(prompt) || continuation && prior.present,
    override: explicitDate ? { dates: phaseDates } : samePhase ? prior.override : undefined,
  };
}

function phaseKey(label: string, pair: readonly string[]): string {
  const names = new Set(pair.flatMap(name => words(name).split(' ')));
  return words(label).split(' ').filter(w => !names.has(w) && !['the', 'its', 'their', 'a', 'initial', 'around', 'at', 'of', 'on', 'phase'].includes(w)).join(' ');
}

function sourcedActivity(intent: Intent, context: EventScopeContext): ScriptActivity | undefined {
  const key = phaseKey(intent.phase, intent.pair);
  if (!key) return;
  const [vehicle, body] = intent.pair;
  const matching = context.activities().filter(a => a.enabled !== false && a.vehicle === vehicle && a.body === body
    && (intent.relation !== 'during' || a.temporality === 'interval'));
  // Match a named activity or its typed kind. Estimates, authored viewpoints
  // and computed encounters cannot establish a mission phase boundary.
  const sources = matching.filter(a => (phaseKey(a.name, intent.pair) === key || phaseKey(a.kind, intent.pair) === key)
    && a.provenance.source && a.provenance.authority === 'observed'
    && a.provenance.timing === 'exact' && (a.provenance.uncertaintySeconds ?? 0) === 0);
  if (sources.length === 1) return sources[0];
}

export function planScope(intent: Intent, context?: EventScopeContext): EventScope {
  const unresolved = (reason: string): EventScope => ({ status: 'unresolved', intent, reason });
  if (!intent.extremum || intent.pair.length !== 2 || !context) return unresolved('The requested measurement and its two scene objects could not be verified.');
  const activity = intent.override ? undefined : sourcedActivity(intent, context);
  const supplied = intent.override;
  if (!activity && !supplied) return unresolved(`I couldn't establish when **${intent.phase}** occurred from the loaded data. What UTC ${intent.relation === 'during' ? 'start and end times' : 'time'} should I use?`);
  const edge = (et: number): Boundary => activity
    ? { kind: 'sourced-phase', activity: activity.id, source: activity.provenance.source, et }
    : { kind: supplied?.proxy ? 'accepted-proxy' : 'user-supplied', et, label: supplied?.proxy };
  const dates = supplied?.dates ?? [];
  const after = intent.relation === 'after', before = intent.relation === 'before';
  const start = before && dates.length < 2 ? undefined : edge(activity ? (after ? activity.end : activity.start) : dates[0]);
  const end = after && dates.length < 2 ? undefined : edge(activity ? (before ? activity.start : activity.end) : dates.at(-1) ?? NaN);
  if (supplied && (dates.length > 2 || intent.relation === 'during' && dates.length !== 2) || (!before && !Number.isFinite(start?.et)) || (!after && !Number.isFinite(end?.et))) {
    return unresolved(`What UTC ${intent.relation === 'during' ? 'start and end times' : 'time'} should I use for **${intent.phase}**?`);
  }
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
  return { status: 'resolved-without-result', intent, bounds, windows };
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
  const qualification = boundary.kind === 'accepted-proxy'
    ? `I used the alternative date you approved for “${intent.phase}”. The result applies to that alternative interval.`
    : boundary.kind === 'user-supplied' ? (DATE_PREFIX.test(intent.phase)
      ? 'I used the dates you specified.' : `I used your supplied time for “${intent.phase}”. Its mission timing is unverified.`)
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
