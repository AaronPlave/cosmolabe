<script lang="ts">
  /**
   * The timeline's one contextual navigator (#344): its own bar under the
   * tracks, for whichever track has focus. It names the track and the record,
   * says where it stands ("3 of 41"), and steps Previous / Next — which
   * select only, so stepping through records never moves the clock or the
   * camera. Moving is explicit: Seek, Fit, Fly to and Replay act on the
   * selected record, and Previous & seek / Next & seek (Shift+[ / Shift+])
   * do both in one step.
   *
   * Every record kind goes through its track adapter, so an activity
   * selects through activity-control and an exposure through
   * observation-control: the navigator never has its own idea of what
   * "selected" means. A track with no domain selection (a plain plugin
   * interval) keeps a cursor here instead.
   */
  import { tick } from 'svelte';
  import { ChevronDown, ChevronLeft, ChevronRight, SkipBack, SkipForward } from 'lucide-svelte';
  import { vs, setPlaying, setScrubberWindow, etToUtcString, followTimelinePlayhead } from '../../lib/viewer-state.svelte';
  import { filterNavRecords, navigatorCountText, navigatorPosition, type NavRecord } from '../../lib/timeline-navigator';
  import type { RecordAction, TimelineTrackAdapter } from '../../lib/timeline-track-adapters';

  interface Props {
    /** Tracks that have records to step through, in display order. */
    tracks: readonly TimelineTrackAdapter[];
    /** The track the navigator is on. */
    track: TimelineTrackAdapter;
    compact?: boolean;
    onTrackChange: (id: string) => void;
  }

  let { tracks, track, compact = false, onTrackChange }: Props = $props();

  const chooserId = $props.id();
  let chooser = $state<HTMLDivElement>(undefined!);
  let trigger = $state<HTMLButtonElement>(undefined!);
  let searchInput = $state<HTMLInputElement>(undefined!);
  let chooserOpen = $state(false);
  let chooserLeft = $state(0);
  let chooserBottom = $state(0);
  let search = $state('');

  /** Cursors for tracks the domain keeps no selection for. */
  let cursors = $state<Record<string, string>>({});

  const selectedId = $derived(track.selectedId === undefined ? cursors[track.descriptor.id] ?? null : track.selectedId);
  const position = $derived(navigatorPosition(track.records, selectedId, vs.et));
  const selected = $derived(position.index >= 0 ? track.records[position.index] : undefined);
  const count = $derived(navigatorCountText(position));
  const canFit = $derived(!!selected && (selected.end ?? selected.et) > selected.et);

  // A page at a time, so a track of thousands of records stays reachable.
  const PAGE = 200;
  let shown = $state(PAGE);
  const matches = $derived(filterNavRecords(track.records, search));
  const choices = $derived(matches.slice(0, shown));

  function run(record: NavRecord | undefined, action: RecordAction) {
    if (!record) return;
    if (track.selectedId === undefined) cursors[track.descriptor.id] = record.id;
    if (action === 'seek') {
      // Seeking is deliberate navigation: the clock stops at the record and
      // the window follows the playhead again.
      setPlaying(false);
      followTimelinePlayhead();
    }
    void track.run(record.id, action);
  }

  /** Previous / next: select only. With `seek`, select and seek. */
  export function step(direction: -1 | 1, seek = false) {
    const record = direction < 0 ? position.previous : position.next;
    if (!record) return false;
    run(record, 'select');
    if (seek) run(record, 'seek');
    return true;
  }

  function fit() {
    if (!selected) return;
    const end = selected.end ?? selected.et;
    const pad = (end - selected.et) * 0.08;
    setScrubberWindow(selected.et - pad, end + pad);
  }

  async function toggleChooser(event: Event) {
    chooserOpen = (event as ToggleEvent).newState === 'open';
    if (chooserOpen) {
      await tick();
      searchInput.focus();
      chooser.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }
  function openChooser() {
    const rect = trigger.getBoundingClientRect();
    chooserLeft = Math.max(8, Math.min(rect.left, innerWidth - Math.min(320, innerWidth - 16) - 8));
    chooserBottom = innerHeight - rect.top + 6;
    search = '';
    shown = PAGE;
    chooser.togglePopover();
  }
  function choose(record: NavRecord) {
    run(record, 'select');
    chooser.hidePopover();
    trigger.focus();
  }
  function chooserKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const buttons = [...chooser.querySelectorAll<HTMLButtonElement>('.choice:not(:disabled)')];
      const index = buttons.indexOf((chooser.getRootNode() as Document | ShadowRoot).activeElement as HTMLButtonElement);
      const target = index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[target]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      chooser.hidePopover();
      trigger.focus();
    } else if (event.key === 'Enter' && event.target === searchInput) {
      const first = choices.find(r => r.enabled !== false);
      if (first) { event.preventDefault(); choose(first); }
    }
  }

  const time = (et: number) => etToUtcString(et).replace(' UTC', '');
  const plural = $derived(track.noun === 'activity' ? 'activities' : `${track.noun}s`);
</script>

<div class="navigator" class:compact role="toolbar" aria-label="Timeline navigator" data-tl-no-axis>
  {#if tracks.length > 1}
    <select class="nav-track" aria-label="Track to navigate" value={track.descriptor.id}
      onchange={e => onTrackChange((e.currentTarget as HTMLSelectElement).value)}>
      {#each tracks as t (t.descriptor.id)}
        <option value={t.descriptor.id}>{t.descriptor.entity && !t.descriptor.label.includes(t.descriptor.entity) ? `${t.descriptor.entity} · ` : ''}{t.descriptor.label}</option>
      {/each}
    </select>
  {:else}
    <span class="nav-track-name" title={track.descriptor.label}>{track.descriptor.label}</span>
  {/if}

  <button class="tl-icon-btn" aria-label={`Previous ${track.noun}`} title={`Previous ${track.noun} ([)`}
    disabled={!position.previous} onclick={() => step(-1)}><ChevronLeft size={14} /></button>
  <button bind:this={trigger} class="nav-record" aria-haspopup="dialog" aria-expanded={chooserOpen} aria-controls={chooserId}
    aria-label={selected ? `${selected.label}, ${count}. Choose ${track.noun}` : `Choose ${track.noun}`} onclick={openChooser}>
    <span class="nav-record-name">{selected ? selected.label : `No ${track.noun} selected`}</span>
    <span class="nav-count">{count}</span>
    <ChevronDown size={12} />
  </button>
  <button class="tl-icon-btn" aria-label={`Next ${track.noun}`} title={`Next ${track.noun} (])`}
    disabled={!position.next} onclick={() => step(1)}><ChevronRight size={14} /></button>

  <span class="nav-actions">
    <button class="nav-btn" disabled={!selected} onclick={() => run(selected, 'seek')}
      title={selected ? `Move the clock to ${time(selected.et)}` : `Select ${track.noun === 'interval' ? 'an' : 'a'} ${track.noun} to seek`}>Seek</button>
    {#if canFit}<button class="nav-btn" onclick={fit} title="Fit the window to the selected {track.noun}">Fit</button>{/if}
    {#if track.actions.includes('fly')}
      <button class="nav-btn" disabled={!selected} onclick={() => run(selected, 'fly')} title="Fly the camera to the selected {track.noun}">Fly to</button>
    {/if}
    {#if track.actions.includes('replay')}
      <button class="nav-btn" disabled={!selected} onclick={() => run(selected, 'replay')} title="Replay the selected {track.noun}">Replay</button>
    {/if}
    <button class="tl-icon-btn" aria-label={`Previous ${track.noun} and seek`} title="Previous & seek (Shift+[)"
      disabled={!position.previous} onclick={() => step(-1, true)}><SkipBack size={13} /></button>
    <button class="tl-icon-btn" aria-label={`Next ${track.noun} and seek`} title="Next & seek (Shift+])"
      disabled={!position.next} onclick={() => step(1, true)}><SkipForward size={13} /></button>
  </span>

  <div bind:this={chooser} id={chooserId} popover="auto" class="nav-chooser" role="dialog" aria-label={`Choose ${track.noun}`}
    style={`left:${chooserLeft}px; bottom:${chooserBottom}px`} ontoggle={toggleChooser} onkeydowncapture={chooserKey} tabindex="-1" data-tl-no-axis>
    <input bind:this={searchInput} type="search" aria-label={`Search ${track.descriptor.label}`} placeholder={`Search ${plural}`}
      bind:value={search} oninput={() => { shown = PAGE; }} />
    <p class="result-count" role="status">{matches.length === 0 ? `No ${plural} found` : `${matches.length} ${matches.length === 1 ? track.noun : plural}${matches.length > choices.length ? ` · first ${choices.length} shown` : ''}`}</p>
    <ul>
      {#each choices as record (record.id)}
        <li><button class="choice" aria-pressed={record.id === selectedId} disabled={record.enabled === false} onclick={() => choose(record)}>
          <span>{record.label}</span><small>{time(record.et)} UTC</small>
        </button></li>
      {/each}
    </ul>
    {#if matches.length > choices.length}<button class="show-more" onclick={() => { shown += PAGE; }}>Show {Math.min(PAGE, matches.length - choices.length)} more</button>{/if}
  </div>
</div>

<style>
  .navigator { display:flex; align-items:center; gap:3px; min-width:0; padding:3px 6px; border-top:1px solid rgba(255,255,255,.08); font-size:11px; }
  .nav-track, .nav-track-name { flex:none; max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-secondary); }
  .nav-track { padding:3px 4px; border-radius:4px; background:var(--color-surface-2, #171b20); color:var(--color-text-primary); font-size:11px; }
  .nav-track-name { padding:0 4px; }
  .nav-record { display:flex; flex:1 1 200px; max-width:320px; min-width:0; align-items:center; gap:6px; padding:3px 6px; border-radius:4px; background:var(--color-surface-2, #171b20); text-align:left; }
  .nav-record-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .nav-count { flex:none; color:var(--color-text-muted); font-variant-numeric:tabular-nums; }
  .nav-actions { display:flex; align-items:center; gap:2px; margin-left:4px; }
  .nav-btn { padding:2px 6px; border-radius:3px; color:var(--color-text-secondary); white-space:nowrap; }
  .nav-btn:hover:not(:disabled) { background:var(--color-control-hover); color:var(--color-text-primary); }
  .nav-btn:disabled { opacity:.45; cursor:default; }
  .compact .nav-track { max-width:110px; }
  .compact .nav-record { flex-basis:120px; }
  @media (max-width: 719px) {
    .navigator { flex-wrap:wrap; }
    .nav-actions { margin-left:0; }
  }
  .nav-chooser { position:fixed; top:auto; right:auto; margin:0; width:min(320px, calc(100vw - 16px)); max-height:min(340px, 55vh); overflow:hidden; padding:8px; border:1px solid var(--color-chrome-border); border-radius:6px; background:var(--color-surface-1); color:var(--color-text-primary); box-shadow:0 4px 18px #0008; font-size:12px; }
  .nav-chooser input { width:100%; padding:6px; background:var(--color-surface-2, #171b20); color:inherit; border-radius:4px; }
  .result-count { margin:6px 0; color:var(--color-text-secondary); font-size:11px; }
  .nav-chooser ul { list-style:none; padding:0; margin:0; max-height:calc(min(340px, 55vh) - 84px); overflow-y:auto; overscroll-behavior:contain; }
  .choice { display:flex; flex-direction:column; gap:1px; width:100%; padding:6px; text-align:left; border-radius:3px; }
  .choice span, .choice small { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .choice small { color:var(--color-text-secondary); font-variant-numeric:tabular-nums; }
  .choice:hover, .choice:focus-visible, .choice[aria-pressed="true"] { background:var(--color-control-hover); }
  .choice[aria-pressed="true"] { box-shadow:inset 2px 0 var(--color-accent); }
  .show-more { width:100%; margin-top:4px; padding:5px; border-radius:3px; color:var(--color-text-secondary); background:var(--color-surface-2, #171b20); }
  .show-more:hover, .show-more:focus-visible { background:var(--color-control-hover); color:var(--color-text-primary); }
</style>
