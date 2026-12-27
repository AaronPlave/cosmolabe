/**
 * What the tools can do for one body, so a link from it goes to something
 * rather than to a panel with nothing about it (#341).
 */
import { defaultObservationProviders } from './observation-archives/builtins';
import { geo, geographicLoads, isPlannerDisplayLayer, openImagery, showLayerList, surfacePanelView } from './geographic-layers.svelte';
import { loadedObservations } from './observation-control.svelte';
import { rasterDefinitions } from './surface-rasters.svelte';
import { shell } from './shell.svelte';
import { getRenderer } from './viewer-state.svelte';
import { workspace } from './workspace.svelte';

interface Parented { name: string; parentName?: string | null }

/**
 * The sensors carried by `body`, however deep: an instrument may hang off a bus,
 * a scan platform or a deck rather than the spacecraft itself. A sensor carries
 * itself, so selecting one offers its own view.
 */
export function sensorsOn(body: string, bodies: readonly Parented[], sensors: readonly string[]): string[] {
  const parents = new Map(bodies.map((b) => [b.name, b.parentName]));
  return sensors.filter((sensor) => {
    const seen = new Set<string>();
    for (let at: string | null | undefined = sensor; at && !seen.has(at); at = parents.get(at)) {
      if (at === body) return true;
      seen.add(at);
    }
    return false;
  });
}

/** Whether Surface layers has, or could have, anything on `body`: any shape, not only a globe. */
export function hasSurfaceLayers(body: string): boolean {
  const mesh = getRenderer()?.getBodyMesh(body);
  return mesh?.body.geometryType === 'Globe' || !!mesh?.imageryLayers.length || !!mesh?.canAddRuntimeImagery
    || rasterDefinitions().some((r) => r.body === body)
    || geographicLoads().some((l) => !isPlannerDisplayLayer(l.id) && (l.layer?.body ?? l.deferred?.definition.body) === body);
}

/**
 * Turn Surface layers to `body`. A layer or feature of it that is already showing
 * stays; imagery alone opens its controls; otherwise the list opens at the body.
 */
export function showBodyLayers(body: string): void {
  const view = surfacePanelView();
  const showing = view.kind === 'feature' || view.kind === 'layer' ? view.layer.body
    : view.kind === 'imagery' || view.kind === 'imagery-browser' ? view.body : null;
  if (showing === body) return;
  const mesh = getRenderer()?.getBodyMesh(body);
  const vectors = geographicLoads().some((l) => !isPlannerDisplayLayer(l.id) && (l.layer?.body ?? l.deferred?.definition.body) === body)
    || rasterDefinitions().some((r) => r.body === body);
  if (!vectors && mesh?.imageryLayers.length) { openImagery(body); return; }
  if (showing) showLayerList();
  geo.globalQuery = '';
  geo.revealBody = body;
}

/** The archives this workspace searches. */
export function observationProviders() {
  return workspace.embedded ? workspace.observationArchives : defaultObservationProviders(getRenderer());
}

/** Where observations of `body` are: loaded with the scene, only in an archive, or nowhere. */
export function observationsOf(body: string): 'scene' | 'archive' | null {
  if (loadedObservations().some((row) => row.record.target === body)) return 'scene';
  return observationProviders().some((p) => p.targets.includes(body)) ? 'archive' : null;
}

/** Ask the Observations panel for `body`, whichever of its views it is on. */
export function requestObservations(body: string | null): void {
  shell.observationTarget = body;
  shell.observationRequest++;
}
