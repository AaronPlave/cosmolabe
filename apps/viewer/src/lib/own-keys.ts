/**
 * Keys that belong to a control rather than to the scene.
 *
 * Attached to the element itself, not with an `onkeydown` attribute: Svelte
 * delegates those to the mount root, and an embedded workspace listens for its
 * shortcuts inside that root, so an attribute's handler would run after the
 * shortcut already had.
 */
export type KeyHandler = (e: KeyboardEvent, node: HTMLElement) => void;

/** Svelte action: `handle` runs before the workspace's shortcuts see the key. */
export function ownKeys(node: HTMLElement, handle: KeyHandler) {
  const listener = (e: KeyboardEvent) => handle(e, node);
  node.addEventListener('keydown', listener);
  return { destroy: () => node.removeEventListener('keydown', listener) };
}

/** Space and Enter press the focused button; the scene's own Space is play / pause. */
export const keepPress: KeyHandler = (e) => {
  if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
};
