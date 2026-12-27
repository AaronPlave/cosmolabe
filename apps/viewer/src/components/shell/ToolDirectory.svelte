<script lang="ts">
  /**
   * The rail opened out: every tool by name, in the groups the flyouts use (#341).
   *
   * A presentation of the same registry, not another panel manager, and never the
   * default. What is open comes first, so a panel that was put away is one press
   * from anywhere. Each group folds, and the whole list folds back to icons.
   */
  import { ChevronDown, ChevronRight, ChevronsLeft, FolderOpen, Search } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { workspace } from '../../lib/workspace.svelte';
  import { CATEGORIES, entriesIn, isFaulted, openEntries, rail, setRailExpanded, stateOf, toggleGroup } from '../../lib/tool-registry.svelte';
  import ToolMark from './ToolMark.svelte';
  import ToolRow from './ToolRow.svelte';

  let { onOpenSearch }: { onOpenSearch: () => void } = $props();

  const uid = $props.id();
  const open = $derived(openEntries());
  const groups = $derived(CATEGORIES.filter((c) => entriesIn(c.id).length > 0));
</script>

<header>
  <span class="title">Tools</span>
  <button class="fold" data-rail-item="expand" aria-label="Collapse the tool rail" title="Collapse to icons" onclick={() => setRailExpanded(false)}><ChevronsLeft size={16} aria-hidden="true" /></button>
</header>
<div class="list" class:touch={shell.coarsePointer}>
  {#if workspace.ui.catalogBrowser}
    <button class="line" aria-haspopup="dialog" aria-expanded={shell.catalogBrowserOpen} aria-label="Open catalog"
      title={vs.catalogName ? `Current: ${vs.catalogName}` : undefined} onclick={() => (shell.catalogBrowserOpen = true)}>
      <FolderOpen size={15} aria-hidden="true" /><span class="name">Open catalog</span><kbd>{shortcutFor('catalog:open')}</kbd>
    </button>
  {/if}
  <button class="line" aria-label="Search commands" onclick={onOpenSearch}>
    <Search size={15} aria-hidden="true" /><span class="name">Search</span><kbd>{shortcutFor('search:open')}</kbd>
  </button>

  {#if open.length}
    <h3 id="{uid}-open">Open now</h3>
    <div class="group" role="group" aria-labelledby="{uid}-open">
      {#each open as e (e.id)}<ToolRow entry={e} dense openList />{/each}
    </div>
  {/if}

  {#each groups as c (c.id)}
    {@const folded = rail.folded.includes(c.id)}
    {@const entries = entriesIn(c.id)}
    {#if c.id === 'more'}{#each entriesIn('direct') as e (e.id)}<ToolRow entry={e} dense />{/each}{/if}
    <button class="heading" data-rail-item={c.id} aria-expanded={!folded} aria-controls="{uid}-{c.id}" aria-label={c.label} onclick={() => toggleGroup(c.id)}>
      {#if folded}<ChevronRight size={13} aria-hidden="true" />{:else}<ChevronDown size={13} aria-hidden="true" />{/if}
      <span class="name">{c.label}</span>
      {#if folded}
        {#each entries.filter((e) => stateOf(e) !== 'closed') as e (e.id)}<ToolMark state={stateOf(e)} />{/each}
        {#if entries.some(isFaulted)}<span class="fault">Fault</span>{/if}
      {/if}
    </button>
    <div class="group" id="{uid}-{c.id}" role="group" aria-label="{c.label} tools" hidden={folded}>
      {#each entries as e (e.id)}<ToolRow entry={e} dense />{/each}
    </div>
  {/each}
</div>

<style>
  header { display: flex; flex-shrink: 0; align-items: center; height: 34px; padding: 0 4px 0 12px; border-bottom: 1px solid var(--color-chrome-divider); }
  .title { flex: 1 1 0; font-size: 12px; font-weight: 600; color: var(--color-text-secondary); }
  .list { display: flex; flex-direction: column; min-height: 0; padding: 4px 6px 8px; overflow-y: auto; scrollbar-width: thin; font-family: var(--font-sans); color: var(--color-text-primary); }
  .group { display: flex; flex-direction: column; gap: 1px; flex-shrink: 0; }
  .group[hidden] { display: none; }
  h3, .heading {
    margin: 6px 0 0;
    padding: 0 4px 0 10px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  h3 { line-height: 24px; }
  button { border: none; border-radius: 5px; background: none; color: inherit; cursor: pointer; }
  button:hover { background: var(--color-control-hover); }
  .heading { display: flex; flex-shrink: 0; align-items: center; gap: 6px; height: 24px; padding-left: 4px; text-align: left; }
  .line { display: flex; flex-shrink: 0; align-items: center; gap: 9px; height: 28px; padding: 0 5px 0 10px; font-size: 12.5px; font-weight: 500; text-align: left; }
  .touch .line, .touch .heading { height: 44px; }
  .name { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fold { display: flex; align-items: center; justify-content: center; width: 30px; height: 28px; padding: 0; color: var(--color-text-secondary); }
  @media (pointer: coarse) { header { height: 44px; } .fold { width: 44px; height: 44px; } }
  .fault { padding: 0 5px; border-radius: 3px; background: var(--color-error); color: var(--color-control); font-size: 10px; line-height: 15px; letter-spacing: 0; text-transform: none; }
  button :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  kbd { flex-shrink: 0; min-width: 18px; box-sizing: border-box; padding: 1px 5px; border: 1px solid var(--color-border-default); border-radius: 3px; background: var(--color-control); font-family: var(--font-mono); font-size: 10px; font-weight: 400; line-height: 13px; text-align: center; color: var(--color-text-secondary); }
</style>
