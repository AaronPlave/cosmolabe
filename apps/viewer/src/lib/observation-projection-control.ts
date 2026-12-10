/**
 * Observation image projections (#150) through ViewerControl: the renderer's
 * instance-bound `observationProjections` layer, keyed to observation (#28)
 * records. A projection's identity, target, epoch and provenance are the
 * record's; residency and GPU state stay in the renderer.
 */
import type { ScriptObservationImageRequest, ScriptObservationProjection, ScriptSceneOptions, ViewerControl } from '@cosmolabe/control';
import type { ObservationProjectionStatus, UniverseRenderer } from '@cosmolabe/three';
import { observationProjectionId } from '@cosmolabe/core';
import { getRenderer, sceneId } from './viewer-state.svelte';

const guard = (opts?: ScriptSceneOptions): UniverseRenderer => {
  if (opts?.scene !== undefined && opts.scene !== sceneId()) throw new Error('The scene changed since this was read');
  const renderer = getRenderer();
  if (!renderer) throw new Error('No renderer is bound');
  return renderer;
};

function view(r: UniverseRenderer, s: ObservationProjectionStatus): ScriptObservationProjection {
  const p = r.observationProjections.residency.get(s.id)?.projection;
  return {
    id: s.id, observation: p?.observation ?? null, recordId: p?.recordId ?? null, productId: p?.productId ?? null,
    target: s.target, acquisitionEt: s.acquisitionEt, provenance: s.provenance, correction: s.correction, poseSource: s.poseSource,
    state: s.state, reason: s.reason ?? null, visible: s.visible, opacity: s.opacity, pinned: s.pinned,
    display: s.display, surface: s.surface, occlusion: s.occlusion,
  };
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
    const existing = r.observationProjections.status(observationProjectionId(observation, recordId));
    if (existing) return view(r, existing);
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
    if (patch.opacity !== undefined) layer.setOpacity(id, patch.opacity);
    if (patch.visible !== undefined) layer.setVisible(id, patch.visible);
    if (patch.pinned !== undefined) layer.setPinned(id, patch.pinned);
    return true;
  },
  removeObservationProjection: (id, opts) => guard(opts).observationProjections.remove(id),
};
