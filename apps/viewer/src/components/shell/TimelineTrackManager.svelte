<script lang="ts" module>
  export interface SourceEntity {
    /** A body name, or `@tracked` to follow the camera's tracked entity. */
    id: string;
    label: string;
    detail?: string;
  }
</script>

<script lang="ts">
  /**
   * The timeline's one track flow (#344; re-review §5): a **Manage** view
   * and an **Add** view inside one popover, never two panels at once.
   *
   * Manage lists the tracks in their groups, one scroll region with a
   * sticky header and footer: a grip to drag (pointer-driven, within the
   * track's group, with an insertion line, edge auto-scroll and Escape to
   * cancel), the name, a visible show/hide toggle and the row's menu (move,
   * height, hide, remove, delete). Hidden tracks stay listed, dimmed, one
   * click from coming back. Undo and Reset sit in the footer.
   *
   * Add starts from what can be added: a geometry profile (a focused form
   * with Back, Add and Cancel), an event search (the Event Finder), a source
   * and coverage track (an entity picker that leads with the tracked entity),
   * and tracks or analyses taken off the timeline. Search narrows all of it.
   *
   * Hide, Remove from timeline and Delete stay distinct
   * (`timeline-track-actions`); none changes the 3D scene, and opening a tool
   * never adds a track.
   */
  import { ArrowLeft, ChevronDown, ChevronRight, Eye, EyeOff, GripVertical, Plus, Search, SlidersHorizontal, Undo2 } from 'lucide-svelte';
  import { tick } from 'svelte';
  import type { ContinuousProfileConfiguration } from '@cosmolabe/core';
  import * as Popover from '$lib/components/ui/popover';
  import { buttonVariants } from '$lib/components/ui/button';
  import {
    TRACK_SIZE_SHORTCUTS, isDefaultTrackLayout, type ArrangedTracks, type TrackDescriptor, type TrackGrouping,
  } from '../../lib/timeline-tracks';
  import {
    trackLayout, moveTimelineTrack, moveTimelineGroup, placeTimelineTrackInGroup, resetTimelineLayout, setTimelineGrouping,
    setTimelineTrackHeight, setTimelineTrackHidden, undoTimeline,
  } from '../../lib/timeline-layout.svelte';
  import { setTrackOnTimeline, type TrackAction } from '../../lib/timeline-track-actions';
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
    /** Entities a source and coverage track can be added for, most relevant first. */
    sourceEntities?: readonly SourceEntity[];
    onAddSource?: (id: string) => void;
  }

  let { tracks, arranged, compact = false, sourceEntities = [], onAddSource }: Props = $props();

  type View = 'manage' | 'add' | 'add-profile' | 'add-source';
  let open = $state(false);
  let view = $state<View>('manage');
  let query = $state('');
  let searchEl = $state<HTMLInputElement>();
  const groupings: { id: TrackGrouping; label: string }[] = [
    { id: 'entity', label: 'By body' },
    { id: 'type', label: 'By type' },
    { id: 'none', label: 'None' },
  ];
  const layout = $derived(trackLayout.layout);
  $effect(() => { if (!open) { view = 'manage'; query = ''; cancelDrag(); } });
  /** Open the popover on Add track (the empty timeline's offer). */
  export function openAdd() {
    open = true;
    void go('add');
  }
  async function go(next: View) {
    view = next;
    query = '';
    await tick();
    searchEl?.focus();
  }

  /** Body shown beside a name wherever the group heading doesn't already say it. */
  const showEntity = $derived(layout.grouping !== 'entity' || !arranged.showGroupHeaders);
  function entityOf(track: TrackDescriptor) {
    return track.entity && !track.label.includes(track.entity) ? track.entity : null;
  }

  const words = $derived(query.toLowerCase().split(/\s+/).filter(Boolean));
  const matches = (text: string) => words.every(w => text.toLowerCase().includes(w));

  // Taken off the timeline: removed catalog and plugin tracks, analyses off it.
  const offTimeline = $derived.by(() => {
    const out: { id: string; label: string; detail?: string; add: () => void }[] = arranged.removed
      .filter(t => t.kind !== 'source')
      .map(track => ({ id: track.id, label: track.label, detail: track.entity ?? undefined, add: () => setTrackOnTimeline(track, true) }));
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
    return out;
  });

  const categories = [
    { id: 'profile', label: 'Geometry profile', detail: 'Distance, speed and angles over time', keywords: 'profile distance range speed rate phase angle altitude' },
    { id: 'events', label: 'Event search', detail: 'Find eclipses, flybys and other events', keywords: 'event search occultation eclipse closest approach transit flyby' },
    { id: 'source', label: 'Data coverage', detail: 'Position and attitude data coverage', keywords: 'data coverage source provenance position attitude availability' },
  ] as const;
  function openCategory(id: typeof categories[number]['id']) {
    if (id === 'profile') void go('add-profile');
    else if (id === 'source') void go('add-source');
    else { open = false; openTool('events'); }
  }
  const shownCategories = $derived(categories.filter(c => matches(`${c.label} ${c.keywords}`)));
  const shownOff = $derived(offTimeline.filter(c => matches(`${c.label} ${c.detail ?? ''}`)));
  // Searching from Add also finds entities directly, without listing every body up front.
  const sourceHits = $derived(words.length ? sourceEntities.filter(e => matches(`${e.label} ${e.detail ?? ''}`)).slice(0, 8) : []);
  const SOURCE_FIRST = 8;
  const shownSources = $derived(words.length ? sourceEntities.filter(e => matches(`${e.label} ${e.detail ?? ''}`)) : sourceEntities.slice(0, SOURCE_FIRST));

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
    void go('manage');
  }
  function addSource(id: string) {
    onAddSource?.(id);
    void go('manage');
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
  const rowActions = (id: string, i: number, n: number): TrackAction[] => {
    const height = layout.heights[id];
    return [
      ...(i > 0 ? [{ id: 'up', label: 'Move up', run: () => moveTimelineTrack(tracks, id, -1) }] : []),
      ...(i < n - 1 ? [{ id: 'down', label: 'Move down', run: () => moveTimelineTrack(tracks, id, 1) }] : []),
      ...(Object.entries(TRACK_SIZE_SHORTCUTS) as [string, number][]).map(([name, px]) => ({
        id: `height-${name}`, label: `Height: ${({ S: 'small', M: 'medium', L: 'large' } as Record<string, string>)[name]}${height === px ? ' ✓' : ''}`,
        run: () => setTimelineTrackHeight(id, height === px ? null : px),
      })),
      ...(height != null ? [{ id: 'height-auto', label: 'Height: automatic', run: () => setTimelineTrackHeight(id, null) }] : []),
    ];
  };
  const groupActions = (key: string, i: number, n: number): TrackAction[] => layout.grouping !== 'entity' || key === 'entity:' ? [] : [
    ...(i > 0 ? [{ id: 'group-up', label: 'Move group up', run: () => moveTimelineGroup(tracks, key, -1) }] : []),
    ...(i < n - 1 ? [{ id: 'group-down', label: 'Move group down', run: () => moveTimelineGroup(tracks, key, 1) }] : []),
  ];

  // ── Drag to reorder (pointer-driven, within one group) ──
  let listEl = $state<HTMLUListElement>();
  let drag = $state<{ id: string; group: string; pointer: number; index: number; lineY: number } | null>(null);
  let dragRows: { id: string; top: number; bottom: number }[] = [];
  function rowsOf(group: string) {
    return [...(listEl?.querySelectorAll<HTMLElement>(`[data-group-row="${CSS.escape(group)}"]`) ?? [])]
      .map(el => ({ id: el.dataset.trackId!, el }));
  }
  function startDrag(e: PointerEvent, id: string, group: string) {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { id, group, pointer: e.pointerId, index: -1, lineY: 0 };
    measure();
    moveDrag(e);
  }
  function measure() {
    if (!drag || !listEl) return;
    const box = listEl.getBoundingClientRect();
    dragRows = rowsOf(drag.group).map(({ id, el }) => {
      const r = el.getBoundingClientRect();
      return { id, top: r.top - box.top + listEl!.scrollTop, bottom: r.bottom - box.top + listEl!.scrollTop };
    });
  }
  function moveDrag(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointer || !listEl) return;
    const box = listEl.getBoundingClientRect();
    // Auto-scroll near the list's edges.
    if (e.clientY < box.top + 24) listEl.scrollTop -= 8;
    else if (e.clientY > box.bottom - 24) listEl.scrollTop += 8;
    const y = e.clientY - box.top + listEl.scrollTop;
    // The insertion slot: before the first row whose middle is below the pointer.
    let slot = dragRows.findIndex(r => y < (r.top + r.bottom) / 2);
    if (slot < 0) slot = dragRows.length;
    const lineY = slot < dragRows.length ? dragRows[slot]!.top : dragRows[dragRows.length - 1]?.bottom ?? 0;
    // The index among the group's other rows.
    const from = dragRows.findIndex(r => r.id === drag!.id);
    const index = slot > from ? slot - 1 : slot;
    drag = { ...drag, index, lineY };
  }
  function endDrag(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { id, index } = drag;
    const from = dragRows.findIndex(r => r.id === id);
    drag = null;
    settle();
    if (index >= 0 && index !== from) placeTimelineTrackInGroup(tracks, id, index);
  }
  function cancelDrag() { drag = null; settle(); }
  // The press and release of a drag can end outside the popover: for a
  // moment after one, an outside interaction is the drag's, not a dismiss.
  let settling = false;
  function settle() { settling = true; setTimeout(() => { settling = false; }, 250); }
  /**
   * Not an outside press: a drag's end, or a press that began in our own
   * content. The popover library checks presses at the document after a
   * short delay; in a shadow root the event's target there is the host, and
   * a button that switched the view is gone by then, so it read a press on
   * Add track as outside and closed (the embedded workspace). Our own
   * listener sees the real target, so it marks the press.
   */
  let pressedInsideAt = -Infinity;
  function markInsidePress(e: PointerEvent) { pressedInsideAt = e.timeStamp || performance.now(); }
  function keepOpenDuringDrag(e: Event) {
    if (drag || settling) { e.preventDefault(); return; }
    const now = (e as Event).timeStamp || performance.now();
    if (Math.abs(now - pressedInsideAt) < 400) e.preventDefault();
  }
  function onManagerKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && drag) { e.preventDefault(); e.stopPropagation(); cancelDrag(); }
  }
  const dropIsMove = $derived(!!drag && drag.index >= 0 && drag.index !== dragRows.findIndex(r => r.id === drag!.id));
  const gripTitle = $derived(layout.grouping === 'none' ? 'Drag to reorder' : 'Drag to reorder within this group (Group: None orders every track freely)');
</script>

<Popover.Root bind:open>
  <Popover.Trigger class="{buttonVariants({ variant: 'outline', size: compact ? 'icon' : 'xs' })} track-manager-btn {compact ? 'compact' : ''}" aria-label="Timeline tracks: add and manage" title="Tracks: add, show, hide, order, size and group">
    <SlidersHorizontal size={13} />{#if !compact}<span>Tracks</span><ChevronDown size={12} />{/if}
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content side="top" sideOffset={8} collisionPadding={8} onInteractOutside={keepOpenDuringDrag} onFocusOutside={keepOpenDuringDrag}
      class="w-[min(30rem,calc(100vw-16px))] max-h-[min(34rem,calc(100vh-96px))] p-0 flex flex-col overflow-hidden">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="manager" data-tl-no-axis onkeydown={onManagerKey} onpointerdowncapture={markInsidePress}>
        {#if view === 'manage'}
          <header class="m-head">
            <h2 class="m-title">Tracks</h2>
            <button class="m-primary" onclick={() => go('add')}><Plus size={13} />Add track</button>
          </header>
          <div class="m-sub">
            <span class="m-label" id="group-label">Group</span>
            <div class="segmented" role="radiogroup" aria-labelledby="group-label">
              {#each groupings as g (g.id)}
                <button role="radio" aria-checked={layout.grouping === g.id} onclick={() => setTimelineGrouping(g.id)}>{g.label}</button>
              {/each}
            </div>
          </div>
          <ul class="m-list" bind:this={listEl} aria-label="Timeline tracks" onscroll={measure}>
            {#each arranged.groups as group, gi (group.key)}
              {#if arranged.showGroupHeaders}
                <li class="m-group">
                  <span>{group.label}</span>
                  {#if groupActions(group.key, gi, arranged.groups.length).length && group.tracks[0]}
                    <TrackMenu track={group.tracks[0]} extra={groupActions(group.key, gi, arranged.groups.length)} only label={`${group.label} group actions`} />
                  {/if}
                </li>
              {/if}
              {#each group.tracks as track, i (track.id)}
                <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
                <li class="m-row" class:dragging={drag?.id === track.id} tabindex="0" data-group-row={group.key} data-track-id={track.id}
                  aria-label={`${track.label}${track.entity ? `, ${track.entity}` : ''}. Alt+Up or Alt+Down to move, H to hide`}
                  onkeydown={e => onRowKey(e, track.id)}>
                  <button class="grip" aria-label="Drag to reorder {track.label}" title={gripTitle} tabindex="-1"
                    onpointerdown={e => startDrag(e, track.id, group.key)} onpointermove={moveDrag} onpointerup={endDrag}
                    onpointercancel={cancelDrag} onlostpointercapture={() => { if (drag?.id === track.id) cancelDrag(); }}>
                    <GripVertical size={14} />
                  </button>
                  <span class="m-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>
                    {track.label}{#if showEntity && entityOf(track)}<span class="m-entity"> · {entityOf(track)}</span>{/if}
                  </span>
                  <button class="m-icon" aria-label="Hide {track.label}" title="Hide (keeps it listed here)" onclick={() => setTimelineTrackHidden(track.id, true)}><Eye size={14} /></button>
                  <TrackMenu {track} size={13} extra={rowActions(track.id, i, group.tracks.length)} />
                </li>
              {/each}
            {/each}
            {#if arranged.hidden.length}
              <li class="m-group"><span>Hidden</span></li>
              {#each arranged.hidden as track (track.id)}
                <li class="m-row is-hidden">
                  <span class="grip-space"></span>
                  <span class="m-name" title={track.entity ? `${track.entity} · ${track.label}` : track.label}>
                    {track.label}{#if entityOf(track)}<span class="m-entity"> · {entityOf(track)}</span>{/if}
                  </span>
                  <button class="m-icon" aria-label="Show {track.label}" title="Show" onclick={() => setTimelineTrackHidden(track.id, false)}><EyeOff size={14} /></button>
                  <TrackMenu {track} size={13} hidden />
                </li>
              {/each}
            {/if}
            {#if !tracks.length}<li class="m-empty">No tracks in this scene yet. Add a profile, an event search or a source track.</li>{/if}
            {#if drag && dropIsMove}<li class="m-insert" style="top: {drag.lineY - 1}px" aria-hidden="true"></li>{/if}
          </ul>
          <footer class="m-foot">
            <button class="m-quiet" disabled={!trackLayout.undoLabel} onclick={undoTimeline}
              title={trackLayout.undoLabel ? `Undo: ${trackLayout.undoLabel}` : 'Nothing to undo'}><Undo2 size={13} />{trackLayout.undoLabel ? `Undo ${trackLayout.undoLabel.toLowerCase()}` : 'Undo'}</button>
            <button class="m-quiet" disabled={isDefaultTrackLayout(layout)} onclick={resetTimelineLayout}>Reset to catalog defaults</button>
          </footer>
        {:else}
          <header class="m-head">
            <button class="m-back" onclick={() => go(view === 'add' ? 'manage' : 'add')} aria-label="Back"><ArrowLeft size={14} /></button>
            <h2 class="m-title">{view === 'add' ? 'Add track' : view === 'add-profile' ? 'New geometry profile' : 'Data coverage'}</h2>
          </header>
          {#if view !== 'add-profile'}
            <label class="m-search">
              <Search size={13} />
              <input bind:this={searchEl} type="search" bind:value={query}
                placeholder={view === 'add' ? 'Search tracks, analyses and bodies' : 'Search bodies and spacecraft'}
                aria-label={view === 'add' ? 'Search what to add' : 'Search entities'} />
            </label>
          {/if}
          <div class="m-list m-pad">
            {#if view === 'add'}
              <ul class="m-options" aria-label="Kinds of track">
                {#each shownCategories as c (c.id)}
                  <li><button class="m-option" onclick={() => openCategory(c.id)}>
                    <span class="m-option-text"><span class="m-option-name">{c.label}</span><span class="m-option-detail">{c.detail}</span></span>
                    <ChevronRight size={14} />
                  </button></li>
                {/each}
              </ul>
              {#if sourceHits.length}
                <p class="m-section">Data coverage</p>
                <ul class="m-options">
                  {#each sourceHits as e (e.id)}
                    <li><button class="m-option" onclick={() => addSource(e.id)}>
                      <span class="m-option-text"><span class="m-option-name">{e.label}</span>{#if e.detail}<span class="m-option-detail">{e.detail}</span>{/if}</span>
                      <span class="m-verb">Add</span>
                    </button></li>
                  {/each}
                </ul>
              {/if}
              {#if shownOff.length}
                <p class="m-section">Off the timeline</p>
                <ul class="m-options">
                  {#each shownOff as c (c.id)}
                    <li><button class="m-option" onclick={() => { c.add(); void go('manage'); }}>
                      <span class="m-option-text"><span class="m-option-name">{c.label}</span>{#if c.detail}<span class="m-option-detail">{c.detail}</span>{/if}</span>
                      <span class="m-verb">Add back</span>
                    </button></li>
                  {/each}
                </ul>
              {/if}
              {#if words.length && !shownCategories.length && !sourceHits.length && !shownOff.length}<p class="m-empty">Nothing to add matches "{query}".</p>{/if}
            {:else if view === 'add-source'}
              <ul class="m-options" aria-label="Entities">
                {#each shownSources as e (e.id)}
                  <li><button class="m-option" onclick={() => addSource(e.id)}>
                    <span class="m-option-text"><span class="m-option-name">{e.label}</span>{#if e.detail}<span class="m-option-detail">{e.detail}</span>{/if}</span>
                    <span class="m-verb">Add</span>
                  </button></li>
                {/each}
              </ul>
              {#if !words.length && sourceEntities.length > SOURCE_FIRST}<p class="m-hint">Search to find any of {sourceEntities.length} bodies.</p>{/if}
              {#if words.length && !shownSources.length}<p class="m-empty">No body matches "{query}".</p>{/if}
            {:else}
              <ProfileConfig initial={seed()} submitLabel="Add profile" onSubmit={addProfile} />
            {/if}
          </div>
          {#if view === 'add-profile'}
            <footer class="m-foot end"><button class="m-quiet" onclick={() => go('add')}>Cancel</button></footer>
          {/if}
        {/if}
      </div>
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  /* The shared ghost button; only the timeline's colour and the phone's
     touch size are local. */
  /* The shared outline button: a real control, not floating text. */
  :global(.track-manager-btn) { height: 24px; color: var(--color-text-secondary); font-size: var(--text-label); border-color: var(--color-chrome-divider); background: rgb(255 255 255 / 3%); }
  :global(.track-manager-btn:hover), :global(.track-manager-btn[data-state='open']) { color: var(--color-text-primary); background: var(--color-control-hover); }
  :global(.track-manager-btn.compact) { min-width: 34px; min-height: 34px; }
  .manager { display: flex; flex-direction: column; min-width: 0; min-height: 0; flex: 1; font-size: var(--text-body, 13px); }
  .m-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 6px; }
  .m-title { flex: 1; margin: 0; font-size: var(--text-body, 13px); font-weight: 600; color: var(--color-text-primary); }
  .m-primary { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 4px; background: var(--color-accent-muted); color: var(--color-accent); font-weight: 500; }
  .m-primary:hover { background: color-mix(in srgb, var(--color-accent) 22%, transparent); }
  .m-back { display: flex; padding: 4px; border-radius: 4px; color: var(--color-text-secondary); }
  .m-back:hover { background: var(--color-control-hover); color: var(--color-text-primary); }
  .m-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 0 12px 8px; border-bottom: 1px solid var(--color-chrome-border); }
  .m-label { color: var(--color-text-muted); font-size: var(--text-label); }
  .segmented { display: flex; gap: 1px; padding: 1px; border-radius: 4px; background: var(--color-surface-2, #171b20); }
  .segmented button { padding: 2px 8px; border-radius: 3px; color: var(--color-text-secondary); font-size: var(--text-label); }
  .segmented button[aria-checked="true"] { background: var(--color-control-hover); color: var(--color-text-primary); }
  .m-search { display: flex; align-items: center; gap: 6px; margin: 0 12px 8px; padding: 5px 8px; border-radius: 4px; background: var(--color-surface-2, #171b20); color: var(--color-text-muted); }
  .m-search input { flex: 1; min-width: 0; background: none; color: var(--color-text-primary); font-size: var(--text-body, 13px); }
  .m-list { position: relative; flex: 1; min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; list-style: none; margin: 0; padding: 4px 6px; }
  .m-pad { padding: 0 6px 8px; }
  .m-group { position: sticky; top: -4px; z-index: 1; display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; padding: 8px 6px 3px; background: var(--color-popover, #141920); color: var(--color-text-muted); font-size: var(--text-label); font-weight: 600; }
  /* Grip, name, then controls that never shrink: the name takes what is left. */
  .m-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 6px; min-height: 30px; padding: 0 4px 0 0; border-radius: 4px; }
  .m-row > :global(*:not(.m-name)) { flex: none; }
  .m-row:hover { background: var(--color-control-hover); }
  .m-row:focus-visible { outline: 1px solid var(--color-accent); outline-offset: -1px; }
  .m-row.dragging { opacity: 0.45; }
  .m-row.is-hidden .m-name { color: var(--color-text-muted); }
  .grip, .grip-space { display: flex; align-items: center; justify-content: center; width: 24px; height: 28px; flex: none; color: var(--color-text-muted); touch-action: none; }
  .grip { cursor: grab; border-radius: 3px; }
  .grip:active { cursor: grabbing; }
  .m-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-primary); }
  .m-entity { color: var(--color-text-muted); }
  .m-icon { display: flex; padding: 6px; border-radius: 4px; color: var(--color-text-muted); }
  .m-icon:hover { color: var(--color-text-primary); background: var(--color-control-hover); }
  .m-insert { position: absolute; left: 8px; right: 8px; height: 2px; border-radius: 1px; background: var(--color-accent); pointer-events: none; }
  .m-empty, .m-hint { margin: 0; padding: 8px 6px; color: var(--color-text-muted); font-size: var(--text-label); }
  .m-section { margin: 10px 6px 2px; color: var(--color-text-muted); font-size: var(--text-label); font-weight: 600; }
  .m-options { list-style: none; margin: 0; padding: 0; display: grid; gap: 1px; }
  .m-option { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 7px 8px; border-radius: 4px; text-align: left; color: var(--color-text-secondary); }
  .m-option:hover, .m-option:focus-visible { background: var(--color-control-hover); color: var(--color-text-primary); }
  .m-option-text { display: flex; flex-direction: column; flex: 1; min-width: 0; gap: 1px; }
  .m-option-name { color: var(--color-text-primary); }
  /* Descriptions wrap: nothing in the popover scrolls sideways. */
  .m-option-detail { overflow-wrap: anywhere; color: var(--color-text-muted); font-size: var(--text-label); }
  .m-verb { flex: none; color: var(--color-accent); font-size: var(--text-label); white-space: nowrap; }
  .m-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--color-chrome-border); }
  .m-foot.end { justify-content: flex-end; }
  .m-quiet { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 4px; color: var(--color-text-secondary); font-size: var(--text-label); }
  .m-quiet:hover:not(:disabled) { background: var(--color-control-hover); color: var(--color-text-primary); }
  .m-quiet:disabled { opacity: 0.45; }
</style>
