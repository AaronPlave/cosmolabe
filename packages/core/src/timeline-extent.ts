import type { Body } from './Body.js';
import { kernelArchiveOf } from './kernel-sources.js';
import type { MissionActivity } from './MissionActivity.js';
import { SpiceTrajectory } from './trajectories/SpiceTrajectory.js';

/**
 * The span a timeline should offer to navigate, in ET seconds, and why.
 *
 * It is not where data exists. A planetary ephemeris covers years that no
 * spacecraft flew, and a streamed scene holds only the kernels around its
 * clock, so neither says how long a mission is.
 */
export interface TimelineExtent {
  readonly start: number;
  readonly end: number;
  /** `declared` by the catalog's `missionExtent`, the `mission`'s spacecraft and activities, or plain data `coverage`. */
  readonly source: 'declared' | 'mission' | 'coverage';
}

type Span = readonly [start: number, end: number];

/** Longer than this is an ephemeris, not a mission. Voyager will reach fifty years. */
const LONGEST_MISSION = 100 * 365.25 * 86_400;

const finite = (v: number | undefined): number | undefined => (v !== undefined && Number.isFinite(v) ? v : undefined);

/** All of the target's coverage in the source, loaded or not, when a pool streams it. */
function archivedSpan(engine: object | undefined, body: Body): Partial<{ start: number; end: number }> {
  const { trajectory } = body;
  if (!engine || !(trajectory instanceof SpiceTrajectory)) return {};
  const target = Number(trajectory.spiceTarget), id = Number.isInteger(target) ? target : body.naifId;
  const coverage = id === undefined ? undefined : kernelArchiveOf(engine)?.spkIndex(id)?.coverage;
  return coverage?.length ? { start: coverage[0].start, end: coverage[coverage.length - 1].end } : {};
}

/** When a spacecraft is in the scene: what its catalog item states, else what its trajectory covers. */
function spacecraftSpan(body: Body, engine: object | undefined): Span | undefined {
  const archived = archivedSpan(engine, body);
  const start = finite(body.existsFrom) ?? finite(archived.start) ?? finite(body.trajectory.startTime);
  const end = finite(body.existsUntil) ?? finite(archived.end) ?? finite(body.trajectory.endTime);
  return start !== undefined && end !== undefined && end > start && end - start < LONGEST_MISSION ? [start, end] : undefined;
}

const union = (spans: readonly Span[]): Span => [Math.min(...spans.map((s) => s[0])), Math.max(...spans.map((s) => s[1]))];

/**
 * The declared extents if there are any, else every spacecraft's span together
 * with every authored activity's, else `coverage`. With several missions it
 * reaches over all of them, whichever is selected or tracked.
 */
export function timelineExtent(
  bodies: Iterable<Body>,
  activities: readonly Pick<MissionActivity, 'start' | 'end'>[],
  declared: readonly Span[],
  coverage: Span | undefined,
  engine?: object,
): TimelineExtent | undefined {
  if (declared.length) { const [start, end] = union(declared); return { start, end, source: 'declared' }; }
  const spans: Span[] = activities.map((a) => [a.start, a.end]);
  for (const body of bodies) {
    const span = body.classification === 'spacecraft' ? spacecraftSpan(body, engine) : undefined;
    if (span) spans.push(span);
  }
  if (spans.length) {
    const [start, end] = union(spans);
    // A lone milestone is a moment, not a range to navigate.
    if (end > start) return { start, end, source: 'mission' };
  }
  return coverage && { start: coverage[0], end: coverage[1], source: 'coverage' };
}
