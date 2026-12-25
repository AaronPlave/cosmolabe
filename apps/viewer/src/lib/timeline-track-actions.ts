/**
 * What can be done to a timeline track, from its row's menu or the track
 * manager (#344): one list for both, so a row and the manager never offer
 * different things under the same name.
 *
 * Three ways to take a track away, deliberately distinct:
 *
 * - **Hide** keeps the row listed in the manager's Hidden section, one click
 *   from coming back. Nothing else changes: the analysis keeps its results
 *   and the 3D scene is untouched.
 * - **Remove from timeline** takes the row off the timeline and out of the
 *   manager's list; it comes back from the manager's Add search (or, for an
 *   event search, the Event Finder's Timeline checkbox). The analysis and the
 *   3D scene are untouched. For an analysis track this is the definition's
 *   own timeline flag, which share links carry; for a catalog or plugin
 *   track it is the personal layout's.
 * - **Delete** an event search or a profile deletes the analysis itself,
 *   after a confirmation. It is never the same control as Remove.
 *
 * Every change but Delete can be undone from the manager.
 */
import type { TrackDescriptor } from './timeline-tracks';
import { pushTimelineUndo, setTimelineSourceTrack, setTimelineTrackHidden, setTimelineTrackRemoved } from './timeline-layout.svelte';
import { analysis, removeConfiguredItem, setConfiguredItemVisible } from './analysis.svelte';
import { ef, openConfiguredQuery, removeConfiguredQuery, setConfiguredQueryVisible } from './event-finder.svelte';
import { openTool } from './shell.svelte';

/** Something the manager's Add search can put on the timeline. */
export interface TrackCandidate {
  id: string;
  label: string;
  detail?: string;
  add: () => void;
}

export interface TrackAction {
  id: string;
  label: string;
  /** Shown before running, when the action can't be undone. */
  confirm?: string;
  danger?: boolean;
  run: () => void;
}

/** The analysis item behind an `event:` or `profile:` track, if any. */
function analysisItem(track: TrackDescriptor) {
  const id = track.id.slice(track.id.indexOf(':') + 1);
  return track.kind === 'event' || track.kind === 'profile' ? analysis.items.find(i => i.id === id) ?? null : null;
}

/** Take an analysis track off the timeline, or back on, with an undo. */
export function setAnalysisTrackOnTimeline(track: TrackDescriptor, on: boolean): boolean {
  const item = analysisItem(track);
  if (!item) return false;
  const set = (v: boolean) => (item.type === 'event-query' ? setConfiguredQueryVisible(item.id, v) : setConfiguredItemVisible(item.id, v));
  set(on);
  pushTimelineUndo(on ? 'Add track' : 'Remove track', () => set(!on));
  return true;
}

/** Remove a track from the timeline (or add it back), whatever its kind. */
export function setTrackOnTimeline(track: TrackDescriptor, on: boolean) {
  // A source track exists only while it is listed: removing it unlists it.
  if (track.kind === 'source') return setTimelineSourceTrack(track.id.slice('source:'.length), on);
  if (!setAnalysisTrackOnTimeline(track, on)) setTimelineTrackRemoved(track.id, !on);
}

export function trackActions(track: TrackDescriptor, state: { hidden: boolean }): TrackAction[] {
  const out: TrackAction[] = [];
  const item = analysisItem(track);
  if (item?.type === 'event-query') {
    out.push({ id: 'configure', label: 'Edit in Event Finder', run: () => {
      if (ef.configuredId !== item.id) openConfiguredQuery(item.id);
      openTool('events');
    } });
  }
  out.push(state.hidden
    ? { id: 'show', label: 'Show', run: () => setTimelineTrackHidden(track.id, false) }
    : { id: 'hide', label: 'Hide', run: () => setTimelineTrackHidden(track.id, true) });
  out.push({ id: 'remove', label: 'Remove from timeline', run: () => setTrackOnTimeline(track, false) });
  if (item) {
    const what = item.type === 'event-query' ? 'search' : 'profile';
    out.push({
      id: 'delete', label: `Delete ${what}…`, danger: true,
      confirm: `Delete the ${what} "${item.label}"? Its definition and results are removed from the analysis, not just the timeline. This can't be undone.`,
      run: () => (item.type === 'event-query' ? removeConfiguredQuery(item.id) : removeConfiguredItem(item.id)),
    });
  }
  return out;
}
