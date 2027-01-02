<script lang="ts">
  /**
   * Every tool by name on a phone (#341), grouped as the rail groups them, with
   * what is already open first. It covers the active sheet while it is up:
   * closing it hands that sheet back, and choosing a tool replaces it.
   */
  import { onMount } from 'svelte';
  import { TriangleAlert, X } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { CATEGORIES, ENTRIES, entriesIn, isFaulted, openEntries, openEntry, reasonOf, stateOf, statusOf, type ToolEntry } from '../../lib/tool-registry.svelte';
  import ToolMark from './ToolMark.svelte';

  const uid = $props.id();

  const listed = $derived(ENTRIES.filter((e) => e.availability().state !== 'hidden'));
  const openNow = $derived(openEntries());
  const groups = $derived([
    ...CATEGORIES.filter((c) => c.id !== 'more').map((c) => ({ id: c.id as string, title: c.label as string, items: entriesIn(c.id) })),
    { id: 'more', title: 'Display and more', items: [...entriesIn('direct'), ...entriesIn('more')] },
  ].filter((g) => g.items.length > 0));

  let root = $state<HTMLElement | null>(null);
  onMount(() => root?.focus());

  function close() { shell.toolsSheetOpen = false; }

  function choose(e: ToolEntry) {
    if (e.availability().state !== 'ready') return;
    openEntry(e);
    // An action or a mode opens no panel, so the sheet closes for it here.
    close();
  }

  function onKeys(e: KeyboardEvent, node: HTMLElement) {
    keepPress(e, node);
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }
</script>

<div bind:this={root} class="tools-sheet shell-surface pointer-events-auto" role="dialog" aria-label="All tools" tabindex="-1" data-scene-occluder use:ownKeys={onKeys}>
  <header>
    <h2>Tools</h2>
    <button class="close" aria-label="Close tools" onclick={close}><X size={16} /></button>
  </header>
  <div class="body">
    {#each listed.filter(isFaulted) as e (e.id)}
      <button class="alert" onclick={() => choose(e)}><TriangleAlert size={16} aria-hidden="true" /><span>A fault is active</span><span class="alert-go">{e.label}</span></button>
    {/each}
    {#if openNow.length}
      <h3 id="{uid}-open">Open now</h3>
      <div class="chips" role="group" aria-labelledby="{uid}-open">
        {#each openNow as e (e.id)}
          <span class="chip">
            <button class="chip-name" aria-label="{e.label}, {statusOf(e)}" onclick={() => choose(e)}><ToolMark state={stateOf(e)} size={7} />{e.label}</button>
            {#if e.close}<button class="chip-close" aria-label="Close {e.label}" onclick={() => { e.close?.(); root?.focus(); }}><X size={14} /></button>{/if}
          </span>
        {/each}
      </div>
    {/if}
    {#each groups as g (g.id)}
      <h3 id="{uid}-{g.id}">{g.title}</h3>
      <div class="grid" role="group" aria-labelledby="{uid}-{g.id}">
        {#each g.items as e (e.id)}
          {@const Icon = e.icon}
          {@const state = stateOf(e)}
          {@const reason = reasonOf(e)}
          {@const noted = !!reason || isFaulted(e) || state !== 'closed'}
          <button class="tool" class:faulted={isFaulted(e)} data-tool-row={e.id} data-state={state} aria-label={e.label}
            aria-describedby={noted ? `${uid}-${e.id}-note` : undefined} aria-disabled={reason ? 'true' : undefined} onclick={() => choose(e)}>
            <Icon size={18} aria-hidden="true" />
            <span class="text">
              <span class="name">{e.label}</span>
              {#if noted}<span class="note" id="{uid}-{e.id}-note"><ToolMark {state} />{statusOf(e)}</span>{/if}
            </span>
          </button>
        {/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .tools-sheet {
    position: absolute;
    right: 0.5rem;
    bottom: calc(var(--size-dock-base) + 0.5rem);
    left: 0.5rem;
    z-index: 24;
    display: flex;
    flex-direction: column;
    max-height: calc(100% - var(--size-dock-base) - 1rem);
    box-sizing: border-box;
    overflow: hidden;
    border: 1px solid var(--color-border-default);
    border-radius: 5px;
    background: var(--color-panel-raised);
    font-family: var(--font-sans);
    color: var(--color-text-primary);
    outline: none;
  }
  header {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    height: 44px;
    padding: 0 2px 0 14px;
    border-bottom: 1px solid var(--color-chrome-divider);
    background: var(--color-panel-header);
  }
  h2 { flex: 1 1 0; margin: 0; font-size: 14px; font-weight: 600; }
  h3 {
    margin: 0;
    padding: 10px 8px 4px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  .body { min-height: 0; padding: 0 6px 12px; overflow-y: auto; }
  button { border: none; border-radius: 6px; background: none; color: inherit; cursor: pointer; }
  .close { display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; color: var(--color-text-secondary); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 8px 6px; }
  .chip {
    display: flex;
    align-items: center;
    height: 44px;
    box-sizing: border-box;
    border: 1px solid var(--color-border-strong);
    border-radius: 6px;
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
  }
  .chip-name { display: flex; align-items: center; gap: 7px; height: 100%; padding: 0 4px 0 12px; }
  .chip-name:last-child { padding-right: 12px; }
  .chip-close { display: flex; align-items: center; justify-content: center; width: 40px; height: 100%; padding: 0; color: var(--color-text-secondary); }
  .alert {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 44px;
    margin-top: 8px;
    padding: 0 12px;
    border: 1px solid var(--color-error);
    color: var(--color-error);
    font-size: 13px;
    font-weight: 600;
    text-align: left;
  }
  .alert-go { margin-left: auto; text-decoration: underline; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); gap: 0 4px; }
  .tool { display: flex; align-items: center; gap: 10px; min-width: 0; min-height: 46px; padding: 0 8px; text-align: left; }
  .tool[data-state='showing'] { background: var(--color-control-hover); }
  .tool[aria-disabled='true'] { color: var(--color-text-secondary); opacity: 0.8; cursor: default; }
  .tool.faulted, .faulted .note { color: var(--color-error); }
  .tool :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .text { display: flex; flex-direction: column; min-width: 0; }
  .name { font-size: 13px; font-weight: 500; line-height: 17px; }
  .note { display: flex; align-items: center; gap: 5px; font-size: 11px; line-height: 14px; color: var(--color-text-secondary); }
</style>
