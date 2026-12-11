<script lang="ts">
  import { adjacentActivity, activityWindow, type MissionActivity } from '@cosmolabe/core';
  import { activityChoiceTimes, activityDuration, clusterPx, activityEvent, activityLayout, activityMarkLabel, laneColor, visibleActivityMarks } from '../../lib/mission-activities';
  import { selectActivity, seekActivity } from '../../lib/activity-control';
  import { previewEvent, isSelectedEvent } from '../../lib/event-finder.svelte';
  import { timeline, eventKey, setTimelineHover } from '../../lib/timeline.svelte';
  import { vs, setPlaying, setScrubberWindow, etToUtcString, MIN_WINDOW_SECONDS } from '../../lib/viewer-state.svelte';
  import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Maximize2 } from 'lucide-svelte';
  import { tick } from 'svelte';

  let { items, label, grouped = false, expanded, wide, axis }: {
    items: MissionActivity[]; label: string; grouped?: boolean; expanded: boolean; wide: boolean;
    axis: { left: number; width: number; railEnd: number };
  } = $props();
  const pickerId = $props.id();
  let picker = $state<HTMLDivElement>(undefined!);
  let trigger = $state<HTMLButtonElement>(undefined!);
  let searchInput = $state<HTMLInputElement>(undefined!);
  let pickerOpen = $state(false);
  let pickerLeft = $state(0);
  let pickerBottom = $state(0);
  const kinds: Record<string, string> = {flight:'Flights', drive:'Drives', hop:'Hops', descent:'Descents', landing:'Landings', phase:'Phases', other:'Activities'};
  // A host-named group is its own heading; kinds get their plural.
  const heading = $derived(!expanded ? 'Activities' : grouped ? label : kinds[label]);
  const color = $derived(laneColor(items, label));
  const vehicleLabel = $derived(expanded ? items[0]?.vehicle : 'Activities');
  let search = $state('');
  let groupIds = $state<Set<string> | null>(null);
  const selected = $derived(items.find(a => isSelectedEvent(activityEvent(a))));
  const navigable = $derived(items.filter(a => a.enabled !== false));
  const selectedIndex = $derived(selected ? navigable.indexOf(selected) : -1);
  const previous = $derived(selectedIndex >= 0 ? navigable[selectedIndex - 1] : adjacentActivity(navigable, vs.et, -1));
  const next = $derived(selectedIndex >= 0 ? navigable[selectedIndex + 1] : adjacentActivity(navigable, vs.et, 1));
  const matches = $derived(items.filter(a => (!groupIds || groupIds.has(a.id)) && `${a.vehicle} ${a.name}`.toLowerCase().includes(search.toLowerCase())));
  // A page at a time, so a group of hundreds of same-named commands stays reachable.
  const PAGE = 200;
  let shown = $state(PAGE);
  const choices = $derived(matches.slice(0, shown));
  const choiceTimes = $derived(activityChoiceTimes(choices));
  async function togglePicker(event: Event) {
    pickerOpen = (event as ToggleEvent).newState === 'open';
    if (pickerOpen) {
      await tick(); searchInput.focus();
      picker.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({block:'nearest'});
    }
  }
  function openPicker(members?: MissionActivity[]) {
    clearPreview();
    groupIds = members ? new Set(members.map(a => a.id)) : null;
    const rect = trigger.getBoundingClientRect();
    pickerLeft = Math.max(8, Math.min(rect.left, innerWidth - Math.min(320, innerWidth - 16) - 8));
    pickerBottom = innerHeight - rect.top + 6;
    search = '';
    shown = PAGE;
    picker.togglePopover();
  }
  function choose(item: MissionActivity) {
    seek(item); picker.hidePopover(); trigger.focus();
  }
  function pickerKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const buttons = [...picker.querySelectorAll<HTMLButtonElement>('.picker-result:not(:disabled)')];
      const index = buttons.indexOf((picker.getRootNode() as Document | ShadowRoot).activeElement as HTMLButtonElement);
      const target = index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[target]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      picker.hidePopover(); trigger.focus();
    } else if (event.key === 'Enter' && event.target === searchInput) {
      const first = choices.find(a => a.enabled !== false);
      if (first) { event.preventDefault(); choose(first); }
    }
  }
  const layout = $derived(activityLayout(items));
  let axisWidth = $state(0);
  const marks = $derived(visibleActivityMarks(layout, vs.scrubMin, vs.scrubMax, 200, axisWidth || 1000, MIN_WINDOW_SECONDS));
  /** A group's tooltip: its members, a screenful at most. */
  function groupTitle(members: MissionActivity[]) {
    const names = members.slice(0, 12).map(a => `${a.name}${a.outcome?.status === 'failed' ? ' (failed)' : ''}`);
    return `${members.length} activities:\n${names.join('\n')}${members.length > 12 ? `\n… and ${members.length - 12} more` : ''}`;
  }
  const rows = $derived(Math.max(1, ...marks.map(m => m.row + 1)));
  function clearPreview() { setTimelineHover(null); previewEvent(null); }
  function seek(item: MissionActivity | undefined, window = true) {
    if (!item) return;
    clearPreview();
    setPlaying(false);
    selectActivity(item.id);
    seekActivity(item.id);
    if (window) setScrubberWindow(...activityWindow(item));
  }
  const fraction = (et: number) => (et - vs.scrubMin) / (vs.scrubMax - vs.scrubMin) * 100;
  function description(a: MissionActivity) {
    const duration = activityDuration(a);
    const date = `${etToUtcString(a.start)}${duration ? ` · ${duration}` : ''}`;
    const failed = a.outcome?.status === 'failed' ? `\nFailed${a.outcome.reason ? `: ${a.outcome.reason}` : ''}` : '';
    return `${!expanded ? `${a.vehicle} · ` : ''}${a.name} · ${date}${failed}`;
  }
</script>

{#if items.length}
  <div class="activity-lane" class:wide={expanded && wide}
    style={expanded && wide ? `grid-template-columns: ${axis.left}px ${axis.width}px minmax(0, 1fr)` : ''}
    onpointerdowncapture={event => { if (event.pointerType === 'touch') clearPreview(); }}
    data-tl-row={expanded ? `lane:activity:${items[0].vehicle}:${label}` : undefined}>
  <div class="activity-navigation" class:narrow={expanded && wide && axis.left < 300} role="group" aria-label={`${items[0].vehicle} ${label} navigation`} data-tl-no-axis>
    <span class="vehicle" title={!expanded ? 'Activities' : `${vehicleLabel} · ${heading}`}>{vehicleLabel}{!expanded ? '' : ` · ${heading}`}</span>
    <button class="tl-icon-btn" aria-label={`Previous ${label}`} disabled={!previous} onclick={() => seek(previous)}><ChevronLeft size={14} /></button>
    <button bind:this={trigger} class="picker-trigger" aria-label={`Choose ${label}`} aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerId} onclick={() => openPicker()}>
      <span>{selected ? `${!expanded ? `${selected.vehicle} · ` : ''}${selected.name}` : `Choose ${label}`}</span><ChevronDown size={12}/>
    </button>
    <div data-tl-no-axis bind:this={picker} id={pickerId} popover="auto" class="activity-picker" role="dialog" aria-label={`Choose ${label}`} style={`left:${pickerLeft}px; bottom:${pickerBottom}px`} ontoggle={togglePicker} onkeydowncapture={pickerKey} tabindex="-1">
      <input bind:this={searchInput} type="search" aria-label={`Search ${items[0].vehicle} ${label}`} placeholder="Search activities" bind:value={search} oninput={() => { shown = PAGE; }}/>
      <p class="result-count" role="status">{matches.length === 0 ? 'No activities found' : `${matches.length} ${matches.length === 1 ? 'activity' : 'activities'}${matches.length > choices.length ? ` · first ${choices.length} shown` : ''}`}</p>
      <ul>
        {#each choices as item (item.id)}
          <li><button class="picker-result" class:failed={item.outcome?.status === 'failed'} aria-pressed={item.id === selected?.id} disabled={item.enabled === false} data-activity-id={item.id} onclick={() => choose(item)}><span>{#if item.outcome?.status === 'failed'}<CircleAlert size={11} aria-hidden="true"/>{/if}{!expanded ? `${item.vehicle} · ` : ''}{item.name}</span><small>{item.outcome?.status === 'failed' ? 'Failed · ' : ''}{choiceTimes.get(item.id)} UTC{activityDuration(item) ? ` · ${activityDuration(item)}` : ''}</small></button></li>
        {/each}
      </ul>
      {#if matches.length > choices.length}<button class="show-more" onclick={() => { shown += PAGE; }}>Show {Math.min(PAGE, matches.length - choices.length)} more</button>{/if}
    </div>
    <button class="tl-icon-btn" aria-label={`Next ${label}`} disabled={!next} onclick={() => seek(next)}><ChevronRight size={14} /></button>
    {#if selected}<button class="tl-icon-btn" onclick={() => setScrubberWindow(...activityWindow(selected!))} aria-label={`Fit activity ${selected.name}`} title="Fit activity"><Maximize2 size={13}/></button>{/if}
  </div>
  {#if expanded}
      <div class="activity-axis" bind:clientWidth={axisWidth} style={`height: ${rows * 21 + 4}px`} data-tl-plot role="group" aria-label={`${items[0].vehicle} ${label} intervals`}>
        {#each marks as mark (mark.item.id)}
          {@const { item, row, count, windowStart, windowEnd, members, zoom, labelRoom, labelLeft, point, failed, left, width } = mark}
          <button class="activity-mark" class:point={point && count === 1} class:cluster={point && count > 1} class:failed={failed} class:active={vs.et >= (count > 1 ? windowStart : item.start) && vs.et <= (count > 1 ? windowEnd : item.end)}
            class:selected={members.some(a => a.id === selected?.id)} class:bounded={item.provenance.timing === 'bounded'}
            class:previewed={timeline.previewEventId === eventKey(activityEvent(item))}
            disabled={count === 1 && item.enabled === false} data-tl-event-mark data-ev-kind="mission-activity"
            style={`--ev: ${color}; top: ${row * 21 + 3}px; left: ${left}px; width: ${width}px`}
            aria-label={activityMarkLabel(mark)} title={count > 1 ? zoom ? `Zoom into ${count} activities` : groupTitle(members) : description(item)}
            onclick={() => count > 1 ? (zoom ? setScrubberWindow(windowStart, windowEnd) : openPicker(members)) : seek(item, false)} onfocus={() => { if (matchMedia('(hover: hover)').matches) previewEvent(count > 1 ? null : activityEvent(item)); }} onblur={() => previewEvent(null)}
          >{#if count > 1}{#if width >= clusterPx(count)}<span class="count">{zoom && width >= clusterPx(count) + 60 ? `${count} activities` : count}</span>{/if}{:else if !point && !labelRoom}{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span>{/if}</button>
          {#if labelRoom}<span class="beside" class:failed={item.outcome?.status === 'failed'} style={`top: ${row * 21 + 3}px; left: ${labelLeft}px; max-width: ${labelRoom}px`} aria-hidden="true">{#if item.outcome?.status === 'failed'}<CircleAlert size={10}/>{/if}<span>{item.name}</span></span>{/if}
        {/each}
        {#if vs.et >= vs.scrubMin && vs.et <= vs.scrubMax}<span class="activity-playhead" style={`left: ${fraction(vs.et)}%`}></span>{/if}
      </div>
  {/if}
  </div>
{/if}

<style>
  .activity-navigation { display:flex; align-items:center; gap:4px; padding:3px 8px; min-width:0; font-size:11px; }
  .vehicle { max-width:130px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .picker-trigger { width:180px; max-width:42cqw; min-width:0; display:flex; align-items:center; justify-content:space-between; gap:6px; background:var(--color-surface-2, #171b20); border-radius:4px; padding:4px 6px; }
  .picker-trigger span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .activity-picker { position:fixed; top:auto; right:auto; margin:0; width:min(320px, calc(100vw - 16px)); max-height:min(340px, 55vh); overflow:hidden; padding:8px; border:1px solid var(--color-chrome-border); border-radius:6px; background:var(--color-surface-1); color:var(--color-text-primary); box-shadow:0 4px 18px #0008; font-size:12px; }
  .activity-picker input { width:100%; padding:6px; background:var(--color-surface-2, #171b20); color:inherit; border-radius:4px; }
  .result-count { margin:6px 0; color:var(--color-text-secondary); font-size:11px; }
  .activity-picker ul { list-style:none; padding:0; margin:0; max-height:calc(min(340px, 55vh) - 84px); overflow-y:auto; overscroll-behavior:contain; }
  .picker-result { display:flex; flex-direction:column; gap:1px; width:100%; padding:6px; text-align:left; border-radius:3px; }
  .picker-result span, .picker-result small { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .picker-result small { color:var(--color-text-secondary); font-variant-numeric:tabular-nums; }
  .picker-result.failed span, .picker-result.failed small { color:var(--color-error); }
  .picker-result span :global(svg) { vertical-align:-1px; margin-right:4px; }
  .show-more { width:100%; margin-top:4px; padding:5px; border-radius:3px; color:var(--color-text-secondary); background:var(--color-surface-2, #171b20); }
  .show-more:hover, .show-more:focus-visible { background:var(--color-control-hover); color:var(--color-text-primary); }
  .picker-result:hover, .picker-result:focus-visible { background:var(--color-control-hover); }
  .picker-result[aria-pressed="true"] { background:var(--color-control-hover); box-shadow:inset 2px 0 var(--ev); }
  .activity-lane { padding:2px 0; font-size:11px; }
  .activity-lane.wide { display:grid; align-items:center; }
  .wide .activity-navigation { padding:2px 6px; gap:3px; }
  .wide .picker-trigger { flex:1; width:120px; max-width:120px; }
  .wide .activity-navigation :global(.tl-icon-btn) { flex-shrink:0; }
  .activity-navigation.narrow { flex-wrap:wrap; }
  .narrow .vehicle { flex-basis:100%; max-width:none; }
  .narrow .picker-trigger { flex:none; }
  .activity-axis { position:relative; background:rgb(255 255 255 / 3%); overflow:hidden; }
  .activity-mark { position:absolute; height:17px; background:var(--ev); opacity:.72; border-radius:2px; overflow:hidden; font-size:10px; white-space:nowrap; text-align:center; }
  .activity-mark.bounded { background:color-mix(in srgb, var(--ev) 12%, transparent); box-shadow:inset 0 -2px color-mix(in srgb, var(--ev) 55%, transparent); color:var(--color-text-secondary); }
  .activity-mark.active:not(.bounded) { opacity:1; color:#111; }
  .activity-mark.selected, .activity-mark.previewed, .activity-mark:hover { outline:1px solid white; outline-offset:-1px; }
  .activity-mark:not(.point) { display:flex; align-items:center; justify-content:center; }
  .activity-mark span { padding:0 4px; min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .activity-mark :global(svg) { flex:none; margin-left:3px; }
  .beside :global(svg) { flex:none; }
  .activity-mark.failed { background:color-mix(in srgb, var(--color-error) 40%, var(--color-surface-3)); opacity:1; color:var(--color-text-primary); }
  .activity-mark.failed.active { color:var(--color-text-primary); }
  .activity-mark.point { background:none; opacity:1; border-radius:0; }
  .activity-mark.point::before { content:''; position:absolute; left:calc(50% - 3.5px); top:calc(50% - 3.5px); width:7px; height:7px; transform:rotate(45deg); background:var(--ev); }
  /* A failed instant is a warning triangle, not only a differently colored diamond. */
  .activity-mark.point.failed::before { left:calc(50% - 4.5px); top:calc(50% - 4px); width:9px; height:8px; transform:none; clip-path:polygon(50% 0, 100% 100%, 0 100%); background:var(--color-error); }
  .activity-mark.cluster { opacity:1; border-radius:8px; background:color-mix(in srgb, var(--ev) 80%, #000); color:#111; font-weight:600; }
  .activity-mark.cluster .count { padding:0; }
  .activity-mark.cluster.failed { background:color-mix(in srgb, var(--color-error) 60%, var(--color-surface-0)); color:var(--color-text-primary); }
  /* Flex keeps an icon and its text on one line: the host's reset makes svg a block. */
  .beside { position:absolute; height:17px; display:flex; align-items:center; gap:3px; font-size:10px; white-space:nowrap; color:var(--color-text-secondary); pointer-events:none; }
  .beside span { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .beside.failed { color:var(--color-error); }
  .activity-playhead { position:absolute; width:1px; height:100%; background:white; pointer-events:none; }
  @media (max-width:480px) { .vehicle { max-width:125px; } .activity-navigation { padding:3px 4px; } }
</style>
