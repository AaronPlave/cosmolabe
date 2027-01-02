/**
 * Moves elements between containers without making them again.
 *
 * A panel belongs to a different dock on a phone than on a desktop, and a row in
 * a dock moves when a panel is raised. Svelte would destroy and recreate it, and
 * with it a running script or a half-typed form, so the panels are rendered once
 * and their elements are placed here.
 */

/** Put `nodes` in `container`, in order, moving as few of them as it can. */
export function placeInOrder(container: HTMLElement, nodes: readonly HTMLElement[]): void {
  // From the end, so raising one element to the end moves only that element.
  let next: Element | null = null;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.parentNode !== container || node.nextElementSibling !== next) move(node, container, next);
    next = node;
  }
}

/** A moved element loses its focus and scroll positions, so put both back. */
function move(node: HTMLElement, container: HTMLElement, before: Element | null): void {
  const root = node.getRootNode() as Document | ShadowRoot;
  const focused = root.activeElement;
  const scrolled = [...node.querySelectorAll('*')].filter((el) => el.scrollTop || el.scrollLeft).map((el) => [el, el.scrollTop, el.scrollLeft] as const);
  container.insertBefore(node, before);
  for (const [el, top, left] of scrolled) { el.scrollTop = top; el.scrollLeft = left; }
  if (focused instanceof HTMLElement && node.contains(focused)) focused.focus({ preventScroll: true });
}
