<script lang="ts">
  /**
   * One tool by name, in a flyout or in the expanded rail.
   *
   * The name is the control. Pin and close stay out of the way until the row is
   * pointed at or has the keyboard; a finger has neither, so it always sees them.
   * An open tool says so in words and on the row's edge, not only with a mark.
   */
  import { Pin, X } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { isFaulted, isPinned, openEntry, reasonOf, shortcutOf, stateOf, statusOf, togglePin, type ToolEntry } from '../../lib/tool-registry.svelte';

  interface Props {
    entry: ToolEntry;
    /** One line, for a list that shows every tool at once. */
    dense?: boolean;
    /** In a list of open tools, where the tool also has its own row further down. */
    openList?: boolean;
    onChoose?: (entry: ToolEntry) => void;
  }
  let { entry: e, dense = false, openList = false, onChoose }: Props = $props();

  const uid = $props.id();
  const Icon = $derived(e.icon);
  const state = $derived(stateOf(e));
  const reason = $derived(reasonOf(e));
  const shortcut = $derived(shortcutOf(e));
  const faulted = $derived(isFaulted(e));
  /** The expanded rail keeps its one line for what is not plain from the name. */
  const note = $derived(!dense || reason || faulted || state === 'minimized' ? statusOf(e) : '');

  function choose() {
    if (e.availability().state !== 'ready') return;
    openEntry(e);
    onChoose?.(e);
  }

  /** The close button goes with the open tool; leave the keyboard on its row. */
  function close(button: HTMLElement) {
    const row = button.parentElement?.querySelector<HTMLElement>('[data-tool-row], [data-open-row]');
    e.close?.();
    row?.focus();
  }
</script>

<div class="row" class:dense class:touch={shell.coarsePointer} class:showing={state === 'showing'} class:minimized={state === 'minimized'} class:faulted>
  <!-- `aria-disabled`, not `disabled`: the reason has to be reachable. -->
  <button
    class="tool"
    data-tool-row={openList ? undefined : e.id}
    data-open-row={openList ? e.id : undefined}
    data-state={state}
    aria-label={openList ? `${e.label}, ${statusOf(e)}` : e.label}
    aria-describedby="{uid}-note"
    aria-disabled={reason ? 'true' : undefined}
    aria-keyshortcuts={shortcut}
    title={dense ? statusOf(e) : undefined}
    onclick={choose}
  >
    <Icon size={dense ? 15 : 16} aria-hidden="true" />
    <span class="text">
      <span class="name">{e.label}</span>
      <span class="note" class:quiet={!note} id="{uid}-note">{note || statusOf(e)}</span>
    </span>
    {#if shortcut}<kbd>{shortcut}</kbd>{/if}
  </button>
  {#if state !== 'closed' && e.close}
    <button class="side" aria-label="Close {e.label}" title="Close" onclick={(ev) => close(ev.currentTarget)}><X size={13} /></button>
  {/if}
  {#if !openList && e.category !== 'direct'}
    <button
      class="side"
      class:pinned={isPinned(e.id)}
      aria-label="Pin {e.label}"
      aria-pressed={isPinned(e.id)}
      title={isPinned(e.id) ? 'Unpin from the rail' : 'Pin to the rail'}
      onclick={() => togglePin(e.id)}
    ><Pin size={13} fill={isPinned(e.id) ? 'currentColor' : 'none'} /></button>
  {/if}
</div>

<style>
  .row {
    --row: 42px;
    --side: 28px;
    position: relative;
    display: flex;
    flex-shrink: 0;
    align-items: center;
    padding-right: 4px;
    border-radius: 5px;
  }
  .row.dense { --row: 28px; --side: 22px; padding-right: 2px; }
  .row.touch { --row: 48px; --side: 44px; }
  .row.dense.touch { --row: 44px; }
  .row:hover, .row:focus-within { background: var(--color-control-hover); }
  .row.showing { background: var(--color-chrome-active-bg); }
  /* The edge says open from across the screen; hollow is put away. */
  .row.showing::before, .row.minimized::before {
    position: absolute;
    top: 6px;
    bottom: 6px;
    left: 0;
    width: 3px;
    box-sizing: border-box;
    border: 1px solid var(--color-chrome-active);
    border-radius: 2px;
    background: var(--color-chrome-active);
    content: '';
  }
  .row.minimized::before { background: none; }
  button {
    border: none;
    border-radius: 5px;
    background: none;
    color: inherit;
    cursor: pointer;
  }
  .tool {
    display: flex;
    flex: 1 1 0;
    align-items: center;
    gap: 10px;
    min-width: 0;
    min-height: var(--row);
    padding: 0 6px 0 10px;
    text-align: left;
  }
  .dense .tool { gap: 9px; padding-right: 3px; }
  .tool[aria-disabled='true'] { color: var(--color-text-secondary); opacity: 0.8; cursor: default; }
  .tool :global(svg), .side :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .text { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; }
  .dense .text { flex-direction: row; align-items: baseline; gap: 6px; }
  .name { overflow: hidden; font-size: 13px; font-weight: 500; line-height: 17px; text-overflow: ellipsis; white-space: nowrap; }
  .dense .name { font-size: 12.5px; }
  .showing .name { font-weight: 600; }
  .note { font-size: 11px; line-height: 15px; color: var(--color-text-secondary); }
  .dense .note { overflow: hidden; flex: 1 1 0; min-width: 0; text-overflow: ellipsis; white-space: nowrap; }
  /* Still the row's description, for whoever cannot hover for it. */
  .note.quiet {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .faulted .tool, .faulted .note { color: var(--color-error); }
  kbd {
    flex-shrink: 0;
    min-width: 18px;
    box-sizing: border-box;
    padding: 1px 5px;
    border: 1px solid var(--color-border-default);
    border-radius: 3px;
    background: var(--color-control);
    font-family: var(--font-mono);
    font-size: 10px;
    line-height: 13px;
    text-align: center;
    color: var(--color-text-secondary);
  }
  .side {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: var(--side);
    height: var(--side);
    padding: 0;
    color: var(--color-text-secondary);
    opacity: 0;
  }
  .side:hover { color: var(--color-text-primary); background: var(--color-control-pressed); }
  .side.pinned, .row:hover .side, .row:focus-within .side { opacity: 1; }
  .touch .side { opacity: 0.6; }
  .touch .side.pinned { opacity: 1; color: var(--color-text-primary); }
</style>
