/**
 * Outcome predicates (#345): is the requested end state actually on screen,
 * judged from the viewer's own reads rather than from what a model said or
 * which calls returned ok.
 *
 * A goal is an AND of typed predicates — data, never code. Predicates come
 * from two places: every write operation's contract derives the state it must
 * leave (`select Mars` → `selected Mars`), and a request may add intent no
 * action implies ("Mars in view", "keep Psyche within 1 km"). The same
 * evaluator serves Ask's host check, receipts, the deterministic tests and the
 * paid benchmark.
 *
 * Most predicates are generic reads of shared viewer state. `state` compares
 * any registered read's value at a path, so a new operation states its result
 * without a new predicate. The domain-specific ones exist only where a plain
 * comparison cannot prove the result: camera composition (projection,
 * occlusion, apparent size), event presentation (closest by measured range,
 * clock inside the result, participants framed) and ground points (the
 * vehicle's actual sub-point).
 *
 * `met` needs every check to pass. `partial` means the requested state holds
 * but something only the renderer can confirm (drawing, data readiness,
 * legible size) has not been observed. Missing evidence is never success.
 */
import { classifyApproach, etFromCalendarString } from '@cosmolabe/core';
import type { ViewerControl } from './contracts.js';

/** The state an operation may change. A write declares the domains it touches. */
export const STATE_DOMAINS = ['camera', 'time', 'selection', 'events', 'surface', 'imagery', 'geographic', 'probe', 'measurements', 'bookmarks',
  'instruments', 'display', 'places', 'grid', 'capture', 'activities', 'analysis', 'scene', 'observations'] as const;
export type StateDomain = typeof STATE_DOMAINS[number];

export const PREDICATE_KINDS = ['viewpoint', 'selected', 'tracked', 'inView', 'legible', 'range', 'epoch', 'paused', 'rate', 'activity', 'place',
  'eventQuery', 'eventRun', 'eventSelected', 'eventEpoch', 'eventFramed', 'eventDrawn', 'probeUnder', 'probeDrawn', 'featureSelected', 'featureUnder',
  'state', 'ready'] as const;
export type PredicateKind = typeof PREDICATE_KINDS[number];

/** One postcondition. Fields used depend on `p`; `parsePredicate` says which. */
export interface Predicate {
  readonly p: PredicateKind;
  readonly object?: string | null;
  readonly maxKm?: number;
  readonly minKm?: number;
  readonly et?: number;
  readonly utc?: string;
  readonly value?: boolean | number;
  readonly query?: string;
  readonly id?: string | null;
  /** eventSelected: the selected result must be the closest (smallest range) or farthest (largest) of its search. */
  readonly pick?: 'closest' | 'farthest';
  /** eventSelected: the selected result must be an encounter by its stated criterion, not only a range minimum. */
  readonly encounter?: boolean;
  readonly framing?: 'pair' | 'target';
  readonly layer?: string;
  readonly feature?: string;
  /** state: a registered read, its arguments, a path into its value and the value expected there. */
  readonly read?: string;
  readonly args?: readonly unknown[];
  readonly path?: string;
  readonly equals?: unknown;
  /** state: `equals` need only be contained in the value (the fields given), for a host that fills defaults. */
  readonly subset?: boolean;
  /** Internal operation contract only: incomplete presentation evidence is partial,
   * while definition/configuration mismatches remain hard failures. Stripped from model goals. */
  readonly soft?: boolean;
  /** state: numeric tolerance for a number `equals` (seconds, km). */
  readonly within?: number;
  /** ready: a readiness request kind. */
  readonly kind?: 'assets' | 'imagery' | 'cube-base' | 'terrain';
  readonly body?: string;
  /** probeUnder: the surface the sub-point is projected to (default rendered). */
  readonly policy?: 'reference' | 'rendered' | 'terrain';
  /** eventRun: the search window spans the participants' whole loaded coverage ("all", "every"). */
  readonly whole?: boolean;
  /** Set by the loop on what the person asked for (checkGoal) in the current request, as opposed to an action's derived result. Within the request only the person's restatement or release changes it. */
  readonly stated?: boolean;
  /**
   * The person made this enduring ("keep Saturn in frame", "leave the clock paused"): it keeps its stated rank in
   * later requests, so a change that contradicts it is refused with an explanation instead of superseding it.
   */
  readonly keep?: boolean;
  /** Carried from an earlier request (`carryOver`): still checked, but any later change on its slot supersedes it. */
  readonly prior?: boolean;
  /** Internal: a no-search preflight placeholder may bind to its corrected search.
   * This never relaxes pick/encounter requirements or a person-named query. */
  readonly pendingSearch?: boolean;
}

export interface GoalCheck {
  /** What it is about; a later predicate on the same slot replaces it. */
  readonly slot: string;
  /** null: could not be observed (counts against `met`). */
  readonly ok: boolean | null;
  readonly detail: string;
  /** Renderer-only evidence (drawn, data ready, legible size): failing alone makes the goal `partial`. */
  readonly soft: boolean;
}

export type GoalStatus = 'met' | 'partial' | 'unmet' | 'inconclusive';
export interface GoalReport {
  readonly status: GoalStatus;
  readonly checks: readonly GoalCheck[];
}

/** Camera predicates: there is one camera, so they share an anchor. */
const VIEW = new Set<PredicateKind>(['viewpoint', 'tracked', 'inView', 'legible', 'range', 'eventFramed']);
const SOFT = new Set<PredicateKind>(['legible', 'eventDrawn', 'probeDrawn', 'ready']);
export const isViewPredicate = (p: Predicate) => VIEW.has(p.p);

export function slotOf(p: Predicate): string {
  switch (p.p) {
    case 'inView': return `view:${p.object}`;
    case 'legible': return `legible:${p.object}`;
    case 'range': return `range:${p.object}`;
    case 'epoch': case 'eventEpoch': return 'clock';
    case 'paused': return 'playing';
    case 'eventQuery': return `${p.p}:${p.query}`;
    case 'eventRun': return p.stated && !p.query ? 'eventRun:' : `eventRun:${p.query}`;
    case 'eventSelected': return 'event';
    case 'probeUnder': return 'probe';
    case 'featureSelected': return 'feature';
    case 'featureUnder': return `featureUnder:${p.object}`;
    case 'state': return `state:${p.read}${JSON.stringify(p.args ?? [])}${p.path ?? ''}`;
    case 'ready': return `ready:${p.kind}:${p.body ?? ''}:${p.layer ?? ''}`;
    default: return p.p;
  }
}

/** A short label for notes: "inView Mars", "epoch 2026-05-15T…". */
export function describePredicate(p: Predicate): string {
  const bits = [p.object, p.query, p.id, p.read, p.path, p.kind, p.body, p.layer, p.feature, p.utc, p.et, p.maxKm !== undefined ? `<= ${p.maxKm} km` : undefined,
    p.minKm !== undefined ? `>= ${p.minKm} km` : undefined, p.value, p.equals === undefined ? undefined : `= ${JSON.stringify(p.equals)}`, p.pick, p.encounter ? 'encounter' : undefined, p.policy, p.whole ? 'whole coverage' : undefined]
    .filter(v => v !== undefined && v !== null);
  return `${p.p}${bits.length ? ` ${bits.join(' ')}` : ''}`;
}

const need = (cond: unknown, what: string) => { if (!cond) throw new Error(what); };

/** Validate one predicate's shape; throws with the first problem. */
export function parsePredicate(input: unknown): Predicate {
  const g = input as Record<string, unknown>;
  need(g && typeof g === 'object' && !Array.isArray(g), 'each predicate must be an object');
  need((PREDICATE_KINDS as readonly unknown[]).includes(g.p), `p must be one of ${PREDICATE_KINDS.join(', ')}`);
  const text = (k: string) => typeof g[k] === 'string' && (g[k] as string).length > 0;
  const num = (k: string) => g[k] === undefined || (typeof g[k] === 'number' && Number.isFinite(g[k]));
  const p = g.p as PredicateKind;
  switch (p) {
    case 'selected': case 'tracked': need(g.object === null || text('object'), `${p} needs object (a name, or null for none)`); break;
    case 'inView': case 'legible': case 'featureUnder': case 'probeUnder': need(text('object'), `${p} needs object`); break;
    case 'range':
      need(text('object'), 'range needs object');
      need(num('maxKm') && num('minKm') && (g.maxKm !== undefined || g.minKm !== undefined), 'range needs maxKm and/or minKm in km');
      break;
    case 'epoch': need((typeof g.et === 'number' && Number.isFinite(g.et)) || text('utc'), 'epoch needs et (ET seconds) or utc (calendar text)'); break;
    case 'paused': need(typeof g.value === 'boolean', 'paused needs value true|false'); break;
    case 'rate': need(typeof g.value === 'number' && Number.isFinite(g.value), 'rate needs value'); break;
    case 'viewpoint': need(text('id'), 'viewpoint needs id (the exact name)'); break;
    case 'activity': case 'place': need(g.id === null || text('id'), `${p} needs id`); break;
    case 'eventQuery': case 'eventRun': case 'eventEpoch': case 'eventFramed': case 'eventDrawn':
      // eventRun may leave the search unnamed: it binds to the search this request runs.
      need(text('query') || (p === 'eventRun' && g.query === undefined), `${p} needs query`);
      need(g.whole === undefined || (p === 'eventRun' && typeof g.whole === 'boolean'), 'whole is a boolean on eventRun');
      break;
    case 'eventSelected':
      need(text('query') || g.query === undefined, 'eventSelected query must be text, or omitted for the search this request presents');
      need(g.pick === undefined || g.pick === 'closest' || g.pick === 'farthest', 'pick is closest|farthest');
      need(g.encounter === undefined || typeof g.encounter === 'boolean', 'encounter is boolean');
      break;
    case 'probeDrawn': break;
    case 'featureSelected': need(g.layer === undefined || text('layer'), 'featureSelected layer must be text'); break;
    case 'state':
      need(text('read'), 'state needs read (a registered read operation)');
      need(g.args === undefined || Array.isArray(g.args), 'state args must be an array');
      need(g.path === undefined || typeof g.path === 'string', 'state path must be text');
      need('equals' in g, 'state needs equals');
      break;
    case 'ready': need(['assets', 'imagery', 'cube-base', 'terrain'].includes(g.kind as string), 'ready needs kind assets|imagery|cube-base|terrain'); break;
  }
  if (g.framing !== undefined) need(g.framing === 'pair' || g.framing === 'target', 'framing is pair|target');
  if (g.policy !== undefined) need(['reference', 'rendered', 'terrain'].includes(g.policy as string), 'policy is reference|rendered|terrain');
  if (g.keep !== undefined) need(typeof g.keep === 'boolean', 'keep is a boolean');
  // Only the loop marks what the person stated or carried over.
  const { stated: _stated, soft: _soft, pendingSearch: _pendingSearch, prior: _prior, ...rest } = g;
  return rest as unknown as Predicate;
}

// ── Holding a conversation's goal ──

/**
 * What an earlier request held, as the next request starts (#381). Referents
 * survive (the event, object and result under discussion are still checked);
 * target states do not bind the new request: a stated predicate loses its rank
 * unless the person made it enduring (`keep`), so a change on its slot
 * supersedes it instead of being refused, and a camera move to another subject
 * retires it. An unbound "all results" search intent never carried meaning
 * beyond its own request.
 */
export function carryOver(held: readonly Predicate[]): Predicate[] {
  return held.filter(p => !(p.p === 'eventRun' && !p.query)).map(p => p.keep ? { ...p, stated: true } : p.stated ? { ...p, stated: false, prior: true } : { ...p, prior: true });
}

/** The camera's subject in a set of predicates: what it tracks, or the event it presents. */
function anchorOf(preds: readonly Predicate[]): string | null {
  const viewpoint = preds.find(p => p.p === 'viewpoint');
  if (viewpoint) return `viewpoint:${viewpoint.id}`;
  const tracked = preds.find(p => p.p === 'tracked' && typeof p.object === 'string');
  if (tracked) return tracked.object as string;
  const framed = preds.find(p => p.p === 'eventFramed');
  return framed ? `event:${framed.query}` : null;
}

/**
 * Add predicates to what a conversation holds. What the person stated
 * (`by: 'person'`, from checkGoal) outranks what an action derives: an action
 * never replaces a stated predicate (it only names the event result it
 * selected), and a moving camera retires only derived camera predicates. A
 * stated predicate changes only when the person restates or releases it.
 * Otherwise a predicate replaces the held one on its slot, and a new camera
 * subject (another tracked object, an event's framing) retires the earlier
 * derived camera predicates: there is one camera.
 */
export function adopt(held: readonly Predicate[], incoming: readonly Predicate[], by: 'person' | 'action' = 'action'): { held: Predicate[]; replaced: string[]; retired: string[] } {
  const next = new Map(held.map(p => [slotOf(p), p]));
  const replaced: string[] = [], retired: string[] = [];
  const before = anchorOf(held), after = anchorOf(incoming);
  if (after && after !== before) {
    for (const [slot, p] of next) if (isViewPredicate(p) && !p.stated && p.object !== after && !incoming.some(q => slotOf(q) === slot)) { next.delete(slot); retired.push(describePredicate(p)); }
  }
  for (const q of incoming) {
    const p = by === 'person' ? { ...q, stated: true } : q;
    // A stated "all" without a named search binds to the first search this request runs.
    const unbound = by === 'action' && p.p === 'eventRun' ? next.get('eventRun:') : undefined;
    if (unbound) { next.delete('eventRun:'); next.set(slotOf(p), { ...unbound, query: p.query }); continue; }
    const old = next.get(slotOf(p));
    const sameSearch = old?.p === 'eventSelected' && p.p === 'eventSelected' && (old.query === p.query || !!old.pendingSearch || (!!old.stated && !old.query));
    if (old?.stated && by === 'action') {
      // The requirement stays; bind the actual search even if it produced no selectable result.
      if (sameSearch && p.query !== undefined) next.set(slotOf(p), { ...old, query: p.query, pendingSearch: p.pendingSearch, ...(p.id === undefined ? {} : { id: p.id }) });
      continue;
    }
    // A selected result inherits what was required of it (the closest, a real encounter).
    const merged = sameSearch ? { ...old, ...p } : p;
    if (old && !sameSearch && !same(bare(old), bare(merged))) replaced.push(`${old.prior ? 'earlier ' : ''}${describePredicate(old)} → ${describePredicate(p)}`);
    next.set(slotOf(p), old?.prior && sameSearch ? { ...merged, prior: undefined } : merged);
  }
  return { held: [...next.values()], replaced, retired };
}

/** Drop held predicates the person explicitly released, by slot or label. */
export function release(held: readonly Predicate[], names: readonly string[]): { held: Predicate[]; released: string[]; unknown: string[] } {
  const released: string[] = [], hit = new Set<string>();
  const kept = held.filter(p => {
    const name = names.find(n => n === slotOf(p) || n === describePredicate(p) || n === p.p);
    if (name) { released.push(describePredicate(p)); hit.add(name); }
    return !name;
  });
  return { held: kept, released, unknown: names.filter(n => !hit.has(n)) };
}

/** The camera's predicates go when the person takes the camera; the clock's when they move time. */
export const retireDomain = (held: readonly Predicate[], domain: 'camera' | 'time') =>
  held.filter(p => domain === 'camera' ? !isViewPredicate(p) : !['clock', 'playing', 'rate'].includes(slotOf(p)));

// ── Evaluation ──

const check = (p: Predicate, ok: boolean | null, detail: string): GoalCheck => ({ slot: slotOf(p), ok, detail, soft: SOFT.has(p.p) || p.p === 'state' && p.soft === true });
const round = (v: number) => Math.round(v * 1000) / 1000;
/** Smallest centre-to-edge size, in vertical NDC, that reads as an object rather than a dot. */
const LEGIBLE_NDC = 0.005;
/** Results come 100 to a page; a search can return hundreds (Cassini–Mimas: 484), and the selected one may be on any page. */
export const EVENT_PAGE = 100, EVENT_PAGES = 50;

export function summarize(checks: readonly GoalCheck[]): GoalReport {
  const hard = checks.filter(c => !c.soft), soft = checks.filter(c => c.soft);
  const status: GoalStatus = hard.some(c => c.ok === false) ? 'unmet' : hard.some(c => c.ok === null) ? 'inconclusive'
    : soft.every(c => c.ok === true) ? 'met' : 'partial';
  return { status, checks };
}

/** `a.b[id=x].c`: object keys and `[key=value]` array selectors. */
export function valueAt(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let v = value;
  for (const part of path.match(/[^.[\]]+|\[[^\]]+\]/g) ?? []) {
    if (v === null || v === undefined) return undefined;
    const sel = /^\[([^=]+)=(.*)\]$/.exec(part);
    if (sel) v = Array.isArray(v) ? v.find(x => x && String((x as Record<string, unknown>)[sel[1]]) === sel[2]) : undefined;
    else v = (v as Record<string, unknown>)[part];
  }
  return v;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A predicate without its lifecycle flags, for comparing what it requires. */
const bare = ({ stated: _s, prior: _p, keep: _k, ...rest }: Predicate) => rest;
const contains = (actual: unknown, wanted: unknown): boolean => wanted !== null && typeof wanted === 'object' && !Array.isArray(wanted)
  ? actual !== null && typeof actual === 'object' && Object.entries(wanted).every(([k, v]) => contains((actual as Record<string, unknown>)[k], v))
  : same(actual, wanted);

export interface EvaluateOptions {
  /** ViewerControl methods a `state` predicate may call: registered reads only. */
  readonly reads?: ReadonlySet<string>;
}

/** One computed result by ID, on whichever page it sits. */
/** Whether a saved search finds range minima (closest approaches) or maxima (farthest points). */
export function searchExtremum(host: ViewerControl, query: string): 'minimum' | 'maximum' {
  try { return host.getEventQueryInfo?.(query).definition?.query.params?.extremum === 'maximum' ? 'maximum' : 'minimum'; } catch { return 'minimum'; }
}

export function findEventResult(host: ViewerControl, query: string, id: string) {
  if (!host.listEventResults) return undefined;
  for (let offset = 0, page = 0; page < EVENT_PAGES; page++, offset += EVENT_PAGE) {
    let r: ReturnType<NonNullable<ViewerControl['listEventResults']>>;
    try { r = host.listEventResults(query, { offset, limit: EVENT_PAGE }); } catch { return undefined; }
    if (!r) return undefined;
    const found = r.items.find(e => e.id === id);
    if (found || offset + EVENT_PAGE >= r.total || !r.items.length) return found;
  }
  return undefined;
}

/** Whether a computed closest approach is an encounter, by the shared criterion; null when unclassifiable. */
export function encounterOf(host: ViewerControl, query: string, id: string) {
  const event = findEventResult(host, query, id);
  if (!event?.bodies.target) return null;
  return classifyApproach([event.bodies.observer, event.bodies.target], event.metrics?.find(m => m.key === 'range')?.value);
}

/** Kinds whose end state an action's own expectation settles before it runs; the rest (composition, ranges, times) are judged after. */
const DECIDED_BEFORE = new Set<PredicateKind>(['viewpoint', 'selected', 'tracked', 'paused', 'rate', 'activity', 'place', 'probeUnder', 'featureSelected', 'state']);
const DEFINING = ['object', 'value', 'id', 'policy', 'equals', 'layer', 'feature'] as const;

/**
 * What a write would contradict before it runs, or null. Judged against what
 * the person stated, never against another action's result: a pin on the
 * reference ellipsoid when they asked for the drawn ground, another object
 * selected, a result that is not the closest or not a real encounter. This is
 * how an intent stated before acting stops a wrong action instead of
 * reporting it afterwards.
 */
export function preconditionProblem(host: ViewerControl, expected: readonly Predicate[], held: readonly Predicate[]): string | null {
  for (const e of expected) {
    const want = held.find(h => h.stated && slotOf(h) === slotOf(e));
    if (!want) continue;
    if (e.p === 'eventSelected') {
      if (!e.id || !e.query || (want.query && want.query !== e.query)) continue;
      if (want.encounter) {
        const c = encounterOf(host, e.query, e.id);
        if (c?.encounter === false) return `the person asked for an encounter, and result ${e.id} is not one: ${c.basis}`;
      }
      if (want.pick && host.getEventResultPage) {
        let best: string | undefined;
        try { best = host.getEventResultPage(e.query, { order: searchExtremum(host, e.query) === 'maximum' || want.pick === 'farthest' ? 'range-descending' : 'range-ascending', limit: 1 }).items[0]?.reference.id; } catch { best = undefined; }
        if (best && best !== e.id) return `the person asked for the ${want.pick} result, which is ${best}, not ${e.id}`;
      }
      continue;
    }
    if (!DECIDED_BEFORE.has(e.p)) continue;
    const key = DEFINING.find(k => k in want && k in e && !same(want[k], e[k]))
      ?? (e.p === 'probeUnder' && !('policy' in want) && e.policy && e.policy !== 'rendered' ? 'policy' : undefined);
    if (key) return `the person asked for ${describePredicate(want)}, and this would leave ${describePredicate(e)}. If they changed their mind, restate it with checkGoal (or release ${slotOf(want)}) first`;
  }
  return null;
}

/** Evaluate an AND of predicates against the viewer. Never throws: an unreadable fact is `null`. */
export function evaluate(host: ViewerControl, predicates: readonly Predicate[], opts: EvaluateOptions = {}): GoalReport {
  const h = host as unknown as Record<string, (...a: unknown[]) => unknown>;
  const try_ = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
  // One composition read for every camera predicate.
  const viewObjects = [...new Set(predicates.filter(p => ['inView', 'legible', 'range'].includes(p.p)).map(p => p.object as string))];
  const view = viewObjects.length && host.getViewComposition ? try_(() => host.getViewComposition!(viewObjects)) : undefined;
  const composed = (name: string) => view?.objects.find(o => o.object === name);
  const tanHalf = view ? Math.tan(view.fovDeg * Math.PI / 360) : 1;
  const viz = predicates.some(p => p.p.startsWith('event')) && host.getEventVisualization ? try_(() => host.getEventVisualization!()) : undefined;
  const eventOf = (query: string, id: string) => findEventResult(host, query, id);
  const selectedOf = (query: string) => viz?.selected?.query === query ? viz.selected : null;
  const projection = (object: string, policy: Predicate['policy'] = 'rendered') => try_(() => host.projectGroundPoint?.(object, policy));

  const checks = predicates.map((p): GoalCheck => {
    switch (p.p) {
      case 'viewpoint': {
        const v = try_(() => host.getViewpointInfo?.(p.id!));
        return check(p, v ? v.navigation.poseMatches : null, v ? `authored view ${p.id}: pose ${v.navigation.poseMatches ? 'matches' : 'differs'}; epoch requested ${v.epoch ?? 'unspecified'}, observed ET ${v.navigation.observedEt}` : `authored view ${p.id} unavailable`);
      }
      case 'selected': { const now = try_(() => host.getSelected()); return check(p, now === undefined ? null : now === p.object, `selected ${now ?? 'nothing'}`); }
      case 'tracked': { const now = try_(() => host.getTracked()); return check(p, now === undefined ? null : now === p.object, `tracking ${now ?? 'nothing'}`); }
      case 'inView': case 'legible': case 'range': {
        if (!host.getViewComposition) return check(p, null, 'this viewer cannot observe composition');
        if (view?.fresh === false) return check(p, null, `body placements are still at ET ${view.observedEt ?? 'unknown'}; current clock ET ${view.et}. Composition after the seek/origin change is not yet observed.`);
        const o = composed(p.object as string);
        if (!o || !o.available) return check(p, o ? false : null, `${p.object} not in scene`);
        if (p.p !== 'range' && o.inView && o.drawEnabled && o.occlusion?.basis === 'model-bounds') return check(p, null, `${p.object} in frame; bounding volume overlaps ${o.occlusion.by}, but actual mesh occlusion is unassessed`);
        if (p.p === 'inView') {
          const shown = o.inView && o.drawEnabled && o.occlusion?.kind !== 'full';
          return check(p, shown, !o.drawEnabled ? `${p.object} is hidden` : !o.inView ? `${p.object} out of frame`
            : o.occlusion ? `${p.object} location in frame, ${o.occlusion.kind === 'full' ? 'hidden' : 'partly hidden'} behind ${o.occlusion.by}; physical appearance unassessed` : `${p.object} location in frame; physical appearance unassessed`);
        }
        if (p.p === 'legible') {
          // Legible means seen at a usable size: out of frame, hidden or fully occluded is a plain failure, never a soft one.
          if (!o.inView || !o.drawEnabled || o.occlusion?.kind === 'full') return { ...check(p, false, `${p.object} ${!o.drawEnabled ? 'is hidden' : !o.inView ? 'out of frame' : `hidden behind ${o.occlusion!.by}`}`), soft: false };
          const size = o.angularRadiusDeg === null ? null : Math.tan(o.angularRadiusDeg * Math.PI / 180) / tanHalf;
          return check(p, size === null ? null : size >= LEGIBLE_NDC, size === null ? `${p.object} size unknown` : size >= LEGIBLE_NDC ? `${p.object} drawn at a visible size` : `${p.object} is only a few pixels across`);
        }
        const r = o.rangeKm;
        const ok = r === null ? null : (p.maxKm === undefined || r <= p.maxKm) && (p.minKm === undefined || r >= p.minKm);
        return check(p, ok, `${p.object} at ${r === null ? 'unknown' : round(r)} km${p.maxKm !== undefined ? ` (limit ${p.maxKm})` : ''}${p.minKm !== undefined ? ` (at least ${p.minKm})` : ''}`);
      }
      case 'epoch': {
        const target = p.et ?? try_(() => etFromCalendarString(p.utc!));
        const now = try_(() => host.getTime()), playing = try_(() => host.isPlaying());
        if (target === undefined || !Number.isFinite(target)) return check(p, null, `cannot read the time ${JSON.stringify(p.utc)}`);
        if (now === undefined) return check(p, null, 'clock unreadable');
        // A running clock has moved on from any moment set; only a paused one holds it.
        if (playing) return check(p, Math.abs(now - target) < 1 ? true : null, 'the clock is running, so no moment is held');
        return check(p, Math.abs(now - target) < 1e-3 || (p.utc !== undefined && Math.abs(now - target) < 0.5), `ET ${round(now)}`);
      }
      case 'paused': { const playing = try_(() => host.isPlaying()); return check(p, playing === undefined ? null : playing === !p.value, playing ? 'playing' : 'paused'); }
      case 'rate': { const r = try_(() => host.getRate()); return check(p, r === undefined ? null : r === p.value, `rate ${r}`); }
      case 'activity': {
        if (!host.getSelectedActivity) return check(p, null, 'activity selection unobservable');
        const a = try_(() => host.getSelectedActivity!()); return check(p, (a?.id ?? null) === p.id, `activity ${a?.id ?? 'none'} selected`);
      }
      case 'place': {
        if (!host.getSelectedPlace) return check(p, null, 'place selection unobservable');
        const a = try_(() => host.getSelectedPlace!()); return check(p, (a?.ref ?? null) === p.id, `place ${a?.name ?? 'none'} selected`);
      }
      case 'eventQuery': {
        const info = host.getEventQueryInfo ? try_(() => host.getEventQueryInfo!(p.query!)) : undefined;
        return check(p, info === undefined ? null : info.definition !== null, info?.definition ? `search ${p.query} saved (${info.status})` : `no search ${p.query}`);
      }
      case 'eventRun': {
        // This query's own results, not whichever search ran last: running another search does not undo this one.
        if (!p.query) return check(p, false, 'no search has run in this request');
        const page = host.getEventResultPage ? try_(() => host.getEventResultPage!(p.query!, { limit: 1 })) : undefined;
        if (!page) return check(p, null, 'event search unobservable');
        const ok = ['ready', 'no-results'].includes(page.status);
        if (!ok || !p.whole) return check(p, ok, ok ? `search ${p.query} complete, ${page.total} results` : `search ${p.query} ${page.status}`);
        // "All", as far as the solver can promise it: every local result (not deepest-only), at no
        // coarser a step than the kind's own (its shortest event not to miss), over the pair's one
        // exact coverage window to within a step. One search cannot span disjoint windows.
        const def = page.query.definition?.query, coverage = page.query.coverage;
        if (!def) return check(p, null, `search ${p.query} has no readable definition`);
        if ((def.params as { scope?: unknown } | undefined)?.scope === 'global') return check(p, false, `search ${p.query} is deepest-only: one minimum, not every one`);
        const kindStep = try_(() => host.getEventSearchOptions?.())?.kinds.find(k => k.kind === def.kind)?.step;
        if (def.step !== undefined && !(kindStep !== undefined && def.step <= kindStep)) return check(p, null, `search ${p.query} steps ${def.step} s, coarser than the kind's ${kindStep ?? 'unknown'} s: events between samples may be missed`);
        if (!coverage?.exact || coverage.windows.length !== 1) return check(p, null, `search ${p.query} complete; ${coverage?.windows.length ? `the coverage is ${coverage.exact ? `${coverage.windows.length} disjoint windows, which one search cannot span` : 'an estimate'}` : 'its participants\' coverage is unknown'}`);
        const [w] = coverage.windows, tol = def.step ?? kindStep ?? 3600;
        const spans = def.window.start <= w.start + tol && def.window.end >= w.end - tol;
        return check(p, spans, spans ? `search ${p.query} spans the whole coverage, ${page.total} results` : `search ${p.query} does not span the participants' coverage`);
      }
      case 'eventSelected': {
        if (!viz) return check(p, null, 'this viewer cannot observe events');
        // Unnamed: whichever search's result is selected.
        const sel = p.query ? selectedOf(p.query) : viz.selected;
        if (!sel) return check(p, false, p.query ? 'no result of this search is selected' : 'no event result is selected');
        if (p.id && sel.id !== p.id) return check(p, false, `result ${sel.id} selected, not ${p.id}`);
        const notes: string[] = [`result ${sel.id} selected`];
        let ok: boolean | null = true;
        if (p.pick) {
          // The extremum of the selected search decides the ranking: "the closest" of a farthest-point search is its farthest.
          const order = searchExtremum(host, sel.query) === 'maximum' ? 'range-descending' : p.pick === 'farthest' ? 'range-descending' : 'range-ascending';
          const best = host.getEventResultPage ? try_(() => host.getEventResultPage!(sel.query, { order, limit: 1 }).items[0]) : undefined;
          if (!best) { ok = null; notes.push('no ranked result'); }
          else if (best.reference.id !== sel.id) { ok = false; notes.push(`${p.pick} is ${best.reference.id}`); }
        }
        if (p.encounter) {
          const c = encounterOf(host, sel.query, sel.id);
          if (!c || c.encounter === null) { if (ok) ok = null; notes.push(c ? c.basis : 'encounter unclassifiable'); }
          else if (!c.encounter) { ok = false; notes.push(c.basis); }
        }
        return check(p, ok, notes.join('; '));
      }
      case 'eventEpoch': {
        const sel = selectedOf(p.query!);
        const event = sel ? eventOf(p.query!, sel.id) : undefined;
        const et = viz?.et;
        const inside = event && et !== undefined ? event.temporality === 'instant' ? Math.abs(et - event.et) <= 1 : et >= event.start - 1 && et <= event.end + 1 : null;
        return check(p, inside, inside === null ? 'event epoch unavailable' : inside ? 'clock at the event' : 'clock away from the event');
      }
      case 'eventFramed': {
        const sel = selectedOf(p.query!);
        const event = sel ? eventOf(p.query!, sel.id) : undefined;
        // Framing must be of this result's own participants, not of whatever the view held before.
        const target = event?.kind === 'occultation' ? event.bodies.front : event?.bodies.target;
        const all = [...new Set([event?.bodies.observer, target].filter((b): b is string => !!b))];
        const expected = p.framing === 'target' && target ? [target] : all;
        const people = viz?.presentation?.participants ?? [];
        const framed = expected.length && people.length ? expected.every(b => people.some(x => x.object === b && x.inView && x.drawEnabled)) : null;
        return check(p, framed, !people.length ? 'no participant projection' : expected.map(b => { const x = people.find(o => o.object === b); return !x || !x.inView ? `${b} out of view` : !x.drawEnabled ? `${b} not drawn at this time (its location is in frame)` : `${b} in view`; }).join(', '));
      }
      case 'eventDrawn': {
        const sel = selectedOf(p.query!), drawn = viz?.renderer?.selected;
        return check(p, !!viz && viz.status === 'observed' && !!sel && drawn?.query === sel.query && drawn.id === sel.id, `event drawing ${viz?.status ?? 'unobservable'}${drawn && sel && drawn.id !== sel.id ? ' (for another result)' : ''}`);
      }
      case 'probeUnder': {
        const proj = projection(p.object as string, p.policy);
        const body = proj?.status === 'available' ? proj.body : null;
        if (!body) return check(p, null, `no ground projection for ${p.object}: ${proj?.reason ?? 'unsupported'}`);
        const pin = host.getProbePoint ? try_(() => host.getProbePoint!()) ?? null : null;
        if (!pin) return check(p, false, 'no pin');
        if (pin.point.bodyName !== body) return check(p, false, `pin on ${pin.point.bodyName}, ${p.object} is over ${body}`);
        if (!proj!.point || pin.placedEt === null || Math.abs(pin.placedEt - proj!.et) >= 1) return check(p, null, `pin on ${body}; placed at another epoch, position not compared`);
        const gap = Math.hypot(...pin.point.bodyFixedPositionKm.map((v, i) => v - proj!.point!.bodyFixedPositionKm[i]));
        return check(p, gap < 0.05, `pin on ${body}, ${round(gap)} km from ${p.object}'s sub-point`);
      }
      case 'probeDrawn': { const pin = host.getProbePoint ? try_(() => host.getProbePoint!()) : undefined; return check(p, pin?.drawn ?? false, pin?.drawn ? 'pin drawn' : 'pin drawing not observed'); }
      case 'featureSelected': {
        if (!host.getSelectedGeographicFeature) return check(p, null, 'feature selection unobservable');
        const sel = try_(() => host.getSelectedGeographicFeature!()) ?? null;
        const ok = !!sel && (!p.layer || sel.layer === p.layer) && (!p.feature || sel.feature === p.feature);
        return check(p, ok, sel ? `feature ${sel.feature} on ${sel.layer} selected` : 'no saved feature selected');
      }
      case 'featureUnder': {
        // A saved point where the vehicle is, on its body, in a visible layer: the selected one, or else the nearest in the
        // layer new annotations go to (whose convention the projection uses). Selecting it is featureSelected's to ask.
        const proj = projection(p.object as string);
        const body = proj?.status === 'available' ? proj.body : null;
        const sel = host.getSelectedGeographicFeature ? try_(() => host.getSelectedGeographicFeature!()) ?? null : null;
        const layerId = sel?.layer ?? proj?.annotation?.layer;
        if (!layerId) return check(p, proj ? false : null, proj ? 'no saved point: nothing selected and no annotation layer' : 'coordinates unavailable');
        const layer = host.listGeographicLayers ? try_(() => host.listGeographicLayers!().find(l => l.id === layerId)) : undefined;
        if (layer && body && layer.body !== body) return check(p, false, `saved point on ${layer.body}, ${p.object} is over ${body}`);
        const features = host.listGeographicFeatures ? try_(() => host.listGeographicFeatures!(layerId, { limit: 100 })?.features) : undefined;
        const target = proj?.annotation?.position;
        if (!features || !target || !layer) return check(p, null, !features ? 'saved features unreadable' : 'coordinates unavailable');
        const offset = (point: readonly number[]) => Math.hypot(point[1] - target[1], ((point[0] - target[0] + 540) % 360 - 180) * Math.cos(point[1] * Math.PI / 180));
        const candidates = sel ? features.filter(f => f.id === sel.feature) : features.filter(f => f.type === 'Point' && f.point);
        if (sel && candidates[0] && candidates[0].type !== 'Point') return check(p, false, `saved feature is a ${candidates[0].type}, not a point`);
        const off = Math.min(...candidates.flatMap(f => f.point ? [offset(f.point)] : []));
        if (!Number.isFinite(off)) return check(p, sel ? null : false, sel ? 'saved feature unreadable' : `no saved point in ${layerId}`);
        // A point in a hidden layer is not on screen: not success.
        return check(p, off < 1e-3 && layer.visible, `saved point ${round(off)}° from ${p.object}'s sub-point${layer.visible ? '' : '; its layer is hidden'}`);
      }
      case 'state': {
        if (!opts.reads?.has(p.read!) || typeof h[p.read!] !== 'function') return check(p, null, `${p.read} is not a registered read on this viewer`);
        let read: { value: unknown } | undefined;
        try { read = { value: h[p.read!].apply(host, [...(p.args ?? [])]) }; } catch { read = undefined; }
        // A path that leads nowhere reads as null (absent), so "removed" is `equals: null`.
        const value = read ? valueAt(read.value, p.path) ?? null : undefined;
        const near = typeof p.within === 'number' && typeof value === 'number' && typeof p.equals === 'number' ? Math.abs(value - p.equals) <= p.within : null;
        return check(p, value === undefined ? null : near ?? (p.subset ? contains(value, p.equals) : same(value, p.equals)), `${p.read}${p.path ? ` ${p.path}` : ''} is ${value === undefined ? 'unreadable' : value === null ? 'absent' : JSON.stringify(value)?.slice(0, 120)}`);
      }
      case 'ready': {
        if (!host.getReadiness) return check(p, null, 'readiness unobservable');
        const r = try_(() => host.getReadiness!({ kind: p.kind!, ...(p.body ? { body: p.body } : {}), ...(p.layer ? { layer: p.layer } : {}) } as Parameters<NonNullable<ViewerControl['getReadiness']>>[0]));
        return check(p, r ? r.status === 'ready' : null, `${p.kind}${p.body ? ` on ${p.body}` : ''} ${r?.status ?? 'unobservable'}`);
      }
    }
  });
  // Legible size alone says nothing about where the camera is: it is a secondary check only beside a placement of the same object.
  const placed = new Set(predicates.filter(p => p.p === 'inView' || p.p === 'range').map(p => p.object));
  return summarize(checks.map((c, i) => predicates[i].p === 'legible' && !placed.has(predicates[i].object) ? { ...c, soft: false } : c));
}
