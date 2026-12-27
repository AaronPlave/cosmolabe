/**
 * What the current view still lacks (issue #494). `readiness-control.ts`
 * answers for one surface at a time; a capture needs one answer for everything
 * the main camera draws, so this asks it about each body in view and adds the
 * loads it does not cover: irregular shapes, site meshes, projected images,
 * on-demand maps and streamed kernels.
 */
import * as THREE from 'three';
import type { BodyMesh, UniverseRenderer } from '@cosmolabe/three';
import type { ScriptReadiness } from '@cosmolabe/control';
import { declaredImageWindow } from '../lib/observation-projection-control';
import { getReadiness } from '../lib/readiness-control';
import { streamedEpochStatus } from '../lib/loader';
import { vs } from '../lib/viewer-state.svelte';
import { projectionGap } from './projection-gap';

export type GapKind = 'kernels' | 'assets' | 'terrain' | 'imagery';
export interface ViewGap {
  kind: GapKind;
  /** Body, layer or file. */
  name: string;
  message: string;
  /** Null while it is still arriving; else how long it must stay this way (ms) before waiting is pointless. */
  settledAfterMs: number | null;
}

const FAILED_MS = 2_000;
const CUBE_RETRY_MS = 40_000;

const frustum = new THREE.Frustum();
const sphere = new THREE.Sphere();
const projection = new THREE.Matrix4();

/** Whether the body's bounding sphere is inside the main camera's view and at least a pixel across. */
export function bodyInView(renderer: UniverseRenderer, bm: BodyMesh): boolean {
  if (!bm.visible) return false;
  const { camera } = renderer;
  frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  sphere.center.copy(bm.position);
  sphere.radius = Math.max(bm.displayRadius, bm.dskNavigationLimitKm) * renderer.scaleFactor;
  const diameterPx = sphere.radius * camera.projectionMatrix.elements[5] * renderer.renderer.domElement.height / camera.position.distanceTo(bm.position);
  return diameterPx >= 1 && frustum.intersectsSphere(sphere);
}

export function sceneBodies(renderer: UniverseRenderer): BodyMesh[] {
  return renderer.getContext().universe.getAllBodies().flatMap(b => renderer.getBodyMesh(b.name) ?? []);
}

/** `instrument`: a detector camera draws surfaces only, so trails and drapes are not needed. */
export function viewGaps(renderer: UniverseRenderer, mode: 'scene' | 'instrument'): ViewGap[] {
  const gaps: ViewGap[] = [];
  const add = (kind: GapKind, name: string, message: string, failed: boolean) =>
    gaps.push({ kind, name, message, settledAfterMs: failed ? FAILED_MS : null });

  const kernels = streamedEpochStatus();
  for (const name of kernels?.failed ?? []) add('kernels', name, 'The kernel could not be loaded.', true);
  for (const name of kernels?.pending ?? []) add('kernels', name, 'The kernel is still loading.', false);

  if (!vs.assetsReady) add('assets', 'initial assets', 'Models and textures are still loading.', false);
  const summary = vs.assetSummary;
  const needed = (owner: string, kind: string) => {
    if (mode === 'instrument' && kind === 'trajectory') return false;
    const bm = renderer.getBodyMesh(owner);
    return !bm || bodyInView(renderer, bm) || kind === 'trajectory';
  };
  for (const f of summary?.failures ?? []) if (needed(f.owner, f.kind)) add('assets', f.owner, `${f.role} did not load: ${f.reason}`, true);
  for (const f of summary?.stillPending ?? []) if (needed(f.owner, f.kind)) add('assets', f.owner, `${f.role} did not finish loading.`, false);
  if (renderer.pendingGlobeMapLoads > 0) add('assets', 'globe maps', `${renderer.pendingGlobeMapLoads} maps are still loading.`, false);

  for (const bm of sceneBodies(renderer)) {
    if (!bodyInView(renderer, bm)) continue;
    const body = bm.body.name;
    const ask = (kind: GapKind, name: string, r: ScriptReadiness, unavailableIsGap: boolean) => {
      if (r.status === 'ready' || (r.status === 'unavailable' && !unavailableIsGap)) return;
      add(kind, name, r.missing.join(' '), r.status !== 'partial');
    };
    // Below the switch-over size the static globe is what the viewer draws, whole.
    const surface = bm.hasTerrain ? bm.surfaceTransitionState : 'static';
    if (surface === 'waiting') add(bm.isImageryOnlySurface ? 'imagery' : 'terrain', body, 'The streamed surface has not replaced the static globe yet.', false);
    else if (surface === 'fallback') add(bm.isImageryOnlySurface ? 'imagery' : 'terrain', body, 'The streamed surface failed; the static globe is drawn.', true);
    else if (surface === 'streamed') {
      const coverage = bm.terrainViewCoverage;
      if (!bm.isImageryOnlySurface) {
        const r = getReadiness({ kind: 'terrain', body });
        // Below the finest tiles the target detail is out of reach; everything else must still hold.
        if (!(coverage?.sourceLimited && r.status === 'partial' && r.missing.length === 1)) ask('terrain', body, r, true);
      }
      if (bm.terrainCubeImageryStats) ask('imagery', `${body} base`, getReadiness({ kind: 'cube-base', body }), true);
      for (const layer of bm.imageryLayers) {
        if (!layer.visible || layer.opacity === 0) continue;
        // Outside a layer's coverage or below its first zoom level nothing is missing;
        // a dated layer with no image for the day is.
        const undated = !layer.temporal || layer.temporal.date !== null;
        // Without terrain the base layer's own tiles are the surface, so its state is the surface's.
        if (bm.isImageryOnlySurface && layer.id === bm.imageryLayers[0].id && layer.status !== 'failed' && undated && !layer.temporal?.pending) {
          const drawn = coverage?.observed && coverage.drawn && coverage.coverageTiles && renderer.surfaceViewIsCurrent(body);
          if (coverage?.failed) add('imagery', `${body}/${layer.id}`, `${coverage.failed} imagery tiles failed.`, true);
          else if (!drawn || coverage.missing || coverage.pending || !(coverage.targetLod || coverage.sourceLimited)) {
            add('imagery', `${body}/${layer.id}`, 'Imagery tiles are still loading.', false);
          }
          continue;
        }
        const r = getReadiness({ kind: 'imagery', body, layer: layer.id });
        // Tiles are drawn, but coarser ones than this view asks for: that is no failure, only not finished.
        if (r.status === 'ready' && layer.view?.refiningTiles) add('imagery', `${body}/${layer.id}`, `${layer.view.refiningTiles} imagery tiles are still coarser than the view needs.`, false);
        ask('imagery', `${body}/${layer.id}`, r, !undated);
        // The first retry of a failed cube tile comes after 30 s; ordinary tiles have none.
        const view = layer.view;
        if (r.status === 'partial' && view && (view.missingTiles || view.degradedTiles || view.cacheFull)) gaps.at(-1)!.settledAfterMs = bm.terrainCubeImageryStats ? CUBE_RETRY_MS : FAILED_MS;
      }
      // The detector has its own shadow maps, fitted to what it images.
      const shadows = mode === 'scene' ? bm.solarShadowStatus : renderer.terrainShadowViews(body).find(v => v.view === 'instrument');
      if (shadows?.state === 'building') add('terrain', body, 'Terrain shadows are still being built.', false);
    }
    const dsk = bm.dskViewStatus;
    if (dsk) {
      if (dsk.shape === 'failed') add('terrain', body, 'The shape model did not load.', true);
      else if (dsk.shape === 'loading') add('terrain', body, 'The shape model is still loading.', false);
      else if (dsk.pending) add('terrain', body, `${dsk.pending} shape tiles are pending.`, false);
      else if (dsk.failed) add('terrain', body, `${dsk.failed} shape tiles failed.`, true);
    }
    for (const site of bm.getSurfaceOverlays()) {
      if (!site.group.visible) continue;
      const tiles = site.tiles as unknown as { stats?: Record<string, number>; root?: unknown };
      const { queued = 0, downloading = 0, parsing = 0, failed = 0 } = tiles.stats ?? {};
      if (queued + downloading + parsing > 0 || !tiles.root && !failed) add('terrain', `${body}/${site.name}`, `Site tiles are still loading (${queued} queued, ${downloading} downloading, ${parsing} parsing).`, false);
      else if (failed) add('terrain', `${body}/${site.name}`, `${failed} site tiles failed.`, true);
    }
  }
  if (mode === 'scene') {
    const surfaceLoading = gaps.some(g => g.settledAfterMs === null);
    const inView = new Set(sceneBodies(renderer).filter(bm => bodyInView(renderer, bm)).map(bm => bm.body.name.toUpperCase()));
    for (const image of renderer.observationProjections.statuses()) {
      const gap = inView.has(image.target.toUpperCase()) ? projectionGap(image, surfaceLoading) : null;
      if (gap) add('imagery', image.id, gap.message, gap.failed);
    }
    // A declared image whose pose could not be resolved has no projection at all; the viewer only warns.
    const { et } = renderer.timeController;
    for (const { observation, recordId, target, projectionId } of renderer.listObservationImages()) {
      if (renderer.observationProjections.status(projectionId) || !inView.has(target.toUpperCase())) continue;
      const record = renderer.getObservation(observation)!;
      const show = record.groups.find(g => g.recordId === recordId)?.image?.show;
      const window = declaredImageWindow(record, recordId);
      if (show === 'always' || show && et >= window.startEt && et <= window.endEt) add('imagery', projectionId, 'The projected image could not be placed.', true);
    }
  }
  return gaps;
}
