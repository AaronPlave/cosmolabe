import type { ImageryDiscovery, ImageryDiscoveryOptions, ImagerySelection, ScriptCancelSignal, ScriptSurfaceAppearance } from '@cosmolabe/control';
import { type BodyMesh, type ImageryInterpolation, type ImageryViewSnapshot, type ImageryTimePolicy, imageryInView, normalizeSurfaceAppearance } from '@cosmolabe/three';
import { getRenderer, sceneId, emit } from './viewer-state.svelte';
import { surfaceBasemapPreferenceKey, loadPrefs, savePrefs } from './persistence';

export function getSurfaceAppearance(body: string) {
  const bm = getRenderer()?.getBodyMesh(body);
  if (!bm) return undefined;
  const settings = bm.surfaceAppearance;
  return { settings: settings ? { ...settings } : null,
    unavailable: settings ? null : bm.surfaceAppearanceStatus?.message ?? 'Relief styles require a known physical terrain product.' };
}
export function setSurfaceAppearance(body: string, patch: Partial<ScriptSurfaceAppearance>, opts?: { scene?: number }): boolean {
  if (opts?.scene !== undefined && opts.scene !== sceneId()) throw new Error('the scene changed since this was read');
  const bm = getRenderer()?.getBodyMesh(body);
  if (!bm) return false;
  return applySurfaceAppearance(bm, patch);
}

/** The UI picker already owns a renderer; use the same validation and notification. */
export function applySurfaceAppearance(bm: BodyMesh, patch: Partial<ScriptSurfaceAppearance>): boolean {
  const current = bm.surfaceAppearance;
  if (!current) throw new Error(bm.surfaceAppearanceStatus?.message ?? 'Appearance unavailable');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected an appearance patch');
  const normalized = normalizeSurfaceAppearance({ ...current, ...patch });
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in normalized) || (normalized as unknown as Record<string, unknown>)[key] !== value) throw new Error(`Invalid appearance setting: ${key}`);
  }
  bm.setSurfaceAppearance(normalized);
  emit('surface', { body: bm.body.name });
  return true;
}

/** Shared imagery operations for UI and hosts. The manager enforces the base slot. */
export function setImageryVisible(body: string, id: string, visible: boolean, opts?: { scene?: number }): boolean {
  return imageryAction(body, opts, bm => {
    const basemaps = bm.surfaceBasemaps;
    if (basemaps?.choices.some(choice => choice.id === id)) {
      return visible || basemaps.selected === id ? applySurfaceBasemap(bm, visible ? id : null) : true;
    }
    const info = bm.imageryLayers.find(l => l.id === id);
    if (!info || (!visible && !info.optional)) return false;
    return bm.setImageryLayerVisible(id, visible) || info.visible === visible;
  });
}
export function getSurfaceBasemaps(body: string) {
  return getRenderer()?.getBodyMesh(body)?.surfaceBasemaps ?? null;
}

export function setSurfaceBasemap(body: string, id: string | null, opts?: { scene?: number }): boolean {
  return imageryAction(body, opts, bm => applySurfaceBasemap(bm, id));
}

function applySurfaceBasemap(mesh: BodyMesh, id: string | null): boolean {
  if (!mesh.setSurfaceBasemap(id)) return false;
  savePrefs({ surfaceBasemaps: { ...loadPrefs().surfaceBasemaps, [surfaceBasemapPreferenceKey(mesh)]: id } });
  return true;
}
export function setImageryOpacity(body: string, id: string, opacity: number, opts?: { scene?: number }): boolean {
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) return false;
  return imageryAction(body, opts, bm => {
    if (!bm.imageryLayers.some(l => l.id === id)) return false;
    return bm.setImageryLayerOpacity(id, opacity) || bm.imageryLayers.find(l => l.id === id)?.opacity === opacity;
  });
}
export function setImageryInterpolation(body: string, id: string, interpolation: ImageryInterpolation, opts?: { scene?: number }): boolean {
  if (interpolation !== 'smooth' && interpolation !== 'nearest') return false;
  return imageryAction(body, opts, bm => {
    if (!bm.setImageryLayerInterpolation(id, interpolation)
      && bm.imageryLayers.find(l => l.id === id)?.interpolation !== interpolation) return false;
    if (bm.surfaceBasemaps?.choices.some(choice => choice.id === id)) {
      const saved = loadPrefs().surfaceInterpolation;
      const key = surfaceBasemapPreferenceKey(bm);
      savePrefs({ surfaceInterpolation: { ...saved, [key]: { ...saved?.[key], [id]: interpolation } } });
    }
    return true;
  });
}
export function moveImageryLayer(body: string, id: string, index: number, opts?: { scene?: number }): boolean {
  if (!Number.isInteger(index)) return false;
  return imageryAction(body, opts, bm => {
    const layers = bm.imageryLayers;
    const from = layers.findIndex(l => l.id === id);
    const firstOverlay = layers[0]?.optional === false ? 1 : 0;
    if (from < 0 || index < 0 || index >= layers.length) return false;
    if (from === index) return true;
    return from >= firstOverlay && index >= firstOverlay && bm.moveImageryLayer(id, index);
  });
}
/**
 * Fix a time-indexed imagery layer to a UTC day (`{ date }`), or switch how it
 * picks one (`{ policy }`: fixed, follow-simulation, latest). Changes apply at
 * once; only simulation-following is throttled to the source cadence.
 */
export function setImageryTime(body: string, id: string, patch: { policy?: ImageryTimePolicy; date?: string }, opts?: { scene?: number }): boolean {
  return imageryAction(body, opts, bm => bm.setImageryLayerTime(id, patch));
}
function imageryAction(body: string, opts: { scene?: number } | undefined, action: (bm: BodyMesh) => boolean): boolean {
  if (opts?.scene !== undefined && opts.scene !== sceneId()) throw new Error('the scene changed since this was read');
  const bm = getRenderer()?.getBodyMesh(body);
  if (!bm || !action(bm)) return false;
  emit('surface', { body });
  return true;
}


function runtimeRenderer(opts?: { scene?: number }) {
  if (opts?.scene !== undefined && opts.scene !== sceneId()) throw new Error('The scene changed since this was read');
  const renderer = getRenderer();
  if (!renderer) throw new Error('There is no active scene');
  return renderer;
}

export function listImageryProviders(body?: string) {
  return getRenderer()?.runtimeImagery.listProviders(body) ?? [];
}

async function imageryRequest<T>(signal: ScriptCancelSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort);
  try {
    return await run(controller.signal);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export async function discoverImagery(body: string, source: ImageryDiscovery, opts?: ImageryDiscoveryOptions & { scene?: number; signal?: ScriptCancelSignal }) {
  const renderer = runtimeRenderer(opts);
  const result = await imageryRequest(opts?.signal, signal => renderer.runtimeImagery.discover(body, source, { ...opts, signal }));
  if (getRenderer() !== renderer) throw new Error('The scene changed during discovery');
  return result;
}

export async function addImagery(body: string, selection: ImagerySelection, opts?: { scene?: number; signal?: ScriptCancelSignal }) {
  const renderer = runtimeRenderer(opts);
  const result = await imageryRequest(opts?.signal, signal => renderer.runtimeImagery.add(body, selection, signal));
  if (getRenderer() !== renderer) throw new Error('The scene changed during imagery setup');
  emit('surface', { body });
  return result;
}

export function removeImagery(body: string, id: string, opts?: { scene?: number }) {
  const renderer = runtimeRenderer(opts);
  const changed = renderer.runtimeImagery.remove(body, id);
  if (changed) emit('surface', { body });
  return changed;
}

export function imageryViewFilter(body: string, previous?: ImageryViewSnapshot | null): ImageryViewSnapshot | null {
  const renderer = getRenderer();
  const mesh = renderer?.getBodyMesh(body);
  return mesh && renderer ? imageryInView(mesh, renderer.camera, previous) : null;
}
