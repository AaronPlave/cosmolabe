<script lang="ts">
  /**
   * The rail opened out: every tool by name, in the groups the flyouts use (#341).
   *
   * A presentation of the same registry, not another panel manager, and never the
   * default. It is in the compact rail's order and can do all that it can: what
   * acts at once comes first, Open tools is the same flyout, and the groups stand in
   * for the categories. A tool that opens only fills in its row, so nothing moves
   * under the pointer. Each group folds, and the whole list folds back to icons.
   */
  import { ChevronDown, ChevronRight, ChevronsLeft, FolderOpen, PanelsTopLeft, Search } from 'lucide-svelte';
  import { mergeProps } from 'bits-ui';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { workspace } from '../../lib/workspace.svelte';
  import { CATEGORIES, entriesIn, isFaulted, openEntries, rail, setRailExpanded, stateOf, toggleGroup } from '../../lib/tool-registry.svelte';
  import ResetPins from './ResetPins.svelte';
  import Tip from './Tip.svelte';
  import ToolMark from './ToolMark.svelte';
  import ToolRow from './ToolRow.svelte';

  let { onOpenSearch, onOpenTools }: { onOpenSearch: () => void; onOpenTools: () => void } = $props();

  const uid = $props.id();
  const openCount = $derived(openEntries().length);
  const groups = $derived(CATEGORIES.filter((c) => entriesIn(c.id).length > 0));
</script>

<header>
  <span class="title">Tools</span>
  <Tip name="Collapse to icons" side="bottom">
    {#snippet children(tip)}
      <button {...mergeProps(tip, { onclick: () => setRailExpanded(false) })} class="fold" data-rail-item="expand" aria-label="Collapse the tool rail"><ChevronsLeft size={16} aria-hidden="true" /></button>
    {/snippet}
  </Tip>
</header>
<div class="list" data-tool-list class:touch={shell.coarsePointer}>
  {#if workspace.ui.catalogBrowser}
    <Tip name={vs.catalogName ? `Current: ${vs.catalogName}` : 'Choose what to look at'}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: () => { shell.catalogBrowserOpen = true; } })} class="line" aria-haspopup="dialog" aria-expanded={shell.catalogBrowserOpen} aria-label="Open catalog">
          <FolderOpen size={15} aria-hidden="true" /><span class="name">Open catalog</span><kbd>{shortcutFor('catalog:open')}</kbd>
        </button>
      {/snippet}
    </Tip>
  {/if}
  <button class="line" aria-label="Search commands" onclick={onOpenSearch}>
    <Search size={15} aria-hidden="true" /><span class="name">Search</span><kbd>{shortcutFor('search:open')}</kbd>
  </button>
  {#each entriesIn('direct') as e (e.id)}<ToolRow entry={e} dense />{/each}
  {#if workspace.ui.analysisPanels}
    <button class="line" data-launcher="open" aria-label="Open tools" aria-describedby="{uid}-open" aria-haspopup="dialog" aria-expanded={shell.launcher === 'open'} onclick={onOpenTools}>
      <PanelsTopLeft size={15} aria-hidden="true" /><span class="name">Open tools</span><span class="count" id="{uid}-open">{openCount || 'None'}</span>
    </button>
  {/if}

  {#each groups as c (c.id)}
    {@const folded = rail.folded.includes(c.id)}
    {@const entries = entriesIn(c.id)}
    <button class="heading" data-rail-item={c.id} aria-expanded={!folded} aria-controls="{uid}-{c.id}" aria-label={c.label} onclick={() => toggleGroup(c.id)}>
      {#if folded}<ChevronRight size={12} aria-hidden="true" />{:else}<ChevronDown size={12} aria-hidden="true" />{/if}
      <span class="name">{c.label}</span>
      {#if folded}
        {@const states = entries.map(stateOf).filter((s) => s !== 'closed')}
        {#if states.length}<ToolMark state={states.includes('showing') ? 'showing' : 'minimized'} />{/if}
        {#if entries.some(isFaulted)}<span class="fault">Fault</span>{/if}
      {/if}
    </button>
    <div class="group" id="{uid}-{c.id}" role="group" aria-label="{c.label} tools" hidden={folded}>
      {#each entries as e (e.id)}<ToolRow entry={e} dense />{/each}
    </div>
  {/each}
  <div class="end"><ResetPins /></div>
</div>

<style>
  header { display: flex; flex-shrink: 0; align-items: center; height: 34px; padding: 0 4px 0 14px; border-bottom: 1px solid var(--color-chrome-divider); }
  .title { flex: 1 1 0; font-size: 12.5px; font-weight: 500; color: var(--color-text-primary); }
  .list { display: flex; flex-direction: column; min-height: 0; padding: 5px 3px 8px 6px; overflow-y: auto; scrollbar-gutter: stable; font-family: var(--font-sans); color: var(--color-text-primary); }
  .group { --row-indent: 22px; display: flex; flex-direction: column; gap: 1px; flex-shrink: 0; }
  .group[hidden] { display: none; }
  button { border: none; border-radius: 5px; background: none; color: inherit; cursor: pointer; }
  button:hover { background: var(--color-control-hover); }
  .heading {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 5px;
    height: 26px;
    margin-top: 8px;
    padding: 0 8px 0 5px;
    font-size: 11.5px;
    font-weight: 500;
    text-align: left;
    color: var(--color-text-secondary);
  }
  .line { display: flex; flex-shrink: 0; align-items: center; gap: 8px; height: 28px; padding: 0 8px; font-size: 12.5px; font-weight: 400; text-align: left; color: var(--color-text-column); }
  .line:hover, .line[aria-expanded='true'] { color: var(--color-text-primary); }
  .line[aria-expanded='true'] { background: var(--color-control-hover); }
  .touch .line, .touch .heading { height: 44px; }
  .touch kbd { display: none; }
  .name { flex: 1 1 0; min-width: 0; white-space: nowrap; }
  .count { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--color-text-secondary); }
  .end { display: flex; flex-direction: column; flex-shrink: 0; margin-top: 8px; padding-top: 5px; border-top: 1px solid var(--color-chrome-divider); }
  .fold { display: flex; align-items: center; justify-content: center; width: 30px; height: 28px; padding: 0; color: var(--color-text-secondary); }
  @media (pointer: coarse) { header { height: 44px; } .fold { width: 44px; height: 44px; } }
  .fault { padding: 0 5px; border-radius: 3px; background: var(--color-error); color: var(--color-control); font-size: 10px; line-height: 15px; }
  button :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  kbd { flex-shrink: 0; font-family: var(--font-mono); font-size: 10.5px; color: var(--color-text-secondary); }
</style>
