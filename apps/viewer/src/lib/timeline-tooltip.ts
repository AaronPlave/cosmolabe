/**
 * The timeline's one tooltip content model (#344 Dec 29 review): the same
 * parts in the same order wherever a hover lands, on the overview, the
 * collapsed ruler, a track or the plain time axis.
 *
 *   title    what it is (with a glyph in its category's colour)
 *   time     when: one epoch, or start – end with UTC said once
 *   lines    a few facts (a metric, a duration), never a hint about clicking
 *   members  for a cluster, a short list of what it holds, then a count
 *
 * Pure, so the placement and the wording are tested apart from the dock.
 */
import { eventDuration, eventEnd, eventStart, isIntervalEvent, type GeometryEvent } from '@cosmolabe/core';
import { eventCalloutTitle, formatMetric, formatSeconds, headlineMetric } from './event-query';

export interface TooltipMember { readonly label: string; readonly color?: string; readonly kind?: string }

export interface TooltipContent {
  readonly title: string;
  readonly time?: string;
  readonly lines: readonly string[];
  readonly members?: readonly TooltipMember[];
  /** Members not listed. */
  readonly more?: number;
}

/** How many members a cluster's tooltip lists before it counts the rest. */
export const TOOLTIP_MEMBERS = 4;

/**
 * An interval's start and end with UTC once: the end keeps only its clock
 * when both fall on the same date, and its whole date otherwise. One epoch
 * when they're the same.
 */
export function tooltipRange(start: number, end: number, utc: (et: number) => string): string {
  const a = utc(start);
  if (!(end > start)) return a;
  const b = utc(end);
  const bare = (s: string) => s.replace(/ UTC$/, '');
  const [aBare, bBare] = [bare(a), bare(b)];
  if (aBare === bBare) return a;
  const sameDate = aBare.slice(0, 10) === bBare.slice(0, 10) && /^\d{4}-\d{2}-\d{2} /.test(aBare);
  return `${aBare} – ${sameDate ? bBare.slice(11) : bBare} UTC`;
}

/** An event or activity: its title, when, its headline metric and, for an interval, its duration. */
export function eventTooltip(event: GeometryEvent, utc: (et: number) => string): TooltipContent {
  const lines: string[] = [];
  const headline = headlineMetric(event);
  if (headline) lines.push(`${headline.label}: ${formatMetric(headline)}`);
  if (isIntervalEvent(event)) {
    lines.push(event.kind === 'mission-activity' && event.state === 'bounded'
      ? 'Duration: unknown (a reported window)'
      : `Duration: ${formatSeconds(eventDuration(event))}`);
  }
  return {
    title: eventCalloutTitle(event),
    time: isIntervalEvent(event) ? tooltipRange(eventStart(event), eventEnd(event), utc) : utc(eventStart(event)),
    lines,
  };
}

/** A cluster: how many of what, over when, and the first few of them. */
export function clusterTooltip(
  c: { count: number; noun: string; start: number; end: number; members: readonly (string | TooltipMember)[]; color?: string; kind?: string },
  utc: (et: number) => string,
): TooltipContent {
  const listed = c.members.slice(0, TOOLTIP_MEMBERS).map(m => typeof m === 'string' ? { label: m, color: c.color, kind: c.kind } : m);
  return {
    title: `${c.count} ${c.noun}`,
    time: tooltipRange(c.start, c.end, utc),
    lines: [],
    members: listed,
    more: Math.max(0, c.count - listed.length),
  };
}
