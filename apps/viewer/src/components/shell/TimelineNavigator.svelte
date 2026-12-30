<script lang="ts">
  /**
   * The timeline's one contextual navigator (#344): its own bar under the
   * expanded tracks, for whichever track has focus. It names the track and
   * the record, says where it stands ("3 of 41"), and steps Previous / Next.
   * Stepping and choosing a record select it *and* move the clock to it
   * (an exposure's acquisition epoch, an interval's or event's start), as a
   * click on its mark does (#344 owner review): one control per direction,
   * not select-only and "and seek" pairs. They never move the camera; Fit
   * changes the viewport only, and Fly to and Replay stay explicit.
   *
   * Every record kind goes through its track adapter, so an activity
   * selects through activity-control and an exposure through
   * observation-control: the navigator never has its own idea of what
   * "selected" means. A track with no domain selection keeps a cursor here.
   *
   * Collapsed, the timeline has no navigator bar: [ / ] and Shift+[ /
   * Shift+] step the focused track from the dock. Compact (a narrow
   * expanded dock) moves Fit, Fly to and Replay into a More menu.
   */
  import { Button, buttonVariants } from '$lib/components/ui/button';
  import * as Popover from '$lib/components/ui/popover';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Select from '$lib/components/ui/select/index.js';
  import { Input } from '$lib/components/ui/input';
  import { cn } from '$lib/utils.js';
  import { tick, untrack } from 'svelte';
  import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis } from 'lucide-svelte';
  import { vs, setPlaying, setScrubberWindow, etToUtcString, detachTimelineFollow } from '../../lib/viewer-state.svelte';
  import { filterNavRecords, navigatorCountText, navigatorPosition, type NavRecord } from '../../lib/timeline-navigator';
  import type { RecordAction, TimelineTrackAdapter } from '../../lib/timeline-track-adapters';
  import { timelineStep, runTimelineStep, supersedeTimelineStep } from '../../lib/timeline-navigation.svelte';

  interface Props {
    /** Tracks that have records to step through, in display order. */
    tracks: readonly TimelineTrackAdapter[];
    /** The track the navigator is on. */
    track: TimelineTrackAdapter;
    compact?: boolean;
    onTrackChange: (id: string) => void;
  }

  let { tracks, track, compact = false, onTrackChange }: Props = $props();

  // The record chooser is the shared Popover and the compact actions the
  // shared DropdownMenu (#344 Dec 29, AGENTS.md): their own positioning,
  // focus, Escape and outside-click handling.
  let chooserList = $state<HTMLUListElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let chooserOpen = $state(false);
  let moreOpen = $state(false);
  let search = $state('');

  /** Cursors for tracks the domain keeps no selection for. */
  let cursors = $state<Record<string, string>>({});

  const selectedId = $derived(track.selectedId === undefined ? cursors[track.descriptor.id] ?? null : track.selectedId);
  const position = $derived(navigatorPosition(track.records, selectedId, vs.et));
  const selected = $derived(position.index >= 0 ? track.records[position.index] : undefined);
  const reaching = $derived(timelineStep.busy && timelineStep.trackId === track.descriptor.id);
  const count = $derived(reaching ? 'Loading…' : navigatorCountText(position, track.coverage));
  const canFit = $derived(!!selected && (selected.end ?? selected.et) > selected.et);
  const hasActions = $derived(canFit || track.actions.length > 0);

  // A page at a time, so a track of thousands of records stays reachable.
  const PAGE = 200;
  let shown = $state(PAGE);
  const matches = $derived(filterNavRecords(track.records, search));
  const choices = $derived(matches.slice(0, shown));

  function run(record: NavRecord | undefined, action: 'select' | 'seek') {
    if (!record) return;
    if (track.selectedId === undefined) cursors[track.descriptor.id] = record.id;
    // Seeking stops the clock at the record; the seek itself turns Follow
    // back on (viewer-state's Follow policy).
    if (action === 'seek') setPlaying(false);
    track.run(record.id, action);
  }

  // Fly to and Replay can take a while (archive replay prepares geometry
  // first) and can fail or be cancelled. One request at a time; stepping to
  // another record or track cancels it, so a superseded replay never
  // activates late. Failure shows here, next to the action, until the next
  // action or selection.
  let pending = $state<RecordAction | null>(null);
  let actionError = $state('');
  let request: AbortController | null = null;
  function cancelAction() {
    request?.abort();
    request = null;
    pending = null;
  }
  async function act(record: NavRecord | undefined, action: 'fly' | 'replay') {
    if (!record) return;
    moreOpen = false;
    cancelAction();
    const current = request = new AbortController();
    pending = action;
    actionError = '';
    try {
      const ok = await track.run(record.id, action, { signal: current.signal });
      if (!current.signal.aborted && ok === false) {
        actionError = action === 'replay' ? `Replay is unavailable for this ${track.noun}.` : `Can't fly to this ${track.noun} in this scene.`;
      }
    } catch (e) {
      if (!current.signal.aborted) actionError = e instanceof Error ? e.message : String(e);
    } finally {
      if (request === current) { request = null; pending = null; }
    }
  }
  let lastKey = '';
  $effect(() => {
    const key = `${track.descriptor.id}|${selectedId}`;
    if (key === lastKey) return;
    lastKey = key;
    untrack(() => { cancelAction(); actionError = ''; });
  });
  $effect(() => () => request?.abort());


  /**
   * Previous / next: select the record and move the clock to it. Past the
   * loaded span of a window-limited track, ask its provider for the next
   * record (cancelled by the next step; a failure shows beside the bar).
   */
  export function step(direction: -1 | 1) {
    const record = direction < 0 ? position.previous : position.next;
    if (record) {
      supersedeTimelineStep();
      run(record, 'seek');
      return true;
    }
    if (!track.stepBeyond) return false;
    void reach(direction);
    return true;
  }
  // Through the timeline's one shared step: the dock, the keys and this bar
  // share its generation, busy state and message (timeline-navigation).
  function reach(direction: -1 | 1) {
    cancelAction();
    actionError = '';
    setPlaying(false);
    return runTimelineStep(track.descriptor.id, vs.et, signal => track.stepBeyond!(direction, selected?.et ?? vs.et, signal), {
      none: `No ${direction < 0 ? 'earlier' : 'later'} ${track.noun}.`,
      failed: e => `Couldn't load the ${direction < 0 ? 'previous' : 'next'} ${track.noun}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  function fit() {
    if (!selected) return;
    moreOpen = false;
    // Fitting is viewport navigation, like the range menu's fits: it detaches.
    detachTimelineFollow();
    const end = selected.end ?? selected.et;
    const pad = (end - selected.et) * 0.08;
    setScrubberWindow(selected.et - pad, end + pad);
  }

  $effect(() => {
    if (!chooserOpen) return;
    untrack(() => { search = ''; shown = PAGE; });
    void tick().then(() => {
      searchInput?.focus();
      chooserList?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    });
  });
  function choose(record: NavRecord) {
    run(record, 'seek');
    chooserOpen = false;
  }
  function chooserKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const buttons = [...(chooserList?.querySelectorAll<HTMLButtonElement>('.choice:not(:disabled)') ?? [])];
      const root = (chooserList?.getRootNode() ?? document) as Document | ShadowRoot;
      const index = buttons.indexOf(root.activeElement as HTMLButtonElement);
      const target = index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[target]?.focus();
    } else if (event.key === 'Enter' && event.target === searchInput) {
      const first = choices.find(r => r.enabled !== false);
      if (first) { event.preventDefault(); choose(first); }
    }
  }

  const trackName = (t: TimelineTrackAdapter) =>
    `${t.descriptor.entity && !t.descriptor.label.includes(t.descriptor.entity) ? `${t.descriptor.entity} · ` : ''}${t.descriptor.label}`;
  const time = (et: number) => etToUtcString(et).replace(' UTC', '');
  const plural = $derived(track.noun === 'activity' ? 'activities' : `${track.noun}s`);
</script>

<div class="navigator" class:compact role="toolbar" aria-label="Timeline navigator" data-tl-no-axis>
  {#if tracks.length > 1}
    <Select.Root type="single" value={track.descriptor.id} onValueChange={v => { if (v) onTrackChange(v); }}>
      <Select.Trigger size="sm" class="nav-track" aria-label="Track to navigate">
        <span class="truncate">{trackName(track)}</span>
      </Select.Trigger>
      <Select.Content align="start" class="max-w-80" data-tl-no-axis>
        {#each tracks as t (t.descriptor.id)}
          <Select.Item value={t.descriptor.id} label={trackName(t)}>{trackName(t)}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  {:else}
    <span class="nav-track-name" title={track.descriptor.label}>{track.descriptor.label}</span>
  {/if}

  <button class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label={`Previous ${track.noun}`} title={`Previous ${track.noun}: select it and move the clock to it ([)`}
    disabled={!position.previous && !track.stepBeyond} onclick={() => step(-1)}><ChevronLeft /></button>
  <Popover.Root bind:open={chooserOpen}>
    <Popover.Trigger class={cn(buttonVariants({ variant: 'outline', size: 'toolbar' }), 'nav-record')}
      aria-label={selected ? `${selected.label}, ${count}. Choose ${track.noun}` : `Choose ${track.noun}`}>
      <span class="nav-record-name">{selected ? selected.label : `No ${track.noun} selected`}</span>
      <span class="nav-count">{count}</span>
      <ChevronDown class="text-muted-foreground" />
    </Popover.Trigger>
    <Popover.Content side="top" align="start" collisionPadding={8} class="w-[min(320px,calc(100vw-16px))] gap-1.5" data-tl-no-axis
      aria-label={`Choose ${track.noun}`} onkeydowncapture={chooserKey}>
      <Input bind:ref={searchInput} type="search" aria-label={`Search ${track.descriptor.label}`} placeholder={`Search ${plural}`}
        bind:value={search} oninput={() => { shown = PAGE; }} />
      <p class="ui-meta" role="status">{matches.length === 0 ? `No ${plural} found` : `${matches.length} ${matches.length === 1 ? track.noun : plural}${matches.length > choices.length ? ` · first ${choices.length} shown` : ''}`}</p>
      <ul bind:this={chooserList} class="nav-choices">
        {#each choices as record (record.id)}
          <li><Button variant="ghost" size="sm" class="choice h-auto w-full flex-col items-start gap-px py-1.5" data-record-id={record.id} aria-pressed={record.id === selectedId} disabled={record.enabled === false} onclick={() => choose(record)}>
            <span class="choice-name">{record.label}</span><span class="choice-time">{time(record.et)} UTC</span>
          </Button></li>
        {/each}
      </ul>
      {#if matches.length > choices.length}<Button variant="secondary" size="sm" onclick={() => { shown += PAGE; }}>Show {Math.min(PAGE, matches.length - choices.length)} more</Button>{/if}
    </Popover.Content>
  </Popover.Root>
  <button class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label={`Next ${track.noun}`} title={`Next ${track.noun}: select it and move the clock to it (])`}
    disabled={!position.next && !track.stepBeyond} onclick={() => step(1)}><ChevronRight /></button>

  {#snippet actionBtns()}
    {#if canFit}<button class={cn(buttonVariants({ variant: 'ghost', size: 'toolbar' }), 'nav-btn')} onclick={fit} title="Fit the window to the selected {track.noun}">Fit</button>{/if}
    {#if track.actions.includes('fly')}
      <button class={cn(buttonVariants({ variant: 'ghost', size: 'toolbar' }), 'nav-btn')} disabled={!selected || pending === 'replay'} aria-busy={pending === 'fly'}
        onclick={() => pending === 'fly' ? cancelAction() : act(selected, 'fly')}
        title="Fly the camera to the selected {track.noun}">{pending === 'fly' ? 'Flying…' : 'Fly to'}</button>
    {/if}
    {#if track.actions.includes('replay')}
      <button class={cn(buttonVariants({ variant: 'ghost', size: 'toolbar' }), 'nav-btn')} disabled={!selected} aria-busy={pending === 'replay'}
        aria-label={pending === 'replay' ? 'Cancel replay' : undefined}
        onclick={() => pending === 'replay' ? cancelAction() : act(selected, 'replay')}
        title={pending === 'replay' ? 'Preparing the replay · click to cancel' : `Replay the selected ${track.noun}`}>{pending === 'replay' ? 'Preparing…' : 'Replay'}</button>
    {/if}
  {/snippet}
  {#if hasActions}
    {#if compact}
      <span class="nav-actions">
        <DropdownMenu.Root bind:open={moreOpen}>
          <DropdownMenu.Trigger class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label={`More ${track.noun} actions`} title="Fit, fly to and replay">
            <Ellipsis />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content side="top" align="start" data-tl-no-axis aria-label={`${track.noun} actions`}>
            {#if canFit}<DropdownMenu.Item onSelect={fit}>Fit</DropdownMenu.Item>{/if}
            {#if track.actions.includes('fly')}
              <DropdownMenu.Item disabled={!selected || pending === 'replay'} onSelect={() => pending === 'fly' ? cancelAction() : act(selected, 'fly')}>{pending === 'fly' ? 'Flying…' : 'Fly to'}</DropdownMenu.Item>
            {/if}
            {#if track.actions.includes('replay')}
              <DropdownMenu.Item disabled={!selected} onSelect={() => pending === 'replay' ? cancelAction() : act(selected, 'replay')}>{pending === 'replay' ? 'Preparing… (cancel)' : 'Replay'}</DropdownMenu.Item>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </span>
    {:else}
      <span class="nav-actions">{@render actionBtns()}</span>
    {/if}
  {/if}
  {#if actionError || timelineStep.message}<span class="nav-error" role="status">{actionError || timelineStep.message}</span>{/if}

</div>

<style>
  .navigator { display:flex; align-items:center; gap:3px; min-width:0; padding:3px 6px; border-top:1px solid var(--color-divider-structural); font-size:var(--text-label); }
  /* Layout only: the controls are the shared primitives. */
  .navigator :global(.nav-track) { flex:none; max-width:180px; }
  .nav-track-name { flex:none; max-width:180px; padding:0 4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-secondary); }
  .navigator :global(.nav-record) { flex:1 1 200px; max-width:320px; min-width:0; justify-content:flex-start; }
  .nav-record-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left; }
  .nav-count { flex:none; color:var(--color-text-muted); }
  .nav-actions { display:flex; align-items:center; gap:2px; margin-left:4px; }
  .nav-error { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-warning, #e0b062); }
  /* Collapsed on a wide dock there is room to name the track ("Cassini · Encounters"); phones keep it short. */
  .compact :global(.nav-record) { flex-basis:120px; }
  @media (max-width: 719px) {
    .compact :global(.nav-track) { max-width:110px; }
    .navigator { flex-wrap:wrap; }
    .nav-actions { margin-left:0; }
  }
  .nav-choices { list-style:none; padding:0; margin:0; max-height:min(260px, 45vh); overflow-y:auto; overscroll-behavior:contain; }
  .choice-name, .choice-time { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .choice-time { color:var(--color-text-muted); font-family:var(--font-mono); font-variant-numeric:tabular-nums; }
</style>
