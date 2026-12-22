// Plugin timeline tracks (`ui.timelineTracks`, plugins/PluginUI.ts): the slot
// a renderer plugin fills to put interval bars on the timeline. Declared from
// the start and consumed by nothing until the observation work (#28 Phase 2)
// gave it a first contributor; read here so the dock stays a consumer of the
// plugin API rather than of any one plugin.

import type { PluginTimelineTrack, RendererContext, TimeInterval } from '@cosmolabe/three';

export function sameExposure(a: TimeInterval['observation'], b: TimeInterval['observation'] | null): boolean {
  if (!a?.exposure || !b?.exposure) return false;
  if (a.exposure.recordId && b.exposure.recordId && a.campaign && a.campaign === b.campaign) {
    return a.exposure.recordId === b.exposure.recordId && a.exposure.et === b.exposure.et;
  }
  return a.name === b.name && a.exposure.groupIndex === b.exposure.groupIndex && a.exposure.sampleIndex === b.exposure.sampleIndex;
}

export interface ResolvedTrack {
  track: PluginTimelineTrack;
  intervals: TimeInterval[];
  /**
   * For a window-limited track (`track.bounded`): the span its intervals were
   * actually read over — at most `maxSpan`, around the asked window's
   * middle — or null when nothing was read (an unbounded ask). Absent for an
   * eager track, whose intervals cover the whole ask.
   */
  loaded?: { start: number; end: number } | null;
  /** For a window-limited track: the provider's known total, null when unknown. */
  known?: number | null;
  /**
   * A window-limited track whose provider threw for this window: its records
   * here are unknown, neither queried-and-empty nor simply not asked for.
   */
  failed?: boolean;
}

/**
 * The span a window-limited track is read over for an ask of [start, end]:
 * the whole ask when it fits `maxSpan`, else `maxSpan` around its middle.
 * Null for an unbounded ask (the whole mission), which such a track is never
 * asked for.
 */
export function boundedSpan(start: number, end: number, maxSpan: number): { start: number; end: number } | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(maxSpan > 0)) return null;
  if (end - start <= maxSpan) return { start, end };
  const mid = (start + end) / 2;
  return { start: mid - maxSpan / 2, end: mid + maxSpan / 2 };
}

interface TrackSource {
  getPlugins(): readonly { ui?: { timelineTracks?: PluginTimelineTrack[] } }[];
  getContext(): RendererContext;
  getObservationIntervals?(startEt: number, endEt: number, represented: ReadonlySet<string>): TimeInterval[];
}

/** Every contributed track, with its intervals for `[startEt, endEt]`. A
 *  track that throws is dropped with a warning rather than taking the
 *  timeline down with it. */
export function resolvePluginTracks(
  source: TrackSource | null, startEt: number, endEt: number,
  opts: { skipBounded?: boolean } = {},
): ResolvedTrack[] {
  if (!source) return [];
  const ctx = source.getContext();
  const out: ResolvedTrack[] = [];
  for (const plugin of source.getPlugins()) {
    for (const track of plugin.ui?.timelineTracks ?? []) {
      try {
        if (track.bounded && opts.skipBounded) {
          // A whole-range resolve (record membership): a window-limited
          // track is listed, never asked.
          out.push({ track, intervals: [], loaded: null, known: null });
        } else if (track.bounded) {
          // Window-limited: never more than maxSpan, never the whole mission.
          const loaded = boundedSpan(startEt, endEt, track.bounded.maxSpan);
          let known: number | null = null;
          try { known = track.bounded.knownCount?.(ctx) ?? null; } catch { known = null; }
          out.push({ track, intervals: loaded ? track.getIntervals(loaded.start, loaded.end, ctx) : [], loaded, known });
        } else {
          out.push({ track, intervals: track.getIntervals(startEt, endEt, ctx) });
        }
      } catch (err) {
        console.warn(`[Cosmolabe] timeline track "${track.id}" failed:`, err);
        // A window-limited track stays listed, marked failed, so the timeline
        // can say its records here are unknown rather than drop it.
        if (track.bounded && !opts.skipBounded) {
          out.push({ track, intervals: [], loaded: boundedSpan(startEt, endEt, track.bounded.maxSpan), known: null, failed: true });
        }
      }
    }
  }
  const represented = new Set<string>();
  for (const lane of out) {
    for (const iv of lane.intervals) {
      if (iv.observation) represented.add(iv.observation.name);
      for (const alternative of iv.observationAlternatives ?? []) represented.add(alternative.name);
    }
  }
  const windows = source.getObservationIntervals?.(startEt, endEt, represented);
  if (windows?.length) {
    out.push({
      track: { id: 'observation-windows', label: 'Observations', color: '#6cadd4',
        getIntervals: (start, end) => source.getObservationIntervals!(start, end, represented) },
      intervals: windows,
    });
  }
  return out;
}

/** The intervals containing `et`. */
export function intervalsAt(intervals: readonly TimeInterval[], et: number): TimeInterval[] {
  return intervals.filter((i) => et >= i.startEt && et <= i.endEt);
}

/**
 * A lane's marks over the visible window, every one of them: dense windows
 * are aggregated by pixels where they are drawn (`aggregateSpans`), never
 * thinned to an arbitrary member per bin.
 */
export function observationTrackMarks(
  resolved: ResolvedTrack, startEt: number, endEt: number, _selected?: TimeInterval['observation'] | null,
) {
  const span = endEt - startEt;
  if (!(span > 0)) return [];
  return resolved.intervals.flatMap((interval, i) => {
    if (interval.endEt < startEt || interval.startEt > endEt) return [];
    return [{
      id: `observation-lane:${resolved.track.id}:${i}`,
      interval,
      fraction: (Math.max(interval.startEt, startEt) - startEt) / span,
      endFraction: (Math.min(interval.endEt, endEt) - startEt) / span,
    }];
  });
}
