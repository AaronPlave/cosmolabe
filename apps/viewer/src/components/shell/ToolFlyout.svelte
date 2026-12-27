<script lang="ts">
  /**
   * One category's tools, by name (#341).
   *
   * A dialog of buttons rather than an ARIA menu: a row has its own close and
   * pin controls, and a menu item may not contain another control. Arrow keys
   * move between rows all the same, and Tab reaches each row's controls.
   */
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { CATEGORIES, entriesIn, pinsAreDefault, rail, resetPins, type CategoryId, type ToolEntry } from '../../lib/tool-registry.svelte';
  import ToolRow from './ToolRow.svelte';

  interface Props {
    category: CategoryId;
    /** A tool was opened, so the flyout is finished with. */
    onDone: (entry: ToolEntry) => void;
  }

  let { category, onDone }: Props = $props();

  const label = $derived(CATEGORIES.find((c) => c.id === category)?.label ?? '');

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
</script>

<div class="flyout" use:ownKeys={onKeys}>
  <h2>{label}</h2>
  {#each entriesIn(category) as e (e.id)}<ToolRow entry={e} onChoose={onDone} />{/each}
  {#if category === 'more'}
    <div class="rule"></div>
    <button class="option" aria-disabled={pinsAreDefault() ? 'true' : undefined} onclick={() => { if (!pinsAreDefault()) resetPins(); }}>
      <span>Reset pinned tools</span><span class="value">{pinsAreDefault() ? 'Default' : `${rail.pins.length} pinned`}</span>
    </button>
  {/if}
</div>

<style>
  .flyout {
    display: flex;
    flex-direction: column;
    gap: 1px;
    font-family: var(--font-sans);
    color: var(--color-text-primary);
  }
  h2 {
    margin: 0;
    padding: 4px 10px 6px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  .rule { height: 1px; margin: 6px 8px; background: var(--color-border-default); }
  .option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 32px;
    padding: 0 12px 0 10px;
    border: none;
    border-radius: 5px;
    background: none;
    color: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  .option:hover:not([aria-disabled='true']) { background: var(--color-control-hover); }
  .option[aria-disabled='true'] { color: var(--color-text-secondary); opacity: 0.8; cursor: default; }
  @media (pointer: coarse) { .option { min-height: 44px; } }
  .value { font-size: 11px; color: var(--color-text-secondary); }
</style>
