<script lang="ts">
  /**
   * The timeline's one add-and-manage flow (#344): search to add a track
   * (a removed catalog or plugin track, an event search or a profile that is
   * off the timeline, a new profile, a new event search), then group,
   * reorder (drag, Alt+↑ / Alt+↓, or the row menu), size, hide, remove or
   * delete, undo, and go back to the catalog's defaults.
   *
   * Hide keeps a row listed here under Hidden; Remove from timeline takes it
   * off the list too, back through Add; Delete removes an analysis itself,
   * after asking (`timeline-track-actions`). None of them changes the 3D
   * scene. Opening a tool never adds a track: the Event Finder's Timeline
   * checkbox and this Add search are the ways on.
   */
  import { Search, SlidersHorizontal, Undo2, GripVertical } from 'lucide-svelte';
  import type { ContinuousProfileConfiguration } from '@cosmolabe/core';
  import * as Popover from '$lib/components/ui/popover';
  import {
    TRACK_SIZE_SHORTCUTS, isDefaultTrackLayout, type ArrangedTracks, type TrackDescriptor, type TrackGrouping,
  } from '../../lib/timeline-tracks';
  import {
    trackLayout, moveTimelineTrack, placeTimelineTrack, resetTimelineLayout, setTimelineGrouping, setTimelineTrackHeight,
    setTimelineTrackHidden, undoTimeline,
  } from '../../lib/timeline-layout.svelte';
  import { setTrackOnTimeline, type TrackCandidate } from '../../lib/timeline-track-actions';
  import { analysis, configuredProfiles } from '../../lib/analysis.svelte';
  import { configuredEventQueries } from '../../lib/event-finder.svelte';
  import { eventTrackId, profileTrackId } from '../../lib/timeline-track-adapters';
  import { profileControl } from '../../lib/profile-control';
  import { profileQuantity } from '../../lib/profile-sampling';
  import { vs } from '../../lib/viewer-state.svelte';
  import { openTool } from '../../lib/shell.svelte';
  import ProfileConfig from './ProfileConfig.svelte';
  import TrackMenu from './TrackMenu.svelte';

  interface Props {
    /** Every track the scene has, in catalog order. */
    tracks: readonly TrackDescriptor[];
    arranged: ArrangedTracks;
    compact?: boolean;
    /** More things the Add search offers (source and coverage tracks). */
    extraCandidates?: readonly TrackCandidate[];
  }

  let { tracks, arranged, compact = false, extraCandidates = [] }: Props = $props();

  let open = $state(false);
  let query = $state('');
  let addingProfile = $state(false);
  let dragging = $state<string | null>(null);
  const groupings: { id: TrackGrouping; label: string }[] = [
    { id: 'entity', label: 'By body' },
    { id: 'type', label: 'By type' },
    { id: 'none', label: 'None' },
  ];
  const sizes = Object.entries(TRACK_SIZE_SHORTCUTS) as [keyof typeof TRACK_SIZE_SHORTCUTS, number][];
  const layout = $derived(trackLayout.layout);

  /** Body shown beside a name wherever the group heading doesn't already say it. */
  const showEntity = $derived(layout.grouping !== 'entity' || !arranged.showGroupHeaders);
  function entityOf(track: TrackDescriptor) {
    return track.entity && !track.label.includes(track.entity) ? track.entity : null;
  }

  // What Add offers: tracks taken off the timeline, analyses that aren't on
  // it, and new analyses. Hidden tracks are restored from their own section.
  const candidates = $derived.by((): TrackCandidate[] => {
    const out: TrackCandidate[] = arranged.removed.map(track => ({
      id: track.id, label: track.label, detail: track.entity ?? undefined,
      add: () => setTrackOnTimeline(track, true),
    }));
    for (const item of configuredEventQueries()) {
      if (!item.enabled || item.visible || out.some(c => c.id === eventTrackId(item.id))) continue;
      const track: TrackDescriptor = { id: eventTrackId(item.id), kind: 'event', label: item.label, entity: null };
      out.push({ id: track.id, label: item.label, detail: 'Event search', add: () => setTrackOnTimeline(track, true) });
    }
    for (const item of configuredProfiles()) {
      if (item.visible) continue;
      const track: TrackDescriptor = { id: profileTrackId(item.id), kind: 'profile', label: item.label, entity: null };
      out.push({ id: track.id, label: item.label, detail: 'Profile', add: () => setTrackOnTimeline(track, true) });
    }
    return [...out, ...extraCandidates];
  });
  const words = $derived(query.toLowerCase().split(/\s+/).filter(Boolean));
  const matches = (text: string) => words.every(w => text.toLowerCase().includes(w));
  const shownCandidates = $derived(candidates.filter(c => matches(`${c.label} ${c.detail ?? ''}`)));
  const offerNewProfile = $derived(matches('new profile distance range speed phase angle'));
  const offerNewSearch = $derived(matches('new event search occultation eclipse closest approach'));

  function seed(): ContinuousProfileConfiguration {
    const observer = vs.trackedBodyName ?? undefined;
    const candidate = vs.selectedBodyName ?? analysis.bodies.target;
    const target = candidate && candidate !== observer ? candidate : undefined;
    const bodies: ContinuousProfileConfiguration['bodies'] = {};
    if (observer) bodies.observer = observer;
    if (target) bodies.target = target;
    return { quantity: 'range', bodies };
  }
  function addProfile(profile: ContinuousProfileConfiguration) {
    profileControl.upsertProfile({ id: `continuous-profile-${crypto.randomUUID()}`, profile, label: profileQuantity(profile.quantity)?.label ?? profile.quantity });
    addingProfile = false;
    query = '';
  }
  function newSearch() {
    open = false;
    openTool('events');
  }

  function onRowKey(event: KeyboardEvent, id: string) {
    if (event.target !== event.currentTarget) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      moveTimelineTrack(tracks, id, event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'h' || event.key === 'H') {
      event.preventDefault();
      setTimelineTrackHidden(id, true);
    }
  }
  function drop(event: DragEvent, beforeId: string | null) {
    event.preventDefault();
    const id = dragging ?? event.dataTransfer?.getData('text/x-track');
    dragging = null;
    if (id && id !== beforeId) placeTimelineTrack(tracks, id, beforeId);
  }
  const moveActions = (id: string, i: number, n: number) => [
    ...(i > 0 ? [{ id: 'up', label: 'Move up', run: () => moveTimelineTrack(tracks, id, -1) }] : []),
    ...(i < n - 1 ? [{ id: 'down', label: 'Move down', run: () => moveTimelineTrack(tracks, id, 1) }] : []),
  ];
</script>

<Popover.Root bind:open>
  <Popover.Trigger class="track-manager-btn {compact ? 'compact' : ''}" aria-label="Timeline tracks: add and manage" title="Tracks: add, show, hide, order, size and group">
    <SlidersHorizontal size={13} />{#if !compact}<span>Tracks</span>{/if}
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content side="top" sideOffset={8} class="w-[22rem] max-w-[calc(100cqw-16px)] p-2">
      <div class="manager" data-tl-no-axis>
        <label class="add-search">
          <Search size={12} />
          <input type="search" bind:value={query} placeholder="Add or find a track" aria-label="Add or find a track" />
        </label>
        {#if addingProfile}
          <div class="add-profile">
            <ProfileConfig initial={seed()} submitLabel="Add" onSubmit={addProfile} />
            <button class="quiet" onclick={() => { addingProfile = false; }}>Cancel</button>
          </div>
        {:else}
          <ul class="add-list" aria-label="Add to the timeline">
            {#each shownCandidates as c (c.id)}
              <li><button class="add-row" onclick={() => c.add()}>
                <span class="add-name">{c.label}</span>{#if c.detail}<span class="add-detail">{c.detail}</span>{/if}<span class="add-verb">Add</span>
              </button></li>
            {/each}
            {#if offerNewProfile}<li><button class="add-row" onclick={() => { addingProfile = true; }}><span class="add-name">New profile…</span><span class="add-detail">Distance, speed, range rate, phase angle</span></button></li>{/if}
            {#if offerNewSearch}<li><button class="add-row" onclick={newSearch}><span class="add-name">New event search…</span><span class="add-detail">Opens the Event Finder</span></button></li>{/if}
            {#if query && !shownCandidates.length && !offerNewProfile && !offerNewSearch}<li class="manager-empty">Nothing to add matches "{query}".</li>{/if}
          </ul>
        {/if}

        <div class="manager-head">
          <span class="ui-label">Group</span>
          <div class="segmented" role="radiogroup" aria-label="Group tracks">
            {#each groupings as g (g.id)}
              <button role="radio" aria-checked={layout.grouping === g.id} onclick={() => setTimelineGrouping(g.id)}>{g.label}</button>
            {/each}
          </div>
        </div>
        <ul class="manager-list" aria-label="Timeline tracks">
          {#each arranged.groups as group (group.key)}
            {#if arranged.showGroupHeaders}<li class="manager-group">{group.label}</li>{/if}
            {#each group.tracks as track, i (track.id)}
              {@const height = layout.heights[track.id]}
              {#if !query || matches(`${track.label} ${track.entity ?? ''}`)}
                <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
                <li class="manager-row" class:drop-target={dragging && dragging !== track.id} tabindex="0"
                  aria-label={`${track.label}${track.entity ? `, ${track.entity}` : ''}. Alt+Up or Alt+Down to move, H to hide`}
                  draggable="true"
                  ondragstart={e => { dragging = track.id; e.dataTransfer?.setData('text/x-track', track.id); }}
                  ondragend={() => { dragging = null; }}
                  ondragover={e => e.preventDefault()}
                  ondrop={e => drop(e, track.id)}
                  onkeydown={e => onRowKey(e, track.id)}>
                  <span class="grip" aria-hidden="true"><GripVertical size={12} /></span>
                  <span class="manager-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>{track.label}{#if showEntity && entityOf(track)}<span class="manager-entity"> · {entityOf(track)}</span>{/if}</span>
                  <span class="sizes" role="group" aria-label={`${track.label} height`}>
                    {#each sizes as [name, px] (name)}
                      <button aria-pressed={height === px} title={`${px} px (drag a row's lower edge for any height)`} onclick={() => setTimelineTrackHeight(track.id, height === px ? null : px)}>{name}</button>
                    {/each}
                  </span>
                  <TrackMenu {track} extra={moveActions(track.id, i, group.tracks.length)} />
                </li>
              {/if}
            {/each}
          {/each}
          {#if arranged.hidden.length}
            <li class="manager-group">Hidden</li>
            {#each arranged.hidden as track (track.id)}
              <li class="manager-row hidden-track">
                <span class="grip"></span>
                <span class="manager-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>{track.label}{#if entityOf(track)}<span class="manager-entity"> · {entityOf(track)}</span>{/if}</span>
                <button class="show-btn" onclick={() => setTimelineTrackHidden(track.id, false)}>Show</button>
                <TrackMenu {track} hidden />
              </li>
            {/each}
          {/if}
          {#if !tracks.length}<li class="manager-empty">No tracks in this scene yet. Add a profile or an event search above.</li>{/if}
        </ul>
        <div class="manager-foot">
          <button class="foot-btn" disabled={!trackLayout.undoLabel} onclick={undoTimeline}
            title={trackLayout.undoLabel ? `Undo: ${trackLayout.undoLabel}` : 'Nothing to undo'}><Undo2 size={12} />{trackLayout.undoLabel ? `Undo ${trackLayout.undoLabel.toLowerCase()}` : 'Undo'}</button>
          <button class="foot-btn" disabled={isDefaultTrackLayout(layout)} onclick={resetTimelineLayout}>Reset to catalog defaults</button>
        </div>
      </div>
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  /* One line, icon and label together: the dock's scoped .tl-btn doesn't
     reach a trigger rendered by this component. */
  :global(.track-manager-btn) {
    display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px;
    padding: 1px 6px 1px 4px; border: none; border-radius: 3px; background: none;
    color: var(--color-text-secondary); font-size: var(--text-label); white-space: nowrap; cursor: pointer;
  }
  :global(.track-manager-btn:hover) { color: var(--color-text-primary); background: var(--color-control-hover); }
  :global(.track-manager-btn.compact) { min-width: 34px; min-height: 34px; justify-content: center; padding: 0 6px; border-radius: 4px; }
  .manager { display:flex; flex-direction:column; gap:6px; font-size:var(--text-label); }
  .add-search { display:flex; align-items:center; gap:6px; padding:4px 6px; border-radius:4px; background:var(--color-surface-2, #171b20); color:var(--color-text-muted); }
  .add-search input { flex:1; min-width:0; background:none; color:var(--color-text-primary); font-size:var(--text-label); }
  .add-list { list-style:none; margin:0; padding:0; max-height:min(150px, 25vh); overflow-y:auto; overscroll-behavior:contain; }
  .add-row { display:flex; align-items:baseline; gap:6px; width:100%; padding:4px 6px; border-radius:3px; text-align:left; color:var(--color-text-secondary); }
  .add-row:hover, .add-row:focus-visible { background:var(--color-control-hover); color:var(--color-text-primary); }
  .add-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-primary); }
  .add-detail { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-muted); }
  .add-verb { color:var(--color-accent); }
  .add-profile { display:flex; flex-direction:column; gap:4px; padding:6px; border-radius:4px; background:var(--color-surface-2, #171b20); }
  .quiet { align-self:flex-end; padding:2px 8px; color:var(--color-text-secondary); border-radius:3px; }
  .manager-head { display:flex; align-items:center; justify-content:space-between; gap:8px; border-top:1px solid var(--color-chrome-border); padding-top:6px; }
  .segmented { display:flex; gap:1px; padding:1px; border-radius:4px; background:var(--color-surface-2, #171b20); }
  .segmented button { padding:2px 7px; border-radius:3px; color:var(--color-text-secondary); font-size:var(--text-label); }
  .segmented button[aria-checked="true"] { background:var(--color-control-hover); color:var(--color-text-primary); }
  .manager-list { list-style:none; margin:0; padding:0; max-height:min(300px, 45vh); overflow-y:auto; overscroll-behavior:contain; }
  .manager-group { padding:6px 4px 2px; color:var(--color-text-muted); font-size:var(--text-section); text-transform:uppercase; letter-spacing:.04em; }
  .manager-row { display:flex; align-items:center; gap:4px; padding:1px 2px; border-radius:3px; }
  .manager-row:focus-visible { outline:1px solid var(--color-accent); outline-offset:-1px; }
  .manager-row.drop-target:hover { box-shadow:inset 0 2px var(--color-accent); }
  .grip { display:flex; width:12px; color:var(--color-text-muted); cursor:grab; }
  .manager-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .hidden-track .manager-name { color:var(--color-text-muted); }
  .show-btn { padding:1px 6px; border-radius:3px; color:var(--color-text-secondary); }
  .show-btn:hover { color:var(--color-text-primary); background:var(--color-control-hover); }
  .sizes { display:flex; gap:1px; }
  .sizes button { width:20px; padding:1px 0; border-radius:3px; color:var(--color-text-muted); font-size:var(--text-section); }
  .sizes button:hover { color:var(--color-text-primary); background:var(--color-control-hover); }
  .sizes button[aria-pressed="true"] { color:var(--color-text-primary); background:var(--color-control-hover); }
  .manager-empty { padding:6px 4px; color:var(--color-text-muted); }
  .manager-foot { display:flex; align-items:center; justify-content:space-between; gap:8px; border-top:1px solid var(--color-chrome-border); padding-top:6px; }
  .manager-entity { color:var(--color-text-muted); }
  .foot-btn { display:inline-flex; align-items:center; gap:4px; padding:2px 8px; border-radius:3px; color:var(--color-text-secondary); }
  .foot-btn:hover:not(:disabled) { background:var(--color-control-hover); color:var(--color-text-primary); }
  .foot-btn:disabled { opacity:.45; }
</style>
