<script lang="ts">
  /**
   * The keyboard reference, beside whatever stands for it in this layout: the
   * rail's More, or the phone bar's Tools. It has no button of its own to
   * trigger it, since a flyout row, a pin, search and `?` all open it.
   */
  import * as Popover from '$lib/components/ui/popover';
  import { shell } from '../../lib/shell.svelte';
  import KeyboardHelp from './KeyboardHelp.svelte';

  let { anchor, side }: { anchor: HTMLElement | null; side: 'right' | 'top' } = $props();
</script>

<Popover.Root bind:open={shell.shortcutsOpen}>
  <Popover.Content
    role="dialog"
    {side}
    align="end"
    sideOffset={8}
    collisionPadding={8}
    customAnchor={anchor}
    onInteractOutside={(e) => {
      // Its own pin toggles it; closing here first would make that press reopen it.
      if (e.target instanceof Element && e.target.closest('[data-rail-item="keys"]')) e.preventDefault();
    }}
    onCloseAutoFocus={(e) => { e.preventDefault(); if (!shell.shortcutsOpen) anchor?.focus(); }}
    class="p-2.5 w-[min(22rem,calc(100cqw-16px))] border border-border-default bg-popover shadow-xl"
    aria-label="Keyboard shortcuts"
    data-scene-occluder
  >
    <KeyboardHelp />
  </Popover.Content>
</Popover.Root>
