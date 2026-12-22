/**
 * The Event Finder's user-facing event families (#471 review).
 *
 * Nine event kinds are implementation-level distinctions; a person asks one
 * of six questions. This maps between the two without merging engines or
 * changing any kind, query, link or control-API format: the Distance family's
 * controls (From, Find) select one of the four distance kinds, and an existing
 * query's kind and parameters reconstruct the same controls.
 */
import type { EventKind } from '@cosmolabe/core';

export type EventFamily = 'distance' | 'horizon' | 'occultation' | 'separation' | 'phase' | 'altitude';

export const EVENT_FAMILIES: readonly { id: EventFamily; label: string; description: string }[] = [
  { id: 'distance', label: 'Distance / close approach', description: 'Closest approaches and distance windows, from a body or a surface site' },
  { id: 'horizon', label: 'Horizon crossing', description: 'A target rising or setting at a surface site' },
  { id: 'occultation', label: 'Eclipse / occultation', description: 'One body passing in front of another' },
  { id: 'separation', label: 'Angular separation', description: 'Two bodies within or beyond an angle as seen from an observer' },
  { id: 'phase', label: 'Phase angle', description: 'The Sun–target–observer angle within or beyond a value' },
  { id: 'altitude', label: 'Altitude / terrain clearance', description: 'Highest or lowest height of a spacecraft over a body' },
];

const FAMILY_OF: Record<string, EventFamily> = {
  'closest-approach': 'distance', 'distance-range': 'distance', 'site-closest-approach': 'distance', 'site-range': 'distance',
  'site-horizon': 'horizon', occultation: 'occultation', 'angular-separation': 'separation', 'phase-angle': 'phase',
  'trajectory-extremum': 'altitude',
};
const FAMILY_DEFAULT: Record<EventFamily, string> = {
  distance: 'closest-approach', horizon: 'site-horizon', occultation: 'occultation', separation: 'angular-separation', phase: 'phase-angle',
  altitude: 'trajectory-extremum',
};

/** The family a kind is presented under; a kind this table does not know is its own family. */
export function familyOfKind(kind: string): EventFamily | null {
  return FAMILY_OF[kind] ?? null;
}

/** The kind a family opens with when chosen from another family. */
export function familyDefaultKind(family: EventFamily): string {
  return FAMILY_DEFAULT[family];
}

/** Kinds no family covers, listed after the families so nothing registered is hidden. */
export function unfamiliarKinds(kinds: readonly EventKind<never>[]): EventKind<never>[] {
  return kinds.filter(k => !FAMILY_OF[k.kind]);
}

export type DistanceFrom = 'body' | 'site';
export type DistanceFind = 'closest' | 'farthest' | 'within' | 'beyond' | 'exactly';

export const DISTANCE_FINDS: readonly { value: DistanceFind; label: string; site: boolean }[] = [
  { value: 'closest', label: 'Closest approaches', site: true },
  { value: 'farthest', label: 'Farthest points', site: true },
  { value: 'within', label: 'Within a distance', site: true },
  { value: 'beyond', label: 'Beyond a distance', site: true },
  { value: 'exactly', label: 'At exactly a distance', site: true },
];

/** The Distance controls an existing distance query shows. */
export function distanceMode(kind: string, params: Record<string, string>): { from: DistanceFrom; find: DistanceFind } | null {
  const from: DistanceFrom = kind.startsWith('site-') ? 'site' : 'body';
  if (kind === 'closest-approach' || kind === 'site-closest-approach') return { from, find: params.extremum === 'maximum' ? 'farthest' : 'closest' };
  if (kind === 'distance-range' || kind === 'site-range') return { from, find: params.relation === '>' ? 'beyond' : params.relation === '=' ? 'exactly' : 'within' };
  return null;
}

/**
 * The kind and the mode-setting parameters for a Distance choice, or why the
 * combination is unsupported (it is shown unavailable, never swapped).
 */
export function distanceKind(from: DistanceFrom, find: DistanceFind): { kind: string; params: Record<string, string> } | { unavailable: string } {
  const extreme = find === 'closest' || find === 'farthest';
  if (extreme) return { kind: from === 'site' ? 'site-closest-approach' : 'closest-approach', params: { extremum: find === 'farthest' ? 'maximum' : 'minimum' } };
  return { kind: from === 'site' ? 'site-range' : 'distance-range', params: { relation: find === 'beyond' ? '>' : find === 'exactly' ? '=' : '<' } };
}

/** Parameters the Distance controls own, so the generic parameter list does not repeat them. */
export const DISTANCE_OWNED_PARAMS = new Set(['extremum', 'relation', 'metric', 'site']);
