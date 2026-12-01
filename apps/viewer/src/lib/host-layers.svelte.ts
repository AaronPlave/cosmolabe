/**
 * A host's read-only planning layers (targets, regions, coverage), kept across
 * scene loads, and the timeline-window watch the embed API reports to hosts.
 */
import { untrack } from 'svelte';
import { parseGeographicGeoJson, validateGeographicLayerStyle, type GeographicLayerLoad } from '@cosmolabe/core';
import type { HostLayerSpec } from '../embed-api';
import { getSceneUniverse, vs } from './viewer-state.svelte';
import { geo, selectFeature, setLayerVisible } from './geographic-layers.svelte';
import { setLayerStyle } from './geographic-styles.svelte';



const hostLayers = new Map<string, { id: string; load: GeographicLayerLoad; style: unknown; visible: boolean }[]>();
const HOST_LAYER_OWNER = (owner: string) => `host-layers:${owner}`;
export const hostLayerId = (owner: string, id: string) => `host:${owner}:${id}`;

/** Parse (all or nothing) and keep `owner`'s layers; then show them in the current scene. */
export function replaceHostLayers(owner: string, specs: readonly HostLayerSpec[]): void {
  if (typeof owner !== 'string' || !owner.trim()) throw new Error('layer owner is required');
  if (!Array.isArray(specs)) throw new TypeError('layers.replace takes a list of layers');
  const ids = new Set<string>();
  const parsed = specs.map((spec) => {
    if (typeof spec?.id !== 'string' || !spec.id) throw new Error('each layer needs an id');
    if (ids.has(spec.id)) throw new Error(`layer ids must be unique within owner "${owner}"`);
    ids.add(spec.id);
    const id = hostLayerId(owner, spec.id);
    const definition = { id, name: String(spec.name ?? spec.id), body: String(spec.body), source: 'host', coordinates: spec.coordinates,
      display: { color: spec.color ?? '#f2c14e', opacity: 1 } };
    const layer = parseGeographicGeoJson(JSON.stringify(spec.geojson), definition as never, { kind: 'local-file', identity: id }, spec.coordinates);
    const errors = layer.diagnostics.filter((d) => d.severity === 'error');
    if (errors.length) throw new Error(`layer "${spec.id}": ${errors.map((d) => d.message).join('; ')}`);
    let style: unknown = null;
    if (spec.style) {
      const checked = validateGeographicLayerStyle(spec.style);
      if (checked.warnings.length) throw new Error(`layer "${spec.id}" style: ${checked.warnings.join('; ')}`);
      style = checked.style;
    }
    return { id, load: { id, source: layer.source, status: 'ready', layer, diagnostics: layer.diagnostics } as GeographicLayerLoad, style, visible: spec.visible !== false };
  });
  hostLayers.set(owner, parsed);
  applyHostLayers(owner);
}

export function removeHostLayers(owner: string): boolean {
  const had = hostLayers.has(owner);
  hostLayers.set(owner, []);
  applyHostLayers(owner);
  hostLayers.delete(owner);
  return had;
}

/** Into the current scene: one owner, or every owner after a scene load. */
export function applyHostLayers(only?: string): void {
  const universe = getSceneUniverse();
  if (!universe?.geographicLayers) return;
  for (const [owner, layers] of hostLayers) {
    if (only !== undefined && owner !== only) continue;
    universe.geographicLayers.replaceCatalog(HOST_LAYER_OWNER(owner), layers.map((l) => l.load));
    for (const l of layers) setLayerStyle(l.id, l.style as never, { persist: false });
  }
  universe.events.emit('geographic:changed', {});
  for (const [owner, layers] of hostLayers) {
    if (only !== undefined && owner !== only) continue;
    for (const l of layers) setLayerVisible(l.id, l.visible);
  }
  if (geo.selected?.layerId.startsWith('host:') && !universe.geographicLayers.get(geo.selected.layerId)) selectFeature(null);
}

export function clearHostLayers(): void {
  hostLayers.clear();
}

// ── Time window ──

/** Calls `cb` with the timeline window whenever it changes; returns the stop function. */
export function watchTimeWindow(cb: (min: number, max: number) => void): () => void {
  return $effect.root(() => {
    $effect(() => {
      const min = vs.scrubMin, max = vs.scrubMax;
      untrack(() => cb(min, max));
    });
  });
}
