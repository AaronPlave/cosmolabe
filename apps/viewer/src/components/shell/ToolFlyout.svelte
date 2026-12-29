<script lang="ts">
  /**
   * One category's tools by name, or whatever is open now (#341).
   *
   * A dialog of buttons rather than an ARIA menu: a row has its own close and
   * pin controls, and a menu item may not contain another control. Arrow keys
   * move between rows all the same, and Tab reaches each row's controls.
   */
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { CATEGORIES, entriesIn, openEntries, type LauncherId, type ToolEntry } from '../../lib/tool-registry.svelte';
  import ResetPins from './ResetPins.svelte';
  import ToolRow from './ToolRow.svelte';

  interface Props {
    category: LauncherId;
    /** A tool was opened, so the flyout is finished with. */
    onDone: (entry: ToolEntry) => void;
  }

  let { category, onDone }: Props = $props();

  const label = $derived(CATEGORIES.find((c) => c.id === category)?.label ?? 'Open tools');
  const entries = $derived(category === 'open' ? openEntries() : entriesIn(category));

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
  {#each entries as e (e.id)}<ToolRow entry={e} openList={category === 'open'} onChoose={onDone} />{:else}<p>Nothing is open.</p>{/each}
  {#if category === 'more'}
    <div class="rule"></div>
    <ResetPins />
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
    font-size: 12px;
    font-weight: 500;
    color: var(--color-text-secondary);
  }
  p { margin: 0; padding: 4px 10px 10px; font-size: 12.5px; color: var(--color-text-secondary); }
  .rule { height: 1px; margin: 6px 8px; background: var(--color-border-default); }
</style>
