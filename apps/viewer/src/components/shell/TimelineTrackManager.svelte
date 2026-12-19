<script lang="ts">
  /**
   * The timeline's track manager (#344): one place to show, hide, order,
   * size and group the rows, and to go back to the catalog's defaults.
   * Hiding a row only takes it off the timeline — its analysis and its 3D
   * presentation stay as they are. S / M / L are shortcuts for the direct
   * resize on each row's lower edge.
   */
  import { ArrowDown, ArrowUp, Eye, EyeOff, SlidersHorizontal } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import {
    TRACK_SIZE_SHORTCUTS, isDefaultTrackLayout, type ArrangedTracks, type TrackDescriptor, type TrackGrouping,
  } from '../../lib/timeline-tracks';
  import {
    trackLayout, moveTimelineTrack, resetTimelineLayout, setTimelineGrouping, setTimelineTrackHeight, setTimelineTrackHidden,
  } from '../../lib/timeline-layout.svelte';

  interface Props {
    /** Every track the scene has, in catalog order. */
    tracks: readonly TrackDescriptor[];
    arranged: ArrangedTracks;
    compact?: boolean;
  }

  let { tracks, arranged, compact = false }: Props = $props();

  let open = $state(false);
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

  function onRowKey(event: KeyboardEvent, id: string) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    moveTimelineTrack(tracks, id, event.key === 'ArrowUp' ? -1 : 1);
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger class="track-manager-btn {compact ? 'compact' : ''}" aria-label="Manage timeline tracks" title="Tracks: show, hide, order, size and group">
    <SlidersHorizontal size={13} />{#if !compact}<span>Tracks</span>{/if}
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content side="top" sideOffset={8} class="w-80 max-w-[calc(100cqw-16px)] p-2">
      <div class="manager" data-tl-no-axis>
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
              <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
              <li class="manager-row" onkeydown={e => onRowKey(e, track.id)}>
                <button class="tl-icon-btn" aria-label={`Hide ${track.label}`} title="Hide from the timeline (its analysis stays)"
                  onclick={() => setTimelineTrackHidden(track.id, true)}><Eye size={12} /></button>
                <span class="manager-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>{track.label}{#if showEntity && entityOf(track)}<span class="manager-entity"> · {entityOf(track)}</span>{/if}</span>
                <span class="sizes" role="group" aria-label={`${track.label} height`}>
                  {#each sizes as [name, px] (name)}
                    <button aria-pressed={height === px} title={`${px} px`} onclick={() => setTimelineTrackHeight(track.id, height === px ? null : px)}>{name}</button>
                  {/each}
                </span>
                <button class="tl-icon-btn" aria-label={`Move ${track.label} up`} title="Move up (Alt+Up)" disabled={i === 0}
                  onclick={() => moveTimelineTrack(tracks, track.id, -1)}><ArrowUp size={12} /></button>
                <button class="tl-icon-btn" aria-label={`Move ${track.label} down`} title="Move down (Alt+Down)" disabled={i === group.tracks.length - 1}
                  onclick={() => moveTimelineTrack(tracks, track.id, 1)}><ArrowDown size={12} /></button>
              </li>
            {/each}
          {/each}
          {#if arranged.hidden.length}
            <li class="manager-group">Hidden</li>
            {#each arranged.hidden as track (track.id)}
              <li class="manager-row hidden-track">
                <button class="tl-icon-btn" aria-label={`Show ${track.label}`} title="Show on the timeline"
                  onclick={() => setTimelineTrackHidden(track.id, false)}><EyeOff size={12} /></button>
                <span class="manager-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>{track.label}{#if entityOf(track)}<span class="manager-entity"> · {entityOf(track)}</span>{/if}</span>
              </li>
            {/each}
          {/if}
          {#if !tracks.length}<li class="manager-empty">No tracks in this scene yet.</li>{/if}
        </ul>
        <div class="manager-foot">
          <span class="hint">Order is within each group. Drag a row's lower edge to resize it.</span>
          <button class="reset" disabled={isDefaultTrackLayout(layout)} onclick={resetTimelineLayout}>Reset layout</button>
        </div>
      </div>
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  /* Styled here, beside "+ Profile": the dock's scoped .tl-btn doesn't reach a
     trigger rendered by this component, which left the label wrapping under
     its icon and a 13 px target at phone widths. */
  :global(.track-manager-btn) {
    display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px;
    padding: 1px 6px 1px 4px; border: none; border-radius: 3px; background: none;
    color: var(--color-text-secondary); font-size: var(--text-label); white-space: nowrap; cursor: pointer;
  }
  :global(.track-manager-btn:hover) { color: var(--color-text-primary); background: var(--color-control-hover); }
  :global(.track-manager-btn.compact) { min-width: 34px; min-height: 34px; justify-content: center; padding: 0 6px; border-radius: 4px; }
  .manager { display:flex; flex-direction:column; gap:6px; font-size:var(--text-label); }
  .manager-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .segmented { display:flex; gap:1px; padding:1px; border-radius:4px; background:var(--color-surface-2, #171b20); }
  .segmented button { padding:2px 7px; border-radius:3px; color:var(--color-text-secondary); font-size:var(--text-label); }
  .segmented button[aria-checked="true"] { background:var(--color-control-hover); color:var(--color-text-primary); }
  .manager-list { list-style:none; margin:0; padding:0; max-height:min(320px, 50vh); overflow-y:auto; overscroll-behavior:contain; }
  .manager-group { padding:6px 4px 2px; color:var(--color-text-muted); font-size:var(--text-section); text-transform:uppercase; letter-spacing:.04em; }
  .manager-row { display:flex; align-items:center; gap:2px; padding:1px 0; }
  .manager-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .hidden-track .manager-name { color:var(--color-text-muted); }
  .sizes { display:flex; gap:1px; }
  .sizes button { width:20px; padding:1px 0; border-radius:3px; color:var(--color-text-muted); font-size:var(--text-section); }
  .sizes button:hover { color:var(--color-text-primary); background:var(--color-control-hover); }
  .sizes button[aria-pressed="true"] { color:var(--color-text-primary); background:var(--color-control-hover); }
  .manager-empty { padding:6px 4px; color:var(--color-text-muted); }
  .manager-foot { display:flex; align-items:center; justify-content:space-between; gap:8px; border-top:1px solid var(--color-chrome-border); padding-top:6px; }
  .manager-entity { color:var(--color-text-muted); }
  .hint { color:var(--color-text-muted); font-size:var(--text-label); }
  .reset { padding:2px 8px; border-radius:3px; color:var(--color-text-secondary); }
  .reset:hover:not(:disabled) { background:var(--color-control-hover); color:var(--color-text-primary); }
  .reset:disabled { opacity:.45; }
</style>
