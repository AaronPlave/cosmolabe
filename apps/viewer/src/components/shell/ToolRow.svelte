<script lang="ts">
  /**
   * One tool by name, in a flyout or in the expanded rail.
   *
   * The name is the control, and it does what a pin does: pressing a tool that is
   * showing puts it away. Only the list of open tools differs. It is for getting back
   * to a window, so its rows restore or raise, and closing has a button of its own.
   *
   * An open tool's row is filled in: that one treatment means "showing" everywhere,
   * and a ring means put away. The pin has a place of its own at the end of the row,
   * seen or not, so pointing at a row changes nothing about what a press there does.
   */
  import { flushSync } from 'svelte';
  import { Pin, X } from 'lucide-svelte';
  import { mergeProps } from 'bits-ui';
  import { shell } from '../../lib/shell.svelte';
  import { isFaulted, isPinned, openEntry, reasonOf, shortcutOf, stateOf, statusOf, toggleEntry, togglePin, type ToolEntry } from '../../lib/tool-registry.svelte';
  import Tip from './Tip.svelte';
  import ToolMark from './ToolMark.svelte';

  interface Props {
    entry: ToolEntry;
    /** One line, for the list that shows every tool at once. What a flyout says under the name is its tooltip there. */
    dense?: boolean;
    /** In the list of what is open, where being open is not worth a fill or a word. */
    openList?: boolean;
    /** The tool was opened, or an action was run, and not put away. */
    onChoose?: (entry: ToolEntry) => void;
  }
  let { entry: e, dense = false, openList = false, onChoose }: Props = $props();

  const uid = $props.id();
  /** What the row's tooltips stand beside, so that none covers the next row. */
  let root = $state<HTMLElement | null>(null);
  const Icon = $derived(e.icon);
  const now = $derived(stateOf(e));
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
    if (openList) return now === 'minimized' || mode ? statusOf(e) : '';
    return now === 'showing' && !mode ? e.description : statusOf(e);
  });

  function choose() {
    if (e.availability().state !== 'ready') return;
    const putAway = !openList && now === 'showing';
    if (openList) openEntry(e);
    else toggleEntry(e);
    if (!putAway) onChoose?.(e);
  }

  /**
   * Closing takes a row out of the list of open tools, and unpinning takes one out of
   * the pins. The keyboard stays with the row, else its neighbor, else the list.
   */
  function keepPlace(button: HTMLElement, act: () => void) {
    const row = root?.querySelector<HTMLElement>('[data-tool-row]');
    const list = root?.closest<HTMLElement>('[role="dialog"], [data-pins]');
    const rows = [...(root?.parentElement?.querySelectorAll<HTMLElement>('[data-tool-row]') ?? [])];
    flushSync(act);
    if (!row || button.isConnected) return;
    const at = rows.indexOf(row);
    const next = [row, ...rows.slice(at + 1), ...rows.slice(0, at).reverse()].find((r) => r.isConnected);
    (next ?? list)?.focus();
  }
</script>

<div bind:this={root} class="row" class:dense class:touch={shell.coarsePointer} class:noted={!!note} class:showing={now === 'showing' && !openList} class:faulted>
  <Tip name={statusOf(e)} disabled={!dense} anchor={root} offset={14}>
    {#snippet children(tip)}
      <!-- `aria-disabled`, not `disabled`: the reason has to be reachable. -->
      <button
        {...mergeProps(tip, { onclick: choose })}
        class="tool"
        data-tool-row={e.id}
        data-state={now}
        aria-label={e.label}
        aria-describedby="{uid}-note"
        aria-pressed={e.state && !openList ? now === 'showing' : undefined}
        aria-disabled={reason ? 'true' : undefined}
        aria-keyshortcuts={shortcut}
      >
        <Icon size={16} aria-hidden="true" />
        <span class="text">
          <span class="name">{e.label}{#if now === 'minimized' || openList}<ToolMark state={now} />{/if}</span>
          {#if note}<span class="note" aria-hidden="true">{note}</span>{/if}
          <span class="unseen" id="{uid}-note">{statusOf(e)}</span>
        </span>
        {#if shortcut}<kbd>{shortcut}</kbd>{/if}
      </button>
    {/snippet}
  </Tip>
  {#if openList && e.close}
    <Tip name={closeText} anchor={root} offset={14}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: (ev: MouseEvent) => keepPlace(ev.currentTarget as HTMLElement, () => e.close?.()) })} class="side close" aria-label="{closeText} {e.label}"><X size={14} /></button>
      {/snippet}
    </Tip>
  {/if}
  {#if e.category !== 'direct'}
    <Tip name={pinned ? 'Unpin' : 'Pin to the rail'} anchor={root} offset={14}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: (ev: MouseEvent) => keepPlace(ev.currentTarget as HTMLElement, () => togglePin(e.id)) })} class="side" class:pinned aria-label="Pin {e.label}" aria-pressed={pinned}
        ><Pin size={13} fill={pinned ? 'currentColor' : 'none'} /></button>
      {/snippet}
    </Tip>
  {/if}
</div>

<style>
  /* The targets meet edge to edge. What is filled in is drawn inside them. */
  .row {
    --side: 28px;
    position: relative;
    display: flex;
    flex-shrink: 0;
    align-items: stretch;
    isolation: isolate;
  }
  .row.touch { --side: 44px; }
  .row::before {
    content: '';
    position: absolute;
    inset: 1px var(--row-inset-end, 0px) 1px var(--row-inset, 0px);
    z-index: -1;
    border-radius: 6px;
    pointer-events: none;
  }
  .row:hover::before { background: var(--color-control-hover); }
  .row.showing::before { background: var(--color-control-pressed); }
  .row:has(.tool:focus-visible)::before { box-shadow: 0 0 0 1px var(--color-primary-accent); }
  .row .tool:focus-visible { box-shadow: none; }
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
    gap: 9px;
    min-width: 0;
    min-height: var(--tool-row, 36px);
    padding: 0 6px 0 var(--row-start, 10px);
    color: var(--color-text-primary);
    text-align: left;
  }
  .noted .tool { min-height: calc(var(--tool-row, 36px) + 8px); }
  .tool :global(svg), .side :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .tool :global(svg) { color: var(--color-text-secondary); }
  .row:hover .tool :global(svg), .showing .tool :global(svg) { color: var(--color-text-primary); }
  .tool[aria-disabled='true'] { color: var(--color-text-secondary); cursor: default; }
  .row .tool[aria-disabled='true'] :global(svg) { color: var(--color-text-muted); }
  .text { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; }
  .name { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 400; line-height: 17px; white-space: nowrap; }
  .note { font-size: 11px; line-height: 15px; color: var(--color-text-secondary); }
  /* Still the row's description, for whoever cannot hover for it. */
  .unseen {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .faulted .tool, .faulted .note, .row.faulted .tool :global(svg) { color: var(--color-error); }
  kbd { flex-shrink: 0; font-family: var(--font-mono); font-size: 10.5px; color: var(--color-text-secondary); }
  .side {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: var(--side);
    padding: 0;
    color: var(--color-text-secondary);
    opacity: 0;
  }
  .side:last-child { margin-right: var(--row-inset-end, 0px); }
  .side:hover { color: var(--color-text-primary); }
  .side.pinned, .side.close, .touch .side { opacity: 0.6; }
  .row:hover .side, .row:focus-within .side, .touch .side.pinned { opacity: 1; }
  .touch kbd { display: none; }
</style>
