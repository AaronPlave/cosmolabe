<script lang="ts">
  /**
   * The rail opened out: every tool by name, in the groups the flyouts use (#341).
   *
   * The same rail with its words showing, and never the default. Each row is as tall
   * as the button it stands for and keeps its icon where it was: what acts at once
   * comes first, then the categories, each of which now unfolds in place, then the
   * pins. Pins stay at the end and outside the part that scrolls, so they are always
   * in reach and adding one moves nothing above it. A pinned tool is in its group too.
   */
  import { ChevronDown, ChevronRight, ChevronsLeft, FolderOpen, PanelsTopLeft, Search } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { mergeProps } from 'bits-ui';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { workspace } from '../../lib/workspace.svelte';
  import {
    CATEGORIES, entriesIn, isFaulted, openEntries, pinnedEntries, pinsAreDefault, rail, resetPins, setRailExpanded, stateOf, toggleGroup,
  } from '../../lib/tool-registry.svelte';
  import Tip from './Tip.svelte';
  import ToolMark from './ToolMark.svelte';
  import ToolRow from './ToolRow.svelte';

  let { onOpenSearch, onOpenTools }: { onOpenSearch: () => void; onOpenTools: () => void } = $props();

  const uid = $props.id();
  const openCount = $derived(openEntries().length);
  const groups = $derived(CATEGORIES.filter((c) => entriesIn(c.id).length > 0));
  const pins = $derived(pinnedEntries());
  /** Nothing to pin where the host has no tools. */
  const pinnable = $derived(groups.length > 0);

  let pinned = $state<HTMLElement | null>(null);
  /** The button goes once there is nothing to reset, so the keyboard moves to what it brought back. */
  function reset() {
    resetPins();
    void tick().then(() => (pinned?.querySelector<HTMLElement>('[data-tool-row]') ?? pinned)?.focus());
  }
</script>

<button class="line" data-rail-item="expand" aria-label="Collapse the tool rail" onclick={() => setRailExpanded(false)}>
  <ChevronsLeft size={16} aria-hidden="true" /><span class="name">Collapse</span>
</button>
<div class="list" data-tool-list class:touch={shell.coarsePointer}>
  {#if workspace.ui.catalogBrowser}
    <Tip name={vs.catalogName ? `Current: ${vs.catalogName}` : 'Choose what to look at'} offset={14}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: () => { shell.catalogBrowserOpen = true; } })} class="line" aria-haspopup="dialog" aria-expanded={shell.catalogBrowserOpen} aria-label="Open catalog">
          <FolderOpen size={16} aria-hidden="true" /><span class="name">Open catalog</span><kbd>{shortcutFor('catalog:open')}</kbd><span class="slot"></span>
        </button>
      {/snippet}
    </Tip>
  {/if}
  <button class="line" aria-label="Search commands" onclick={onOpenSearch}>
    <Search size={16} aria-hidden="true" /><span class="name">Search</span><kbd>{shortcutFor('search:open')}</kbd><span class="slot"></span>
  </button>
  {#each entriesIn('direct') as e (e.id)}<ToolRow entry={e} dense />{/each}
  {#if workspace.ui.analysisPanels}
    <button class="line" data-launcher="open" aria-label="Open tools" aria-describedby="{uid}-open" aria-haspopup="dialog" aria-expanded={shell.launcher === 'open'} onclick={onOpenTools}>
      <PanelsTopLeft size={16} aria-hidden="true" /><span class="name">Open tools</span><span class="count slot" id="{uid}-open">{openCount || 'None'}</span>
    </button>
  {/if}

  <div class="rule"></div>
  {#each groups as c (c.id)}
    {@const folded = rail.folded.includes(c.id)}
    {@const entries = entriesIn(c.id)}
    {@const Icon = c.icon}
    <button class="line heading" data-rail-item={c.id} aria-expanded={!folded} aria-controls="{uid}-{c.id}" aria-label={c.label} onclick={() => toggleGroup(c.id)}>
      <Icon size={16} aria-hidden="true" />
      <span class="name">{c.label}</span>
      {#if folded}
        {@const states = entries.map(stateOf).filter((s) => s !== 'closed')}
        {#if entries.some(isFaulted)}<span class="fault">Fault</span>{/if}
        {#if states.length}<ToolMark state={states.includes('showing') ? 'showing' : 'minimized'} />{/if}
      {/if}
      <span class="slot">{#if folded}<ChevronRight size={13} aria-hidden="true" />{:else}<ChevronDown size={13} aria-hidden="true" />{/if}</span>
    </button>
    <div class="group" id="{uid}-{c.id}" role="group" aria-label="{c.label} tools" hidden={folded}>
      {#each entries as e (e.id)}<ToolRow entry={e} dense />{/each}
    </div>
  {/each}
</div>

{#if pinnable}
  <div bind:this={pinned} class="pins" class:touch={shell.coarsePointer} role="group" aria-label="Pinned tools" tabindex="-1" data-pins>
    <div class="caption">
      <span>Pinned</span>
      {#if !pinsAreDefault()}<button class="reset" aria-label="Reset pinned tools" onclick={reset}>Reset</button>{/if}
    </div>
    {#each pins as e (e.id)}<ToolRow entry={e} dense />{:else}
      <p>{rail.pins.length ? 'None of them are in this catalog.' : 'Pin a tool from its row to keep it here.'}</p>
    {/each}
  </div>
{/if}

<style>
  /* As wide as the rail, icons where the compact rail has them, and a slot at the end
     for a pin, a count or a chevron. `ToolRow` reads the same measures. */
  .line, .list, .pins {
    --row-start: 17px;
    --row-inset: 6px;
    --row-inset-end: 2px;
    --slot: 30px;
  }
  .list, .pins { display: flex; flex-direction: column; overflow-y: auto; scrollbar-gutter: stable; font-family: var(--font-sans); color: var(--color-text-primary); }
  .list { min-height: calc(3 * var(--tool-row)); padding-bottom: 6px; }
  .touch { --slot: 46px; }
  .group { --row-start: 33px; display: flex; flex-direction: column; flex-shrink: 0; }
  .group[hidden] { display: none; }
  .line {
    position: relative;
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 9px;
    width: 100%;
    height: var(--tool-row);
    padding: 0 0 0 var(--row-start);
    border: none;
    background: none;
    color: var(--color-text-primary);
    font-family: var(--font-sans);
    font-size: 13px;
    font-weight: 400;
    text-align: left;
    cursor: pointer;
    isolation: isolate;
  }
  .line::before { content: ''; position: absolute; inset: 1px var(--row-inset-end) 1px var(--row-inset); z-index: -1; border-radius: 6px; }
  .line:hover::before, .line[aria-expanded='true']:not(.heading)::before { background: var(--color-control-hover); }
  .line:focus-visible { box-shadow: none; }
  .line:focus-visible::before { box-shadow: 0 0 0 1px var(--color-primary-accent); }
  .line :global(svg) { flex-shrink: 0; stroke-width: 1.75; color: var(--color-text-secondary); }
  .line:hover :global(svg) { color: var(--color-text-primary); }
  .heading { font-size: 12.5px; color: var(--color-text-secondary); }
  .heading:hover { color: var(--color-text-primary); }
  .name { flex: 1 1 0; min-width: 0; white-space: nowrap; }
  /* As far from the name as a tool's shortcut is from its pin. */
  .slot { display: flex; flex-shrink: 0; align-items: center; justify-content: center; width: var(--slot); margin-left: -3px; }
  .count { box-sizing: border-box; min-width: var(--slot); width: auto; padding-right: 8px; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--color-text-secondary); }
  .rule { flex-shrink: 0; height: 1px; margin: 6px 9px; background: var(--color-border-active); }
  .fault { padding: 0 5px; border-radius: 3px; background: var(--color-error); color: var(--color-control); font-size: 10px; line-height: 15px; }
  kbd { flex-shrink: 0; font-family: var(--font-mono); font-size: 10.5px; color: var(--color-text-secondary); }
  .touch kbd { display: none; }

  /* Never so many that the list above has no room. */
  .pins { flex-shrink: 0; max-height: calc(0.4 * var(--rail-room)); padding-bottom: 4px; border-top: 1px solid var(--color-border-active); outline: none; }
  .caption { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; height: 28px; padding: 0 2px 0 var(--row-start); font-size: 12px; color: var(--color-text-secondary); }
  .touch .caption { height: 44px; }
  .reset { align-self: stretch; padding: 0 9px; border: none; border-radius: 5px; background: none; color: inherit; font-size: 11.5px; cursor: pointer; }
  .reset:hover { color: var(--color-text-primary); text-decoration: underline; }
  p { margin: 0; padding: 2px 10px 8px var(--row-start); font-size: 12px; line-height: 16px; color: var(--color-text-secondary); }
</style>
