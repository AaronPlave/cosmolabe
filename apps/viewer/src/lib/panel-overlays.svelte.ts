/**
 * A menu or popover opened from a panel is drawn outside it, so it would stay on
 * screen when the panel goes out of sight. The panel says whether it can be seen,
 * and each overlay opened inside it closes itself when it cannot. Nothing is sent
 * to the page, so no other panel's overlay, and none of a host's, is touched.
 */
import { getContext, setContext } from 'svelte';

const KEY = Symbol('panel-overlays');

/** Called by the panel. */
export function ownOverlays(visible: () => boolean): void {
  setContext(KEY, visible);
}

/** Called by the overlay's root. Outside a panel it does nothing. */
export function closeWithPanel(isOpen: () => boolean, close: () => void): void {
  const visible = getContext<(() => boolean) | undefined>(KEY);
  if (!visible) return;
  $effect(() => { if (!visible() && isOpen()) close(); });
}
