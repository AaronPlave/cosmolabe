<script lang="ts">
  /**
   * One tool by name, in a flyout or in the expanded rail.
   *
   * The name is the control, and an open tool's row is filled in: that one
   * treatment means "showing" everywhere, and a ring means put away. Pin and close
   * stay out of the way until the row is pointed at or has the keyboard; a finger
   * has neither, so it always sees them.
   */
  import { flushSync } from 'svelte';
  import { Pin, X } from 'lucide-svelte';
  import { mergeProps } from 'bits-ui';
  import { shell } from '../../lib/shell.svelte';
  import { isFaulted, isPinned, openEntry, reasonOf, shortcutOf, stateOf, statusOf, togglePin, type ToolEntry } from '../../lib/tool-registry.svelte';
  import Tip from './Tip.svelte';
  import ToolMark from './ToolMark.svelte';

  interface Props {
    entry: ToolEntry;
    /** One line, for the list that shows every tool at once. What a flyout says under the name is its tooltip there. */
    dense?: boolean;
    /** In the list of what is open, where being open is not worth a fill or a word. */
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
  const pinned = $derived(isPinned(e.id));
  /** A mode, such as the probe, is on or off. It has no window to close. */
  const mode = $derived(!!e.showingText);
  const closeText = $derived(mode ? 'Turn off' : 'Close');
  /**
   * What is written under the name: why not, what is wrong, or what the tool does.
   * Its row or its mark already shows that it is open. No tooltip reaches a finger,
   * so in one line what is wrong is still written out for it.
   */
  const note = $derived.by(() => {
    if (reason || faulted) return !dense || shell.coarsePointer ? statusOf(e) : '';
    if (dense) return '';
    if (openList) return state === 'minimized' || mode ? statusOf(e) : '';
    return state === 'showing' && !mode ? e.description : statusOf(e);
  });

  function choose() {
    if (e.availability().state !== 'ready') return;
    openEntry(e);
    onChoose?.(e);
  }

  /**
   * The close button goes with the open tool, and in the list of open tools the row
   * goes too. The keyboard stays with the row, else its neighbor, else the list.
   */
  function close(button: HTMLElement) {
    const row = button.parentElement?.querySelector<HTMLElement>('[data-tool-row]');
    const list = button.closest<HTMLElement>('[role="dialog"]');
    if (!row) return;
    const rows = [...(row.parentElement?.parentElement?.querySelectorAll<HTMLElement>('[data-tool-row]') ?? [])];
    const at = rows.indexOf(row);
    flushSync(() => e.close?.());
    const next = [row, ...rows.slice(at + 1), ...rows.slice(0, at).reverse()].find((r) => r.isConnected);
    (next ?? list)?.focus();
  }
</script>

<div class="row" class:dense class:touch={shell.coarsePointer} class:list={openList} class:showing={state === 'showing' && !openList} class:faulted>
  <Tip name={statusOf(e)} disabled={!dense}>
    {#snippet children(tip)}
      <!-- `aria-disabled`, not `disabled`: the reason has to be reachable. -->
      <button
        {...mergeProps(tip, { onclick: choose })}
        class="tool"
        data-tool-row={e.id}
        data-state={state}
        aria-label={e.label}
        aria-describedby="{uid}-note"
        aria-disabled={reason ? 'true' : undefined}
        aria-keyshortcuts={shortcut}
      >
        <Icon size={dense ? 15 : 16} aria-hidden="true" />
        <span class="text">
          <span class="name">{e.label}{#if state === 'minimized' || openList}<ToolMark {state} />{/if}</span>
          {#if note}<span class="note" aria-hidden="true">{note}</span>{/if}
          <span class="unseen" id="{uid}-note">{statusOf(e)}</span>
        </span>
        {#if shortcut}<kbd>{shortcut}</kbd>{/if}
      </button>
    {/snippet}
  </Tip>
  {#if state !== 'closed' && e.close}
    <Tip name={closeText} side="bottom">
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: (ev: MouseEvent) => close(ev.currentTarget as HTMLElement) })} class="side" aria-label="{closeText} {e.label}"><X size={13} /></button>
      {/snippet}
    </Tip>
  {/if}
  {#if e.category !== 'direct'}
    <Tip name={pinned ? 'Unpin from the rail' : 'Pin to the rail'} side="bottom">
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: () => togglePin(e.id) })} class="side" class:pinned aria-label="Pin {e.label}" aria-pressed={pinned}
        ><Pin size={13} fill={pinned ? 'currentColor' : 'none'} /></button>
      {/snippet}
    </Tip>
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
  .row.dense { --row: 28px; --side: 22px; padding-right: 3px; }
  .row.list { --row: 36px; }
  .row.touch { --row: 48px; --side: 44px; }
  .row.dense.touch { --row: 44px; }
  .row:hover, .row:focus-within { background: var(--color-control-hover); }
  .row.showing { background: var(--color-control-pressed); }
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
  /* A group's tools start under its name. */
  .dense .tool { gap: 8px; padding: 0 5px 0 var(--row-indent, 8px); color: var(--color-text-column); }
  .dense:hover .tool, .dense:focus-within .tool, .showing .tool { color: var(--color-text-primary); }
  .tool[aria-disabled='true'], .dense:hover .tool[aria-disabled='true'] { color: var(--color-text-secondary); opacity: 0.7; cursor: default; }
  .tool :global(svg), .side :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .text { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; }
  .name { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 500; line-height: 17px; white-space: nowrap; }
  .dense .name { font-size: 12.5px; font-weight: 400; }
  .note { font-size: 11px; line-height: 15px; color: var(--color-text-secondary); }
  /* Still the row's description, for whoever cannot hover for it. */
  .unseen {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .faulted .tool, .faulted .note, .dense.faulted:hover .tool { color: var(--color-error); }
  kbd { flex-shrink: 0; font-family: var(--font-mono); font-size: 10.5px; color: var(--color-text-secondary); }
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
  .side.pinned { opacity: 0.6; }
  .row:hover .side, .row:focus-within .side { opacity: 1; }
  .touch .side { opacity: 0.6; }
  .touch .side.pinned { opacity: 1; color: var(--color-text-primary); }
  /* One line has room for the name and either the shortcut or the row's buttons,
     so the buttons take the shortcut's place while the row is in use. */
  .dense:not(.touch) .side { display: none; }
  .dense:not(.touch):hover .side, .dense:not(.touch):focus-within .side { display: flex; }
  .dense:not(.touch):is(:hover, :focus-within) .tool:not(:last-child) kbd { display: none; }
  .touch kbd { display: none; }
</style>
