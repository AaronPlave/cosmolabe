<script lang="ts">
  /**
   * One category's tools, by name (#341).
   *
   * A popover of buttons rather than an ARIA menu: a row has its own close and
   * pin controls, and a menu item may not contain another control. Arrow keys
   * move between rows all the same, and Tab reaches each row's controls.
   */
  import { Pin, X } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import {
    CATEGORIES, entriesIn, isFaulted, isPinned, openEntry, pinsAreDefault, rail, reasonOf, resetPins, setRailLabels,
    shortcutOf, stateOf, statusOf, togglePin, type CategoryId, type ToolEntry,
  } from '../../lib/tool-registry.svelte';
  import ToolMark from './ToolMark.svelte';

  interface Props {
    category: CategoryId;
    /** A tool was opened, so the flyout is finished with. */
    onDone: (entry: ToolEntry) => void;
  }

  let { category, onDone }: Props = $props();

  const uid = $props.id();
  const label = $derived(CATEGORIES.find((c) => c.id === category)?.label ?? '');

  function choose(e: ToolEntry) {
    if (e.availability().state !== 'ready') return;
    openEntry(e);
    onDone(e);
  }

  function onKeys(e: KeyboardEvent, node: HTMLElement) {
    keepPress(e, node);
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    const rows = [...node.querySelectorAll<HTMLElement>('[data-tool-row]')];
    // From a row's close or pin button, arrows move on from that row.
    const at = rows.findIndex((row) => row.parentElement?.contains(e.target as Node));
    const next = step ? (at + step + rows.length) % rows.length : e.key === 'Home' ? 0 : rows.length - 1;
    // Handled here, so the arrow does not also step the clock.
    e.preventDefault();
    rows[at < 0 && step < 0 ? rows.length - 1 : next]?.focus();
  }

  /** The close button goes with the open tool; leave the keyboard on its row. */
  function close(e: ToolEntry, button: HTMLElement) {
    const row = button.parentElement?.querySelector<HTMLElement>('[data-tool-row]');
    e.close?.();
    row?.focus();
  }
</script>

<div class="flyout" class:touch={shell.coarsePointer} use:ownKeys={onKeys}>
  <h2>{label}</h2>
  {#each entriesIn(category) as e (e.id)}
    {@const Icon = e.icon}
    {@const state = stateOf(e)}
    {@const reason = reasonOf(e)}
    {@const shortcut = shortcutOf(e)}
    <div class="row" class:showing={state === 'showing'} class:faulted={isFaulted(e)}>
      <!-- `aria-disabled`, not `disabled`: the reason has to be reachable. -->
      <button
        class="tool"
        data-tool-row={e.id}
        data-state={state}
        aria-label={e.label}
        aria-describedby="{uid}-{e.id}"
        aria-disabled={reason ? 'true' : undefined}
        aria-keyshortcuts={shortcut}
        onclick={() => choose(e)}
      >
        <Icon size={16} aria-hidden="true" />
        <span class="text">
          <span class="name">{e.label}</span>
          <span class="status" id="{uid}-{e.id}"><ToolMark {state} />{statusOf(e)}</span>
        </span>
        {#if shortcut && state === 'closed'}<kbd>{shortcut}</kbd>{/if}
      </button>
      {#if state !== 'closed' && e.close}
        <button class="side" aria-label="Close {e.label}" title="Close" onclick={(ev) => close(e, ev.currentTarget)}><X size={13} /></button>
      {/if}
      <button
        class="side pin"
        aria-label="Pin {e.label}"
        aria-pressed={isPinned(e.id)}
        title={isPinned(e.id) ? 'Unpin from the rail' : 'Pin to the rail'}
        onclick={() => togglePin(e.id)}
      ><Pin size={13} fill={isPinned(e.id) ? 'currentColor' : 'none'} /></button>
    </div>
  {/each}
  {#if category === 'more'}
    <div class="rule"></div>
    <button class="option" role="switch" aria-checked={rail.labels} onclick={() => setRailLabels(!rail.labels)}>
      <span>Show labels on the rail</span><span class="value">{rail.labels ? 'On' : 'Off'}</span>
    </button>
    <button class="option" aria-disabled={pinsAreDefault() ? 'true' : undefined} onclick={() => { if (!pinsAreDefault()) resetPins(); }}>
      <span>Reset pinned tools</span><span class="value">{pinsAreDefault() ? 'Default' : `${rail.pins.length} pinned`}</span>
    </button>
  {/if}
</div>

<style>
  .flyout {
    --row: 42px;
    --side: 28px;
    display: flex;
    flex-direction: column;
    font-family: var(--font-sans);
    color: var(--color-text-primary);
  }
  .flyout.touch { --row: 48px; --side: 44px; }
  h2 {
    margin: 0;
    padding: 4px 8px 6px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 2px;
    padding-right: 4px;
    border-radius: 5px;
  }
  .row.showing { background: var(--color-control-hover); }
  button {
    border: none;
    border-radius: 5px;
    background: none;
    color: inherit;
    cursor: pointer;
  }
  button:hover:not([aria-disabled='true']) { background: var(--color-control-hover); }
  button[aria-disabled='true'] { color: var(--color-text-secondary); opacity: 0.8; cursor: default; }
  .tool {
    display: flex;
    flex: 1 1 0;
    align-items: center;
    gap: 10px;
    min-width: 0;
    min-height: var(--row);
    padding: 0 8px;
    text-align: left;
  }
  .tool :global(svg), .side :global(svg) { flex-shrink: 0; stroke-width: 1.75; }
  .text { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; }
  .name { font-size: 13px; font-weight: 500; line-height: 17px; }
  .status {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    line-height: 15px;
    color: var(--color-text-secondary);
  }
  .faulted .tool, .faulted .status { color: var(--color-error); }
  kbd {
    min-width: 18px;
    padding: 2px 5px;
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
  }
  .pin[aria-pressed='true'] { color: var(--color-text-primary); }
  .rule { height: 1px; margin: 6px 8px; background: var(--color-border-default); }
  .option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 32px;
    padding: 0 12px 0 8px;
    font-size: 13px;
    text-align: left;
  }
  .touch .option { min-height: 44px; }
  .value { font-size: 11px; color: var(--color-text-secondary); }
</style>
