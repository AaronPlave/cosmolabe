<script lang="ts">
  /**
   * What a button without room for words is, in the workspace's own tooltip (#341):
   * its name, its shortcut, and why it cannot be used or what state it is in.
   *
   * For a pointer that rests and for the keyboard, never for a press. A tooltip is
   * only words, so Escape puts it away without using up the press: the drawing or
   * the panel that Escape was meant for still gets it.
   */
  import { flushSync, type Snippet } from 'svelte';
  import * as Tooltip from '$lib/components/ui/tooltip';

  interface Props {
    name: string;
    shortcut?: string;
    note?: string | null;
    side?: 'right' | 'bottom' | 'top' | 'left';
    /** What it stands beside, when that is not the button: a row, for a button inside the row. */
    anchor?: HTMLElement | null;
    offset?: number;
    /** While something else beside the button already says it. */
    disabled?: boolean;
    /** The button. It must spread these; `mergeProps` adds its own handlers. */
    children: Snippet<[Record<string, unknown>]>;
  }
  let { name, shortcut, note, side = 'right', anchor, offset, disabled = false, children }: Props = $props();

  let open = $state(false);
  $effect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { open = false; flushSync(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
</script>

<Tooltip.Root bind:open {disabled}>
  <Tooltip.Trigger>
    {#snippet child({ props })}{@render children(props)}{/snippet}
  </Tooltip.Trigger>
  <Tooltip.Content {side} customAnchor={anchor} sideOffset={offset}>
    <span class="line"><span>{name}</span>{#if shortcut}<kbd>{shortcut}</kbd>{/if}</span>
    {#if note}<span class="note">{note}</span>{/if}
  </Tooltip.Content>
</Tooltip.Root>

<style>
  .line { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  .note { color: var(--color-text-secondary); font-size: 11px; }
  kbd { font-family: var(--font-mono); font-size: 10.5px; color: var(--color-text-secondary); }
</style>
