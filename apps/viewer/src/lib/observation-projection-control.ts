/**
 * Observation image projections (#150) through ViewerControl: the renderer's
 * instance-bound `observationProjections` layer, keyed to observation (#28)
 * records. A projection's identity, target, epoch and provenance are the
 * record's; residency and GPU state stay in the renderer.
 */
import type { ScriptObservationImageRequest, ScriptObservationProjection, ScriptSceneOptions, ViewerControl } from '@cosmolabe/control';
import type { ObservationProjectionStatus, UniverseRenderer } from '@cosmolabe/three';
import { observationProjectionId, observationRecordWindow, type Observation } from '@cosmolabe/core';
import { getRenderer, sceneId } from './viewer-state.svelte';

const guard = (opts?: ScriptSceneOptions): UniverseRenderer => {
  if (opts?.scene !== undefined && opts.scene !== sceneId()) throw new Error('The scene changed since this was read');
  const renderer = getRenderer();
  if (!renderer) throw new Error('No renderer is bound');
  return renderer;
};

/** The exposure record's own window (its group, not the whole observation): what `timeDisplay: 'observation'` follows. */
function recordWindow(r: UniverseRenderer, id: string): { startEt: number; endEt: number } | null {
  const p = r.observationProjections.residency.get(id)?.projection;
  const observation = p?.observation ? r.getObservation(p.observation) : null;
  return observation && p?.recordId ? observationRecordWindow(observation, p.recordId) : null;
}

/** The window a record's `image.show` asks for: its own exposure, or with `campaign` all of its observation's. */
export function declaredImageWindow(observation: Observation, recordId: string): { startEt: number; endEt: number } {
  if (!observation.groups.some(g => g.recordId === recordId && g.image?.show === 'campaign')) return observationRecordWindow(observation, recordId);
  return observation.groups.reduce((bounds, group) => ({
    startEt: Math.min(bounds.startEt, group.startEt), endEt: Math.max(bounds.endEt, group.endEt),
  }), { startEt: Infinity, endEt: -Infinity });
}

function declaredWindow(r: UniverseRenderer, id: string): { startEt: number; endEt: number } | null {
  const p = r.observationProjections.residency.get(id)?.projection;
  const observation = p?.observation ? r.getObservation(p.observation) : null;
  return observation && p?.recordId ? declaredImageWindow(observation, p.recordId) : null;
}

function view(r: UniverseRenderer, s: ObservationProjectionStatus): ScriptObservationProjection {
  const p = r.observationProjections.residency.get(s.id)?.projection;
  const w = s.displayWindow, own = recordWindow(r, s.id);
  return {
    id: s.id, observation: p?.observation ?? null, recordId: p?.recordId ?? null, productId: p?.productId ?? null,
    target: s.target, frame: s.frame, acquisitionEt: s.acquisitionEt, targetEpochEt: s.targetEpochEt,
    provenance: s.provenance, correction: s.correction, poseSource: s.poseSource, derivation: s.derivation ?? null,
    state: s.state, reason: s.reason ?? null, message: s.message, visible: s.visible, opacity: s.opacity, pinned: s.pinned,
    display: s.display, surface: s.surface, occlusion: s.occlusion,
    timeDisplay: w.startEt === undefined && w.endEt === undefined ? 'always'
      : own && w.startEt === own.startEt && w.endEt === own.endEt ? 'observation' : 'custom',
    displayWindow: { startEt: w.startEt ?? null, endEt: w.endEt ?? null },
  };
}

/**
 * Project every declared image whose record asks to be shown on load (`image.show`), with its time
 * display, through the same public controls. A failure is logged and leaves the others shown.
 */
export function showDeclaredObservationImages(): void {
  const r = getRenderer();
  if (!r) return;
  for (const i of r.listObservationImages()) {
    const show = r.getObservation(i.observation)?.groups.find(g => g.recordId === i.recordId)?.image?.show;
    if (!show) continue;
    try {
      observationProjectionControl.showObservationImage(i.observation, i.recordId);
      observationProjectionControl.setObservationProjection(i.projectionId, { timeDisplay: show === 'always' ? 'always' : 'declared-window' });
    } catch (error) {
      console.warn(`[Cosmolabe] Could not show the declared image of ${i.observation} / ${i.recordId}:`, error);
    }
  }
}

export const observationProjectionControl: Pick<Required<ViewerControl>,
  'listObservationProjections' | 'listObservationImages' | 'showObservationImage' | 'projectObservationImage'
  | 'setObservationProjection' | 'removeObservationProjection'> = {
  listObservationProjections: () => {
    const r = getRenderer();
    return r ? r.observationProjections.statuses().map(s => view(r, s)) : [];
  },
  listObservationImages: () => {
    const r = getRenderer();
    if (!r) return [];
    return r.listObservationImages().map(i => ({ ...i, projected: !!r.observationProjections.status(i.projectionId) }));
  },
  showObservationImage: (observation, recordId, opts) => {
    const r = guard(opts);
    const id = observationProjectionId(observation, recordId);
    const existing = r.observationProjections.status(id);
    if (existing) {
      // Show means show: a hidden projection becomes visible; opacity, pinning and time display are kept.
      if (!existing.visible) r.observationProjections.setVisible(id, true);
      return view(r, r.observationProjections.status(id)!);
    }
    if (!r.listObservationImages().some(i => i.observation === observation && i.recordId === recordId)) {
      throw new Error(`Exposure ${recordId} of ${observation} declares no image product`);
    }
    return view(r, r.projectObservationImage({ observation, recordId }));
  },
  projectObservationImage: (request: ScriptObservationImageRequest, opts) => {
    const r = guard(opts);
    const { camera, acquisition } = request;
    const status = r.projectObservationImage({
      observation: request.observation, recordId: request.recordId, productId: request.productId, provenance: request.provenance,
      image: request.imageUrl === undefined ? undefined : { kind: 'url', url: new URL(request.imageUrl, document.baseURI).href },
      camera: camera && { kind: 'pinhole', widthPx: camera.widthPx, heightPx: camera.heightPx, focalLengthPx: camera.focalLengthPx,
        principalPointPx: camera.principalPointPx, calibration: { source: camera.calibrationSource } },
      acquisition,
    });
    return view(r, status);
  },
  setObservationProjection: (id, patch, opts) => {
    const r = guard(opts);
    const layer = r.observationProjections;
    if (!layer.status(id)) return false;
    if (patch.opacity !== undefined && !(patch.opacity >= 0 && patch.opacity <= 1)) throw new Error('Projection opacity must be within [0, 1]');
    if (patch.timeDisplay === 'observation' || patch.timeDisplay === 'declared-window') {
      const own = patch.timeDisplay === 'declared-window' ? declaredWindow(r, id) : recordWindow(r, id);
      if (!own) throw new Error(`Projection ${id} has no observation record to follow`);
      layer.setDisplayWindow(id, own);
    } else if (patch.timeDisplay === 'always') layer.setDisplayWindow(id, null);
    else if (patch.timeDisplay !== undefined) throw new Error(`Unknown time display "${patch.timeDisplay}"`);
    if (patch.opacity !== undefined) layer.setOpacity(id, patch.opacity);
    if (patch.visible !== undefined) layer.setVisible(id, patch.visible);
    if (patch.pinned !== undefined) layer.setPinned(id, patch.pinned);
    return true;
  },
  removeObservationProjection: (id, opts) => guard(opts).observationProjections.remove(id),
};
