/**
 * Selecting is not inspecting. A selection highlights (in the scene, on the
 * timeline, in a host); an inspector — the body info panel, the selected-event
 * card and its scene callout — opens for it only when asked: a second
 * selection of the same thing, the context menu's Details, or always when the
 * workspace's `autoInspect` is on (the standalone default). An embedding host
 * turns it off so that its own selections, and a click in the scene, keep the
 * view clear.
 */
import { workspace } from './workspace.svelte';
import { resettable } from './session.svelte';

export const inspection = $state({
  /** The body whose details were asked for. */
  body: null as string | null,
  /** The event (`queryId\0id`) whose details were asked for. */
  event: null as string | null,
});
resettable(inspection);

export const eventKey = (e: { id: string; queryId: string }) => `${e.queryId}\u0000${e.id}`;

export function bodyInspected(name: string | null): boolean {
  return !!name && (workspace.ui.autoInspect || inspection.body === name);
}

export function eventInspected(e: { id: string; queryId: string } | null | undefined): boolean {
  return !!e && (workspace.ui.autoInspect || inspection.event === eventKey(e));
}
