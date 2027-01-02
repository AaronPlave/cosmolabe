/**
 * The timeline's account of automatic discovery (#463): one track of every exposure the archive lists
 * in the time searched, from metadata alone. The records discovery places in the scene come and go with
 * its small budgets, so they are taken off the scene's own observation track and never decide what
 * this one holds: a mark appears with the search that found it and stays, whatever is loaded.
 */
import type { ObservationArchiveProvider } from '../embed-api';
import { isAutomaticSource } from './observation-archives';
import type { AutoEvent, AutoTrack } from './observation-auto-discovery';
import type { ResolvedTrack } from './plugin-tracks';

export const AUTOMATIC_TRACK = 'automatic-observations';
const COLOR = '#6cadd4';
/** By what checking an exposure found: only the shade changes, so a mark keeps its place and size. */
const shades: Record<AutoEvent['result'], { color: string; detail: string }> = {
  image: { color: COLOR, detail: 'Image available' },
  footprint: { color: COLOR, detail: 'Footprint only' },
  photo: { color: '#7d8794', detail: 'Photo only' },
  failed: { color: '#7d8794', detail: 'Check failed' },
  pending: { color: '#58879f', detail: 'Not checked' },
};

/** The known exposures and the time searched, over `[startEt, endEt]`. */
export function automaticTrack(provider: Pick<ObservationArchiveProvider, 'name'>, { events, searched, capped }: AutoTrack,
  startEt: number, endEt: number): ResolvedTrack {
  const over = (part: { startEt: number; endEt: number }) => part.endEt >= startEt && part.startEt <= endEt;
  const intervals = events.filter(over).map(e => ({
    startEt: e.startEt, endEt: e.endEt, recordId: e.id, epochEt: e.epochEt,
    // Stable: `detail` says how its preparation stands.
    label: e.target ? `${e.id} · ${e.target}` : e.id, ...shades[e.result],
  }));
  return {
    track: { id: AUTOMATIC_TRACK, label: `Automatic · ${provider.name}`, color: COLOR, getIntervals: () => intervals },
    intervals,
    coverage: { searched: searched.filter(over), capped: capped.filter(over) },
  };
}

/** `tracks` without the records automatic discovery placed. A track that held nothing else is not listed. */
export function withoutAutomaticRecords(tracks: readonly ResolvedTrack[], sourceOf: (name: string) => string | null): ResolvedTrack[] {
  return tracks.flatMap(resolved => {
    const intervals = resolved.intervals.filter(iv => !iv.observation || !isAutomaticSource(sourceOf(iv.observation.name)));
    return intervals.length === resolved.intervals.length ? [resolved] : intervals.length ? [{ ...resolved, intervals }] : [];
  });
}

/** The parts of `[startEt, endEt]` that no completed search covers. `searched` is merged and in order. */
export function unsearched(searched: readonly { startEt: number; endEt: number }[], startEt: number, endEt: number) {
  const gaps: { startEt: number; endEt: number }[] = [];
  let at = startEt;
  for (const part of searched) {
    if (part.startEt > at) gaps.push({ startEt: at, endEt: Math.min(part.startEt, endEt) });
    at = Math.max(at, part.endEt);
    if (at >= endEt) break;
  }
  if (at < endEt) gaps.push({ startEt: at, endEt });
  return gaps;
}
