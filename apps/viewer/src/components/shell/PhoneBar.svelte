<script lang="ts">
  /**
   * The phone's tool bar (#341): five labeled buttons that always fit, in place
   * of a row of icons that scrolled.
   *
   * Tools opens the sheet that names everything. The last button is always the
   * tool used last, whether it is showing, put away or closed, so putting it away
   * to see the scene and bringing it back are the same press in the same place.
   * Nothing else changes it: Body info has its own button and never takes that one.
   */
  import { FolderOpen, Search, LayoutGrid } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { workspace } from '../../lib/workspace.svelte';
  import { ENTRIES, entry, isFaulted, openEntry, reasonOf, stateOf, toggleEntry, type ToolEntry } from '../../lib/tool-registry.svelte';
  import ToolMark from './ToolMark.svelte';

  let { onOpenSearch }: { onOpenSearch: () => void } = $props();

  const info = entry('info');
  const current = $derived.by(() => {
    const e = entry(shell.lastTool);
    return e.availability().state === 'ready' ? e : entry('catalog');
  });
  const listed = $derived(ENTRIES.filter((e) => e.availability().state !== 'hidden'));
  const openCount = $derived(listed.filter((e) => stateOf(e) !== 'closed').length);
  const faulted = $derived(listed.some(isFaulted));

  let toolsButton = $state<HTMLButtonElement | null>(null);

  // Closing the sheet removes what had focus; give it back to the button that
  // opened it, unless a tool that opened has taken it.
  let wasOpen = false;
  $effect(() => {
    const open = shell.toolsSheetOpen;
    if (wasOpen && !open) {
      const active = (toolsButton?.getRootNode() as Document | ShadowRoot | undefined)?.activeElement;
      if (!active || active === document.body) toolsButton?.focus();
    }
    wasOpen = open;
  });

  // Hidden with the rest of the chrome, the sheet comes back closed.
  $effect(() => () => { shell.toolsSheetOpen = false; });

  /** Under the Tools sheet nothing else is showing, so a press brings its panel forward. */
  function press(e: ToolEntry) {
    if (shell.toolsSheetOpen && stateOf(e) !== 'closed') openEntry(e);
    else toggleEntry(e);
    shell.toolsSheetOpen = false;
  }

  const uid = $props.id();
  const toolsNote = $derived(faulted ? 'a fault is active' : openCount ? `${openCount} open` : '');
</script>

{#snippet slot(e: ToolEntry)}
  {@const Icon = e.icon}
  {@const state = stateOf(e)}
  {@const on = state === 'showing' && !shell.toolsSheetOpen}
  <button class="bar-btn" class:on aria-label={e.label} aria-pressed={on} aria-disabled={reasonOf(e) ? 'true' : undefined} aria-describedby={state === 'minimized' ? `${uid}-${e.id}` : undefined} data-state={state} onclick={() => press(e)}>
    <Icon size={18} aria-hidden="true" />
    <span class="bar-label"><ToolMark {state} /><span class="bar-text">{e.short}</span></span>
  </button>
  {#if state === 'minimized'}<span id="{uid}-{e.id}" hidden>minimized</span>{/if}
{/snippet}

<nav class="phone-bar" aria-label="Tools" data-scene-occluder use:ownKeys={keepPress}>
  {#if workspace.ui.catalogBrowser}
    <button class="bar-btn" aria-label="Open catalog" aria-haspopup="dialog" aria-expanded={shell.catalogBrowserOpen}
      onclick={() => { shell.toolsSheetOpen = false; shell.catalogBrowserOpen = true; }}>
      <FolderOpen size={18} aria-hidden="true" /><span class="bar-label">Open</span>
    </button>
  {/if}
  <button class="bar-btn" aria-label="Search commands" onclick={() => { shell.toolsSheetOpen = false; onOpenSearch(); }}>
    <Search size={18} aria-hidden="true" /><span class="bar-label">Search</span>
  </button>
  <button
    bind:this={toolsButton}
    data-tools-button
    class="bar-btn"
    class:on={shell.toolsSheetOpen}
    aria-label="Tools"
    aria-haspopup="dialog"
    aria-expanded={shell.toolsSheetOpen}
    aria-describedby={toolsNote ? `${uid}-tools` : undefined}
    onclick={() => (shell.toolsSheetOpen = !shell.toolsSheetOpen)}
  >
    <LayoutGrid size={18} aria-hidden="true" /><span class="bar-label" class:fault-label={faulted}>Tools</span>
    {#if faulted}<span class="badge fault" aria-hidden="true">!</span>
    {:else if openCount}<span class="badge" aria-hidden="true">{openCount}</span>{/if}
  </button>
  {#if toolsNote}<span id="{uid}-tools" hidden>{toolsNote}</span>{/if}
  {#if workspace.ui.analysisPanels}
    {@render slot(info)}
    {@render slot(current)}
  {/if}
</nav>

<style>
  .phone-bar {
    display: grid;
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: column;
    padding: 2px 4px;
  }
  .bar-btn {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    min-width: 0;
    height: 52px;
    padding: 0 2px;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .bar-btn.on { color: var(--color-chrome-active); background: var(--color-chrome-active-bg); }
  .bar-btn[aria-disabled='true'] { opacity: 0.5; }
  .bar-btn :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .bar-label {
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    font-family: var(--font-sans);
    font-size: 11px;
    font-weight: 500;
    line-height: 14px;
    white-space: nowrap;
  }
  .bar-text { overflow: hidden; text-overflow: ellipsis; }
  .badge {
    position: absolute;
    top: 4px;
    left: calc(50% + 7px);
    min-width: 15px;
    height: 15px;
    box-sizing: border-box;
    padding: 0 4px;
    border-radius: 8px;
    background: var(--color-chrome-active);
    color: var(--color-control);
    font-size: 10px;
    font-weight: 600;
    line-height: 15px;
    text-align: center;
  }
  .badge.fault { background: var(--color-error); }
  .fault-label { color: var(--color-error); font-weight: 600; }
  @media (orientation: landscape) and (max-height: 600px) {
    .phone-bar { grid-auto-columns: 60px; padding: 0 4px; }
    .bar-btn { height: 48px; }
  }
</style>
