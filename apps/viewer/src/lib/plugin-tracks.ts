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
   * For a track read from an archive a stretch at a time: the time its search has covered, and the
   * parts of that holding more than was read. Outside `searched`, no marks means not looked.
   */
  coverage?: { searched: readonly { startEt: number; endEt: number }[]; capped: readonly { startEt: number; endEt: number }[] };
}

interface TrackSource {
  getPlugins(): readonly { ui?: { timelineTracks?: PluginTimelineTrack[] } }[];
  getContext(): RendererContext;
  getObservationIntervals?(startEt: number, endEt: number, represented: ReadonlySet<string>): TimeInterval[];
}

/** Every contributed track, with its intervals for `[startEt, endEt]`. A
 *  track that throws is dropped with a warning rather than taking the
 *  timeline down with it. */
export function resolvePluginTracks(source: TrackSource | null, startEt: number, endEt: number): ResolvedTrack[] {
  if (!source) return [];
  const ctx = source.getContext();
  const out: ResolvedTrack[] = [];
  for (const plugin of source.getPlugins()) {
    for (const track of plugin.ui?.timelineTracks ?? []) {
      try {
        out.push({ track, intervals: track.getIntervals(startEt, endEt, ctx) });
      } catch (err) {
        console.warn(`[Cosmolabe] timeline track "${track.id}" failed:`, err);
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

/** Bound expanded lanes at wide zoom. The browser keeps every record navigable. */
export function observationTrackMarks(
  resolved: ResolvedTrack, startEt: number, endEt: number, selected: TimeInterval['observation'] | null,
) {
  const span = endEt - startEt;
  if (!(span > 0)) return [];
  const marks = resolved.intervals.flatMap((interval, i) => {
    if (interval.endEt < startEt || interval.startEt > endEt) return [];
    return [{
      id: `observation-lane:${resolved.track.id}:${i}`,
      interval,
      fraction: (Math.max(interval.startEt, startEt) - startEt) / span,
      endFraction: (Math.min(interval.endEt, endEt) - startEt) / span,
    }];
  });
  const bins = 400;
  if (marks.length <= bins) return marks;
  const byBin = new Map<number, typeof marks[number]>();
  for (const mark of marks) {
    const bin = Math.min(bins - 1, Math.floor(mark.fraction * bins));
    if (!byBin.has(bin) || sameExposure(mark.interval.observation, selected)) byBin.set(bin, mark);
  }
  return [...byBin.values()];
}
