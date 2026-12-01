/**
 * A host's own planning tool and actions, drawn by the workspace in its own
 * chrome (#296's trusted-host boundary, applied to UI): the embedding page
 * supplies plain data — a tool's sections, rows, notes, fields and actions,
 * and contextual actions for surface points and shapes — and is called back
 * when the operator uses them. No host code or markup runs in the workspace;
 * a catalog cannot supply any of it. Registered through the embed API only
 * (`viewer.extensions`).
 */
import type {
  HostActionEvent, HostActionTarget, HostContextAction, HostNotice, HostToolSpec,
} from '../embed-api';
import { resettable } from './session.svelte';
import { geographicFeatureName, type GeographicFeature, type GeographicLayer, type SurfacePoint } from '@cosmolabe/core';

export const hostExt = $state({
  tool: null as HostToolSpec | null,
  contextActions: [] as HostContextAction[],
  notice: null as HostNotice | null,
});
resettable(hostExt);

const listeners = new Set<(event: HostActionEvent) => void>();

export function onHostAction(listener: (event: HostActionEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function clearHostListeners(): void {
  listeners.clear();
}

export function runHostAction(action: string, target: HostActionTarget, value?: string | boolean): void {
  for (const listener of [...listeners]) {
    try { listener({ action, target, value }); } catch (err) { console.warn('[Cosmolabe] host action failed:', err); }
  }
}

/** A surface point as the host receives it: planetocentric latitude, east longitude in [-180, 180), from its body-fixed position. */
export function surfacePointTarget(point: SurfacePoint): Extract<HostActionTarget, { kind: 'surface-point' }> {
  const [x, y, z] = point.bodyFixedPositionKm;
  const lon = Math.atan2(y, x) * 180 / Math.PI;
  return {
    kind: 'surface-point',
    body: point.bodyName,
    frame: point.frame ?? null,
    latDeg: Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI,
    lonDeg: lon >= 180 ? lon - 360 : lon,
    bodyFixedKm: [x, y, z],
  };
}

/** A shape as the host receives it: its normalized geometry (north/east degrees on the layer's datum) and the layer's conventions. */
export function featureTarget(layer: GeographicLayer, feature: GeographicFeature): Extract<HostActionTarget, { kind: 'feature' }> {
  return {
    kind: 'feature',
    body: layer.body,
    frame: layer.frame,
    layerId: layer.id,
    featureId: feature.id,
    name: geographicFeatureName(feature),
    geometry: { type: feature.geometry.type, coordinates: toLonLat((feature.geometry as { coordinates: unknown }).coordinates) },
    datum: JSON.parse(JSON.stringify(layer.datum.referenceShape)),
    properties: { ...(feature.properties ?? {}) },
  };
}

/** Normalized positions as GeoJSON `[lon, lat]` (with height km when present), nesting kept. */
function toLonLat(c: unknown): unknown {
  if (Array.isArray(c)) return c.map(toLonLat);
  const p = c as { latDeg: number; lonDeg: number; heightKm?: number };
  return p.heightKm === undefined ? [p.lonDeg, p.latDeg] : [p.lonDeg, p.latDeg, p.heightKm];
}

/** The host's actions offered for this target. */
export function actionsFor(target: HostActionTarget): HostContextAction[] {
  if (target.kind === 'tool') return [];
  return hostExt.contextActions.filter((a) => a.on === target.kind &&
    (!a.body || a.body === target.body) &&
    (target.kind !== 'feature' || !a.geometry?.length || a.geometry.includes(target.geometry.type as never)));
}

export const disabledReason = (a: { disabled?: boolean | string }): string | null =>
  typeof a.disabled === 'string' ? a.disabled : a.disabled ? 'Unavailable' : null;
